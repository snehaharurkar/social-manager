const fs = require('node:fs');
const path = require('node:path');
const { query, queryOne, execute, parseJsonField, getSetting, logActivity, createNotification } = require('../db');
const { getCurrentWorkspaceId } = require('./requestContext');
const { polishReplyWithAi } = require('./ai');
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
const { resolveWorkspaceMediaFile } = require('./pathSecurity');
const { getCourseTopicQuery } = require('./knowledge/messagingKnowledge');
const { publishWhatsAppRealtimeEvent } = require('./whatsappRealtime');
const { isBspAccount, sendViaBsp } = require('./whatsappBsp');
const { UNAVAILABLE_MESSAGE, isCourseMenuEnabled, resolveReplyId, answerWithNavigation, handleCourseMenuMessage } = require('./whatsappCourseMenu');
const { logger } = require('./logger');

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

function configEnabled(value, fallback = true) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  return !['0', 'false', 'off', 'no'].includes(String(value).trim().toLowerCase());
}

async function getHumanEscalationMessage(senderName, account = null, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId || account?.workspace_id);
  const aiCfg = account?.aiConfig || {};
  const helpName = aiCfg.handoffName || (await getSetting('WHATSAPP_HUMAN_HELP_NAME', wsId)) || 'Our Support Manager';
  const helpPhone = aiCfg.handoffPhone || (await getSetting('WHATSAPP_HUMAN_HELP_PHONE', wsId)) || '';
  const helpEmail = aiCfg.handoffEmail || (await getSetting('WHATSAPP_HUMAN_HELP_EMAIL', wsId)) || '';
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
  const ts = Date.parse(String(contact.last_inbound_at));
  if (!Number.isFinite(ts)) return false;
  return Date.now() - ts <= 24 * 60 * 60 * 1000;
}

async function resolveLocalUploadPath(mediaUrl, workspaceId = null) {
  if (!mediaUrl || typeof mediaUrl !== 'string') return null;
  const resolved = await resolveWorkspaceMediaFile({
    mediaUrl: mediaUrl.trim(),
    workspaceId: getCurrentWorkspaceId(workspaceId)
  });
  return resolved?.filePath || null;
}

