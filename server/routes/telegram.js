const express = require('express');
const { requireNumericParams } = require('../middleware/validateParams');
const router = express.Router();
const { query, queryOne, execute, parseJsonField, decryptChannelRow, getSetting, setSetting, logActivity } = require('../db');
const { DEFAULT_WORKSPACE_ID } = require('../services/requestContext');
const { maskSecret, isMaskedPlaceholder } = require('../services/cryptoVault');
const { verifyTelegramWebhookRequest, persistWebhookOutboxEvent, computeBodyHash } = require('../middleware/webhookSecurity');
const { getAvailableAiProviders } = require('../services/ai');
const { QUEUES, enqueueJob } = require('../jobs/boss');
const {
  verifyTelegramBot,
  verifyTelegramChannel,
  resolveBotChannelRow,
  resolveDefaultTelegramBotId,
  getBotAiConfig,
  BOT_OVERRIDE_FIELDS,
  BOT_HUMAN_HELP_FIELDS,
  LEGACY_AI_OVERRIDE_FIELDS,
  buildTelegramReplyMarkup,
  normalizeTelegramMediaItems,
  planTelegramMediaBatches,
  sendTelegramMessage,
  sendRichTelegramMessage,
  sendTelegramPoll,
  syncTelegramBotCommands,
  handleIncomingTelegramMessage,
  dispatchScheduledTelegramMessageById,
  isHttpPollerEnabled,
  startBotPolling,
  stopBotPolling
} = require('../services/telegram');

