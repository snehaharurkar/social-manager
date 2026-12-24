// Single-admin mode: one login only; sign-up and adding users are off; the admin can
// change their own username (current password required). Runs against the test DB only.
const request = require('supertest');
const { queryOne, closePool } = require('../server/config/postgres');
const { resetTestDatabase } = require('./helpers/testHarness');
const { createApp } = require('../server/index');
const { clearRateLimitBuckets } = require('../server/middleware/security');

function cookieValue(setCookie, name) {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  for (const raw of list) {
    const first = String(raw).split(';')[0];
    const i = first.indexOf('=');
    if (i > 0 && first.slice(0, i).trim() === name) return decodeURIComponent(first.slice(i + 1).trim());
  }
  return null;
}

describe('Single-admin mode', () => {
  let app;
  const PW = 'AdminPassword123!';
  let session;
  let csrf;

  beforeAll(async () => {
    process.env.SINGLE_ADMIN_MODE = 'true';
    await resetTestDatabase();
    app = createApp();
    await clearRateLimitBuckets();
    const setup = await request(app)
      .post('/api/auth/setup')
      .send({ username: 'soleadmin', password: PW, displayName: 'Sole Admin' });
    expect(setup.status).toBe(201);
    session = cookieValue(setup.headers['set-cookie'], 'sm_session');
    csrf = cookieValue(setup.headers['set-cookie'], 'sm_csrf');
  });

  afterAll(async () => {
    delete process.env.SINGLE_ADMIN_MODE;
    await closePool();
  });

  const authed = (req) =>
    req.set('Cookie', [`sm_session=${session}`, `sm_csrf=${csrf}`]).set('X-CSRF-Token', csrf);

  it('reports single-admin mode and refuses public sign-up', async () => {
    const s = await request(app).get('/api/auth/session');
    expect(s.body.singleAdminMode).toBe(true);
    expect(s.body.registrationEnabled).toBe(false);

    const reg = await request(app)
      .post('/api/auth/register')
      .send({ fullName: 'New Person', email: 'new@example.com', password: PW, confirmPassword: PW });
    expect(reg.status).toBe(403);
    expect(reg.body.code).toBe('single_admin_mode');
    const count = await queryOne('SELECT COUNT(*)::int AS c FROM auth_users');
    expect(count.c).toBe(1);
  });

  it('refuses creating or inviting other users, even for the admin', async () => {
    const created = await authed(request(app).post('/api/auth/users')).send({ username: 'second', password: PW });
    expect(created.status).toBe(403);
    const me = await authed(request(app).get('/api/auth/me'));
    const wsId = me.body.user?.workspaceId || me.body.workspaceId;
    const invited = await authed(request(app).post(`/api/auth/workspaces/${wsId}/members`)).send({ username: 'second' });
    expect(invited.status).toBe(403);
  });

  it('changes the username only with the current password, then logs in with the new one', async () => {
    const wrong = await authed(request(app).post('/api/auth/change-username'))
      .send({ currentPassword: 'WrongPassword1!', newUsername: 'boss' });
    expect(wrong.status).toBe(401);

    const bad = await authed(request(app).post('/api/auth/change-username'))
      .send({ currentPassword: PW, newUsername: 'x' });
    expect(bad.status).toBe(400);

    const ok = await authed(request(app).post('/api/auth/change-username'))
      .send({ currentPassword: PW, newUsername: 'Boss' });
    expect(ok.status).toBe(200);
    expect(ok.body.user.username).toBe('boss');

    await clearRateLimitBuckets();
    const oldLogin = await request(app).post('/api/auth/login').send({ identifier: 'soleadmin', password: PW });
    expect(oldLogin.status).toBe(401);
    const newLogin = await request(app).post('/api/auth/login').send({ identifier: 'boss', password: PW });
    expect(newLogin.status).toBe(200);
  });
});
