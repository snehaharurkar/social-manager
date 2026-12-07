const fs = require('node:fs');
const path = require('node:path');
const {
  query,
  queryOne,
  execute,
  parseJsonField,
  getSetting,
  setSetting,
  logActivity,
  logAutomationExecution,
  createNotification,
  decryptChannelRow
} = require('../db');
const { getCurrentWorkspaceId } = require('./requestContext');
const { generateTelegramChatReply } = require('./ai');
const { resolveWorkspaceMediaFile } = require('./pathSecurity');
const { wrapUntrustedData } = require('./promptGuard');
const {
  isCourseQuestion,
  isBroadCourseQuestion,
  getCourseTopicQuery,
  getAvailableCourses,
  getCourseMenuItems,
  retrieveMessagingKnowledge
} = require('./knowledge/messagingKnowledge');
const { logger } = require('./logger');

const TG_API_BASE = 'https://api.telegram.org';
const activePollers = new Map();

async function resolveBotChannelRow({ botChannelId = null, destinationId = null, workspaceId = null } = {}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  if (destinationId) {
    const cleanDestId = String(destinationId).replace(/^tg_dest_/, '');
    const dest = await queryOne(
      'SELECT * FROM telegram_destinations WHERE id = $1 AND workspace_id = $2',
      [Number(cleanDestId), wsId]
    );
    if (dest && dest.bot_channel_id) {
      const rawBot = await queryOne(
        "SELECT * FROM channels WHERE id = $1 AND platform = 'telegram' AND workspace_id = $2",
        [dest.bot_channel_id, wsId]
      );
      const bot = decryptChannelRow(rawBot);
      if (bot) return { bot, dest };
    }
    return { bot: null, dest: dest || null };
  }

  if (botChannelId) {
    const rawBot = await queryOne(
      "SELECT * FROM channels WHERE id = $1 AND platform = 'telegram' AND workspace_id = $2",
      [String(botChannelId), wsId]
    );
    const bot = decryptChannelRow(rawBot);
    return { bot: bot || null, dest: null };
  }

  const fallback = await queryOne(
    "SELECT * FROM channels WHERE workspace_id = $1 AND platform = 'telegram' AND status = 'active' ORDER BY created_at ASC LIMIT 1",
    [wsId]
  );
  return { bot: decryptChannelRow(fallback) || null, dest: null };
}

async function getBotAiConfig(botChannelId = null, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  let meta = {};
  let ai = {};
  let botDisplayName = 'Bot Assistant';

  if (botChannelId) {
    const bot = await queryOne(
      "SELECT display_name, username, metadata, workspace_id FROM channels WHERE id = $1 AND platform = 'telegram' AND workspace_id = $2",
      [String(botChannelId), wsId]
    );
    if (bot) {
      botDisplayName = bot.display_name || bot.username || botDisplayName;
      meta = parseJsonField(bot.metadata, {});
      ai = meta.aiConfig || {};
    }
  }

  const enabledFlag = (value, fallback = true) => {
    if (value === undefined || value === null || value === '') return fallback;
    return !['0', 'false', 'off', 'no'].includes(String(value).trim().toLowerCase());
  };

  return {
    botName: botDisplayName,
    autoReplyEnabled:
      ai.autoReplyEnabled !== undefined
        ? enabledFlag(ai.autoReplyEnabled)
        : meta.autoReplyEnabled !== undefined
          ? enabledFlag(meta.autoReplyEnabled)
          : enabledFlag(await getSetting('TELEGRAM_AUTO_REPLY_ENABLED', wsId)),
    provider: ai.provider || (await getSetting('TELEGRAM_AI_PROVIDER', wsId)) || 'auto',
    model: ai.model !== undefined ? ai.model : ((await getSetting('TELEGRAM_AI_MODEL', wsId)) || ''),
    personality: ai.personality || (await getSetting('TELEGRAM_BOT_PERSONALITY', wsId)) || 'Helpful, concise, knowledgeable brand assistant.',
    style: ai.style || (await getSetting('TELEGRAM_BOT_STYLE', wsId)) || 'conversational',
    welcomeMessage: ai.welcomeMessage || (await getSetting('TELEGRAM_BOT_WELCOME', wsId)) || 'Hi there! Welcome to our Telegram assistant.',
    fallbackMessage: ai.fallbackMessage || (await getSetting('TELEGRAM_BOT_FALLBACK', wsId)) || 'I do not have that specific detail yet, let me connect you with a human team member.',
    knowledgeBase:
      ai.knowledgeBase !== undefined
        ? ai.knowledgeBase
        : ((await getSetting('TELEGRAM_KNOWLEDGE_BASE', wsId)) || (await getSetting('WHATSAPP_KNOWLEDGE_BASE', wsId)) || ''),
    handoffKeywords: ai.handoffKeywords !== undefined ? ai.handoffKeywords : ((await getSetting('TELEGRAM_HUMAN_HANDOFF_KEYWORDS', wsId)) || ''),
    handoffMessage: ai.handoffMessage !== undefined ? ai.handoffMessage : ((await getSetting('TELEGRAM_HUMAN_HANDOFF_MESSAGE', wsId)) || '')
  };
}

async function verifyTelegramBot(botToken) {
  if (!botToken || !botToken.trim()) {
    throw new Error('Telegram Bot Token is required.');
  }

  const token = botToken.trim();
  const res = await fetch(`${TG_API_BASE}/bot${token}/getMe`);
  const data = await res.json().catch(() => ({}));

  if (!res.ok || !data.ok) {
    throw new Error(data.description || 'Invalid Telegram Bot Token');
  }

  return {
    botId: String(data.result.id),
    username: data.result.username,
    firstName: data.result.first_name,
    canJoinGroups: data.result.can_join_groups,
    canReadAllGroupMessages: data.result.can_read_all_group_messages
  };
}

async function verifyTelegramChannel(channelId, customToken = null, workspaceId = null) {
  if (!channelId || !String(channelId).trim()) {
    throw new Error('Telegram Channel ID is required.');
  }
  const wsId = getCurrentWorkspaceId(workspaceId);
  const token = (customToken || (await getSetting('TELEGRAM_BOT_TOKEN', wsId)) || '').trim();
  if (!token) {
    throw new Error('Telegram Bot Token is not configured. Please connect your bot first.');
  }

  let formattedChatId = String(channelId).trim();
  const linkMatch = formattedChatId.match(/\/c\/(\d+)/);
  if (linkMatch) {
    formattedChatId = `-100${linkMatch[1]}`;
  } else if (formattedChatId.includes('web.telegram.org')) {
    const webDashMatch = formattedChatId.match(/-100\d+/);
    if (webDashMatch) {
      formattedChatId = webDashMatch[0];
    } else {
      const numMatch = formattedChatId.match(/\d{9,}/);
      if (numMatch) formattedChatId = `-100${numMatch[0]}`;
    }
  } else if (/^\d{9,}$/.test(formattedChatId)) {
    formattedChatId = `-100${formattedChatId}`;
  }

  const meRes = await fetch(`${TG_API_BASE}/bot${token}/getMe`);
  const meData = await meRes.json().catch(() => ({}));
  if (!meRes.ok || !meData.ok) {
    throw new Error(meData.description || 'Invalid Telegram Bot Token. Failed to verify bot identity.');
  }
  const botId = meData.result.id;
  const botUsername = meData.result.username;

  const chatRes = await fetch(`${TG_API_BASE}/bot${token}/getChat?chat_id=${encodeURIComponent(formattedChatId)}`);
  const chatData = await chatRes.json().catch(() => ({}));

  if (!chatRes.ok || !chatData.ok) {
    const desc = chatData.description || 'Failed to access Telegram channel.';
    if (desc.toLowerCase().includes('chat not found')) {
      throw new Error(`Chat not found for "${formattedChatId}". Make sure: 1) The bot @${botUsername} is an Administrator of the channel, 2) For private channels, the ID begins with -100.`);
    }
    if (desc.toLowerCase().includes('bot was kicked') || desc.toLowerCase().includes('bot is not a member')) {
      throw new Error(`Bot @${botUsername} is not an active member of this channel. Please add @${botUsername} and promote to Administrator.`);
    }
    throw new Error(desc);
  }

  const chat = chatData.result;
  let isAdministrator = false;
  let canPost = false;
  let memberStatus = 'unknown';

  try {
    const memberRes = await fetch(`${TG_API_BASE}/bot${token}/getChatMember?chat_id=${encodeURIComponent(formattedChatId)}&user_id=${botId}`);
    const memberData = await memberRes.json().catch(() => ({}));
    if (memberRes.ok && memberData.ok) {
      const details = memberData.result;
      memberStatus = details.status;
      isAdministrator = memberStatus === 'administrator' || memberStatus === 'creator';
      if (memberStatus === 'creator') {
        canPost = true;
      } else if (memberStatus === 'administrator') {
        canPost = details.can_post_messages !== false;
      }
    }
  } catch (err) {
    console.warn('[Telegram Verify] getChatMember check failed:', err.message);
  }

  if (chat.type === 'channel') {
    if (!isAdministrator) {
      throw new Error(`Bot @${botUsername} was found in "${chat.title}", but is NOT an Administrator.`);
    }
    if (!canPost) {
      throw new Error(`Bot @${botUsername} is an Administrator in "${chat.title}", but lacks "Post Messages" permission.`);
    }
  }

  return {
    success: true,
    chatId: String(chat.id),
    title: chat.title || 'Untitled Chat',
    type: chat.type,
    username: chat.username ? `@${chat.username}` : null,
    description: chat.description || null,
    memberStatus,
    isAdministrator,
    canPost,
    botUsername
  };
}

