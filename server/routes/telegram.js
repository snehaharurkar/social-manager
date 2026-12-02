const express = require('express');
const router = express.Router();
const { db, getSetting, setSetting, logActivity } = require('../db');
const { maskSecret, isMaskedPlaceholder } = require('../services/cryptoVault');
const { verifyTelegramWebhookRequest } = require('../middleware/webhookSecurity');
const { ensureExtendedSchema } = require('../services/schemaUpgrades');
const { getAvailableAiProviders } = require('../services/ai');
const { 
  verifyTelegramBot, 
  verifyTelegramChannel,
  resolveBotChannelRow,
  getBotAiConfig,
  sendTelegramMessage,
  sendRichTelegramMessage,
  sendTelegramPoll,
  syncTelegramBotCommands,
  handleIncomingTelegramMessage,
  processTelegramUpdate,
  dispatchScheduledTelegramMessageById,
  startBotPolling,
  stopBotPolling,
  startTelegramPolling, 
  stopTelegramPolling 
} = require('../services/telegram');

ensureExtendedSchema();

// ============================================================================
// MULTI-BOT MANAGEMENT ROUTES (/api/telegram/bots)
// ============================================================================
router.get('/bots', (req, res) => {
  try {
    const bots = db.prepare(`
      SELECT id, platform, platform_id, display_name, custom_label, username, avatar_url, metadata, status, created_at, updated_at
      FROM channels
      WHERE platform = 'telegram'
      ORDER BY created_at DESC
    `).all();

    const destCounts = db.prepare('SELECT bot_channel_id, COUNT(*) as c FROM telegram_destinations GROUP BY bot_channel_id').all();
    const leadCounts = db.prepare('SELECT COALESCE(bot_channel_id, \'\') as b, COUNT(*) as c FROM telegram_leads GROUP BY COALESCE(bot_channel_id, \'\')').all();
    const destMap = new Map(destCounts.map(r => [String(r.bot_channel_id), r.c]));
    const leadMap = new Map(leadCounts.map(r => [String(r.b), r.c]));

    const formatted = bots.map(b => {
      let meta = {};
      try { meta = JSON.parse(b.metadata || '{}'); } catch {}
      return {
        ...b,
        display_name: b.custom_label || b.display_name,
        meta,
        aiConfig: getBotAiConfig(b.id),
        destinationsCount: destMap.get(String(b.id)) || 0,
        subscribersCount: leadMap.get(String(b.id)) || 0
      };
    });

    res.json({ success: true, bots: formatted, aiProviders: getAvailableAiProviders() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/bots/:botId/settings', (req, res) => {
  try {
    const { botId } = req.params;
    const bot = db.prepare("SELECT * FROM channels WHERE id = ? AND platform = 'telegram'").get(botId);
    if (!bot) {
      return res.status(404).json({ success: false, error: 'Telegram bot not found' });
    }

    let meta = {};
    try { meta = JSON.parse(bot.metadata || '{}'); } catch {}

    const { custom_label, status: nextStatus, aiConfig = {} } = req.body;
    const updatedAi = {
      ...(meta.aiConfig || {}),
      ...aiConfig
    };
    meta.aiConfig = updatedAi;
    if (updatedAi.autoReplyEnabled !== undefined) {
      meta.autoReplyEnabled = Boolean(updatedAi.autoReplyEnabled);
    }

    const nextLabel = custom_label !== undefined ? (String(custom_label).trim() || null) : bot.custom_label;
    const finalStatus = nextStatus || bot.status;

    db.prepare(`
      UPDATE channels
      SET custom_label = ?,
          display_name = COALESCE(?, display_name),
          metadata = ?,
          status = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(nextLabel, nextLabel || bot.display_name, JSON.stringify(meta), finalStatus, botId);

    stopBotPolling(botId);
    if (finalStatus === 'active') {
      const fresh = db.prepare('SELECT * FROM channels WHERE id = ?').get(botId);
      startBotPolling(fresh);
    }

    logActivity('telegram', 'bot_settings_updated', 'success', `Updated AI/bot configuration for ${nextLabel || bot.display_name}`);
    res.json({ success: true, aiConfig: getBotAiConfig(botId) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// MULTI-DESTINATION CHANNELS & GROUPS (/api/telegram/destinations)
// ============================================================================
router.get('/destinations', (req, res) => {
  try {
    const { botChannelId } = req.query;
    let sql = `
      SELECT d.*,
             COALESCE(NULLIF(b.custom_label, ''), b.display_name) as bot_name,
             b.username as bot_username,
             b.status as bot_status
      FROM telegram_destinations d
      LEFT JOIN channels b ON d.bot_channel_id = b.id
    `;
    const params = [];
    if (botChannelId && botChannelId !== 'all') {
      sql += ' WHERE d.bot_channel_id = ?';
      params.push(botChannelId);
    }
    sql += ' ORDER BY d.created_at DESC, d.id DESC';
    const destinations = db.prepare(sql).all(...params);
    res.json({ success: true, destinations });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/destinations', async (req, res) => {
  try {
    const { label, chatId, destType = 'channel', botChannelId, verify = true } = req.body;
    if (!chatId || !String(chatId).trim()) {
      return res.status(400).json({ success: false, error: 'Channel/Group Chat ID or @username is required.' });
    }

    const { bot } = resolveBotChannelRow({ botChannelId });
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
        const v = await verifyTelegramChannel(cleanChatId, bot.access_token);
        cleanChatId = v.chatId || cleanChatId;
        title = v.title || title;
        username = v.username || null;
        resolvedType = v.type || resolvedType;
        canPost = v.canPost ? 1 : 0;
        memberStatus = v.memberStatus || 'administrator';
      } catch (verErr) {
        status = 'error';
        canPost = 0;
        lastError = verErr.message;
        return res.status(400).json({ success: false, error: verErr.message });
      }
    }

    const finalLabel = (label && String(label).trim()) || title;
    db.prepare(`
      INSERT INTO telegram_destinations (label, chat_id, dest_type, bot_channel_id, title, username, can_post, member_status, status, last_error, is_active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT(bot_channel_id, chat_id) DO UPDATE SET
        label = excluded.label,
        dest_type = excluded.dest_type,
        title = excluded.title,
        username = excluded.username,
        can_post = excluded.can_post,
        member_status = excluded.member_status,
        status = excluded.status,
        last_error = excluded.last_error,
        is_active = 1,
        updated_at = CURRENT_TIMESTAMP
    `).run(finalLabel, cleanChatId, resolvedType, bot.id, title, username, canPost, memberStatus, status, lastError);

    const saved = db.prepare(`
      SELECT d.*, COALESCE(NULLIF(b.custom_label, ''), b.display_name) as bot_name, b.username as bot_username
      FROM telegram_destinations d
      LEFT JOIN channels b ON d.bot_channel_id = b.id
      WHERE d.bot_channel_id = ? AND d.chat_id = ?
    `).get(bot.id, cleanChatId);

    logActivity('telegram', 'destination_added', 'success', `Registered Telegram destination "${finalLabel}" (${cleanChatId}) via ${bot.display_name}`);
    res.json({ success: true, destination: saved });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/destinations/:id', (req, res) => {
  try {
    const existing = db.prepare('SELECT * FROM telegram_destinations WHERE id = ?').get(req.params.id);
    if (!existing) return res.status(404).json({ success: false, error: 'Destination not found' });

    const { label, bot_channel_id, dest_type, is_active } = req.body;
    db.prepare(`
      UPDATE telegram_destinations
      SET label = ?, bot_channel_id = ?, dest_type = ?, is_active = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      label !== undefined ? String(label).trim() || existing.label : existing.label,
      bot_channel_id || existing.bot_channel_id,
      dest_type || existing.dest_type,
      is_active !== undefined ? (is_active ? 1 : 0) : existing.is_active,
      req.params.id
    );

    const updated = db.prepare(`
      SELECT d.*, COALESCE(NULLIF(b.custom_label, ''), b.display_name) as bot_name, b.username as bot_username
      FROM telegram_destinations d
      LEFT JOIN channels b ON d.bot_channel_id = b.id
      WHERE d.id = ?
    `).get(req.params.id);
    res.json({ success: true, destination: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/destinations/:id/test', async (req, res) => {
  try {
    const dest = db.prepare('SELECT * FROM telegram_destinations WHERE id = ?').get(req.params.id);
    if (!dest) return res.status(404).json({ success: false, error: 'Destination not found' });

    const { bot } = resolveBotChannelRow({ botChannelId: dest.bot_channel_id });
    if (!bot || !bot.access_token) {
      throw new Error('Assigned Telegram Bot not found or missing token.');
    }

    await verifyTelegramChannel(dest.chat_id, bot.access_token);
    const sendRes = await sendRichTelegramMessage({
      chatId: dest.chat_id,
      botChannelId: bot.id,
      destinationId: dest.id,
      messageType: 'text',
      content: `🔔 Test ping to "${dest.label}" from ${bot.display_name} — verified at ${new Date().toISOString()}`,
      recordInMessages: false
    });

    db.prepare("UPDATE telegram_destinations SET status = 'active', can_post = 1, last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(dest.id);

    res.json({ success: true, message: `Delivered test message to "${dest.label}" via ${bot.display_name}!`, messageId: sendRes.messageId });
  } catch (err) {
    db.prepare("UPDATE telegram_destinations SET status = 'error', last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(err.message, req.params.id);
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/destinations/:id', (req, res) => {
  try {
    db.prepare('DELETE FROM telegram_destinations WHERE id = ?').run(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/telegram/status (Real configuration, channel verification, stats, history & logs)
router.get('/status', async (req, res) => {
  try {
    const botToken = getSetting('TELEGRAM_BOT_TOKEN');
    const channelId = getSetting('TELEGRAM_CHANNEL_ID');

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
        channel = await verifyTelegramChannel(channelId, botToken);
        channelVerified = true;
        permissionStatus = channel.canPost ? 'Administrator (Can Post)' : channel.status || 'Member';
      } catch (e) {
        channelVerified = false;
        permissionStatus = `Verification Error: ${e.message}`;
      }
    }

    const publishingHistory = db.prepare(`
      SELECT * FROM scheduled_posts 
      WHERE platform = 'telegram' OR channel_id LIKE '%tg_%' OR channel_id LIKE '%-100%'
      ORDER BY created_at DESC 
      LIMIT 30
    `).all();

    const logs = db.prepare(`
      SELECT * FROM activity_logs 
      WHERE platform = 'telegram' OR event_type LIKE '%telegram%'
      ORDER BY created_at DESC 
      LIMIT 50
    `).all();

    const msgStats = db.prepare(`
      SELECT 
        COUNT(*) as totalMessages,
        SUM(CASE WHEN direction = 'inbound' THEN 1 ELSE 0 END) as inboundMessages,
        SUM(CASE WHEN direction = 'outbound' THEN 1 ELSE 0 END) as outboundMessages,
        SUM(CASE WHEN ai_generated = 1 THEN 1 ELSE 0 END) as aiReplies,
        SUM(CASE WHEN is_escalated = 1 THEN 1 ELSE 0 END) as escalatedMessages
      FROM telegram_messages
    `).get();

    const leadCount = db.prepare('SELECT COUNT(*) as c FROM telegram_leads').get().c;
    const scheduledPending = db.prepare("SELECT COUNT(*) as c FROM telegram_scheduled_messages WHERE status = 'pending'").get().c;
    const commandsCount = db.prepare('SELECT COUNT(*) as c FROM telegram_commands WHERE is_active = 1').get().c;
    const broadcastsCount = db.prepare('SELECT COUNT(*) as c FROM telegram_broadcasts').get().c;

    res.json({
      success: true,
      botConnected,
      bot,
      botUsername: bot?.username ? `@${bot.username}` : getSetting('TELEGRAM_BOT_USERNAME') || null,
      channelId: channelId || null,
      channelTitle: channel?.title || (channelId ? `Chat ${channelId}` : 'Not Configured'),
      channelVerified,
      permissionStatus,
      errorMessage,
      aiProviders: getAvailableAiProviders(),
      stats: {
        totalMessages: msgStats?.totalMessages || 0,
        inboundMessages: msgStats?.inboundMessages || 0,
        outboundMessages: msgStats?.outboundMessages || 0,
        aiReplies: msgStats?.aiReplies || 0,
        escalatedMessages: msgStats?.escalatedMessages || 0,
        subscribersCount: leadCount || 0,
        scheduledPending: scheduledPending || 0,
        commandsCount: commandsCount || 0,
        broadcastsCount: broadcastsCount || 0
      },
      publishingHistory,
      logs
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/telegram/test-connection (Send a test ping message to the configured channel)
router.post('/test-connection', async (req, res) => {
  try {
    const channelId = getSetting('TELEGRAM_CHANNEL_ID');
    const botToken = getSetting('TELEGRAM_BOT_TOKEN');
    if (!botToken) {
      return res.status(400).json({ success: false, error: 'Telegram Bot Token is not configured.' });
    }
    if (!channelId) {
      return res.status(400).json({ success: false, error: 'Telegram Channel ID is not configured.' });
    }

    const testMsg = `🔔 SocialManager Connection Test\nTimestamp: ${new Date().toISOString()}\nStatus: Connected & Verified ✅`;
    const result = await sendTelegramMessage(channelId, testMsg);

    logActivity('telegram', 'test_connection', 'success', `Sent test ping message to Telegram channel ${channelId}`);

    res.json({ success: true, message: 'Test message delivered to Telegram channel successfully!', result });
  } catch (err) {
    logActivity('telegram', 'test_connection', 'error', `Test message failed: ${err.message}`);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/telegram/verify (Verify bot token and get details)
router.post('/verify', async (req, res) => {
  try {
    const { botToken } = req.body;
    const bot = await verifyTelegramBot(botToken);
    res.json({ success: true, bot });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// POST /api/telegram/verify-channel (Verify channel access and post permissions via getChat & getChatMember)
router.post('/verify-channel', async (req, res) => {
  try {
    const { channelId, botToken, saveIfValid } = req.body;
    if (!channelId || !String(channelId).trim()) {
      return res.status(400).json({ success: false, error: 'Telegram Channel ID is required' });
    }

    const verification = await verifyTelegramChannel(channelId.trim(), botToken ? botToken.trim() : null);

    if (saveIfValid) {
      setSetting('TELEGRAM_CHANNEL_ID', verification.chatId);

      const existingChannel = db.prepare("SELECT id, metadata FROM channels WHERE platform = 'telegram'").get();
      if (existingChannel) {
        let meta = {};
        try { meta = JSON.parse(existingChannel.metadata || '{}'); } catch {}
        meta.targetChatId = verification.chatId;
        meta.channelTitle = verification.title;
        meta.verifiedAt = new Date().toISOString();
        db.prepare("UPDATE channels SET platform_id = ?, metadata = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
          .run(verification.chatId, JSON.stringify(meta), existingChannel.id);
      }
      logActivity('telegram', 'channel_verified', 'success', `Verified Telegram channel "${verification.title}" (${verification.chatId})`);
    }

    res.json({ success: true, verification });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// GET /api/telegram/leads
router.get('/leads', (req, res) => {
  try {
    const { status, search } = req.query;
    let query = 'SELECT * FROM telegram_leads WHERE 1=1';
    const params = [];

    if (status && status !== 'all') {
      query += ' AND status = ?';
      params.push(status);
    }

    if (search) {
      query += ' AND (chat_id LIKE ? OR username LIKE ? OR first_name LIKE ? OR tags LIKE ?)';
      const term = `%${search}%`;
      params.push(term, term, term, term);
    }

    query += ' ORDER BY COALESCE(last_interaction_at, created_at) DESC';
    const leads = db.prepare(query).all(...params);

    res.json({ success: true, leads });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/telegram/leads (Manual lead entry)
router.post('/leads', (req, res) => {
  try {
    const { chat_id, username, first_name, last_name, source, status, tags, notes } = req.body;

    if (!chat_id) {
      return res.status(400).json({ success: false, error: 'Chat ID is required' });
    }

    const stmt = db.prepare(`
      INSERT INTO telegram_leads (chat_id, username, first_name, last_name, source, status, tags, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        username = COALESCE(excluded.username, telegram_leads.username),
        first_name = COALESCE(excluded.first_name, telegram_leads.first_name),
        status = COALESCE(excluded.status, telegram_leads.status),
        tags = COALESCE(excluded.tags, telegram_leads.tags),
        notes = COALESCE(excluded.notes, telegram_leads.notes),
        updated_at = CURRENT_TIMESTAMP
    `);

    stmt.run(
      String(chat_id).trim(),
      username ? username.replace(/^@/, '') : null,
      first_name || null,
      last_name || null,
      source || 'manual',
      status || 'new',
      tags || 'lead',
      notes || null
    );

    const lead = db.prepare('SELECT * FROM telegram_leads WHERE chat_id = ?').get(String(chat_id));
    res.json({ success: true, lead });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// PUT /api/telegram/leads/:id
router.put('/leads/:id', (req, res) => {
  try {
    const { id } = req.params;
    const { first_name, status, tags, notes } = req.body;

    db.prepare(`
      UPDATE telegram_leads 
      SET first_name = COALESCE(?, first_name),
          status = COALESCE(?, status),
          tags = COALESCE(?, tags),
          notes = COALESCE(?, notes),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(first_name, status, tags, notes, id);

    res.json({ success: true, message: 'Lead updated successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// DELETE /api/telegram/leads/:id
router.delete('/leads/:id', (req, res) => {
  try {
    const { id } = req.params;
    const lead = db.prepare('SELECT chat_id, bot_channel_id FROM telegram_leads WHERE id = ?').get(id);

    if (lead) {
      db.prepare("DELETE FROM telegram_messages WHERE chat_id = ? AND COALESCE(bot_channel_id, '') = ?")
        .run(lead.chat_id, lead.bot_channel_id || '');
      db.prepare('DELETE FROM telegram_leads WHERE id = ?').run(id);
    }

    res.json({ success: true, message: 'Lead and messages deleted' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/telegram/messages/:chatId
router.get('/messages/:chatId', (req, res) => {
  try {
    const { botChannelId } = req.query;
    const messages = botChannelId !== undefined && botChannelId !== '' && botChannelId !== 'all'
      ? db.prepare("SELECT * FROM telegram_messages WHERE chat_id = ? AND COALESCE(bot_channel_id, '') = ? ORDER BY created_at ASC").all(String(req.params.chatId), String(botChannelId))
      : db.prepare('SELECT * FROM telegram_messages WHERE chat_id = ? ORDER BY created_at ASC').all(String(req.params.chatId));

    res.json({ success: true, messages });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/telegram/messages/send
router.post('/messages/send', async (req, res) => {
  try {
    const { chatId, text, botChannelId } = req.body;
    if (!chatId || !text) {
      return res.status(400).json({ success: false, error: 'Chat ID and message text are required' });
    }

    const result = await sendTelegramMessage(chatId, text, null, { botChannelId });
    res.json({ success: true, result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/telegram/simulate (Interactive Simulator, supports selecting botChannelId)
router.post('/simulate', async (req, res) => {
  try {
    const { chatId, username, firstName, messageText, botChannelId } = req.body;

    if (!messageText) {
      return res.status(400).json({ success: false, error: 'Message text is required' });
    }

    const targetChatId = chatId || '987654321';
    const result = await handleIncomingTelegramMessage({
      chatId: targetChatId,
      botChannelId: botChannelId || '',
      username: username || 'telegram_fan',
      firstName: firstName || 'Interested Fan',
      text: messageText,
      source: 'simulator'
    });

    const history = botChannelId
      ? db.prepare('SELECT * FROM telegram_messages WHERE chat_id = ? AND COALESCE(bot_channel_id, \'\') = ? ORDER BY created_at DESC LIMIT 10').all(targetChatId, botChannelId)
      : db.prepare('SELECT * FROM telegram_messages WHERE chat_id = ? ORDER BY created_at DESC LIMIT 10').all(targetChatId);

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

// POST /api/telegram/broadcast (Supports rich text, media, polls, multi-destination & subscriber segments)
router.post('/broadcast', async (req, res) => {
  try {
    const {
      title = '',
      template,
      content,
      targetStatus = 'all',
      targetTag = '',
      audience = 'subscribers', // 'subscribers' | 'channel' | 'selected_destinations' | 'all'
      botChannelId = '',
      destinationIds = [],
      messageType = 'text',
      mediaUrl = '',
      linkUrl = '',
      disableLinkPreview = false,
      replyMarkup = null,
      pollConfig = null
    } = req.body;

    const msgText = (content || template || '').trim();
    if (!msgText && messageType !== 'poll' && messageType !== 'quiz' && !mediaUrl) {
      return res.status(400).json({ success: false, error: 'Message content or poll is required' });
    }

    const targets = [];

    // Include explicitly chosen destinations
    if (Array.isArray(destinationIds) && destinationIds.length > 0) {
      for (const did of destinationIds) {
        const dest = db.prepare('SELECT * FROM telegram_destinations WHERE id = ?').get(Number(String(did).replace(/^tg_dest_/, '')));
        if (dest) {
          targets.push({
            chat_id: dest.chat_id,
            bot_channel_id: dest.bot_channel_id,
            destination_id: dest.id,
            first_name: dest.label,
            username: dest.username || ''
          });
        }
      }
    }

    if ((audience === 'channel' || audience === 'all') && (!destinationIds || destinationIds.length === 0)) {
      const destRows = botChannelId
        ? db.prepare('SELECT * FROM telegram_destinations WHERE bot_channel_id = ? AND is_active = 1').all(botChannelId)
        : db.prepare('SELECT * FROM telegram_destinations WHERE is_active = 1').all();

      for (const d of destRows) {
        targets.push({
          chat_id: d.chat_id,
          bot_channel_id: d.bot_channel_id,
          destination_id: d.id,
          first_name: d.label,
          username: d.username || ''
        });
      }

      if (destRows.length === 0) {
        const chId = getSetting('TELEGRAM_CHANNEL_ID');
        if (chId) {
          targets.push({ chat_id: chId, bot_channel_id: botChannelId || '', first_name: 'Channel', username: '' });
        }
      }
    }

    if (audience === 'subscribers' || audience === 'all') {
      let query = 'SELECT * FROM telegram_leads WHERE 1=1';
      const params = [];
      if (botChannelId && botChannelId !== 'all') {
        query += " AND COALESCE(bot_channel_id, '') = ?";
        params.push(botChannelId);
      }
      if (targetStatus && targetStatus !== 'all') {
        query += ' AND status = ?';
        params.push(targetStatus);
      }
      if (targetTag && targetTag.trim()) {
        query += ' AND tags LIKE ?';
        params.push(`%${targetTag.trim()}%`);
      }
      const leads = db.prepare(query).all(...params);
      for (const l of leads) {
        if (!targets.some(t => String(t.chat_id) === String(l.chat_id) && String(t.bot_channel_id || '') === String(l.bot_channel_id || ''))) {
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
            replyMarkup
          });
        } else if (messageType !== 'text' || replyMarkup || linkUrl || disableLinkPreview || title) {
          await sendRichTelegramMessage({
            chatId: target.chat_id,
            botChannelId: targetBotId,
            destinationId: target.destination_id || null,
            messageType,
            title,
            content: personalized,
            mediaUrl,
            linkUrl,
            disableLinkPreview,
            replyMarkup,
            senderName: 'Telegram Broadcast'
          });
        } else {
          await sendTelegramMessage(target.chat_id, personalized, null, {
            botChannelId: targetBotId,
            destinationId: target.destination_id || null,
            senderName: 'Telegram Broadcast'
          });
        }
        sentCount++;
        perTargetResults.push({ chatId: target.chat_id, label: displayTargetName, status: 'sent' });
      } catch (err) {
        failedCount++;
        perTargetResults.push({ chatId: target.chat_id, label: displayTargetName, status: 'failed', error: err.message });
      }
    }

    const broadcastRes = db.prepare(`
      INSERT INTO telegram_broadcasts (
        bot_channel_id, destination_ids_json, title, audience, message_type, content, media_url, link_url,
        reply_markup_json, poll_config_json, total_targets, delivered_count, failed_count, status, results_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      botChannelId || null,
      destinationIds?.length ? JSON.stringify(destinationIds) : null,
      title || msgText.slice(0, 50) || `${messageType} broadcast`,
      audience,
      messageType,
      msgText,
      mediaUrl || null,
      linkUrl || null,
      replyMarkup ? JSON.stringify(replyMarkup) : null,
      pollConfig ? JSON.stringify(pollConfig) : null,
      targets.length,
      sentCount,
      failedCount,
      failedCount > 0 && sentCount === 0 ? 'failed' : 'completed',
      JSON.stringify(perTargetResults)
    );

    logActivity('telegram', 'telegram_broadcast', sentCount > 0 ? 'success' : 'failed', `Broadcast "${title || messageType}": ${sentCount}/${targets.length} delivered`);
    res.json({
      success: true,
      broadcastId: Number(broadcastRes.lastInsertRowid),
      count: sentCount,
      totalTargets: targets.length,
      failedCount,
      results: perTargetResults
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/telegram/broadcasts
router.get('/broadcasts', (req, res) => {
  try {
    const broadcasts = db.prepare('SELECT * FROM telegram_broadcasts ORDER BY created_at DESC LIMIT 40').all();
    res.json({ success: true, broadcasts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/telegram/send-interactive (Supports single target OR multiple destinationIds simultaneously)
router.post('/send-interactive', async (req, res) => {
  try {
    const {
      chatId,
      botChannelId = null,
      destinationIds = [],
      messageType = 'text',
      title = '',
      content = '',
      mediaUrl = '',
      linkUrl = '',
      disableLinkPreview = false,
      replyMarkup = null,
      pollConfig = null
    } = req.body;

    if ((messageType === 'poll' || messageType === 'quiz') && (!pollConfig || !pollConfig.question)) {
      return res.status(400).json({ success: false, error: 'Poll question and options are required.' });
    }

    // Build target list: explicit destinationIds OR single chatId
    const dispatchTargets = [];
    if (Array.isArray(destinationIds) && destinationIds.length > 0) {
      for (const did of destinationIds) {
        const dest = db.prepare('SELECT * FROM telegram_destinations WHERE id = ?').get(Number(String(did).replace(/^tg_dest_/, '')));
        if (dest) {
          dispatchTargets.push({
            destinationId: dest.id,
            label: dest.label,
            chatId: dest.chat_id,
            botChannelId: botChannelId || dest.bot_channel_id
          });
        }
      }
    }

    if (dispatchTargets.length === 0) {
      const fallbackChat = (chatId && String(chatId).trim()) || getSetting('TELEGRAM_CHANNEL_ID');
      if (!fallbackChat) {
        return res.status(400).json({ success: false, error: 'Select at least one Telegram destination or provide a Chat ID.' });
      }
      dispatchTargets.push({
        destinationId: null,
        label: fallbackChat,
        chatId: fallbackChat,
        botChannelId
      });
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
            replyMarkup
          });
        } else {
          sendOut = await sendRichTelegramMessage({
            chatId: t.chatId,
            botChannelId: t.botChannelId,
            destinationId: t.destinationId,
            messageType,
            title,
            content,
            mediaUrl,
            linkUrl,
            disableLinkPreview,
            replyMarkup,
            senderName: 'Interactive Builder'
          });
        }
        perResults.push({
          destinationId: t.destinationId,
          label: t.label,
          chatId: t.chatId,
          botChannelId: t.botChannelId,
          status: 'sent',
          messageId: sendOut.messageId
        });
      } catch (err) {
        perResults.push({
          destinationId: t.destinationId,
          label: t.label,
          chatId: t.chatId,
          botChannelId: t.botChannelId,
          status: 'failed',
          error: err.message
        });
      }
    }

    const sentCount = perResults.filter(r => r.status === 'sent').length;
    if (sentCount === 0 && perResults.length === 1) {
      return res.status(400).json({ success: false, error: perResults[0].error, results: perResults });
    }

    logActivity('telegram', 'interactive_send', sentCount > 0 ? 'success' : 'error', `Interactive ${messageType}: ${sentCount}/${perResults.length} destination(s) succeeded`);
    res.json({
      success: sentCount > 0,
      sentCount,
      total: perResults.length,
      failedCount: perResults.length - sentCount,
      results: perResults
    });
  } catch (err) {
    logActivity('telegram', 'interactive_send', 'error', `Failed interactive Telegram send: ${err.message}`);
    res.status(400).json({ success: false, error: err.message });
  }
});

// GET /api/telegram/conversations (Leads enriched with latest message preview & bot filter)
router.get('/conversations', (req, res) => {
  try {
    const { botChannelId } = req.query;
    const whereClause = botChannelId && botChannelId !== 'all' ? "WHERE COALESCE(l.bot_channel_id, '') = ?" : '';
    const params = botChannelId && botChannelId !== 'all' ? [botChannelId] : [];
    const leads = db.prepare(`
      SELECT l.*,
        COALESCE(NULLIF(b.custom_label, ''), b.display_name) as bot_name,
        (SELECT m.message_text FROM telegram_messages m WHERE m.chat_id = l.chat_id AND COALESCE(m.bot_channel_id, '') = COALESCE(l.bot_channel_id, '') ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) as last_message,
        (SELECT m.direction FROM telegram_messages m WHERE m.chat_id = l.chat_id AND COALESCE(m.bot_channel_id, '') = COALESCE(l.bot_channel_id, '') ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) as last_direction,
        (SELECT COUNT(*) FROM telegram_messages m WHERE m.chat_id = l.chat_id AND COALESCE(m.bot_channel_id, '') = COALESCE(l.bot_channel_id, '')) as message_count,
        (SELECT COUNT(*) FROM telegram_messages m WHERE m.chat_id = l.chat_id AND COALESCE(m.bot_channel_id, '') = COALESCE(l.bot_channel_id, '') AND m.is_escalated = 1) as escalated_count
      FROM telegram_leads l
      LEFT JOIN channels b ON l.bot_channel_id = b.id
      ${whereClause}
      ORDER BY l.last_interaction_at DESC, l.created_at DESC
    `).all(...params);
    res.json({ success: true, conversations: leads });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/telegram/leads/:chatId/toggle-bot (Pause/Resume AI Auto-Reply for human takeover)
router.post('/leads/:chatId/toggle-bot', (req, res) => {
  try {
    const { chatId } = req.params;
    const { bot_paused, botChannelId } = req.body;
    const nextPaused = bot_paused ? 1 : 0;
    if (botChannelId !== undefined && botChannelId !== null) {
      db.prepare("UPDATE telegram_leads SET bot_paused = ?, updated_at = CURRENT_TIMESTAMP WHERE chat_id = ? AND COALESCE(bot_channel_id, '') = ?")
        .run(nextPaused, String(chatId), String(botChannelId));
    } else {
      db.prepare('UPDATE telegram_leads SET bot_paused = ?, updated_at = CURRENT_TIMESTAMP WHERE chat_id = ?')
        .run(nextPaused, String(chatId));
    }
    res.json({ success: true, bot_paused: nextPaused });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Commands CRUD + Bot API Sync (supports global OR per-bot bot_channel_id)
router.get('/commands', (req, res) => {
  try {
    const { botChannelId } = req.query;
    const commands = botChannelId && botChannelId !== 'all'
      ? db.prepare("SELECT * FROM telegram_commands WHERE COALESCE(bot_channel_id, '') = ? OR COALESCE(bot_channel_id, '') = '' ORDER BY sort_order ASC, id ASC").all(botChannelId)
      : db.prepare('SELECT * FROM telegram_commands ORDER BY sort_order ASC, id ASC').all();
    res.json({ success: true, commands });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/commands', (req, res) => {
  try {
    const { bot_channel_id = '', command, description, response_text, reply_markup, is_active = 1, sort_order = 10 } = req.body;
    const cleanCmd = String(command || '').replace(/^\//, '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 32);
    if (!cleanCmd || !response_text) {
      return res.status(400).json({ success: false, error: 'Command name and response text are required.' });
    }
    const botKey = String(bot_channel_id || '').trim();
    const markupJson = reply_markup ? (typeof reply_markup === 'string' ? reply_markup : JSON.stringify(reply_markup)) : null;
    const info = db.prepare(`
      INSERT INTO telegram_commands (bot_channel_id, command, description, response_text, reply_markup_json, is_active, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(bot_channel_id, command) DO UPDATE SET
        description = excluded.description,
        response_text = excluded.response_text,
        reply_markup_json = excluded.reply_markup_json,
        is_active = excluded.is_active,
        sort_order = excluded.sort_order,
        updated_at = CURRENT_TIMESTAMP
    `).run(botKey, cleanCmd, description || cleanCmd, response_text, markupJson, is_active ? 1 : 0, Number(sort_order) || 10);

    const saved = db.prepare('SELECT * FROM telegram_commands WHERE bot_channel_id = ? AND command = ?').get(botKey, cleanCmd);
    res.json({ success: true, command: saved, id: Number(info.lastInsertRowid) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/commands/:id', (req, res) => {
  try {
    const { id } = req.params;
    const { command, description, response_text, reply_markup, is_active } = req.body;
    const existing = db.prepare('SELECT * FROM telegram_commands WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ success: false, error: 'Command not found' });

    const cleanCmd = command ? String(command).replace(/^\//, '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 32) : existing.command;
    const markupJson = reply_markup !== undefined ? (reply_markup ? JSON.stringify(reply_markup) : null) : existing.reply_markup_json;

    db.prepare(`
      UPDATE telegram_commands
      SET command = ?, description = ?, response_text = ?, reply_markup_json = ?, is_active = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(cleanCmd, description ?? existing.description, response_text ?? existing.response_text, markupJson, is_active !== undefined ? (is_active ? 1 : 0) : existing.is_active, id);

    const updated = db.prepare('SELECT * FROM telegram_commands WHERE id = ?').get(id);
    res.json({ success: true, command: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/commands/:id', (req, res) => {
  try {
    db.prepare('DELETE FROM telegram_commands WHERE id = ?').run(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/commands/sync', async (req, res) => {
  try {
    const { botChannelId } = req.body || {};
    const result = await syncTelegramBotCommands(null, botChannelId || null);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Scheduled Telegram Messages CRUD + Run Now / Retry (supports multi-destination scheduling)
router.get('/scheduled', (req, res) => {
  try {
    const scheduled = db.prepare(`
      SELECT s.*,
             d.label as destination_label,
             COALESCE(NULLIF(b.custom_label, ''), b.display_name) as bot_name
      FROM telegram_scheduled_messages s
      LEFT JOIN telegram_destinations d ON s.destination_id = d.id
      LEFT JOIN channels b ON s.bot_channel_id = b.id
      ORDER BY s.scheduled_at DESC
      LIMIT 60
    `).all();
    res.json({ success: true, scheduled });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/scheduled', (req, res) => {
  try {
    const {
      title = '',
      chatId,
      botChannelId = null,
      destinationIds = [],
      messageType = 'text',
      content = '',
      mediaUrl = '',
      linkUrl = '',
      disableLinkPreview = false,
      replyMarkup = null,
      pollConfig = null,
      scheduledAt,
      repeatInterval = 'none'
    } = req.body;

    if (!scheduledAt) {
      return res.status(400).json({ success: false, error: 'Scheduled date and time is required.' });
    }

    const targets = [];
    if (Array.isArray(destinationIds) && destinationIds.length > 0) {
      for (const did of destinationIds) {
        const dest = db.prepare('SELECT * FROM telegram_destinations WHERE id = ?').get(Number(String(did).replace(/^tg_dest_/, '')));
        if (dest) {
          targets.push({ chatId: dest.chat_id, botChannelId: botChannelId || dest.bot_channel_id, destinationId: dest.id, label: dest.label });
        }
      }
    }

    if (targets.length === 0) {
      const targetChat = (chatId && String(chatId).trim()) || getSetting('TELEGRAM_CHANNEL_ID');
      if (!targetChat) {
        return res.status(400).json({ success: false, error: 'Select at least one Telegram destination or provide a Chat ID.' });
      }
      targets.push({ chatId: targetChat, botChannelId, destinationId: null, label: targetChat });
    }

    const insertStmt = db.prepare(`
      INSERT INTO telegram_scheduled_messages (
        bot_channel_id, destination_id, title, chat_id, message_type, content, media_url, link_url,
        disable_link_preview, reply_markup_json, poll_config_json,
        scheduled_at, repeat_interval, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime(?), ?, 'pending')
    `);

    const createdItems = [];
    for (const t of targets) {
      const resInsert = insertStmt.run(
        t.botChannelId || null,
        t.destinationId || null,
        title || pollConfig?.question || content.slice(0, 50) || `Scheduled ${messageType}`,
        t.chatId,
        messageType,
        content,
        mediaUrl || null,
        linkUrl || null,
        disableLinkPreview ? 1 : 0,
        replyMarkup ? JSON.stringify(replyMarkup) : null,
        pollConfig ? JSON.stringify(pollConfig) : null,
        scheduledAt,
        repeatInterval || 'none'
      );
      createdItems.push(db.prepare('SELECT * FROM telegram_scheduled_messages WHERE id = ?').get(Number(resInsert.lastInsertRowid)));
    }

    res.json({ success: true, item: createdItems[0], items: createdItems, count: createdItems.length });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/scheduled/:id', (req, res) => {
  try {
    db.prepare('DELETE FROM telegram_scheduled_messages WHERE id = ?').run(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/scheduled/:id/run-now', async (req, res) => {
  try {
    const out = await dispatchScheduledTelegramMessageById(req.params.id, { force: true });
    res.json({ success: true, ...out });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Webhook endpoint (supports optional /:botId for multi-bot webhook URLs — verified + deduplicated)
router.post('/webhook/:botId?', async (req, res) => {
  try {
    const botId = req.params.botId || '';
    let botSecret = '';
    if (botId) {
      const { bot } = resolveBotChannelRow({ botChannelId: botId });
      try {
        const meta = JSON.parse(bot?.metadata || '{}');
        botSecret = meta?.webhookSecret || '';
      } catch {}
    }

    const verification = verifyTelegramWebhookRequest(req, botSecret);
    if (!verification.valid) {
      return res.status(verification.status || 401).json({ ok: false, error: verification.reason });
    }
    if (verification.isDuplicate) {
      return res.json({ ok: true, duplicate: true });
    }

    await processTelegramUpdate(req.body, botId);
    res.json({ ok: true });
  } catch (err) {
    console.error('[Telegram Webhook Error]:', err.message);
    res.status(200).json({ ok: false, error: err.message });
  }
});

// GET /api/telegram/settings
router.get('/settings', (req, res) => {
  try {
    res.json({
      success: true,
      settings: {
        TELEGRAM_BOT_TOKEN: maskSecret(getSetting('TELEGRAM_BOT_TOKEN')),
        hasTelegramBotToken: Boolean(getSetting('TELEGRAM_BOT_TOKEN')),
        TELEGRAM_BOT_USERNAME: getSetting('TELEGRAM_BOT_USERNAME') || '',
        TELEGRAM_CHANNEL_ID: getSetting('TELEGRAM_CHANNEL_ID') || '',
        TELEGRAM_AUTO_REPLY_ENABLED: getSetting('TELEGRAM_AUTO_REPLY_ENABLED') || '1',
        TELEGRAM_HUMAN_HELP_NAME: getSetting('TELEGRAM_HUMAN_HELP_NAME') || 'Support Manager',
        TELEGRAM_HUMAN_HELP_PHONE: getSetting('TELEGRAM_HUMAN_HELP_PHONE') || '',
        TELEGRAM_HUMAN_HELP_EMAIL: getSetting('TELEGRAM_HUMAN_HELP_EMAIL') || '',
        TELEGRAM_HUMAN_HELP_HANDLE: getSetting('TELEGRAM_HUMAN_HELP_HANDLE') || '',
        TELEGRAM_WELCOME_MESSAGE: getSetting('TELEGRAM_BOT_WELCOME') || getSetting('TELEGRAM_WELCOME_MESSAGE') || 'Hello {name}! Welcome to our Telegram assistant.',
        TELEGRAM_BOT_WELCOME: getSetting('TELEGRAM_BOT_WELCOME') || '',
        TELEGRAM_BOT_PERSONALITY: getSetting('TELEGRAM_BOT_PERSONALITY') || '',
        TELEGRAM_BOT_STYLE: getSetting('TELEGRAM_BOT_STYLE') || 'conversational',
        TELEGRAM_BOT_FALLBACK: getSetting('TELEGRAM_BOT_FALLBACK') || '',
        TELEGRAM_AI_PROVIDER: getSetting('TELEGRAM_AI_PROVIDER') || 'auto',
        TELEGRAM_AI_MODEL: getSetting('TELEGRAM_AI_MODEL') || '',
        TELEGRAM_HUMAN_HANDOFF_KEYWORDS: getSetting('TELEGRAM_HUMAN_HANDOFF_KEYWORDS') || '',
        TELEGRAM_HUMAN_HANDOFF_MESSAGE: getSetting('TELEGRAM_HUMAN_HANDOFF_MESSAGE') || '',
        TELEGRAM_DEFAULT_NOTIFY_CHAT_ID: getSetting('TELEGRAM_DEFAULT_NOTIFY_CHAT_ID') || '',
        TELEGRAM_KNOWLEDGE_BASE: getSetting('TELEGRAM_KNOWLEDGE_BASE') || ''
      },
      aiProviders: getAvailableAiProviders()
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/telegram/settings
router.post('/settings', async (req, res) => {
  try {
    const allowedKeys = [
      'TELEGRAM_BOT_TOKEN',
      'TELEGRAM_BOT_USERNAME',
      'TELEGRAM_CHANNEL_ID',
      'TELEGRAM_AUTO_REPLY_ENABLED',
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
      'TELEGRAM_KNOWLEDGE_BASE'
    ];

    const prevToken = getSetting('TELEGRAM_BOT_TOKEN');

    for (const key of allowedKeys) {
      if (req.body[key] !== undefined && !isMaskedPlaceholder(req.body[key])) {
        setSetting(key, req.body[key]);
      }
    }

    const newToken = getSetting('TELEGRAM_BOT_TOKEN');
    if (newToken && newToken !== prevToken) {
      stopTelegramPolling();
      startTelegramPolling().catch(console.error);
    }

    res.json({ success: true, message: 'Telegram settings saved' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
