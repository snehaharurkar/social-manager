const express = require('express');
const { requireNumericParams } = require('../middleware/validateParams');
const router = express.Router();
const multer = require('multer');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { query, queryOne, execute, parseJsonField, getSetting, setSetting, logActivity } = require('../db');
const { DEFAULT_WORKSPACE_ID } = require('../services/requestContext');
const { ensureEmailSchema } = require('../services/emailSchema');
const { encryptSecret, decryptSecret } = require('../services/cryptoVault');
const { isWebhookStrictMode, safeEqualStrings, computeBodyHash, persistWebhookOutboxEvent } = require('../middleware/webhookSecurity');
const {
  sanitizeAccount,
  logEmailAudit,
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
  resolveOutlookRedirectUri,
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
const { triggerAutomationsByEvent } = require('../services/emailAutomationEngine');
const { recalculateCampaignMetrics } = require('../services/emailCampaigns');
const emailMarketingRouter = require('./emailMarketing');
const { saveUploadedMedia } = require('../services/mediaStorage');
const { getWorkspaceScopedUploadDir } = require('../services/pathSecurity');
const { assertSafePublicHostname } = require('../services/ssrfGuard');

const MAX_EMAIL_ATTACHMENT_FILES = 10;
const MAX_EMAIL_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MB total batch cap

const attachStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, getWorkspaceScopedUploadDir(req.user?.workspaceId, 'email_attachments')),
  filename: (req, file, cb) => {
    const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `att_${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${safeName}`);
  }
});

const attachUpload = multer({
  storage: attachStorage,
  limits: { fileSize: 20 * 1024 * 1024, files: MAX_EMAIL_ATTACHMENT_FILES }
});

const TRANSPARENT_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