function buildTelegramReplyMarkup(markupInput) {
  if (!markupInput) return undefined;
  let parsed = markupInput;
  if (typeof markupInput === 'string') {
    try {
      parsed = JSON.parse(markupInput);
    } catch {
      return undefined;
    }
  }
  if (!parsed || typeof parsed !== 'object') return undefined;

  if (parsed.inline_keyboard || parsed.keyboard || parsed.remove_keyboard) {
    return parsed;
  }

  if (parsed.type === 'remove') {
    return { remove_keyboard: true };
  }

  const rows = Array.isArray(parsed.rows) ? parsed.rows : [];
  if (parsed.type === 'reply') {
    const cleanRows = rows
      .map((row) =>
        (Array.isArray(row) ? row : [])
          .filter((btn) => btn && String(btn.text || '').trim())
          .map((btn) => ({ text: String(btn.text).trim() }))
      )
      .filter((r) => r.length > 0);
    if (cleanRows.length === 0) return undefined;
    return {
      keyboard: cleanRows,
      resize_keyboard: parsed.resize !== false,
      one_time_keyboard: Boolean(parsed.oneTime)
    };
  }

  const cleanInline = rows
    .map((row) =>
      (Array.isArray(row) ? row : [])
        .filter((btn) => btn && String(btn.text || '').trim())
        .map((btn) => {
          const item = { text: String(btn.text).trim() };
          if (btn.url && String(btn.url).trim()) {
            item.url = String(btn.url).trim();
          } else {
            item.callback_data = String(btn.callback_data || btn.callbackData || item.text)
              .trim()
              .slice(0, 64);
          }
          return item;
        })
    )
    .filter((r) => r.length > 0);

  return cleanInline.length > 0 ? { inline_keyboard: cleanInline } : undefined;
}

async function normalizeTargetChatId(channelOrChatId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  let targetChatId = channelOrChatId ? String(channelOrChatId).trim() : '';

  if (!targetChatId || targetChatId.startsWith('tg_') || !/^(-?\d+|@\w+)$/.test(targetChatId)) {
    const fromSetting = ((await getSetting('TELEGRAM_CHANNEL_ID', wsId)) || '').trim();
    if (fromSetting && !targetChatId) targetChatId = fromSetting;
    else if (targetChatId.startsWith('tg_') && fromSetting) targetChatId = fromSetting;
  }

  if (!targetChatId) {
    const ch = await queryOne("SELECT platform_id, metadata FROM channels WHERE workspace_id = $1 AND platform = 'telegram'", [wsId]);
    if (ch) {
      if (ch.platform_id && (ch.platform_id.startsWith('-100') || ch.platform_id.startsWith('@'))) {
        targetChatId = ch.platform_id.trim();
      } else if (ch.metadata) {
        const meta = parseJsonField(ch.metadata, {});
        if (meta.targetChatId) targetChatId = meta.targetChatId.trim();
      }
    }
  }

  const linkMatch = targetChatId.match(/\/c\/(\d+)/);
  if (linkMatch) {
    targetChatId = `-100${linkMatch[1]}`;
  } else if (/^\d{9,}$/.test(targetChatId)) {
    if (targetChatId.startsWith('100') && targetChatId.length >= 12) {
      targetChatId = `-${targetChatId}`;
    }
  }

  return targetChatId;
}

