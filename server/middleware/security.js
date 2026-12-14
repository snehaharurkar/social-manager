const crypto = require('node:crypto');
const { sanitizeForLogs } = require('../services/cryptoVault');
const { queryOne, execute } = require('../config/postgres');

function getAllowedOrigins() {
  const configured = [];

  const envList = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  configured.push(...envList);

  if (process.env.CLIENT_APP_URL) {
    configured.push(String(process.env.CLIENT_APP_URL).trim().replace(/\/+$/, ''));
  }

  if (process.env.BACKEND_PUBLIC_URL) {
    configured.push(String(process.env.BACKEND_PUBLIC_URL).trim().replace(/\/+$/, ''));
  }

  // Strictly scoped local development origins (never wildcard domains)
  if (process.env.NODE_ENV !== 'production') {
    configured.push(
      'http://localhost:5000',
      'http://127.0.0.1:5000',
      'http://localhost:5173',
      'http://127.0.0.1:5173',
      'http://localhost:3000',
      'http://127.0.0.1:3000',
      'http://localhost:4173',
      'http://127.0.0.1:4173'
    );
  }

  return new Set(configured.filter(Boolean));
}

function isOriginAllowed(origin) {
  if (!origin) return true; // Same-origin / non-browser curl / server-to-server requests
  const cleanOrigin = String(origin).trim().replace(/\/+$/, '');
  const allowlist = getAllowedOrigins();
  return allowlist.has(cleanOrigin);
}

/**
 * Explicit CORS allowlist enforcement — rejects untrusted origins with HTTP 403
 * and never accepts wildcard domains like *.netlify.app.
 */
function strictCorsMiddleware(req, res, next) {
  const origin = req.headers.origin;
  if (!origin) {
    return next();
  }

  if (!isOriginAllowed(origin)) {
    return res.status(403).json({
      success: false,
      error: 'Origin not allowed by CORS policy'
    });
  }

  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-CSRF-Token,X-API-Key,X-Workspace-Id,X-Webhook-Secret,X-Hub-Signature-256,X-Telegram-Bot-Api-Secret-Token,X-Retell-Signature,X-Vapi-Secret');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  return next();
}

/**
 * Defense-in-depth HTTP security headers.
 */