// ============================================================================
// EMAIL ACCOUNTS
// ============================================================================
router.get('/accounts', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    await ensureEmailSchema(wsId);
    const rows = await query('SELECT * FROM email_accounts WHERE workspace_id = $1 ORDER BY is_default DESC, created_at DESC', [wsId]);
    res.json({ success: true, accounts: rows.map(sanitizeAccount) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/accounts/oauth-urls', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const [baseOrigin, gmailRedirectUri, outlookRedirectUri] = await Promise.all([
      resolveBackendOrigin(req, wsId),
      resolveGmailRedirectUri(req, wsId),
      resolveOutlookRedirectUri(req, wsId)
    ]);
    res.json({
      success: true,
      gmailRedirectUri,
      outlookRedirectUri,
      gmailAuthEntry: `${baseOrigin}/api/auth/gmail`,
      outlookAuthEntry: `${baseOrigin}/api/auth/outlook`
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// GMAIL OAUTH CONFIGURATION
// ============================================================================
router.get('/gmail/config', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const summary = await getGmailOAuthConfigSummary(wsId);
    const redirectUri = await resolveGmailRedirectUri(req, wsId);
    const baseOrigin = await resolveBackendOrigin(req, wsId);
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

router.post('/gmail/config', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { clientId, clientSecret, customRedirectUri } = req.body || {};
    if (clientId !== undefined) {
      await setSetting('GMAIL_CLIENT_ID', String(clientId).trim(), wsId);
    }
    if (clientSecret !== undefined && String(clientSecret).trim() && !String(clientSecret).includes('••••')) {
      await setSetting('GMAIL_CLIENT_SECRET_ENC', encryptSecret(String(clientSecret).trim()), wsId);
      await setSetting('GMAIL_CLIENT_SECRET', '', wsId);
    }
    if (customRedirectUri !== undefined) {
      const cleaned = String(customRedirectUri).trim();
      if (cleaned && !/^https?:\/\/.+/i.test(cleaned)) {
        return res.status(400).json({ success: false, error: 'Custom Redirect URI must start with http:// or https://' });
      }
      await setSetting('GMAIL_REDIRECT_URI', cleaned, wsId);
    }
    await setSetting('GMAIL_CONFIG_UPDATED_AT', new Date().toISOString(), wsId);

    const summary = await getGmailOAuthConfigSummary(wsId);
    const redirectUri = await resolveGmailRedirectUri(req, wsId);
    await logEmailAudit(null, 'user', 'gmail_config_saved', 'settings', null, `Updated Gmail OAuth app configuration (${summary.status})`, 'success', wsId);
    res.json({ success: true, config: { ...summary, redirectUri } });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/gmail/config/test', async (req, res) => {
  const wsId = req.user.workspaceId;
  try {
    const redirectUri = await resolveGmailRedirectUri(req, wsId);
    const result = await testGmailOAuthConfiguration(redirectUri, wsId);
    await logEmailAudit(null, 'user', 'gmail_config_tested', 'settings', null, result.message, 'success', wsId);
    res.json(result);
  } catch (err) {
    await logEmailAudit(null, 'user', 'gmail_config_tested', 'settings', null, err.message, 'failed', wsId);
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/gmail/config', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    await setSetting('GMAIL_CLIENT_ID', '', wsId);
    await setSetting('GMAIL_CLIENT_SECRET_ENC', '', wsId);
    await setSetting('GMAIL_CLIENT_SECRET', '', wsId);
    await setSetting('GMAIL_REDIRECT_URI', '', wsId);
    await setSetting('GMAIL_CONFIG_UPDATED_AT', '', wsId);
    await logEmailAudit(null, 'user', 'gmail_config_cleared', 'settings', null, 'Cleared Gmail OAuth application credentials', 'info', wsId);
    res.json({
      success: true,
      config: { ...(await getGmailOAuthConfigSummary(wsId)), redirectUri: await resolveGmailRedirectUri(req, wsId) }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/accounts/smtp', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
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
    await assertSafePublicHostname(smtp_host.trim(), { workspaceId: wsId, port: String(smtp_port || '') });
    if (imap_host && String(imap_host).trim()) {
      await assertSafePublicHostname(String(imap_host).trim(), { workspaceId: wsId, port: String(imap_port || '') });
    }
    const accountId = `em_smtp_${crypto.createHash('md5').update(`${wsId}:${cleanEmail}:${smtp_host}`).digest('hex').slice(0, 12)}`;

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
      await execute('UPDATE email_accounts SET is_default = 0 WHERE workspace_id = $1', [wsId]);
    }

    const countRow = await queryOne('SELECT COUNT(*)::int as c FROM email_accounts WHERE workspace_id = $1', [wsId]);
    const existingCount = countRow?.c || 0;

    await execute(
      `INSERT INTO email_accounts (
         id, workspace_id, provider, email_address, display_name, custom_label, sender_name, reply_to, signature_html,
         is_default, daily_limit, smtp_host, smtp_port, smtp_secure, smtp_user, smtp_pass_enc,
         imap_host, imap_port, imap_secure, imap_user, imap_pass_enc, status, last_error, updated_at
       ) VALUES ($1,$2,'smtp_imap',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,'active',NULL,NOW())
       ON CONFLICT (id) DO UPDATE SET
         custom_label = COALESCE(NULLIF(EXCLUDED.custom_label, ''), email_accounts.custom_label),
         sender_name = EXCLUDED.sender_name,
         reply_to = EXCLUDED.reply_to,
         signature_html = EXCLUDED.signature_html,
         daily_limit = EXCLUDED.daily_limit,
         smtp_host = EXCLUDED.smtp_host,
         smtp_port = EXCLUDED.smtp_port,
         smtp_secure = EXCLUDED.smtp_secure,
         smtp_user = EXCLUDED.smtp_user,
         smtp_pass_enc = EXCLUDED.smtp_pass_enc,
         imap_host = EXCLUDED.imap_host,
         imap_port = EXCLUDED.imap_port,
         imap_secure = EXCLUDED.imap_secure,
         imap_user = EXCLUDED.imap_user,
         imap_pass_enc = EXCLUDED.imap_pass_enc,
         status = 'active',
         last_error = NULL,
         updated_at = NOW()`,
      [
        accountId,
        wsId,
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
      ]
    );

    await logActivity('email', 'account_connect', 'success', `Connected SMTP/IMAP account ${cleanEmail}`, wsId);
    await logEmailAudit(accountId, 'user', 'account_connected', 'email_account', accountId, `Connected SMTP/IMAP (${cleanEmail})`, 'success', wsId);

    const saved = await queryOne('SELECT * FROM email_accounts WHERE id = $1', [accountId]);
    res.json({ success: true, account: sanitizeAccount(saved) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.put('/accounts/:id', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const existing = await queryOne('SELECT * FROM email_accounts WHERE id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    if (!existing) return res.status(404).json({ success: false, error: 'Email account not found' });

    const { custom_label, sender_name, reply_to, signature_html, daily_limit, is_default, status } = req.body;
    if (is_default) {
      await execute('UPDATE email_accounts SET is_default = 0 WHERE workspace_id = $1', [wsId]);
    }

    await execute(
      `UPDATE email_accounts
       SET custom_label = $1,
           sender_name = $2,
           reply_to = $3,
           signature_html = $4,
           daily_limit = $5,
           is_default = $6,
           status = $7,
           updated_at = NOW()
       WHERE id = $8 AND workspace_id = $9`,
      [
        custom_label !== undefined ? String(custom_label).trim() || null : existing.custom_label,
        sender_name !== undefined ? String(sender_name).trim() : existing.sender_name,
        reply_to !== undefined ? String(reply_to).trim() : existing.reply_to,
        signature_html !== undefined ? signature_html : existing.signature_html,
        daily_limit !== undefined ? Number(daily_limit) : existing.daily_limit,
        is_default !== undefined ? (is_default ? 1 : 0) : existing.is_default,
        status || existing.status,
        existing.id,
        wsId
      ]
    );

    const updated = await queryOne('SELECT * FROM email_accounts WHERE id = $1', [existing.id]);
    res.json({ success: true, account: sanitizeAccount(updated) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/accounts/:id/test', async (req, res) => {
  try {
    const out = await testEmailAccountConnection(req.params.id, req.user.workspaceId);
    res.json(out);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/accounts/:id/sync', async (req, res) => {
  try {
    const out = await syncEmailAccount(req.params.id, {
      maxResults: Number(req.body?.maxResults || 30),
      workspaceId: req.user.workspaceId
    });
    res.json({ success: true, ...out });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/accounts/:id', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const id = req.params.id;
    const acc = await queryOne('SELECT email_address FROM email_accounts WHERE id = $1 AND workspace_id = $2', [id, wsId]);
    if (!acc) return res.status(404).json({ success: false, error: 'Email account not found' });

    await execute('DELETE FROM email_accounts WHERE id = $1 AND workspace_id = $2', [id, wsId]);
    await logEmailAudit(id, 'user', 'account_disconnected', 'email_account', id, `Disconnected ${acc.email_address}`, 'success', wsId);
    res.json({ success: true, message: `Disconnected ${acc.email_address}` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// UNIFIED INBOX, THREADS, ATTACHMENTS
// ============================================================================
router.get('/messages', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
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
      SELECT m.*, a.email_address as account_email,
             COALESCE(
               NULLIF(NULLIF(BTRIM(a.custom_label), ''), 'null'),
               NULLIF(NULLIF(BTRIM(a.display_name), ''), 'null'),
               a.email_address
             ) as account_label,
             a.provider as account_provider
      FROM email_messages m
      LEFT JOIN email_accounts a ON a.id = m.account_id
      WHERE m.workspace_id = $1
    `;
    const params = [wsId];
    let p = 2;

    if (accountId && accountId !== 'all') {
      sql += ` AND m.account_id = $${p++}`;
      params.push(String(accountId));
    }
    if (folder && folder !== 'all') {
      sql += ` AND m.folder = $${p++}`;
      params.push(String(folder));
    }
    if (unread === '1' || unread === 'true') sql += ' AND m.is_read = 0';
    if (starred === '1' || starred === 'true') sql += ' AND m.is_starred = 1';
    if (urgent === '1' || urgent === 'true') sql += ' AND m.is_urgent = 1';
    if (category && category !== 'all') {
      sql += ` AND m.ai_category = $${p++}`;
      params.push(String(category));
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      sql += ` AND (m.subject ILIKE $${p} OR m.from_email ILIKE $${p} OR m.from_name ILIKE $${p} OR m.to_json::text ILIKE $${p} OR m.body_text ILIKE $${p})`;
      params.push(q);
      p++;
    }

    sql += ` ORDER BY COALESCE(m.scheduled_at, m.received_at, m.sent_at, m.created_at) DESC LIMIT $${p++}`;
    params.push(Math.min(Number(limit || 80), 200));

    const messages = await query(sql, params);
    res.json({ success: true, messages });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/threads/:threadId', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const messages = await query(
      `SELECT m.*, a.email_address as account_email,
              COALESCE(
                NULLIF(NULLIF(BTRIM(a.custom_label), ''), 'null'),
                NULLIF(NULLIF(BTRIM(a.display_name), ''), 'null'),
                a.email_address
              ) as account_label
       FROM email_messages m
       LEFT JOIN email_accounts a ON a.id = m.account_id
       WHERE m.workspace_id = $1 AND m.thread_id = $2
       ORDER BY COALESCE(m.received_at, m.sent_at, m.created_at) ASC`,
      [wsId, req.params.threadId]
    );

    const firstInbound = messages.find((m) => m.direction === 'inbound') || messages[0];
    let contact = null;
    if (firstInbound?.contact_id) {
      contact = await queryOne('SELECT * FROM email_contacts WHERE id = $1 AND workspace_id = $2', [firstInbound.contact_id, wsId]);
    }
    res.json({ success: true, messages, contact });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/upload-attachment', attachUpload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, error: 'Attachment file required' });
  try {
    const asset = await saveUploadedMedia({
      workspaceId: req.user.workspaceId,
      uploadedBy: req.user.id,
      localFilePath: req.file.path,
      originalName: req.file.originalname,
      mimeType: req.file.mimetype,
      sizeBytes: req.file.size
    });
    res.json({
      success: true,
      attachment: {
        assetId: asset.id,
        attachmentId: path.basename(asset.storage_key),
        filename: asset.original_name,
        contentType: asset.mime_type,
        size: Number(asset.size_bytes),
        url: asset.public_url
      }
    });
  } catch (err) {
    if (req.file?.path && fs.existsSync(req.file.path)) {
      try { fs.unlinkSync(req.file.path); } catch {}
    }
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/upload-attachments', (req, res, next) => {
  attachUpload.array('files', MAX_EMAIL_ATTACHMENT_FILES)(req, res, (err) => {
    if (err) {
      for (const f of req.files || []) {
        if (f?.path && fs.existsSync(f.path)) {
          try { fs.unlinkSync(f.path); } catch {}
        }
      }
      const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      return res.status(status).json({ success: false, error: err.message || 'Invalid attachment batch' });
    }
    next();
  });
}, async (req, res) => {
  const uploaded = req.files || [];
  if (uploaded.length === 0) {
    return res.status(400).json({ success: false, error: 'At least one attachment file is required' });
  }
  const totalBytes = uploaded.reduce((sum, f) => sum + Number(f.size || 0), 0);
  if (totalBytes > MAX_EMAIL_TOTAL_BYTES) {
    for (const f of uploaded) {
      if (f?.path && fs.existsSync(f.path)) {
        try { fs.unlinkSync(f.path); } catch {}
      }
    }
    return res.status(413).json({ success: false, error: 'Combined email attachment size exceeds 50 MB limit.' });
  }

  const attachments = [];
  const errors = [];
  for (const f of uploaded) {
    try {
      const asset = await saveUploadedMedia({
        workspaceId: req.user.workspaceId,
        uploadedBy: req.user.id,
        localFilePath: f.path,
        originalName: f.originalname,
        mimeType: f.mimetype,
        sizeBytes: f.size
      });
      attachments.push({
        assetId: asset.id,
        attachmentId: path.basename(asset.storage_key),
        filename: asset.original_name,
        contentType: asset.mime_type,
        size: Number(asset.size_bytes),
        url: asset.public_url
      });
    } catch (err) {
      if (f?.path && fs.existsSync(f.path)) {
        try { fs.unlinkSync(f.path); } catch {}
      }
      errors.push({ filename: f.originalname, error: err.message || 'Attachment upload failed' });
    }
  }

  const status = attachments.length === 0 && errors.length > 0 ? 400 : errors.length > 0 ? 207 : 200;
  return res.status(status).json({
    success: attachments.length > 0,
    attachments,
    errors,
    summary: { total: uploaded.length, succeeded: attachments.length, failed: errors.length }
  });
});

router.get('/messages/:id/attachments/:attachmentId', requireNumericParams('id'), async (req, res) => {
  try {
    const file = await downloadMessageAttachment(Number(req.params.id), req.params.attachmentId, req.user.workspaceId);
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
      draftId: req.body.draftId || null,
      workspaceId: req.user.workspaceId
    });
    res.json(out);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.patch('/messages/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const id = Number(req.params.id);
    const existing = await queryOne('SELECT * FROM email_messages WHERE id = $1 AND workspace_id = $2', [id, wsId]);
    if (!existing) return res.status(404).json({ success: false, error: 'Message not found' });

    const { is_read, is_starred, is_urgent, folder, assigned_to, internal_notes, scheduled_at } = req.body;
    await execute(
      `UPDATE email_messages
       SET is_read = COALESCE($1, is_read),
           is_starred = COALESCE($2, is_starred),
           is_urgent = COALESCE($3, is_urgent),
           folder = COALESCE($4, folder),
           assigned_to = COALESCE($5, assigned_to),
           internal_notes = COALESCE($6, internal_notes),
           scheduled_at = COALESCE($7, scheduled_at),
           updated_at = NOW()
       WHERE id = $8 AND workspace_id = $9`,
      [
        is_read !== undefined ? (is_read ? 1 : 0) : null,
        is_starred !== undefined ? (is_starred ? 1 : 0) : null,
        is_urgent !== undefined ? (is_urgent ? 1 : 0) : null,
        folder ?? null,
        assigned_to !== undefined ? assigned_to : null,
        internal_notes !== undefined ? internal_notes : null,
        scheduled_at ?? null,
        id,
        wsId
      ]
    );

    await syncMessageFlagsToProvider(id, req.body).catch(() => {});
    res.json({ success: true, message: await queryOne('SELECT * FROM email_messages WHERE id = $1', [id]) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/messages/:id/retry', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const msg = await queryOne('SELECT * FROM email_messages WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), wsId]);
    if (!msg) return res.status(404).json({ success: false, error: 'Message not found' });
    const out = await sendEmailMessage({
      accountId: msg.account_id,
      to: parseJsonField(msg.to_json, []),
      cc: parseJsonField(msg.cc_json, []),
      bcc: parseJsonField(msg.bcc_json, []),
      replyTo: msg.reply_to,
      subject: msg.subject,
      bodyHtml: msg.body_html,
      bodyText: msg.body_text,
      attachments: parseJsonField(msg.attachments_json, []),
      inReplyTo: msg.in_reply_to,
      referencesHeader: msg.references_header,
      threadId: msg.thread_id,
      contactId: msg.contact_id,
      draftId: msg.id,
      workspaceId: wsId
    });
    res.json(out);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/messages/:id/convert', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const msg = await queryOne('SELECT * FROM email_messages WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), wsId]);
    if (!msg) return res.status(404).json({ success: false, error: 'Message not found' });
    const { target = 'contact', lead_status = 'interested', task_title = '', priority = 'high' } = req.body;

    const toArr = parseJsonField(msg.to_json, []);
    const targetEmail = msg.direction === 'inbound' ? msg.from_email : toArr[0]?.email || '';
    const targetName = msg.direction === 'inbound' ? msg.from_name : toArr[0]?.name || '';

    const { contact } = await upsertEmailContact(
      {
        email: targetEmail,
        name: targetName,
        lead_status: target === 'lead' ? lead_status : 'new',
        source: 'email_conversion',
        notes: `Converted from email: "${msg.subject}"`
      },
      wsId
    );

    await execute('UPDATE email_messages SET contact_id = $1 WHERE id = $2', [contact.id, msg.id]);

    let task = null;
    if (target === 'task') {
      task = await queryOne(
        `INSERT INTO email_tasks (workspace_id, title, description, contact_id, email_message_id, priority, assigned_to)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [
          wsId,
          task_title || `Follow up: ${msg.subject || targetEmail}`,
          msg.snippet || msg.body_text?.slice(0, 300) || '',
          contact.id,
          msg.id,
          priority,
          msg.assigned_to || null
        ]
      );
    }

    res.json({ success: true, contact, task });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/messages/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const id = Number(req.params.id);
    const msg = await queryOne('SELECT folder FROM email_messages WHERE id = $1 AND workspace_id = $2', [id, wsId]);
    if (!msg) return res.status(404).json({ success: false, error: 'Message not found' });
    if (req.query.permanent === 'true' || msg.folder === 'trash' || msg.folder === 'drafts' || msg.folder === 'scheduled') {
      await execute('DELETE FROM email_messages WHERE id = $1 AND workspace_id = $2', [id, wsId]);
    } else {
      await execute("UPDATE email_messages SET folder = 'trash', updated_at = NOW() WHERE id = $1 AND workspace_id = $2", [id, wsId]);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// AI EMAIL ASSISTANT ROUTES
// ============================================================================
router.post('/ai/assist', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    let contact = null;
    if (req.body.contactId) {
      contact = await queryOne('SELECT * FROM email_contacts WHERE id = $1 AND workspace_id = $2', [Number(req.body.contactId), wsId]);
    }
    let threadHistory = [];
    if (req.body.threadId) {
      threadHistory = await query(
        'SELECT direction, from_name, from_email, subject, body_text, snippet FROM email_messages WHERE workspace_id = $1 AND thread_id = $2 ORDER BY COALESCE(received_at, sent_at, created_at) ASC LIMIT 12',
        [wsId, req.body.threadId]
      );
    }

    const out = await generateOrTransformEmail({
      ...req.body,
      contact,
      threadHistory,
      workspaceId: wsId
    });
    res.json({ success: true, ...out });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/ai/analyze', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { messageId, threadId, createTasks = false } = req.body;
    let targetMsg = messageId ? await queryOne('SELECT * FROM email_messages WHERE id = $1 AND workspace_id = $2', [Number(messageId), wsId]) : null;
    const effectiveThreadId = threadId || targetMsg?.thread_id;
    const threadMessages = effectiveThreadId
      ? await query('SELECT * FROM email_messages WHERE workspace_id = $1 AND thread_id = $2 ORDER BY COALESCE(received_at, sent_at, created_at) ASC', [wsId, effectiveThreadId])
      : targetMsg
        ? [targetMsg]
        : [];

    if (!targetMsg && threadMessages.length > 0) targetMsg = threadMessages[threadMessages.length - 1];

    const analysis = await analyzeEmailThreadWithAi({
      subject: req.body.subject || targetMsg?.subject || '',
      fromName: req.body.fromName || targetMsg?.from_name || '',
      fromEmail: req.body.fromEmail || targetMsg?.from_email || '',
      bodyText: req.body.bodyText || targetMsg?.body_text || targetMsg?.snippet || '',
      threadMessages,
      workspaceId: wsId
    });

    if (targetMsg) {
      await execute(
        `UPDATE email_messages
         SET ai_category = $1, ai_intent = $2, ai_sentiment = $3, ai_summary = $4,
             ai_urgency_score = $5, ai_extracted_json = $6::jsonb,
             is_urgent = CASE WHEN $7 = 1 THEN 1 ELSE is_urgent END,
             updated_at = NOW()
         WHERE id = $8`,
        [
          analysis.category,
          analysis.intent,
          analysis.sentiment,
          analysis.summary,
          analysis.urgencyScore,
          JSON.stringify({ unansweredQuestions: analysis.unansweredQuestions, ...analysis.extracted, suggestedNextSteps: analysis.suggestedNextSteps }),
          analysis.isUrgent ? 1 : 0,
          targetMsg.id
        ]
      );

      if (createTasks && analysis.extracted?.followUpActions?.length > 0) {
        for (const actionText of analysis.extracted.followUpActions.slice(0, 3)) {
          await execute(
            'INSERT INTO email_tasks (workspace_id, title, description, contact_id, email_message_id, priority) VALUES ($1,$2,$3,$4,$5,$6)',
            [wsId, String(actionText).slice(0, 140), `AI extracted from "${targetMsg.subject}"`, targetMsg.contact_id || null, targetMsg.id, analysis.isUrgent ? 'high' : 'medium']
          );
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
    const out = await generateResponsiveEmailTemplate({ ...(req.body || {}), workspaceId: req.user.workspaceId });
    res.json({ success: true, template: out });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ============================================================================
// TRACKING PIXEL, CLICK REDIRECT, UNSUBSCRIBE & WEBHOOK OUTBOX
// ============================================================================
router.get('/track/open/:token.gif', async (req, res) => {
  try {
    const token = req.params.token;
    const msg = await queryOne('SELECT id, workspace_id, contact_id, campaign_id FROM email_messages WHERE tracking_token = $1', [token]);
    if (msg) {
      await execute('UPDATE email_messages SET opened_at = COALESCE(opened_at, NOW()), open_count = COALESCE(open_count, 0) + 1 WHERE id = $1', [msg.id]);
      if (msg.contact_id) {
        await execute('UPDATE email_contacts SET last_opened_at = NOW() WHERE id = $1', [msg.contact_id]);
        await recalculateContactScore(msg.contact_id);
      }
      if (msg.campaign_id) {
        await execute('UPDATE email_campaign_recipients SET opened_at = COALESCE(opened_at, NOW()) WHERE tracking_token = $1', [token]);
        await recalculateCampaignMetrics(msg.campaign_id);
      }
      triggerAutomationsByEvent(
        'email_opened',
        {
          messageId: msg.id,
          contactId: msg.contact_id,
          campaignId: msg.campaign_id,
          dedupKey: `open_${msg.id}`
        },
        msg.workspace_id
      ).catch(() => {});
    }
  } catch {}
  res.setHeader('Content-Type', 'image/gif');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.send(TRANSPARENT_GIF);
});

router.get('/track/click/:token', async (req, res) => {
  const rawUrl = String(req.query.url || '');
  if (!/^https?:\/\//i.test(rawUrl)) {
    return res.status(400).send('Invalid destination URL');
  }
  try {
    const token = req.params.token;
    const msg = await queryOne('SELECT id, workspace_id, contact_id, campaign_id FROM email_messages WHERE tracking_token = $1', [token]);
    if (msg) {
      await execute('UPDATE email_messages SET clicked_at = COALESCE(clicked_at, NOW()), click_count = COALESCE(click_count, 0) + 1 WHERE id = $1', [msg.id]);
      if (msg.contact_id) {
        await execute('UPDATE email_contacts SET last_clicked_at = NOW() WHERE id = $1', [msg.contact_id]);
        await recalculateContactScore(msg.contact_id);
      }
      if (msg.campaign_id) {
        await execute('UPDATE email_campaign_recipients SET clicked_at = COALESCE(clicked_at, NOW()) WHERE tracking_token = $1', [token]);
        await recalculateCampaignMetrics(msg.campaign_id);
      }
      triggerAutomationsByEvent(
        'email_clicked',
        {
          messageId: msg.id,
          contactId: msg.contact_id,
          campaignId: msg.campaign_id,
          url: rawUrl,
          dedupKey: `click_${msg.id}_${crypto.createHash('md5').update(rawUrl).digest('hex').slice(0, 8)}`
        },
        msg.workspace_id
      ).catch(() => {});
    }
  } catch {}
  res.redirect(302, rawUrl);
});

router.get('/unsubscribe/:token?', async (req, res) => {
  const token = req.params.token;
  let email = String(req.query.email || '').trim().toLowerCase();
  let wsId = DEFAULT_WORKSPACE_ID;
  if (token) {
    const c = await queryOne('SELECT email, workspace_id FROM email_contacts WHERE unsubscribe_token = $1', [token]);
    if (c) {
      email = c.email;
      wsId = c.workspace_id;
    }
  }
  if (email) {
    await addEmailSuppression(email, 'unsubscribed', 'recipient_link', wsId);
    await logEmailAudit(null, email, 'unsubscribe', 'email_contact', email, 'Unsubscribed via compliance link', 'info', wsId);
  }
  res.send(`<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;padding:40px;text-align:center;background:#f8fafc;color:#1e293b;">
    <div style="max-width:460px;margin:40px auto;background:#fff;padding:32px;border-radius:12px;border:1px solid #e2e8f0;">
      <h2 style="margin-top:0;">You are unsubscribed</h2>
      <p>${email ? `<strong>${email}</strong> has been removed from future marketing emails and sequences.` : 'Your email preference has been updated.'}</p>
    </div>
  </body></html>`);
});

router.post('/unsubscribe', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const added = await addEmailSuppression(email, req.body.reason || 'unsubscribed', 'api_request', req.user?.workspaceId || DEFAULT_WORKSPACE_ID);
  if (!added) return res.status(400).json({ success: false, error: 'Valid email is required' });
  res.json({ success: true, ...added });
});

router.post('/webhooks/:source?', async (req, res) => {
  try {
    const body = req.body || {};
    const provided = String(req.get('x-webhook-secret') || req.query.secret || '').trim();

    // Resolve ownership strictly from verified, owned integration records (never trust query/body workspaceId)
    let ownedWsId = null;
    const rawAccountId = body.accountId || body.account_id || null;
    const rawMessageId = body.messageId || body.message_id || body.providerMessageId || null;
    const rawCampaignId = body.campaignId || body.campaign_id || null;
    const rawAccountEmail = body.accountEmail || body.recipientAccountEmail || null;

    if (rawAccountId) {
      const acc = await queryOne('SELECT workspace_id FROM email_accounts WHERE id = $1 LIMIT 1', [String(rawAccountId)]);
      if (acc?.workspace_id) ownedWsId = acc.workspace_id;
    }
    if (!ownedWsId && rawMessageId) {
      const msg = await queryOne('SELECT workspace_id FROM email_messages WHERE provider_message_id = $1 OR id::text = $1 LIMIT 1', [String(rawMessageId)]);
      if (msg?.workspace_id) ownedWsId = msg.workspace_id;
    }
    if (!ownedWsId && rawCampaignId && /^\d+$/.test(String(rawCampaignId))) {
      const cmp = await queryOne('SELECT workspace_id FROM email_campaigns WHERE id = $1 LIMIT 1', [Number(rawCampaignId)]);
      if (cmp?.workspace_id) ownedWsId = cmp.workspace_id;
    }
    if (!ownedWsId && rawAccountEmail) {
      const accByEmail = await queryOne('SELECT workspace_id FROM email_accounts WHERE LOWER(email_address) = LOWER($1) LIMIT 1', [String(rawAccountEmail).trim()]);
      if (accByEmail?.workspace_id) ownedWsId = accByEmail.workspace_id;
    }

    let verifiedWsId = null;

    if (ownedWsId) {
      const wsSecrets = [
        await getSetting('WEBHOOK_SECRET', ownedWsId),
        await getSetting('WEBHOOK_SHARED_SECRET', ownedWsId),
        ...(ownedWsId === DEFAULT_WORKSPACE_ID ? [process.env.WEBHOOK_SHARED_SECRET] : [])
      ].map((s) => decryptSecret(String(s || '')).trim()).filter(Boolean);

      if (wsSecrets.length > 0) {
        const matched = Boolean(provided) && wsSecrets.some((sec) => safeEqualStrings(provided, sec));
        if (!matched) {
          return res.status(401).json({ success: false, error: 'Invalid webhook secret' });
        }
      } else if (isWebhookStrictMode()) {
        return res.status(401).json({ success: false, error: 'Email webhook secret is not configured.' });
      }
      verifiedWsId = ownedWsId;
    } else {
      // Custom/generic webhook: identify workspace strictly via constant-time match against stored workspace secrets
      const settingRows = await query(
        `SELECT workspace_id, value FROM settings WHERE key IN ('WEBHOOK_SECRET', 'WEBHOOK_SHARED_SECRET') AND value <> ''`
      );
      const matchedWsIds = new Set();
      if (provided) {
        for (const r of settingRows) {
          const candidate = decryptSecret(String(r.value || '')).trim();
          if (candidate && safeEqualStrings(provided, candidate)) {
            matchedWsIds.add(r.workspace_id);
          }
        }
        const envShared = String(process.env.WEBHOOK_SHARED_SECRET || '').trim();
        if (envShared && safeEqualStrings(provided, envShared)) {
          matchedWsIds.add(DEFAULT_WORKSPACE_ID);
        }
      }

      if (matchedWsIds.size > 0) {
        if (matchedWsIds.size > 1) {
          return res.status(409).json({ success: false, error: 'Ambiguous webhook secret across multiple workspaces.' });
        }
        verifiedWsId = Array.from(matchedWsIds)[0];
      } else if (isWebhookStrictMode() || settingRows.length > 0 || Boolean(String(process.env.WEBHOOK_SHARED_SECRET || '').trim())) {
        return res.status(401).json({ success: false, error: provided ? 'Invalid webhook secret' : 'Email webhook secret is not configured.' });
      } else {
        verifiedWsId = DEFAULT_WORKSPACE_ID;
      }
    }

    const replayKey = `em_${req.params.source || 'generic'}_${body.event_id || computeBodyHash(req.rawBody, body)}`;
    const outbox = await persistWebhookOutboxEvent({
      workspaceId: verifiedWsId,
      provider: 'email',
      eventType: body.eventType || 'webhook_event',
      eventKey: replayKey,
      accountId: rawAccountId ? String(rawAccountId) : null,
      headers: { source: req.params.source || 'webhook' },
      payload: { source: req.params.source || 'webhook', ...body },
      enqueue: true
    });

    res.status(200).json({
      success: true,
      queued: !outbox.duplicate,
      duplicate: outbox.duplicate,
      outboxId: outbox.outboxId,
      jobId: outbox.jobId
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.use('/', emailMarketingRouter);

module.exports = router;
