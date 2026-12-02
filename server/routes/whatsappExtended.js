const express = require('express');
const multer = require('multer');
const path = require('node:path');
const fs = require('node:fs');
const router = express.Router();
const { db, logActivity } = require('../db');
const { formatPhoneNumber, resolveWhatsAppAccount } = require('../services/whatsappAccounts');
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
const sheetUpload = multer({ dest: uploadsDir });

// ============================================================================
// KNOWLEDGE BASE SOURCES
// ============================================================================
router.get('/knowledge', (req, res) => {
  try {
    const { accountId } = req.query;
    const rows = accountId && accountId !== 'all'
      ? db.prepare("SELECT * FROM whatsapp_knowledge_sources WHERE account_id = ? OR account_id = '' ORDER BY id DESC").all(accountId)
      : db.prepare('SELECT * FROM whatsapp_knowledge_sources ORDER BY id DESC').all();
    res.json({ success: true, sources: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/knowledge', (req, res) => {
  try {
    const { id, account_id = '', title, source_type = 'faq', content, tags = '', is_active = true } = req.body;
    if (!title || !content) return res.status(400).json({ success: false, error: 'Title and content are required.' });

    if (id) {
      db.prepare(`
        UPDATE whatsapp_knowledge_sources
        SET account_id = ?, title = ?, source_type = ?, content = ?, tags = ?, is_active = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(account_id, title.trim(), source_type, content, tags, is_active ? 1 : 0, id);
      const updated = db.prepare('SELECT * FROM whatsapp_knowledge_sources WHERE id = ?').get(id);
      return res.json({ success: true, source: updated });
    }

    const info = db.prepare(`
      INSERT INTO whatsapp_knowledge_sources (account_id, title, source_type, content, tags, is_active)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(account_id, title.trim(), source_type, content, tags, is_active ? 1 : 0);
    const created = db.prepare('SELECT * FROM whatsapp_knowledge_sources WHERE id = ?').get(Number(info.lastInsertRowid));
    res.json({ success: true, source: created });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/knowledge/:id', (req, res) => {
  try {
    db.prepare('DELETE FROM whatsapp_knowledge_sources WHERE id = ?').run(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// TEMPLATE MANAGER (LOCAL + META GRAPH API)
// ============================================================================
router.get('/templates', (req, res) => {
  try {
    const { accountId } = req.query;
    const rows = accountId && accountId !== 'all'
      ? db.prepare('SELECT * FROM whatsapp_templates WHERE account_id = ? ORDER BY updated_at DESC').all(accountId)
      : db.prepare('SELECT * FROM whatsapp_templates ORDER BY updated_at DESC').all();
    res.json({ success: true, templates: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/templates', (req, res) => {
  try {
    const {
      id,
      account_id,
      name,
      category = 'UTILITY',
      language = 'en_US',
      header_type = 'NONE',
      header_text = '',
      body_text,
      footer_text = '',
      buttons = []
    } = req.body;

    if (!name || !body_text) return res.status(400).json({ success: false, error: 'Template name and body text are required.' });
    const acct = resolveWhatsAppAccount(account_id);
    const targetAcctId = acct ? acct.id : (account_id || 'wa_default');
    const cleanName = String(name).trim().toLowerCase().replace(/[^a-z0-9_]/g, '_');
    const vars = extractTemplateVariables(body_text);

    if (id) {
      db.prepare(`
        UPDATE whatsapp_templates
        SET name = ?, category = ?, language = ?, header_type = ?, header_text = ?,
            body_text = ?, footer_text = ?, buttons_json = ?, variables_json = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(cleanName, category, language, header_type, header_text, body_text, footer_text, JSON.stringify(buttons), JSON.stringify(vars), id);
      return res.json({ success: true, template: db.prepare('SELECT * FROM whatsapp_templates WHERE id = ?').get(id) });
    }

    db.prepare(`
      INSERT INTO whatsapp_templates (
        account_id, name, category, language, status, header_type, header_text,
        body_text, footer_text, buttons_json, variables_json
      ) VALUES (?, ?, ?, ?, 'LOCAL_DRAFT', ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, name, language) DO UPDATE SET
        category = excluded.category,
        header_type = excluded.header_type,
        header_text = excluded.header_text,
        body_text = excluded.body_text,
        footer_text = excluded.footer_text,
        buttons_json = excluded.buttons_json,
        variables_json = excluded.variables_json,
        updated_at = CURRENT_TIMESTAMP
    `).run(targetAcctId, cleanName, category, language, header_type, header_text, body_text, footer_text, JSON.stringify(buttons), JSON.stringify(vars));

    const tpl = db.prepare('SELECT * FROM whatsapp_templates WHERE account_id = ? AND name = ? AND language = ?').get(targetAcctId, cleanName, language);
    res.json({ success: true, template: tpl });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/templates/sync', async (req, res) => {
  try {
    const result = await syncTemplatesFromMeta(req.body.accountId);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/templates/:id/submit', async (req, res) => {
  try {
    const template = await submitTemplateToMeta(req.params.id);
    res.json({ success: true, template });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/templates/:id', (req, res) => {
  try {
    db.prepare('DELETE FROM whatsapp_templates WHERE id = ?').run(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// CONTACT IMPORT, LISTS & AUDIENCE SEGMENTS
// ============================================================================
router.post('/contacts/import', sheetUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, error: 'CSV or Excel (.xlsx) file is required.' });
    const result = await importWhatsAppContactsFromFile(req.file.path, {
      accountId: req.body.accountId || '',
      listId: req.body.listId || null,
      source: 'spreadsheet_import'
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  } finally {
    if (req.file?.path && fs.existsSync(req.file.path)) {
      try { fs.unlinkSync(req.file.path); } catch {}
    }
  }
});

router.get('/lists', (req, res) => {
  try {
    const { accountId } = req.query;
    const rows = accountId && accountId !== 'all'
      ? db.prepare(`
          SELECT l.*, (SELECT COUNT(*) FROM whatsapp_list_members m WHERE m.list_id = l.id) as member_count
          FROM whatsapp_lists l WHERE l.account_id = ? OR l.account_id = '' ORDER BY l.id DESC
        `).all(accountId)
      : db.prepare(`
          SELECT l.*, (SELECT COUNT(*) FROM whatsapp_list_members m WHERE m.list_id = l.id) as member_count
          FROM whatsapp_lists l ORDER BY l.id DESC
        `).all();
    res.json({ success: true, lists: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/lists', (req, res) => {
  try {
    const { account_id = '', name, description = '', contactIds = [] } = req.body;
    if (!name) return res.status(400).json({ success: false, error: 'List name is required.' });
    const info = db.prepare('INSERT INTO whatsapp_lists (account_id, name, description) VALUES (?, ?, ?)').run(account_id, name.trim(), description);
    const listId = Number(info.lastInsertRowid);
    if (Array.isArray(contactIds)) {
      const ins = db.prepare('INSERT OR IGNORE INTO whatsapp_list_members (list_id, contact_id) VALUES (?, ?)');
      for (const cid of contactIds) ins.run(listId, Number(cid));
    }
    res.json({ success: true, list: db.prepare('SELECT * FROM whatsapp_lists WHERE id = ?').get(listId) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/lists/:id/members', (req, res) => {
  try {
    const { contactIds = [] } = req.body;
    const ins = db.prepare('INSERT OR IGNORE INTO whatsapp_list_members (list_id, contact_id) VALUES (?, ?)');
    for (const cid of contactIds) ins.run(Number(req.params.id), Number(cid));
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/segments', (req, res) => {
  try {
    const { accountId } = req.query;
    const rows = accountId && accountId !== 'all'
      ? db.prepare("SELECT * FROM whatsapp_segments WHERE account_id = ? OR account_id = '' ORDER BY id DESC").all(accountId)
      : db.prepare('SELECT * FROM whatsapp_segments ORDER BY id DESC').all();
    const withCounts = rows.map((s) => ({
      ...s,
      matchedCount: queryAudienceContacts(accountId || s.account_id || 'all', s.rules_json).length
    }));
    res.json({ success: true, segments: withCounts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/segments', (req, res) => {
  try {
    const { account_id = '', name, description = '', rules = {} } = req.body;
    if (!name) return res.status(400).json({ success: false, error: 'Segment name is required.' });
    const info = db.prepare('INSERT INTO whatsapp_segments (account_id, name, description, rules_json) VALUES (?, ?, ?, ?)').run(account_id, name.trim(), description, JSON.stringify(rules));
    const seg = db.prepare('SELECT * FROM whatsapp_segments WHERE id = ?').get(Number(info.lastInsertRowid));
    res.json({ success: true, segment: { ...seg, matchedCount: queryAudienceContacts(account_id || 'all', rules).length } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/audience/preview', (req, res) => {
  try {
    const { accountId = 'all', filter = {}, excludedContactIds = [] } = req.body;
    const matched = queryAudienceContacts(accountId, filter, excludedContactIds);
    res.json({ success: true, count: matched.length, contacts: matched.slice(0, 50) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// BROADCAST CAMPAIGNS
// ============================================================================
router.get('/campaigns', (req, res) => {
  try {
    const { accountId } = req.query;
    const rows = accountId && accountId !== 'all'
      ? db.prepare('SELECT * FROM whatsapp_campaigns WHERE account_id = ? ORDER BY id DESC').all(accountId)
      : db.prepare('SELECT * FROM whatsapp_campaigns ORDER BY id DESC').all();
    res.json({ success: true, campaigns: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/campaigns/:id/recipients', (req, res) => {
  try {
    const rows = db.prepare('SELECT * FROM whatsapp_campaign_recipients WHERE campaign_id = ? ORDER BY id ASC').all(req.params.id);
    res.json({ success: true, recipients: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/campaigns', async (req, res) => {
  try {
    const {
      account_id,
      name,
      message_type = 'text',
      body_text = '',
      media_url = null,
      media_filename = null,
      template_name = null,
      template_language = 'en_US',
      template_params = [],
      interactive = null,
      audience_filter = {},
      excluded_contact_ids = [],
      scheduled_at = null,
      timezone = 'UTC',
      send_now = false,
      allow_simulated = false
    } = req.body;

    if (!name) return res.status(400).json({ success: false, error: 'Campaign name is required.' });
    const acct = resolveWhatsAppAccount(account_id);
    if (!acct) return res.status(400).json({ success: false, error: 'Connect a WhatsApp Business account first.' });

    const initialStatus = scheduled_at && !send_now ? 'scheduled' : 'draft';
    const info = db.prepare(`
      INSERT INTO whatsapp_campaigns (
        account_id, name, status, message_type, body_text, media_url, media_filename,
        template_name, template_language, template_params_json, interactive_json,
        audience_filter_json, excluded_contact_ids_json, scheduled_at, timezone
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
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
    );

    const campaignId = Number(info.lastInsertRowid);
    if (send_now) {
      const result = await launchWhatsAppCampaign(campaignId, { allowSimulated: Boolean(allow_simulated) });
      return res.json({ success: true, campaign: result });
    }

    res.json({ success: true, campaign: db.prepare('SELECT * FROM whatsapp_campaigns WHERE id = ?').get(campaignId) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/campaigns/:id/send', async (req, res) => {
  try {
    const campaign = await launchWhatsAppCampaign(req.params.id, { allowSimulated: Boolean(req.body?.allow_simulated) });
    res.json({ success: true, campaign });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/campaigns/:id/retry-failed', async (req, res) => {
  try {
    const campaign = await launchWhatsAppCampaign(req.params.id, {
      retryFailedOnly: true,
      allowSimulated: Boolean(req.body?.allow_simulated)
    });
    res.json({ success: true, campaign });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/campaigns/:id', (req, res) => {
  try {
    db.prepare('DELETE FROM whatsapp_campaign_recipients WHERE campaign_id = ?').run(req.params.id);
    db.prepare('DELETE FROM whatsapp_campaigns WHERE id = ?').run(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// SCHEDULED MESSAGES
// ============================================================================
router.get('/scheduled', (req, res) => {
  try {
    const { accountId } = req.query;
    const rows = accountId && accountId !== 'all'
      ? db.prepare('SELECT * FROM whatsapp_scheduled_messages WHERE account_id = ? ORDER BY datetime(scheduled_at) DESC').all(accountId)
      : db.prepare('SELECT * FROM whatsapp_scheduled_messages ORDER BY datetime(scheduled_at) DESC').all();
    res.json({ success: true, scheduled: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/scheduled', (req, res) => {
  try {
    const {
      id,
      account_id,
      title = '',
      target_type = 'contact',
      recipients = [],
      message_type = 'text',
      content = '',
      media_url = null,
      interactive = null,
      template_name = null,
      template_language = 'en_US',
      template_params = [],
      scheduled_at,
      timezone = 'UTC',
      recurrence = 'none'
    } = req.body;

    if (!scheduled_at || (!content && !template_name)) {
      return res.status(400).json({ success: false, error: 'Scheduled date/time and message content or template are required.' });
    }
    const acct = resolveWhatsAppAccount(account_id);
    if (!acct) return res.status(400).json({ success: false, error: 'Connect a WhatsApp account first.' });

    const cleanRecipients = (Array.isArray(recipients) ? recipients : [recipients])
      .map((r) => formatPhoneNumber(typeof r === 'string' ? r : r?.phone_number))
      .filter(Boolean);
    if (cleanRecipients.length === 0) return res.status(400).json({ success: false, error: 'At least one valid phone number is required.' });

    if (id) {
      db.prepare(`
        UPDATE whatsapp_scheduled_messages
        SET account_id = ?, title = ?, target_type = ?, recipients_json = ?, message_type = ?,
            content = ?, media_url = ?, interactive_json = ?, template_name = ?, template_language = ?,
            template_params_json = ?, scheduled_at = ?, timezone = ?, recurrence = ?, status = 'pending',
            error_message = NULL, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(
        acct.id, title, target_type, JSON.stringify(cleanRecipients), message_type, content, media_url,
        interactive ? JSON.stringify(interactive) : null, template_name, template_language, JSON.stringify(template_params),
        scheduled_at, timezone, recurrence, id
      );
      return res.json({ success: true, scheduled: db.prepare('SELECT * FROM whatsapp_scheduled_messages WHERE id = ?').get(id) });
    }

    const info = db.prepare(`
      INSERT INTO whatsapp_scheduled_messages (
        account_id, title, target_type, recipients_json, message_type, content, media_url,
        interactive_json, template_name, template_language, template_params_json, scheduled_at, timezone, recurrence
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      acct.id, title || cleanRecipients[0], target_type, JSON.stringify(cleanRecipients), message_type, content, media_url,
      interactive ? JSON.stringify(interactive) : null, template_name, template_language, JSON.stringify(template_params),
      scheduled_at, timezone, recurrence
    );

    res.json({ success: true, scheduled: db.prepare('SELECT * FROM whatsapp_scheduled_messages WHERE id = ?').get(Number(info.lastInsertRowid)) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/scheduled/:id/cancel', (req, res) => {
  try {
    db.prepare("UPDATE whatsapp_scheduled_messages SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/scheduled/:id/retry', async (req, res) => {
  try {
    const row = db.prepare('SELECT * FROM whatsapp_scheduled_messages WHERE id = ?').get(req.params.id);
    if (!row) return res.status(404).json({ success: false, error: 'Scheduled message not found.' });
    db.prepare('UPDATE whatsapp_scheduled_messages SET retry_count = COALESCE(retry_count, 0) + 1 WHERE id = ?').run(row.id);
    await executeScheduledWhatsAppRow(row, { allowSimulated: Boolean(req.body?.allow_simulated) });
    res.json({ success: true, scheduled: db.prepare('SELECT * FROM whatsapp_scheduled_messages WHERE id = ?').get(row.id) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ============================================================================
// FOLLOW-UP SEQUENCES
// ============================================================================
router.get('/followups', (req, res) => {
  try {
    const { accountId } = req.query;
    const sequences = accountId && accountId !== 'all'
      ? db.prepare('SELECT * FROM whatsapp_followup_sequences WHERE account_id = ? ORDER BY id DESC').all(accountId)
      : db.prepare('SELECT * FROM whatsapp_followup_sequences ORDER BY id DESC').all();
    const enrollments = db.prepare('SELECT * FROM whatsapp_followup_enrollments ORDER BY id DESC LIMIT 50').all();
    res.json({ success: true, sequences, enrollments });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/followups', (req, res) => {
  try {
    const {
      id,
      account_id,
      name,
      description = '',
      trigger_event = 'inquiry_no_reply',
      steps = [],
      stop_on_reply = true,
      stop_on_converted = true,
      stop_on_opt_out = true,
      respect_business_hours = true,
      max_followups = 4,
      min_hours_between = 12,
      is_enabled = true
    } = req.body;

    if (!name || !Array.isArray(steps) || steps.length === 0) {
      return res.status(400).json({ success: false, error: 'Sequence name and at least one follow-up step are required.' });
    }
    const acct = resolveWhatsAppAccount(account_id);
    if (!acct) return res.status(400).json({ success: false, error: 'Connect a WhatsApp Business account first.' });

    if (id) {
      db.prepare(`
        UPDATE whatsapp_followup_sequences
        SET name = ?, description = ?, trigger_event = ?, steps_json = ?, stop_on_reply = ?,
            stop_on_converted = ?, stop_on_opt_out = ?, respect_business_hours = ?,
            max_followups = ?, min_hours_between = ?, is_enabled = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(name.trim(), description, trigger_event, JSON.stringify(steps), stop_on_reply ? 1 : 0, stop_on_converted ? 1 : 0, stop_on_opt_out ? 1 : 0, respect_business_hours ? 1 : 0, max_followups, min_hours_between, is_enabled ? 1 : 0, id);
      return res.json({ success: true, sequence: db.prepare('SELECT * FROM whatsapp_followup_sequences WHERE id = ?').get(id) });
    }

    const info = db.prepare(`
      INSERT INTO whatsapp_followup_sequences (
        account_id, name, description, trigger_event, steps_json,
        stop_on_reply, stop_on_converted, stop_on_opt_out, respect_business_hours,
        max_followups, min_hours_between, is_enabled
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(acct.id, name.trim(), description, trigger_event, JSON.stringify(steps), stop_on_reply ? 1 : 0, stop_on_converted ? 1 : 0, stop_on_opt_out ? 1 : 0, respect_business_hours ? 1 : 0, max_followups, min_hours_between, is_enabled ? 1 : 0);

    res.json({ success: true, sequence: db.prepare('SELECT * FROM whatsapp_followup_sequences WHERE id = ?').get(Number(info.lastInsertRowid)) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/followups/:id/enroll', (req, res) => {
  try {
    const seq = db.prepare('SELECT * FROM whatsapp_followup_sequences WHERE id = ?').get(req.params.id);
    if (!seq) return res.status(404).json({ success: false, error: 'Sequence not found.' });
    const contact = db.prepare('SELECT * FROM whatsapp_contacts WHERE id = ? OR (account_id = ? AND phone_number = ?)').get(req.body.contactId || -1, seq.account_id, formatPhoneNumber(req.body.phone_number || ''));
    if (!contact) return res.status(404).json({ success: false, error: 'Contact not found for this WhatsApp account.' });
    const enrollment = enrollContactInFollowup(seq.id, contact, req.body.context || {});
    res.json({ success: true, enrollment });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/followups/:id', (req, res) => {
  try {
    db.prepare('DELETE FROM whatsapp_followup_enrollments WHERE sequence_id = ?').run(req.params.id);
    db.prepare('DELETE FROM whatsapp_followup_sequences WHERE id = ?').run(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// NATIVE VISUAL WORKFLOW BUILDER & EXECUTION ENGINE
// ============================================================================
router.get('/workflows', (req, res) => {
  try {
    const { accountId } = req.query;
    const workflows = accountId && accountId !== 'all'
      ? db.prepare("SELECT * FROM whatsapp_workflows WHERE account_id = ? OR account_id = '' ORDER BY id DESC").all(accountId)
      : db.prepare('SELECT * FROM whatsapp_workflows ORDER BY id DESC').all();
    const runs = db.prepare('SELECT * FROM whatsapp_workflow_runs ORDER BY id DESC LIMIT 50').all();
    const logs = db.prepare('SELECT * FROM whatsapp_automation_logs ORDER BY id DESC LIMIT 80').all();
    res.json({ success: true, workflows, runs, logs });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/workflows', (req, res) => {
  try {
    const {
      id,
      account_id = '',
      name,
      description = '',
      trigger_type = 'incoming_message',
      trigger_config = {},
      nodes = [],
      edges = [],
      is_enabled = true,
      is_draft = false
    } = req.body;

    if (!name) return res.status(400).json({ success: false, error: 'Workflow name is required.' });
    if (id) {
      db.prepare(`
        UPDATE whatsapp_workflows
        SET account_id = ?, name = ?, description = ?, trigger_type = ?, trigger_config_json = ?,
            nodes_json = ?, edges_json = ?, is_enabled = ?, is_draft = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(account_id, name.trim(), description, trigger_type, JSON.stringify(trigger_config), JSON.stringify(nodes), JSON.stringify(edges), is_enabled ? 1 : 0, is_draft ? 1 : 0, id);
      return res.json({ success: true, workflow: db.prepare('SELECT * FROM whatsapp_workflows WHERE id = ?').get(id) });
    }

    const info = db.prepare(`
      INSERT INTO whatsapp_workflows (account_id, name, description, trigger_type, trigger_config_json, nodes_json, edges_json, is_enabled, is_draft)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(account_id, name.trim(), description, trigger_type, JSON.stringify(trigger_config), JSON.stringify(nodes), JSON.stringify(edges), is_enabled ? 1 : 0, is_draft ? 1 : 0);

    res.json({ success: true, workflow: db.prepare('SELECT * FROM whatsapp_workflows WHERE id = ?').get(Number(info.lastInsertRowid)) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/workflows/:id/toggle', (req, res) => {
  try {
    const wf = db.prepare('SELECT * FROM whatsapp_workflows WHERE id = ?').get(req.params.id);
    if (!wf) return res.status(404).json({ success: false, error: 'Workflow not found.' });
    const next = req.body.is_enabled !== undefined ? (req.body.is_enabled ? 1 : 0) : (wf.is_enabled ? 0 : 1);
    db.prepare('UPDATE whatsapp_workflows SET is_enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(next, wf.id);
    res.json({ success: true, is_enabled: Boolean(next) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/workflows/:id/run', async (req, res) => {
  try {
    const run = await triggerWorkflowById(Number(req.params.id), req.body || {}, { allowSimulated: Boolean(req.body?.allowSimulated) });
    res.json({ success: true, run });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/workflows/runs/:runId/retry', async (req, res) => {
  try {
    const run = await retryWorkflowRun(Number(req.params.runId), { allowSimulated: Boolean(req.body?.allowSimulated) });
    res.json({ success: true, run });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/workflows/:id', (req, res) => {
  try {
    db.prepare('DELETE FROM whatsapp_workflow_runs WHERE workflow_id = ?').run(req.params.id);
    db.prepare('DELETE FROM whatsapp_workflows WHERE id = ?').run(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// WHATSAPP FLOWS & FORMS + E-COMMERCE & APPLICATION EVENTS
// ============================================================================
router.get('/flows', (req, res) => {
  try {
    const { accountId } = req.query;
    const flows = accountId && accountId !== 'all'
      ? db.prepare('SELECT * FROM whatsapp_flows WHERE account_id = ? ORDER BY id DESC').all(accountId)
      : db.prepare('SELECT * FROM whatsapp_flows ORDER BY id DESC').all();
    const submissions = accountId && accountId !== 'all'
      ? db.prepare('SELECT * FROM whatsapp_flow_submissions WHERE account_id = ? ORDER BY id DESC LIMIT 50').all(accountId)
      : db.prepare('SELECT * FROM whatsapp_flow_submissions ORDER BY id DESC LIMIT 50').all();
    res.json({ success: true, flows, submissions });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/flows', (req, res) => {
  try {
    const { account_id, name, category = 'LEAD_GENERATION', flow_json = {}, endpoint_uri = '' } = req.body;
    if (!name) return res.status(400).json({ success: false, error: 'Flow name is required.' });
    const acct = resolveWhatsAppAccount(account_id);
    const info = db.prepare(`
      INSERT INTO whatsapp_flows (account_id, name, category, flow_json, endpoint_uri, status)
      VALUES (?, ?, ?, ?, ?, 'DRAFT')
    `).run(acct ? acct.id : (account_id || 'wa_default'), name.trim(), category, typeof flow_json === 'string' ? flow_json : JSON.stringify(flow_json, null, 2), endpoint_uri);
    res.json({ success: true, flow: db.prepare('SELECT * FROM whatsapp_flows WHERE id = ?').get(Number(info.lastInsertRowid)) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/flows/sync', async (req, res) => {
  try {
    const result = await syncFlowsFromMeta(req.body.accountId);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/flows/:id/publish', async (req, res) => {
  try {
    const flow = await publishFlowToMeta(req.params.id);
    res.json({ success: true, flow });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/events/trigger', async (req, res) => {
  try {
    const { accountId = '', eventType, payload = {}, allowSimulated = false } = req.body;
    if (!eventType) return res.status(400).json({ success: false, error: 'eventType is required.' });
    const result = await triggerApplicationEvent({ accountId, eventType, payload, allowSimulated });
    logActivity('whatsapp', 'application_event', 'success', `Processed event "${eventType}" (${result.triggeredWorkflowRuns} workflow runs)`);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/ecommerce/events', (req, res) => {
  try {
    const { accountId } = req.query;
    const events = accountId && accountId !== 'all'
      ? db.prepare('SELECT * FROM whatsapp_ecommerce_events WHERE account_id = ? ORDER BY id DESC LIMIT 50').all(accountId)
      : db.prepare('SELECT * FROM whatsapp_ecommerce_events ORDER BY id DESC LIMIT 50').all();
    res.json({ success: true, events });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// REAL ANALYTICS DASHBOARD
// ============================================================================
router.get('/analytics', (req, res) => {
  try {
    const { accountId = 'all', days = 30 } = req.query;
    const data = getWhatsAppAnalytics({ accountId, days: Number(days || 30) });
    res.json({ success: true, analytics: data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