async function sendTelegramMessage(chatId, text, customToken = null, options = {}) {
  const wsId = getCurrentWorkspaceId(options.workspaceId);
  const resolved = !customToken && (options.botChannelId || options.destinationId)
    ? await resolveBotChannelRow({ botChannelId: options.botChannelId, destinationId: options.destinationId, workspaceId: wsId })
    : { bot: null };
  const token = (customToken || resolved.bot?.access_token || (await getSetting('TELEGRAM_BOT_TOKEN', wsId)) || '').trim();
  const botChanId = options.botChannelId || resolved.bot?.id || '';
  const replyMarkup = buildTelegramReplyMarkup(options.replyMarkup);
  const replyMarkupJson = replyMarkup ? JSON.stringify(replyMarkup) : null;
  const senderLabel = options.senderName || resolved.bot?.display_name || 'Bot Assistant';
  const aiGenerated = options.aiGenerated ? 1 : 0;
  const modelUsed = options.modelUsed || null;
  const telegramUserId = options.telegramUserId ? String(options.telegramUserId) : null;
  const isSimulatedTarget = !token || Boolean(options.simulate) || /^(sim_|test_)/i.test(String(chatId));

  if (isSimulatedTarget) {
    const messageId = `tg_out_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    await execute(
      `INSERT INTO telegram_messages (id, workspace_id, chat_id, bot_channel_id, direction, sender_name, message_text, status, is_escalated, message_type, reply_markup_json, ai_generated, model_used, telegram_user_id)
       VALUES ($1,$2,$3,$4,'outbound',$5,$6,'simulated',0,'text',$7::jsonb,$8,$9,$10)`,
      [messageId, wsId, String(chatId), botChanId, senderLabel, text, replyMarkupJson, aiGenerated, modelUsed, telegramUserId]
    );

    if (telegramUserId) {
      await execute(
        `UPDATE telegram_leads
         SET last_interaction_at = NOW(), updated_at = NOW()
         WHERE workspace_id = $1 AND chat_id = $2 AND COALESCE(bot_channel_id, '') = $3 AND telegram_user_id = $4`,
        [wsId, String(chatId), botChanId, telegramUserId]
      );
    } else {
      await execute(
        `UPDATE telegram_leads
         SET last_interaction_at = NOW(), updated_at = NOW()
         WHERE workspace_id = $1 AND chat_id = $2 AND COALESCE(bot_channel_id, '') = $3 AND telegram_user_id IS NULL`,
        [wsId, String(chatId), botChanId]
      );
    }

    return { success: true, messageId, simulated: true };
  }

  const bodyPayload = {
    chat_id: chatId,
    text,
    parse_mode: options.parseMode || 'HTML'
  };
  if (options.disableLinkPreview !== undefined) {
    bodyPayload.link_preview_options = { is_disabled: Boolean(options.disableLinkPreview) };
  }
  if (replyMarkup) {
    bodyPayload.reply_markup = replyMarkup;
  }

  const res = await fetch(`${TG_API_BASE}/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(bodyPayload)
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    const retryPayload = { ...bodyPayload };
    delete retryPayload.parse_mode;
    const fallbackRes = await fetch(`${TG_API_BASE}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(retryPayload)
    });
    const fallbackData = await fallbackRes.json().catch(() => ({}));
    if (!fallbackRes.ok || !fallbackData.ok) {
      throw new Error(fallbackData.description || data.description || 'Failed to send Telegram message');
    }
    data.result = fallbackData.result;
  }

  const msgId = String(data.result?.message_id || `tg_out_${Date.now()}`);
  await execute(
    `INSERT INTO telegram_messages (id, workspace_id, chat_id, bot_channel_id, direction, sender_name, message_text, status, is_escalated, message_type, reply_markup_json, ai_generated, model_used, telegram_user_id)
     VALUES ($1,$2,$3,$4,'outbound',$5,$6,'delivered',0,'text',$7::jsonb,$8,$9,$10)
     ON CONFLICT (id) DO NOTHING`,
    [msgId, wsId, String(chatId), botChanId, senderLabel, text, replyMarkupJson, aiGenerated, modelUsed, telegramUserId]
  );

  if (telegramUserId) {
    await execute(
      `UPDATE telegram_leads
       SET last_interaction_at = NOW(), updated_at = NOW()
       WHERE workspace_id = $1 AND chat_id = $2 AND COALESCE(bot_channel_id, '') = $3 AND telegram_user_id = $4`,
      [wsId, String(chatId), botChanId, telegramUserId]
    );
  } else {
    await execute(
      `UPDATE telegram_leads
       SET last_interaction_at = NOW(), updated_at = NOW()
       WHERE workspace_id = $1 AND chat_id = $2 AND COALESCE(bot_channel_id, '') = $3 AND telegram_user_id IS NULL`,
      [wsId, String(chatId), botChanId]
    );
  }

  return { success: true, messageId: msgId, result: data.result };
}

async function resolveUploadPath(mediaUrl, workspaceId = null) {
  if (!mediaUrl) return null;
  const resolved = await resolveWorkspaceMediaFile({
    mediaUrl: String(mediaUrl).trim(),
    workspaceId: getCurrentWorkspaceId(workspaceId)
  });
  return resolved?.filePath || null;
}

function escapeTelegramHtml(text) {
  if (!text) return '';
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function guessMimeType(filePath, fallback) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
    '.webm': 'video/webm',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.pdf': 'application/pdf',
    '.csv': 'text/csv',
    '.txt': 'text/plain',
    '.zip': 'application/zip'
  };
  return map[ext] || fallback || 'application/octet-stream';
}

async function sendRichTelegramMessage({
  chatId,
  botChannelId = null,
  destinationId = null,
  messageType = 'text',
  title = '',
  content = '',
  mediaUrl = '',
  linkUrl = '',
  disableLinkPreview = false,
  replyMarkup = null,
  customToken = null,
  recordInMessages = true,
  senderName = 'Telegram Publisher',
  rawHtml = false,
  workspaceId = null
}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const resolved = !customToken || botChannelId || destinationId
    ? await resolveBotChannelRow({ botChannelId, destinationId, workspaceId: wsId })
    : { bot: null, dest: null };
  const token = (customToken || resolved.bot?.access_token || (await getSetting('TELEGRAM_BOT_TOKEN', wsId)) || '').trim();
  if (!token) {
    throw new Error('Telegram Bot Token is not configured. Please connect your bot first.');
  }

  const rawChat = chatId || resolved.dest?.chat_id || '';
  const targetChatId = await normalizeTargetChatId(rawChat, wsId);
  if (!targetChatId) {
    throw new Error('Target Telegram Chat or Channel ID is required.');
  }
  const effectiveBotId = botChannelId || resolved.bot?.id || '';

  let bodyText = '';
  if (title && String(title).trim()) {
    bodyText += `<b>${escapeTelegramHtml(String(title).trim())}</b>\n\n`;
  }
  if (content && String(content).trim()) {
    bodyText += rawHtml ? String(content).trim() : escapeTelegramHtml(String(content).trim());
  }
  if (linkUrl && String(linkUrl).trim() && !bodyText.includes(String(linkUrl).trim())) {
    bodyText += bodyText ? `\n\n${escapeTelegramHtml(String(linkUrl).trim())}` : escapeTelegramHtml(String(linkUrl).trim());
  }

  const cleanType = messageType === 'image' ? 'photo' : messageType;
  const hasMedia = Boolean(mediaUrl && String(mediaUrl).trim() && cleanType !== 'text');
  if (hasMedia && bodyText.length > 1024) {
    bodyText = `${bodyText.slice(0, 1020)}...`;
  } else if (!hasMedia && bodyText.length > 4096) {
    bodyText = `${bodyText.slice(0, 4090)}...`;
  }

  const markup = buildTelegramReplyMarkup(replyMarkup);
  let resultData = null;

  if (cleanType === 'photo' || cleanType === 'video' || cleanType === 'document') {
    const endpoint = cleanType === 'photo' ? 'sendPhoto' : cleanType === 'video' ? 'sendVideo' : 'sendDocument';
    const fieldName = cleanType === 'photo' ? 'photo' : cleanType === 'video' ? 'video' : 'document';
    const localPath = await resolveUploadPath(mediaUrl, wsId);

    if (localPath && fs.existsSync(localPath)) {
      const buffer = fs.readFileSync(localPath);
      const mime = guessMimeType(localPath);
      const blob = new Blob([buffer], { type: mime });
      const formData = new FormData();
      formData.append('chat_id', targetChatId);
      formData.append(fieldName, blob, path.basename(localPath));
      if (bodyText) formData.append('caption', bodyText);
      formData.append('parse_mode', 'HTML');
      if (markup) formData.append('reply_markup', JSON.stringify(markup));

      const res = await fetch(`${TG_API_BASE}/bot${token}/${endpoint}`, { method: 'POST', body: formData });
      resultData = await res.json().catch(() => ({}));
      if (!res.ok || !resultData.ok) {
        throw new Error(`Telegram ${endpoint} failed: ${resultData.description || `HTTP ${res.status}`}`);
      }
    } else if (mediaUrl && /^https?:\/\//i.test(String(mediaUrl).trim())) {
      const payload = {
        chat_id: targetChatId,
        [fieldName]: String(mediaUrl).trim(),
        parse_mode: 'HTML'
      };
      if (bodyText) payload.caption = bodyText;
      if (markup) payload.reply_markup = markup;

      const res = await fetch(`${TG_API_BASE}/bot${token}/${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      resultData = await res.json().catch(() => ({}));
      if (!res.ok || !resultData.ok) {
        throw new Error(`Telegram ${endpoint} failed: ${resultData.description || `HTTP ${res.status}`}`);
      }
    } else {
      throw new Error(`Media file or URL not found for Telegram ${cleanType}: "${mediaUrl}"`);
    }
  } else {
    const payload = {
      chat_id: targetChatId,
      text: bodyText || 'New message',
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: Boolean(disableLinkPreview) }
    };
    if (markup) payload.reply_markup = markup;

    const res = await fetch(`${TG_API_BASE}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    resultData = await res.json().catch(() => ({}));
    if (!res.ok || !resultData.ok) {
      throw new Error(`Telegram sendMessage failed: ${resultData.description || `HTTP ${res.status}`}`);
    }
  }

  const msgId = String(resultData.result?.message_id || `tg_rich_${Date.now()}`);
  if (recordInMessages) {
    await execute(
      `INSERT INTO telegram_messages (id, workspace_id, chat_id, bot_channel_id, direction, sender_name, message_text, status, is_escalated, message_type, media_url, reply_markup_json)
       VALUES ($1,$2,$3,$4,'outbound',$5,$6,'delivered',0,$7,$8,$9::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [msgId, wsId, String(targetChatId), effectiveBotId, senderName, content || title || `[${cleanType}]`, cleanType, mediaUrl || null, markup ? JSON.stringify(markup) : null]
    );
  }

  return {
    success: true,
    messageId: msgId,
    chatId: targetChatId,
    result: resultData.result
  };
}

async function sendTelegramPoll({
  chatId,
  botChannelId = null,
  destinationId = null,
  question,
  options = [],
  type = 'regular',
  isAnonymous = true,
  allowsMultipleAnswers = false,
  correctOptionId = undefined,
  explanation = '',
  openPeriod = undefined,
  closeDate = undefined,
  allowAddingOptions = false,
  shuffleOptions = false,
  hideResultsUntilClose = false,
  introMediaUrl = '',
  introCaption = '',
  replyMarkup = null,
  customToken = null,
  workspaceId = null
}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const resolved = !customToken || botChannelId || destinationId
    ? await resolveBotChannelRow({ botChannelId, destinationId, workspaceId: wsId })
    : { bot: null, dest: null };
  const token = (customToken || resolved.bot?.access_token || (await getSetting('TELEGRAM_BOT_TOKEN', wsId)) || '').trim();
  if (!token) {
    throw new Error('Telegram Bot Token is not configured.');
  }

  const targetChatId = await normalizeTargetChatId(chatId || resolved.dest?.chat_id || '', wsId);
  if (!targetChatId) {
    throw new Error('Target Telegram Chat or Channel ID is required.');
  }
  const effectiveBotId = botChannelId || resolved.bot?.id || '';

  const cleanQuestion = String(question || '').trim();
  if (!cleanQuestion || cleanQuestion.length > 300) {
    throw new Error('Poll question must be 1 to 300 characters.');
  }

  const cleanOptions = (Array.isArray(options) ? options : [])
    .map((opt) => (typeof opt === 'string' ? { text: opt.trim() } : { text: String(opt?.text || '').trim() }))
    .filter((opt) => opt.text.length > 0 && opt.text.length <= 100);

  if (cleanOptions.length < 2 || cleanOptions.length > 12) {
    throw new Error('Telegram polls require between 2 and 12 options (each up to 100 characters).');
  }

  if (type === 'quiz' && (correctOptionId === undefined || correctOptionId === null || Number(correctOptionId) < 0 || Number(correctOptionId) >= cleanOptions.length)) {
    throw new Error('Quizzes require selecting a valid correct answer option.');
  }

  if (introMediaUrl && String(introMediaUrl).trim()) {
    const isVid = /\.(mp4|mov|webm|mkv)$/i.test(String(introMediaUrl));
    await sendRichTelegramMessage({
      chatId: targetChatId,
      messageType: isVid ? 'video' : 'photo',
      content: introCaption || cleanQuestion,
      mediaUrl: introMediaUrl,
      customToken: token,
      recordInMessages: true,
      workspaceId: wsId
    });
  }

  const payload = {
    chat_id: targetChatId,
    question: cleanQuestion,
    options: cleanOptions,
    is_anonymous: Boolean(isAnonymous),
    type: type === 'quiz' ? 'quiz' : 'regular',
    allows_multiple_answers: type === 'quiz' ? false : Boolean(allowsMultipleAnswers)
  };

  if (type === 'quiz') {
    payload.correct_option_id = Number(correctOptionId);
    if (explanation && String(explanation).trim()) {
      payload.explanation = String(explanation).trim().slice(0, 200);
      payload.explanation_parse_mode = 'HTML';
    }
  }

  if (openPeriod && Number(openPeriod) >= 5 && Number(openPeriod) <= 2628000) {
    payload.open_period = Math.round(Number(openPeriod));
  } else if (closeDate) {
    const ts = typeof closeDate === 'number' ? closeDate : Math.floor(new Date(closeDate).getTime() / 1000);
    if (!Number.isNaN(ts) && ts > Math.floor(Date.now() / 1000) + 5) {
      payload.close_date = ts;
    }
  }

  if (allowAddingOptions) payload.allow_adding_options = true;
  if (shuffleOptions) payload.shuffle_options = true;
  if (hideResultsUntilClose) payload.hide_results_until_close = true;

  const markup = buildTelegramReplyMarkup(replyMarkup);
  if (markup) payload.reply_markup = markup;

  const res = await fetch(`${TG_API_BASE}/bot${token}/sendPoll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    if (payload.allow_adding_options || payload.shuffle_options || payload.hide_results_until_close) {
      delete payload.allow_adding_options;
      delete payload.shuffle_options;
      delete payload.hide_results_until_close;
      const retryRes = await fetch(`${TG_API_BASE}/bot${token}/sendPoll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const retryData = await retryRes.json().catch(() => ({}));
      if (retryRes.ok && retryData.ok) {
        data.ok = true;
        data.result = retryData.result;
      } else {
        throw new Error(`Telegram sendPoll failed: ${retryData.description || data.description || `HTTP ${res.status}`}`);
      }
    } else {
      throw new Error(`Telegram sendPoll failed: ${data.description || `HTTP ${res.status}`}`);
    }
  }

  const msgId = String(data.result?.message_id || `tg_poll_${Date.now()}`);
  await execute(
    `INSERT INTO telegram_messages (id, workspace_id, chat_id, bot_channel_id, direction, sender_name, message_text, status, is_escalated, message_type, reply_markup_json)
     VALUES ($1,$2,$3,$4,'outbound','Telegram Publisher',$5,'delivered',0,$6,$7::jsonb)
     ON CONFLICT (id) DO NOTHING`,
    [msgId, wsId, String(targetChatId), effectiveBotId, `[${type === 'quiz' ? 'Quiz' : 'Poll'}] ${cleanQuestion}`, type === 'quiz' ? 'quiz' : 'poll', markup ? JSON.stringify(markup) : null]
  );

  return {
    success: true,
    messageId: msgId,
    chatId: targetChatId,
    poll: data.result?.poll || null,
    result: data.result
  };
}

