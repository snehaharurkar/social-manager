const fs = require('fs');
const path = require('path');
const { db, getSetting, setSetting, logActivity, logAutomationExecution, createNotification, decryptChannelRow } = require('../db');
const { ensureExtendedSchema } = require('./schemaUpgrades');
const { generateTelegramChatReply } = require('./ai');

ensureExtendedSchema();

const TG_API_BASE = 'https://api.telegram.org';

// Active per-bot polling registry: Map<botChannelId, { controller: AbortController, active: boolean }>
const activePollers = new Map();

function resolveBotChannelRow({ botChannelId = null, destinationId = null } = {}) {
  if (destinationId) {
    const cleanDestId = String(destinationId).replace(/^tg_dest_/, '');
    const dest = db.prepare('SELECT * FROM telegram_destinations WHERE id = ?').get(Number(cleanDestId));
    if (dest && dest.bot_channel_id) {
      const bot = decryptChannelRow(db.prepare("SELECT * FROM channels WHERE id = ? AND platform = 'telegram'").get(dest.bot_channel_id));
      if (bot) return { bot, dest };
    }
    if (dest) return { bot: null, dest };
  }

  if (botChannelId) {
    const bot = decryptChannelRow(db.prepare("SELECT * FROM channels WHERE id = ? AND platform = 'telegram'").get(String(botChannelId)));
    if (bot) return { bot, dest: null };
  }

  const fallbackBot = decryptChannelRow(db.prepare("SELECT * FROM channels WHERE platform = 'telegram' AND status = 'active' ORDER BY created_at ASC LIMIT 1").get());
  return { bot: fallbackBot || null, dest: null };
}

function getBotAiConfig(botChannelId = null) {
  let meta = {};
  let ai = {};
  let botDisplayName = 'Bot Assistant';

  if (botChannelId) {
    const bot = db.prepare("SELECT display_name, username, metadata FROM channels WHERE id = ? AND platform = 'telegram'").get(String(botChannelId));
    if (bot) {
      botDisplayName = bot.display_name || bot.username || botDisplayName;
      try { meta = JSON.parse(bot.metadata || '{}'); } catch {}
      ai = meta.aiConfig || {};
    }
  }

  return {
    botName: botDisplayName,
    autoReplyEnabled: ai.autoReplyEnabled !== undefined
      ? Boolean(ai.autoReplyEnabled)
      : (meta.autoReplyEnabled !== undefined ? Boolean(meta.autoReplyEnabled) : getSetting('TELEGRAM_AUTO_REPLY_ENABLED') !== '0'),
    provider: ai.provider || getSetting('TELEGRAM_AI_PROVIDER') || 'auto',
    model: ai.model !== undefined ? ai.model : (getSetting('TELEGRAM_AI_MODEL') || ''),
    personality: ai.personality || getSetting('TELEGRAM_BOT_PERSONALITY') || 'Helpful, concise, knowledgeable brand assistant.',
    style: ai.style || getSetting('TELEGRAM_BOT_STYLE') || 'conversational',
    welcomeMessage: ai.welcomeMessage || getSetting('TELEGRAM_BOT_WELCOME') || 'Hi there! Welcome to our Telegram assistant.',
    fallbackMessage: ai.fallbackMessage || getSetting('TELEGRAM_BOT_FALLBACK') || 'I do not have that specific detail yet, let me connect you with a human team member.',
    knowledgeBase: ai.knowledgeBase !== undefined ? ai.knowledgeBase : (getSetting('TELEGRAM_KNOWLEDGE_BASE') || getSetting('WHATSAPP_KNOWLEDGE_BASE') || ''),
    handoffKeywords: ai.handoffKeywords !== undefined ? ai.handoffKeywords : (getSetting('TELEGRAM_HUMAN_HANDOFF_KEYWORDS') || ''),
    handoffMessage: ai.handoffMessage !== undefined ? ai.handoffMessage : (getSetting('TELEGRAM_HUMAN_HANDOFF_MESSAGE') || '')
  };
}

// Verify a Telegram Bot Token via getMe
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

