const crypto = require('node:crypto');
const argon2 = require('argon2');
const { query, queryOne, execute, withTransaction } = require('../config/postgres');
const { runMigrations } = require('../db/migrator');
const { DEFAULT_WORKSPACE_ID, runWithContext } = require('../services/requestContext');
const { seedWorkspaceDefaults } = require('../db');
const { verifySignedAssetQuery } = require('../services/pathSecurity');
const { getClientIp } = require('./security');

const VALID_ROLES = new Set(['owner', 'admin', 'member', 'operator', 'viewer']);
const DEFAULT_ROLE_PERMISSIONS = {
  owner: ['*'],
  admin: ['*'],
  member: ['read:*', 'write:content', 'write:crm', 'write:messaging', 'write:calling', 'write:automations', 'run:copilot'],
  operator: ['read:*', 'write:content', 'write:crm', 'write:messaging', 'write:calling', 'write:automations', 'run:copilot'],
  viewer: ['read:*']
};
const ROLE_UUIDS = {
  admin: '10000000-0000-4000-8000-000000000001',
  operator: '10000000-0000-4000-8000-000000000002',
  viewer: '10000000-0000-4000-8000-000000000003',
  owner: '10000000-0000-4000-8000-000000000004',
  member: '10000000-0000-4000-8000-000000000005'
};

const SESSION_COOKIE_NAME = 'sm_session';
const CSRF_COOKIE_NAME = 'sm_csrf';
const SESSION_TTL_SECONDS = 24 * 60 * 60; // 24 hours
const REMEMBER_ME_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const MAX_FAILED_LOGIN_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes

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

async function hashPassword(plainPassword) {
  return argon2.hash(String(plainPassword), {
    type: argon2.argon2id,
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 1
  });
}

async function verifyPassword(plainPassword, storedHash) {
  if (!plainPassword || !storedHash) return false;
  const hashStr = String(storedHash);
  if (hashStr.startsWith('$argon2')) {
    try {
      return await argon2.verify(hashStr, String(plainPassword));
    } catch {
      return false;
    }
  }
  if (hashStr.startsWith('scrypt$')) {
    const parts = hashStr.split('$');
    if (parts.length !== 3) return false;
    const [, salt, expectedHex] = parts;
    try {
      const actualBuf = crypto.scryptSync(String(plainPassword), salt, 64);
      const expectedBuf = Buffer.from(expectedHex, 'hex');
      if (actualBuf.length !== expectedBuf.length) return false;
      return crypto.timingSafeEqual(actualBuf, expectedBuf);
    } catch {
      return false;
    }
  }
  return false;
}

function needsPasswordRehash(storedHash) {
  return !String(storedHash || '').startsWith('$argon2id$');
}

