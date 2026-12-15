const crypto = require('node:crypto');
const request = require('supertest');
const { mswServer, http, HttpResponse } = require('../helpers/mswServer');
const { query, queryOne, execute } = require('../../server/config/postgres');
const { setSetting, encryptChannelToken, DEFAULT_WORKSPACE_ID } = require('../../server/db');
const { resetTestDatabase, createAppAndAdminSession } = require('../helpers/testHarness');
const { ingestAndProcessComment } = require('../../server/services/commentAgent/commentProcessor');
const { runReplyGroundingAndSafetyGuards } = require('../../server/services/commentAgent/responseGenerator');

describe('Comment Automation End-to-End Workflows (Link Intent, Knowledge Hub, Duplicate Suppression, Autonomous Mode, Capabilities)', () => {
  let app;
  let adminToken;
  let wsId;
  let ytChannelId;
  let igChannelNoDmId;
  let igChannelWithDmId;
  let kbSourceId;

  beforeAll(async () => {
    await resetTestDatabase();
    const boot = await createAppAndAdminSession();
    app = boot.app;
    adminToken = boot.token;
    wsId = boot.workspaceId || DEFAULT_WORKSPACE_ID;

    await setSetting('OPENAI_API_KEY', 'sk-test-comment-auto', wsId);
    await setSetting('AI_DEFAULT_PROVIDER', 'openai', wsId);
    await setSetting('BRAND_NAME', 'Sneharmony Academy', wsId);

    // Seed an active Knowledge Hub document + ready chunk directly for retrieval testing
    kbSourceId = crypto.randomUUID();
    const batchId = crypto.randomUUID();
    await execute(
      `INSERT INTO knowledge_ingestion_batches (id, workspace_id, status) VALUES ($1, $2, 'completed')`,
      [batchId, wsId]
    );
    await execute(
      `INSERT INTO knowledge_sources (
         id, workspace_id, batch_id, source_type, source_name,
         active_generation, ingestion_status, is_active
       ) VALUES ($1, $2, $3, 'text', 'Acoustic Guitar FAQ.txt', NULL, 'pending', TRUE)`,
      [kbSourceId, wsId, batchId]
    );
    await execute(
      `INSERT INTO knowledge_source_generations (
         source_id, workspace_id, generation, status, expected_chunk_count
       ) VALUES ($1, $2, 1, 'processing', 1)`,
      [kbSourceId, wsId]
    );
    await execute(
      `INSERT INTO knowledge_chunks (
         id, source_id, workspace_id, generation, chunk_index, source_title, content
       ) VALUES ($1, $2, $3, 1, 0, 'Acoustic Guitar FAQ.txt', $4)`,
      [
        crypto.randomUUID(),
        kbSourceId,
        wsId,
        'The Acoustic Guitar Starter Program is a 6-week beginner course that includes live weekly sessions and tabs for $99.'
      ]
    );
    await execute(
      `UPDATE knowledge_source_generations
       SET status = 'ready'
       WHERE source_id = $1 AND workspace_id = $2 AND generation = 1`,
      [kbSourceId, wsId]
    );
    await execute(
      `UPDATE knowledge_sources
       SET active_generation = 1, ingestion_status = 'ready'
       WHERE id = $1 AND workspace_id = $2`,
      [kbSourceId, wsId]
    );

    ytChannelId = `ch_yt_auto_${Date.now()}`;
    await execute(
      `INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, username, access_token, metadata, status)
       VALUES ($1, $2, 'youtube', 'UC_auto_yt', 'Sneharmony YouTube', '@sneharmonyyt', $3, $4::jsonb, 'active')`,
      [
        ytChannelId,
        wsId,
        encryptChannelToken('ya29.yt_auto_token'),
        JSON.stringify({ channelId: 'UC_auto_yt' })
      ]
    );

    igChannelNoDmId = `ch_ig_nodm_${Date.now()}`;
    await execute(
      `INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, username, access_token, metadata, status)
       VALUES ($1, $2, 'instagram', '17841_nodm', 'IG Comments Only', 'ig_nodm', $3, $4::jsonb, 'active')`,
      [
        igChannelNoDmId,
        wsId,
        encryptChannelToken('EAAG_ig_nodm'),
        JSON.stringify({ igUserId: '17841_nodm', grantedScopes: ['instagram_basic', 'instagram_manage_comments'] })
      ]
    );

    igChannelWithDmId = `ch_ig_dm_${Date.now()}`;
    await execute(
      `INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, username, access_token, metadata, status)
       VALUES ($1, $2, 'instagram', '17841_dm', 'IG Full DM', 'ig_dm', $3, $4::jsonb, 'active')`,
      [
        igChannelWithDmId,
        wsId,
        encryptChannelToken('EAAG_ig_dm'),
        JSON.stringify({
          igUserId: '17841_dm',
          grantedScopes: ['instagram_basic', 'instagram_manage_comments', 'instagram_manage_messages']
        })
      ]
    );
  });

  it('accurately reports platform reply vs private DM capabilities and blocks unbacked URLs', async () => {
    const capRes = await request(app)
      .get('/api/comment-engagement/capabilities')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(capRes.status).toBe(200);

    const ytCap = capRes.body.channels.find((c) => c.id === ytChannelId)?.capabilities;
    const igNoDmCap = capRes.body.channels.find((c) => c.id === igChannelNoDmId)?.capabilities;
    const igDmCap = capRes.body.channels.find((c) => c.id === igChannelWithDmId)?.capabilities;

    expect(ytCap.publicReply).toBe(true);
    expect(ytCap.privateDm).toBe(false);
    expect(igNoDmCap.publicReply).toBe(true);
    expect(igNoDmCap.privateDm).toBe(false);
    expect(igDmCap.publicReply).toBe(true);
    expect(igDmCap.privateDm).toBe(true);

    const guardRes = runReplyGroundingAndSafetyGuards({
      replyText: 'Grab the course at https://invented-link.example.com for $99',
      factsBlock: 'Costs $99.',
      allowedUrls: []
    });
    expect(guardRes.ok).toBe(false);
    expect(guardRes.unbackedUrls).toContain('https://invented-link.example.com');
  });

  it('matches link_request intent from natural phrasing, publishes once in autonomous mode, and suppresses duplicate comments', async () => {
    const ruleRes = await request(app)
      .post('/api/comment-engagement/rules')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Course Enrollment Link',
        rule_type: 'link_automation',
        channel_ids: [ytChannelId],
        post_scope: 'all',
        trigger_phrases: ['send me the link', 'where can i buy'],
        trigger_intents: ['link_request', 'purchase_intent'],
        destination_url: 'https://sneharmony.com/starter',
        reply_template: 'Hey {name}! Enroll here: {url}',
        delivery_mode: 'dm_with_public_fallback',
        autonomy_mode: 'autonomous'
      });
    expect(ruleRes.status).toBe(201);
    const createdRuleId = ruleRes.body.rule.id;

    let ytRepliesPosted = 0;
    let lastPostedText = '';
    mswServer.use(
      http.post('https://api.openai.com/v1/chat/completions', async () => {
        return HttpResponse.json({
          id: 'chatcmpl-link',
          choices: [
            {
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  intent: 'link_request',
                  sentiment: 'positive',
                  language: 'en',
                  confidence: 0.95,
                  knowledge_sources: [],
                  knowledge_gaps: [],
                  suggested_response: 'Let me share the link.',
                  escalation_reason: null,
                  lead_signals: { interested: true, qualifier_reason: 'Asked for course link', suggested_score: 85 }
                })
              }
            }
          ]
        });
      }),
      http.post('https://www.googleapis.com/youtube/v3/comments', async ({ request: req }) => {
        const body = await req.json();
        ytRepliesPosted += 1;
        lastPostedText = body?.snippet?.textOriginal || '';
        return HttpResponse.json({ id: `yt_reply_auto_${ytRepliesPosted}` });
      })
    );

    // Dry-run test first: zero external publishes
    const testRes = await request(app)
      .post('/api/comment-engagement/rules/test')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        channel_id: ytChannelId,
        comment_text: 'I want this, can you drop where to sign up?',
        post_caption: 'Acoustic Guitar Reel'
      });
    expect(testRes.status).toBe(200);
    expect(testRes.body.analysis.intent).toBe('link_request');
    expect(testRes.body.matchedRule.id).toBe(createdRuleId);
    expect(testRes.body.replyText).toContain('https://sneharmony.com/starter');
    // YouTube lacks private DM -> dm_with_public_fallback accurately falls back to public_reply
    expect(testRes.body.delivery.deliveryChannel).toBe('public_reply');
    expect(testRes.body.delivery.fallbackUsed).toBe(true);
    expect(ytRepliesPosted).toBe(0);

    const ytChannel = await queryOne(`SELECT * FROM channels WHERE id = $1`, [ytChannelId]);
    const firstPass = await ingestAndProcessComment({
      workspaceId: wsId,
      channel: ytChannel,
      normalizedComment: {
        platform: 'youtube',
        platformCommentId: 'yt_cmt_link_1',
        postId: 'vid_900',
        postTitle: 'Guitar Lesson Short',
        authorName: 'Riya',
        commentText: 'Send me the link please'
      },
      autoExecute: true
    });

    expect(firstPass.deduplicated).toBe(false);
    expect(firstPass.deliveryResult.ok).toBe(true);
    expect(firstPass.draft.delivery_channel).toBe('public_reply');
    expect(firstPass.draft.delivery_fallback_used).toBe(true);
    expect(ytRepliesPosted).toBe(1);
    expect(lastPostedText).toBe('Hey Riya! Enroll here: https://sneharmony.com/starter');

    // Duplicate comment processing must suppress cleanly without sending a second reply
    const secondPass = await ingestAndProcessComment({
      workspaceId: wsId,
      channel: ytChannel,
      normalizedComment: {
        platform: 'youtube',
        platformCommentId: 'yt_cmt_link_1',
        postId: 'vid_900',
        postTitle: 'Guitar Lesson Short',
        authorName: 'Riya',
        commentText: 'Send me the link please'
      },
      autoExecute: true
    });
    expect(secondPass.deduplicated).toBe(true);
    expect(ytRepliesPosted).toBe(1);
  });

  it('uses Knowledge Hub documents for autonomous AI replies and dispatches Meta Private DM when permission is granted', async () => {
    const aiRuleRes = await request(app)
      .post('/api/comment-engagement/rules')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Autonomous Guitar Q&A (Private DM)',
        rule_type: 'ai_reply',
        channel_ids: [igChannelWithDmId],
        post_scope: 'specific',
        post_ids: ['ig_post_qa'],
        trigger_intents: ['pricing_enquiry', 'course_enquiry', 'general_question'],
        delivery_mode: 'private_dm',
        autonomy_mode: 'autonomous',
        knowledge_source_ids: [kbSourceId]
      });
    expect(aiRuleRes.status).toBe(201);

    let dmSentCount = 0;
    let dmPayload = null;
    mswServer.use(
      http.post('https://api.openai.com/v1/chat/completions', async ({ request: req }) => {
        const body = await req.json();
        const combinedPrompt = JSON.stringify(body.messages || []);
        expect(combinedPrompt).toContain('$99');
        return HttpResponse.json({
          id: 'chatcmpl-kb-qa',
          choices: [
            {
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  intent: 'pricing_enquiry',
                  sentiment: 'positive',
                  language: 'en',
                  confidence: 0.94,
                  knowledge_sources: ['Acoustic Guitar FAQ.txt'],
                  knowledge_gaps: [],
                  suggested_response: 'The 6-week Acoustic Guitar Starter Program is $99 with live weekly sessions and tabs included.',
                  escalation_reason: null,
                  lead_signals: { interested: true, qualifier_reason: 'Asked pricing', suggested_score: 78 }
                })
              }
            }
          ]
        });
      }),
      http.post('https://graph.facebook.com/v21.0/17841_dm/messages', async ({ request: req }) => {
        dmPayload = await req.json();
        dmSentCount += 1;
        return HttpResponse.json({ recipient_id: 'ig_user_7', message_id: 'mid.private_reply_1' });
      })
    );

    const igDmChannel = await queryOne(`SELECT * FROM channels WHERE id = $1`, [igChannelWithDmId]);
    const outcome = await ingestAndProcessComment({
      workspaceId: wsId,
      channel: igDmChannel,
      normalizedComment: {
        platform: 'instagram',
        platformCommentId: 'ig_cmt_qa_1',
        postId: 'ig_post_qa',
        postCaption: 'Starter Guitar Cohort',
        authorName: '@arjun_music',
        commentText: 'How much does this cost?'
      },
      autoExecute: true
    });

    expect(outcome.deliveryResult.ok).toBe(true);
    expect(outcome.draft.delivery_channel).toBe('private_dm');
    expect(dmSentCount).toBe(1);
    expect(dmPayload?.recipient?.comment_id).toBe('ig_cmt_qa_1');
    expect(dmPayload?.message?.text).toContain('$99');

    // Clean up strict private_dm rule failure when channel lacks DM permissions
    const strictRuleRes = await request(app)
      .post('/api/comment-engagement/rules')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Strict Unsupported YouTube DM',
        rule_type: 'link_automation',
        channel_ids: [ytChannelId],
        post_scope: 'all',
        trigger_intents: ['link_request'],
        destination_url: 'https://sneharmony.com/starter',
        delivery_mode: 'private_dm',
        autonomy_mode: 'autonomous'
      });
    expect(strictRuleRes.status).toBe(201);

    mswServer.use(
      http.post('https://api.openai.com/v1/chat/completions', async () => {
        return HttpResponse.json({
          id: 'chatcmpl-strict-dm',
          choices: [
            {
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  intent: 'link_request',
                  sentiment: 'positive',
                  language: 'en',
                  confidence: 0.95,
                  knowledge_sources: [],
                  knowledge_gaps: [],
                  suggested_response: 'Here is your link.',
                  escalation_reason: null,
                  lead_signals: { interested: true, qualifier_reason: 'Asked for link', suggested_score: 80 }
                })
              }
            }
          ]
        });
      })
    );

    const ytTestBlocked = await request(app)
      .post('/api/comment-engagement/rules/test')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        channel_id: ytChannelId,
        comment_text: 'Send me the link!',
        rule: strictRuleRes.body.rule
      });
    expect(ytTestBlocked.status).toBe(200);
    expect(ytTestBlocked.body.delivery.supported).toBe(false);
    // Mode 4: a delivery channel the platform does not support is skipped with a recorded reason.
    expect(ytTestBlocked.body.policy.decision).toBe('skip');
    expect(ytTestBlocked.body.policy.reasons.some((r) => r.startsWith('unsupported_delivery'))).toBe(true);
  });
});
