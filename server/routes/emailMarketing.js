const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('node:path');
const fs = require('node:fs');
const { db, getSetting, setSetting } = require('../db');
const { readSpreadsheetMatrix } = require('../services/spreadsheet');
const {
  upsertEmailContact,
  formatContactRow,
  filterContactsBySegment,
  importContactsFromSpreadsheet,
  exportContactsToXlsxBuffer,
  syncCallingAndExternalLeadsToEmailContacts,
  addEmailSuppression,
  removeEmailSuppression
} = require('../services/emailContacts');
const { sendEmailMessage, logEmailAudit } = require('../services/emailService');
const { prepareCampaignRecipients, runCampaignDispatch } = require('../services/emailCampaigns');
const {
  triggerAutomationsByEvent,
  enrollInSequence,
  processDueSequenceEnrollments,
  processSmartFollowUpRules,
  triggerEmailEvent
} = require('../services/emailAutomationEngine');

const uploadsDir = path.join(__dirname, '../../uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const sheetUpload = multer({
  dest: uploadsDir,
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/\.(xlsx|xls|csv)$/i.test(file.originalname)) cb(null, true);
    else cb(new Error('Upload a valid .xlsx or .csv file.'));
  }
});

// ============================================================================
// CONTACTS, LISTS, SEGMENTS, IMPORT / EXPORT & SUPPRESSIONS
// ============================================================================
router.get('/contacts', (req, res) => {
  try {
    const { listId, segmentId, lead_status, consent_status, tag, search } = req.query;
    let rules = {};
    if (segmentId) {
      const seg = db.prepare('SELECT * FROM email_segments WHERE id = ?').get(Number(segmentId));
      if (seg) try { rules = JSON.parse(seg.rules_json || '{}'); } catch {}
    }
    if (lead_status && lead_status !== 'all') rules.lead_status = lead_status;
    if (consent_status && consent_status !== 'all') rules.consent_status = consent_status;
    if (tag) rules.tag = tag;

    const contacts = filterContactsBySegment({
      listId: listId ? Number(listId) : null,
      segmentRules: rules,
      excludeUnsubscribed: false,
      search: search || ''
    });

    res.json({ success: true, contacts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/contacts', async (req, res) => {
  try {
    const out = upsertEmailContact(req.body);
    if (out.created) {
      await triggerAutomationsByEvent('new_contact', { contactId: out.contact.id, email: out.contact.email, name: out.contact.name, company: out.contact.company }).catch(() => {});
    }
    if (req.body.listId) {
      db.prepare('INSERT OR IGNORE INTO email_contact_list_members (list_id, contact_id) VALUES (?, ?)')
        .run(Number(req.body.listId), out.contact.id);
    }
    res.json({ success: true, ...out });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.put('/contacts/:id', async (req, res) => {
  try {
    const existing = db.prepare('SELECT * FROM email_contacts WHERE id = ?').get(Number(req.params.id));
    if (!existing) return res.status(404).json({ success: false, error: 'Contact not found' });

    const prevStatus = existing.lead_status;
    const prevTags = JSON.parse(existing.tags_json || '[]');
    const out = upsertEmailContact({ ...req.body, email: req.body.email || existing.email });

    if (req.body.lead_status && req.body.lead_status !== prevStatus) {
      await triggerAutomationsByEvent('status_changed', { contactId: existing.id, email: existing.email, status: req.body.lead_status }).catch(() => {});
      if (['customer', 'converted'].includes(String(req.body.lead_status).toLowerCase())) {
        db.prepare(`
          UPDATE email_sequence_enrollments
          SET status = 'stopped_converted', stop_reason = 'Contact converted', updated_at = CURRENT_TIMESTAMP
          WHERE contact_id = ? AND status = 'active'
        `).run(existing.id);
      }
    }
    if (Array.isArray(req.body.tags)) {
      const added = req.body.tags.filter(t => !prevTags.includes(t));
      for (const tag of added) {
        await triggerAutomationsByEvent('tag_added', { contactId: existing.id, email: existing.email, tag }).catch(() => {});
      }
    }
    res.json({ success: true, contact: out.contact });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/contacts/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    db.prepare('DELETE FROM email_contact_list_members WHERE contact_id = ?').run(id);
    db.prepare('DELETE FROM email_contacts WHERE id = ?').run(id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/contacts/sync-crm', (req, res) => {
  try {
    const out = syncCallingAndExternalLeadsToEmailContacts();
    res.json({ success: true, ...out });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/contacts/import/inspect', sheetUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, error: 'Spreadsheet file is required' });
    const { rawMatrix, sheetName } = await readSpreadsheetMatrix(req.file.path);
    const headers = rawMatrix[0] || [];
    const previewRows = rawMatrix.slice(1, 6);
    res.json({
      success: true,
      filePath: req.file.path,
      sheetName,
      headers,
      previewRows,
      totalRows: Math.max(0, rawMatrix.length - 1)
    });
  } catch (err) {
    if (req.file?.path && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/contacts/import', sheetUpload.single('file'), async (req, res) => {
  const uploadedPath = req.file?.path || req.body.filePath;
  try {
    if (!uploadedPath) return res.status(400).json({ success: false, error: 'Spreadsheet file or filePath is required' });
    const mapping = typeof req.body.mapping === 'string' ? JSON.parse(req.body.mapping || '{}') : (req.body.mapping || {});
    const tags = typeof req.body.tags === 'string'
      ? req.body.tags.split(',').map(t => t.trim()).filter(Boolean)
      : (Array.isArray(req.body.tags) ? req.body.tags : []);
    const listId = req.body.listId ? Number(req.body.listId) : null;
    const summary = await importContactsFromSpreadsheet(uploadedPath, { mapping, listId, tags });
    logEmailAudit(null, 'user', 'contacts_imported', 'email_contacts', null, `Imported ${summary.created} created, ${summary.updated} updated`, 'success');
    res.json({ success: true, ...summary });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  } finally {
    if (uploadedPath && uploadedPath.startsWith(uploadsDir) && fs.existsSync(uploadedPath)) {
      try { fs.unlinkSync(uploadedPath); } catch {}
    }
  }
});

router.get('/contacts/export', async (req, res) => {
  try {
    const contacts = filterContactsBySegment({
      listId: req.query.listId ? Number(req.query.listId) : null,
      excludeUnsubscribed: false,
      search: req.query.search || ''
    });
    const buffer = await exportContactsToXlsxBuffer(contacts);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="email_contacts.xlsx"');
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Lists & Segments
router.get('/lists', (req, res) => {
  try {
    const lists = db.prepare(`
      SELECT l.*, COUNT(m.contact_id) as member_count
      FROM email_contact_lists l
      LEFT JOIN email_contact_list_members m ON m.list_id = l.id
      GROUP BY l.id
      ORDER BY l.created_at DESC
    `).all();
    res.json({ success: true, lists });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/lists', (req, res) => {
  try {
    const { name, description = '' } = req.body;
    if (!name || !String(name).trim()) return res.status(400).json({ success: false, error: 'List name is required' });
    const info = db.prepare('INSERT INTO email_contact_lists (name, description) VALUES (?, ?)').run(String(name).trim(), description);
    const list = db.prepare('SELECT * FROM email_contact_lists WHERE id = ?').get(Number(info.lastInsertRowid));
    res.json({ success: true, list });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/lists/:id', (req, res) => {
  db.prepare('DELETE FROM email_contact_list_members WHERE list_id = ?').run(Number(req.params.id));
  db.prepare('DELETE FROM email_contact_lists WHERE id = ?').run(Number(req.params.id));
  res.json({ success: true });
});

router.get('/segments', (req, res) => {
  try {
    const segs = db.prepare('SELECT * FROM email_segments ORDER BY created_at DESC').all().map(s => {
      let rules = {};
      try { rules = JSON.parse(s.rules_json || '{}'); } catch {}
      const matching = filterContactsBySegment({ segmentRules: rules, excludeUnsubscribed: false });
      return { ...s, rules, matchingCount: matching.length };
    });
    res.json({ success: true, segments: segs });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/segments', (req, res) => {
  try {
    const { name, description = '', rules = {} } = req.body;
    if (!name || !String(name).trim()) return res.status(400).json({ success: false, error: 'Segment name is required' });
    const info = db.prepare('INSERT INTO email_segments (name, description, rules_json) VALUES (?, ?, ?)')
      .run(String(name).trim(), description, JSON.stringify(rules));
    const segment = db.prepare('SELECT * FROM email_segments WHERE id = ?').get(Number(info.lastInsertRowid));
    res.json({ success: true, segment });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/segments/:id', (req, res) => {
  db.prepare('DELETE FROM email_segments WHERE id = ?').run(Number(req.params.id));
  res.json({ success: true });
});

// Suppressions
router.get('/suppressions', (req, res) => {
  const suppressions = db.prepare('SELECT * FROM email_suppressions ORDER BY created_at DESC LIMIT 200').all();
  res.json({ success: true, suppressions });
});

router.post('/suppressions', (req, res) => {
  try {
    const { email, reason = 'manual', source = 'admin' } = req.body;
    const added = addEmailSuppression(email, reason, source);
    if (!added) return res.status(400).json({ success: false, error: 'Valid email is required' });
    res.json({ success: true, suppression: added });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/suppressions/:email', (req, res) => {
  removeEmailSuppression(req.params.email);
  res.json({ success: true });
});

// ============================================================================
// EMAIL TEMPLATES CRUD
// ============================================================================
router.get('/templates', (req, res) => {
  const { category } = req.query;
  const rows = category && category !== 'all'
    ? db.prepare('SELECT * FROM email_templates WHERE category = ? ORDER BY is_system DESC, updated_at DESC').all(category)
    : db.prepare('SELECT * FROM email_templates ORDER BY is_system DESC, updated_at DESC').all();
  res.json({ success: true, templates: rows });
});

router.post('/templates', (req, res) => {
  try {
    const { name, category = 'general', subject = '', preheader = '', body_html, body_text = '', blocks_json = null, brand_config_json = null } = req.body;
    if (!name || !body_html) return res.status(400).json({ success: false, error: 'Template name and HTML body are required' });
    const info = db.prepare(`
      INSERT INTO email_templates (name, category, subject, preheader, body_html, body_text, blocks_json, brand_config_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      name.trim(),
      category,
      subject,
      preheader,
      body_html,
      body_text || String(body_html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
      blocks_json ? (typeof blocks_json === 'string' ? blocks_json : JSON.stringify(blocks_json)) : null,
      brand_config_json ? (typeof brand_config_json === 'string' ? brand_config_json : JSON.stringify(brand_config_json)) : null
    );
    const template = db.prepare('SELECT * FROM email_templates WHERE id = ?').get(Number(info.lastInsertRowid));
    res.json({ success: true, template });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/templates/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM email_templates WHERE id = ?').get(Number(req.params.id));
  if (!existing) return res.status(404).json({ success: false, error: 'Template not found' });
  const { name, category, subject, preheader, body_html, body_text, blocks_json, brand_config_json } = req.body;
  db.prepare(`
    UPDATE email_templates
    SET name = ?, category = ?, subject = ?, preheader = ?, body_html = ?, body_text = ?,
        blocks_json = COALESCE(?, blocks_json), brand_config_json = COALESCE(?, brand_config_json), updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(
    name ?? existing.name,
    category ?? existing.category,
    subject ?? existing.subject,
    preheader ?? existing.preheader,
    body_html ?? existing.body_html,
    body_text ?? existing.body_text,
    blocks_json ? (typeof blocks_json === 'string' ? blocks_json : JSON.stringify(blocks_json)) : null,
    brand_config_json ? (typeof brand_config_json === 'string' ? brand_config_json : JSON.stringify(brand_config_json)) : null,
    existing.id
  );
  res.json({ success: true, template: db.prepare('SELECT * FROM email_templates WHERE id = ?').get(existing.id) });
});

router.delete('/templates/:id', (req, res) => {
  db.prepare('DELETE FROM email_templates WHERE id = ?').run(Number(req.params.id));
  res.json({ success: true });
});

// ============================================================================
// EMAIL CAMPAIGNS CRUD, DISPATCH, PAUSE/RESUME, TEST, RETRY
// ============================================================================
router.get('/campaigns', (req, res) => {
  const campaigns = db.prepare(`
    SELECT c.*, a.email_address as account_email, COALESCE(NULLIF(a.custom_label, ''), a.display_name) as account_label
    FROM email_campaigns c
    LEFT JOIN email_accounts a ON a.id = c.account_id
    ORDER BY c.created_at DESC
  `).all();
  res.json({ success: true, campaigns });
});

router.post('/campaigns', (req, res) => {
  try {
    const {
      name,
      campaign_type = 'newsletter',
      account_id = null,
      template_id = null,
      subject,
      preheader = '',
      body_html,
      body_text = '',
      list_id = null,
      segment_id = null,
      segment_rules = null,
      exclude_unsubscribed = 1,
      track_opens = 1,
      track_clicks = 1,
      scheduled_at = null,
      repeat_interval = 'none',
      timezone = 'UTC',
      explicit_recipients = null
    } = req.body;

    if (!name || !subject || !body_html) {
      return res.status(400).json({ success: false, error: 'Campaign name, subject, and body_html are required.' });
    }

    const status = scheduled_at ? 'scheduled' : 'draft';
    const info = db.prepare(`
      INSERT INTO email_campaigns (
        name, campaign_type, account_id, template_id, subject, preheader, body_html, body_text,
        list_id, segment_id, segment_rules_json, exclude_unsubscribed, track_opens, track_clicks,
        status, scheduled_at, repeat_interval, timezone
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      name.trim(),
      campaign_type,
      account_id || null,
      template_id ? Number(template_id) : null,
      subject,
      preheader,
      body_html,
      body_text || String(body_html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
      list_id ? Number(list_id) : null,
      segment_id ? Number(segment_id) : null,
      segment_rules ? JSON.stringify(segment_rules) : null,
      exclude_unsubscribed ? 1 : 0,
      track_opens ? 1 : 0,
      track_clicks ? 1 : 0,
      status,
      scheduled_at || null,
      repeat_interval || 'none',
      timezone || 'UTC'
    );

    const campId = Number(info.lastInsertRowid);
    if (explicit_recipients || list_id || segment_id || segment_rules) {
      prepareCampaignRecipients(campId, explicit_recipients);
    }

    res.json({ success: true, campaign: db.prepare('SELECT * FROM email_campaigns WHERE id = ?').get(campId) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.put('/campaigns/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM email_campaigns WHERE id = ?').get(Number(req.params.id));
  if (!existing) return res.status(404).json({ success: false, error: 'Campaign not found' });

  const { name, campaign_type, account_id, subject, preheader, body_html, body_text, list_id, segment_id, segment_rules, exclude_unsubscribed, scheduled_at, repeat_interval, timezone } = req.body;
  db.prepare(`
    UPDATE email_campaigns
    SET name = ?, campaign_type = ?, account_id = ?, subject = ?, preheader = ?, body_html = ?, body_text = ?,
        list_id = ?, segment_id = ?, segment_rules_json = COALESCE(?, segment_rules_json),
        exclude_unsubscribed = ?, scheduled_at = ?, repeat_interval = ?, timezone = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(
    name ?? existing.name,
    campaign_type ?? existing.campaign_type,
    account_id !== undefined ? account_id : existing.account_id,
    subject ?? existing.subject,
    preheader ?? existing.preheader,
    body_html ?? existing.body_html,
    body_text ?? existing.body_text,
    list_id !== undefined ? (list_id ? Number(list_id) : null) : existing.list_id,
    segment_id !== undefined ? (segment_id ? Number(segment_id) : null) : existing.segment_id,
    segment_rules ? JSON.stringify(segment_rules) : null,
    exclude_unsubscribed !== undefined ? (exclude_unsubscribed ? 1 : 0) : existing.exclude_unsubscribed,
    scheduled_at !== undefined ? scheduled_at : existing.scheduled_at,
    repeat_interval ?? existing.repeat_interval,
    timezone ?? existing.timezone,
    existing.id
  );
  res.json({ success: true, campaign: db.prepare('SELECT * FROM email_campaigns WHERE id = ?').get(existing.id) });
});

router.post('/campaigns/:id/duplicate', (req, res) => {
  const c = db.prepare('SELECT * FROM email_campaigns WHERE id = ?').get(Number(req.params.id));
  if (!c) return res.status(404).json({ success: false, error: 'Campaign not found' });
  const info = db.prepare(`
    INSERT INTO email_campaigns (name, campaign_type, account_id, template_id, subject, preheader, body_html, body_text, list_id, segment_id, segment_rules_json, exclude_unsubscribed, track_opens, track_clicks, status, timezone)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?)
  `).run(`${c.name} (Copy)`, c.campaign_type, c.account_id, c.template_id, c.subject, c.preheader, c.body_html, c.body_text, c.list_id, c.segment_id, c.segment_rules_json, c.exclude_unsubscribed, c.track_opens, c.track_clicks, c.timezone);
  res.json({ success: true, campaign: db.prepare('SELECT * FROM email_campaigns WHERE id = ?').get(Number(info.lastInsertRowid)) });
});

router.post('/campaigns/:id/test', async (req, res) => {
  try {
    const camp = db.prepare('SELECT * FROM email_campaigns WHERE id = ?').get(Number(req.params.id));
    if (!camp) return res.status(404).json({ success: false, error: 'Campaign not found' });
    const testEmail = req.body.testEmail;
    if (!testEmail) return res.status(400).json({ success: false, error: 'Test recipient email is required' });

    await sendEmailMessage({
      accountId: req.body.accountId || camp.account_id,
      to: testEmail,
      subject: `[TEST] ${camp.subject}`,
      bodyHtml: camp.body_html,
      bodyText: camp.body_text,
      variables: { name: 'Preview User', first_name: 'Preview', company: 'SocialManager', email: testEmail },
      bypassSuppression: true,
      trackOpens: false,
      trackClicks: false
    });
    res.json({ success: true, message: `Test email sent to ${testEmail}` });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/campaigns/:id/send', async (req, res) => {
  try {
    const campId = Number(req.params.id);
    const { action = 'send_now', scheduled_at = null, explicit_recipients = null } = req.body || {};
    if (explicit_recipients) {
      prepareCampaignRecipients(campId, explicit_recipients);
    } else {
      prepareCampaignRecipients(campId);
    }
    if (action === 'schedule' && scheduled_at) {
      db.prepare("UPDATE email_campaigns SET status = 'scheduled', scheduled_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .run(scheduled_at, campId);
      return res.json({ success: true, campaign: db.prepare('SELECT * FROM email_campaigns WHERE id = ?').get(campId) });
    }
    const result = await runCampaignDispatch(campId, { batchSize: 100 });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/campaigns/:id/pause', (req, res) => {
  db.prepare("UPDATE email_campaigns SET status = 'paused', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(Number(req.params.id));
  res.json({ success: true });
});

router.post('/campaigns/:id/resume', async (req, res) => {
  try {
    const out = await runCampaignDispatch(Number(req.params.id), { batchSize: 100 });
    res.json({ success: true, ...out });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/campaigns/:id/retry-failed', async (req, res) => {
  try {
    const out = await runCampaignDispatch(Number(req.params.id), { batchSize: 100, onlyFailed: true });
    res.json({ success: true, ...out });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/campaigns/:id/recipients', (req, res) => {
  const recipients = db.prepare('SELECT * FROM email_campaign_recipients WHERE campaign_id = ? ORDER BY id DESC LIMIT 500').all(Number(req.params.id));
  res.json({ success: true, recipients });
});

router.delete('/campaigns/:id', (req, res) => {
  const id = Number(req.params.id);
  db.prepare('DELETE FROM email_campaign_recipients WHERE campaign_id = ?').run(id);
  db.prepare('DELETE FROM email_campaigns WHERE id = ?').run(id);
  res.json({ success: true });
});

// ============================================================================
// NATIVE VISUAL AUTOMATION BUILDER ROUTES
// ============================================================================
router.get('/automations', (req, res) => {
  const automations = db.prepare('SELECT * FROM email_automations ORDER BY created_at DESC').all().map(a => ({
    ...a,
    triggerConfig: JSON.parse(a.trigger_config_json || '{}'),
    nodes: JSON.parse(a.nodes_json || '[]'),
    edges: JSON.parse(a.edges_json || '[]')
  }));
  const runs = db.prepare('SELECT * FROM email_automation_runs ORDER BY created_at DESC LIMIT 40').all();
  res.json({ success: true, automations, runs });
});

router.post('/automations', (req, res) => {
  try {
    const { name, description = '', trigger_type, triggerConfig = {}, nodes = [], edges = [], account_id = null, is_active = 1 } = req.body;
    if (!name || !trigger_type) return res.status(400).json({ success: false, error: 'Automation name and trigger_type are required.' });
    const info = db.prepare(`
      INSERT INTO email_automations (name, description, trigger_type, trigger_config_json, nodes_json, edges_json, account_id, is_active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(name.trim(), description, trigger_type, JSON.stringify(triggerConfig), JSON.stringify(nodes), JSON.stringify(edges), account_id || null, is_active ? 1 : 0);
    res.json({ success: true, automation: db.prepare('SELECT * FROM email_automations WHERE id = ?').get(Number(info.lastInsertRowid)) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.put('/automations/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM email_automations WHERE id = ?').get(Number(req.params.id));
  if (!existing) return res.status(404).json({ success: false, error: 'Automation not found' });
  const { name, description, trigger_type, triggerConfig, nodes, edges, account_id, is_active } = req.body;
  db.prepare(`
    UPDATE email_automations
    SET name = ?, description = ?, trigger_type = ?, trigger_config_json = COALESCE(?, trigger_config_json),
        nodes_json = COALESCE(?, nodes_json), edges_json = COALESCE(?, edges_json),
        account_id = COALESCE(?, account_id), is_active = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(
    name ?? existing.name,
    description ?? existing.description,
    trigger_type ?? existing.trigger_type,
    triggerConfig ? JSON.stringify(triggerConfig) : null,
    nodes ? JSON.stringify(nodes) : null,
    edges ? JSON.stringify(edges) : null,
    account_id !== undefined ? account_id : existing.account_id,
    is_active !== undefined ? (is_active ? 1 : 0) : existing.is_active,
    existing.id
  );
  res.json({ success: true, automation: db.prepare('SELECT * FROM email_automations WHERE id = ?').get(existing.id) });
});

router.post('/automations/:id/toggle', (req, res) => {
  const existing = db.prepare('SELECT * FROM email_automations WHERE id = ?').get(Number(req.params.id));
  if (!existing) return res.status(404).json({ success: false, error: 'Automation not found' });
  const next = req.body.is_active !== undefined ? (req.body.is_active ? 1 : 0) : (existing.is_active ? 0 : 1);
  db.prepare('UPDATE email_automations SET is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(next, existing.id);
  res.json({ success: true, is_active: next });
});

router.post('/automations/:id/trigger', async (req, res) => {
  try {
    const wf = db.prepare('SELECT * FROM email_automations WHERE id = ?').get(Number(req.params.id));
    if (!wf) return res.status(404).json({ success: false, error: 'Automation not found' });
    const out = await triggerAutomationsByEvent(wf.trigger_type, req.body || {});
    res.json({ success: true, ...out });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/automations/:id', (req, res) => {
  const id = Number(req.params.id);
  db.prepare('DELETE FROM email_automation_runs WHERE automation_id = ?').run(id);
  db.prepare('DELETE FROM email_automations WHERE id = ?').run(id);
  res.json({ success: true });
});

// ============================================================================
// AUTOMATED SEQUENCES (DRIP) ROUTES
// ============================================================================
router.get('/sequences', (req, res) => {
  const sequences = db.prepare('SELECT * FROM email_sequences ORDER BY created_at DESC').all().map(s => ({
    ...s,
    steps: db.prepare('SELECT * FROM email_sequence_steps WHERE sequence_id = ? ORDER BY step_order ASC').all(s.id),
    enrollments: db.prepare('SELECT * FROM email_sequence_enrollments WHERE sequence_id = ? ORDER BY created_at DESC LIMIT 50').all(s.id)
  }));
  res.json({ success: true, sequences });
});

router.post('/sequences', (req, res) => {
  try {
    const {
      name, sequence_type = 'nurture', account_id = null, description = '',
      stop_on_reply = 1, stop_on_converted = 1, stop_on_unsubscribe = 1,
      quiet_hours_start = '21:00', quiet_hours_end = '08:00', timezone = 'UTC', max_followups = 5,
      steps = []
    } = req.body;
    if (!name) return res.status(400).json({ success: false, error: 'Sequence name is required' });

    const info = db.prepare(`
      INSERT INTO email_sequences (name, sequence_type, account_id, description, stop_on_reply, stop_on_converted, stop_on_unsubscribe, quiet_hours_start, quiet_hours_end, timezone, max_followups)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(name.trim(), sequence_type, account_id || null, description, stop_on_reply ? 1 : 0, stop_on_converted ? 1 : 0, stop_on_unsubscribe ? 1 : 0, quiet_hours_start, quiet_hours_end, timezone, Number(max_followups || 5));

    const seqId = Number(info.lastInsertRowid);
    const insertStep = db.prepare(`
      INSERT INTO email_sequence_steps (sequence_id, step_order, delay_value, delay_unit, subject, body_html, body_text, template_id, use_ai, ai_prompt, condition_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    (steps || []).forEach((st, idx) => {
      insertStep.run(
        seqId,
        st.step_order ?? idx + 1,
        Number(st.delay_value ?? 1),
        st.delay_unit || 'days',
        st.subject || `Step ${idx + 1}`,
        st.body_html || '<p>Hello {{name}}</p>',
        st.body_text || '',
        st.template_id ? Number(st.template_id) : null,
        st.use_ai ? 1 : 0,
        st.ai_prompt || '',
        JSON.stringify(st.condition || {})
      );
    });

    res.json({ success: true, sequence: db.prepare('SELECT * FROM email_sequences WHERE id = ?').get(seqId) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/sequences/:id/enroll', async (req, res) => {
  try {
    const seqId = Number(req.params.id);
    const { contacts = [], email = '', accountId = null, startImmediately = true } = req.body;
    const targets = Array.isArray(contacts) && contacts.length > 0 ? contacts : (email ? [{ email }] : []);
    if (targets.length === 0) return res.status(400).json({ success: false, error: 'Provide contact email(s) to enroll.' });

    const enrolled = [];
    for (const t of targets) {
      enrolled.push(enrollInSequence(seqId, t, { accountId, startImmediately }));
    }
    if (startImmediately) {
      await processDueSequenceEnrollments();
    }
    res.json({ success: true, enrolledCount: enrolled.length, enrollments: enrolled });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/sequences/:id/toggle', (req, res) => {
  const existing = db.prepare('SELECT * FROM email_sequences WHERE id = ?').get(Number(req.params.id));
  if (!existing) return res.status(404).json({ success: false, error: 'Sequence not found' });
  const next = req.body.is_active !== undefined ? (req.body.is_active ? 1 : 0) : (existing.is_active ? 0 : 1);
  db.prepare('UPDATE email_sequences SET is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(next, existing.id);
  res.json({ success: true, is_active: next });
});

router.delete('/sequences/:id', (req, res) => {
  const id = Number(req.params.id);
  db.prepare('DELETE FROM email_sequence_enrollments WHERE sequence_id = ?').run(id);
  db.prepare('DELETE FROM email_sequence_steps WHERE sequence_id = ?').run(id);
  db.prepare('DELETE FROM email_sequences WHERE id = ?').run(id);
  res.json({ success: true });
});

// ============================================================================
// FOLLOW-UP ENGINE ROUTES
// ============================================================================
router.get('/followups', (req, res) => {
  const rules = db.prepare('SELECT * FROM email_followup_rules ORDER BY created_at DESC').all();
  res.json({ success: true, rules });
});

router.post('/followups', (req, res) => {
  try {
    const { name, scenario = 'no_reply', account_id = null, delay_hours = 48, max_followups = 3, subject_template, body_template, use_ai = 0, ai_instructions = '', stop_on_reply = 1, stop_on_converted = 1, working_hours_only = 1 } = req.body;
    if (!name || !subject_template || !body_template) {
      return res.status(400).json({ success: false, error: 'Name, subject template, and body template are required.' });
    }
    const info = db.prepare(`
      INSERT INTO email_followup_rules (name, scenario, account_id, delay_hours, max_followups, subject_template, body_template, use_ai, ai_instructions, stop_on_reply, stop_on_converted, working_hours_only)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(name.trim(), scenario, account_id || null, Number(delay_hours || 48), Number(max_followups || 3), subject_template, body_template, use_ai ? 1 : 0, ai_instructions, stop_on_reply ? 1 : 0, stop_on_converted ? 1 : 0, working_hours_only ? 1 : 0);
    res.json({ success: true, rule: db.prepare('SELECT * FROM email_followup_rules WHERE id = ?').get(Number(info.lastInsertRowid)) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/followups/run', async (req, res) => {
  try {
    const out = await processSmartFollowUpRules();
    res.json({ success: true, ...out });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/followups/:id', (req, res) => {
  db.prepare('DELETE FROM email_followup_rules WHERE id = ?').run(Number(req.params.id));
  res.json({ success: true });
});

// ============================================================================
// EVENT NOTIFICATIONS, TASKS, ANALYTICS, LOGS & SETTINGS
// ============================================================================
router.get('/event-rules', (req, res) => {
  const rules = db.prepare('SELECT * FROM email_event_rules ORDER BY id ASC').all();
  res.json({ success: true, rules });
});

router.post('/event-rules', (req, res) => {
  try {
    const { name, event_type, account_id = null, recipient_mode = 'contact', recipient_email = '', subject_template, body_html_template, is_enabled = 1 } = req.body;
    if (!name || !event_type || !subject_template || !body_html_template) {
      return res.status(400).json({ success: false, error: 'Name, event_type, subject_template, and body_html_template are required.' });
    }
    const info = db.prepare(`
      INSERT INTO email_event_rules (name, event_type, account_id, recipient_mode, recipient_email, subject_template, body_html_template, is_enabled)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(name.trim(), event_type, account_id || null, recipient_mode, recipient_email, subject_template, body_html_template, is_enabled ? 1 : 0);
    res.json({ success: true, rule: db.prepare('SELECT * FROM email_event_rules WHERE id = ?').get(Number(info.lastInsertRowid)) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.put('/event-rules/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM email_event_rules WHERE id = ?').get(Number(req.params.id));
  if (!existing) return res.status(404).json({ success: false, error: 'Event rule not found' });
  const { name, event_type, account_id, recipient_mode, recipient_email, subject_template, body_html_template, is_enabled } = req.body;
  db.prepare(`
    UPDATE email_event_rules
    SET name = ?, event_type = ?, account_id = ?, recipient_mode = ?, recipient_email = ?,
        subject_template = ?, body_html_template = ?, is_enabled = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(
    name ?? existing.name,
    event_type ?? existing.event_type,
    account_id !== undefined ? account_id : existing.account_id,
    recipient_mode ?? existing.recipient_mode,
    recipient_email ?? existing.recipient_email,
    subject_template ?? existing.subject_template,
    body_html_template ?? existing.body_html_template,
    is_enabled !== undefined ? (is_enabled ? 1 : 0) : existing.is_enabled,
    existing.id
  );
  res.json({ success: true, rule: db.prepare('SELECT * FROM email_event_rules WHERE id = ?').get(existing.id) });
});

router.post('/event-rules/trigger', async (req, res) => {
  try {
    const { eventType, payload = {} } = req.body;
    if (!eventType) return res.status(400).json({ success: false, error: 'eventType is required' });
    const out = await triggerEmailEvent(eventType, payload);
    res.json({ success: true, ...out });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/event-rules/:id', (req, res) => {
  db.prepare('DELETE FROM email_event_rules WHERE id = ?').run(Number(req.params.id));
  res.json({ success: true });
});

// Tasks
router.get('/tasks', (req, res) => {
  const tasks = db.prepare(`
    SELECT t.*, c.email as contact_email, c.name as contact_name
    FROM email_tasks t
    LEFT JOIN email_contacts c ON c.id = t.contact_id
    ORDER BY t.created_at DESC LIMIT 200
  `).all();
  res.json({ success: true, tasks });
});

router.post('/tasks', (req, res) => {
  const { title, description = '', contact_id = null, email_message_id = null, priority = 'medium', assigned_to = null, due_date = null } = req.body;
  if (!title) return res.status(400).json({ success: false, error: 'Task title is required' });
  const info = db.prepare(`
    INSERT INTO email_tasks (title, description, contact_id, email_message_id, priority, assigned_to, due_date)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(title.trim(), description, contact_id || null, email_message_id || null, priority, assigned_to, due_date);
  res.json({ success: true, task: db.prepare('SELECT * FROM email_tasks WHERE id = ?').get(Number(info.lastInsertRowid)) });
});

router.patch('/tasks/:id', (req, res) => {
  const { status, priority, assigned_to } = req.body;
  db.prepare(`
    UPDATE email_tasks
    SET status = COALESCE(?, status), priority = COALESCE(?, priority), assigned_to = COALESCE(?, assigned_to), updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(status ?? null, priority ?? null, assigned_to ?? null, Number(req.params.id));
  res.json({ success: true });
});

router.delete('/tasks/:id', (req, res) => {
  db.prepare('DELETE FROM email_tasks WHERE id = ?').run(Number(req.params.id));
  res.json({ success: true });
});

// Delivery & Audit Logs
router.get('/delivery-logs', (req, res) => {
  const logs = db.prepare('SELECT * FROM email_delivery_logs ORDER BY created_at DESC LIMIT 150').all();
  res.json({ success: true, logs });
});

router.get('/audit-logs', (req, res) => {
  const logs = db.prepare('SELECT * FROM email_audit_logs ORDER BY created_at DESC LIMIT 150').all();
  res.json({ success: true, logs });
});

// Real Analytics & Reports
router.get('/analytics', (req, res) => {
  try {
    const accountFilter = req.query.accountId && req.query.accountId !== 'all' ? String(req.query.accountId) : null;
    const whereAcct = accountFilter ? 'WHERE account_id = ?' : '';
    const params = accountFilter ? [accountFilter] : [];

    const msgStats = db.prepare(`
      SELECT
        SUM(CASE WHEN direction = 'outbound' AND status IN ('sent', 'delivered') THEN 1 ELSE 0 END) as totalSent,
        SUM(CASE WHEN direction = 'outbound' AND status = 'failed' THEN 1 ELSE 0 END) as totalFailed,
        SUM(CASE WHEN direction = 'outbound' AND (status = 'bounced' OR bounced_at IS NOT NULL) THEN 1 ELSE 0 END) as totalBounced,
        SUM(CASE WHEN direction = 'outbound' AND opened_at IS NOT NULL THEN 1 ELSE 0 END) as uniqueOpens,
        SUM(CASE WHEN direction = 'outbound' AND clicked_at IS NOT NULL THEN 1 ELSE 0 END) as uniqueClicks,
        SUM(CASE WHEN direction = 'outbound' AND replied_at IS NOT NULL THEN 1 ELSE 0 END) as uniqueReplies
      FROM email_messages
      ${whereAcct}
    `).get(...params);

    const totalUnsubscribed = db.prepare("SELECT COUNT(*) as c FROM email_contacts WHERE consent_status = 'unsubscribed'").get().c;
    const totalContacts = db.prepare('SELECT COUNT(*) as c FROM email_contacts').get().c;
    const convertedContacts = db.prepare("SELECT COUNT(*) as c FROM email_contacts WHERE lead_status IN ('customer', 'converted')").get().c;

    const topCampaigns = db.prepare('SELECT id, name, campaign_type, status, total_recipients, sent_count, delivered_count, failed_count, open_count, click_count, reply_count, bounce_count FROM email_campaigns ORDER BY sent_count DESC, created_at DESC LIMIT 10').all();
    const sequenceStats = db.prepare('SELECT id, name, sequence_type, enrolled_count, completed_count, replied_count, is_active FROM email_sequences ORDER BY enrolled_count DESC LIMIT 10').all();
    const automationStats = db.prepare('SELECT id, name, trigger_type, run_count, last_run_at, is_active FROM email_automations ORDER BY run_count DESC LIMIT 10').all();

    const dailySeries = db.prepare(`
      SELECT substr(COALESCE(sent_at, created_at), 1, 10) as day,
             SUM(CASE WHEN status IN ('sent', 'delivered') THEN 1 ELSE 0 END) as sent,
             SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed,
             SUM(CASE WHEN opened_at IS NOT NULL THEN 1 ELSE 0 END) as opens
      FROM email_messages
      WHERE direction = 'outbound' ${accountFilter ? 'AND account_id = ?' : ''}
      GROUP BY day
      ORDER BY day DESC
      LIMIT 30
    `).all(...params).reverse();

    const sent = Number(msgStats?.totalSent || 0);
    const bounced = Number(msgStats?.totalBounced || 0);
    const delivered = Math.max(0, sent - bounced);

    res.json({
      success: true,
      overview: {
        totalSent: sent,
        delivered,
        failed: Number(msgStats?.totalFailed || 0),
        bounced,
        opens: Number(msgStats?.uniqueOpens || 0),
        clicks: Number(msgStats?.uniqueClicks || 0),
        replies: Number(msgStats?.uniqueReplies || 0),
        unsubscribes: totalUnsubscribed,
        totalContacts,
        convertedContacts,
        conversionRate: totalContacts > 0 ? Number(((convertedContacts / totalContacts) * 100).toFixed(1)) : 0
      },
      trackingNotice: 'Sent, failed, reply, and unsubscribe metrics are exact DB/provider counts. Opens and clicks reflect tracking pixel/redirect requests when tracking is enabled; Apple Mail Privacy Protection or image-blocking clients can under/over-report pixel opens.',
      topCampaigns,
      sequenceStats,
      automationStats,
      dailySeries
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Email Settings
router.get('/settings', (req, res) => {
  res.json({
    success: true,
    settings: {
      EMAIL_AI_PROVIDER: getSetting('EMAIL_AI_PROVIDER') || 'auto',
      EMAIL_AI_MODEL: getSetting('EMAIL_AI_MODEL') || '',
      EMAIL_AI_DEFAULT_TONE: getSetting('EMAIL_AI_DEFAULT_TONE') || 'professional',
      EMAIL_AI_CUSTOM_INSTRUCTIONS: getSetting('EMAIL_AI_CUSTOM_INSTRUCTIONS') || '',
      EMAIL_TRACK_OPENS: getSetting('EMAIL_TRACK_OPENS') || '1',
      EMAIL_TRACK_CLICKS: getSetting('EMAIL_TRACK_CLICKS') || '1',
      EMAIL_BUSINESS_HOURS_START: getSetting('EMAIL_BUSINESS_HOURS_START') || '09:00',
      EMAIL_BUSINESS_HOURS_END: getSetting('EMAIL_BUSINESS_HOURS_END') || '18:00',
      EMAIL_DEFAULT_TIMEZONE: getSetting('EMAIL_DEFAULT_TIMEZONE') || 'UTC',
      EMAIL_DAILY_SEND_LIMIT: getSetting('EMAIL_DAILY_SEND_LIMIT') || '500',
      EMAIL_AUTO_CREATE_CONTACTS: getSetting('EMAIL_AUTO_CREATE_CONTACTS') || '1',
      EMAIL_INCLUDE_UNSUBSCRIBE_DEFAULT: getSetting('EMAIL_INCLUDE_UNSUBSCRIBE_DEFAULT') || '1',
      MICROSOFT_CLIENT_ID: getSetting('MICROSOFT_CLIENT_ID') || '',
      MICROSOFT_TENANT_ID: getSetting('MICROSOFT_TENANT_ID') || 'common',
      hasMicrosoftSecret: Boolean(getSetting('MICROSOFT_CLIENT_SECRET') || process.env.MICROSOFT_CLIENT_SECRET),
      hasGoogleCredentials: Boolean((getSetting('GOOGLE_CLIENT_ID') || process.env.GOOGLE_CLIENT_ID) && (getSetting('GOOGLE_CLIENT_SECRET') || process.env.GOOGLE_CLIENT_SECRET))
    }
  });
});

router.post('/settings', (req, res) => {
  const allowed = [
    'EMAIL_AI_PROVIDER',
    'EMAIL_AI_MODEL',
    'EMAIL_AI_DEFAULT_TONE',
    'EMAIL_AI_CUSTOM_INSTRUCTIONS',
    'EMAIL_TRACK_OPENS',
    'EMAIL_TRACK_CLICKS',
    'EMAIL_BUSINESS_HOURS_START',
    'EMAIL_BUSINESS_HOURS_END',
    'EMAIL_DEFAULT_TIMEZONE',
    'EMAIL_DAILY_SEND_LIMIT',
    'EMAIL_AUTO_CREATE_CONTACTS',
    'EMAIL_INCLUDE_UNSUBSCRIBE_DEFAULT',
    'MICROSOFT_CLIENT_ID',
    'MICROSOFT_CLIENT_SECRET',
    'MICROSOFT_TENANT_ID'
  ];
  for (const key of allowed) {
    if (req.body[key] !== undefined && (key !== 'MICROSOFT_CLIENT_SECRET' || String(req.body[key]).trim() !== '')) {
      setSetting(key, req.body[key]);
    }
  }
  logEmailAudit(null, 'user', 'email_settings_updated', 'settings', null, 'Updated email preferences', 'success');
  res.json({ success: true });
});

module.exports = router;
