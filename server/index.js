const dns = require('node:dns');
try { dns.setDefaultResultOrder('ipv4first'); } catch {}

const express = require('express');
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

  const app = express();
  app.set('trust proxy', 1);

  // Strict CORS allowlist + Defense-in-depth Security Headers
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
  app.use('/api/upload', uploadLimiter);
  app.use(['/api/copilot', '/api/email/ai'], aiLimiter);
  app.use('/api', enforceApiAuthPolicy);

  // Healthcheck
  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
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

  // Global JSON & Express Error Handler (sanitized against accidental secret leakage)
  app.use((err, req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({ success: false, error: 'Malformed JSON payload' });
    }
    const cleanMsg = safeErrorMessage(err);
    console.error('[ServerError]', cleanMsg);
    res.status(err.status || 500).json({ success: false, error: cleanMsg });
  });

  // Serve uploaded media
  const uploadsDir = path.join(__dirname, '../uploads');
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
  app.use('/uploads', express.static(uploadsDir));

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
    app.use(express.static(clientDist));
    app.use((req, res) => {
      res.sendFile(path.join(clientDist, 'index.html'));
    });
  }

  return app;
}

function initializeSchemas() {
  const { ensureExtendedSchema } = require('./services/schemaUpgrades');
  ensureExtendedSchema();
  const { ensureEmailSchema } = require('./services/emailSchema');
  ensureEmailSchema();
  const { ensureWhatsAppSchema } = require('./services/whatsappSchema');
  ensureWhatsAppSchema();
  const { ensureAuthSchema } = require('./middleware/auth');
  ensureAuthSchema();
  const { ensureWebhookReplaySchema } = require('./middleware/webhookSecurity');
  ensureWebhookReplaySchema();
}

function startServer() {
  const { startScheduler } = require('./services/scheduler');
  const { startTelegramPolling } = require('./services/telegram');

  process.on('uncaughtException', (err) => {
    console.error('[FATAL] Process Uncaught Exception prevented:', safeErrorMessage(err));
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[WARN] Process Unhandled Rejection caught:', safeErrorMessage(reason instanceof Error ? reason : new Error(String(reason))));
  });

  initializeSchemas();
  const app = createApp();
  const PORT = process.env.PORT || 5000;

  startScheduler();
  startTelegramPolling().catch((err) => console.error('[Telegram Poller Error]', safeErrorMessage(err)));

  return app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n=================================================`);
    console.log(`🚀 Social Manager Server running at http://localhost:${PORT}`);
    console.log(`📡 API Endpoints available at http://localhost:${PORT}/api`);
    console.log(`=================================================\n`);
  });
}

if (require.main === module) {
  startServer();
}

module.exports = {
  createApp,
  initializeSchemas,
  startServer
};
