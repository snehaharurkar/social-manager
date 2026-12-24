/**
 * Daily jobs pipeline. Whenever a new job file appears in the daily-jobs folder on this computer
 * (./drive.js), the worker
 *   1. reads it and drops repeats, closed and old openings,
 *   2. writes the text and draws the image, GIF, brochure PDF and video, all in code with no AI service,
 *   3. sends them to the chosen Telegram, WhatsApp, Instagram and email audiences.
 *
 * Each step stores its output on the run row, so "Retry" resumes from the failed step, and each
 * delivery has its own row, so a retry never posts twice to the same place.
 */
const fs = require('node:fs');
const path = require('node:path');
const { query, queryOne, execute, getSetting, createNotification, logActivity, parseJsonField } = require('../../db');
const { logger } = require('../logger');
const { LOCAL_UPLOADS_DIR, createSignedAssetUrl } = require('../pathSecurity');
const { DEFAULT_BRAND, mergeBrand, renderJobsPack } = require('./assets');
const { validateJobs, jobKey } = require('./validate');
const { composePack, writeCopy } = require('./compose');
const { jobsFolder, listJobFiles, readJobFile } = require('./drive');
const { deliverTelegramLeads } = require('./leads');
const { deliverWhatsApp } = require('./whatsappLeads');

const DEFAULT_CONFIG = {
  maxAgeDays: 7,
  folder: { sendFrom: '06:00', sendUntil: '22:30' },
  whatsapp: { enabled: false, monthlyLimit: 900 },
  telegramLeads: { enabled: false, maxPerRun: 1000 },
  brand: {
    name: DEFAULT_BRAND.name,
    tagline: DEFAULT_BRAND.tagline,
    website: DEFAULT_BRAND.website,
    email: DEFAULT_BRAND.email,
    whatsapp: DEFAULT_BRAND.whatsapp,
    disclaimer: DEFAULT_BRAND.disclaimer
  },
  targets: { telegram: [], instagram: [] },
  email: { enabled: false, accountId: '', listId: null, maxPerRun: 400, maxPerDay: 450 }
};

const MAX_JOBS_PER_RUN = 15;
const STALE_RUNNING_MINUTES = 45;

function deepMerge(base, patch) {
  if (Array.isArray(base) || Array.isArray(patch)) return patch === undefined ? base : patch;
  if (!base || typeof base !== 'object' || !patch || typeof patch !== 'object') return patch === undefined ? base : patch;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) out[k] = deepMerge(base[k], v);
  return out;
}

function sanitizeConfig(input = {}) {
  const cfg = deepMerge(DEFAULT_CONFIG, input || {});
  cfg.maxAgeDays = Math.min(30, Math.max(1, Number(cfg.maxAgeDays) || DEFAULT_CONFIG.maxAgeDays));
  const clock = (v, fallback) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || '')) ? v : fallback);
  cfg.folder = { sendFrom: clock(cfg.folder?.sendFrom, '06:00'), sendUntil: clock(cfg.folder?.sendUntil, '22:30') };
  cfg.whatsapp = {
    enabled: Boolean(cfg.whatsapp?.enabled),
    monthlyLimit: Math.min(100000, Math.max(1, Number(cfg.whatsapp?.monthlyLimit) || 900))
  };
  cfg.telegramLeads = {
    enabled: Boolean(cfg.telegramLeads?.enabled),
    maxPerRun: Math.min(5000, Math.max(1, Number(cfg.telegramLeads?.maxPerRun) || 1000))
  };
  for (const k of ['telegram', 'instagram']) {
    cfg.targets[k] = Array.isArray(cfg.targets?.[k]) ? [...new Set(cfg.targets[k].map(String).filter(Boolean))].slice(0, 20) : [];
  }
  cfg.email = {
    enabled: Boolean(cfg.email?.enabled),
    accountId: String(cfg.email?.accountId || ''),
    listId: cfg.email?.listId ? Number(cfg.email.listId) || null : null,
    maxPerRun: Math.min(2000, Math.max(1, Number(cfg.email?.maxPerRun) || 400)),
    maxPerDay: Math.min(2000, Math.max(1, Number(cfg.email?.maxPerDay) || 450))
  };
  for (const [k, v] of Object.entries(cfg.brand || {})) cfg.brand[k] = String(v || '').slice(0, k === 'disclaimer' ? 400 : 120);
  return cfg;
}

