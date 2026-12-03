const request = require('supertest');
const { getPool, query, execute } = require('../../server/config/postgres');
const { runMigrations } = require('../../server/db/migrator');
const { seedWorkspaceDefaults, DEFAULT_WORKSPACE_ID } = require('../../server/db');
const { initializeSchemas } = require('../../server/bootstrap/schemas');
const { createApp } = require('../../server/index');

async function resetTestDatabase() {
  const pool = getPool();
  // Reset public + pgboss_test schemas cleanly on TEST_DATABASE_URL ONLY
  await pool.query('DROP SCHEMA IF EXISTS pgboss_test CASCADE');
  await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
  await pool.query('CREATE SCHEMA public');
  await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');

  await runMigrations({ force: true });
  await initializeSchemas();
  await seedWorkspaceDefaults(DEFAULT_WORKSPACE_ID);
}

async function createAppAndAdminSession({ username = 'admin', password = 'AdminPassword123!' } = {}) {
  const app = createApp();

  const setupRes = await request(app)
    .post('/api/auth/setup')
    .send({ username, password, displayName: 'Test Admin' });

  let loginRes = setupRes;
  if (setupRes.status !== 200 || !setupRes.body?.token) {
    loginRes = await request(app)
      .post('/api/auth/login')
      .send({ username, password });
  }

  return {
    app,
    token: loginRes.body.token,
    user: loginRes.body.user,
    workspaceId: loginRes.body.user?.workspaceId || DEFAULT_WORKSPACE_ID
  };
}

module.exports = {
  resetTestDatabase,
  createAppAndAdminSession,
  query,
  execute
};