// ============================================================================
// MULTI-BOT MANAGEMENT ROUTES (/api/telegram/bots)
// ============================================================================
router.get('/bots', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const bots = await query(
      `SELECT id, platform, platform_id, display_name, custom_label, username, avatar_url, metadata, status, created_at, updated_at
       FROM channels
       WHERE workspace_id = $1 AND platform = 'telegram'
       ORDER BY created_at DESC`,
      [wsId]
    );

    const destCounts = await query('SELECT bot_channel_id, COUNT(*)::int as c FROM telegram_destinations WHERE workspace_id = $1 GROUP BY bot_channel_id', [wsId]);
    const leadCounts = await query("SELECT COALESCE(bot_channel_id, '') as b, COUNT(*)::int as c FROM telegram_leads WHERE workspace_id = $1 GROUP BY COALESCE(bot_channel_id, '')", [wsId]);
    const destMap = new Map(destCounts.map((r) => [String(r.bot_channel_id), r.c]));
    const leadMap = new Map(leadCounts.map((r) => [String(r.b), r.c]));

    const formatted = [];
    for (const b of bots) {
      const meta = parseJsonField(b.metadata, {});
      // Never send a bot's webhook secret to the browser.
      const { webhookSecret, ...safeMeta } = meta;
      formatted.push({
        ...b,
        metadata: safeMeta,
        display_name: b.custom_label || b.display_name,
        meta: { ...safeMeta, hasWebhookSecret: Boolean(webhookSecret) },
        // Effective config (per-bot override -> shared setting -> built-in default)
        aiConfig: await getBotAiConfig(b.id, wsId),
        // Raw per-bot overrides only; blank/missing means "use the shared value"
        botOverrides: meta.aiConfig || {},
        destinationsCount: destMap.get(String(b.id)) || 0,
        subscribersCount: leadMap.get(String(b.id)) || 0
      });
    }

    res.json({
      success: true,
      bots: formatted,
      defaultBotId: await resolveDefaultTelegramBotId(wsId),
      aiProviders: await getAvailableAiProviders(wsId)
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

function sanitizeBotAiConfigPatch(input = {}) {
  const patch = {};
  if (!input || typeof input !== 'object') return patch;
  const str = (v) => (v === undefined || v === null ? '' : String(v).slice(0, 8000));
  for (const key of ['autoReplyEnabled', 'autoWelcomeMenu']) {
    if (input[key] !== undefined) patch[key] = Boolean(input[key]);
  }
  for (const key of [...BOT_OVERRIDE_FIELDS, ...LEGACY_AI_OVERRIDE_FIELDS]) {
    if (input[key] !== undefined) patch[key] = str(input[key]);
  }
  if (input.humanHelp && typeof input.humanHelp === 'object') {
    patch.humanHelp = {};
    for (const key of BOT_HUMAN_HELP_FIELDS) {
      if (input.humanHelp[key] !== undefined) patch.humanHelp[key] = str(input.humanHelp[key]).slice(0, 200);
    }
  }
  return patch;
}

router.put('/bots/:botId/settings', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { botId } = req.params;
    const bot = await queryOne("SELECT * FROM channels WHERE id = $1 AND workspace_id = $2 AND platform = 'telegram'", [botId, wsId]);
    if (!bot) {
      return res.status(404).json({ success: false, error: 'Telegram bot not found' });
    }

    const meta = parseJsonField(bot.metadata, {});
    const { custom_label, status: nextStatus, aiConfig = {} } = req.body;
    const patch = sanitizeBotAiConfigPatch(aiConfig);
    const prevAi = meta.aiConfig || {};
    const updatedAi = { ...prevAi, ...patch };
    if (patch.humanHelp) updatedAi.humanHelp = { ...(prevAi.humanHelp || {}), ...patch.humanHelp };

    const topLevel = { aiConfig: updatedAi };
    if (updatedAi.autoReplyEnabled !== undefined) topLevel.autoReplyEnabled = Boolean(updatedAi.autoReplyEnabled);
    if (updatedAi.autoWelcomeMenu !== undefined) topLevel.autoWelcomeMenu = Boolean(updatedAi.autoWelcomeMenu);

    const nextLabel = custom_label !== undefined ? String(custom_label).trim() || null : bot.custom_label;
    const finalStatus = ['active', 'inactive', 'paused', 'disconnected', 'error'].includes(nextStatus) ? nextStatus : bot.status;

    // Merge only the keys we own into metadata, so a concurrent poller update of
    // metadata.lastUpdateId (this bot's polling position) is never overwritten.
    await execute(
      `UPDATE channels
       SET custom_label = $1,
           display_name = COALESCE($2, display_name),
           metadata = COALESCE(metadata, '{}'::jsonb) || $3::jsonb,
           status = $4,
           updated_at = NOW()
       WHERE id = $5 AND workspace_id = $6`,
      [nextLabel, nextLabel || bot.display_name, JSON.stringify(topLevel), finalStatus, botId, wsId]
    );

    if (isHttpPollerEnabled() && (Boolean(global.__telegramPollerOwner) || String(process.env.RUN_EMBEDDED_WORKER || '').toLowerCase() === 'true')) {
      stopBotPolling(botId);
      if (finalStatus === 'active') {
        const fresh = decryptChannelRow(await queryOne('SELECT * FROM channels WHERE id = $1 AND workspace_id = $2', [botId, wsId]));
        startBotPolling(fresh);
      }
    }

    await logActivity('telegram', 'bot_settings_updated', 'success', `Updated AI/bot configuration for ${nextLabel || bot.display_name}`, wsId);
    res.json({ success: true, aiConfig: await getBotAiConfig(botId, wsId), botOverrides: updatedAi });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Legacy per-bot AI overrides -> shared settings. With promote=true the bot's
// non-blank overrides are copied into the shared workspace settings first (so
// every bot now behaves like this one); either way they are then cleared from
// the bot so it inherits the shared settings.
const LEGACY_FIELD_TO_SETTING = {
  provider: 'TELEGRAM_AI_PROVIDER',
  model: 'TELEGRAM_AI_MODEL',
  personality: 'TELEGRAM_BOT_PERSONALITY',
  style: 'TELEGRAM_BOT_STYLE',
  fallbackMessage: 'TELEGRAM_BOT_FALLBACK',
  knowledgeBase: 'TELEGRAM_KNOWLEDGE_BASE',
  handoffKeywords: 'TELEGRAM_HUMAN_HANDOFF_KEYWORDS'
};

router.post('/bots/:botId/use-shared-settings', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { botId } = req.params;
    const promote = Boolean(req.body?.promote);
    const bot = await queryOne("SELECT metadata FROM channels WHERE id = $1 AND workspace_id = $2 AND platform = 'telegram'", [botId, wsId]);
    if (!bot) return res.status(404).json({ success: false, error: 'Telegram bot not found' });

    const meta = parseJsonField(bot.metadata, {});
    const ai = { ...(meta.aiConfig || {}) };
    const moved = [];
    for (const [field, settingKey] of Object.entries(LEGACY_FIELD_TO_SETTING)) {
      const value = ai[field] === undefined || ai[field] === null ? '' : String(ai[field]);
      if (promote && value.trim()) {
        await setSetting(settingKey, value, wsId);
        moved.push(field);
      }
      delete ai[field];
    }
    await execute(
      `UPDATE channels SET metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb, updated_at = NOW()
       WHERE id = $2 AND workspace_id = $3`,
      [JSON.stringify({ aiConfig: ai }), botId, wsId]
    );
    await logActivity('telegram', 'bot_settings_shared', 'success', `Bot ${botId} now uses shared AI settings${moved.length ? ` (promoted: ${moved.join(', ')})` : ''}`, wsId);
    res.json({ success: true, promoted: moved, aiConfig: await getBotAiConfig(botId, wsId) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Per-bot webhook: generates a secret for THIS bot only and registers the
// webhook with Telegram. Telegram stops delivering getUpdates while a webhook is
// set, so polling for this bot is stopped; DELETE switches back to polling.
router.post('/bots/:botId/webhook', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { botId } = req.params;
    const baseUrl = String(req.body?.publicBaseUrl || '').trim().replace(/\/+$/, '');
    if (!/^https:\/\/[^\s/]+/i.test(baseUrl)) {
      return res.status(400).json({ success: false, error: 'publicBaseUrl must be an https:// URL reachable by Telegram.' });
    }
    const bot = decryptChannelRow(await queryOne("SELECT * FROM channels WHERE id = $1 AND workspace_id = $2 AND platform = 'telegram'", [botId, wsId]));
    if (!bot) return res.status(404).json({ success: false, error: 'Telegram bot not found' });

    const crypto = require('node:crypto');
    const secret = crypto.randomBytes(24).toString('hex');
    const webhookUrl = `${baseUrl}/api/telegram/webhook/${encodeURIComponent(botId)}`;
    const tgRes = await fetch(`https://api.telegram.org/bot${bot.access_token}/setWebhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: webhookUrl, secret_token: secret, allowed_updates: ['message', 'channel_post', 'callback_query'] })
    });
    const data = await tgRes.json().catch(() => ({}));
    if (!tgRes.ok || !data.ok) {
      return res.status(400).json({ success: false, error: data.description || `Telegram setWebhook failed (HTTP ${tgRes.status})` });
    }
    await execute(
      `UPDATE channels SET metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb, updated_at = NOW()
       WHERE id = $2 AND workspace_id = $3`,
      [JSON.stringify({ webhookSecret: secret, webhookUrl, deliveryMode: 'webhook' }), botId, wsId]
    );
    stopBotPolling(botId);
    await logActivity('telegram', 'bot_webhook_set', 'success', `Webhook registered for bot ${botId}`, wsId);
    res.json({ success: true, webhookUrl, deliveryMode: 'webhook' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/bots/:botId/webhook', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { botId } = req.params;
    const bot = decryptChannelRow(await queryOne("SELECT * FROM channels WHERE id = $1 AND workspace_id = $2 AND platform = 'telegram'", [botId, wsId]));
    if (!bot) return res.status(404).json({ success: false, error: 'Telegram bot not found' });
    const tgRes = await fetch(`https://api.telegram.org/bot${bot.access_token}/deleteWebhook`, { method: 'POST' });
    const data = await tgRes.json().catch(() => ({}));
    if (!tgRes.ok || !data.ok) {
      return res.status(400).json({ success: false, error: data.description || `Telegram deleteWebhook failed (HTTP ${tgRes.status})` });
    }
    // Remove only the webhook keys; the polling offset (lastUpdateId) is kept.
    await execute(
      `UPDATE channels SET metadata = (COALESCE(metadata, '{}'::jsonb) - 'webhookSecret' - 'webhookUrl') || '{"deliveryMode":"polling"}'::jsonb, updated_at = NOW()
       WHERE id = $1 AND workspace_id = $2`,
      [botId, wsId]
    );
    if (isHttpPollerEnabled() && (Boolean(global.__telegramPollerOwner) || String(process.env.RUN_EMBEDDED_WORKER || '').toLowerCase() === 'true') && bot.status === 'active') {
      startBotPolling(decryptChannelRow(await queryOne('SELECT * FROM channels WHERE id = $1 AND workspace_id = $2', [botId, wsId])));
    }
    await logActivity('telegram', 'bot_webhook_removed', 'success', `Webhook removed for bot ${botId}; polling resumed`, wsId);
    res.json({ success: true, deliveryMode: 'polling' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// MULTI-DESTINATION CHANNELS & GROUPS
// ============================================================================
router.get('/destinations', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { botChannelId } = req.query;
    let sql = `
      SELECT d.*,
             COALESCE(NULLIF(b.custom_label, ''), b.display_name) as bot_name,
             b.username as bot_username,
             b.status as bot_status
      FROM telegram_destinations d
      LEFT JOIN channels b ON d.bot_channel_id = b.id
      WHERE d.workspace_id = $1
    `;
    const params = [wsId];
    if (botChannelId && botChannelId !== 'all') {
      sql += ' AND d.bot_channel_id = $2';
      params.push(botChannelId);
    }
    sql += ' ORDER BY d.created_at DESC, d.id DESC';
    const destinations = await query(sql, params);
    res.json({ success: true, destinations });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/destinations', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { label, chatId, destType = 'channel', botChannelId, verify = true } = req.body;
    if (!chatId || !String(chatId).trim()) {
      return res.status(400).json({ success: false, error: 'Channel/Group Chat ID or @username is required.' });
    }

    const { bot } = await resolveBotChannelRow({ botChannelId, workspaceId: wsId });
    if (!bot || !bot.access_token) {
      return res.status(400).json({ success: false, error: 'Please connect a Telegram Bot first before registering destinations.' });
    }

    let cleanChatId = String(chatId).trim();
    let title = label ? String(label).trim() : cleanChatId;
    let username = null;
    let resolvedType = destType || 'channel';
    let canPost = 1;
    let memberStatus = 'verified';
    let status = 'active';
    let lastError = null;

    if (verify) {
      try {
        const v = await verifyTelegramChannel(cleanChatId, bot.access_token, wsId);
        cleanChatId = v.chatId || cleanChatId;
        title = v.title || title;
        username = v.username || null;
        resolvedType = v.type || resolvedType;
        canPost = v.canPost ? 1 : 0;
        memberStatus = v.memberStatus || 'administrator';
      } catch (verErr) {
        return res.status(400).json({ success: false, error: verErr.message });
      }
    }

    const finalLabel = (label && String(label).trim()) || title;
    await execute(
      `INSERT INTO telegram_destinations (workspace_id, label, chat_id, dest_type, bot_channel_id, title, username, can_post, member_status, status, last_error, is_active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,1)
       ON CONFLICT (workspace_id, bot_channel_id, chat_id) DO UPDATE SET
         label = EXCLUDED.label,
         dest_type = EXCLUDED.dest_type,
         title = EXCLUDED.title,
         username = EXCLUDED.username,
         can_post = EXCLUDED.can_post,
         member_status = EXCLUDED.member_status,
         status = EXCLUDED.status,
         last_error = EXCLUDED.last_error,
         is_active = 1,
         updated_at = NOW()`,
      [wsId, finalLabel, cleanChatId, resolvedType, bot.id, title, username, canPost, memberStatus, status, lastError]
    );

    const saved = await queryOne(
      `SELECT d.*, COALESCE(NULLIF(b.custom_label, ''), b.display_name) as bot_name, b.username as bot_username
       FROM telegram_destinations d
       LEFT JOIN channels b ON d.bot_channel_id = b.id
       WHERE d.workspace_id = $1 AND d.bot_channel_id = $2 AND d.chat_id = $3`,
      [wsId, bot.id, cleanChatId]
    );

    await logActivity('telegram', 'destination_added', 'success', `Registered Telegram destination "${finalLabel}" (${cleanChatId}) via ${bot.display_name}`, wsId);
    res.json({ success: true, destination: saved });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/destinations/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const existing = await queryOne('SELECT * FROM telegram_destinations WHERE id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    if (!existing) return res.status(404).json({ success: false, error: 'Destination not found' });

    const { label, bot_channel_id, dest_type, is_active } = req.body;
    await execute(
      `UPDATE telegram_destinations
       SET label = $1, bot_channel_id = $2, dest_type = $3, is_active = $4, updated_at = NOW()
       WHERE id = $5 AND workspace_id = $6`,
      [
        label !== undefined ? String(label).trim() || existing.label : existing.label,
        bot_channel_id || existing.bot_channel_id,
        dest_type || existing.dest_type,
        is_active !== undefined ? (is_active ? 1 : 0) : existing.is_active,
        req.params.id,
        wsId
      ]
    );

    const updated = await queryOne(
      `SELECT d.*, COALESCE(NULLIF(b.custom_label, ''), b.display_name) as bot_name, b.username as bot_username
       FROM telegram_destinations d
       LEFT JOIN channels b ON d.bot_channel_id = b.id
       WHERE d.id = $1`,
      [req.params.id]
    );
    res.json({ success: true, destination: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/destinations/:id/test', requireNumericParams('id'), async (req, res) => {
  const wsId = req.user.workspaceId;
  try {
    const dest = await queryOne('SELECT * FROM telegram_destinations WHERE id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    if (!dest) return res.status(404).json({ success: false, error: 'Destination not found' });

    const { bot } = await resolveBotChannelRow({ botChannelId: dest.bot_channel_id, workspaceId: wsId });
    if (!bot || !bot.access_token) {
      throw new Error('Assigned Telegram Bot not found or missing token.');
    }

    await verifyTelegramChannel(dest.chat_id, bot.access_token, wsId);
    const sendRes = await sendRichTelegramMessage({
      chatId: dest.chat_id,
      botChannelId: bot.id,
      destinationId: dest.id,
      messageType: 'text',
      content: `🔔 Test ping to "${dest.label}" from ${bot.display_name} — verified at ${new Date().toISOString()}`,
      recordInMessages: false,
      workspaceId: wsId
    });

    await execute("UPDATE telegram_destinations SET status = 'active', can_post = 1, last_error = NULL, updated_at = NOW() WHERE id = $1", [dest.id]);
    res.json({ success: true, message: `Delivered test message to "${dest.label}" via ${bot.display_name}!`, messageId: sendRes.messageId });
  } catch (err) {
    await execute("UPDATE telegram_destinations SET status = 'error', last_error = $1, updated_at = NOW() WHERE id = $2 AND workspace_id = $3", [err.message, req.params.id, wsId]);
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/destinations/:id', requireNumericParams('id'), async (req, res) => {
  try {
    await execute('DELETE FROM telegram_destinations WHERE id = $1 AND workspace_id = $2', [req.params.id, req.user.workspaceId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/telegram/status
router.get('/status', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const botToken = await getSetting('TELEGRAM_BOT_TOKEN', wsId);
    const channelId = await getSetting('TELEGRAM_CHANNEL_ID', wsId);

    let bot = null;
    let channel = null;
    let botConnected = false;
    let channelVerified = false;
    let permissionStatus = 'Not Connected';
    let errorMessage = null;

    if (botToken) {
      try {
        bot = await verifyTelegramBot(botToken);
        botConnected = true;
      } catch (e) {
        botConnected = false;
        errorMessage = e.message;
      }
    }

    if (botConnected && channelId) {
      try {
        channel = await verifyTelegramChannel(channelId, botToken, wsId);
        channelVerified = true;
        permissionStatus = channel.canPost ? 'Administrator (Can Post)' : channel.status || 'Member';
      } catch (e) {
        channelVerified = false;
        permissionStatus = `Verification Error: ${e.message}`;
      }
    }

    const publishingHistory = await query(
      `SELECT * FROM scheduled_posts
       WHERE workspace_id = $1 AND (platform = 'telegram' OR channel_id LIKE '%tg_%' OR channel_id LIKE '%-100%')
       ORDER BY created_at DESC LIMIT 30`,
      [wsId]
    );

    const logs = await query(
      `SELECT * FROM activity_logs
       WHERE workspace_id = $1 AND (platform = 'telegram' OR event_type LIKE '%telegram%')
       ORDER BY created_at DESC LIMIT 50`,
      [wsId]
    );

    const msgStats = await queryOne(
      `SELECT
         COUNT(*)::int as "totalMessages",
         COALESCE(SUM(CASE WHEN direction = 'inbound' THEN 1 ELSE 0 END), 0)::int as "inboundMessages",
         COALESCE(SUM(CASE WHEN direction = 'outbound' THEN 1 ELSE 0 END), 0)::int as "outboundMessages",
         COALESCE(SUM(CASE WHEN ai_generated = 1 THEN 1 ELSE 0 END), 0)::int as "aiReplies",
         COALESCE(SUM(CASE WHEN is_escalated = 1 THEN 1 ELSE 0 END), 0)::int as "escalatedMessages"
       FROM telegram_messages
       WHERE workspace_id = $1`,
      [wsId]
    );

    const leadCount = (await queryOne('SELECT COUNT(*)::int as c FROM telegram_leads WHERE workspace_id = $1', [wsId]))?.c || 0;
    const scheduledPending = (await queryOne("SELECT COUNT(*)::int as c FROM telegram_scheduled_messages WHERE workspace_id = $1 AND status = 'pending'", [wsId]))?.c || 0;
    const commandsCount = (await queryOne('SELECT COUNT(*)::int as c FROM telegram_commands WHERE workspace_id = $1 AND is_active = 1', [wsId]))?.c || 0;
    const broadcastsCount = (await queryOne('SELECT COUNT(*)::int as c FROM telegram_broadcasts WHERE workspace_id = $1', [wsId]))?.c || 0;

    res.json({
      success: true,
      botConnected,
      bot,
      botUsername: bot?.username ? `@${bot.username}` : (await getSetting('TELEGRAM_BOT_USERNAME', wsId)) || null,
      channelId: channelId || null,
      channelTitle: channel?.title || (channelId ? `Chat ${channelId}` : 'Not Configured'),
      channelVerified,
      permissionStatus,
      errorMessage,
      aiProviders: await getAvailableAiProviders(wsId),
      stats: {
        totalMessages: msgStats?.totalMessages || 0,
        inboundMessages: msgStats?.inboundMessages || 0,
        outboundMessages: msgStats?.outboundMessages || 0,
        aiReplies: msgStats?.aiReplies || 0,
        escalatedMessages: msgStats?.escalatedMessages || 0,
        subscribersCount: leadCount,
        scheduledPending,
        commandsCount,
        broadcastsCount
      },
      publishingHistory,
      logs
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/test-connection', async (req, res) => {
  const wsId = req.user.workspaceId;
  try {
    const channelId = await getSetting('TELEGRAM_CHANNEL_ID', wsId);
    const botToken = await getSetting('TELEGRAM_BOT_TOKEN', wsId);
    if (!botToken) return res.status(400).json({ success: false, error: 'Telegram Bot Token is not configured.' });
    if (!channelId) return res.status(400).json({ success: false, error: 'Telegram Channel ID is not configured.' });

    const testMsg = `🔔 SocialManager Connection Test\nTimestamp: ${new Date().toISOString()}\nStatus: Connected & Verified ✅`;
    const result = await sendTelegramMessage(channelId, testMsg, null, { workspaceId: wsId });

    await logActivity('telegram', 'test_connection', 'success', `Sent test ping message to Telegram channel ${channelId}`, wsId);
    res.json({ success: true, message: 'Test message delivered to Telegram channel successfully!', result });
  } catch (err) {
    await logActivity('telegram', 'test_connection', 'error', `Test message failed: ${err.message}`, wsId);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/verify', async (req, res) => {
  try {
    const { botToken } = req.body;
    const bot = await verifyTelegramBot(botToken);
    res.json({ success: true, bot });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/verify-channel', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { channelId, botToken, saveIfValid } = req.body;
    if (!channelId || !String(channelId).trim()) {
      return res.status(400).json({ success: false, error: 'Telegram Channel ID is required' });
    }

    const verification = await verifyTelegramChannel(channelId.trim(), botToken ? botToken.trim() : null, wsId);

    if (saveIfValid) {
      await setSetting('TELEGRAM_CHANNEL_ID', verification.chatId, wsId);

      const existingChannel = await queryOne("SELECT id, metadata FROM channels WHERE workspace_id = $1 AND platform = 'telegram'", [wsId]);
      if (existingChannel) {
        const meta = parseJsonField(existingChannel.metadata, {});
        meta.targetChatId = verification.chatId;
        meta.channelTitle = verification.title;
        meta.verifiedAt = new Date().toISOString();
        await execute('UPDATE channels SET platform_id = $1, metadata = $2, updated_at = NOW() WHERE id = $3', [verification.chatId, JSON.stringify(meta), existingChannel.id]);
      }
      await logActivity('telegram', 'channel_verified', 'success', `Verified Telegram channel "${verification.title}" (${verification.chatId})`, wsId);
    }

    res.json({ success: true, verification });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/leads', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { status, search } = req.query;
    let sql = 'SELECT * FROM telegram_leads WHERE workspace_id = $1';
    const params = [wsId];
    let p = 2;

    if (status && status !== 'all') {
      sql += ` AND status = $${p++}`;
      params.push(status);
    }
    if (search) {
      sql += ` AND (chat_id ILIKE $${p} OR username ILIKE $${p} OR first_name ILIKE $${p} OR tags ILIKE $${p})`;
      params.push(`%${search}%`);
      p++;
    }
    sql += ' ORDER BY COALESCE(last_interaction_at, created_at) DESC';
    const leads = await query(sql, params);
    res.json({ success: true, leads });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/leads', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { chat_id, bot_channel_id = '', username, first_name, last_name, source, status, tags, notes } = req.body;
    if (!chat_id) return res.status(400).json({ success: false, error: 'Chat ID is required' });

    const lead = await queryOne(
      `INSERT INTO telegram_leads (workspace_id, chat_id, bot_channel_id, username, first_name, last_name, source, status, tags, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (workspace_id, bot_channel_id, chat_id) WHERE telegram_user_id IS NULL DO UPDATE SET
         username = COALESCE(EXCLUDED.username, telegram_leads.username),
         first_name = COALESCE(EXCLUDED.first_name, telegram_leads.first_name),
         status = COALESCE(EXCLUDED.status, telegram_leads.status),
         tags = COALESCE(EXCLUDED.tags, telegram_leads.tags),
         notes = COALESCE(EXCLUDED.notes, telegram_leads.notes),
         updated_at = NOW()
       RETURNING *`,
      [
        wsId,
        String(chat_id).trim(),
        String(bot_channel_id || ''),
        username ? username.replace(/^@/, '') : null,
        first_name || null,
        last_name || null,
        source || 'manual',
        status || 'new',
        tags || 'lead',
        notes || null
      ]
    );

    res.json({ success: true, lead });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/leads/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const { id } = req.params;
    const { first_name, status, tags, notes } = req.body;
    await execute(
      `UPDATE telegram_leads
       SET first_name = COALESCE($1, first_name),
           status = COALESCE($2, status),
           tags = COALESCE($3, tags),
           notes = COALESCE($4, notes),
           updated_at = NOW()
       WHERE id = $5 AND workspace_id = $6`,
      [first_name ?? null, status ?? null, tags ?? null, notes ?? null, id, req.user.workspaceId]
    );
    res.json({ success: true, message: 'Lead updated successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/leads/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { id } = req.params;
    const lead = await queryOne('SELECT chat_id, bot_channel_id, telegram_user_id FROM telegram_leads WHERE id = $1 AND workspace_id = $2', [id, wsId]);
    if (lead) {
      await execute(
        `DELETE FROM telegram_messages
         WHERE workspace_id = $1 AND chat_id = $2 AND COALESCE(bot_channel_id, '') = $3
           AND telegram_user_id IS NOT DISTINCT FROM $4`,
        [wsId, lead.chat_id, lead.bot_channel_id || '', lead.telegram_user_id || null]
      );
      await execute('DELETE FROM telegram_leads WHERE id = $1 AND workspace_id = $2', [id, wsId]);
    }
    res.json({ success: true, message: 'Lead and messages deleted' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/messages/:chatId', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { botChannelId, telegramUserId } = req.query;
    const botFilter =
      botChannelId === 'legacy'
        ? ''
        : botChannelId !== undefined && botChannelId !== '' && botChannelId !== 'all'
          ? String(botChannelId)
          : null;
    const messages = await query(
      `SELECT * FROM telegram_messages
       WHERE workspace_id = $1 AND chat_id = $2
         AND ($3::text IS NULL OR COALESCE(bot_channel_id, '') = $3)
         AND ($4::text IS NULL OR telegram_user_id IS NOT DISTINCT FROM $4)
       ORDER BY created_at ASC`,
      [
        wsId,
        String(req.params.chatId),
        botFilter,
        telegramUserId ? String(telegramUserId) : null
      ]
    );
    res.json({ success: true, messages });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/messages/send', async (req, res) => {
  try {
    const { chatId, text, botChannelId, telegramUserId } = req.body;
    if (!chatId || !text) {
      return res.status(400).json({ success: false, error: 'Chat ID and message text are required' });
    }
    const result = await sendTelegramMessage(chatId, text, null, {
      botChannelId,
      telegramUserId: telegramUserId || null,
      workspaceId: req.user.workspaceId
    });
    res.json({ success: true, result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/simulate', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { chatId, username, firstName, messageText, botChannelId, telegramUserId } = req.body;
    if (!messageText) return res.status(400).json({ success: false, error: 'Message text is required' });

    const targetChatId = chatId || '987654321';
    const result = await handleIncomingTelegramMessage({
      chatId: targetChatId,
      botChannelId: botChannelId || '',
      telegramUserId: telegramUserId || null,
      username: username || 'telegram_fan',
      firstName: firstName || 'Interested Fan',
      text: messageText,
      source: 'simulator',
      workspaceId: wsId
    });

    const history = await query(
      `SELECT * FROM telegram_messages
       WHERE workspace_id = $1 AND chat_id = $2
         AND ($3::text IS NULL OR COALESCE(bot_channel_id, '') = $3)
         AND ($4::text IS NULL OR telegram_user_id IS NOT DISTINCT FROM $4)
       ORDER BY created_at DESC LIMIT 10`,
      [wsId, targetChatId, botChannelId || null, telegramUserId ? String(telegramUserId) : null]
    );

    res.json({
      success: true,
      botAction: result?.type || result?.status || 'received',
      reply: result?.reply || null,
      result,
      history: history.reverse()
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/broadcast', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const {
      title = '',
      template,
      content,
      targetStatus = 'all',
      targetTag = '',
      audience = 'subscribers',
      botChannelId = '',
      destinationIds = [],
      messageType = 'text',
      mediaUrl = '',
      mediaItems = [],
      linkUrl = '',
      disableLinkPreview = false,
      replyMarkup = null,
      pollConfig = null
    } = req.body;

    const normalizedMediaItems = normalizeTelegramMediaItems(mediaItems, mediaUrl, messageType);
    const primaryMediaUrl = normalizedMediaItems[0]?.url || mediaUrl || '';
    const mediaPlan = planTelegramMediaBatches(normalizedMediaItems);

    const msgText = (content || template || '').trim();
    if (!msgText && messageType !== 'poll' && messageType !== 'quiz' && !primaryMediaUrl) {
      return res.status(400).json({ success: false, error: 'Message content or poll is required' });
    }

    const targets = [];
    if (Array.isArray(destinationIds) && destinationIds.length > 0) {
      for (const did of destinationIds) {
        const dest = await queryOne('SELECT * FROM telegram_destinations WHERE id = $1 AND workspace_id = $2', [Number(String(did).replace(/^tg_dest_/, '')), wsId]);
        if (dest) {
          targets.push({ chat_id: dest.chat_id, bot_channel_id: dest.bot_channel_id, destination_id: dest.id, first_name: dest.label, username: dest.username || '' });
        }
      }
    }

    if ((audience === 'channel' || audience === 'all') && (!destinationIds || destinationIds.length === 0)) {
      const destRows = botChannelId
        ? await query('SELECT * FROM telegram_destinations WHERE workspace_id = $1 AND bot_channel_id = $2 AND is_active = 1', [wsId, botChannelId])
        : await query('SELECT * FROM telegram_destinations WHERE workspace_id = $1 AND is_active = 1', [wsId]);

      for (const d of destRows) {
        targets.push({ chat_id: d.chat_id, bot_channel_id: d.bot_channel_id, destination_id: d.id, first_name: d.label, username: d.username || '' });
      }
      if (destRows.length === 0) {
        const chId = await getSetting('TELEGRAM_CHANNEL_ID', wsId);
        if (chId) {
          targets.push({ chat_id: chId, bot_channel_id: botChannelId || '', first_name: 'Channel', username: '' });
        }
      }
    }

    if (audience === 'subscribers' || audience === 'all') {
      let sql = 'SELECT * FROM telegram_leads WHERE workspace_id = $1';
      const params = [wsId];
      let p = 2;
      if (botChannelId && botChannelId !== 'all') {
        sql += ` AND COALESCE(bot_channel_id, '') = $${p++}`;
        params.push(botChannelId);
      }
      if (targetStatus && targetStatus !== 'all') {
        sql += ` AND status = $${p++}`;
        params.push(targetStatus);
      }
      if (targetTag && targetTag.trim()) {
        sql += ` AND tags ILIKE $${p++}`;
        params.push(`%${targetTag.trim()}%`);
      }
      const leads = await query(sql, params);
      for (const l of leads) {
        if (!targets.some((t) => String(t.chat_id) === String(l.chat_id) && String(t.bot_channel_id || '') === String(l.bot_channel_id || ''))) {
          targets.push(l);
        }
      }
    }

    let sentCount = 0;
    let failedCount = 0;
    const perTargetResults = [];

    for (const target of targets) {
      const displayTargetName = target.first_name || (target.username ? `@${target.username}` : 'Friend');
      const personalized = msgText
        .replace(/\{name\}/gi, displayTargetName)
        .replace(/\{username\}/gi, target.username ? `@${target.username}` : '');
      const targetBotId = target.bot_channel_id || botChannelId || null;

      try {
        if ((messageType === 'poll' || messageType === 'quiz') && pollConfig) {
          await sendTelegramPoll({
            chatId: target.chat_id,
            botChannelId: targetBotId,
            destinationId: target.destination_id || null,
            ...pollConfig,
            type: messageType,
            introMediaUrl: mediaUrl || pollConfig.introMediaUrl || '',
            introCaption: personalized,
            replyMarkup,
            workspaceId: wsId
          });
        } else if (messageType !== 'text' || normalizedMediaItems.length > 0 || replyMarkup || linkUrl || disableLinkPreview || title) {
          await sendRichTelegramMessage({
            chatId: target.chat_id,
            botChannelId: targetBotId,
            destinationId: target.destination_id || null,
            messageType: normalizedMediaItems[0]?.type || messageType,
            title,
            content: personalized,
            mediaUrl: primaryMediaUrl,
            mediaItems: normalizedMediaItems,
            linkUrl,
            disableLinkPreview,
            replyMarkup,
            senderName: 'Telegram Broadcast',
            workspaceId: wsId
          });
        } else {
          await sendTelegramMessage(target.chat_id, personalized, null, {
            botChannelId: targetBotId,
            destinationId: target.destination_id || null,
            senderName: 'Telegram Broadcast',
            workspaceId: wsId
          });
        }
        sentCount++;
        perTargetResults.push({ chatId: target.chat_id, label: displayTargetName, status: 'sent' });
      } catch (err) {
        failedCount++;
        perTargetResults.push({ chatId: target.chat_id, label: displayTargetName, status: 'failed', error: err.message });
      }
    }

    const inserted = await queryOne(
      `INSERT INTO telegram_broadcasts (
         workspace_id, bot_channel_id, destination_ids_json, title, audience, message_type, content, media_url, media_items_json, link_url,
         reply_markup_json, poll_config_json, total_targets, delivered_count, failed_count, status, results_json
       ) VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7,$8,$9::jsonb,$10,$11::jsonb,$12::jsonb,$13,$14,$15,$16,$17::jsonb)
       RETURNING id`,
      [
        wsId,
        botChannelId || null,
        destinationIds?.length ? JSON.stringify(destinationIds) : null,
        title || msgText.slice(0, 50) || `${messageType} broadcast`,
        audience,
        messageType,
        msgText,
        primaryMediaUrl || null,
        JSON.stringify(normalizedMediaItems),
        linkUrl || null,
        replyMarkup ? JSON.stringify(replyMarkup) : null,
        pollConfig ? JSON.stringify(pollConfig) : null,
        targets.length,
        sentCount,
        failedCount,
        failedCount > 0 && sentCount === 0 ? 'failed' : 'completed',
        JSON.stringify(perTargetResults)
      ]
    );

    await logActivity('telegram', 'telegram_broadcast', sentCount > 0 ? 'success' : 'failed', `Broadcast "${title || messageType}": ${sentCount}/${targets.length} delivered`, wsId);
    res.json({
      success: true,
      broadcastId: Number(inserted.id),
      count: sentCount,
      totalTargets: targets.length,
      failedCount,
      warnings: mediaPlan.warnings,
      results: perTargetResults
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/broadcasts', async (req, res) => {
  try {
    const broadcasts = await query('SELECT * FROM telegram_broadcasts WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 40', [req.user.workspaceId]);
    res.json({ success: true, broadcasts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/send-interactive', async (req, res) => {
  const wsId = req.user.workspaceId;
  try {
    const {
      chatId,
      botChannelId = null,
      destinationIds = [],
      messageType = 'text',
      title = '',
      content = '',
      mediaUrl = '',
      mediaItems = [],
      linkUrl = '',
      disableLinkPreview = false,
      replyMarkup = null,
      pollConfig = null
    } = req.body;

    const normalizedMediaItems = normalizeTelegramMediaItems(mediaItems, mediaUrl, messageType);
    const primaryMediaUrl = normalizedMediaItems[0]?.url || mediaUrl || '';
    const mediaPlan = planTelegramMediaBatches(normalizedMediaItems);

    if ((messageType === 'poll' || messageType === 'quiz') && (!pollConfig || !pollConfig.question)) {
      return res.status(400).json({ success: false, error: 'Poll question and options are required.' });
    }

    const dispatchTargets = [];
    if (Array.isArray(destinationIds) && destinationIds.length > 0) {
      for (const did of destinationIds) {
        const dest = await queryOne('SELECT * FROM telegram_destinations WHERE id = $1 AND workspace_id = $2', [Number(String(did).replace(/^tg_dest_/, '')), wsId]);
        if (dest) {
          dispatchTargets.push({ destinationId: dest.id, label: dest.label, chatId: dest.chat_id, botChannelId: botChannelId || dest.bot_channel_id });
        }
      }
    }

    if (dispatchTargets.length === 0) {
      const fallbackChat = (chatId && String(chatId).trim()) || (await getSetting('TELEGRAM_CHANNEL_ID', wsId));
      if (!fallbackChat) return res.status(400).json({ success: false, error: 'Select at least one Telegram destination or provide a Chat ID.' });
      dispatchTargets.push({ destinationId: null, label: fallbackChat, chatId: fallbackChat, botChannelId });
    }

    const perResults = [];
    for (const t of dispatchTargets) {
      try {
        let sendOut;
        if (messageType === 'poll' || messageType === 'quiz') {
          sendOut = await sendTelegramPoll({
            chatId: t.chatId,
            botChannelId: t.botChannelId,
            destinationId: t.destinationId,
            ...pollConfig,
            type: messageType,
            introMediaUrl: mediaUrl || pollConfig.introMediaUrl || '',
            introCaption: content,
            replyMarkup,
            workspaceId: wsId
          });
        } else {
          sendOut = await sendRichTelegramMessage({
            chatId: t.chatId,
            botChannelId: t.botChannelId,
            destinationId: t.destinationId,
            messageType: normalizedMediaItems[0]?.type || messageType,
            title,
            content,
            mediaUrl: primaryMediaUrl,
            mediaItems: normalizedMediaItems,
            linkUrl,
            disableLinkPreview,
            replyMarkup,
            senderName: 'Interactive Builder',
            workspaceId: wsId
          });
        }
        perResults.push({ destinationId: t.destinationId, label: t.label, chatId: t.chatId, botChannelId: t.botChannelId, status: 'sent', messageId: sendOut.messageId });
      } catch (err) {
        perResults.push({ destinationId: t.destinationId, label: t.label, chatId: t.chatId, botChannelId: t.botChannelId, status: 'failed', error: err.message });
      }
    }

    const sentCount = perResults.filter((r) => r.status === 'sent').length;
    if (sentCount === 0 && perResults.length === 1) {
      return res.status(400).json({ success: false, error: perResults[0].error, results: perResults });
    }

    await logActivity('telegram', 'interactive_send', sentCount > 0 ? 'success' : 'error', `Interactive ${messageType}: ${sentCount}/${perResults.length} destination(s) succeeded`, wsId);
    res.json({ success: sentCount > 0, sentCount, total: perResults.length, failedCount: perResults.length - sentCount, warnings: mediaPlan.warnings, results: perResults });
  } catch (err) {
    await logActivity('telegram', 'interactive_send', 'error', `Failed interactive Telegram send: ${err.message}`, wsId);
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/conversations', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { botChannelId } = req.query;
    const whereClause = botChannelId && botChannelId !== 'all' ? "AND COALESCE(l.bot_channel_id, '') = $2" : '';
    const params = botChannelId && botChannelId !== 'all' ? [wsId, botChannelId] : [wsId];
    const leads = await query(
      `SELECT l.*,
        COALESCE(NULLIF(b.custom_label, ''), b.display_name) as bot_name,
        (SELECT m.message_text FROM telegram_messages m WHERE m.workspace_id = l.workspace_id AND m.chat_id = l.chat_id AND COALESCE(m.bot_channel_id, '') = COALESCE(l.bot_channel_id, '') AND m.telegram_user_id IS NOT DISTINCT FROM l.telegram_user_id ORDER BY m.created_at DESC LIMIT 1) as last_message,
        (SELECT m.direction FROM telegram_messages m WHERE m.workspace_id = l.workspace_id AND m.chat_id = l.chat_id AND COALESCE(m.bot_channel_id, '') = COALESCE(l.bot_channel_id, '') AND m.telegram_user_id IS NOT DISTINCT FROM l.telegram_user_id ORDER BY m.created_at DESC LIMIT 1) as last_direction,
        (SELECT COUNT(*)::int FROM telegram_messages m WHERE m.workspace_id = l.workspace_id AND m.chat_id = l.chat_id AND COALESCE(m.bot_channel_id, '') = COALESCE(l.bot_channel_id, '') AND m.telegram_user_id IS NOT DISTINCT FROM l.telegram_user_id) as message_count,
        (SELECT COUNT(*)::int FROM telegram_messages m WHERE m.workspace_id = l.workspace_id AND m.chat_id = l.chat_id AND COALESCE(m.bot_channel_id, '') = COALESCE(l.bot_channel_id, '') AND m.telegram_user_id IS NOT DISTINCT FROM l.telegram_user_id AND m.is_escalated = 1) as escalated_count
       FROM telegram_leads l
       LEFT JOIN channels b ON l.bot_channel_id = b.id AND b.workspace_id = l.workspace_id
       WHERE l.workspace_id = $1 ${whereClause}
       ORDER BY COALESCE(l.last_interaction_at, l.created_at) DESC`,
      params
    );
    res.json({ success: true, conversations: leads });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/leads/:chatId/toggle-bot', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { chatId } = req.params;
    const { bot_paused, botChannelId, telegramUserId } = req.body;
    const nextPaused = bot_paused ? 1 : 0;
    if (telegramUserId) {
      await execute(
        "UPDATE telegram_leads SET bot_paused = $1, updated_at = NOW() WHERE workspace_id = $2 AND chat_id = $3 AND COALESCE(bot_channel_id, '') = $4 AND telegram_user_id = $5",
        [nextPaused, wsId, String(chatId), String(botChannelId || ''), String(telegramUserId)]
      );
    } else if (botChannelId !== undefined && botChannelId !== null) {
      await execute(
        "UPDATE telegram_leads SET bot_paused = $1, updated_at = NOW() WHERE workspace_id = $2 AND chat_id = $3 AND COALESCE(bot_channel_id, '') = $4",
        [nextPaused, wsId, String(chatId), String(botChannelId)]
      );
    } else {
      await execute('UPDATE telegram_leads SET bot_paused = $1, updated_at = NOW() WHERE workspace_id = $2 AND chat_id = $3', [nextPaused, wsId, String(chatId)]);
    }
    res.json({ success: true, bot_paused: nextPaused });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/commands', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { botChannelId } = req.query;
    const commands =
      botChannelId && botChannelId !== 'all'
        ? await query("SELECT * FROM telegram_commands WHERE workspace_id = $1 AND (COALESCE(bot_channel_id, '') = $2 OR COALESCE(bot_channel_id, '') = '') ORDER BY sort_order ASC, id ASC", [wsId, botChannelId])
        : await query('SELECT * FROM telegram_commands WHERE workspace_id = $1 ORDER BY sort_order ASC, id ASC', [wsId]);
    res.json({ success: true, commands });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/commands', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { bot_channel_id = '', command, description, response_text, reply_markup, is_active = 1, sort_order = 10 } = req.body;
    const cleanCmd = String(command || '').replace(/^\//, '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 32);
    if (!cleanCmd || !response_text) {
      return res.status(400).json({ success: false, error: 'Command name and response text are required.' });
    }
    const botKey = String(bot_channel_id || '').trim();
    const markupJson = reply_markup ? (typeof reply_markup === 'string' ? reply_markup : JSON.stringify(reply_markup)) : null;

    const saved = await queryOne(
      `INSERT INTO telegram_commands (workspace_id, bot_channel_id, command, description, response_text, reply_markup_json, is_active, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)
       ON CONFLICT (workspace_id, bot_channel_id, command) DO UPDATE SET
         description = EXCLUDED.description,
         response_text = EXCLUDED.response_text,
         reply_markup_json = EXCLUDED.reply_markup_json,
         is_active = EXCLUDED.is_active,
         sort_order = EXCLUDED.sort_order,
         updated_at = NOW()
       RETURNING *`,
      [wsId, botKey, cleanCmd, description || cleanCmd, response_text, markupJson, is_active ? 1 : 0, Number(sort_order) || 10]
    );
    res.json({ success: true, command: saved, id: Number(saved.id) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/commands/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { id } = req.params;
    const { command, description, response_text, reply_markup, is_active } = req.body;
    const existing = await queryOne('SELECT * FROM telegram_commands WHERE id = $1 AND workspace_id = $2', [id, wsId]);
    if (!existing) return res.status(404).json({ success: false, error: 'Command not found' });

    const cleanCmd = command ? String(command).replace(/^\//, '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 32) : existing.command;
    const markupJson = reply_markup !== undefined ? (reply_markup ? JSON.stringify(reply_markup) : null) : (existing.reply_markup_json ? JSON.stringify(existing.reply_markup_json) : null);

    await execute(
      `UPDATE telegram_commands
       SET command = $1, description = $2, response_text = $3, reply_markup_json = $4::jsonb, is_active = $5, updated_at = NOW()
       WHERE id = $6 AND workspace_id = $7`,
      [cleanCmd, description ?? existing.description, response_text ?? existing.response_text, markupJson, is_active !== undefined ? (is_active ? 1 : 0) : existing.is_active, id, wsId]
    );
    res.json({ success: true, command: await queryOne('SELECT * FROM telegram_commands WHERE id = $1', [id]) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/commands/:id', requireNumericParams('id'), async (req, res) => {
  try {
    await execute('DELETE FROM telegram_commands WHERE id = $1 AND workspace_id = $2', [req.params.id, req.user.workspaceId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/commands/sync', async (req, res) => {
  try {
    const { botChannelId } = req.body || {};
    const result = await syncTelegramBotCommands(null, botChannelId || null, req.user.workspaceId);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/scheduled', async (req, res) => {
  try {
    const scheduled = await query(
      `SELECT s.*,
              d.label as destination_label,
              COALESCE(NULLIF(b.custom_label, ''), b.display_name) as bot_name
       FROM telegram_scheduled_messages s
       LEFT JOIN telegram_destinations d ON s.destination_id = d.id
       LEFT JOIN channels b ON s.bot_channel_id = b.id
       WHERE s.workspace_id = $1
       ORDER BY s.scheduled_at DESC
       LIMIT 60`,
      [req.user.workspaceId]
    );
    res.json({ success: true, scheduled });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/scheduled', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const {
      title = '',
      chatId,
      botChannelId = null,
      destinationIds = [],
      messageType = 'text',
      content = '',
      mediaUrl = '',
      mediaItems = [],
      linkUrl = '',
      disableLinkPreview = false,
      replyMarkup = null,
      pollConfig = null,
      scheduledAt,
      repeatInterval = 'none'
    } = req.body;

    const normalizedMediaItems = normalizeTelegramMediaItems(mediaItems, mediaUrl, messageType);
    const primaryMediaUrl = normalizedMediaItems[0]?.url || mediaUrl || '';
    const mediaPlan = planTelegramMediaBatches(normalizedMediaItems);

    if (!scheduledAt) return res.status(400).json({ success: false, error: 'Scheduled date and time is required.' });

    const targets = [];
    if (Array.isArray(destinationIds) && destinationIds.length > 0) {
      for (const did of destinationIds) {
        const dest = await queryOne('SELECT * FROM telegram_destinations WHERE id = $1 AND workspace_id = $2', [Number(String(did).replace(/^tg_dest_/, '')), wsId]);
        if (dest) {
          targets.push({ chatId: dest.chat_id, botChannelId: botChannelId || dest.bot_channel_id, destinationId: dest.id, label: dest.label });
        }
      }
    }

    if (targets.length === 0) {
      const targetChat = (chatId && String(chatId).trim()) || (await getSetting('TELEGRAM_CHANNEL_ID', wsId));
      if (!targetChat) return res.status(400).json({ success: false, error: 'Select at least one Telegram destination or provide a Chat ID.' });
      targets.push({ chatId: targetChat, botChannelId, destinationId: null, label: targetChat });
    }

    const createdItems = [];
    for (const t of targets) {
      const row = await queryOne(
        `INSERT INTO telegram_scheduled_messages (
           workspace_id, bot_channel_id, destination_id, title, chat_id, message_type, content, media_url, media_items_json, link_url,
           disable_link_preview, reply_markup_json, poll_config_json, scheduled_at, repeat_interval, status
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12::jsonb,$13::jsonb,$14::timestamptz,$15,'pending')
         RETURNING *`,
        [
          wsId,
          t.botChannelId || null,
          t.destinationId || null,
          title || pollConfig?.question || content.slice(0, 50) || `Scheduled ${messageType}`,
          t.chatId,
          messageType,
          content,
          primaryMediaUrl || null,
          JSON.stringify(normalizedMediaItems),
          linkUrl || null,
          disableLinkPreview ? 1 : 0,
          replyMarkup ? JSON.stringify(replyMarkup) : null,
          pollConfig ? JSON.stringify(pollConfig) : null,
          scheduledAt,
          repeatInterval || 'none'
        ]
      );
      createdItems.push(row);

      await enqueueJob(
        QUEUES.TELEGRAM_SCHEDULED,
        { workspaceId: wsId, scheduledMessageId: row.id },
        { startAfter: new Date(scheduledAt), singletonKey: `tg-sched-${row.id}` }
      ).catch(() => {});
    }

    res.json({ success: true, item: createdItems[0], items: createdItems, count: createdItems.length, warnings: mediaPlan.warnings });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/scheduled/:id', requireNumericParams('id'), async (req, res) => {
  try {
    await execute('DELETE FROM telegram_scheduled_messages WHERE id = $1 AND workspace_id = $2', [req.params.id, req.user.workspaceId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/scheduled/:id/run-now', requireNumericParams('id'), async (req, res) => {
  try {
    const out = await dispatchScheduledTelegramMessageById(req.params.id, { force: true, workspaceId: req.user.workspaceId });
    res.json({ success: true, ...out });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Webhook endpoint (verifies secret, persists to webhook_outbox_events, enqueues to pg-boss, ACKs promptly)
router.post('/webhook/:botId?', async (req, res) => {
  try {
    let botId = req.params.botId || '';
    let botSecret = '';
    let wsId = String(req.query.workspaceId || DEFAULT_WORKSPACE_ID);
    if (botId) {
      const botRow = await queryOne("SELECT metadata, workspace_id FROM channels WHERE id = $1 AND platform = 'telegram'", [botId]);
      if (!botRow) {
        // Never route an update for an unknown bot to some other bot.
        return res.status(404).json({ ok: false, error: 'Unknown Telegram bot.' });
      }
      wsId = botRow.workspace_id || wsId;
      const meta = parseJsonField(botRow.metadata, {});
      botSecret = meta?.webhookSecret || '';
    } else {
      // Bot-less legacy URL: only allowed when exactly one bot (or none) can own it.
      const bots = await query("SELECT id FROM channels WHERE workspace_id = $1 AND platform = 'telegram' AND status = 'active'", [wsId]);
      if (bots.length > 1) {
        return res.status(400).json({ ok: false, error: 'This workspace has several Telegram bots; use /api/telegram/webhook/<botId>.' });
      }
      if (bots.length === 1) botId = String(bots[0].id);
    }

    // A bot with its own secret accepts ONLY that secret, so one bot's (or the
    // workspace's shared) secret can never inject updates into another bot.
    const verification = await verifyTelegramWebhookRequest(req, botSecret, wsId, { exclusive: Boolean(botSecret) });
    if (!verification.valid) {
      return res.status(verification.status || 401).json({ ok: false, error: verification.reason });
    }
    if (verification.isDuplicate) {
      return res.json({ ok: true, duplicate: true });
    }

    const eventKey = verification.replayKey || `tg_${botId || 'default'}_${req.body?.update_id || computeBodyHash(req.rawBody, req.body)}`;
    const outbox = await persistWebhookOutboxEvent({
      workspaceId: wsId,
      provider: 'telegram',
      eventType: 'update',
      eventKey,
      accountId: botId || null,
      headers: { botId },
      payload: { botId, update: req.body },
      enqueue: true
    });

    res.status(200).json({ ok: true, queued: !outbox.duplicate, duplicate: outbox.duplicate, outboxId: outbox.outboxId });
  } catch (err) {
    console.error('[Telegram Webhook Error]:', err.message);
    res.status(200).json({ ok: false, error: err.message });
  }
});

// ============================================================================
// MESSAGE & POLL BUILDER SAVED DRAFTS / CONFIGURATIONS (/api/telegram/drafts)
// ============================================================================
function normalizeDraftPayload(body = {}) {
  const keyboardType = ['none', 'inline', 'reply'].includes(body.keyboardType) ? body.keyboardType : 'none';
  const rawButtonRows = Array.isArray(body.buttonRows) ? body.buttonRows : [];
  const cleanButtonRows = rawButtonRows.map((row) =>
    (Array.isArray(row) ? row : []).map((btn) => ({
      text: String(btn?.text || ''),
      actionType: btn?.actionType === 'url' ? 'url' : 'callback',
      value: String(btn?.value ?? btn?.callback_data ?? btn?.url ?? '')
    }))
  );

  let replyMarkup = body.replyMarkup || null;
  if (!replyMarkup && keyboardType !== 'none') {
    const builtRows = cleanButtonRows
      .map((row) =>
        row
          .filter((btn) => btn.text.trim())
          .map((btn) =>
            keyboardType === 'inline'
              ? btn.actionType === 'url'
                ? { text: btn.text.trim(), url: btn.value.trim() || 'https://t.me' }
                : { text: btn.text.trim(), callback_data: btn.value.trim() || btn.text.trim().slice(0, 64) }
              : { text: btn.text.trim() }
          )
      )
      .filter((r) => r.length > 0);
    if (builtRows.length > 0) {
      replyMarkup = buildTelegramReplyMarkup({
        type: keyboardType,
        rows: builtRows,
        oneTime: body.oneTimeReplyKeyboard !== false,
        resize: true
      });
    }
  } else if (replyMarkup) {
    replyMarkup = buildTelegramReplyMarkup(replyMarkup) || null;
  }

  const messageType = ['text', 'photo', 'video', 'document', 'poll', 'quiz'].includes(body.messageType)
    ? body.messageType
    : 'text';
  const sendMode = ['now', 'schedule', 'broadcast'].includes(body.sendMode) ? body.sendMode : 'now';
  const targetMode = body.targetMode === 'manual' ? 'manual' : 'destinations';
  const destinationIds = Array.isArray(body.destinationIds)
    ? body.destinationIds.map((id) => Number(id)).filter((id) => Number.isFinite(id))
    : [];

  const title = String(body.title || '');
  const content = String(body.content || '');
  const pollConfig = body.pollConfig && typeof body.pollConfig === 'object' ? body.pollConfig : null;
  const fallbackName =
    String(body.draftName || '').trim() ||
    title.trim() ||
    String(pollConfig?.question || '').trim() ||
    content.trim().slice(0, 50) ||
    `${messageType.toUpperCase()} Draft`;

  const normalizedMediaItems = normalizeTelegramMediaItems(body.mediaItems, body.mediaUrl, messageType);

  return {
    botChannelId: String(body.botChannelId || '').trim(),
    draftName: fallbackName.slice(0, 120),
    messageType,
    sendMode,
    targetMode,
    destinationIds,
    chatId: String(body.chatId || '').trim(),
    audience: String(body.audience || 'subscribers'),
    targetStatus: String(body.targetStatus || 'all'),
    title,
    content,
    mediaUrl: normalizedMediaItems[0]?.url || String(body.mediaUrl || '').trim(),
    mediaItems: normalizedMediaItems,
    linkUrl: String(body.linkUrl || '').trim(),
    disableLinkPreview: body.disableLinkPreview ? 1 : 0,
    keyboardType,
    buttonRows: cleanButtonRows,
    oneTimeReplyKeyboard: body.oneTimeReplyKeyboard === false ? 0 : 1,
    replyMarkup,
    pollConfig,
    scheduledAt: String(body.scheduledAt || '').trim(),
    repeatInterval: ['none', 'daily', 'weekly'].includes(body.repeatInterval) ? body.repeatInterval : 'none'
  };
}

function serializeDraftRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    workspaceId: row.workspace_id,
    botChannelId: row.bot_channel_id || '',
    draftName: row.draft_name,
    messageType: row.message_type,
    sendMode: row.send_mode,
    targetMode: row.target_mode,
    destinationIds: parseJsonField(row.destination_ids_json, []),
    chatId: row.chat_id || '',
    audience: row.audience || 'subscribers',
    targetStatus: row.target_status || 'all',
    title: row.title || '',
    content: row.content || '',
    mediaUrl: row.media_url || '',
    mediaItems: parseJsonField(row.media_items_json, []),
    linkUrl: row.link_url || '',
    disableLinkPreview: Boolean(row.disable_link_preview),
    keyboardType: row.keyboard_type || 'none',
    buttonRows: parseJsonField(row.button_rows_json, []),
    oneTimeReplyKeyboard: row.one_time_reply_keyboard !== 0,
    replyMarkup: parseJsonField(row.reply_markup_json, null),
    pollConfig: parseJsonField(row.poll_config_json, null),
    scheduledAt: row.scheduled_at || '',
    repeatInterval: row.repeat_interval || 'none',
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

router.get('/drafts', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { botChannelId } = req.query;
    const rows = botChannelId && botChannelId !== 'all'
      ? await query(
          `SELECT * FROM telegram_message_drafts
           WHERE workspace_id = $1 AND is_active = 1 AND (bot_channel_id = $2 OR bot_channel_id = '')
           ORDER BY CASE WHEN bot_channel_id = $2 THEN 0 ELSE 1 END, updated_at DESC, id DESC
           LIMIT 30`,
          [wsId, String(botChannelId)]
        )
      : await query(
          `SELECT * FROM telegram_message_drafts
           WHERE workspace_id = $1 AND is_active = 1
           ORDER BY updated_at DESC, id DESC
           LIMIT 30`,
          [wsId]
        );
    res.json({ success: true, drafts: rows.map(serializeDraftRow) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/drafts', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const d = normalizeDraftPayload(req.body || {});
    const existingId = req.body?.id ? Number(req.body.id) : null;

    if (existingId && Number.isFinite(existingId)) {
      const existing = await queryOne('SELECT id FROM telegram_message_drafts WHERE id = $1 AND workspace_id = $2', [existingId, wsId]);
      if (existing) {
        const updated = await queryOne(
          `UPDATE telegram_message_drafts
           SET bot_channel_id = $1, draft_name = $2, message_type = $3, send_mode = $4, target_mode = $5,
               destination_ids_json = $6::jsonb, chat_id = $7, audience = $8, target_status = $9,
               title = $10, content = $11, media_url = $12, media_items_json = $13::jsonb, link_url = $14, disable_link_preview = $15,
               keyboard_type = $16, button_rows_json = $17::jsonb, one_time_reply_keyboard = $18,
               reply_markup_json = $19::jsonb, poll_config_json = $20::jsonb, scheduled_at = $21,
               repeat_interval = $22, updated_at = NOW()
           WHERE id = $23 AND workspace_id = $24
           RETURNING *`,
          [
            d.botChannelId, d.draftName, d.messageType, d.sendMode, d.targetMode,
            JSON.stringify(d.destinationIds), d.chatId, d.audience, d.targetStatus,
            d.title, d.content, d.mediaUrl, JSON.stringify(d.mediaItems || []), d.linkUrl, d.disableLinkPreview,
            d.keyboardType, JSON.stringify(d.buttonRows), d.oneTimeReplyKeyboard,
            d.replyMarkup ? JSON.stringify(d.replyMarkup) : null,
            d.pollConfig ? JSON.stringify(d.pollConfig) : null,
            d.scheduledAt, d.repeatInterval,
            existingId, wsId
          ]
        );
        await logActivity('telegram', 'draft_saved', 'success', `Saved Telegram message draft "${d.draftName}"`, wsId);
        return res.json({ success: true, draft: serializeDraftRow(updated) });
      }
    }

    const inserted = await queryOne(
      `INSERT INTO telegram_message_drafts (
         workspace_id, bot_channel_id, draft_name, message_type, send_mode, target_mode,
         destination_ids_json, chat_id, audience, target_status, title, content, media_url, media_items_json, link_url,
         disable_link_preview, keyboard_type, button_rows_json, one_time_reply_keyboard,
         reply_markup_json, poll_config_json, scheduled_at, repeat_interval
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17,$18::jsonb,$19,$20::jsonb,$21::jsonb,$22,$23)
       RETURNING *`,
      [
        wsId, d.botChannelId, d.draftName, d.messageType, d.sendMode, d.targetMode,
        JSON.stringify(d.destinationIds), d.chatId, d.audience, d.targetStatus,
        d.title, d.content, d.mediaUrl, JSON.stringify(d.mediaItems || []), d.linkUrl, d.disableLinkPreview,
        d.keyboardType, JSON.stringify(d.buttonRows), d.oneTimeReplyKeyboard,
        d.replyMarkup ? JSON.stringify(d.replyMarkup) : null,
        d.pollConfig ? JSON.stringify(d.pollConfig) : null,
        d.scheduledAt, d.repeatInterval
      ]
    );
    await logActivity('telegram', 'draft_saved', 'success', `Saved Telegram message draft "${d.draftName}"`, wsId);
    res.status(201).json({ success: true, draft: serializeDraftRow(inserted) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/drafts/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const draftId = Number(req.params.id);
    const existing = await queryOne('SELECT id FROM telegram_message_drafts WHERE id = $1 AND workspace_id = $2', [draftId, wsId]);
    if (!existing) return res.status(404).json({ success: false, error: 'Saved draft not found' });

    const d = normalizeDraftPayload(req.body || {});
    const updated = await queryOne(
      `UPDATE telegram_message_drafts
       SET bot_channel_id = $1, draft_name = $2, message_type = $3, send_mode = $4, target_mode = $5,
           destination_ids_json = $6::jsonb, chat_id = $7, audience = $8, target_status = $9,
           title = $10, content = $11, media_url = $12, media_items_json = $13::jsonb, link_url = $14, disable_link_preview = $15,
           keyboard_type = $16, button_rows_json = $17::jsonb, one_time_reply_keyboard = $18,
           reply_markup_json = $19::jsonb, poll_config_json = $20::jsonb, scheduled_at = $21,
           repeat_interval = $22, updated_at = NOW()
       WHERE id = $23 AND workspace_id = $24
       RETURNING *`,
      [
        d.botChannelId, d.draftName, d.messageType, d.sendMode, d.targetMode,
        JSON.stringify(d.destinationIds), d.chatId, d.audience, d.targetStatus,
        d.title, d.content, d.mediaUrl, JSON.stringify(d.mediaItems || []), d.linkUrl, d.disableLinkPreview,
        d.keyboardType, JSON.stringify(d.buttonRows), d.oneTimeReplyKeyboard,
        d.replyMarkup ? JSON.stringify(d.replyMarkup) : null,
        d.pollConfig ? JSON.stringify(d.pollConfig) : null,
        d.scheduledAt, d.repeatInterval,
        draftId, wsId
      ]
    );
    await logActivity('telegram', 'draft_saved', 'success', `Updated Telegram message draft "${d.draftName}"`, wsId);
    res.json({ success: true, draft: serializeDraftRow(updated) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/drafts/:id', requireNumericParams('id'), async (req, res) => {
  try {
    await execute('DELETE FROM telegram_message_drafts WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), req.user.workspaceId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/settings', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const rawToken = await getSetting('TELEGRAM_BOT_TOKEN', wsId);
    res.json({
      success: true,
      settings: {
        TELEGRAM_BOT_TOKEN: maskSecret(rawToken),
        hasTelegramBotToken: Boolean(rawToken),
        TELEGRAM_BOT_USERNAME: (await getSetting('TELEGRAM_BOT_USERNAME', wsId)) || '',
        TELEGRAM_CHANNEL_ID: (await getSetting('TELEGRAM_CHANNEL_ID', wsId)) || '',
        TELEGRAM_AUTO_REPLY_ENABLED: (await getSetting('TELEGRAM_AUTO_REPLY_ENABLED', wsId)) || '1',
        TELEGRAM_AUTO_WELCOME_MENU: (await getSetting('TELEGRAM_AUTO_WELCOME_MENU', wsId)) || '1',
        TELEGRAM_HUMAN_HELP_NAME: (await getSetting('TELEGRAM_HUMAN_HELP_NAME', wsId)) || 'Support Manager',
        TELEGRAM_HUMAN_HELP_PHONE: (await getSetting('TELEGRAM_HUMAN_HELP_PHONE', wsId)) || '',
        TELEGRAM_HUMAN_HELP_EMAIL: (await getSetting('TELEGRAM_HUMAN_HELP_EMAIL', wsId)) || '',
        TELEGRAM_HUMAN_HELP_HANDLE: (await getSetting('TELEGRAM_HUMAN_HELP_HANDLE', wsId)) || '',
        TELEGRAM_WELCOME_MESSAGE: (await getSetting('TELEGRAM_BOT_WELCOME', wsId)) || (await getSetting('TELEGRAM_WELCOME_MESSAGE', wsId)) || 'Hello {name}! Welcome to our Telegram assistant.',
        TELEGRAM_BOT_WELCOME: (await getSetting('TELEGRAM_BOT_WELCOME', wsId)) || '',
        TELEGRAM_BOT_PERSONALITY: (await getSetting('TELEGRAM_BOT_PERSONALITY', wsId)) || '',
        TELEGRAM_BOT_STYLE: (await getSetting('TELEGRAM_BOT_STYLE', wsId)) || 'conversational',
        TELEGRAM_BOT_FALLBACK: (await getSetting('TELEGRAM_BOT_FALLBACK', wsId)) || '',
        TELEGRAM_AI_PROVIDER: (await getSetting('TELEGRAM_AI_PROVIDER', wsId)) || 'auto',
        TELEGRAM_AI_MODEL: (await getSetting('TELEGRAM_AI_MODEL', wsId)) || '',
        TELEGRAM_HUMAN_HANDOFF_KEYWORDS: (await getSetting('TELEGRAM_HUMAN_HANDOFF_KEYWORDS', wsId)) || '',
        TELEGRAM_HUMAN_HANDOFF_MESSAGE: (await getSetting('TELEGRAM_HUMAN_HANDOFF_MESSAGE', wsId)) || '',
        TELEGRAM_DEFAULT_NOTIFY_CHAT_ID: (await getSetting('TELEGRAM_DEFAULT_NOTIFY_CHAT_ID', wsId)) || '',
        TELEGRAM_KNOWLEDGE_BASE: (await getSetting('TELEGRAM_KNOWLEDGE_BASE', wsId)) || '',
        TELEGRAM_DEFAULT_BOT_ID: (await getSetting('TELEGRAM_DEFAULT_BOT_ID', wsId)) || ''
      },
      effectiveDefaultBotId: await resolveDefaultTelegramBotId(wsId),
      aiProviders: await getAvailableAiProviders(wsId)
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/settings', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const allowedKeys = [
      'TELEGRAM_BOT_TOKEN',
      'TELEGRAM_BOT_USERNAME',
      'TELEGRAM_CHANNEL_ID',
      'TELEGRAM_AUTO_REPLY_ENABLED',
      'TELEGRAM_AUTO_WELCOME_MENU',
      'TELEGRAM_HUMAN_HELP_NAME',
      'TELEGRAM_HUMAN_HELP_PHONE',
      'TELEGRAM_HUMAN_HELP_EMAIL',
      'TELEGRAM_HUMAN_HELP_HANDLE',
      'TELEGRAM_WELCOME_MESSAGE',
      'TELEGRAM_BOT_WELCOME',
      'TELEGRAM_BOT_PERSONALITY',
      'TELEGRAM_BOT_STYLE',
      'TELEGRAM_BOT_FALLBACK',
      'TELEGRAM_AI_PROVIDER',
      'TELEGRAM_AI_MODEL',
      'TELEGRAM_HUMAN_HANDOFF_KEYWORDS',
      'TELEGRAM_HUMAN_HANDOFF_MESSAGE',
      'TELEGRAM_DEFAULT_NOTIFY_CHAT_ID',
      'TELEGRAM_KNOWLEDGE_BASE',
      'TELEGRAM_DEFAULT_BOT_ID'
    ];

    if (req.body.TELEGRAM_DEFAULT_BOT_ID) {
      const exists = await queryOne(
        "SELECT 1 FROM channels WHERE id = $1 AND workspace_id = $2 AND platform = 'telegram'",
        [String(req.body.TELEGRAM_DEFAULT_BOT_ID), wsId]
      );
      if (!exists) return res.status(400).json({ success: false, error: 'Default bot must be one of this workspace\'s Telegram bots.' });
    }

    for (const key of allowedKeys) {
      if (req.body[key] !== undefined && !isMaskedPlaceholder(req.body[key])) {
        await setSetting(key, req.body[key], wsId);
      }
    }

    res.json({ success: true, message: 'Telegram settings saved' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
