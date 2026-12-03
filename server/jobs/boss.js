const PgBoss = require('pg-boss');
const { resolveConnectionString, query, execute } = require('../config/postgres');
const { logger } = require('../services/logger');
const { QUEUES, QUEUE_DEFINITIONS } = require('./queues');

let bossInstance = null;
let startPromise = null;
let queuesEnsured = false;

function getSchemaName() {
  return process.env.PGBOSS_SCHEMA || 'pgboss';
}

function createPgBossConfig({ supervise = false, schedule = false } = {}) {
  return {
    connectionString: resolveConnectionString(),
    schema: getSchemaName(),
    supervise,
    schedule,
    migrate: true,
    deleteAfterDays: 14,
    archiveCompletedAfterSeconds: 86400
  };
}

async function ensureQueues(boss) {
  if (queuesEnsured) return;
  for (const q of QUEUE_DEFINITIONS) {
    await boss.createQueue(q.name, q.options || {});
  }
  queuesEnsured = true;
}

/**
 * Starts and returns the singleton PgBoss instance.
 * Express API process passes { supervise: false, schedule: false } (producer mode);
 * dedicated background worker passes { supervise: true, schedule: true }.
 */
async function startBoss(options = {}) {
  if (bossInstance) return bossInstance;
  if (startPromise) return startPromise;

  startPromise = (async () => {
    const cfg = createPgBossConfig(options);
    const boss = new PgBoss(cfg);
    boss.on('error', (err) => {
      logger.error('pgboss_error', { error: err?.message || String(err) });
    });

    await boss.start();
    await ensureQueues(boss);
    bossInstance = boss;
    logger.info('pgboss_started', { schema: getSchemaName(), supervise: Boolean(options.supervise), schedule: Boolean(options.schedule) });
    return boss;
  })();

  try {
    return await startPromise;
  } finally {
    startPromise = null;
  }
}

async function getBoss(options = { supervise: false, schedule: false }) {
  return await startBoss(options);
}

async function stopBoss() {
  queuesEnsured = false;
  if (bossInstance) {
    const b = bossInstance;
    bossInstance = null;
    await b.stop({ graceful: true, timeout: 10000 });
    logger.info('pgboss_stopped', {});
  }
}

/**
 * Enqueues a persistent job with automatic queue initialization.
 */
async function enqueueJob(queueName, data = {}, options = {}) {
  const boss = await getBoss({ supervise: false, schedule: false });
  const sendOpts = {
    retryLimit: options.retryLimit,
    retryDelay: options.retryDelay,
    retryBackoff: options.retryBackoff,
    startAfter: options.startAfter,
    singletonKey: options.singletonKey,
    singletonSeconds: options.singletonSeconds,
    priority: options.priority,
    expireInSeconds: options.expireInSeconds
  };
  // Strip undefined options cleanly
  for (const k of Object.keys(sendOpts)) {
    if (sendOpts[k] === undefined) delete sendOpts[k];
  }
  const jobId = await boss.send(queueName, data, sendOpts);
  return jobId;
}

async function recordJobExecution({
  workspaceId = null,
  queueName,
  jobId,
  singletonKey = null,
  status,
  attempt = 1,
  durationMs = 0,
  payloadSummary = {},
  resultSummary = null,
  errorMessage = null
}) {
  try {
    await execute(
      `INSERT INTO job_execution_logs (
        workspace_id, queue_name, job_id, singleton_key, status, attempt,
        duration_ms, payload_summary, result_summary, error_message, finished_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10, CASE WHEN $5 IN ('completed','failed') THEN NOW() ELSE NULL END)`,
      [
        workspaceId || null,
        queueName,
        String(jobId || ''),
        singletonKey,
        status,
        Number(attempt || 1),
        Number(durationMs || 0),
        JSON.stringify(payloadSummary || {}),
        resultSummary ? JSON.stringify(resultSummary) : null,
        errorMessage ? String(errorMessage).slice(0, 1000) : null
      ]
    );
  } catch (err) {
    logger.warn('job_execution_log_write_failed', { queueName, jobId, error: err.message });
  }
}

async function getQueueHealth() {
  const schema = getSchemaName();
  try {
    const queueStats = await query(
      `SELECT name, state, COUNT(*)::int AS count
       FROM "${schema}".job
       GROUP BY name, state
       ORDER BY name, state`
    );
    const workers = await query(
      `SELECT worker_id, hostname, pid, role, status, queues, metrics, started_at, last_heartbeat_at
       FROM worker_heartbeats
       ORDER BY last_heartbeat_at DESC
       LIMIT 20`
    );
    const recentFailures = await query(
      `SELECT id, workspace_id, queue_name, job_id, status, attempt, duration_ms, error_message, started_at, finished_at
       FROM job_execution_logs
       WHERE status = 'failed'
       ORDER BY started_at DESC
       LIMIT 20`
    );
    const retryStats = await query(
      `SELECT queue_name,
              COUNT(*)::int AS total_runs,
              SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END)::int AS completed_runs,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END)::int AS failed_runs,
              SUM(CASE WHEN attempt > 1 THEN 1 ELSE 0 END)::int AS retried_runs,
              ROUND(AVG(duration_ms))::int AS avg_duration_ms
       FROM job_execution_logs
       WHERE started_at >= NOW() - INTERVAL '24 hours'
       GROUP BY queue_name`
    );

    return {
      ok: true,
      schema,
      queues: queueStats,
      workers,
      recentFailures,
      metrics24h: retryStats
    };
  } catch (err) {
    return {
      ok: false,
      schema,
      error: err.message,
      queues: [],
      workers: [],
      recentFailures: [],
      metrics24h: []
    };
  }
}

module.exports = {
  QUEUES,
  startBoss,
  getBoss,
  stopBoss,
  enqueueJob,
  recordJobExecution,
  getQueueHealth
};
