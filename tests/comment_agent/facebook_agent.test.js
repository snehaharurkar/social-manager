const crypto = require('node:crypto');
const request = require('supertest');
const { mswServer, http, HttpResponse } = require('../helpers/mswServer');
const { query, queryOne, execute, closePool } = require('../../server/config/postgres');
const { setSetting, encryptChannelToken, DEFAULT_WORKSPACE_ID } = require('../../server/db');
const { resetTestDatabase, createAppAndAdminSession } = require('../helpers/testHarness');
const { processOutboxEventById } = require('../../server/jobs/outboxDispatcher');

function signMetaPayload(payload, secret) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(JSON.stringify(payload)).digest('hex');
}

describe('Phase 3 Stage B: AI Comment Engagement Agent — Facebook Page Integration', () => {
  let app;
  let adminToken;
  let defaultWsId;
  let workspaceBId;
  let workspaceBToken;
  let fbPageChannelA;
  let fbPageChannelB;

  const FB_SECRET_A = 'fb_page_secret_ws_a';

  beforeAll(async () => {
    await resetTestDatabase();
    const boot = await createAppAndAdminSession();
    app = boot.app;
    adminToken = boot.token;
    defaultWsId = boot.workspaceId || DEFAULT_WORKSPACE_ID;

    await setSetting('OPENAI_API_KEY', 'sk-test-openai-fb', defaultWsId);
    await setSetting('AI_DEFAULT_PROVIDER', 'openai', defaultWsId);
    await setSetting('META_APP_SECRET', FB_SECRET_A, defaultWsId);

    await request(app)
      .post('/api/brand/knowledge')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Data Science Track Curriculum & Pricing',
        category: 'curriculum',
        content: 'The Applied Data Science cohort covers Python, SQL, ML Deployment, and costs $890 for 10 weeks.'
      });

    fbPageChannelA = `ch_fb_a_${Date.now()}`;
    await execute(
      `INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, username, access_token, metadata, status)
       VALUES ($1, $2, 'facebook', 'fb_page_101', 'Apex Academy FB Page', 'ApexAcademyPage', $3, $4::jsonb, 'active')`,
      [
        fbPageChannelA,
        defaultWsId,
        encryptChannelToken('EAAG_fb_token_a'),
        JSON.stringify({ pageId: 'fb_page_101' })
      ]
    );

    const wsB = await request(app)
      .post('/api/auth/workspaces')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'FB Tenant B', slug: `fb-tenant-b-${Date.now()}` });
    workspaceBId = wsB.body.workspace.id;
    const swB = await request(app)
      .post(`/api/auth/workspaces/${workspaceBId}/switch`)
      .set('Authorization', `Bearer ${adminToken}`);
    workspaceBToken = swB.body.token;

    fbPageChannelB = `ch_fb_b_${Date.now()}`;
    await execute(
      `INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, username, access_token, metadata, status)
       VALUES ($1, $2, 'facebook', 'fb_page_202', 'Tenant B FB Page', 'TenantBPage', $3, $4::jsonb, 'active')`,
      [
        fbPageChannelB,
        workspaceBId,
        encryptChannelToken('EAAG_fb_token_b'),
        JSON.stringify({ pageId: 'fb_page_202' })
      ]
    );
  });

  afterAll(async () => {
    await closePool();
  });

  it('ingests Facebook Page feed comment webhook, runs semantic analysis, qualifies unified CRM lead, and publishes verified reply via Tool Gateway', async () => {
    let fbReplyPosted = 0;
    let replyBody = null;

    mswServer.use(
      http.post('https://api.openai.com/v1/chat/completions', () => {
        return HttpResponse.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  intent: 'curriculum_enquiry',
                  sentiment: 'positive',
                  language: 'en',
                  confidence: 0.93,
                  knowledge_sources: ['Data Science Track Curriculum & Pricing'],
                  knowledge_gaps: [],
                  suggested_response: 'Hi Daniel! Our 10-week Applied Data Science cohort covers Python, SQL, and ML Deployment for $890.',
                  escalation_reason: null,
                  lead_signals: { interested: true, qualifier_reason: 'Requested syllabus and pricing', suggested_score: 76 }
                })
              }
            }
          ]
        });
      }),
      http.post('https://graph.facebook.com/v21.0/fb_post_1_cmt_99/comments', async ({ request: req }) => {
        fbReplyPosted += 1;
        replyBody = await req.json();
        return HttpResponse.json({ id: 'fb_reply_confirmed_555' });
      })
    );

    const fbWebhook = {
      object: 'page',
      entry: [
        {
          id: 'fb_page_101',
          time: Math.floor(Date.now() / 1000),
          changes: [
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: 'fb_post_1_cmt_99',
                post_id: 'fb_page_101_post_1',
                created_time: Math.floor(Date.now() / 1000),
                message: 'What does the data science syllabus include and how much is it?',
                from: { id: 'fb_user_daniel', name: 'Daniel Kim' }
              }
            }
          ]
        }
      ]
    };

    const whRes = await request(app)
      .post('/api/comment-engagement/webhook/meta')
      .set('x-hub-signature-256', signMetaPayload(fbWebhook, FB_SECRET_A))
      .send(fbWebhook);
    expect(whRes.status).toBe(200);
    expect(whRes.body.outboxId).toBeTruthy();

    await processOutboxEventById(whRes.body.outboxId);
    expect(fbReplyPosted).toBe(0); // Held pending human approval

    // Duplicate webhook suppressed cleanly
    const dupRes = await request(app)
      .post('/api/comment-engagement/webhook/meta')
      .set('x-hub-signature-256', signMetaPayload(fbWebhook, FB_SECRET_A))
      .send(fbWebhook);
    expect(dupRes.body.duplicate).toBe(true);

    // Unified CRM surfaces qualified Facebook comment lead without duplicating
    const crmRes = await request(app)
      .get('/api/crm/leads?platform=facebook')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(crmRes.status).toBe(200);
    expect(crmRes.body.leads.some((l) => l.name === 'Daniel Kim' && l.platform === 'facebook')).toBe(true);

    // Tenant B cannot see or approve Tenant A Facebook comment
    const commentsA = await request(app)
      .get('/api/comment-engagement/comments?platform=facebook')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(commentsA.body.comments.length).toBe(1);
    const fbComment = commentsA.body.comments[0];

    const crossApprove = await request(app)
      .post(`/api/comment-engagement/drafts/${fbComment.draft_id}/approve`)
      .set('Authorization', `Bearer ${workspaceBToken}`)
      .send({});
    expect(crossApprove.status).toBe(404);

    // Admin approves -> publishes via Tool Gateway
    const approveRes = await request(app)
      .post(`/api/comment-engagement/drafts/${fbComment.draft_id}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.ok).toBe(true);
    expect(approveRes.body.providerReplyId).toBe('fb_reply_confirmed_555');
    expect(fbReplyPosted).toBe(1);
    expect(replyBody?.message).toContain('$890');
  });

  it('syncs Facebook Page posts & comments via Graph API polling and prevents self-reply loop', async () => {
    mswServer.use(
      http.get('https://graph.facebook.com/v21.0/fb_page_101/posts', () => {
        return HttpResponse.json({
          data: [{ id: 'fb_post_sync_1', message: 'Join our Friday Data Science Webinar!', created_time: new Date().toISOString() }]
        });
      }),
      http.get('https://graph.facebook.com/v21.0/fb_post_sync_1/comments', () => {
        return HttpResponse.json({
          data: [
            {
              id: 'fb_sync_self_1',
              message: 'Drop your questions below!',
              created_time: new Date().toISOString(),
              from: { id: 'fb_page_101', name: 'Apex Academy FB Page' }
            },
            {
              id: 'fb_sync_user_2',
              message: 'Is SQL covered too?',
              created_time: new Date().toISOString(),
              from: { id: 'fb_u_priya', name: 'Priya Nair' }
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
                  intent: 'curriculum_enquiry',
                  sentiment: 'neutral',
                  language: 'en',
                  confidence: 0.91,
                  knowledge_sources: ['Data Science Track Curriculum & Pricing'],
                  knowledge_gaps: [],
                  suggested_response: 'Yes Priya! SQL is one of the core modules in the 10-week Applied Data Science cohort.',
                  escalation_reason: null,
                  lead_signals: { interested: true, qualifier_reason: 'Asked about SQL module', suggested_score: 70 }
                })
              }
            }
          ]
        });
      })
    );

    const syncRes = await request(app)
      .post(`/api/comment-engagement/sync/${fbPageChannelA}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(syncRes.status).toBe(200);
    expect(syncRes.body.synced).toBe(2);

    const selfRow = await queryOne(`SELECT status, is_own_reply FROM social_comments WHERE platform_comment_id = 'fb_sync_self_1'`);
    expect(selfRow.is_own_reply).toBe(true);
    expect(selfRow.status).toBe('ignored');

    const userRow = await queryOne(`SELECT status FROM social_comments WHERE platform_comment_id = 'fb_sync_user_2'`);
    expect(userRow.status).toBe('pending_approval');
  });
});
