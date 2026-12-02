const express = require('express');
const router = express.Router();
const { db, getSetting, setSetting, logActivity, encryptChannelToken, decryptChannelRow } = require('../db');
const { runFullSync } = require('../services/scheduler');
const { getUplikaInstagramAccounts } = require('../services/uplika');
const { verifyTelegramBot, verifyTelegramChannel, startBotPolling, stopBotPolling } = require('../services/telegram');
const { refreshYouTubeAccessToken } = require('../services/youtube');
const { ensureExtendedSchema } = require('../services/schemaUpgrades');
const { listUnifiedPublishingTargets } = require('../services/targetResolver');

ensureExtendedSchema();

// List all publishable targets across platforms (YouTube channels, Instagram accounts, Telegram destinations)
router.get('/targets', (req, res) => {
  try {
    const targets = listUnifiedPublishingTargets();
    res.json({ success: true, targets });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// List all connected channels
router.get('/', (req, res) => {
  try {
    const channels = db.prepare(`
      SELECT id, platform, platform_id, display_name, custom_label, username, avatar_url, 
             token_expires_at, metadata, status, created_at, updated_at
      FROM channels
      ORDER BY platform, created_at DESC
    `).all();

    const formatted = channels.map(c => {
      let meta = {};
      try { meta = JSON.parse(c.metadata || '{}'); } catch {}
      if (meta && meta.apiKey) delete meta.apiKey;
      return {
        ...c,
        display_name: c.custom_label || c.display_name,
        meta,
        isTokenValid: c.token_expires_at ? c.token_expires_at > Date.now() : true
      };
    });

    res.json({ success: true, channels: formatted });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Get a single channel by ID
router.get('/:id', (req, res) => {
  try {
    const { id } = req.params;
    const channel = db.prepare(`
      SELECT id, platform, platform_id, display_name, custom_label, username, avatar_url, 
             token_expires_at, metadata, status, created_at, updated_at
      FROM channels WHERE id = ?
    `).get(id);

    if (!channel) {
      return res.status(404).json({ success: false, error: 'Channel not found' });
    }

    let meta = {};
    try { meta = JSON.parse(channel.metadata || '{}'); } catch {}
    if (meta && meta.apiKey) delete meta.apiKey;

    res.json({
      success: true,
      channel: {
        ...channel,
        display_name: channel.custom_label || channel.display_name,
        meta,
        isTokenValid: channel.token_expires_at ? channel.token_expires_at > Date.now() : true
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Update an existing channel's configuration (isolated to that specific account)
router.put('/:id', (req, res) => {
  try {
    const { id } = req.params;
    const channel = db.prepare('SELECT * FROM channels WHERE id = ?').get(id);

    if (!channel) {
      return res.status(404).json({ success: false, error: 'Channel not found' });
    }

    const {
      display_name,
      custom_label,
      username,
      platform_id,
      access_token,
      metadata,
      status: newStatus,
      auto_reply_enabled,
      publishing_enabled,
      target_chat_id
    } = req.body;

    let existingMeta = {};
    try { existingMeta = JSON.parse(channel.metadata || '{}'); } catch {}

    const updatedMeta = {
      ...existingMeta,
      ...(metadata || {})
    };

    if (auto_reply_enabled !== undefined) {
      updatedMeta.autoReplyEnabled = Boolean(auto_reply_enabled);
      if (channel.platform === 'telegram') {
        updatedMeta.aiConfig = {
          ...(updatedMeta.aiConfig || {}),
          autoReplyEnabled: Boolean(auto_reply_enabled)
        };
      }
    }
    if (publishing_enabled !== undefined) updatedMeta.publishingEnabled = Boolean(publishing_enabled);
    if (target_chat_id !== undefined) updatedMeta.targetChatId = target_chat_id;

    const finalLabel = custom_label !== undefined
      ? (String(custom_label).trim() || null)
      : (display_name !== undefined ? String(display_name).trim() : channel.custom_label);
    const finalDisplayName = display_name !== undefined ? display_name.trim() : channel.display_name;
    const finalUsername = username !== undefined ? (username.startsWith('@') ? username : `@${username}`) : channel.username;
    const finalPlatformId = target_chat_id || platform_id || channel.platform_id;
    const finalStatus = newStatus || channel.status || 'active';

    let finalToken = channel.access_token;
    if (access_token && !access_token.includes('••••')) {
      finalToken = encryptChannelToken(access_token.trim());
    }

    db.prepare(`
      UPDATE channels 
      SET display_name = ?,
          custom_label = ?,
          username = ?,
          platform_id = ?,
          access_token = ?,
          metadata = ?,
          status = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      finalDisplayName,
      finalLabel,
      finalUsername,
      finalPlatformId,
      finalToken,
      JSON.stringify(updatedMeta),
      finalStatus,
      id
    );

    if (channel.platform === 'telegram') {
      stopBotPolling(id);
      if (finalStatus === 'active' && finalToken) {
        const refreshedBot = db.prepare('SELECT * FROM channels WHERE id = ?').get(id);
        startBotPolling(refreshedBot);
      }
    }

    logActivity(channel.platform, 'channel_edit', 'success', `Updated configuration for ${channel.platform} account "${finalLabel || finalDisplayName}"`);

    const updated = db.prepare('SELECT id, platform, platform_id, display_name, custom_label, username, avatar_url, metadata, status, updated_at FROM channels WHERE id = ?').get(id);
    let parsedMeta = {};
    try { parsedMeta = JSON.parse(updated.metadata || '{}'); } catch {}

    res.json({
      success: true,
      channel: {
        ...updated,
        display_name: updated.custom_label || updated.display_name,
        meta: parsedMeta
      },
      message: 'Channel configuration updated successfully'
    });
  } catch (err) {
    console.error('Error updating channel:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Live test a specific connected account (never fakes success)
router.post('/:id/test', async (req, res) => {
  const { id } = req.params;
  const rawChannel = db.prepare('SELECT * FROM channels WHERE id = ?').get(id);
  if (!rawChannel) {
    return res.status(404).json({ success: false, error: 'Account not found' });
  }
  const channel = decryptChannelRow(rawChannel);

  let meta = {};
  try { meta = JSON.parse(channel.metadata || '{}'); } catch {}

  try {
    let message = '';
    if (channel.platform === 'youtube') {
      let token = channel.access_token;
      if (channel.refresh_token && channel.token_expires_at && Date.now() > (channel.token_expires_at - 60000)) {
        const refreshed = await refreshYouTubeAccessToken(channel.refresh_token);
        token = refreshed.accessToken;
        db.prepare('UPDATE channels SET access_token = ?, token_expires_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .run(encryptChannelToken(refreshed.accessToken), refreshed.expiresAt, id);
      }
      const ytRes = await fetch(
        `https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&id=${encodeURIComponent(channel.platform_id)}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      const ytData = await ytRes.json().catch(() => ({}));
      if (!ytRes.ok || !ytData.items?.length) {
        throw new Error(ytData.error?.message || `YouTube channel "${channel.display_name}" verification failed (HTTP ${ytRes.status}).`);
      }
      message = `Verified YouTube channel "${ytData.items[0].snippet?.title}" (${ytData.items[0].statistics?.subscriberCount || 0} subscribers).`;
    } else if (channel.platform === 'instagram') {
      if (meta.provider === 'uplika') {
        const accounts = await getUplikaInstagramAccounts(channel.access_token);
        const matched = (meta.connectionId && accounts.find(a => String(a.connectionId) === String(meta.connectionId))) || accounts[0];
        if (!matched) {
          throw new Error('Matching Uplika Instagram connection was not found in workspace.');
        }
        message = `Verified Instagram account @${matched.handle} via Uplika.`;
      } else {
        const igRes = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(channel.platform_id)}?fields=id,username,name&access_token=${encodeURIComponent(channel.access_token)}`);
        const igData = await igRes.json().catch(() => ({}));
        if (!igRes.ok || igData.error) {
          throw new Error(igData.error?.message || `Instagram Graph API check failed (HTTP ${igRes.status}).`);
        }
        message = `Verified Instagram @${igData.username || igData.name} via Meta Graph API.`;
      }
    } else if (channel.platform === 'telegram') {
      const bot = await verifyTelegramBot(channel.access_token);
      message = `Verified Telegram Bot @${bot.username} (${bot.firstName}).`;
    }

    delete meta.lastError;
    meta.lastTestedAt = new Date().toISOString();
    db.prepare("UPDATE channels SET status = 'active', metadata = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(JSON.stringify(meta), id);

    logActivity(channel.platform, 'account_test', 'success', message);
    res.json({ success: true, message });
  } catch (err) {
    meta.lastError = err.message;
    meta.lastTestedAt = new Date().toISOString();
    db.prepare("UPDATE channels SET status = 'needs_reauth', metadata = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(JSON.stringify(meta), id);

    logActivity(channel.platform, 'account_test', 'failed', `${channel.display_name}: ${err.message}`);
    res.status(400).json({ success: false, error: err.message });
  }
});

// Disconnect a single account without affecting other accounts on the same platform
router.delete('/:id', (req, res) => {
  try {
    const { id } = req.params;
    const channel = db.prepare('SELECT display_name, custom_label, platform FROM channels WHERE id = ?').get(id);
    
    if (!channel) {
      return res.status(404).json({ success: false, error: 'Channel not found' });
    }

    if (channel.platform === 'telegram') {
      stopBotPolling(id);
      db.prepare('DELETE FROM telegram_destinations WHERE bot_channel_id = ?').run(id);
    }

    db.prepare('DELETE FROM channels WHERE id = ?').run(id);
    logActivity(channel.platform, 'channel_disconnect', 'success', `Disconnected ${channel.platform} account "${channel.custom_label || channel.display_name}"`);

    res.json({ success: true, message: 'Account disconnected cleanly without affecting sibling accounts' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Trigger manual sync for all or single channel
router.post('/sync', async (req, res) => {
  try {
    runFullSync().catch(console.error);
    res.json({ success: true, message: 'Sync started in background' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Connect one or multiple Instagram accounts via Uplika / MCP
router.post('/connect-uplika', async (req, res) => {
  try {
    const { apiKey, mcpUrl, customUsername, customLabel, connectionId: requestedConnId } = req.body;
    if (!apiKey && !mcpUrl) {
      return res.status(400).json({ success: false, error: 'Uplika API Key or MCP URL is required.' });
    }

    const accounts = await getUplikaInstagramAccounts(apiKey);
    const chosenList = requestedConnId
      ? accounts.filter(a => String(a.connectionId) === String(requestedConnId))
      : accounts;

    if (chosenList.length === 0) {
      return res.status(404).json({ success: false, error: 'Requested Instagram connection ID was not found in Uplika.' });
    }

    const connected = [];
    for (let idx = 0; idx < chosenList.length; idx++) {
      const verified = chosenList[idx];
      const rawHandle = idx === 0 && customUsername ? customUsername.replace(/^@/, '') : verified.handle.replace(/^@/, '');
      const username = `@${rawHandle}`;
      const displayName = (idx === 0 && customLabel?.trim()) || verified.displayName || rawHandle;
      const channelId = `ig_uplika_${verified.connectionId || rawHandle.replace(/[^a-zA-Z0-9_]/g, '')}`;

      const metadata = JSON.stringify({
        provider: 'uplika',
        connectionId: verified.connectionId,
        mcpUrl: mcpUrl || 'https://api.uplika.com/mcp',
        verifiedAt: new Date().toISOString()
      });

      db.prepare(`
        INSERT INTO channels (
          id, platform, platform_id, display_name, custom_label, username, avatar_url,
          access_token, metadata, status, updated_at
        ) VALUES (?, 'instagram', ?, ?, ?, ?, ?, ?, ?, 'active', CURRENT_TIMESTAMP)
        ON CONFLICT(id) DO UPDATE SET
          platform_id = excluded.platform_id,
          display_name = COALESCE(NULLIF(channels.custom_label, ''), excluded.display_name),
          custom_label = COALESCE(excluded.custom_label, channels.custom_label),
          username = excluded.username,
          avatar_url = excluded.avatar_url,
          access_token = excluded.access_token,
          metadata = excluded.metadata,
          status = 'active',
          updated_at = CURRENT_TIMESTAMP
      `).run(
        channelId,
        verified.connectionId || channelId,
        displayName,
        idx === 0 && customLabel?.trim() ? customLabel.trim() : null,
        username,
        verified.avatarUrl,
        encryptChannelToken(apiKey),
        metadata
      );

      logActivity('instagram', 'channel_connect', 'success', `Connected Instagram ${username} (${displayName}) via Uplika`);
      connected.push({ channelId, username, displayName, connectionId: verified.connectionId });
    }

    res.json({
      success: true,
      count: connected.length,
      channels: connected,
      channelId: connected[0]?.channelId,
      username: connected[0]?.username,
      displayName: connected[0]?.displayName,
      connectionId: connected[0]?.connectionId
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Connect a Telegram Bot (+ optionally register an initial Channel/Group destination)
router.post('/connect-telegram', async (req, res) => {
  try {
    const { botToken, channelId: targetChannel, customLabel, destLabel } = req.body;
    if (!botToken || !botToken.trim()) {
      return res.status(400).json({ success: false, error: 'Telegram Bot Token is required' });
    }

    const cleanToken = botToken.trim();
    const bot = await verifyTelegramBot(cleanToken);
    const channelRecordId = `tg_bot_${bot.botId}`;
    const label = (customLabel || '').trim() || null;
    const displayName = label || `${bot.firstName} (@${bot.username})`;
    const username = `@${bot.username}`;
    const cleanTarget = (targetChannel || '').trim();
    const targetChat = cleanTarget || bot.botId;

    const existingRow = db.prepare('SELECT metadata FROM channels WHERE id = ?').get(channelRecordId);
    let prevMeta = {};
    try { prevMeta = JSON.parse(existingRow?.metadata || '{}'); } catch {}

    const metadata = JSON.stringify({
      ...prevMeta,
      entityType: 'bot',
      botId: bot.botId,
      botUsername: bot.username,
      targetChatId: cleanTarget || prevMeta.targetChatId || '',
      aiConfig: prevMeta.aiConfig || {
        autoReplyEnabled: true,
        provider: 'auto',
        style: 'conversational',
        personality: `Helpful Telegram assistant for ${bot.firstName}.`
      },
      connectedAt: prevMeta.connectedAt || new Date().toISOString()
    });

    db.prepare(`
      INSERT INTO channels (
        id, platform, platform_id, display_name, custom_label, username, avatar_url,
        access_token, metadata, status, updated_at
      ) VALUES (?, 'telegram', ?, ?, ?, ?, ?, ?, ?, 'active', CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        platform_id = COALESCE(NULLIF(excluded.platform_id, ''), channels.platform_id),
        display_name = COALESCE(NULLIF(excluded.custom_label, ''), NULLIF(channels.custom_label, ''), excluded.display_name),
        custom_label = COALESCE(excluded.custom_label, channels.custom_label),
        username = excluded.username,
        access_token = excluded.access_token,
        metadata = excluded.metadata,
        status = 'active',
        updated_at = CURRENT_TIMESTAMP
    `).run(
      channelRecordId,
      targetChat,
      displayName,
      label,
      username,
      'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=120&auto=format&fit=crop&q=80',
      encryptChannelToken(cleanToken),
      metadata
    );

    // Seed global defaults ONLY if empty (do not overwrite sibling bots!)
    if (!getSetting('TELEGRAM_BOT_TOKEN')) setSetting('TELEGRAM_BOT_TOKEN', cleanToken);
    if (!getSetting('TELEGRAM_BOT_USERNAME')) setSetting('TELEGRAM_BOT_USERNAME', bot.username);

    let registeredDest = null;
    if (cleanTarget) {
      let verifiedDest = null;
      try {
        verifiedDest = await verifyTelegramChannel(cleanTarget, cleanToken);
      } catch (e) {
        verifiedDest = { chatId: cleanTarget, title: cleanTarget, type: 'channel', canPost: false, memberStatus: 'unverified', error: e.message };
      }
      const dLabel = (destLabel || '').trim() || verifiedDest.title || cleanTarget;
      const dChatId = verifiedDest.chatId || cleanTarget;
      db.prepare(`
        INSERT INTO telegram_destinations (label, chat_id, dest_type, bot_channel_id, title, username, can_post, member_status, status, last_error)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(bot_channel_id, chat_id) DO UPDATE SET
          label = excluded.label,
          title = excluded.title,
          username = excluded.username,
          can_post = excluded.can_post,
          member_status = excluded.member_status,
          status = excluded.status,
          last_error = excluded.last_error,
          updated_at = CURRENT_TIMESTAMP
      `).run(
        dLabel,
        dChatId,
        verifiedDest.type || 'channel',
        channelRecordId,
        verifiedDest.title || dLabel,
        verifiedDest.username || null,
        verifiedDest.canPost ? 1 : 0,
        verifiedDest.memberStatus || 'unknown',
        verifiedDest.error ? 'error' : 'active',
        verifiedDest.error || null
      );
      registeredDest = db.prepare('SELECT * FROM telegram_destinations WHERE bot_channel_id = ? AND chat_id = ?').get(channelRecordId, dChatId);
    }

    const botRow = decryptChannelRow(db.prepare('SELECT * FROM channels WHERE id = ?').get(channelRecordId));
    startBotPolling(botRow);

    logActivity('telegram', 'channel_connect', 'success', `Connected Telegram Bot @${bot.username} (${displayName})`);
    res.json({
      success: true,
      channelId: channelRecordId,
      username,
      displayName,
      bot,
      destination: registeredDest
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
