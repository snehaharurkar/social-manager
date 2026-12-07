const crypto = require('node:crypto');
const { query, queryOne, execute, withTransaction } = require('../config/postgres');
const { runMigrations } = require('../db/migrator');
const { DEFAULT_WORKSPACE_ID, runWithContext } = require('../services/requestContext');
const { seedWorkspaceDefaults } = require('../db');
const { verifySignedAssetQuery } = require('../services/pathSecurity');

const VALID_ROLES = new Set(['admin', 'operator', 'viewer']);
const DEFAULT_ROLE_PERMISSIONS = {
  admin: ['*'],
  operator: ['read:*', 'write:content', 'write:crm', 'write:messaging', 'write:calling', 'write:automations', 'run:copilot'],
  viewer: ['read:*']
};
const ROLE_UUIDS = {
  admin: '10000000-0000-4000-8000-000000000001',
  operator: '10000000-0000-4000-8000-000000000002',
  viewer: '10000000-0000-4000-8000-000000000003'
};
const SESSION_COOKIE_NAME = 'sm_session';
const SESSION_TTL_SECONDS = 24 * 60 * 60;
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

function hashApiKey(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey)).digest('hex');
}

async function bootstrapAdminFromEnv() {
  try {
    const countRow = await queryOne('SELECT COUNT(*) AS c FROM auth_users');
    const count = Number(countRow?.c || 0);
    const adminPass = (process.env.ADMIN_PASSWORD || '').trim();
    const adminUser = (process.env.ADMIN_USERNAME || 'admin').trim().toLowerCase();

    if (count === 0 && adminPass) {
      await withTransaction(async (tx) => {
        await tx.execute(
          `INSERT INTO workspaces (id, slug, name, plan, status)
           VALUES ($1, 'default', 'Default Workspace', 'pro', 'active')
           ON CONFLICT (id) DO NOTHING`,
          [DEFAULT_WORKSPACE_ID]
        );
        const insertedUser = await tx.queryOne(
          `INSERT INTO auth_users (username, display_name, role, workspace_id, password_hash, status)
           VALUES ($1, 'Workspace Administrator', 'admin', $2, $3, 'active')
           RETURNING id`,
          [adminUser, DEFAULT_WORKSPACE_ID, hashPassword(adminPass)]
        );
        await tx.execute(
          `INSERT INTO workspace_members (workspace_id, user_id, role_id, role_name, status)
           VALUES ($1, $2, $3, 'admin', 'active')
           ON CONFLICT (workspace_id, user_id) DO NOTHING`,
          [DEFAULT_WORKSPACE_ID, insertedUser.id, ROLE_UUIDS.admin]
        );
      });
      await seedWorkspaceDefaults(DEFAULT_WORKSPACE_ID);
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
    return { type: 'api_key', value: apiKeyHeader.trim() };
  }
  const authHeader = req.headers?.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token.startsWith('smk_')) {
      return { type: 'api_key', value: token };
    }
    return { type: 'jwt', value: token };
  }
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE_NAME]) {
    return { type: 'jwt', value: cookies[SESSION_COOKIE_NAME] };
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

async function createUserSession(user, req, overrideWorkspaceId = null, overrideRoleName = null) {
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + SESSION_TTL_SECONDS;
  const expiresAtIso = new Date(expSec * 1000).toISOString();
  const targetWorkspaceId = overrideWorkspaceId || user.workspace_id || DEFAULT_WORKSPACE_ID;

  let effectiveRole = overrideRoleName || user.role || 'operator';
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
  await execute(
    `INSERT INTO auth_sessions (id, user_id, role, workspace_id, expires_at, ip_address, user_agent)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      sessionId,
      user.id,
      effectiveRole,
      targetWorkspaceId,
      expiresAtIso,
      req.ip || null,
      String(req.get('user-agent') || '').slice(0, 200)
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

  return { token, sessionId, expiresAt: expSec, workspaceId: targetWorkspaceId, role: effectiveRole };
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
        displayName: 'Workspace API Key',
        role: apiKeyRow.role_name,
        permissions: rolePerms,
        scopes: keyScopes,
        workspaceId: apiKeyRow.workspace_id,
        apiKeyId: apiKeyRow.id,
        authType: 'api_key'
      };
      return runWithContext({ workspaceId: req.user.workspaceId, userId: req.user.id, requestId: req.requestId }, () => next());
    }

    const payload = verifySessionToken(extracted.value);
    if (!payload) return next();

    const sess = await queryOne(
      `SELECT id, user_id, workspace_id, role, revoked_at, expires_at
       FROM auth_sessions
       WHERE id::text = $1 OR legacy_id = $1`,
      [String(payload.jti)]
    );
    if (!sess || sess.revoked_at || new Date(sess.expires_at).getTime() < Date.now()) {
      return next();
    }

    const user = await queryOne(
      `SELECT id, username, display_name, role, workspace_id, status
       FROM auth_users WHERE id::text = $1 OR legacy_id = $1`,
      [String(payload.sub)]
    );
    if (!user || user.status !== 'active') {
      return next();
    }

    const targetWsId = payload.workspaceId || sess.workspace_id || user.workspace_id || DEFAULT_WORKSPACE_ID;
    const membership = await queryOne(
      `SELECT m.role_name, m.status AS member_status, w.status AS workspace_status,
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

    const rolePerms = parsePermissionArray(membership.role_permissions, DEFAULT_ROLE_PERMISSIONS[membership.role_name] || []);
    req.user = {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      role: membership.role_name,
      permissions: rolePerms,
      scopes: null,
      workspaceId: targetWsId,
      sessionId: sess.id,
      authType: 'jwt'
    };

    return runWithContext({ workspaceId: req.user.workspaceId, userId: req.user.id, requestId: req.requestId }, () => next());
  })().catch(next);
}