async function getDailyJobsSettings(workspaceId) {
  const row = await queryOne('SELECT * FROM daily_jobs_settings WHERE workspace_id = $1', [workspaceId]);
  return {
    enabled: Boolean(row?.enabled),
    runTime: row?.run_time || '06:00',
    timezone: row?.timezone || 'Asia/Kolkata',
    config: sanitizeConfig(parseJsonField(row?.config, {})),
    updatedAt: row?.updated_at || null
  };
}

async function saveDailyJobsSettings(workspaceId, { enabled, runTime, timezone, config } = {}) {
  const current = await getDailyJobsSettings(workspaceId);
  const nextTime = runTime && /^([01]\d|2[0-3]):[0-5]\d$/.test(runTime) ? runTime : current.runTime;
  let nextTz = current.timezone;
  if (timezone) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
      nextTz = timezone;
    } catch {
      throw new Error(`Unknown time zone "${timezone}"`);
    }
  }
  const nextConfig = sanitizeConfig(deepMerge(current.config, config || {}));
  await execute(
    `INSERT INTO daily_jobs_settings (workspace_id, enabled, run_time, timezone, config, updated_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, NOW())
     ON CONFLICT (workspace_id) DO UPDATE SET
       enabled = EXCLUDED.enabled, run_time = EXCLUDED.run_time, timezone = EXCLUDED.timezone,
       config = EXCLUDED.config, updated_at = NOW()`,
    [workspaceId, enabled === undefined ? current.enabled : Boolean(enabled), nextTime, nextTz, JSON.stringify(nextConfig)]
  );
  return await getDailyJobsSettings(workspaceId);
}

/** Local date (YYYY-MM-DD) and minutes since midnight in a time zone. */
function localClock(timezone, now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(now)
      .map((p) => [p.type, p.value])
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

/** Folder runs start only between sendFrom and sendUntil; files that arrive at night go out together in the morning. */
function inSendHours({ sendFrom, sendUntil }, timezone, now = new Date()) {
  const { minutes } = localClock(timezone, now);
  const [from, until] = [sendFrom, sendUntil].map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3)));
  return from <= until ? minutes >= from && minutes < until : minutes >= from || minutes < until;
}

function getQueues() {
  const { QUEUES } = require('../../jobs/queues');
  const { enqueueJob } = require('../../jobs/boss');
  return { QUEUES, enqueueJob };
}

async function enqueueRun(runId, workspaceId) {
  const { QUEUES, enqueueJob } = getQueues();
  return await enqueueJob(QUEUES.DAILY_JOBS, { runId, workspaceId }, { singletonKey: `daily-jobs-run-${runId}` });
}

async function queueNewFiles({ workspace_id: workspaceId, timezone }, cfg, now) {
  if (!inSendHours(cfg.folder, timezone, now)) return null;
  const busy = await queryOne(
    `SELECT id FROM daily_jobs_runs WHERE workspace_id = $1 AND created_at > NOW() - INTERVAL '12 hours'
       AND (status = 'queued' OR (status = 'running' AND started_at > NOW() - INTERVAL '${STALE_RUNNING_MINUTES} minutes')) LIMIT 1`,
    [workspaceId]
  );
  if (busy) return null; // the new file waits for the next check, 5 minutes later
  const files = await unsentFiles(workspaceId);
  if (!files.length) return null;
  const run = await queryOne(
    `INSERT INTO daily_jobs_runs (workspace_id, run_date, trigger, status, source_files) VALUES ($1, $2, 'file', 'queued', $3) RETURNING id`,
    [workspaceId, localClock(timezone, now).date, files]
  );
  await enqueueRun(run.id, workspaceId);
  return run.id;
}

