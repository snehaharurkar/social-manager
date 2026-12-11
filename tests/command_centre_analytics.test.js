const request = require('supertest');
const { execute, closePool } = require('../server/config/postgres');
const { DEFAULT_WORKSPACE_ID } = require('../server/db');
const { resetTestDatabase, createAppAndAdminSession } = require('./helpers/testHarness');

describe('Command Centre Analytics API (/api/analytics/command-centre)', () => {
  let app;
  let adminToken;

  beforeAll(async () => {
    await resetTestDatabase();
    const session = await createAppAndAdminSession();
    app = session.app;
    adminToken = session.token;

    await execute(
      `INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, access_token, metadata, status)
       VALUES
         ('cc-yt-1', $1, 'youtube', 'yt-cc-1', 'Studio YT', 'tok-1', '{"viewCount":"4250","subscriberCount":"310"}'::jsonb, 'active'),
         ('cc-ig-1', $1, 'instagram', 'ig-cc-1', 'Brand IG', 'tok-2', '{}'::jsonb, 'active')
       ON CONFLICT (id) DO NOTHING`,
      [DEFAULT_WORKSPACE_ID]
    );

    await execute(
      `INSERT INTO scheduled_posts (workspace_id, platform, channel_id, title, content, scheduled_at, published_at, status, is_draft)
       VALUES
         ($1, 'youtube', 'cc-yt-1', 'YT Published Video', 'Tutorial 1', NOW() - INTERVAL '1 day', NOW() - INTERVAL '1 day', 'published', 0),
         ($1, 'instagram', 'cc-ig-1', 'IG Failed Reel', 'Reel 1', NOW() - INTERVAL '2 days', NULL, 'failed', 0),
         ($1, 'youtube', 'cc-yt-1', 'YT Upcoming Short', 'Short 2', NOW() + INTERVAL '2 days', NULL, 'pending', 0)`,
      [DEFAULT_WORKSPACE_ID]
    );

    await execute(
      `INSERT INTO comments (id, workspace_id, platform, channel_id, video_or_post_id, author_name, text, replied, reply_text, published_at, created_at)
       VALUES
         ('cc-cmt-1', $1, 'youtube', 'cc-yt-1', 'vid-1', 'Alice', 'Great tutorial!', 1, 'Thanks Alice!', NOW(), NOW())
       ON CONFLICT (id) DO NOTHING`,
      [DEFAULT_WORKSPACE_ID]
    );

    await execute(
      `INSERT INTO automation_executions (workspace_id, rule_name, platform, trigger_type, status, action_taken, error_details)
       VALUES
         ($1, 'Welcome Reply', 'youtube', 'contains', 'success', 'Replied cleanly', NULL),
         ($1, 'Link DM Rule', 'instagram', 'contains', 'failed', 'Failed DM', 'Token expired')`,
      [DEFAULT_WORKSPACE_ID]
    );
  });

  afterAll(async () => {
    await closePool();
  });

  it('returns real PostgreSQL-derived KPIs, charts, platform comparison, and AI Command Centre data', async () => {
    const res = await request(app)
      .get('/api/analytics/command-centre?range=30d&granularity=daily&platform=all')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.kpis.connectedAccounts.total).toBe(2);
    expect(res.body.kpis.postsPublished.value).toBe(1);
    expect(res.body.kpis.postsScheduled.value).toBe(1);
    expect(res.body.kpis.failedTasks.value).toBe(1);
    expect(res.body.kpis.engagement.youtubeChannelViews).toBe(4250);
    expect(res.body.kpis.engagement.commentsCount).toBe(1);

    // Unavailable metrics must never be fabricated
    expect(res.body.engagementOverview.availability.likes.available).toBe(false);
    expect(res.body.engagementOverview.availability.likes.total).toBeNull();
    expect(res.body.engagementOverview.availability.shares.available).toBe(false);
    expect(res.body.engagementOverview.availability.shares.total).toBeNull();

    // Publishing Health & Weekly Activity
    expect(res.body.publishingHealth).toEqual({ published: 1, failed: 1, pending: 1, total: 3 });
    expect(res.body.weeklyActivity).toHaveLength(7);

    // AI Command Centre
    expect(res.body.aiCommandCentre.automationStats).toEqual({
      total: 2,
      success: 1,
      failed: 1,
      successRate: 50
    });
    expect(res.body.aiCommandCentre.latestErrors.length).toBeGreaterThanOrEqual(1);
    expect(res.body.aiCommandCentre.recentCommentReplies.length).toBe(1);
  });

  it('filters accurately by platform and supports weekly/monthly granularities', async () => {
    const ytRes = await request(app)
      .get('/api/analytics/command-centre?range=7d&granularity=weekly&platform=youtube')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(ytRes.status).toBe(200);
    expect(ytRes.body.kpis.postsPublished.value).toBe(1);
    expect(ytRes.body.kpis.failedTasks.value).toBe(0);
    expect(ytRes.body.publishingPerformance.length).toBeGreaterThanOrEqual(2);

    const igMonthlyRes = await request(app)
      .get('/api/analytics/command-centre?range=90d&granularity=monthly&platform=instagram')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(igMonthlyRes.status).toBe(200);
    expect(igMonthlyRes.body.kpis.postsPublished.value).toBe(0);
    expect(igMonthlyRes.body.kpis.failedTasks.value).toBe(1);
    expect(igMonthlyRes.body.publishingPerformance.length).toBe(6);
  });
});
