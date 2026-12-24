const express = require('express');
const { requireNumericParams } = require('../middleware/validateParams');
const { query, queryOne, getSetting, parseJsonField } = require('../db');
const { listUnifiedPublishingTargets } = require('../services/targetResolver');
const {
  getDailyJobsSettings,
  saveDailyJobsSettings,
  startManualRun,
  retryRun,
  localClock,
  unsentFiles
} = require('../services/dailyJobs/pipeline');
const { jobsFolder, listJobFiles, readJobFile } = require('../services/dailyJobs/drive');

const router = express.Router();

function sendError(res, err) {
  res.status(err.statusCode || 500).json({ success: false, error: err.message });
}

function canManage(req) {
  const role = String(req.user?.role || '').toLowerCase();
  return ['owner', 'admin', 'operator'].includes(role);
}

router.get('/settings', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const settings = await getDailyJobsSettings(wsId);
    const [targets, lists, accounts, publicUrl] = await Promise.all([
      listUnifiedPublishingTargets(wsId),
      query(
        `SELECT l.id, l.name, COUNT(m.contact_id)::int AS member_count
         FROM email_contact_lists l LEFT JOIN email_contact_list_members m ON m.list_id = l.id
         WHERE l.workspace_id = $1 GROUP BY l.id ORDER BY l.created_at DESC`,
        [wsId]
      ),
      query('SELECT id, email_address, provider, status FROM email_accounts WHERE workspace_id = $1 ORDER BY created_at ASC', [wsId]),
      getSetting('BACKEND_PUBLIC_URL', wsId)
    ]);
    const publicBase = String(process.env.BACKEND_PUBLIC_URL || publicUrl || '').trim();
    res.json({
      success: true,
      settings,
      now: localClock(settings.timezone),
      checks: {
        jobsFolder: jobsFolder(),
        publicUrl: /^https:\/\//i.test(publicBase) && !/localhost|127\.0\.0\.1/i.test(publicBase)
      },
      options: {
        targets: targets.map((t) => ({
          id: t.id,
          platform: t.platform,
          name: t.display_name || t.custom_label || t.username || t.id,
          status: t.status
        })),
        emailLists: lists,
        emailAccounts: accounts
      }
    });
  } catch (err) {
    sendError(res, err);
  }
});

router.put('/settings', async (req, res) => {
  try {
    if (!canManage(req)) return res.status(403).json({ success: false, error: 'Only workspace admins can change daily jobs settings.' });
    const { enabled, timezone, config } = req.body || {};
    const settings = await saveDailyJobsSettings(req.user.workspaceId, { enabled, timezone, config });
    res.json({ success: true, settings });
  } catch (err) {
    sendError(res, err);
  }
});

/** Checks the newest job file in the daily-jobs folder. Sends nothing. */
router.post('/folder-test', async (req, res) => {
  try {
    if (!canManage(req)) return res.status(403).json({ success: false, error: 'Only workspace admins can check the jobs folder.' });
    const wsId = req.user.workspaceId;
    const newest = (await listJobFiles()).at(-1) || null;
    try {
      const jobs = newest ? await readJobFile(newest) : [];
      const waiting = await unsentFiles(wsId);
      res.json({ success: true, file: newest, jobCount: jobs.length, sent: Boolean(newest) && !waiting.includes(newest) });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/runs', async (req, res) => {
  try {
    const limit = Math.min(60, Math.max(1, Number(req.query.limit) || 20));
    const runs = await query(
      `SELECT id, to_char(run_date, 'YYYY-MM-DD') AS run_date, trigger, status, step, ai_cost_usd, error,
              jsonb_array_length(jobs_json) AS job_count, started_at, finished_at, created_at
       FROM daily_jobs_runs WHERE workspace_id = $1 ORDER BY id DESC LIMIT $2`,
      [req.user.workspaceId, limit]
    );
    res.json({ success: true, runs });
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/runs/:id', async (req, res) => {
  try {
    const run = await queryOne(
      `SELECT *, to_char(run_date, 'YYYY-MM-DD') AS run_date FROM daily_jobs_runs WHERE id = $1 AND workspace_id = $2`,
      [Number(req.params.id), req.user.workspaceId]
    );
    if (!run) return res.status(404).json({ success: false, error: 'Run not found' });
    const deliveries = await query(
      'SELECT channel, target_id, status, external_url, detail, updated_at FROM daily_jobs_deliveries WHERE run_id = $1 ORDER BY id ASC',
      [run.id]
    );
    const content = parseJsonField(run.content_json, {});
    res.json({
      success: true,
      run: {
        id: run.id,
        runDate: run.run_date,
        trigger: run.trigger,
        status: run.status,
        step: run.step,
        error: run.error,
        aiCostUsd: Number(run.ai_cost_usd || 0),
        startedAt: run.started_at,
        finishedAt: run.finished_at,
        jobs: parseJsonField(run.jobs_json, []),
        dropped: parseJsonField(run.dropped_json, []),
        content: {
          headline: content.headline || '',
          intro: content.intro || '',
          hashtags: content.hashtags || '',
          telegramCaption: content.telegramCaption || '',
          instagramCaption: content.instagramCaption || '',
          whatsappText: (content.whatsappMessages || []).join('\n\n'),
          emailSubject: content.emailSubject || ''
        },
        assets: parseJsonField(run.assets_json, {}),
        deliveries
      }
    });
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/run-now', async (req, res) => {
  try {
    if (!canManage(req)) return res.status(403).json({ success: false, error: 'Only workspace admins can start a run.' });
    const run = await startManualRun(req.user.workspaceId);
    res.json({ success: true, runId: run.id });
  } catch (err) {
    sendError(res, err);
  }
});

router.post('/runs/:id/retry', requireNumericParams('id'), async (req, res) => {
  try {
    if (!canManage(req)) return res.status(403).json({ success: false, error: 'Only workspace admins can retry a run.' });
    res.json({ success: true, ...(await retryRun(req.user.workspaceId, Number(req.params.id))) });
  } catch (err) {
    sendError(res, err);
  }
});

module.exports = router;
