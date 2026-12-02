const crypto = require('node:crypto');
const { db } = require('../db');

const VALID_ROLES = new Set(['admin', 'operator', 'viewer']);
const SESSION_COOKIE_NAME = 'sm_session';
const SESSION_TTL_SECONDS = 24 * 60 * 60; // 24 hours
const MAX_FAILED_LOGIN_ATTEMPTS = 5;
const LOCKOUT_MS = 5 * 60 * 1000;

let runtimeEphemeralJwtSecret = null;

function getJwtSecret() {
  const configured = (process.env.AUTH_JWT_SECRET || '').trim();
  if (configured) return configured;

  if (process.env.NODE_ENV === 'production') {
    throw new Error('AUTH_JWT_SECRET must be set in production.');
  }
  if (!runtimeEphemeralJwtSecret) {
    runtimeEphemeralJwtSecret = crypto.randomBytes(32).toString('hex');
  }
  return runtimeEphemeralJwtSecret;
}

function isAuthRequired() {
  if (process.env.NODE_ENV === 'production') return true;
  return String(process.env.AUTH_REQUIRED ?? 'true').trim().toLowerCase() !== 'false';
}

function ensureAuthSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'operator',
      workspace_id TEXT NOT NULL DEFAULT 'ws_default',
      password_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      failed_attempts INTEGER NOT NULL DEFAULT 0,
      locked_until DATETIME,
      last_login_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL,
      workspace_id TEXT NOT NULL DEFAULT 'ws_default',
      expires_at INTEGER NOT NULL,
      revoked_at DATETIME,
      ip_address TEXT,
      user_agent TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  bootstrapAdminFromEnv();
}

function hashPassword(plainPassword) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(plainPassword), salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(plainPassword, storedHash) {
  if (!plainPassword || !storedHash || !String(storedHash).startsWith('scrypt$')) return false;
  const parts = String(storedHash).split('$');
  if (parts.length !== 3) return false;
  const [, salt, expectedHex] = parts;
  const actualBuf = crypto.scryptSync(String(plainPassword), salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function bootstrapAdminFromEnv() {
  try {
    const count = db.prepare('SELECT COUNT(*) as c FROM auth_users').get().c;
    const adminPass = (process.env.ADMIN_PASSWORD || '').trim();
    const adminUser = (process.env.ADMIN_USERNAME || 'admin').trim().toLowerCase();

    if (count === 0 && adminPass) {
      db.prepare(`
        INSERT INTO auth_users (id, username, display_name, role, workspace_id, password_hash, status)
        VALUES (?, ?, ?, 'admin', 'ws_default', ?, 'active')
      `).run(
        `usr_${crypto.randomBytes(8).toString('hex')}`,
        adminUser,
        'Workspace Administrator',
        hashPassword(adminPass)
      );
    }
  } catch (err) {
    console.warn('[Auth] Admin bootstrap skipped:', err.message);
  }
}

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64url');
}

function base64UrlDecodeJson(str) {
  return JSON.parse(Buffer.from(str, 'base64url').toString('utf8'));
}

function signSessionToken(payload) {
  const headerB64 = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payloadB64 = base64UrlEncode(JSON.stringify(payload));
  const data = `${headerB64}.${payloadB64}`;
  const sig = crypto.createHmac('sha256', getJwtSecret()).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  const data = `${headerB64}.${payloadB64}`;
  const expectedSig = crypto.createHmac('sha256', getJwtSecret()).update(data).digest('base64url');
  const sigBuf = Buffer.from(sigB64);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const payload = base64UrlDecodeJson(payloadB64);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.exp || payload.exp < nowSec) return null;
    if (!payload.jti || !payload.sub) return null;
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const header = req.headers?.cookie;
  const cookies = {};
  if (!header || typeof header !== 'string') return cookies;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      cookies[key] = decodeURIComponent(val);
    } catch {
      cookies[key] = val;
    }
  }
  return cookies;
}

function extractTokenFromRequest(req) {
  const authHeader = req.headers?.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE_NAME]) {
    return cookies[SESSION_COOKIE_NAME];
  }
  return null;
}

function setSessionCookie(res, token, req) {
  const isHttps = req.secure || req.get('x-forwarded-proto') === 'https';
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${SESSION_TTL_SECONDS}`
  ];
  if (isHttps) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res, req) {
  const isHttps = req.secure || req.get('x-forwarded-proto') === 'https';
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=0'
  ];
  if (isHttps) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function createUserSession(user, req) {
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = nowSec + SESSION_TTL_SECONDS;
  const sessionId = `sess_${crypto.randomBytes(16).toString('hex')}`;

  db.prepare(`
    INSERT INTO auth_sessions (id, user_id, role, workspace_id, expires_at, ip_address, user_agent)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    sessionId,
    user.id,
    user.role,
    user.workspace_id || 'ws_default',
    exp,
    req.ip || null,
    String(req.get('user-agent') || '').slice(0, 200)
  );

  const token = signSessionToken({
    sub: user.id,
    username: user.username,
    role: user.role,
    workspaceId: user.workspace_id || 'ws_default',
    jti: sessionId,
    iat: nowSec,
    exp
  });

  return { token, sessionId, expiresAt: exp };
}