/** Called by the worker every few minutes: starts a run for each workspace that has new job files. */
async function sweepDueRuns(now = new Date()) {
  const rows = await query('SELECT workspace_id, timezone, config FROM daily_jobs_settings WHERE enabled = TRUE');
  const queued = [];
  for (const row of rows) {
    const id = await queueNewFiles(row, sanitizeConfig(parseJsonField(row.config, {})), now);
    if (id) queued.push(id);
  }
  // Re-queue runs whose job was lost (worker restarted before picking them up).
  const lost = await query(
    `SELECT id, workspace_id FROM daily_jobs_runs
     WHERE status = 'queued' AND created_at < NOW() - INTERVAL '15 minutes' AND created_at > NOW() - INTERVAL '12 hours'`
  );
  for (const r of lost) await enqueueRun(r.id, r.workspace_id);
  return { queued, requeued: lost.map((r) => r.id) };
}

async function startManualRun(workspaceId) {
  const busy = await queryOne(
    `SELECT id FROM daily_jobs_runs
     WHERE workspace_id = $1 AND (status = 'queued' OR (status = 'running' AND started_at > NOW() - INTERVAL '${STALE_RUNNING_MINUTES} minutes'))
     ORDER BY id DESC LIMIT 1`,
    [workspaceId]
  );
  if (busy) {
    const err = new Error(`Run #${busy.id} is already in progress.`);
    err.statusCode = 409;
    throw err;
  }
  const settings = await getDailyJobsSettings(workspaceId);
  const { date } = localClock(settings.timezone);
  const run = await queryOne(
    `INSERT INTO daily_jobs_runs (workspace_id, run_date, trigger, status) VALUES ($1, $2, 'manual', 'queued') RETURNING *`,
    [workspaceId, date]
  );
  await enqueueRun(run.id, workspaceId);
  return run;
}

async function retryRun(workspaceId, runId) {
  const run = await queryOne('SELECT * FROM daily_jobs_runs WHERE id = $1 AND workspace_id = $2', [runId, workspaceId]);
  if (!run) throw Object.assign(new Error('Run not found'), { statusCode: 404 });
  if (!['failed', 'partial'].includes(run.status)) {
    throw Object.assign(new Error(`Only failed or partial runs can be retried (this one is ${run.status}).`), { statusCode: 409 });
  }
  await execute("UPDATE daily_jobs_runs SET status = 'queued', error = NULL WHERE id = $1", [runId]);
  await enqueueRun(runId, workspaceId);
  return { runId };
}

async function setRun(runId, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  const sets = keys.map((k, i) => `${k} = $${i + 2}${k.endsWith('_json') ? '::jsonb' : ''}`);
  const values = keys.map((k) => (k.endsWith('_json') ? JSON.stringify(fields[k]) : fields[k]));
  await execute(`UPDATE daily_jobs_runs SET ${sets.join(', ')} WHERE id = $1`, [runId, ...values]);
}

async function filterAlreadyPosted(workspaceId, jobs) {
  if (!jobs.length) return { fresh: [], repeats: [] };
  const keys = jobs.map(jobKey);
  const rows = await query(
    `SELECT job_key FROM daily_jobs_seen WHERE workspace_id = $1 AND job_key = ANY($2::text[]) AND first_seen_at > NOW() - INTERVAL '30 days'`,
    [workspaceId, keys]
  );
  const seen = new Set(rows.map((r) => r.job_key));
  const fresh = [];
  const repeats = [];
  jobs.forEach((job, i) => (seen.has(keys[i]) ? repeats : fresh).push(job));
  return { fresh, repeats };
}

// ---------------------------------------------------------------- step 1: read jobs
/** Files saved in the last 24 hours that no run of this workspace has used. */
async function unsentFiles(workspaceId) {
  const files = await listJobFiles();
  if (!files.length) return [];
  const used = await query('SELECT DISTINCT unnest(source_files) AS name FROM daily_jobs_runs WHERE workspace_id = $1 AND created_at > NOW() - INTERVAL \'3 days\'', [workspaceId]);
  const names = new Set(used.map((r) => r.name));
  return files.filter((f) => !names.has(f));
}

