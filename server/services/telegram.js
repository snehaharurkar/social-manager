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
const aiService = require('./ai');
const { resolveWorkspaceMediaFile } = require('./pathSecurity');
const { wrapUntrustedData } = require('./promptGuard');
const messagingKnowledge = require('./knowledge/messagingKnowledge');
const courseCatalog = require('./knowledge/courseCatalog');
const {
  TELEGRAM_TOPIC_DEFINITIONS,
  isCourseQuestion,
  isBroadCourseQuestion,
  getCourseTopicQuery,
  getAvailableCourses,
  getCourseMenuItems
} = messagingKnowledge;
const { logger } = require('./logger');

const TG_API_BASE = 'https://api.telegram.org';
const activePollers = new Map();

// ---------------------------------------------------------------------------
// Multi-bot architecture
//   * SHARED per workspace: knowledge base, course-enquiry flow (menus, topics,
//     commands with an empty bot_channel_id), AI generation settings (TELEGRAM_*
//     settings rows) and fallback logic. Every connected bot uses these.
//   * PER BOT (channels row + channels.metadata): token, identity, destinations,
//     conversations/leads, polling offset, webhook secret, status, and optional
//     overrides (welcome message, brand name, human-support contact, alert chat).
// A blank per-bot value always means "inherit the shared value".
// ---------------------------------------------------------------------------

// Per-bot fields a bot may override. Everything else is shared-only.
const BOT_OVERRIDE_FIELDS = ['welcomeMessage', 'brandName', 'handoffMessage', 'notifyChatId'];
const BOT_HUMAN_HELP_FIELDS = ['name', 'phone', 'email', 'handle'];
// Legacy per-bot AI overrides from before the shared architecture. Still honoured
// when non-blank so existing bots keep behaving exactly as before, but new bots
// never get them and the UI offers to move them into the shared settings.
const LEGACY_AI_OVERRIDE_FIELDS = ['provider', 'model', 'personality', 'style', 'fallbackMessage', 'knowledgeBase', 'handoffKeywords'];

function nonBlank(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim() ? String(value) : '';
}

async function listActiveTelegramBots(wsId) {
  return await query(
    "SELECT id FROM channels WHERE workspace_id = $1 AND platform = 'telegram' AND status = 'active' ORDER BY created_at ASC",
    [wsId]
  );
}

/**
 * The bot used when an outbound send/alert names no bot: the workspace's explicit
 * TELEGRAM_DEFAULT_BOT_ID if it is an active bot, otherwise the only active bot.
 * With several bots and no explicit default it returns null — we never silently
 * pick "the oldest bot".
 */
async function resolveDefaultTelegramBotId(workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const bots = await listActiveTelegramBots(wsId);
  if (bots.length === 0) return null;
  const configured = String((await getSetting('TELEGRAM_DEFAULT_BOT_ID', wsId)) || '').trim();
  if (configured && bots.some((b) => String(b.id) === configured)) return configured;
  return bots.length === 1 ? String(bots[0].id) : null;
}

/**
 * The workspace-level TELEGRAM_BOT_TOKEN is a leftover from single-bot setups. It
 * is only used while the workspace has no bot rows at all, so one bot's token can
 * never be used to send on behalf of another bot.
 */
async function getLegacyBotToken(workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const anyBot = await queryOne(
    "SELECT 1 FROM channels WHERE workspace_id = $1 AND platform = 'telegram' LIMIT 1",
    [wsId]
  );
  if (anyBot) return '';
  return ((await getLegacyBotToken(wsId)) || '').trim();
}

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

  const defaultBotId = await resolveDefaultTelegramBotId(wsId);
  if (!defaultBotId) return { bot: null, dest: null };
  const fallback = await queryOne(
    "SELECT * FROM channels WHERE id = $1 AND workspace_id = $2 AND platform = 'telegram'",
    [defaultBotId, wsId]
  );
  return { bot: decryptChannelRow(fallback) || null, dest: null };
}

