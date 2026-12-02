const fs = require('node:fs');
const path = require('node:path');
const { db, getSetting, logActivity, createNotification } = require('../db');
const { polishReplyWithAi } = require('./ai');
const baileys = require('./baileys');
const { ensureWhatsAppSchema } = require('./whatsappSchema');
const {
  GRAPH_BASE,
  formatPhoneNumber,
  resolveWhatsAppAccount,
  saveWhatsAppAccount
} = require('./whatsappAccounts');
const {
  isHumanEscalationRequested,
  isWithinBusinessHours,
  generateWhatsAppAiReply,
  qualifyLeadFromConversation
} = require('./whatsappAi');

ensureWhatsAppSchema();

function parseJson(raw, fallback) {
  if (!raw) return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function renderWhatsAppTemplate(template, vars = {}) {
  const safe = {
    name: vars.name || vars.senderName || 'there',
    phone: vars.phone || vars.phone_number || '',
    email: vars.email || '',
    status: vars.status || 'new',
    ...vars
  };
  return String(template || '')
    .replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, k) => (safe[k] !== undefined && safe[k] !== null ? String(safe[k]) : ''))
    .replace(/\{([a-zA-Z0-9_]+)\}/g, (_, k) => (safe[k] !== undefined && safe[k] !== null ? String(safe[k]) : ''));
}

function getHumanEscalationMessage(senderName, account = null) {
  const aiCfg = account?.aiConfig || {};
  const helpName = aiCfg.handoffName || getSetting('WHATSAPP_HUMAN_HELP_NAME') || 'Our Support Manager';
  const helpPhone = aiCfg.handoffPhone || getSetting('WHATSAPP_HUMAN_HELP_PHONE') || '';
  const helpEmail = aiCfg.handoffEmail || getSetting('WHATSAPP_HUMAN_HELP_EMAIL') || '';
  const greeting = senderName ? `Hi ${senderName}! ` : '';

  const lines = [`${greeting}I understand you'd like to speak with our team!`];
  lines.push(`\nOur specialist *${helpName}* will assist you.`);
  if (helpPhone) lines.push(`Phone / WhatsApp: ${helpPhone}`);
  if (helpEmail) lines.push(`Email: ${helpEmail}`);
  lines.push('\nOur team has been alerted to your inquiry and will reach out shortly.');
  return lines.join('\n');
}

function isWithinCustomerServiceWindow(contact) {
  if (!contact?.last_inbound_at) return false;
  const ts = Date.parse(String(contact.last_inbound_at).replace(' ', 'T') + (String(contact.last_inbound_at).includes('T') || String(contact.last_inbound_at).endsWith('Z') ? '' : 'Z'));
  if (!Number.isFinite(ts)) return false;
  return (Date.now() - ts) <= 24 * 60 * 60 * 1000;
}