async function stepReadJobs(run, settings) {
  const cfg = settings.config;
  let names = run.source_files || [];
  if (!names.length) {
    names = await unsentFiles(run.workspace_id);
    if (!names.length) names = (await listJobFiles()).slice(-1);
    if (!names.length) throw new Error(`No job file from the last 24 hours in ${jobsFolder()}. The job collection may not have run.`);
    await setRun(run.id, { source_files: names });
  }
  const raw = [];
  const problems = [];
  // Newest first, so the freshest jobs win when there are more than one post can hold.
  for (const name of [...names].reverse()) {
    try {
      raw.push(...(await readJobFile(name)));
    } catch (err) {
      problems.push({ title: name, reason: err.message });
    }
  }
  if (problems.length === names.length) throw new Error(problems.map((p) => p.reason).join(' '));
  const { jobs: valid, dropped } = validateJobs(raw, { todayIst: String(run.run_date_str), maxAgeDays: cfg.maxAgeDays, maxJobs: 100 });
  const { fresh, repeats } = await filterAlreadyPosted(run.workspace_id, valid);
  const jobs = fresh.slice(0, MAX_JOBS_PER_RUN);
  const allDropped = [
    ...problems,
    ...dropped,
    ...repeats.map((j) => ({ title: `${j.title} at ${j.company}`, reason: 'already posted in the last 30 days' })),
    ...fresh.slice(MAX_JOBS_PER_RUN).map((j) => ({ title: `${j.title} at ${j.company}`, reason: `over the ${MAX_JOBS_PER_RUN} jobs one post can hold` }))
  ];
  const copy = jobs.length ? writeCopy(jobs) : {};
  await setRun(run.id, { jobs_json: jobs, dropped_json: allDropped, content_json: { ...copy, source: `folder:${names.join(', ')}` } });
  return { jobs, dropped: allDropped };
}

// ---------------------------------------------------------------- step 2+3: text and assets
async function stepBuildPack(run, settings, deps) {
  const brand = mergeBrand(settings.config.brand);
  const copy = parseJsonField(run.content_json, {});
  const jobs = parseJsonField(run.jobs_json, []);
  const content = { ...copy, ...composePack({ jobs, headline: copy.headline, intro: copy.intro, hashtags: copy.hashtags, brand, runDate: String(run.run_date_str) }) };
  await setRun(run.id, { content_json: content });

  const existing = parseJsonField(run.assets_json, {});
  if (existing.files && Object.keys(existing.files).length >= 4) return { content, assets: existing };

  const workDir = path.join(deps.uploadsDir || LOCAL_UPLOADS_DIR, '.daily-jobs-work', String(run.id));
  const rendered = await (deps.renderPack || renderJobsPack)({ jobs, brand, runDate: String(run.run_date_str), headline: content.headline, workDir });
  const saveMedia = deps.saveMedia || require('../mediaStorage').saveUploadedMedia;
  const mime = { image: 'image/png', gif: 'image/gif', brochure: 'application/pdf', video: 'video/mp4' };
  const files = { ...(existing.files || {}) };
  for (const [kind, filePath] of Object.entries(rendered.files)) {
    if (files[kind]) continue;
    const asset = await saveMedia({ workspaceId: run.workspace_id, localFilePath: filePath, originalName: path.basename(filePath), mimeType: mime[kind] });
    files[kind] = { assetId: asset.id, url: asset.public_url, name: asset.original_name, sizeBytes: Number(asset.size_bytes || 0) };
  }
  try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  const assets = { files, errors: rendered.errors || {} };
  await setRun(run.id, { assets_json: assets });
  return { content, assets };
}

// ---------------------------------------------------------------- step 4: publish
async function claimDelivery(run, channel, targetId) {
  await execute(
    `INSERT INTO daily_jobs_deliveries (run_id, workspace_id, channel, target_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT (run_id, channel, target_id) DO NOTHING`,
    [run.id, run.workspace_id, channel, targetId]
  );
  return await queryOne('SELECT * FROM daily_jobs_deliveries WHERE run_id = $1 AND channel = $2 AND target_id = $3', [run.id, channel, targetId]);
}

