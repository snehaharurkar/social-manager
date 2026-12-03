const request = require('supertest');
const { mswServer, http, HttpResponse } = require('../helpers/mswServer');
const { query, queryOne, execute, closePool } = require('../../server/config/postgres');
const { setSetting, encryptChannelToken, DEFAULT_WORKSPACE_ID } = require('../../server/db');
const { resetTestDatabase, createAppAndAdminSession } = require('../helpers/testHarness');

describe('Phase 3 Stage C: AI Comment Engagement Agent — YouTube Integration', () => {
  let app;
  let adminToken;
  let defaultWsId;
  let ytChannelA;
  let ytChannelB;

  beforeAll(async () => {
    await resetTestDatabase();
    const boot = await createAppAndAdminSession();
    app = boot.app;
    adminToken = boot.token;
    defaultWsId = boot.workspaceId || DEFAULT_WORKSPACE_ID;

    await setSetting('OPENAI_API_KEY', 'sk-test-openai-yt', defaultWsId);
    await setSetting('AI_DEFAULT_PROVIDER', 'openai', defaultWsId);
    await setSetting('BRAND_NAME', 'Apex Academy', defaultWsId);

    await request(app)
      .post('/api/brand/knowledge')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'AI Training Program Overview',
        category: 'course',
        content: 'The Full-Stack AI Engineer Bootcamp includes live mentorship, real deployment projects, and costs $1,499.'
      });

    ytChannelA = `ch_yt_a_${Date.now()}`;
    await execute(
      `INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, username, access_token, metadata, status)
       VALUES ($1, $2, 'youtube', 'UC_yt_channel_a', 'Apex Academy YT', '@apexacademyyt', $3, $4::jsonb, 'active')`,
      [
        ytChannelA,
        defaultWsId,
        encryptChannelToken('ya29.mock_yt_token_a'),
        JSON.stringify({ channelId: 'UC_yt_channel_a' })
      ]
    );

    // Second YT channel in another workspace to verify multi-channel isolation
    const wsB = await request(app)
      .post('/api/auth/workspaces')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'YT Tenant B', slug: `yt-tenant-b-${Date.now()}` });
    const wsBId = wsB.body.workspace.id;

    ytChannelB = `ch_yt_b_${Date.now()}`;
    await execute(
      `INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, username, access_token, metadata, status)
       VALUES ($1, $2, 'youtube', 'UC_yt_channel_b', 'Other YT', '@otheryt', $3, $4::jsonb, 'active')`,
      [
        ytChannelB,
        wsBId,
        encryptChannelToken('ya29.mock_yt_token_b'),
        JSON.stringify({ channelId: 'UC_yt_channel_b' })
      ]
    );
  });

  afterAll(async () => {
    await closePool();
  });

  it('syncs YouTube commentThreads with video titles, suppresses duplicate/own comments, qualifies CRM lead, and publishes approved reply via Tool Gateway', async () => {
    let ytReplyCalls = 0;
    let postedYtSnippet = null;

    mswServer.use(
      http.get('https://www.googleapis.com/youtube/v3/commentThreads', () => {
        return HttpResponse.json({
          items: [
            {
              id: 'UgxThread1',
              snippet: {
                videoId: 'vid_ai_01',
                totalReplyCount: 1,
                topLevelComment: {
                  id: 'yt_cmt_1001',
                  snippet: {
                    authorDisplayName: 'Rohan Sharma',
                    authorChannelId: { value: 'UC_viewer_rohan' },
                    textOriginal: 'Can you share the price and whether there are real projects in this course?',
                    publishedAt: new Date().toISOString()
                  }
                }
              },
              replies: {
                comments: [
                  {
                    id: 'yt_own_reply_prev',
                    snippet: {
                      authorDisplayName: 'Apex Academy YT',
                      authorChannelId: { value: 'UC_yt_channel_a' },
                      textOriginal: 'Welcome to the channel!',
                      publishedAt: new Date().toISOString()
                    }
                  }
                ]
              }
            }
          ]
        });
      }),
      http.get('https://www.googleapis.com/youtube/v3/videos', () => {
        return HttpResponse.json({
          items: [
            {
              id: 'vid_ai_01',
              snippet: {
                title: 'Full-Stack AI Engineer Roadmap 2026',
                description: 'Learn how to become an AI engineer with live mentorship.'
              }
            }
          ]
        });
      }),
      http.post('https://api.openai.com/v1/chat/completions', () => {
        return HttpResponse.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  intent: 'pricing_enquiry',
                  sentiment: 'positive',
                  language: 'en',
                  confidence: 0.92,
                  knowledge_sources: ['AI Training Program Overview'],
                  knowledge_gaps: [],
                  suggested_response: 'Hi Rohan! Yes, the Full-Stack AI Engineer Bootcamp includes live mentorship and real deployment projects, and tuition is $1,499.',
                  escalation_reason: null,
                  lead_signals: { interested: true, qualifier_reason: 'Asked pricing and project curriculum', suggested_score: 80 }
                })
              }
            }
          ]
        });
      }),
      http.post('https://www.googleapis.com/youtube/v3/comments', async ({ request: req }) => {
        ytReplyCalls += 1;
        postedYtSnippet = await req.json();
        return HttpResponse.json({
          id: 'yt_reply_verified_9001',
          snippet: { publishedAt: new Date().toISOString() }
        });
      })
    );

    // 1. Sync discovers top comment + own reply (self-reply skipped)
    const sync1 = await request(app)
      .post(`/api/comment-engagement/sync/${ytChannelA}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(sync1.status).toBe(200);
    expect(sync1.body.synced).toBe(2);

    // Re-running sync does NOT duplicate!
    const sync2 = await request(app)
      .post(`/api/comment-engagement/sync/${ytChannelA}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(sync2.status).toBe(200);

    const rows = await query(`SELECT * FROM social_comments WHERE workspace_id = $1 AND platform = 'youtube'`, [defaultWsId]);
    expect(rows.length).toBe(2);
    const viewerComment = rows.find((r) => r.platform_comment_id === 'yt_cmt_1001');
    const ownComment = rows.find((r) => r.platform_comment_id === 'yt_own_reply_prev');
    expect(ownComment.is_own_reply).toBe(true);
    expect(ownComment.status).toBe('ignored');
    expect(viewerComment.post_title).toBe('Full-Stack AI Engineer Roadmap 2026');
    expect(viewerComment.status).toBe('pending_approval');

    // CRM unified API shows qualified YouTube comment lead without duplicating
    const crmRes = await request(app)
      .get('/api/crm/leads?platform=youtube')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(crmRes.status).toBe(200);
    expect(crmRes.body.leads.some((l) => l.name === 'Rohan Sharma' && l.source === 'YouTube Comment')).toBe(true);

    // Approve & publish through Tool Gateway
    const draft = await queryOne(`SELECT * FROM comment_reply_drafts WHERE social_comment_id = $1`, [viewerComment.id]);
    const approveRes = await request(app)
      .post(`/api/comment-engagement/drafts/${draft.id}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.providerReplyId).toBe('yt_reply_verified_9001');
    expect(ytReplyCalls).toBe(1);
    expect(postedYtSnippet?.snippet?.parentId).toBe('yt_cmt_1001');
  });

  it('handles YouTube API 403 quotaExceeded errors safely without fabricating success', async () => {
    mswServer.use(
      http.get('https://www.googleapis.com/youtube/v3/commentThreads', () => {
        return HttpResponse.json(
          {
            error: {
              code: 403,
              message: 'The request cannot be completed because you have exceeded your quota.',
              errors: [{ reason: 'quotaExceeded' }]
            }
          },
          { status: 403 }
        );
      })
    );

    const quotaRes = await request(app)
      .post(`/api/comment-engagement/sync/${ytChannelA}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(quotaRes.status).toBe(403);
    expect(quotaRes.body.success).toBe(false);
    expect(quotaRes.body.error.toLowerCase()).toContain('quota');
  });
});
