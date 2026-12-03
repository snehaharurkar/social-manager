const request = require('supertest');
const { queryOne, closePool } = require('../server/config/postgres');
const { stopBoss } = require('../server/jobs/boss');
const { resetTestDatabase, createAppAndAdminSession } = require('./helpers/testHarness');

describe('End-to-End Platform Regression Suite (PostgreSQL)', () => {
  let app;
  let adminToken;
  let workspaceId;

  beforeAll(async () => {
    await resetTestDatabase();
    const boot = await createAppAndAdminSession();
    app = boot.app;
    adminToken = boot.token;
    workspaceId = boot.workspaceId;
  });

  afterAll(async () => {
    try { await stopBoss(); } catch {}
    await closePool();
  });

  it('exposes /api/health and /api/settings/infra-health with masked secrets', async () => {
    await request(app)
      .post('/api/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ OPENAI_API_KEY: 'sk-super-secret-value-9999', VAPI_API_KEY: 'vapi-secret-key-8888' });

    const settingsRes = await request(app)
      .get('/api/settings')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(settingsRes.status).toBe(200);
    expect(settingsRes.body.settings.OPENAI_API_KEY).not.toBe('sk-super-secret-value-9999');
    expect(settingsRes.body.settings.OPENAI_API_KEY.length).toBeGreaterThan(0);

    const healthRes = await request(app).get('/api/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.status).toBe('ok');
    expect(healthRes.body.database.ok).toBe(true);

    const infraRes = await request(app)
      .get('/api/settings/infra-health')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(infraRes.status).toBe(200);
    expect(infraRes.body.database.ok).toBe(true);
    expect(infraRes.body.storage.ok).toBe(true);
  });

  it('supports Multi-Account WhatsApp + Email CRM + Calling DNC + Unified CRM + Analytics + Posts', async () => {
    // 1. WhatsApp Account creation + listing (secrets masked)
    const waAcc = await request(app)
      .post('/api/whatsapp/accounts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        account_name: 'Primary Test WhatsApp',
        phone_number: '+919876500099',
        phone_number_id: 'pn_reg_001',
        access_token: 'EAAGmock_wa_token_123456',
        app_secret: 'meta_secret_abc'
      });
    expect(waAcc.status).toBe(200);
    expect(waAcc.body.account.id).toBeTruthy();

    // 2. Email contact creation & list membership
    const emContact = await request(app)
      .post('/api/email/contacts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ email: 'regression.lead@example.com', name: 'Regression Lead', tags: ['guitar', 'vip'] });
    expect(emContact.status).toBe(200);
    expect(emContact.body.contact.email).toBe('regression.lead@example.com');

    // 3. Multi-platform draft post linked to workspace channel
    const { execute } = require('../server/config/postgres');
    const { encryptChannelToken } = require('../server/db');
    const tgChannelId = `ch_reg_tg_${Date.now()}`;
    await execute(
      `INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, access_token, username, status)
       VALUES ($1, $2, 'telegram', '-100999888', 'Regression TG Bot', $3, 'reg_tg_bot', 'active')`,
      [tgChannelId, workspaceId, encryptChannelToken('mock_reg_tg_token')]
    );

    const postRes = await request(app)
      .post('/api/posts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        channel_id: tgChannelId,
        platform: 'telegram',
        title: 'Regression Multi-Platform Post',
        content: 'Shared base caption',
        hashtags: '#music,#regression',
        is_draft: true
      });
    expect(postRes.status).toBe(200);
    expect(postRes.body.postId).toBeTruthy();

    // 4. Calling lead + DNC suppression persistence
    const callLead = await request(app)
      .post('/api/calling/leads')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Calling Regression', phone_number: '9876543210', interest: 'Vocal Classes' });
    expect(callLead.status).toBe(200);
    expect(callLead.body.lead.phone_number).toBe('+919876543210');

    const dncRes = await request(app)
      .post(`/api/calling/leads/${callLead.body.lead.id}/dnc`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Regression test opt-out' });
    expect(dncRes.status).toBe(200);

    const dncCheck = await queryOne(
      'SELECT call_status, do_not_contact FROM calling_leads WHERE id = $1 AND workspace_id = $2',
      [callLead.body.lead.id, workspaceId]
    );
    expect(dncCheck.call_status).toBe('dnc');
    expect(dncCheck.do_not_contact).toBe(1);

    // 5. CRM unified leads & Analytics endpoints
    const crmRes = await request(app)
      .get('/api/crm/leads')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(crmRes.status).toBe(200);
    expect(Array.isArray(crmRes.body.leads)).toBe(true);

    const analyticsRes = await request(app)
      .get('/api/analytics/overview')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(analyticsRes.status).toBe(200);
  });
});
