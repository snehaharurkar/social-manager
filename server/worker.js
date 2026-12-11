const dns = require('node:dns');
try { dns.setDefaultResultOrder('ipv4first'); } catch {}

const os = require('node:os');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const { initializeSchemas } = require('./bootstrap/schemas');
const { getPool, execute, query, closePool } = require('./config/postgres');
const { QUEUES, startBoss, stopBoss } = require('./jobs/boss');
const { registerQueueHandler } = require('./jobs/handlers/jobRunner');
const { handleSocialPublishJob } = require('./jobs/handlers/socialPublishHandler');
const { handleCommentSyncJob } = require('./jobs/handlers/commentSyncHandler');
const { handleEmailCampaignJob, handleEmailAutomationJob } = require('./jobs/handlers/emailJobsHandler');
const { handleWhatsAppCampaignJob } = require('./jobs/handlers/whatsappJobsHandler');
const { handleTelegramScheduledJob } = require('./jobs/handlers/telegramJobsHandler');
const { handleCallingCampaignJob } = require('./jobs/handlers/callingJobsHandler');
const { processOutboxEventById, sweepPendingOutboxEvents } = require('./jobs/outboxDispatcher');
const { logger } = require('./services/logger');
const { isHttpPollerEnabled, startTelegramPolling, stopTelegramPolling } = require('./services/telegram');
const { syncAllActiveEmailAccounts, processDueScheduledEmails } = require('./services/emailService');
const { retryNotificationLog } = require('./services/notificationsEngine');
const { startWhatsAppWeb } = require('./services/baileys');
const { handleMissionJob } = require('./jobs/handlers/missionJobsHandler');
const { handleCommentEngagementJob } = require('./jobs/handlers/commentJobsHandler');
const { handleKnowledgeIngestionJob } = require('./services/knowledge/ingestion');
const { recoverStalledMissions } = require('./services/missionRecovery');

const SINGLETON_POLLER_ADVISORY_LOCK_KEY = 7712301;

const WORKER_QUEUES = [
  QUEUES.SOCIAL_PUBLISH,
  QUEUES.COMMENT_SYNC,
  QUEUES.COMMENT_ENGAGEMENT,
  QUEUES.EMAIL_CAMPAIGN,
  QUEUES.EMAIL_AUTOMATION,
  QUEUES.WHATSAPP_CAMPAIGN,
  QUEUES.TELEGRAM_SCHEDULED,
  QUEUES.CALLING_CAMPAIGN,
  QUEUES.FOLLOWUPS,
  QUEUES.NOTIFICATIONS,
  QUEUES.WEBHOOK_OUTBOX,
  QUEUES.OUTBOX_SWEEPER,
  QUEUES.AGENT_MISSIONS,
  QUEUES.KNOWLEDGE_INGESTION
];

function getWorkerId() {
  return process.env.WORKER_ID || `worker-${os.hostname()}-${process.pid}`;
}

async function acquireSingletonPollerLock(workerId) {
  try {
    const client = await getPool().connect();
    const res = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [SINGLETON_POLLER_ADVISORY_LOCK_KEY]);
    if (res.rows[0]?.locked) {
      logger.info('worker_singleton_lock_acquired', { workerId, lockKey: SINGLETON_POLLER_ADVISORY_LOCK_KEY });
      return client;
    }
    client.release();
    logger.info('worker_singleton_lock_held_elsewhere', { workerId, lockKey: SINGLETON_POLLER_ADVISORY_LOCK_KEY });
    return null;
  } catch (err) {
    logger.warn('worker_singleton_lock_error', { workerId, error: err.message });
    return null;
  }
}

async function startSingletonPollers() {
  if (isHttpPollerEnabled()) {
    try {
      global.__telegramPollerOwner = true;
      await startTelegramPolling();
    } catch (err) {
      logger.warn('worker_telegram_poller_error', { error: err.message });
    }
  } else {
    logger.info('worker_telegram_poller_disabled', {
      enableHttpPollerEnv: process.env.ENABLE_HTTP_POLLER ?? null,
      disableWorkerPollersEnv: process.env.DISABLE_WORKER_POLLERS ?? null
    });
  }

  try {
    const activeWaWeb = await query(
      `SELECT id FROM whatsapp_accounts
       WHERE status = 'active' AND connection_type IN ('baileys_qr', 'baileys', 'qr', 'whatsapp_web')`
    );
    for (const row of activeWaWeb) {
      startWhatsAppWeb(row.id).catch((err) => {
        logger.warn('worker_baileys_start_failed', { accountId: row.id, error: err.message });
      });
    }
  } catch (err) {
    logger.warn('worker_baileys_lookup_error', { error: err.message });
  }
}

