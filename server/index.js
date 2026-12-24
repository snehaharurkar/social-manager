const dns = require('node:dns');
try { dns.setDefaultResultOrder('ipv4first'); } catch {}

const express = require('express');
require('./middleware/asyncErrors');
const path = require('node:path');
const fs = require('node:fs');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const {
  strictCorsMiddleware,
  securityHeadersMiddleware,
  createRateLimiter,
  safeErrorMessage
} = require('./middleware/security');
const {
  attachAuthContext,
  enforceApiAuthPolicy
} = require('./middleware/auth');
const { requestLoggerMiddleware, logger } = require('./services/logger');
const { initializeSchemas } = require('./bootstrap/schemas');
const { dbHealthCheck, getPool, closePool } = require('./config/postgres');
const { startBoss, stopBoss } = require('./jobs/boss');
const { storageHealthCheck } = require('./services/mediaStorage');
const { isHttpPollerEnabled, startTelegramPolling, stopTelegramPolling } = require('./services/telegram');

const SINGLETON_POLLER_ADVISORY_LOCK_KEY = 7712301;

function createApp() {
  const authRoutes = require('./routes/auth');
  const channelsRoutes = require('./routes/channels');
  const rulesRoutes = require('./routes/rules');
  const postsRoutes = require('./routes/posts');
  const commentsRoutes = require('./routes/comments');
  const settingsRoutes = require('./routes/settings');
  const uploadRoutes = require('./routes/upload');
  const whatsappRoutes = require('./routes/whatsapp');
  const instagramLeadsRoutes = require('./routes/instagram_leads');
  const telegramRoutes = require('./routes/telegram');
  const callingRoutes = require('./routes/calling');
  const crmRoutes = require('./routes/crm');
  const brandRoutes = require('./routes/brand');
  const analyticsRoutes = require('./routes/analytics');
  const automationsRoutes = require('./routes/automations');
  const copilotRoutes = require('./routes/copilot');
  const notificationsRoutes = require('./routes/notifications');
  const emailRoutes = require('./routes/email');
  const toolsRoutes = require('./routes/tools');
  const missionsRoutes = require('./routes/missions');
  const commentEngagementRoutes = require('./routes/commentEngagement');
  const knowledgeRoutes = require('./routes/knowledge');
  const knowledgeCatalogRoutes = require('./routes/knowledgeCatalog');
  const dailyJobsRoutes = require('./routes/dailyJobs');
  const assistantRoutes = require('./routes/assistant');

  const app = express();
  app.set('trust proxy', 1);

  // Strict CORS allowlist + Defense-in-depth Security Headers + Structured Request Logs
  app.use(requestLoggerMiddleware);
  app.use(strictCorsMiddleware);
  app.use(securityHeadersMiddleware);

  // Bounded body parsers with rawBody preserved for HMAC webhook verification
  app.use(express.json({
    limit: '2mb',
    verify: (req, res, buf) => {
      req.rawBody = buf;
    }
  }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));

  // Tiered rate limiters
  const webhookLimiter = createRateLimiter({
    name: 'webhooks',
    windowMs: 60_000,
    maxRequests: () => Number(process.env.RATE_LIMIT_WEBHOOK_MAX || 240)
  });
  const uploadLimiter = createRateLimiter({
    name: 'uploads',
    windowMs: 60_000,
    maxRequests: () => Number(process.env.RATE_LIMIT_UPLOAD_MAX || 40)
  });
  const aiLimiter = createRateLimiter({
    name: 'ai_endpoints',
    windowMs: 60_000,
    maxRequests: () => Number(process.env.RATE_LIMIT_AI_MAX || 60)
  });
  const apiLimiter = createRateLimiter({
    name: 'api_general',
    windowMs: 60_000,
    maxRequests: () => Number(process.env.RATE_LIMIT_API_MAX || 300),
    keyFn: (req) => req.user?.id || req.ip || 'anon'
  });

  // Attach user context & apply general API security policies
  app.use('/api', attachAuthContext);
  app.use('/api', (req, res, next) => {
    // Dedicated webhook/upload/AI limiters govern those routes independently
    if (/^\/(whatsapp|instagram|telegram|calling)\/webhook|^\/email\/webhooks/i.test(req.path)) {
      return next();
    }
    return apiLimiter(req, res, next);
  });
  app.use(
    ['/api/whatsapp/webhook', '/api/instagram/webhook', '/api/telegram/webhook', '/api/calling/webhook', '/api/email/webhooks'],
    webhookLimiter
  );
  app.use(['/api/upload', '/api/knowledge/documents'], uploadLimiter);
  app.use(['/api/copilot', '/api/email/ai', '/api/whatsapp/ai', '/api/assistant/chat'], aiLimiter);
  app.use('/api', enforceApiAuthPolicy);

  // Healthcheck (PostgreSQL, storage driver, process status)
  app.get('/api/health', async (req, res) => {
    try {
      const [dbHealth, storageHealth] = await Promise.all([
        dbHealthCheck(),
        storageHealthCheck()
      ]);
      const ok = Boolean(dbHealth.ok);
      res.status(ok ? 200 : 503).json({
        status: ok ? 'ok' : 'degraded',
        timestamp: new Date().toISOString(),
        uptimeSeconds: Math.round(process.uptime()),
        database: dbHealth,
        storage: storageHealth
      });
    } catch (err) {
      res.status(503).json({
        status: 'error',
        timestamp: new Date().toISOString(),
        error: safeErrorMessage(err)
      });
    }
  });

  // API Routes
  app.use('/api/auth', authRoutes);
  app.use('/api/channels', channelsRoutes);
  app.use('/api/rules', rulesRoutes);
  app.use('/api/posts', postsRoutes);
  app.use('/api/comments', commentsRoutes);
  app.use('/api/settings', settingsRoutes);
  app.use('/api/upload', uploadRoutes);
  app.use('/api/whatsapp', whatsappRoutes);
  app.use('/api/instagram', instagramLeadsRoutes);
  app.use('/api/telegram', telegramRoutes);
  app.use('/api/calling', callingRoutes);
  app.use('/api/crm', crmRoutes);
  app.use('/api/brand', brandRoutes);
  app.use('/api/analytics', analyticsRoutes);
  app.use('/api/automations', automationsRoutes);
  app.use('/api/copilot', copilotRoutes);
  app.use('/api/notifications', notificationsRoutes);
  app.use('/api/email', emailRoutes);
  app.use('/api/tools', toolsRoutes);
  app.use('/api/missions', missionsRoutes);
  app.use('/api/comment-engagement', commentEngagementRoutes);
  app.use('/api/knowledge', knowledgeRoutes);
  app.use('/api/knowledge-catalog', knowledgeCatalogRoutes);
  app.use('/api/daily-jobs', dailyJobsRoutes);
  app.use('/api/assistant', assistantRoutes);

  // Global JSON & Express Error Handler (sanitized against accidental secret leakage)
  app.use((err, req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({ success: false, error: 'Malformed JSON payload' });
    }
    const cleanMsg = safeErrorMessage(err);
    console.error('[ServerError]', cleanMsg);
    res.status(err.status || 500).json({ success: false, error: cleanMsg });
  });

  // Block public unauthenticated static /uploads access (assets must flow via authenticated /api/upload/assets/:id)
  app.use('/uploads', (req, res) => {
    res.status(401).json({
      success: false,
      error: 'Direct unauthenticated /uploads access is disabled. Use authenticated /api/upload/assets/:id.'
    });
  });

  // Fallback for API routes that do not match: ALWAYS return JSON 404, never index.html!
  app.all('/api/*', (req, res) => {
    res.status(404).json({
      success: false,
      error: `API endpoint not found: ${req.method} ${req.originalUrl}`
    });
  });

  // Serve Vite frontend in production if built
  const clientDist = path.join(__dirname, '..', 'client', 'dist');
  if (fs.existsSync(clientDist)) {
    // Performance: Vite gives assets content-hashed file names, so the browser can keep
    // them for a year instead of re-checking them on every page load. index.html stays
    // uncached so a rebuilt app is picked up straight away.
    app.use(express.static(clientDist, {
      setHeaders(res, filePath) {
        if (/[\\/]assets[\\/]/.test(filePath)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      }
    }));
    app.use((req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(clientDist, 'index.html'));
    });
  }

  return app;
}

