const express = require('express');
const crypto = require('node:crypto');
const router = express.Router();
const {
  query, queryOne, execute, withTransaction, logActivity,
  encryptChannelToken, seedWorkspaceDefaults
} = require('../db');
const { DEFAULT_WORKSPACE_ID } = require('../services/requestContext');
const { getYouTubeAuthUrl, exchangeYouTubeCode, getYouTubeChannelsInfo } = require('../services/youtube');
const { getInstagramAuthUrl, exchangeInstagramCode } = require('../services/instagram');
const { ensureEmailSchema } = require('../services/emailSchema');
const { ensureExtendedSchema } = require('../services/schemaUpgrades');
const { encryptSecret, hasMasterKey } = require('../services/cryptoVault');
const { isOriginAllowed, createRateLimiter } = require('../middleware/security');
const {
  VALID_ROLES,
  ROLE_UUIDS,
  MAX_FAILED_LOGIN_ATTEMPTS,
  LOCKOUT_MS,
  ensureAuthSchema,
  hashPassword,
  verifyPassword,
  hashApiKey,
  setSessionCookie,
  clearSessionCookie,
  createUserSession,
  requireAuth,
  requireRole,
  isAuthRequired
} = require('../middleware/auth');
const {
  getGmailAuthUrl,
  exchangeGmailCode,
  resolveBackendOrigin,
  resolveGmailRedirectUri,
  resolveYouTubeRedirectUri,
  resolveInstagramRedirectUri,
  resolveOutlookRedirectUri,
  getMicrosoftAuthUrl,
  exchangeMicrosoftCode
} = require('../services/emailProviders');
const { logEmailAudit, syncEmailAccount } = require('../services/emailService');

const authAttemptLimiter = createRateLimiter({
  name: 'auth_attempts',
  windowMs: 15 * 60 * 1000,
  maxRequests: () => Number(process.env.RATE_LIMIT_AUTH_MAX || 25)
});

let runtimeEphemeralOAuthSecret = null;

function getOAuthStateSecret() {
  const configured = (process.env.OAUTH_STATE_SECRET || '').trim();
  if (configured) return configured;

  if (hasMasterKey()) {
    const rawKey = (process.env.SOCIALMANAGER_MASTER_KEY || process.env.EMAIL_ENCRYPTION_KEY || '').trim();
    return crypto.hkdfSync('sha256', Buffer.from(rawKey, 'utf8'), Buffer.from('oauth-state-salt', 'utf8'), Buffer.from('socialmanager-oauth-state-v1', 'utf8'), 32).toString('hex');
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error('OAUTH_STATE_SECRET must be configured in production.');
  }
  if (!runtimeEphemeralOAuthSecret) {
    runtimeEphemeralOAuthSecret = crypto.randomBytes(32).toString('hex');
  }
  return runtimeEphemeralOAuthSecret;
}

async function resolveSafeReturnOrigin(req, workspaceId = null) {
  const candidate = String(req.query.returnOrigin || '').trim()
    || (() => {
      const ref = req.get('referer');
      if (!ref) return '';
      try { return new URL(ref).origin; } catch { return ''; }
    })();

  const backendOrigin = await resolveBackendOrigin(req, workspaceId || req?.user?.workspaceId || null);
  const fallback = (process.env.CLIENT_APP_URL || backendOrigin).replace(/\/+$/, '');
  if (candidate && /^https?:\/\/[^/]+$/i.test(candidate)) {
    if (
      isOriginAllowed(candidate) ||
      candidate.toLowerCase() === fallback.toLowerCase() ||
      candidate.toLowerCase() === backendOrigin.toLowerCase()
    ) {
      return candidate;
    }
  }
  return fallback;
}

