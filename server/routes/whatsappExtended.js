const express = require('express');
const { requireNumericParams } = require('../middleware/validateParams');
const multer = require('multer');
const path = require('node:path');
const fs = require('node:fs');
const router = express.Router();
const { query, queryOne, execute, logActivity } = require('../db');
const { formatPhoneNumber, resolveWhatsAppAccount } = require('../services/whatsappAccounts');
const { QUEUES, enqueueJob } = require('../jobs/boss');
const {
  importWhatsAppContactsFromFile,
  queryAudienceContacts,
  extractTemplateVariables,
  syncTemplatesFromMeta,
  submitTemplateToMeta,
  launchWhatsAppCampaign,
  executeScheduledWhatsAppRow
} = require('../services/whatsappCampaigns');
const {
  triggerWorkflowById,
  retryWorkflowRun,
  enrollContactInFollowup,
  triggerApplicationEvent,
  syncFlowsFromMeta,
  publishFlowToMeta,
  getWhatsAppAnalytics
} = require('../services/whatsappAutomationEngine');

const uploadsDir = path.join(__dirname, '../../uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
const sheetUpload = multer({
  dest: uploadsDir,
  limits: { fileSize: 20 * 1024 * 1024, files: 10 },
  fileFilter: (_req, file, cb) => {
    if (/\.(xlsx|xls|csv)$/i.test(file.originalname)) cb(null, true);
    else cb(new Error('Unsupported file format. Upload a valid .xlsx, .xls, or .csv file.'));
  }
});

// ============================================================================
// KNOWLEDGE BASE SOURCES
// ============================================================================
router.get('/knowledge', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { accountId } = req.query;
    const rows =
      accountId && accountId !== 'all'
        ? await query("SELECT * FROM whatsapp_knowledge_sources WHERE workspace_id = $1 AND (account_id = $2 OR account_id = '') ORDER BY id DESC", [wsId, accountId])
        : await query('SELECT * FROM whatsapp_knowledge_sources WHERE workspace_id = $1 ORDER BY id DESC', [wsId]);
    res.json({ success: true, sources: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/knowledge', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { id, account_id = '', title, source_type = 'faq', content, tags = '', is_active = true } = req.body;
    if (!title || !content) return res.status(400).json({ success: false, error: 'Title and content are required.' });

    if (id) {
      await execute(
        `UPDATE whatsapp_knowledge_sources
         SET account_id = $1, title = $2, source_type = $3, content = $4, tags = $5, is_active = $6, updated_at = NOW()
         WHERE id = $7 AND workspace_id = $8`,
        [account_id, title.trim(), source_type, content, tags, is_active ? 1 : 0, id, wsId]
      );
      const updated = await queryOne('SELECT * FROM whatsapp_knowledge_sources WHERE id = $1 AND workspace_id = $2', [id, wsId]);
      return res.json({ success: true, source: updated });
    }

    const created = await queryOne(
      `INSERT INTO whatsapp_knowledge_sources (workspace_id, account_id, title, source_type, content, tags, is_active)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [wsId, account_id, title.trim(), source_type, content, tags, is_active ? 1 : 0]
    );
    res.json({ success: true, source: created });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/knowledge/:id', async (req, res) => {
  try {
    await execute('DELETE FROM whatsapp_knowledge_sources WHERE id = $1 AND workspace_id = $2', [req.params.id, req.user.workspaceId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// TEMPLATE MANAGER
// ============================================================================
router.get('/templates', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { accountId } = req.query;
    const rows =
      accountId && accountId !== 'all'
        ? await query('SELECT * FROM whatsapp_templates WHERE workspace_id = $1 AND account_id = $2 ORDER BY updated_at DESC', [wsId, accountId])
        : await query('SELECT * FROM whatsapp_templates WHERE workspace_id = $1 ORDER BY updated_at DESC', [wsId]);
    res.json({ success: true, templates: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/templates', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { id, account_id, name, category = 'UTILITY', language = 'en_US', header_type = 'NONE', header_text = '', body_text, footer_text = '', buttons = [] } = req.body;
    if (!name || !body_text) return res.status(400).json({ success: false, error: 'Template name and body text are required.' });
    const acct = await resolveWhatsAppAccount(account_id, null, wsId);
    const targetAcctId = acct ? acct.id : account_id || 'wa_default';
    const cleanName = String(name).trim().toLowerCase().replace(/[^a-z0-9_]/g, '_');
    const vars = extractTemplateVariables(body_text);

    if (id) {
      await execute(
        `UPDATE whatsapp_templates
         SET name = $1, category = $2, language = $3, header_type = $4, header_text = $5,
             body_text = $6, footer_text = $7, buttons_json = $8::jsonb, variables_json = $9::jsonb, updated_at = NOW()
         WHERE id = $10 AND workspace_id = $11`,
        [cleanName, category, language, header_type, header_text, body_text, footer_text, JSON.stringify(buttons), JSON.stringify(vars), id, wsId]
      );
      return res.json({ success: true, template: await queryOne('SELECT * FROM whatsapp_templates WHERE id = $1 AND workspace_id = $2', [id, wsId]) });
    }

    const tpl = await queryOne(
      `INSERT INTO whatsapp_templates (
         workspace_id, account_id, name, category, language, status, header_type, header_text,
         body_text, footer_text, buttons_json, variables_json
       ) VALUES ($1,$2,$3,$4,$5,'LOCAL_DRAFT',$6,$7,$8,$9,$10::jsonb,$11::jsonb)
       ON CONFLICT (workspace_id, account_id, name, language) DO UPDATE SET
         category = EXCLUDED.category,
         header_type = EXCLUDED.header_type,
         header_text = EXCLUDED.header_text,
         body_text = EXCLUDED.body_text,
         footer_text = EXCLUDED.footer_text,
         buttons_json = EXCLUDED.buttons_json,
         variables_json = EXCLUDED.variables_json,
         updated_at = NOW()
       RETURNING *`,
      [wsId, targetAcctId, cleanName, category, language, header_type, header_text, body_text, footer_text, JSON.stringify(buttons), JSON.stringify(vars)]
    );

    res.json({ success: true, template: tpl });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/templates/sync', async (req, res) => {
  try {
    const result = await syncTemplatesFromMeta(req.body.accountId, req.user.workspaceId);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/templates/:id/submit', async (req, res) => {
  try {
    const template = await submitTemplateToMeta(req.params.id, req.user.workspaceId);
    res.json({ success: true, template });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/templates/:id', async (req, res) => {
  try {
    await execute('DELETE FROM whatsapp_templates WHERE id = $1 AND workspace_id = $2', [req.params.id, req.user.workspaceId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// CONTACT IMPORT, LISTS & AUDIENCE SEGMENTS
// ============================================================================
router.post('/contacts/import', (req, res, next) => {
  sheetUpload.fields([{ name: 'file', maxCount: 1 }, { name: 'files', maxCount: 10 }])(req, res, (err) => {
    if (err) {
      for (const f of [...(req.files?.file || []), ...(req.files?.files || [])]) {
        if (f?.path && fs.existsSync(f.path)) {
          try { fs.unlinkSync(f.path); } catch {}
        }
      }
      return res.status(400).json({ success: false, error: err.message || 'Invalid spreadsheet upload.' });
    }
    next();
  });
}, async (req, res) => {
  const uploadedFiles = [
    ...(req.files?.file || []),
    ...(req.files?.files || [])
  ];
  try {
    if (uploadedFiles.length === 0) {
      return res.status(400).json({ success: false, error: 'At least one CSV or Excel (.xlsx, .xls) file is required.' });
    }
    let imported = 0;
    let updated = 0;
    let skipped = 0;
    const fileResults = [];

    for (const f of uploadedFiles) {
      try {
        const result = await importWhatsAppContactsFromFile(f.path, {
          accountId: req.body.accountId || '',
          listId: req.body.listId || null,
          source: 'spreadsheet_import',
          workspaceId: req.user.workspaceId
        });
        imported += Number(result.imported || 0);
        updated += Number(result.updated || 0);
        skipped += Number(result.skipped || 0);
        fileResults.push({ fileName: f.originalname, success: true, ...result });
      } catch (fileErr) {
        fileResults.push({ fileName: f.originalname, success: false, error: fileErr.message || 'Import failed' });
      }
    }

    const succeededFiles = fileResults.filter((r) => r.success).length;
    res.status(succeededFiles === 0 ? 400 : 200).json({
      success: succeededFiles > 0,
      imported,
      updated,
      skipped,
      importedCount: imported,
      updatedCount: updated,
      skippedCount: skipped,
      fileResults,
      summary: { total: uploadedFiles.length, succeeded: succeededFiles, failed: uploadedFiles.length - succeededFiles }
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  } finally {
    for (const f of uploadedFiles) {
      if (f?.path && fs.existsSync(f.path)) {
        try { fs.unlinkSync(f.path); } catch {}
      }
    }
  }
});

router.get('/lists', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { accountId } = req.query;
    const rows =
      accountId && accountId !== 'all'
        ? await query(
            `SELECT l.*, (SELECT COUNT(*)::int FROM whatsapp_list_members m WHERE m.list_id = l.id) as member_count
             FROM whatsapp_lists l WHERE l.workspace_id = $1 AND (l.account_id = $2 OR l.account_id = '') ORDER BY l.id DESC`,
            [wsId, accountId]
          )
        : await query(
            `SELECT l.*, (SELECT COUNT(*)::int FROM whatsapp_list_members m WHERE m.list_id = l.id) as member_count
             FROM whatsapp_lists l WHERE l.workspace_id = $1 ORDER BY l.id DESC`,
            [wsId]
          );
    res.json({ success: true, lists: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/lists', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { account_id = '', name, description = '', contactIds = [] } = req.body;
    if (!name) return res.status(400).json({ success: false, error: 'List name is required.' });
    const list = await queryOne(
      'INSERT INTO whatsapp_lists (workspace_id, account_id, name, description) VALUES ($1,$2,$3,$4) RETURNING *',
      [wsId, account_id, name.trim(), description]
    );
    if (Array.isArray(contactIds)) {
      for (const cid of contactIds) {
        await execute('INSERT INTO whatsapp_list_members (workspace_id, list_id, contact_id) VALUES ($1,$2,$3) ON CONFLICT (list_id, contact_id) DO NOTHING', [wsId, list.id, Number(cid)]);
      }
    }
    res.json({ success: true, list });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/lists/:id/members', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { contactIds = [] } = req.body;
    for (const cid of contactIds) {
      await execute('INSERT INTO whatsapp_list_members (workspace_id, list_id, contact_id) VALUES ($1,$2,$3) ON CONFLICT (list_id, contact_id) DO NOTHING', [wsId, Number(req.params.id), Number(cid)]);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/segments', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { accountId } = req.query;
    const rows =
      accountId && accountId !== 'all'
        ? await query("SELECT * FROM whatsapp_segments WHERE workspace_id = $1 AND (account_id = $2 OR account_id = '') ORDER BY id DESC", [wsId, accountId])
        : await query('SELECT * FROM whatsapp_segments WHERE workspace_id = $1 ORDER BY id DESC', [wsId]);
    const withCounts = [];
    for (const s of rows) {
      const matched = await queryAudienceContacts(accountId || s.account_id || 'all', s.rules_json, [], wsId);
      withCounts.push({ ...s, matchedCount: matched.length });
    }
    res.json({ success: true, segments: withCounts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/segments', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { account_id = '', name, description = '', rules = {} } = req.body;
    if (!name) return res.status(400).json({ success: false, error: 'Segment name is required.' });
    const seg = await queryOne(
      'INSERT INTO whatsapp_segments (workspace_id, account_id, name, description, rules_json) VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING *',
      [wsId, account_id, name.trim(), description, JSON.stringify(rules)]
    );
    const matched = await queryAudienceContacts(account_id || 'all', rules, [], wsId);
    res.json({ success: true, segment: { ...seg, matchedCount: matched.length } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/audience/preview', async (req, res) => {
  try {
    const { accountId = 'all', filter = {}, excludedContactIds = [] } = req.body;
    const matched = await queryAudienceContacts(accountId, filter, excludedContactIds, req.user.workspaceId);
    res.json({ success: true, count: matched.length, contacts: matched.slice(0, 50) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// BROADCAST CAMPAIGNS (PG-BOSS QUEUED EXECUTION)
// ============================================================================
router.get('/campaigns', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { accountId } = req.query;
    const rows =
      accountId && accountId !== 'all'
        ? await query('SELECT * FROM whatsapp_campaigns WHERE workspace_id = $1 AND account_id = $2 ORDER BY id DESC', [wsId, accountId])
        : await query('SELECT * FROM whatsapp_campaigns WHERE workspace_id = $1 ORDER BY id DESC', [wsId]);
    res.json({ success: true, campaigns: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/campaigns/:id/recipients', requireNumericParams('id'), async (req, res) => {
  try {
    const rows = await query('SELECT * FROM whatsapp_campaign_recipients WHERE campaign_id = $1 AND workspace_id = $2 ORDER BY id ASC', [req.params.id, req.user.workspaceId]);
    res.json({ success: true, recipients: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/campaigns', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { account_id, name, message_type = 'text', body_text = '', media_url = null, media_filename = null, template_name = null, template_language = 'en_US', template_params = [], interactive = null, audience_filter = {}, excluded_contact_ids = [], scheduled_at = null, timezone = 'UTC', send_now = false, allow_simulated = false } = req.body;
    if (!name) return res.status(400).json({ success: false, error: 'Campaign name is required.' });
    const acct = await resolveWhatsAppAccount(account_id, null, wsId);
    if (!acct) return res.status(400).json({ success: false, error: 'Connect a WhatsApp Business account first.' });

    const initialStatus = send_now ? 'queued' : scheduled_at ? 'scheduled' : 'draft';
    const campaign = await queryOne(
      `INSERT INTO whatsapp_campaigns (
         workspace_id, account_id, name, status, message_type, body_text, media_url, media_filename,
         template_name, template_language, template_params_json, interactive_json,
         audience_filter_json, excluded_contact_ids_json, scheduled_at, timezone
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb,$15,$16)
       RETURNING *`,
      [
        wsId,
        acct.id,
        name.trim(),
        initialStatus,
        message_type,
        body_text,
        media_url,
        media_filename,
        template_name,
        template_language,
        JSON.stringify(template_params),
        interactive ? JSON.stringify(interactive) : null,
        JSON.stringify(audience_filter),
        JSON.stringify(excluded_contact_ids),
        scheduled_at || null,
        timezone
      ]
    );

    if (send_now) {
      if (process.env.WA_INLINE_DISPATCH === 'true') {
        const result = await launchWhatsAppCampaign(campaign.id, { allowSimulated: Boolean(allow_simulated), workspaceId: wsId });
        return res.json({ success: true, campaign: result });
      }
      const jobId = await enqueueJob(QUEUES.WHATSAPP_CAMPAIGN, { workspaceId: wsId, kind: 'campaign', campaignId: campaign.id, allowSimulated: Boolean(allow_simulated), retryFailedOnly: false });
      return res.json({ success: true, queued: true, jobId, campaign });
    }

    if (scheduled_at) {
      await enqueueJob(
        QUEUES.WHATSAPP_CAMPAIGN,
        { workspaceId: wsId, kind: 'campaign', campaignId: campaign.id, allowSimulated: Boolean(allow_simulated), retryFailedOnly: false },
        { startAfter: new Date(scheduled_at), singletonKey: `wa-camp-${campaign.id}` }
      ).catch(() => {});
    }

    res.json({ success: true, campaign });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/campaigns/:id/send', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const camp = await queryOne('SELECT * FROM whatsapp_campaigns WHERE id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    if (!camp) return res.status(404).json({ success: false, error: 'Campaign not found.' });

    if (process.env.WA_INLINE_DISPATCH === 'true') {
      const campaign = await launchWhatsAppCampaign(camp.id, { allowSimulated: Boolean(req.body?.allow_simulated), workspaceId: wsId });
      return res.json({ success: true, campaign });
    }

    await execute("UPDATE whatsapp_campaigns SET status = 'queued', updated_at = NOW() WHERE id = $1", [camp.id]);
    const jobId = await enqueueJob(QUEUES.WHATSAPP_CAMPAIGN, { workspaceId: wsId, kind: 'campaign', campaignId: camp.id, allowSimulated: Boolean(req.body?.allow_simulated), retryFailedOnly: false });
    res.json({ success: true, queued: true, jobId, campaign: await queryOne('SELECT * FROM whatsapp_campaigns WHERE id = $1', [camp.id]) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/campaigns/:id/retry-failed', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const camp = await queryOne('SELECT * FROM whatsapp_campaigns WHERE id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    if (!camp) return res.status(404).json({ success: false, error: 'Campaign not found.' });

    const jobId = await enqueueJob(QUEUES.WHATSAPP_CAMPAIGN, { workspaceId: wsId, kind: 'campaign', campaignId: camp.id, allowSimulated: Boolean(req.body?.allow_simulated), retryFailedOnly: true });
    res.json({ success: true, queued: true, jobId, campaign: camp });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/campaigns/:id', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    await execute('DELETE FROM whatsapp_campaign_recipients WHERE campaign_id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    await execute('DELETE FROM whatsapp_campaigns WHERE id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// SCHEDULED MESSAGES
// ============================================================================
router.get('/scheduled', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { accountId } = req.query;
    const rows =
      accountId && accountId !== 'all'
        ? await query('SELECT * FROM whatsapp_scheduled_messages WHERE workspace_id = $1 AND account_id = $2 ORDER BY scheduled_at DESC', [wsId, accountId])
        : await query('SELECT * FROM whatsapp_scheduled_messages WHERE workspace_id = $1 ORDER BY scheduled_at DESC', [wsId]);
    res.json({ success: true, scheduled: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/scheduled', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { id, account_id, title = '', target_type = 'contact', recipients = [], message_type = 'text', content = '', media_url = null, interactive = null, template_name = null, template_language = 'en_US', template_params = [], scheduled_at, timezone = 'UTC', recurrence = 'none' } = req.body;
    if (!scheduled_at || (!content && !template_name)) {
      return res.status(400).json({ success: false, error: 'Scheduled date/time and message content or template are required.' });
    }
    const acct = await resolveWhatsAppAccount(account_id, null, wsId);
    if (!acct) return res.status(400).json({ success: false, error: 'Connect a WhatsApp account first.' });

    const cleanRecipients = (Array.isArray(recipients) ? recipients : [recipients])
      .map((r) => formatPhoneNumber(typeof r === 'string' ? r : r?.phone_number))
      .filter(Boolean);
    if (cleanRecipients.length === 0) return res.status(400).json({ success: false, error: 'At least one valid phone number is required.' });

    if (id) {
      await execute(
        `UPDATE whatsapp_scheduled_messages
         SET account_id = $1, title = $2, target_type = $3, recipients_json = $4::jsonb, message_type = $5,
             content = $6, media_url = $7, interactive_json = $8::jsonb, template_name = $9, template_language = $10,
             template_params_json = $11::jsonb, scheduled_at = $12, timezone = $13, recurrence = $14, status = 'pending',
             error_message = NULL, updated_at = NOW()
         WHERE id = $15 AND workspace_id = $16`,
        [acct.id, title, target_type, JSON.stringify(cleanRecipients), message_type, content, media_url, interactive ? JSON.stringify(interactive) : null, template_name, template_language, JSON.stringify(template_params), scheduled_at, timezone, recurrence, id, wsId]
      );
      return res.json({ success: true, scheduled: await queryOne('SELECT * FROM whatsapp_scheduled_messages WHERE id = $1', [id]) });
    }

    const row = await queryOne(
      `INSERT INTO whatsapp_scheduled_messages (
         workspace_id, account_id, title, target_type, recipients_json, message_type, content, media_url,
         interactive_json, template_name, template_language, template_params_json, scheduled_at, timezone, recurrence
       ) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9::jsonb,$10,$11,$12::jsonb,$13::timestamptz,$14,$15)
       RETURNING *`,
      [wsId, acct.id, title || cleanRecipients[0], target_type, JSON.stringify(cleanRecipients), message_type, content, media_url, interactive ? JSON.stringify(interactive) : null, template_name, template_language, JSON.stringify(template_params), scheduled_at, timezone, recurrence]
    );

    await enqueueJob(
      QUEUES.WHATSAPP_CAMPAIGN,
      { workspaceId: wsId, kind: 'scheduled_message', scheduledMessageId: row.id },
      { startAfter: new Date(scheduled_at), singletonKey: `wa-sched-${row.id}` }
    ).catch(() => {});

    res.json({ success: true, scheduled: row });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/scheduled/:id/cancel', async (req, res) => {
  try {
    await execute("UPDATE whatsapp_scheduled_messages SET status = 'cancelled', updated_at = NOW() WHERE id = $1 AND workspace_id = $2", [req.params.id, req.user.workspaceId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/scheduled/:id/retry', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const row = await queryOne('SELECT * FROM whatsapp_scheduled_messages WHERE id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    if (!row) return res.status(404).json({ success: false, error: 'Scheduled message not found.' });
    await execute('UPDATE whatsapp_scheduled_messages SET retry_count = COALESCE(retry_count, 0) + 1 WHERE id = $1', [row.id]);
    await executeScheduledWhatsAppRow(row, { allowSimulated: Boolean(req.body?.allow_simulated) });
    res.json({ success: true, scheduled: await queryOne('SELECT * FROM whatsapp_scheduled_messages WHERE id = $1', [row.id]) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ============================================================================
// FOLLOW-UP SEQUENCES
// ============================================================================
router.get('/followups', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { accountId } = req.query;
    const sequences =
      accountId && accountId !== 'all'
        ? await query('SELECT * FROM whatsapp_followup_sequences WHERE workspace_id = $1 AND account_id = $2 ORDER BY id DESC', [wsId, accountId])
        : await query('SELECT * FROM whatsapp_followup_sequences WHERE workspace_id = $1 ORDER BY id DESC', [wsId]);
    const enrollments = await query('SELECT * FROM whatsapp_followup_enrollments WHERE workspace_id = $1 ORDER BY id DESC LIMIT 50', [wsId]);
    res.json({ success: true, sequences, enrollments });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/followups', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { id, account_id, name, description = '', trigger_event = 'inquiry_no_reply', steps = [], stop_on_reply = true, stop_on_converted = true, stop_on_opt_out = true, respect_business_hours = true, max_followups = 4, min_hours_between = 12, is_enabled = true } = req.body;
    if (!name || !Array.isArray(steps) || steps.length === 0) {
      return res.status(400).json({ success: false, error: 'Sequence name and at least one follow-up step are required.' });
    }
    const acct = await resolveWhatsAppAccount(account_id, null, wsId);
    if (!acct) return res.status(400).json({ success: false, error: 'Connect a WhatsApp Business account first.' });

    if (id) {
      await execute(
        `UPDATE whatsapp_followup_sequences
         SET name = $1, description = $2, trigger_event = $3, steps_json = $4::jsonb, stop_on_reply = $5,
             stop_on_converted = $6, stop_on_opt_out = $7, respect_business_hours = $8,
             max_followups = $9, min_hours_between = $10, is_enabled = $11, updated_at = NOW()
         WHERE id = $12 AND workspace_id = $13`,
        [name.trim(), description, trigger_event, JSON.stringify(steps), stop_on_reply ? 1 : 0, stop_on_converted ? 1 : 0, stop_on_opt_out ? 1 : 0, respect_business_hours ? 1 : 0, max_followups, min_hours_between, is_enabled ? 1 : 0, id, wsId]
      );
      return res.json({ success: true, sequence: await queryOne('SELECT * FROM whatsapp_followup_sequences WHERE id = $1', [id]) });
    }

    const sequence = await queryOne(
      `INSERT INTO whatsapp_followup_sequences (
         workspace_id, account_id, name, description, trigger_event, steps_json,
         stop_on_reply, stop_on_converted, stop_on_opt_out, respect_business_hours,
         max_followups, min_hours_between, is_enabled
       ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [wsId, acct.id, name.trim(), description, trigger_event, JSON.stringify(steps), stop_on_reply ? 1 : 0, stop_on_converted ? 1 : 0, stop_on_opt_out ? 1 : 0, respect_business_hours ? 1 : 0, max_followups, min_hours_between, is_enabled ? 1 : 0]
    );
    res.json({ success: true, sequence });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/followups/:id/enroll', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const seq = await queryOne('SELECT * FROM whatsapp_followup_sequences WHERE id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    if (!seq) return res.status(404).json({ success: false, error: 'Sequence not found.' });
    const contact = await queryOne(
      'SELECT * FROM whatsapp_contacts WHERE workspace_id = $1 AND (id = $2 OR (account_id = $3 AND phone_number = $4))',
      [wsId, req.body.contactId || -1, seq.account_id, formatPhoneNumber(req.body.phone_number || '')]
    );
    if (!contact) return res.status(404).json({ success: false, error: 'Contact not found for this WhatsApp account.' });
    const enrollment = await enrollContactInFollowup(seq.id, contact, req.body.context || {});
    res.json({ success: true, enrollment });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/followups/:id', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    await execute('DELETE FROM whatsapp_followup_enrollments WHERE sequence_id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    await execute('DELETE FROM whatsapp_followup_sequences WHERE id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// NATIVE VISUAL WORKFLOW BUILDER & EXECUTION ENGINE
// ============================================================================
router.get('/workflows', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { accountId } = req.query;
    const workflows =
      accountId && accountId !== 'all'
        ? await query("SELECT * FROM whatsapp_workflows WHERE workspace_id = $1 AND (account_id = $2 OR account_id = '') ORDER BY id DESC", [wsId, accountId])
        : await query('SELECT * FROM whatsapp_workflows WHERE workspace_id = $1 ORDER BY id DESC', [wsId]);
    const runs = await query('SELECT * FROM whatsapp_workflow_runs WHERE workspace_id = $1 ORDER BY id DESC LIMIT 50', [wsId]);
    const logs = await query('SELECT * FROM whatsapp_automation_logs WHERE workspace_id = $1 ORDER BY id DESC LIMIT 80', [wsId]);
    res.json({ success: true, workflows, runs, logs });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/workflows', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { id, account_id = '', name, description = '', trigger_type = 'incoming_message', trigger_config = {}, nodes = [], edges = [], is_enabled = true, is_draft = false } = req.body;
    if (!name) return res.status(400).json({ success: false, error: 'Workflow name is required.' });
    if (id) {
      await execute(
        `UPDATE whatsapp_workflows
         SET account_id = $1, name = $2, description = $3, trigger_type = $4, trigger_config_json = $5::jsonb,
             nodes_json = $6::jsonb, edges_json = $7::jsonb, is_enabled = $8, is_draft = $9, updated_at = NOW()
         WHERE id = $10 AND workspace_id = $11`,
        [account_id, name.trim(), description, trigger_type, JSON.stringify(trigger_config), JSON.stringify(nodes), JSON.stringify(edges), is_enabled ? 1 : 0, is_draft ? 1 : 0, id, wsId]
      );
      return res.json({ success: true, workflow: await queryOne('SELECT * FROM whatsapp_workflows WHERE id = $1 AND workspace_id = $2', [id, wsId]) });
    }

    const workflow = await queryOne(
      `INSERT INTO whatsapp_workflows (workspace_id, account_id, name, description, trigger_type, trigger_config_json, nodes_json, edges_json, is_enabled, is_draft)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9,$10) RETURNING *`,
      [wsId, account_id, name.trim(), description, trigger_type, JSON.stringify(trigger_config), JSON.stringify(nodes), JSON.stringify(edges), is_enabled ? 1 : 0, is_draft ? 1 : 0]
    );
    res.json({ success: true, workflow });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/workflows/:id/toggle', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const wf = await queryOne('SELECT * FROM whatsapp_workflows WHERE id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    if (!wf) return res.status(404).json({ success: false, error: 'Workflow not found.' });
    const next = req.body.is_enabled !== undefined ? (req.body.is_enabled ? 1 : 0) : wf.is_enabled ? 0 : 1;
    await execute('UPDATE whatsapp_workflows SET is_enabled = $1, updated_at = NOW() WHERE id = $2', [next, wf.id]);
    res.json({ success: true, is_enabled: Boolean(next) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/workflows/:id/run', async (req, res) => {
  try {
    const run = await triggerWorkflowById(Number(req.params.id), req.body || {}, { allowSimulated: Boolean(req.body?.allowSimulated), workspaceId: req.user.workspaceId });
    res.json({ success: true, run });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/workflows/runs/:runId/retry', async (req, res) => {
  try {
    const run = await retryWorkflowRun(Number(req.params.runId), { allowSimulated: Boolean(req.body?.allowSimulated) }, req.user.workspaceId);
    res.json({ success: true, run });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/workflows/:id', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    await execute('DELETE FROM whatsapp_workflow_runs WHERE workflow_id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    await execute('DELETE FROM whatsapp_workflows WHERE id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// WHATSAPP FLOWS & E-COMMERCE EVENTS & ANALYTICS
// ============================================================================
router.get('/flows', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { accountId } = req.query;
    const flows =
      accountId && accountId !== 'all'
        ? await query('SELECT * FROM whatsapp_flows WHERE workspace_id = $1 AND account_id = $2 ORDER BY id DESC', [wsId, accountId])
        : await query('SELECT * FROM whatsapp_flows WHERE workspace_id = $1 ORDER BY id DESC', [wsId]);
    const submissions =
      accountId && accountId !== 'all'
        ? await query('SELECT * FROM whatsapp_flow_submissions WHERE workspace_id = $1 AND account_id = $2 ORDER BY id DESC LIMIT 50', [wsId, accountId])
        : await query('SELECT * FROM whatsapp_flow_submissions WHERE workspace_id = $1 ORDER BY id DESC LIMIT 50', [wsId]);
    res.json({ success: true, flows, submissions });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/flows', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { account_id, name, category = 'LEAD_GENERATION', flow_json = {}, endpoint_uri = '' } = req.body;
    if (!name) return res.status(400).json({ success: false, error: 'Flow name is required.' });
    const acct = await resolveWhatsAppAccount(account_id, null, wsId);
    const flow = await queryOne(
      `INSERT INTO whatsapp_flows (workspace_id, account_id, name, category, flow_json, endpoint_uri, status)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,'DRAFT') RETURNING *`,
      [wsId, acct ? acct.id : account_id || 'wa_default', name.trim(), category, typeof flow_json === 'string' ? flow_json : JSON.stringify(flow_json), endpoint_uri]
    );
    res.json({ success: true, flow });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/flows/sync', async (req, res) => {
  try {
    const result = await syncFlowsFromMeta(req.body.accountId, req.user.workspaceId);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/flows/:id/publish', async (req, res) => {
  try {
    const flow = await publishFlowToMeta(req.params.id, req.user.workspaceId);
    res.json({ success: true, flow });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/events/trigger', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { accountId = '', eventType, payload = {}, allowSimulated = false } = req.body;
    if (!eventType) return res.status(400).json({ success: false, error: 'eventType is required.' });
    const result = await triggerApplicationEvent({ accountId, eventType, payload, allowSimulated, workspaceId: wsId });
    await logActivity('whatsapp', 'application_event', 'success', `Processed event "${eventType}" (${result.triggeredWorkflowRuns} workflow runs)`, wsId);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/ecommerce/events', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { accountId } = req.query;
    const events =
      accountId && accountId !== 'all'
        ? await query('SELECT * FROM whatsapp_ecommerce_events WHERE workspace_id = $1 AND account_id = $2 ORDER BY id DESC LIMIT 50', [wsId, accountId])
        : await query('SELECT * FROM whatsapp_ecommerce_events WHERE workspace_id = $1 ORDER BY id DESC LIMIT 50', [wsId]);
    res.json({ success: true, events });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/analytics', async (req, res) => {
  try {
    const { accountId = 'all', days = 30 } = req.query;
    const data = await getWhatsAppAnalytics({ accountId, days: Number(days || 30), workspaceId: req.user.workspaceId });
    res.json({ success: true, analytics: data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