// Verify a Telegram Channel or Group using getChat and getChatMember (Zero getUpdates conflict)
async function verifyTelegramChannel(channelId, customToken = null) {
  if (!channelId || !String(channelId).trim()) {
    throw new Error('Telegram Channel ID is required.');
  }

  const token = (customToken || getSetting('TELEGRAM_BOT_TOKEN') || '').trim();
  if (!token) {
    throw new Error('Telegram Bot Token is not configured. Please connect your bot first.');
  }

  let formattedChatId = String(channelId).trim();

  // Normalize user input formats safely:
  // 1. Link format: https://t.me/c/2456789012/10 or t.me/c/2456789012
  const linkMatch = formattedChatId.match(/\/c\/(\d+)/);
  if (linkMatch) {
    formattedChatId = `-100${linkMatch[1]}`;
  } else if (formattedChatId.includes('web.telegram.org')) {
    // 2. Web Telegram URL: https://web.telegram.org/a/#-1002456789012
    const webDashMatch = formattedChatId.match(/-100\d+/);
    if (webDashMatch) {
      formattedChatId = webDashMatch[0];
    } else {
      const numMatch = formattedChatId.match(/\d{9,}/);
      if (numMatch) formattedChatId = `-100${numMatch[0]}`;
    }
  } else if (/^\d{9,}$/.test(formattedChatId)) {
    // 3. Positive 9+ digit integer without -100 prefix for private channel
    formattedChatId = `-100${formattedChatId}`;
  }

  // 1. Call getMe to get the bot's user ID for permission verification
  const meRes = await fetch(`${TG_API_BASE}/bot${token}/getMe`);
  const meData = await meRes.json().catch(() => ({}));
  if (!meRes.ok || !meData.ok) {
    throw new Error(meData.description || 'Invalid Telegram Bot Token. Failed to verify bot identity.');
  }
  const botId = meData.result.id;
  const botUsername = meData.result.username;

  // 2. Call getChat to retrieve chat info (channel title, type, username)
  const chatRes = await fetch(`${TG_API_BASE}/bot${token}/getChat?chat_id=${encodeURIComponent(formattedChatId)}`);
  const chatData = await chatRes.json().catch(() => ({}));

  if (!chatRes.ok || !chatData.ok) {
    const desc = chatData.description || 'Failed to access Telegram channel.';
    if (desc.toLowerCase().includes('chat not found')) {
      throw new Error(`Chat not found for "${formattedChatId}". Make sure: 1) The bot @${botUsername} is an Administrator of the channel, 2) For private channels, the ID begins with -100 (e.g. -1001234567890).`);
    }
    if (desc.toLowerCase().includes('bot was kicked') || desc.toLowerCase().includes('bot is not a member')) {
      throw new Error(`Bot @${botUsername} is not an active member of this channel. Please add @${botUsername} to the channel and promote it to Administrator.`);
    }
    throw new Error(desc);
  }

  const chat = chatData.result;

  // 3. Call getChatMember to verify administrator rights and posting permissions
  let isAdministrator = false;
  let canPost = false;
  let memberStatus = 'unknown';

  try {
    const memberRes = await fetch(`${TG_API_BASE}/bot${token}/getChatMember?chat_id=${encodeURIComponent(formattedChatId)}&user_id=${botId}`);
    const memberData = await memberRes.json().catch(() => ({}));
    if (memberRes.ok && memberData.ok) {
      const details = memberData.result;
      memberStatus = details.status; // 'creator', 'administrator', 'member', etc.
      isAdministrator = memberStatus === 'administrator' || memberStatus === 'creator';
      if (memberStatus === 'creator') {
        canPost = true;
      } else if (memberStatus === 'administrator') {
        // Can post messages or stories in channel
        canPost = details.can_post_messages !== false;
      }
    }
  } catch (err) {
    console.warn('[Telegram Verify] getChatMember check failed:', err.message);
  }

  // If chat is a channel, verify administrator and post permissions
  if (chat.type === 'channel') {
    if (!isAdministrator) {
      throw new Error(`Bot @${botUsername} was found in "${chat.title}", but is NOT an Administrator. Please promote the bot to Administrator with "Post Messages" permission.`);
    }
    if (!canPost) {
      throw new Error(`Bot @${botUsername} is an Administrator in "${chat.title}", but lacks "Post Messages" permission. Please enable "Post Messages" in the bot's admin privileges.`);
    }
  }

  return {
    success: true,
    chatId: String(chat.id),
    title: chat.title || 'Untitled Chat',
    type: chat.type, // 'channel', 'supergroup', 'group'
    username: chat.username ? `@${chat.username}` : null,
    description: chat.description || null,
    memberStatus,
    isAdministrator,
    canPost,
    botUsername
  };
}

