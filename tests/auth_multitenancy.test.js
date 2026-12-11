const request = require('supertest');
const { queryOne, closePool } = require('../server/config/postgres');
const { resetTestDatabase, createAppAndAdminSession } = require('./helpers/testHarness');

describe('Authentication, RBAC & Multi-Tenant Workspace Isolation', () => {
  let app;
  let adminToken;
  let defaultWsId;
  let workspaceBId;
  let channelInWsA;
  let postInWsA;
  let leadInWsA;

  beforeAll(async () => {
    await resetTestDatabase();
    const boot = await createAppAndAdminSession();
    app = boot.app;
    adminToken = boot.token;
    defaultWsId = boot.workspaceId;
  });

  afterAll(async () => {
    await closePool();
  });

  it('rejects unauthenticated requests when AUTH_REQUIRED=true and issues valid session & API keys', async () => {
    const unauthRes = await request(app).get('/api/channels');
    expect(unauthRes.status).toBe(401);

    const sessionRes = await request(app)
      .get('/api/auth/session')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(sessionRes.status).toBe(200);
    expect(sessionRes.body.authenticated).toBe(true);
    expect(sessionRes.body.user.workspaceId).toBe(defaultWsId);

    const apiKeyCreate = await request(app)
      .post('/api/auth/api-keys')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'CI Automation Key', role: 'operator' });
    expect([200, 201]).toContain(apiKeyCreate.status);
    const rawKey = apiKeyCreate.body.apiKey.rawKey;
    expect(rawKey).toMatch(/^smk_/);

    const viaKeyRes = await request(app)
      .get('/api/channels')
      .set('X-API-Key', rawKey);
    expect(viaKeyRes.status).toBe(200);

    // Revoke API key and verify access immediately revoked
    const revokeRes = await request(app)
      .delete(`/api/auth/api-keys/${apiKeyCreate.body.apiKey.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(revokeRes.status).toBe(200);

    const deniedAfterRevoke = await request(app)
      .get('/api/channels')
      .set('X-API-Key', rawKey);
    expect(deniedAfterRevoke.status).toBe(401);
  });

  it('enforces RBAC roles so viewer cannot mutate settings or create users', async () => {
    const viewerCreate = await request(app)
      .post('/api/auth/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'viewer1', password: 'ViewerPassword123!', displayName: 'Viewer One', role: 'viewer' });
    expect([200, 201]).toContain(viewerCreate.status);

    const viewerLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: 'viewer1', password: 'ViewerPassword123!' });
    expect(viewerLogin.status).toBe(200);
    const viewerToken = viewerLogin.body.token;

    const viewerRead = await request(app)
      .get('/api/posts')
      .set('Authorization', `Bearer ${viewerToken}`);
    expect(viewerRead.status).toBe(200);

    const viewerCreateUser = await request(app)
      .post('/api/auth/users')
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({ username: 'illegal', password: 'Password123!', role: 'admin' });
    expect(viewerCreateUser.status).toBe(403);
  });

  it('isolates data completely across workspaces (channels, posts, settings, calling leads, CRM)', async () => {
    // 1. Seed Workspace A records
    const wsAChannelId = `ch_ws_a_${Date.now()}`;
    await request(app)
      .post('/api/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ AI_MODEL: 'ws-a-custom-model' });

    const { execute } = require('../server/config/postgres');
    const { encryptChannelToken } = require('../server/db');
    await execute(
      `INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, access_token, username, status)
       VALUES ($1, $2, 'telegram', '-100111', 'WS-A Telegram', $3, 'ws_a_tg', 'active')`,
      [wsAChannelId, defaultWsId, encryptChannelToken('mock_ws_a_tg_token')]
    );
    channelInWsA = wsAChannelId;

    const postRes = await request(app)
      .post('/api/posts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        channel_id: wsAChannelId,
        platform: 'telegram',
        title: 'WS-A Draft Post',
        content: 'Private Workspace A content',
        is_draft: true
      });
    expect(postRes.status).toBe(200);
    postInWsA = postRes.body.postId || postRes.body.post?.id;
    expect(postInWsA).toBeTruthy();

    const leadRes = await request(app)
      .post('/api/calling/leads')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'WS-A Prospect', phone_number: '+919876500001', interest: 'Guitar' });
    expect(leadRes.status).toBe(200);
    leadInWsA = leadRes.body.lead.id;

    // 2. Create Workspace B & switch session into Workspace B
    const createWsB = await request(app)
      .post('/api/auth/workspaces')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Tenant Workspace B', slug: 'tenant-ws-b' });
    expect([200, 201]).toContain(createWsB.status);
    workspaceBId = createWsB.body.workspace.id;

    const switchRes = await request(app)
      .post(`/api/auth/workspaces/${workspaceBId}/switch`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(switchRes.status).toBe(200);
    const wsBToken = switchRes.body.token || adminToken;

    // 3. Verify Workspace B CANNOT read/modify Workspace A entities
    const listChannelsB = await request(app)
      .get('/api/channels')
      .set('Authorization', `Bearer ${wsBToken}`);
    expect(listChannelsB.status).toBe(200);
    expect((listChannelsB.body.channels || []).some((c) => c.id === channelInWsA)).toBe(false);

    const listPostsB = await request(app)
      .get('/api/posts')
      .set('Authorization', `Bearer ${wsBToken}`);
    expect(listPostsB.status).toBe(200);
    expect((listPostsB.body.posts || []).some((p) => p.id === postInWsA)).toBe(false);

    const deletePostAFromB = await request(app)
      .delete(`/api/posts/${postInWsA}`)
      .set('Authorization', `Bearer ${wsBToken}`);
    expect([403, 404]).toContain(deletePostAFromB.status);

    const readLeadAFromB = await request(app)
      .get(`/api/calling/leads/${leadInWsA}`)
      .set('Authorization', `Bearer ${wsBToken}`);
    expect(readLeadAFromB.status).toBe(404);

    const settingsB = await request(app)
      .get('/api/settings')
      .set('Authorization', `Bearer ${wsBToken}`);
    expect(settingsB.status).toBe(200);
    expect(settingsB.body.settings?.AI_MODEL).not.toBe('ws-a-custom-model');

    const rowInDb = await queryOne('SELECT workspace_id FROM calling_leads WHERE id = $1', [leadInWsA]);
    expect(rowInDb.workspace_id).toBe(defaultWsId);
  });
});