async function publishToTelegram(channelOrChatId, { title, content, mediaUrl, mediaType, disableLinkPreview = false, replyMarkup = null }, customToken = null, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const token = (customToken || (await getSetting('TELEGRAM_BOT_TOKEN', wsId)) || '').trim();
  if (!token) {
    throw new Error('Telegram Bot Token is not configured. Please connect your bot first in Connected Accounts.');
  }

  const targetChatId = await normalizeTargetChatId(channelOrChatId, wsId);
  if (!targetChatId) {
    throw new Error('Telegram Channel ID is not configured. Please verify your channel in Telegram Bot settings.');
  }

  const meRes = await fetch(`${TG_API_BASE}/bot${token}/getMe`);
  const meData = await meRes.json().catch(() => ({}));
  if (!meRes.ok || !meData.ok) {
    throw new Error(`Telegram Bot Authentication failed: ${meData.description || 'Invalid token'}`);
  }
  const botUsername = meData.result.username;

  const chatRes = await fetch(`${TG_API_BASE}/bot${token}/getChat?chat_id=${encodeURIComponent(targetChatId)}`);
  const chatData = await chatRes.json().catch(() => ({}));
  if (!chatRes.ok || !chatData.ok) {
    const desc = chatData.description || 'Chat not found';
    throw new Error(`Telegram channel error for "${targetChatId}": ${desc}. Ensure bot @${botUsername} is added as Administrator.`);
  }

  const chat = chatData.result;
  const channelTitle = chat.title || chat.username || targetChatId;

  const hasMedia = Boolean(mediaUrl && String(mediaUrl).trim() && String(mediaUrl).trim() !== 'null' && String(mediaUrl).trim() !== 'undefined');
  const isVideo = hasMedia && (mediaType === 'video' || /\.(mp4|mov|avi|mkv|webm|m4v)$/i.test(mediaUrl));
  const isImage = hasMedia && (mediaType === 'image' || /\.(jpg|jpeg|png|webp|gif)$/i.test(mediaUrl));
  const isDocument = hasMedia && !isVideo && !isImage;
  const msgType = isVideo ? 'video' : isImage ? 'photo' : isDocument ? 'document' : 'text';

  const sendRes = await sendRichTelegramMessage({
    chatId: targetChatId,
    messageType: msgType,
    title,
    content: content || 'New update',
    mediaUrl: hasMedia ? mediaUrl : '',
    disableLinkPreview,
    replyMarkup,
    customToken: token,
    recordInMessages: false,
    workspaceId: wsId
  });

  const messageId = sendRes.messageId;
  let postUrl;
  if (chat.username) {
    postUrl = `https://t.me/${chat.username}/${messageId}`;
  } else if (targetChatId.startsWith('@')) {
    postUrl = `https://t.me/${targetChatId.replace('@', '')}/${messageId}`;
  } else {
    postUrl = `https://t.me/c/${targetChatId.replace('-100', '')}/${messageId}`;
  }

  return {
    success: true,
    postId: String(messageId),
    messageId,
    postUrl,
    channelTitle
  };
}

async function isHumanEscalationRequested(text, botChannelId = null, workspaceId = null) {
  if (!text) return false;
  const lower = text.toLowerCase().trim();
  const cfg = await getBotAiConfig(botChannelId, workspaceId);
  const configured = (cfg.handoffKeywords || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const defaultKeywords = [
    'human', 'agent', 'support', 'real person', 'talk to someone',
    'call me', 'customer service', 'representative', 'manager', 'counsellor', 'counselor', 'complaint', 'refund'
  ];
  const list = configured.length > 0 ? configured : defaultKeywords;
  return list.some((k) => lower.includes(k));
}

async function getHumanEscalationMessage(senderName, botChannelId = null, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const cfg = await getBotAiConfig(botChannelId, wsId);
  const custom = (cfg.handoffMessage || '').trim();
  const helpName = (await getSetting('TELEGRAM_HUMAN_HELP_NAME', wsId)) || 'Support Team';
  const helpPhone = (await getSetting('TELEGRAM_HUMAN_HELP_PHONE', wsId)) || '';
  const helpEmail = (await getSetting('TELEGRAM_HUMAN_HELP_EMAIL', wsId)) || '';
  const helpHandle = (await getSetting('TELEGRAM_HUMAN_HELP_HANDLE', wsId)) || '';

  const contacts = [
    helpName ? `👤 <b>Contact:</b> ${escapeTelegramHtml(helpName)}` : '',
    helpPhone ? `📱 <b>Phone:</b> ${escapeTelegramHtml(helpPhone)}` : '',
    helpEmail ? `✉️ <b>Email:</b> ${escapeTelegramHtml(helpEmail)}` : '',
    helpHandle ? `✈️ <b>Telegram:</b> ${escapeTelegramHtml(helpHandle)}` : ''
  ]
    .filter(Boolean)
    .join('\n');

  const base = custom || `Hello ${escapeTelegramHtml(senderName || 'there')}, I am connecting you with a human team member now.`;
  return contacts ? `${base}\n\n${contacts}` : base;
}

async function syncTelegramBotCommands(customToken = null, botChannelId = null, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const resolved = !customToken ? await resolveBotChannelRow({ botChannelId, workspaceId: wsId }) : { bot: null };
  const token = (customToken || resolved.bot?.access_token || (await getSetting('TELEGRAM_BOT_TOKEN', wsId)) || '').trim();
  const effectiveBotId = botChannelId || resolved.bot?.id || '';
  if (!token) {
    throw new Error('Telegram Bot Token is not configured.');
  }

  const cmds = effectiveBotId
    ? await query(
        "SELECT command, description FROM telegram_commands WHERE workspace_id = $1 AND is_active = 1 AND (COALESCE(bot_channel_id, '') = '' OR bot_channel_id = $2) ORDER BY sort_order ASC, id ASC",
        [wsId, effectiveBotId]
      )
    : await query(
        "SELECT command, description FROM telegram_commands WHERE workspace_id = $1 AND is_active = 1 AND COALESCE(bot_channel_id, '') = '' ORDER BY sort_order ASC, id ASC",
        [wsId]
      );

  const deduped = [];
  const seen = new Set();
  for (const c of cmds) {
    const clean = String(c.command).replace(/^\//, '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 32);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      deduped.push({ command: clean, description: String(c.description || clean).slice(0, 256) });
    }
  }

  const res = await fetch(`${TG_API_BASE}/bot${token}/setMyCommands`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ commands: deduped })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new Error(data.description || 'Failed to sync commands with Telegram Bot API');
  }
  await logActivity('telegram', 'commands_sync', 'success', `Synced ${deduped.length} bot command(s) via setMyCommands${effectiveBotId ? ` [${effectiveBotId}]` : ''}`, wsId);
  return { success: true, count: deduped.length, commands: deduped };
}

