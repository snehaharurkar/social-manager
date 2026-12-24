const express = require('express');
const router = express.Router();
const { query, queryOne, execute, getSetting, setSetting, logActivity } = require('../db');
const { DEFAULT_WORKSPACE_ID } = require('../services/requestContext');
const { PROTECTED_SYSTEM_SETTINGS, isMaskedPlaceholder } = require('../services/cryptoVault');
const { verifyMetaHmacSignature, persistWebhookOutboxEvent, computeBodyHash } = require('../middleware/webhookSecurity');
const {
  REQUIRED_WHATSAPP_PERMISSIONS,
  formatPhoneNumber,
  listWhatsAppAccounts,
  getWhatsAppAccount,
  resolveWhatsAppAccount,
  saveWhatsAppAccount,
  updateAccountConfigs,
  testWhatsAppAccount,
  reconnectWhatsAppAccount,
  verifyWhatsAppWebhookSubscription,
  updateRemoteBusinessProfile,
  deleteWhatsAppAccount
} = require('../services/whatsappAccounts');
const {
  sendRichWhatsAppMessage,
  sendWhatsAppMessage,
  retryFailedWhatsAppMessage,
  handleIncomingWhatsAppMessage,
  isWithinCustomerServiceWindow
} = require('../services/whatsapp');
const {
  subscribeWhatsAppSseClient,
  publishWhatsAppRealtimeEvent
} = require('../services/whatsappRealtime');
const { suggestReplyForConversation, qualifyLeadFromConversation } = require('../services/whatsappAi');
const { getAvailableAiProviders } = require('../services/ai');
const { isBspAccount } = require('../services/whatsappBsp');

// WhatsApp through partner services (AiSensy, Interakt, WATI, Gupshup)
router.use('/', require('./whatsappBsp'));