/**
 * Converts our visual button config (inline / reply / remove) OR raw Telegram reply_markup
 * into official Telegram Bot API ReplyMarkup JSON.
 */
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
      .map(row =>
        (Array.isArray(row) ? row : [])
          .filter(btn => btn && String(btn.text || '').trim())
          .map(btn => ({ text: String(btn.text).trim() }))
      )
      .filter(r => r.length > 0);
    if (cleanRows.length === 0) return undefined;
    return {
      keyboard: cleanRows,
      resize_keyboard: parsed.resize !== false,
      one_time_keyboard: Boolean(parsed.oneTime)
    };
  }

  // Default: inline_keyboard
  const cleanInline = rows
    .map(row =>
      (Array.isArray(row) ? row : [])
        .filter(btn => btn && String(btn.text || '').trim())
        .map(btn => {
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
    .filter(r => r.length > 0);

  return cleanInline.length > 0 ? { inline_keyboard: cleanInline } : undefined;
}

function normalizeTargetChatId(channelOrChatId) {
  let targetChatId = channelOrChatId ? String(channelOrChatId).trim() : '';

  if (!targetChatId || targetChatId.startsWith('tg_') || !/^(-?\d+|@\w+)$/.test(targetChatId)) {
    const fromSetting = (getSetting('TELEGRAM_CHANNEL_ID') || '').trim();
    if (fromSetting && !targetChatId) targetChatId = fromSetting;
    else if (targetChatId.startsWith('tg_') && fromSetting) targetChatId = fromSetting;
  }

  if (!targetChatId) {
    const ch = db.prepare("SELECT platform_id, metadata FROM channels WHERE platform = 'telegram'").get();
    if (ch) {
      if (ch.platform_id && (ch.platform_id.startsWith('-100') || ch.platform_id.startsWith('@'))) {
        targetChatId = ch.platform_id.trim();
      } else if (ch.metadata) {
        try {
          const meta = JSON.parse(ch.metadata);
          if (meta.targetChatId) targetChatId = meta.targetChatId.trim();
        } catch {}
      }
    }
  }

  const linkMatch = targetChatId.match(/\/c\/(\d+)/);
  if (linkMatch) {
    targetChatId = `-100${linkMatch[1]}`;
  } else if (/^\d{9,}$/.test(targetChatId)) {
    // Caution: personal user chat_ids can be 9-10 digits positive; only normalize bare channel links
    if (targetChatId.startsWith('100') && targetChatId.length >= 12) {
      targetChatId = `-${targetChatId}`;
    }
  }

  return targetChatId;
}

// Send a text or rich interactive message via Telegram Bot
async function sendTelegramMessage(chatId, text, customToken = null, options = {}) {
  const resolved = !customToken && (options.botChannelId || options.destinationId)
    ? resolveBotChannelRow({ botChannelId: options.botChannelId, destinationId: options.destinationId })
    : { bot: null };
  const token = (customToken || resolved.bot?.access_token || getSetting('TELEGRAM_BOT_TOKEN') || '').trim();
  const botChanId = options.botChannelId || resolved.bot?.id || '';
  const replyMarkup = buildTelegramReplyMarkup(options.replyMarkup);
  const replyMarkupJson = replyMarkup ? JSON.stringify(replyMarkup) : null;
  const senderLabel = options.senderName || resolved.bot?.display_name || 'Bot Assistant';
  const aiGenerated = options.aiGenerated ? 1 : 0;
  const modelUsed = options.modelUsed || null;
  const isSimulatedTarget = !token || Boolean(options.simulate) || /^(sim_|test_)/i.test(String(chatId));

  if (isSimulatedTarget) {
    console.log(`[Telegram Local/Simulated Message] To Chat ${chatId} | Text: "${String(text).slice(0, 60)}..."`);
    const messageId = `tg_out_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    db.prepare(`
      INSERT INTO telegram_messages (id, chat_id, bot_channel_id, direction, sender_name, message_text, status, is_escalated, message_type, reply_markup_json, ai_generated, model_used)
      VALUES (?, ?, ?, 'outbound', ?, ?, 'simulated', 0, 'text', ?, ?, ?)
    `).run(messageId, String(chatId), botChanId, senderLabel, text, replyMarkupJson, aiGenerated, modelUsed);

    db.prepare(`
      UPDATE telegram_leads 
      SET last_interaction_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP 
      WHERE chat_id = ? AND COALESCE(bot_channel_id, '') = ?
    `).run(String(chatId), botChanId);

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
  db.prepare(`
    INSERT INTO telegram_messages (id, chat_id, bot_channel_id, direction, sender_name, message_text, status, is_escalated, message_type, reply_markup_json, ai_generated, model_used)
    VALUES (?, ?, ?, 'outbound', ?, ?, 'delivered', 0, 'text', ?, ?, ?)
    ON CONFLICT(id) DO NOTHING
  `).run(msgId, String(chatId), botChanId, senderLabel, text, replyMarkupJson, aiGenerated, modelUsed);

  db.prepare(`
    UPDATE telegram_leads 
    SET last_interaction_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP 
    WHERE chat_id = ? AND COALESCE(bot_channel_id, '') = ?
  `).run(String(chatId), botChanId);

  return { success: true, messageId: msgId, result: data.result };
}

// Helper to resolve media file path on disk
function resolveUploadPath(mediaUrl) {
  if (!mediaUrl) return null;
  let clean = String(mediaUrl).trim();
  
  if (path.isAbsolute(clean) && fs.existsSync(clean)) {
    return clean;
  }

  try {
    if (clean.startsWith('http://') || clean.startsWith('https://')) {
      const parsed = new URL(clean);
      clean = parsed.pathname;
    }
  } catch {}

  if (clean.startsWith('/uploads/')) {
    clean = clean.replace('/uploads/', '');
  } else if (clean.startsWith('uploads/')) {
    clean = clean.replace('uploads/', '');
  }

  const uploadsDir = path.join(__dirname, '../../uploads');
  const candidate = path.join(uploadsDir, clean);
  if (fs.existsSync(candidate)) return candidate;

  const serverUploads = path.join(__dirname, '../uploads');
  if (fs.existsSync(path.join(serverUploads, clean))) return path.join(serverUploads, clean);

  const baseCandidate = path.join(uploadsDir, path.basename(clean));
  if (fs.existsSync(baseCandidate)) return baseCandidate;

  return null;
}

function escapeTelegramHtml(text) {
  if (!text) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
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

/**
 * Send rich Telegram payload (text, photo/image, video, document, link previews, inline/reply keyboards)
 */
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
  rawHtml = false
}) {
  const resolved = (!customToken || botChannelId || destinationId)
    ? resolveBotChannelRow({ botChannelId, destinationId })
    : { bot: null, dest: null };
  const token = (customToken || resolved.bot?.access_token || getSetting('TELEGRAM_BOT_TOKEN') || '').trim();
  if (!token) {
    throw new Error('Telegram Bot Token is not configured. Please connect your bot first.');
  }

  const rawChat = chatId || resolved.dest?.chat_id || '';
  const targetChatId = normalizeTargetChatId(rawChat);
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
    bodyText = bodyText.slice(0, 1020) + '...';
  } else if (!hasMedia && bodyText.length > 4096) {
    bodyText = bodyText.slice(0, 4090) + '...';
  }

  const markup = buildTelegramReplyMarkup(replyMarkup);
  let resultData = null;

  if (cleanType === 'photo' || cleanType === 'video' || cleanType === 'document') {
    const endpoint = cleanType === 'photo' ? 'sendPhoto' : cleanType === 'video' ? 'sendVideo' : 'sendDocument';
    const fieldName = cleanType === 'photo' ? 'photo' : cleanType === 'video' ? 'video' : 'document';
    const localPath = resolveUploadPath(mediaUrl);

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
    db.prepare(`
      INSERT INTO telegram_messages (id, chat_id, bot_channel_id, direction, sender_name, message_text, status, is_escalated, message_type, media_url, reply_markup_json)
      VALUES (?, ?, ?, 'outbound', ?, ?, 'delivered', 0, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING
    `).run(msgId, String(targetChatId), effectiveBotId, senderName, content || title || `[${cleanType}]`, cleanType, mediaUrl || null, markup ? JSON.stringify(markup) : null);
  }

  return {
    success: true,
    messageId: msgId,
    chatId: targetChatId,
    result: resultData.result
  };
}

/**
 * Send official Telegram Poll or Quiz via sendPoll
 * Follows Telegram Bot API specs (question 1-300 chars, options InputPollOption[], quiz/regular, duration).
 */
async function sendTelegramPoll({
  chatId,
  botChannelId = null,
  destinationId = null,
  question,
  options = [],
  type = 'regular', // 'regular' | 'quiz'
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
  customToken = null
}) {
  const resolved = (!customToken || botChannelId || destinationId)
    ? resolveBotChannelRow({ botChannelId, destinationId })
    : { bot: null, dest: null };
  const token = (customToken || resolved.bot?.access_token || getSetting('TELEGRAM_BOT_TOKEN') || '').trim();
  if (!token) {
    throw new Error('Telegram Bot Token is not configured.');
  }

  const targetChatId = normalizeTargetChatId(chatId || resolved.dest?.chat_id || '');
  if (!targetChatId) {
    throw new Error('Target Telegram Chat or Channel ID is required.');
  }
  const effectiveBotId = botChannelId || resolved.bot?.id || '';

  const cleanQuestion = String(question || '').trim();
  if (!cleanQuestion || cleanQuestion.length > 300) {
    throw new Error('Poll question must be 1 to 300 characters.');
  }

  const cleanOptions = (Array.isArray(options) ? options : [])
    .map(opt => (typeof opt === 'string' ? { text: opt.trim() } : { text: String(opt?.text || '').trim() }))
    .filter(opt => opt.text.length > 0 && opt.text.length <= 100);

  if (cleanOptions.length < 2 || cleanOptions.length > 12) {
    throw new Error('Telegram polls require between 2 and 12 options (each up to 100 characters).');
  }

  if (type === 'quiz' && (correctOptionId === undefined || correctOptionId === null || Number(correctOptionId) < 0 || Number(correctOptionId) >= cleanOptions.length)) {
    throw new Error('Quizzes require selecting a valid correct answer option.');
  }

  // Optional intro media message prior to poll if the user attached image/video for a media poll experience
  if (introMediaUrl && String(introMediaUrl).trim()) {
    const isVid = /\.(mp4|mov|webm|mkv)$/i.test(String(introMediaUrl));
    await sendRichTelegramMessage({
      chatId: targetChatId,
      messageType: isVid ? 'video' : 'photo',
      content: introCaption || cleanQuestion,
      mediaUrl: introMediaUrl,
      customToken: token,
      recordInMessages: true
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
    // Graceful retry stripping newest optional Bot API flags if the upstream/chat rejects them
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
  db.prepare(`
    INSERT INTO telegram_messages (id, chat_id, bot_channel_id, direction, sender_name, message_text, status, is_escalated, message_type, reply_markup_json)
    VALUES (?, ?, ?, 'outbound', 'Telegram Publisher', ?, 'delivered', 0, ?, ?)
    ON CONFLICT(id) DO NOTHING
  `).run(msgId, String(targetChatId), effectiveBotId, `[${type === 'quiz' ? 'Quiz' : 'Poll'}] ${cleanQuestion}`, type === 'quiz' ? 'quiz' : 'poll', markup ? JSON.stringify(markup) : null);

  return {
    success: true,
    messageId: msgId,
    chatId: targetChatId,
    poll: data.result?.poll || null,
    result: data.result
  };
}

// Publish post (Text, Photo, Video, or Document) to Telegram Channel / Group
async function publishToTelegram(channelOrChatId, { title, content, mediaUrl, mediaType, disableLinkPreview = false, replyMarkup = null }, customToken = null) {
  const token = (customToken || getSetting('TELEGRAM_BOT_TOKEN') || '').trim();
  if (!token) {
    throw new Error('Telegram Bot Token is not configured. Please connect your bot first in Connected Accounts.');
  }

  const targetChatId = normalizeTargetChatId(channelOrChatId);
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
    recordInMessages: false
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

// Check for human escalation intent using per-bot or global configurable keywords
function isHumanEscalationRequested(text, botChannelId = null) {
  if (!text) return false;
  const lower = text.toLowerCase().trim();
  const cfg = getBotAiConfig(botChannelId);
  const rawKeywords = cfg.handoffKeywords || '';
  const configured = rawKeywords
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);

  const defaultKeywords = [
    'human', 'agent', 'support', 'real person', 'talk to someone',
    'call me', 'customer service', 'representative', 'manager', 'complaint', 'refund'
  ];
  const list = configured.length > 0 ? configured : defaultKeywords;
  return list.some(k => lower.includes(k));
}

function getHumanEscalationMessage(senderName, botChannelId = null) {
  const cfg = getBotAiConfig(botChannelId);
  const custom = (cfg.handoffMessage || '').trim();
  const helpName = getSetting('TELEGRAM_HUMAN_HELP_NAME') || 'Support Team';
  const helpPhone = getSetting('TELEGRAM_HUMAN_HELP_PHONE') || '';
  const helpEmail = getSetting('TELEGRAM_HUMAN_HELP_EMAIL') || '';
  const helpHandle = getSetting('TELEGRAM_HUMAN_HELP_HANDLE') || '';

  const contacts = [
    helpName ? `👤 <b>Contact:</b> ${escapeTelegramHtml(helpName)}` : '',
    helpPhone ? `📱 <b>Phone:</b> ${escapeTelegramHtml(helpPhone)}` : '',
    helpEmail ? `✉️ <b>Email:</b> ${escapeTelegramHtml(helpEmail)}` : '',
    helpHandle ? `✈️ <b>Telegram:</b> ${escapeTelegramHtml(helpHandle)}` : ''
  ].filter(Boolean).join('\n');

  const base = custom || `Hello ${escapeTelegramHtml(senderName || 'there')}, I am connecting you with a human team member now.`;
  return contacts ? `${base}\n\n${contacts}` : base;
}

/**
 * Sync active commands in telegram_commands table to a specific Telegram Bot's setMyCommands
 */
async function syncTelegramBotCommands(customToken = null, botChannelId = null) {
  const resolved = !customToken ? resolveBotChannelRow({ botChannelId }) : { bot: null };
  const token = (customToken || resolved.bot?.access_token || getSetting('TELEGRAM_BOT_TOKEN') || '').trim();
  const effectiveBotId = botChannelId || resolved.bot?.id || '';
  if (!token) {
    throw new Error('Telegram Bot Token is not configured.');
  }
  const cmds = effectiveBotId
    ? db.prepare("SELECT command, description FROM telegram_commands WHERE is_active = 1 AND (COALESCE(bot_channel_id, '') = '' OR bot_channel_id = ?) ORDER BY sort_order ASC, id ASC").all(effectiveBotId)
    : db.prepare("SELECT command, description FROM telegram_commands WHERE is_active = 1 AND COALESCE(bot_channel_id, '') = '' ORDER BY sort_order ASC, id ASC").all();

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
  logActivity('telegram', 'commands_sync', 'success', `Synced ${deduped.length} bot command(s) via setMyCommands${effectiveBotId ? ` [${effectiveBotId}]` : ''}`);
  return { success: true, count: deduped.length, commands: deduped };
}

/**
 * Context-aware AI answering per bot using each bot's configured AI provider,
 * custom personality, style, conversation history, knowledge base, and brand_knowledge.
 */
async function answerTelegramWithAi(userQuestion, senderName, chatId = null, botChannelId = null) {
  const brandKnowledge = db.prepare('SELECT title, category, content FROM brand_knowledge ORDER BY id DESC LIMIT 20').all();
  const brandKbText = brandKnowledge.map(k => `[${k.category}] ${k.title}: ${k.content}`).join('\n');
  const cfg = getBotAiConfig(botChannelId);
  const combinedKb = [cfg.knowledgeBase.trim(), brandKbText.trim()].filter(Boolean).join('\n\n');

  const brandTone = getSetting('BRAND_TONE') || '';
  const botKey = botChannelId ? String(botChannelId) : '';

  // Recent conversation history scoped to (bot_channel_id, chat_id)
  let history = [];
  if (chatId) {
    const rows = db.prepare(`
      SELECT direction, message_text
      FROM telegram_messages
      WHERE chat_id = ? AND COALESCE(bot_channel_id, '') = ? AND message_text IS NOT NULL AND TRIM(message_text) != ''
      ORDER BY created_at DESC, rowid DESC
      LIMIT 11
    `).all(String(chatId), botKey);
    const past = rows.slice(1).reverse();
    history = past.map(r => ({
      role: r.direction === 'outbound' ? 'assistant' : 'user',
      content: r.message_text
    }));
  }

  const systemPrompt = `You are "${cfg.botName}", a Telegram AI assistant.
Personality: ${cfg.personality}
Response Style: ${cfg.style}${brandTone ? ` | Brand Tone: ${brandTone}` : ''}
Rules:
- Understand natural-language follow-up questions using conversation history.
- Keep answers clear, accurate, and concise for Telegram chat.
- Rely strictly on the KNOWLEDGE BASE below for business facts, pricing, and policies; do NOT invent facts.
- If the question clearly requires a human or asks about unavailable private account data / unsupported topics outside the knowledge base, respond ONLY with "[FALLBACK]".

KNOWLEDGE BASE & FAQS:
${combinedKb || '(No business knowledge base items uploaded yet — answer general greetings politely or return [FALLBACK] for specific business questions.)'}`;

  const result = await generateTelegramChatReply({
    systemPrompt,
    history,
    userMessage: `${senderName ? `[${senderName}] ` : ''}${userQuestion}`,
    preferredProvider: cfg.provider,
    preferredModel: cfg.model
  });

  if (!result || !result.reply) {
    return { usedFallback: true, answer: cfg.fallbackMessage, modelUsed: null };
  }

  if (result.reply.includes('[FALLBACK]') || result.reply.includes('[ESCALATE]')) {
    return { usedFallback: true, answer: cfg.fallbackMessage, modelUsed: `${result.provider}:${result.model}` };
  }

  return {
    usedFallback: false,
    answer: result.reply,
    modelUsed: `${result.provider}:${result.model}`
  };
}

function renderCommandResponse(template, senderName, botChannelId = null) {
  const cfg = getBotAiConfig(botChannelId);
  const brandName = getSetting('BRAND_NAME') || cfg.botName || 'SocialManager';
  const botKey = botChannelId ? String(botChannelId) : '';
  const activeCmds = botKey
    ? db.prepare("SELECT command, description FROM telegram_commands WHERE is_active = 1 AND (COALESCE(bot_channel_id, '') = '' OR bot_channel_id = ?) ORDER BY sort_order ASC, id ASC").all(botKey)
    : db.prepare("SELECT command, description FROM telegram_commands WHERE is_active = 1 AND COALESCE(bot_channel_id, '') = '' ORDER BY sort_order ASC, id ASC").all();
  const cmdList = activeCmds.map(c => `/${c.command} — ${c.description}`).join('\n');

  return String(template || '')
    .replace(/\{brand_name\}/gi, brandName)
    .replace(/\{user_name\}/gi, senderName || 'there')
    .replace(/\{commands_list\}/gi, cmdList || '/help — Show help');
}

// Process Incoming Telegram Message (from Polling, Webhook, or Simulator)
async function handleIncomingTelegramMessage({ chatId, botChannelId = '', username, firstName, lastName, text, messageId, source = 'bot_direct' }) {
  if (!chatId || !text) return null;

  const botKey = botChannelId ? String(botChannelId) : '';
  const botRow = botKey
    ? decryptChannelRow(db.prepare("SELECT * FROM channels WHERE id = ? AND platform = 'telegram'").get(botKey))
    : resolveBotChannelRow().bot;
  const effectiveBotKey = botKey || (botRow ? String(botRow.id) : '');
  const botToken = botRow?.access_token || null;
  const cfg = getBotAiConfig(effectiveBotKey);

  const rawMsgId = messageId
    ? `${effectiveBotKey || 'tg'}_${String(messageId)}`
    : `tg_in_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const fullName = [firstName, lastName].filter(Boolean).join(' ') || (username ? `@${username}` : `User ${String(chatId).slice(-4)}`);

  let lead = db.prepare('SELECT * FROM telegram_leads WHERE chat_id = ? AND COALESCE(bot_channel_id, \'\') = ?').get(String(chatId), effectiveBotKey);
  let isNewLead = false;
  if (!lead) {
    isNewLead = true;
    db.prepare(`
      INSERT INTO telegram_leads (chat_id, bot_channel_id, username, first_name, last_name, source, status, tags, last_interaction_at)
      VALUES (?, ?, ?, ?, ?, ?, 'new', 'telegram_lead', CURRENT_TIMESTAMP)
    `).run(String(chatId), effectiveBotKey, username || null, firstName || null, lastName || null, source);
    lead = db.prepare('SELECT * FROM telegram_leads WHERE chat_id = ? AND COALESCE(bot_channel_id, \'\') = ?').get(String(chatId), effectiveBotKey);
  } else {
    db.prepare(`
      UPDATE telegram_leads 
      SET username = COALESCE(?, username),
          first_name = COALESCE(?, first_name),
          last_name = COALESCE(?, last_name),
          last_interaction_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
      WHERE chat_id = ? AND COALESCE(bot_channel_id, '') = ?
    `).run(username || null, firstName || null, lastName || null, String(chatId), effectiveBotKey);
  }

  const insertMsgRes = db.prepare(`
    INSERT INTO telegram_messages (id, chat_id, bot_channel_id, direction, sender_name, message_text, status)
    VALUES (?, ?, ?, 'inbound', ?, ?, 'received')
    ON CONFLICT(id) DO NOTHING
  `).run(rawMsgId, String(chatId), effectiveBotKey, fullName, text);

  if (insertMsgRes.changes === 0) {
    return { status: 'duplicate_ignored', leadId: lead.id };
  }

  logActivity('telegram', 'telegram_message', 'success', `[${cfg.botName}] Received Telegram from ${fullName}: "${text.slice(0, 50)}"`);

  if (isNewLead) {
    try {
      const { triggerNotificationEvent } = require('./notificationsEngine');
      triggerNotificationEvent('new_lead', {
        name: fullName,
        source: `Telegram (${cfg.botName})`,
        contact: username ? `@${username}` : String(chatId),
        timestamp: new Date().toISOString()
      }).catch(() => {});
    } catch {}
  }

  const trimmed = String(text).trim();

  // Check Slash Commands (bot-specific first, then global '')
  if (trimmed.startsWith('/')) {
    const cmdToken = trimmed.split(/\s+/)[0].split('@')[0].slice(1).toLowerCase();
    const cmdRow = db.prepare(`
      SELECT * FROM telegram_commands
      WHERE LOWER(command) = ? AND is_active = 1 AND (bot_channel_id = ? OR COALESCE(bot_channel_id, '') = '')
      ORDER BY CASE WHEN bot_channel_id = ? THEN 0 ELSE 1 END
      LIMIT 1
    `).get(cmdToken, effectiveBotKey, effectiveBotKey);

    if (cmdToken === 'start') {
      db.prepare("UPDATE telegram_leads SET bot_paused = 0 WHERE chat_id = ? AND COALESCE(bot_channel_id, '') = ?").run(String(chatId), effectiveBotKey);
    }

    if (cmdToken === 'human') {
      const escalationReply = getHumanEscalationMessage(fullName, effectiveBotKey);
      db.prepare("UPDATE telegram_leads SET status = 'escalated', bot_paused = 1, updated_at = CURRENT_TIMESTAMP WHERE chat_id = ? AND COALESCE(bot_channel_id, '') = ?").run(String(chatId), effectiveBotKey);
      await sendTelegramMessage(chatId, escalationReply, botToken, {
        botChannelId: effectiveBotKey,
        senderName: `${cfg.botName} (Handoff)`,
        simulate: source === 'simulator'
      });
      db.prepare('UPDATE telegram_messages SET is_escalated = 1 WHERE id = ?').run(rawMsgId);
      return { type: 'escalated', reply: escalationReply, leadId: lead.id, leadStatus: 'escalated' };
    }

    if (cmdRow) {
      const baseText = cmdToken === 'start' && cfg.welcomeMessage ? cfg.welcomeMessage : cmdRow.response_text;
      const responseText = renderCommandResponse(baseText, fullName, effectiveBotKey);
      let parsedMarkup = null;
      if (cmdRow.reply_markup_json) {
        try { parsedMarkup = JSON.parse(cmdRow.reply_markup_json); } catch {}
      }
      await sendTelegramMessage(chatId, responseText, botToken, {
        botChannelId: effectiveBotKey,
        replyMarkup: parsedMarkup,
        senderName: cfg.botName,
        simulate: source === 'simulator'
      });
      logAutomationExecution({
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

  // Respect per-bot Auto-Reply enable flag OR paused for human takeover on this chat
  if (!cfg.autoReplyEnabled || lead.bot_paused === 1) {
    return { status: lead.bot_paused === 1 ? 'bot_paused_human_handoff' : 'received_no_autoreply', leadId: lead.id };
  }

  // Check for human escalation intent
  if (isHumanEscalationRequested(text, effectiveBotKey)) {
    const escalationReply = getHumanEscalationMessage(fullName, effectiveBotKey);
    db.prepare("UPDATE telegram_leads SET status = 'escalated', bot_paused = 1, updated_at = CURRENT_TIMESTAMP WHERE chat_id = ? AND COALESCE(bot_channel_id, '') = ?").run(String(chatId), effectiveBotKey);
    await sendTelegramMessage(chatId, escalationReply, botToken, {
      botChannelId: effectiveBotKey,
      senderName: `${cfg.botName} (Handoff)`,
      simulate: source === 'simulator'
    });
    db.prepare('UPDATE telegram_messages SET is_escalated = 1, escalated_reason = ? WHERE id = ?').run('Human keyword detected', rawMsgId);
    logActivity('telegram', 'telegram_escalation', 'success', `[${cfg.botName}] Escalated Telegram chat ${chatId} (${fullName}) to human contact`);
    createNotification(
      `Telegram Human Handoff (${cfg.botName}): ${fullName}`,
      `User asked: "${text.slice(0, 80)}"`,
      'telegram',
      'warning',
      'telegram',
      String(chatId)
    );
    return { type: 'escalated', reply: escalationReply, leadId: lead.id, leadStatus: 'escalated' };
  }

  // Answer via per-bot context-aware AI & Knowledge Base
  const aiResult = await answerTelegramWithAi(text, fullName, chatId, effectiveBotKey);

  await sendTelegramMessage(chatId, aiResult.answer, botToken, {
    botChannelId: effectiveBotKey,
    aiGenerated: !aiResult.usedFallback,
    modelUsed: aiResult.modelUsed,
    senderName: `${cfg.botName} (AI)`,
    simulate: source === 'simulator'
  });

  if (aiResult.usedFallback) {
    db.prepare('UPDATE telegram_messages SET is_escalated = 1, escalated_reason = ? WHERE id = ?').run('AI fallback response sent', rawMsgId);
  } else {
    db.prepare("UPDATE telegram_leads SET status = 'contacted', updated_at = CURRENT_TIMESTAMP WHERE chat_id = ? AND COALESCE(bot_channel_id, '') = ? AND status = 'new'").run(String(chatId), effectiveBotKey);
  }

  logAutomationExecution({
    rule_name: `${cfg.botName} AI Auto-Reply`,
    platform: 'telegram',
    trigger_type: 'telegram_dm',
    input_content: text,
    author_name: fullName,
    output_content: aiResult.answer,
    action_taken: aiResult.usedFallback ? 'fallback_reply' : 'ai_reply',
    status: aiResult.usedFallback ? 'fallback' : 'success'
  });

  return {
    type: aiResult.usedFallback ? 'fallback' : 'ai_answered',
    reply: aiResult.answer,
    modelUsed: aiResult.modelUsed,
    leadId: lead.id
  };
}

/**
 * Process an incoming raw Telegram Update (used by both getUpdates poller and webhook)
 */
async function processTelegramUpdate(update, botChannelId = '', customToken = null, botUsernameOverride = null) {
  if (!update || typeof update !== 'object') return;
  const resolved = !customToken && botChannelId ? resolveBotChannelRow({ botChannelId }) : { bot: null };
  const token = (customToken || resolved.bot?.access_token || getSetting('TELEGRAM_BOT_TOKEN') || '').trim();
  const botUsername = botUsernameOverride || resolved.bot?.username?.replace(/^@/, '') || getSetting('TELEGRAM_BOT_USERNAME');

  if (update.callback_query) {
    const cq = update.callback_query;
    if (token) {
      fetch(`${TG_API_BASE}/bot${token}/answerCallbackQuery`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ callback_query_id: cq.id })
      }).catch(() => {});
    }

    const chatId = cq.message?.chat?.id;
    const dataStr = String(cq.data || '').trim();
    if (chatId && dataStr) {
      const mappedText = dataStr === 'cmd_human'
        ? '/human'
        : dataStr === 'cmd_help'
          ? '/help'
          : dataStr.startsWith('cmd_')
            ? `/${dataStr.slice(4)}`
            : dataStr;

      await handleIncomingTelegramMessage({
        chatId,
        botChannelId,
        username: cq.from?.username,
        firstName: cq.from?.first_name,
        lastName: cq.from?.last_name,
        text: mappedText,
        messageId: `cb_${cq.id}`,
        source: 'inline_button'
      });
    }
    return;
  }

  const msg = update.message || update.channel_post;
  if (msg && (msg.text || msg.caption)) {
    const from = msg.from || {};
    if (from.is_bot && botUsername && from.username === botUsername) {
      return;
    }

    await handleIncomingTelegramMessage({
      chatId: msg.chat?.id,
      botChannelId,
      username: from.username || msg.chat?.username,
      firstName: from.first_name || msg.chat?.title,
      lastName: from.last_name,
      text: msg.text || msg.caption,
      messageId: msg.message_id,
      source: msg.chat?.type === 'channel'
        ? 'channel'
        : msg.chat?.type === 'group' || msg.chat?.type === 'supergroup'
          ? 'group'
          : 'bot_direct'
    });
  }
}

/**
 * Dispatch a single scheduled Telegram message (atomically claimed to prevent duplicates)
 */
async function dispatchScheduledTelegramMessageById(id, { force = false } = {}) {
  const claimSql = force
    ? "UPDATE telegram_scheduled_messages SET status = 'processing', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status != 'processing'"
    : "UPDATE telegram_scheduled_messages SET status = 'processing', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'";

  const claim = db.prepare(claimSql).run(id);
  if (claim.changes === 0) {
    return { skipped: true, reason: 'Already processing or processed' };
  }

  const job = db.prepare('SELECT * FROM telegram_scheduled_messages WHERE id = ?').get(id);
  if (!job) return { skipped: true, reason: 'Job not found' };

  try {
    let replyMarkup = null;
    let pollConfig = null;
    try { if (job.reply_markup_json) replyMarkup = JSON.parse(job.reply_markup_json); } catch {}
    try { if (job.poll_config_json) pollConfig = JSON.parse(job.poll_config_json); } catch {}

    let sendRes;
    if ((job.message_type === 'poll' || job.message_type === 'quiz') && pollConfig) {
      sendRes = await sendTelegramPoll({
        chatId: job.chat_id,
        botChannelId: job.bot_channel_id || null,
        destinationId: job.destination_id || null,
        question: pollConfig.question || job.title || job.content,
        options: pollConfig.options || [],
        type: job.message_type === 'quiz' ? 'quiz' : (pollConfig.type || 'regular'),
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
        replyMarkup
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
        senderName: 'Scheduled Telegram'
      });
    }

    db.prepare(`
      UPDATE telegram_scheduled_messages
      SET status = 'sent', sent_at = CURRENT_TIMESTAMP, last_error = NULL,
          telegram_message_id = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(sendRes.messageId, id);

    // Handle recurring schedule cleanly
    if (job.repeat_interval === 'daily' || job.repeat_interval === 'weekly') {
      const modifier = job.repeat_interval === 'daily' ? '+1 day' : '+7 days';
      db.prepare(`
        INSERT INTO telegram_scheduled_messages (
          bot_channel_id, destination_id, title, chat_id, message_type, content, media_url, link_url,
          disable_link_preview, reply_markup_json, poll_config_json,
          scheduled_at, repeat_interval, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime(?, ?), ?, 'pending')
      `).run(
        job.bot_channel_id || null, job.destination_id || null,
        job.title, job.chat_id, job.message_type, job.content, job.media_url, job.link_url,
        job.disable_link_preview, job.reply_markup_json, job.poll_config_json,
        job.scheduled_at, modifier, job.repeat_interval
      );
    }

    logActivity('telegram', 'scheduled_message_sent', 'success', `Sent scheduled Telegram ${job.message_type} to ${job.chat_id}`);
    return { success: true, messageId: sendRes.messageId };
  } catch (err) {
    db.prepare(`
      UPDATE telegram_scheduled_messages
      SET status = 'failed', last_error = ?, retry_count = COALESCE(retry_count, 0) + 1, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(err.message, id);
    logActivity('telegram', 'scheduled_message_failed', 'failed', `Scheduled Telegram #${id} failed: ${err.message}`);
    throw err;
  }
}

async function processScheduledTelegramMessages() {
  const dueRows = db.prepare(`
    SELECT id FROM telegram_scheduled_messages
    WHERE status = 'pending' AND datetime(scheduled_at) <= datetime('now')
    ORDER BY scheduled_at ASC
    LIMIT 20
  `).all();

  for (const row of dueRows) {
    try {
      await dispatchScheduledTelegramMessageById(row.id, { force: false });
    } catch {
      // Error already recorded on the job row
    }
  }
}

// Start polling for a single bot channel row
function startBotPolling(botRow) {
  if (!botRow || !botRow.access_token) return;
  const botKey = String(botRow.id);
  if (activePollers.has(botKey)) return;

  const controller = new AbortController();
  const state = { controller, active: true };
  activePollers.set(botKey, state);

  let meta = {};
  try { meta = JSON.parse(botRow.metadata || '{}'); } catch {}
  let offset = Number(meta.lastUpdateId || 0) || (botKey === 'legacy' ? Number(getSetting('TELEGRAM_LAST_UPDATE_ID') || '0') || 0 : 0);
  const botUsername = botRow.username ? botRow.username.replace(/^@/, '') : meta.botUsername || null;

  console.log(`[Telegram Poller] Starting independent poller for ${botRow.display_name || botKey}...`);

  (async () => {
    while (state.active) {
      try {
        let token = botRow.access_token;
        if (botKey !== 'legacy') {
          const fresh = decryptChannelRow(db.prepare("SELECT access_token, status FROM channels WHERE id = ? AND platform = 'telegram'").get(botKey));
          if (!fresh || fresh.status !== 'active' || !fresh.access_token) {
            break;
          }
          token = fresh.access_token;
        } else {
          token = getSetting('TELEGRAM_BOT_TOKEN');
          if (!token) break;
        }

        const url = `${TG_API_BASE}/bot${token}/getUpdates?offset=${offset + 1}&timeout=10&allowed_updates=["message","channel_post","callback_query"]`;
        const res = await fetch(url, { signal: controller.signal });
        const data = await res.json().catch(() => ({}));

        if (data.ok && Array.isArray(data.result)) {
          for (const update of data.result) {
            if (update.update_id > offset) {
              offset = update.update_id;
              if (botKey === 'legacy') {
                setSetting('TELEGRAM_LAST_UPDATE_ID', String(offset));
              } else {
                const row = db.prepare('SELECT metadata FROM channels WHERE id = ?').get(botKey);
                let curMeta = {};
                try { curMeta = JSON.parse(row?.metadata || '{}'); } catch {}
                curMeta.lastUpdateId = offset;
                db.prepare('UPDATE channels SET metadata = ? WHERE id = ?').run(JSON.stringify(curMeta), botKey);
              }
            }
            await processTelegramUpdate(update, botKey === 'legacy' ? '' : botKey, token, botUsername);
          }
        }
      } catch (err) {
        if (err.name === 'AbortError') break;
        await new Promise(r => setTimeout(r, 3000));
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

// Start independent polling loops for ALL active Telegram bots (or legacy token)
async function startTelegramPolling() {
  const tgBots = db.prepare("SELECT * FROM channels WHERE platform = 'telegram' AND status = 'active'").all().map(decryptChannelRow);
  if (tgBots.length > 0) {
    for (const bot of tgBots) {
      startBotPolling(bot);
    }
    return;
  }

  const legacyToken = getSetting('TELEGRAM_BOT_TOKEN');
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