async function finishDelivery(id, status, { url = null, detail = null } = {}) {
  await execute('UPDATE daily_jobs_deliveries SET status = $2, external_url = $3, detail = $4, updated_at = NOW() WHERE id = $1', [id, status, url, detail ? String(detail).slice(0, 1000) : null]);
}

async function publicBaseUrl(workspaceId) {
  const raw = String(process.env.BACKEND_PUBLIC_URL || (await getSetting('BACKEND_PUBLIC_URL', workspaceId)) || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\//i.test(raw) || /\/\/(localhost|127\.|10\.|192\.168\.)/i.test(raw)) return null;
  return raw;
}

async function waitForPostResult(postId, workspaceId, timeoutMs = 15 * 60 * 1000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = await queryOne('SELECT status, published_url, error_message FROM scheduled_posts WHERE id = $1 AND workspace_id = $2', [postId, workspaceId]);
    if (!row || row.status !== 'publishing' || Date.now() > deadline) return row;
    await new Promise((r) => setTimeout(r, 5000));
  }
}

/** Publishes through the app's normal scheduled-post path so tokens, retries and the calendar all work. */
async function publishViaScheduledPost(run, { platform, channelId, title, content, mediaUrl, mediaType, privacy }, deps) {
  const post = await queryOne(
    `INSERT INTO scheduled_posts (workspace_id, platform, channel_id, title, content, media_url, media_type, privacy_status, status, scheduled_at, batch_id, is_draft)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'queued', NOW(), $9, 0)
     RETURNING id`,
    [run.workspace_id, platform, channelId, title, content, mediaUrl, mediaType, privacy || 'public', `daily_jobs_${run.id}`]
  );
  const publish = deps.publishScheduledPostById || require('../scheduler').publishScheduledPostById;
  let result;
  try {
    result = await publish(post.id, run.workspace_id);
  } catch (err) {
    return { ok: false, detail: err.message, postId: post.id };
  }
  if (result?.success) return { ok: true, url: result.publishedUrl || null, postId: post.id };
  const row = await waitForPostResult(post.id, run.workspace_id);
  if (row?.status === 'published') return { ok: true, url: row.published_url, postId: post.id };
  return { ok: false, detail: row?.error_message || result?.error || result?.reason || 'Publishing did not finish', postId: post.id };
}

async function deliverTelegram(run, targetId, content, files, deps) {
  const { resolvePublishingTarget } = require('../targetResolver');
  const publishToTelegram = deps.publishToTelegram || require('../telegram').publishToTelegram;
  const target = await (deps.resolvePublishingTarget || resolvePublishingTarget)(targetId, run.workspace_id);
  if (!target || target.platform !== 'telegram') throw new Error('Telegram target not found. Pick it again in Daily Jobs settings.');
  const urls = [];
  if (files.image) {
    const r = await publishToTelegram(target.platform_id, { content: content.telegramCaption, mediaItems: [{ url: files.image.url, type: 'photo', name: files.image.name }] }, target.access_token, run.workspace_id);
    urls.push(r.postUrl);
  }
  for (const text of content.telegramListMessages || []) {
    const r = await publishToTelegram(target.platform_id, { content: text, disableLinkPreview: true }, target.access_token, run.workspace_id);
    urls.push(r.postUrl);
  }
  if (files.gif) {
    // Telegram plays a .gif sent as a document. The list is already out, so a GIF problem must not fail the post.
    await publishToTelegram(target.platform_id, { content: content.headline, mediaItems: [{ url: files.gif.url, type: 'document', name: files.gif.name }] }, target.access_token, run.workspace_id)
      .catch((err) => logger.warn('daily_jobs_gif_failed', { runId: run.id, error: err.message }));
  }
  if (files.brochure) {
    const r = await publishToTelegram(target.platform_id, { content: `${content.headline}\nFull list with apply links (PDF).`, mediaItems: [{ url: files.brochure.url, type: 'document', name: files.brochure.name }] }, target.access_token, run.workspace_id);
    urls.push(r.postUrl);
  }
  return urls[0] || null;
}

