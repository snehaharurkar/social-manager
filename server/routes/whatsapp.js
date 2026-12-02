const express = require('express');
const router = express.Router();
const { db, getSetting, setSetting, logActivity } = require('../db');
const { PROTECTED_SYSTEM_SETTINGS, isMaskedPlaceholder } = require('../services/cryptoVault');
const { verifyMetaHmacSignature, registerWebhookEvent, computeBodyHash } = require('../middleware/webhookSecurity');
const { ensureWhatsAppSchema } = require('../services/whatsappSchema');
const {
  formatPhoneNumber,
  listWhatsAppAccounts,
  getWhatsAppAccount,
  resolveWhatsAppAccount,
  saveWhatsAppAccount,
  updateAccountConfigs,
  testWhatsAppAccount,
  updateRemoteBusinessProfile,
  verifyWebhookSignature,
  deleteWhatsAppAccount
} = require('../services/whatsappAccounts');
const {
  sendRichWhatsAppMessage,
  sendWhatsAppMessage,
  handleIncomingWhatsAppMessage,
  handleWhatsAppStatusWebhook,
  isWithinCustomerServiceWindow
} = require('../services/whatsapp');
const {
  suggestReplyForConversation,
  qualifyLeadFromConversation
} = require('../services/whatsappAi');
const { getAvailableAiProviders } = require('../services/ai');
const baileys = require('../services/baileys');

ensureWhatsAppSchema();

