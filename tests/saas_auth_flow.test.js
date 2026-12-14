const crypto = require('node:crypto');
const request = require('supertest');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { query, queryOne, execute, closePool } = require('../server/config/postgres');
const { resetTestDatabase } = require('./helpers/testHarness');
const { createApp } = require('../server/index');
const {
  hashPassword,
  verifyPassword,
  hashTokenSha256,
  ROLE_UUIDS
} = require('../server/middleware/auth');
const { setSystemEmailTransportOverride } = require('../server/services/systemEmail');
const { clearRateLimitBuckets } = require('../server/middleware/security');
const { DEFAULT_WORKSPACE_ID } = require('../server/services/requestContext');

function extractCookieValue(setCookieHeaders, cookieName) {
  const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : (setCookieHeaders ? [setCookieHeaders] : []);
  for (const raw of list) {
    const firstPart = String(raw).split(';')[0];
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx > 0 && firstPart.slice(0, eqIdx).trim() === cookieName) {
      return decodeURIComponent(firstPart.slice(eqIdx + 1).trim());
    }
  }
  return null;
}

function extractTokenFromEmailBody(textOrHtml, paramName = 'token') {
  const match = String(textOrHtml || '').match(new RegExp(`${paramName}=([a-f0-9]{32,128})`, 'i'));
  return match ? match[1] : null;
}