async function deliverEmail(run, settings, content, deps) {
  const cfg = settings.config.email;
  // Without a public https address the open-tracking image cannot load, and the email service
  // switches the unsubscribe link to a reply email (see unsubscribeTarget in emailService.js).
  const trackOpens = (await publicBaseUrl(run.workspace_id)) ? 1 : 0;
  const list = await queryOne('SELECT id, name FROM email_contact_lists WHERE id = $1 AND workspace_id = $2', [cfg.listId, run.workspace_id]);
  if (!list) return { status: 'failed', detail: 'The selected contact list no longer exists.' };

  const campaign = await queryOne(
    `INSERT INTO email_campaigns (workspace_id, name, campaign_type, account_id, subject, preheader, body_html, body_text, list_id, exclude_unsubscribed, track_opens, track_clicks, status)
     VALUES ($1, $2, 'newsletter', $3, $4, $5, $6, $7, $8, 1, $9, 0, 'draft')
     RETURNING id`,
    [run.workspace_id, `Daily jobs ${run.run_date_str} (run ${run.id})`, cfg.accountId || null, content.emailSubject, content.headline, content.emailHtml, content.emailText, list.id, trackOpens]
  );
  const { prepareCampaignRecipients } = deps.emailCampaigns || require('../emailCampaigns');
  const { totalRecipients } = await prepareCampaignRecipients(campaign.id, null, run.workspace_id);
  // Hold back anyone past the per-run or 24-hour cap (Gmail sending limits); they get a later email.
  const usedToday = (await queryOne(
    `SELECT COUNT(*)::int AS c FROM email_campaign_recipients r JOIN email_campaigns c ON c.id = r.campaign_id
     WHERE c.workspace_id = $1 AND c.id <> $2 AND c.name LIKE 'Daily jobs %' AND c.created_at > NOW() - INTERVAL '24 hours'
       AND r.status NOT IN ('skipped', 'failed')`,
    [run.workspace_id, campaign.id]
  )).c;
  const allowed = Math.max(0, Math.min(cfg.maxPerRun, cfg.maxPerDay - usedToday));
  const capped = await execute(
    `UPDATE email_campaign_recipients SET status = 'skipped', error_message = 'Over the daily jobs per-run email limit'
     WHERE campaign_id = $1 AND status = 'pending'
       AND id NOT IN (SELECT id FROM email_campaign_recipients WHERE campaign_id = $1 AND status = 'pending' ORDER BY id ASC LIMIT $2)`,
    [campaign.id, allowed]
  );
  const heldBack = capped?.rowCount || 0;
  if (allowed === 0) return { status: 'skipped', detail: `The daily limit of ${cfg.maxPerDay} emails is used up. Emails start again within 24 hours.` };
  const { QUEUES, enqueueJob } = deps.queues || getQueues();
  await enqueueJob(QUEUES.EMAIL_CAMPAIGN, { campaignId: campaign.id, batchSize: 50, workspaceId: run.workspace_id }, { singletonKey: `email-campaign-${campaign.id}-start` });
  return {
    status: 'sent',
    url: `campaign:${campaign.id}`,
    detail: `Campaign ${campaign.id} queued to list "${list.name}" (${totalRecipients} recipients${heldBack ? `, ${heldBack} held back by the email limits` : ''}). Gmail sends in batches.`
  };
}