function requireAuth(req, res, next) {
  if (!isAuthRequired()) {
    if (!req.user) {
      req.user = { id: 'legacy_dev', username: 'dev', displayName: 'Dev Bypass', role: 'admin', workspaceId: DEFAULT_WORKSPACE_ID };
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
  if (reqPath === '/auth/login' || reqPath === '/auth/logout' || reqPath === '/auth/session' || reqPath === '/auth/setup') return true;

  if (method === 'GET' && /^\/auth\/(youtube|instagram|gmail|outlook)\/callback$/.test(reqPath)) {
    return true;
  }

  const signedAssetMatch = method === 'GET' ? reqPath.match(/^\/upload\/assets\/([^/]+)$/) : null;
  if (signedAssetMatch && req.query?.sig && verifySignedAssetQuery(signedAssetMatch[1], req.query)) {
    return true;
  }

  if (reqPath === '/whatsapp/webhook' && (method === 'GET' || method === 'POST')) return true;
  if (reqPath === '/instagram/webhook' && (method === 'GET' || method === 'POST')) return true;
  if (reqPath === '/comment-engagement/webhook/meta' && (method === 'GET' || method === 'POST')) return true;
  if (/^\/telegram\/webhook(\/[^/]+)?$/.test(reqPath) && method === 'POST') return true;
  if (/^\/calling\/webhook(\/[^/]+)?$/.test(reqPath) && method === 'POST') return true;
  if (/^\/email\/webhooks(\/[^/]+)?$/.test(reqPath) && method === 'POST') return true;

  if (method === 'GET' && /^\/email\/track\/(open|click)\/[^/]+$/.test(reqPath)) return true;
  if (/^\/email\/unsubscribe(\/[^/]+)?$/.test(reqPath) && (method === 'GET' || method === 'POST')) return true;

  return false;
}

function resolveRequiredPermission(method, reqPath) {
  const p = reqPath || '/';
  const m = method.toUpperCase();
  const isRead = m === 'GET' || m === 'HEAD' || m === 'OPTIONS';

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
  if (p.startsWith('/auth/users') || p.startsWith('/auth/api-keys')) return 'admin:users';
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
  if (p.startsWith('/copilot') || p.startsWith('/ai')) {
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
      role: 'admin',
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
      // Enforce intersection between key's current role permissions and key owner's current workspace permissions
      const ownerPerms = parsePermissionArray(
        ownerMembership.role_permissions,
        DEFAULT_ROLE_PERMISSIONS[ownerMembership.role_name] || []
      );
      rolePerms = intersectPermissionLists(rolePerms, ownerPerms);
    }

    const liveKeyScopes = parsePermissionArray(keyRow.scopes, []);
    const effectiveScopes = intersectPermissionLists(liveKeyScopes, cleanPersistedScopes);

    // Explicitly block if persisted scopes existed, live scopes were emptied, or non-empty intersection became empty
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
  SESSION_COOKIE_NAME,
  MAX_FAILED_LOGIN_ATTEMPTS,
  LOCKOUT_MS,
  ensureAuthSchema,
  hashPassword,
  verifyPassword,
  hashApiKey,
  bootstrapAdminFromEnv,
  signSessionToken,
  verifySessionToken,
  setSessionCookie,
  clearSessionCookie,
  createUserSession,
  attachAuthContext,
  requireAuth,
  requireRole,
  requirePermission,
  hasPermission,
  resolveRequiredPermission,
  resolveLiveWorkspaceActor,
  isAuthRequired,
  isPublicApiEndpoint,
  enforceApiAuthPolicy
};
