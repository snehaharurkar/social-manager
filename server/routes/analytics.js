const express = require('express');
const router = express.Router();
const { query, queryOne, parseJsonField, getSetting } = require('../db');

function getDateCondition(range, start, end, field = 'created_at', paramOffset = 2) {
  if (range === 'custom' && start && end) {
    return {
      sql: `${field} >= $${paramOffset}::timestamptz AND ${field} <= ($${paramOffset + 1}::text || ' 23:59:59+00')::timestamptz`,
      params: [start, end]
    };
  }

  let days = 30;
  if (range === '7d') days = 7;
  else if (range === '90d') days = 90;

  return {
    sql: `${field} >= NOW() - ($${paramOffset}::int * INTERVAL '1 day')`,
    params: [days]
  };
}

router.get('/overview', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { range = '30d', start, end } = req.query;
    const dateCond = getDateCondition(range, start, end, 'created_at', 2);
    const postCond = getDateCondition(range, start, end, 'scheduled_at', 2);

    const commentsStats = await queryOne(
      `SELECT COUNT(*)::int AS total, SUM(CASE WHEN replied = 1 THEN 1 ELSE 0 END)::int AS replied
       FROM comments WHERE workspace_id = $1 AND ${dateCond.sql}`,
      [wsId, ...dateCond.params]
    );
    const totalComments = commentsStats?.total || 0;
    const repliedComments = commentsStats?.replied || 0;
    const responseRate = totalComments > 0 ? Math.round((repliedComments / totalComments) * 100) : 0;

    const postsStats = await queryOne(
      `SELECT COUNT(*)::int AS total,
              SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END)::int AS published,
              SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END)::int AS pending,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END)::int AS failed
       FROM scheduled_posts WHERE workspace_id = $1 AND ${postCond.sql}`,
      [wsId, ...postCond.params]
    );

    const execsStats = await queryOne(
      `SELECT COUNT(*)::int AS total,
              SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END)::int AS successful,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END)::int AS failed
       FROM automation_executions WHERE workspace_id = $1 AND ${dateCond.sql}`,
      [wsId, ...dateCond.params]
    );
    const totalExecs = execsStats?.total || 0;
    const successExecs = execsStats?.successful || 0;
    const failedExecs = execsStats?.failed || 0;
    const autoSuccessRate = totalExecs > 0 ? Math.round((successExecs / totalExecs) * 100) : (failedExecs === 0 ? 100 : 0);

    const callingStats = await queryOne(
      `SELECT COUNT(*)::int AS total,
              SUM(CASE WHEN call_status IN ('completed', 'interested', 'needs_follow_up') THEN 1 ELSE 0 END)::int AS completed,
              COALESCE(SUM(call_duration), 0)::int AS duration_secs
       FROM calling_leads WHERE workspace_id = $1 AND ${dateCond.sql}`,
      [wsId, ...dateCond.params]
    );

    const waMessages = (await queryOne(`SELECT COUNT(*)::int AS c FROM whatsapp_messages WHERE workspace_id = $1 AND ${dateCond.sql}`, [wsId, ...dateCond.params]))?.c || 0;
    const igMessages = (await queryOne(`SELECT COUNT(*)::int AS c FROM instagram_messages WHERE workspace_id = $1 AND ${dateCond.sql}`, [wsId, ...dateCond.params]))?.c || 0;
    const tgMessages = (await queryOne(`SELECT COUNT(*)::int AS c FROM telegram_messages WHERE workspace_id = $1 AND ${dateCond.sql}`, [wsId, ...dateCond.params]))?.c || 0;
    const activeChannels = (await queryOne("SELECT COUNT(*)::int AS c FROM channels WHERE workspace_id = $1 AND status = 'active'", [wsId]))?.c || 0;

    res.json({
      success: true,
      range,
      summary: {
        totalComments,
        repliedComments,
        responseRate,
        totalPosts: postsStats?.total || 0,
        publishedPosts: postsStats?.published || 0,
        pendingPosts: postsStats?.pending || 0,
        failedPosts: postsStats?.failed || 0,
        totalExecs,
        successExecs,
        failedExecs,
        autoSuccessRate,
        callingLeads: callingStats?.total || 0,
        completedCalls: callingStats?.completed || 0,
        callDurationMinutes: Math.round((callingStats?.duration_secs || 0) / 60),
        waMessages,
        igMessages,
        tgMessages,
        activeChannels
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/youtube', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { range = '30d', start, end } = req.query;
    const postCond = getDateCondition(range, start, end, 'scheduled_at', 2);
    const commentCond = getDateCondition(range, start, end, 'created_at', 2);

    const channels = await query("SELECT * FROM channels WHERE workspace_id = $1 AND platform = 'youtube'", [wsId]);
    const parsedChannels = channels.map(c => {
      const meta = parseJsonField(c.metadata, {});
      return {
        id: c.id,
        name: c.display_name,
        subscribers: meta.subscriberCount || 0,
        totalViews: meta.viewCount || 0,
        totalVideos: meta.videoCount || 0,
        avatar: c.avatar_url
      };
    });

    const postsStats = await queryOne(
      `SELECT COUNT(*)::int AS total,
              SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END)::int AS published,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END)::int AS failed
       FROM scheduled_posts WHERE workspace_id = $1 AND platform = 'youtube' AND ${postCond.sql}`,
      [wsId, ...postCond.params]
    );

    const commentsStats = await queryOne(
      `SELECT COUNT(*)::int AS total, SUM(CASE WHEN replied = 1 THEN 1 ELSE 0 END)::int AS replied
       FROM comments WHERE workspace_id = $1 AND platform = 'youtube' AND ${commentCond.sql}`,
      [wsId, ...commentCond.params]
    );

    const topVideos = await query(
      `SELECT id, title, content, published_url, scheduled_at, status
       FROM scheduled_posts WHERE workspace_id = $1 AND platform = 'youtube' AND status = 'published' AND ${postCond.sql}
       ORDER BY id DESC LIMIT 5`,
      [wsId, ...postCond.params]
    );

    const totalComments = commentsStats?.total || 0;
    const repliedComments = commentsStats?.replied || 0;

    res.json({
      success: true,
      range,
      channels: parsedChannels,
      metrics: {
        totalPublished: postsStats?.published || 0,
        failedUploads: postsStats?.failed || 0,
        totalComments,
        repliedComments,
        responseRate: totalComments > 0 ? Math.round((repliedComments / totalComments) * 100) : 0
      },
      topVideos
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/instagram', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { range = '30d', start, end } = req.query;
    const postCond = getDateCondition(range, start, end, 'scheduled_at', 2);
    const msgCond = getDateCondition(range, start, end, 'created_at', 2);

    const channels = await query("SELECT * FROM channels WHERE workspace_id = $1 AND platform = 'instagram'", [wsId]);
    const parsedChannels = channels.map(c => {
      const meta = parseJsonField(c.metadata, {});
      return {
        id: c.id,
        name: c.display_name,
        provider: meta.provider || 'meta_graph',
        followers: meta.followersCount || 'Available via Meta Business Suite',
        avatar: c.avatar_url
      };
    });

    const postsStats = await queryOne(
      `SELECT COUNT(*)::int AS total,
              SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END)::int AS published,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END)::int AS failed
       FROM scheduled_posts WHERE workspace_id = $1 AND platform = 'instagram' AND ${postCond.sql}`,
      [wsId, ...postCond.params]
    );

    const dmsStats = await queryOne(
      `SELECT COUNT(*)::int AS total,
              SUM(CASE WHEN direction = 'inbound' THEN 1 ELSE 0 END)::int AS inbound,
              SUM(CASE WHEN direction = 'outbound' THEN 1 ELSE 0 END)::int AS outbound
       FROM instagram_messages WHERE workspace_id = $1 AND ${msgCond.sql}`,
      [wsId, ...msgCond.params]
    );

    const leadsCount = (await queryOne(`SELECT COUNT(*)::int AS c FROM instagram_leads WHERE workspace_id = $1 AND ${msgCond.sql}`, [wsId, ...msgCond.params]))?.c || 0;
    const recentPosts = await query(
      `SELECT id, title, content, media_url, published_url, scheduled_at, status
       FROM scheduled_posts WHERE workspace_id = $1 AND platform = 'instagram' AND status = 'published' AND ${postCond.sql}
       ORDER BY id DESC LIMIT 5`,
      [wsId, ...postCond.params]
    );

    res.json({
      success: true,
      range,
      channels: parsedChannels,
      metrics: {
        totalPublished: postsStats?.published || 0,
        failedPosts: postsStats?.failed || 0,
        totalDMs: dmsStats?.total || 0,
        inboundDMs: dmsStats?.inbound || 0,
        outboundDMs: dmsStats?.outbound || 0,
        leadsCaptured: leadsCount
      },
      notice: 'Detailed account reach, story views, and follower growth require Meta Business Verification permissions.',
      recentPosts
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/telegram', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { range = '30d', start, end } = req.query;
    const postCond = getDateCondition(range, start, end, 'scheduled_at', 2);
    const msgCond = getDateCondition(range, start, end, 'created_at', 2);

    const channels = await query("SELECT * FROM channels WHERE workspace_id = $1 AND platform = 'telegram'", [wsId]);
    const parsedChannels = channels.map(c => ({ id: c.id, name: c.display_name, channelId: c.platform_id, status: c.status }));

    const postsStats = await queryOne(
      `SELECT COUNT(*)::int AS total,
              SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END)::int AS published,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END)::int AS failed
       FROM scheduled_posts WHERE workspace_id = $1 AND platform = 'telegram' AND ${postCond.sql}`,
      [wsId, ...postCond.params]
    );

    const msgStats = await queryOne(
      `SELECT COUNT(*)::int AS total,
              SUM(CASE WHEN direction = 'inbound' THEN 1 ELSE 0 END)::int AS inbound,
              SUM(CASE WHEN direction = 'outbound' THEN 1 ELSE 0 END)::int AS outbound
       FROM telegram_messages WHERE workspace_id = $1 AND ${msgCond.sql}`,
      [wsId, ...msgCond.params]
    );

    const leadsCount = (await queryOne(`SELECT COUNT(*)::int AS c FROM telegram_leads WHERE workspace_id = $1 AND ${msgCond.sql}`, [wsId, ...msgCond.params]))?.c || 0;

    res.json({
      success: true,
      range,
      channels: parsedChannels,
      metrics: {
        totalPublished: postsStats?.published || 0,
        failedPosts: postsStats?.failed || 0,
        totalMessages: msgStats?.total || 0,
        inboundMessages: msgStats?.inbound || 0,
        outboundMessages: msgStats?.outbound || 0,
        leadsCaptured: leadsCount
      },
      notice: 'Telegram Bot API does not expose subscriber impressions or view counts for standard bots.'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/unified', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { range = '30d', start, end } = req.query;
    const postCond = getDateCondition(range, start, end, 'scheduled_at', 2);
    const actCond = getDateCondition(range, start, end, 'created_at', 2);

    const platformBreakdown = await query(
      `SELECT platform,
              COUNT(*)::int AS total_posts,
              SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END)::int AS published,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END)::int AS failed
       FROM scheduled_posts WHERE workspace_id = $1 AND ${postCond.sql}
       GROUP BY platform`,
      [wsId, ...postCond.params]
    );

    const leadsCalling = (await queryOne(`SELECT COUNT(*)::int AS c FROM calling_leads WHERE workspace_id = $1 AND ${actCond.sql}`, [wsId, ...actCond.params]))?.c || 0;
    const leadsWa = (await queryOne(`SELECT COUNT(*)::int AS c FROM whatsapp_contacts WHERE workspace_id = $1 AND ${actCond.sql}`, [wsId, ...actCond.params]))?.c || 0;
    const leadsIg = (await queryOne(`SELECT COUNT(*)::int AS c FROM instagram_leads WHERE workspace_id = $1 AND ${actCond.sql}`, [wsId, ...actCond.params]))?.c || 0;
    const leadsTg = (await queryOne(`SELECT COUNT(*)::int AS c FROM telegram_leads WHERE workspace_id = $1 AND ${actCond.sql}`, [wsId, ...actCond.params]))?.c || 0;

    const ytComments = (await queryOne(`SELECT COUNT(*)::int AS c FROM comments WHERE workspace_id = $1 AND platform = 'youtube' AND ${actCond.sql}`, [wsId, ...actCond.params]))?.c || 0;
    const igDms = (await queryOne(`SELECT COUNT(*)::int AS c FROM instagram_messages WHERE workspace_id = $1 AND ${actCond.sql}`, [wsId, ...actCond.params]))?.c || 0;
    const tgMsgs = (await queryOne(`SELECT COUNT(*)::int AS c FROM telegram_messages WHERE workspace_id = $1 AND ${actCond.sql}`, [wsId, ...actCond.params]))?.c || 0;

    const comparisonTable = [
      {
        platform: 'YouTube',
        publishedCount: platformBreakdown.find(p => p.platform === 'youtube')?.published || 0,
        failedCount: platformBreakdown.find(p => p.platform === 'youtube')?.failed || 0,
        leadsGenerated: 0,
        interactionMetricName: 'Comments Received',
        interactionValue: ytComments
      },
      {
        platform: 'Instagram',
        publishedCount: platformBreakdown.find(p => p.platform === 'instagram')?.published || 0,
        failedCount: platformBreakdown.find(p => p.platform === 'instagram')?.failed || 0,
        leadsGenerated: leadsIg,
        interactionMetricName: 'DMs Exchanged',
        interactionValue: igDms
      },
      {
        platform: 'Telegram',
        publishedCount: platformBreakdown.find(p => p.platform === 'telegram')?.published || 0,
        failedCount: platformBreakdown.find(p => p.platform === 'telegram')?.failed || 0,
        leadsGenerated: leadsTg,
        interactionMetricName: 'Messages Exchanged',
        interactionValue: tgMsgs
      },
      {
        platform: 'WhatsApp & Calling',
        publishedCount: 0,
        failedCount: 0,
        leadsGenerated: leadsWa + leadsCalling,
        interactionMetricName: 'Calls & Messages',
        interactionValue: leadsCalling
      }
    ];

    res.json({
      success: true,
      range,
      comparisonTable,
      totalContentPublished: comparisonTable.reduce((sum, item) => sum + item.publishedCount, 0),
      totalLeadsGenerated: comparisonTable.reduce((sum, item) => sum + item.leadsGenerated, 0),
      metricDefinitions: {
        youtubeViews: 'Total video views reported directly by YouTube Channel Statistics API.',
        instagramReach: 'Distinct accounts reached; requires Meta Business verification.',
        telegramActivity: 'Direct message interactions with the connected Telegram bot.'
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/timeseries', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { range = '7d' } = req.query;
    let days = 7;
    if (range === '30d') days = 30;
    else if (range === '90d') days = 90;

    const result = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dateStr = d.toISOString().split('T')[0];

      const commentsCount = (await queryOne('SELECT COUNT(*)::int AS c FROM comments WHERE workspace_id = $1 AND created_at::date = $2::date', [wsId, dateStr]))?.c || 0;
      const postsCount = (await queryOne('SELECT COUNT(*)::int AS c FROM scheduled_posts WHERE workspace_id = $1 AND created_at::date = $2::date', [wsId, dateStr]))?.c || 0;
      const activityCount = (await queryOne('SELECT COUNT(*)::int AS c FROM activity_logs WHERE workspace_id = $1 AND created_at::date = $2::date', [wsId, dateStr]))?.c || 0;
      const callsCount = (await queryOne('SELECT COUNT(*)::int AS c FROM calling_leads WHERE workspace_id = $1 AND created_at::date = $2::date', [wsId, dateStr]))?.c || 0;

      result.push({
        date: dateStr,
        label: d.toLocaleDateString('en-US', { weekday: days <= 7 ? 'short' : undefined, month: 'short', day: 'numeric' }),
        comments: commentsCount,
        posts: postsCount,
        activity: activityCount,
        leads: callsCount
      });
    }

    res.json({ success: true, range, timeseries: result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

async function safeQuery(sql, params = [], fallback = []) {
  try {
    return await query(sql, params);
  } catch {
    return fallback;
  }
}

async function safeQueryOne(sql, params = [], fallback = null) {
  try {
    return await queryOne(sql, params);
  } catch {
    return fallback;
  }
}

function buildBuckets({ range = '30d', granularity = 'daily' }) {
  const days = range === '7d' ? 7 : range === '90d' ? 90 : 30;
  const buckets = [];
  const seen = new Set();
  const now = new Date();

  if (granularity === 'monthly') {
    const months = range === '7d' ? 2 : range === '30d' ? 3 : 6;
    for (let i = months - 1; i >= 0; i--) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
      const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      if (!seen.has(key)) {
        seen.add(key);
        buckets.push({
          key,
          label: d.toLocaleDateString('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' })
        });
      }
    }
    return buckets;
  }

  if (granularity === 'weekly') {
    const weeks = Math.max(2, Math.ceil(days / 7));
    for (let i = weeks - 1; i >= 0; i--) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i * 7));
      const dayOfWeek = d.getUTCDay() || 7;
      d.setUTCDate(d.getUTCDate() - dayOfWeek + 1);
      const key = d.toISOString().slice(0, 10);
      if (!seen.has(key)) {
        seen.add(key);
        buckets.push({
          key,
          label: `Wk ${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}`
        });
      }
    }
    return buckets;
  }

  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
    const key = d.toISOString().slice(0, 10);
    if (!seen.has(key)) {
      seen.add(key);
      buckets.push({
        key,
        label: d.toLocaleDateString('en-US', {
          weekday: days <= 7 ? 'short' : undefined,
          month: 'short',
          day: 'numeric',
          timeZone: 'UTC'
        })
      });
    }
  }
  return buckets;
}

function getBucketExpression(field, granularity) {
  if (granularity === 'monthly') return `to_char(date_trunc('month', ${field} AT TIME ZONE 'UTC'), 'YYYY-MM')`;
  if (granularity === 'weekly') return `to_char(date_trunc('week', ${field} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`;
  return `to_char(date_trunc('day', ${field} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`;
}

function computeChangePct(current, previous) {
  if (!Number.isFinite(previous) || previous <= 0) return null;
  return Math.round(((current - previous) / previous) * 100);
}

router.get('/command-centre', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const rawRange = String(req.query.range || '30d').toLowerCase();
    const range = ['7d', '30d', '90d'].includes(rawRange) ? rawRange : '30d';
    const rawGranularity = String(req.query.granularity || 'daily').toLowerCase();
    const granularity = ['daily', 'weekly', 'monthly'].includes(rawGranularity) ? rawGranularity : 'daily';
    const rawPlatform = String(req.query.platform || 'all').toLowerCase();
    const platform = ['all', 'youtube', 'instagram', 'facebook', 'telegram'].includes(rawPlatform) ? rawPlatform : 'all';

    const days = range === '7d' ? 7 : range === '90d' ? 90 : 30;
    const platFilterSql = platform === 'all' ? '' : ' AND platform = $3';
    const baseParams = platform === 'all' ? [wsId, days] : [wsId, days, platform];

    // 1. Connected channels
    const channelRows = await safeQuery(
      `SELECT id, platform, display_name, custom_label, status, metadata, created_at
       FROM channels WHERE workspace_id = $1 ORDER BY created_at DESC`,
      [wsId],
      []
    );
    const whatsappRows = await safeQuery(
      `SELECT id, account_name, status, last_error FROM whatsapp_accounts WHERE workspace_id = $1`,
      [wsId],
      []
    );

    const byPlatformCounts = {
      youtube: channelRows.filter(c => c.platform === 'youtube').length,
      instagram: channelRows.filter(c => c.platform === 'instagram').length,
      facebook: channelRows.filter(c => c.platform === 'facebook').length,
      telegram: channelRows.filter(c => c.platform === 'telegram').length,
      whatsapp: whatsappRows.filter(w => w.status === 'active').length
    };
    const activeChannelsCount = channelRows.filter(c => c.status === 'active').length;
    const needsReauthCount = channelRows.filter(c => c.status === 'needs_reauth').length;

    let youtubeChannelViews = null;
    const ytChannels = channelRows.filter(c => c.platform === 'youtube');
    if (ytChannels.length > 0) {
      let viewSum = 0;
      let hasNumericViews = false;
      for (const ch of ytChannels) {
        const meta = parseJsonField(ch.metadata, {});
        if (meta && meta.viewCount !== undefined && meta.viewCount !== null && meta.viewCount !== '') {
          const parsed = Number(String(meta.viewCount).replace(/[^\d]/g, ''));
          if (Number.isFinite(parsed)) {
            viewSum += parsed;
            hasNumericViews = true;
          }
        }
      }
      if (hasNumericViews) {
        youtubeChannelViews = viewSum;
      }
    }

    // 2. KPI current + previous window comparisons
    const postDateExpr = `COALESCE(published_at, scheduled_at, created_at)`;
    const currentPostStats = await safeQueryOne(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'published')::int AS published,
         COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
         COUNT(*) FILTER (WHERE status = 'pending' AND COALESCE(is_draft, 0) = 0)::int AS pending
       FROM scheduled_posts
       WHERE workspace_id = $1 AND COALESCE(is_draft, 0) = 0
         AND ${postDateExpr} >= NOW() - ($2::int * INTERVAL '1 day')${platFilterSql}`,
      baseParams,
      { published: 0, failed: 0, pending: 0 }
    );

    const prevPostStats = await safeQueryOne(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'published')::int AS published,
         COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
       FROM scheduled_posts
       WHERE workspace_id = $1 AND COALESCE(is_draft, 0) = 0
         AND ${postDateExpr} >= NOW() - (($2::int * 2) * INTERVAL '1 day')
         AND ${postDateExpr} < NOW() - ($2::int * INTERVAL '1 day')${platFilterSql}`,
      baseParams,
      { published: 0, failed: 0 }
    );

    const totalScheduledAll = await safeQueryOne(
      `SELECT COUNT(*)::int AS c, MIN(scheduled_at) AS next_at
       FROM scheduled_posts
       WHERE workspace_id = $1 AND status = 'pending' AND COALESCE(is_draft, 0) = 0${platform === 'all' ? '' : ' AND platform = $2'}`,
      platform === 'all' ? [wsId] : [wsId, platform],
      { c: 0, next_at: null }
    );

    const currentCommentsStats = await safeQueryOne(
      `SELECT COUNT(*)::int AS total, SUM(CASE WHEN replied = 1 THEN 1 ELSE 0 END)::int AS replied
       FROM comments
       WHERE workspace_id = $1 AND created_at >= NOW() - ($2::int * INTERVAL '1 day')${platFilterSql}`,
      baseParams,
      { total: 0, replied: 0 }
    );
    const prevCommentsStats = await safeQueryOne(
      `SELECT COUNT(*)::int AS total
       FROM comments
       WHERE workspace_id = $1
         AND created_at >= NOW() - (($2::int * 2) * INTERVAL '1 day')
         AND created_at < NOW() - ($2::int * INTERVAL '1 day')${platFilterSql}`,
      baseParams,
      { total: 0 }
    );

    const igMsgCurr = platform === 'all' || platform === 'instagram'
      ? ((await safeQueryOne(`SELECT COUNT(*)::int AS c FROM instagram_messages WHERE workspace_id = $1 AND created_at >= NOW() - ($2::int * INTERVAL '1 day')`, [wsId, days]))?.c || 0)
      : 0;
    const tgMsgCurr = platform === 'all' || platform === 'telegram'
      ? ((await safeQueryOne(`SELECT COUNT(*)::int AS c FROM telegram_messages WHERE workspace_id = $1 AND created_at >= NOW() - ($2::int * INTERVAL '1 day')`, [wsId, days]))?.c || 0)
      : 0;
    const waMsgCurr = platform === 'all'
      ? ((await safeQueryOne(`SELECT COUNT(*)::int AS c FROM whatsapp_messages WHERE workspace_id = $1 AND created_at >= NOW() - ($2::int * INTERVAL '1 day')`, [wsId, days]))?.c || 0)
      : 0;

    const igMsgPrev = platform === 'all' || platform === 'instagram'
      ? ((await safeQueryOne(`SELECT COUNT(*)::int AS c FROM instagram_messages WHERE workspace_id = $1 AND created_at >= NOW() - (($2::int * 2) * INTERVAL '1 day') AND created_at < NOW() - ($2::int * INTERVAL '1 day')`, [wsId, days]))?.c || 0)
      : 0;
    const tgMsgPrev = platform === 'all' || platform === 'telegram'
      ? ((await safeQueryOne(`SELECT COUNT(*)::int AS c FROM telegram_messages WHERE workspace_id = $1 AND created_at >= NOW() - (($2::int * 2) * INTERVAL '1 day') AND created_at < NOW() - ($2::int * INTERVAL '1 day')`, [wsId, days]))?.c || 0)
      : 0;
    const waMsgPrev = platform === 'all'
      ? ((await safeQueryOne(`SELECT COUNT(*)::int AS c FROM whatsapp_messages WHERE workspace_id = $1 AND created_at >= NOW() - (($2::int * 2) * INTERVAL '1 day') AND created_at < NOW() - ($2::int * INTERVAL '1 day')`, [wsId, days]))?.c || 0)
      : 0;

    const currMessagesTotal = igMsgCurr + tgMsgCurr + waMsgCurr;
    const prevMessagesTotal = igMsgPrev + tgMsgPrev + waMsgPrev;
    const currInteractions = (currentCommentsStats?.total || 0) + currMessagesTotal;
    const prevInteractions = (prevCommentsStats?.total || 0) + prevMessagesTotal;

    // 3. Publishing Performance time series
    const buckets = buildBuckets({ range, granularity });
    const postBucketExpr = getBucketExpression(postDateExpr, granularity);
    const lookbackDays = granularity === 'monthly' ? Math.max(days, 180) : days;
    const perfParams = platform === 'all' ? [wsId, lookbackDays] : [wsId, lookbackDays, platform];

    const pubRows = await safeQuery(
      `SELECT ${postBucketExpr} AS bucket,
              COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'published')::int AS published,
              COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
              COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
              COUNT(*) FILTER (WHERE status = 'published' AND platform = 'youtube')::int AS youtube,
              COUNT(*) FILTER (WHERE status = 'published' AND platform = 'instagram')::int AS instagram,
              COUNT(*) FILTER (WHERE status = 'published' AND platform = 'facebook')::int AS facebook,
              COUNT(*) FILTER (WHERE status = 'published' AND platform = 'telegram')::int AS telegram
       FROM scheduled_posts
       WHERE workspace_id = $1 AND COALESCE(is_draft, 0) = 0
         AND ${postDateExpr} >= NOW() - ($2::int * INTERVAL '1 day')${platFilterSql}
       GROUP BY 1 ORDER BY 1 ASC`,
      perfParams,
      []
    );
    const pubMap = new Map(pubRows.map(r => [r.bucket, r]));
    const publishingPerformance = buckets.map(b => {
      const r = pubMap.get(b.key);
      return {
        bucket: b.key,
        label: b.label,
        total: r?.total || 0,
        published: r?.published || 0,
        failed: r?.failed || 0,
        pending: r?.pending || 0,
        youtube: r?.youtube || 0,
        instagram: r?.instagram || 0,
        facebook: r?.facebook || 0,
        telegram: r?.telegram || 0
      };
    });

    // 4. Platform Distribution
    const distRows = await safeQuery(
      `SELECT platform,
              COUNT(*)::int AS total_posts,
              COUNT(*) FILTER (WHERE status = 'published')::int AS published_posts
       FROM scheduled_posts
       WHERE workspace_id = $1 AND COALESCE(is_draft, 0) = 0
         AND ${postDateExpr} >= NOW() - ($2::int * INTERVAL '1 day')
       GROUP BY platform`,
      [wsId, days],
      []
    );
    const distTotal = distRows.reduce((s, r) => s + (r.total_posts || 0), 0);
    const allPlatformKeys = Array.from(new Set([
      ...Object.keys(byPlatformCounts).filter(k => k !== 'whatsapp' && (byPlatformCounts[k] > 0 || ['youtube', 'instagram', 'telegram'].includes(k))),
      ...distRows.map(r => r.platform)
    ]));
    const platformDistribution = allPlatformKeys.map(pk => {
      const row = distRows.find(r => r.platform === pk);
      const count = row?.total_posts || 0;
      const publishedCnt = row?.published_posts || 0;
      const label = pk === 'youtube' ? 'YouTube' : pk === 'instagram' ? 'Instagram' : pk === 'facebook' ? 'Facebook' : pk === 'telegram' ? 'Telegram' : pk;
      return {
        platform: pk,
        label,
        postsCount: count,
        publishedCount: publishedCnt,
        channelsCount: byPlatformCounts[pk] ?? channelRows.filter(c => c.platform === pk).length,
        pct: distTotal > 0 ? Math.round((count / distTotal) * 100) : 0
      };
    });

    // 5. Engagement Overview Series (only real stored metrics; unavailable metrics remain null)
    const commentBucketExpr = getBucketExpression('created_at', granularity);
    const commentSeriesRows = await safeQuery(
      `SELECT ${commentBucketExpr} AS bucket,
              COUNT(*)::int AS comments,
              COUNT(*) FILTER (WHERE replied = 1)::int AS replies
       FROM comments
       WHERE workspace_id = $1 AND created_at >= NOW() - ($2::int * INTERVAL '1 day')${platFilterSql}
       GROUP BY 1`,
      perfParams,
      []
    );
    const commentSeriesMap = new Map(commentSeriesRows.map(r => [r.bucket, r]));

    const igSeriesRows = (platform === 'all' || platform === 'instagram')
      ? await safeQuery(
          `SELECT ${getBucketExpression('created_at', granularity)} AS bucket, COUNT(*)::int AS c
           FROM instagram_messages WHERE workspace_id = $1 AND created_at >= NOW() - ($2::int * INTERVAL '1 day') GROUP BY 1`,
          [wsId, lookbackDays],
          []
        )
      : [];
    const tgSeriesRows = (platform === 'all' || platform === 'telegram')
      ? await safeQuery(
          `SELECT ${getBucketExpression('created_at', granularity)} AS bucket, COUNT(*)::int AS c
           FROM telegram_messages WHERE workspace_id = $1 AND created_at >= NOW() - ($2::int * INTERVAL '1 day') GROUP BY 1`,
          [wsId, lookbackDays],
          []
        )
      : [];
    const waSeriesRows = platform === 'all'
      ? await safeQuery(
          `SELECT ${getBucketExpression('created_at', granularity)} AS bucket, COUNT(*)::int AS c
           FROM whatsapp_messages WHERE workspace_id = $1 AND created_at >= NOW() - ($2::int * INTERVAL '1 day') GROUP BY 1`,
          [wsId, lookbackDays],
          []
        )
      : [];

    const msgMap = new Map();
    for (const rows of [igSeriesRows, tgSeriesRows, waSeriesRows]) {
      for (const r of rows) {
        msgMap.set(r.bucket, (msgMap.get(r.bucket) || 0) + (r.c || 0));
      }
    }

    const engagementSeries = buckets.map(b => {
      const cRow = commentSeriesMap.get(b.key);
      return {
        bucket: b.key,
        label: b.label,
        comments: cRow?.comments || 0,
        replies: cRow?.replies || 0,
        messages: msgMap.get(b.key) || 0,
        views: null,
        likes: null,
        shares: null
      };
    });

    // 6. Publishing Health
    const publishingHealth = {
      published: currentPostStats?.published || 0,
      failed: currentPostStats?.failed || 0,
      pending: totalScheduledAll?.c || 0,
      total: (currentPostStats?.published || 0) + (currentPostStats?.failed || 0) + (totalScheduledAll?.c || 0)
    };

    // 7. Weekly Publishing Activity (Mon=1..Sun=7)
    const weekdayNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const weekdayRows = await safeQuery(
      `SELECT EXTRACT(ISODOW FROM ${postDateExpr})::int AS dow,
              COUNT(*) FILTER (WHERE status = 'published')::int AS published,
              COUNT(*) FILTER (WHERE status = 'pending')::int AS scheduled,
              COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
              COUNT(*)::int AS total
       FROM scheduled_posts
       WHERE workspace_id = $1 AND COALESCE(is_draft, 0) = 0
         AND ${postDateExpr} >= NOW() - ($2::int * INTERVAL '1 day')${platFilterSql}
       GROUP BY 1`,
      baseParams,
      []
    );
    const weekdayMap = new Map(weekdayRows.map(r => [Number(r.dow), r]));
    const weeklyActivity = weekdayNames.map((day, idx) => {
      const row = weekdayMap.get(idx + 1);
      return {
        dayIndex: idx + 1,
        day,
        published: row?.published || 0,
        scheduled: row?.scheduled || 0,
        failed: row?.failed || 0,
        total: row?.total || 0
      };
    });

    // 8. AI Command Centre
    const commentAgentRows = await safeQuery(
      `SELECT autonomy_mode, emergency_paused FROM comment_agent_settings WHERE workspace_id = $1`,
      [wsId],
      []
    );
    const activeCommentAgents = commentAgentRows.filter(
      s => s.autonomy_mode && s.autonomy_mode !== 'disabled' && !s.emergency_paused
    ).length;

    const draftStats = await safeQueryOne(
      `SELECT COUNT(*) FILTER (WHERE status = 'published')::int AS published_replies,
              COUNT(*) FILTER (WHERE status = 'pending_approval')::int AS pending_approvals,
              COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_replies
       FROM comment_reply_drafts WHERE workspace_id = $1`,
      [wsId],
      { published_replies: 0, pending_approvals: 0, failed_replies: 0 }
    );

    const tgAiEnabled = (await getSetting('TELEGRAM_AUTO_REPLY_ENABLED', wsId)) !== '0';
    const tgAiReplies = (await safeQueryOne(`SELECT COUNT(*)::int AS c FROM telegram_messages WHERE workspace_id = $1 AND ai_generated = 1`, [wsId]))?.c || 0;

    const missionRows = await safeQuery(
      `SELECT id, title, status, error_message, updated_at FROM missions WHERE workspace_id = $1 ORDER BY updated_at DESC LIMIT 20`,
      [wsId],
      []
    );
    const activeMissions = missionRows.filter(m =>
      ['SUBMITTED', 'PLANNING', 'PLAN_READY', 'APPROVAL_PENDING', 'EXECUTING', 'VERIFYING'].includes(String(m.status || '').toUpperCase())
    );

    const execStats = await safeQueryOne(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'success')::int AS success,
              COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
       FROM automation_executions
       WHERE workspace_id = $1 AND created_at >= NOW() - ($2::int * INTERVAL '1 day')`,
      [wsId, days],
      { total: 0, success: 0, failed: 0 }
    );

    const recentExecutions = await safeQuery(
      `SELECT id, rule_name, platform, trigger_type, status, action_taken, error_details, execution_time_ms, created_at
       FROM automation_executions WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 6`,
      [wsId],
      []
    );

    const recentCommentReplies = await safeQuery(
      `SELECT id, platform, author_name, text, reply_text, published_at, created_at
       FROM comments
       WHERE workspace_id = $1 AND replied = 1
       ORDER BY COALESCE(published_at, created_at) DESC LIMIT 5`,
      [wsId],
      []
    );

    const knowledgeSummaryRow = await safeQueryOne(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE ingestion_status = 'ready')::int AS ready,
              COUNT(*) FILTER (WHERE ingestion_status IN ('pending', 'processing'))::int AS processing,
              COUNT(*) FILTER (WHERE ingestion_status = 'failed')::int AS failed
       FROM knowledge_sources WHERE workspace_id = $1 AND is_active = TRUE`,
      [wsId],
      { total: 0, ready: 0, processing: 0, failed: 0 }
    );
    const recentKnowledgeSources = await safeQuery(
      `SELECT id, source_name, source_type, ingestion_status, updated_at
       FROM knowledge_sources WHERE workspace_id = $1 AND is_active = TRUE
       ORDER BY updated_at DESC LIMIT 4`,
      [wsId],
      []
    );

    const failedExecs = await safeQuery(
      `SELECT id, rule_name, platform, error_details, created_at
       FROM automation_executions WHERE workspace_id = $1 AND status = 'failed'
       ORDER BY created_at DESC LIMIT 3`,
      [wsId],
      []
    );
    const failedDrafts = await safeQuery(
      `SELECT id, platform, failure_reason, updated_at
       FROM comment_reply_drafts WHERE workspace_id = $1 AND status = 'failed'
       ORDER BY updated_at DESC LIMIT 3`,
      [wsId],
      []
    );

    const latestErrors = [
      ...failedExecs.map(e => ({
        id: `exec-${e.id}`,
        source: 'Automation',
        platform: e.platform,
        title: e.rule_name || 'Automation Execution Failed',
        message: e.error_details || 'Execution failed without error message',
        timestamp: e.created_at,
        route: 'automations'
      })),
      ...failedDrafts.map(d => ({
        id: `draft-${d.id}`,
        source: 'Comment Agent',
        platform: d.platform,
        title: 'Comment reply delivery failed',
        message: d.failure_reason || 'Delivery failed',
        timestamp: d.updated_at,
        route: 'comment-engagement'
      })),
      ...missionRows
        .filter(m => String(m.status || '').toUpperCase() === 'FAILED')
        .slice(0, 2)
        .map(m => ({
          id: `mission-${m.id}`,
          source: 'Mission Control',
          platform: 'ai',
          title: m.title || 'Mission failed',
          message: m.error_message || 'Mission execution failed',
          timestamp: m.updated_at,
          route: 'missions'
        })),
      ...recentKnowledgeSources
        .filter(k => k.ingestion_status === 'failed')
        .slice(0, 2)
        .map(k => ({
          id: `kb-${k.id}`,
          source: 'Knowledge Hub',
          platform: 'knowledge',
          title: `Ingestion failed: ${k.source_name}`,
          message: 'Document ingestion requires attention in Knowledge Hub',
          timestamp: k.updated_at,
          route: 'knowledge'
        }))
    ]
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, 5);

    const activeAgents = [
      {
        id: 'comment_agent',
        name: 'Comment Engagement AI',
        status: commentAgentRows.length === 0 ? 'unconfigured' : activeCommentAgents > 0 ? 'active' : 'paused',
        activeCount: activeCommentAgents,
        metricLabel: `${draftStats?.published_replies || 0} AI replies · ${draftStats?.pending_approvals || 0} pending`,
        route: 'comment-engagement'
      },
      {
        id: 'telegram_ai',
        name: 'Telegram AI Bot',
        status: byPlatformCounts.telegram === 0 ? 'unconfigured' : tgAiEnabled ? 'active' : 'paused',
        activeCount: tgAiEnabled && byPlatformCounts.telegram > 0 ? 1 : 0,
        metricLabel: `${tgAiReplies} AI replies sent`,
        route: 'telegram'
      },
      {
        id: 'whatsapp_ai',
        name: 'WhatsApp AI Desk',
        status: whatsappRows.length === 0 ? 'unconfigured' : byPlatformCounts.whatsapp > 0 ? 'active' : 'paused',
        activeCount: byPlatformCounts.whatsapp,
        metricLabel: `${byPlatformCounts.whatsapp} active accounts`,
        route: 'whatsapp'
      },
      {
        id: 'missions_ai',
        name: 'Mission Control',
        status: activeMissions.length > 0 ? 'active' : missionRows.length > 0 ? 'idle' : 'unconfigured',
        activeCount: activeMissions.length,
        metricLabel: `${activeMissions.length} active · ${missionRows.length} recent`,
        route: 'missions'
      }
    ];

    // 9. Platform Comparison
    const igLeadsCount = (await safeQueryOne(`SELECT COUNT(*)::int AS c FROM instagram_leads WHERE workspace_id = $1 AND created_at >= NOW() - ($2::int * INTERVAL '1 day')`, [wsId, days]))?.c || 0;
    const tgLeadsCount = (await safeQueryOne(`SELECT COUNT(*)::int AS c FROM telegram_leads WHERE workspace_id = $1 AND created_at >= NOW() - ($2::int * INTERVAL '1 day')`, [wsId, days]))?.c || 0;
    const ytCommentsCount = (await safeQueryOne(`SELECT COUNT(*)::int AS c FROM comments WHERE workspace_id = $1 AND platform = 'youtube' AND created_at >= NOW() - ($2::int * INTERVAL '1 day')`, [wsId, days]))?.c || 0;
    const igCommentsCount = (await safeQueryOne(`SELECT COUNT(*)::int AS c FROM comments WHERE workspace_id = $1 AND platform = 'instagram' AND created_at >= NOW() - ($2::int * INTERVAL '1 day')`, [wsId, days]))?.c || 0;

    const fbCommentsCount = (await safeQueryOne(`SELECT COUNT(*)::int AS c FROM social_comments WHERE workspace_id = $1 AND platform = 'facebook' AND is_own_reply = FALSE AND created_at >= NOW() - ($2::int * INTERVAL '1 day')`, [wsId, days]))?.c || 0;

    const latestPublishedByPlatformRows = await safeQuery(
      `SELECT DISTINCT ON (platform) platform, id, title, content, published_at, scheduled_at, published_url
       FROM scheduled_posts
       WHERE workspace_id = $1 AND status = 'published' AND COALESCE(is_draft, 0) = 0
       ORDER BY platform, COALESCE(published_at, scheduled_at, created_at) DESC`,
      [wsId],
      []
    );
    const latestPubMap = new Map(latestPublishedByPlatformRows.map(r => [r.platform, r]));

    const postStatsByPlatformRows = await safeQuery(
      `SELECT platform,
              COUNT(*) FILTER (WHERE status = 'published')::int AS published,
              COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
              COUNT(*) FILTER (WHERE status = 'pending')::int AS pending
       FROM scheduled_posts
       WHERE workspace_id = $1 AND COALESCE(is_draft, 0) = 0
         AND ${postDateExpr} >= NOW() - ($2::int * INTERVAL '1 day')
       GROUP BY platform`,
      [wsId, days],
      []
    );
    const postStatsMap = new Map(postStatsByPlatformRows.map(r => [r.platform, r]));

    const platformComparison = [
      {
        platform: 'youtube',
        label: 'YouTube',
        connectedAccounts: byPlatformCounts.youtube,
        accountNames: channelRows.filter(c => c.platform === 'youtube').map(c => c.custom_label || c.display_name),
        publishedPosts: postStatsMap.get('youtube')?.published || 0,
        failedPosts: postStatsMap.get('youtube')?.failed || 0,
        pendingPosts: postStatsMap.get('youtube')?.pending || 0,
        engagementMetricLabel: youtubeChannelViews !== null ? 'Channel Views' : 'Synced Comments',
        engagementValue: youtubeChannelViews !== null ? youtubeChannelViews : (ytCommentsCount > 0 ? ytCommentsCount : null),
        commentsCount: ytCommentsCount,
        messagesCount: 0,
        leadsCount: 0,
        recentPost: latestPubMap.get('youtube') || null,
        availabilityNote: youtubeChannelViews === null ? 'Views unavailable until channel stats sync' : `${ytCommentsCount} comments synced`
      },
      {
        platform: 'instagram',
        label: 'Instagram',
        connectedAccounts: byPlatformCounts.instagram,
        accountNames: channelRows.filter(c => c.platform === 'instagram').map(c => c.custom_label || c.display_name),
        publishedPosts: postStatsMap.get('instagram')?.published || 0,
        failedPosts: postStatsMap.get('instagram')?.failed || 0,
        pendingPosts: postStatsMap.get('instagram')?.pending || 0,
        engagementMetricLabel: 'DMs & Comments',
        engagementValue: igMsgCurr + igCommentsCount > 0 || byPlatformCounts.instagram > 0 ? igMsgCurr + igCommentsCount : null,
        commentsCount: igCommentsCount,
        messagesCount: igMsgCurr,
        leadsCount: igLeadsCount,
        recentPost: latestPubMap.get('instagram') || null,
        availabilityNote: 'Likes/reach require Meta Insights permissions'
      },
      // Listed once a Page is connected or has posts, so workspaces without Facebook see no empty row.
      ...(byPlatformCounts.facebook > 0 || postStatsMap.has('facebook') ? [{
        platform: 'facebook',
        label: 'Facebook',
        connectedAccounts: byPlatformCounts.facebook,
        accountNames: channelRows.filter(c => c.platform === 'facebook').map(c => c.custom_label || c.display_name),
        publishedPosts: postStatsMap.get('facebook')?.published || 0,
        failedPosts: postStatsMap.get('facebook')?.failed || 0,
        pendingPosts: postStatsMap.get('facebook')?.pending || 0,
        engagementMetricLabel: 'Comments',
        engagementValue: byPlatformCounts.facebook > 0 ? fbCommentsCount : null,
        commentsCount: fbCommentsCount,
        messagesCount: 0,
        leadsCount: 0,
        recentPost: latestPubMap.get('facebook') || null,
        availabilityNote: 'Likes and reach are not collected yet'
      }] : []),
      {
        platform: 'telegram',
        label: 'Telegram',
        connectedAccounts: byPlatformCounts.telegram,
        accountNames: channelRows.filter(c => c.platform === 'telegram').map(c => c.custom_label || c.display_name),
        publishedPosts: postStatsMap.get('telegram')?.published || 0,
        failedPosts: postStatsMap.get('telegram')?.failed || 0,
        pendingPosts: postStatsMap.get('telegram')?.pending || 0,
        engagementMetricLabel: 'Bot Messages',
        engagementValue: tgMsgCurr > 0 || byPlatformCounts.telegram > 0 ? tgMsgCurr : null,
        commentsCount: 0,
        messagesCount: tgMsgCurr,
        leadsCount: tgLeadsCount,
        recentPost: latestPubMap.get('telegram') || null,
        availabilityNote: 'Views/likes not exposed by Bot API'
      }
    ];

    // 10. Combined Recent Activity Timeline (posts + automation + AI comment replies)
    const recentPostEvents = await safeQuery(
      `SELECT p.id, p.platform, p.title, p.content, p.status, p.scheduled_at, p.published_at, p.published_url, p.error_message, p.created_at,
              COALESCE(NULLIF(c.custom_label, ''), c.display_name, td.label, td.title) AS channel_name
       FROM scheduled_posts p
       LEFT JOIN channels c ON p.channel_id = c.id AND c.workspace_id = p.workspace_id
       LEFT JOIN telegram_destinations td ON p.channel_id = ('tg_dest_' || td.id::text) AND td.workspace_id = p.workspace_id
       WHERE p.workspace_id = $1 AND COALESCE(p.is_draft, 0) = 0
         ${platform === 'all' ? '' : 'AND p.platform = $2'}
       ORDER BY COALESCE(p.published_at, p.scheduled_at, p.created_at) DESC
       LIMIT 10`,
      platform === 'all' ? [wsId] : [wsId, platform],
      []
    );

    const recentTimeline = [
      ...recentPostEvents.map(p => ({
        id: `post-${p.id}`,
        kind: p.status === 'failed' ? 'post_failed' : p.status === 'published' ? 'post_published' : 'post_scheduled',
        postId: p.id,
        platform: p.platform,
        accountName: p.channel_name || 'Connected Account',
        title: p.title || p.content || 'Scheduled Post',
        detail: p.status === 'failed' ? (p.error_message || 'Publishing failed') : p.content,
        status: p.status,
        publishedUrl: p.published_url || null,
        timestamp: p.published_at || p.scheduled_at || p.created_at
      })),
      ...recentExecutions.slice(0, 4).map(e => ({
        id: `auto-${e.id}`,
        kind: 'automation',
        platform: e.platform,
        accountName: e.rule_name || 'Automation Rule',
        title: e.rule_name || 'Automation Execution',
        detail: e.status === 'failed' ? (e.error_details || 'Execution failed') : (e.action_taken || 'Executed'),
        status: e.status,
        timestamp: e.created_at
      })),
      ...recentCommentReplies.slice(0, 4).map(c => ({
        id: `reply-${c.id}`,
        kind: 'ai_reply',
        platform: c.platform,
        accountName: c.author_name || 'Commenter',
        title: `Replied to ${c.author_name || 'commenter'}`,
        detail: c.reply_text || c.text,
        status: 'published',
        timestamp: c.published_at || c.created_at
      }))
    ]
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, 12);

    res.json({
      success: true,
      range,
      granularity,
      platform,
      kpis: {
        connectedAccounts: {
          total: channelRows.length,
          active: activeChannelsCount,
          needsReauth: needsReauthCount,
          byPlatform: byPlatformCounts
        },
        postsPublished: {
          value: currentPostStats?.published || 0,
          previous: prevPostStats?.published || 0,
          changePct: computeChangePct(currentPostStats?.published || 0, prevPostStats?.published || 0)
        },
        postsScheduled: {
          value: totalScheduledAll?.c || 0,
          nextScheduledAt: totalScheduledAll?.next_at || null
        },
        failedTasks: {
          value: currentPostStats?.failed || 0,
          previous: prevPostStats?.failed || 0,
          changePct: computeChangePct(currentPostStats?.failed || 0, prevPostStats?.failed || 0)
        },
        engagement: {
          available: currInteractions > 0 || youtubeChannelViews !== null,
          totalInteractions: currInteractions,
          previousInteractions: prevInteractions,
          changePct: computeChangePct(currInteractions, prevInteractions),
          youtubeChannelViews,
          commentsCount: currentCommentsStats?.total || 0,
          repliedCommentsCount: currentCommentsStats?.replied || 0,
          messagesCount: currMessagesTotal,
          likesAvailable: false,
          sharesAvailable: false,
          viewsAvailable: youtubeChannelViews !== null
        }
      },
      publishingPerformance,
      platformDistribution,
      engagementOverview: {
        series: engagementSeries,
        availability: {
          views: {
            available: youtubeChannelViews !== null,
            total: youtubeChannelViews,
            note: youtubeChannelViews !== null
              ? 'Channel views from YouTube Data API (per-day historical view series unavailable)'
              : 'Data unavailable from connected platform APIs'
          },
          likes: {
            available: false,
            total: null,
            note: 'Data unavailable (likes are not exposed by connected APIs)'
          },
          comments: {
            available: true,
            total: currentCommentsStats?.total || 0,
            note: 'Synced comments across connected channels'
          },
          shares: {
            available: false,
            total: null,
            note: 'Data unavailable (shares are not exposed by connected APIs)'
          },
          messages: {
            available: true,
            total: currMessagesTotal,
            note: 'Instagram DMs, Telegram & WhatsApp messages'
          }
        }
      },
      publishingHealth,
      weeklyActivity,
      aiCommandCentre: {
        activeAgents,
        automationStats: {
          total: execStats?.total || 0,
          success: execStats?.success || 0,
          failed: execStats?.failed || 0,
          successRate: (execStats?.total || 0) > 0
            ? Math.round(((execStats?.success || 0) / execStats.total) * 100)
            : null
        },
        recentExecutions,
        recentCommentReplies,
        knowledgeSummary: {
          total: knowledgeSummaryRow?.total || 0,
          ready: knowledgeSummaryRow?.ready || 0,
          processing: knowledgeSummaryRow?.processing || 0,
          failed: knowledgeSummaryRow?.failed || 0,
          recentSources: recentKnowledgeSources
        },
        latestErrors
      },
      platformComparison,
      recentTimeline
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