function hashTokenSha256(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

function hashApiKey(rawKey) {
  return hashTokenSha256(rawKey);
}

function maskEmail(email) {
  const clean = String(email || '').trim().toLowerCase();
  const at = clean.indexOf('@');
  if (at <= 1) return clean ? '***' : null;
  const local = clean.slice(0, at);
  const domain = clean.slice(at + 1);
  return `${local[0]}***${local.length > 2 ? local[local.length - 1] : ''}@${domain}`;
}

async function logAuthAudit({
  userId = null,
  workspaceId = null,
  eventType,
  status = 'success',
  email = null,
  req = null,
  metadata = {}
} = {}) {
  try {
    const ip = req ? getClientIp(req) : null;
    const ua = req ? String(req.get?.('user-agent') || '').slice(0, 200) : null;
    await execute(
      `INSERT INTO auth_audit_logs (user_id, workspace_id, event_type, status, email_masked, ip_address, user_agent, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [
        userId || null,
        workspaceId || null,
        String(eventType || 'auth_event'),
        String(status || 'info'),
        email ? maskEmail(email) : null,
        ip,
        ua,
        JSON.stringify(metadata || {})
      ]
    );
  } catch {
    // Audit logging must not crash auth flow if table isn't initialized yet
  }
}

async function bootstrapAdminFromEnv() {
  try {
    const countRow = await queryOne('SELECT COUNT(*) AS c FROM auth_users');
    const count = Number(countRow?.c || 0);
    const adminPass = (process.env.ADMIN_PASSWORD || '').trim();
    const adminUser = (process.env.ADMIN_USERNAME || 'admin').trim().toLowerCase();
    const adminEmail = (process.env.ADMIN_EMAIL || '').trim().toLowerCase() || null;

    if (count === 0 && adminPass) {
      const pwHash = await hashPassword(adminPass);
      let createdId = null;
      await withTransaction(async (tx) => {
        await tx.execute(
          `INSERT INTO workspaces (id, slug, name, plan, status)
           VALUES ($1, 'default', 'Default Workspace', 'pro', 'active')
           ON CONFLICT (id) DO NOTHING`,
          [DEFAULT_WORKSPACE_ID]
        );
        const insertedUser = await tx.queryOne(
          `INSERT INTO auth_users (
             username, email, display_name, role, workspace_id, password_hash, status,
             email_verified, email_verified_at, is_super_admin
           )
           VALUES ($1, $2, 'Global Administrator', 'admin', $3, $4, 'active', TRUE, NOW(), TRUE)
           RETURNING id`,
          [adminUser, adminEmail, DEFAULT_WORKSPACE_ID, pwHash]
        );
        createdId = insertedUser.id;
        await tx.execute(
          `UPDATE workspaces SET owner_user_id = COALESCE(owner_user_id, $1) WHERE id = $2`,
          [insertedUser.id, DEFAULT_WORKSPACE_ID]
        );
        await tx.execute(
          `INSERT INTO workspace_members (workspace_id, user_id, role_id, role_name, status)
           VALUES ($1, $2, $3, 'admin', 'active')
           ON CONFLICT (workspace_id, user_id) DO NOTHING`,
          [DEFAULT_WORKSPACE_ID, insertedUser.id, ROLE_UUIDS.admin]
        );
      });
      await seedWorkspaceDefaults(DEFAULT_WORKSPACE_ID);
      await logAuthAudit({
        userId: createdId,
        workspaceId: DEFAULT_WORKSPACE_ID,
        eventType: 'super_admin_bootstrap',
        status: 'success',
        email: adminEmail,
        metadata: { source: 'env' }
      });
    }
  } catch (err) {
    console.warn('[Auth] Admin bootstrap skipped:', err.message);
  }
}

async function ensureAuthSchema() {
  await runMigrations();
  await bootstrapAdminFromEnv();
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
  const apiKeyHeader = req.headers?.['x-api-key'];
  if (typeof apiKeyHeader === 'string' && apiKeyHeader.trim().startsWith('smk_')) {
    return { type: 'api_key', source: 'api_key', value: apiKeyHeader.trim() };
  }
  const authHeader = req.headers?.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token.startsWith('smk_')) {
      return { type: 'api_key', source: 'api_key', value: token };
    }
    return { type: 'jwt', source: 'bearer', value: token };
  }
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE_NAME]) {
    return { type: 'jwt', source: 'cookie', value: cookies[SESSION_COOKIE_NAME] };
  }
  return null;
}

function isSecureCookieRequest(req) {
  if (String(process.env.COOKIE_SECURE || '').toLowerCase() === 'true') return true;
  if (req?.secure || req?.get?.('x-forwarded-proto') === 'https') return true;
  if (process.env.NODE_ENV === 'production' && String(process.env.CLIENT_APP_URL || '').startsWith('https://')) {
    return true;
  }
  return false;
}

function setSessionCookies(res, token, csrfToken, req, { ttlSeconds = SESSION_TTL_SECONDS } = {}) {
  const secure = isSecureCookieRequest(req);
  const ttl = Math.max(60, Number(ttlSeconds || SESSION_TTL_SECONDS));
  const commonFlags = ['SameSite=Lax', 'Path=/', `Max-Age=${ttl}`];
  if (secure) commonFlags.push('Secure');

  const sessionCookie = [`${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`, 'HttpOnly', ...commonFlags].join('; ');
  const cookiesOut = [sessionCookie];
  if (csrfToken) {
    const csrfCookie = [`${CSRF_COOKIE_NAME}=${encodeURIComponent(csrfToken)}`, ...commonFlags].join('; ');
    cookiesOut.push(csrfCookie);
  }
  res.setHeader('Set-Cookie', cookiesOut);
}

function setSessionCookie(res, token, req, opts = {}) {
  return setSessionCookies(res, token, opts.csrfToken || null, req, opts);
}

function clearSessionCookies(res, req) {
  const secure = isSecureCookieRequest(req);
  const commonFlags = ['SameSite=Lax', 'Path=/', 'Max-Age=0'];
  if (secure) commonFlags.push('Secure');

  res.setHeader('Set-Cookie', [
    [`${SESSION_COOKIE_NAME}=`, 'HttpOnly', ...commonFlags].join('; '),
    [`${CSRF_COOKIE_NAME}=`, ...commonFlags].join('; ')
  ]);
}

function clearSessionCookie(res, req) {
  return clearSessionCookies(res, req);
}

async function revokeAllUserSessions(userId, exceptSessionId = null) {
  if (!userId) return;
  if (exceptSessionId) {
    await execute(
      `UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL AND id <> $2`,
      [userId, exceptSessionId]
    );
  } else {
    await execute(
      `UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId]
    );
  }
}

async function createUserSession(
  user,
  req,
  overrideWorkspaceId = null,
  overrideRoleName = null,
  { rememberMe = false, revokeSessionId = null } = {}
) {
  if (revokeSessionId) {
    await execute('UPDATE auth_sessions SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL', [revokeSessionId]).catch(() => {});
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const ttlSeconds = rememberMe ? REMEMBER_ME_TTL_SECONDS : SESSION_TTL_SECONDS;
  const expSec = nowSec + ttlSeconds;
  const expiresAtIso = new Date(expSec * 1000).toISOString();
  const targetWorkspaceId = overrideWorkspaceId || user.workspace_id || DEFAULT_WORKSPACE_ID;

  let effectiveRole = overrideRoleName || user.role || 'member';
  const membership = await queryOne(
    `SELECT role_name, status FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`,
    [targetWorkspaceId, user.id]
  );
  if (membership) {
    if (membership.status !== 'active') {
      throw new Error('Workspace membership is suspended.');
    }
    effectiveRole = membership.role_name;
  }

  const sessionId = crypto.randomUUID();
  const csrfToken = crypto.randomBytes(24).toString('hex');
  const csrfTokenHash = hashTokenSha256(csrfToken);

  await execute(
    `INSERT INTO auth_sessions (
       id, user_id, role, workspace_id, expires_at, ip_address, user_agent, remember_me, csrf_token_hash, last_seen_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())`,
    [
      sessionId,
      user.id,
      effectiveRole,
      targetWorkspaceId,
      expiresAtIso,
      req ? getClientIp(req) : null,
      req ? String(req.get?.('user-agent') || '').slice(0, 200) : '',
      Boolean(rememberMe),
      csrfTokenHash
    ]
  );

  const token = signSessionToken({
    sub: user.id,
    username: user.username,
    role: effectiveRole,
    workspaceId: targetWorkspaceId,
    jti: sessionId,
    iat: nowSec,
    exp: expSec
  });

  return {
    token,
    csrfToken,
    sessionId,
    expiresAt: expSec,
    ttlSeconds,
    rememberMe: Boolean(rememberMe),
    workspaceId: targetWorkspaceId,
    role: effectiveRole
  };
}

function parsePermissionArray(raw, fallback = null) {
  if (Array.isArray(raw)) return raw.map((p) => String(p).trim()).filter(Boolean);
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map((p) => String(p).trim()).filter(Boolean);
    } catch {}
  }
  return fallback;
}

