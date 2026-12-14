const { getPool, query, queryOne, execute, withTransaction, dbHealthCheck, closePool } = require('../server/config/postgres');
const { listMigrationFiles } = require('../server/db/migrator');
const { DEFAULT_WORKSPACE_ID } = require('../server/db');
const { resetTestDatabase } = require('./helpers/testHarness');

describe('PostgreSQL Foundation & Transactions', () => {
  beforeAll(async () => {
    await resetTestDatabase();
  });

  afterAll(async () => {
    await closePool();
  });

  it('applies all versioned SQL migrations cleanly and records checksums', async () => {
    const files = listMigrationFiles();
    expect(files.length).toBeGreaterThanOrEqual(4);

    const rows = await query('SELECT version, filename, checksum FROM (SELECT version, name AS filename, checksum FROM schema_migrations) t ORDER BY version');
    expect(rows.length).toBe(files.length);
    for (let i = 0; i < files.length; i++) {
      expect(rows[i].version).toBe(files[i].version);
      expect(rows[i].checksum).toBe(files[i].checksum);
    }
  });

  it('verifies core domain tables, default workspace, and RBAC roles exist', async () => {
    const ws = await queryOne('SELECT id, slug FROM workspaces WHERE id = $1', [DEFAULT_WORKSPACE_ID]);
    expect(ws).toBeTruthy();
    expect(ws.slug).toBe('default');

    const roles = await query('SELECT name FROM roles ORDER BY name');
    expect(roles.map((r) => r.name)).toEqual(['admin', 'member', 'operator', 'owner', 'viewer']);

    const tableRows = await query(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`
    );
    const names = new Set(tableRows.map((r) => r.tablename));
    for (const reqTable of [
      'workspaces', 'workspace_members', 'roles', 'api_keys',
      'email_verification_tokens', 'password_reset_tokens', 'auth_audit_logs',
      'channels', 'scheduled_posts', 'calling_campaigns', 'calling_leads',
      'email_accounts', 'whatsapp_accounts', 'webhook_outbox_events', 'media_assets'
    ]) {
      expect(names.has(reqTable)).toBe(true);
    }
  });

  it('commits ACID transactions on success and rolls back cleanly on error', async () => {
    await expect(
      withTransaction(async (tx) => {
        await tx.execute(
          `INSERT INTO calling_leads (workspace_id, name, phone_number, email, lead_source, call_status)
           VALUES ($1, 'Rollback Lead', '+919876599991', 'rollback@example.com', 'test', 'pending')`,
          [DEFAULT_WORKSPACE_ID]
        );
        throw new Error('forced rollback');
      })
    ).rejects.toThrow('forced rollback');

    const rolledBack = await queryOne(`SELECT id FROM calling_leads WHERE email = 'rollback@example.com'`);
    expect(rolledBack).toBeNull();

    const committedId = await withTransaction(async (tx) => {
      const ins = await tx.queryOne(
        `INSERT INTO calling_leads (workspace_id, name, phone_number, email, lead_source, call_status)
         VALUES ($1, 'Committed Lead', '+919876599992', 'commit@example.com', 'test', 'pending')
         RETURNING id`,
        [DEFAULT_WORKSPACE_ID]
      );
      return ins.id;
    });
    expect(committedId).toBeTruthy();
    await execute('DELETE FROM calling_leads WHERE id = $1', [committedId]);
  });

  it('handles concurrent pool queries and passes dbHealthCheck()', async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        queryOne('SELECT $1::int AS val, COUNT(*)::int AS role_count FROM roles', [idx])
      )
    );
    expect(results).toHaveLength(12);
    results.forEach((r, idx) => {
      expect(r.val).toBe(idx);
      expect(r.role_count).toBe(5);
    });

    const health = await dbHealthCheck();
    expect(health.ok).toBe(true);
    expect(typeof health.latencyMs).toBe('number');
    expect(getPool()).toBeTruthy();
  });
});