function attachAuthContext(req, res, next) {
  ensureAuthSchema();
  req.user = null;

  const rawToken = extractTokenFromRequest(req);
  if (!rawToken) return next();

  const payload = verifySessionToken(rawToken);
  if (!payload) return next();

  try {
    const sess = db.prepare('SELECT id, user_id, revoked_at, expires_at FROM auth_sessions WHERE id = ?').get(payload.jti);
    if (!sess || sess.revoked_at || sess.expires_at < Math.floor(Date.now() / 1000)) {
      return next();
    }

    const user = db.prepare('SELECT id, username, display_name, role, workspace_id, status FROM auth_users WHERE id = ?').get(payload.sub);
    if (!user || user.status !== 'active') {
      return next();
    }

    req.user = {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      role: user.role,
      workspaceId: user.workspace_id || 'ws_default',
      sessionId: sess.id
    };
  } catch {}
  return next();
}

function requireAuth(req, res, next) {
  if (!isAuthRequired()) {
    if (!req.user) {
      req.user = { id: 'legacy_dev', username: 'dev', displayName: 'Dev Bypass', role: 'admin', workspaceId: 'ws_default' };
    }
    return next();
  }
  if (!req.user) {
    return res.status(401).json({ success: false, error: 'Authentication required' });
  }
  return next();
}

function requireRole(...allowedRoles) {
  const roleSet = new Set(allowedRoles);
  return (req, res, next) => {
    if (!isAuthRequired()) {
      return next();
    }
    if (!req.user) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    if (!roleSet.has(req.user.role)) {
      return res.status(403).json({ success: false, error: 'Insufficient permissions for this action' });
    }
    return next();
  };
}

/**
 * Matches paths that must remain reachable externally without a browser session:
 * - Healthcheck & Auth endpoints
 * - OAuth provider callbacks (protected by HMAC-signed nonces)
 * - Inbound webhooks (protected by webhook HMAC signature & replay protection)
 * - Email recipient tracking pixels, click redirects & unsubscribe links
 */
function isPublicApiEndpoint(req) {
  const path = req.path || '/';
  const method = req.method.toUpperCase();

  if (path === '/health') return true;
  if (path === '/auth/login' || path === '/auth/logout' || path === '/auth/session' || path === '/auth/setup') return true;

  // External OAuth redirect callbacks (HMAC+nonce state validated inside handler)
  if (method === 'GET' && /^\/auth\/(youtube|instagram|gmail|outlook)\/callback$/.test(path)) {
    return true;
  }

  // External signed / verified webhooks
  if (path === '/whatsapp/webhook' && (method === 'GET' || method === 'POST')) return true;
  if (path === '/instagram/webhook' && (method === 'GET' || method === 'POST')) return true;
  if (/^\/telegram\/webhook(\/[^/]+)?$/.test(path) && method === 'POST') return true;
  if (/^\/calling\/webhook(\/[^/]+)?$/.test(path) && method === 'POST') return true;
  if (/^\/email\/webhooks(\/[^/]+)?$/.test(path) && method === 'POST') return true;

  // Email recipient public compliance / tracking links
  if (method === 'GET' && /^\/email\/track\/(open|click)\/[^/]+$/.test(path)) return true;
  if (/^\/email\/unsubscribe(\/[^/]+)?$/.test(path) && (method === 'GET' || method === 'POST')) return true;

  return false;
}

/**
 * Centralized default-deny API policy enforcing Authentication + RBAC across all routes.
 */
function enforceApiAuthPolicy(req, res, next) {
  if (!isAuthRequired()) return next();
  if (isPublicApiEndpoint(req)) return next();

  if (!req.user) {
    return res.status(401).json({
      success: false,
      error: 'Authentication required. Please sign in.'
    });
  }

  const p = req.path || '/';
  const method = req.method.toUpperCase();
  const role = req.user.role;

  // Admin-only routes: global settings, user management, account deletions & credential saves
  const isAdminOnly =
    p.startsWith('/settings') ||
    p.startsWith('/auth/users') ||
    (method === 'POST' && /^\/(calling|telegram|whatsapp|email)\/settings/.test(p)) ||
    (method === 'POST' && p.startsWith('/email/gmail/config')) ||
    (method === 'DELETE' && /^\/(channels|whatsapp\/accounts|email\/accounts)/.test(p));

  if (isAdminOnly && role !== 'admin') {
    return res.status(403).json({
      success: false,
      error: 'Administrator privileges are required for this operation.'
    });
  }

  // Mutating operations require at least 'operator' (viewer is strictly read-only)
  const isWriteMethod = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
  if (isWriteMethod && role !== 'admin' && role !== 'operator') {
    return res.status(403).json({
      success: false,
      error: 'Read-only viewer role cannot perform write or publish operations.'
    });
  }

  return next();
}

module.exports = {
  VALID_ROLES,
  SESSION_COOKIE_NAME,
  MAX_FAILED_LOGIN_ATTEMPTS,
  LOCKOUT_MS,
  ensureAuthSchema,
  hashPassword,
  verifyPassword,
  bootstrapAdminFromEnv,
  signSessionToken,
  verifySessionToken,
  setSessionCookie,
  clearSessionCookie,
  createUserSession,
  attachAuthContext,
  requireAuth,
  requireRole,
  isAuthRequired,
  isPublicApiEndpoint,
  enforceApiAuthPolicy
};