async function createSignedOAuthState({ provider, redirectUri, returnOrigin, accountId = null, workspaceId = DEFAULT_WORKSPACE_ID }) {
  const now = Date.now();
  const expiresAt = now + 15 * 60 * 1000;
  const nonce = crypto.randomBytes(18).toString('hex');

  await execute('DELETE FROM email_oauth_states WHERE expires_at < $1', [now]);
  await execute(
    `INSERT INTO email_oauth_states (state_nonce, workspace_id, provider, redirect_uri, return_origin, account_id, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [nonce, workspaceId || DEFAULT_WORKSPACE_ID, provider, redirectUri, returnOrigin, accountId || null, expiresAt]
  );

  const payloadB64 = Buffer.from(JSON.stringify({ n: nonce, p: provider, exp: expiresAt })).toString('base64url');
  const sig = crypto.createHmac('sha256', getOAuthStateSecret()).update(payloadB64).digest('hex');
  return `${payloadB64}.${sig}`;
}

async function consumeSignedOAuthState(rawState, expectedProvider) {
  if (!rawState || typeof rawState !== 'string' || !rawState.includes('.')) {
    throw new Error('Missing or malformed OAuth state parameter.');
  }
  const [payloadB64, sigHex] = rawState.split('.');
  if (!payloadB64 || !sigHex || !/^[0-9a-f]{64}$/i.test(sigHex)) {
    throw new Error('Malformed OAuth state signature.');
  }

  const expectedSig = crypto.createHmac('sha256', getOAuthStateSecret()).update(payloadB64).digest('hex');
  const sigBuf = Buffer.from(sigHex, 'hex');
  const expBuf = Buffer.from(expectedSig, 'hex');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    throw new Error('OAuth state CSRF signature verification failed.');
  }

  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    throw new Error('Invalid OAuth state payload.');
  }

  if (!parsed?.n || parsed.p !== expectedProvider) {
    throw new Error('OAuth state provider mismatch.');
  }
  if (!parsed.exp || Date.now() > Number(parsed.exp)) {
    throw new Error('OAuth state expired. Please start the connection again.');
  }

  const row = await queryOne(
    'DELETE FROM email_oauth_states WHERE state_nonce = $1 AND provider = $2 RETURNING *',
    [parsed.n, expectedProvider]
  );
  if (!row) {
    throw new Error('OAuth state already used or unknown.');
  }

  return {
    redirectUri: row.redirect_uri,
    returnOrigin: row.return_origin,
    accountId: row.account_id,
    workspaceId: row.workspace_id || DEFAULT_WORKSPACE_ID
  };
}

// ============================================================================
// AUTHENTICATION, SESSIONS, MULTI-TENANT WORKSPACES & API KEYS
// ============================================================================
router.get('/session', async (req, res) => {
  await ensureAuthSchema();
  const row = await queryOne('SELECT COUNT(*)::int AS c FROM auth_users');
  const workspaces = req.user
    ? await query(
        `SELECT w.id, w.slug, w.name, w.plan, m.role_name
         FROM workspace_members m
         JOIN workspaces w ON w.id = m.workspace_id
         WHERE m.user_id = $1 AND m.status = 'active' AND w.status = 'active'
         ORDER BY w.created_at ASC`,
        [req.user.id]
      )
    : [];

  res.json({
    success: true,
    authenticated: Boolean(req.user),
    authRequired: isAuthRequired(),
    needsSetup: Number(row?.c || 0) === 0,
    user: req.user || null,
    workspaces
  });
});

router.post('/setup', authAttemptLimiter, async (req, res) => {
  try {
    await ensureAuthSchema();

    const username = String(req.body?.username || 'admin').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const displayName = String(req.body?.displayName || 'Workspace Administrator').trim();

    if (!/^[a-z0-9_.-]{3,40}$/.test(username)) {
      return res.status(400).json({ success: false, error: 'Username must be 3-40 alphanumeric/dot/dash/underscore characters.' });
    }
    if (password.length < 10) {
      return res.status(400).json({ success: false, error: 'Password must be at least 10 characters.' });
    }

    const setupResult = await withTransaction(async (tx) => {
      await tx.execute('SELECT pg_advisory_xact_lock(88421001)');
      const row = await tx.queryOne('SELECT COUNT(*)::int AS c FROM auth_users');
      if (Number(row?.c || 0) > 0) {
        return { alreadyExists: true, user: null };
      }

      await tx.execute(
        `INSERT INTO workspaces (id, slug, name, plan, status)
         VALUES ($1, 'default', 'Default Workspace', 'pro', 'active')
         ON CONFLICT (id) DO NOTHING`,
        [DEFAULT_WORKSPACE_ID]
      );
      const u = await tx.queryOne(
        `INSERT INTO auth_users (username, display_name, role, workspace_id, password_hash, status)
         VALUES ($1, $2, 'admin', $3, $4, 'active')
         RETURNING id, username, display_name, role, workspace_id`,
        [username, displayName, DEFAULT_WORKSPACE_ID, hashPassword(password)]
      );
      await tx.execute(
        `INSERT INTO workspace_members (workspace_id, user_id, role_id, role_name, status)
         VALUES ($1, $2, $3, 'admin', 'active')`,
        [DEFAULT_WORKSPACE_ID, u.id, ROLE_UUIDS.admin]
      );
      return { alreadyExists: false, user: u };
    });

    if (setupResult.alreadyExists) {
      return res.status(403).json({ success: false, error: 'Initial administrator account already exists. Please sign in.' });
    }

    const createdUser = setupResult.user;
    await seedWorkspaceDefaults(DEFAULT_WORKSPACE_ID);
    const { token } = await createUserSession(createdUser, req);
    setSessionCookie(res, token, req);

    res.status(201).json({
      success: true,
      token,
      user: {
        id: createdUser.id,
        username: createdUser.username,
        displayName: createdUser.display_name,
        role: createdUser.role,
        workspaceId: createdUser.workspace_id
      }
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/login', authAttemptLimiter, async (req, res) => {
  try {
    await ensureAuthSchema();
    const username = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '');

    if (!username || !password) {
      return res.status(400).json({ success: false, error: 'Username and password are required.' });
    }

    const user = await queryOne('SELECT * FROM auth_users WHERE username = $1', [username]);
    if (!user || user.status !== 'active') {
      return res.status(401).json({ success: false, error: 'Invalid credentials.' });
    }

    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      return res.status(423).json({ success: false, error: 'Account temporarily locked due to repeated failed attempts.' });
    }

    if (!verifyPassword(password, user.password_hash)) {
      const nextAttempts = (user.failed_attempts || 0) + 1;
      const lockedUntil = nextAttempts >= MAX_FAILED_LOGIN_ATTEMPTS
        ? new Date(Date.now() + LOCKOUT_MS).toISOString()
        : null;
      await execute('UPDATE auth_users SET failed_attempts = $1, locked_until = $2, updated_at = NOW() WHERE id = $3', [nextAttempts, lockedUntil, user.id]);
      return res.status(401).json({ success: false, error: 'Invalid credentials.' });
    }

    await execute('UPDATE auth_users SET failed_attempts = 0, locked_until = NULL, last_login_at = NOW(), updated_at = NOW() WHERE id = $1', [user.id]);

    const sess = await createUserSession(user, req);
    setSessionCookie(res, sess.token, req);

    res.json({
      success: true,
      token: sess.token,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.display_name,
        role: sess.role,
        workspaceId: sess.workspaceId
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/logout', async (req, res) => {
  if (req.user?.sessionId) {
    await execute('UPDATE auth_sessions SET revoked_at = NOW() WHERE id = $1', [req.user.sessionId]).catch(() => {});
  }
  clearSessionCookie(res, req);
  res.json({ success: true });
});

// Workspace Creation, Membership & Switching (Multi-Tenancy)
router.get('/workspaces', requireAuth, async (req, res) => {
  try {
    const workspaces = await query(
      `SELECT w.id, w.slug, w.name, w.plan, w.status, m.role_name, m.created_at AS joined_at
       FROM workspace_members m
       JOIN workspaces w ON w.id = m.workspace_id
       WHERE m.user_id = $1 AND m.status = 'active'
       ORDER BY w.created_at ASC`,
      [req.user.id]
    );
    res.json({ success: true, activeWorkspaceId: req.user.workspaceId, workspaces });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/workspaces', requireAuth, async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const rawSlug = String(req.body?.slug || name).trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
    if (!name || !rawSlug) return res.status(400).json({ success: false, error: 'Workspace name and slug are required.' });

    const createdWs = await withTransaction(async (tx) => {
      const ws = await tx.queryOne(
        `INSERT INTO workspaces (slug, name, plan, status) VALUES ($1, $2, 'pro', 'active') RETURNING *`,
        [`${rawSlug}-${crypto.randomBytes(3).toString('hex')}`, name]
      );
      await tx.execute(
        `INSERT INTO workspace_members (workspace_id, user_id, role_id, role_name, status)
         VALUES ($1, $2, $3, 'admin', 'active')`,
        [ws.id, req.user.id, ROLE_UUIDS.admin]
      );
      return ws;
    });

    await seedWorkspaceDefaults(createdWs.id);
    await ensureExtendedSchema(createdWs.id);
    await ensureEmailSchema(createdWs.id);

    res.status(201).json({ success: true, workspace: createdWs });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/workspaces/:id/switch', requireAuth, async (req, res) => {
  try {
    const targetWsId = req.params.id;
    const membership = await queryOne(
      `SELECT m.role_name, m.status, w.name AS workspace_name, w.status AS ws_status
       FROM workspace_members m
       JOIN workspaces w ON w.id = m.workspace_id
       WHERE m.workspace_id = $1 AND m.user_id = $2`,
      [targetWsId, req.user.id]
    );

    if (!membership || membership.status !== 'active' || membership.ws_status !== 'active') {
      return res.status(403).json({ success: false, error: 'You do not have access to the requested workspace.' });
    }

    const userRow = await queryOne('SELECT id, username, display_name, role, workspace_id FROM auth_users WHERE id = $1', [req.user.id]);
    const sess = await createUserSession(userRow, req, targetWsId, membership.role_name);
    setSessionCookie(res, sess.token, req);

    res.json({
      success: true,
      token: sess.token,
      user: {
        id: userRow.id,
        username: userRow.username,
        displayName: userRow.display_name,
        role: sess.role,
        workspaceId: targetWsId
      }
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/workspaces/:id/members', requireAuth, async (req, res) => {
  try {
    if (req.params.id !== req.user.workspaceId) {
      return res.status(403).json({ success: false, error: 'Cross-workspace inspection denied.' });
    }
    const members = await query(
      `SELECT m.id, u.id AS user_id, u.username, u.display_name, m.role_name, m.status, m.created_at
       FROM workspace_members m
       JOIN auth_users u ON u.id = m.user_id
       WHERE m.workspace_id = $1
       ORDER BY m.created_at ASC`,
      [req.user.workspaceId]
    );
    res.json({ success: true, members });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/workspaces/:id/members', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    if (req.params.id !== req.user.workspaceId) {
      return res.status(403).json({ success: false, error: 'Cannot manage another workspace.' });
    }
    const username = String(req.body?.username || '').trim().toLowerCase();
    const role = String(req.body?.role || 'operator').trim().toLowerCase();
    if (!VALID_ROLES.has(role)) return res.status(400).json({ success: false, error: 'Invalid role' });

    const user = await queryOne('SELECT id, username, display_name FROM auth_users WHERE username = $1', [username]);
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });

    const member = await queryOne(
      `INSERT INTO workspace_members (workspace_id, user_id, role_id, role_name, status)
       VALUES ($1, $2, $3, $4, 'active')
       ON CONFLICT (workspace_id, user_id) DO UPDATE SET role_id = excluded.role_id, role_name = excluded.role_name, status = 'active', updated_at = NOW()
       RETURNING *`,
      [req.user.workspaceId, user.id, ROLE_UUIDS[role], role]
    );
    res.status(201).json({ success: true, member });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Workspace-scoped API Keys
router.get('/api-keys', requireAuth, requireRole('admin'), async (req, res) => {
  const keys = await query(
    `SELECT id, workspace_id, name, key_prefix, role_name, scopes, last_used_at, expires_at, revoked_at, created_at
     FROM api_keys WHERE workspace_id = $1 ORDER BY created_at DESC`,
    [req.user.workspaceId]
  );
  res.json({ success: true, apiKeys: keys });
});

router.post('/api-keys', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const name = String(req.body?.name || 'Workspace Key').trim();
    const roleName = VALID_ROLES.has(req.body?.role) ? req.body.role : 'operator';
    const rawScopes = Array.isArray(req.body?.scopes)
      ? req.body.scopes.map((s) => String(s).trim()).filter(Boolean)
      : [];
    const rawKey = `smk_${crypto.randomBytes(24).toString('hex')}`;
    const prefix = rawKey.slice(0, 12);
    const keyHash = hashApiKey(rawKey);

    const record = await queryOne(
      `INSERT INTO api_keys (workspace_id, user_id, name, key_prefix, key_hash, role_name, scopes)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
       RETURNING id, workspace_id, name, key_prefix, role_name, scopes, created_at`,
      [req.user.workspaceId, req.user.id, name, prefix, keyHash, roleName, JSON.stringify(rawScopes)]
    );
    res.status(201).json({ success: true, apiKey: { ...record, rawKey } });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/api-keys/:id', requireAuth, requireRole('admin'), async (req, res) => {
  await execute('UPDATE api_keys SET revoked_at = NOW() WHERE id = $1 AND workspace_id = $2', [req.params.id, req.user.workspaceId]);
  res.json({ success: true });
});

router.get('/users', requireAuth, requireRole('admin'), async (req, res) => {
  const users = await query(
    `SELECT u.id, u.username, u.display_name, m.role_name AS role, m.workspace_id, u.status, u.last_login_at, u.created_at
     FROM workspace_members m
     JOIN auth_users u ON u.id = m.user_id
     WHERE m.workspace_id = $1
     ORDER BY u.created_at ASC`,
    [req.user.workspaceId]
  );
  res.json({ success: true, users });
});

router.post('/users', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const username = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const displayName = String(req.body?.displayName || username).trim();
    const role = String(req.body?.role || 'operator').trim().toLowerCase();
    const workspaceId = req.user.workspaceId;

    if (!/^[a-z0-9_.-]{3,40}$/.test(username)) return res.status(400).json({ success: false, error: 'Invalid username format.' });
    if (!VALID_ROLES.has(role)) return res.status(400).json({ success: false, error: 'Role must be admin, operator, or viewer.' });
    if (password.length < 10) return res.status(400).json({ success: false, error: 'Password must be at least 10 characters.' });

    const created = await withTransaction(async (tx) => {
      const u = await tx.queryOne(
        `INSERT INTO auth_users (username, display_name, role, workspace_id, password_hash, status)
         VALUES ($1, $2, $3, $4, $5, 'active')
         RETURNING id, username, display_name, role, workspace_id, status, created_at`,
        [username, displayName, role, workspaceId, hashPassword(password)]
      );
      await tx.execute(
        `INSERT INTO workspace_members (workspace_id, user_id, role_id, role_name, status)
         VALUES ($1, $2, $3, $4, 'active')`,
        [workspaceId, u.id, ROLE_UUIDS[role], role]
      );
      return u;
    });

    res.status(201).json({ success: true, user: created });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ============================================================================
// YOUTUBE OAUTH
// ============================================================================
router.get('/youtube', async (req, res) => {
  const wsId = req.user?.workspaceId || DEFAULT_WORKSPACE_ID;
  const returnOrigin = await resolveSafeReturnOrigin(req, wsId);
  try {
    const redirectUri = await resolveYouTubeRedirectUri(req, wsId);
    const state = await createSignedOAuthState({ provider: 'youtube_oauth', redirectUri, returnOrigin, workspaceId: wsId });
    const url = await getYouTubeAuthUrl(redirectUri, state, wsId);
    res.redirect(url);
  } catch (err) {
    res.status(400).json({ success: false, error: `YouTube OAuth Error: ${err.message}` });
  }
});

router.get('/youtube/callback', async (req, res) => {
  const { code, error, state } = req.query;
  let returnOrigin = await resolveSafeReturnOrigin(req);

  let stateData;
  try {
    stateData = await consumeSignedOAuthState(String(state || ''), 'youtube_oauth');
    if (stateData.returnOrigin) returnOrigin = stateData.returnOrigin;
  } catch (stateErr) {
    return res.status(403).json({ success: false, error: stateErr.message });
  }

  if (error) return res.redirect(`${returnOrigin}/?error=${encodeURIComponent(String(error))}`);
  if (!code) return res.redirect(`${returnOrigin}/?error=no_code_provided`);

  try {
    const wsId = stateData.workspaceId || DEFAULT_WORKSPACE_ID;
    const redirectUri = stateData.redirectUri || (await resolveYouTubeRedirectUri(req, wsId));
    const tokens = await exchangeYouTubeCode(String(code), redirectUri, wsId);
    const ytChannels = await getYouTubeChannelsInfo(tokens.accessToken);

    for (const channelInfo of ytChannels) {
      const baseId = `yt_${channelInfo.channelId}`;
      const channelId = wsId === DEFAULT_WORKSPACE_ID ? baseId : `${baseId}_${wsId.slice(0, 8)}`;
      await execute(
        `INSERT INTO channels (
          id, workspace_id, platform, platform_id, display_name, custom_label, username, avatar_url,
          access_token, refresh_token, token_expires_at, metadata, status, updated_at
        ) VALUES ($1,$2,'youtube',$3,$4,NULL,$5,$6,$7,$8,$9,$10::jsonb,'active',NOW())
        ON CONFLICT(id) DO UPDATE SET
          display_name = COALESCE(NULLIF(channels.custom_label, ''), excluded.display_name),
          username = excluded.username,
          avatar_url = excluded.avatar_url,
          access_token = excluded.access_token,
          refresh_token = COALESCE(excluded.refresh_token, channels.refresh_token),
          token_expires_at = excluded.token_expires_at,
          metadata = excluded.metadata,
          status = 'active',
          updated_at = NOW()`,
        [
          channelId, wsId, channelInfo.channelId, channelInfo.title, channelInfo.customUrl, channelInfo.avatarUrl,
          encryptChannelToken(tokens.accessToken),
          tokens.refreshToken ? encryptChannelToken(tokens.refreshToken) : null,
          tokens.expiresAt, JSON.stringify(channelInfo)
        ]
      );
      await logActivity('youtube', 'channel_connect', 'success', `Connected YouTube channel "${channelInfo.title}"`, wsId);
    }

    const connectedSummary = ytChannels.length > 1 ? `${ytChannels.length} channels` : ytChannels[0].title;
    res.redirect(`${returnOrigin}/?connected=youtube&count=${ytChannels.length}&name=${encodeURIComponent(connectedSummary)}`);
  } catch (err) {
    res.redirect(`${returnOrigin}/?error=${encodeURIComponent(err.message)}`);
  }
});

// ============================================================================
// INSTAGRAM OAUTH
// ============================================================================
router.get('/instagram', async (req, res) => {
  const wsId = req.user?.workspaceId || DEFAULT_WORKSPACE_ID;
  const returnOrigin = await resolveSafeReturnOrigin(req, wsId);
  try {
    const redirectUri = await resolveInstagramRedirectUri(req, wsId);
    const state = await createSignedOAuthState({ provider: 'instagram_oauth', redirectUri, returnOrigin, workspaceId: wsId });
    const url = await getInstagramAuthUrl(redirectUri, state, wsId);
    res.redirect(url);
  } catch (err) {
    res.status(400).json({ success: false, error: `Instagram OAuth Error: ${err.message}` });
  }
});

router.get('/instagram/callback', async (req, res) => {
  const { code, error, error_description, state } = req.query;
  let returnOrigin = await resolveSafeReturnOrigin(req);

  let stateData;
  try {
    stateData = await consumeSignedOAuthState(String(state || ''), 'instagram_oauth');
    if (stateData.returnOrigin) returnOrigin = stateData.returnOrigin;
  } catch (stateErr) {
    return res.status(403).json({ success: false, error: stateErr.message });
  }

  if (error) return res.redirect(`${returnOrigin}/?error=${encodeURIComponent(String(error_description || error))}`);
  if (!code) return res.redirect(`${returnOrigin}/?error=no_code_provided`);

  try {
    const wsId = stateData.workspaceId || DEFAULT_WORKSPACE_ID;
    const redirectUri = stateData.redirectUri || (await resolveInstagramRedirectUri(req, wsId));
    const { accessToken, expiresAt, accounts } = await exchangeInstagramCode(String(code), redirectUri, wsId);

    if (accounts.length === 0) {
      return res.redirect(`${returnOrigin}/?error=${encodeURIComponent('No Instagram Business/Creator account found')}`);
    }

    for (const acc of accounts) {
      const baseId = `ig_${acc.igUserId}`;
      const channelId = wsId === DEFAULT_WORKSPACE_ID ? baseId : `${baseId}_${wsId.slice(0, 8)}`;
      const cleanAccMeta = { ...acc };
      delete cleanAccMeta.pageAccessToken;

      await execute(
        `INSERT INTO channels (
          id, workspace_id, platform, platform_id, display_name, custom_label, username, avatar_url,
          access_token, token_expires_at, metadata, status, updated_at
        ) VALUES ($1,$2,'instagram',$3,$4,NULL,$5,$6,$7,$8,$9::jsonb,'active',NOW())
        ON CONFLICT(id) DO UPDATE SET
          display_name = COALESCE(NULLIF(channels.custom_label, ''), excluded.display_name),
          username = excluded.username,
          avatar_url = excluded.avatar_url,
          access_token = excluded.access_token,
          token_expires_at = excluded.token_expires_at,
          metadata = excluded.metadata,
          status = 'active',
          updated_at = NOW()`,
        [
          channelId, wsId, acc.igUserId, acc.name, `@${acc.username}`, acc.avatarUrl,
          encryptChannelToken(acc.pageAccessToken || accessToken), expiresAt, JSON.stringify(cleanAccMeta)
        ]
      );
      await logActivity('instagram', 'channel_connect', 'success', `Connected Instagram @${acc.username}`, wsId);
    }

    res.redirect(`${returnOrigin}/?connected=instagram&count=${accounts.length}`);
  } catch (err) {
    res.redirect(`${returnOrigin}/?error=${encodeURIComponent(err.message)}`);
  }
});

// ============================================================================
// GMAIL OAUTH
// ============================================================================
router.get('/gmail', async (req, res) => {
  const wsId = req.user?.workspaceId || DEFAULT_WORKSPACE_ID;
  const returnOrigin = await resolveSafeReturnOrigin(req, wsId);
  try {
    const redirectUri = await resolveGmailRedirectUri(req, wsId);
    const loginHint = req.query.reconnectEmail ? String(req.query.reconnectEmail).trim() : '';
    const accountId = req.query.accountId ? String(req.query.accountId).trim() : null;
    const state = await createSignedOAuthState({ provider: 'gmail_oauth', redirectUri, returnOrigin, accountId, workspaceId: wsId });
    const url = await getGmailAuthUrl(redirectUri, state, { loginHint, workspaceId: wsId });
    res.redirect(url);
  } catch (err) {
    res.redirect(`${returnOrigin}/?tab=email&emailTab=settings&error=${encodeURIComponent(err.message)}`);
  }
});

router.get('/gmail/callback', async (req, res) => {
  const { code, error, error_description, state } = req.query;
  let returnOrigin = await resolveSafeReturnOrigin(req);

  let stateData;
  try {
    stateData = await consumeSignedOAuthState(String(state || ''), 'gmail_oauth');
    if (stateData.returnOrigin) returnOrigin = stateData.returnOrigin;
  } catch (stateErr) {
    return res.status(403).json({ success: false, error: stateErr.message });
  }

  if (error) {
    const humanErr = error === 'access_denied' ? 'Gmail authorization was cancelled.' : (error_description || String(error));
    return res.redirect(`${returnOrigin}/?tab=email&emailTab=settings&error=${encodeURIComponent(humanErr)}`);
  }
  if (!code) return res.redirect(`${returnOrigin}/?tab=email&emailTab=settings&error=${encodeURIComponent('No authorization code returned.')}`);

  try {
    const wsId = stateData.workspaceId || DEFAULT_WORKSPACE_ID;
    const redirectUri = stateData.redirectUri || (await resolveGmailRedirectUri(req, wsId));
    const tokens = await exchangeGmailCode(String(code), redirectUri, wsId);
    const baseAcctId = `em_gmail_${crypto.createHash('md5').update(tokens.email).digest('hex').slice(0, 12)}`;
    const accountId = wsId === DEFAULT_WORKSPACE_ID ? baseAcctId : `${baseAcctId}_${wsId.slice(0, 8)}`;

    const existingAccount = await queryOne('SELECT id, oauth_refresh_token_enc FROM email_accounts WHERE id = $1', [accountId]);
    const existingCountRow = await queryOne('SELECT COUNT(*)::int AS c FROM email_accounts WHERE workspace_id = $1', [wsId]);
    const existingCount = Number(existingCountRow?.c || 0);

    const safeDisplayName = tokens.displayName && String(tokens.displayName).trim().toLowerCase() !== 'null'
      ? String(tokens.displayName).trim()
      : tokens.email;

    await execute(
      `INSERT INTO email_accounts (
        id, workspace_id, provider, email_address, display_name, custom_label, avatar_url,
        sender_name, reply_to, is_default,
        oauth_access_token_enc, oauth_refresh_token_enc, token_expires_at, scopes,
        provider_account_id, sync_cursor, connected_at, last_reauth_at,
        status, last_error, updated_at
      ) VALUES ($1,$2,'gmail_oauth',$3,$4,NULL,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW(),NOW(),'active',NULL,NOW())
      ON CONFLICT(id) DO UPDATE SET
        display_name = COALESCE(NULLIF(NULLIF(BTRIM(email_accounts.custom_label), ''), 'null'), excluded.display_name),
        avatar_url = excluded.avatar_url,
        oauth_access_token_enc = excluded.oauth_access_token_enc,
        oauth_refresh_token_enc = COALESCE(excluded.oauth_refresh_token_enc, email_accounts.oauth_refresh_token_enc),
        token_expires_at = excluded.token_expires_at,
        scopes = excluded.scopes,
        provider_account_id = excluded.provider_account_id,
        sync_cursor = COALESCE(excluded.sync_cursor, email_accounts.sync_cursor),
        last_reauth_at = NOW(),
        status = 'active',
        last_error = NULL,
        updated_at = NOW()`,
      [
        accountId, wsId, tokens.email, safeDisplayName, tokens.avatarUrl, safeDisplayName, tokens.email,
        existingCount === 0 ? 1 : 0,
        encryptSecret(tokens.accessToken),
        tokens.refreshToken ? encryptSecret(tokens.refreshToken) : null,
        tokens.expiresAt, tokens.scopes, tokens.providerAccountId || tokens.email, tokens.historyId || null
      ]
    );

    if (!tokens.refreshToken && !existingAccount?.oauth_refresh_token_enc) {
      await execute('UPDATE email_accounts SET last_error = $1 WHERE id = $2', [
        'Connected without refresh token — revoke app access in Google Account and reconnect with consent if expired later.', accountId
      ]);
    }

    await logActivity('email', 'gmail_connect', 'success', `Connected Gmail account ${tokens.email}`, wsId);
    await logEmailAudit(accountId, 'user', existingAccount ? 'oauth_reconnected' : 'oauth_connected', 'email_account', accountId, `Connected Gmail (${tokens.email})`, 'success', wsId);
    syncEmailAccount(accountId, { maxResults: 20, workspaceId: wsId }).catch(() => {});

    res.redirect(`${returnOrigin}/?connected=gmail&tab=email&emailTab=settings&name=${encodeURIComponent(tokens.email)}`);
  } catch (err) {
    res.redirect(`${returnOrigin}/?tab=email&emailTab=settings&error=${encodeURIComponent(err.message)}`);
  }
});

// ============================================================================
// MICROSOFT / OUTLOOK OAUTH
// ============================================================================
router.get('/outlook', async (req, res) => {
  const wsId = req.user?.workspaceId || DEFAULT_WORKSPACE_ID;
  const returnOrigin = await resolveSafeReturnOrigin(req, wsId);
  try {
    const redirectUri = await resolveOutlookRedirectUri(req, wsId);
    const state = await createSignedOAuthState({ provider: 'outlook_oauth', redirectUri, returnOrigin, workspaceId: wsId });
    const url = await getMicrosoftAuthUrl(redirectUri, state, wsId);
    res.redirect(url);
  } catch (err) {
    res.status(400).json({ success: false, error: `Outlook OAuth Error: ${err.message}` });
  }
});

router.get('/outlook/callback', async (req, res) => {
  const { code, error, error_description, state } = req.query;
  let returnOrigin = await resolveSafeReturnOrigin(req);

  let stateData;
  try {
    stateData = await consumeSignedOAuthState(String(state || ''), 'outlook_oauth');
    if (stateData.returnOrigin) returnOrigin = stateData.returnOrigin;
  } catch (stateErr) {
    return res.status(403).json({ success: false, error: stateErr.message });
  }

  if (error) return res.redirect(`${returnOrigin}/?error=${encodeURIComponent(String(error_description || error))}`);
  if (!code) return res.redirect(`${returnOrigin}/?error=no_code_provided`);

  try {
    const wsId = stateData.workspaceId || DEFAULT_WORKSPACE_ID;
    const redirectUri = stateData.redirectUri || (await resolveOutlookRedirectUri(req, wsId));
    const tokens = await exchangeMicrosoftCode(String(code), redirectUri, wsId);
    const baseAcctId = `em_outlook_${crypto.createHash('md5').update(tokens.email).digest('hex').slice(0, 12)}`;
    const accountId = wsId === DEFAULT_WORKSPACE_ID ? baseAcctId : `${baseAcctId}_${wsId.slice(0, 8)}`;
    const existingCount = Number((await queryOne('SELECT COUNT(*)::int AS c FROM email_accounts WHERE workspace_id = $1', [wsId]))?.c || 0);

    const safeDisplayName = tokens.displayName && String(tokens.displayName).trim().toLowerCase() !== 'null'
      ? String(tokens.displayName).trim()
      : tokens.email;

    await execute(
      `INSERT INTO email_accounts (
        id, workspace_id, provider, email_address, display_name, custom_label,
        sender_name, reply_to, is_default,
        oauth_access_token_enc, oauth_refresh_token_enc, token_expires_at, scopes, metadata_json, status, last_error, updated_at
      ) VALUES ($1,$2,'microsoft_oauth',$3,$4,NULL,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,'active',NULL,NOW())
      ON CONFLICT(id) DO UPDATE SET
        display_name = COALESCE(NULLIF(NULLIF(BTRIM(email_accounts.custom_label), ''), 'null'), excluded.display_name),
        oauth_access_token_enc = excluded.oauth_access_token_enc,
        oauth_refresh_token_enc = COALESCE(excluded.oauth_refresh_token_enc, email_accounts.oauth_refresh_token_enc),
        token_expires_at = excluded.token_expires_at,
        scopes = excluded.scopes,
        status = 'active',
        last_error = NULL,
        updated_at = NOW()`,
      [
        accountId, wsId, tokens.email, safeDisplayName, safeDisplayName, tokens.email,
        existingCount === 0 ? 1 : 0,
        encryptSecret(tokens.accessToken),
        tokens.refreshToken ? encryptSecret(tokens.refreshToken) : null,
        tokens.expiresAt, tokens.scopes, JSON.stringify({ microsoftId: tokens.microsoftId })
      ]
    );

    await logActivity('email', 'outlook_connect', 'success', `Connected Outlook account ${tokens.email}`, wsId);
    await logEmailAudit(accountId, 'user', 'oauth_connected', 'email_account', accountId, `Connected Outlook (${tokens.email})`, 'success', wsId);
    res.redirect(`${returnOrigin}/?connected=outlook&name=${encodeURIComponent(tokens.email)}`);
  } catch (err) {
    res.redirect(`${returnOrigin}/?error=${encodeURIComponent(err.message)}`);
  }
});

module.exports = router;
