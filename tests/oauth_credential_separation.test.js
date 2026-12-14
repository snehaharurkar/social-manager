const request = require('supertest');
const { closePool } = require('../server/config/postgres');
const { resetTestDatabase, createAppAndAdminSession } = require('./helpers/testHarness');
const { mswServer, http, HttpResponse } = require('./helpers/mswServer');

describe('Strict Separation of Gmail API and YouTube Data API OAuth Credentials', () => {
  let app;
  let adminToken;

  beforeAll(async () => {
    await resetTestDatabase();
    const boot = await createAppAndAdminSession();
    app = boot.app;
    adminToken = boot.token;
  });

  afterAll(async () => {
    await closePool();
  });

  it('stores and uses Gmail credentials independently without populating or affecting YouTube', async () => {
    // 1. Save dedicated Gmail OAuth credentials
    const saveGmail = await request(app)
      .post('/api/email/gmail/config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        clientId: 'gmail-only-client-111.apps.googleusercontent.com',
        clientSecret: 'GOCSPX-gmail-only-secret-111'
      });
    expect(saveGmail.status).toBe(200);
    expect(saveGmail.body.config.status).toBe('configured');
    expect(saveGmail.body.config.clientId).toBe('gmail-only-client-111.apps.googleusercontent.com');

    // Email settings must report Gmail ready
    const emailSettingsRes = await request(app)
      .get('/api/email/settings')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(emailSettingsRes.status).toBe(200);
    expect(emailSettingsRes.body.settings.hasGoogleCredentials).toBe(true);
    expect(emailSettingsRes.body.settings.hasGmailCredentials).toBe(true);

    // Intercept Google token probe to verify ONLY Gmail client credentials are sent
    let probedClientId = null;
    let probedClientSecret = null;
    mswServer.use(
      http.post('https://oauth2.googleapis.com/token', async ({ request: req }) => {
        const bodyText = await req.text();
        const params = new URLSearchParams(bodyText);
        probedClientId = params.get('client_id');
        probedClientSecret = params.get('client_secret');
        return HttpResponse.json({ error: 'invalid_grant' }, { status: 400 });
      })
    );

    // Gmail OAuth test succeeds with Gmail config
    const gmailTestRes = await request(app)
      .post('/api/settings/test-integration')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ integration: 'gmail_email' });
    expect(gmailTestRes.status).toBe(200);
    expect(gmailTestRes.body.success).toBe(true);
    expect(probedClientId).toBe('gmail-only-client-111.apps.googleusercontent.com');
    expect(probedClientSecret).toBe('GOCSPX-gmail-only-secret-111');

    // Gmail OAuth entry uses Gmail client ID & Gmail scopes only
    const gmailAuthRes = await request(app)
      .get('/api/auth/gmail')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(gmailAuthRes.status).toBe(302);
    expect(gmailAuthRes.headers.location).toContain('gmail-only-client-111.apps.googleusercontent.com');
    expect(gmailAuthRes.headers.location).toContain('gmail.modify');
    expect(gmailAuthRes.headers.location).toContain('gmail.send');
    expect(gmailAuthRes.headers.location).not.toContain('youtube');

    // YouTube must remain completely unconfigured and refuse OAuth
    const settingsRes = await request(app)
      .get('/api/settings')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(settingsRes.status).toBe(200);
    expect(settingsRes.body.settings.GOOGLE_CLIENT_ID).toBe('');
    expect(settingsRes.body.settings.GOOGLE_CLIENT_SECRET).toBe('');

    const ytTestRes = await request(app)
      .post('/api/settings/test-integration')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ integration: 'youtube' });
    expect(ytTestRes.status).toBe(200);
    expect(ytTestRes.body.success).toBe(false);
    expect(ytTestRes.body.message).toMatch(/Missing YouTube/i);

    const ytAuthRes = await request(app)
      .get('/api/auth/youtube')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(ytAuthRes.status).toBe(400);
    expect(ytAuthRes.body.error).toMatch(/GOOGLE_CLIENT_ID/i);
  });

  it('stores and uses YouTube credentials independently without populating or affecting Gmail', async () => {
    // Clear Gmail first so only YouTube is configured
    const clearGmail = await request(app)
      .delete('/api/email/gmail/config')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(clearGmail.status).toBe(200);
    expect(clearGmail.body.config.status).toBe('not_configured');

    // Configure YouTube credentials
    const saveYt = await request(app)
      .post('/api/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        GOOGLE_CLIENT_ID: 'youtube-only-client-222.apps.googleusercontent.com',
        GOOGLE_CLIENT_SECRET: 'GOCSPX-youtube-only-secret-222'
      });
    expect(saveYt.status).toBe(200);

    // YouTube OAuth entry uses YouTube client ID & YouTube scopes only
    const ytAuthRes = await request(app)
      .get('/api/auth/youtube')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(ytAuthRes.status).toBe(302);
    expect(ytAuthRes.headers.location).toContain('youtube-only-client-222.apps.googleusercontent.com');
    expect(ytAuthRes.headers.location).toContain('youtube.readonly');
    expect(ytAuthRes.headers.location).not.toContain('gmail.modify');

    // Gmail must remain completely unconfigured and must NOT reuse YouTube credentials
    const gmailCfgRes = await request(app)
      .get('/api/email/gmail/config')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(gmailCfgRes.status).toBe(200);
    expect(gmailCfgRes.body.config.status).toBe('not_configured');
    expect(gmailCfgRes.body.config.clientId).toBe('');
    expect(gmailCfgRes.body.config.hasClientSecret).toBe(false);

    const emailSettingsRes = await request(app)
      .get('/api/email/settings')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(emailSettingsRes.status).toBe(200);
    expect(emailSettingsRes.body.settings.hasGoogleCredentials).toBe(false);
    expect(emailSettingsRes.body.settings.hasGmailCredentials).toBe(false);

    const gmailTestRes = await request(app)
      .post('/api/settings/test-integration')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ integration: 'gmail_email' });
    expect(gmailTestRes.status).toBe(200);
    expect(gmailTestRes.body.success).toBe(false);

    const gmailAuthRes = await request(app)
      .get('/api/auth/gmail')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(gmailAuthRes.status).toBe(302);
    expect(gmailAuthRes.headers.location).toContain('error=');
    expect(gmailAuthRes.headers.location).not.toContain('accounts.google.com');
  });

  it('keeps separate credentials when both are configured and ensures updates/deletes never cross-contaminate', async () => {
    // Configure distinct Gmail credentials alongside existing YouTube credentials
    await request(app)
      .post('/api/email/gmail/config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        clientId: 'gmail-separate-333.apps.googleusercontent.com',
        clientSecret: 'GOCSPX-gmail-separate-secret-333'
      });

    // Update YouTube settings (also verify general settings cannot overwrite GMAIL_* keys)
    const updateYt = await request(app)
      .post('/api/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        GOOGLE_CLIENT_ID: 'youtube-separate-444.apps.googleusercontent.com',
        GOOGLE_CLIENT_SECRET: 'GOCSPX-youtube-separate-secret-444',
        GMAIL_CLIENT_ID: 'should-be-ignored.apps.googleusercontent.com'
      });
    expect(updateYt.status).toBe(200);

    const gmailCfg = await request(app)
      .get('/api/email/gmail/config')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(gmailCfg.body.config.clientId).toBe('gmail-separate-333.apps.googleusercontent.com');

    // Clear Gmail credentials and verify YouTube remains untouched
    await request(app)
      .delete('/api/email/gmail/config')
      .set('Authorization', `Bearer ${adminToken}`);

    const settingsAfterClear = await request(app)
      .get('/api/settings')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(settingsAfterClear.body.settings.GOOGLE_CLIENT_ID).toBe(
      'youtube-separate-444.apps.googleusercontent.com'
    );
    expect(settingsAfterClear.body.settings.GOOGLE_CLIENT_SECRET).toBe('••••••••••••••••');

    const ytAuthAfterClear = await request(app)
      .get('/api/auth/youtube')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(ytAuthAfterClear.status).toBe(302);
    expect(ytAuthAfterClear.headers.location).toContain('youtube-separate-444.apps.googleusercontent.com');
  });
});