async function stepPublish(run, settings, content, assets, deps) {
  const cfg = settings.config;
  const files = assets.files || {};
  const results = [];

  const handle = async (channel, targetId, fn) => {
    const d = await claimDelivery(run, channel, targetId);
    if (d.status === 'sent' || d.status === 'skipped') {
      results.push({ channel, targetId, status: d.status, url: d.external_url, detail: d.detail });
      return;
    }
    try {
      const out = await fn();
      const status = out?.status || 'sent';
      await finishDelivery(d.id, status, { url: out?.url || null, detail: out?.detail || null });
      results.push({ channel, targetId, status, url: out?.url || null, detail: out?.detail || null });
    } catch (err) {
      await finishDelivery(d.id, 'failed', { detail: err.message });
      results.push({ channel, targetId, status: 'failed', detail: err.message });
    }
  };

  for (const targetId of cfg.targets.telegram) {
    await handle('telegram', targetId, async () => ({ url: await deliverTelegram(run, targetId, content, files, deps) }));
  }

  if (cfg.telegramLeads.enabled) {
    await handle('telegram', 'leads', async () => await deliverTelegramLeads(run, cfg.telegramLeads, content, deps));
  }

  if (cfg.whatsapp.enabled) {
    // Partner services fetch images from a public address; Meta's own API takes the file itself.
    const publicBase = await publicBaseUrl(run.workspace_id);
    const canSendImage = (account) => Boolean(publicBase) || !String(account.connection_type).startsWith('bsp_');
    await handle('whatsapp', 'recent_chats', async () => await deliverWhatsApp(run, cfg.whatsapp, content, files, { ...deps, canSendImage }));
  }

  for (const channelId of cfg.targets.instagram) {
    const channel = await queryOne("SELECT id, status, metadata FROM channels WHERE id = $1 AND workspace_id = $2 AND platform = 'instagram'", [channelId, run.workspace_id]);
    const connected = channel?.status === 'active';
    const viaUplika = parseJsonField(channel?.metadata, {}).provider === 'uplika';
    const base = await publicBaseUrl(run.workspace_id);
    // Uplika takes the file itself. Meta fetches images from a public address, but takes videos directly.
    const canPostImage = viaUplika || Boolean(base);
    const post = async (mediaUrl, mediaType) => {
      const r = await publishViaScheduledPost(run, { platform: 'instagram', channelId, title: content.headline, content: content.instagramCaption, mediaUrl, mediaType }, deps);
      if (!r.ok) throw new Error(r.detail);
      return { url: r.url };
    };

    if (!connected || canPostImage) {
      await handle('instagram', channelId, async () => {
        if (!connected) return { status: 'skipped', detail: 'Instagram is not connected yet.' };
        if (!files.image) return { status: 'failed', detail: 'No template image was made.' };
        return await post(viaUplika ? files.image.url : `${base}${createSignedAssetUrl(files.image.assetId, run.workspace_id, 3600)}`, 'image');
      });
    }
    if (!connected) continue;

    // Instagram has no GIF posts, so the moving version goes out as a Reel: with every batch when it is
    // the only thing we can post, otherwise once a day beside the image posts.
    const reelTarget = `${channelId}:reel`;
    const reelToday = canPostImage && (await queryOne(
      `SELECT 1 FROM daily_jobs_deliveries d JOIN daily_jobs_runs r ON r.id = d.run_id
       WHERE d.workspace_id = $1 AND d.channel = 'instagram' AND d.target_id = $2 AND d.status = 'sent' AND r.run_date = $3 AND r.id <> $4 LIMIT 1`,
      [run.workspace_id, reelTarget, run.run_date_str, run.id]
    ));
    if (reelToday) continue;
    await handle('instagram', reelTarget, async () => {
      if (!files.video) return { status: 'failed', detail: `No video was made: ${assets.errors?.video || 'unknown error'}` };
      return await post(files.video.url, 'video');
    });
  }

  if (cfg.email.enabled && cfg.email.listId) {
    await handle('email', `list_${cfg.email.listId}`, async () => await deliverEmail(run, settings, content, deps));
  }

  return results;
}

async function rememberPostedJobs(run, jobs) {
  for (const job of jobs) {
    await execute(
      `INSERT INTO daily_jobs_seen (workspace_id, job_key, title, company, apply_url, first_run_id)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (workspace_id, job_key) DO NOTHING`,
      [run.workspace_id, jobKey(job), job.title, job.company, job.applyUrl, run.id]
    );
  }
}

async function loadRun(runId) {
  return await queryOne("SELECT *, to_char(run_date, 'YYYY-MM-DD') AS run_date_str FROM daily_jobs_runs WHERE id = $1", [runId]);
}