function matchPermissionList(grantedList, requiredPermission) {
  if (!Array.isArray(grantedList) || grantedList.length === 0) return false;
  for (const grant of grantedList) {
    if (grant === '*' || grant === requiredPermission) return true;
    if (grant.endsWith(':*')) {
      const prefix = grant.slice(0, -1);
      if (requiredPermission.startsWith(prefix)) return true;
    }
  }
  return false;
}

function hasPermission(user, requiredPermission) {
  if (!user || !requiredPermission) return false;
  const rolePerms = Array.isArray(user.permissions)
    ? user.permissions
    : (DEFAULT_ROLE_PERMISSIONS[user.role] || []);
  if (!matchPermissionList(rolePerms, requiredPermission)) {
    return false;
  }
  if (Array.isArray(user.scopes) && user.scopes.length > 0) {
    return matchPermissionList(user.scopes, requiredPermission);
  }
  return true;
}

function attachAuthContext(req, res, next) {
  (async () => {
    await ensureAuthSchema();
    req.user = null;

    const extracted = extractTokenFromRequest(req);
    if (!extracted) {
      return next();
    }

    if (extracted.type === 'api_key') {
      const keyHash = hashApiKey(extracted.value);
      const apiKeyRow = await queryOne(
        `SELECT k.id, k.workspace_id, k.user_id, k.role_name, k.scopes, k.expires_at, k.revoked_at,
                w.status AS workspace_status,
                r.permissions AS role_permissions
         FROM api_keys k
         JOIN workspaces w ON w.id = k.workspace_id
         LEFT JOIN roles r ON LOWER(r.name) = LOWER(k.role_name)
         WHERE k.key_hash = $1
         LIMIT 1`,
        [keyHash]
      );
      if (!apiKeyRow || apiKeyRow.revoked_at || apiKeyRow.workspace_status !== 'active') {
        return next();
      }
      if (apiKeyRow.expires_at && new Date(apiKeyRow.expires_at).getTime() < Date.now()) {
        return next();
      }
      await execute('UPDATE api_keys SET last_used_at = NOW() WHERE id = $1', [apiKeyRow.id]).catch(() => {});
      const rolePerms = parsePermissionArray(apiKeyRow.role_permissions, DEFAULT_ROLE_PERMISSIONS[apiKeyRow.role_name] || []);
      const keyScopes = parsePermissionArray(apiKeyRow.scopes, []);
      req.user = {
        id: apiKeyRow.user_id || `apikey:${apiKeyRow.id}`,
        username: `apikey:${apiKeyRow.id.slice(0, 8)}`,
        email: null,
        displayName: 'Workspace API Key',
        role: apiKeyRow.role_name,
        permissions: rolePerms,
        scopes: keyScopes,
        workspaceId: apiKeyRow.workspace_id,
        apiKeyId: apiKeyRow.id,
        authType: 'api_key',
        authSource: 'api_key',
        emailVerified: true,
        isSuperAdmin: false
      };
      return runWithContext({ workspaceId: req.user.workspaceId, userId: req.user.id, requestId: req.requestId }, () => next());
    }

    const payload = verifySessionToken(extracted.value);
    if (!payload) return next();

    const sess = await queryOne(
      `SELECT id, user_id, workspace_id, role, revoked_at, expires_at, csrf_token_hash, remember_me, created_at
       FROM auth_sessions
       WHERE id::text = $1 OR legacy_id = $1`,
      [String(payload.jti)]
    );
    if (!sess || sess.revoked_at || new Date(sess.expires_at).getTime() < Date.now()) {
      return next();
    }

    const user = await queryOne(
      `SELECT id, username, email, display_name, role, workspace_id, status,
              email_verified, is_super_admin, password_changed_at, timezone, avatar_url
       FROM auth_users WHERE id::text = $1 OR legacy_id = $1`,
      [String(payload.sub)]
    );
    if (!user || user.status !== 'active') {
      return next();
    }

    if (user.password_changed_at && new Date(user.password_changed_at).getTime() > new Date(sess.created_at).getTime() + 1000) {
      return next();
    }

    const targetWsId = payload.workspaceId || sess.workspace_id || user.workspace_id || DEFAULT_WORKSPACE_ID;
    const membership = await queryOne(
      `SELECT m.role_name, m.status AS member_status, w.status AS workspace_status, w.name AS workspace_name,
              r.permissions AS role_permissions
       FROM workspace_members m
       JOIN workspaces w ON w.id = m.workspace_id
       LEFT JOIN roles r ON r.id = m.role_id OR LOWER(r.name) = LOWER(m.role_name)
       WHERE m.workspace_id = $1 AND m.user_id = $2
       LIMIT 1`,
      [targetWsId, user.id]
    );
    if (!membership || membership.member_status !== 'active' || membership.workspace_status !== 'active') {
      return next();
    }

    execute('UPDATE auth_sessions SET last_seen_at = NOW() WHERE id = $1 AND last_seen_at < NOW() - INTERVAL \'1 minute\'', [sess.id]).catch(() => {});

    const rolePerms = parsePermissionArray(membership.role_permissions, DEFAULT_ROLE_PERMISSIONS[membership.role_name] || []);
    req.user = {
      id: user.id,
      username: user.username,
      email: user.email || null,
      displayName: user.display_name,
      role: membership.role_name,
      permissions: rolePerms,
      scopes: null,
      workspaceId: targetWsId,
      workspaceName: membership.workspace_name || null,
      sessionId: sess.id,
      csrfTokenHash: sess.csrf_token_hash || null,
      rememberMe: Boolean(sess.remember_me),
      emailVerified: Boolean(user.email_verified),
      isSuperAdmin: Boolean(user.is_super_admin),
      timezone: user.timezone || 'UTC',
      avatarUrl: user.avatar_url || null,
      authType: 'jwt',
      authSource: extracted.source
    };

    return runWithContext({ workspaceId: req.user.workspaceId, userId: req.user.id, requestId: req.requestId }, () => next());
  })().catch(next);
}