function resolveLocalUploadPath(mediaUrl) {
  if (!mediaUrl || typeof mediaUrl !== 'string') return null;
  if (mediaUrl.startsWith('/uploads/')) {
    const cleanRel = mediaUrl.replace(/^\/uploads\//, '').replace(/\.\./g, '');
    const full = path.join(__dirname, '../../uploads', cleanRel);
    return fs.existsSync(full) ? full : null;
  }
  return null;
}

async function uploadMediaToMeta(account, localFilePath, mimeType = 'application/octet-stream') {
  const buf = fs.readFileSync(localFilePath);
  const filename = path.basename(localFilePath);
  const ext = path.extname(filename).toLowerCase();
  const inferredMime = mimeType !== 'application/octet-stream'
    ? mimeType
    : ext === '.png'
      ? 'image/png'
      : (ext === '.jpg' || ext === '.jpeg')
        ? 'image/jpeg'
        : ext === '.webp'
          ? 'image/webp'
          : ext === '.mp4'
            ? 'video/mp4'
            : ext === '.pdf'
              ? 'application/pdf'
              : 'application/octet-stream';

  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', inferredMime);
  form.append('file', new Blob([buf], { type: inferredMime }), filename);

  const res = await fetch(`${GRAPH_BASE}/${encodeURIComponent(account.phone_number_id)}/media`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${account.accessToken}` },
    body: form
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id) {
    throw new Error(data.error?.message || `Meta media upload failed (${res.status})`);
  }
  return data.id;
}

function buildInteractiveCloudPayload(interactive, fallbackBody = '') {
  if (!interactive) return null;
  const bodyText = String(interactive.body || fallbackBody || 'Please select an option:').slice(0, 1024);

  if (interactive.type === 'button' || interactive.type === 'buttons') {
    const buttons = (interactive.buttons || interactive.options || []).slice(0, 3).map((btn, idx) => ({
      type: 'reply',
      reply: {
        id: String(btn.id || `btn_${idx + 1}`).slice(0, 256),
        title: String(btn.title || `Option ${idx + 1}`).slice(0, 20)
      }
    }));
    if (buttons.length === 0) return null;
    return {
      type: 'button',
      ...(interactive.header ? { header: { type: 'text', text: String(interactive.header).slice(0, 60) } } : {}),
      body: { text: bodyText },
      ...(interactive.footer ? { footer: { text: String(interactive.footer).slice(0, 60) } } : {}),
      action: { buttons }
    };
  }

  if (interactive.type === 'list') {
    const rows = (interactive.rows || interactive.options || []).slice(0, 10).map((opt, idx) => ({
      id: String(opt.id || `opt_${idx + 1}`).slice(0, 200),
      title: String(opt.title || `Option ${idx + 1}`).slice(0, 24),
      ...(opt.description ? { description: String(opt.description).slice(0, 72) } : {})
    }));
    if (rows.length === 0) return null;
    return {
      type: 'list',
      ...(interactive.header ? { header: { type: 'text', text: String(interactive.header).slice(0, 60) } } : {}),
      body: { text: bodyText },
      ...(interactive.footer ? { footer: { text: String(interactive.footer).slice(0, 60) } } : {}),
      action: {
        button: String(interactive.buttonText || 'View Options').slice(0, 20),
        sections: [{ title: String(interactive.sectionTitle || 'Menu').slice(0, 24), rows }]
      }
    };
  }

  if (interactive.type === 'flow') {
    return {
      type: 'flow',
      ...(interactive.header ? { header: { type: 'text', text: String(interactive.header).slice(0, 60) } } : {}),
      body: { text: bodyText },
      ...(interactive.footer ? { footer: { text: String(interactive.footer).slice(0, 60) } } : {}),
      action: {
        name: 'flow',
        parameters: {
          flow_message_version: '3',
          flow_token: interactive.flowToken || `flow_${Date.now()}`,
          flow_id: interactive.flowId,
          flow_cta: String(interactive.cta || 'Open Form').slice(0, 30),
          flow_action: 'navigate'
        }
      }
    };
  }

  return null;
}

function formatInteractiveAsPlainText(interactive, fallbackBody = '') {
  const lines = [];
  if (interactive?.header) lines.push(`*${interactive.header}*`);
  lines.push(interactive?.body || fallbackBody || '');
  const opts = interactive?.buttons || interactive?.rows || interactive?.options || [];
  if (opts.length > 0) {
    lines.push('');
    opts.forEach((opt, idx) => {
      lines.push(`${idx + 1}. *${opt.title}*${opt.description ? ` - ${opt.description}` : ''}`);
    });
  }
  if (interactive?.footer) lines.push(`\n_${interactive.footer}_`);
  return lines.filter((l) => l !== null && l !== undefined).join('\n').trim();
}

function buildWelcomeInteractivePayload(account, contact) {
  const cfg = account?.welcomeConfig || {};
  const renderedBody = renderWhatsAppTemplate(cfg.message || 'Hello {name}! How can we help you today?', {
    name: contact?.name || 'there',
    phone: contact?.phone_number || ''
  });
  const opts = Array.isArray(cfg.options) ? cfg.options : [];
  if (!cfg.interactiveType || cfg.interactiveType === 'none' || opts.length === 0) {
    return { messageType: 'text', content: renderedBody, interactive: null };
  }
  if (cfg.interactiveType === 'buttons' && opts.length <= 3) {
    return {
      messageType: 'interactive',
      content: renderedBody,
      interactive: {
        type: 'button',
        header: cfg.headerText || '',
        body: renderedBody,
        footer: cfg.footerText || '',
        buttons: opts.slice(0, 3)
      }
    };
  }
  return {
    messageType: 'interactive',
    content: renderedBody,
    interactive: {
      type: 'list',
      header: cfg.headerText || '',
      body: renderedBody,
      footer: cfg.footerText || '',
      buttonText: cfg.buttonText || 'View Menu',
      sectionTitle: 'Menu Options',
      rows: opts.slice(0, 10)
    }
  };
}

async function sendRichWhatsAppMessage({
  accountId = null,
  toPhone,
  messageType = 'text',
  content = '',
  mediaUrl = null,
  mediaMime = 'application/octet-stream',
  mediaFilename = null,
  interactive = null,
  template = null,
  allowSimulated = false,
  aiGenerated = false,
  modelUsed = null,
  bypassOptInCheck = false,
  enforce24hWindow = false,
  senderName = 'Business Desk'
}) {
  const cleanPhone = formatPhoneNumber(toPhone);
  if (!cleanPhone) {
    throw new Error('Valid recipient phone number is required.');
  }

  let account = resolveWhatsAppAccount(accountId);
  if (!account && allowSimulated) {
    account = {
      id: accountId || 'wa_default',
      connection_type: 'cloud_api',
      phone_number_id: '',
      accessToken: '',
      messagingSettings: {}
    };
  }
  if (!account) {
    throw new Error('No WhatsApp Business account connected. Add a Cloud API or QR account in Settings first.');
  }

  const contact = db.prepare('SELECT * FROM whatsapp_contacts WHERE account_id = ? AND phone_number = ?')
    .get(account.id, cleanPhone);

  if (contact && contact.opt_in_status === 'opted_out' && !bypassOptInCheck) {
    throw new Error(`Policy block: ${cleanPhone} has opted out (STOP). Re-opt-in required before sending.`);
  }

  if (enforce24hWindow && account.messagingSettings?.enforce24hWindowForFreeform !== false && messageType !== 'template') {
    if (!isWithinCustomerServiceWindow(contact)) {
      throw new Error('Outside WhatsApp 24-hour Customer Service Window: an approved WhatsApp Template message is required.');
    }
  }

  let renderedText = content || '';
  if (contact) {
    const cf = parseJson(contact.custom_fields_json, {});
    renderedText = renderWhatsAppTemplate(renderedText, {
      name: contact.name,
      phone: contact.phone_number,
      email: contact.email,
      status: contact.status,
      ...cf
    });
  }

  let externalMessageId = null;
  let deliveryStatus = 'sent';
  let deliveryError = null;
  const localFilePath = resolveLocalUploadPath(mediaUrl);

  if (account.connection_type === 'baileys_qr' && !allowSimulated) {
    const st = baileys.getStatus(account.id);
    if (st.status !== 'connected') {
      throw new Error(`WhatsApp Web QR account "${account.account_name}" is disconnected. Scan QR to connect.`);
    }
    try {
      const outboundText = messageType === 'interactive'
        ? formatInteractiveAsPlainText(interactive, renderedText)
        : messageType === 'template'
          ? (renderedText || `[Template: ${template?.name}]`)
          : renderedText;

      await baileys.sendBaileysMessage(
        account.id,
        cleanPhone,
        outboundText,
        mediaUrl && localFilePath ? { mediaPath: localFilePath, messageType, mimeType: mediaMime, filename: mediaFilename } : null
      );
      deliveryStatus = 'sent';
    } catch (err) {
      deliveryStatus = 'failed';
      deliveryError = err.message;
    }
  } else if (account.connection_type === 'cloud_api' && account.phone_number_id && account.accessToken) {
    try {
      let apiPayload = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: cleanPhone
      };

      if (messageType === 'template' && template?.name) {
        apiPayload.type = 'template';
        apiPayload.template = {
          name: template.name,
          language: { code: template.language || 'en_US' },
          ...(Array.isArray(template.components) && template.components.length > 0 ? { components: template.components } : {})
        };
      } else if (messageType === 'interactive' && interactive) {
        const cloudInteractive = buildInteractiveCloudPayload(interactive, renderedText);
        if (!cloudInteractive) throw new Error('Invalid interactive message configuration.');
        apiPayload.type = 'interactive';
        apiPayload.interactive = cloudInteractive;
      } else if ((messageType === 'image' || messageType === 'video' || messageType === 'document') && (mediaUrl || localFilePath)) {
        let mediaObj = {};
        if (localFilePath) {
          const mediaId = await uploadMediaToMeta(account, localFilePath, mediaMime);
          mediaObj = { id: mediaId };
        } else {
          mediaObj = { link: mediaUrl };
        }
        if (renderedText) mediaObj.caption = renderedText;
        if (messageType === 'document' && (mediaFilename || localFilePath)) {
          mediaObj.filename = mediaFilename || path.basename(localFilePath);
        }
        apiPayload.type = messageType;
        apiPayload[messageType] = mediaObj;
      } else {
        apiPayload.type = 'text';
        apiPayload.text = { body: renderedText, preview_url: /https?:\/\//i.test(renderedText) };
      }

      const res = await fetch(`${GRAPH_BASE}/${encodeURIComponent(account.phone_number_id)}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${account.accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(apiPayload)
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) {
        deliveryStatus = 'failed';
        deliveryError = data.error?.message || `Meta Cloud API HTTP ${res.status}`;
      } else {
        externalMessageId = data.messages?.[0]?.id || null;
        deliveryStatus = 'sent';
      }
    } catch (err) {
      deliveryStatus = 'failed';
      deliveryError = err.message;
    }
  } else if (allowSimulated) {
    deliveryStatus = 'delivered';
    externalMessageId = `sim_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  } else {
    throw new Error(`WhatsApp account "${account.account_name}" is missing Cloud API Phone Number ID or Access Token.`);
  }

  const storedText = messageType === 'interactive'
    ? formatInteractiveAsPlainText(interactive, renderedText)
    : messageType === 'template'
      ? (renderedText || `[Template: ${template?.name}]`)
      : renderedText;

  const messageId = `wa_out_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  db.prepare(`
    INSERT INTO whatsapp_messages (
      id, account_id, external_message_id, phone_number, direction, sender_name,
      message_type, message_text, media_url, media_mime, media_filename,
      interactive_json, template_name, ai_generated, model_used,
      status, delivery_error, is_escalated
    ) VALUES (?, ?, ?, ?, 'outbound', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
  `).run(
    messageId,
    account.id,
    externalMessageId,
    cleanPhone,
    senderName,
    messageType,
    storedText,
    mediaUrl || null,
    mediaMime || null,
    mediaFilename || null,
    interactive ? JSON.stringify(interactive) : null,
    template?.name || null,
    aiGenerated ? 1 : 0,
    modelUsed || null,
    deliveryStatus,
    deliveryError
  );

  db.prepare(`
    UPDATE whatsapp_contacts
    SET last_contacted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
    WHERE account_id = ? AND phone_number = ?
  `).run(account.id, cleanPhone);

  if (deliveryStatus === 'failed') {
    logActivity('whatsapp', 'message_failed', 'failed', `Send to ${cleanPhone} failed: ${deliveryError}`);
    throw new Error(deliveryError || 'WhatsApp delivery failed');
  }

  return {
    messageId,
    externalMessageId,
    accountId: account.id,
    status: deliveryStatus,
    text: storedText
  };
}

// Backward-compatible wrapper
async function sendWhatsAppMessage(toPhone, messageText, options = {}) {
  return await sendRichWhatsAppMessage({
    accountId: options.accountId || null,
    toPhone,
    messageType: options.messageType || 'text',
    content: messageText,
    mediaUrl: options.mediaUrl || null,
    interactive: options.interactive || null,
    template: options.template || null,
    allowSimulated: Boolean(options.allowSimulated),
    aiGenerated: Boolean(options.aiGenerated),
    modelUsed: options.modelUsed || null
  });
}

function upsertContactOnInbound(accountId, cleanPhone, senderName) {
  let contact = db.prepare('SELECT * FROM whatsapp_contacts WHERE account_id = ? AND phone_number = ?').get(accountId, cleanPhone);
  let isNewContact = false;

  if (!contact) {
    isNewContact = true;
    db.prepare(`
      INSERT INTO whatsapp_contacts (
        account_id, phone_number, name, source, status, tags, opt_in_status,
        lead_quality, lead_score, conversation_status, unread_count, last_inbound_at, last_contacted_at
      ) VALUES (?, ?, ?, 'inbound', 'new', 'lead', 'opted_in', 'warm', 25, 'open', 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run(accountId, cleanPhone, senderName || `WhatsApp ${cleanPhone}`);
    contact = db.prepare('SELECT * FROM whatsapp_contacts WHERE account_id = ? AND phone_number = ?').get(accountId, cleanPhone);
  } else {
    const shouldUpdateName = senderName && (!contact.name || contact.name.startsWith('WhatsApp ') || contact.name === 'New Lead');
    db.prepare(`
      UPDATE whatsapp_contacts
      SET name = COALESCE(?, name),
          conversation_status = CASE WHEN conversation_status = 'resolved' THEN 'open' ELSE conversation_status END,
          unread_count = COALESCE(unread_count, 0) + 1,
          last_inbound_at = CURRENT_TIMESTAMP,
          last_contacted_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(shouldUpdateName ? senderName : null, contact.id);
    contact = db.prepare('SELECT * FROM whatsapp_contacts WHERE id = ?').get(contact.id);
  }

  return { contact, isNewContact };
}

function matchWelcomeOption(welcomeConfig, text, interactiveReplyId) {
  const opts = Array.isArray(welcomeConfig?.options) ? welcomeConfig.options : [];
  if (opts.length === 0) return null;

  if (interactiveReplyId) {
    const byId = opts.find((o) => String(o.id) === String(interactiveReplyId));
    if (byId) return byId;
  }

  const trimmed = String(text || '').trim().toLowerCase();
  if (!trimmed) return null;

  const num = Number(trimmed);
  if (Number.isInteger(num) && num >= 1 && num <= opts.length) {
    return opts[num - 1];
  }

  return opts.find((o) => String(o.title || '').trim().toLowerCase() === trimmed) || null;
}

async function handleIncomingWhatsAppMessage({
  accountId = null,
  phoneNumberId = null,
  from,
  senderName = '',
  text = '',
  messageType = 'text',
  mediaUrl = null,
  mediaMime = null,
  mediaFilename = null,
  interactiveReplyId = null,
  interactiveReplyTitle = null,
  flowResponseJson = null,
  messageId = null,
  isSimulation = false
}) {
  const cleanPhone = formatPhoneNumber(from);
  if (!cleanPhone) return null;
  const effectiveText = (text || interactiveReplyTitle || (flowResponseJson ? '[WhatsApp Flow Form Submitted]' : '')).trim();
  if (!effectiveText && !mediaUrl) return null;

  const rawMsgId = messageId || `wa_in_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  // Deduplicate repeated Meta webhook deliveries
  if (messageId) {
    try {
      db.prepare('INSERT INTO whatsapp_webhook_events (event_key, account_id) VALUES (?, ?)').run(`msg:${messageId}`, accountId || phoneNumberId || '');
    } catch {
      return { status: 'duplicate_skipped', messageId };
    }
  }

  let account = resolveWhatsAppAccount(accountId, phoneNumberId);
  if (!account) {
    account = saveWhatsAppAccount({
      id: accountId || 'wa_default',
      account_name: 'Primary WhatsApp Business',
      connection_type: phoneNumberId ? 'cloud_api' : 'baileys_qr',
      phone_number_id: phoneNumberId || '',
      is_default: true
    });
    account = resolveWhatsAppAccount(account.id);
  }

  // Update webhook health timestamp
  if (!isSimulation && phoneNumberId) {
    db.prepare("UPDATE whatsapp_accounts SET webhook_status = 'verified', last_webhook_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(account.id);
  }

  const { contact, isNewContact } = upsertContactOnInbound(account.id, cleanPhone, senderName);

  // Stop any waiting follow-up sequences & reply-wait workflow runs for this contact
  try {
    db.prepare(`
      UPDATE whatsapp_followup_enrollments
      SET status = 'stopped', stop_reason = 'customer_replied', updated_at = CURRENT_TIMESTAMP
      WHERE account_id = ? AND phone_number = ? AND status = 'active'
    `).run(account.id, cleanPhone);
  } catch {}

  // Store inbound message
  db.prepare(`
    INSERT INTO whatsapp_messages (
      id, account_id, external_message_id, phone_number, direction, sender_name,
      message_type, message_text, media_url, media_mime, media_filename,
      interactive_json, status
    ) VALUES (?, ?, ?, ?, 'inbound', ?, ?, ?, ?, ?, ?, ?, 'received')
    ON CONFLICT(id) DO NOTHING
  `).run(
    rawMsgId,
    account.id,
    messageId || null,
    cleanPhone,
    senderName || contact.name || 'Customer',
    messageType,
    effectiveText,
    mediaUrl,
    mediaMime,
    mediaFilename,
    interactiveReplyId || flowResponseJson ? JSON.stringify({ interactiveReplyId, interactiveReplyTitle, flowResponseJson }) : null
  );

  // Save WhatsApp Flow response submission if nfm_reply arrived
  if (flowResponseJson) {
    try {
      const parsedFlow = parseJson(flowResponseJson, {});
      db.prepare(`
        INSERT INTO whatsapp_flow_submissions (account_id, contact_id, phone_number, response_json, crm_synced)
        VALUES (?, ?, ?, ?, 1)
      `).run(account.id, contact.id, cleanPhone, JSON.stringify(parsedFlow));

      const nextName = parsedFlow.name || parsedFlow.full_name || null;
      const nextEmail = parsedFlow.email || null;
      const prevCf = parseJson(contact.custom_fields_json, {});
      db.prepare(`
        UPDATE whatsapp_contacts
        SET name = COALESCE(?, name), email = COALESCE(?, email),
            custom_fields_json = ?, tags = CASE WHEN COALESCE(tags,'') = '' THEN 'flow_submission' ELSE tags || ',flow_submission' END,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(nextName, nextEmail, JSON.stringify({ ...prevCf, ...parsedFlow }), contact.id);
    } catch {}
  }

  logActivity('whatsapp', 'whatsapp_message', 'success', `[${account.account_name}] Inbound from ${senderName || cleanPhone}: "${effectiveText.slice(0, 50)}"`);

  // Check Opt-Out / Opt-In keywords
  const msgSettings = account.messagingSettings || {};
  const optOutWords = String(msgSettings.optOutKeywords || 'STOP,UNSUBSCRIBE,CANCEL,END,QUIT').split(',').map((w) => w.trim().toLowerCase()).filter(Boolean);
  const optInWords = String(msgSettings.optInKeywords || 'START,SUBSCRIBE,YES').split(',').map((w) => w.trim().toLowerCase()).filter(Boolean);
  const lowerMsg = effectiveText.toLowerCase();

  if (optOutWords.includes(lowerMsg)) {
    db.prepare("UPDATE whatsapp_contacts SET opt_in_status = 'opted_out', opted_out_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(contact.id);
    const byeText = 'You have been unsubscribed from promotional WhatsApp messages. Reply START anytime to opt back in.';
    try {
      await sendRichWhatsAppMessage({
        accountId: account.id,
        toPhone: cleanPhone,
        content: byeText,
        allowSimulated: isSimulation,
        bypassOptInCheck: true,
        senderName: account.account_name
      });
    } catch {}
    return { type: 'opted_out', reply: byeText, contactId: contact.id };
  }

  if (contact.opt_in_status === 'opted_out' && optInWords.includes(lowerMsg)) {
    db.prepare("UPDATE whatsapp_contacts SET opt_in_status = 'opted_in', opted_out_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(contact.id);
  }

  // Trigger native WhatsApp workflows & campaign reply tracking asynchronously
  try {
    db.prepare(`
      UPDATE whatsapp_campaign_recipients
      SET replied_at = COALESCE(replied_at, CURRENT_TIMESTAMP)
      WHERE account_id = ? AND phone_number = ? AND replied_at IS NULL AND sent_at >= datetime('now', '-14 days')
    `).run(account.id, cleanPhone);
  } catch {}

  try {
    const { triggerWhatsAppWorkflowEvent } = require('./whatsappAutomationEngine');
    if (isNewContact) {
      triggerWhatsAppWorkflowEvent('new_contact', { accountId: account.id, contactId: contact.id, phone_number: cleanPhone, name: contact.name, text: effectiveText, allowSimulated: isSimulation }).catch(() => {});
    }
    triggerWhatsAppWorkflowEvent('incoming_message', { accountId: account.id, contactId: contact.id, phone_number: cleanPhone, name: contact.name, text: effectiveText, messageType, allowSimulated: isSimulation }).catch(() => {});
    if (flowResponseJson) {
      triggerWhatsAppWorkflowEvent('form_submission', { accountId: account.id, contactId: contact.id, phone_number: cleanPhone, name: contact.name, formData: parseJson(flowResponseJson, {}), allowSimulated: isSimulation }).catch(() => {});
    }
  } catch {}

  const aiCfg = account.aiConfig || {};
  const autoReplyEnabled = aiCfg.enabled !== false && aiCfg.autoReplyEnabled !== false;

  // Check manual human takeover AI pause
  if (contact.ai_paused) {
    const pauseExpired = contact.ai_paused_until && Date.now() >= Date.parse(contact.ai_paused_until);
    if (pauseExpired) {
      db.prepare('UPDATE whatsapp_contacts SET ai_paused = 0, ai_paused_until = NULL WHERE id = ?').run(contact.id);
    } else {
      return { type: 'ai_paused_human_takeover', contactId: contact.id, reply: null };
    }
  }

  // Check welcome menu / quick-reply option click BEFORE keyword/AI
  const matchedOption = matchWelcomeOption(account.welcomeConfig, effectiveText, interactiveReplyId);
  if (matchedOption) {
    if (matchedOption.tag) {
      const existingTags = String(contact.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
      if (!existingTags.includes(matchedOption.tag)) {
        existingTags.push(matchedOption.tag);
        db.prepare('UPDATE whatsapp_contacts SET tags = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(existingTags.join(','), contact.id);
      }
    }
    if (matchedOption.assignTo) {
      db.prepare('UPDATE whatsapp_contacts SET assigned_to = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(matchedOption.assignTo, contact.id);
    }
    if (matchedOption.actionType === 'handoff') {
      db.prepare("UPDATE whatsapp_contacts SET status = 'escalated', ai_paused = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(contact.id);
      const handoffReply = renderWhatsAppTemplate(matchedOption.responseText || getHumanEscalationMessage(contact.name, account), { name: contact.name });
      await sendRichWhatsAppMessage({ accountId: account.id, toPhone: cleanPhone, content: handoffReply, allowSimulated: isSimulation, senderName: aiCfg.botName || account.account_name });
      db.prepare('UPDATE whatsapp_messages SET is_escalated = 1 WHERE id = ?').run(rawMsgId);
      createNotification('WhatsApp Human Handoff', `${contact.name || cleanPhone} requested human assistance on ${account.account_name}`, 'whatsapp', 'warning', 'whatsapp_inbox', contact.id);
      return { type: 'interactive_handoff', optionId: matchedOption.id, reply: handoffReply, contact };
    }
    if (matchedOption.responseText) {
      const optReply = renderWhatsAppTemplate(matchedOption.responseText, { name: contact.name });
      await sendRichWhatsAppMessage({ accountId: account.id, toPhone: cleanPhone, content: optReply, allowSimulated: isSimulation, senderName: aiCfg.botName || account.account_name });
      db.prepare("UPDATE whatsapp_contacts SET status = 'engaged', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(contact.id);
      return { type: 'interactive_menu_reply', optionId: matchedOption.id, reply: optReply, contact };
    }
  }

  // Welcome message on first inbound message if configured
  if (isNewContact && account.welcomeConfig?.enabled && account.welcomeConfig?.sendOnFirstInbound) {
    const welcomePayload = buildWelcomeInteractivePayload(account, contact);
    try {
      const sentWelcome = await sendRichWhatsAppMessage({
        accountId: account.id,
        toPhone: cleanPhone,
        messageType: welcomePayload.messageType,
        content: welcomePayload.content,
        interactive: welcomePayload.interactive,
        allowSimulated: isSimulation,
        senderName: aiCfg.botName || account.account_name
      });
      // If user only said a simple greeting like "hi", return welcome cleanly without double-replying
      if (/^(hi|hello|hey|namaste|good morning|good evening|hii+)[\s!.]*$/i.test(effectiveText)) {
        return { type: 'welcome_sent', reply: sentWelcome.text, contact };
      }
    } catch (err) {
      console.error('[WhatsApp Welcome Send Error]:', err.message);
    }
  }

  if (!autoReplyEnabled) {
    return { type: 'received_no_autoreply', contactId: contact.id, reply: null };
  }

  // Human Escalation Keywords
  if (aiCfg.handoffEnabled !== false && isHumanEscalationRequested(effectiveText, aiCfg.handoffKeywords)) {
    const escalationReply = getHumanEscalationMessage(senderName || contact.name, account);
    const pauseUntil = aiCfg.resumeAfterMinutes ? new Date(Date.now() + Number(aiCfg.resumeAfterMinutes) * 60000).toISOString() : null;
    db.prepare(`
      UPDATE whatsapp_contacts
      SET status = 'escalated',
          ai_paused = ?,
          ai_paused_until = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(aiCfg.pauseOnHumanTakeover !== false ? 1 : 0, pauseUntil, contact.id);

    await sendRichWhatsAppMessage({
      accountId: account.id,
      toPhone: cleanPhone,
      content: escalationReply,
      allowSimulated: isSimulation,
      senderName: aiCfg.botName || account.account_name
    });
    db.prepare('UPDATE whatsapp_messages SET is_escalated = 1 WHERE id = ?').run(rawMsgId);
    createNotification('WhatsApp Human Handoff', `${contact.name || cleanPhone} asked to speak with a human agent.`, 'whatsapp', 'warning', 'whatsapp_inbox', contact.id);
    logActivity('whatsapp', 'whatsapp_escalation', 'success', `Escalated ${cleanPhone} on ${account.account_name}`);
    return { type: 'escalated', reply: escalationReply, contact };
  }

  // Keyword Auto-Reply Rules
  const rules = db.prepare(`
    SELECT * FROM rules
    WHERE is_active = 1 AND (platform = 'whatsapp' OR platform = 'all')
    ORDER BY id ASC
  `).all();
  for (const rule of rules) {
    const keywords = (rule.keywords || '').split(',').map((k) => k.trim().toLowerCase()).filter(Boolean);
    const matched = keywords.some((k) => lowerMsg.includes(k));
    if (matched) {
      let reply = rule.reply_template.replace(/\{name\}/gi, senderName || contact.name || 'friend');
      if (rule.use_ai_polish) {
        reply = await polishReplyWithAi(reply, effectiveText, rule.ai_prompt);
      }
      await sendRichWhatsAppMessage({
        accountId: account.id,
        toPhone: cleanPhone,
        content: reply,
        allowSimulated: isSimulation,
        senderName: aiCfg.botName || account.account_name
      });
      db.prepare('UPDATE rules SET match_count = match_count + 1 WHERE id = ?').run(rule.id);
      db.prepare("UPDATE whatsapp_contacts SET status = 'engaged', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(contact.id);
      return { type: 'rule_matched', ruleName: rule.name, reply, contact };
    }
  }

  // Business Hours Check (still lets AI reply unless outside hours message overrides when AI is off)
  const inHours = isWithinBusinessHours(aiCfg.businessHours);

  // Smart AI Assistant Reply with Conversation History & Knowledge Base
  const history = db.prepare(`
    SELECT * FROM whatsapp_messages
    WHERE account_id = ? AND phone_number = ? AND id != ?
    ORDER BY datetime(created_at) ASC, rowid ASC
  `).all(account.id, cleanPhone, rawMsgId);

  const aiResult = await generateWhatsAppAiReply({
    account,
    contact,
    conversationHistory: history,
    incomingText: effectiveText
  });

  if (!aiResult.escalate && aiResult.answer) {
    await sendRichWhatsAppMessage({
      accountId: account.id,
      toPhone: cleanPhone,
      content: aiResult.answer,
      allowSimulated: isSimulation,
      aiGenerated: true,
      modelUsed: `${aiResult.provider}:${aiResult.model}`,
      senderName: aiCfg.botName || account.account_name
    });
    db.prepare("UPDATE whatsapp_contacts SET status = 'engaged', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(contact.id);
    logActivity('whatsapp', 'whatsapp_ai_reply', 'success', `AI answered ${cleanPhone} via ${aiResult.model}`);

    // Background AI lead qualification without blocking response
    if (aiCfg.qualifyLeads !== false) {
      const updatedHistory = [...history, { direction: 'inbound', message_text: effectiveText }, { direction: 'outbound', message_text: aiResult.answer }];
      qualifyLeadFromConversation({ account, contact, conversationHistory: updatedHistory }).then((qual) => {
        if (!qual) return;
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
      }).catch(() => {});
    }

    return { type: 'ai_answered', reply: aiResult.answer, model: aiResult.model, contact };
  }

  // Configurable Fallback / Human Escalation when knowledge unavailable
  const fallbackReply = !inHours && aiCfg.businessHours?.outOfHoursMessage
    ? aiCfg.businessHours.outOfHoursMessage
    : (aiCfg.fallbackMessage && aiCfg.handoffEnabled === false
      ? renderWhatsAppTemplate(aiCfg.fallbackMessage, { name: contact.name })
      : getHumanEscalationMessage(senderName || contact.name, account));

  db.prepare(`
    UPDATE whatsapp_contacts
    SET status = 'escalated', updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(contact.id);

  await sendRichWhatsAppMessage({
    accountId: account.id,
    toPhone: cleanPhone,
    content: fallbackReply,
    allowSimulated: isSimulation,
    senderName: aiCfg.botName || account.account_name
  });
  db.prepare('UPDATE whatsapp_messages SET is_escalated = 1 WHERE id = ?').run(rawMsgId);
  createNotification('WhatsApp Escalation', `Query from ${contact.name || cleanPhone} escalated to human support.`, 'whatsapp', 'info', 'whatsapp_inbox', contact.id);

  return { type: 'escalated_fallback', reply: fallbackReply, contact };
}

function handleWhatsAppStatusWebhook(statusObj = {}, account = null) {
  const extId = statusObj.id;
  const st = statusObj.status; // 'sent' | 'delivered' | 'read' | 'failed'
  if (!extId || !st) return false;

  const errorText = Array.isArray(statusObj.errors) && statusObj.errors.length > 0
    ? statusObj.errors.map((e) => e.title || e.message || e.code).join('; ')
    : null;

  db.prepare(`
    UPDATE whatsapp_messages
    SET status = ?,
        delivery_error = COALESCE(?, delivery_error),
        delivered_at = CASE WHEN ? IN ('delivered', 'read') THEN COALESCE(delivered_at, CURRENT_TIMESTAMP) ELSE delivered_at END,
        read_at = CASE WHEN ? = 'read' THEN COALESCE(read_at, CURRENT_TIMESTAMP) ELSE read_at END
    WHERE external_message_id = ?
  `).run(st, errorText, st, st, extId);

  const rec = db.prepare('SELECT id, campaign_id FROM whatsapp_campaign_recipients WHERE external_message_id = ?').get(extId);
  if (rec) {
    db.prepare(`
      UPDATE whatsapp_campaign_recipients
      SET status = ?,
          error_message = COALESCE(?, error_message),
          delivered_at = CASE WHEN ? IN ('delivered', 'read') THEN COALESCE(delivered_at, CURRENT_TIMESTAMP) ELSE delivered_at END,
          read_at = CASE WHEN ? = 'read' THEN COALESCE(read_at, CURRENT_TIMESTAMP) ELSE read_at END
      WHERE id = ?
    `).run(st, errorText, st, st, rec.id);

    const counts = db.prepare(`
      SELECT
        SUM(CASE WHEN status IN ('sent','delivered','read') THEN 1 ELSE 0 END) as sent_c,
        SUM(CASE WHEN status IN ('delivered','read') THEN 1 ELSE 0 END) as deliv_c,
        SUM(CASE WHEN status = 'read' THEN 1 ELSE 0 END) as read_c,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as fail_c,
        SUM(CASE WHEN replied_at IS NOT NULL THEN 1 ELSE 0 END) as rep_c
      FROM whatsapp_campaign_recipients WHERE campaign_id = ?
    `).get(rec.campaign_id);

    db.prepare(`
      UPDATE whatsapp_campaigns
      SET sent_count = ?, delivered_count = ?, read_count = ?, failed_count = ?, reply_count = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(counts.sent_c || 0, counts.deliv_c || 0, counts.read_c || 0, counts.fail_c || 0, counts.rep_c || 0, rec.campaign_id);
  }

  return true;
}

baileys.setIncomingMessageCallback(handleIncomingWhatsAppMessage);

module.exports = {
  formatPhoneNumber,
  isHumanEscalationRequested,
  getHumanEscalationMessage,
  isWithinCustomerServiceWindow,
  renderWhatsAppTemplate,
  buildInteractiveCloudPayload,
  buildWelcomeInteractivePayload,
  sendWhatsAppMessage,
  sendRichWhatsAppMessage,
  handleIncomingWhatsAppMessage,
  handleWhatsAppStatusWebhook
};
