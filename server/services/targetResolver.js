const { queryOne, query, parseJsonField, decryptChannelRow } = require('../db');
const { getCurrentWorkspaceId } = require('./requestContext');

/**
 * Resolves either a standard channels row (yt_*, ig_*, tg_bot_*)
 * OR a registered Telegram channel/group destination (tg_dest_<id>)
 * strictly within the active workspace.
 */
async function resolvePublishingTarget(targetId, workspaceId = null) {
  if (!targetId) return null;
  const raw = String(targetId).trim();
  const wsId = getCurrentWorkspaceId(workspaceId);

  if (raw.startsWith('tg_dest_')) {
    const destId = Number(raw.replace('tg_dest_', ''));
    if (Number.isNaN(destId)) return null;
    const dest = await queryOne(
      'SELECT * FROM telegram_destinations WHERE id = $1 AND workspace_id = $2',
      [destId, wsId]
    );
    if (!dest) return null;

    const rawBot = dest.bot_channel_id
      ? await queryOne("SELECT * FROM channels WHERE id = $1 AND platform = 'telegram' AND workspace_id = $2", [dest.bot_channel_id, wsId])
      : await queryOne("SELECT * FROM channels WHERE platform = 'telegram' AND status = 'active' AND workspace_id = $1 ORDER BY created_at ASC LIMIT 1", [wsId]);
    const bot = decryptChannelRow(rawBot);

    return {
      id: `tg_dest_${dest.id}`,
      workspace_id: dest.workspace_id,
      platform: 'telegram',
      platform_id: dest.chat_id,
      display_name: dest.label || dest.title || dest.chat_id,
      custom_label: dest.label || dest.title,
      username: dest.username || `@${dest.chat_id}`,
      avatar_url: 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=120&auto=format&fit=crop&q=80',
      access_token: bot?.access_token || '',
      refresh_token: null,
      token_expires_at: null,
      status: dest.status || 'active',
      metadata: JSON.stringify({
        entityType: 'destination',
        destinationId: dest.id,
        destType: dest.dest_type,
        botChannelId: dest.bot_channel_id || bot?.id || '',
        botName: bot?.display_name || null,
        canPost: Boolean(dest.can_post)
      })
    };
  }

  const ch = decryptChannelRow(await queryOne(
    `SELECT * FROM channels
     WHERE workspace_id = $1 AND (id = $2 OR platform_id = $2 OR username = $2)
     LIMIT 1`,
    [wsId, raw]
  ));

  if (!ch) return null;
  return {
    ...ch,
    display_name: ch.custom_label || ch.display_name
  };
}

/**
 * Returns all selectable targets for the Multi-Account Publishing Composer in the workspace.
 */
async function listUnifiedPublishingTargets(workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const rows = await query(
    `SELECT id, workspace_id, platform, platform_id, display_name, custom_label, username, avatar_url,
            token_expires_at, metadata, status, created_at, updated_at
     FROM channels
     WHERE workspace_id = $1 AND platform != 'telegram'
     ORDER BY platform, created_at DESC`,
    [wsId]
  );

  const targets = rows.map(c => {
    const meta = parseJsonField(c.metadata, {});
    return {
      ...c,
      display_name: c.custom_label || c.display_name,
      meta,
      isTokenValid: c.token_expires_at ? Number(c.token_expires_at) > Date.now() : true
    };
  });

  const dests = await query(
    `SELECT d.*, b.display_name AS bot_display_name, b.custom_label AS bot_custom_label, b.username AS bot_username, b.status AS bot_status
     FROM telegram_destinations d
     LEFT JOIN channels b ON d.bot_channel_id = b.id AND b.workspace_id = d.workspace_id
     WHERE d.workspace_id = $1 AND d.is_active = 1
     ORDER BY d.created_at DESC, d.id DESC`,
    [wsId]
  );

  const botsWithDests = new Set(dests.map(d => String(d.bot_channel_id)));

  for (const d of dests) {
    targets.push({
      id: `tg_dest_${d.id}`,
      workspace_id: d.workspace_id,
      platform: 'telegram',
      platform_id: d.chat_id,
      display_name: d.label || d.title || d.chat_id,
      custom_label: d.label,
      username: d.username || `${d.dest_type || 'channel'} • via ${d.bot_custom_label || d.bot_display_name || 'Bot'}`,
      avatar_url: 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=120&auto=format&fit=crop&q=80',
      status: d.bot_status && d.bot_status !== 'active' ? d.bot_status : (d.status || 'active'),
      isTokenValid: true,
      meta: {
        entityType: 'destination',
        destinationId: d.id,
        destType: d.dest_type,
        targetChatId: d.chat_id,
        botChannelId: d.bot_channel_id,
        botName: d.bot_custom_label || d.bot_display_name || d.bot_username,
        canPost: Boolean(d.can_post)
      },
      created_at: d.created_at
    });
  }

  const legacyBots = await query(
    "SELECT * FROM channels WHERE workspace_id = $1 AND platform = 'telegram' AND status = 'active'",
    [wsId]
  );
  for (const bot of legacyBots) {
    if (botsWithDests.has(String(bot.id))) continue;
    const meta = parseJsonField(bot.metadata, {});
    if (meta.targetChatId || (bot.platform_id && bot.platform_id !== meta.botId)) {
      targets.push({
        id: bot.id,
        workspace_id: bot.workspace_id,
        platform: 'telegram',
        platform_id: meta.targetChatId || bot.platform_id,
        display_name: bot.custom_label || bot.display_name,
        custom_label: bot.custom_label,
        username: bot.username,
        avatar_url: bot.avatar_url,
        status: bot.status,
        isTokenValid: true,
        meta,
        created_at: bot.created_at
      });
    }
  }

  return targets;
}

module.exports = {
  resolvePublishingTarget,
  listUnifiedPublishingTargets
};