function requireAuth(req, res, next) {
  if (!isAuthRequired()) {
    if (!req.user) {
      req.user = {
        id: 'legacy_dev',
        username: 'dev',
        displayName: 'Dev Bypass',
        role: 'owner',
        workspaceId: DEFAULT_WORKSPACE_ID,
        emailVerified: true,
        isSuperAdmin: true
      };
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
    if (!isAuthRequired()) return next();
    if (!req.user) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    if (!roleSet.has(req.user.role)) {
      return res.status(403).json({ success: false, error: 'Insufficient permissions for this action' });
    }
    return next();
  };
}

function requireSuperAdmin(req, res, next) {
  if (!isAuthRequired()) return next();
  if (!req.user) {
    return res.status(401).json({ success: false, error: 'Authentication required' });
  }
  if (!req.user.isSuperAdmin) {
    return res.status(403).json({ success: false, error: 'Global super-admin privileges required.' });
  }
  return next();
}

function requirePermission(...requiredPermissions) {
  return (req, res, next) => {
    if (!isAuthRequired()) return next();
    if (!req.user) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const allowed = requiredPermissions.every((perm) => hasPermission(req.user, perm));
    if (!allowed) {
      return res.status(403).json({ success: false, error: 'Insufficient permissions or API key scope for this operation.' });
    }
    return next();
  };
}

function isPublicApiEndpoint(req) {
  const reqPath = req.path || '/';
  const method = req.method.toUpperCase();

  if (reqPath === '/health') return true;
  if (
    reqPath === '/auth/login' ||
    reqPath === '/auth/logout' ||
    reqPath === '/auth/session' ||
    reqPath === '/auth/setup' ||
    reqPath === '/auth/register' ||
    reqPath === '/auth/verify-email' ||
    reqPath === '/auth/resend-verification' ||
    reqPath === '/auth/forgot-password' ||
    reqPath === '/auth/reset-password'
  ) {
    return true;
  }

  if (method === 'GET' && /^\/auth\/(youtube|instagram|facebook|gmail|outlook)\/callback$/.test(reqPath)) {
    return true;
  }

  const signedAssetMatch = method === 'GET' ? reqPath.match(/^\/upload\/assets\/([^/]+)$/) : null;
  if (signedAssetMatch && req.query?.sig && verifySignedAssetQuery(signedAssetMatch[1], req.query)) {
    return true;
  }

  if (reqPath === '/whatsapp/webhook' && (method === 'GET' || method === 'POST')) return true;
  // Partner (BSP) webhooks carry a random per-account token that the route checks.
  if (method === 'POST' && /^\/whatsapp\/webhook\/bsp\/[^/]+\/[^/]+$/.test(reqPath)) return true;
  if (reqPath === '/instagram/webhook' && (method === 'GET' || method === 'POST')) return true;
  if (reqPath === '/comment-engagement/webhook/meta' && (method === 'GET' || method === 'POST')) return true;
  if (/^\/telegram\/webhook(\/[^/]+)?$/.test(reqPath) && method === 'POST') return true;
  if (/^\/calling\/webhook(\/[^/]+)?$/.test(reqPath) && method === 'POST') return true;
  if (/^\/email\/webhooks(\/[^/]+)?$/.test(reqPath) && method === 'POST') return true;

  if (method === 'GET' && /^\/email\/track\/(open|click)\/[^/]+$/.test(reqPath)) return true;
  if (/^\/email\/unsubscribe(\/[^/]+)?$/.test(reqPath) && (method === 'GET' || method === 'POST')) return true;

  return false;
}

function isUnverifiedAllowedEndpoint(reqPath) {
  return (
    reqPath === '/auth/me' ||
    reqPath === '/auth/session' ||
    reqPath === '/auth/logout' ||
    reqPath === '/auth/resend-verification' ||
    reqPath === '/auth/verify-email'
  );
}

function validateCsrfForCookieAuth(req) {
  if (!req.user || req.user.authSource !== 'cookie') return true;
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  if (isPublicApiEndpoint(req)) return true;

  const cookies = parseCookies(req);
  const cookieToken = cookies[CSRF_COOKIE_NAME];
  const headerToken = req.headers?.['x-csrf-token'];
  if (!cookieToken || !headerToken || typeof headerToken !== 'string') {
    return false;
  }

  const a = Buffer.from(cookieToken);
  const b = Buffer.from(headerToken.trim());
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return false;
  }

  if (req.user.csrfTokenHash) {
    const expectedHash = Buffer.from(req.user.csrfTokenHash, 'hex');
    const actualHash = Buffer.from(hashTokenSha256(headerToken.trim()), 'hex');
    if (expectedHash.length !== actualHash.length || !crypto.timingSafeEqual(expectedHash, actualHash)) {
      return false;
    }
  }
  return true;
}

