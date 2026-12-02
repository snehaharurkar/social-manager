const { db, decryptChannelRow } = require('../db');
const { ensureExtendedSchema } = require('./schemaUpgrades');

ensureExtendedSchema();

/**
 * Resolves either a standard channels row (yt_*, ig_*, tg_bot_*)
 * OR a registered Telegram channel/group destination (tg_dest_<id>)
 * into a unified target object usable by posts.js and scheduler.js.
 */
function resolvePublishingTarget(targetId) {
  if (!targetId) return null;
  const raw = String(targetId).trim();

  if (raw.startsWith('tg_dest_')) {
    const destId = Number(raw.replace('tg_dest_', ''));
    if (Number.isNaN(destId)) return null;
    const dest = db.prepare('SELECT * FROM telegram_destinations WHERE id = ?').get(destId);
    if (!dest) return null;

    const bot = decryptChannelRow(dest.bot_channel_id
      ? db.prepare("SELECT * FROM channels WHERE id = ? AND platform = 'telegram'").get(dest.bot_channel_id)
      : db.prepare("SELECT * FROM channels WHERE platform = 'telegram' AND status = 'active' ORDER BY created_at ASC LIMIT 1").get());

    return {
      id: `tg_dest_${dest.id}`,
      platform: 'telegram',
      platform_id: dest.chat_id,
      display_name: dest.label || dest.title || dest.chat_id,
      custom_label: dest.label || dest.title,
      username: dest.username || `@${dest.dest_type || 'channel'}`,
      avatar_url: 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=120&auto=format&fit=crop&q=80',
      access_token: bot?.access_token || '',
      refresh_token: null,
      token_expires_at: null,
      status: dest.is_active === 0 ? 'paused' : (dest.status || 'active'),
      bot_channel_id: bot?.id || dest.bot_channel_id,
      bot_name: bot?.display_name || null,
      destination_id: dest.id,
      dest_type: dest.dest_type,
      metadata: JSON.stringify({
        targetChatId: dest.chat_id,
        destType: dest.dest_type,
        botChannelId: bot?.id || dest.bot_channel_id,
        botName: bot?.display_name || null,
        canPost: Boolean(dest.can_post)
      })
    };
  }

  const ch = decryptChannelRow(db.prepare(`
    SELECT * FROM channels
    WHERE id = ? OR platform_id = ? OR username = ?
    LIMIT 1
  `).get(raw, raw, raw));

  if (!ch) return null;
  return {
    ...ch,
    display_name: ch.custom_label || ch.display_name
  };
}

/**
 * Returns all selectable targets for the Multi-Account Publishing Composer:
 * - Every YouTube channel
 * - Every Instagram account
 * - Every Telegram destination (tg_dest_<id>)
 * - Any legacy Telegram bot row that does not yet have explicit destinations
 */
function listUnifiedPublishingTargets() {
  const rows = db.prepare(`
    SELECT id, platform, platform_id, display_name, custom_label, username, avatar_url,
           token_expires_at, metadata, status, created_at, updated_at
    FROM channels
    WHERE platform != 'telegram'
    ORDER BY platform, created_at DESC
  `).all();

  const targets = rows.map(c => {
    let meta = {};
    try { meta = JSON.parse(c.metadata || '{}'); } catch {}
    return {
      ...c,
      display_name: c.custom_label || c.display_name,
      meta,
      isTokenValid: c.token_expires_at ? c.token_expires_at > Date.now() : true
    };
  });

  const dests = db.prepare(`
    SELECT d.*, b.display_name as bot_display_name, b.custom_label as bot_custom_label, b.username as bot_username, b.status as bot_status
    FROM telegram_destinations d
    LEFT JOIN channels b ON d.bot_channel_id = b.id
    WHERE d.is_active = 1
    ORDER BY d.created_at DESC, d.id DESC
  `).all();

  const botsWithDests = new Set(dests.map(d => String(d.bot_channel_id)));

  for (const d of dests) {
    targets.push({
      id: `tg_dest_${d.id}`,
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

  // Fallback for legacy single-bot configs with no rows in telegram_destinations
  const legacyBots = db.prepare("SELECT * FROM channels WHERE platform = 'telegram' AND status = 'active'").all();
  for (const bot of legacyBots) {
    if (botsWithDests.has(String(bot.id))) continue;
    let meta = {};
    try { meta = JSON.parse(bot.metadata || '{}'); } catch {}
    if (meta.targetChatId || (bot.platform_id && bot.platform_id !== meta.botId)) {
      targets.push({
        id: bot.id,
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