async function uploadMediaToMeta(account, localFilePath, mimeType = 'application/octet-stream') {
  const buf = fs.readFileSync(localFilePath);
  const filename = path.basename(localFilePath);
  const ext = path.extname(filename).toLowerCase();
  const inferredMime =
    mimeType !== 'application/octet-stream'
      ? mimeType
      : ext === '.png'
        ? 'image/png'
        : ext === '.jpg' || ext === '.jpeg'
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
  replyToMessageId = null,
  replyToExternalId = null,
  clientMsgId = null,
  reuseMessageId = null,
  allowSimulated = false,
  aiGenerated = false,
  modelUsed = null,
  bypassOptInCheck = false,
  enforce24hWindow = false,
  senderName = 'Business Desk',
  workspaceId = null
}) {
  const cleanPhone = formatPhoneNumber(toPhone);
  if (!cleanPhone) {
    throw new Error('Valid recipient phone number is required.');
  }

  let account = await resolveWhatsAppAccount(accountId, null, workspaceId);
  const wsId = getCurrentWorkspaceId(workspaceId || account?.workspace_id);
  if (!account && allowSimulated) {
    account = {
      id: accountId || 'wa_default',
      workspace_id: wsId,
      connection_type: 'cloud_api',
      phone_number_id: '',
      accessToken: '',
      messagingSettings: {}
    };
  }
  if (!account) {
    throw new Error('No WhatsApp Business Cloud API account connected. Configure your Meta Cloud API credentials in Settings → WhatsApp Business first.');
  }

  const cleanClientMsgId = clientMsgId ? String(clientMsgId).trim() : null;
  if (cleanClientMsgId && !reuseMessageId) {
    const dedup = await queryOne(
      'SELECT * FROM whatsapp_messages WHERE workspace_id = $1 AND client_msg_id = $2',
      [wsId, cleanClientMsgId]
    );
    if (dedup && dedup.status !== 'failed') {
      return {
        messageId: dedup.id,
        externalMessageId: dedup.external_message_id,
        accountId: account.id,
        status: dedup.status,
        text: dedup.message_text,
        message: dedup,
        deduplicated: true
      };
    }
  }

  const contact = await queryOne(
    'SELECT * FROM whatsapp_contacts WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3',
    [wsId, account.id, cleanPhone]
  );

  if (contact && contact.opt_in_status === 'opted_out' && !bypassOptInCheck) {
    throw new Error(`Policy block: ${cleanPhone} has opted out (STOP). Re-opt-in required before sending.`);
  }

  if (enforce24hWindow && account.messagingSettings?.enforce24hWindowForFreeform !== false && messageType !== 'template') {
    if (!isWithinCustomerServiceWindow(contact)) {
      throw new Error('Outside WhatsApp 24-hour Customer Service Window: an approved WhatsApp Template message is required.');
    }
  }

  let resolvedParentId = replyToMessageId || null;
  let resolvedParentExtId = replyToExternalId || null;
  let replySnippet = null;
  if (resolvedParentId || resolvedParentExtId) {
    const parentMsg = resolvedParentId
      ? await queryOne('SELECT id, external_message_id, message_text, message_type FROM whatsapp_messages WHERE id = $1 AND workspace_id = $2', [resolvedParentId, wsId])
      : await queryOne('SELECT id, external_message_id, message_text, message_type FROM whatsapp_messages WHERE workspace_id = $1 AND account_id = $2 AND external_message_id = $3 LIMIT 1', [wsId, account.id, resolvedParentExtId]);
    if (parentMsg) {
      resolvedParentId = parentMsg.id;
      resolvedParentExtId = parentMsg.external_message_id || resolvedParentExtId;
      replySnippet = String(parentMsg.message_text || `[${parentMsg.message_type || 'message'}]`).slice(0, 140);
    }
  }

  let renderedText = content || '';
  if (contact) {
    const cf = parseJsonField(contact.custom_fields_json, {});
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
  const localFilePath = mediaUrl ? await resolveLocalUploadPath(mediaUrl, wsId) : null;

  if (isBspAccount(account) && !allowSimulated) {
    try {
      const cloudInteractive = messageType === 'interactive' && interactive ? buildInteractiveCloudPayload(interactive, renderedText) : null;
      if (messageType === 'interactive' && !cloudInteractive) throw new Error('Invalid interactive message configuration.');
      ({ externalMessageId } = await sendViaBsp(account, {
        to: cleanPhone,
        messageType,
        text: renderedText,
        mediaUrl,
        mediaMime,
        mediaFilename,
        localFilePath,
        cloudInteractive,
        template,
        recipientName: contact?.name || null,
        workspaceId: wsId
      }));
    } catch (err) {
      deliveryStatus = 'failed';
      deliveryError = err.message;
    }
  } else if (account.phone_number_id && account.accessToken) {
    try {
      const apiPayload = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: cleanPhone,
        ...(resolvedParentExtId ? { context: { message_id: resolvedParentExtId } } : {})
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
      } else if ((messageType === 'image' || messageType === 'video' || messageType === 'document' || messageType === 'audio') && (mediaUrl || localFilePath)) {
        let mediaObj = {};
        if (localFilePath) {
          const mediaId = await uploadMediaToMeta(account, localFilePath, mediaMime);
          mediaObj = { id: mediaId };
        } else {
          mediaObj = { link: mediaUrl };
        }
        if (renderedText && messageType !== 'audio') mediaObj.caption = renderedText;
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

  const storedText =
    messageType === 'interactive'
      ? formatInteractiveAsPlainText(interactive, renderedText)
      : messageType === 'template'
        ? renderedText || `[Template: ${template?.name}]`
        : renderedText;

  const messageId = reuseMessageId || `wa_out_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  if (reuseMessageId) {
    await execute(
      `UPDATE whatsapp_messages
       SET external_message_id = COALESCE($1, external_message_id),
           status = $2,
           delivery_error = $3,
           retry_count = COALESCE(retry_count, 0) + 1,
           provider_timestamp = NOW()
       WHERE id = $4 AND workspace_id = $5`,
      [externalMessageId, deliveryStatus, deliveryError, messageId, wsId]
    );
  } else {
    await execute(
      `INSERT INTO whatsapp_messages (
         id, workspace_id, account_id, external_message_id, phone_number, direction, sender_name,
         message_type, message_text, media_url, media_mime, media_filename,
         interactive_json, template_name, reply_to_message_id, reply_to_external_id, reply_to_snippet,
         client_msg_id, provider_timestamp, ai_generated, model_used,
         status, delivery_error, is_escalated
       ) VALUES ($1,$2,$3,$4,$5,'outbound',$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16,$17,NOW(),$18,$19,$20,$21,0)`,
      [
        messageId,
        wsId,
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
        resolvedParentId,
        resolvedParentExtId,
        replySnippet,
        cleanClientMsgId,
        aiGenerated ? 1 : 0,
        modelUsed || null,
        deliveryStatus,
        deliveryError
      ]
    );
  }

  await execute(
    'UPDATE whatsapp_contacts SET last_contacted_at = NOW(), updated_at = NOW() WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3',
    [wsId, account.id, cleanPhone]
  );

  const savedMessage = await queryOne('SELECT * FROM whatsapp_messages WHERE id = $1', [messageId]);

  await publishWhatsAppRealtimeEvent(
    reuseMessageId ? 'message:status' : 'message:created',
    {
      accountId: account.id,
      phoneNumber: cleanPhone,
      contactId: contact?.id || null,
      messageId,
      externalMessageId,
      status: deliveryStatus,
      deliveryError,
      message: savedMessage
    },
    wsId
  );

  if (deliveryStatus === 'failed') {
    await logActivity('whatsapp', 'message_failed', 'failed', `Send to ${cleanPhone} failed: ${deliveryError}`, wsId);
    const err = new Error(deliveryError || 'WhatsApp delivery failed');
    err.failedMessage = savedMessage;
    throw err;
  }

  return {
    messageId,
    externalMessageId,
    accountId: account.id,
    status: deliveryStatus,
    text: storedText,
    message: savedMessage
  };
}

async function retryFailedWhatsAppMessage(messageId, workspaceId = null, allowSimulated = false) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const existing = await queryOne(
    'SELECT * FROM whatsapp_messages WHERE id = $1 AND workspace_id = $2',
    [messageId, wsId]
  );
  if (!existing) {
    throw new Error('WhatsApp message not found.');
  }
  if (existing.direction !== 'outbound') {
    throw new Error('Only outbound messages can be retried.');
  }
  if (existing.status !== 'failed') {
    return { alreadySent: true, message: existing };
  }

  const res = await sendRichWhatsAppMessage({
    accountId: existing.account_id,
    toPhone: existing.phone_number,
    messageType: existing.message_type || 'text',
    content: existing.message_text || '',
    mediaUrl: existing.media_url,
    mediaMime: existing.media_mime || 'application/octet-stream',
    mediaFilename: existing.media_filename,
    interactive: parseJsonField(existing.interactive_json, null),
    template: existing.template_name ? { name: existing.template_name, language: 'en_US' } : null,
    replyToMessageId: existing.reply_to_message_id,
    replyToExternalId: existing.reply_to_external_id,
    clientMsgId: existing.client_msg_id || null,
    reuseMessageId: existing.id,
    allowSimulated: Boolean(allowSimulated),
    senderName: existing.sender_name || 'Agent Desk',
    workspaceId: wsId
  });

  return { alreadySent: false, ...res };
}

async function sendWhatsAppMessage(toPhone, messageText, options = {}, workspaceId = null) {
  return await sendRichWhatsAppMessage({
    accountId: options?.accountId || null,
    toPhone,
    messageType: options?.messageType || 'text',
    content: messageText,
    mediaUrl: options?.mediaUrl || null,
    interactive: options?.interactive || null,
    template: options?.template || null,
    replyToMessageId: options?.replyToMessageId || null,
    replyToExternalId: options?.replyToExternalId || null,
    clientMsgId: options?.clientMsgId || null,
    allowSimulated: Boolean(options?.allowSimulated),
    aiGenerated: Boolean(options?.aiGenerated),
    modelUsed: options?.modelUsed || null,
    workspaceId: workspaceId || options?.workspaceId || null
  });
}

async function upsertContactOnInbound(workspaceId, accountId, cleanPhone, senderName) {
  let contact = await queryOne(
    'SELECT * FROM whatsapp_contacts WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3',
    [workspaceId, accountId, cleanPhone]
  );
  let isNewContact = false;

  if (!contact) {
    isNewContact = true;
    await execute(
      `INSERT INTO whatsapp_contacts (
         workspace_id, account_id, phone_number, name, source, status, tags, opt_in_status,
         lead_quality, lead_score, conversation_status, unread_count, last_inbound_at, last_contacted_at
       ) VALUES ($1,$2,$3,$4,'inbound','new','lead','opted_in','warm',25,'open',1,NOW(),NOW())
       ON CONFLICT (workspace_id, account_id, phone_number) DO NOTHING`,
      [workspaceId, accountId, cleanPhone, senderName || `WhatsApp ${cleanPhone}`]
    );
    contact = await queryOne(
      'SELECT * FROM whatsapp_contacts WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3',
      [workspaceId, accountId, cleanPhone]
    );
  } else {
    const shouldUpdateName = senderName && (!contact.name || contact.name.startsWith('WhatsApp ') || contact.name === 'New Lead');
    await execute(
      `UPDATE whatsapp_contacts
       SET name = COALESCE($1, name),
           conversation_status = CASE WHEN conversation_status = 'resolved' THEN 'open' ELSE conversation_status END,
           unread_count = COALESCE(unread_count, 0) + 1,
           last_inbound_at = NOW(),
           last_contacted_at = NOW(),
           updated_at = NOW()
       WHERE id = $2`,
      [shouldUpdateName ? senderName : null, contact.id]
    );
    contact = await queryOne('SELECT * FROM whatsapp_contacts WHERE id = $1', [contact.id]);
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
  mediaId = null,
  mediaSha256 = null,
  replyToExternalId = null,
  providerTimestamp = null,
  contextMetadata = null,
  interactiveReplyId = null,
  interactiveReplyTitle = null,
  flowResponseJson = null,
  messageId = null,
  isSimulation = false,
  workspaceId = null
}) {
  const cleanPhone = formatPhoneNumber(from);
  if (!cleanPhone) return null;
  const selectedTopic = getCourseTopicQuery(interactiveReplyId);
  let effectiveText = (selectedTopic || text || interactiveReplyTitle || (flowResponseJson ? '[WhatsApp Flow Form Submitted]' : '')).trim();
  if (!effectiveText && !mediaUrl && !mediaId) return null;

  let account = await resolveWhatsAppAccount(accountId, phoneNumberId, workspaceId);
  const wsId = getCurrentWorkspaceId(workspaceId || account?.workspace_id);

  if (!account && isSimulation) {
    account = await saveWhatsAppAccount(
      {
        id: accountId || 'wa_default',
        account_name: 'Primary WhatsApp Business',
        connection_type: 'cloud_api',
        phone_number_id: phoneNumberId || 'sim_phone_id',
        is_default: true
      },
      wsId
    );
    account = await resolveWhatsAppAccount(account.id, null, wsId);
  }
  if (!account) {
    logger.warn('whatsapp_inbound_ignored', {
      reason: 'account_not_found',
      workspaceId: wsId,
      accountId: accountId || null,
      phoneNumberId: phoneNumberId || null
    });
    return { status: 'account_not_found' };
  }

  if (messageId) {
    const dedupIns = await execute(
      'INSERT INTO whatsapp_webhook_events (event_key, workspace_id, account_id) VALUES ($1, $2, $3) ON CONFLICT (event_key) DO NOTHING',
      [`msg:${wsId}:${account.id}:${messageId}`, wsId, account.id]
    );
    if (dedupIns.rowCount === 0) {
      logger.info('whatsapp_inbound_ignored', {
        reason: 'duplicate_message',
        workspaceId: wsId,
        accountId: account.id,
        messageId
      });
      return { status: 'duplicate_skipped', messageId };
    }
  }

  const courseMenuOn = isCourseMenuEnabled(account);
  const tappedOption = Boolean(interactiveReplyId || interactiveReplyTitle);
  if (courseMenuOn && !interactiveReplyId && effectiveText) {
    // Some partners report only the title of a tapped button or list row.
    const resolvedId = await resolveReplyId({ account, phone: cleanPhone, workspaceId: wsId, title: interactiveReplyTitle || effectiveText });
    if (resolvedId) {
      interactiveReplyId = resolvedId;
      interactiveReplyTitle = interactiveReplyTitle || effectiveText;
      effectiveText = getCourseTopicQuery(resolvedId) || effectiveText;
    }
  }

  if (!isSimulation && phoneNumberId) {
    await execute("UPDATE whatsapp_accounts SET webhook_status = 'verified', last_webhook_at = NOW() WHERE id = $1", [account.id]);
  }

  const rawMsgId = messageId
    ? `wa_in_${account.id}_${messageId}`
    : `wa_in_${account.id}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const { contact, isNewContact } = await upsertContactOnInbound(wsId, account.id, cleanPhone, senderName);

  try {
    await execute(
      `UPDATE whatsapp_followup_enrollments
       SET status = 'stopped', stop_reason = 'customer_replied', updated_at = NOW()
       WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3 AND status = 'active'`,
      [wsId, account.id, cleanPhone]
    );
  } catch (err) {
    logger.warn('whatsapp_followup_stop_failed', {
      workspaceId: wsId,
      accountId: account.id,
      contactId: contact.id,
      error: err.message
    });
  }

  let replyToMessageId = null;
  let replyToSnippet = null;
  if (replyToExternalId) {
    const parentMsg = await queryOne(
      'SELECT id, message_text, message_type FROM whatsapp_messages WHERE workspace_id = $1 AND account_id = $2 AND external_message_id = $3 LIMIT 1',
      [wsId, account.id, String(replyToExternalId)]
    );
    if (parentMsg) {
      replyToMessageId = parentMsg.id;
      replyToSnippet = String(parentMsg.message_text || `[${parentMsg.message_type || 'message'}]`).slice(0, 140);
    }
  }

  await execute(
    `INSERT INTO whatsapp_messages (
       id, workspace_id, account_id, external_message_id, phone_number, direction, sender_name,
       message_type, message_text, media_url, media_mime, media_filename,
       media_id, media_sha256, reply_to_message_id, reply_to_external_id, reply_to_snippet,
       provider_timestamp, context_json, interactive_json, status
     ) VALUES ($1,$2,$3,$4,$5,'inbound',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19::jsonb,'received')
     ON CONFLICT (id) DO NOTHING`,
    [
      rawMsgId,
      wsId,
      account.id,
      messageId || null,
      cleanPhone,
      senderName || contact.name || 'Customer',
      messageType,
      effectiveText || `[${String(messageType || 'media').toUpperCase()}]`,
      mediaUrl,
      mediaMime,
      mediaFilename,
      mediaId || null,
      mediaSha256 || null,
      replyToMessageId,
      replyToExternalId || null,
      replyToSnippet,
      providerTimestamp || null,
      contextMetadata ? JSON.stringify(contextMetadata) : '{}',
      interactiveReplyId || flowResponseJson ? JSON.stringify({ interactiveReplyId, interactiveReplyTitle, flowResponseJson }) : null
    ]
  );

  const savedInbound = await queryOne('SELECT * FROM whatsapp_messages WHERE id = $1', [rawMsgId]);
  await publishWhatsAppRealtimeEvent(
    'message:created',
    {
      accountId: account.id,
      contactId: contact.id,
      phoneNumber: cleanPhone,
      message: savedInbound,
      contact: { ...contact, within_24h_window: isWithinCustomerServiceWindow(contact) }
    },
    wsId
  );
  await publishWhatsAppRealtimeEvent(
    'conversation:updated',
    {
      accountId: account.id,
      contactId: contact.id,
      phoneNumber: cleanPhone,
      contact: { ...contact, within_24h_window: isWithinCustomerServiceWindow(contact) }
    },
    wsId
  );

  if (flowResponseJson) {
    try {
      const parsedFlow = parseJsonField(flowResponseJson, {});
      await execute(
        `INSERT INTO whatsapp_flow_submissions (workspace_id, account_id, contact_id, phone_number, response_json, crm_synced)
         VALUES ($1,$2,$3,$4,$5::jsonb,1)`,
        [wsId, account.id, contact.id, cleanPhone, JSON.stringify(parsedFlow)]
      );

      const nextName = parsedFlow.name || parsedFlow.full_name || null;
      const nextEmail = parsedFlow.email || null;
      const prevCf = parseJsonField(contact.custom_fields_json, {});
      await execute(
        `UPDATE whatsapp_contacts
         SET name = COALESCE($1, name), email = COALESCE($2, email),
             custom_fields_json = $3::jsonb,
             tags = CASE WHEN COALESCE(tags,'') = '' THEN 'flow_submission' ELSE tags || ',flow_submission' END,
             updated_at = NOW()
         WHERE id = $4`,
        [nextName, nextEmail, JSON.stringify({ ...prevCf, ...parsedFlow }), contact.id]
      );
    } catch (err) {
      logger.warn('whatsapp_flow_submission_persist_failed', {
        workspaceId: wsId,
        accountId: account.id,
        contactId: contact.id,
        error: err.message
      });
    }
  }

  await logActivity('whatsapp', 'whatsapp_message', 'success', `[${account.account_name}] Inbound from ${senderName || cleanPhone}: "${effectiveText.slice(0, 50)}"`, wsId);

  const msgSettings = account.messagingSettings || {};
  const optOutWords = String(msgSettings.optOutKeywords || 'STOP,UNSUBSCRIBE,CANCEL,END,QUIT')
    .split(',')
    .map((w) => w.trim().toLowerCase())
    .filter(Boolean);
  const optInWords = String(msgSettings.optInKeywords || 'START,SUBSCRIBE,YES')
    .split(',')
    .map((w) => w.trim().toLowerCase())
    .filter(Boolean);
  const lowerMsg = effectiveText.toLowerCase();

  if (optOutWords.includes(lowerMsg)) {
    await execute("UPDATE whatsapp_contacts SET opt_in_status = 'opted_out', opted_out_at = NOW(), updated_at = NOW() WHERE id = $1", [contact.id]);
    const byeText = 'You have been unsubscribed from promotional WhatsApp messages. Reply START anytime to opt back in.';
    try {
      await sendRichWhatsAppMessage({
        accountId: account.id,
        toPhone: cleanPhone,
        content: byeText,
        allowSimulated: isSimulation,
        bypassOptInCheck: true,
        senderName: account.account_name,
        workspaceId: wsId
      });
    } catch (err) {
      logger.warn('whatsapp_opt_out_confirmation_failed', {
        workspaceId: wsId,
        accountId: account.id,
        contactId: contact.id,
        messageId: messageId || null,
        error: err.message
      });
    }
    return { type: 'opted_out', reply: byeText, contactId: contact.id };
  }

  if (contact.opt_in_status === 'opted_out' && optInWords.includes(lowerMsg)) {
    await execute("UPDATE whatsapp_contacts SET opt_in_status = 'opted_in', opted_out_at = NULL, updated_at = NOW() WHERE id = $1", [contact.id]);
  } else if (contact.opt_in_status === 'opted_out') {
    logger.info('whatsapp_inbound_ignored', {
      reason: 'contact_opted_out',
      workspaceId: wsId,
      accountId: account.id,
      contactId: contact.id,
      messageId: messageId || null
    });
    return { type: 'opted_out_no_reply', contactId: contact.id, reply: null };
  }

  try {
    await execute(
      `UPDATE whatsapp_campaign_recipients
       SET replied_at = COALESCE(replied_at, NOW())
       WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3 AND replied_at IS NULL AND sent_at >= NOW() - interval '14 days'`,
      [wsId, account.id, cleanPhone]
    );
  } catch {}

  try {
    const { triggerWhatsAppWorkflowEvent } = require('./whatsappAutomationEngine');
    if (isNewContact) {
      triggerWhatsAppWorkflowEvent(
        'new_contact',
        { accountId: account.id, contactId: contact.id, phone_number: cleanPhone, name: contact.name, text: effectiveText, allowSimulated: isSimulation },
        wsId
      ).catch(() => {});
    }
    triggerWhatsAppWorkflowEvent(
      'incoming_message',
      { accountId: account.id, contactId: contact.id, phone_number: cleanPhone, name: contact.name, text: effectiveText, messageType, allowSimulated: isSimulation },
      wsId
    ).catch(() => {});
    if (flowResponseJson) {
      triggerWhatsAppWorkflowEvent(
        'form_submission',
        { accountId: account.id, contactId: contact.id, phone_number: cleanPhone, name: contact.name, formData: parseJsonField(flowResponseJson, {}), allowSimulated: isSimulation },
        wsId
      ).catch(() => {});
    }
  } catch {}

  const aiCfg = account.aiConfig || {};
  const autoReplyEnabled = configEnabled(aiCfg.enabled) && configEnabled(aiCfg.autoReplyEnabled);
  if (!autoReplyEnabled) {
    logger.info('whatsapp_inbound_ignored', {
      reason: 'auto_reply_disabled',
      workspaceId: wsId,
      accountId: account.id,
      messageId: messageId || null
    });
    return { type: 'received_no_autoreply', contactId: contact.id, reply: null };
  }

  if (courseMenuOn) {
    const pausedNow = Boolean(contact.ai_paused) && !(contact.ai_paused_until && Date.now() >= Date.parse(contact.ai_paused_until));
    const sendMenu = (message) => sendRichWhatsAppMessage({
      accountId: account.id,
      toPhone: cleanPhone,
      allowSimulated: isSimulation,
      senderName: aiCfg.botName || account.account_name,
      workspaceId: wsId,
      ...message
    });
    const menuResult = await handleCourseMenuMessage({
      account,
      workspaceId: wsId,
      text: effectiveText,
      replyId: interactiveReplyId,
      tapped: tappedOption,
      contactName: contact.name,
      isNewContact,
      paused: pausedNow,
      send: sendMenu,
      resume: () => execute('UPDATE whatsapp_contacts SET ai_paused = 0, ai_paused_until = NULL, updated_at = NOW() WHERE id = $1', [contact.id]),
      answerWithAi: async (question, topicId) => {
        const ai = await generateWhatsAppAiReply({ account, contact, conversationHistory: [], incomingText: question, workspaceId: wsId, courseMenu: true, topicId });
        return !ai.escalate && ai.answer ? ai : null;
      },
      handOff: async ({ buttons }) => {
        const reply = await getHumanEscalationMessage(contact.name, account, wsId);
        const pauseUntil = aiCfg.resumeAfterMinutes ? new Date(Date.now() + Number(aiCfg.resumeAfterMinutes) * 60000).toISOString() : null;
        await execute(
          "UPDATE whatsapp_contacts SET status = 'escalated', ai_paused = $1, ai_paused_until = $2, updated_at = NOW() WHERE id = $3",
          [aiCfg.pauseOnHumanTakeover !== false ? 1 : 0, pauseUntil, contact.id]
        );
        await sendMenu({ messageType: 'interactive', content: reply, interactive: { type: 'button', body: reply, buttons } });
        await execute('UPDATE whatsapp_messages SET is_escalated = 1 WHERE id = $1', [rawMsgId]);
        await createNotification('WhatsApp Human Handoff', `${contact.name || cleanPhone} requested human assistance on ${account.account_name}`, 'whatsapp', 'warning', 'whatsapp_inbox', contact.id, null, wsId);
        return { type: 'interactive_handoff', reply };
      }
    });
    if (menuResult) {
      if (menuResult.type !== 'interactive_handoff') {
        await execute("UPDATE whatsapp_contacts SET status = 'engaged', updated_at = NOW() WHERE id = $1", [contact.id]);
      }
      return { ...menuResult, contact };
    }
  }

  if (contact.ai_paused) {
    const pauseExpired = contact.ai_paused_until && Date.now() >= Date.parse(contact.ai_paused_until);
    if (pauseExpired) {
      await execute('UPDATE whatsapp_contacts SET ai_paused = 0, ai_paused_until = NULL WHERE id = $1', [contact.id]);
    } else {
      logger.info('whatsapp_inbound_ignored', {
        reason: 'human_handoff_paused',
        workspaceId: wsId,
        accountId: account.id,
        contactId: contact.id
      });
      return { type: 'ai_paused_human_takeover', contactId: contact.id, reply: null };
    }
  }

  // The course menu replaces the generic welcome options.
  const matchedOption = courseMenuOn ? null : matchWelcomeOption(account.welcomeConfig, effectiveText, interactiveReplyId);
  if (matchedOption) {
    if (matchedOption.tag) {
      const existingTags = String(contact.tags || '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      if (!existingTags.includes(matchedOption.tag)) {
        existingTags.push(matchedOption.tag);
        await execute('UPDATE whatsapp_contacts SET tags = $1, updated_at = NOW() WHERE id = $2', [existingTags.join(','), contact.id]);
      }
    }
    if (matchedOption.assignTo) {
      await execute('UPDATE whatsapp_contacts SET assigned_to = $1, updated_at = NOW() WHERE id = $2', [matchedOption.assignTo, contact.id]);
    }
    if (matchedOption.actionType === 'handoff') {
      await execute("UPDATE whatsapp_contacts SET status = 'escalated', ai_paused = 1, updated_at = NOW() WHERE id = $1", [contact.id]);
      const handoffReply = renderWhatsAppTemplate(matchedOption.responseText || (await getHumanEscalationMessage(contact.name, account, wsId)), { name: contact.name });
      await sendRichWhatsAppMessage({ accountId: account.id, toPhone: cleanPhone, content: handoffReply, allowSimulated: isSimulation, senderName: aiCfg.botName || account.account_name, workspaceId: wsId });
      await execute('UPDATE whatsapp_messages SET is_escalated = 1 WHERE id = $1', [rawMsgId]);
      await createNotification('WhatsApp Human Handoff', `${contact.name || cleanPhone} requested human assistance on ${account.account_name}`, 'whatsapp', 'warning', 'whatsapp_inbox', contact.id, null, wsId);
      return { type: 'interactive_handoff', optionId: matchedOption.id, reply: handoffReply, contact };
    }
    if (matchedOption.responseText) {
      const optReply = renderWhatsAppTemplate(matchedOption.responseText, { name: contact.name });
      await sendRichWhatsAppMessage({ accountId: account.id, toPhone: cleanPhone, content: optReply, allowSimulated: isSimulation, senderName: aiCfg.botName || account.account_name, workspaceId: wsId });
      await execute("UPDATE whatsapp_contacts SET status = 'engaged', updated_at = NOW() WHERE id = $1", [contact.id]);
      return { type: 'interactive_menu_reply', optionId: matchedOption.id, reply: optReply, contact };
    }
  }

  if (!courseMenuOn && isNewContact && account.welcomeConfig?.enabled && account.welcomeConfig?.sendOnFirstInbound) {
    const welcomePayload = buildWelcomeInteractivePayload(account, contact);
    try {
      const sentWelcome = await sendRichWhatsAppMessage({
        accountId: account.id,
        toPhone: cleanPhone,
        messageType: welcomePayload.messageType,
        content: welcomePayload.content,
        interactive: welcomePayload.interactive,
        allowSimulated: isSimulation,
        senderName: aiCfg.botName || account.account_name,
        workspaceId: wsId
      });
      if (/^(hi|hello|hey|namaste|good morning|good evening|hii+)[\s!.]*$/i.test(effectiveText)) {
        return { type: 'welcome_sent', reply: sentWelcome.text, contact };
      }
    } catch (err) {
      console.error('[WhatsApp Welcome Send Error]:', err.message);
    }
  }

  if (aiCfg.handoffEnabled !== false && isHumanEscalationRequested(effectiveText, aiCfg.handoffKeywords)) {
    const escalationReply = await getHumanEscalationMessage(senderName || contact.name, account, wsId);
    const pauseUntil = aiCfg.resumeAfterMinutes ? new Date(Date.now() + Number(aiCfg.resumeAfterMinutes) * 60000).toISOString() : null;
    await execute(
      `UPDATE whatsapp_contacts SET status = 'escalated', ai_paused = $1, ai_paused_until = $2, updated_at = NOW() WHERE id = $3`,
      [aiCfg.pauseOnHumanTakeover !== false ? 1 : 0, pauseUntil, contact.id]
    );

    await sendRichWhatsAppMessage({
      accountId: account.id,
      toPhone: cleanPhone,
      content: escalationReply,
      allowSimulated: isSimulation,
      senderName: aiCfg.botName || account.account_name,
      workspaceId: wsId
    });
    await execute('UPDATE whatsapp_messages SET is_escalated = 1 WHERE id = $1', [rawMsgId]);
    await createNotification('WhatsApp Human Handoff', `${contact.name || cleanPhone} asked to speak with a human agent.`, 'whatsapp', 'warning', 'whatsapp_inbox', contact.id, null, wsId);
    await logActivity('whatsapp', 'whatsapp_escalation', 'success', `Escalated ${cleanPhone} on ${account.account_name}`, wsId);
    return { type: 'escalated', reply: escalationReply, contact };
  }

  const rules = await query(
    `SELECT * FROM rules
     WHERE workspace_id = $1 AND is_active = 1 AND (platform = 'whatsapp' OR platform = 'all')
     ORDER BY id ASC`,
    [wsId]
  );
  for (const rule of rules) {
    const keywords = (rule.keywords || '').split(',').map((k) => k.trim().toLowerCase()).filter(Boolean);
    const matched = keywords.some((k) => lowerMsg.includes(k));
    if (matched) {
      let reply = rule.reply_template.replace(/\{name\}/gi, senderName || contact.name || 'friend');
      if (rule.use_ai_polish) {
        reply = await polishReplyWithAi(reply, effectiveText, rule.ai_prompt, wsId);
      }
      await sendRichWhatsAppMessage({
        accountId: account.id,
        toPhone: cleanPhone,
        content: reply,
        allowSimulated: isSimulation,
        senderName: aiCfg.botName || account.account_name,
        workspaceId: wsId
      });
      await execute('UPDATE rules SET match_count = match_count + 1 WHERE id = $1', [rule.id]);
      await execute("UPDATE whatsapp_contacts SET status = 'engaged', updated_at = NOW() WHERE id = $1", [contact.id]);
      return { type: 'rule_matched', ruleName: rule.name, reply, contact };
    }
  }

  const inHours = isWithinBusinessHours(aiCfg.businessHours);
  const history = await query(
    `SELECT * FROM whatsapp_messages
     WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3 AND id != $4
     ORDER BY created_at ASC`,
    [wsId, account.id, cleanPhone, rawMsgId]
  );

  const aiResult = await generateWhatsAppAiReply({
    account,
    contact,
    conversationHistory: history,
    incomingText: effectiveText,
    workspaceId: wsId,
    courseMenu: courseMenuOn
  });

  if (!aiResult.escalate && aiResult.answer) {
    await sendRichWhatsAppMessage({
      accountId: account.id,
      toPhone: cleanPhone,
      ...(courseMenuOn
        ? answerWithNavigation(aiResult.answer)
        : {
            messageType: aiResult.interactive ? 'interactive' : 'text',
            content: aiResult.answer,
            interactive: aiResult.interactive || null
          }),
      allowSimulated: isSimulation,
      aiGenerated: true,
      modelUsed: `${aiResult.provider}:${aiResult.model}`,
      senderName: aiCfg.botName || account.account_name,
      workspaceId: wsId
    });
    await execute("UPDATE whatsapp_contacts SET status = 'engaged', updated_at = NOW() WHERE id = $1", [contact.id]);
    await logActivity('whatsapp', 'whatsapp_ai_reply', 'success', `AI answered ${cleanPhone} via ${aiResult.model}`, wsId);

    if (aiCfg.qualifyLeads !== false) {
      const updatedHistory = [...history, { direction: 'inbound', message_text: effectiveText }, { direction: 'outbound', message_text: aiResult.answer }];
      qualifyLeadFromConversation({ account, contact, conversationHistory: updatedHistory, workspaceId: wsId })
        .then(async (qual) => {
          if (!qual) return;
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
        })
        .catch(() => {});
    }

    return { type: 'ai_answered', reply: aiResult.answer, model: aiResult.model, contact };
  }

  const fallbackReply = !inHours && aiCfg.businessHours?.outOfHoursMessage
    ? aiCfg.businessHours.outOfHoursMessage
    : aiCfg.fallbackMessage && aiCfg.handoffEnabled === false
      ? renderWhatsAppTemplate(aiCfg.fallbackMessage, { name: contact.name })
      : courseMenuOn
        ? UNAVAILABLE_MESSAGE
        : await getHumanEscalationMessage(senderName || contact.name, account, wsId);

  await execute("UPDATE whatsapp_contacts SET status = 'escalated', updated_at = NOW() WHERE id = $1", [contact.id]);

  await sendRichWhatsAppMessage({
    accountId: account.id,
    toPhone: cleanPhone,
    ...(courseMenuOn ? answerWithNavigation(fallbackReply) : { content: fallbackReply }),
    allowSimulated: isSimulation,
    senderName: aiCfg.botName || account.account_name,
    workspaceId: wsId
  });
  await execute('UPDATE whatsapp_messages SET is_escalated = 1 WHERE id = $1', [rawMsgId]);
  await createNotification('WhatsApp Escalation', `Query from ${contact.name || cleanPhone} escalated to human support.`, 'whatsapp', 'info', 'whatsapp_inbox', contact.id, null, wsId);

  return { type: 'escalated_fallback', reply: fallbackReply, contact };
}

async function handleWhatsAppStatusWebhook(statusObj = {}) {
  let extId = statusObj.id;
  const st = statusObj.status;
  if (!extId || !st) return false;

  if (statusObj.bspAccountId) {
    // Partners send several ids for one message, and their events can arrive out of order.
    const known = await queryOne(
      `SELECT external_message_id AS id, status FROM whatsapp_messages WHERE account_id = $1 AND external_message_id = ANY($2::text[]) LIMIT 1`,
      [statusObj.bspAccountId, [extId, ...(statusObj.altIds || [])]]
    );
    if (!known) return false;
    const rank = { sent: 1, delivered: 2, read: 3 };
    if (rank[known.status] && rank[st] && rank[st] <= rank[known.status]) return false;
    if (st === 'failed' && ['delivered', 'read'].includes(known.status)) return false;
    extId = known.id;
  }

  const errorText =
    Array.isArray(statusObj.errors) && statusObj.errors.length > 0
      ? statusObj.errors.map((e) => e.title || e.message || e.code).join('; ')
      : null;

  const updatedMsg = await queryOne(
    `UPDATE whatsapp_messages
     SET status = $1,
         delivery_error = COALESCE($2, delivery_error),
         delivered_at = CASE WHEN $1 IN ('delivered', 'read') THEN COALESCE(delivered_at, NOW()) ELSE delivered_at END,
         read_at = CASE WHEN $1 = 'read' THEN COALESCE(read_at, NOW()) ELSE read_at END
     WHERE external_message_id = $3
     RETURNING id, workspace_id, account_id, phone_number, external_message_id, status, delivery_error, delivered_at, read_at`,
    [st, errorText, extId]
  );

  if (updatedMsg) {
    await publishWhatsAppRealtimeEvent(
      'message:status',
      {
        accountId: updatedMsg.account_id,
        phoneNumber: updatedMsg.phone_number,
        messageId: updatedMsg.id,
        externalMessageId: updatedMsg.external_message_id,
        status: updatedMsg.status,
        deliveryError: updatedMsg.delivery_error,
        deliveredAt: updatedMsg.delivered_at,
        readAt: updatedMsg.read_at
      },
      updatedMsg.workspace_id
    );
  }

  const rec = await queryOne('SELECT id, campaign_id FROM whatsapp_campaign_recipients WHERE external_message_id = $1', [extId]);
  if (rec) {
    await execute(
      `UPDATE whatsapp_campaign_recipients
       SET status = $1,
           error_message = COALESCE($2, error_message),
           delivered_at = CASE WHEN $1 IN ('delivered', 'read') THEN COALESCE(delivered_at, NOW()) ELSE delivered_at END,
           read_at = CASE WHEN $1 = 'read' THEN COALESCE(read_at, NOW()) ELSE read_at END
       WHERE id = $3`,
      [st, errorText, rec.id]
    );

    const counts = await queryOne(
      `SELECT
         COALESCE(SUM(CASE WHEN status IN ('sent','delivered','read') THEN 1 ELSE 0 END), 0)::int as sent_c,
         COALESCE(SUM(CASE WHEN status IN ('delivered','read') THEN 1 ELSE 0 END), 0)::int as deliv_c,
         COALESCE(SUM(CASE WHEN status = 'read' THEN 1 ELSE 0 END), 0)::int as read_c,
         COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0)::int as fail_c,
         COALESCE(SUM(CASE WHEN replied_at IS NOT NULL THEN 1 ELSE 0 END), 0)::int as rep_c
       FROM whatsapp_campaign_recipients WHERE campaign_id = $1`,
      [rec.campaign_id]
    );

    await execute(
      `UPDATE whatsapp_campaigns
       SET sent_count = $1, delivered_count = $2, read_count = $3, failed_count = $4, reply_count = $5, updated_at = NOW()
       WHERE id = $6`,
      [counts?.sent_c || 0, counts?.deliv_c || 0, counts?.read_c || 0, counts?.fail_c || 0, counts?.rep_c || 0, rec.campaign_id]
    );
  }

  return true;
}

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
  retryFailedWhatsAppMessage,
  handleIncomingWhatsAppMessage,
  handleWhatsAppStatusWebhook
};