function resolveRequiredPermission(method, reqPath) {
  const p = reqPath || '/';
  const m = method.toUpperCase();
  const isRead = m === 'GET' || m === 'HEAD' || m === 'OPTIONS';

  // Self-service account & workspace switching routes (authenticated user owns these)
  if (
    p === '/auth/me' ||
    p === '/auth/profile' ||
    p === '/auth/change-password' ||
    p === '/auth/sessions' ||
    /^\/auth\/sessions\/[^/]+$/.test(p) ||
    p === '/auth/workspaces' ||
    /^\/auth\/workspaces\/[^/]+\/switch$/.test(p)
  ) {
    return null;
  }

  // Centralized Tool Gateway: policy/approve routes gated here; per-tool discovery/execution gated inside toolGateway
  if (p.startsWith('/tools/policy')) {
    return isRead ? 'read:content' : 'admin:settings';
  }
  if (!isRead && /^\/tools\/executions\/[^/]+\/approve$/.test(p)) {
    return 'approve:tools';
  }
  if (p === '/tools' || p.startsWith('/tools/')) {
    return null;
  }

  // Mission Execution Engine RBAC
  if (!isRead && /^\/missions\/[^/]+\/approve-plan$/.test(p)) {
    return 'approve:tools';
  }
  if (p === '/missions' || p.startsWith('/missions/')) {
    return isRead ? 'read:missions' : 'run:copilot';
  }

  // Administrative & infrastructure routes
  if (p.startsWith('/settings')) return 'admin:settings';
  if (p.startsWith('/auth/users') || p.startsWith('/auth/api-keys') || p.startsWith('/auth/audit-logs')) return 'admin:users';
  if (!isRead && /^\/auth\/workspaces\/[^/]+\/members/.test(p)) return 'admin:users';
  if (p === '/knowledge' || p.startsWith('/knowledge/')) {
    return isRead ? 'read:content' : 'write:content';
  }

  // Credential / provider / external account configuration mutations -> administrator only (write:credentials)
  if (!isRead) {
    if (
      /^\/calling\/providers(\/|$)/.test(p) ||
      p.startsWith('/calling/settings') ||
      p === '/calling/diagnostics/auto-configure' ||
      p.startsWith('/whatsapp/accounts') ||
      p.startsWith('/whatsapp/settings') ||
      p.startsWith('/email/accounts') ||
      p.startsWith('/email/gmail/config') ||
      p.startsWith('/email/settings') ||
      p.startsWith('/telegram/settings') ||
      p.startsWith('/telegram/bots') ||
      p.startsWith('/channels')
    ) {
      return 'write:credentials';
    }
  }

  // Comment Engagement Agent RBAC
  if (!isRead && /^\/comment-engagement\/drafts\/[^/]+\/(approve|publish)$/.test(p)) {
    return 'approve:tools';
  }
  if (!isRead && p.startsWith('/comment-engagement/settings')) {
    return 'write:automations';
  }
  if (p === '/comment-engagement' || p.startsWith('/comment-engagement/')) {
    return isRead ? 'read:crm' : 'write:crm';
  }

  // Domain permissions
  if (p.startsWith('/posts') || p.startsWith('/schedule') || p.startsWith('/upload') || p.startsWith('/channels')) {
    return isRead ? 'read:content' : 'write:content';
  }
  if (p.startsWith('/crm') || p.startsWith('/comments')) {
    return isRead ? 'read:crm' : 'write:crm';
  }
  if (p.startsWith('/whatsapp') || p.startsWith('/telegram') || p.startsWith('/email') || p.startsWith('/instagram')) {
    return isRead ? 'read:messaging' : 'write:messaging';
  }
  if (p.startsWith('/calling')) {
    return isRead ? 'read:calling' : 'write:calling';
  }
  if (p.startsWith('/automations') || p.startsWith('/rules')) {
    return isRead ? 'read:automations' : 'write:automations';
  }
  if (p.startsWith('/copilot') || p.startsWith('/ai') || p.startsWith('/assistant')) {
    return isRead ? 'read:copilot' : 'run:copilot';
  }
  if (p.startsWith('/analytics')) {
    return isRead ? 'read:analytics' : 'write:analytics';
  }

  return isRead ? 'read:general' : 'write:general';
}

