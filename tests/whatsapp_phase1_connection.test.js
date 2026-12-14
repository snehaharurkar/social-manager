const request = require('supertest');
const { queryOne, closePool } = require('../server/config/postgres');
const { resetTestDatabase, createAppAndAdminSession } = require('./helpers/testHarness');
const { mswServer, http, HttpResponse } = require('./helpers/mswServer');

describe('Phase 1: WhatsApp Business Cloud API Settings, Connection & Multi-Tenant Isolation', () => {
  let app;
  let adminToken;
  let defaultWsId;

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

  it('rejects unofficial WhatsApp Web QR connections with 410 / policy error', async () => {
    const saveQrRes = await request(app)
      .post('/api/whatsapp/accounts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        account_name: 'Forbidden QR Attempt',
        connection_type: 'baileys_qr',
        phone_number_id: '999999'
      });
    expect(saveQrRes.status).toBe(400);
    expect(saveQrRes.body.error).toMatch(/Official Meta Business Cloud API/i);

    const legacyConnect = await request(app)
      .post('/api/whatsapp/accounts/wa_dummy/web/connect')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(legacyConnect.status).toBe(410);
    expect(legacyConnect.body.error).toMatch(/disabled/i);
  });

  it('saves multiple WhatsApp Business numbers with encrypted & masked secrets and verifies via Meta Graph API', async () => {
    // Missing Phone Number ID must fail cleanly
    const missingPhoneId = await request(app)
      .post('/api/whatsapp/accounts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        account_name: 'Missing ID Desk',
        connection_type: 'cloud_api'
      });
    expect(missingPhoneId.status).toBe(400);
    expect(missingPhoneId.body.error).toMatch(/Phone Number ID/i);

    const rawSecret1 = 'app_secret_primary_987654';
    const rawToken1 = 'EAAG_primary_permanent_token_abcdef';
    const rawVerify1 = 'wa_verify_primary_111';

    const savePrimary = await request(app)
      .post('/api/whatsapp/accounts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        account_name: 'Admissions Desk',
        business_name: 'Apex EdTech Academy',
        phone_number: '+919876543210',
        meta_app_id: '123456789012345',
        app_secret: rawSecret1,
        waba_id: 'waba_apex_001',
        phone_number_id: '100200300400',
        access_token: rawToken1,
        verify_token: rawVerify1,
        is_default: true
      });
    expect(savePrimary.status).toBe(200);
    expect(savePrimary.body.success).toBe(true);

    const primaryAcct = savePrimary.body.account;
    expect(primaryAcct.connection_type).toBe('cloud_api');
    expect(primaryAcct.meta_app_id).toBe('123456789012345');
    expect(primaryAcct.waba_id).toBe('waba_apex_001');
    expect(primaryAcct.phone_number_id).toBe('100200300400');
    expect(primaryAcct.hasAccessToken).toBe(true);
    expect(primaryAcct.hasAppSecret).toBe(true);
    expect(primaryAcct.maskedAccessToken).toContain('••••');
    expect(primaryAcct.maskedAppSecret).toContain('••••');

    // Never expose raw secrets in API responses
    const serialized = JSON.stringify(savePrimary.body);
    expect(serialized).not.toContain(rawSecret1);
    expect(serialized).not.toContain(rawToken1);

    // Ensure PostgreSQL stored encrypted ciphertexts rather than plaintext
    const dbRow = await queryOne(
      'SELECT access_token_enc, app_secret_enc FROM whatsapp_accounts WHERE id = $1',
      [primaryAcct.id]
    );
    expect(dbRow.access_token_enc).toBeTruthy();
    expect(dbRow.access_token_enc).not.toBe(rawToken1);
    expect(dbRow.app_secret_enc).toBeTruthy();
    expect(dbRow.app_secret_enc).not.toBe(rawSecret1);

    // Add a second WhatsApp Business number under same workspace
    const saveSecondary = await request(app)
      .post('/api/whatsapp/accounts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        account_name: 'Student Support Desk',
        business_name: 'Apex Student Care',
        phone_number: '+919988776655',
        meta_app_id: '123456789012345',
        app_secret: 'app_secret_support_222',
        waba_id: 'waba_apex_002',
        phone_number_id: '500600700800',
        access_token: 'EAAG_support_token_xyz',
        verify_token: 'wa_verify_support_222',
        is_default: false
      });
    expect(saveSecondary.status).toBe(200);

    const listRes = await request(app)
      .get('/api/whatsapp/accounts')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.accounts).toHaveLength(2);
    expect(Array.isArray(listRes.body.requiredPermissions)).toBe(true);
    expect(listRes.body.requiredPermissions).toContain('whatsapp_business_messaging');

    // Mock Meta Graph API responses for Test & Webhook verification
    mswServer.use(
      http.get('https://graph.facebook.com/v20.0/100200300400', () =>
        HttpResponse.json({
          id: '100200300400',
          display_phone_number: '+91 98765 43210',
          verified_name: 'Apex EdTech Academy',
          quality_rating: 'GREEN',
          code_verification_status: 'VERIFIED',
          name_status: 'APPROVED'
        })
      ),
      http.get('https://graph.facebook.com/v20.0/100200300400/whatsapp_business_profile', () =>
        HttpResponse.json({
          data: [{ about: 'Coaching & EdTech Admissions', vertical: 'EDU' }]
        })
      ),
      http.get('https://graph.facebook.com/v20.0/waba_apex_001', () =>
        HttpResponse.json({
          id: 'waba_apex_001',
          name: 'Apex Main WABA',
          currency: 'INR',
          timezone_id: 'Asia/Kolkata'
        })
      ),
      http.get('https://graph.facebook.com/v20.0/waba_apex_001/subscribed_apps', () =>
        HttpResponse.json({ data: [{ whatsapp_business_api_data: { id: '123456789012345' } }] })
      ),
      http.get('https://graph.facebook.com/v20.0/debug_token', () =>
        HttpResponse.json({
          data: {
            is_valid: true,
            scopes: ['whatsapp_business_messaging', 'whatsapp_business_management', 'business_management'],
            expires_at: 0
          }
        })
      )
    );

    const testRes = await request(app)
      .post(`/api/whatsapp/accounts/${primaryAcct.id}/test`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(testRes.status).toBe(200);
    expect(testRes.body.success).toBe(true);
    expect(testRes.body.account.status).toBe('active');
    expect(testRes.body.account.token_status).toBe('valid');
    expect(testRes.body.account.webhook_subscribed).toBe(true);
    expect(testRes.body.account.connection_health.qualityRating).toBe('GREEN');

    // Settings integration probe should also succeed against persisted account
    const settingsTest = await request(app)
      .post('/api/settings/test-integration')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ integration: 'whatsapp' });
    expect(settingsTest.status).toBe(200);
    expect(settingsTest.body.success).toBe(true);

    // Webhook verification (GET Meta hub challenge + POST account verify-webhook)
    const hubChallenge = await request(app)
      .get('/api/whatsapp/webhook')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': rawVerify1, 'hub.challenge': 'chal_999' });
    expect(hubChallenge.status).toBe(200);
    expect(hubChallenge.text).toBe('chal_999');

    const badHub = await request(app)
      .get('/api/whatsapp/webhook')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong_token', 'hub.challenge': 'chal_999' });
    expect(badHub.status).toBe(403);

    const verifyWebhookRes = await request(app)
      .post(`/api/whatsapp/accounts/${primaryAcct.id}/verify-webhook`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ subscribeOnMeta: false });
    expect(verifyWebhookRes.status).toBe(200);
    expect(verifyWebhookRes.body.success).toBe(true);
    expect(verifyWebhookRes.body.webhook_status).toBe('verified');

    // Reconnect with updated token without losing WABA / Phone ID
    const newToken = 'EAAG_rotated_token_999';
    const reconnectRes = await request(app)
      .post(`/api/whatsapp/accounts/${primaryAcct.id}/reconnect`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ access_token: newToken });
    expect(reconnectRes.status).toBe(200);
    expect(reconnectRes.body.success).toBe(true);
    expect(reconnectRes.body.account.status).toBe('active');
    expect(JSON.stringify(reconnectRes.body)).not.toContain(newToken);
  });

  it('handles invalid Meta credentials safely and enforces workspace isolation without touching Gmail/YouTube', async () => {
    // Save YouTube and Gmail config to prove WhatsApp disconnect leaves them intact
    await request(app)
      .post('/api/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        GOOGLE_CLIENT_ID: 'yt-keep-intact.apps.googleusercontent.com',
        GOOGLE_CLIENT_SECRET: 'yt-secret-keep'
      });

    await request(app)
      .post('/api/email/gmail/config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        clientId: 'gmail-keep-intact.apps.googleusercontent.com',
        clientSecret: 'gmail-secret-keep'
      });

    const accountsRes = await request(app)
      .get('/api/whatsapp/accounts')
      .set('Authorization', `Bearer ${adminToken}`);
    const supportAcct = accountsRes.body.accounts.find((a) => a.account_name === 'Student Support Desk');
    expect(supportAcct).toBeTruthy();

    // Simulate expired/invalid token response from Meta Graph API
    mswServer.use(
      http.get('https://graph.facebook.com/v20.0/500600700800', () =>
        HttpResponse.json(
          { error: { message: 'Error validating access token: Session has expired', code: 190 } },
          { status: 401 }
        )
      )
    );

    const invalidTest = await request(app)
      .post(`/api/whatsapp/accounts/${supportAcct.id}/test`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(invalidTest.status).toBe(400);
    expect(invalidTest.body.error).toMatch(/expired/i);

    const refreshedSupport = await queryOne(
      'SELECT status, token_status FROM whatsapp_accounts WHERE id = $1',
      [supportAcct.id]
    );
    expect(refreshedSupport.status).toBe('needs_reauth');
    expect(refreshedSupport.token_status).toBe('expired');

    // Create Workspace B and switch into it
    const wsBCreate = await request(app)
      .post('/api/auth/workspaces')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Isolated Tenant B', slug: `isolated-b-${Date.now()}` });
    expect([200, 201]).toContain(wsBCreate.status);
    const wsBId = wsBCreate.body.workspace.id;

    const switchB = await request(app)
      .post(`/api/auth/workspaces/${wsBId}/switch`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(switchB.status).toBe(200);
    const wsBToken = switchB.body.token || adminToken;

    // Workspace B must see 0 WhatsApp accounts from Workspace A
    const wsBList = await request(app)
      .get('/api/whatsapp/accounts')
      .set('Authorization', `Bearer ${wsBToken}`);
    expect(wsBList.status).toBe(200);
    expect(wsBList.body.accounts).toHaveLength(0);

    // Workspace B cannot test, reconnect, or delete Workspace A account
    const crossTest = await request(app)
      .post(`/api/whatsapp/accounts/${supportAcct.id}/test`)
      .set('Authorization', `Bearer ${wsBToken}`);
    expect(crossTest.status).toBe(400);

    const crossDelete = await request(app)
      .delete(`/api/whatsapp/accounts/${supportAcct.id}`)
      .set('Authorization', `Bearer ${wsBToken}`);
    expect(crossDelete.status).toBe(400);

    // Switch back to Workspace A, disconnect supportAcct, verify Admissions Desk, YouTube & Gmail are untouched
    const switchA = await request(app)
      .post(`/api/auth/workspaces/${defaultWsId}/switch`)
      .set('Authorization', `Bearer ${wsBToken}`);
    expect(switchA.status).toBe(200);
    const wsAToken = switchA.body.token || adminToken;

    const delSupport = await request(app)
      .delete(`/api/whatsapp/accounts/${supportAcct.id}`)
      .set('Authorization', `Bearer ${wsAToken}`);
    expect(delSupport.status).toBe(200);

    const remainingWa = await request(app)
      .get('/api/whatsapp/accounts')
      .set('Authorization', `Bearer ${wsAToken}`);
    expect(remainingWa.body.accounts).toHaveLength(1);
    expect(remainingWa.body.accounts[0].account_name).toBe('Admissions Desk');

    const ytSettings = await request(app)
      .get('/api/settings')
      .set('Authorization', `Bearer ${wsAToken}`);
    expect(ytSettings.body.settings.GOOGLE_CLIENT_ID).toBe('yt-keep-intact.apps.googleusercontent.com');

    const gmailCfg = await request(app)
      .get('/api/email/gmail/config')
      .set('Authorization', `Bearer ${wsAToken}`);
    expect(gmailCfg.body.config.clientId).toBe('gmail-keep-intact.apps.googleusercontent.com');
  });
});