function securityHeadersMiddleware(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; media-src 'self' data: blob: https:; connect-src 'self' https://graph.facebook.com https://accounts.google.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  );
  if (req.secure || req.get('x-forwarded-proto') === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

let rateLimitTableEnsured = false;

async function ensureRateLimitTable() {
  if (rateLimitTableEnsured) return;
  await execute(`
    CREATE TABLE IF NOT EXISTS rate_limit_buckets (
      bucket_key TEXT PRIMARY KEY,
      category TEXT NOT NULL DEFAULT 'api_general',
      workspace_id UUID NULL,
      hits INTEGER NOT NULL DEFAULT 1,
      window_reset_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  rateLimitTableEnsured = true;
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

/**
 * Atomically increments and evaluates a persistent PostgreSQL rate-limit bucket.
 */
async function consumeRateLimit({
  bucketKey,
  category = 'api_general',
  workspaceId = null,
  windowMs = 60_000,
  maxRequests = 120,
  cost = 1
} = {}) {
  const cleanKey = String(bucketKey || `${category}:global`).slice(0, 240);
  const limit = Math.max(1, Number.isFinite(Number(maxRequests)) ? Number(maxRequests) : 120);
  const winMs = Math.max(1000, Math.round(Number(windowMs) || 60_000));
  const delta = Math.max(1, Math.round(Number(cost) || 1));
  const wsUuid = workspaceId && /^[0-9a-f-]{36}$/i.test(String(workspaceId)) ? String(workspaceId) : null;

  await ensureRateLimitTable();

  if (Math.random() < 0.02) {
    execute("DELETE FROM rate_limit_buckets WHERE window_reset_at < NOW() - INTERVAL '5 minutes'").catch(() => {});
  }

  const row = await queryOne(
    `INSERT INTO rate_limit_buckets (bucket_key, category, workspace_id, hits, window_reset_at, updated_at)
     VALUES ($1, $2, $3, $4, NOW() + ($5::bigint * INTERVAL '1 millisecond'), NOW())
     ON CONFLICT (bucket_key) DO UPDATE SET
       hits = CASE
         WHEN rate_limit_buckets.window_reset_at <= NOW() THEN $4
         ELSE rate_limit_buckets.hits + $4
       END,
       category = EXCLUDED.category,
       workspace_id = COALESCE(EXCLUDED.workspace_id, rate_limit_buckets.workspace_id),
       window_reset_at = CASE
         WHEN rate_limit_buckets.window_reset_at <= NOW() THEN NOW() + ($5::bigint * INTERVAL '1 millisecond')
         ELSE rate_limit_buckets.window_reset_at
       END,
       updated_at = NOW()
     RETURNING hits, EXTRACT(EPOCH FROM window_reset_at) AS reset_epoch_sec`,
    [cleanKey, String(category || 'api_general').slice(0, 80), wsUuid, delta, winMs]
  );

  const hits = Number(row?.hits || 1);
  const resetEpochSec = Number(row?.reset_epoch_sec || Math.floor((Date.now() + winMs) / 1000));
  const retryAfterSec = Math.max(1, Math.ceil(resetEpochSec - Date.now() / 1000));
  const allowed = hits <= limit;

  return {
    allowed,
    hits,
    limit,
    remaining: Math.max(0, limit - hits),
    retryAfterSec
  };
}

/**
 * Reusable workspace budget / quota gate (e.g., autonomous agent steps, LLM tokens, outbound calls).
 */
async function consumeBudgetQuota({
  workspaceId,
  scope = 'autonomous_execution',
  maxUnits = 100,
  windowMs = 3_600_000,
  cost = 1
} = {}) {
  const wsId = String(workspaceId || 'default').trim();
  return consumeRateLimit({
    bucketKey: `quota:${scope}:${wsId}`,
    category: `quota:${scope}`,
    workspaceId: wsId,
    windowMs,
    maxRequests: maxUnits,
    cost
  });
}

/**
 * Persistent PostgreSQL sliding-window rate limiter with per-route bucket isolation.
 */
function createRateLimiter({ name = 'api', windowMs = 60_000, maxRequests = 120, keyFn = null } = {}) {
  return function rateLimiterMiddleware(req, res, next) {
    (async () => {
      const resolvedMax = typeof maxRequests === 'function' ? Number(maxRequests(req)) : Number(maxRequests);
      const limit = Number.isFinite(resolvedMax) && resolvedMax > 0 ? resolvedMax : 120;
      const resolvedWindowMs = typeof windowMs === 'function' ? Number(windowMs(req)) : Number(windowMs);
      const rawKey = typeof keyFn === 'function' ? keyFn(req) : `${getClientIp(req)}`;
      const wsScope = req.user?.workspaceId || 'anon';
      const bucketKey = `${name}:${wsScope}:${rawKey}`;

      const decision = await consumeRateLimit({
        bucketKey,
        category: name,
        workspaceId: req.user?.workspaceId || null,
        windowMs: resolvedWindowMs,
        maxRequests: limit
      });

      res.setHeader('RateLimit-Limit', String(decision.limit));
      res.setHeader('RateLimit-Remaining', String(decision.remaining));
      res.setHeader('RateLimit-Reset', String(decision.retryAfterSec));

      if (!decision.allowed) {
        res.setHeader('Retry-After', String(decision.retryAfterSec));
        return res.status(429).json({
          success: false,
          error: 'Too many requests. Please wait before retrying.'
        });
      }

      return next();
    })().catch((err) => {
      // Never crash request pipeline if DB connection is temporarily resetting
      console.error(`[RateLimit:${name}] Storage error:`, err.message);
      next();
    });
  };
}

async function clearRateLimitBuckets(category = null) {
  await ensureRateLimitTable();
  if (category) {
    await execute('DELETE FROM rate_limit_buckets WHERE category = $1', [String(category)]);
  } else {
    await execute('DELETE FROM rate_limit_buckets');
  }
}

function safeErrorMessage(err, fallback = 'Internal Server Error') {
  const raw = err?.message ? String(err.message) : fallback;
  return sanitizeForLogs(raw);
}

function generateRequestId() {
  return crypto.randomBytes(8).toString('hex');
}

module.exports = {
  getAllowedOrigins,
  isOriginAllowed,
  strictCorsMiddleware,
  securityHeadersMiddleware,
  createRateLimiter,
  consumeRateLimit,
  consumeBudgetQuota,
  clearRateLimitBuckets,
  safeErrorMessage,
  generateRequestId,
  getClientIp
};