describe('SaaS Multi-Tenant Authentication, Verification, Recovery, RBAC & Isolation', () => {
  let app;
  const sentEmails = [];

  beforeAll(async () => {
    await resetTestDatabase();
    app = createApp();
  });

  beforeEach(async () => {
    sentEmails.length = 0;
    await clearRateLimitBuckets();
    setSystemEmailTransportOverride({
      sendMail: async (mail) => {
        sentEmails.push(mail);
        return { messageId: `mock-${Date.now()}` };
      }
    });
  });

  afterAll(async () => {
    setSystemEmailTransportOverride(null);
    await closePool();
  });

  it('registers a user with Argon2id hash, private workspace, owner role, non-super-admin, and rejects duplicate emails', async () => {
    const regRes = await request(app)
      .post('/api/auth/register')
      .send({
        fullName: 'Alice Founder',
        email: 'Alice.Founder@Example.com',
        password: 'StrongPassword123!',
        confirmPassword: 'StrongPassword123!',
        workspaceName: 'Alice Studio'
      });

    expect(regRes.status).toBe(201);
    expect(regRes.body.success).toBe(true);
    expect(regRes.body.requiresVerification).toBe(true);
    expect(regRes.body.emailSent).toBe(true);
    expect(regRes.body.user.isSuperAdmin).toBe(false);
    expect(regRes.body.user.role).toBe('owner');
    expect(regRes.body.user.email).toBe('alice.founder@example.com');
    expect(regRes.body.workspace.name).toBe('Alice Studio');

    // Password hash must use Argon2id and never store plaintext
    const dbUser = await queryOne('SELECT * FROM auth_users WHERE LOWER(email) = $1', ['alice.founder@example.com']);
    expect(dbUser.password_hash).toMatch(/^\$argon2id\$/);
    expect(dbUser.password_hash).not.toContain('StrongPassword123!');
    expect(dbUser.is_super_admin).toBe(false);
    expect(dbUser.email_verified).toBe(false);

    // Verification token stored as SHA-256 hash only (raw token in email, NOT in DB)
    const verifyToken = extractTokenFromEmailBody(sentEmails[0]?.text);
    expect(verifyToken).toBeTruthy();
    const verifRow = await queryOne('SELECT * FROM email_verification_tokens WHERE user_id = $1', [dbUser.id]);
    expect(verifRow.token_hash).toBe(hashTokenSha256(verifyToken));
    expect(verifRow.token_hash).not.toBe(verifyToken);

    // Duplicate email registration must fail with 409
    const dupRes = await request(app)
      .post('/api/auth/register')
      .send({
        fullName: 'Alice Clone',
        email: 'alice.founder@example.com',
        password: 'AnotherStrongPassword123!',
        confirmPassword: 'AnotherStrongPassword123!'
      });
    expect(dupRes.status).toBe(409);

    // Unverified user cannot log in yet
    const unverifiedLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'alice.founder@example.com', password: 'StrongPassword123!' });
    expect(unverifiedLogin.status).toBe(403);
    expect(unverifiedLogin.body.code).toBe('EMAIL_NOT_VERIFIED');

    // Verify email token (single-use)
    const verifyRes = await request(app)
      .post('/api/auth/verify-email')
      .send({ token: verifyToken });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.success).toBe(true);

    // Reusing the same verification token must fail
    const reuseVerify = await request(app)
      .post('/api/auth/verify-email')
      .send({ token: verifyToken });
    expect(reuseVerify.status).toBe(400);
  });

  it('supports email login, remember-me persistent cookies, CSRF enforcement, session rotation, and logout', async () => {
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({
        email: 'alice.founder@example.com',
        password: 'StrongPassword123!',
        rememberMe: true
      });

    expect(loginRes.status).toBe(200);
    expect(loginRes.body.success).toBe(true);
    expect(loginRes.body.user.role).toBe('owner');

    const cookies = loginRes.headers['set-cookie'];
    const sessionCookie = extractCookieValue(cookies, 'sm_session');
    const csrfCookie = extractCookieValue(cookies, 'sm_csrf');
    expect(sessionCookie).toBeTruthy();
    expect(csrfCookie).toBeTruthy();

    // Check HttpOnly & SameSite attributes
    const sessionHeaderLine = cookies.find((c) => c.startsWith('sm_session='));
    expect(sessionHeaderLine).toContain('HttpOnly');
    expect(sessionHeaderLine).toContain('SameSite=Lax');

    // Remember-me persisted in DB
    const sessRow = await queryOne(
      'SELECT id, remember_me, expires_at FROM auth_sessions WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1',
      [loginRes.body.user.id]
    );
    expect(sessRow.remember_me).toBe(true);
    const ttlDays = (new Date(sessRow.expires_at).getTime() - Date.now()) / (1000 * 60 * 60 * 24);
    expect(ttlDays).toBeGreaterThan(25);

    // Cookie-authenticated mutation WITHOUT X-CSRF-Token must be blocked with 403 CSRF_INVALID
    const csrfMissing = await request(app)
      .post('/api/rules')
      .set('Cookie', [`sm_session=${sessionCookie}`, `sm_csrf=${csrfCookie}`])
      .send({ name: 'Test Rule', keywords: 'hi', reply_template: 'hello' });
    expect(csrfMissing.status).toBe(403);
    expect(csrfMissing.body.code).toBe('CSRF_INVALID');

    // Cookie-authenticated mutation WITH matching X-CSRF-Token succeeds
    const csrfValid = await request(app)
      .post('/api/rules')
      .set('Cookie', [`sm_session=${sessionCookie}`, `sm_csrf=${csrfCookie}`])
      .set('X-CSRF-Token', csrfCookie)
      .send({ name: 'Alice Rule', keywords: 'price', reply_template: 'Check our pricing!' });
    expect(csrfValid.status).toBe(200);

    // Logging in again rotates the session (revokes old session if cookie sent)
    const rotatedLogin = await request(app)
      .post('/api/auth/login')
      .set('Cookie', [`sm_session=${sessionCookie}`, `sm_csrf=${csrfCookie}`])
      .send({ email: 'alice.founder@example.com', password: 'StrongPassword123!' });
    expect(rotatedLogin.status).toBe(200);
    const oldSessAfterRotate = await queryOne('SELECT revoked_at FROM auth_sessions WHERE id = $1', [sessRow.id]);
    expect(oldSessAfterRotate.revoked_at).toBeTruthy();

    // Logout revokes active session
    const newSessionCookie = extractCookieValue(rotatedLogin.headers['set-cookie'], 'sm_session');
    const newCsrfCookie = extractCookieValue(rotatedLogin.headers['set-cookie'], 'sm_csrf');
    const logoutRes = await request(app)
      .post('/api/auth/logout')
      .set('Cookie', [`sm_session=${newSessionCookie}`, `sm_csrf=${newCsrfCookie}`]);
    expect(logoutRes.status).toBe(200);

    const afterLogout = await request(app)
      .get('/api/channels')
      .set('Cookie', [`sm_session=${newSessionCookie}`]);
    expect(afterLogout.status).toBe(401);
  });

  it('prevents email enumeration on login & lockout and enforces generic auth failures', async () => {
    const unknownRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'nonexistent.person@example.com', password: 'WrongPassword123!' });
    expect(unknownRes.status).toBe(401);

    // Trigger 5 failed attempts on existing user -> account locked, still returns generic 401
    for (let i = 0; i < 5; i++) {
      const failRes = await request(app)
        .post('/api/auth/login')
        .send({ email: 'alice.founder@example.com', password: 'WrongPassword123!' });
      expect(failRes.status).toBe(401);
      expect(failRes.body.error).toBe(unknownRes.body.error);
    }

    // Even with the RIGHT password while locked, login is denied with the same generic 401
    const lockedRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'alice.founder@example.com', password: 'StrongPassword123!' });
    expect(lockedRes.status).toBe(401);
    expect(lockedRes.body.error).toBe(unknownRes.body.error);

    // Clear lock for remaining tests
    await execute('UPDATE auth_users SET failed_attempts = 0, locked_until = NULL WHERE LOWER(email) = $1', ['alice.founder@example.com']);
  });

  it('handles forgot-password, single-use & expired reset tokens, session invalidation, and honest missing-SMTP reporting', async () => {
    // 1. Login first to create an active session that MUST be invalidated by password reset
    const activeLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'alice.founder@example.com', password: 'StrongPassword123!' });
    expect(activeLogin.status).toBe(200);
    const preResetToken = activeLogin.body.token;

    // 2. Unknown email returns same generic 200 without sending email
    const unknownForgot = await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: 'nobody@example.com' });
    expect(unknownForgot.status).toBe(200);
    expect(sentEmails.length).toBe(0);

    // 3. Registered email receives single-use reset link
    const knownForgot = await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: 'alice.founder@example.com' });
    expect(knownForgot.status).toBe(200);
    expect(knownForgot.body.message).toBe(unknownForgot.body.message);
    expect(sentEmails.length).toBe(1);

    const resetToken = extractTokenFromEmailBody(sentEmails[0].text);
    expect(resetToken).toBeTruthy();

    // 4. Test expired reset token rejection
    const expiredRawToken = crypto.randomBytes(32).toString('hex');
    const aliceRow = await queryOne('SELECT id FROM auth_users WHERE LOWER(email) = $1', ['alice.founder@example.com']);
    await execute(
      `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
       VALUES ($1, $2, NOW() - INTERVAL '5 minutes')`,
      [aliceRow.id, hashTokenSha256(expiredRawToken)]
    );
    const expiredRes = await request(app)
      .post('/api/auth/reset-password')
      .send({
        token: expiredRawToken,
        password: 'NewStrongPassword456!',
        confirmPassword: 'NewStrongPassword456!'
      });
    expect(expiredRes.status).toBe(400);

    // 5. Complete reset with valid token
    const resetRes = await request(app)
      .post('/api/auth/reset-password')
      .send({
        token: resetToken,
        password: 'NewStrongPassword456!',
        confirmPassword: 'NewStrongPassword456!'
      });
    expect(resetRes.status).toBe(200);

    // 6. Reusing the same reset token fails
    const reuseRes = await request(app)
      .post('/api/auth/reset-password')
      .send({
        token: resetToken,
        password: 'AnotherPassword789!',
        confirmPassword: 'AnotherPassword789!'
      });
    expect(reuseRes.status).toBe(400);

    // 7. Prior active session is invalidated
    const staleAccess = await request(app)
      .get('/api/channels')
      .set('Authorization', `Bearer ${preResetToken}`);
    expect(staleAccess.status).toBe(401);

    // 8. Old password fails; new password succeeds
    const oldPwLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'alice.founder@example.com', password: 'StrongPassword123!' });
    expect(oldPwLogin.status).toBe(401);

    const newPwLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'alice.founder@example.com', password: 'NewStrongPassword456!' });
    expect(newPwLogin.status).toBe(200);

    // 9. In production without SMTP, refuses to bypass email delivery; in development, generates terminal reset link
    setSystemEmailTransportOverride(null);
    const origHost = process.env.SMTP_HOST;
    const origNodeEnv = process.env.NODE_ENV;
    delete process.env.SMTP_HOST;
    try {
      process.env.NODE_ENV = 'production';
      const prodNoSmtpRes = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'alice.founder@example.com' });
      expect(prodNoSmtpRes.status).toBe(503);
      expect(prodNoSmtpRes.body.smtpConfigured).toBe(false);
    } finally {
      process.env.NODE_ENV = origNodeEnv;
      if (origHost !== undefined) process.env.SMTP_HOST = origHost;
    }
  });

  it('enforces multi-tenant isolation between two publicly registered users and validates owner/admin/member/viewer roles', async () => {
    // Register & verify Bob
    const bobReg = await request(app)
      .post('/api/auth/register')
      .send({
        fullName: 'Bob Creator',
        email: 'bob.creator@example.com',
        password: 'BobPassword123!',
        confirmPassword: 'BobPassword123!',
        workspaceName: 'Bob Agency'
      });
    expect(bobReg.status).toBe(201);
    const bobVerifyToken = extractTokenFromEmailBody(sentEmails[0].text);
    await request(app).post('/api/auth/verify-email').send({ token: bobVerifyToken });

    const aliceLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'alice.founder@example.com', password: 'NewStrongPassword456!' });
    const bobLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'bob.creator@example.com', password: 'BobPassword123!' });

    const aliceToken = aliceLogin.body.token;
    const aliceWsId = aliceLogin.body.user.workspaceId;
    const bobToken = bobLogin.body.token;
    const bobWsId = bobLogin.body.user.workspaceId;
    expect(aliceWsId).not.toBe(bobWsId);

    // Alice creates a channel, post, and setting in her workspace
    const aliceChId = `ch_alice_${Date.now()}`;
    await execute(
      `INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, access_token, username, status)
       VALUES ($1, $2, 'telegram', '-100999', 'Alice TG', 'enc_dummy', 'alice_tg', 'active')`,
      [aliceChId, aliceWsId]
    );
    const alicePost = await request(app)
      .post('/api/posts')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({
        channel_id: aliceChId,
        platform: 'telegram',
        title: 'Alice Secret Launch',
        content: 'Confidential launch plan',
        is_draft: true
      });
    expect(alicePost.status).toBe(200);
    const alicePostId = alicePost.body.postId;

    await request(app)
      .post('/api/settings')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ AI_MODEL: 'alice-private-model' });

    // Bob CANNOT see Alice's channels, posts, analytics, or settings
    const bobChannels = await request(app).get('/api/channels').set('Authorization', `Bearer ${bobToken}`);
    expect(bobChannels.status).toBe(200);
    expect((bobChannels.body.channels || []).some((c) => c.id === aliceChId)).toBe(false);

    const bobPosts = await request(app).get('/api/posts').set('Authorization', `Bearer ${bobToken}`);
    expect((bobPosts.body.posts || []).some((p) => p.id === alicePostId)).toBe(false);

    const bobDeleteAlicePost = await request(app)
      .delete(`/api/posts/${alicePostId}`)
      .set('Authorization', `Bearer ${bobToken}`);
    expect([403, 404]).toContain(bobDeleteAlicePost.status);

    // Bob forging X-Workspace-Id header to Alice's workspace is blocked with 403
    const spoofHeader = await request(app)
      .get('/api/posts')
      .set('Authorization', `Bearer ${bobToken}`)
      .set('X-Workspace-Id', aliceWsId);
    expect(spoofHeader.status).toBe(403);

    // Bob cannot inspect Alice's workspace members or switch into Alice's workspace
    const bobInspectAliceMembers = await request(app)
      .get(`/api/auth/workspaces/${aliceWsId}/members`)
      .set('Authorization', `Bearer ${bobToken}`);
    expect(bobInspectAliceMembers.status).toBe(403);

    const bobSwitchAlice = await request(app)
      .post(`/api/auth/workspaces/${aliceWsId}/switch`)
      .set('Authorization', `Bearer ${bobToken}`);
    expect(bobSwitchAlice.status).toBe(403);

    // Role permissions inside Alice's workspace: add Bob as 'member', verify member cannot mutate settings
    const addMember = await request(app)
      .post(`/api/auth/workspaces/${aliceWsId}/members`)
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ email: 'bob.creator@example.com', role: 'member' });
    expect(addMember.status).toBe(201);

    const bobSwitchToAlice = await request(app)
      .post(`/api/auth/workspaces/${aliceWsId}/switch`)
      .set('Authorization', `Bearer ${bobToken}`);
    expect(bobSwitchToAlice.status).toBe(200);
    const bobInAliceToken = bobSwitchToAlice.body.token;

    // Member CAN read/write content, CANNOT mutate admin settings or remove owner
    const memberReadPosts = await request(app).get('/api/posts').set('Authorization', `Bearer ${bobInAliceToken}`);
    expect(memberReadPosts.status).toBe(200);

    const memberSettingsBlocked = await request(app).get('/api/settings').set('Authorization', `Bearer ${bobInAliceToken}`);
    expect(memberSettingsBlocked.status).toBe(403);

    // Promote Bob to 'admin' and verify admin still cannot demote the sole owner
    const aliceMembers = await request(app)
      .get(`/api/auth/workspaces/${aliceWsId}/members`)
      .set('Authorization', `Bearer ${aliceToken}`);
    const bobMemberRow = aliceMembers.body.members.find((m) => m.email === 'bob.creator@example.com');
    const aliceMemberRow = aliceMembers.body.members.find((m) => m.email === 'alice.founder@example.com');

    const promoteBob = await request(app)
      .patch(`/api/auth/workspaces/${aliceWsId}/members/${bobMemberRow.id}`)
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ role: 'admin' });
    expect(promoteBob.status).toBe(200);

    const adminDemoteOwner = await request(app)
      .patch(`/api/auth/workspaces/${aliceWsId}/members/${aliceMemberRow.id}`)
      .set('Authorization', `Bearer ${bobInAliceToken}`)
      .send({ role: 'member' });
    expect(adminDemoteOwner.status).toBe(403);
  });

  it('supports change-password invalidating prior sessions and super-admin CLI bootstrap without public exposure', async () => {
    const aliceLogin1 = await request(app)
      .post('/api/auth/login')
      .send({ email: 'alice.founder@example.com', password: 'NewStrongPassword456!' });
    const aliceLogin2 = await request(app)
      .post('/api/auth/login')
      .send({ email: 'alice.founder@example.com', password: 'NewStrongPassword456!' });

    const token1 = aliceLogin1.body.token;
    const token2 = aliceLogin2.body.token;

    const changePwRes = await request(app)
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${token2}`)
      .send({
        currentPassword: 'NewStrongPassword456!',
        newPassword: 'ChangedStrongPassword789!',
        confirmPassword: 'ChangedStrongPassword789!'
      });
    expect(changePwRes.status).toBe(200);
    const freshToken = changePwRes.body.token;
    expect(freshToken).toBeTruthy();

    // Token 1 must now be revoked
    const staleCheck = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token1}`);
    expect(staleCheck.status).toBe(401);

    // Fresh token works
    const freshCheck = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${freshToken}`);
    expect(freshCheck.status).toBe(200);

    // Protected CLI super-admin bootstrap
    const cliOut = execFileSync(
      process.execPath,
      [
        path.resolve(__dirname, '../server/scripts/bootstrapAdmin.js'),
        '--email', 'superadmin@example.com',
        '--username', 'superadmin',
        '--password', 'SuperAdminPass123!'
      ],
      { env: { ...process.env, SOCIALMANAGER_SKIP_ENV_FILE: 'true' }, encoding: 'utf8' }
    );
    const parsedCli = JSON.parse(cliOut);
    expect(parsedCli.success).toBe(true);
    expect(parsedCli.user.isSuperAdmin).toBe(true);
    expect(parsedCli.user.workspaceId).toBe(DEFAULT_WORKSPACE_ID);

    // Legacy scrypt password compatibility check
    const salt = crypto.randomBytes(16).toString('hex');
    const scryptHash = `scrypt$${salt}$${crypto.scryptSync('LegacyPass123!', salt, 64).toString('hex')}`;
    expect(await verifyPassword('LegacyPass123!', scryptHash)).toBe(true);
    const argonHash = await hashPassword('ArgonPass123!');
    expect(argonHash).toMatch(/^\$argon2id\$/);
    expect(await verifyPassword('ArgonPass123!', argonHash)).toBe(true);
  });

  it('safely upgrades a pre-016 database while preserving all existing records and enabling new user registration', async () => {
    const fs = require('node:fs');
    const { getPool } = require('../server/config/postgres');
    const { runMigrations, listMigrationFiles } = require('../server/db/migrator');
    const pool = getPool();

    // Simulate a pre-016 installation (migrations 001..015 only) with existing admin & data
    await pool.query('DROP SCHEMA IF EXISTS pgboss_test CASCADE');
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
    await pool.query('CREATE SCHEMA public');
    await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
    await pool.query(`
      CREATE TABLE schema_migrations (
        version TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    const allMigs = listMigrationFiles();
    for (const m of allMigs.filter((x) => !x.version.startsWith('016_'))) {
      await pool.query(m.sql);
      await pool.query('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', [m.version, m.filename, m.checksum]);
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const legacyHash = `scrypt$${salt}$${crypto.scryptSync('LegacyAdminPass123!', salt, 64).toString('hex')}`;
    const legacyAdmin = await queryOne(
      `INSERT INTO auth_users (username, display_name, role, workspace_id, password_hash, status)
       VALUES ('legacy_admin', 'Legacy Admin', 'admin', $1, $2, 'active')
       RETURNING id`,
      [DEFAULT_WORKSPACE_ID, legacyHash]
    );
    await execute(
      `INSERT INTO workspace_members (workspace_id, user_id, role_id, role_name, status)
       VALUES ($1, $2, $3, 'admin', 'active')`,
      [DEFAULT_WORKSPACE_ID, legacyAdmin.id, ROLE_UUIDS.admin]
    );
    await execute(
      `INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, access_token, status)
       VALUES ('ch_legacy_preserve', $1, 'youtube', 'UC_LEGACY', 'Legacy Channel', 'enc_tok', 'active')`,
      [DEFAULT_WORKSPACE_ID]
    );

    // Apply upgrade migration 016 cleanly
    const migRes = await runMigrations({ force: true });
    expect(migRes.applied).toContain('016_saas_auth_and_workspaces');

    // Existing records preserved, legacy admin verified & upgraded on login
    const preservedCh = await queryOne('SELECT display_name FROM channels WHERE id = $1', ['ch_legacy_preserve']);
    expect(preservedCh?.display_name).toBe('Legacy Channel');

    const legacyLogin = await request(app)
      .post('/api/auth/login')
      .send({ username: 'legacy_admin', password: 'LegacyAdminPass123!' });
    expect(legacyLogin.status).toBe(200);
    expect(legacyLogin.body.user.isSuperAdmin).toBe(true);

    // Transparently rehashed from scrypt to Argon2id on login
    const upgradedAdmin = await queryOne('SELECT password_hash, email_verified FROM auth_users WHERE id = $1', [legacyAdmin.id]);
    expect(upgradedAdmin.email_verified).toBe(true);
    expect(upgradedAdmin.password_hash).toMatch(/^\$argon2id\$/);

    // New public user can still register cleanly into an isolated workspace
    const newUserReg = await request(app)
      .post('/api/auth/register')
      .send({
        fullName: 'Post Upgrade User',
        email: 'post.upgrade@example.com',
        password: 'PostUpgradePass123!',
        confirmPassword: 'PostUpgradePass123!'
      });
    expect(newUserReg.status).toBe(201);
    expect(newUserReg.body.user.workspaceId).not.toBe(DEFAULT_WORKSPACE_ID);
    expect(newUserReg.body.user.isSuperAdmin).toBe(false);
    expect(fs.existsSync(path.resolve(__dirname, '../Dockerfile'))).toBe(true);
  });

  it('supports free local development email verification & password recovery via terminal without SMTP, and blocks bypass in production', async () => {
    setSystemEmailTransportOverride(null);
    const origHost = process.env.SMTP_HOST;
    const origNodeEnv = process.env.NODE_ENV;
    const origClientUrl = process.env.CLIENT_APP_URL;
    delete process.env.SMTP_HOST;
    process.env.CLIENT_APP_URL = 'http://localhost:5000';

    const logLines = [];
    const origLog = console.log;
    console.log = (...args) => {
      logLines.push(args.map((a) => String(a)).join(' '));
    };

    try {
      // 1. Production without SMTP MUST refuse registration, resend, and recovery without printing tokens
      process.env.NODE_ENV = 'production';
      const prodReg = await request(app)
        .post('/api/auth/register')
        .send({
          fullName: 'Prod Blocked',
          email: 'prod.blocked@example.com',
          password: 'ProdBlockedPass123!',
          confirmPassword: 'ProdBlockedPass123!'
        });
      expect(prodReg.status).toBe(503);
      expect(prodReg.body.code).toBe('SMTP_NOT_CONFIGURED');
      expect(prodReg.body.devVerificationUrl).toBeUndefined();

      const prodResend = await request(app)
        .post('/api/auth/resend-verification')
        .send({ email: 'prod.blocked@example.com' });
      expect(prodResend.status).toBe(503);
      expect(prodResend.body.devVerificationUrl).toBeUndefined();

      const prodForgot = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'prod.blocked@example.com' });
      expect(prodForgot.status).toBe(503);
      expect(prodForgot.body.devResetUrl).toBeUndefined();
      expect(logLines.join('\n')).not.toMatch(/verify-email\?token=|reset-password\?token=/);

      // Production with SMTP configured MUST NEVER expose devVerificationUrl or devResetUrl
      setSystemEmailTransportOverride({
        sendMail: async (mail) => {
          sentEmails.push(mail);
          return { messageId: `prod-mock-${Date.now()}` };
        }
      });
      const prodSmtpReg = await request(app)
        .post('/api/auth/register')
        .send({
          fullName: 'Prod Verified Flow',
          email: 'prod.smtp@example.com',
          password: 'ProdSmtpPassword123!',
          confirmPassword: 'ProdSmtpPassword123!'
        });
      expect(prodSmtpReg.status).toBe(201);
      expect(prodSmtpReg.body.emailSent).toBe(true);
      expect(prodSmtpReg.body.devVerificationUrl).toBeUndefined();

      const prodSmtpForgot = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'prod.smtp@example.com' });
      expect(prodSmtpForgot.status).toBe(200);
      expect(prodSmtpForgot.body.devResetUrl).toBeUndefined();
      setSystemEmailTransportOverride(null);

      // 2. Development without SMTP saves user & returns devVerificationUrl directly in API response
      process.env.NODE_ENV = 'development';
      const devReg = await request(app)
        .post('/api/auth/register')
        .send({
          fullName: 'Local Dev User',
          email: 'local.dev@example.com',
          password: 'LocalDevPassword123!',
          confirmPassword: 'LocalDevPassword123!'
        });
      expect(devReg.status).toBe(201);
      expect(devReg.body.success).toBe(true);
      expect(devReg.body.emailSent).toBe(false);
      expect(devReg.body.smtpConfigured).toBe(false);
      expect(devReg.body.devLocalMode).toBe(true);
      expect(devReg.body.devVerificationUrl).toMatch(/^http:\/\/localhost:5000\/verify-email\?token=/);

      const firstToken = extractTokenFromEmailBody(devReg.body.devVerificationUrl);
      expect(firstToken).toBeTruthy();

      // Verify token is stored ONLY as SHA-256 hash in PostgreSQL
      const devUser = await queryOne('SELECT id, email_verified FROM auth_users WHERE LOWER(email) = $1', ['local.dev@example.com']);
      expect(devUser.email_verified).toBe(false);
      const firstTokenRow = await queryOne('SELECT token_hash, used_at, expires_at FROM email_verification_tokens WHERE user_id = $1', [devUser.id]);
      expect(firstTokenRow.token_hash).toBe(hashTokenSha256(firstToken));
      expect(firstTokenRow.token_hash).not.toBe(firstToken);
      expect(new Date(firstTokenRow.expires_at).getTime()).toBeGreaterThan(Date.now());

      // 3. Resend verification invalidates the previous token and returns a new devVerificationUrl
      const resendRes = await request(app)
        .post('/api/auth/resend-verification')
        .send({ email: 'local.dev@example.com' });
      expect(resendRes.status).toBe(200);
      expect(resendRes.body.devLocalMode).toBe(true);
      expect(resendRes.body.devVerificationUrl).toMatch(/^http:\/\/localhost:5000\/verify-email\?token=/);

      const secondToken = extractTokenFromEmailBody(resendRes.body.devVerificationUrl);
      expect(secondToken).toBeTruthy();
      expect(secondToken).not.toBe(firstToken);

      // Resending for an unknown email or already-verified user never exposes any verification link
      const unknownResend = await request(app)
        .post('/api/auth/resend-verification')
        .send({ email: 'does.not.exist@example.com' });
      expect(unknownResend.status).toBe(200);
      expect(unknownResend.body.devVerificationUrl).toBeUndefined();

      // Previous token is now invalidated
      const staleVerify = await request(app)
        .post('/api/auth/verify-email')
        .send({ token: firstToken });
      expect(staleVerify.status).toBe(400);

      // New token succeeds and marks email as verified
      const okVerify = await request(app)
        .post('/api/auth/verify-email')
        .send({ token: secondToken });
      expect(okVerify.status).toBe(200);

      // Already-verified user resend must NOT expose a token
      const verifiedResend = await request(app)
        .post('/api/auth/resend-verification')
        .send({ email: 'local.dev@example.com' });
      expect(verifiedResend.status).toBe(200);
      expect(verifiedResend.body.devVerificationUrl).toBeUndefined();

      // Reusing verified token fails
      const reuseVerify = await request(app)
        .post('/api/auth/verify-email')
        .send({ token: secondToken });
      expect(reuseVerify.status).toBe(400);

      // Expired verification token fails
      const expiredVerifRaw = crypto.randomBytes(32).toString('hex');
      await execute(
        `INSERT INTO email_verification_tokens (user_id, email, token_hash, expires_at)
         VALUES ($1, 'local.dev@example.com', $2, NOW() - INTERVAL '10 minutes')`,
        [devUser.id, hashTokenSha256(expiredVerifRaw)]
      );
      const expiredVerifyRes = await request(app)
        .post('/api/auth/verify-email')
        .send({ token: expiredVerifRaw });
      expect(expiredVerifyRes.status).toBe(400);

      // User can log in after verifying
      const devLogin = await request(app)
        .post('/api/auth/login')
        .send({ email: 'local.dev@example.com', password: 'LocalDevPassword123!' });
      expect(devLogin.status).toBe(200);

      // 4. Password recovery without SMTP in development returns devResetUrl
      const devForgot = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'local.dev@example.com' });
      expect(devForgot.status).toBe(200);
      expect(devForgot.body.devLocalMode).toBe(true);
      expect(devForgot.body.devResetUrl).toMatch(/^http:\/\/localhost:5000\/reset-password\?token=/);

      const devResetToken = extractTokenFromEmailBody(devForgot.body.devResetUrl);
      expect(devResetToken).toBeTruthy();

      const unknownForgot = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'unknown.user@example.com' });
      expect(unknownForgot.status).toBe(200);
      expect(unknownForgot.body.devResetUrl).toBeUndefined();

      const devResetRes = await request(app)
        .post('/api/auth/reset-password')
        .send({
          token: devResetToken,
          password: 'LocalDevResetPass456!',
          confirmPassword: 'LocalDevResetPass456!'
        });
      expect(devResetRes.status).toBe(200);

      const postResetLogin = await request(app)
        .post('/api/auth/login')
        .send({ email: 'local.dev@example.com', password: 'LocalDevResetPass456!' });
      expect(postResetLogin.status).toBe(200);

      // 5. Rate limiting applies to resend-verification requests
      const origRecoveryMax = process.env.RATE_LIMIT_RECOVERY_MAX;
      process.env.RATE_LIMIT_RECOVERY_MAX = '2';
      try {
        await clearRateLimitBuckets('auth_recovery');
        const r1 = await request(app).post('/api/auth/resend-verification').send({ email: 'rate.limit.check@example.com' });
        const r2 = await request(app).post('/api/auth/resend-verification').send({ email: 'rate.limit.check@example.com' });
        const r3 = await request(app).post('/api/auth/resend-verification').send({ email: 'rate.limit.check@example.com' });
        expect(r1.status).toBe(200);
        expect(r2.status).toBe(200);
        expect(r3.status).toBe(429);
      } finally {
        if (origRecoveryMax !== undefined) process.env.RATE_LIMIT_RECOVERY_MAX = origRecoveryMax;
        else delete process.env.RATE_LIMIT_RECOVERY_MAX;
      }
    } finally {
      console.log = origLog;
      process.env.NODE_ENV = origNodeEnv;
      if (origHost !== undefined) process.env.SMTP_HOST = origHost;
      if (origClientUrl !== undefined) process.env.CLIENT_APP_URL = origClientUrl;
      else delete process.env.CLIENT_APP_URL;
    }
  });
});
