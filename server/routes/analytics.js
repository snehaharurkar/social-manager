const express = require('express');
const router = express.Router();
const { query, queryOne, parseJsonField } = require('../db');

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

module.exports = router;