async function startServer() {
  process.on('uncaughtException', (err) => {
    logger.error('uncaught_exception', { error: safeErrorMessage(err) });
  });
  process.on('unhandledRejection', (reason) => {
    logger.warn('unhandled_rejection', {
      error: safeErrorMessage(reason instanceof Error ? reason : new Error(String(reason)))
    });
  });

  await initializeSchemas();

  try {
    await startBoss({ supervise: false, schedule: false });
  } catch (err) {
    logger.warn('pgboss_producer_init_deferred', { error: safeErrorMessage(err) });
  }

  const embeddedWorkerEnabled = String(process.env.RUN_EMBEDDED_WORKER || '').toLowerCase() === 'true';
  const httpPollerEnabled = isHttpPollerEnabled();
  logger.info('telegram_poller_startup_check', {
    httpPollerEnabled,
    embeddedWorkerEnabled,
    enableHttpPollerEnv: process.env.ENABLE_HTTP_POLLER ?? null,
    disableWorkerPollersEnv: process.env.DISABLE_WORKER_POLLERS ?? null
  });

  let standalonePollerLockClient = null;
  if (embeddedWorkerEnabled) {
    const { startWorker } = require('./worker');
    await startWorker();
  } else if (httpPollerEnabled) {
    try {
      const client = await getPool().connect();
      const lockRes = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [SINGLETON_POLLER_ADVISORY_LOCK_KEY]);
      if (lockRes.rows[0]?.locked) {
        standalonePollerLockClient = client;
        global.__telegramPollerOwner = true;
        await startTelegramPolling();
      } else {
        client.release();
        logger.info('telegram_poller_skipped', {
          reason: 'singleton_lock_held_elsewhere',
          lockKey: SINGLETON_POLLER_ADVISORY_LOCK_KEY
        });
        console.log('[Telegram Poller] Skipped in HTTP server because singleton worker already holds poller lock.');
      }
    } catch (err) {
      logger.warn('telegram_poller_startup_failed', { error: safeErrorMessage(err) });
      console.warn(`[Telegram Poller] Startup failed: ${safeErrorMessage(err)}`);
    }
  } else {
    console.log('[Telegram Poller] Disabled by environment configuration.');
  }

  const app = createApp();
  const PORT = process.env.PORT || 5000;

  const server = app.listen(PORT, '0.0.0.0', () => {
    logger.info('server_listening', {
      port: PORT,
      embeddedWorker: embeddedWorkerEnabled,
      httpPollerEnabled
    });
    console.log(`\n=================================================`);
    console.log(`🚀 Social Manager Server running at http://localhost:${PORT}`);
    console.log(`📡 API Endpoints available at http://localhost:${PORT}/api`);
    console.log(`=================================================\n`);
  });

  const gracefulShutdown = async (signal) => {
    logger.info('server_shutting_down', { signal });
    global.__telegramPollerOwner = false;
    try { stopTelegramPolling(); } catch {}
    if (standalonePollerLockClient) {
      try {
        await standalonePollerLockClient.query('SELECT pg_advisory_unlock($1)', [SINGLETON_POLLER_ADVISORY_LOCK_KEY]);
      } catch {}
      try { standalonePollerLockClient.release(); } catch {}
      standalonePollerLockClient = null;
    }
    server.close(async () => {
      try { await stopBoss(); } catch {}
      try { await closePool(); } catch {}
      process.exit(0);
    });
  };

  if (require.main === module) {
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  }

  return server;
}

if (require.main === module) {
  startServer().catch(async (err) => {
    logger.error('server_fatal_start', { error: safeErrorMessage(err) });
    try { await closePool(); } catch {}
    process.exit(1);
  });
}

module.exports = {
  createApp,
  initializeSchemas,
  startServer
};