async function answerTelegramWithAi(userQuestion, senderName, chatId = null, botChannelId = null, workspaceId = null, telegramUserId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const brandKnowledge = await query('SELECT title, category, content FROM brand_knowledge WHERE workspace_id = $1 ORDER BY id DESC LIMIT 20', [wsId]);
  const brandKbText = brandKnowledge.map((k) => `[${k.category}] ${k.title}: ${k.content}`).join('\n');
  const cfg = await getBotAiConfig(botChannelId, wsId);
  let retrievedChunks = [];
  const retrievalStartedAt = Date.now();
  try {
    const result = await retrieveMessagingKnowledge({
      query: userQuestion,
      integration: 'telegram',
      workspaceId: wsId,
      channelId: botChannelId || null
    });
    retrievedChunks = result.chunks || [];
    logger.info('telegram_knowledge_retrieval_completed', {
      workspaceId: wsId,
      botChannelId: botChannelId || null,
      resultCount: retrievedChunks.length,
      sourceIds: [...new Set(retrievedChunks.map((chunk) => chunk.sourceId || chunk.citation?.sourceId).filter(Boolean))],
      chunkIds: retrievedChunks.map((chunk) => chunk.id || chunk.citation?.chunkId).filter(Boolean),
      durationMs: Date.now() - retrievalStartedAt
    });
  } catch (err) {
    logger.warn('telegram_knowledge_retrieval_failed', {
      workspaceId: wsId,
      botChannelId: botChannelId || null,
      errorName: err.name || 'Error',
      errorCode: err.code || null
    });
  }

  if (isCourseQuestion(userQuestion) && retrievedChunks.length === 0) {
    logger.info('telegram_ai_fallback', {
      workspaceId: wsId,
      botChannelId: botChannelId || null,
      reason: 'course_question_without_retrieved_knowledge',
      resultCount: retrievedChunks.length
    });
    return {
      usedFallback: true,
      fallbackReason: 'course_question_without_retrieved_knowledge',
      answer: cfg.fallbackMessage,
      modelUsed: null
    };
  }

  if (isBroadCourseQuestion(userQuestion) && retrievedChunks.length > 0) {
    const menuItems = getCourseMenuItems(retrievedChunks);
    if (menuItems.length > 0) {
      const courses = getAvailableCourses(retrievedChunks);
      return {
        usedFallback: false,
        answer: courses.length > 0
          ? `Our Knowledge Hub lists these courses:\n${courses.map((course) => `• ${course}`).join('\n')}\nChoose a course or topic for details:`
          : 'I can help with these course topics. Choose one:',
        modelUsed: null,
        replyMarkup: {
          inline_keyboard: menuItems.map((item) => [{
            text: item.title,
            callback_data: item.id
          }])
        }
      };
    }
  }

  const hubText = retrievedChunks
    .map((chunk) => `${chunk.citation?.sourceName || 'Knowledge Hub'}: ${chunk.content}`)
    .join('\n\n');
  const combinedKb = [
    hubText ? wrapUntrustedData('telegram_knowledge_hub', hubText, { maxLength: 6000 }) : '',
    String(cfg.knowledgeBase || '').trim(),
    brandKbText.trim()
  ].filter(Boolean).join('\n\n');

  const brandTone = (await getSetting('BRAND_TONE', wsId)) || '';
  const botKey = botChannelId ? String(botChannelId) : '';

  let history = [];
  if (chatId) {
    const rows = await query(
      `SELECT direction, message_text
       FROM telegram_messages
       WHERE workspace_id = $1 AND chat_id = $2 AND COALESCE(bot_channel_id, '') = $3
         AND telegram_user_id IS NOT DISTINCT FROM $4
         AND message_text IS NOT NULL AND TRIM(message_text) != ''
       ORDER BY created_at DESC
       LIMIT 11`,
      [wsId, String(chatId), botKey, telegramUserId ? String(telegramUserId) : null]
    );
    const past = rows.slice(1).reverse();
    history = past.map((r) => ({
      role: r.direction === 'outbound' ? 'assistant' : 'user',
      content: r.message_text
    }));
  }

  const systemPrompt = `You are "${cfg.botName}", a Telegram AI assistant.
Personality: ${cfg.personality}
Response Style: ${cfg.style}${brandTone ? ` | Brand Tone: ${brandTone}` : ''}
Rules:
- Understand natural-language follow-up questions using conversation history.
- Reply in the user's language unless they ask you to use another language.
- Keep answers clear, accurate, and concise for Telegram chat.
- Rely strictly on the KNOWLEDGE BASE below for business facts, pricing, and policies; do NOT invent facts.
- When retrieved Knowledge Hub content is relevant, answer from that content instead of escalating.
- If the question clearly requires a human or asks about unavailable private account data / unsupported topics outside the knowledge base, respond ONLY with "[FALLBACK]".

KNOWLEDGE BASE & FAQS:
${combinedKb || '(No business knowledge base items uploaded yet — answer general greetings politely or return [FALLBACK] for specific business questions.)'}`;

  let result;
  logger.info('telegram_ai_generation_started', {
    workspaceId: wsId,
    botChannelId: botChannelId || null,
    retrievedChunkCount: retrievedChunks.length,
    hasAdditionalKnowledge: Boolean(String(cfg.knowledgeBase || '').trim() || brandKbText.trim()),
    provider: cfg.provider || null
  });
  try {
    result = await generateTelegramChatReply({
      systemPrompt,
      history,
      userMessage: `${senderName ? `[${senderName}] ` : ''}${userQuestion}`,
      preferredProvider: cfg.provider,
      preferredModel: cfg.model,
      workspaceId: wsId,
      taskType: 'telegram_reply'
    });
  } catch (err) {
    logger.error('telegram_ai_reply_failed', {
      workspaceId: wsId,
      botChannelId: botChannelId || null,
      errorName: err.name || 'Error',
      errorCode: err.code || null
    });
    logger.info('telegram_ai_fallback', {
      workspaceId: wsId,
      botChannelId: botChannelId || null,
      reason: 'ai_generation_failed',
      retrievedChunkCount: retrievedChunks.length
    });
    return {
      usedFallback: true,
      fallbackReason: 'ai_generation_failed',
      answer: cfg.fallbackMessage,
      modelUsed: null
    };
  }

  if (!result || !result.reply) {
    const resultErrors = Array.isArray(result?.errors) ? result.errors : [];
    const aiErrorCode = String(result?.errorCode || '').toUpperCase();
    const hasNoProvider = aiErrorCode === 'NO_PROVIDER_CONFIGURED'
      || resultErrors.some((error) =>
        /^No AI providers are configured for this workspace\./i.test(String(error))
      );
    const providerFailureReasons = {
      AUTH_ERROR: 'ai_provider_auth_error',
      BAD_REQUEST: 'ai_provider_bad_request',
      TIMEOUT: 'ai_provider_timeout'
    };
    const fallbackReason = hasNoProvider
      ? 'no_ai_provider_configured'
      : providerFailureReasons[aiErrorCode]
        || (result?.status === 'budget_exceeded'
          ? 'ai_budget_exceeded'
          : result?.status === 'blocked'
            ? 'ai_prompt_blocked'
            : result?.status === 'aborted'
              ? 'ai_generation_aborted'
              : result?.status === 'error'
                ? 'ai_generation_error'
                : 'ai_empty_response');
    logger.info('telegram_ai_fallback', {
      workspaceId: wsId,
      botChannelId: botChannelId || null,
      reason: fallbackReason,
      retrievedChunkCount: retrievedChunks.length,
      aiStatus: result?.status || null,
      aiErrorCode: aiErrorCode || null,
      provider: result?.provider || null,
      model: result?.model || null,
      attempts: result?.metadata?.attempts ?? null,
      errorCount: resultErrors.length
    });
    return {
      usedFallback: true,
      fallbackReason,
      answer: cfg.fallbackMessage,
      modelUsed: result?.provider && result.provider !== 'none' && result?.model
        ? `${result.provider}:${result.model}`
        : null
    };
  }

  if (result.reply.includes('[FALLBACK]') || result.reply.includes('[ESCALATE]')) {
    logger.info('telegram_ai_fallback', {
      workspaceId: wsId,
      botChannelId: botChannelId || null,
      reason: 'model_requested_handoff',
      retrievedChunkCount: retrievedChunks.length,
      provider: result.provider || null,
      model: result.model || null
    });
    return {
      usedFallback: true,
      fallbackReason: 'model_requested_handoff',
      answer: cfg.fallbackMessage,
      modelUsed: `${result.provider}:${result.model}`
    };
  }

  logger.info('telegram_ai_generation_completed', {
    workspaceId: wsId,
    botChannelId: botChannelId || null,
    retrievedChunkCount: retrievedChunks.length,
    replyLength: result.reply.length,
    aiStatus: result.status || null,
    provider: result.provider || null,
    model: result.model || null
  });
  const menuItems = isCourseQuestion(userQuestion) ? getCourseMenuItems(retrievedChunks) : [];
  return {
    usedFallback: false,
    answer: result.reply,
    modelUsed: `${result.provider}:${result.model}`,
    ...(menuItems.length > 0
      ? { replyMarkup: { inline_keyboard: menuItems.map((item) => [{ text: item.title, callback_data: item.id }]) } }
      : {})
  };
}

async function renderCommandResponse(template, senderName, botChannelId = null, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const cfg = await getBotAiConfig(botChannelId, wsId);
  const brandName = (await getSetting('BRAND_NAME', wsId)) || cfg.botName || 'SocialManager';
  const botKey = botChannelId ? String(botChannelId) : '';
  const activeCmds = botKey
    ? await query(
        "SELECT command, description FROM telegram_commands WHERE workspace_id = $1 AND is_active = 1 AND (COALESCE(bot_channel_id, '') = '' OR bot_channel_id = $2) ORDER BY sort_order ASC, id ASC",
        [wsId, botKey]
      )
    : await query(
        "SELECT command, description FROM telegram_commands WHERE workspace_id = $1 AND is_active = 1 AND COALESCE(bot_channel_id, '') = '' ORDER BY sort_order ASC, id ASC",
        [wsId]
      );
  const cmdList = activeCmds.map((c) => `/${c.command} — ${c.description}`).join('\n');

  return String(template || '')
    .replace(/\{brand_name\}/gi, brandName)
    .replace(/\{user_name\}/gi, senderName || 'there')
    .replace(/\{commands_list\}/gi, cmdList || '/help — Show help');
}

function getTelegramInlineRows(markupInput) {
  const markup = buildTelegramReplyMarkup(markupInput);
  if (markup?.inline_keyboard) return markup.inline_keyboard;
  if (markup?.keyboard) {
    return markup.keyboard.map((row) =>
      row.map((button) => ({ text: button.text, callback_data: button.text }))
    );
  }
  return [];
}