async function writeHeartbeat(workerId, { status = 'healthy', singletonLeader = false } = {}) {
  try {
    const mem = process.memoryUsage();
    await execute(
      `INSERT INTO worker_heartbeats (worker_id, hostname, pid, role, status, queues, metrics, started_at, last_heartbeat_at)
       VALUES ($1, $2, $3, 'background_worker', $4, $5::jsonb, $6::jsonb, NOW(), NOW())
       ON CONFLICT (worker_id) DO UPDATE SET
         status = EXCLUDED.status,
         queues = EXCLUDED.queues,
         metrics = EXCLUDED.metrics,
         last_heartbeat_at = NOW()`,
      [
        workerId,
        os.hostname(),
        process.pid,
        status,
        JSON.stringify(WORKER_QUEUES),
        JSON.stringify({
          rssMb: Math.round(mem.rss / (1024 * 1024)),
          heapUsedMb: Math.round(mem.heapUsed / (1024 * 1024)),
          uptimeSec: Math.round(process.uptime()),
          singletonLeader
        })
      ]
    );
  } catch (err) {
    logger.warn('worker_heartbeat_failed', { workerId, error: err.message });
  }
}

async function startWorker() {
  const workerId = getWorkerId();
  await initializeSchemas();

  const boss = await startBoss({ supervise: true, schedule: true });

  // Register durable pg-boss workers
  registerQueueHandler(boss, QUEUES.SOCIAL_PUBLISH, { batchSize: 1 }, handleSocialPublishJob);
  registerQueueHandler(boss, QUEUES.COMMENT_SYNC, { batchSize: 1 }, handleCommentSyncJob);
  registerQueueHandler(boss, QUEUES.EMAIL_CAMPAIGN, { batchSize: 1 }, handleEmailCampaignJob);
  registerQueueHandler(boss, QUEUES.EMAIL_AUTOMATION, { batchSize: 1 }, handleEmailAutomationJob);
  registerQueueHandler(boss, QUEUES.WHATSAPP_CAMPAIGN, { batchSize: 1 }, handleWhatsAppCampaignJob);
  registerQueueHandler(boss, QUEUES.TELEGRAM_SCHEDULED, { batchSize: 1 }, handleTelegramScheduledJob);
  registerQueueHandler(boss, QUEUES.CALLING_CAMPAIGN, { batchSize: 1 }, handleCallingCampaignJob);

  registerQueueHandler(boss, QUEUES.WEBHOOK_OUTBOX, { batchSize: 2 }, async (job) => {
    const { outboxId } = job.data || {};
    if (!outboxId) return { skipped: true };
    return await processOutboxEventById(outboxId);
  });

  registerQueueHandler(boss, QUEUES.OUTBOX_SWEEPER, { batchSize: 1 }, async () => {
    const outboxRes = await sweepPendingOutboxEvents({ limit: 50, enqueue: true });
    let emailScheduled = 0;
    try {
      const dueRes = await processDueScheduledEmails();
      emailScheduled = dueRes?.sent || dueRes?.processed || 0;
    } catch {}
    return { ...outboxRes, emailScheduled };
  });

  registerQueueHandler(boss, QUEUES.FOLLOWUPS, { batchSize: 1 }, async (job) => {
    const { type } = job.data || {};
    if (type === 'email_sync') {
      return await syncAllActiveEmailAccounts();
    }
    const em = await handleEmailAutomationJob(job);
    const wa = await handleWhatsAppCampaignJob({ data: {} });
    return { em, wa };
  });

  registerQueueHandler(boss, QUEUES.NOTIFICATIONS, { batchSize: 1 }, async (job) => {
    const { logId, workspaceId } = job.data || {};
    if (logId) {
      return await retryNotificationLog(logId, workspaceId || null);
    }
    return { skipped: true };
  });

  registerQueueHandler(boss, QUEUES.AGENT_MISSIONS, { batchSize: 2 }, handleMissionJob);
  registerQueueHandler(boss, QUEUES.COMMENT_ENGAGEMENT, { batchSize: 2 }, handleCommentEngagementJob);
  registerQueueHandler(boss, QUEUES.KNOWLEDGE_INGESTION, { batchSize: 1 }, handleKnowledgeIngestionJob);

  // Register DB-backed recurring schedules in PostgreSQL via pg-boss
  await boss.schedule(QUEUES.SOCIAL_PUBLISH, '* * * * *', { cronSweep: true }, { tz: 'UTC' });
  await boss.schedule(QUEUES.COMMENT_SYNC, '*/2 * * * *', { cronSweep: true }, { tz: 'UTC' });
  await boss.schedule(QUEUES.COMMENT_ENGAGEMENT, '*/2 * * * *', { cronSweep: true }, { tz: 'UTC' });
  await boss.schedule(QUEUES.EMAIL_AUTOMATION, '* * * * *', { cronSweep: true }, { tz: 'UTC' });
  await boss.schedule(QUEUES.FOLLOWUPS, '*/5 * * * *', { type: 'email_sync' }, { tz: 'UTC' });
  await boss.schedule(QUEUES.WHATSAPP_CAMPAIGN, '* * * * *', { cronSweep: true }, { tz: 'UTC' });
  await boss.schedule(QUEUES.TELEGRAM_SCHEDULED, '* * * * *', { cronSweep: true }, { tz: 'UTC' });
  await boss.schedule(QUEUES.OUTBOX_SWEEPER, '* * * * *', { cronSweep: true }, { tz: 'UTC' });
  await boss.schedule(QUEUES.AGENT_MISSIONS, '*/2 * * * *', { cronSweep: true }, { tz: 'UTC' });

  // Recover any outbox events left pending while workers were offline
  await sweepPendingOutboxEvents({ limit: 50, enqueue: true }).catch((err) => {
    logger.error('worker.outbox.recovery_failed', { error: err.message });
  });

  // Recover any autonomous missions interrupted mid-flight
  await recoverStalledMissions({ staleMinutes: 1, limit: 20, enqueue: true }).catch((err) => {
    logger.error('worker.missions.recovery_failed', { error: err.message });
  });

  // Acquire PostgreSQL advisory lock before starting singleton pollers (Telegram getUpdates / Baileys QR)
  const lockClient = await acquireSingletonPollerLock(workerId);
  const singletonLeader = Boolean(lockClient);
  if (singletonLeader && process.env.DISABLE_WORKER_POLLERS !== 'true') {
    await startSingletonPollers();
  }

  await writeHeartbeat(workerId, { status: 'healthy', singletonLeader });
  const heartbeatInterval = setInterval(() => {
    writeHeartbeat(workerId, { status: 'healthy', singletonLeader }).catch(() => {});
  }, 30_000);
  if (typeof heartbeatInterval.unref === 'function') heartbeatInterval.unref();

  logger.info('worker_ready', { workerId, queues: WORKER_QUEUES.length, singletonLeader });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('worker_shutting_down', { workerId, signal });
    global.__telegramPollerOwner = false;
    clearInterval(heartbeatInterval);
    try { stopTelegramPolling(); } catch {}
    await writeHeartbeat(workerId, { status: 'stopped', singletonLeader: false });
    if (lockClient) {
      try {
        await lockClient.query('SELECT pg_advisory_unlock($1)', [SINGLETON_POLLER_ADVISORY_LOCK_KEY]);
      } catch {}
      try { lockClient.release(); } catch {}
    }
    try { await stopBoss(); } catch {}
    try { await closePool(); } catch {}
  };

  if (require.main === module) {
    process.on('SIGINT', async () => { await shutdown('SIGINT'); process.exit(0); });
    process.on('SIGTERM', async () => { await shutdown('SIGTERM'); process.exit(0); });
  }

  return { workerId, boss, singletonLeader, shutdown };
}

if (require.main === module) {
  startWorker().catch(async (err) => {
    logger.error('worker_fatal_start_error', { error: err.message, stack: err.stack });
    try { await closePool(); } catch {}
    process.exit(1);
  });
}

module.exports = {
  startWorker,
  SINGLETON_POLLER_ADVISORY_LOCK_KEY
};
