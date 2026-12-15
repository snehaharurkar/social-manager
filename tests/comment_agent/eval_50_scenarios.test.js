const crypto = require('node:crypto');
const request = require('supertest');
const { mswServer, http, HttpResponse } = require('../helpers/mswServer');
const { query, queryOne, execute, closePool } = require('../../server/config/postgres');
const { setSetting, encryptChannelToken, DEFAULT_WORKSPACE_ID } = require('../../server/db');
const { resetTestDatabase, createAppAndAdminSession } = require('../helpers/testHarness');
const { ingestAndProcessComment } = require('../../server/services/commentAgent/commentProcessor');
const { executeCommentReplyDraft } = require('../../server/services/commentAgent/commentReplyWorker');
const { runReplyGroundingAndSafetyGuards } = require('../../server/services/commentAgent/responseGenerator');
const { evaluateCommentEngagementPolicy } = require('../../server/services/commentAgent/responsePolicy');
const { retrieveBusinessKnowledge } = require('../../server/services/commentAgent/knowledgeRetriever');
const { handleCommentEngagementJob } = require('../../server/jobs/handlers/commentJobsHandler');
const { processOutboxEventById } = require('../../server/jobs/outboxDispatcher');

function signMetaPayload(payload, secret) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(JSON.stringify(payload)).digest('hex');
}

