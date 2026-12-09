const crypto = require('node:crypto');
const request = require('supertest');
const { mswServer, http, HttpResponse } = require('./helpers/mswServer');
const { query, queryOne, execute, closePool } = require('../server/config/postgres');
const { encryptChannelToken, DEFAULT_WORKSPACE_ID } = require('../server/db');
const { resetTestDatabase, createAppAndAdminSession } = require('./helpers/testHarness');
const { validateDagAcyclic, planMission } = require('../server/services/missionPlanner');
const {
  createMission,
  runMissionCycle,
  cancelMission,
  replanMission
} = require('../server/services/missionEngine');
const { recoverStalledMissions } = require('../server/services/missionRecovery');
const { QUEUES, startBoss, stopBoss, enqueueJob } = require('../server/jobs/boss');
const { registerQueueHandler } = require('../server/jobs/handlers/jobRunner');
const { handleMissionJob } = require('../server/jobs/handlers/missionJobsHandler');

describe('Phase 2.3 Production Mission Execution Engine & E2E Autonomy', () => {
  let app;
  let adminToken;
  let adminUser;
  let defaultWsId;
  let operatorToken;
  let viewerToken;
  let workspaceBId;
  let workspaceBToken;
  let ytChannelId;

  beforeAll(async () => {
    await resetTestDatabase();
    const boot = await createAppAndAdminSession();
    app = boot.app;
    adminToken = boot.token;
    adminUser = boot.user;
    defaultWsId = boot.workspaceId || DEFAULT_WORKSPACE_ID;

    // Save OpenAI key via settings API so AI runtime is configured cleanly
    await request(app)
      .post('/api/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        OPENAI_API_KEY: 'sk-test-mission-openai-123456',
        BRAND_NAME: 'Harmony Music Academy',
        BRAND_DESCRIPTION: 'Online guitar and vocal lessons',
        BRAND_TONE: 'friendly, clear'
      });

    // Create operator & viewer users
    await request(app)
      .post('/api/auth/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'mission_op', password: 'OperatorPassword123!', displayName: 'Mission Op', role: 'operator' });
    const opLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: 'mission_op', password: 'OperatorPassword123!' });
    operatorToken = opLogin.body.token;

    await request(app)
      .post('/api/auth/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'mission_viewer', password: 'ViewerPassword123!', displayName: 'Mission Viewer', role: 'viewer' });
    const vwLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: 'mission_viewer', password: 'ViewerPassword123!' });
    viewerToken = vwLogin.body.token;

    // Create Workspace B for strict multi-tenant isolation checks
    const wsB = await request(app)
      .post('/api/auth/workspaces')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Mission Tenant B', slug: `mission-tenant-b-${Date.now()}` });
    workspaceBId = wsB.body.workspace.id;
    const swB = await request(app)
      .post(`/api/auth/workspaces/${workspaceBId}/switch`)
      .set('Authorization', `Bearer ${adminToken}`);
    workspaceBToken = swB.body.token;

    // Seed Workspace A channels, comments, and posts
    ytChannelId = `ch_mission_yt_${Date.now()}`;
    await execute(
      `INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, access_token, status)
       VALUES ($1,$2,'youtube','UC_HARMONY_123','Harmony Guitar YT',$3,'active')`,
      [ytChannelId, defaultWsId, encryptChannelToken('ya29.mock_yt_token')]
    );

    await execute(
      `INSERT INTO comments (id, workspace_id, channel_id, platform, video_or_post_id, post_title, author_name, text, replied, published_at)
       VALUES
       ('yt_cmt_enq_1', $1, $2, 'youtube', 'vid_guitar_001', 'Beginner Guitar Guide', 'Alex Turner', 'Hi! How much are beginner guitar lessons and do you offer trial classes?', 0, NOW() - INTERVAL '1 hour'),
       ('yt_cmt_praise_2', $1, $2, 'youtube', 'vid_guitar_001', 'Beginner Guitar Guide', 'Sam', 'Awesome tutorial!', 1, NOW() - INTERVAL '2 hours')
       ON CONFLICT (id) DO NOTHING`,
      [defaultWsId, ytChannelId]
    );

    await execute(
      `INSERT INTO scheduled_posts (workspace_id, platform, channel_id, title, content, status, is_draft)
       VALUES ($1, 'youtube', $2, 'Weekly Guitar Breakdown', 'Chord transitions guide', 'published', 0)`,
      [defaultWsId, ytChannelId]
    );
  });

  afterAll(async () => {
    try { await stopBoss(); } catch {}
    await closePool();
  });

  it('rejects cyclic DAG plans and hallucinated tools from AI planner output', async () => {
    expect(() =>
      validateDagAcyclic([
        { taskKey: 'a', dependencies: ['b'] },
        { taskKey: 'b', dependencies: ['a'] }
      ])
    ).toThrow(/Cycle detected/i);

    const fakeMission = await createMission({
      objective: 'Run a nonexistent magic tool',
      actor: { id: adminUser.id, workspaceId: defaultWsId, role: 'admin', authType: 'jwt' },
      autoEnqueue: false
    });

    await expect(
      planMission({
        mission: fakeMission,
        actor: { id: adminUser.id, workspaceId: defaultWsId, role: 'admin', authType: 'jwt' },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              model: 'gpt-4o-mini',
              choices: [{
                message: {
                  content: JSON.stringify({
                    needsInput: false,
                    summary: 'Hallucinated plan',
                    tasks: [
                      {
                        taskKey: 'fake_step',
                        title: 'Use nonexistent tool',
                        taskType: 'tool',
                        toolId: 'nonexistent.shell.exec',
                        toolInput: {},
                        dependencies: []
                      }
                    ]
                  })
                }
              }],
              usage: { prompt_tokens: 100, completion_tokens: 50 }
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
      })
    ).rejects.toThrow(/nonexistent\.shell\.exec|unauthorized|unknown tool/i);
  });

  it('executes full End-to-End Mission Demo with parallel reads, Tool Gateway audit, AI synthesis, approval gating, outbound reply, report & memory', async () => {
    let youtubeReplyCalls = 0;
    let lastReplyPayload = null;

    mswServer.use(
      http.post('https://api.openai.com/v1/chat/completions', async ({ request: req }) => {
        const body = await req.json();
        const combined = JSON.stringify(body.messages || []);

        if (combined.includes('AUTHORIZED TOOLS CATALOG')) {
          return HttpResponse.json({
            model: 'gpt-4o-mini',
            choices: [{
              message: {
                content: JSON.stringify({
                  needsInput: false,
                  summary: 'Inspect connected channels, unreplied comments & analytics in parallel; draft customer enquiry replies; submit YouTube reply pending approval; generate weekly performance report.',
                  tasks: [
                    {
                      taskKey: 'list_channels',
                      title: 'Fetch connected social channels',
                      taskType: 'tool',
                      toolId: 'social.channels.list',
                      toolInput: { platform: 'all', limit: 20 },
                      dependencies: [],
                      parallelGroup: 'discovery_reads',
                      priority: 9
                    },
                    {
                      taskKey: 'fetch_comments',
                      title: 'Fetch unreplied customer enquiries',
                      taskType: 'tool',
                      toolId: 'social.comments.list',
                      toolInput: { platform: 'all', filter: 'unreplied', limit: 20 },
                      dependencies: [],
                      parallelGroup: 'discovery_reads',
                      priority: 9
                    },
                    {
                      taskKey: 'fetch_analytics',
                      title: 'Fetch weekly workspace analytics',
                      taskType: 'tool',
                      toolId: 'analytics.overview',
                      toolInput: { days: 7 },
                      dependencies: [],
                      parallelGroup: 'discovery_reads',
                      priority: 8
                    },
                    {
                      taskKey: 'draft_responses',
                      title: 'Analyze enquiries & draft responses',
                      taskType: 'ai_synthesis',
                      toolId: null,
                      toolInput: {},
                      dependencies: ['list_channels', 'fetch_comments', 'fetch_analytics'],
                      priority: 7
                    },
                    {
                      taskKey: 'reply_enquiry',
                      title: 'Publish reply to customer enquiry',
                      taskType: 'tool',
                      toolId: 'social.comments.reply',
                      toolInput: {
                        commentId: '{{draft_responses.topEnquiry.commentId}}',
                        replyText: '{{draft_responses.topEnquiry.replyText}}'
                      },
                      dependencies: ['draft_responses'],
                      priority: 6
                    },
                    {
                      taskKey: 'weekly_report',
                      title: 'Compile weekly performance report',
                      taskType: 'report',
                      toolId: null,
                      toolInput: {},
                      dependencies: ['draft_responses', 'reply_enquiry'],
                      priority: 5
                    }
                  ],
                  estimatedBudget: { estimatedTokens: 2500, estimatedCostUsd: 0.015, estimatedActions: 6 }
                })
              }
            }],
            usage: { prompt_tokens: 450, completion_tokens: 260 }
          });
        }

        if (combined.includes('CURRENT STEP (REPORT)')) {
          return HttpResponse.json({
            model: 'gpt-4o-mini',
            choices: [{
              message: {
                content: JSON.stringify({
                  title: 'Weekly Social Performance & Customer Enquiry Report',
                  executiveSummary: 'Analyzed 1 active YouTube channel, resolved 1 beginner guitar enquiry with approved response, and verified weekly activity.',
                  enquiriesIdentified: [{ commentId: 'yt_cmt_enq_1', topic: 'Beginner guitar pricing & trial' }],
                  draftedResponses: ['Beginner guitar classes are $99/month and include a free 1-on-1 trial session!'],
                  recommendations: ['Pin pricing FAQ on YouTube tutorial videos'],
                  metrics: { channelsAnalyzed: 1, enquiriesAnswered: 1 }
                })
              }
            }],
            usage: { prompt_tokens: 320, completion_tokens: 180 }
          });
        }

        return HttpResponse.json({
          model: 'gpt-4o-mini',
          choices: [{
            message: {
              content: JSON.stringify({
                topEnquiry: {
                  commentId: 'yt_cmt_enq_1',
                  authorName: 'Alex Turner',
                  replyText: 'Hi Alex! Beginner guitar classes are $99/month and include a free trial session.'
                },
                enquiriesCount: 1
              })
            }
          }],
          usage: { prompt_tokens: 350, completion_tokens: 120 }
        });
      }),
      http.post('https://www.googleapis.com/youtube/v3/comments', async ({ request: req }) => {
        youtubeReplyCalls += 1;
        lastReplyPayload = await req.json();
        return HttpResponse.json({
          id: 'yt_reply_live_001',
          snippet: { publishedAt: new Date().toISOString() }
        });
      })
    );

    // 1. Operator launches the exact required demonstration objective
    const launchRes = await request(app)
      .post('/api/missions')
      .set('Authorization', `Bearer ${operatorToken}`)
      .send({
        objective: 'Analyze my connected social channels, identify recent customer enquiries, prepare suitable responses and create a weekly performance report.',
        executionMode: 'AUTONOMOUS',
        executeSynchronously: true
      });

    expect(launchRes.status).toBe(201);
    const missionId = launchRes.body.mission.id;

    // 2. Verify safe reads + AI synthesis completed in parallel, and outbound reply paused for human approval
    expect(launchRes.body.mission.status).toBe('APPROVAL_PENDING');
    expect(youtubeReplyCalls).toBe(0);

    const byKey = Object.fromEntries(launchRes.body.tasks.map((t) => [t.task_key, t]));
    expect(byKey.list_channels.status).toBe('COMPLETED');
    expect(byKey.fetch_comments.status).toBe('COMPLETED');
    expect(byKey.fetch_analytics.status).toBe('COMPLETED');
    expect(byKey.draft_responses.status).toBe('COMPLETED');
    expect(byKey.reply_enquiry.status).toBe('APPROVAL_REQUIRED');
    expect(byKey.reply_enquiry.risk_level).toBe('OUTBOUND_MESSAGE');
    expect(byKey.reply_enquiry.tool_execution_id).toBeTruthy();
    expect(byKey.weekly_report.status).toBe('PENDING');

    // Verify tool_executions audit trail contains the 3 completed READ tools + 1 pending_approval tool
    const listChannelsExec = await queryOne('SELECT status FROM tool_executions WHERE id = $1', [byKey.list_channels.tool_execution_id]);
    const fetchCommentsExec = await queryOne('SELECT status FROM tool_executions WHERE id = $1', [byKey.fetch_comments.tool_execution_id]);
    const analyticsExec = await queryOne('SELECT status FROM tool_executions WHERE id = $1', [byKey.fetch_analytics.tool_execution_id]);
    const replyPendingExec = await queryOne('SELECT status, approval_ref FROM tool_executions WHERE id = $1', [byKey.reply_enquiry.tool_execution_id]);
    expect(listChannelsExec.status).toBe('completed');
    expect(fetchCommentsExec.status).toBe('completed');
    expect(analyticsExec.status).toBe('completed');
    expect(replyPendingExec.status).toBe('pending_approval');

    // 3. Operator cannot self-approve high-risk plan
    const opApproveRes = await request(app)
      .post(`/api/missions/${missionId}/approve-plan`)
      .set('Authorization', `Bearer ${operatorToken}`)
      .send({ executeSynchronously: true });
    expect(opApproveRes.status).toBe(403);

    // 4. Admin approves pending restricted task & mission resumes to completion
    const adminApproveRes = await request(app)
      .post(`/api/missions/${missionId}/approve-plan`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ executeSynchronously: true });

    expect(adminApproveRes.status).toBe(200);
    expect(adminApproveRes.body.mission.status).toBe('COMPLETED');
    expect(youtubeReplyCalls).toBe(1);
    expect(lastReplyPayload?.snippet?.parentId).toBe('yt_cmt_enq_1');
    expect(lastReplyPayload?.snippet?.textOriginal).toContain('$99/month');

    // 5. Verify DB comment updated, verifier final_report persisted, checkpoints & memories stored
    const dbComment = await queryOne('SELECT replied, reply_text FROM comments WHERE id = $1', ['yt_cmt_enq_1']);
    expect(dbComment.replied).toBe(1);
    expect(dbComment.reply_text).toContain('$99/month');

    expect(adminApproveRes.body.mission.final_report).toBeTruthy();
    expect(adminApproveRes.body.mission.final_report.metrics.completedTasks).toBe(6);
    expect(adminApproveRes.body.mission.final_report.metrics.toolExecutionsVerified).toBe(4);
    expect(adminApproveRes.body.latestCheckpoint.mission_status).toBe('COMPLETED');

    const memRes = await request(app)
      .get('/api/missions/memories')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(memRes.status).toBe(200);
    expect(memRes.body.memories.some((m) => m.mission_id === missionId)).toBe(true);

    const eventsRes = await request(app)
      .get(`/api/missions/${missionId}/events`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(eventsRes.status).toBe(200);
    const eventTypes = eventsRes.body.events.map((e) => e.event_type);
    expect(eventTypes).toEqual(
      expect.arrayContaining(['mission_created', 'plan_ready', 'approval_requested', 'plan_approved', 'mission_verified', 'mission_completed'])
    );
  });

  it('recovers interrupted read tasks from idempotency ledger and refuses to blindly retry interrupted outbound tasks', async () => {
    const mId = crypto.randomUUID();
    const readTaskId = crypto.randomUUID();
    const outTaskId = crypto.randomUUID();
    const completedExecId = crypto.randomUUID();
    const readIdemKey = `mission:${mId}:read_step:r0`;

    await execute(
      `INSERT INTO missions (id, workspace_id, title, objective, status, execution_mode, created_by, created_by_role, updated_at)
       VALUES ($1,$2,'Crash Recovery Mission','Test worker crash recovery behavior','EXECUTING','AUTONOMOUS',$3,'admin',NOW() - INTERVAL '10 minutes')`,
      [mId, defaultWsId, String(adminUser.id)]
    );

    await execute(
      `INSERT INTO tool_executions (
        id, tool_id, workspace_id, actor_type, actor_id, actor_role, risk_level,
        execution_mode, status, idempotency_key, request_hash, input_summary, result_summary, completed_at
      ) VALUES (
        $1, 'social.channels.list', $2, 'user', $3, 'admin', 'READ',
        'AUTONOMOUS', 'completed', $4, 'hash123', '{}'::jsonb, '{"total": 1, "restored": true}'::jsonb, NOW()
      )`,
      [completedExecId, defaultWsId, String(adminUser.id), readIdemKey]
    );

    await execute(
      `INSERT INTO mission_tasks (
        id, mission_id, workspace_id, task_key, title, task_type, tool_id, risk_level,
        status, idempotency_key, started_at
      ) VALUES
      ($1,$2,$3,'read_step','Interrupted Read','tool','social.channels.list','READ','RUNNING',$4,NOW() - INTERVAL '10 minutes'),
      ($5,$2,$3,'outbound_step','Interrupted Outbound','tool','social.comments.reply','OUTBOUND_MESSAGE','RUNNING',$6,NOW() - INTERVAL '10 minutes')`,
      [readTaskId, mId, defaultWsId, readIdemKey, outTaskId, `mission:${mId}:outbound_step:r0`]
    );

    const rec = await recoverStalledMissions({ staleMinutes: 2, limit: 10, enqueue: false });
    expect(rec.missionIds).toContain(mId);

    const readAfter = await queryOne('SELECT status, tool_execution_id FROM mission_tasks WHERE id = $1', [readTaskId]);
    const outAfter = await queryOne('SELECT status FROM mission_tasks WHERE id = $1', [outTaskId]);
    const missionAfter = await queryOne('SELECT status FROM missions WHERE id = $1', [mId]);

    expect(readAfter.status).toBe('COMPLETED');
    expect(readAfter.tool_execution_id).toBe(completedExecId);
    expect(outAfter.status).toBe('FAILED');
    expect(missionAfter.status).toBe('NEEDS_ATTENTION');
  });

  it('supports pause, dynamic replan preserving completed tasks, cancellation, and waiting_for_input flows', async () => {
    mswServer.use(
      http.post('https://api.openai.com/v1/chat/completions', async ({ request: req }) => {
        const body = await req.json();
        const combined = JSON.stringify(body.messages || []);
        if (combined.includes('REPLAN CONTEXT')) {
          return HttpResponse.json({
            model: 'gpt-4o-mini',
            choices: [{
              message: {
                content: JSON.stringify({
                  needsInput: false,
                  summary: 'Replanned remaining analytics step',
                  tasks: [
                    {
                      taskKey: 'check_analytics_replanned',
                      title: 'Fetch refreshed analytics',
                      taskType: 'tool',
                      toolId: 'analytics.overview',
                      toolInput: { days: 14 },
                      dependencies: []
                    }
                  ]
                })
              }
            }],
            usage: { prompt_tokens: 150, completion_tokens: 90 }
          });
        }
        return HttpResponse.json({
          model: 'gpt-4o-mini',
          choices: [{
            message: {
              content: JSON.stringify({
                needsInput: true,
                questions: ['Which target country should this promotion focus on?'],
                summary: 'Need target region before scheduling campaign.',
                tasks: []
              })
            }
          }],
          usage: { prompt_tokens: 120, completion_tokens: 60 }
        });
      })
    );

    // Clarifying question flow -> WAITING_FOR_INPUT -> submit input -> SUBMITTED
    const qRes = await request(app)
      .post('/api/missions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        objective: 'Launch a regional social campaign targeting our top customers',
        executionMode: 'APPROVAL_REQUIRED',
        executeSynchronously: true
      });
    expect(qRes.status).toBe(201);
    expect(qRes.body.mission.status).toBe('WAITING_FOR_INPUT');
    expect(qRes.body.mission.questions.length).toBeGreaterThan(0);

    const mId = qRes.body.mission.id;
    const replanRes = await request(app)
      .post(`/api/missions/${mId}/replan`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ instructions: 'Focus on 14-day analytics instead of waiting for region' });
    expect(replanRes.status).toBe(200);
    expect(replanRes.body.mission.status).toBe('PLAN_READY');
    expect(replanRes.body.mission.replan_count).toBe(1);

    const pauseRes = await request(app)
      .post(`/api/missions/${mId}/pause`)
      .set('Authorization', `Bearer ${operatorToken}`)
      .send({});
    expect(pauseRes.status).toBe(200);
    expect(pauseRes.body.mission.status).toBe('PAUSED');

    const cancelRes = await request(app)
      .post(`/api/missions/${mId}/cancel`)
      .set('Authorization', `Bearer ${operatorToken}`)
      .send({});
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.mission.status).toBe('CANCELLED');
  });

  it('enforces mission budget caps, viewer RBAC restrictions, and strict cross-workspace isolation', async () => {
    // 1. Viewer cannot launch missions
    const vwCreate = await request(app)
      .post('/api/missions')
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({ objective: 'Viewer unauthorized mission test' });
    expect(vwCreate.status).toBe(403);

    // 2. Budget cap stops mission safely
    const created = await createMission({
      objective: 'Tight budget mission test',
      executionMode: 'AUTONOMOUS',
      actor: { id: adminUser.id, workspaceId: defaultWsId, role: 'admin', authType: 'jwt' },
      budgetOverrides: { maxTokenBudget: 10 },
      autoEnqueue: false
    });

    const cycled = await runMissionCycle(created.id, defaultWsId, {
      actor: { id: adminUser.id, workspaceId: defaultWsId, role: 'admin', authType: 'jwt' },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            model: 'gpt-4o-mini',
            choices: [{
              message: {
                content: JSON.stringify({
                  needsInput: false,
                  summary: 'One read step',
                  tasks: [
                    {
                      taskKey: 'read_channels',
                      title: 'List channels',
                      taskType: 'tool',
                      toolId: 'social.channels.list',
                      toolInput: {},
                      dependencies: []
                    }
                  ]
                })
              }
            }],
            usage: { prompt_tokens: 150, completion_tokens: 80 }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
    });
    expect(cycled.mission.status).toBe('FAILED');
    expect(cycled.mission.error_message).toMatch(/token budget exceeded/i);

    // 3. Cross-workspace tenant B cannot view or cancel Workspace A mission
    const crossGet = await request(app)
      .get(`/api/missions/${created.id}`)
      .set('Authorization', `Bearer ${workspaceBToken}`);
    expect(crossGet.status).toBe(404);

    const crossCancel = await request(app)
      .post(`/api/missions/${created.id}/cancel`)
      .set('Authorization', `Bearer ${workspaceBToken}`)
      .send({});
    expect(crossCancel.status).toBe(404);
  });

  it('revalidates API key scopes, blocks revoked/downgraded actors, handles replan needsInput, aborts in-flight AI cancel, and cleans orphaned agent_runs', async () => {
    // A. Create a scoped API key restricted ONLY to run:copilot & read:content (lacks read:analytics)
    const keyRes = await request(app)
      .post('/api/auth/api-keys')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Mission Scoped Key',
        role: 'admin',
        scopes: ['run:copilot', 'read:content']
      });
    expect([200, 201]).toContain(keyRes.status);
    const rawApiKey = keyRes.body.key || keyRes.body.apiKey?.rawKey;
    expect(rawApiKey).toBeTruthy();

    mswServer.use(
      http.post('https://api.openai.com/v1/chat/completions', async ({ request: req }) => {
        const body = await req.json();
        const combined = JSON.stringify(body.messages || []);
        if (combined.includes('REPLAN CONTEXT')) {
          return HttpResponse.json({
            model: 'gpt-4o-mini',
            choices: [{
              message: {
                content: JSON.stringify({
                  needsInput: true,
                  questions: ['Clarify budget cap before continuing replan?'],
                  summary: 'Need budget confirmation',
                  tasks: []
                })
              }
            }],
            usage: { prompt_tokens: 90, completion_tokens: 40 }
          });
        }
        return HttpResponse.json({
          model: 'gpt-4o-mini',
          choices: [{
            message: {
              content: JSON.stringify({
                needsInput: false,
                summary: 'Read workspace channels',
                tasks: [
                  {
                    taskKey: 'list_ch',
                    title: 'List channels',
                    taskType: 'tool',
                    toolId: 'social.channels.list',
                    toolInput: {},
                    dependencies: []
                  }
                ]
              })
            }
          }],
          usage: { prompt_tokens: 100, completion_tokens: 50 }
        });
      })
    );

    // Create mission via scoped API key -> persisted auth_type, api_key_id, scopes
    const apiMissionRes = await request(app)
      .post('/api/missions')
      .set('x-api-key', rawApiKey)
      .send({
        objective: 'Analyze social channels with scoped API key',
        executionMode: 'AUTONOMOUS',
        executeSynchronously: false
      });
    expect(apiMissionRes.status).toBe(201);
    const apiMissionId = apiMissionRes.body.mission.id;
    expect(apiMissionRes.body.mission.created_by_auth_type).toBe('api_key');
    expect(apiMissionRes.body.mission.created_by_api_key_id).toBeTruthy();
    expect(apiMissionRes.body.mission.created_by_scopes).toEqual(['run:copilot', 'read:content']);

    // Revoke the API key BEFORE queued background run executes -> runMissionCycle MUST block execution
    const keyRow = await queryOne(`SELECT id FROM api_keys WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 1`, [defaultWsId]);
    await execute('UPDATE api_keys SET revoked_at = NOW() WHERE id = $1', [keyRow.id]);

    const blockedCycle = await runMissionCycle(apiMissionId, defaultWsId);
    expect(blockedCycle.mission.status).toBe('FAILED');
    expect(blockedCycle.mission.error_message).toMatch(/revoked|authorization/i);

    // B. Replan returning needsInput=true transitions cleanly to WAITING_FOR_INPUT (never empty PLAN_READY)
    const rpMission = await createMission({
      objective: 'Test replan needsInput handling cleanly',
      executionMode: 'APPROVAL_REQUIRED',
      actor: { id: adminUser.id, workspaceId: defaultWsId, role: 'admin', authType: 'jwt' },
      autoEnqueue: false
    });
    const planned = await runMissionCycle(rpMission.id, defaultWsId);
    expect(planned.mission.status).toBe('APPROVAL_PENDING');

    const replanned = await replanMission(
      rpMission.id,
      { id: adminUser.id, workspaceId: defaultWsId, role: 'admin', authType: 'jwt' },
      { instructions: 'Ask user before running', enqueue: false }
    );
    expect(replanned.mission.status).toBe('WAITING_FOR_INPUT');
    expect(replanned.mission.questions).toEqual(['Clarify budget cap before continuing replan?']);

    // C. In-flight AI cancellation via cancelAiRequest + prevents CANCELLED -> COMPLETED overwrite
    mswServer.use(
      http.post('https://api.openai.com/v1/chat/completions', async ({ request: req }) => {
        const body = await req.json();
        const combined = JSON.stringify(body.messages || []);
        if (combined.includes('AUTHORIZED TOOLS CATALOG')) {
          return HttpResponse.json({
            model: 'gpt-4o-mini',
            choices: [{
              message: {
                content: JSON.stringify({
                  needsInput: false,
                  summary: 'Slow AI synthesis step',
                  tasks: [
                    {
                      taskKey: 'slow_synth',
                      title: 'Slow AI synthesis',
                      taskType: 'ai_synthesis',
                      toolId: null,
                      toolInput: {},
                      dependencies: []
                    }
                  ]
                })
              }
            }],
            usage: { prompt_tokens: 100, completion_tokens: 40 }
          });
        }

        await new Promise((resolve) => setTimeout(resolve, 400));
        return HttpResponse.json({
          model: 'gpt-4o-mini',
          choices: [{ message: { content: JSON.stringify({ late: true }) } }],
          usage: { prompt_tokens: 50, completion_tokens: 10 }
        });
      })
    );

    const cancelTestMission = await createMission({
      objective: 'Test in-flight AI request cancellation safety',
      executionMode: 'AUTONOMOUS',
      actor: { id: adminUser.id, workspaceId: defaultWsId, role: 'admin', authType: 'jwt' },
      autoEnqueue: false
    });

    const cyclePromise = runMissionCycle(cancelTestMission.id, defaultWsId);
    // Poll until agent_run for ai_synthesis is RUNNING
    let runningRun = null;
    for (let i = 0; i < 40; i += 1) {
      runningRun = await queryOne(
        `SELECT id, ai_request_id FROM agent_runs WHERE mission_id = $1 AND node_name = 'ai_synthesis' AND status = 'RUNNING'`,
        [cancelTestMission.id]
      );
      if (runningRun) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(runningRun).toBeTruthy();
    expect(runningRun.ai_request_id).toBeTruthy();

    const cancelled = await cancelMission(cancelTestMission.id, {
      id: adminUser.id,
      workspaceId: defaultWsId,
      role: 'admin',
      authType: 'jwt'
    });
    expect(cancelled.mission.status).toBe('CANCELLED');

    const cycleDone = await cyclePromise;
    await new Promise((r) => setTimeout(r, 450)); // Ensure delayed response cannot overwrite CANCELLED state
    const afterDelay = await queryOne('SELECT status FROM missions WHERE id = $1', [cancelTestMission.id]);
    expect(afterDelay.status).toBe('CANCELLED');
    expect(cycleDone.mission.status).toBe('CANCELLED');
    const cancelledTask = cycleDone.tasks.find((t) => t.task_key === 'slow_synth');
    expect(cancelledTask.status).toBe('CANCELLED');
    const cancelledRun = await queryOne('SELECT status FROM agent_runs WHERE id = $1', [runningRun.id]);
    expect(cancelledRun.status).toBe('CANCELLED');

    // D. Stalled mission recovery cleans orphaned RUNNING agent_runs rows
    const orphanMissionId = crypto.randomUUID();
    const orphanRunId = crypto.randomUUID();
    await execute(
      `INSERT INTO missions (id, workspace_id, title, objective, status, execution_mode, created_by, created_by_role, updated_at)
       VALUES ($1,$2,'Orphan Run Mission','Check agent_runs recovery cleanup','PLANNING','AUTONOMOUS',$3,'admin',NOW() - INTERVAL '10 minutes')`,
      [orphanMissionId, defaultWsId, String(adminUser.id)]
    );
    await execute(
      `INSERT INTO agent_runs (id, mission_id, workspace_id, node_name, status)
       VALUES ($1,$2,$3,'planner','RUNNING')`,
      [orphanRunId, orphanMissionId, defaultWsId]
    );
    await recoverStalledMissions({ staleMinutes: 2, limit: 10, enqueue: false });
    const recoveredRun = await queryOne('SELECT status, completed_at FROM agent_runs WHERE id = $1', [orphanRunId]);
    expect(recoveredRun.status).toBe('FAILED');
    expect(recoveredRun.completed_at).toBeTruthy();
  });

  it('executes queued missions asynchronously via real pg-boss worker & moves permanently failing jobs to QUEUES.AGENT_MISSIONS_DLQ', async () => {
    mswServer.use(
      http.post('https://api.openai.com/v1/chat/completions', async ({ request: req }) => {
        const body = await req.json();
        const combined = JSON.stringify(body.messages || []);
        if (combined.includes('AUTHORIZED TOOLS CATALOG')) {
          return HttpResponse.json({
            model: 'gpt-4o-mini',
            choices: [{
              message: {
                content: JSON.stringify({
                  needsInput: false,
                  summary: 'Async worker read + report plan',
                  tasks: [
                    {
                      taskKey: 'async_read_channels',
                      title: 'Async list channels',
                      taskType: 'tool',
                      toolId: 'social.channels.list',
                      toolInput: {},
                      dependencies: []
                    },
                    {
                      taskKey: 'async_report',
                      title: 'Async summary report',
                      taskType: 'report',
                      toolId: null,
                      toolInput: {},
                      dependencies: ['async_read_channels']
                    }
                  ]
                })
              }
            }],
            usage: { prompt_tokens: 180, completion_tokens: 90 }
          });
        }
        return HttpResponse.json({
          model: 'gpt-4o-mini',
          choices: [{
            message: {
              content: JSON.stringify({
                title: 'Async Worker Report',
                executiveSummary: 'Completed via real pg-boss worker.',
                enquiriesIdentified: [],
                draftedResponses: [],
                recommendations: [],
                metrics: { verified: true }
              })
            }
          }],
          usage: { prompt_tokens: 120, completion_tokens: 60 }
        });
      })
    );

    // 1. Enqueue mission into QUEUES.AGENT_MISSIONS (autoEnqueue: true via API, NO executeSynchronously)
    const enqueueRes = await request(app)
      .post('/api/missions')
      .set('Authorization', `Bearer ${operatorToken}`)
      .send({
        objective: 'Run asynchronous channel audit via pg-boss queue worker',
        executionMode: 'DRY_RUN',
        executeSynchronously: false
      });
    expect(enqueueRes.status).toBe(201);
    const asyncMissionId = enqueueRes.body.mission.id;
    expect(enqueueRes.body.mission.status).toBe('SUBMITTED');

    // 2. Start real pg-boss worker + register handleMissionJob on QUEUES.AGENT_MISSIONS
    const workerBoss = await startBoss({ supervise: true, schedule: false });
    await registerQueueHandler(
      workerBoss,
      QUEUES.AGENT_MISSIONS,
      { batchSize: 1, pollingIntervalSeconds: 0.5 },
      handleMissionJob
    );

    // Wait for async worker pickup & completion
    let finishedMission = null;
    for (let i = 0; i < 40; i += 1) {
      const row = await queryOne('SELECT * FROM missions WHERE id = $1', [asyncMissionId]);
      if (row && ['COMPLETED', 'FAILED', 'NEEDS_ATTENTION'].includes(row.status)) {
        finishedMission = row;
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    expect(finishedMission).toBeTruthy();
    expect(finishedMission.status).toBe('COMPLETED');
    expect(finishedMission.final_report).toBeTruthy();

    const completedJobLog = await queryOne(
      `SELECT status, queue_name FROM job_execution_logs WHERE queue_name = $1 AND status = 'completed' ORDER BY started_at DESC LIMIT 1`,
      [QUEUES.AGENT_MISSIONS]
    );
    expect(completedJobLog).toBeTruthy();

    // 3. Hard-failure job on QUEUES.AGENT_MISSIONS -> moves to QUEUES.AGENT_MISSIONS_DLQ after retry exhaustion
    const failingJobId = await enqueueJob(
      QUEUES.AGENT_MISSIONS,
      { missionId: crypto.randomUUID(), workspaceId: defaultWsId, action: 'hard_fail_dlq_test' },
      { retryLimit: 1, retryDelay: 0, retryBackoff: false }
    );
    expect(failingJobId).toBeTruthy();

    let dlqRow = null;
    for (let i = 0; i < 45; i += 1) {
      dlqRow = await queryOne(
        `SELECT id, name, state, data FROM "${process.env.PGBOSS_SCHEMA}".job WHERE name = $1 ORDER BY created_on DESC LIMIT 1`,
        [QUEUES.AGENT_MISSIONS_DLQ]
      );
      if (dlqRow) break;
      await new Promise((r) => setTimeout(r, 200));
    }

    expect(dlqRow).toBeTruthy();
    expect(dlqRow.name).toBe(QUEUES.AGENT_MISSIONS_DLQ);

    await stopBoss();
  });

  it('recovers missing summary when AI returns valid tasks, retries malformed planner output once, and reports readable errors without fabricating tasks', async () => {
    // 1. Missing `summary` on "analyze my connected channels and tell me the report" -> recovered deterministically from real tasks
    let callsAttempt = 0;
    mswServer.use(
      http.post('https://api.openai.com/v1/chat/completions', async ({ request }) => {
        const payload = await request.json();
        const combined = JSON.stringify(payload.messages || []);
        callsAttempt += 1;

        if (combined.includes('AUTHORIZED TOOLS CATALOG')) {
          if (callsAttempt === 1) {
            return HttpResponse.json({
              model: 'gpt-4o-mini',
              choices: [{
                message: {
                  content: JSON.stringify({
                    // `summary` intentionally omitted by LLM
                    tasks: [
                      {
                        taskKey: 'inspect_channels',
                        title: 'Analyze connected social channels',
                        taskType: 'tool',
                        toolId: 'social.channels.list',
                        toolInput: { platform: 'all', limit: 20 },
                        dependencies: []
                      },
                      {
                        taskKey: 'compile_report',
                        title: 'Tell the report findings cleanly',
                        taskType: 'report',
                        toolId: null,
                        toolInput: {},
                        dependencies: ['inspect_channels']
                      }
                    ]
                  })
                }
              }],
              usage: { prompt_tokens: 90, completion_tokens: 45 }
            });
          }
        }

        return HttpResponse.json({
          model: 'gpt-4o-mini',
          choices: [{
            message: {
              content: JSON.stringify({
                title: 'Connected Channels Report',
                executiveSummary: 'Verified connected channels without fabricating metrics.',
                enquiriesIdentified: [],
                draftedResponses: [],
                recommendations: [],
                metrics: {}
              })
            }
          }],
          usage: { prompt_tokens: 70, completion_tokens: 30 }
        });
      })
    );

    const recoverRes = await request(app)
      .post('/api/missions')
      .set('Authorization', `Bearer ${operatorToken}`)
      .send({
        objective: 'analyze my connected channels and tell me the report',
        executionMode: 'DRY_RUN',
        executeSynchronously: true
      });
    expect(recoverRes.status).toBe(201);
    expect(recoverRes.body.mission.status).toBe('COMPLETED');
    expect(recoverRes.body.mission.plan_summary).toMatchObject({
      summary: expect.stringContaining('Execution plan (2 steps):'),
      taskCount: 2
    });
    const recoveredTasks = await query(
      'SELECT task_key, status FROM mission_tasks WHERE mission_id = $1 ORDER BY created_at ASC',
      [recoverRes.body.mission.id]
    );
    expect(recoveredTasks.map((t) => t.task_key)).toEqual(
      expect.arrayContaining(['inspect_channels', 'compile_report'])
    );
    expect(recoveredTasks).toHaveLength(2);

    const adminActor = { id: adminUser.id, workspaceId: defaultWsId, role: 'admin', authType: 'jwt' };

    // 2. Direct planMission controlled retry: attempt 1 returns truncated JSON, attempt 2 succeeds cleanly
    const seedMission = await createMission({
      objective: 'Test controlled repair retry for planner output',
      executionMode: 'DRY_RUN',
      actor: adminActor,
      autoEnqueue: false
    });

    let retryCount = 0;
    mswServer.use(
      http.post('https://api.openai.com/v1/chat/completions', async () => {
        retryCount += 1;
        if (retryCount === 1) {
          return HttpResponse.json({
            model: 'gpt-4o-mini',
            choices: [{ message: { content: '{"tasks":[{"taskKey":"bad"' } }],
            usage: { prompt_tokens: 50, completion_tokens: 10 }
          });
        }
        return HttpResponse.json({
          model: 'gpt-4o-mini',
          choices: [{
            message: {
              content: JSON.stringify({
                summary: 'Recovered plan after format repair retry',
                tasks: [
                  {
                    taskKey: 'audit_channels',
                    title: 'Read connected channels',
                    taskType: 'tool',
                    toolId: 'social.channels.list',
                    toolInput: { platform: 'all', limit: 20 },
                    dependencies: []
                  }
                ]
              })
            }
          }],
          usage: { prompt_tokens: 80, completion_tokens: 40 }
        });
      })
    );

    const plannedRetry = await planMission({ mission: seedMission, actor: adminActor });
    expect(retryCount).toBe(2);
    expect(plannedRetry.summary).toBe('Recovered plan after format repair retry');
    expect(plannedRetry.tasks).toHaveLength(1);

    // 3. Persistent malformed planner response fails cleanly with readable message (no raw Zod JSON, no fabricated tasks)
    // and replanMission also transitions cleanly from PLANNING -> FAILED instead of hanging
    mswServer.use(
      http.post('https://api.openai.com/v1/chat/completions', async () => {
        return HttpResponse.json({
          model: 'gpt-4o-mini',
          choices: [{ message: { content: '{}' } }],
          usage: { prompt_tokens: 40, completion_tokens: 5 }
        });
      })
    );

    const failMission = await createMission({
      objective: 'Test readable validation failure without fabricating tasks',
      executionMode: 'DRY_RUN',
      actor: adminActor,
      autoEnqueue: false
    });
    const failedOutcome = await runMissionCycle(failMission.id, defaultWsId);
    expect(failedOutcome.mission.status).toBe('FAILED');

    const failedRow = await queryOne('SELECT status, error_message FROM missions WHERE id = $1', [failMission.id]);
    expect(failedRow.status).toBe('FAILED');
    expect(failedRow.error_message).not.toMatch(/^\s*\[\s*\{.*"code"\s*:/);
    expect(failedRow.error_message).not.toMatch(/expected string, received undefined/i);
    expect(failedRow.error_message.toLowerCase()).toContain('summary');

    const fabricatedTasks = await query('SELECT id FROM mission_tasks WHERE mission_id = $1', [failMission.id]);
    expect(fabricatedTasks).toHaveLength(0);

    // Verify replanMission catches malformed planner response and records FAILED instead of staying stuck in PLANNING
    const replanTarget = await createMission({
      objective: 'Test replan resilience on malformed planner output',
      executionMode: 'DRY_RUN',
      actor: adminActor,
      autoEnqueue: false
    });
    await execute("UPDATE missions SET status = 'WAITING_FOR_INPUT' WHERE id = $1", [replanTarget.id]);
    const replanOutcome = await replanMission(replanTarget.id, adminActor, { instructions: 'Please analyze again', enqueue: false });
    expect(replanOutcome.mission.status).toBe('FAILED');
    expect(replanOutcome.mission.error_message.toLowerCase()).toContain('summary');

    const replanAfter = await queryOne('SELECT status, error_message FROM missions WHERE id = $1', [replanTarget.id]);
    expect(replanAfter.status).toBe('FAILED');
    expect(replanAfter.error_message).not.toMatch(/expected string, received undefined/i);
  });
});
