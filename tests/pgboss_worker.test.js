const { queryOne, query, execute, closePool } = require('../server/config/postgres');
const { QUEUES, startBoss, stopBoss, enqueueJob, getQueueHealth } = require('../server/jobs/boss');
const { registerQueueHandler } = require('../server/jobs/handlers/jobRunner');
const { DEFAULT_WORKSPACE_ID } = require('../server/db');
const { resetTestDatabase } = require('./helpers/testHarness');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

describe('pg-boss Persistent Worker, Retries, DLQ & Advisory Locks', () => {
  beforeAll(async () => {
    await resetTestDatabase();
  });

  afterAll(async () => {
    try { await stopBoss(); } catch {}
    await closePool();
  });

  it('persists queued jobs while worker is stopped, executes after start, and logs execution', async () => {
    // 1. Producer mode only (API process): enqueue job while NO worker is running
    await startBoss({ supervise: false, schedule: false });

    const markerEmail = `worker-persist-${Date.now()}@example.com`;
    const postRes = await queryOne(
      `INSERT INTO scheduled_posts (workspace_id, platform, channel_id, title, content, status)
       VALUES ($1, 'telegram', 'ch_worker_test', 'Durable Draft', 'Queued before worker restart', 'draft')
       RETURNING id`,
      [DEFAULT_WORKSPACE_ID]
    );
    expect(postRes.id).toBeTruthy();

    const jobId = await enqueueJob(QUEUES.NOTIFICATIONS, {
      workspaceId: DEFAULT_WORKSPACE_ID,
      testMarker: markerEmail
    });
    expect(jobId).toBeTruthy();

    // Stop producer boss completely -> simulates process termination before worker wakes
    await stopBoss();

    // 2. Restart pg-boss in worker mode (supervise: true, schedule: true)
    const workerBoss = await startBoss({ supervise: true, schedule: true });
    let handledPayload = null;
    await registerQueueHandler(workerBoss, QUEUES.NOTIFICATIONS, { batchSize: 1, pollingIntervalSeconds: 0.5 }, async (job) => {
      handledPayload = job.data;
      return { handled: true };
    });

    const deadline = Date.now() + 8000;
    while (!handledPayload && Date.now() < deadline) {
      await sleep(100);
    }

    expect(handledPayload).toBeTruthy();
    expect(handledPayload.testMarker).toBe(markerEmail);

    const logRow = await queryOne(
      `SELECT queue_name, job_id, status FROM job_execution_logs WHERE job_id = $1 ORDER BY started_at DESC LIMIT 1`,
      [String(jobId)]
    );
    expect(logRow).toBeTruthy();
    expect(logRow.status).toBe('completed');
    expect(logRow.queue_name).toBe(QUEUES.NOTIFICATIONS);

    await execute('DELETE FROM scheduled_posts WHERE id = $1', [postRes.id]);
    await stopBoss();
  });

  it('deduplicates singletonKey jobs and moves permanently failing jobs to dead-letter queue', async () => {
    const boss = await startBoss({ supervise: true, schedule: false });

    const singletonQueue = 'test.dlq.target';
    const dlqName = 'test.dlq';
    await boss.createQueue(dlqName, { retentionDays: 7 });
    await boss.createQueue(singletonQueue, {
      retryLimit: 1,
      retryDelay: 1,
      retryBackoff: false,
      deadLetter: dlqName,
      retentionDays: 7
    });

    // Singleton deduplication test
    const firstId = await boss.send(singletonQueue, { step: 1 }, { singletonKey: 'dedup-abc', singletonSeconds: 30, startAfter: 10 });
    const dupId = await boss.send(singletonQueue, { step: 2 }, { singletonKey: 'dedup-abc', singletonSeconds: 30, startAfter: 10 });
    expect(firstId).toBeTruthy();
    expect(dupId).toBeNull();

    // Immediate failing job -> retryLimit: 1 -> deadLetter
    const failingId = await boss.send(singletonQueue, { failAlways: true });
    expect(failingId).toBeTruthy();

    let attempts = 0;
    await registerQueueHandler(boss, singletonQueue, { batchSize: 1, pollingIntervalSeconds: 0.5 }, async (job) => {
      if (job.data?.failAlways) {
        attempts++;
        throw new Error('simulated permanent job failure');
      }
      return { ok: true };
    });

    const deadline = Date.now() + 12000;
    let dlqRow = null;
    while (!dlqRow && Date.now() < deadline) {
      dlqRow = await queryOne(
        `SELECT id, name, state, data FROM "${process.env.PGBOSS_SCHEMA}".job WHERE name = $1 ORDER BY created_on DESC LIMIT 1`,
        [dlqName]
      );
      if (!dlqRow) await sleep(200);
    }

    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(dlqRow).toBeTruthy();
    expect(dlqRow.name).toBe(dlqName);

    const health = await getQueueHealth();
    expect(health.ok).toBe(true);
    expect(Array.isArray(health.queues)).toBe(true);

    await stopBoss();
  });

  it('enforces PostgreSQL session advisory lock exclusivity across concurrent worker instances', async () => {
    const { getPool } = require('../server/config/postgres');
    const lockKey = 7712309;
    const c1 = await getPool().connect();
    const c2 = await getPool().connect();
    try {
      const r1 = await c1.query('SELECT pg_try_advisory_lock($1) AS locked', [lockKey]);
      const r2 = await c2.query('SELECT pg_try_advisory_lock($1) AS locked', [lockKey]);
      expect(r1.rows[0].locked).toBe(true);
      expect(r2.rows[0].locked).toBe(false);
    } finally {
      await c1.query('SELECT pg_advisory_unlock($1)', [lockKey]).catch(() => {});
      c1.release();
      c2.release();
    }
  });
});