// ============================================================================
// 1. MULTI-ACCOUNT WHATSAPP BUSINESS MANAGEMENT
// ============================================================================
router.get('/accounts', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const accounts = await listWhatsAppAccounts(wsId);
    res.json({
      success: true,
      accounts,
      aiProviders: await getAvailableAiProviders(wsId),
      requiredPermissions: REQUIRED_WHATSAPP_PERMISSIONS
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/accounts', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { verifyOnSave, ...payload } = req.body || {};
    const account = await saveWhatsAppAccount(payload, wsId);
    if (verifyOnSave && account?.id) {
      const testRes = await testWhatsAppAccount(account.id, wsId);
      return res.json({ success: true, account: testRes.account, details: testRes.details });
    }
    res.json({ success: true, account });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.put('/accounts/:id', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const body = req.body || {};
    if (body.access_token !== undefined || body.app_secret !== undefined || body.meta_app_id !== undefined) {
      const account = await saveWhatsAppAccount({ ...body, id: req.params.id }, wsId);
      return res.json({ success: true, account });
    }
    const account = await updateAccountConfigs(req.params.id, body, wsId);
    res.json({ success: true, account });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/accounts/:id/test', async (req, res) => {
  try {
    const result = await testWhatsAppAccount(req.params.id, req.user.workspaceId);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/accounts/:id/reconnect', async (req, res) => {
  try {
    const result = await reconnectWhatsAppAccount(req.params.id, req.body || {}, req.user.workspaceId);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/accounts/:id/verify-webhook', async (req, res) => {
  try {
    const result = await verifyWhatsAppWebhookSubscription(req.params.id, req.body || {}, req.user.workspaceId);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/accounts/:id/profile', async (req, res) => {
  try {
    const account = await updateRemoteBusinessProfile(req.params.id, req.body || {}, req.user.workspaceId);
    res.json({ success: true, account });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/accounts/:id', async (req, res) => {
  try {
    await deleteWhatsAppAccount(req.params.id, req.user.workspaceId);
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Deprecated unofficial QR endpoints — disabled per official Meta Cloud API policy
router.get('/accounts/:id/web/status', async (_req, res) => {
  res.json({
    success: true,
    connected: false,
    status: 'disabled',
    message: 'Unofficial WhatsApp Web QR connections are disabled. Use Official Meta Business Cloud API.'
  });
});

router.post('/accounts/:id/web/connect', async (_req, res) => {
  res.status(410).json({
    success: false,
    error: 'Unofficial WhatsApp Web QR connections are disabled. Connect via Official Meta Business Cloud API in Settings.'
  });
});

router.post('/accounts/:id/web/disconnect', async (_req, res) => {
  res.json({ success: true });
});

// ============================================================================
// 2. OFFICIAL META CLOUD API WEBHOOK (SIGNATURE VALIDATION + DURABLE OUTBOX)
// ============================================================================
router.get('/webhook', async (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  const accounts = await query('SELECT verify_token FROM whatsapp_accounts');
  const globalVerify = (await getSetting('WHATSAPP_VERIFY_TOKEN', DEFAULT_WORKSPACE_ID)) || 'social_manager_wa_token';
  const matched = token && (token === globalVerify || accounts.some((a) => a.verify_token === token));

  if (mode === 'subscribe' && matched) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(mode ? 403 : 400);
});

router.post('/webhook', async (req, res) => {
  try {
    const body = req.body;
    const entries = Array.isArray(body?.entry) ? body.entry : [];

    // Resolve owning workspace strictly from registered whatsapp_accounts (never trust query/body workspaceId)
    const matchedWsIds = new Set();
    const accountSecrets = [];
    for (const entry of entries) {
      const entryWabaId = entry?.id ? String(entry.id).trim() : '';
      for (const ch of Array.isArray(entry.changes) ? entry.changes : []) {
        const pid = ch?.value?.metadata?.phone_number_id || '';
        let acct = pid ? await resolveWhatsAppAccount(null, pid) : null;
        if (!acct && entryWabaId) {
          const wabaRow = await queryOne('SELECT id, workspace_id FROM whatsapp_accounts WHERE waba_id = $1 LIMIT 1', [entryWabaId]);
          if (wabaRow?.id) acct = await resolveWhatsAppAccount(wabaRow.id, null, wabaRow.workspace_id);
        }
        if (acct?.workspace_id) {
          matchedWsIds.add(acct.workspace_id);
          if (acct.appSecret) accountSecrets.push(acct.appSecret);
        }
      }
    }

    if (matchedWsIds.size > 1) {
      return res.status(400).json({ success: false, error: 'Cross-workspace webhook batch is not permitted.' });
    }

    const detectedWsId = matchedWsIds.size === 1 ? Array.from(matchedWsIds)[0] : DEFAULT_WORKSPACE_ID;

    // Only verify against secrets belonging to detectedWsId; default env fallback applies strictly to DEFAULT_WORKSPACE_ID
    const secretSet = new Set(
      [
        ...accountSecrets,
        await getSetting('META_APP_SECRET', detectedWsId),
        await getSetting('WHATSAPP_APP_SECRET', detectedWsId),
        ...(detectedWsId === DEFAULT_WORKSPACE_ID
          ? [process.env.META_APP_SECRET, process.env.WHATSAPP_APP_SECRET]
          : [])
      ].filter(Boolean)
    );

    const sigCheck = verifyMetaHmacSignature(req, Array.from(secretSet));
    if (!sigCheck.valid) {
      console.warn('[WhatsApp Webhook Signature Rejected]:', sigCheck.reason);
      return res.status(sigCheck.status || 401).json({ success: false, error: sigCheck.reason });
    }

    if (body?.object !== 'whatsapp_business_account') {
      return res.sendStatus(404);
    }

    let anyFresh = false;
    let totalEvents = 0;

    for (const entry of entries) {
      const changes = Array.isArray(entry.changes) ? entry.changes : [];
      for (const ch of changes) {
        const value = ch?.value || {};
        const phoneNumberId = value.metadata?.phone_number_id || '';
        const matchedAccount = phoneNumberId ? await resolveWhatsAppAccount(null, phoneNumberId) : null;
        const eventWsId = matchedAccount?.workspace_id || detectedWsId;

        const statuses = Array.isArray(value.statuses) ? value.statuses : [];
        for (const st of statuses) {
          totalEvents++;
          const stKey = st.id ? `wa_st_${st.id}_${st.status || ''}` : `wa_st_${computeBodyHash(null, st)}`;
          const outbox = await persistWebhookOutboxEvent({
            workspaceId: eventWsId,
            provider: 'whatsapp',
            eventType: 'status',
            eventKey: stKey,
            accountId: matchedAccount?.id || null,
            headers: { phoneNumberId },
            payload: { kind: 'status', accountId: matchedAccount?.id || null, statusObj: st },
            enqueue: true
          });
          if (!outbox.duplicate) anyFresh = true;
        }

        const contactsMap = new Map();
        for (const c of Array.isArray(value.contacts) ? value.contacts : []) {
          contactsMap.set(c.wa_id, c.profile?.name || '');
        }

        const messages = Array.isArray(value.messages) ? value.messages : [];
        for (const msg of messages) {
          totalEvents++;
          const msgKey = msg.id ? `wa_msg_${msg.id}` : `wa_msg_${computeBodyHash(null, msg)}`;
          const from = msg.from;
          const senderName = contactsMap.get(from) || '';
          let text = '';
          let messageType = msg.type || 'text';
          let interactiveReplyId = null;
          let interactiveReplyTitle = null;
          let flowResponseJson = null;
          let mediaId = null;
          let mediaSha256 = null;
          let mediaMime = null;
          let mediaFilename = null;
          const replyToExternalId = msg.context?.id ? String(msg.context.id) : null;
          const providerTimestamp = msg.timestamp && Number.isFinite(Number(msg.timestamp))
            ? new Date(Number(msg.timestamp) * 1000).toISOString()
            : null;
          let contextMetadata = msg.context ? { context: msg.context } : {};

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
          } else if (['image', 'video', 'document', 'audio', 'voice', 'sticker'].includes(msg.type)) {
            const mediaObj = msg[msg.type] || {};
            mediaId = mediaObj.id || null;
            mediaSha256 = mediaObj.sha256 || null;
            mediaMime = mediaObj.mime_type || null;
            mediaFilename = mediaObj.filename || null;
            if (msg.type === 'audio' && mediaObj.voice) {
              messageType = 'audio';
              text = '[Voice Note]';
            } else if (msg.type === 'sticker') {
              text = '[Sticker]';
            } else {
              text = mediaObj.caption || `[${msg.type.toUpperCase()} Attachment]`;
            }
            if (mediaObj.voice) contextMetadata.voice = true;
          } else if (msg.type === 'location' && msg.location) {
            const loc = msg.location;
            contextMetadata.location = loc;
            const locParts = [loc.name, loc.address].filter(Boolean).join(' · ');
            text = locParts ? `[Location] ${locParts} (${loc.latitude}, ${loc.longitude})` : `[Location] ${loc.latitude}, ${loc.longitude}`;
          } else if (msg.type === 'contacts' && Array.isArray(msg.contacts)) {
            contextMetadata.contacts = msg.contacts;
            const first = msg.contacts[0];
            const firstName = first?.name?.formatted_name || first?.name?.first_name || 'Contact';
            const firstPhone = first?.phones?.[0]?.phone || '';
            text = `[Shared Contact] ${firstName}${firstPhone ? ` (${firstPhone})` : ''}`;
          } else if (msg.type === 'reaction' && msg.reaction) {
            contextMetadata.reaction = msg.reaction;
            text = msg.reaction.emoji ? `Reacted ${msg.reaction.emoji}` : '[Reaction removed]';
          } else if (msg[msg.type]) {
            text = `[${String(msg.type).toUpperCase()}]`;
          }

          const outbox = await persistWebhookOutboxEvent({
            workspaceId: eventWsId,
            provider: 'whatsapp',
            eventType: 'message',
            eventKey: msgKey,
            accountId: matchedAccount?.id || null,
            headers: { phoneNumberId },
            payload: {
              kind: 'message',
              messagePayload: {
                accountId: matchedAccount?.id || null,
                phoneNumberId,
                from,
                senderName,
                text,
                messageType,
                mediaFilename,
                mediaMime,
                mediaId,
                mediaSha256,
                replyToExternalId,
                providerTimestamp,
                contextMetadata,
                interactiveReplyId,
                interactiveReplyTitle,
                flowResponseJson,
                messageId: msg.id,
                workspaceId: eventWsId
              }
            },
            enqueue: true
          });
          if (!outbox.duplicate) anyFresh = true;
        }
      }
    }

    if (totalEvents === 0) {
      const bodyKey = `wa_body_${computeBodyHash(req.rawBody, body)}`;
      const outbox = await persistWebhookOutboxEvent({
        workspaceId: detectedWsId,
        provider: 'whatsapp',
        eventType: 'raw',
        eventKey: bodyKey,
        payload: { kind: 'raw', body },
        enqueue: false
      });
      if (outbox.duplicate) {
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
// 3. UNIFIED 3-COLUMN INBOX, REAL-TIME SSE & CONVERSATION MANAGEMENT
// ============================================================================
router.get('/events', (req, res) => {
  const wsId = req.user.workspaceId;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  res.write(`event: connected\ndata: ${JSON.stringify({ workspaceId: wsId, ts: new Date().toISOString() })}\n\n`);
  const unsubscribe = subscribeWhatsAppSseClient(wsId, res);
  req.on('close', unsubscribe);
  req.on('aborted', unsubscribe);
});

router.get('/conversations', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { accountId = 'all', filter = 'all', search = '' } = req.query;
    let sql = `
      SELECT c.*,
             a.account_name,
             a.phone_number as account_phone,
             (SELECT m.message_text FROM whatsapp_messages m WHERE m.workspace_id = c.workspace_id AND m.account_id = c.account_id AND m.phone_number = c.phone_number ORDER BY m.created_at DESC LIMIT 1) as last_message,
             (SELECT m.direction FROM whatsapp_messages m WHERE m.workspace_id = c.workspace_id AND m.account_id = c.account_id AND m.phone_number = c.phone_number ORDER BY m.created_at DESC LIMIT 1) as last_direction,
             (SELECT m.status FROM whatsapp_messages m WHERE m.workspace_id = c.workspace_id AND m.account_id = c.account_id AND m.phone_number = c.phone_number ORDER BY m.created_at DESC LIMIT 1) as last_msg_status,
             (SELECT m.created_at FROM whatsapp_messages m WHERE m.workspace_id = c.workspace_id AND m.account_id = c.account_id AND m.phone_number = c.phone_number ORDER BY m.created_at DESC LIMIT 1) as last_message_at
      FROM whatsapp_contacts c
      LEFT JOIN whatsapp_accounts a ON a.id = c.account_id
      WHERE c.workspace_id = $1
    `;
    const params = [wsId];
    let p = 2;

    if (accountId && accountId !== 'all') {
      sql += ` AND c.account_id = $${p++}`;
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
      sql += ` AND (c.name ILIKE $${p} OR c.phone_number ILIKE $${p} OR COALESCE(c.tags, '') ILIKE $${p} OR EXISTS (SELECT 1 FROM whatsapp_messages m2 WHERE m2.workspace_id = c.workspace_id AND m2.account_id = c.account_id AND m2.phone_number = c.phone_number AND m2.message_text ILIKE $${p}))`;
      params.push(q);
      p++;
    }

    sql += ' ORDER BY COALESCE(c.last_contacted_at, c.created_at) DESC';
    const rawRows = await query(sql, params);
    const rows = rawRows.map((c) => ({ ...c, within_24h_window: isWithinCustomerServiceWindow(c) }));

    res.json({ success: true, conversations: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/conversations/:id', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { id } = req.params;
    const { accountId, markRead } = req.query;
    const contact = /^\d+$/.test(String(id))
      ? await queryOne('SELECT * FROM whatsapp_contacts WHERE id = $1 AND workspace_id = $2', [Number(id), wsId])
      : await queryOne(
          'SELECT * FROM whatsapp_contacts WHERE workspace_id = $1 AND phone_number = $2 AND ($3::text IS NULL OR account_id = $3)',
          [wsId, formatPhoneNumber(id), accountId || null]
        );

    if (!contact) return res.status(404).json({ success: false, error: 'Conversation not found.' });

    if (markRead !== '0' && contact.unread_count > 0) {
      await execute('UPDATE whatsapp_contacts SET unread_count = 0 WHERE id = $1', [contact.id]);
      contact.unread_count = 0;
      await publishWhatsAppRealtimeEvent(
        'conversation:updated',
        { accountId: contact.account_id, contactId: contact.id, phoneNumber: contact.phone_number, contact: { ...contact, within_24h_window: isWithinCustomerServiceWindow(contact) } },
        wsId
      );
    }

    const messages = await query(
      'SELECT * FROM whatsapp_messages WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3 ORDER BY created_at ASC',
      [wsId, contact.account_id, contact.phone_number]
    );

    const notes = await query(
      'SELECT * FROM whatsapp_conversation_notes WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3 ORDER BY created_at DESC',
      [wsId, contact.account_id, contact.phone_number]
    );

    const account = await getWhatsAppAccount(contact.account_id, { workspaceId: wsId });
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

router.post('/conversations/:id/state', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const contact = await queryOne('SELECT * FROM whatsapp_contacts WHERE id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    if (!contact) return res.status(404).json({ success: false, error: 'Conversation not found.' });

    const { conversation_status, ai_paused, ai_pause_minutes, is_important, assigned_to, owner, status, lead_quality, tags, notes, name, email, location } = req.body;

    let pausedUntil = contact.ai_paused_until;
    if (ai_paused === true && ai_pause_minutes) {
      pausedUntil = new Date(Date.now() + Number(ai_pause_minutes) * 60000).toISOString();
    } else if (ai_paused === false) {
      pausedUntil = null;
    }

    await execute(
      `UPDATE whatsapp_contacts
       SET conversation_status = COALESCE($1, conversation_status),
           ai_paused = COALESCE($2, ai_paused),
           ai_paused_until = $3,
           is_important = COALESCE($4, is_important),
           assigned_to = COALESCE($5, assigned_to),
           owner = COALESCE($6, owner),
           status = COALESCE($7, status),
           lead_quality = COALESCE($8, lead_quality),
           tags = COALESCE($9, tags),
           notes = COALESCE($10, notes),
           name = COALESCE($11, name),
           email = COALESCE($12, email),
           location = COALESCE($13, location),
           updated_at = NOW()
       WHERE id = $14`,
      [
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
      ]
    );

    const updated = await queryOne('SELECT * FROM whatsapp_contacts WHERE id = $1', [contact.id]);
    res.json({ success: true, contact: { ...updated, within_24h_window: isWithinCustomerServiceWindow(updated) } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/conversations/:id/notes', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const contact = await queryOne('SELECT * FROM whatsapp_contacts WHERE id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    if (!contact) return res.status(404).json({ success: false, error: 'Conversation not found.' });
    const { note_text, author = 'Team' } = req.body;
    if (!note_text || !note_text.trim()) return res.status(400).json({ success: false, error: 'Note text is required.' });

    const note = await queryOne(
      'INSERT INTO whatsapp_conversation_notes (workspace_id, account_id, contact_id, phone_number, author, note_text) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
      [wsId, contact.account_id, contact.id, contact.phone_number, author, note_text.trim()]
    );
    res.json({ success: true, note });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/conversations/:id/suggest-reply', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const contact = await queryOne('SELECT * FROM whatsapp_contacts WHERE id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    if (!contact) return res.status(404).json({ success: false, error: 'Conversation not found.' });
    const account = await resolveWhatsAppAccount(contact.account_id, null, wsId);
    const history = await query('SELECT * FROM whatsapp_messages WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3 ORDER BY created_at ASC', [wsId, contact.account_id, contact.phone_number]);
    const result = await suggestReplyForConversation({ account, contact, conversationHistory: history, workspaceId: wsId });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/conversations/:id/qualify', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const contact = await queryOne('SELECT * FROM whatsapp_contacts WHERE id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    if (!contact) return res.status(404).json({ success: false, error: 'Conversation not found.' });
    const account = await resolveWhatsAppAccount(contact.account_id, null, wsId);
    const history = await query('SELECT * FROM whatsapp_messages WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3 ORDER BY created_at ASC', [wsId, contact.account_id, contact.phone_number]);
    const qual = await qualifyLeadFromConversation({ account, contact, conversationHistory: history, workspaceId: wsId });
    if (!qual) return res.status(400).json({ success: false, error: 'Could not extract AI qualification (verify AI API key and messages).' });

    const mergedTags = [...new Set([...String(contact.tags || '').split(',').map((t) => t.trim()).filter(Boolean), ...qual.tags])].join(',');
    await execute(
      `UPDATE whatsapp_contacts
       SET intent = COALESCE($1, intent),
           budget = COALESCE($2, budget),
           requirements = COALESCE($3, requirements),
           urgency = COALESCE($4, urgency),
           lead_quality = $5,
           lead_score = $6,
           ai_last_summary = COALESCE($7, ai_last_summary),
           tags = $8,
           updated_at = NOW()
       WHERE id = $9`,
      [qual.intent, qual.budget, qual.requirements, qual.urgency, qual.lead_quality, qual.lead_score, qual.summary, mergedTags, contact.id]
    );

    res.json({ success: true, qualification: qual, contact: await queryOne('SELECT * FROM whatsapp_contacts WHERE id = $1', [contact.id]) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ============================================================================
// 4. CONTACTS CRUD
// ============================================================================
router.get('/contacts', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { accountId, status, leadQuality, optInStatus, search } = req.query;
    let sql = 'SELECT * FROM whatsapp_contacts WHERE workspace_id = $1';
    const params = [wsId];
    let p = 2;

    if (accountId && accountId !== 'all') {
      sql += ` AND account_id = $${p++}`;
      params.push(accountId);
    }
    if (status && status !== 'all') {
      sql += ` AND status = $${p++}`;
      params.push(status);
    }
    if (leadQuality && leadQuality !== 'all') {
      sql += ` AND lead_quality = $${p++}`;
      params.push(leadQuality);
    }
    if (optInStatus && optInStatus !== 'all') {
      sql += ` AND opt_in_status = $${p++}`;
      params.push(optInStatus);
    }
    if (search) {
      sql += ` AND (name ILIKE $${p} OR phone_number ILIKE $${p} OR COALESCE(tags,'') ILIKE $${p} OR COALESCE(email,'') ILIKE $${p})`;
      params.push(`%${search}%`);
      p++;
    }

    sql += ' ORDER BY COALESCE(last_contacted_at, created_at) DESC';
    const rows = await query(sql, params);
    const contacts = rows.map((c) => ({ ...c, within_24h_window: isWithinCustomerServiceWindow(c) }));
    res.json({ success: true, contacts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/contacts', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { account_id, phone_number, name, email = null, location = null, source = 'manual', status = 'new', lead_quality = 'warm', tags = '', notes = '', opt_in_status = 'opted_in', owner = null, assigned_to = null, custom_fields = {} } = req.body;

    const cleanPhone = formatPhoneNumber(phone_number);
    if (!cleanPhone) return res.status(400).json({ success: false, error: 'Valid phone number is required.' });

    const acct = await resolveWhatsAppAccount(account_id, null, wsId);
    const targetAcctId = acct ? acct.id : account_id || '';

    const contact = await queryOne(
      `INSERT INTO whatsapp_contacts (
         workspace_id, account_id, phone_number, name, email, location, source, status, lead_quality,
         tags, notes, opt_in_status, owner, assigned_to, custom_fields_json
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb)
       ON CONFLICT (workspace_id, account_id, phone_number) DO UPDATE SET
         name = COALESCE(NULLIF(EXCLUDED.name, ''), whatsapp_contacts.name),
         email = COALESCE(EXCLUDED.email, whatsapp_contacts.email),
         location = COALESCE(EXCLUDED.location, whatsapp_contacts.location),
         source = COALESCE(EXCLUDED.source, whatsapp_contacts.source),
         status = COALESCE(EXCLUDED.status, whatsapp_contacts.status),
         lead_quality = COALESCE(EXCLUDED.lead_quality, whatsapp_contacts.lead_quality),
         tags = COALESCE(EXCLUDED.tags, whatsapp_contacts.tags),
         notes = COALESCE(EXCLUDED.notes, whatsapp_contacts.notes),
         opt_in_status = COALESCE(EXCLUDED.opt_in_status, whatsapp_contacts.opt_in_status),
         owner = COALESCE(EXCLUDED.owner, whatsapp_contacts.owner),
         assigned_to = COALESCE(EXCLUDED.assigned_to, whatsapp_contacts.assigned_to),
         custom_fields_json = COALESCE(EXCLUDED.custom_fields_json, whatsapp_contacts.custom_fields_json),
         updated_at = NOW()
       RETURNING *`,
      [wsId, targetAcctId, cleanPhone, name ? name.trim() : 'New Lead', email, location, source, status, lead_quality, tags, notes, opt_in_status, owner, assigned_to, JSON.stringify(custom_fields || {})]
    );

    await logActivity('whatsapp', 'lead_created', 'success', `Added/Updated lead: ${name || cleanPhone}`, wsId);
    res.json({ success: true, phone_number: cleanPhone, contact });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/contacts/:id', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    await execute('DELETE FROM whatsapp_list_members WHERE contact_id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    await execute('DELETE FROM whatsapp_contacts WHERE id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    res.json({ success: true, message: 'Contact removed' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// 5. MESSAGES, RICH SEND, SIMULATOR & LEGACY SETTINGS/WEB ROUTES
// ============================================================================
router.get('/messages/:phone', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const cleanPhone = formatPhoneNumber(req.params.phone);
    const { accountId } = req.query;
    const messages =
      accountId && accountId !== 'all'
        ? await query('SELECT * FROM whatsapp_messages WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3 ORDER BY created_at ASC', [wsId, accountId, cleanPhone])
        : await query('SELECT * FROM whatsapp_messages WHERE workspace_id = $1 AND phone_number = $2 ORDER BY created_at ASC', [wsId, cleanPhone]);

    const contact =
      accountId && accountId !== 'all'
        ? await queryOne('SELECT * FROM whatsapp_contacts WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3', [wsId, accountId, cleanPhone])
        : await queryOne('SELECT * FROM whatsapp_contacts WHERE workspace_id = $1 AND phone_number = $2 LIMIT 1', [wsId, cleanPhone]);

    res.json({ success: true, contact, messages });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/send', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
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
      reply_to_message_id = null,
      reply_to_external_id = null,
      client_msg_id = null,
      enforce_24h_window = false,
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
      replyToMessageId: reply_to_message_id,
      replyToExternalId: reply_to_external_id,
      clientMsgId: client_msg_id,
      enforce24hWindow: Boolean(enforce_24h_window),
      allowSimulated: Boolean(allow_simulated),
      senderName: req.user?.displayName || 'Agent Desk',
      workspaceId: wsId
    });

    if (pause_ai) {
      const cleanPhone = formatPhoneNumber(phone_number);
      const acct = await resolveWhatsAppAccount(result.accountId, null, wsId);
      const pauseMins = Number(acct?.aiConfig?.resumeAfterMinutes || 120);
      const until = pauseMins > 0 ? new Date(Date.now() + pauseMins * 60000).toISOString() : null;
      await execute('UPDATE whatsapp_contacts SET ai_paused = 1, ai_paused_until = $1, updated_at = NOW() WHERE workspace_id = $2 AND account_id = $3 AND phone_number = $4', [
        until,
        wsId,
        result.accountId,
        cleanPhone
      ]);
    }

    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({
      success: false,
      error: err.message,
      ...(err.failedMessage ? { failedMessage: err.failedMessage } : {})
    });
  }
});

router.post('/messages/:id/retry', async (req, res) => {
  try {
    const result = await retryFailedWhatsAppMessage(
      req.params.id,
      req.user.workspaceId,
      Boolean(req.body?.allow_simulated)
    );
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({
      success: false,
      error: err.message,
      ...(err.failedMessage ? { failedMessage: err.failedMessage } : {})
    });
  }
});

router.post('/broadcast', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { accountId, message_template, filter_status, filter_tag, allow_simulated = false } = req.body;
    if (!message_template) return res.status(400).json({ success: false, error: 'Message template is required' });

    let sql = "SELECT * FROM whatsapp_contacts WHERE workspace_id = $1 AND COALESCE(opt_in_status, 'opted_in') != 'opted_out'";
    const params = [wsId];
    let p = 2;
    if (accountId && accountId !== 'all') {
      sql += ` AND account_id = $${p++}`;
      params.push(accountId);
    }
    if (filter_status && filter_status !== 'all') {
      sql += ` AND status = $${p++}`;
      params.push(filter_status);
    }
    if (filter_tag) {
      sql += ` AND tags ILIKE $${p++}`;
      params.push(`%${filter_tag}%`);
    }

    const contacts = await query(sql, params);
    let sentCount = 0;
    let failedCount = 0;
    let outsideWindowCount = 0;
    // Partners reject free text more than 24 hours after the customer's last message.
    const bspAccountIds = new Set((await listWhatsAppAccounts(wsId)).filter(isBspAccount).map((a) => a.id));

    for (const c of contacts) {
      const personalized = message_template.replace(/\{\{?name\}?\}/gi, c.name || 'Friend');
      if (bspAccountIds.has(accountId || c.account_id) && !allow_simulated && !isWithinCustomerServiceWindow(c)) {
        outsideWindowCount++;
        failedCount++;
        continue;
      }
      try {
        await sendWhatsAppMessage(c.phone_number, personalized, { accountId: accountId || c.account_id, allowSimulated: Boolean(allow_simulated) }, wsId);
        sentCount++;
      } catch {
        failedCount++;
      }
    }

    await logActivity('whatsapp', 'broadcast_sent', 'success', `Sent automated broadcast to ${sentCount} leads (${failedCount} failed)`, wsId);
    res.json({ success: true, sentCount, failedCount, outsideWindowCount, total: contacts.length });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/simulate', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { accountId, phone_number, sender_name, message } = req.body;
    const testPhone = formatPhoneNumber(phone_number) || '919876543210';

    const result = await handleIncomingWhatsAppMessage({
      accountId: accountId || null,
      from: testPhone,
      senderName: sender_name || 'Test Lead',
      text: message,
      messageId: `sim_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      isSimulation: true,
      workspaceId: wsId
    });

    const targetAcct = await resolveWhatsAppAccount(accountId, null, wsId);
    const messages = targetAcct
      ? await query('SELECT * FROM whatsapp_messages WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3 ORDER BY created_at ASC', [wsId, targetAcct.id, testPhone])
      : await query('SELECT * FROM whatsapp_messages WHERE workspace_id = $1 AND phone_number = $2 ORDER BY created_at ASC', [wsId, testPhone]);
    const contact = targetAcct
      ? await queryOne('SELECT * FROM whatsapp_contacts WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3', [wsId, targetAcct.id, testPhone])
      : await queryOne('SELECT * FROM whatsapp_contacts WHERE workspace_id = $1 AND phone_number = $2 LIMIT 1', [wsId, testPhone]);

    res.json({ success: true, result, contact, messages });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/settings', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const settings = {
      WHATSAPP_AUTO_REPLY_ENABLED: (await getSetting('WHATSAPP_AUTO_REPLY_ENABLED', wsId)) || '1',
      WHATSAPP_PHONE_NUMBER_ID: (await getSetting('WHATSAPP_PHONE_NUMBER_ID', wsId)) || '',
      WHATSAPP_ACCESS_TOKEN: (await getSetting('WHATSAPP_ACCESS_TOKEN', wsId)) ? '••••••••••••••••' : '',
      WHATSAPP_VERIFY_TOKEN: (await getSetting('WHATSAPP_VERIFY_TOKEN', wsId)) || 'social_manager_wa_token',
      WHATSAPP_HUMAN_HELP_NAME: (await getSetting('WHATSAPP_HUMAN_HELP_NAME', wsId)) || '',
      WHATSAPP_HUMAN_HELP_PHONE: (await getSetting('WHATSAPP_HUMAN_HELP_PHONE', wsId)) || '',
      WHATSAPP_HUMAN_HELP_EMAIL: (await getSetting('WHATSAPP_HUMAN_HELP_EMAIL', wsId)) || '',
      WHATSAPP_WELCOME_MESSAGE: (await getSetting('WHATSAPP_WELCOME_MESSAGE', wsId)) || '',
      WHATSAPP_KNOWLEDGE_BASE: (await getSetting('WHATSAPP_KNOWLEDGE_BASE', wsId)) || ''
    };
    res.json({ success: true, settings });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/settings', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const settings = req.body || {};
    for (const [key, val] of Object.entries(settings)) {
      if (PROTECTED_SYSTEM_SETTINGS.has(key) || isMaskedPlaceholder(val)) continue;
      await setSetting(key, val, wsId);
    }
    await logActivity('whatsapp', 'settings_update', 'success', 'Updated WhatsApp global settings', wsId);
    res.json({ success: true, message: 'Settings saved successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/web/status', (_req, res) => {
  res.json({
    success: true,
    connected: false,
    status: 'disabled',
    message: 'Unofficial WhatsApp Web QR is disabled. Connect via Official Meta Business Cloud API in Settings.'
  });
});

router.post('/web/connect', async (_req, res) => {
  res.status(410).json({
    success: false,
    error: 'Unofficial WhatsApp Web QR connections are disabled. Configure Official Meta Business Cloud API in Settings.'
  });
});

router.post('/web/disconnect', async (_req, res) => {
  res.json({ success: true });
});

router.use('/', require('./whatsappExtended'));

module.exports = router;