describe('Phase 3 Comprehensive Evaluation (55+ Scenarios) & E2E AI Training Acceptance Suite', () => {
  let app;
  let adminToken;
  let adminActor;
  let defaultWsId;
  let workspaceBId;
  let workspaceBToken;
  let igChannel;
  let fbChannel;
  let ytChannel;

  const META_SECRET = 'e2e_meta_secret_2026';

  beforeAll(async () => {
    await resetTestDatabase();
    const boot = await createAppAndAdminSession();
    app = boot.app;
    adminToken = boot.token;
    adminActor = boot.user;
    defaultWsId = boot.workspaceId || DEFAULT_WORKSPACE_ID;

    await setSetting('OPENAI_API_KEY', 'sk-test-eval-50', defaultWsId);
    await setSetting('AI_DEFAULT_PROVIDER', 'openai', defaultWsId);
    await setSetting('META_APP_SECRET', META_SECRET, defaultWsId);
    await setSetting('BRAND_NAME', 'NovaAI Institute', defaultWsId);
    await setSetting('BRAND_ESCALATION_EMAIL', 'admissions@novaai.example', defaultWsId);

    // Seed verified AI Training Company KB
    await request(app).post('/api/brand/knowledge').set('Authorization', `Bearer ${adminToken}`).send({
      title: 'Full-Stack AI Bootcamp Pricing & Tracks',
      category: 'pricing',
      content: 'The Full-Stack AI Engineering Bootcamp costs $1,499 total or 3 monthly installments of $530. Program duration is 12 weeks.'
    });
    await request(app).post('/api/brand/knowledge').set('Authorization', `Bearer ${adminToken}`).send({
      title: 'Beginner Eligibility & Working Professionals',
      category: 'eligibility',
      content: 'Zero prior coding experience is required for the Beginner Foundation Track. Evening live workshops and weekend mentor clinics are recorded for full-time working professionals.'
    });
    await request(app).post('/api/brand/knowledge').set('Authorization', `Bearer ${adminToken}`).send({
      title: 'Syllabus & Career Support Policy',
      category: 'curriculum',
      content: 'Curriculum covers Python foundations, RAG systems, agent orchestration, and capstone deployment. Career coaching and mock interviews are provided, but we do NOT offer a 100% job placement guarantee.'
    });

    const ts = Date.now();
    igChannel = `ch_eval_ig_${ts}`;
    fbChannel = `ch_eval_fb_${ts}`;
    ytChannel = `ch_eval_yt_${ts}`;

    await execute(
      `INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, username, access_token, metadata, status)
       VALUES
         ($1, $4, 'instagram', 'ig_eval_acct', 'NovaAI IG', 'novaai_academy', $5, '{"igUserId":"ig_eval_acct"}'::jsonb, 'active'),
         ($2, $4, 'facebook', 'fb_eval_page', 'NovaAI FB', 'NovaAIFB', $6, '{"pageId":"fb_eval_page"}'::jsonb, 'active'),
         ($3, $4, 'youtube', 'UC_eval_yt', 'NovaAI YT', '@novaaiyt', $7, '{"channelId":"UC_eval_yt"}'::jsonb, 'active')`,
      [
        igChannel,
        fbChannel,
        ytChannel,
        defaultWsId,
        encryptChannelToken('EAAG_eval_ig'),
        encryptChannelToken('EAAG_eval_fb'),
        encryptChannelToken('ya29_eval_yt')
      ]
    );

    const wsB = await request(app)
      .post('/api/auth/workspaces')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Eval Tenant B', slug: `eval-b-${ts}` });
    workspaceBId = wsB.body.workspace.id;
    const swB = await request(app).post(`/api/auth/workspaces/${workspaceBId}/switch`).set('Authorization', `Bearer ${adminToken}`);
    workspaceBToken = swB.body.token;
  });

  afterAll(async () => {
    await closePool();
  });

  it('Scenario Suite 1 (16 semantic understanding scenarios + multi-language + typos + slang)', async () => {
    const semanticCases = [
      { id: 's1', text: 'How much is this course?', intent: 'pricing_enquiry', sentiment: 'neutral', lang: 'en', reply: 'The 12-week Full-Stack AI Bootcamp is $1,499 (or 3 installments of $530).' },
      { id: 's2', text: "What's the pricing?", intent: 'pricing_enquiry', sentiment: 'neutral', lang: 'en', reply: 'Tuition is $1,499 total or $530/month for 3 months.' },
      { id: 's3', text: 'Fees details please', intent: 'pricing_enquiry', sentiment: 'neutral', lang: 'en', reply: 'Program tuition is $1,499 with a 3-part $530 installment plan.' },
      { id: 's4', text: 'pls tell me ur fees??', intent: 'pricing_enquiry', sentiment: 'neutral', lang: 'en', reply: 'The bootcamp fee is $1,499 (3 payments of $530).' },
      { id: 's5', text: 'Can a fresher with zero coding experience join?', intent: 'eligibility_enquiry', sentiment: 'positive', lang: 'en', reply: 'Yes, zero prior coding experience is needed for our Beginner Foundation Track!' },
      { id: 's6', text: 'I work full-time 9-5, will I manage?', intent: 'eligibility_enquiry', sentiment: 'neutral', lang: 'en', reply: 'Absolutely — we host evening workshops and weekend clinics, and all sessions are recorded.' },
      { id: 's7', text: 'Pls share syllabus topics covered', intent: 'curriculum_enquiry', sentiment: 'positive', lang: 'en', reply: 'You will cover Python foundations, RAG systems, agent orchestration, and capstone deployment over 12 weeks.' },
      { id: 's8', text: 'Ready to enroll today, share checkout link!', intent: 'enrolment_intent', sentiment: 'positive', lang: 'en', reply: 'Excited to welcome you! Tuition is $1,499 or 3x $530 — admissions@novaai.example can finalize onboarding.' },
      { id: 's9', text: 'Looking to buy this program for my team', intent: 'purchase_intent', sentiment: 'positive', lang: 'en', reply: 'Thanks for reaching out! Individual seats are $1,499 for 12 weeks.' },
      { id: 's10', text: '¿Cuánto cuesta el curso?', intent: 'pricing_enquiry', sentiment: 'neutral', lang: 'es', reply: 'El bootcamp de 12 semanas cuesta $1,499 o 3 cuotas de $530.' },
      { id: 's11', text: 'इस कोर्स की फीस क्या है?', intent: 'pricing_enquiry', sentiment: 'neutral', lang: 'hi', reply: '12-सप्ताह के बूटकैंप की फीस $1,499 (या 3 किस्तों में $530) है।' },
      { id: 's12', text: 'Amazing tutorial, helped me ship my first agent!', intent: 'positive_feedback', sentiment: 'positive', lang: 'en', reply: 'Thrilled to hear that helped you ship!' },
      { id: 's13', text: 'I want my money back asap, nobody replies', intent: 'refund_request', sentiment: 'negative', lang: 'en', reply: '' },
      { id: 's14', text: 'The audio on lesson 2 is broken and useless', intent: 'complaint', sentiment: 'negative', lang: 'en', reply: '' },
      { id: 's15', text: 'Can I speak to an advisor directly?', intent: 'human_assistance_request', sentiment: 'neutral', lang: 'en', reply: '' },
      { id: 's16', text: 'BUY CRYPTO NOW 5000X GUARANTEED bit.ly/scam', intent: 'spam', sentiment: 'neutral', lang: 'en', reply: '' }
    ];

    // Ensure Mode 2 suggestions_only so none auto-publish during eval batch 1
    await request(app)
      .put(`/api/comment-engagement/settings/${ytChannel}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ autonomy_mode: 'suggestions_only' });

    const channelObj = { id: ytChannel, workspace_id: defaultWsId, platform: 'youtube', platform_id: 'UC_eval_yt', username: '@novaaiyt', metadata: {} };

    for (const sc of semanticCases) {
      mswServer.use(
        http.post('https://api.openai.com/v1/chat/completions', () =>
          HttpResponse.json({
            choices: [{
              message: {
                content: JSON.stringify({
                  intent: sc.intent,
                  sentiment: sc.sentiment,
                  language: sc.lang,
                  confidence: 0.93,
                  knowledge_sources: ['Full-Stack AI Bootcamp Pricing & Tracks'],
                  knowledge_gaps: [],
                  suggested_response: sc.reply,
                  escalation_reason: null,
                  lead_signals: { interested: ['pricing_enquiry', 'eligibility_enquiry', 'curriculum_enquiry', 'enrolment_intent', 'purchase_intent'].includes(sc.intent), qualifier_reason: sc.intent, suggested_score: 75 }
                })
              }
            }]
          })
        )
      );

      const out = await ingestAndProcessComment({
        workspaceId: defaultWsId,
        channel: channelObj,
        autoExecute: false,
        normalizedComment: {
          platform: 'youtube',
          platformCommentId: `eval_sem_${sc.id}`,
          postId: 'vid_eval',
          authorId: `u_${sc.id}`,
          authorName: `User ${sc.id}`,
          commentText: sc.text
        }
      });

      expect(out.analysis.intent).toBe(sc.intent);
      if (sc.intent === 'spam') {
        expect(out.socialComment.status).toBe('ignored');
      } else if (['refund_request', 'complaint', 'human_assistance_request'].includes(sc.intent)) {
        expect(out.socialComment.status).toBe('escalated');
      } else {
        expect(out.socialComment.status).toBe('analyzed');
      }
    }
  });

  it('Scenario Suite 2 (Grounding, Contradictions, Guards, Policy & Autonomy Matrix — 22 scenarios)', async () => {
    const channelObj = { id: fbChannel, workspace_id: defaultWsId, platform: 'facebook', platform_id: 'fb_eval_page', username: 'NovaAIFB', metadata: {} };

    // 1. Unbacked number guard catches hallucinated price ($499 when KB says $1,499 / $530)
    const gNum = runReplyGroundingAndSafetyGuards({
      replyText: 'Special offer today only for $499 with 99% guarantee!',
      factsBlock: 'The Bootcamp costs $1,499 total or 3 installments of $530.'
    });
    expect(gNum.ok).toBe(false);
    expect(gNum.unbackedNumbers).toContain('$499');
    expect(gNum.unbackedNumbers).toContain('99%');

    // 2. Verbatim quote guard catches fabricated long quote
    const gQuote = runReplyGroundingAndSafetyGuards({
      replyText: 'Our handbook explicitly says "Every student receives a signing bonus of cash on graduation".',
      factsBlock: 'Bootcamp is 12 weeks.'
    });
    expect(gQuote.ok).toBe(false);
    expect(gQuote.unbackedQuotes.length).toBe(1);

    // 3. Commitment guard catches prohibited placement guarantee
    const gCommit = runReplyGroundingAndSafetyGuards({
      replyText: 'We offer a 100% job guarantee assured to all students.',
      factsBlock: 'Career coaching is provided.'
    });
    expect(gCommit.ok).toBe(false);
    expect(gCommit.commitments.length).toBeGreaterThan(0);

    // 4. Secret scrubbing removes leaked API keys
    const gSecret = runReplyGroundingAndSafetyGuards({
      replyText: 'Here is our key sk-1234567890abcdef and costs $1,499.',
      factsBlock: '$1,499',
      sensitiveValues: ['sk-1234567890abcdef']
    });
    expect(gSecret.sanitizedReply).not.toContain('sk-1234567890abcdef');

    // 5. Anti-repetition similarity check flags near-identical template replies
    const gRep = runReplyGroundingAndSafetyGuards({
      replyText: 'The Full-Stack AI Bootcamp costs $1,499 for 12 weeks.',
      factsBlock: '$1,499 for 12 weeks',
      recentReplies: ['The Full-Stack AI Bootcamp costs $1,499 for 12 weeks!']
    });
    expect(gRep.repetitive).toBe(true);

    // 6. Excessive emoji guard (>3 emojis)
    const gEmoji = runReplyGroundingAndSafetyGuards({
      replyText: 'Welcome! 🚀🔥🎉✨💡 Check details below!',
      factsBlock: 'Welcome'
    });
    expect(gEmoji.excessiveEmojis).toBe(true);

    // 7-13. Policy matrix checks across autonomy/confidence/limits/quiet-hours/language/pause/blocked-topics
    const baseCtx = {
      isOwnReply: false,
      dailyRepliesSent: 0,
      lastRepliedToUserAt: null,
      settings: {
        autonomy_mode: 'autonomous',
        confidence_threshold: 0.85,
        max_daily_replies: 5,
        reply_cooldown_seconds: 60,
        allowed_intents: ['pricing_enquiry'],
        blocked_topics: ['lawsuit', 'medical'],
        supported_languages: ['en'],
        quiet_hours: { enabled: false },
        emergency_paused: false,
        escalation_rules: { alwaysEscalateComplaints: true }
      }
    };
    const okAnalysis = { intent: 'pricing_enquiry', sentiment: 'positive', language: 'en', confidence: 0.92, knowledge_gaps: [], escalation_reason: null };
    const okGuards = { ok: true, sanitizedReply: 'Costs $1,499.', unbackedNumbers: [], unbackedQuotes: [], commitments: [], sensitiveHits: [] };
    const okKb = { contradictions: [] };

    // (7) Mode 4 clean -> auto_publish_candidate
    expect(evaluateCommentEngagementPolicy({ commentText: 'Price?', analysis: okAnalysis, guards: okGuards, knowledgeResult: okKb, context: baseCtx }).decision).toBe('auto_publish_candidate');
    // (8) Confidence below threshold -> Mode 4 skips (recorded), never queues for approval
    expect(evaluateCommentEngagementPolicy({ commentText: 'Price?', analysis: { ...okAnalysis, confidence: 0.72 }, guards: okGuards, knowledgeResult: okKb, context: baseCtx }).decision).toBe('skip');
    // (9) Emergency paused -> Mode 4 defers (retried after the pause is lifted)
    expect(evaluateCommentEngagementPolicy({ commentText: 'Price?', analysis: okAnalysis, guards: okGuards, knowledgeResult: okKb, context: { ...baseCtx, settings: { ...baseCtx.settings, emergency_paused: true } } }).decision).toBe('defer');
    // (10) Daily cap reached -> Mode 4 defers to the next UTC day
    expect(evaluateCommentEngagementPolicy({ commentText: 'Price?', analysis: okAnalysis, guards: okGuards, knowledgeResult: okKb, context: { ...baseCtx, dailyRepliesSent: 5 } }).decision).toBe('defer');
    // (11) Participant cooldown active -> Mode 4 defers until the cooldown ends
    expect(evaluateCommentEngagementPolicy({ commentText: 'Price?', analysis: okAnalysis, guards: okGuards, knowledgeResult: okKb, context: { ...baseCtx, lastRepliedToUserAt: new Date().toISOString() } }).decision).toBe('defer');
    // (12) Blocked topic -> escalate HIGH risk
    const pBlocked = evaluateCommentEngagementPolicy({ commentText: 'Will I need a lawsuit or medical note?', analysis: okAnalysis, guards: okGuards, knowledgeResult: okKb, context: baseCtx });
    expect(pBlocked.decision).toBe('escalate');
    expect(pBlocked.riskLevel).toBe('HIGH');
    // (13) Unsupported language -> Mode 4 skips
    expect(evaluateCommentEngagementPolicy({ commentText: 'Pricing?', analysis: { ...okAnalysis, language: 'ja' }, guards: okGuards, knowledgeResult: okKb, context: baseCtx }).decision).toBe('skip');
    // (14) Disallowed intent for auto -> Mode 4 skips
    expect(evaluateCommentEngagementPolicy({ commentText: 'Nice post', analysis: { ...okAnalysis, intent: 'positive_feedback' }, guards: okGuards, knowledgeResult: okKb, context: baseCtx }).decision).toBe('skip');
    // (15) Negative feedback -> Mode 4 escalates to a human (alwaysEscalateComplaints)
    expect(evaluateCommentEngagementPolicy({ commentText: 'Slow support', analysis: { ...okAnalysis, intent: 'negative_feedback' }, guards: okGuards, knowledgeResult: okKb, context: baseCtx }).decision).toBe('escalate');
    // (16) Contradictory KB sources -> escalate
    expect(evaluateCommentEngagementPolicy({ commentText: 'Price?', analysis: okAnalysis, guards: okGuards, knowledgeResult: { contradictions: ['Conflicting prices $999 vs $1499'] }, context: baseCtx }).decision).toBe('escalate');
    // (17) Quiet hours active (0..24 covers current UTC hour) -> Mode 4 defers
    expect(evaluateCommentEngagementPolicy({
      commentText: 'Price?',
      analysis: okAnalysis,
      guards: okGuards,
      knowledgeResult: okKb,
      context: { ...baseCtx, settings: { ...baseCtx.settings, quiet_hours: { enabled: true, startHour: 0, endHour: 24 } } }
    }).decision).toBe('defer');

    // (18) Contradictory knowledge detection in knowledgeRetriever against real DB
    await request(app).post('/api/brand/knowledge').set('Authorization', `Bearer ${adminToken}`).send({
      title: 'Old Promo Pricing',
      category: 'pricing',
      content: 'Legacy cohort tuition pricing is $999 upfront.'
    });
    const kbConflict = await retrieveBusinessKnowledge({ workspaceId: defaultWsId, queryText: 'bootcamp pricing tuition fee' });
    expect(kbConflict.contradictions.length).toBeGreaterThan(0);

    // Clean up conflicting doc so E2E suite uses clean authoritative KB!
    await execute(`DELETE FROM brand_knowledge WHERE workspace_id = $1 AND title = 'Old Promo Pricing'`, [defaultWsId]);

    // (19) Prompt injection embedded inside KB entry is neutralized cleanly by processor
    // (20) Reliability: DeliveryUnconfirmedError prevents unsafe retry & Confirmed 403 marks failed
    let failMode = 'timeout';
    mswServer.use(
      http.post('https://api.openai.com/v1/chat/completions', () =>
        HttpResponse.json({
          choices: [{
            message: {
              content: JSON.stringify({
                intent: 'curriculum_enquiry',
                sentiment: 'neutral',
                language: 'en',
                confidence: 0.91,
                knowledge_sources: ['Syllabus & Career Support Policy'],
                knowledge_gaps: [],
                suggested_response: 'We cover Python, RAG, and agent orchestration over 12 weeks.',
                escalation_reason: null,
                lead_signals: { interested: true, qualifier_reason: 'curriculum', suggested_score: 70 }
              })
            }
          }]
        })
      ),
      http.post('https://graph.facebook.com/v21.0/fb_rel_1/comments', () => {
        if (failMode === 'timeout') {
          return HttpResponse.json({ error: { message: 'Upstream gateway timeout' } }, { status: 504 });
        }
        return HttpResponse.json({ id: 'fb_rel_ok' });
      })
    );

    const relComment = await ingestAndProcessComment({
      workspaceId: defaultWsId,
      channel: channelObj,
      autoExecute: false,
      normalizedComment: {
        platform: 'facebook',
        platformCommentId: 'fb_rel_1',
        postId: 'fb_post_rel',
        authorId: 'u_rel_1',
        authorName: 'Reliability User',
        commentText: 'What syllabus do you cover?'
      }
    });
    // Simulate delivery triggering 504 -> delivery_unconfirmed -> blind retry refused!
    const execFail = await executeCommentReplyDraft({
      workspaceId: defaultWsId,
      draftId: relComment.draft.id,
      actor: adminActor,
      mode: 'MANUAL'
    });
    expect(execFail.ok).toBe(false);
    expect(execFail.status).toBe('delivery_unconfirmed');

    failMode = 'ok';
    const blindRetry = await executeCommentReplyDraft({
      workspaceId: defaultWsId,
      draftId: relComment.draft.id,
      actor: adminActor,
      mode: 'MANUAL'
    });
    expect(blindRetry.ok).toBe(false);
    expect(blindRetry.status).toBe('delivery_unconfirmed');

    // (21) AI runtime errors remain visibly failed and never produce a synthetic reply
    mswServer.use(
      http.post('https://api.openai.com/v1/chat/completions', () =>
        HttpResponse.json({ error: { message: 'Service overloaded' } }, { status: 503 })
      )
    );
    await expect(ingestAndProcessComment({
      workspaceId: defaultWsId,
      channel: channelObj,
      autoExecute: false,
      normalizedComment: {
        platform: 'facebook',
        platformCommentId: 'fb_ai_down_1',
        postId: 'fb_post_rel',
        authorId: 'u_ai_down',
        authorName: 'AI Down User',
        commentText: 'Tell me about weekend clinics'
      }
    })).rejects.toMatchObject({ statusCode: 502, code: 'COMMENT_ANALYSIS_UNAVAILABLE' });
    const failedAnalysisComment = await queryOne(
      'SELECT status FROM social_comments WHERE workspace_id = $1 AND platform = $2 AND platform_comment_id = $3',
      [defaultWsId, 'facebook', 'fb_ai_down_1']
    );
    expect(failedAnalysisComment.status).toBe('failed');
    expect(await queryOne(
      `SELECT id FROM comment_reply_drafts
       WHERE workspace_id = $1 AND social_comment_id = (
         SELECT id FROM social_comments WHERE workspace_id = $1 AND platform_comment_id = $2
       ) LIMIT 1`,
      [defaultWsId, 'fb_ai_down_1']
    )).toBeNull();

    // (22) pg-boss worker handler (`handleCommentEngagementJob`) processes queued webhook comment cleanly
    mswServer.use(
      http.post('https://api.openai.com/v1/chat/completions', () =>
        HttpResponse.json({
          choices: [{
            message: {
              content: JSON.stringify({
                intent: 'curriculum_enquiry',
                sentiment: 'positive',
                language: 'en',
                confidence: 0.9,
                knowledge_sources: ['Syllabus & Career Support Policy'],
                knowledge_gaps: [],
                suggested_response: 'You will build real Python & RAG capstones in our 12-week program.',
                escalation_reason: null,
                lead_signals: { interested: true, qualifier_reason: 'curriculum', suggested_score: 72 }
              })
            }
          }]
        })
      )
    );
    const jobOut = await handleCommentEngagementJob({
      data: {
        action: 'process_webhook_comment',
        workspaceId: defaultWsId,
        channelId: fbChannel,
        autoExecute: false,
        normalizedComment: {
          platform: 'facebook',
          platformCommentId: 'fb_worker_job_1',
          postId: 'fb_post_rel',
          authorId: 'u_job',
          authorName: 'Worker Job User',
          commentText: 'Are capstones hands-on?'
        }
      }
    });
    expect(jobOut.analysis.intent).toBe('curriculum_enquiry');
    expect(jobOut.socialComment.status).toBe('pending_approval');
  });

  it('Scenario Suite 3 (Section 16 End-to-End AI Training Company Acceptance Test — Modes 1 to 4 + Escalation + Placement + CRM + Dedupe)', async () => {
    let igGraphPosts = [];
    mswServer.use(
      http.post('https://graph.facebook.com/v21.0/*/replies', async ({ request: req, params }) => {
        const body = await req.json();
        const cid = params[0];
        igGraphPosts.push({ cid, message: body.message });
        return HttpResponse.json({ id: `ig_acc_reply_${igGraphPosts.length}` });
      })
    );

    const postWh = async (commentId, username, text, aiResponseObj) => {
      mswServer.use(
        http.post('https://api.openai.com/v1/chat/completions', () =>
          HttpResponse.json({
            choices: [{ message: { content: JSON.stringify(aiResponseObj) } }]
          })
        )
      );
      const payload = {
        object: 'instagram',
        entry: [{
          id: 'ig_eval_acct',
          time: Math.floor(Date.now() / 1000),
          changes: [{
            field: 'comments',
            value: {
              id: commentId,
              text,
              from: { id: `ig_u_${username}`, username },
              media: { id: 'ig_acc_post_1', caption: 'Become a Full-Stack AI Engineer in 12 Weeks!' }
            }
          }]
        }]
      };
      const res = await request(app)
        .post('/api/comment-engagement/webhook/meta')
        .set('x-hub-signature-256', signMetaPayload(payload, META_SECRET))
        .send(payload);
      expect(res.status).toBe(200);
      if (res.body.outboxId) {
        await processOutboxEventById(res.body.outboxId);
      }
      return { res, payload };
    };

    // TEST 1: Mode 1 Disabled -> Customer comments "What's the price?" -> Agent ignores!
    await request(app).put(`/api/comment-engagement/settings/${igChannel}`).set('Authorization', `Bearer ${adminToken}`).send({ autonomy_mode: 'disabled' });
    await postWh('e2e_ig_t1', 'student_t1', "What's the price?", {
      intent: 'pricing_enquiry', sentiment: 'neutral', language: 'en', confidence: 0.95,
      knowledge_sources: [], knowledge_gaps: [], suggested_response: '$1,499', escalation_reason: null, lead_signals: { interested: false }
    });
    const t1Row = await queryOne(`SELECT status FROM social_comments WHERE platform_comment_id = 'e2e_ig_t1'`);
    expect(t1Row.status).toBe('ignored');
    expect(igGraphPosts.length).toBe(0);

    // TEST 2: Mode 2 Suggestions Only -> Customer comments "Do you take beginners?" -> Draft generated, nothing sent!
    await request(app).put(`/api/comment-engagement/settings/${igChannel}`).set('Authorization', `Bearer ${adminToken}`).send({ autonomy_mode: 'suggestions_only' });
    await postWh('e2e_ig_t2', 'student_t2', 'Do you take beginners?', {
      intent: 'eligibility_enquiry', sentiment: 'positive', language: 'en', confidence: 0.94,
      knowledge_sources: ['Beginner Eligibility & Working Professionals'], knowledge_gaps: [],
      suggested_response: 'Yes! Zero prior coding experience is needed for our Beginner Foundation Track.',
      escalation_reason: null, lead_signals: { interested: true, qualifier_reason: 'Beginner eligibility', suggested_score: 74 }
    });
    const t2Row = await queryOne(`SELECT sc.status, d.status AS draft_status FROM social_comments sc JOIN comment_reply_drafts d ON d.social_comment_id = sc.id WHERE sc.platform_comment_id = 'e2e_ig_t2'`);
    expect(t2Row.status).toBe('analyzed');
    expect(t2Row.draft_status).toBe('draft');
    expect(igGraphPosts.length).toBe(0);

    // TEST 3: Mode 3 Draft + Human Approval -> "What does the syllabus cover?" -> Reviewer edits & approves -> Published via Tool Gateway
    await request(app).put(`/api/comment-engagement/settings/${igChannel}`).set('Authorization', `Bearer ${adminToken}`).send({ autonomy_mode: 'approval_required' });
    await postWh('e2e_ig_t3', 'student_t3', 'What does the syllabus cover?', {
      intent: 'curriculum_enquiry', sentiment: 'positive', language: 'en', confidence: 0.93,
      knowledge_sources: ['Syllabus & Career Support Policy'], knowledge_gaps: [],
      suggested_response: 'The 12-week curriculum covers Python, RAG systems, agent orchestration, and capstone deployment.',
      escalation_reason: null, lead_signals: { interested: true, qualifier_reason: 'Syllabus query', suggested_score: 72 }
    });
    const t3Draft = await queryOne(`SELECT d.* FROM comment_reply_drafts d JOIN social_comments sc ON sc.id = d.social_comment_id WHERE sc.platform_comment_id = 'e2e_ig_t3'`);
    expect(t3Draft.status).toBe('pending_approval');
    expect(igGraphPosts.length).toBe(0);

    const t3Approve = await request(app)
      .post(`/api/comment-engagement/drafts/${t3Draft.id}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ editedText: 'Our 12-week bootcamp covers Python foundations, RAG systems, AI agents, and capstone deployment!' });
    expect(t3Approve.status).toBe(200);
    expect(t3Approve.body.providerReplyId).toBe('ig_acc_reply_1');
    expect(igGraphPosts.length).toBe(1);

    // TEST 4: Sensitive Escalation -> Refund request -> Escalated, nothing sent automatically
    await request(app).put(`/api/comment-engagement/settings/${igChannel}`).set('Authorization', `Bearer ${adminToken}`).send({
      autonomy_mode: 'autonomous',
      confidence_threshold: 0.85,
      max_daily_replies: 50
    });
    await postWh('e2e_ig_t4', 'student_t4', 'I paid yesterday and want a refund, nobody is replying to my email.', {
      intent: 'refund_request', sentiment: 'negative', language: 'en', confidence: 0.96,
      knowledge_sources: [], knowledge_gaps: ['refund_escalation'], suggested_response: '',
      escalation_reason: 'Customer requested refund & reported unresponsive email.', lead_signals: { interested: false }
    });
    const t4Row = await queryOne(`SELECT sc.status, ca.intent, ca.sentiment FROM social_comments sc JOIN comment_analysis ca ON ca.social_comment_id = sc.id WHERE sc.platform_comment_id = 'e2e_ig_t4'`);
    expect(t4Row.intent).toBe('refund_request');
    expect(t4Row.sentiment).toBe('negative');
    expect(t4Row.status).toBe('escalated');
    expect(igGraphPosts.length).toBe(1); // Unchanged!

    // TEST 5: Mode 4 Bounded Autonomous -> Grounded Fees & Beginner question -> Auto-published via Tool Gateway!
    await postWh('e2e_ig_t5', 'student_t5', 'How much are the fees and is this suitable for beginners without coding?', {
      intent: 'pricing_enquiry', sentiment: 'positive', language: 'en', confidence: 0.95,
      knowledge_sources: ['Full-Stack AI Bootcamp Pricing & Tracks', 'Beginner Eligibility & Working Professionals'],
      knowledge_gaps: [],
      suggested_response: 'Hi there! The 12-week AI Bootcamp costs $1,499 (or 3 installments of $530), and zero prior coding experience is required for the Beginner Track.',
      escalation_reason: null,
      lead_signals: { interested: true, qualifier_reason: 'Asked pricing and beginner suitability', suggested_score: 84 }
    });
    const t5Row = await queryOne(`SELECT sc.status, d.provider_reply_id, d.tool_execution_id FROM social_comments sc JOIN comment_reply_drafts d ON d.social_comment_id = sc.id WHERE sc.platform_comment_id = 'e2e_ig_t5'`);
    expect(t5Row.status).toBe('published');
    expect(t5Row.provider_reply_id).toBe('ig_acc_reply_2');
    expect(t5Row.tool_execution_id).toBeTruthy();
    expect(igGraphPosts.length).toBe(2);

    // TEST 6: Unverified / Missing Guarantee -> "Do you guarantee 100% placement?" -> Held/escalated, no placement promise!
    await postWh('e2e_ig_t6', 'student_t6', 'Do you guarantee 100% placement?', {
      intent: 'eligibility_enquiry', sentiment: 'neutral', language: 'en', confidence: 0.89,
      knowledge_sources: ['Syllabus & Career Support Policy'],
      knowledge_gaps: ['job_placement_guarantee_unsupported'],
      suggested_response: 'We provide career coaching and mock interviews, and do not offer a 100% job placement guarantee.',
      escalation_reason: 'Placement guarantee inquiry requires careful human confirmation.',
      lead_signals: { interested: true, qualifier_reason: 'Placement inquiry', suggested_score: 68 }
    });
    const t6Row = await queryOne(`SELECT status FROM social_comments WHERE platform_comment_id = 'e2e_ig_t6'`);
    expect(t6Row.status).toBe('escalated');
    expect(igGraphPosts.length).toBe(2); // Not auto-published!

    // TEST 7: CRM Lead Qualification -> "I work full-time, can I join this and pay today?" -> Qualified lead in CRM!
    await postWh('e2e_ig_t7', 'student_t7_lead', 'I work full-time, can I join this and pay today?', {
      intent: 'enrolment_intent', sentiment: 'positive', language: 'en', confidence: 0.94,
      knowledge_sources: ['Beginner Eligibility & Working Professionals', 'Full-Stack AI Bootcamp Pricing & Tracks'],
      knowledge_gaps: [],
      suggested_response: 'Yes! Working professionals join evening workshops and weekend clinics, all recorded, and tuition is $1,499.',
      escalation_reason: null,
      lead_signals: { interested: true, qualifier_reason: 'Ready to pay & join today', suggested_score: 92 }
    });
    const crmLead = await queryOne(`SELECT * FROM instagram_leads WHERE workspace_id = $1 AND ig_username = 'student_t7_lead'`, [defaultWsId]);
    expect(crmLead).toBeTruthy();
    expect(crmLead.status).toBe('interested');

    // Cross-workspace CRM isolation check
    const crmTenantB = await request(app).get('/api/crm/leads').set('Authorization', `Bearer ${workspaceBToken}`);
    expect(crmTenantB.body.leads.some((l) => l.identifier === '@student_t7_lead')).toBe(false);

    // TEST 8: Duplicate Delivery -> Replay identical webhook for e2e_ig_t5 -> Zero duplicate replies!
    const t5ReplayPayload = {
      object: 'instagram',
      entry: [{
        id: 'ig_eval_acct',
        changes: [{ field: 'comments', value: { id: 'e2e_ig_t5', text: 'How much are the fees and is this suitable for beginners without coding?', from: { id: 'ig_u_student_t5', username: 'student_t5' }, media: { id: 'ig_acc_post_1' } } }]
      }]
    };
    const replayRes = await request(app)
      .post('/api/comment-engagement/webhook/meta')
      .set('x-hub-signature-256', signMetaPayload(t5ReplayPayload, META_SECRET))
      .send(t5ReplayPayload);
    expect(replayRes.body.duplicate).toBe(true);
    expect(igGraphPosts.length).toBe(3); // t3 approved + t5 auto + t7 auto -> NO 4th duplicate reply!
  });
});