function buildTelegramMainMenuMarkup(...markupInputs) {
  const rows = [];
  const seen = new Set();
  for (const input of markupInputs) {
    for (const row of getTelegramInlineRows(input)) {
      const cleanRow = row.filter((button) => {
        const key = button.callback_data || button.url || button.text;
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      if (cleanRow.length > 0) rows.push(cleanRow);
    }
  }

  if (!seen.has('menu:courses')) {
    rows.push([{ text: 'Browse courses', callback_data: 'menu:courses' }]);
  }
  if (!seen.has('cmd_human')) {
    rows.push([{ text: 'Talk to a human', callback_data: 'cmd_human' }]);
  }
  return { inline_keyboard: rows };
}

function addTelegramConversationNavigation(markupInput) {
  const rows = getTelegramInlineRows(markupInput);
  rows.push([
    { text: 'Back to Main Menu', callback_data: 'menu:main' },
    { text: 'Talk to a Human', callback_data: 'cmd_human' }
  ]);
  return { inline_keyboard: rows };
}

async function getTelegramMainMenuMarkup(botChannelId, workspaceId, configuredMarkup = null) {
  let knowledgeMarkup = null;
  try {
    const result = await retrieveMessagingKnowledge({
      query: 'What courses and course topics are available?',
      integration: 'telegram',
      workspaceId,
      channelId: botChannelId || null
    });
    const items = getCourseMenuItems(result.chunks || []);
    knowledgeMarkup = {
      inline_keyboard: items.map((item) => [{ text: item.title, callback_data: item.id }])
    };
  } catch (err) {
    logger.warn('telegram_menu_knowledge_retrieval_failed', {
      workspaceId,
      botChannelId: botChannelId || null,
      error: err.message
    });
  }

  return buildTelegramMainMenuMarkup(configuredMarkup, knowledgeMarkup);
}

function mapTelegramCallbackText(data) {
  if (data === 'course_topic:counsellor') return '/human';
  const selectedTopic = getCourseTopicQuery(data);
  if (selectedTopic) return selectedTopic;
  if (data === 'menu:main' || data === 'cmd_start') return '/start';
  if (data === 'menu:courses' || data === 'menu:topics') return 'What courses do you offer?';
  if (data === 'cmd_human') return '/human';
  if (data === 'cmd_help') return '/help';
  if (data.startsWith('cmd_')) return `/${data.slice(4)}`;
  return data;
}

async function acknowledgeTelegramCallback(token, callbackQuery, updateId = null) {
  if (!token || !callbackQuery?.id) return;
  try {
    const response = await fetch(`${TG_API_BASE}/bot${token}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callback_query_id: callbackQuery.id })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) {
      logger.warn('telegram_callback_ack_failed', {
        updateId: updateId || null,
        error: data.description || `Telegram API returned HTTP ${response.status}`
      });
    }
  } catch (err) {
    logger.warn('telegram_callback_ack_failed', {
      updateId: updateId || null,
      error: err.message
    });
  }
}

async function handleIncomingTelegramMessage({ chatId, botChannelId = '', username, firstName, lastName, telegramUserId = null, text, messageId, source = 'bot_direct', workspaceId = null }) {
  if (!chatId || !text) {
    logger.info('telegram_inbound_ignored', { reason: 'missing_chat_or_text', botChannelId: botChannelId || null });
    return null;
  }

  const botKey = botChannelId ? String(botChannelId) : '';
  const wsId = getCurrentWorkspaceId(workspaceId);
  const botRow = (await resolveBotChannelRow({ botChannelId: botKey || null, workspaceId: wsId })).bot;
  if (botKey && !botRow) {
    logger.warn('telegram_inbound_ignored', { reason: 'bot_not_found_in_workspace', botChannelId: botKey, workspaceId: wsId });
    return { status: 'bot_not_found' };
  }
  const effectiveBotKey = botKey || (botRow ? String(botRow.id) : '');
  const participantId = telegramUserId ? String(telegramUserId) : null;
  const legacyToken = !effectiveBotKey && !botRow ? (await getSetting('TELEGRAM_BOT_TOKEN', wsId) || '').trim() : '';
  if (!effectiveBotKey && !botRow && !legacyToken) {
    logger.warn('telegram_inbound_ignored', { reason: 'bot_not_found', workspaceId: wsId });
    return { status: 'bot_not_found' };
  }
  const botToken = botRow?.access_token || legacyToken || null;
  const cfg = await getBotAiConfig(effectiveBotKey, wsId);

  const rawMsgId = messageId
    ? `${effectiveBotKey || 'tg'}_${String(chatId)}_${String(messageId)}`
    : `tg_in_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const fullName = [firstName, lastName].filter(Boolean).join(' ') || (username ? `@${username}` : `User ${String(chatId).slice(-4)}`);

  let lead = await queryOne(
    `SELECT * FROM telegram_leads
     WHERE workspace_id = $1 AND chat_id = $2 AND COALESCE(bot_channel_id, '') = $3
       AND telegram_user_id IS NOT DISTINCT FROM $4`,
    [wsId, String(chatId), effectiveBotKey, participantId]
  );
  let isNewLead = false;
  if (!lead) {
    isNewLead = true;
    await execute(
      `INSERT INTO telegram_leads (workspace_id, chat_id, bot_channel_id, telegram_user_id, username, first_name, last_name, source, status, tags, last_interaction_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'new','telegram_lead',NOW())
       ON CONFLICT DO NOTHING`,
      [wsId, String(chatId), effectiveBotKey, participantId, username || null, firstName || null, lastName || null, source]
    );
    lead = await queryOne(
      `SELECT * FROM telegram_leads
       WHERE workspace_id = $1 AND chat_id = $2 AND COALESCE(bot_channel_id, '') = $3
         AND telegram_user_id IS NOT DISTINCT FROM $4`,
      [wsId, String(chatId), effectiveBotKey, participantId]
    );
  } else {
    await execute(
      `UPDATE telegram_leads
       SET username = COALESCE($1, username),
           first_name = COALESCE($2, first_name),
           last_name = COALESCE($3, last_name),
           last_interaction_at = NOW(),
           updated_at = NOW()
       WHERE id = $4`,
      [username || null, firstName || null, lastName || null, lead.id]
    );
  }

  const insertMsg = await execute(
    `INSERT INTO telegram_messages (id, workspace_id, chat_id, bot_channel_id, telegram_user_id, direction, sender_name, message_text, status)
     VALUES ($1,$2,$3,$4,$5,'inbound',$6,$7,'received')
     ON CONFLICT (id) DO NOTHING`,
    [rawMsgId, wsId, String(chatId), effectiveBotKey, participantId, fullName, text]
  );

  if (insertMsg.rowCount === 0) {
    logger.info('telegram_inbound_ignored', {
      reason: 'duplicate_message',
      botChannelId: effectiveBotKey,
      chatId: String(chatId),
      messageId: String(messageId || '')
    });
    return { status: 'duplicate_ignored', leadId: lead.id };
  }

  await logActivity('telegram', 'telegram_message', 'success', `[${cfg.botName}] Received Telegram from ${fullName}: "${text.slice(0, 50)}"`, wsId);

  if (isNewLead) {
    try {
      const { triggerNotificationEvent } = require('./notificationsEngine');
      triggerNotificationEvent(
        'new_lead',
        {
          name: fullName,
          source: `Telegram (${cfg.botName})`,
          contact: username ? `@${username}` : String(chatId),
          timestamp: new Date().toISOString()
        },
        wsId
      ).catch(() => {});
    } catch {}
  }

  const trimmed = String(text).trim();

  if (trimmed.startsWith('/')) {
    const cmdToken = trimmed.split(/\s+/)[0].split('@')[0].slice(1).toLowerCase();
    const cmdRow = await queryOne(
      `SELECT * FROM telegram_commands
       WHERE workspace_id = $1 AND LOWER(command) = $2 AND is_active = 1 AND (bot_channel_id = $3 OR COALESCE(bot_channel_id, '') = '')
       ORDER BY CASE WHEN bot_channel_id = $3 THEN 0 ELSE 1 END
       LIMIT 1`,
      [wsId, cmdToken, effectiveBotKey]
    );

    if (cmdToken === 'start') {
      await execute('UPDATE telegram_leads SET bot_paused = 0 WHERE id = $1', [lead.id]);
      const welcomeText = await renderCommandResponse(
        cfg.welcomeMessage || cmdRow?.response_text || 'Hi there! Welcome to our Telegram assistant.',
        fullName,
        effectiveBotKey,
        wsId
      );
      const responseText = `${welcomeText}\n\nChoose an option below or type any question.`;
      const configuredMarkup = cmdRow ? parseJsonField(cmdRow.reply_markup_json, null) : null;
      const replyMarkup = await getTelegramMainMenuMarkup(effectiveBotKey, wsId, configuredMarkup);
      await sendTelegramMessage(chatId, responseText, botToken, {
        botChannelId: effectiveBotKey,
        telegramUserId: participantId,
        replyMarkup,
        senderName: cfg.botName,
        simulate: source === 'simulator',
        workspaceId: wsId
      });
      await logAutomationExecution({
        workspace_id: wsId,
        rule_name: `${cfg.botName} /start`,
        platform: 'telegram',
        trigger_type: 'telegram_command',
        input_content: trimmed,
        author_name: fullName,
        output_content: responseText,
        action_taken: 'start_menu',
        status: 'success'
      });
      return { type: 'start_menu', command: 'start', reply: responseText, leadId: lead.id };
    }

    if (cmdToken === 'human') {
      const escalationReply = await getHumanEscalationMessage(fullName, effectiveBotKey, wsId);
      await execute("UPDATE telegram_leads SET status = 'escalated', bot_paused = 1, updated_at = NOW() WHERE id = $1", [lead.id]);
      await sendTelegramMessage(chatId, escalationReply, botToken, {
        botChannelId: effectiveBotKey,
        telegramUserId: participantId,
        senderName: `${cfg.botName} (Handoff)`,
        simulate: source === 'simulator',
        workspaceId: wsId
      });
      await execute('UPDATE telegram_messages SET is_escalated = 1 WHERE id = $1', [rawMsgId]);
      await logActivity('telegram', 'telegram_escalation', 'success', `[${cfg.botName}] Escalated Telegram chat ${chatId} (${fullName}) to human contact`, wsId);
      await createNotification(
        `Telegram Human Handoff (${cfg.botName}): ${fullName}`,
        `User requested a human in Telegram chat ${chatId}.`,
        'telegram',
        'warning',
        'telegram',
        String(chatId),
        null,
        wsId
      );
      return { type: 'escalated', reply: escalationReply, leadId: lead.id, leadStatus: 'escalated' };
    }

    if (cmdRow) {
      const responseText = await renderCommandResponse(cmdRow.response_text, fullName, effectiveBotKey, wsId);
      const parsedMarkup = parseJsonField(cmdRow.reply_markup_json, null);
      await sendTelegramMessage(chatId, responseText, botToken, {
        botChannelId: effectiveBotKey,
        telegramUserId: participantId,
        replyMarkup: parsedMarkup,
        senderName: cfg.botName,
        simulate: source === 'simulator',
        workspaceId: wsId
      });
      await logAutomationExecution({
        workspace_id: wsId,
        rule_name: `${cfg.botName} /${cmdRow.command}`,
        platform: 'telegram',
        trigger_type: 'telegram_command',
        input_content: trimmed,
        author_name: fullName,
        output_content: responseText,
        action_taken: 'command_reply',
        status: 'success'
      });
      return { type: 'command', command: cmdRow.command, reply: responseText, leadId: lead.id };
    }
  }

  if (!cfg.autoReplyEnabled || lead.bot_paused === 1) {
    logger.info('telegram_inbound_ignored', {
      reason: lead.bot_paused === 1 ? 'bot_paused' : 'auto_reply_disabled',
      botChannelId: effectiveBotKey,
      chatId: String(chatId),
      workspaceId: wsId
    });
    return { status: lead.bot_paused === 1 ? 'bot_paused_human_handoff' : 'received_no_autoreply', leadId: lead.id };
  }

  if (await isHumanEscalationRequested(text, effectiveBotKey, wsId)) {
    const escalationReply = await getHumanEscalationMessage(fullName, effectiveBotKey, wsId);
    await execute("UPDATE telegram_leads SET status = 'escalated', bot_paused = 1, updated_at = NOW() WHERE id = $1", [lead.id]);
    await sendTelegramMessage(chatId, escalationReply, botToken, {
      botChannelId: effectiveBotKey,
      telegramUserId: participantId,
      senderName: `${cfg.botName} (Handoff)`,
      simulate: source === 'simulator',
      workspaceId: wsId
    });
    await execute('UPDATE telegram_messages SET is_escalated = 1, escalated_reason = $1 WHERE id = $2', ['Human keyword detected', rawMsgId]);
    await logActivity('telegram', 'telegram_escalation', 'success', `[${cfg.botName}] Escalated Telegram chat ${chatId} (${fullName}) to human contact`, wsId);
    await createNotification(
      `Telegram Human Handoff (${cfg.botName}): ${fullName}`,
      `User asked: "${text.slice(0, 80)}"`,
      'telegram',
      'warning',
      'telegram',
      String(chatId),
      null,
      wsId
    );
    return { type: 'escalated', reply: escalationReply, leadId: lead.id, leadStatus: 'escalated' };
  }

  const aiResult = await answerTelegramWithAi(text, fullName, chatId, effectiveBotKey, wsId, participantId);

  await sendTelegramMessage(chatId, aiResult.answer, botToken, {
    botChannelId: effectiveBotKey,
    telegramUserId: participantId,
    replyMarkup: addTelegramConversationNavigation(aiResult.replyMarkup || null),
    aiGenerated: !aiResult.usedFallback,
    modelUsed: aiResult.modelUsed,
    senderName: `${cfg.botName} (AI)`,
    simulate: source === 'simulator',
    workspaceId: wsId
  });

  if (aiResult.usedFallback) {
    await execute(
      "UPDATE telegram_leads SET status = 'escalated', bot_paused = 1, updated_at = NOW() WHERE id = $1",
      [lead.id]
    );
    await execute('UPDATE telegram_messages SET is_escalated = 1, escalated_reason = $1 WHERE id = $2', ['AI fallback response sent', rawMsgId]);
    await logActivity('telegram', 'telegram_escalation', 'warning', `[${cfg.botName}] Escalated Telegram chat ${chatId} (${fullName}) after a safe AI fallback`, wsId);
    await createNotification(
      `Telegram Human Handoff (${cfg.botName}): ${fullName}`,
      `The bot could not confidently answer: "${text.slice(0, 80)}"`,
      'telegram',
      'warning',
      'telegram',
      String(chatId),
      null,
      wsId
    );
  } else {
    await execute("UPDATE telegram_leads SET status = 'contacted', updated_at = NOW() WHERE id = $1 AND status = 'new'", [lead.id]);
  }

  await logAutomationExecution({
    workspace_id: wsId,
    rule_name: `${cfg.botName} AI Auto-Reply`,
    platform: 'telegram',
    trigger_type: 'telegram_dm',
    input_content: text,
    author_name: fullName,
    output_content: aiResult.answer,
    action_taken: aiResult.usedFallback ? 'fallback_handoff' : 'ai_reply',
    status: aiResult.usedFallback ? 'fallback' : 'success'
  });

  return {
    type: aiResult.usedFallback ? 'human_handoff' : 'ai_answered',
    reply: aiResult.answer,
    modelUsed: aiResult.modelUsed,
    leadId: lead.id,
    ...(aiResult.usedFallback ? { leadStatus: 'escalated' } : {})
  };
}

async function processTelegramUpdate(update, botChannelId = '', customToken = null, botUsernameOverride = null, workspaceId = null) {
  if (!update || typeof update !== 'object') return;
  const resolved = !customToken && botChannelId
    ? await resolveBotChannelRow({ botChannelId, workspaceId })
    : { bot: null };
  const wsId = getCurrentWorkspaceId(workspaceId || resolved.bot?.workspace_id);
  const token = (customToken || resolved.bot?.access_token || (await getSetting('TELEGRAM_BOT_TOKEN', wsId)) || '').trim();
  const botUsername = botUsernameOverride || resolved.bot?.username?.replace(/^@/, '') || (await getSetting('TELEGRAM_BOT_USERNAME', wsId));

  if (update.callback_query) {
    const cq = update.callback_query;
    await acknowledgeTelegramCallback(token, cq, update.update_id);
    const callbackChatType = cq.message?.chat?.type;
    if (callbackChatType && !['private', 'group', 'supergroup'].includes(callbackChatType)) {
      logger.info('telegram_update_ignored', {
        reason: 'unsupported_callback_chat_type',
        botChannelId: botChannelId || null,
        chatType: callbackChatType,
        updateId: update.update_id || null
      });
      return { status: 'ignored_callback_chat_type' };
    }
    if (cq.from?.is_bot) {
      logger.info('telegram_update_ignored', { reason: 'callback_from_bot', botChannelId: botChannelId || null });
      return { status: 'ignored_bot_callback' };
    }
    const chatId = cq.message?.chat?.id;
    const dataStr = String(cq.data || '').trim();
    if (chatId && dataStr) {
      const result = await handleIncomingTelegramMessage({
        chatId,
        botChannelId,
        telegramUserId: callbackChatType === 'private' ? null : cq.from?.id,
        username: cq.from?.username,
        firstName: cq.from?.first_name,
        lastName: cq.from?.last_name,
        text: mapTelegramCallbackText(dataStr),
        messageId: `cb_${update.update_id || cq.id}_${cq.id}`,
        source: 'inline_button',
        workspaceId: wsId
      });
      return { status: result?.status === 'duplicate_ignored' ? 'duplicate_ignored' : 'processed_callback' };
    }
    logger.info('telegram_update_ignored', {
      reason: 'callback_missing_chat_or_data',
      botChannelId: botChannelId || null,
      updateId: update.update_id || null
    });
    return { status: 'ignored_callback' };
  }

  if (update.channel_post) {
    logger.info('telegram_update_ignored', {
      reason: 'channel_broadcast',
      botChannelId: botChannelId || null,
      updateId: update.update_id || null
    });
    return { status: 'ignored_channel_broadcast' };
  }

  const msg = update.message;
  if (msg && (msg.text || msg.caption)) {
    const from = msg.from || {};
    if (from.is_bot) {
      logger.info('telegram_update_ignored', {
        reason: 'message_from_bot',
        botChannelId: botChannelId || null,
        updateId: update.update_id || null
      });
      return { status: 'ignored_bot_message' };
    }
    const chatType = msg.chat?.type;
    if (!['private', 'group', 'supergroup'].includes(chatType)) {
      logger.info('telegram_update_ignored', {
        reason: 'unsupported_chat_type',
        botChannelId: botChannelId || null,
        chatType: chatType || null,
        updateId: update.update_id || null
      });
      return { status: 'ignored_chat_type' };
    }

    await handleIncomingTelegramMessage({
      chatId: msg.chat?.id,
      botChannelId,
      telegramUserId: chatType === 'private' ? null : from.id,
      username: from.username || msg.chat?.username,
      firstName: from.first_name || msg.chat?.title,
      lastName: from.last_name,
      text: msg.text || msg.caption,
      messageId: `u${update.update_id || 'na'}_m${msg.message_id}`,
      source: chatType === 'group' || chatType === 'supergroup' ? 'group' : 'bot_direct',
      workspaceId: wsId
    });
    return { status: 'processed' };
  }
  logger.info('telegram_update_ignored', {
    reason: 'unsupported_update_type',
    botChannelId: botChannelId || null,
    updateId: update.update_id || null
  });
  return { status: 'ignored_update_type' };
}

async function dispatchScheduledTelegramMessageById(id, { force = false, workspaceId = null } = {}) {
  const claimSql = force
    ? "UPDATE telegram_scheduled_messages SET status = 'processing', updated_at = NOW() WHERE id = $1 AND status != 'processing'"
    : "UPDATE telegram_scheduled_messages SET status = 'processing', updated_at = NOW() WHERE id = $1 AND status = 'pending'";

  const claim = await execute(claimSql, [id]);
  if (claim.rowCount === 0) {
    return { skipped: true, reason: 'Already processing or processed' };
  }

  const job = workspaceId
    ? await queryOne('SELECT * FROM telegram_scheduled_messages WHERE id = $1 AND workspace_id = $2', [id, workspaceId])
    : await queryOne('SELECT * FROM telegram_scheduled_messages WHERE id = $1', [id]);
  if (!job) return { skipped: true, reason: 'Job not found' };
  const wsId = job.workspace_id;

  try {
    const replyMarkup = parseJsonField(job.reply_markup_json, null);
    const pollConfig = parseJsonField(job.poll_config_json, null);

    let sendRes;
    if ((job.message_type === 'poll' || job.message_type === 'quiz') && pollConfig) {
      sendRes = await sendTelegramPoll({
        chatId: job.chat_id,
        botChannelId: job.bot_channel_id || null,
        destinationId: job.destination_id || null,
        question: pollConfig.question || job.title || job.content,
        options: pollConfig.options || [],
        type: job.message_type === 'quiz' ? 'quiz' : pollConfig.type || 'regular',
        isAnonymous: pollConfig.isAnonymous !== false,
        allowsMultipleAnswers: Boolean(pollConfig.allowsMultipleAnswers),
        correctOptionId: pollConfig.correctOptionId,
        explanation: pollConfig.explanation || '',
        openPeriod: pollConfig.openPeriod,
        closeDate: pollConfig.closeDate,
        allowAddingOptions: Boolean(pollConfig.allowAddingOptions),
        shuffleOptions: Boolean(pollConfig.shuffleOptions),
        hideResultsUntilClose: Boolean(pollConfig.hideResultsUntilClose),
        introMediaUrl: job.media_url || pollConfig.introMediaUrl || '',
        introCaption: job.content || '',
        replyMarkup,
        workspaceId: wsId
      });
    } else {
      sendRes = await sendRichTelegramMessage({
        chatId: job.chat_id,
        botChannelId: job.bot_channel_id || null,
        destinationId: job.destination_id || null,
        messageType: job.message_type || 'text',
        title: job.title || '',
        content: job.content || '',
        mediaUrl: job.media_url || '',
        linkUrl: job.link_url || '',
        disableLinkPreview: Boolean(job.disable_link_preview),
        replyMarkup,
        senderName: 'Scheduled Telegram',
        workspaceId: wsId
      });
    }

    await execute(
      `UPDATE telegram_scheduled_messages
       SET status = 'sent', sent_at = NOW(), last_error = NULL, telegram_message_id = $1, updated_at = NOW()
       WHERE id = $2`,
      [sendRes.messageId, id]
    );

    if (job.repeat_interval === 'daily' || job.repeat_interval === 'weekly') {
      const intervalStr = job.repeat_interval === 'daily' ? '1 day' : '7 days';
      await execute(
        `INSERT INTO telegram_scheduled_messages (
           workspace_id, bot_channel_id, destination_id, title, chat_id, message_type, content, media_url, link_url,
           disable_link_preview, reply_markup_json, poll_config_json, scheduled_at, repeat_interval, status
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13::timestamptz + ($14)::interval,$15,'pending')`,
        [
          wsId,
          job.bot_channel_id || null,
          job.destination_id || null,
          job.title,
          job.chat_id,
          job.message_type,
          job.content,
          job.media_url,
          job.link_url,
          job.disable_link_preview,
          job.reply_markup_json ? JSON.stringify(replyMarkup) : null,
          job.poll_config_json ? JSON.stringify(pollConfig) : null,
          job.scheduled_at,
          intervalStr,
          job.repeat_interval
        ]
      );
    }

    await logActivity('telegram', 'scheduled_message_sent', 'success', `Sent scheduled Telegram ${job.message_type} to ${job.chat_id}`, wsId);
    return { success: true, messageId: sendRes.messageId };
  } catch (err) {
    await execute(
      `UPDATE telegram_scheduled_messages
       SET status = 'failed', last_error = $1, retry_count = COALESCE(retry_count, 0) + 1, updated_at = NOW()
       WHERE id = $2`,
      [err.message, id]
    );
    await logActivity('telegram', 'scheduled_message_failed', 'failed', `Scheduled Telegram #${id} failed: ${err.message}`, wsId);
    throw err;
  }
}

async function processScheduledTelegramMessages() {
  const dueRows = await query(`
    SELECT id, workspace_id FROM telegram_scheduled_messages
    WHERE status = 'pending' AND scheduled_at <= NOW()
    ORDER BY scheduled_at ASC
    LIMIT 20
  `);

  for (const row of dueRows) {
    try {
      await dispatchScheduledTelegramMessageById(row.id, { force: false, workspaceId: row.workspace_id });
    } catch {}
  }
}

function startBotPolling(botRow) {
  if (!botRow || !botRow.access_token) return;
  const botKey = String(botRow.id);
  if (activePollers.has(botKey)) return;

  const controller = new AbortController();
  const state = { controller, active: true };
  activePollers.set(botKey, state);

  const meta = parseJsonField(botRow.metadata, {});
  const botUsername = botRow.username ? botRow.username.replace(/^@/, '') : meta.botUsername || null;
  const wsId = getCurrentWorkspaceId(botRow.workspace_id);

  console.log(`[Telegram Poller] Starting independent poller for ${botRow.display_name || botKey}...`);

  (async () => {
    let offset = Number(meta.lastUpdateId || 0) || (botKey === 'legacy' ? Number((await getSetting('TELEGRAM_LAST_UPDATE_ID', wsId)) || '0') || 0 : 0);
    while (state.active) {
      try {
        let token = botRow.access_token;
        if (botKey !== 'legacy') {
          const fresh = decryptChannelRow(
            await queryOne(
              "SELECT access_token, status, workspace_id FROM channels WHERE id = $1 AND platform = 'telegram' AND workspace_id = $2",
              [botKey, wsId]
            )
          );
          if (!fresh || fresh.status !== 'active' || !fresh.access_token) break;
          token = fresh.access_token;
        } else {
          token = await getSetting('TELEGRAM_BOT_TOKEN', wsId);
          if (!token) break;
        }

        const url = `${TG_API_BASE}/bot${token}/getUpdates?offset=${offset + 1}&timeout=10&allowed_updates=["message","channel_post","callback_query"]`;
        const res = await fetch(url, { signal: controller.signal });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          logger.warn('telegram_poll_request_failed', {
            botChannelId: botKey === 'legacy' ? null : botKey,
            workspaceId: wsId,
            statusCode: res.status,
            error: data.description || `Telegram getUpdates returned HTTP ${res.status}`
          });
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }

        if (Array.isArray(data.result)) {
          for (const update of data.result) {
            try {
              await processTelegramUpdate(update, botKey === 'legacy' ? '' : botKey, token, botUsername, wsId);
            } catch (err) {
              logger.error('telegram_update_processing_failed', {
                botChannelId: botKey === 'legacy' ? null : botKey,
                workspaceId: wsId,
                updateId: update.update_id || null,
                error: err.message
              });
              break;
            }

            if (update.update_id > offset) {
              offset = update.update_id;
              if (botKey === 'legacy') {
                await setSetting('TELEGRAM_LAST_UPDATE_ID', String(offset), wsId);
              } else {
                const row = await queryOne('SELECT metadata FROM channels WHERE id = $1 AND workspace_id = $2', [botKey, wsId]);
                const curMeta = parseJsonField(row?.metadata, {});
                curMeta.lastUpdateId = offset;
                await execute('UPDATE channels SET metadata = $1 WHERE id = $2 AND workspace_id = $3', [JSON.stringify(curMeta), botKey, wsId]);
              }
            }
          }
        }
      } catch (err) {
        if (err.name === 'AbortError') break;
        logger.warn('telegram_poll_failed', {
          botChannelId: botKey === 'legacy' ? null : botKey,
          workspaceId: wsId,
          error: err.message
        });
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    state.active = false;
    activePollers.delete(botKey);
    console.log(`[Telegram Poller] Stopped poller for ${botKey}.`);
  })();
}

function stopBotPolling(botChannelId) {
  const botKey = String(botChannelId);
  const entry = activePollers.get(botKey);
  if (entry) {
    entry.active = false;
    entry.controller.abort();
    activePollers.delete(botKey);
  }
}

async function startTelegramPolling() {
  const tgBots = (await query("SELECT * FROM channels WHERE platform = 'telegram' AND status = 'active'")).map(decryptChannelRow);
  if (tgBots.length > 0) {
    for (const bot of tgBots) {
      startBotPolling(bot);
    }
    return;
  }

  const legacyToken = await getSetting('TELEGRAM_BOT_TOKEN');
  if (legacyToken) {
    startBotPolling({ id: 'legacy', display_name: 'Legacy Bot', access_token: legacyToken });
  }
}

function stopTelegramPolling() {
  for (const key of Array.from(activePollers.keys())) {
    stopBotPolling(key);
  }
}

module.exports = {
  verifyTelegramBot,
  verifyTelegramChannel,
  resolveBotChannelRow,
  resolveUploadPath,
  getBotAiConfig,
  buildTelegramReplyMarkup,
  sendTelegramMessage,
  sendRichTelegramMessage,
  sendTelegramPoll,
  publishToTelegram,
  syncTelegramBotCommands,
  isHumanEscalationRequested,
  getHumanEscalationMessage,
  answerTelegramWithAi,
  handleIncomingTelegramMessage,
  processTelegramUpdate,
  dispatchScheduledTelegramMessageById,
  processScheduledTelegramMessages,
  startBotPolling,
  stopBotPolling,
  startTelegramPolling,
  stopTelegramPolling
};
