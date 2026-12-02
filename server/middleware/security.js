const crypto = require('node:crypto');
const { sanitizeForLogs } = require('../services/cryptoVault');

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
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Webhook-Secret,X-Hub-Signature-256,X-Telegram-Bot-Api-Secret-Token,X-Retell-Signature,X-Vapi-Secret');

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

const rateLimitStores = new Map();

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

/**
 * In-memory sliding-window rate limiter with per-route bucket isolation.
 */
function createRateLimiter({ name = 'api', windowMs = 60_000, maxRequests = 120, keyFn = null } = {}) {
  const bucketMap = new Map();
  rateLimitStores.set(name, bucketMap);

  return function rateLimiterMiddleware(req, res, next) {
    const resolvedMax = typeof maxRequests === 'function' ? Number(maxRequests()) : Number(maxRequests);
    const limit = Number.isFinite(resolvedMax) && resolvedMax > 0 ? resolvedMax : 120;
    const now = Date.now();
    const rawKey = typeof keyFn === 'function' ? keyFn(req) : `${getClientIp(req)}`;
    const bucketKey = `${name}:${rawKey}`;

    const cutoff = now - windowMs;
    const timestamps = (bucketMap.get(bucketKey) || []).filter((ts) => ts > cutoff);

    if (timestamps.length >= limit) {
      const oldest = timestamps[0] || now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.setHeader('RateLimit-Limit', String(limit));
      res.setHeader('RateLimit-Remaining', '0');
      res.setHeader('RateLimit-Reset', String(retryAfterSec));
      return res.status(429).json({
        success: false,
        error: 'Too many requests. Please wait before retrying.'
      });
    }

    timestamps.push(now);
    bucketMap.set(bucketKey, timestamps);

    // Opportunistic prune so memory remains bounded under sustained traffic
    if (bucketMap.size > 10000) {
      for (const [k, arr] of bucketMap.entries()) {
        if (arr.length === 0 || arr[arr.length - 1] <= cutoff) {
          bucketMap.delete(k);
        }
      }
    }

    res.setHeader('RateLimit-Limit', String(limit));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, limit - timestamps.length)));
    return next();
  };
}

function clearRateLimitBuckets() {
  for (const store of rateLimitStores.values()) {
    store.clear();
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
  clearRateLimitBuckets,
  safeErrorMessage,
  generateRequestId,
  getClientIp
};
