const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { db, getSetting, setSetting, logActivity } = require('../db');
const { ensureEmailSchema } = require('../services/emailSchema');
const { encryptSecret } = require('../services/cryptoVault');
const { isWebhookStrictMode, registerWebhookEvent, computeBodyHash } = require('../middleware/webhookSecurity');
const {
  sanitizeAccount,
  logEmailAudit,
  resolveEmailAccount,
  testEmailAccountConnection,
  sendEmailMessage,
  syncEmailAccount,
  downloadMessageAttachment,
  syncMessageFlagsToProvider
} = require('../services/emailService');
const {
  verifySmtpImapConnection,
  getGmailOAuthConfigSummary,
  resolveBackendOrigin,
  resolveGmailRedirectUri,
  testGmailOAuthConfiguration
} = require('../services/emailProviders');
const {
  upsertEmailContact,
  addEmailSuppression,
  recalculateContactScore
} = require('../services/emailContacts');
const {
  generateOrTransformEmail,
  analyzeEmailThreadWithAi,
  generateResponsiveEmailTemplate
} = require('../services/emailAi');
const { triggerAutomationsByEvent, triggerEmailEvent } = require('../services/emailAutomationEngine');
const { recalculateCampaignMetrics } = require('../services/emailCampaigns');
const emailMarketingRouter = require('./emailMarketing');

ensureEmailSchema();

const attachDir = path.join(__dirname, '../../uploads/email_attachments');
if (!fs.existsSync(attachDir)) fs.mkdirSync(attachDir, { recursive: true });

const attachStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, attachDir),
  filename: (req, file, cb) => {
    const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `att_${Date.now()}_${safeName}`);
  }
});

const attachUpload = multer({
  storage: attachStorage,
  limits: { fileSize: 20 * 1024 * 1024 }
});

// 1x1 transparent GIF buffer for open tracking pixel
const TRANSPARENT_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