/**
 * Runs (or resumes) one pipeline run. Never throws for pipeline errors: they are saved on the
 * run so the worker does not retry blindly. deps lets tests swap rendering and posting.
 */
async function runDailyJobsPipeline(runId, deps = {}) {
  const claimed = await queryOne(
    `UPDATE daily_jobs_runs SET status = 'running', started_at = NOW(), error = NULL
     WHERE id = $1 AND (status = 'queued' OR (status = 'running' AND started_at < NOW() - INTERVAL '${STALE_RUNNING_MINUTES} minutes'))
     RETURNING id`,
    [runId]
  );
  if (!claimed) return { skipped: true, reason: 'Run is not queued' };

  let run = await loadRun(runId);
  const settings = await getDailyJobsSettings(run.workspace_id);
  try {
    if (parseJsonField(run.jobs_json, []).length === 0) {
      await setRun(run.id, { step: 'reading_file' });
      const { jobs } = await stepReadJobs(run, settings);
      if (jobs.length === 0) {
        await setRun(run.id, { status: 'no_jobs', step: 'done', finished_at: new Date().toISOString() });
        if (run.trigger !== 'file') await createNotification('Daily jobs: nothing new today', 'No new openings passed the checks, so nothing was posted.', 'publishing', 'warning', 'daily-jobs', run.id, null, run.workspace_id);
        return { status: 'no_jobs' };
      }
      run = await loadRun(runId);
    }

    await setRun(run.id, { step: 'building_pack' });
    const { content, assets } = await stepBuildPack(run, settings, deps);
    run = await loadRun(runId);

    await setRun(run.id, { step: 'publishing' });
    const results = await stepPublish(run, settings, content, assets, deps);
    const jobs = parseJsonField(run.jobs_json, []);
    const anySent = results.some((r) => r.status === 'sent');
    const anyFailed = results.some((r) => r.status === 'failed');
    if (anySent) await rememberPostedJobs(run, jobs);
    const status = anyFailed || Object.keys(assets.errors || {}).length ? (anySent ? 'partial' : 'failed') : 'completed';
    await setRun(run.id, {
      status,
      step: 'done',
      results_json: { deliveries: results },
      error: anyFailed ? results.filter((r) => r.status === 'failed').map((r) => `${r.channel}: ${r.detail}`).join(' | ').slice(0, 2000) : null,
      finished_at: new Date().toISOString()
    });
    const summary = results.map((r) => `${r.channel} ${r.status}`).join(', ') || 'no targets selected';
    await createNotification(
      `Daily jobs ${status === 'completed' ? 'posted' : status}`,
      `${jobs.length} jobs. ${summary}.`,
      'publishing',
      status === 'completed' ? 'success' : 'warning',
      'daily-jobs', run.id, null, run.workspace_id
    );
    await logActivity('jobs', 'daily_jobs_run', status === 'failed' ? 'failed' : 'success', `Daily jobs run ${run.id}: ${jobs.length} jobs, ${summary}`, run.workspace_id).catch(() => {});
    return { status, results };
  } catch (err) {
    logger.error('daily_jobs_run_failed', { runId, error: err.message });
    await setRun(runId, { status: 'failed', error: String(err.message || err).slice(0, 2000), finished_at: new Date().toISOString() });
    await createNotification('Daily jobs run failed', String(err.message || err).slice(0, 300), 'publishing', 'error', 'daily-jobs', runId, null, run.workspace_id).catch(() => {});
    return { status: 'failed', error: err.message };
  }
}

async function handleDailyJobsJob(job) {
  const data = job?.data || {};
  if (data.runId) return await runDailyJobsPipeline(Number(data.runId));
  return await sweepDueRuns();
}

module.exports = {
  DEFAULT_CONFIG,
  sanitizeConfig,
  getDailyJobsSettings,
  saveDailyJobsSettings,
  localClock,
  inSendHours,
  unsentFiles,
  sweepDueRuns,
  startManualRun,
  retryRun,
  runDailyJobsPipeline,
  handleDailyJobsJob
};