async function getSharedTelegramSettings(workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const get = async (key) => (await getSetting(key, wsId)) || '';
  return {
    autoReplyEnabled: await get('TELEGRAM_AUTO_REPLY_ENABLED'),
    autoWelcomeMenu: await get('TELEGRAM_AUTO_WELCOME_MENU'),
    provider: await get('TELEGRAM_AI_PROVIDER'),
    model: await get('TELEGRAM_AI_MODEL'),
    personality: await get('TELEGRAM_BOT_PERSONALITY'),
    style: await get('TELEGRAM_BOT_STYLE'),
    welcomeMessage: await get('TELEGRAM_BOT_WELCOME'),
    fallbackMessage: await get('TELEGRAM_BOT_FALLBACK'),
    knowledgeBase: (await get('TELEGRAM_KNOWLEDGE_BASE')) || (await get('WHATSAPP_KNOWLEDGE_BASE')),
    handoffKeywords: await get('TELEGRAM_HUMAN_HANDOFF_KEYWORDS'),
    handoffMessage: await get('TELEGRAM_HUMAN_HANDOFF_MESSAGE'),
    brandName: await get('BRAND_NAME'),
    notifyChatId: await get('TELEGRAM_DEFAULT_NOTIFY_CHAT_ID'),
    humanHelp: {
      name: await get('TELEGRAM_HUMAN_HELP_NAME'),
      phone: await get('TELEGRAM_HUMAN_HELP_PHONE'),
      email: await get('TELEGRAM_HUMAN_HELP_EMAIL'),
      handle: await get('TELEGRAM_HUMAN_HELP_HANDLE')
    }
  };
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

  const shared = await getSharedTelegramSettings(wsId);

  const enabledFlag = (value, fallback = true) => {
    if (value === undefined || value === null || value === '') return fallback;
    return !['0', 'false', 'off', 'no'].includes(String(value).trim().toLowerCase());
  };
  // Blank per-bot value => inherit shared value => built-in default.
  const pick = (botValue, sharedValue, builtIn = '') => nonBlank(botValue) || nonBlank(sharedValue) || builtIn;
  const botHelp = ai.humanHelp && typeof ai.humanHelp === 'object' ? ai.humanHelp : {};

  return {
    botName: botDisplayName,
    autoReplyEnabled:
      ai.autoReplyEnabled !== undefined
        ? enabledFlag(ai.autoReplyEnabled)
        : meta.autoReplyEnabled !== undefined
          ? enabledFlag(meta.autoReplyEnabled)
          : enabledFlag(shared.autoReplyEnabled),
    autoWelcomeMenu:
      ai.autoWelcomeMenu !== undefined
        ? enabledFlag(ai.autoWelcomeMenu, true)
        : meta.autoWelcomeMenu !== undefined
          ? enabledFlag(meta.autoWelcomeMenu, true)
          : enabledFlag(shared.autoWelcomeMenu, true),
    provider: pick(ai.provider, shared.provider, 'auto'),
    model: pick(ai.model, shared.model, ''),
    personality: pick(ai.personality, shared.personality, 'Helpful, concise, knowledgeable brand assistant.'),
    style: pick(ai.style, shared.style, 'conversational'),
    welcomeMessage: pick(ai.welcomeMessage, shared.welcomeMessage, 'Welcome to VirajeTech! 👋\n\nExplore our courses, learn about our training programs, or connect with our team.\n\nHow can we assist you today?'),
    fallbackMessage: pick(ai.fallbackMessage, shared.fallbackMessage, 'I don\'t have those exact details right now. Please connect with our admissions team via Talk to Human, or tap Main Menu to explore other options.'),
    knowledgeBase: pick(ai.knowledgeBase, shared.knowledgeBase, ''),
    handoffKeywords: pick(ai.handoffKeywords, shared.handoffKeywords, ''),
    handoffMessage: pick(ai.handoffMessage, shared.handoffMessage, ''),
    brandName: pick(ai.brandName, shared.brandName, ''),
    notifyChatId: pick(ai.notifyChatId, shared.notifyChatId, ''),
    humanHelp: {
      name: pick(botHelp.name, shared.humanHelp.name, ''),
      phone: pick(botHelp.phone, shared.humanHelp.phone, ''),
      email: pick(botHelp.email, shared.humanHelp.email, ''),
      handle: pick(botHelp.handle, shared.humanHelp.handle, '')
    },
    // Which legacy AI fields this bot still overrides (shown in the UI so the user
    // can move them into the shared settings).
    legacyOverrides: LEGACY_AI_OVERRIDE_FIELDS.filter((f) => nonBlank(ai[f]))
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
  const token = (customToken || (await getLegacyBotToken(wsId)) || '').trim();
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

function truncateUtf8Bytes(value, maxBytes = 64) {
  const str = String(value || '').trim();
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  let out = '';
  for (const ch of str) {
    if (Buffer.byteLength(out + ch, 'utf8') > maxBytes) break;
    out += ch;
  }
  return out;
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

  if (parsed.inline_keyboard || parsed.remove_keyboard) {
    return parsed;
  }

  if (parsed.type === 'remove') {
    return { remove_keyboard: true };
  }

  // Never emit ReplyKeyboardMarkup in Telegram bot responses: convert any legacy reply keyboard payloads to inline buttons.
  if (Array.isArray(parsed.keyboard)) {
    const convertedInline = parsed.keyboard
      .map((row) =>
        (Array.isArray(row) ? row : [])
          .filter((btn) => btn && String(btn.text || '').trim())
          .map((btn) => {
            const label = String(btn.text).trim();
            return { text: label, callback_data: truncateUtf8Bytes(btn.callback_data || label, 64) };
          })
      )
      .filter((r) => r.length > 0);
    return convertedInline.length > 0 ? { inline_keyboard: convertedInline } : undefined;
  }

  const rows = Array.isArray(parsed.rows) ? parsed.rows : [];
  const cleanInline = rows
    .map((row) =>
      (Array.isArray(row) ? row : [])
        .filter((btn) => btn && String(btn.text || '').trim())
        .map((btn) => {
          const item = { text: String(btn.text).trim() };
          if (btn.url && String(btn.url).trim()) {
            item.url = String(btn.url).trim();
          } else {
            item.callback_data = truncateUtf8Bytes(btn.callback_data || btn.callbackData || item.text, 64);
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
  // Without an explicit token always resolve a bot row (named bot, destination's
  // bot, or the workspace default bot) so a send never borrows another bot's token.
  const resolved = !customToken
    ? await resolveBotChannelRow({ botChannelId: options.botChannelId, destinationId: options.destinationId, workspaceId: wsId })
    : { bot: null };
  const token = (customToken || resolved.bot?.access_token || (await getLegacyBotToken(wsId)) || '').trim();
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

  const formattedBodyText = formatTelegramReplyHtml(text);
  const bodyPayload = {
    chat_id: chatId,
    text: formattedBodyText,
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
    const retryPayload = { ...bodyPayload, text: String(text || '') };
    delete retryPayload.parse_mode;
    const fallbackRes = await fetch(`${TG_API_BASE}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(retryPayload)
    });
    const fallbackData = await fallbackRes.json().catch(() => ({}));
    if (!fallbackRes.ok || !fallbackData.ok) {
      const errMsg = fallbackData.description || data.description || 'Failed to send Telegram message';
      logger.error('telegram_reply_failed', {
        botChannelId: botChanId || null,
        workspaceId: wsId,
        chatId: String(chatId),
        statusCode: fallbackRes.status || res.status || null,
        error: errMsg
      });
      throw new Error(errMsg);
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

  logger.info('telegram_reply_sent', {
    botChannelId: botChanId || null,
    workspaceId: wsId,
    chatId: String(chatId),
    messageId: msgId,
    hasReplyMarkup: Boolean(replyMarkup)
  });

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

const TELEGRAM_MEDIA_GROUP_LIMIT = 10;

function inferTelegramMediaKind(item = {}, fallbackType = 'text') {
  const explicit = String(item.type || item.mediaType || '').toLowerCase();
  if (explicit === 'photo' || explicit === 'image') return 'photo';
  if (explicit === 'video') return 'video';
  if (explicit === 'document') return 'document';
  const url = String(item.url || item.mediaUrl || '').toLowerCase();
  const mime = String(item.mimeType || '').toLowerCase();
  if (mime.startsWith('image/') || /\.(png|jpe?g|webp|gif)(\?|#|$)/i.test(url)) return 'photo';
  if (mime.startsWith('video/') || /\.(mp4|mov|avi|mkv|webm|m4v)(\?|#|$)/i.test(url)) return 'video';
  if (fallbackType === 'photo' || fallbackType === 'image') return 'photo';
  if (fallbackType === 'video') return 'video';
  return 'document';
}

function normalizeTelegramMediaItems(mediaItems = [], fallbackMediaUrl = '', fallbackType = 'text') {
  const normalized = [];
  if (Array.isArray(mediaItems)) {
    for (const raw of mediaItems) {
      if (!raw) continue;
      const item = typeof raw === 'string' ? { url: raw } : raw;
      const url = String(item.url || item.mediaUrl || '').trim();
      if (!url || url === 'null' || url === 'undefined') continue;
      normalized.push({
        url,
        type: inferTelegramMediaKind(item, fallbackType),
        name: item.name || item.originalName || path.basename(url.split('?')[0]) || 'file',
        mimeType: item.mimeType || undefined,
        size: Number.isFinite(Number(item.size)) ? Number(item.size) : undefined
      });
    }
  }
  const cleanFallback = String(fallbackMediaUrl || '').trim();
  if (normalized.length === 0 && cleanFallback && cleanFallback !== 'null' && cleanFallback !== 'undefined') {
    normalized.push({
      url: cleanFallback,
      type: inferTelegramMediaKind({ url: cleanFallback }, fallbackType),
      name: path.basename(cleanFallback.split('?')[0]) || 'file'
    });
  }
  return normalized;
}

/**
 * Splits normalized media items into Telegram Bot API compatible send batches.
 * Telegram sendMediaGroup rules:
 * - Photos and videos can share a media group (2..10 items).
 * - Documents CANNOT be mixed with photos or videos inside a sendMediaGroup; documents can only group with other documents (2..10 items).
 * - More than 10 compatible items are chunked across multiple sendMediaGroup / single sends.
 */
function planTelegramMediaBatches(mediaItems = []) {
  const items = normalizeTelegramMediaItems(mediaItems);
  if (items.length === 0) {
    return { batches: [], warnings: [], hasMixedDocumentAndVisual: false, totalItems: 0 };
  }

  const hasVisual = items.some((i) => i.type === 'photo' || i.type === 'video');
  const hasDocument = items.some((i) => i.type === 'document');
  const warnings = [];

  if (hasVisual && hasDocument) {
    warnings.push(
      'Telegram does not allow mixing documents with photos or videos in a single media group. Visual media and documents will be sent in separate compatible batches.'
    );
  }

  const groups = [];
  if (hasVisual && hasDocument) {
    // Keep visual album and document album separated cleanly
    groups.push({ groupType: 'visual', items: items.filter((i) => i.type === 'photo' || i.type === 'video') });
    groups.push({ groupType: 'document', items: items.filter((i) => i.type === 'document') });
  } else {
    groups.push({ groupType: hasDocument ? 'document' : 'visual', items });
  }

  let chunked = false;
  const batches = [];
  for (const grp of groups) {
    for (let i = 0; i < grp.items.length; i += TELEGRAM_MEDIA_GROUP_LIMIT) {
      const slice = grp.items.slice(i, i + TELEGRAM_MEDIA_GROUP_LIMIT);
      if (grp.items.length > TELEGRAM_MEDIA_GROUP_LIMIT) chunked = true;
      batches.push({
        kind: slice.length === 1 ? 'single' : 'media_group',
        mediaGroupType: slice.length === 1 ? 'single' : grp.groupType,
        items: slice
      });
    }
  }

  if (chunked) {
    warnings.push(
      `Telegram media groups allow at most ${TELEGRAM_MEDIA_GROUP_LIMIT} items per message. Your selection will be sent across ${batches.length} batches.`
    );
  }

  return {
    batches,
    warnings,
    hasMixedDocumentAndVisual: hasVisual && hasDocument,
    totalItems: items.length
  };
}

async function sendTelegramMediaGroup({
  chatId,
  botChannelId = null,
  destinationId = null,
  items = [],
  caption = '',
  customToken = null,
  recordInMessages = true,
  senderName = 'Telegram Publisher',
  workspaceId = null
}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const resolved = !customToken || botChannelId || destinationId
    ? await resolveBotChannelRow({ botChannelId, destinationId, workspaceId: wsId })
    : { bot: null, dest: null };
  const token = (customToken || resolved.bot?.access_token || (await getLegacyBotToken(wsId)) || '').trim();
  if (!token) throw new Error('Telegram Bot Token is not configured. Please connect your bot first.');

  const rawChat = chatId || resolved.dest?.chat_id || '';
  const targetChatId = await normalizeTargetChatId(rawChat, wsId);
  if (!targetChatId) throw new Error('Target Telegram Chat or Channel ID is required.');
  const effectiveBotId = botChannelId || resolved.bot?.id || '';

  if (!Array.isArray(items) || items.length < 2 || items.length > TELEGRAM_MEDIA_GROUP_LIMIT) {
    throw new Error(`Telegram sendMediaGroup requires between 2 and ${TELEGRAM_MEDIA_GROUP_LIMIT} compatible items.`);
  }

  const formData = new FormData();
  formData.append('chat_id', targetChatId);
  const mediaDescriptors = [];
  let hasUploadFiles = false;

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    const tgType = item.type === 'video' ? 'video' : item.type === 'document' ? 'document' : 'photo';
    const localPath = await resolveUploadPath(item.url, wsId);
    const descriptor = { type: tgType };

    if (localPath && fs.existsSync(localPath)) {
      const attachKey = `file_${idx}`;
      const buffer = fs.readFileSync(localPath);
      const mime = item.mimeType || guessMimeType(localPath);
      formData.append(attachKey, new Blob([buffer], { type: mime }), path.basename(localPath));
      descriptor.media = `attach://${attachKey}`;
      hasUploadFiles = true;
    } else if (item.url && /^https?:\/\//i.test(String(item.url).trim())) {
      descriptor.media = String(item.url).trim();
    } else {
      throw new Error(`Media file or URL not found for Telegram ${tgType}: "${item.url}"`);
    }

    if (idx === 0 && caption) {
      descriptor.caption = caption.length > 1024 ? `${caption.slice(0, 1020)}...` : caption;
      descriptor.parse_mode = 'HTML';
    }
    mediaDescriptors.push(descriptor);
  }

  let res;
  if (hasUploadFiles) {
    formData.append('media', JSON.stringify(mediaDescriptors));
    res = await fetch(`${TG_API_BASE}/bot${token}/sendMediaGroup`, { method: 'POST', body: formData });
  } else {
    res = await fetch(`${TG_API_BASE}/bot${token}/sendMediaGroup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: targetChatId, media: mediaDescriptors })
    });
  }

  const resultData = await res.json().catch(() => ({}));
  if (!res.ok || !resultData.ok) {
    throw new Error(`Telegram sendMediaGroup failed: ${resultData.description || `HTTP ${res.status}`}`);
  }

  const sentMessages = Array.isArray(resultData.result) ? resultData.result : [resultData.result];
  const firstMsgId = String(sentMessages[0]?.message_id || `tg_group_${Date.now()}`);
  const messageIds = sentMessages.map((m) => String(m?.message_id || '')).filter(Boolean);

  if (recordInMessages) {
    await execute(
      `INSERT INTO telegram_messages (id, workspace_id, chat_id, bot_channel_id, direction, sender_name, message_text, status, is_escalated, message_type, media_url)
       VALUES ($1,$2,$3,$4,'outbound',$5,$6,'delivered',0,$7,$8)
       ON CONFLICT (id) DO NOTHING`,
      [
        firstMsgId,
        wsId,
        String(targetChatId),
        effectiveBotId,
        senderName,
        caption ? caption.replace(/<[^>]*>/g, '') : `[Media Group: ${items.length} files]`,
        items[0].type,
        items[0].url
      ]
    );
  }

  return {
    success: true,
    messageId: firstMsgId,
    messageIds,
    chatId: targetChatId,
    result: resultData.result
  };
}

async function sendRichTelegramMessage({
  chatId,
  botChannelId = null,
  destinationId = null,
  messageType = 'text',
  title = '',
  content = '',
  mediaUrl = '',
  mediaItems = [],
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
  const token = (customToken || resolved.bot?.access_token || (await getLegacyBotToken(wsId)) || '').trim();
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

  const normalizedItems = normalizeTelegramMediaItems(mediaItems, mediaUrl, messageType);
  const markup = buildTelegramReplyMarkup(replyMarkup);

  if (normalizedItems.length > 1) {
    const plan = planTelegramMediaBatches(normalizedItems);
    const captionForFirst = bodyText.length > 1024 ? `${bodyText.slice(0, 1020)}...` : bodyText;
    const messageIds = [];
    let firstResult = null;

    for (let i = 0; i < plan.batches.length; i++) {
      const batch = plan.batches[i];
      const isLastBatch = i === plan.batches.length - 1;
      if (batch.kind === 'single') {
        const single = batch.items[0];
        const singleOut = await sendRichTelegramMessage({
          chatId: targetChatId,
          botChannelId: effectiveBotId || null,
          destinationId,
          messageType: single.type,
          content: i === 0 ? (captionForFirst || '') : '',
          mediaUrl: single.url,
          replyMarkup: isLastBatch ? replyMarkup : null,
          customToken: token,
          recordInMessages: recordInMessages && i === 0,
          senderName,
          rawHtml: true,
          workspaceId: wsId
        });
        messageIds.push(singleOut.messageId);
        if (!firstResult) firstResult = singleOut;
      } else {
        const groupOut = await sendTelegramMediaGroup({
          chatId: targetChatId,
          botChannelId: effectiveBotId || null,
          destinationId,
          items: batch.items,
          caption: i === 0 ? captionForFirst : '',
          customToken: token,
          recordInMessages: recordInMessages && i === 0,
          senderName,
          workspaceId: wsId
        });
        messageIds.push(...(groupOut.messageIds || [groupOut.messageId]));
        if (!firstResult) firstResult = groupOut;
      }
    }

    // Telegram sendMediaGroup does not support inline/reply keyboards directly; send a companion message when buttons are attached.
    const lastBatch = plan.batches[plan.batches.length - 1];
    if (markup && lastBatch?.kind === 'media_group') {
      const btnRes = await fetch(`${TG_API_BASE}/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: targetChatId,
          text: linkUrl ? String(linkUrl).trim() : (title ? String(title).trim() : 'Select an action below:'),
          parse_mode: 'HTML',
          reply_markup: markup
        })
      });
      const btnData = await btnRes.json().catch(() => ({}));
      if (btnRes.ok && btnData.ok && btnData.result?.message_id) {
        messageIds.push(String(btnData.result.message_id));
      }
    }

    return {
      success: true,
      messageId: messageIds[0] || firstResult?.messageId || `tg_multi_${Date.now()}`,
      messageIds,
      batchCount: plan.batches.length,
      warnings: plan.warnings,
      chatId: targetChatId,
      result: firstResult?.result || null
    };
  }

  const effectiveMediaUrl = normalizedItems[0]?.url || mediaUrl;
  const cleanType = normalizedItems[0]?.type || (messageType === 'image' ? 'photo' : messageType);
  const hasMedia = Boolean(effectiveMediaUrl && String(effectiveMediaUrl).trim() && cleanType !== 'text');
  if (hasMedia && bodyText.length > 1024) {
    bodyText = `${bodyText.slice(0, 1020)}...`;
  } else if (!hasMedia && bodyText.length > 4096) {
    bodyText = `${bodyText.slice(0, 4090)}...`;
  }

  let resultData = null;

  if (cleanType === 'photo' || cleanType === 'video' || cleanType === 'document') {
    const endpoint = cleanType === 'photo' ? 'sendPhoto' : cleanType === 'video' ? 'sendVideo' : 'sendDocument';
    const fieldName = cleanType === 'photo' ? 'photo' : cleanType === 'video' ? 'video' : 'document';
    const localPath = await resolveUploadPath(effectiveMediaUrl, wsId);

    if (localPath && fs.existsSync(localPath)) {
      const buffer = fs.readFileSync(localPath);
      const mime = normalizedItems[0]?.mimeType || guessMimeType(localPath);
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
    } else if (effectiveMediaUrl && /^https?:\/\//i.test(String(effectiveMediaUrl).trim())) {
      const payload = {
        chat_id: targetChatId,
        [fieldName]: String(effectiveMediaUrl).trim(),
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
      throw new Error(`Media file or URL not found for Telegram ${cleanType}: "${effectiveMediaUrl}"`);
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
      [msgId, wsId, String(targetChatId), effectiveBotId, senderName, content || title || `[${cleanType}]`, cleanType, effectiveMediaUrl || null, markup ? JSON.stringify(markup) : null]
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
  const token = (customToken || resolved.bot?.access_token || (await getLegacyBotToken(wsId)) || '').trim();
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

async function publishToTelegram(channelOrChatId, { title, content, mediaUrl, mediaType, mediaItems = [], disableLinkPreview = false, replyMarkup = null }, customToken = null, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const token = (customToken || (await getLegacyBotToken(wsId)) || '').trim();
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

  const normalizedItems = normalizeTelegramMediaItems(mediaItems, mediaUrl, mediaType);
  const hasMedia = normalizedItems.length > 0;
  const firstType = normalizedItems[0]?.type;
  const msgType = firstType || (hasMedia ? 'document' : 'text');

  const sendRes = await sendRichTelegramMessage({
    chatId: targetChatId,
    messageType: msgType,
    title,
    content: content || 'New update',
    mediaUrl: normalizedItems[0]?.url || '',
    mediaItems: normalizedItems,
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
  // Per-bot human-support contact, falling back field by field to the shared contact.
  const helpName = cfg.humanHelp?.name || 'Admissions & Support Team';
  let helpPhone = cfg.humanHelp?.phone || '';
  let helpEmail = cfg.humanHelp?.email || '';
  const helpHandle = cfg.humanHelp?.handle || '';

  if ((!helpPhone || !helpEmail) && typeof messagingKnowledge.extractVerifiedContactDetails === 'function') {
    const verified = await messagingKnowledge.extractVerifiedContactDetails({ workspaceId: wsId }).catch(() => ({}));
    if (!helpPhone && verified?.phone) helpPhone = verified.phone;
    if (!helpEmail && verified?.email) helpEmail = verified.email;
  }

  const contacts = [
    helpName ? `👤 <b>Contact:</b> ${escapeTelegramHtml(helpName)}` : '',
    helpPhone ? `📱 <b>Phone:</b> ${escapeTelegramHtml(helpPhone)}` : '',
    helpEmail ? `✉️ <b>Email:</b> ${escapeTelegramHtml(helpEmail)}` : '',
    helpHandle ? `✈️ <b>Telegram:</b> ${escapeTelegramHtml(helpHandle)}` : ''
  ]
    .filter(Boolean)
    .join('\n');

  const legacyDefault = /^I have flagged this conversation for a human team member\.?\s*(?:Someone will assist you shortly!)?$/i.test(custom);
  const base =
    custom && !legacyDefault
      ? custom
      : `Hello ${escapeTelegramHtml(senderName || 'there')}, your enquiry has been forwarded to our admissions team.`;
  const nextSteps = 'A team member will follow up with you directly in this chat shortly. You can tap <b>Main Menu</b> anytime to resume automated options.';
  return [base, nextSteps, contacts].filter(Boolean).join('\n\n');
}

async function syncTelegramBotCommands(customToken = null, botChannelId = null, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const resolved = !customToken ? await resolveBotChannelRow({ botChannelId, workspaceId: wsId }) : { bot: null };
  const token = (customToken || resolved.bot?.access_token || (await getLegacyBotToken(wsId)) || '').trim();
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

const VIRAJETECH_WELCOME_MESSAGE = [
  'Welcome to VirajeTech! 👋',
  '',
  "I'm the VirajeTech course assistant. I can help you explore our programs, understand course details, and connect with our admissions team.",
  '',
  'How can I help you today?'
].join('\n');

const VIRAJETECH_PORTAL_URL = 'https://virajetechcontent.netlify.app/';

function resolveWelcomeBannerText(configuredWelcome) {
  const clean = String(configuredWelcome || '').trim();
  if (
    !clean
    || /^Hi there! Welcome to our Telegram (course )?assistant\.?/i.test(clean)
    || /^Hello\s*\{?(?:user_)?name\}?!\s*Welcome to/i.test(clean)
    || /Explore our courses, learn about our training programs/i.test(clean)
    || /^Welcome to VirajeTech!\s*(?:👋)?\s+How can we help you today\?/i.test(clean)
  ) {
    return VIRAJETECH_WELCOME_MESSAGE;
  }
  return clean;
}

function formatTelegramReplyHtml(text) {
  const raw = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!raw) return '';
  // Convert markdown bold **...** into clean Telegram HTML <b>...</b> without exposing raw asterisks or HTML injection
  const placeholders = [];
  const withPlaceholders = raw.replace(/<(b|strong|i|em|u|s|code)>([\s\S]*?)<\/\1>/gi, (m, tag, inner) => {
    const idx = placeholders.length;
    placeholders.push(`<${tag.toLowerCase()}>${escapeTelegramHtml(inner)}</${tag.toLowerCase()}>`);
    return `\u0000TAG${idx}\u0000`;
  });
  let formatted = escapeTelegramHtml(withPlaceholders)
    .replace(/\*\*([^*\n]{1,160})\*\*/g, '<b>$1</b>')
    .replace(/__(?!_)([^_\n]{1,160})__/g, '<b>$1</b>')
    .replace(/\bKnowledge Hub\b/gi, 'our course resources');
  formatted = formatted.replace(/\u0000TAG(\d+)\u0000/g, (_m, i) => placeholders[Number(i)] || '');
  return formatted.replace(/\n{3,}/g, '\n\n').trim();
}

function buildUnavailableKnowledgeAnswer(fallbackMessage) {
  const base = String(fallbackMessage || '').trim();
  const safeDefault = "I don't have those exact details right now. Please connect with our admissions team via Talk to Human, or tap Main Menu to explore other options.";
  if (!base || /knowledge hub/i.test(base)) {
    return safeDefault;
  }
  return base;
}

function extractFollowUpTopicTerms(history = [], currentQuestion = '') {
  if (!Array.isArray(history) || history.length === 0) return '';
  const currentLower = String(currentQuestion || '').toLowerCase();
  const stop = new Set([
    'what', 'when', 'where', 'which', 'who', 'why', 'how', 'is', 'are', 'was', 'were',
    'the', 'a', 'an', 'and', 'or', 'of', 'to', 'for', 'in', 'on', 'at', 'by', 'with',
    'about', 'tell', 'me', 'you', 'your', 'please', 'can', 'could', 'would', 'do', 'does',
    'it', 'its', 'this', 'that', 'they', 'them', 'those', 'more', 'details', 'info',
    'hi', 'hello', 'hey', 'thanks', 'thank', 'okay', 'ok', 'yes', 'no'
  ]);
  const userTurns = history.filter((m) => m.role === 'user').slice(-2).reverse();
  const terms = [];
  for (const turn of userTurns) {
    const words = (String(turn.content || '').match(/[\p{L}\p{N}]+/gu) || [])
      .map((w) => w.toLowerCase())
      .filter((w) => w.length > 2 && !stop.has(w) && !currentLower.includes(w));
    for (const w of words) {
      if (!terms.includes(w)) terms.push(w);
      if (terms.length >= 4) break;
    }
    if (terms.length >= 4) break;
  }
  return terms.join(' ');
}

function isLikelyFollowUpQuestion(question, history = []) {
  if (!Array.isArray(history) || history.length === 0) return false;
  const text = String(question || '').trim();
  if (!text) return false;
  return /\b(it|its|this|that|they|them|those|same|more|above|duration|fees?|cost|price|pricing|syllabus|curriculum|modules?|eligib\w*|prerequisites?|timings?|schedule|batch|batches|online|live|certificat\w*|internship|placement|payment|installments?|instalments?|enrol\w*|admission)\b/i.test(text);
}

async function answerTelegramWithAi(userQuestion, senderName, chatId = null, botChannelId = null, workspaceId = null, telegramUserId = null, options = {}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const cfg = await getBotAiConfig(botChannelId, wsId);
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
    const pastRows = rows[0]?.direction === 'inbound' && String(rows[0]?.message_text || '').trim() === String(userQuestion || '').trim()
      ? rows.slice(1)
      : rows;
    history = pastRows.reverse().map((r) => ({
      role: r.direction === 'outbound' ? 'assistant' : 'user',
      content: r.message_text
    }));
  }

  let retrievedChunks = [];
  const retrievalStartedAt = Date.now();
  try {
    const topicId = options?.topicId || null;
    const result = topicId
      ? await messagingKnowledge.retrieveTopicKnowledge({
          topicId,
          query: userQuestion,
          integration: 'telegram',
          workspaceId: wsId,
          channelId: botChannelId || null,
          limit: 12
        })
      : await messagingKnowledge.retrieveMessagingKnowledge({
          query: userQuestion,
          integration: 'telegram',
          workspaceId: wsId,
          channelId: botChannelId || null,
          limit: 8
        });
    retrievedChunks = result?.chunks || [];

    if (!topicId && isLikelyFollowUpQuestion(userQuestion, history)) {
      const topicTerms = extractFollowUpTopicTerms(history, userQuestion);
      if (topicTerms) {
        const contextualResult = await messagingKnowledge.retrieveMessagingKnowledge({
          query: `${topicTerms} ${userQuestion}`.trim(),
          integration: 'telegram',
          workspaceId: wsId,
          channelId: botChannelId || null,
          limit: 8
        }).catch(() => ({ chunks: [] }));
        const contextualChunks = contextualResult?.chunks || [];
        if (contextualChunks.length > 0) {
          const merged = [];
          const seenChunkIds = new Set();
          for (const chunk of [...contextualChunks, ...retrievedChunks]) {
            const key = chunk.id || `${chunk.sourceId || ''}:${chunk.content}`;
            if (!seenChunkIds.has(key)) {
              seenChunkIds.add(key);
              merged.push(chunk);
            }
          }
          retrievedChunks = merged.slice(0, 10);
        }
      }
    }

    logger.info('telegram_knowledge_retrieval_completed', {
      workspaceId: wsId,
      botChannelId: botChannelId || null,
      topicId: topicId || null,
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
    return {
      usedFallback: true,
      fallbackReason: 'knowledge_hub_retrieval_failed',
      answer: buildUnavailableKnowledgeAnswer(cfg.fallbackMessage),
      modelUsed: null
    };
  }

  // Shared course catalog facts and Knowledge Hub links relevant to the question.
  let catalogFacts = '';
  let relevantLinks = [];
  try {
    [catalogFacts, relevantLinks] = await Promise.all([
      courseCatalog.buildCatalogFacts({ workspaceId: wsId, text: userQuestion }),
      courseCatalog.findRelevantLinks({ workspaceId: wsId, text: userQuestion, platform: 'telegram', limit: 3 })
    ]);
  } catch (err) {
    logger.warn('telegram_catalog_context_failed', { workspaceId: wsId, errorCode: err.code || null });
  }
  const hasCatalogContext = relevantLinks.length > 0 || /\n- /.test(catalogFacts);

  if (retrievedChunks.length === 0 && !hasCatalogContext) {
    logger.info('telegram_ai_fallback', {
      workspaceId: wsId,
      botChannelId: botChannelId || null,
      reason: 'question_without_retrieved_knowledge',
      resultCount: 0
    });
    return {
      usedFallback: true,
      fallbackReason: 'question_without_retrieved_knowledge',
      answer: buildUnavailableKnowledgeAnswer(cfg.fallbackMessage),
      modelUsed: null
    };
  }

  if (!options?.topicId && !options?.preferAiAnswer && isBroadCourseQuestion(userQuestion) && retrievedChunks.length > 0) {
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
    .map((chunk) => messagingKnowledge.cleanPdfArtifactText
      ? messagingKnowledge.cleanPdfArtifactText(chunk.content)
      : chunk.content)
    .join('\n\n');
  const catalogText = [
    catalogFacts ? `COURSE CATALOG:\n${catalogFacts}` : '',
    relevantLinks.length > 0 ? `SHAREABLE LINKS:\n${courseCatalog.formatLinksBlock(relevantLinks)}` : ''
  ].filter(Boolean).join('\n\n');
  const combinedKb = wrapUntrustedData(
    'internal_reference_info',
    catalogText ? `${catalogText}\n\n${hubText}` : hubText,
    { maxLength: 7500 }
  );

  const brandTone = (await getSetting('BRAND_TONE', wsId)) || '';

  const systemPrompt = `You are "${cfg.botName}", the official Telegram AI course enquiry advisor for VirajeTech.
Personality: ${cfg.personality}
Response Style: ${cfg.style}${brandTone ? ` | Brand Tone: ${brandTone}` : ''}
Rules:
- Understand natural-language follow-up questions using conversation history.
- Reply in simple, clear, professional English in the user's language unless they ask for another language.
- Keep responses short, well-spaced, and easy to scan on mobile Telegram (2-4 short paragraphs or bullets max, minimal emojis). Never send raw document dumps or huge walls of text.
- Rely strictly on the VERIFIED REFERENCE INFORMATION below for all course details, online classes, company background, and contact details.
- NEVER mention "Knowledge Hub", "chunks", "documents", "PDFs", "database", or internal retrieval processes to the user.
- NEVER invent fees, batch schedules, timings, discounts, certifications, placement guarantees, or contact details not explicitly present below.
- If the user asks about fees/pricing/installments and exact tuition numbers are not explicitly stated, answer ONLY with: "For course fee details, please connect with our admissions team. Our team will help you with the latest fee structure and available payment options."
- If the user asks about class timings/batch schedules and exact schedule times are not explicitly stated, answer ONLY with: "For the latest batch schedules and class timings, please contact our admissions team."
- When the user asks for a link, website, registration/enrolment page, demo, or brochure, include the matching URL from SHAREABLE LINKS (or a course page from COURSE CATALOG) exactly as written, choosing by its "Share when" note. Never invent or alter URLs.
- If the reference information does not contain the answer to the user's question at all, respond ONLY with "[FALLBACK]".

VERIFIED REFERENCE INFORMATION:
${combinedKb}`;

  let result;
  logger.info('telegram_ai_generation_started', {
    workspaceId: wsId,
    botChannelId: botChannelId || null,
    retrievedChunkCount: retrievedChunks.length,
    hasAdditionalKnowledge: Boolean(String(cfg.knowledgeBase || '').trim()),
    provider: cfg.provider || null
  });
  try {
    result = await aiService.generateTelegramChatReply({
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
      answer: buildUnavailableKnowledgeAnswer(cfg.fallbackMessage),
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
      answer: buildUnavailableKnowledgeAnswer(cfg.fallbackMessage),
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
      answer: buildUnavailableKnowledgeAnswer(cfg.fallbackMessage),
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
  const menuItems = !options?.preferAiAnswer && isCourseQuestion(userQuestion)
    ? getCourseMenuItems(retrievedChunks)
    : [];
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
  const brandName = cfg.brandName || cfg.botName || 'SocialManager';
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

const TELEGRAM_MAIN_MENU_ROWS = [
  [
    { text: '📚 Course Details', callback_data: 'menu:course_details' },
    { text: '💰 Fees', callback_data: 'menu:fees_payment' }
  ],
  [
    { text: '💻 Online Classes', callback_data: 'menu:online_classes' },
    { text: '🕒 Class Timings', callback_data: 'menu:class_timings' }
  ],
  [
    { text: '🏢 About Company', callback_data: 'menu:about_company' },
    { text: '👤 Talk to Human', callback_data: 'cmd_human' }
  ],
  [
    { text: '🌐 Explore All Courses', url: VIRAJETECH_PORTAL_URL },
    { text: '🏠 Main Menu', callback_data: 'cmd_menu' }
  ]
];

function buildTelegramMainMenuMarkup(..._markupInputs) {
  return {
    inline_keyboard: TELEGRAM_MAIN_MENU_ROWS.map((row) => row.map((btn) => ({ ...btn })))
  };
}

function buildTelegramPersistentMenuMarkup() {
  return buildTelegramMainMenuMarkup();
}

function addTelegramConversationNavigation(markupInput) {
  const existing = buildTelegramReplyMarkup(markupInput);
  if (existing?.inline_keyboard && existing.inline_keyboard.length > 0) {
    return existing;
  }
  return {
    inline_keyboard: [[
      { text: '🏠 Main Menu', callback_data: 'cmd_menu' },
      { text: '👤 Talk to Human', callback_data: 'cmd_human' }
    ]]
  };
}

// Shared course catalog menu: the workspace's main course categories (AWS, GCP, ...)
// two per row, then the general enquiry options. Every bot of the workspace shows the
// same menu. Falls back to the fixed menu above when no category is set up.
const TELEGRAM_CATALOG_FOOTER_ROWS = [
  [
    { text: '💰 Fees', callback_data: 'menu:fees_payment' },
    { text: '💻 Online Classes', callback_data: 'menu:online_classes' }
  ],
  [
    { text: '🕒 Class Timings', callback_data: 'menu:class_timings' },
    { text: '🏢 About Company', callback_data: 'menu:about_company' }
  ],
  [
    { text: '👤 Talk to Human', callback_data: 'cmd_human' },
    { text: '🌐 Explore All Courses', url: VIRAJETECH_PORTAL_URL }
  ]
];

function buildTelegramCategoryRows(categories = []) {
  const rows = [];
  for (let i = 0; i < categories.length; i += 2) {
    rows.push(categories.slice(i, i + 2).map((c) => ({
      text: truncateUtf8Bytes(`${c.emoji ? `${c.emoji} ` : ''}${c.name}`, 60),
      callback_data: `cat:${c.id}`
    })));
  }
  return rows;
}

async function listTelegramCatalogCategories(workspaceId) {
  try {
    return await courseCatalog.listCategories(workspaceId, { activeOnly: true });
  } catch (err) {
    logger.warn('telegram_catalog_categories_unavailable', { workspaceId, errorCode: err.code || null });
    return [];
  }
}

async function buildWorkspaceMainMenuMarkup(workspaceId) {
  const categories = workspaceId ? await listTelegramCatalogCategories(workspaceId) : [];
  if (categories.length === 0) return buildTelegramMainMenuMarkup();
  return {
    inline_keyboard: [
      ...buildTelegramCategoryRows(categories),
      ...TELEGRAM_CATALOG_FOOTER_ROWS.map((row) => row.map((btn) => ({ ...btn })))
    ]
  };
}

async function getTelegramMainMenuMarkup(_botChannelId, workspaceId = null, _configuredMarkup = null) {
  return buildWorkspaceMainMenuMarkup(workspaceId);
}

/**
 * One step of the shared course catalog flow. Returns { text, replyMarkup, type, ... }
 * or null when the workspace has no catalog (the caller then uses the older flow).
 *   step.kind = 'categories' | 'category' | 'course'
 */
async function buildTelegramCatalogStep(workspaceId, step) {
  const e = escapeTelegramHtml;
  const mainMenuBtn = { text: '🏠 Main Menu', callback_data: 'cmd_menu' };
  if (step.kind === 'categories') {
    const categories = await listTelegramCatalogCategories(workspaceId);
    if (categories.length === 0) return null;
    return {
      type: 'catalog_categories',
      text: 'Please choose a course category:',
      replyMarkup: { inline_keyboard: [...buildTelegramCategoryRows(categories), [mainMenuBtn]] },
      categoriesCount: categories.length
    };
  }

  if (step.kind === 'category') {
    const offerings = await courseCatalog.getCategoryOfferings(workspaceId, step.categoryId);
    if (!offerings) {
      const categories = await listTelegramCatalogCategories(workspaceId);
      if (categories.length === 0) return null;
      return {
        type: 'catalog_category_missing',
        text: 'That course category is no longer available. Please choose another one:',
        replyMarkup: { inline_keyboard: [...buildTelegramCategoryRows(categories), [mainMenuBtn]] }
      };
    }
    const { category, documents, courses, links } = offerings;
    const rows = [];
    for (const doc of documents) {
      rows.push([{ text: truncateUtf8Bytes(`📘 ${doc.title}`, 60), callback_data: `course_src:${doc.sourceId}` }]);
    }
    for (const course of courses) {
      rows.push([{ text: truncateUtf8Bytes(`🎓 ${course.name}`, 60), callback_data: `crs:${course.id}` }]);
    }
    for (const link of links.slice(0, 3)) {
      rows.push([{ text: truncateUtf8Bytes(`🔗 ${link.title}`, 60), url: link.url }]);
    }
    const heading = `<b>${e(`${category.emoji ? `${category.emoji} ` : ''}${category.name}`)}</b>`;
    const intro = category.description ? `\n${e(category.description)}` : '';
    const hasItems = documents.length + courses.length > 0;
    if (!hasItems) rows.push([{ text: '👤 Talk to Human', callback_data: 'cmd_human' }]);
    rows.push([{ text: '⬅️ All Categories', callback_data: 'menu:course_details' }, mainMenuBtn]);
    return {
      type: 'catalog_category',
      categoryId: category.id,
      text: hasItems
        ? `${heading}${intro}\n\nChoose a course to see its details:`
        : `${heading}${intro}\n\nCourse details for ${e(category.name)} are being updated. Our team can share them with you right away.`,
      replyMarkup: { inline_keyboard: rows },
      itemsCount: documents.length + courses.length
    };
  }

  if (step.kind === 'course') {
    const course = await courseCatalog.getCourse(workspaceId, step.courseId);
    if (!course || !course.is_active) {
      return {
        type: 'catalog_course_missing',
        text: 'That course is no longer listed. Please choose another one.',
        replyMarkup: { inline_keyboard: [[{ text: '⬅️ All Categories', callback_data: 'menu:course_details' }, mainMenuBtn]] }
      };
    }
    const lines = [`<b>${e(course.name)}</b>`, `Category: ${e(course.category_name)}`];
    if (course.duration_text) lines.push(`⏱ ${e(course.duration_text)}`);
    lines.push(`💰 Fee: ${e(course.fee_text || 'On request')}`);
    if (course.description) lines.push('', e(course.description));
    const rows = [];
    if (course.page_url) rows.push([{ text: '🌐 View Course Page', url: course.page_url }]);
    if (course.knowledge_source_id) {
      rows.push([{ text: '📄 Course Details & Brochure', callback_data: `course_src:${course.knowledge_source_id}` }]);
    }
    const links = await courseCatalog.listLinks(workspaceId, { activeOnly: true, courseId: course.id }).catch(() => []);
    for (const link of links.slice(0, 3)) {
      rows.push([{ text: truncateUtf8Bytes(`🔗 ${link.title}`, 60), url: link.url }]);
    }
    rows.push([
      { text: truncateUtf8Bytes(`⬅️ Back to ${course.category_name}`, 60), callback_data: `cat:${course.category_id}` },
      mainMenuBtn
    ]);
    return {
      type: 'catalog_course',
      courseId: course.id,
      title: course.name,
      text: lines.join('\n'),
      replyMarkup: { inline_keyboard: rows }
    };
  }
  return null;
}

/** Category named by a typed message such as "aws", "AWS courses" or "Full Stack". */
async function findTypedCatalogCategory(workspaceId, text) {
  const clean = stripLeadingMenuEmoji(text).replace(/\s+(courses?|programs?|training)$/i, '').trim();
  if (!clean || clean.length > 40) return null;
  const categories = await listTelegramCatalogCategories(workspaceId);
  const squashed = clean.toLowerCase().replace(/[^a-z0-9]+/g, '');
  return categories.find((c) => c.name.toLowerCase().replace(/[^a-z0-9]+/g, '') === squashed || c.slug.replace(/-/g, '') === squashed) || null;
}

async function dismissLegacyReplyKeyboardIfNeeded({
  chatId,
  botToken,
  effectiveBotKey,
  participantId,
  wsId,
  cfg,
  simulate = false,
  isStartCmd = false,
  hasPriorOutbound = false
}) {
  if (!chatId || simulate) return false;
  const latestKeyboardEvent = await queryOne(
    `SELECT reply_markup_json
     FROM telegram_messages
     WHERE workspace_id = $1 AND chat_id = $2 AND COALESCE(bot_channel_id, '') = $3
       AND telegram_user_id IS NOT DISTINCT FROM $4
       AND direction = 'outbound'
       AND reply_markup_json IS NOT NULL
       AND (
         jsonb_exists(reply_markup_json, 'keyboard')
         OR jsonb_exists(reply_markup_json, 'remove_keyboard')
       )
     ORDER BY created_at DESC
     LIMIT 1`,
    [wsId, String(chatId), effectiveBotKey, participantId]
  ).catch(() => null);
  const parsed = parseJsonField(latestKeyboardEvent?.reply_markup_json, null);
  if (parsed?.remove_keyboard) return false;
  const hadRecordedReplyKeyboard = Boolean(parsed?.keyboard);
  const returningUserMissingRemoval = !latestKeyboardEvent && isStartCmd && hasPriorOutbound;
  if (!hadRecordedReplyKeyboard && !returningUserMissingRemoval) return false;

  await sendTelegramMessage(chatId, 'Updating menu...', botToken, {
    botChannelId: effectiveBotKey,
    telegramUserId: participantId,
    replyMarkup: { remove_keyboard: true },
    senderName: cfg?.botName,
    simulate,
    workspaceId: wsId
  }).catch(() => {});
  return true;
}

const MENU_TEXT_TO_TOPIC = {
  'course details': 'menu:course_details',
  'courses': 'menu:course_details',
  'back to courses': 'menu:course_details',
  'fees': 'menu:fees_payment',
  'fees & payment': 'menu:fees_payment',
  'fees and payment': 'menu:fees_payment',
  'online classes': 'menu:online_classes',
  'online class': 'menu:online_classes',
  'class timings': 'menu:class_timings',
  'class timing': 'menu:class_timings',
  'timings': 'menu:class_timings',
  'about company': 'menu:about_company',
  'company info': 'menu:about_company',
  'about us': 'menu:about_company',
  'about virajetech': 'menu:about_company',
  'explore all courses': 'menu:explore_all',
  '🌐 explore all courses': 'menu:explore_all',
  'help & support': 'menu:help_support',
  'help and support': 'menu:help_support'
};

const CALLBACK_ALIASES = {
  'course_details': 'menu:course_details',
  'back_to_courses': 'menu:course_details',
  'fees': 'menu:fees_payment',
  'fees_payment': 'menu:fees_payment',
  'online_classes': 'menu:online_classes',
  'class_timings': 'menu:class_timings',
  'about_company': 'menu:about_company',
  'explore_all': 'menu:explore_all',
  'help_support': 'menu:help_support',
  'human': 'cmd_human',
  'start': 'cmd_start',
  'menu': 'cmd_menu',
  'main_menu': 'cmd_menu',
  'back_to_main': 'cmd_menu',
  'help': 'cmd_help'
};

function mapTelegramCallbackText(data, buttonLabel = null) {
  const raw = String(data || '').trim();
  if (/^(course_src|course_pdf|cat|crs):[0-9a-f-]{36}$/i.test(raw)) {
    return raw;
  }
  const normalized = CALLBACK_ALIASES[raw.toLowerCase()] || raw;
  if (normalized === 'course_topic:counsellor') return '/human';
  const selectedTopic = getCourseTopicQuery(normalized);
  if (selectedTopic) return selectedTopic;
  if (normalized === 'cmd_start') return '/start';
  if (normalized === 'menu:main' || normalized === 'cmd_menu') return '/menu';
  if (normalized === 'menu:explore_all') return '🌐 Explore All Courses';
  if (normalized === 'menu:courses' || normalized === 'menu:topics') return 'Course Details';
  if (TELEGRAM_TOPIC_DEFINITIONS[normalized]) {
    return TELEGRAM_TOPIC_DEFINITIONS[normalized].promptQuery;
  }
  if (normalized === 'cmd_human') return '/human';
  if (normalized === 'cmd_help') return '/help';
  if (normalized.startsWith('cmd_')) return `/${normalized.slice(4)}`;

  const labelMenu = buttonLabel ? mapTelegramMenuText(buttonLabel) : null;
  if (labelMenu) return labelMenu;
  const textMenu = mapTelegramMenuText(normalized);
  if (textMenu) return textMenu;
  if (buttonLabel && String(buttonLabel).trim()) return String(buttonLabel).trim();
  if (/^[a-z0-9]+([_-][a-z0-9]+)+$/i.test(normalized)) {
    return normalized.replace(/[_-]+/g, ' ');
  }
  return normalized;
}

function stripLeadingMenuEmoji(text) {
  return String(text || '').trim().toLocaleLowerCase().replace(/^[^\p{L}\p{N}/]+/gu, '').trim();
}

function mapTelegramMenuText(text) {
  const raw = String(text || '').trim().toLocaleLowerCase();
  const clean = stripLeadingMenuEmoji(raw);
  if (clean === 'talk to human' || clean === 'talk to a human') return '/human';
  if (clean === 'main menu' || clean === 'back to main menu') return '/menu';
  if (clean === 'help') return '/help';
  if (clean === 'course details' || clean === 'back to courses') return 'Course Details';
  if (clean === 'explore all courses') return '🌐 Explore All Courses';
  const topicId = MENU_TEXT_TO_TOPIC[raw] || MENU_TEXT_TO_TOPIC[clean];
  if (topicId && TELEGRAM_TOPIC_DEFINITIONS[topicId]) {
    return TELEGRAM_TOPIC_DEFINITIONS[topicId].promptQuery;
  }
  return null;
}

function resolveTelegramMenuTopicId({ callbackData = null, text = '', buttonLabel = null } = {}) {
  const rawCb = String(callbackData || '').trim();
  const normCb = CALLBACK_ALIASES[rawCb.toLowerCase()] || rawCb;
  if (normCb === 'menu:explore_all' || TELEGRAM_TOPIC_DEFINITIONS[normCb]) return normCb;

  const cleanLabel = stripLeadingMenuEmoji(buttonLabel);
  if (MENU_TEXT_TO_TOPIC[cleanLabel]) return MENU_TEXT_TO_TOPIC[cleanLabel];

  const cleanText = stripLeadingMenuEmoji(text);
  if (MENU_TEXT_TO_TOPIC[cleanText]) return MENU_TEXT_TO_TOPIC[cleanText];
  return null;
}

function findInlineButtonLabel(replyMarkup, callbackData) {
  const rows = replyMarkup?.inline_keyboard;
  if (!Array.isArray(rows) || !callbackData) return null;
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    for (const btn of row) {
      if (btn && btn.callback_data === callbackData && btn.text) {
        return String(btn.text).trim();
      }
    }
  }
  return null;
}

async function acknowledgeTelegramCallback(token, callbackQuery, updateId = null) {
  if (!callbackQuery?.id) return;
  if (!token) {
    logger.warn('telegram_callback_ack_failed', {
      updateId: updateId || null,
      error: 'Bot token is unavailable'
    });
    return;
  }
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

async function handleIncomingTelegramMessage({ chatId, botChannelId = '', username, firstName, lastName, telegramUserId = null, text, messageId, source = 'bot_direct', workspaceId = null, callbackData = null, buttonLabel = null, deliveryTracker = null }) {
  if (!chatId || !text) {
    logger.info('telegram_inbound_ignored', { reason: 'missing_chat_or_text', botChannelId: botChannelId || null });
    return null;
  }

  const sendTrackedReply = async (targetChatId, replyText, token, opts = {}) => {
    const out = await sendTelegramMessage(targetChatId, replyText, token, opts);
    if (deliveryTracker) deliveryTracker.replySent = true;
    return out;
  };

  const botKey = botChannelId ? String(botChannelId) : '';
  const wsId = getCurrentWorkspaceId(workspaceId);
  const botRow = (await resolveBotChannelRow({ botChannelId: botKey || null, workspaceId: wsId })).bot;
  if (botKey && !botRow) {
    logger.warn('telegram_inbound_ignored', { reason: 'bot_not_found_in_workspace', botChannelId: botKey, workspaceId: wsId });
    return { status: 'bot_not_found' };
  }
  const effectiveBotKey = botKey || (botRow ? String(botRow.id) : '');
  const participantId = telegramUserId ? String(telegramUserId) : null;
  const legacyToken = !effectiveBotKey && !botRow ? (await getLegacyBotToken(wsId) || '').trim() : '';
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

  const priorOutbound = await queryOne(
    `SELECT id FROM telegram_messages
     WHERE workspace_id = $1 AND chat_id = $2 AND COALESCE(bot_channel_id, '') = $3
       AND telegram_user_id IS NOT DISTINCT FROM $4
       AND direction = 'outbound'
     LIMIT 1`,
    [wsId, String(chatId), effectiveBotKey, participantId]
  );
  const shouldShowWelcomeBanner = isNewLead || !priorOutbound;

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
  const topicId = resolveTelegramMenuTopicId({ callbackData, text: trimmed, buttonLabel });
  const mappedText = mapTelegramMenuText(trimmed) || trimmed;

  await dismissLegacyReplyKeyboardIfNeeded({
    chatId,
    botToken,
    effectiveBotKey,
    participantId,
    wsId,
    cfg,
    simulate: source === 'simulator',
    isStartCmd: /^\/(start|menu)\b/i.test(mappedText),
    hasPriorOutbound: Boolean(priorOutbound)
  });

  if (mappedText.startsWith('/')) {
    const cmdToken = mappedText.split(/\s+/)[0].split('@')[0].slice(1).toLowerCase();
    const cmdRow = await queryOne(
      `SELECT * FROM telegram_commands
       WHERE workspace_id = $1 AND LOWER(command) = $2 AND is_active = 1 AND (bot_channel_id = $3 OR COALESCE(bot_channel_id, '') = '')
       ORDER BY CASE WHEN bot_channel_id = $3 THEN 0 ELSE 1 END
       LIMIT 1`,
      [wsId, cmdToken, effectiveBotKey]
    );

    if (cmdToken === 'start' || cmdToken === 'menu') {
      await execute('UPDATE telegram_leads SET bot_paused = 0 WHERE id = $1', [lead.id]);
      const baseWelcome = await renderCommandResponse(
        resolveWelcomeBannerText(cfg.welcomeMessage),
        fullName,
        effectiveBotKey,
        wsId
      );
      const responseText = cmdToken === 'menu'
        ? 'Please select an option below to get started.'
        : baseWelcome;
      const replyMarkup = await buildWorkspaceMainMenuMarkup(wsId);
      await sendTrackedReply(chatId, responseText, botToken, {
        botChannelId: effectiveBotKey,
        telegramUserId: participantId,
        replyMarkup,
        senderName: cfg.botName,
        simulate: source === 'simulator',
        workspaceId: wsId
      });
      await logAutomationExecution({
        workspaceId: wsId,
        ruleName: `${cfg.botName} /${cmdToken}`,
        platform: 'telegram',
        triggerType: 'telegram_command',
        inputContent: trimmed,
        authorName: fullName,
        outputContent: responseText,
        actionTaken: 'start_menu',
        status: 'success'
      });
      return { type: 'start_menu', command: cmdToken, reply: responseText, leadId: lead.id };
    }

    if (cmdToken === 'help') {
      await execute('UPDATE telegram_leads SET bot_paused = 0 WHERE id = $1', [lead.id]);
      const rawHelpText = String(cmdRow?.response_text || '');
      const isGenericDefaultHelp = !rawHelpText
        || rawHelpText.startsWith('Available commands:\n/start - Welcome message')
        || rawHelpText.startsWith('Here is what I can help with:\n• Answer questions using our knowledge base')
        || rawHelpText.startsWith('Here is what I can help you with using the service menu below:');
      const customHelp = !isGenericDefaultHelp
        ? await renderCommandResponse(rawHelpText, fullName, effectiveBotKey, wsId)
        : null;
      const helpText = customHelp || `Hi ${fullName}! Use any button below (Course Details, Fees, Online Classes, Class Timings, About Company, Talk to Human, Explore All Courses, or Main Menu), or type any question directly.`;
      const replyMarkup = await buildWorkspaceMainMenuMarkup(wsId);
      await sendTrackedReply(chatId, helpText, botToken, {
        botChannelId: effectiveBotKey,
        telegramUserId: participantId,
        replyMarkup,
        senderName: cfg.botName,
        simulate: source === 'simulator',
        workspaceId: wsId
      });
      await logAutomationExecution({
        workspaceId: wsId,
        ruleName: `${cfg.botName} /help`,
        platform: 'telegram',
        triggerType: 'telegram_command',
        inputContent: trimmed,
        authorName: fullName,
        outputContent: helpText,
        actionTaken: 'command_reply',
        status: 'success'
      });
      return { type: 'command', command: 'help', reply: helpText, leadId: lead.id };
    }

    if (cmdToken === 'human') {
      const escalationReply = await getHumanEscalationMessage(fullName, effectiveBotKey, wsId);
      await execute("UPDATE telegram_leads SET status = 'escalated', bot_paused = 1, updated_at = NOW() WHERE id = $1", [lead.id]);
      await sendTrackedReply(chatId, escalationReply, botToken, {
        botChannelId: effectiveBotKey,
        telegramUserId: participantId,
        replyMarkup: { inline_keyboard: [[{ text: '🏠 Main Menu', callback_data: 'cmd_menu' }]] },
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

    if (cmdToken === 'stopjobs' || cmdToken === 'startjobs') {
      const stopping = cmdToken === 'stopjobs';
      await require('./dailyJobs/leads').setLeadOptOut(wsId, chatId, stopping);
      const responseText = stopping
        ? 'You will not get daily job updates any more. Send /startjobs if you want them again.'
        : 'Daily job updates are on. Send /stopjobs to stop them at any time.';
      await sendTrackedReply(chatId, responseText, botToken, {
        botChannelId: effectiveBotKey,
        telegramUserId: participantId,
        senderName: cfg.botName,
        simulate: source === 'simulator',
        workspaceId: wsId
      });
      return { type: 'command', command: cmdToken, reply: responseText, leadId: lead.id };
    }

    if (cmdRow) {
      const responseText = await renderCommandResponse(cmdRow.response_text, fullName, effectiveBotKey, wsId);
      const parsedMarkup = parseJsonField(cmdRow.reply_markup_json, null);
      const replyMarkup = cfg.autoWelcomeMenu
        ? addTelegramConversationNavigation(parsedMarkup)
        : parsedMarkup;
      await sendTrackedReply(chatId, responseText, botToken, {
        botChannelId: effectiveBotKey,
        telegramUserId: participantId,
        replyMarkup,
        senderName: cfg.botName,
        simulate: source === 'simulator',
        workspaceId: wsId
      });
      await logAutomationExecution({
        workspaceId: wsId,
        ruleName: `${cfg.botName} /${cmdRow.command}`,
        platform: 'telegram',
        triggerType: 'telegram_command',
        inputContent: trimmed,
        authorName: fullName,
        outputContent: responseText,
        actionTaken: 'command_reply',
        status: 'success'
      });
      return { type: 'command', command: cmdRow.command, reply: responseText, leadId: lead.id };
    }
  }

  const coursePdfMatch = String(callbackData || trimmed).trim().match(/^course_pdf:([0-9a-f-]{36})$/i);
  const courseSrcMatch = String(callbackData || trimmed).trim().match(/^course_src:([0-9a-f-]{36})$/i);
  const catalogCategoryMatch = String(callbackData || trimmed).trim().match(/^cat:([0-9a-f-]{36})$/i);
  const catalogCourseMatch = String(callbackData || trimmed).trim().match(/^crs:([0-9a-f-]{36})$/i);
  const typedCatalogCategory = !topicId && !callbackData && !catalogCategoryMatch && !catalogCourseMatch
    ? await findTypedCatalogCategory(wsId, mappedText).catch(() => null)
    : null;
  const isCatalogAction = Boolean(catalogCategoryMatch || catalogCourseMatch || typedCatalogCategory);
  const isInlineButton = source === 'inline_button';
  const isGreeting = !topicId && !coursePdfMatch && !courseSrcMatch && !isCatalogAction && /^(hi+|hello+|hey+|good morning|good afternoon|good evening|howdy|namaste|menu|options|start over)(\s+(there|bot|team|assistant))?[!. ,]*$/i.test(mappedText);
  const isMenuAction = isInlineButton || Boolean(topicId) || isGreeting || Boolean(coursePdfMatch) || Boolean(courseSrcMatch) || isCatalogAction;
  if (!cfg.autoReplyEnabled || (lead.bot_paused === 1 && !isMenuAction)) {
    logger.info('telegram_inbound_ignored', {
      reason: lead.bot_paused === 1 ? 'bot_paused' : 'auto_reply_disabled',
      botChannelId: effectiveBotKey,
      chatId: String(chatId),
      workspaceId: wsId
    });
    return { status: lead.bot_paused === 1 ? 'bot_paused_human_handoff' : 'received_no_autoreply', leadId: lead.id };
  }
  if (lead.bot_paused === 1 && isMenuAction) {
    await execute("UPDATE telegram_leads SET bot_paused = 0, updated_at = NOW() WHERE id = $1", [lead.id]);
  }

  if (!topicId && !coursePdfMatch && !courseSrcMatch && !isCatalogAction && await isHumanEscalationRequested(mappedText, effectiveBotKey, wsId)) {
    const escalationReply = await getHumanEscalationMessage(fullName, effectiveBotKey, wsId);
    await execute("UPDATE telegram_leads SET status = 'escalated', bot_paused = 1, updated_at = NOW() WHERE id = $1", [lead.id]);
    await sendTrackedReply(chatId, escalationReply, botToken, {
      botChannelId: effectiveBotKey,
      telegramUserId: participantId,
      replyMarkup: { inline_keyboard: [[{ text: '🏠 Main Menu', callback_data: 'cmd_menu' }]] },
      senderName: `${cfg.botName} (Handoff)`,
      simulate: source === 'simulator',
      workspaceId: wsId
    });
    await execute('UPDATE telegram_messages SET is_escalated = 1, escalated_reason = $1 WHERE id = $2', ['Human keyword detected', rawMsgId]);
    await logActivity('telegram', 'telegram_escalation', 'success', `[${cfg.botName}] Escalated Telegram chat ${chatId} (${fullName}) to human contact`, wsId);
    await createNotification(
      `Telegram Human Handoff (${cfg.botName}): ${fullName}`,
      `User asked: "${trimmed.slice(0, 80)}"`,
      'telegram',
      'warning',
      'telegram',
      String(chatId),
      null,
      wsId
    );
    return { type: 'escalated', reply: escalationReply, leadId: lead.id, leadStatus: 'escalated' };
  }

  if (isGreeting) {
    const isMenuShortcut = /^(menu|options|start over)$/i.test(mappedText);
    const greetingText = !isMenuShortcut && shouldShowWelcomeBanner
      ? await renderCommandResponse(resolveWelcomeBannerText(cfg.welcomeMessage), fullName, effectiveBotKey, wsId)
      : isMenuShortcut
        ? 'Please select an option below to get started.'
        : `Hi ${fullName}! How can I help you today? Feel free to choose an option below or type your question.`;
    const menuMarkup = isMenuShortcut || shouldShowWelcomeBanner
      ? await buildWorkspaceMainMenuMarkup(wsId)
      : addTelegramConversationNavigation(null);
    await sendTrackedReply(chatId, greetingText, botToken, {
      botChannelId: effectiveBotKey,
      telegramUserId: participantId,
      replyMarkup: menuMarkup,
      senderName: cfg.botName,
      simulate: source === 'simulator',
      workspaceId: wsId
    });
    await execute("UPDATE telegram_leads SET status = 'contacted', updated_at = NOW() WHERE id = $1 AND status = 'new'", [lead.id]);
    await logAutomationExecution({
      workspaceId: wsId,
      ruleName: `${cfg.botName} Welcome Menu`,
      platform: 'telegram',
      triggerType: 'telegram_dm',
      inputContent: text,
      authorName: fullName,
      outputContent: greetingText,
      actionTaken: 'welcome_menu',
      status: 'success'
    });
    return { type: 'welcome_menu', reply: greetingText, leadId: lead.id };
  }

  // Explore All Courses URL card
  if (topicId === 'menu:explore_all') {
    const portalMsg = 'Browse our full course catalog and program details on the VirajeTech portal:';
    const portalMarkup = {
      inline_keyboard: [
        [{ text: 'Explore All Courses', url: VIRAJETECH_PORTAL_URL }],
        [{ text: '🏠 Main Menu', callback_data: 'cmd_menu' }]
      ]
    };
    await sendTrackedReply(chatId, portalMsg, botToken, {
      botChannelId: effectiveBotKey,
      telegramUserId: participantId,
      replyMarkup: portalMarkup,
      senderName: cfg.botName,
      simulate: source === 'simulator',
      workspaceId: wsId
    });
    await execute("UPDATE telegram_leads SET status = 'contacted', updated_at = NOW() WHERE id = $1 AND status = 'new'", [lead.id]);
    return { type: 'explore_all', reply: portalMsg, leadId: lead.id };
  }

  // Course PDF direct delivery callback
  if (coursePdfMatch) {
    const sourceId = coursePdfMatch[1];
    const course = typeof messagingKnowledge.getKnowledgeCourseById === 'function'
      ? await messagingKnowledge.getKnowledgeCourseById({ workspaceId: wsId, sourceId })
      : null;
    const navMarkup = {
      inline_keyboard: [[
        { text: '⬅️ Back to Courses', callback_data: 'menu:course_details' },
        { text: '🏠 Main Menu', callback_data: 'cmd_menu' }
      ]]
    };

    if (!course || !course.pdfAvailable) {
      const errReply = 'Sorry, the brochure PDF for this course is currently unavailable. Please choose another course or contact our admissions team.';
      await sendTelegramMessage(chatId, errReply, botToken, {
        botChannelId: effectiveBotKey,
        telegramUserId: participantId,
        replyMarkup: navMarkup,
        senderName: cfg.botName,
        simulate: source === 'simulator',
        workspaceId: wsId
      });
      return { type: 'course_pdf_unavailable', sourceId, reply: errReply, leadId: lead.id };
    }

    const { pdfAccess } = course;
    const isSimulated = source === 'simulator' || !botToken || /^(sim_|test_)/i.test(String(chatId));
    if (isSimulated) {
      const simDocId = `tg_doc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      await execute(
        `INSERT INTO telegram_messages (id, workspace_id, chat_id, bot_channel_id, direction, sender_name, message_text, status, is_escalated, message_type, reply_markup_json, telegram_user_id)
         VALUES ($1,$2,$3,$4,'outbound',$5,$6,'simulated',0,'document',$7::jsonb,$8)`,
        [simDocId, wsId, String(chatId), effectiveBotKey, cfg.botName, `${course.title} (${pdfAccess.fileName})`, JSON.stringify(navMarkup), participantId]
      );
      return { type: 'course_pdf_sent', sourceId, fileName: pdfAccess.fileName, simulated: true, leadId: lead.id };
    }

    let docResData = null;
    if (pdfAccess.driver === 'local' && pdfAccess.filePath) {
      const buffer = fs.readFileSync(pdfAccess.filePath);
      const blob = new Blob([buffer], { type: 'application/pdf' });
      const formData = new FormData();
      formData.append('chat_id', String(chatId));
      formData.append('document', blob, pdfAccess.fileName);
      formData.append('caption', `📄 ${course.title} — Official Course Brochure`);
      formData.append('reply_markup', JSON.stringify(navMarkup));
      const docRes = await fetch(`${TG_API_BASE}/bot${botToken}/sendDocument`, { method: 'POST', body: formData });
      docResData = await docRes.json().catch(() => ({}));
      if (!docRes.ok || !docResData.ok) {
        logger.error('telegram_document_send_failed', {
          botChannelId: effectiveBotKey || null,
          sourceId,
          statusCode: docRes.status,
          error: docResData.description || `HTTP ${docRes.status}`
        });
        const politeErr = 'Unable to send this course brochure right now. Please try again or contact our admissions team.';
        await sendTelegramMessage(chatId, politeErr, botToken, {
          botChannelId: effectiveBotKey,
          telegramUserId: participantId,
          replyMarkup: navMarkup,
          senderName: cfg.botName,
          workspaceId: wsId
        });
        return { type: 'course_pdf_failed', sourceId, reply: politeErr, leadId: lead.id };
      }
    } else if (pdfAccess.signedUrl) {
      const docRes = await fetch(`${TG_API_BASE}/bot${botToken}/sendDocument`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: String(chatId),
          document: pdfAccess.signedUrl,
          caption: `📄 ${course.title} — Official Course Brochure`,
          reply_markup: navMarkup
        })
      });
      docResData = await docRes.json().catch(() => ({}));
      if (!docRes.ok || !docResData.ok) {
        throw new Error(docResData.description || `Telegram sendDocument failed (HTTP ${docRes.status})`);
      }
    }

    const docMsgId = String(docResData?.result?.message_id || `tg_doc_${Date.now()}`);
    if (deliveryTracker) deliveryTracker.replySent = true;
    await execute(
      `INSERT INTO telegram_messages (id, workspace_id, chat_id, bot_channel_id, direction, sender_name, message_text, status, is_escalated, message_type, reply_markup_json, telegram_user_id)
       VALUES ($1,$2,$3,$4,'outbound',$5,$6,'delivered',0,'document',$7::jsonb,$8)
       ON CONFLICT (id) DO NOTHING`,
      [docMsgId, wsId, String(chatId), effectiveBotKey, cfg.botName, `${course.title} (${pdfAccess.fileName})`, JSON.stringify(navMarkup), participantId]
    ).catch(() => {});
    logger.info('telegram_document_sent', {
      botChannelId: effectiveBotKey || null,
      workspaceId: wsId,
      chatId: String(chatId),
      sourceId,
      fileName: pdfAccess.fileName,
      messageId: docMsgId
    });
    return { type: 'course_pdf_sent', sourceId, fileName: pdfAccess.fileName, messageId: docMsgId, leadId: lead.id };
  }

  // Shared course catalog: Course Details -> categories, category -> its courses, course card
  if (topicId === 'menu:course_details' || isCatalogAction) {
    const step = catalogCourseMatch
      ? { kind: 'course', courseId: catalogCourseMatch[1] }
      : catalogCategoryMatch
        ? { kind: 'category', categoryId: catalogCategoryMatch[1] }
        : typedCatalogCategory
          ? { kind: 'category', categoryId: typedCatalogCategory.id }
          : { kind: 'categories' };
    const catalogReply = await buildTelegramCatalogStep(wsId, step).catch((err) => {
      logger.warn('telegram_catalog_step_failed', { workspaceId: wsId, kind: step.kind, errorCode: err.code || null });
      return null;
    });
    if (catalogReply) {
      await sendTrackedReply(chatId, catalogReply.text, botToken, {
        botChannelId: effectiveBotKey,
        telegramUserId: participantId,
        replyMarkup: catalogReply.replyMarkup,
        senderName: cfg.botName,
        simulate: source === 'simulator',
        workspaceId: wsId
      });
      await execute("UPDATE telegram_leads SET status = 'contacted', updated_at = NOW() WHERE id = $1 AND status = 'new'", [lead.id]);
      const { text: catalogText, replyMarkup: _catalogMarkup, ...catalogMeta } = catalogReply;
      return { ...catalogMeta, reply: catalogText, leadId: lead.id };
    }
  }

  // Dynamic Course Details menu
  if (topicId === 'menu:course_details' && typeof messagingKnowledge.listKnowledgeCourses === 'function') {
    const courses = await messagingKnowledge.listKnowledgeCourses({
      workspaceId: wsId,
      channelId: effectiveBotKey || null,
      integration: 'telegram'
    });
    if (courses.length > 0) {
      const rows = [];
      for (const course of courses) {
        rows.push([{ text: `📘 ${course.shortButtonTitle || course.title}`, callback_data: `course_src:${course.sourceId}` }]);
      }
      rows.push([
        { text: '⬅️ Back to Main Menu', callback_data: 'cmd_menu' }
      ]);
      const menuText = 'Please select a course to view its details.';
      await sendTrackedReply(chatId, menuText, botToken, {
        botChannelId: effectiveBotKey,
        telegramUserId: participantId,
        replyMarkup: { inline_keyboard: rows },
        senderName: cfg.botName,
        simulate: source === 'simulator',
        workspaceId: wsId
      });
      await execute("UPDATE telegram_leads SET status = 'contacted', updated_at = NOW() WHERE id = $1 AND status = 'new'", [lead.id]);
      return { type: 'course_menu', coursesCount: courses.length, reply: menuText, leadId: lead.id };
    }
  }

  // Individual Course Selection (via inline callback course_src:<uuid> or exact course name text)
  let matchedCourseId = courseSrcMatch ? courseSrcMatch[1] : null;
  if (!matchedCourseId && !topicId && typeof messagingKnowledge.listKnowledgeCourses === 'function') {
    const cleanInput = mappedText.toLowerCase();
    const allCourses = await messagingKnowledge.listKnowledgeCourses({
      workspaceId: wsId,
      channelId: effectiveBotKey || null,
      integration: 'telegram'
    });
    const exactMatch = allCourses.find((c) => {
      const titleLower = c.title.toLowerCase();
      return cleanInput === titleLower
        || (c.shortButtonTitle && cleanInput === c.shortButtonTitle.toLowerCase());
    });
    if (exactMatch) matchedCourseId = exactMatch.sourceId;
  }

  if (matchedCourseId && typeof messagingKnowledge.getKnowledgeCourseById === 'function') {
    const course = await messagingKnowledge.getKnowledgeCourseById({
      workspaceId: wsId,
      sourceId: matchedCourseId
    });
    if (course) {
      const sourceCategory = await courseCatalog.getSourceCategory(wsId, course.sourceId).catch(() => null);
      if (sourceCategory && course.title.toLowerCase().replace(/[^a-z0-9]+/g, '') === sourceCategory.name.toLowerCase().replace(/[^a-z0-9]+/g, '')) {
        // Brochure header only names the category (e.g. "CERTIFIED AWS PROGRAM"): use the file name.
        course.title = courseCatalog.titleFromFileName(course.sourceName, course.title);
      }
      const lines = [
        `<b>${course.title}</b>`,
        '',
        `<b>Overview</b>\n${course.overview}`
      ];
      if (Array.isArray(course.topics) && course.topics.length > 0) {
        lines.push('', '<b>Key Topics Covered</b>', ...course.topics.map((t) => `• ${t}`));
      }
      if (Array.isArray(course.outcomes) && course.outcomes.length > 0) {
        lines.push('', '<b>What You Will Gain</b>', ...course.outcomes.map((o) => `• ${o}`));
      }
      if (!course.pdfAvailable) {
        lines.push('', 'Note: Course PDF brochure is temporarily unavailable. Contact admissions for a copy.');
      }

      const inlineRows = [];
      if (course.pdfAvailable) {
        inlineRows.push([{ text: '📄 Download Course PDF', callback_data: `course_pdf:${course.sourceId}` }]);
      }
      inlineRows.push([
        sourceCategory
          ? { text: truncateUtf8Bytes(`⬅️ Back to ${sourceCategory.name}`, 60), callback_data: `cat:${sourceCategory.id}` }
          : { text: '⬅️ Back to Courses', callback_data: 'menu:course_details' },
        { text: '🏠 Main Menu', callback_data: 'cmd_menu' }
      ]);

      const courseReply = lines.join('\n');
      await sendTrackedReply(chatId, courseReply, botToken, {
        botChannelId: effectiveBotKey,
        telegramUserId: participantId,
        replyMarkup: { inline_keyboard: inlineRows },
        senderName: cfg.botName,
        simulate: source === 'simulator',
        workspaceId: wsId
      });
      await execute("UPDATE telegram_leads SET status = 'contacted', updated_at = NOW() WHERE id = $1 AND status = 'new'", [lead.id]);
      return { type: 'course_details', sourceId: course.sourceId, title: course.title, pdfAvailable: course.pdfAvailable, reply: courseReply, leadId: lead.id };
    }
  }

  // Fees handler — use verified tuition fees only if documented, otherwise exact admissions referral
  if (topicId === 'menu:fees_payment') {
    const feeSearch = await messagingKnowledge.retrieveTopicKnowledge({
      topicId: 'menu:fees_payment',
      query: mappedText,
      integration: 'telegram',
      workspaceId: wsId,
      channelId: effectiveBotKey || null,
      limit: 10
    }).catch(() => ({ chunks: [] }));
    const hasExplicitFees = typeof messagingKnowledge.hasExplicitFeeAmounts === 'function'
      ? messagingKnowledge.hasExplicitFeeAmounts(feeSearch?.chunks || [])
      : false;

    if (!hasExplicitFees) {
      const contacts = typeof messagingKnowledge.extractVerifiedContactDetails === 'function'
        ? await messagingKnowledge.extractVerifiedContactDetails({ workspaceId: wsId })
        : {};
      const lines = [
        '<b>Course Fees & Payment</b>',
        '',
        'For course fee details, please connect with our admissions team. Our team will help you with the latest fee structure and available payment options.'
      ];
      if (contacts.phone || contacts.email) {
        const contactParts = [
          contacts.phone ? `Phone: ${contacts.phone}` : '',
          contacts.email ? `Email: ${contacts.email}` : ''
        ].filter(Boolean);
        lines.push('', ...contactParts);
      }
      const feeText = lines.join('\n');
      await sendTrackedReply(chatId, feeText, botToken, {
        botChannelId: effectiveBotKey,
        telegramUserId: participantId,
        replyMarkup: addTelegramConversationNavigation(null),
        senderName: cfg.botName,
        simulate: source === 'simulator',
        workspaceId: wsId
      });
      await execute("UPDATE telegram_leads SET status = 'contacted', updated_at = NOW() WHERE id = $1 AND status = 'new'", [lead.id]);
      return { type: 'fees_admissions', reply: feeText, leadId: lead.id };
    }
  }

  // Class Timings handler — use verified schedules only, never invent clock timings
  if (topicId === 'menu:class_timings') {
    const timingSearch = await messagingKnowledge.retrieveTopicKnowledge({
      topicId: 'menu:class_timings',
      query: mappedText,
      integration: 'telegram',
      workspaceId: wsId,
      channelId: effectiveBotKey || null,
      limit: 10
    }).catch(() => ({ chunks: [] }));
    const hasTimings = typeof messagingKnowledge.hasExplicitClassTimings === 'function'
      ? messagingKnowledge.hasExplicitClassTimings(timingSearch?.chunks || [])
      : false;

    if (!hasTimings) {
      const contacts = typeof messagingKnowledge.extractVerifiedContactDetails === 'function'
        ? await messagingKnowledge.extractVerifiedContactDetails({ workspaceId: wsId })
        : {};
      const lines = [
        '<b>Class Timings & Batch Schedules</b>',
        '',
        'For the latest batch schedules and class timings, please contact our admissions team.'
      ];
      if (contacts.phone || contacts.email) {
        const contactParts = [
          contacts.phone ? `Phone: ${contacts.phone}` : '',
          contacts.email ? `Email: ${contacts.email}` : ''
        ].filter(Boolean);
        lines.push('', ...contactParts);
      }
      const timingText = lines.join('\n');
      await sendTrackedReply(chatId, timingText, botToken, {
        botChannelId: effectiveBotKey,
        telegramUserId: participantId,
        replyMarkup: addTelegramConversationNavigation(null),
        senderName: cfg.botName,
        simulate: source === 'simulator',
        workspaceId: wsId
      });
      await execute("UPDATE telegram_leads SET status = 'contacted', updated_at = NOW() WHERE id = $1 AND status = 'new'", [lead.id]);
      return { type: 'class_timings_admissions', reply: timingText, leadId: lead.id };
    }
  }

  // About Company handler — prioritize dedicated PostgreSQL Knowledge Hub company/alumni documents
  if (topicId === 'menu:about_company' && typeof messagingKnowledge.listCompanyKnowledgeSources === 'function') {
    const companySources = await messagingKnowledge.listCompanyKnowledgeSources({
      workspaceId: wsId,
      channelId: effectiveBotKey || null,
      integration: 'telegram'
    });
    if (companySources.length > 0) {
      const contacts = typeof messagingKnowledge.extractVerifiedContactDetails === 'function'
        ? await messagingKnowledge.extractVerifiedContactDetails({ workspaceId: wsId }).catch(() => ({}))
        : {};
      const verifiedWebsite = contacts?.website && /virajetech\.com/i.test(contacts.website)
        ? 'http://www.virajetech.com/'
        : (contacts?.website || 'http://www.virajetech.com/');
      const verifiedEmail = contacts?.email || 'info@virajetech.com';
      const verifiedPhone = contacts?.phone || '+91-8618501719';

      const companyReply = [
        '🏢 <b>About VirajeTech</b>',
        '',
        'VirajeTech is a global software development, IT training, and placement company focused on helping individuals build industry-ready technology skills.',
        '',
        '<b>What We Do</b>',
        '• AI & Generative AI Training',
        '• Cloud Computing (AWS, Azure & GCP)',
        '• DevOps and MLOps',
        '• Agentic AI and Automation',
        '• Practical, project-based learning',
        '',
        '<b>Career Support</b>',
        '• Resume preparation',
        '• Mock interviews',
        '• Mentorship',
        '• Placement assistance and HR referrals',
        '',
        '<b>Contact Us</b>',
        `🌐 Website: ${verifiedWebsite}`,
        `📧 Email: ${verifiedEmail}`,
        `📞 Phone: ${verifiedPhone}`
      ].join('\n');

      const aboutMarkup = {
        inline_keyboard: [
          [{ text: '🌐 Visit Our Website', url: 'http://www.virajetech.com/' }],
          [{ text: '📚 Explore All Courses', url: VIRAJETECH_PORTAL_URL }],
          [
            { text: '🏠 Main Menu', callback_data: 'cmd_menu' },
            { text: '👤 Talk to Human', callback_data: 'cmd_human' }
          ]
        ]
      };

      await sendTrackedReply(chatId, companyReply, botToken, {
        botChannelId: effectiveBotKey,
        telegramUserId: participantId,
        replyMarkup: aboutMarkup,
        disableLinkPreview: true,
        senderName: cfg.botName,
        simulate: source === 'simulator',
        workspaceId: wsId
      });
      await execute("UPDATE telegram_leads SET status = 'contacted', updated_at = NOW() WHERE id = $1 AND status = 'new'", [lead.id]).catch(() => {});
      return { type: 'about_company', reply: companyReply, leadId: lead.id };
    }
  }

  const aiResult = await answerTelegramWithAi(mappedText, fullName, chatId, effectiveBotKey, wsId, participantId, {
    topicId,
    preferAiAnswer: true
  });

  let finalAnswer = aiResult.answer;
  if (topicId === 'menu:online_classes' && aiResult.usedFallback) {
    finalAnswer = [
      '<b>Online Classes at VirajeTech</b>',
      '',
      'Our programs are delivered through 100% live instructor-led online training with hands-on labs, real-world capstone projects, guided mentor doubt-clearing, and career placement support.'
    ].join('\n');
  }

  await sendTrackedReply(chatId, finalAnswer, botToken, {
    botChannelId: effectiveBotKey,
    telegramUserId: participantId,
    replyMarkup: addTelegramConversationNavigation(null),
    aiGenerated: !aiResult.usedFallback,
    modelUsed: aiResult.modelUsed,
    senderName: `${cfg.botName} (AI)`,
    simulate: source === 'simulator',
    workspaceId: wsId
  });

  if (aiResult.usedFallback && topicId !== 'menu:online_classes') {
    await execute("UPDATE telegram_leads SET status = 'contacted', updated_at = NOW() WHERE id = $1 AND status = 'new'", [lead.id]);
    await logActivity('telegram', 'telegram_fallback', 'warning', `[${cfg.botName}] Provided unavailable fallback with menu for chat ${chatId} (${fullName})`, wsId);
  } else {
    await execute("UPDATE telegram_leads SET status = 'contacted', updated_at = NOW() WHERE id = $1 AND status = 'new'", [lead.id]);
  }

  await logAutomationExecution({
    workspaceId: wsId,
    ruleName: `${cfg.botName} AI Auto-Reply`,
    platform: 'telegram',
    triggerType: isInlineButton ? 'telegram_callback' : 'telegram_dm',
    inputContent: text,
    authorName: fullName,
    outputContent: finalAnswer,
    actionTaken: aiResult.usedFallback && topicId !== 'menu:online_classes' ? 'fallback_offer_human' : 'ai_reply',
    status: aiResult.usedFallback && topicId !== 'menu:online_classes' ? 'fallback' : 'success'
  });

  return {
    type: aiResult.usedFallback && topicId !== 'menu:online_classes' ? 'human_handoff' : 'ai_answered',
    reply: finalAnswer,
    modelUsed: aiResult.modelUsed,
    leadId: lead.id,
    usedFallback: Boolean(aiResult.usedFallback && topicId !== 'menu:online_classes'),
    fallbackReason: aiResult.fallbackReason || null
  };
}

async function processTelegramUpdate(update, botChannelId = '', customToken = null, botUsernameOverride = null, workspaceId = null) {
  if (!update || typeof update !== 'object') return;
  const resolved = !customToken
    ? await resolveBotChannelRow({ botChannelId: botChannelId || null, workspaceId })
    : { bot: null };
  const effectiveBotChannelId = botChannelId || (resolved.bot?.id ? String(resolved.bot.id) : '');
  const wsId = getCurrentWorkspaceId(workspaceId || resolved.bot?.workspace_id);
  const token = (customToken || resolved.bot?.access_token || (await getLegacyBotToken(wsId)) || '').trim();
  const botUsername = botUsernameOverride || resolved.bot?.username?.replace(/^@/, '') || (await getSetting('TELEGRAM_BOT_USERNAME', wsId));
  const updateType = update.callback_query
    ? 'callback_query'
    : update.channel_post
      ? 'channel_post'
      : update.message
        ? 'message'
        : 'other';
  const incomingChatId = update.callback_query?.message?.chat?.id
    || update.message?.chat?.id
    || update.channel_post?.chat?.id
    || null;

  logger.info('telegram_update_received', {
    botChannelId: effectiveBotChannelId || null,
    botUsername: botUsername || null,
    workspaceId: wsId,
    updateId: update.update_id || null,
    updateType,
    chatId: incomingChatId ? String(incomingChatId) : null
  });

  if (update.callback_query) {
    const cq = update.callback_query;
    await acknowledgeTelegramCallback(token, cq, update.update_id);
    const callbackChatType = cq.message?.chat?.type;
    if (callbackChatType && !['private', 'group', 'supergroup'].includes(callbackChatType)) {
      logger.info('telegram_update_ignored', {
        reason: 'unsupported_callback_chat_type',
        botChannelId: effectiveBotChannelId || null,
        chatType: callbackChatType,
        updateId: update.update_id || null
      });
      return { status: 'ignored_callback_chat_type' };
    }
    if (cq.from?.is_bot) {
      logger.info('telegram_update_ignored', { reason: 'callback_from_bot', botChannelId: effectiveBotChannelId || null });
      return { status: 'ignored_bot_callback' };
    }
    const chatId = cq.message?.chat?.id;
    const dataStr = String(cq.data || '').trim();
    if (chatId && dataStr) {
      const buttonLabel = findInlineButtonLabel(cq.message?.reply_markup, dataStr);
      const mappedQuery = mapTelegramCallbackText(dataStr, buttonLabel);
      const deliveryTracker = { replySent: false };
      try {
        const result = await handleIncomingTelegramMessage({
          chatId,
          botChannelId: effectiveBotChannelId,
          telegramUserId: callbackChatType === 'private' ? null : cq.from?.id,
          username: cq.from?.username,
          firstName: cq.from?.first_name,
          lastName: cq.from?.last_name,
          text: mappedQuery,
          messageId: `cb_${cq.id}`,
          source: 'inline_button',
          workspaceId: wsId,
          callbackData: dataStr,
          buttonLabel,
          deliveryTracker
        });
        logger.info('telegram_message_handler_executed', {
          botChannelId: effectiveBotChannelId || null,
          botUsername: botUsername || null,
          workspaceId: wsId,
          updateId: update.update_id || null,
          chatId: String(chatId),
          source: 'inline_button',
          action: result?.type || result?.status || 'handled',
          usedFallback: Boolean(result?.usedFallback)
        });
        return { status: result?.status === 'duplicate_ignored' ? 'duplicate_ignored' : 'processed_callback' };
      } catch (err) {
        logger.error('telegram_callback_handling_failed', {
          botChannelId: effectiveBotChannelId || null,
          updateId: update.update_id || null,
          errorName: err.name || 'Error',
          replyAlreadySent: deliveryTracker.replySent
        });
        if (!deliveryTracker.replySent) {
          await sendTelegramMessage(
            chatId,
            'Sorry, I had trouble handling that button right now. Please choose an option below or tap "Talk to Human".',
            token,
            {
              botChannelId: effectiveBotChannelId,
              telegramUserId: callbackChatType === 'private' ? null : cq.from?.id,
              replyMarkup: addTelegramConversationNavigation(null),
              workspaceId: wsId
            }
          ).catch(() => {});
        }
        return { status: deliveryTracker.replySent ? 'processed_callback' : 'callback_error_recovered' };
      }
    }
    logger.info('telegram_update_ignored', {
      reason: 'callback_missing_chat_or_data',
      botChannelId: effectiveBotChannelId || null,
      updateId: update.update_id || null
    });
    return { status: 'ignored_callback' };
  }

  if (update.channel_post) {
    logger.info('telegram_update_ignored', {
      reason: 'channel_broadcast',
      botChannelId: effectiveBotChannelId || null,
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
        botChannelId: effectiveBotChannelId || null,
        updateId: update.update_id || null
      });
      return { status: 'ignored_bot_message' };
    }
    const chatType = msg.chat?.type;
    if (!['private', 'group', 'supergroup'].includes(chatType)) {
      logger.info('telegram_update_ignored', {
        reason: 'unsupported_chat_type',
        botChannelId: effectiveBotChannelId || null,
        chatType: chatType || null,
        updateId: update.update_id || null
      });
      return { status: 'ignored_chat_type' };
    }

    const msgDeliveryTracker = { replySent: false };
    try {
      const msgSource = chatType === 'group' || chatType === 'supergroup' ? 'group' : 'bot_direct';
      const result = await handleIncomingTelegramMessage({
        chatId: msg.chat?.id,
        botChannelId: effectiveBotChannelId,
        telegramUserId: chatType === 'private' ? null : from.id,
        username: from.username || msg.chat?.username,
        firstName: from.first_name || msg.chat?.title,
        lastName: from.last_name,
        text: msg.text || msg.caption,
        messageId: `u${update.update_id || 'na'}_m${msg.message_id}`,
        source: msgSource,
        workspaceId: wsId,
        deliveryTracker: msgDeliveryTracker
      });
      logger.info('telegram_message_handler_executed', {
        botChannelId: effectiveBotChannelId || null,
        botUsername: botUsername || null,
        workspaceId: wsId,
        updateId: update.update_id || null,
        chatId: String(msg.chat?.id),
        source: msgSource,
        action: result?.type || result?.status || 'handled',
        usedFallback: Boolean(result?.usedFallback)
      });
      return { status: 'processed' };
    } catch (err) {
      logger.error('telegram_message_handling_failed', {
        botChannelId: effectiveBotChannelId || null,
        updateId: update.update_id || null,
        errorName: err.name || 'Error',
        replyAlreadySent: msgDeliveryTracker.replySent
      });
      if (!msgDeliveryTracker.replySent) {
        await sendTelegramMessage(
          msg.chat?.id,
          'Sorry, I had trouble processing that message. Please choose an option below or tap "Talk to a Human".',
          token,
          {
            botChannelId: effectiveBotChannelId,
            telegramUserId: chatType === 'private' ? null : from.id,
            replyMarkup: addTelegramConversationNavigation(null),
            workspaceId: wsId
          }
        ).catch(() => {});
      }
      return { status: msgDeliveryTracker.replySent ? 'processed' : 'error_recovered' };
    }
  }
  logger.info('telegram_update_ignored', {
    reason: 'unsupported_update_type',
    botChannelId: effectiveBotChannelId || null,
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
      const scheduledMediaItems = parseJsonField(job.media_items_json, []);
      sendRes = await sendRichTelegramMessage({
        chatId: job.chat_id,
        botChannelId: job.bot_channel_id || null,
        destinationId: job.destination_id || null,
        messageType: job.message_type || 'text',
        title: job.title || '',
        content: job.content || '',
        mediaUrl: job.media_url || '',
        mediaItems: scheduledMediaItems,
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
      const scheduledMediaItems = parseJsonField(job.media_items_json, []);
      await execute(
        `INSERT INTO telegram_scheduled_messages (
           workspace_id, bot_channel_id, destination_id, title, chat_id, message_type, content, media_url, media_items_json, link_url,
           disable_link_preview, reply_markup_json, poll_config_json, scheduled_at, repeat_interval, status
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12::jsonb,$13::jsonb,$14::timestamptz + ($15)::interval,$16,'pending')`,
        [
          wsId,
          job.bot_channel_id || null,
          job.destination_id || null,
          job.title,
          job.chat_id,
          job.message_type,
          job.content,
          job.media_url,
          JSON.stringify(scheduledMediaItems),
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

function isHttpPollerEnabled() {
  if (process.env.NODE_ENV === 'test' || process.env.VITEST) return false;
  if (String(process.env.DISABLE_WORKER_POLLERS || '').toLowerCase() === 'true') return false;
  if (process.env.ENABLE_HTTP_POLLER !== undefined && String(process.env.ENABLE_HTTP_POLLER).trim() !== '') {
    return String(process.env.ENABLE_HTTP_POLLER).trim().toLowerCase() === 'true';
  }
  return true;
}

function hasActivePollers() {
  return activePollers.size > 0;
}

function startBotPolling(botRow) {
  if (!botRow || !botRow.access_token) return;
  const botKey = String(botRow.id);
  if (activePollers.has(botKey)) return;

  const meta = parseJsonField(botRow.metadata, {});
  if (meta.deliveryMode === 'webhook') {
    // This bot receives updates through its own webhook; Telegram rejects getUpdates
    // while a webhook is set, so do not poll it.
    logger.info('telegram_poller_skipped', { reason: 'webhook_mode', botChannelId: botKey });
    return;
  }
  const controller = new AbortController();
  const botId = meta.botId ? String(meta.botId) : String(botRow.platform_id || botKey);
  const botUsername = botRow.username ? botRow.username.replace(/^@/, '') : meta.botUsername || null;
  const wsId = getCurrentWorkspaceId(botRow.workspace_id);
  const state = { controller, active: true, botId, botUsername, workspaceId: wsId };
  activePollers.set(botKey, state);

  (async () => {
    let offset = Number(meta.lastUpdateId || 0) || (botKey === 'legacy' ? Number((await getSetting('TELEGRAM_LAST_UPDATE_ID', wsId)) || '0') || 0 : 0);
    logger.info('telegram_poller_started', {
      botChannelId: botKey === 'legacy' ? null : botKey,
      botId,
      botUsername,
      workspaceId: wsId,
      initialOffset: offset
    });
    console.log(`[Telegram Poller] Started for botId=${botId} (@${botUsername || 'unknown'}) offset=${offset}`);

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
          if (!fresh || fresh.status !== 'active' || !fresh.access_token) {
            logger.warn('telegram_poller_stopped', {
              reason: !fresh ? 'bot_not_found' : fresh.status !== 'active' ? 'bot_inactive' : 'token_missing',
              botChannelId: botKey,
              botId,
              botUsername,
              workspaceId: wsId
            });
            break;
          }
          token = fresh.access_token;
        } else {
          token = await getLegacyBotToken(wsId);
          if (!token) {
            logger.warn('telegram_poller_stopped', {
              reason: 'legacy_token_missing',
              botChannelId: null,
              botId,
              botUsername,
              workspaceId: wsId
            });
            break;
          }
        }

        const allowedUpdates = encodeURIComponent(JSON.stringify(['message', 'channel_post', 'callback_query']));
        const url = `${TG_API_BASE}/bot${token}/getUpdates?offset=${offset + 1}&timeout=10&allowed_updates=${allowedUpdates}`;
        const res = await fetch(url, { signal: controller.signal });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          logger.warn(res.status === 409 ? 'telegram_poller_conflict' : 'telegram_poll_request_failed', {
            botChannelId: botKey === 'legacy' ? null : botKey,
            botId,
            botUsername,
            workspaceId: wsId,
            statusCode: res.status,
            error: data.description || `Telegram getUpdates returned HTTP ${res.status}`
          });
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }

        if (Array.isArray(data.result) && data.result.length > 0) {
          for (const update of data.result) {
            try {
              // Same replay key the webhook route uses, so an update is handled once per
              // bot even if a worker restarts before the offset is saved, or if the bot
              // briefly receives the same update over webhook and polling.
              const { registerWebhookEvent } = require('../middleware/webhookSecurity');
              const isFresh = update.update_id === undefined || update.update_id === null
                ? true
                : await registerWebhookEvent('telegram', `tg_${botKey === 'legacy' ? 'default' : botKey}_${update.update_id}`, 24 * 60 * 60 * 1000, wsId);
              if (!isFresh) {
                logger.info('telegram_update_ignored', {
                  reason: 'duplicate_update',
                  botChannelId: botKey === 'legacy' ? null : botKey,
                  updateId: update.update_id
                });
              } else {
                await processTelegramUpdate(update, botKey === 'legacy' ? '' : botKey, token, botUsername, wsId);
              }
            } catch (err) {
              logger.error('telegram_update_processing_failed', {
                botChannelId: botKey === 'legacy' ? null : botKey,
                botId,
                botUsername,
                workspaceId: wsId,
                updateId: update.update_id || null,
                error: err.message
              });
            }

            if (Number(update.update_id) > offset) {
              offset = Number(update.update_id);
              if (botKey === 'legacy') {
                await setSetting('TELEGRAM_LAST_UPDATE_ID', String(offset), wsId);
              } else {
                await execute(
                  `UPDATE channels
                   SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{lastUpdateId}', to_jsonb($1::bigint), true),
                       updated_at = NOW()
                   WHERE id = $2 AND workspace_id = $3`,
                  [offset, botKey, wsId]
                );
              }
            }
          }
        } else {
          await new Promise((r) => setTimeout(r, 50));
        }
      } catch (err) {
        if (err.name === 'AbortError') break;
        logger.warn('telegram_poll_failed', {
          botChannelId: botKey === 'legacy' ? null : botKey,
          botId,
          botUsername,
          workspaceId: wsId,
          error: err.message
        });
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    state.active = false;
    activePollers.delete(botKey);
    logger.info('telegram_poller_stopped', {
      botChannelId: botKey === 'legacy' ? null : botKey,
      botId,
      botUsername,
      workspaceId: wsId
    });
    console.log(`[Telegram Poller] Stopped poller for botId=${botId} (@${botUsername || 'unknown'}).`);
  })();
}

function stopBotPolling(botChannelId) {
  const botKey = String(botChannelId);
  const entry = activePollers.get(botKey);
  if (entry) {
    entry.active = false;
    entry.controller.abort();
    activePollers.delete(botKey);
    logger.info('telegram_poller_stopped', {
      reason: 'manual_stop',
      botChannelId: botKey === 'legacy' ? null : botKey,
      botId: entry.botId || botKey,
      botUsername: entry.botUsername || null,
      workspaceId: entry.workspaceId || null
    });
  }
}

async function startTelegramPolling() {
  const enabled = isHttpPollerEnabled();
  logger.info('telegram_polling_status', {
    enabled,
    enableHttpPollerEnv: process.env.ENABLE_HTTP_POLLER ?? null,
    runEmbeddedWorkerEnv: process.env.RUN_EMBEDDED_WORKER ?? null,
    disableWorkerPollersEnv: process.env.DISABLE_WORKER_POLLERS ?? null
  });
  if (!enabled) {
    console.log('[Telegram Poller] Polling is disabled by environment configuration.');
    return { started: 0, enabled: false };
  }

  const tgBots = (await query("SELECT * FROM channels WHERE platform = 'telegram' AND status = 'active'")).map(decryptChannelRow);
  if (tgBots.length > 0) {
    for (const bot of tgBots) {
      startBotPolling(bot);
    }
    return { started: tgBots.length, enabled: true };
  }

  const legacyToken = await getSetting('TELEGRAM_BOT_TOKEN');
  if (legacyToken) {
    startBotPolling({ id: 'legacy', display_name: 'Legacy Bot', access_token: legacyToken });
    return { started: 1, enabled: true };
  }

  logger.info('telegram_poller_no_active_bots', { enabled: true });
  console.log('[Telegram Poller] Polling enabled, but no active Telegram bots were found.');
  return { started: 0, enabled: true };
}

function stopTelegramPolling() {
  for (const key of Array.from(activePollers.keys())) {
    stopBotPolling(key);
  }
}

module.exports = {
  TELEGRAM_MAIN_MENU_ROWS,
  buildWorkspaceMainMenuMarkup,
  buildTelegramCatalogStep,
  verifyTelegramBot,
  verifyTelegramChannel,
  resolveBotChannelRow,
  resolveDefaultTelegramBotId,
  getLegacyBotToken,
  getSharedTelegramSettings,
  BOT_OVERRIDE_FIELDS,
  BOT_HUMAN_HELP_FIELDS,
  LEGACY_AI_OVERRIDE_FIELDS,
  resolveUploadPath,
  getBotAiConfig,
  buildTelegramReplyMarkup,
  buildTelegramPersistentMenuMarkup,
  buildTelegramMainMenuMarkup,
  getTelegramMainMenuMarkup,
  addTelegramConversationNavigation,
  mapTelegramCallbackText,
  mapTelegramMenuText,
  sendTelegramMessage,
  sendTelegramMediaGroup,
  normalizeTelegramMediaItems,
  planTelegramMediaBatches,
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
  isHttpPollerEnabled,
  hasActivePollers,
  startBotPolling,
  stopBotPolling,
  startTelegramPolling,
  stopTelegramPolling
};