// ============================================================================
// 1. MULTI-ACCOUNT WHATSAPP BUSINESS MANAGEMENT
// ============================================================================
router.get('/accounts', (req, res) => {
  try {
    const accounts = listWhatsAppAccounts();
    res.json({ success: true, accounts, aiProviders: getAvailableAiProviders() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/accounts', (req, res) => {
  try {
    const account = saveWhatsAppAccount(req.body || {});
    res.json({ success: true, account });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.put('/accounts/:id', (req, res) => {
  try {
    const body = req.body || {};
    if (body.access_token !== undefined || body.app_secret !== undefined) {
      const account = saveWhatsAppAccount({ ...body, id: req.params.id });
      return res.json({ success: true, account });
    }
    const account = updateAccountConfigs(req.params.id, body);
    res.json({ success: true, account });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/accounts/:id/test', async (req, res) => {
  try {
    const result = await testWhatsAppAccount(req.params.id);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/accounts/:id/profile', async (req, res) => {
  try {
    const account = await updateRemoteBusinessProfile(req.params.id, req.body || {});
    res.json({ success: true, account });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/accounts/:id', async (req, res) => {
  try {
    await deleteWhatsAppAccount(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Multi-account QR endpoints
router.get('/accounts/:id/web/status', (req, res) => {
  try {
    res.json({ success: true, ...baileys.getStatus(req.params.id) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/accounts/:id/web/connect', async (req, res) => {
  try {
    const st = await baileys.startWhatsAppWeb(req.params.id);
    res.json({ success: true, ...st });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/accounts/:id/web/disconnect', async (req, res) => {
  try {
    const ok = await baileys.disconnectWhatsAppWeb(req.params.id);
    res.json({ success: ok });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// 2. OFFICIAL META CLOUD API WEBHOOK (SIGNATURE VALIDATION + STATUS + INBOUND)
// ============================================================================
router.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  const accounts = listWhatsAppAccounts();
  const globalVerify = getSetting('WHATSAPP_VERIFY_TOKEN') || 'social_manager_wa_token';
  const matched = token && (token === globalVerify || accounts.some((a) => a.verify_token === token));

  if (mode === 'subscribe' && matched) {
    console.log('[WhatsApp Webhook Verified Successfully]');
    return res.status(200).send(challenge);
  }
  return res.sendStatus(mode ? 403 : 400);
});

router.post('/webhook', async (req, res) => {
  try {
    const body = req.body;
    const entries = Array.isArray(body?.entry) ? body.entry : [];

    // Gather candidate App Secrets across matched accounts & global settings
    const secretSet = new Set(
      [
        getSetting('META_APP_SECRET'),
        getSetting('WHATSAPP_APP_SECRET'),
        process.env.META_APP_SECRET,
        process.env.WHATSAPP_APP_SECRET
      ].filter(Boolean)
    );
    for (const entry of entries) {
      for (const ch of (Array.isArray(entry.changes) ? entry.changes : [])) {
        const pid = ch?.value?.metadata?.phone_number_id || '';
        const acct = pid ? resolveWhatsAppAccount(null, pid) : null;
        if (acct?.appSecret) secretSet.add(acct.appSecret);
      }
    }

    const sigCheck = verifyMetaHmacSignature(req, Array.from(secretSet));
    if (!sigCheck.valid) {
      console.warn('[WhatsApp Webhook Signature Rejected]:', sigCheck.reason);
      return res.status(sigCheck.status || 401).json({ success: false, error: sigCheck.reason });
    }

    if (body?.object !== 'whatsapp_business_account') {
      return res.sendStatus(404);
    }

    // Replay check when payload carries explicit message/status IDs or raw body hash
    let anyFresh = false;
    let totalEvents = 0;

    for (const entry of entries) {
      const changes = Array.isArray(entry.changes) ? entry.changes : [];
      for (const ch of changes) {
        const value = ch?.value || {};
        const phoneNumberId = value.metadata?.phone_number_id || '';
        const matchedAccount = resolveWhatsAppAccount(null, phoneNumberId);

        // Delivery / Read / Failed status updates
        const statuses = Array.isArray(value.statuses) ? value.statuses : [];
        for (const st of statuses) {
          totalEvents++;
          const stKey = st.id ? `wa_st_${st.id}_${st.status || ''}` : `wa_st_${computeBodyHash(null, st)}`;
          if (!registerWebhookEvent('whatsapp_status', stKey)) continue;
          anyFresh = true;
          handleWhatsAppStatusWebhook(st, matchedAccount);
        }

        // Incoming messages (text, media, interactive buttons/lists, WhatsApp Flows nfm_reply)
        const contactsMap = new Map();
        for (const c of (Array.isArray(value.contacts) ? value.contacts : [])) {
          contactsMap.set(c.wa_id, c.profile?.name || '');
        }

        const messages = Array.isArray(value.messages) ? value.messages : [];
        for (const msg of messages) {
          totalEvents++;
          const msgKey = msg.id ? `wa_msg_${msg.id}` : `wa_msg_${computeBodyHash(null, msg)}`;
          if (!registerWebhookEvent('whatsapp_msg', msgKey)) continue;
          anyFresh = true;
          const from = msg.from;
          const senderName = contactsMap.get(from) || '';
          let text = '';
          let messageType = msg.type || 'text';
          let interactiveReplyId = null;
          let interactiveReplyTitle = null;
          let flowResponseJson = null;

          if (msg.type === 'text') {
            text = msg.text?.body || '';
          } else if (msg.type === 'interactive') {
            if (msg.interactive?.type === 'button_reply') {
              interactiveReplyId = msg.interactive.button_reply?.id;
              interactiveReplyTitle = msg.interactive.button_reply?.title;
              text = interactiveReplyTitle || interactiveReplyId || '[Button Reply]';
            } else if (msg.interactive?.type === 'list_reply') {
              interactiveReplyId = msg.interactive.list_reply?.id;
              interactiveReplyTitle = msg.interactive.list_reply?.title;
              text = interactiveReplyTitle || interactiveReplyId || '[List Reply]';
            } else if (msg.interactive?.type === 'nfm_reply') {
              messageType = 'flow';
              flowResponseJson = msg.interactive.nfm_reply?.response_json || '{}';
              text = '[WhatsApp Flow Form Submitted]';
            }
          } else if (msg.type === 'button') {
            interactiveReplyTitle = msg.button?.text || msg.button?.payload;
            text = interactiveReplyTitle || '[Quick Reply]';
          } else if (msg.type === 'image' || msg.type === 'video' || msg.type === 'document' || msg.type === 'audio') {
            text = msg[msg.type]?.caption || `[${msg.type.toUpperCase()} Attachment]`;
          }

          await handleIncomingWhatsAppMessage({
            accountId: matchedAccount?.id || null,
            phoneNumberId,
            from,
            senderName,
            text,
            messageType,
            mediaFilename: msg.document?.filename || null,
            mediaMime: msg[msg.type]?.mime_type || null,
            interactiveReplyId,
            interactiveReplyTitle,
            flowResponseJson,
            messageId: msg.id
          });
        }
      }
    }

    if (totalEvents === 0) {
      const rawOk = registerWebhookEvent('whatsapp_body', computeBodyHash(req.rawBody, body));
      if (!rawOk) {
        return res.status(200).json({ received: true, duplicate: true });
      }
      anyFresh = true;
    }

    if (!anyFresh) {
      return res.status(200).json({ received: true, duplicate: true });
    }

    res.status(200).send('EVENT_RECEIVED');
  } catch (err) {
    console.error('[WhatsApp Inbound Webhook Error]:', err);
    res.status(500).send('ERROR');
  }
});

// ============================================================================
// 3. UNIFIED 3-COLUMN INBOX & CONVERSATION MANAGEMENT
// ============================================================================
router.get('/conversations', (req, res) => {
  try {
    const { accountId = 'all', filter = 'all', search = '' } = req.query;
    let sql = `
      SELECT c.*,
             a.account_name,
             a.phone_number as account_phone,
             (SELECT m.message_text FROM whatsapp_messages m WHERE m.account_id = c.account_id AND m.phone_number = c.phone_number ORDER BY datetime(m.created_at) DESC, m.rowid DESC LIMIT 1) as last_message,
             (SELECT m.direction FROM whatsapp_messages m WHERE m.account_id = c.account_id AND m.phone_number = c.phone_number ORDER BY datetime(m.created_at) DESC, m.rowid DESC LIMIT 1) as last_direction,
             (SELECT m.status FROM whatsapp_messages m WHERE m.account_id = c.account_id AND m.phone_number = c.phone_number ORDER BY datetime(m.created_at) DESC, m.rowid DESC LIMIT 1) as last_msg_status,
             (SELECT m.created_at FROM whatsapp_messages m WHERE m.account_id = c.account_id AND m.phone_number = c.phone_number ORDER BY datetime(m.created_at) DESC, m.rowid DESC LIMIT 1) as last_message_at
      FROM whatsapp_contacts c
      LEFT JOIN whatsapp_accounts a ON a.id = c.account_id
      WHERE 1=1
    `;
    const params = [];

    if (accountId && accountId !== 'all') {
      sql += ' AND c.account_id = ?';
      params.push(accountId);
    }

    if (filter === 'unread') sql += ' AND COALESCE(c.unread_count, 0) > 0';
    else if (filter === 'pending') sql += " AND (c.conversation_status = 'pending' OR c.status = 'escalated')";
    else if (filter === 'resolved') sql += " AND c.conversation_status = 'resolved'";
    else if (filter === 'assigned') sql += " AND COALESCE(c.assigned_to, '') != ''";
    else if (filter === 'important') sql += ' AND c.is_important = 1';
    else if (filter === 'escalated') sql += " AND c.status = 'escalated'";

    if (search && search.trim()) {
      const q = `%${search.trim()}%`;
      sql += ' AND (c.name LIKE ? OR c.phone_number LIKE ? OR COALESCE(c.tags, \'\') LIKE ? OR EXISTS (SELECT 1 FROM whatsapp_messages m2 WHERE m2.account_id = c.account_id AND m2.phone_number = c.phone_number AND m2.message_text LIKE ?))';
      params.push(q, q, q, q);
    }

    sql += ' ORDER BY COALESCE(last_message_at, c.last_contacted_at, c.created_at) DESC';
    const rows = db.prepare(sql).all(...params).map((c) => ({
      ...c,
      within_24h_window: isWithinCustomerServiceWindow(c)
    }));

    res.json({ success: true, conversations: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/conversations/:id', (req, res) => {
  try {
    const { id } = req.params;
    const { accountId, markRead } = req.query;
    const contact = /^\d+$/.test(String(id))
      ? db.prepare('SELECT * FROM whatsapp_contacts WHERE id = ?').get(Number(id))
      : db.prepare('SELECT * FROM whatsapp_contacts WHERE phone_number = ? AND (? IS NULL OR account_id = ?)').get(formatPhoneNumber(id), accountId || null, accountId || null);

    if (!contact) return res.status(404).json({ success: false, error: 'Conversation not found.' });

    if (markRead !== '0' && contact.unread_count > 0) {
      db.prepare('UPDATE whatsapp_contacts SET unread_count = 0 WHERE id = ?').run(contact.id);
      contact.unread_count = 0;
    }

    const messages = db.prepare(`
      SELECT * FROM whatsapp_messages
      WHERE account_id = ? AND phone_number = ?
      ORDER BY datetime(created_at) ASC, rowid ASC
    `).all(contact.account_id, contact.phone_number);

    const notes = db.prepare(`
      SELECT * FROM whatsapp_conversation_notes
      WHERE account_id = ? AND phone_number = ?
      ORDER BY datetime(created_at) DESC
    `).all(contact.account_id, contact.phone_number);

    const account = getWhatsAppAccount(contact.account_id);
    res.json({
      success: true,
      contact: { ...contact, within_24h_window: isWithinCustomerServiceWindow(contact) },
      account,
      messages,
      notes
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/conversations/:id/state', (req, res) => {
  try {
    const contact = db.prepare('SELECT * FROM whatsapp_contacts WHERE id = ?').get(req.params.id);
    if (!contact) return res.status(404).json({ success: false, error: 'Conversation not found.' });

    const {
      conversation_status,
      ai_paused,
      ai_pause_minutes,
      is_important,
      assigned_to,
      owner,
      status,
      lead_quality,
      tags,
      notes,
      name,
      email,
      location
    } = req.body;

    let pausedUntil = contact.ai_paused_until;
    if (ai_paused === true && ai_pause_minutes) {
      pausedUntil = new Date(Date.now() + Number(ai_pause_minutes) * 60000).toISOString();
    } else if (ai_paused === false) {
      pausedUntil = null;
    }

    db.prepare(`
      UPDATE whatsapp_contacts
      SET conversation_status = COALESCE(?, conversation_status),
          ai_paused = COALESCE(?, ai_paused),
          ai_paused_until = ?,
          is_important = COALESCE(?, is_important),
          assigned_to = COALESCE(?, assigned_to),
          owner = COALESCE(?, owner),
          status = COALESCE(?, status),
          lead_quality = COALESCE(?, lead_quality),
          tags = COALESCE(?, tags),
          notes = COALESCE(?, notes),
          name = COALESCE(?, name),
          email = COALESCE(?, email),
          location = COALESCE(?, location),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      conversation_status ?? null,
      ai_paused !== undefined ? (ai_paused ? 1 : 0) : null,
      pausedUntil,
      is_important !== undefined ? (is_important ? 1 : 0) : null,
      assigned_to ?? null,
      owner ?? null,
      status ?? null,
      lead_quality ?? null,
      tags ?? null,
      notes ?? null,
      name ?? null,
      email ?? null,
      location ?? null,
      contact.id
    );

    const updated = db.prepare('SELECT * FROM whatsapp_contacts WHERE id = ?').get(contact.id);
    res.json({ success: true, contact: { ...updated, within_24h_window: isWithinCustomerServiceWindow(updated) } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/conversations/:id/notes', (req, res) => {
  try {
    const contact = db.prepare('SELECT * FROM whatsapp_contacts WHERE id = ?').get(req.params.id);
    if (!contact) return res.status(404).json({ success: false, error: 'Conversation not found.' });
    const { note_text, author = 'Team' } = req.body;
    if (!note_text || !note_text.trim()) return res.status(400).json({ success: false, error: 'Note text is required.' });

    const info = db.prepare(`
      INSERT INTO whatsapp_conversation_notes (account_id, contact_id, phone_number, author, note_text)
      VALUES (?, ?, ?, ?, ?)
    `).run(contact.account_id, contact.id, contact.phone_number, author, note_text.trim());

    res.json({ success: true, note: db.prepare('SELECT * FROM whatsapp_conversation_notes WHERE id = ?').get(Number(info.lastInsertRowid)) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/conversations/:id/suggest-reply', async (req, res) => {
  try {
    const contact = db.prepare('SELECT * FROM whatsapp_contacts WHERE id = ?').get(req.params.id);
    if (!contact) return res.status(404).json({ success: false, error: 'Conversation not found.' });
    const account = resolveWhatsAppAccount(contact.account_id);
    const history = db.prepare('SELECT * FROM whatsapp_messages WHERE account_id = ? AND phone_number = ? ORDER BY datetime(created_at) ASC').all(contact.account_id, contact.phone_number);
    const result = await suggestReplyForConversation({ account, contact, conversationHistory: history });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/conversations/:id/qualify', async (req, res) => {
  try {
    const contact = db.prepare('SELECT * FROM whatsapp_contacts WHERE id = ?').get(req.params.id);
    if (!contact) return res.status(404).json({ success: false, error: 'Conversation not found.' });
    const account = resolveWhatsAppAccount(contact.account_id);
    const history = db.prepare('SELECT * FROM whatsapp_messages WHERE account_id = ? AND phone_number = ? ORDER BY datetime(created_at) ASC').all(contact.account_id, contact.phone_number);
    const qual = await qualifyLeadFromConversation({ account, contact, conversationHistory: history });
    if (!qual) return res.status(400).json({ success: false, error: 'Could not extract AI qualification (verify AI API key and messages).' });

    const mergedTags = [...new Set([...String(contact.tags || '').split(',').map((t) => t.trim()).filter(Boolean), ...qual.tags])].join(',');
    db.prepare(`
      UPDATE whatsapp_contacts
      SET intent = COALESCE(?, intent),
          budget = COALESCE(?, budget),
          requirements = COALESCE(?, requirements),
          urgency = COALESCE(?, urgency),
          lead_quality = ?,
          lead_score = ?,
          ai_last_summary = COALESCE(?, ai_last_summary),
          tags = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(qual.intent, qual.budget, qual.requirements, qual.urgency, qual.lead_quality, qual.lead_score, qual.summary, mergedTags, contact.id);

    res.json({ success: true, qualification: qual, contact: db.prepare('SELECT * FROM whatsapp_contacts WHERE id = ?').get(contact.id) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ============================================================================
// 4. CONTACTS CRUD (MULTI-ACCOUNT ISOLATED + BACKWARD COMPATIBLE)
// ============================================================================
router.get('/contacts', (req, res) => {
  try {
    const { accountId, status, leadQuality, optInStatus, search } = req.query;
    let query = 'SELECT * FROM whatsapp_contacts WHERE 1=1';
    const params = [];

    if (accountId && accountId !== 'all') {
      query += ' AND account_id = ?';
      params.push(accountId);
    }
    if (status && status !== 'all') {
      query += ' AND status = ?';
      params.push(status);
    }
    if (leadQuality && leadQuality !== 'all') {
      query += ' AND lead_quality = ?';
      params.push(leadQuality);
    }
    if (optInStatus && optInStatus !== 'all') {
      query += ' AND opt_in_status = ?';
      params.push(optInStatus);
    }
    if (search) {
      query += ' AND (name LIKE ? OR phone_number LIKE ? OR COALESCE(tags,\'\') LIKE ? OR COALESCE(email,\'\') LIKE ?)';
      const term = `%${search}%`;
      params.push(term, term, term, term);
    }

    query += ' ORDER BY COALESCE(last_contacted_at, created_at) DESC';
    const contacts = db.prepare(query).all(...params).map((c) => ({
      ...c,
      within_24h_window: isWithinCustomerServiceWindow(c)
    }));

    res.json({ success: true, contacts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/contacts', (req, res) => {
  try {
    const {
      account_id,
      phone_number,
      name,
      email = null,
      location = null,
      source = 'manual',
      status = 'new',
      lead_quality = 'warm',
      tags = '',
      notes = '',
      opt_in_status = 'opted_in',
      owner = null,
      assigned_to = null,
      custom_fields = {}
    } = req.body;

    const cleanPhone = formatPhoneNumber(phone_number);
    if (!cleanPhone) return res.status(400).json({ success: false, error: 'Valid phone number is required.' });

    const acct = resolveWhatsAppAccount(account_id);
    const targetAcctId = acct ? acct.id : (account_id || '');

    db.prepare(`
      INSERT INTO whatsapp_contacts (
        account_id, phone_number, name, email, location, source, status, lead_quality,
        tags, notes, opt_in_status, owner, assigned_to, custom_fields_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, phone_number) DO UPDATE SET
        name = COALESCE(NULLIF(excluded.name, ''), whatsapp_contacts.name),
        email = COALESCE(excluded.email, whatsapp_contacts.email),
        location = COALESCE(excluded.location, whatsapp_contacts.location),
        source = COALESCE(excluded.source, whatsapp_contacts.source),
        status = COALESCE(excluded.status, whatsapp_contacts.status),
        lead_quality = COALESCE(excluded.lead_quality, whatsapp_contacts.lead_quality),
        tags = COALESCE(excluded.tags, whatsapp_contacts.tags),
        notes = COALESCE(excluded.notes, whatsapp_contacts.notes),
        opt_in_status = COALESCE(excluded.opt_in_status, whatsapp_contacts.opt_in_status),
        owner = COALESCE(excluded.owner, whatsapp_contacts.owner),
        assigned_to = COALESCE(excluded.assigned_to, whatsapp_contacts.assigned_to),
        custom_fields_json = COALESCE(excluded.custom_fields_json, whatsapp_contacts.custom_fields_json),
        updated_at = CURRENT_TIMESTAMP
    `).run(
      targetAcctId,
      cleanPhone,
      name ? name.trim() : 'New Lead',
      email,
      location,
      source,
      status,
      lead_quality,
      tags,
      notes,
      opt_in_status,
      owner,
      assigned_to,
      JSON.stringify(custom_fields || {})
    );

    const contact = db.prepare('SELECT * FROM whatsapp_contacts WHERE account_id = ? AND phone_number = ?').get(targetAcctId, cleanPhone);
    logActivity('whatsapp', 'lead_created', 'success', `Added/Updated lead: ${name || cleanPhone}`);
    res.json({ success: true, phone_number: cleanPhone, contact });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/contacts/:id', (req, res) => {
  try {
    db.prepare('DELETE FROM whatsapp_list_members WHERE contact_id = ?').run(req.params.id);
    db.prepare('DELETE FROM whatsapp_contacts WHERE id = ?').run(req.params.id);
    res.json({ success: true, message: 'Contact removed' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// 5. MESSAGES, RICH SEND, SIMULATOR & LEGACY SETTINGS/WEB ROUTES
// ============================================================================
router.get('/messages/:phone', (req, res) => {
  try {
    const cleanPhone = formatPhoneNumber(req.params.phone);
    const { accountId } = req.query;
    const messages = accountId && accountId !== 'all'
      ? db.prepare('SELECT * FROM whatsapp_messages WHERE account_id = ? AND phone_number = ? ORDER BY datetime(created_at) ASC, rowid ASC').all(accountId, cleanPhone)
      : db.prepare('SELECT * FROM whatsapp_messages WHERE phone_number = ? ORDER BY datetime(created_at) ASC, rowid ASC').all(cleanPhone);

    const contact = accountId && accountId !== 'all'
      ? db.prepare('SELECT * FROM whatsapp_contacts WHERE account_id = ? AND phone_number = ?').get(accountId, cleanPhone)
      : db.prepare('SELECT * FROM whatsapp_contacts WHERE phone_number = ? LIMIT 1').get(cleanPhone);

    res.json({ success: true, contact, messages });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/send', async (req, res) => {
  try {
    const {
      accountId = null,
      phone_number,
      message = '',
      message_type = 'text',
      media_url = null,
      media_mime = 'application/octet-stream',
      media_filename = null,
      interactive = null,
      template = null,
      pause_ai = false,
      allow_simulated = false
    } = req.body;

    if (!phone_number || (!message && !media_url && !interactive && !template)) {
      return res.status(400).json({ success: false, error: 'Phone number and message content/media are required.' });
    }

    const result = await sendRichWhatsAppMessage({
      accountId,
      toPhone: phone_number,
      messageType: message_type,
      content: message,
      mediaUrl: media_url,
      mediaMime: media_mime,
      mediaFilename: media_filename,
      interactive,
      template,
      allowSimulated: Boolean(allow_simulated),
      senderName: 'Agent Desk'
    });

    // If human agent replies manually and account pauses AI on takeover
    if (pause_ai) {
      const cleanPhone = formatPhoneNumber(phone_number);
      const acct = resolveWhatsAppAccount(result.accountId);
      const pauseMins = Number(acct?.aiConfig?.resumeAfterMinutes || 120);
      const until = pauseMins > 0 ? new Date(Date.now() + pauseMins * 60000).toISOString() : null;
      db.prepare('UPDATE whatsapp_contacts SET ai_paused = 1, ai_paused_until = ?, updated_at = CURRENT_TIMESTAMP WHERE account_id = ? AND phone_number = ?')
        .run(until, result.accountId, cleanPhone);
    }

    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/broadcast', async (req, res) => {
  try {
    const { accountId, message_template, filter_status, filter_tag, allow_simulated = false } = req.body;
    if (!message_template) {
      return res.status(400).json({ success: false, error: 'Message template is required' });
    }

    let query = "SELECT * FROM whatsapp_contacts WHERE COALESCE(opt_in_status, 'opted_in') != 'opted_out'";
    const params = [];
    if (accountId && accountId !== 'all') {
      query += ' AND account_id = ?';
      params.push(accountId);
    }
    if (filter_status && filter_status !== 'all') {
      query += ' AND status = ?';
      params.push(filter_status);
    }
    if (filter_tag) {
      query += ' AND tags LIKE ?';
      params.push(`%${filter_tag}%`);
    }

    const contacts = db.prepare(query).all(...params);
    let sentCount = 0;
    let failedCount = 0;

    for (const c of contacts) {
      const personalized = message_template.replace(/\{\{?name\}?\}/gi, c.name || 'Friend');
      try {
        await sendWhatsAppMessage(c.phone_number, personalized, {
          accountId: accountId || c.account_id,
          allowSimulated: Boolean(allow_simulated)
        });
        sentCount++;
      } catch {
        failedCount++;
      }
    }

    logActivity('whatsapp', 'broadcast_sent', 'success', `Sent automated broadcast to ${sentCount} leads (${failedCount} failed)`);
    res.json({ success: true, sentCount, failedCount, total: contacts.length });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/simulate', async (req, res) => {
  try {
    const { accountId, phone_number, sender_name, message } = req.body;
    const testPhone = formatPhoneNumber(phone_number) || '919876543210';

    const result = await handleIncomingWhatsAppMessage({
      accountId: accountId || null,
      from: testPhone,
      senderName: sender_name || 'Test Lead',
      text: message,
      messageId: `sim_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      isSimulation: true
    });

    const targetAcct = resolveWhatsAppAccount(accountId);
    const messages = targetAcct
      ? db.prepare('SELECT * FROM whatsapp_messages WHERE account_id = ? AND phone_number = ? ORDER BY datetime(created_at) ASC, rowid ASC').all(targetAcct.id, testPhone)
      : db.prepare('SELECT * FROM whatsapp_messages WHERE phone_number = ? ORDER BY datetime(created_at) ASC, rowid ASC').all(testPhone);
    const contact = targetAcct
      ? db.prepare('SELECT * FROM whatsapp_contacts WHERE account_id = ? AND phone_number = ?').get(targetAcct.id, testPhone)
      : db.prepare('SELECT * FROM whatsapp_contacts WHERE phone_number = ? LIMIT 1').get(testPhone);

    res.json({ success: true, result, contact, messages });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/settings', (req, res) => {
  try {
    const settings = {
      WHATSAPP_AUTO_REPLY_ENABLED: getSetting('WHATSAPP_AUTO_REPLY_ENABLED') || '1',
      WHATSAPP_PHONE_NUMBER_ID: getSetting('WHATSAPP_PHONE_NUMBER_ID') || '',
      WHATSAPP_ACCESS_TOKEN: getSetting('WHATSAPP_ACCESS_TOKEN') ? '••••••••••••••••' : '',
      WHATSAPP_VERIFY_TOKEN: getSetting('WHATSAPP_VERIFY_TOKEN') || 'social_manager_wa_token',
      WHATSAPP_HUMAN_HELP_NAME: getSetting('WHATSAPP_HUMAN_HELP_NAME') || '',
      WHATSAPP_HUMAN_HELP_PHONE: getSetting('WHATSAPP_HUMAN_HELP_PHONE') || '',
      WHATSAPP_HUMAN_HELP_EMAIL: getSetting('WHATSAPP_HUMAN_HELP_EMAIL') || '',
      WHATSAPP_WELCOME_MESSAGE: getSetting('WHATSAPP_WELCOME_MESSAGE') || '',
      WHATSAPP_KNOWLEDGE_BASE: getSetting('WHATSAPP_KNOWLEDGE_BASE') || ''
    };
    res.json({ success: true, settings });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/settings', (req, res) => {
  try {
    const settings = req.body || {};
    for (const [key, val] of Object.entries(settings)) {
      if (PROTECTED_SYSTEM_SETTINGS.has(key) || isMaskedPlaceholder(val)) continue;
      setSetting(key, val);
    }
    logActivity('whatsapp', 'settings_update', 'success', 'Updated WhatsApp global settings');
    res.json({ success: true, message: 'Settings saved successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Legacy single-session QR aliases delegating to multi-session manager
router.get('/web/status', (req, res) => {
  try {
    const accountId = req.query.accountId || 'wa_default';
    res.json({ success: true, ...baileys.getStatus(String(accountId)) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/web/connect', async (req, res) => {
  try {
    const accountId = req.body?.accountId || req.query.accountId || 'wa_default';
    const status = await baileys.startWhatsAppWeb(String(accountId));
    res.json({ success: true, ...status });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/web/disconnect', async (req, res) => {
  try {
    const accountId = req.body?.accountId || req.query.accountId || 'wa_default';
    const success = await baileys.disconnectWhatsAppWeb(String(accountId));
    res.json({ success });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Mount extended capabilities: knowledge, templates, lists, segments, campaigns, scheduled, followups, workflows, flows, ecommerce, analytics
router.use('/', require('./whatsappExtended'));

module.exports = router;
