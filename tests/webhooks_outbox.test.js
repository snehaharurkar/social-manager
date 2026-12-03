const crypto = require('node:crypto');
const request = require('supertest');
const { mswServer, http, HttpResponse } = require('./helpers/mswServer');
const { queryOne, execute, closePool } = require('../server/config/postgres');
const { stopBoss } = require('../server/jobs/boss');
const { processOutboxEventById, sweepPendingOutboxEvents } = require('../server/jobs/outboxDispatcher');
const { resetTestDatabase, createAppAndAdminSession } = require('./helpers/testHarness');
const OmniDimensionProvider = require('../server/services/calling/omniDimensionProvider');

describe('Webhook Signature Verification, Replay Protection & Outbox Processing', () => {
  let app;
  let adminToken;
  let workspaceId;

  const metaAppSecret = 'test_meta_app_secret_12345';
  const tgSecret = 'test_telegram_webhook_secret_12345';
  const vapiSecret = 'test_vapi_webhook_secret_12345';
  const emailSecret = 'test_email_webhook_secret_12345';

  beforeAll(async () => {
    await resetTestDatabase();
    const boot = await createAppAndAdminSession();
    app = boot.app;
    adminToken = boot.token;
    workspaceId = boot.workspaceId;

    await request(app)
      .post('/api/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        OPENAI_API_KEY: 'sk-test-webhook-ai-key',
        WHATSAPP_APP_SECRET: metaAppSecret,
        META_APP_SECRET: metaAppSecret,
        TELEGRAM_WEBHOOK_SECRET: tgSecret,
        VAPI_WEBHOOK_SECRET: vapiSecret,
        WEBHOOK_SECRET: emailSecret
      });

    await request(app)
      .post('/api/whatsapp/accounts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        account_name: 'Webhook Test WA',
        phone_number: '+15550102000',
        phone_number_id: 'pn_test_123',
        access_token: 'EAAG_mock_wa_token',
        app_secret: metaAppSecret,
        is_default: true
      });
  });

  afterAll(async () => {
    try { await stopBoss(); } catch {}
    await closePool();
  });

  it('rejects unsigned or invalid HMAC Meta WhatsApp webhooks with 401 and accepts signed webhooks via outbox', async () => {
    const waPayload = {
      object: 'whatsapp_business_account',
      entry: [{
        id: 'waba_test_1',
        changes: [{
          value: {
            metadata: { phone_number_id: 'pn_test_123' },
            contacts: [{ profile: { name: 'Webhook Alice' }, wa_id: '919800112233' }],
            messages: [{
              id: 'wamid.test_unique_101',
              from: '919800112233',
              type: 'text',
              text: { body: 'Hi, tell me about course pricing!' }
            }]
          }
        }]
      }]
    };

    const unsignedRes = await request(app)
      .post('/api/whatsapp/webhook')
      .send(waPayload);
    expect(unsignedRes.status).toBe(401);

    const raw = JSON.stringify(waPayload);
    const badSig = await request(app)
      .post('/api/whatsapp/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', 'sha256=deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef')
      .send(raw);
    expect(badSig.status).toBe(401);

    const validSig = 'sha256=' + crypto.createHmac('sha256', metaAppSecret).update(raw).digest('hex');
    const okRes = await request(app)
      .post('/api/whatsapp/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', validSig)
      .send(raw);
    expect(okRes.status).toBe(200);

    // Replay with exact same signature & message ID should return duplicate/idempotent without creating a second outbox row
    const replayRes = await request(app)
      .post('/api/whatsapp/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', validSig)
      .send(raw);
    expect(replayRes.status).toBe(200);

    const outboxRow = await queryOne(
      `SELECT id, status, provider, event_key FROM webhook_outbox_events WHERE provider = 'whatsapp' AND event_key = 'wa_msg_wamid.test_unique_101'`
    );
    expect(outboxRow).toBeTruthy();

    // Dispatch asynchronously via worker outbox processor and verify completion
    const processed = await processOutboxEventById(outboxRow.id);
    expect(processed.completed).toBe(true);

    const completedRow = await queryOne('SELECT status, processed_at FROM webhook_outbox_events WHERE id = $1', [outboxRow.id]);
    expect(completedRow.status).toBe('completed');
    expect(completedRow.processed_at).toBeTruthy();
  });

  it('verifies Telegram, Calling (Vapi), and Email webhooks and persists outbox events cleanly', async () => {
    // 1. Telegram strict verification
    const tgBad = await request(app)
      .post('/api/telegram/webhook')
      .send({ update_id: 9001, message: { text: '/start' } });
    expect(tgBad.status).toBe(401);

    const tgOk = await request(app)
      .post('/api/telegram/webhook')
      .set('X-Telegram-Bot-Api-Secret-Token', tgSecret)
      .send({ update_id: 9002, message: { chat: { id: 555666, type: 'private' }, from: { id: 555666, first_name: 'Sam' }, text: 'Hello bot' } });
    expect(tgOk.status).toBe(200);
    expect(tgOk.body.queued).toBe(true);

    // 2. Calling Vapi strict verification
    const callBad = await request(app)
      .post('/api/calling/webhook/vapi')
      .send({ message: { type: 'status-update', call: { id: 'call_sec_1' } } });
    expect(callBad.status).toBe(401);

    const callOk = await request(app)
      .post('/api/calling/webhook/vapi')
      .set('X-Vapi-Secret', vapiSecret)
      .send({ message: { type: 'status-update', call: { id: 'call_sec_1', status: 'ended' }, timestamp: '17000001' } });
    expect(callOk.status).toBe(200);
    expect(callOk.body.queued).toBe(true);

    // 3. Email webhook strict verification + outbox sweep recovery
    const emBad = await request(app)
      .post(`/api/email/webhooks/custom?workspaceId=${workspaceId}`)
      .send({ event_id: 'em_ev_1', eventType: 'reply_received' });
    expect(emBad.status).toBe(401);

    const emOk = await request(app)
      .post(`/api/email/webhooks/custom?workspaceId=${workspaceId}`)
      .set('X-Webhook-Secret', emailSecret)
      .send({ event_id: 'em_ev_2', eventType: 'reply_received', email: 'lead@example.com' });
    expect(emOk.status).toBe(200);
    expect(emOk.body.queued).toBe(true);
    expect(emOk.body.outboxId).toBeTruthy();

    // Mark email outbox back to pending -> verify sweepPendingOutboxEvents recovers and processes it cleanly
    await execute(`UPDATE webhook_outbox_events SET status = 'pending', received_at = NOW() - INTERVAL '10 seconds' WHERE id = $1`, [emOk.body.outboxId]);
    const swept = await sweepPendingOutboxEvents({ limit: 10, enqueue: false });
    expect(swept.swept).toBeGreaterThanOrEqual(1);

    const finalEmailOutbox = await queryOne('SELECT status FROM webhook_outbox_events WHERE id = $1', [emOk.body.outboxId]);
    expect(finalEmailOutbox.status).toBe('completed');
  });

  it('prevents cross-tenant email & whatsapp webhook spoofing and enforces safeFetch in OmniDimensionProvider.endCall', async () => {
    const wsBRes = await request(app)
      .post('/api/auth/workspaces')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Webhook Tenant B', slug: `wh-tenant-b-${Date.now()}` });
    const wsBId = wsBRes.body.workspace.id;
    const swB = await request(app)
      .post(`/api/auth/workspaces/${wsBId}/switch`)
      .set('Authorization', `Bearer ${adminToken}`);
    const wsBToken = swB.body.token;

    const tenantBEmailSecret = 'tenant_b_email_secret_987654';
    const tenantBMetaSecret = 'tenant_b_meta_secret_987654';
    await request(app)
      .post('/api/settings')
      .set('Authorization', `Bearer ${wsBToken}`)
      .send({
        WEBHOOK_SECRET: tenantBEmailSecret,
        META_APP_SECRET: tenantBMetaSecret
      });

    const emAccBId = `em_acc_b_${Date.now()}`;
    await execute(
      `INSERT INTO email_accounts (id, workspace_id, provider, email_address, status)
       VALUES ($1, $2, 'smtp', 'sales@tenantb.example.com', 'active')`,
      [emAccBId, wsBId]
    );

    const waAccB = await request(app)
      .post('/api/whatsapp/accounts')
      .set('Authorization', `Bearer ${wsBToken}`)
      .send({
        account_name: 'Tenant B WA',
        phone_number: '+15550998877',
        phone_number_id: 'pn_tenant_b_999',
        access_token: 'EAAG_tenant_b_mock',
        app_secret: tenantBMetaSecret,
        is_default: true
      });
    expect([200, 201]).toContain(waAccB.status);

    // 1. Owned email account belonging to Tenant B MUST reject Default Workspace's secret even with ?workspaceId=default
    const spoofEmail = await request(app)
      .post(`/api/email/webhooks/custom?workspaceId=${workspaceId}`)
      .set('X-Webhook-Secret', emailSecret)
      .send({ event_id: 'em_spoof_1', accountId: emAccBId, eventType: 'reply_received' });
    expect(spoofEmail.status).toBe(401);

    // 2. Owned email account belonging to Tenant B accepts Tenant B's secret and writes strictly to Tenant B
    const legitEmailB = await request(app)
      .post('/api/email/webhooks/custom')
      .set('X-Webhook-Secret', tenantBEmailSecret)
      .send({ event_id: 'em_legit_b_1', accountId: emAccBId, eventType: 'reply_received' });
    expect(legitEmailB.status).toBe(200);
    const outboxB = await queryOne('SELECT workspace_id FROM webhook_outbox_events WHERE id = $1', [legitEmailB.body.outboxId]);
    expect(outboxB.workspace_id).toBe(wsBId);

    // 3. WhatsApp webhook for Tenant B phone_number_id signed with Default Workspace Meta secret MUST fail 401
    const waPayloadB = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{
        id: 'waba_b',
        changes: [{
          value: {
            metadata: { phone_number_id: 'pn_tenant_b_999' },
            statuses: [{ id: 'wamid.tenantb.1', status: 'delivered' }]
          }
        }]
      }]
    });
    const wrongWaSig = 'sha256=' + crypto.createHmac('sha256', metaAppSecret).update(waPayloadB).digest('hex');
    const waSpoofRes = await request(app)
      .post(`/api/whatsapp/webhook?workspaceId=${wsBId}`)
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', wrongWaSig)
      .send(waPayloadB);
    expect(waSpoofRes.status).toBe(401);

    // 4. WhatsApp unknown-account payload with ?workspaceId=TenantB signed by Default Workspace NEVER lands in Tenant B
    const waUnknownPayload = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{
        id: 'waba_unregistered',
        changes: [{
          value: {
            metadata: { phone_number_id: 'pn_unregistered_111' },
            statuses: [{ id: 'wamid.unreg.1', status: 'sent' }]
          }
        }]
      }]
    });
    const defaultSig = 'sha256=' + crypto.createHmac('sha256', metaAppSecret).update(waUnknownPayload).digest('hex');
    const waDefaultRes = await request(app)
      .post(`/api/whatsapp/webhook?workspaceId=${wsBId}`)
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', defaultSig)
      .send(waUnknownPayload);
    expect(waDefaultRes.status).toBe(200);
    const savedUnreg = await queryOne(
      `SELECT workspace_id FROM webhook_outbox_events WHERE provider = 'whatsapp' AND event_key = 'wa_st_wamid.unreg.1_sent'`
    );
    expect(savedUnreg).toBeTruthy();
    expect(savedUnreg.workspace_id).toBe(workspaceId);

    // 5. OmniDimensionProvider.endCall blocks metadata SSRF targets via safeFetch
    await execute(
      `INSERT INTO settings (workspace_id, key, value) VALUES
       ($1, 'OMNIDIMENSION_API_KEY', 'omni_test_key'),
       ($1, 'OMNIDIMENSION_BASE_URL', 'http://169.254.169.254/latest')
       ON CONFLICT (workspace_id, key) DO UPDATE SET value = EXCLUDED.value`,
      [workspaceId]
    );
    const omni = new OmniDimensionProvider();
    omni.workspaceId = workspaceId;
    const ended = await omni.endCall('call_ssrf_1');
    expect(ended).toBe(false);
  });
});
