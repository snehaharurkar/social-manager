const express = require('express');
const router = express.Router();
const {
  query, queryOne, execute, getSetting, setSetting, logActivity,
  encryptChannelToken, decryptChannelRow, parseJsonField
} = require('../db');
const { runFullSync } = require('../services/scheduler');
const { getUplikaInstagramAccounts } = require('../services/uplika');
const { getUplikaFacebookPages, verifyFacebookChannel } = require('../services/facebook');
const { verifyTelegramBot, verifyTelegramChannel, isHttpPollerEnabled, startBotPolling, stopBotPolling } = require('../services/telegram');
const { refreshYouTubeAccessToken } = require('../services/youtube');
const { ensureExtendedSchema } = require('../services/schemaUpgrades');
const { isMaskedPlaceholder } = require('../services/cryptoVault');
const { listUnifiedPublishingTargets } = require('../services/targetResolver');

const enableHttpPoller = () => isHttpPollerEnabled() && (Boolean(global.__telegramPollerOwner) || String(process.env.RUN_EMBEDDED_WORKER || 'false').toLowerCase() === 'true');

router.get('/targets', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    await ensureExtendedSchema(wsId);
    const targets = await listUnifiedPublishingTargets(wsId);
    res.json({ success: true, targets });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const channels = await query(
      `SELECT id, workspace_id, platform, platform_id, display_name, custom_label, username, avatar_url,
              token_expires_at, metadata, status, created_at, updated_at
       FROM channels
       WHERE workspace_id = $1
       ORDER BY platform, created_at DESC`,
      [wsId]
    );

    const formatted = channels.map(c => {
      const meta = parseJsonField(c.metadata, {});
      if (meta && meta.apiKey) delete meta.apiKey;
      return {
        ...c,
        display_name: c.custom_label || c.display_name,
        meta,
        isTokenValid: c.token_expires_at ? Number(c.token_expires_at) > Date.now() : true
      };
    });

    res.json({ success: true, channels: formatted });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const channel = await queryOne(
      `SELECT id, workspace_id, platform, platform_id, display_name, custom_label, username, avatar_url,
              token_expires_at, metadata, status, created_at, updated_at
       FROM channels WHERE id = $1 AND workspace_id = $2`,
      [req.params.id, wsId]
    );
    if (!channel) return res.status(404).json({ success: false, error: 'Channel not found' });

    const meta = parseJsonField(channel.metadata, {});
    if (meta && meta.apiKey) delete meta.apiKey;

    res.json({
      success: true,
      channel: {
        ...channel,
        display_name: channel.custom_label || channel.display_name,
        meta,
        isTokenValid: channel.token_expires_at ? Number(channel.token_expires_at) > Date.now() : true
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/:id', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { id } = req.params;
    const channel = await queryOne('SELECT * FROM channels WHERE id = $1 AND workspace_id = $2', [id, wsId]);
    if (!channel) return res.status(404).json({ success: false, error: 'Channel not found' });

    const {
      display_name, custom_label, username, platform_id, access_token,
      metadata, status: newStatus, auto_reply_enabled, publishing_enabled, target_chat_id
    } = req.body;

    const existingMeta = parseJsonField(channel.metadata, {});
    const updatedMeta = { ...existingMeta, ...(metadata || {}) };

    if (auto_reply_enabled !== undefined) {
      updatedMeta.autoReplyEnabled = Boolean(auto_reply_enabled);
      if (channel.platform === 'telegram') {
        updatedMeta.aiConfig = { ...(updatedMeta.aiConfig || {}), autoReplyEnabled: Boolean(auto_reply_enabled) };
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

    const updated = await queryOne(
      `UPDATE channels
       SET display_name = $1, custom_label = $2, username = $3, platform_id = $4,
           access_token = $5, metadata = $6::jsonb, status = $7, updated_at = NOW()
       WHERE id = $8 AND workspace_id = $9
       RETURNING id, workspace_id, platform, platform_id, display_name, custom_label, username, avatar_url, metadata, status, updated_at`,
      [finalDisplayName, finalLabel, finalUsername, finalPlatformId, finalToken, JSON.stringify(updatedMeta), finalStatus, id, wsId]
    );

    if (channel.platform === 'telegram' && enableHttpPoller()) {
      stopBotPolling(id);
      if (finalStatus === 'active' && finalToken) {
        const refreshedBot = decryptChannelRow(await queryOne('SELECT * FROM channels WHERE id = $1 AND workspace_id = $2', [id, wsId]));
        startBotPolling(refreshedBot);
      }
    }

    await logActivity(channel.platform, 'channel_edit', 'success', `Updated configuration for ${channel.platform} account "${finalLabel || finalDisplayName}"`, wsId);
    const parsedMeta = parseJsonField(updated.metadata, {});
    if (parsedMeta.apiKey) delete parsedMeta.apiKey;

    res.json({
      success: true,
      channel: { ...updated, display_name: updated.custom_label || updated.display_name, meta: parsedMeta },
      message: 'Channel configuration updated successfully'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/:id/test', async (req, res) => {
  const wsId = req.user.workspaceId;
  const { id } = req.params;
  const rawChannel = await queryOne('SELECT * FROM channels WHERE id = $1 AND workspace_id = $2', [id, wsId]);
  if (!rawChannel) return res.status(404).json({ success: false, error: 'Account not found' });

  const channel = decryptChannelRow(rawChannel);
  const meta = parseJsonField(channel.metadata, {});

  try {
    let message = '';
    if (channel.platform === 'youtube') {
      let token = channel.access_token;
      if (channel.refresh_token && channel.token_expires_at && Date.now() > (Number(channel.token_expires_at) - 60000)) {
        const refreshed = await refreshYouTubeAccessToken(channel.refresh_token, wsId);
        token = refreshed.accessToken;
        await execute(
          'UPDATE channels SET access_token = $1, token_expires_at = $2, updated_at = NOW() WHERE id = $3 AND workspace_id = $4',
          [encryptChannelToken(refreshed.accessToken), refreshed.expiresAt, id, wsId]
        );
      }
      const ytRes = await fetch(
        `https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&id=${encodeURIComponent(channel.platform_id)}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      const ytData = await ytRes.json().catch(() => ({}));
      if (!ytRes.ok || !ytData.items?.length) {
        throw new Error(ytData.error?.message || `YouTube channel verification failed (HTTP ${ytRes.status}).`);
      }
      message = `Verified YouTube channel "${ytData.items[0].snippet?.title}" (${ytData.items[0].statistics?.subscriberCount || 0} subscribers).`;
    } else if (channel.platform === 'instagram') {
      if (meta.provider === 'uplika') {
        const accounts = await getUplikaInstagramAccounts(channel.access_token);
        const matched = (meta.connectionId && accounts.find(a => String(a.connectionId) === String(meta.connectionId))) || accounts[0];
        if (!matched) throw new Error('Matching Uplika Instagram connection was not found in workspace.');
        message = `Verified Instagram account @${matched.handle} via Uplika.`;
      } else {
        const igRes = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(channel.platform_id)}?fields=id,username,name&access_token=${encodeURIComponent(channel.access_token)}`);
        const igData = await igRes.json().catch(() => ({}));
        if (!igRes.ok || igData.error) throw new Error(igData.error?.message || `Instagram Graph API check failed (HTTP ${igRes.status}).`);
        message = `Verified Instagram @${igData.username || igData.name} via Meta Graph API.`;
      }
    } else if (channel.platform === 'telegram') {
      const bot = await verifyTelegramBot(channel.access_token);
      message = `Verified Telegram Bot @${bot.username} (${bot.firstName}).`;
    } else if (channel.platform === 'facebook') {
      message = await verifyFacebookChannel(channel);
    }

    delete meta.lastError;
    meta.lastTestedAt = new Date().toISOString();
    await execute("UPDATE channels SET status = 'active', metadata = $1::jsonb, updated_at = NOW() WHERE id = $2 AND workspace_id = $3", [JSON.stringify(meta), id, wsId]);
    await logActivity(channel.platform, 'account_test', 'success', message, wsId);
    res.json({ success: true, message });
  } catch (err) {
    meta.lastError = err.message;
    meta.lastTestedAt = new Date().toISOString();
    await execute("UPDATE channels SET status = 'needs_reauth', metadata = $1::jsonb, updated_at = NOW() WHERE id = $2 AND workspace_id = $3", [JSON.stringify(meta), id, wsId]);
    await logActivity(channel.platform, 'account_test', 'failed', `${channel.display_name}: ${err.message}`, wsId);
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { id } = req.params;
    const channel = await queryOne('SELECT display_name, custom_label, platform FROM channels WHERE id = $1 AND workspace_id = $2', [id, wsId]);
    if (!channel) return res.status(404).json({ success: false, error: 'Channel not found' });

    if (channel.platform === 'telegram') {
      if (enableHttpPoller()) stopBotPolling(id);
      await execute('DELETE FROM telegram_destinations WHERE bot_channel_id = $1 AND workspace_id = $2', [id, wsId]);
    }

    await execute('DELETE FROM channels WHERE id = $1 AND workspace_id = $2', [id, wsId]);
    await logActivity(channel.platform, 'channel_disconnect', 'success', `Disconnected ${channel.platform} account "${channel.custom_label || channel.display_name}"`, wsId);
    res.json({ success: true, message: 'Account disconnected cleanly without affecting sibling accounts' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/sync', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    runFullSync(wsId).catch(console.error);
    res.json({ success: true, message: 'Sync started in background' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/** The Uplika key to connect with: the one sent, or the one already saved in Settings. */
async function resolveUplikaApiKey(sentKey, wsId) {
  const saved = String((await getSetting('UPLIKA_API_KEY', wsId)) || '').trim();
  const sent = isMaskedPlaceholder(sentKey) ? '' : String(sentKey || '').trim();
  return { apiKey: sent || saved, saved };
}

/** Saves a key that just worked, so it never has to be entered twice. Settings may replace the saved one. */
async function rememberUplikaApiKey({ apiKey, saved, replaceSaved, wsId }) {
  if (apiKey !== saved && (!saved || replaceSaved === true)) await setSetting('UPLIKA_API_KEY', apiKey, wsId);
}

router.post('/connect-uplika', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { apiKey: sentKey, saveKey, mcpUrl, customUsername, customLabel, connectionId: requestedConnId } = req.body || {};
    const { apiKey, saved } = await resolveUplikaApiKey(sentKey, wsId);
    if (!apiKey) return res.status(400).json({ success: false, error: 'Paste your Uplika API key, or save it in Settings first.' });

    const accounts = await getUplikaInstagramAccounts(apiKey);
    const chosenList = requestedConnId ? accounts.filter(a => String(a.connectionId) === String(requestedConnId)) : accounts;
    if (chosenList.length === 0) return res.status(404).json({ success: false, error: 'Requested Instagram connection ID was not found.' });
    await rememberUplikaApiKey({ apiKey, saved, replaceSaved: saveKey, wsId });

    const connected = [];
    for (let idx = 0; idx < chosenList.length; idx++) {
      const verified = chosenList[idx];
      const rawHandle = idx === 0 && customUsername ? customUsername.replace(/^@/, '') : verified.handle.replace(/^@/, '');
      const username = `@${rawHandle}`;
      const displayName = (idx === 0 && customLabel?.trim()) || verified.displayName || rawHandle;
      const baseSlug = `ig_uplika_${verified.connectionId || rawHandle.replace(/[^a-zA-Z0-9_]/g, '')}`;
      const channelId = wsId === '00000000-0000-4000-8000-000000000001' ? baseSlug : `${baseSlug}_${wsId.slice(0, 8)}`;

      const metadata = JSON.stringify({
        provider: 'uplika',
        connectionId: verified.connectionId,
        mcpUrl: mcpUrl || 'https://api.uplika.com/mcp',
        verifiedAt: new Date().toISOString()
      });

      await execute(
        `INSERT INTO channels (
          id, workspace_id, platform, platform_id, display_name, custom_label, username, avatar_url,
          access_token, metadata, status, updated_at
        ) VALUES ($1, $2, 'instagram', $3, $4, $5, $6, $7, $8, $9::jsonb, 'active', NOW())
        ON CONFLICT(id) DO UPDATE SET
          platform_id = excluded.platform_id,
          display_name = COALESCE(NULLIF(channels.custom_label, ''), excluded.display_name),
          custom_label = COALESCE(excluded.custom_label, channels.custom_label),
          username = excluded.username,
          avatar_url = excluded.avatar_url,
          access_token = excluded.access_token,
          metadata = excluded.metadata,
          status = 'active',
          updated_at = NOW()`,
        [
          channelId, wsId, verified.connectionId || channelId, displayName,
          idx === 0 && customLabel?.trim() ? customLabel.trim() : null,
          username, verified.avatarUrl, encryptChannelToken(apiKey), metadata
        ]
      );

      await logActivity('instagram', 'channel_connect', 'success', `Connected Instagram ${username} via Uplika`, wsId);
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

// Connects the Facebook Page(s) linked in Uplika. The API key saved in Settings is used when none
// is sent, so a workspace that already uses Uplika for Instagram needs no new key.
router.post('/connect-facebook', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { apiKey: sentKey, saveKey, customLabel, connectionId: requestedConnId } = req.body || {};
    const { apiKey, saved } = await resolveUplikaApiKey(sentKey, wsId);
    if (!apiKey) {
      return res.status(400).json({ success: false, error: 'Paste your Uplika API key, or save it in Settings first.' });
    }

    const pages = await getUplikaFacebookPages(apiKey);
    const chosen = requestedConnId ? pages.filter((p) => p.connectionId === String(requestedConnId)) : pages;
    if (chosen.length === 0) return res.status(404).json({ success: false, error: 'The requested Facebook Page was not found in Uplika.' });
    await rememberUplikaApiKey({ apiKey, saved, replaceSaved: saveKey, wsId });

    const connected = [];
    for (let idx = 0; idx < chosen.length; idx++) {
      const page = chosen[idx];
      const label = idx === 0 && customLabel?.trim() ? customLabel.trim() : null;
      const baseSlug = `fb_uplika_${page.connectionId}`;
      const channelId = wsId === '00000000-0000-4000-8000-000000000001' ? baseSlug : `${baseSlug}_${wsId.slice(0, 8)}`;
      const username = `@${page.handle}`;
      const metadata = JSON.stringify({
        provider: 'uplika',
        connectionId: page.connectionId,
        pageName: page.displayName,
        replyMissing: page.replyMissing,
        verifiedAt: new Date().toISOString()
      });

      await execute(
        `INSERT INTO channels (
          id, workspace_id, platform, platform_id, display_name, custom_label, username, avatar_url,
          access_token, metadata, status, updated_at
        ) VALUES ($1, $2, 'facebook', $3, $4, $5, $6, $7, $8, $9::jsonb, 'active', NOW())
        ON CONFLICT(id) DO UPDATE SET
          platform_id = excluded.platform_id,
          display_name = excluded.display_name,
          custom_label = COALESCE(excluded.custom_label, channels.custom_label),
          username = excluded.username,
          avatar_url = excluded.avatar_url,
          access_token = excluded.access_token,
          metadata = COALESCE(channels.metadata, '{}'::jsonb) || excluded.metadata,
          status = 'active',
          updated_at = NOW()`,
        [channelId, wsId, page.connectionId, page.displayName, label, username, page.avatarUrl, encryptChannelToken(apiKey), metadata]
      );
      await logActivity('facebook', 'channel_connect', 'success', `Connected Facebook Page "${page.displayName}" via Uplika`, wsId);
      connected.push({ channelId, username, displayName: label || page.displayName, connectionId: page.connectionId });
    }

    res.json({ success: true, count: connected.length, channels: connected, channelId: connected[0].channelId, displayName: connected[0].displayName });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/connect-telegram', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { botToken, channelId: targetChannel, customLabel, destLabel } = req.body;
    if (!botToken || !botToken.trim()) return res.status(400).json({ success: false, error: 'Telegram Bot Token is required' });

    const cleanToken = botToken.trim();
    const bot = await verifyTelegramBot(cleanToken);
    const baseBotId = `tg_bot_${bot.botId}`;
    const channelRecordId = wsId === '00000000-0000-4000-8000-000000000001' ? baseBotId : `${baseBotId}_${wsId.slice(0, 8)}`;
    const label = (customLabel || '').trim() || null;
    const displayName = label || `${bot.firstName} (@${bot.username})`;
    const username = `@${bot.username}`;
    const cleanTarget = (targetChannel || '').trim();
    const targetChat = cleanTarget || bot.botId;

    const existingRow = await queryOne('SELECT metadata FROM channels WHERE id = $1 AND workspace_id = $2', [channelRecordId, wsId]);
    const prevMeta = parseJsonField(existingRow?.metadata, {});

    const metadata = JSON.stringify({
      ...prevMeta,
      entityType: 'bot',
      botId: bot.botId,
      botUsername: bot.username,
      targetChatId: cleanTarget || prevMeta.targetChatId || '',
      // New bots get NO AI overrides: they inherit the workspace's shared knowledge
      // base, enquiry flow and AI settings immediately. Reconnecting keeps any
      // existing per-bot settings.
      aiConfig: prevMeta.aiConfig || {
        autoReplyEnabled: true,
        autoWelcomeMenu: true
      },
      connectedAt: prevMeta.connectedAt || new Date().toISOString()
    });

    await execute(
      `INSERT INTO channels (
        id, workspace_id, platform, platform_id, display_name, custom_label, username, avatar_url,
        access_token, metadata, status, updated_at
      ) VALUES ($1, $2, 'telegram', $3, $4, $5, $6, $7, $8, $9::jsonb, 'active', NOW())
      ON CONFLICT(id) DO UPDATE SET
        platform_id = COALESCE(NULLIF(excluded.platform_id, ''), channels.platform_id),
        display_name = COALESCE(NULLIF(excluded.custom_label, ''), NULLIF(channels.custom_label, ''), excluded.display_name),
        custom_label = COALESCE(excluded.custom_label, channels.custom_label),
        username = excluded.username,
        access_token = excluded.access_token,
        metadata = excluded.metadata,
        status = 'active',
        updated_at = NOW()`,
      [
        channelRecordId, wsId, targetChat, displayName, label, username,
        'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=120&auto=format&fit=crop&q=80',
        encryptChannelToken(cleanToken), metadata
      ]
    );

    if (!(await getSetting('TELEGRAM_BOT_TOKEN', wsId))) await setSetting('TELEGRAM_BOT_TOKEN', cleanToken, wsId);
    // Pin the workspace's default bot (used for alerts and sends that name no bot)
    // the first time one exists, so connecting a second bot never silently changes
    // where existing alerts go.
    if (!(await getSetting('TELEGRAM_DEFAULT_BOT_ID', wsId))) {
      const firstBot = await queryOne(
        "SELECT id FROM channels WHERE workspace_id = $1 AND platform = 'telegram' AND status = 'active' ORDER BY created_at ASC LIMIT 1",
        [wsId]
      );
      if (firstBot) await setSetting('TELEGRAM_DEFAULT_BOT_ID', String(firstBot.id), wsId);
    }
    if (!(await getSetting('TELEGRAM_BOT_USERNAME', wsId))) await setSetting('TELEGRAM_BOT_USERNAME', bot.username, wsId);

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
      registeredDest = await queryOne(
        `INSERT INTO telegram_destinations (workspace_id, label, chat_id, dest_type, bot_channel_id, title, username, can_post, member_status, status, last_error)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT(workspace_id, bot_channel_id, chat_id) DO UPDATE SET
           label = excluded.label, title = excluded.title, username = excluded.username,
           can_post = excluded.can_post, member_status = excluded.member_status,
           status = excluded.status, last_error = excluded.last_error, updated_at = NOW()
         RETURNING *`,
        [
          wsId, dLabel, dChatId, verifiedDest.type || 'channel', channelRecordId,
          verifiedDest.title || dLabel, verifiedDest.username || null,
          verifiedDest.canPost ? 1 : 0, verifiedDest.memberStatus || 'unknown',
          verifiedDest.error ? 'error' : 'active', verifiedDest.error || null
        ]
      );
    }

    if (enableHttpPoller()) {
      const botRow = decryptChannelRow(await queryOne('SELECT * FROM channels WHERE id = $1 AND workspace_id = $2', [channelRecordId, wsId]));
      startBotPolling(botRow);
    }

    await logActivity('telegram', 'channel_connect', 'success', `Connected Telegram Bot @${bot.username} (${displayName})`, wsId);
    res.json({ success: true, channelId: channelRecordId, username, displayName, bot, destination: registeredDest });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