function enforceApiAuthPolicy(req, res, next) {
  if (!isAuthRequired()) return next();
  if (isPublicApiEndpoint(req)) return next();

  if (!req.user) {
    return res.status(401).json({
      success: false,
      error: 'Authentication required. Please sign in.'
    });
  }

  if (!req.user.emailVerified && !isUnverifiedAllowedEndpoint(req.path || '/')) {
    return res.status(403).json({
      success: false,
      code: 'EMAIL_NOT_VERIFIED',
      error: 'Email verification required. Please verify your email address before accessing your workspace.'
    });
  }

  if (!validateCsrfForCookieAuth(req)) {
    return res.status(403).json({
      success: false,
      code: 'CSRF_INVALID',
      error: 'Invalid or missing CSRF token.'
    });
  }

  // Prevent cross-workspace access via forged X-Workspace-Id headers or query overrides
  const requestedWorkspaceHeader = req.headers['x-workspace-id'] || req.query.workspaceId;
  if (requestedWorkspaceHeader && String(requestedWorkspaceHeader).trim() !== String(req.user.workspaceId)) {
    return res.status(403).json({
      success: false,
      error: 'Cross-workspace access denied. Switch active workspace explicitly to access another workspace.'
    });
  }

  const requiredPermission = resolveRequiredPermission(req.method, req.path);
  if (requiredPermission && !hasPermission(req.user, requiredPermission)) {
    return res.status(403).json({
      success: false,
      error: `Permission denied: "${requiredPermission}" privilege is required for this operation.`
    });
  }

  return next();
}