// ============================================================================
// EMAIL ACCOUNTS (MULTI-ACCOUNT GMAIL, OUTLOOK, SMTP/IMAP)
// ============================================================================
router.get('/accounts', (req, res) => {
  try {
    const accounts = db.prepare('SELECT * FROM email_accounts ORDER BY is_default DESC, created_at DESC').all().map(sanitizeAccount);
    res.json({ success: true, accounts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/accounts/oauth-urls', (req, res) => {
  const baseOrigin = resolveBackendOrigin(req);
  const gmailRedirectUri = resolveGmailRedirectUri(req);
  res.json({
    success: true,
    gmailRedirectUri,
    outlookRedirectUri: `${baseOrigin}/api/auth/outlook/callback`,
    gmailAuthEntry: `${baseOrigin}/api/auth/gmail`,
    outlookAuthEntry: `${baseOrigin}/api/auth/outlook`
  });
});

// ============================================================================
// GMAIL OAUTH CONFIGURATION (SEPARATE FROM YOUTUBE CREDENTIALS)
// ============================================================================
router.get('/gmail/config', (req, res) => {
  try {
    const summary = getGmailOAuthConfigSummary();
    const redirectUri = resolveGmailRedirectUri(req);
    const baseOrigin = resolveBackendOrigin(req);
    res.json({
      success: true,
      config: {
        ...summary,
        redirectUri,
        backendOrigin: baseOrigin,
        requiredScopes: [
          'https://www.googleapis.com/auth/gmail.modify',
          'https://www.googleapis.com/auth/gmail.send',
          'https://www.googleapis.com/auth/userinfo.email',
          'https://www.googleapis.com/auth/userinfo.profile'
        ]
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/gmail/config', (req, res) => {
  try {
    const { clientId, clientSecret, customRedirectUri } = req.body || {};
    if (clientId !== undefined) {
      setSetting('GMAIL_CLIENT_ID', String(clientId).trim());
    }
    if (clientSecret !== undefined && String(clientSecret).trim() && !String(clientSecret).includes('••••')) {
      setSetting('GMAIL_CLIENT_SECRET_ENC', encryptSecret(String(clientSecret).trim()));
      setSetting('GMAIL_CLIENT_SECRET', '');
    }
    if (customRedirectUri !== undefined) {
      const cleaned = String(customRedirectUri).trim();
      if (cleaned && !/^https?:\/\/.+/i.test(cleaned)) {
        return res.status(400).json({ success: false, error: 'Custom Redirect URI must start with http:// or https://' });
      }
      setSetting('GMAIL_REDIRECT_URI', cleaned);
    }
    setSetting('GMAIL_CONFIG_UPDATED_AT', new Date().toISOString());

    const summary = getGmailOAuthConfigSummary();
    const redirectUri = resolveGmailRedirectUri(req);
    logEmailAudit(null, 'user', 'gmail_config_saved', 'settings', null, `Updated Gmail OAuth app configuration (${summary.status})`, 'success');
    res.json({ success: true, config: { ...summary, redirectUri } });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/gmail/config/test', async (req, res) => {
  try {
    const redirectUri = resolveGmailRedirectUri(req);
    const result = await testGmailOAuthConfiguration(redirectUri);
    logEmailAudit(null, 'user', 'gmail_config_tested', 'settings', null, result.message, 'success');
    res.json(result);
  } catch (err) {
    logEmailAudit(null, 'user', 'gmail_config_tested', 'settings', null, err.message, 'failed');
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/gmail/config', (req, res) => {
  try {
    setSetting('GMAIL_CLIENT_ID', '');
    setSetting('GMAIL_CLIENT_SECRET_ENC', '');
    setSetting('GMAIL_CLIENT_SECRET', '');
    setSetting('GMAIL_REDIRECT_URI', '');
    setSetting('GMAIL_CONFIG_UPDATED_AT', '');
    logEmailAudit(null, 'user', 'gmail_config_cleared', 'settings', null, 'Cleared Gmail OAuth application credentials', 'info');
    res.json({ success: true, config: { ...getGmailOAuthConfigSummary(), redirectUri: resolveGmailRedirectUri(req) } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/accounts/smtp', async (req, res) => {
  try {
    const {
      email_address,
      custom_label = '',
      sender_name = '',
      reply_to = '',
      signature_html = '',
      smtp_host,
      smtp_port = 587,
      smtp_secure = false,
      smtp_user,
      smtp_pass,
      imap_host = '',
      imap_port = 993,
      imap_secure = true,
      imap_user = '',
      imap_pass = '',
      daily_limit = 500,
      is_default = false,
      verify = true
    } = req.body;

    if (!email_address || !smtp_host || !smtp_user || !smtp_pass) {
      return res.status(400).json({ success: false, error: 'Email address, SMTP host, SMTP username, and SMTP password are required.' });
    }

    const cleanEmail = String(email_address).trim().toLowerCase();
    const accountId = `em_smtp_${crypto.createHash('md5').update(`${cleanEmail}:${smtp_host}`).digest('hex').slice(0, 12)}`;

    if (verify) {
      await verifySmtpImapConnection({
        smtpHost: smtp_host.trim(),
        smtpPort: Number(smtp_port),
        smtpSecure: Boolean(smtp_secure),
        smtpUser: smtp_user.trim(),
        smtpPass: smtp_pass,
        imapHost: imap_host ? imap_host.trim() : null,
        imapPort: Number(imap_port || 993),
        imapSecure: Boolean(imap_secure),
        imapUser: (imap_user || smtp_user).trim(),
        imapPass: imap_pass || smtp_pass
      });
    }

    if (is_default) {
      db.prepare('UPDATE email_accounts SET is_default = 0').run();
    }

    const existingCount = db.prepare('SELECT COUNT(*) as c FROM email_accounts').get().c;

    db.prepare(`
      INSERT INTO email_accounts (
        id, provider, email_address, display_name, custom_label, sender_name, reply_to, signature_html,
        is_default, daily_limit, smtp_host, smtp_port, smtp_secure, smtp_user, smtp_pass_enc,
        imap_host, imap_port, imap_secure, imap_user, imap_pass_enc, status, last_error, updated_at
      ) VALUES (?, 'smtp_imap', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        custom_label = COALESCE(NULLIF(excluded.custom_label, ''), email_accounts.custom_label),
        sender_name = excluded.sender_name,
        reply_to = excluded.reply_to,
        signature_html = excluded.signature_html,
        daily_limit = excluded.daily_limit,
        smtp_host = excluded.smtp_host,
        smtp_port = excluded.smtp_port,
        smtp_secure = excluded.smtp_secure,
        smtp_user = excluded.smtp_user,
        smtp_pass_enc = excluded.smtp_pass_enc,
        imap_host = excluded.imap_host,
        imap_port = excluded.imap_port,
        imap_secure = excluded.imap_secure,
        imap_user = excluded.imap_user,
        imap_pass_enc = excluded.imap_pass_enc,
        status = 'active',
        last_error = NULL,
        updated_at = CURRENT_TIMESTAMP
    `).run(
      accountId,
      cleanEmail,
      custom_label.trim() || sender_name.trim() || cleanEmail,
      custom_label.trim() || null,
      sender_name.trim() || cleanEmail,
      (reply_to || cleanEmail).trim(),
      signature_html || '',
      is_default || existingCount === 0 ? 1 : 0,
      Number(daily_limit || 500),
      smtp_host.trim(),
      Number(smtp_port || 587),
      smtp_secure ? 1 : 0,
      smtp_user.trim(),
      encryptSecret(smtp_pass),
      imap_host ? imap_host.trim() : null,
      imap_host ? Number(imap_port || 993) : null,
      imap_secure ? 1 : 0,
      imap_host ? (imap_user || smtp_user).trim() : null,
      imap_host ? encryptSecret(imap_pass || smtp_pass) : null
    );

    logActivity('email', 'account_connect', 'success', `Connected SMTP/IMAP account ${cleanEmail}`);
    logEmailAudit(accountId, 'user', 'account_connected', 'email_account', accountId, `Connected SMTP/IMAP (${cleanEmail})`, 'success');

    const saved = db.prepare('SELECT * FROM email_accounts WHERE id = ?').get(accountId);
    res.json({ success: true, account: sanitizeAccount(saved) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.put('/accounts/:id', (req, res) => {
  try {
    const existing = db.prepare('SELECT * FROM email_accounts WHERE id = ?').get(req.params.id);
    if (!existing) return res.status(404).json({ success: false, error: 'Email account not found' });

    const { custom_label, sender_name, reply_to, signature_html, daily_limit, is_default, status } = req.body;
    if (is_default) {
      db.prepare('UPDATE email_accounts SET is_default = 0').run();
    }

    db.prepare(`
      UPDATE email_accounts
      SET custom_label = ?,
          sender_name = ?,
          reply_to = ?,
          signature_html = ?,
          daily_limit = ?,
          is_default = ?,
          status = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      custom_label !== undefined ? (String(custom_label).trim() || null) : existing.custom_label,
      sender_name !== undefined ? String(sender_name).trim() : existing.sender_name,
      reply_to !== undefined ? String(reply_to).trim() : existing.reply_to,
      signature_html !== undefined ? signature_html : existing.signature_html,
      daily_limit !== undefined ? Number(daily_limit) : existing.daily_limit,
      is_default !== undefined ? (is_default ? 1 : 0) : existing.is_default,
      status || existing.status,
      existing.id
    );

    const updated = db.prepare('SELECT * FROM email_accounts WHERE id = ?').get(existing.id);
    res.json({ success: true, account: sanitizeAccount(updated) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/accounts/:id/test', async (req, res) => {
  try {
    const out = await testEmailAccountConnection(req.params.id);
    res.json(out);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/accounts/:id/sync', async (req, res) => {
  try {
    const out = await syncEmailAccount(req.params.id, { maxResults: Number(req.body?.maxResults || 30) });
    res.json({ success: true, ...out });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/accounts/:id', (req, res) => {
  try {
    const id = req.params.id;
    const acc = db.prepare('SELECT email_address FROM email_accounts WHERE id = ?').get(id);
    if (!acc) return res.status(404).json({ success: false, error: 'Email account not found' });

    db.prepare('DELETE FROM email_accounts WHERE id = ?').run(id);
    logEmailAudit(id, 'user', 'account_disconnected', 'email_account', id, `Disconnected ${acc.email_address}`, 'success');
    res.json({ success: true, message: `Disconnected ${acc.email_address}` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// UNIFIED INBOX, THREADS, DRAFTS, SCHEDULED, ATTACHMENTS, CONVERT TO TASK/LEAD
// ============================================================================
router.get('/messages', (req, res) => {
  try {
    const {
      accountId = 'all',
      folder = 'inbox',
      unread = '',
      starred = '',
      urgent = '',
      category = '',
      search = '',
      limit = 80
    } = req.query;

    let sql = `
      SELECT m.*, a.email_address as account_email, COALESCE(NULLIF(a.custom_label, ''), a.display_name) as account_label, a.provider as account_provider
      FROM email_messages m
      LEFT JOIN email_accounts a ON a.id = m.account_id
      WHERE 1=1
    `;
    const params = [];

    if (accountId && accountId !== 'all') {
      sql += ' AND m.account_id = ?';
      params.push(String(accountId));
    }
    if (folder && folder !== 'all') {
      sql += ' AND m.folder = ?';
      params.push(String(folder));
    }
    if (unread === '1' || unread === 'true') sql += ' AND m.is_read = 0';
    if (starred === '1' || starred === 'true') sql += ' AND m.is_starred = 1';
    if (urgent === '1' || urgent === 'true') sql += ' AND m.is_urgent = 1';
    if (category && category !== 'all') {
      sql += ' AND m.ai_category = ?';
      params.push(String(category));
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      sql += ' AND (m.subject LIKE ? OR m.from_email LIKE ? OR m.from_name LIKE ? OR m.to_json LIKE ? OR m.body_text LIKE ?)';
      params.push(q, q, q, q, q);
    }

    sql += ' ORDER BY COALESCE(m.scheduled_at, m.received_at, m.sent_at, m.created_at) DESC LIMIT ?';
    params.push(Math.min(Number(limit || 80), 200));

    const messages = db.prepare(sql).all(...params);
    res.json({ success: true, messages });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/threads/:threadId', (req, res) => {
  try {
    const messages = db.prepare(`
      SELECT m.*, a.email_address as account_email, COALESCE(NULLIF(a.custom_label, ''), a.display_name) as account_label
      FROM email_messages m
      LEFT JOIN email_accounts a ON a.id = m.account_id
      WHERE m.thread_id = ?
      ORDER BY COALESCE(m.received_at, m.sent_at, m.created_at) ASC
    `).all(req.params.threadId);

    const firstInbound = messages.find(m => m.direction === 'inbound') || messages[0];
    let contact = null;
    if (firstInbound?.contact_id) {
      contact = db.prepare('SELECT * FROM email_contacts WHERE id = ?').get(firstInbound.contact_id);
    }
    res.json({ success: true, messages, contact });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/upload-attachment', attachUpload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, error: 'Attachment file required' });
  res.json({
    success: true,
    attachment: {
      attachmentId: req.file.filename,
      filename: req.file.originalname,
      contentType: req.file.mimetype,
      size: req.file.size,
      localPath: req.file.path,
      url: `/uploads/email_attachments/${req.file.filename}`
    }
  });
});

router.get('/messages/:id/attachments/:attachmentId', async (req, res) => {
  try {
    const file = await downloadMessageAttachment(Number(req.params.id), req.params.attachmentId);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `inline; filename="${file.filename.replace(/"/g, '')}"`);
    res.send(file.buffer);
  } catch (err) {
    res.status(404).json({ success: false, error: err.message });
  }
});

router.post('/send', async (req, res) => {
  try {
    const out = await sendEmailMessage({
      accountId: req.body.accountId || null,
      to: req.body.to,
      cc: req.body.cc || [],
      bcc: req.body.bcc || [],
      replyTo: req.body.replyTo || '',
      subject: req.body.subject || '',
      bodyHtml: req.body.bodyHtml || '',
      bodyText: req.body.bodyText || '',
      attachments: req.body.attachments || [],
      inReplyTo: req.body.inReplyTo || null,
      referencesHeader: req.body.referencesHeader || null,
      threadId: req.body.threadId || null,
      providerThreadId: req.body.providerThreadId || null,
      contactId: req.body.contactId || null,
      trackOpens: req.body.trackOpens,
      trackClicks: req.body.trackClicks,
      includeUnsubscribe: Boolean(req.body.includeUnsubscribe),
      scheduledAt: req.body.scheduledAt || null,
      timezone: req.body.timezone || 'UTC',
      isDraft: Boolean(req.body.isDraft),
      draftId: req.body.draftId || null
    });
    res.json(out);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.patch('/messages/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM email_messages WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ success: false, error: 'Message not found' });

    const { is_read, is_starred, is_urgent, folder, assigned_to, internal_notes, scheduled_at } = req.body;
    db.prepare(`
      UPDATE email_messages
      SET is_read = COALESCE(?, is_read),
          is_starred = COALESCE(?, is_starred),
          is_urgent = COALESCE(?, is_urgent),
          folder = COALESCE(?, folder),
          assigned_to = COALESCE(?, assigned_to),
          internal_notes = COALESCE(?, internal_notes),
          scheduled_at = COALESCE(?, scheduled_at),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      is_read !== undefined ? (is_read ? 1 : 0) : null,
      is_starred !== undefined ? (is_starred ? 1 : 0) : null,
      is_urgent !== undefined ? (is_urgent ? 1 : 0) : null,
      folder ?? null,
      assigned_to !== undefined ? assigned_to : null,
      internal_notes !== undefined ? internal_notes : null,
      scheduled_at ?? null,
      id
    );

    await syncMessageFlagsToProvider(id, req.body).catch(() => {});
    res.json({ success: true, message: db.prepare('SELECT * FROM email_messages WHERE id = ?').get(id) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/messages/:id/retry', async (req, res) => {
  try {
    const msg = db.prepare('SELECT * FROM email_messages WHERE id = ?').get(Number(req.params.id));
    if (!msg) return res.status(404).json({ success: false, error: 'Message not found' });
    const out = await sendEmailMessage({
      accountId: msg.account_id,
      to: JSON.parse(msg.to_json || '[]'),
      cc: JSON.parse(msg.cc_json || '[]'),
      bcc: JSON.parse(msg.bcc_json || '[]'),
      replyTo: msg.reply_to,
      subject: msg.subject,
      bodyHtml: msg.body_html,
      bodyText: msg.body_text,
      attachments: JSON.parse(msg.attachments_json || '[]'),
      inReplyTo: msg.in_reply_to,
      referencesHeader: msg.references_header,
      threadId: msg.thread_id,
      contactId: msg.contact_id,
      draftId: msg.id
    });
    res.json(out);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/messages/:id/convert', (req, res) => {
  try {
    const msg = db.prepare('SELECT * FROM email_messages WHERE id = ?').get(Number(req.params.id));
    if (!msg) return res.status(404).json({ success: false, error: 'Message not found' });
    const { target = 'contact', lead_status = 'interested', task_title = '', priority = 'high' } = req.body;

    const targetEmail = msg.direction === 'inbound' ? msg.from_email : (JSON.parse(msg.to_json || '[]')[0]?.email || '');
    const targetName = msg.direction === 'inbound' ? msg.from_name : (JSON.parse(msg.to_json || '[]')[0]?.name || '');

    const { contact } = upsertEmailContact({
      email: targetEmail,
      name: targetName,
      lead_status: target === 'lead' ? lead_status : 'new',
      source: 'email_conversion',
      notes: `Converted from email: "${msg.subject}"`
    });

    db.prepare('UPDATE email_messages SET contact_id = ? WHERE id = ?').run(contact.id, msg.id);

    let task = null;
    if (target === 'task') {
      const info = db.prepare(`
        INSERT INTO email_tasks (title, description, contact_id, email_message_id, priority, assigned_to)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        task_title || `Follow up: ${msg.subject || targetEmail}`,
        msg.snippet || msg.body_text?.slice(0, 300) || '',
        contact.id,
        msg.id,
        priority,
        msg.assigned_to || null
      );
      task = db.prepare('SELECT * FROM email_tasks WHERE id = ?').get(Number(info.lastInsertRowid));
    }

    res.json({ success: true, contact, task });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/messages/:id', (req, res) => {
  const id = Number(req.params.id);
  const msg = db.prepare('SELECT folder FROM email_messages WHERE id = ?').get(id);
  if (!msg) return res.status(404).json({ success: false, error: 'Message not found' });
  if (req.query.permanent === 'true' || msg.folder === 'trash' || msg.folder === 'drafts' || msg.folder === 'scheduled') {
    db.prepare('DELETE FROM email_messages WHERE id = ?').run(id);
  } else {
    db.prepare("UPDATE email_messages SET folder = 'trash', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(id);
  }
  res.json({ success: true });
});

// ============================================================================
// AI EMAIL ASSISTANT ROUTES
// ============================================================================
router.post('/ai/assist', async (req, res) => {
  try {
    let contact = null;
    if (req.body.contactId) {
      const row = db.prepare('SELECT * FROM email_contacts WHERE id = ?').get(Number(req.body.contactId));
      if (row) contact = row;
    }
    let threadHistory = [];
    if (req.body.threadId) {
      threadHistory = db.prepare('SELECT direction, from_name, from_email, subject, body_text, snippet FROM email_messages WHERE thread_id = ? ORDER BY COALESCE(received_at, sent_at, created_at) ASC LIMIT 12')
        .all(req.body.threadId);
    }

    const out = await generateOrTransformEmail({
      ...req.body,
      contact,
      threadHistory
    });
    res.json({ success: true, ...out });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/ai/analyze', async (req, res) => {
  try {
    const { messageId, threadId, createTasks = false } = req.body;
    let targetMsg = messageId ? db.prepare('SELECT * FROM email_messages WHERE id = ?').get(Number(messageId)) : null;
    const effectiveThreadId = threadId || targetMsg?.thread_id;
    let threadMessages = effectiveThreadId
      ? db.prepare('SELECT * FROM email_messages WHERE thread_id = ? ORDER BY COALESCE(received_at, sent_at, created_at) ASC').all(effectiveThreadId)
      : (targetMsg ? [targetMsg] : []);

    if (!targetMsg && threadMessages.length > 0) targetMsg = threadMessages[threadMessages.length - 1];

    const analysis = await analyzeEmailThreadWithAi({
      subject: req.body.subject || targetMsg?.subject || '',
      fromName: req.body.fromName || targetMsg?.from_name || '',
      fromEmail: req.body.fromEmail || targetMsg?.from_email || '',
      bodyText: req.body.bodyText || targetMsg?.body_text || targetMsg?.snippet || '',
      threadMessages
    });

    if (targetMsg) {
      db.prepare(`
        UPDATE email_messages
        SET ai_category = ?, ai_intent = ?, ai_sentiment = ?, ai_summary = ?,
            ai_urgency_score = ?, ai_extracted_json = ?,
            is_urgent = CASE WHEN ? = 1 THEN 1 ELSE is_urgent END,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(
        analysis.category,
        analysis.intent,
        analysis.sentiment,
        analysis.summary,
        analysis.urgencyScore,
        JSON.stringify({ unansweredQuestions: analysis.unansweredQuestions, ...analysis.extracted, suggestedNextSteps: analysis.suggestedNextSteps }),
        analysis.isUrgent ? 1 : 0,
        targetMsg.id
      );

      if (createTasks && analysis.extracted?.followUpActions?.length > 0) {
        const stmt = db.prepare('INSERT INTO email_tasks (title, description, contact_id, email_message_id, priority) VALUES (?, ?, ?, ?, ?)');
        for (const actionText of analysis.extracted.followUpActions.slice(0, 3)) {
          stmt.run(String(actionText).slice(0, 140), `AI extracted from "${targetMsg.subject}"`, targetMsg.contact_id || null, targetMsg.id, analysis.isUrgent ? 'high' : 'medium');
        }
      }
    }

    res.json({ success: true, analysis });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/ai/template', async (req, res) => {
  try {
    const out = await generateResponsiveEmailTemplate(req.body || {});
    res.json({ success: true, template: out });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ============================================================================
// TRACKING PIXEL, CLICK REDIRECT, UNSUBSCRIBE & WEBHOOKS
// ============================================================================
router.get('/track/open/:token.gif', (req, res) => {
  try {
    const token = req.params.token;
    const msg = db.prepare('SELECT id, contact_id, campaign_id FROM email_messages WHERE tracking_token = ?').get(token);
    if (msg) {
      db.prepare('UPDATE email_messages SET opened_at = COALESCE(opened_at, CURRENT_TIMESTAMP), open_count = COALESCE(open_count, 0) + 1 WHERE id = ?')
        .run(msg.id);
      if (msg.contact_id) {
        db.prepare('UPDATE email_contacts SET last_opened_at = CURRENT_TIMESTAMP WHERE id = ?').run(msg.contact_id);
        recalculateContactScore(msg.contact_id);
      }
      if (msg.campaign_id) {
        db.prepare('UPDATE email_campaign_recipients SET opened_at = COALESCE(opened_at, CURRENT_TIMESTAMP) WHERE tracking_token = ?').run(token);
        recalculateCampaignMetrics(msg.campaign_id);
      }
      triggerAutomationsByEvent('email_opened', {
        messageId: msg.id,
        contactId: msg.contact_id,
        campaignId: msg.campaign_id,
        dedupKey: `open_${msg.id}`
      }).catch(() => {});
    }
  } catch {}
  res.setHeader('Content-Type', 'image/gif');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.send(TRANSPARENT_GIF);
});

router.get('/track/click/:token', (req, res) => {
  const rawUrl = String(req.query.url || '');
  if (!/^https?:\/\//i.test(rawUrl)) {
    return res.status(400).send('Invalid destination URL');
  }
  try {
    const token = req.params.token;
    const msg = db.prepare('SELECT id, contact_id, campaign_id FROM email_messages WHERE tracking_token = ?').get(token);
    if (msg) {
      db.prepare('UPDATE email_messages SET clicked_at = COALESCE(clicked_at, CURRENT_TIMESTAMP), click_count = COALESCE(click_count, 0) + 1 WHERE id = ?')
        .run(msg.id);
      if (msg.contact_id) {
        db.prepare('UPDATE email_contacts SET last_clicked_at = CURRENT_TIMESTAMP WHERE id = ?').run(msg.contact_id);
        recalculateContactScore(msg.contact_id);
      }
      if (msg.campaign_id) {
        db.prepare('UPDATE email_campaign_recipients SET clicked_at = COALESCE(clicked_at, CURRENT_TIMESTAMP) WHERE tracking_token = ?').run(token);
        recalculateCampaignMetrics(msg.campaign_id);
      }
      triggerAutomationsByEvent('email_clicked', {
        messageId: msg.id,
        contactId: msg.contact_id,
        campaignId: msg.campaign_id,
        url: rawUrl,
        dedupKey: `click_${msg.id}_${crypto.createHash('md5').update(rawUrl).digest('hex').slice(0, 8)}`
      }).catch(() => {});
    }
  } catch {}
  res.redirect(302, rawUrl);
});

router.get('/unsubscribe/:token?', (req, res) => {
  const token = req.params.token;
  let email = String(req.query.email || '').trim().toLowerCase();
  if (token) {
    const c = db.prepare('SELECT email FROM email_contacts WHERE unsubscribe_token = ?').get(token);
    if (c) email = c.email;
  }
  if (email) {
    addEmailSuppression(email, 'unsubscribed', 'recipient_link');
    logEmailAudit(null, email, 'unsubscribe', 'email_contact', email, 'Unsubscribed via compliance link', 'info');
  }
  res.send(`<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;padding:40px;text-align:center;background:#f8fafc;color:#1e293b;">
    <div style="max-width:460px;margin:40px auto;background:#fff;padding:32px;border-radius:12px;border:1px solid #e2e8f0;">
      <h2 style="margin-top:0;">You are unsubscribed</h2>
      <p>${email ? `<strong>${email}</strong> has been removed from future marketing emails and sequences.` : 'Your email preference has been updated.'}</p>
    </div>
  </body></html>`);
});

router.post('/unsubscribe', (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const added = addEmailSuppression(email, req.body.reason || 'unsubscribed', 'api_request');
  if (!added) return res.status(400).json({ success: false, error: 'Valid email is required' });
  res.json({ success: true, ...added });
});

router.post('/webhooks/:source?', async (req, res) => {
  try {
    const configuredSecret = (getSetting('WEBHOOK_SECRET') || process.env.WEBHOOK_SHARED_SECRET || '').trim();
    const provided = String(req.get('x-webhook-secret') || req.query.secret || '').trim();
    if (configuredSecret) {
      if (provided !== configuredSecret) {
        return res.status(401).json({ success: false, error: 'Invalid webhook secret' });
      }
    } else if (isWebhookStrictMode()) {
      return res.status(401).json({ success: false, error: 'Email webhook secret is not configured.' });
    }
    const replayKey = `em_${req.params.source || 'generic'}_${req.body?.event_id || computeBodyHash(req.rawBody, req.body)}`;
    if (!registerWebhookEvent('email_webhook', replayKey)) {
      return res.json({ success: true, duplicate: true });
    }
    const { eventType = 'webhook_event', email, name, ...rest } = req.body || {};
    if (email) {
      upsertEmailContact({ email, name, source: req.params.source || 'webhook' });
    }
    const autoOut = await triggerAutomationsByEvent(eventType === 'webhook_event' ? 'webhook_event' : eventType, { email, name, source: req.params.source || 'webhook', ...rest });
    const evtOut = await triggerEmailEvent(eventType, { email, name, ...rest });
    res.json({ success: true, automations: autoOut.started, eventNotifications: evtOut.triggered });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Mount campaigns, templates, contacts, automations, sequences, analytics & settings
router.use('/', emailMarketingRouter);

module.exports = router;