function intersectPermissionLists(liveList = [], persistedList = []) {
  const live = Array.isArray(liveList) ? liveList : [];
  const persisted = Array.isArray(persistedList) ? persistedList : [];
  if (live.length === 0) return persisted;
  if (persisted.length === 0) return live;
  const out = [];
  for (const g of live) {
    if (matchPermissionList(persisted, g) && !out.includes(g)) out.push(g);
  }
  for (const p of persisted) {
    if (matchPermissionList(live, p) && !out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * Revalidates a stored background actor strictly against live PostgreSQL workspace membership,
 * user status, API key revocation/expiration, live role permissions, and API key scopes.
 */
async function resolveLiveWorkspaceActor({
  userId,
  workspaceId,
  authType = 'jwt',
  apiKeyId = null,
  persistedScopes = null,
  requiredPermission = 'run:copilot'
} = {}) {
  const wsId = String(workspaceId || '').trim();
  if (!wsId) {
    throw Object.assign(new Error('Workspace ID is required to authorize background execution.'), {
      statusCode: 403,
      code: 'ACTOR_REVOKED'
    });
  }

  if (!isAuthRequired() && String(userId) === 'legacy_dev') {
    return {
      id: 'legacy_dev',
      username: 'dev',
      displayName: 'Dev Bypass',
      role: 'owner',
      permissions: ['*'],
      scopes: null,
      workspaceId: wsId,
      authType: 'jwt'
    };
  }

  const cleanAuthType = String(authType || 'jwt').toLowerCase() === 'api_key' ? 'api_key' : 'jwt';
  const cleanPersistedScopes = parsePermissionArray(persistedScopes, []);

  if (cleanAuthType === 'api_key' || apiKeyId) {
    const keyRow = await queryOne(
      `SELECT k.id, k.workspace_id, k.user_id, k.role_name, k.scopes, k.expires_at, k.revoked_at,
              w.status AS workspace_status,
              r.permissions AS role_permissions
       FROM api_keys k
       JOIN workspaces w ON w.id = k.workspace_id
       LEFT JOIN roles r ON LOWER(r.name) = LOWER(k.role_name)
       WHERE k.workspace_id = $1
         AND (k.id::text = $2 OR ('apikey:' || k.id::text) = $3)
       LIMIT 1`,
      [wsId, String(apiKeyId || ''), String(userId || '')]
    );

    if (!keyRow || keyRow.revoked_at || keyRow.workspace_status !== 'active') {
      throw Object.assign(new Error('Background execution blocked: creator API key has been revoked or workspace is inactive.'), {
        statusCode: 403,
        code: 'ACTOR_REVOKED'
      });
    }
    if (keyRow.expires_at && new Date(keyRow.expires_at).getTime() < Date.now()) {
      throw Object.assign(new Error('Background execution blocked: creator API key has expired.'), {
        statusCode: 403,
        code: 'ACTOR_REVOKED'
      });
    }

    let roleName = keyRow.role_name;
    let rolePerms = parsePermissionArray(keyRow.role_permissions, DEFAULT_ROLE_PERMISSIONS[roleName] || []);

    if (keyRow.user_id) {
      const ownerMembership = await queryOne(
        `SELECT u.status AS user_status, m.status AS member_status, m.role_name,
                r.permissions AS role_permissions
         FROM auth_users u
         JOIN workspace_members m ON m.user_id = u.id
         LEFT JOIN roles r ON r.id = m.role_id OR LOWER(r.name) = LOWER(m.role_name)
         WHERE m.workspace_id = $1 AND u.id = $2
         LIMIT 1`,
        [wsId, keyRow.user_id]
      );
      if (!ownerMembership || ownerMembership.user_status !== 'active' || ownerMembership.member_status !== 'active') {
        throw Object.assign(new Error('Background execution blocked: API key owner membership is no longer active.'), {
          statusCode: 403,
          code: 'ACTOR_REVOKED'
        });
      }
      const ownerPerms = parsePermissionArray(
        ownerMembership.role_permissions,
        DEFAULT_ROLE_PERMISSIONS[ownerMembership.role_name] || []
      );
      rolePerms = intersectPermissionLists(rolePerms, ownerPerms);
    }

    const liveKeyScopes = parsePermissionArray(keyRow.scopes, []);
    const effectiveScopes = intersectPermissionLists(liveKeyScopes, cleanPersistedScopes);

    if ((liveKeyScopes.length > 0 || cleanPersistedScopes.length > 0) && effectiveScopes.length === 0) {
      throw Object.assign(new Error('Background execution blocked: API key scopes no longer permit this mission.'), {
        statusCode: 403,
        code: 'ACTOR_DOWNGRADED'
      });
    }

    const actor = {
      id: keyRow.user_id || `apikey:${keyRow.id}`,
      username: `apikey:${String(keyRow.id).slice(0, 8)}`,
      displayName: 'Workspace API Key',
      role: roleName,
      permissions: rolePerms,
      scopes: effectiveScopes.length > 0 ? effectiveScopes : null,
      workspaceId: wsId,
      apiKeyId: keyRow.id,
      authType: 'api_key'
    };

    if (requiredPermission && !hasPermission(actor, requiredPermission)) {
      throw Object.assign(new Error(`Background execution blocked: API key lacks required "${requiredPermission}" permission.`), {
        statusCode: 403,
        code: 'ACTOR_DOWNGRADED'
      });
    }
    return actor;
  }

  const row = await queryOne(
    `SELECT u.id AS user_id, u.username, u.display_name, u.status AS user_status,
            m.role_name, m.status AS member_status,
            w.status AS workspace_status,
            r.permissions AS role_permissions
     FROM auth_users u
     JOIN workspace_members m ON m.user_id = u.id
     JOIN workspaces w ON w.id = m.workspace_id
     LEFT JOIN roles r ON r.id = m.role_id OR LOWER(r.name) = LOWER(m.role_name)
     WHERE m.workspace_id = $1 AND u.id::text = $2
     LIMIT 1`,
    [wsId, String(userId || '')]
  );

  if (!row || row.user_status !== 'active' || row.member_status !== 'active' || row.workspace_status !== 'active') {
    throw Object.assign(new Error('Background execution blocked: mission creator membership or workspace is no longer active.'), {
      statusCode: 403,
      code: 'ACTOR_REVOKED'
    });
  }

  const livePerms = parsePermissionArray(row.role_permissions, DEFAULT_ROLE_PERMISSIONS[row.role_name] || []);
  const actor = {
    id: row.user_id,
    username: row.username,
    displayName: row.display_name,
    role: row.role_name,
    permissions: livePerms,
    scopes: cleanPersistedScopes.length > 0 ? cleanPersistedScopes : null,
    workspaceId: wsId,
    authType: 'jwt'
  };

  if (requiredPermission && !hasPermission(actor, requiredPermission)) {
    throw Object.assign(new Error(`Background execution blocked: user role "${row.role_name}" no longer authorizes "${requiredPermission}".`), {
      statusCode: 403,
      code: 'ACTOR_DOWNGRADED'
    });
  }

  return actor;
}

module.exports = {
  VALID_ROLES,
  ROLE_UUIDS,
  DEFAULT_ROLE_PERMISSIONS,
  SESSION_COOKIE_NAME,
  CSRF_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  REMEMBER_ME_TTL_SECONDS,
  MAX_FAILED_LOGIN_ATTEMPTS,
  LOCKOUT_MS,
  ensureAuthSchema,
  hashPassword,
  verifyPassword,
  needsPasswordRehash,
  hashTokenSha256,
  hashApiKey,
  maskEmail,
  logAuthAudit,
  bootstrapAdminFromEnv,
  signSessionToken,
  verifySessionToken,
  setSessionCookie,
  setSessionCookies,
  clearSessionCookie,
  clearSessionCookies,
  revokeAllUserSessions,
  createUserSession,
  attachAuthContext,
  requireAuth,
  requireRole,
  requireSuperAdmin,
  requirePermission,
  hasPermission,
  resolveRequiredPermission,
  resolveLiveWorkspaceActor,
  isAuthRequired,
  isPublicApiEndpoint,
  enforceApiAuthPolicy
};
