const express = require('express');
const crypto = require('node:crypto');
const router = express.Router();

// Single-admin mode: the app has exactly one login (the admin). Public sign-up and creating or
// inviting other users are turned off. Set SINGLE_ADMIN_MODE=false in .env to turn it off again.
// Defaults to ON, except under the automated test suite (vitest) unless a test switches it on explicitly.
function isSingleAdminMode() {
  const v = String(process.env.SINGLE_ADMIN_MODE || '').trim().toLowerCase();
  if (v === 'true') return true;
  if (v === 'false') return false;
  return process.env.NODE_ENV !== 'test' && !process.env.VITEST;
}
function rejectInSingleAdminMode(res) {
  return res.status(403).json({
    success: false,
    code: 'single_admin_mode',
    error: 'Sign-up is turned off. This app has a single admin login; ask the admin for the credentials.'
  });
}
const {
  query, queryOne, execute, withTransaction, logActivity,
  encryptChannelToken, seedWorkspaceDefaults
} = require('../db');
const { DEFAULT_WORKSPACE_ID } = require('../services/requestContext');
const { getYouTubeAuthUrl, exchangeYouTubeCode, getYouTubeChannelsInfo } = require('../services/youtube');
const { getInstagramAuthUrl, exchangeInstagramCode } = require('../services/instagram');
const { getFacebookAuthUrl, exchangeFacebookCode } = require('../services/facebook');
const { ensureEmailSchema } = require('../services/emailSchema');
const { ensureExtendedSchema } = require('../services/schemaUpgrades');
const { encryptSecret, hasMasterKey } = require('../services/cryptoVault');
const { isOriginAllowed, createRateLimiter, getClientIp } = require('../middleware/security');
const {
  VALID_ROLES,
  ROLE_UUIDS,
  MAX_FAILED_LOGIN_ATTEMPTS,
  LOCKOUT_MS,
  ensureAuthSchema,
  hashPassword,
  verifyPassword,
  needsPasswordRehash,
  hashTokenSha256,
  hashApiKey,
  logAuthAudit,
  setSessionCookies,
  clearSessionCookies,
  revokeAllUserSessions,
  createUserSession,
  requireAuth,
  requireRole,
  isAuthRequired
} = require('../middleware/auth');
const {
  isSystemEmailConfigured,
  getSystemEmailStatus,
  sendVerificationEmail,
  sendPasswordResetEmail,
  sendPasswordChangedNotice
} = require('../services/systemEmail');
const {
  getGmailAuthUrl,
  exchangeGmailCode,
  resolveBackendOrigin,
  resolveGmailRedirectUri,
  resolveYouTubeRedirectUri,
  resolveInstagramRedirectUri,
  resolveFacebookRedirectUri,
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

const registerLimiter = createRateLimiter({
  name: 'auth_register',
  windowMs: 60 * 60 * 1000,
  maxRequests: () => Number(process.env.RATE_LIMIT_REGISTER_MAX || 12)
});

const recoveryLimiter = createRateLimiter({
  name: 'auth_recovery',
  windowMs: 15 * 60 * 1000,
  maxRequests: () => Number(process.env.RATE_LIMIT_RECOVERY_MAX || 6),
  keyFn: (req) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    return `${getClientIp(req)}:${email || 'none'}`;
  }
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const EMAIL_VERIFICATION_TTL_MINUTES = 60;
const PASSWORD_RESET_TTL_MINUTES = 20;
const DUMMY_ARGON2_HASH = '$argon2id$v=19$m=65536,t=3,p=1$YWFhYWFhYWFhYWFhYWFhYQ$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

function validateStrongPassword(password) {
  const pw = String(password || '');
  if (pw.length < 10 || pw.length > 128) {
    return 'Password must be between 10 and 128 characters.';
  }
  const hasUpper = /[A-Z]/.test(pw);
  const hasLower = /[a-z]/.test(pw);
  const hasDigit = /\d/.test(pw);
  const hasSymbol = /[^A-Za-z0-9]/.test(pw);
  if (!hasUpper || !hasLower || !hasDigit || !hasSymbol) {
    return 'Password must include uppercase, lowercase, a number, and a special character.';
  }
  return null;
}

function normalizeEmail(raw) {
  return String(raw || '').trim().toLowerCase();
}

function resolvePublicAppOrigin(req) {
  const configured = (process.env.CLIENT_APP_URL || '').trim().replace(/\/+$/, '');
  if (configured && /^https?:\/\//i.test(configured)) {
    return configured;
  }
  const host = req.get('host');
  const proto = req.get('x-forwarded-proto') || req.protocol || 'http';
  if (host) {
    return `${proto}://${host}`;
  }
  return 'http://localhost:5000';
}

function isDevLocalVerificationEnabled() {
  return process.env.NODE_ENV === 'development' && !isSystemEmailConfigured();
}

async function deriveUniqueUsername(tx, email, fullName) {
  const localPart = String(email || '').split('@')[0] || String(fullName || 'user');
  let base = localPart.toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 26);
  if (base.length < 3) base = `user_${base || 'sm'}`;

  const existing = await tx.queryOne('SELECT id FROM auth_users WHERE LOWER(username) = LOWER($1)', [base]);
  if (!existing) return base;

  for (let i = 0; i < 6; i++) {
    const candidate = `${base.slice(0, 24)}_${crypto.randomBytes(3).toString('hex')}`;
    const taken = await tx.queryOne('SELECT id FROM auth_users WHERE LOWER(username) = LOWER($1)', [candidate]);
    if (!taken) return candidate;
  }
  return `user_${crypto.randomUUID().slice(0, 12)}`;
}

async function issueEmailVerificationToken(txOrDb, userId, email) {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashTokenSha256(rawToken);
  const expiresAt = new Date(Date.now() + EMAIL_VERIFICATION_TTL_MINUTES * 60 * 1000).toISOString();

  await txOrDb.execute(
    'UPDATE email_verification_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL',
    [userId]
  );
  await txOrDb.execute(
    `INSERT INTO email_verification_tokens (user_id, email, token_hash, expires_at)
     VALUES ($1, $2, $3, $4)`,
    [userId, email, tokenHash, expiresAt]
  );
  return { rawToken, expiresAt };
}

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
// SESSION, REGISTRATION, EMAIL VERIFICATION & PASSWORD RECOVERY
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
    singleAdminMode: isSingleAdminMode(),
    registrationEnabled: !isSingleAdminMode(),
    emailDeliveryConfigured: isSystemEmailConfigured(),
    user: req.user
      ? {
          id: req.user.id,
          username: req.user.username,
          email: req.user.email || null,
          displayName: req.user.displayName,
          role: req.user.role,
          workspaceId: req.user.workspaceId,
          workspaceName: req.user.workspaceName || null,
          emailVerified: req.user.emailVerified,
          isSuperAdmin: Boolean(req.user.isSuperAdmin),
          timezone: req.user.timezone || 'UTC',
          rememberMe: Boolean(req.user.rememberMe)
        }
      : null,
    workspaces
  });
});

// Preserved first-admin setup endpoint (only works when zero users exist; super-admin role)
router.post('/setup', authAttemptLimiter, async (req, res) => {
  try {
    await ensureAuthSchema();

    const username = String(req.body?.username || 'admin').trim().toLowerCase();
    const email = req.body?.email ? normalizeEmail(req.body.email) : null;
    const password = String(req.body?.password || '');
    const displayName = String(req.body?.displayName || 'Global Administrator').trim();

    if (!/^[a-z0-9_.-]{3,40}$/.test(username)) {
      return res.status(400).json({ success: false, error: 'Username must be 3-40 alphanumeric/dot/dash/underscore characters.' });
    }
    if (email && !EMAIL_RE.test(email)) {
      return res.status(400).json({ success: false, error: 'Please provide a valid email address.' });
    }
    if (password.length < 10) {
      return res.status(400).json({ success: false, error: 'Password must be at least 10 characters.' });
    }

    const passwordHash = await hashPassword(password);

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
        `INSERT INTO auth_users (
           username, email, display_name, role, workspace_id, password_hash, status,
           email_verified, email_verified_at, is_super_admin
         )
         VALUES ($1, $2, $3, 'admin', $4, $5, 'active', TRUE, NOW(), TRUE)
         RETURNING id, username, email, display_name, role, workspace_id, email_verified, is_super_admin`,
        [username, email, displayName, DEFAULT_WORKSPACE_ID, passwordHash]
      );
      await tx.execute(
        `UPDATE workspaces SET owner_user_id = COALESCE(owner_user_id, $1) WHERE id = $2`,
        [u.id, DEFAULT_WORKSPACE_ID]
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
    const sess = await createUserSession(createdUser, req);
    setSessionCookies(res, sess.token, sess.csrfToken, req, { ttlSeconds: sess.ttlSeconds });
    await logAuthAudit({
      userId: createdUser.id,
      workspaceId: DEFAULT_WORKSPACE_ID,
      eventType: 'super_admin_setup',
      status: 'success',
      email: createdUser.email,
      req
    });

    res.status(201).json({
      success: true,
      token: sess.token,
      user: {
        id: createdUser.id,
        username: createdUser.username,
        email: createdUser.email || null,
        displayName: createdUser.display_name,
        role: createdUser.role,
        workspaceId: createdUser.workspace_id,
        emailVerified: true,
        isSuperAdmin: true
      }
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Public User Registration (creates isolated private workspace + workspace owner role; NEVER super-admin)
router.post('/register', registerLimiter, async (req, res) => {
  if (isSingleAdminMode()) return rejectInSingleAdminMode(res);
  try {
    await ensureAuthSchema();

    const fullName = String(req.body?.fullName || req.body?.displayName || '').trim();
    const email = normalizeEmail(req.body?.email);
    const password = String(req.body?.password || '');
    const confirmPassword = String(req.body?.confirmPassword ?? '');
    const workspaceNameInput = String(req.body?.workspaceName || '').trim();

    if (fullName.length < 2 || fullName.length > 80) {
      return res.status(400).json({ success: false, error: 'Full name must be between 2 and 80 characters.' });
    }
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
      return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
    }
    if (password !== confirmPassword) {
      return res.status(400).json({ success: false, error: 'Password and confirm password do not match.' });
    }
    const pwErr = validateStrongPassword(password);
    if (pwErr) {
      return res.status(400).json({ success: false, error: pwErr });
    }

    if (process.env.NODE_ENV === 'production' && !isSystemEmailConfigured()) {
      return res.status(503).json({
        success: false,
        code: 'SMTP_NOT_CONFIGURED',
        smtpConfigured: false,
        error: 'Email verification service is not configured on this server. Configure SMTP_* environment variables to enable registration.'
      });
    }

    const existingEmail = await queryOne('SELECT id FROM auth_users WHERE LOWER(email) = LOWER($1)', [email]);
    if (existingEmail) {
      await logAuthAudit({ eventType: 'register', status: 'blocked', email, req, metadata: { reason: 'duplicate_email' } });
      return res.status(409).json({ success: false, error: 'An account with this email address already exists.' });
    }

    const passwordHash = await hashPassword(password);
    const rawWsName = workspaceNameInput || `${fullName.split(/\s+/)[0]}'s Workspace`;
    const slugBase = rawWsName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28) || 'workspace';

    const regResult = await withTransaction(async (tx) => {
      const duplicateCheck = await tx.queryOne('SELECT id FROM auth_users WHERE LOWER(email) = LOWER($1)', [email]);
      if (duplicateCheck) {
        return { duplicate: true };
      }

      const username = await deriveUniqueUsername(tx, email, fullName);
      const wsSlug = `${slugBase}-${crypto.randomBytes(4).toString('hex')}`;
      const ws = await tx.queryOne(
        `INSERT INTO workspaces (slug, name, plan, status)
         VALUES ($1, $2, 'pro', 'active')
         RETURNING id, slug, name, plan`,
        [wsSlug, rawWsName.slice(0, 80)]
      );

      const user = await tx.queryOne(
        `INSERT INTO auth_users (
           username, email, display_name, role, workspace_id, password_hash, status,
           email_verified, is_super_admin
         )
         VALUES ($1, $2, $3, 'owner', $4, $5, 'active', FALSE, FALSE)
         RETURNING id, username, email, display_name, role, workspace_id, email_verified, is_super_admin, created_at`,
        [username, email, fullName, ws.id, passwordHash]
      );

      await tx.execute('UPDATE workspaces SET owner_user_id = $1 WHERE id = $2', [user.id, ws.id]);
      await tx.execute(
        `INSERT INTO workspace_members (workspace_id, user_id, role_id, role_name, status)
         VALUES ($1, $2, $3, 'owner', 'active')`,
        [ws.id, user.id, ROLE_UUIDS.owner]
      );

      const { rawToken } = await issueEmailVerificationToken(tx, user.id, email);
      return { duplicate: false, user, workspace: ws, verificationToken: rawToken };
    });

    if (regResult.duplicate) {
      return res.status(409).json({ success: false, error: 'An account with this email address already exists.' });
    }

    const { user, workspace, verificationToken } = regResult;
    await seedWorkspaceDefaults(workspace.id);
    await ensureExtendedSchema(workspace.id);
    await ensureEmailSchema(workspace.id);

    const appOrigin = resolvePublicAppOrigin(req);
    const verifyUrl = `${appOrigin}/verify-email?token=${encodeURIComponent(verificationToken)}`;
    const mailResult = await sendVerificationEmail({
      to: email,
      fullName,
      verifyUrl,
      expiresMinutes: EMAIL_VERIFICATION_TTL_MINUTES
    });

    await logAuthAudit({
      userId: user.id,
      workspaceId: workspace.id,
      eventType: 'register',
      status: 'success',
      email,
      req,
      metadata: { emailDelivered: mailResult.delivered, emailMode: mailResult.mode }
    });

    const devLocalMode = isDevLocalVerificationEnabled();
    const responseMessage = mailResult.delivered
      ? 'Account created! Please check your email and click the verification link to activate your workspace.'
      : devLocalMode
        ? 'Local email verification enabled (SMTP is not configured). Verify your account using the link shown below.'
        : 'Account created, but we could not send the verification email. Check SMTP configuration or resend verification.';

    res.status(201).json({
      success: true,
      requiresVerification: true,
      emailSent: mailResult.delivered,
      smtpConfigured: mailResult.smtpConfigured,
      devLocalMode,
      ...(devLocalMode ? { devVerificationUrl: verifyUrl } : {}),
      deliveryError: mailResult.delivered || mailResult.mode === 'dev_console' ? null : (mailResult.error || 'Email could not be delivered.'),
      message: responseMessage,
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        displayName: user.display_name,
        role: 'owner',
        workspaceId: workspace.id,
        emailVerified: false,
        isSuperAdmin: false
      },
      workspace: {
        id: workspace.id,
        slug: workspace.slug,
        name: workspace.name
      }
    });
  } catch (err) {
    if (err?.code === '23505') {
      return res.status(409).json({ success: false, error: 'An account with this email address already exists.' });
    }
    res.status(400).json({ success: false, error: err.message });
  }
});

// Verify Email Token (single-use, hashed at rest)
router.post('/verify-email', authAttemptLimiter, async (req, res) => {
  try {
    await ensureAuthSchema();
    const rawToken = String(req.body?.token || req.query?.token || '').trim();
    if (!rawToken || rawToken.length < 32) {
      return res.status(400).json({ success: false, error: 'Invalid or missing verification token.' });
    }

    const tokenHash = hashTokenSha256(rawToken);
    const result = await withTransaction(async (tx) => {
      const tokenRow = await tx.queryOne(
        `UPDATE email_verification_tokens
         SET used_at = NOW()
         WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()
         RETURNING id, user_id, email`,
        [tokenHash]
      );
      if (!tokenRow) {
        return null;
      }

      const user = await tx.queryOne(
        `UPDATE auth_users
         SET email_verified = TRUE,
             email_verified_at = COALESCE(email_verified_at, NOW()),
             updated_at = NOW()
         WHERE id = $1
         RETURNING id, email, workspace_id, display_name`,
        [tokenRow.user_id]
      );
      await tx.execute(
        'UPDATE email_verification_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL',
        [tokenRow.user_id]
      );
      return user;
    });

    if (!result) {
      await logAuthAudit({ eventType: 'email_verified', status: 'failed', req, metadata: { reason: 'invalid_or_expired_token' } });
      return res.status(400).json({
        success: false,
        error: 'Verification link is invalid, expired, or has already been used. Please request a new verification email.'
      });
    }

    await logAuthAudit({
      userId: result.id,
      workspaceId: result.workspace_id,
      eventType: 'email_verified',
      status: 'success',
      email: result.email,
      req
    });

    res.json({
      success: true,
      message: 'Your email address has been verified. You can now sign in to your workspace.'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Resend Verification Email (generic response to prevent email enumeration)
router.post('/resend-verification', recoveryLimiter, async (req, res) => {
  try {
    await ensureAuthSchema();
    const email = normalizeEmail(req.body?.email);
    if (!email || !EMAIL_RE.test(email)) {
      return res.status(400).json({ success: false, error: 'Please provide a valid email address.' });
    }

    if (!isSystemEmailConfigured()) {
      if (process.env.NODE_ENV === 'production') {
        return res.status(503).json({
          success: false,
          code: 'SMTP_NOT_CONFIGURED',
          emailSent: false,
          smtpConfigured: false,
          error: 'Email delivery is not configured on this server (SMTP_HOST missing). Configure SMTP_* environment variables.'
        });
      }

      const devLocalMode = isDevLocalVerificationEnabled();
      let generatedVerifyUrl = null;
      const user = await queryOne(
        'SELECT id, email, display_name, workspace_id, email_verified, status FROM auth_users WHERE LOWER(email) = LOWER($1)',
        [email]
      );
      if (user && !user.email_verified && user.status === 'active') {
        const { rawToken } = await issueEmailVerificationToken({ queryOne, execute }, user.id, user.email);
        const verifyUrl = `${resolvePublicAppOrigin(req)}/verify-email?token=${encodeURIComponent(rawToken)}`;
        await sendVerificationEmail({ to: user.email, fullName: user.display_name, verifyUrl, expiresMinutes: EMAIL_VERIFICATION_TTL_MINUTES });
        if (devLocalMode) {
          generatedVerifyUrl = verifyUrl;
        }
        await logAuthAudit({
          userId: user.id,
          workspaceId: user.workspace_id,
          eventType: 'verification_resent',
          status: 'success',
          email: user.email,
          req,
          metadata: { mode: 'dev_console' }
        });
      }
      return res.json({
        success: true,
        emailSent: false,
        smtpConfigured: false,
        devLocalMode,
        ...(devLocalMode && generatedVerifyUrl ? { devVerificationUrl: generatedVerifyUrl } : {}),
        message: devLocalMode
          ? (generatedVerifyUrl
              ? 'A new local verification link has been generated (SMTP is not configured).'
              : 'If an unverified account exists for that email address, a new verification link has been generated.')
          : 'Verification link generated. Check your development server terminal.'
      });
    }

    const user = await queryOne(
      'SELECT id, email, display_name, workspace_id, email_verified, status FROM auth_users WHERE LOWER(email) = LOWER($1)',
      [email]
    );

    if (user && !user.email_verified && user.status === 'active') {
      const { rawToken } = await issueEmailVerificationToken({ queryOne, execute }, user.id, user.email);
      const verifyUrl = `${resolvePublicAppOrigin(req)}/verify-email?token=${encodeURIComponent(rawToken)}`;
      const mailResult = await sendVerificationEmail({
        to: user.email,
        fullName: user.display_name,
        verifyUrl,
        expiresMinutes: EMAIL_VERIFICATION_TTL_MINUTES
      });
      if (!mailResult.delivered) {
        return res.status(503).json({
          success: false,
          emailSent: false,
          error: 'Unable to send verification email right now. Please try again shortly.'
        });
      }
      await logAuthAudit({
        userId: user.id,
        workspaceId: user.workspace_id,
        eventType: 'verification_resent',
        status: 'success',
        email: user.email,
        req
      });
    }

    res.json({
      success: true,
      emailSent: true,
      message: 'If an unverified account exists for that email address, a new verification link has been sent.'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Email or Username Login with Lockout, Progressive Delay, Remember-Me & Session Rotation
router.post('/login', authAttemptLimiter, async (req, res) => {
  try {
    await ensureAuthSchema();
    const identifier = String(req.body?.email || req.body?.username || req.body?.identifier || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const rememberMe = Boolean(req.body?.rememberMe);

    if (!identifier || !password) {
      return res.status(400).json({ success: false, error: 'Email/username and password are required.' });
    }

    const user = await queryOne(
      `SELECT * FROM auth_users WHERE LOWER(email) = LOWER($1) OR LOWER(username) = LOWER($1) LIMIT 1`,
      [identifier]
    );

    if (!user) {
      await verifyPassword(password, DUMMY_ARGON2_HASH).catch(() => false);
      await logAuthAudit({ eventType: 'login_failed', status: 'failed', email: identifier.includes('@') ? identifier : null, req, metadata: { reason: 'unknown_user' } });
      return res.status(401).json({ success: false, error: 'Invalid credentials.' });
    }

    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      await verifyPassword(password, DUMMY_ARGON2_HASH).catch(() => false);
      await logAuthAudit({
        userId: user.id,
        workspaceId: user.workspace_id,
        eventType: 'login_blocked_locked',
        status: 'blocked',
        email: user.email || identifier,
        req
      });
      // Return generic 401 so lockout status cannot be used to enumerate email existence
      return res.status(401).json({ success: false, error: 'Invalid credentials.' });
    }

    // Progressive delay after repeated failed attempts (skipped in test to keep suite deterministic)
    const priorAttempts = Number(user.failed_attempts || 0);
    if (priorAttempts >= 2 && process.env.NODE_ENV !== 'test') {
      const delayMs = Math.min(2000, priorAttempts * 300);
      await new Promise((r) => setTimeout(r, delayMs));
    }

    const passwordValid = await verifyPassword(password, user.password_hash);
    if (!passwordValid) {
      const nextAttempts = priorAttempts + 1;
      const lockedUntil = nextAttempts >= MAX_FAILED_LOGIN_ATTEMPTS
        ? new Date(Date.now() + LOCKOUT_MS).toISOString()
        : null;
      await execute(
        'UPDATE auth_users SET failed_attempts = $1, locked_until = $2, updated_at = NOW() WHERE id = $3',
        [nextAttempts, lockedUntil, user.id]
      );
      await logAuthAudit({
        userId: user.id,
        workspaceId: user.workspace_id,
        eventType: lockedUntil ? 'account_locked' : 'login_failed',
        status: 'failed',
        email: user.email || identifier,
        req,
        metadata: { attempts: nextAttempts }
      });
      return res.status(401).json({ success: false, error: 'Invalid credentials.' });
    }

    if (user.status !== 'active') {
      await logAuthAudit({
        userId: user.id,
        workspaceId: user.workspace_id,
        eventType: 'login_failed',
        status: 'blocked',
        email: user.email || identifier,
        req,
        metadata: { reason: 'inactive_account' }
      });
      return res.status(401).json({ success: false, error: 'Invalid credentials.' });
    }

    if (!user.email_verified) {
      await logAuthAudit({
        userId: user.id,
        workspaceId: user.workspace_id,
        eventType: 'login_unverified',
        status: 'blocked',
        email: user.email || identifier,
        req
      });
      return res.status(403).json({
        success: false,
        code: 'EMAIL_NOT_VERIFIED',
        error: 'Please verify your email address before signing in. You can request a new verification email below.'
      });
    }

    // Upgrade legacy scrypt hashes to Argon2id transparently on login
    if (needsPasswordRehash(user.password_hash)) {
      const upgradedHash = await hashPassword(password);
      await execute(
        'UPDATE auth_users SET password_hash = $1, failed_attempts = 0, locked_until = NULL, last_login_at = NOW(), updated_at = NOW() WHERE id = $2',
        [upgradedHash, user.id]
      );
    } else {
      await execute(
        'UPDATE auth_users SET failed_attempts = 0, locked_until = NULL, last_login_at = NOW(), updated_at = NOW() WHERE id = $1',
        [user.id]
      );
    }

    const sess = await createUserSession(user, req, null, null, {
      rememberMe,
      revokeSessionId: req.user?.sessionId || null
    });
    setSessionCookies(res, sess.token, sess.csrfToken, req, { ttlSeconds: sess.ttlSeconds });

    await logAuthAudit({
      userId: user.id,
      workspaceId: sess.workspaceId,
      eventType: 'login_success',
      status: 'success',
      email: user.email || identifier,
      req,
      metadata: { rememberMe, sessionId: sess.sessionId }
    });

    res.json({
      success: true,
      token: sess.token,
      user: {
        id: user.id,
        username: user.username,
        email: user.email || null,
        displayName: user.display_name,
        role: sess.role,
        workspaceId: sess.workspaceId,
        emailVerified: true,
        isSuperAdmin: Boolean(user.is_super_admin),
        rememberMe
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/logout', async (req, res) => {
  if (req.user?.sessionId) {
    await execute('UPDATE auth_sessions SET revoked_at = NOW() WHERE id = $1', [req.user.sessionId]).catch(() => {});
    await logAuthAudit({
      userId: req.user.id,
      workspaceId: req.user.workspaceId,
      eventType: 'logout',
      status: 'success',
      email: req.user.email,
      req
    });
  }
  clearSessionCookies(res, req);
  res.json({ success: true });
});

// Forgot Password (rate-limited, generic response, single-use hashed token with 20m TTL)
router.post('/forgot-password', recoveryLimiter, async (req, res) => {
  try {
    await ensureAuthSchema();
    const email = normalizeEmail(req.body?.email);
    if (!email || !EMAIL_RE.test(email)) {
      return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
    }

    if (!isSystemEmailConfigured()) {
      if (process.env.NODE_ENV === 'production') {
        return res.status(503).json({
          success: false,
          code: 'SMTP_NOT_CONFIGURED',
          emailSent: false,
          smtpConfigured: false,
          error: 'Password reset emails cannot be sent because SMTP is not configured (SMTP_HOST missing). Configure SMTP_* environment variables.'
        });
      }

      const devLocalMode = isDevLocalVerificationEnabled();
      let generatedResetUrl = null;
      const devUser = await queryOne(
        'SELECT id, email, display_name, workspace_id, status FROM auth_users WHERE LOWER(email) = LOWER($1)',
        [email]
      );
      if (devUser && devUser.status === 'active') {
        const rawToken = crypto.randomBytes(32).toString('hex');
        const tokenHash = hashTokenSha256(rawToken);
        const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MINUTES * 60 * 1000).toISOString();
        await withTransaction(async (tx) => {
          await tx.execute('UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL', [devUser.id]);
          await tx.execute(
            'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at, requested_ip) VALUES ($1, $2, $3, $4)',
            [devUser.id, tokenHash, expiresAt, getClientIp(req)]
          );
        });
        const resetUrl = `${resolvePublicAppOrigin(req)}/reset-password?token=${encodeURIComponent(rawToken)}`;
        await sendPasswordResetEmail({ to: devUser.email, fullName: devUser.display_name, resetUrl, expiresMinutes: PASSWORD_RESET_TTL_MINUTES });
        if (devLocalMode) {
          generatedResetUrl = resetUrl;
        }
        await logAuthAudit({
          userId: devUser.id,
          workspaceId: devUser.workspace_id,
          eventType: 'password_reset_requested',
          status: 'success',
          email: devUser.email,
          req,
          metadata: { mode: 'dev_console' }
        });
      }
      return res.json({
        success: true,
        emailSent: false,
        smtpConfigured: false,
        devLocalMode,
        ...(devLocalMode && generatedResetUrl ? { devResetUrl: generatedResetUrl } : {}),
        message: devLocalMode
          ? (generatedResetUrl
              ? 'Local password reset link generated (SMTP is not configured).'
              : 'If an account with that email address exists, a password reset link has been generated.')
          : 'Password reset link generated. Check your development server terminal.'
      });
    }

    const user = await queryOne(
      'SELECT id, email, display_name, workspace_id, status FROM auth_users WHERE LOWER(email) = LOWER($1)',
      [email]
    );

    if (user && user.status === 'active') {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = hashTokenSha256(rawToken);
      const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MINUTES * 60 * 1000).toISOString();

      await withTransaction(async (tx) => {
        await tx.execute('UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL', [user.id]);
        await tx.execute(
          'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at, requested_ip) VALUES ($1, $2, $3, $4)',
          [user.id, tokenHash, expiresAt, getClientIp(req)]
        );
      });

      const resetUrl = `${resolvePublicAppOrigin(req)}/reset-password?token=${encodeURIComponent(rawToken)}`;
      const mailResult = await sendPasswordResetEmail({
        to: user.email,
        fullName: user.display_name,
        resetUrl,
        expiresMinutes: PASSWORD_RESET_TTL_MINUTES
      });

      if (!mailResult.delivered) {
        await execute('DELETE FROM password_reset_tokens WHERE token_hash = $1', [tokenHash]).catch(() => {});
        await logAuthAudit({
          userId: user.id,
          workspaceId: user.workspace_id,
          eventType: 'password_reset_requested',
          status: 'failed',
          email: user.email,
          req,
          metadata: { reason: 'smtp_delivery_failed' }
        });
        return res.status(503).json({
          success: false,
          emailSent: false,
          error: 'Unable to deliver password reset email right now. Please try again later.'
        });
      }

      await logAuthAudit({
        userId: user.id,
        workspaceId: user.workspace_id,
        eventType: 'password_reset_requested',
        status: 'success',
        email: user.email,
        req
      });
    } else {
      await logAuthAudit({
        eventType: 'password_reset_requested',
        status: 'success',
        email,
        req,
        metadata: { matched: false }
      });
    }

    res.json({
      success: true,
      emailSent: true,
      message: 'If an account with that email address exists, a password reset link has been sent.'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Reset Password (single-use token, Argon2id hash, revokes ALL sessions)
router.post('/reset-password', authAttemptLimiter, async (req, res) => {
  try {
    await ensureAuthSchema();
    const rawToken = String(req.body?.token || '').trim();
    const password = String(req.body?.password || '');
    const confirmPassword = String(req.body?.confirmPassword ?? '');

    if (!rawToken || rawToken.length < 32) {
      return res.status(400).json({ success: false, error: 'Invalid or expired password reset token.' });
    }
    if (password !== confirmPassword) {
      return res.status(400).json({ success: false, error: 'Password and confirm password do not match.' });
    }
    const pwErr = validateStrongPassword(password);
    if (pwErr) {
      return res.status(400).json({ success: false, error: pwErr });
    }

    if (process.env.NODE_ENV === 'production' && !isSystemEmailConfigured()) {
      return res.status(503).json({
        success: false,
        code: 'SMTP_NOT_CONFIGURED',
        smtpConfigured: false,
        error: 'Email verification service is not configured on this server. Configure SMTP_* environment variables to enable registration.'
      });
    }

    const tokenHash = hashTokenSha256(rawToken);
    const passwordHash = await hashPassword(password);

    const updatedUser = await withTransaction(async (tx) => {
      const tokenRow = await tx.queryOne(
        `UPDATE password_reset_tokens
         SET used_at = NOW()
         WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()
         RETURNING id, user_id`,
        [tokenHash]
      );
      if (!tokenRow) return null;

      const user = await tx.queryOne(
        `UPDATE auth_users
         SET password_hash = $1,
             password_changed_at = NOW(),
             failed_attempts = 0,
             locked_until = NULL,
             email_verified = TRUE,
             email_verified_at = COALESCE(email_verified_at, NOW()),
             updated_at = NOW()
         WHERE id = $2 AND status = 'active'
         RETURNING id, email, display_name, workspace_id`,
        [passwordHash, tokenRow.user_id]
      );
      if (!user) return null;

      await tx.execute(
        'UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL',
        [user.id]
      );
      await tx.execute(
        'UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
        [user.id]
      );
      return user;
    });

    if (!updatedUser) {
      await logAuthAudit({ eventType: 'password_reset_completed', status: 'failed', req, metadata: { reason: 'invalid_or_expired_token' } });
      return res.status(400).json({
        success: false,
        error: 'Password reset link is invalid, expired, or has already been used. Please request a new one.'
      });
    }

    clearSessionCookies(res, req);
    await logAuthAudit({
      userId: updatedUser.id,
      workspaceId: updatedUser.workspace_id,
      eventType: 'password_reset_completed',
      status: 'success',
      email: updatedUser.email,
      req
    });
    sendPasswordChangedNotice({ to: updatedUser.email, fullName: updatedUser.display_name }).catch(() => {});

    res.json({
      success: true,
      message: 'Your password has been reset successfully. You can now sign in with your new password.'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// SELF-SERVICE ACCOUNT, PROFILE, PASSWORD CHANGE & SESSIONS
// ============================================================================
router.get('/me', requireAuth, async (req, res) => {
  try {
    const userRow = await queryOne(
      `SELECT id, username, email, display_name, role, workspace_id, status, email_verified,
              email_verified_at, is_super_admin, timezone, avatar_url, last_login_at, created_at
       FROM auth_users WHERE id = $1`,
      [req.user.id]
    );
    if (!userRow) return res.status(404).json({ success: false, error: 'Account not found.' });

    const workspaces = await query(
      `SELECT w.id, w.slug, w.name, w.plan, w.status, m.role_name
       FROM workspace_members m
       JOIN workspaces w ON w.id = m.workspace_id
       WHERE m.user_id = $1 AND m.status = 'active' AND w.status = 'active'
       ORDER BY w.created_at ASC`,
      [req.user.id]
    );

    res.json({
      success: true,
      user: {
        id: userRow.id,
        username: userRow.username,
        email: userRow.email,
        displayName: userRow.display_name,
        role: req.user.role,
        workspaceId: req.user.workspaceId,
        workspaceName: req.user.workspaceName || null,
        emailVerified: Boolean(userRow.email_verified),
        emailVerifiedAt: userRow.email_verified_at,
        isSuperAdmin: Boolean(userRow.is_super_admin),
        timezone: userRow.timezone || 'UTC',
        avatarUrl: userRow.avatar_url || null,
        lastLoginAt: userRow.last_login_at,
        createdAt: userRow.created_at
      },
      workspaces,
      emailDelivery: getSystemEmailStatus()
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/profile', requireAuth, async (req, res) => {
  try {
    const displayName = req.body?.displayName !== undefined ? String(req.body.displayName).trim() : undefined;
    const timezone = req.body?.timezone !== undefined ? String(req.body.timezone).trim() : undefined;

    if (displayName !== undefined && (displayName.length < 2 || displayName.length > 80)) {
      return res.status(400).json({ success: false, error: 'Full name must be between 2 and 80 characters.' });
    }
    if (timezone !== undefined && (timezone.length < 2 || timezone.length > 60)) {
      return res.status(400).json({ success: false, error: 'Invalid timezone value.' });
    }

    const updated = await queryOne(
      `UPDATE auth_users
       SET display_name = COALESCE($1, display_name),
           timezone = COALESCE($2, timezone),
           updated_at = NOW()
       WHERE id = $3
       RETURNING id, username, email, display_name, timezone`,
      [displayName ?? null, timezone ?? null, req.user.id]
    );

    res.json({
      success: true,
      user: {
        id: updated.id,
        username: updated.username,
        email: updated.email,
        displayName: updated.display_name,
        timezone: updated.timezone
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Change the signed-in user's username (the admin login name). Requires the current password.
router.post('/change-username', requireAuth, async (req, res) => {
  try {
    const currentPassword = String(req.body?.currentPassword || '');
    const newUsername = String(req.body?.newUsername || '').trim().toLowerCase();

    if (!currentPassword || !newUsername) {
      return res.status(400).json({ success: false, error: 'Current password and new username are required.' });
    }
    if (!/^[a-z0-9_.-]{3,40}$/.test(newUsername)) {
      return res.status(400).json({ success: false, error: 'Username must be 3-40 characters: letters, numbers, dot, dash or underscore.' });
    }

    const userRow = await queryOne('SELECT * FROM auth_users WHERE id = $1', [req.user.id]);
    if (!userRow || !(await verifyPassword(currentPassword, userRow.password_hash))) {
      await logAuthAudit({
        userId: req.user.id,
        workspaceId: req.user.workspaceId,
        eventType: 'username_change_failed',
        status: 'failed',
        email: req.user.email,
        req
      });
      return res.status(401).json({ success: false, error: 'Current password is incorrect.' });
    }
    if (String(userRow.username || '').toLowerCase() === newUsername) {
      return res.status(400).json({ success: false, error: 'That is already your username.' });
    }

    const taken = await queryOne(
      'SELECT id FROM auth_users WHERE (LOWER(username) = $1 OR LOWER(email) = $1) AND id <> $2 LIMIT 1',
      [newUsername, userRow.id]
    );
    if (taken) {
      return res.status(409).json({ success: false, error: 'That username is not available.' });
    }

    const updated = await queryOne(
      'UPDATE auth_users SET username = $1, updated_at = NOW() WHERE id = $2 RETURNING id, username, email, display_name',
      [newUsername, userRow.id]
    );
    await logAuthAudit({
      userId: userRow.id,
      workspaceId: req.user.workspaceId,
      eventType: 'username_changed',
      status: 'success',
      email: userRow.email,
      req,
      metadata: { from: userRow.username, to: newUsername }
    });

    res.json({
      success: true,
      user: { id: updated.id, username: updated.username, email: updated.email, displayName: updated.display_name },
      message: 'Username updated. Use the new username to sign in.'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/change-password', requireAuth, async (req, res) => {
  try {
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    const confirmPassword = String(req.body?.confirmPassword ?? '');

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ success: false, error: 'Current password and new password are required.' });
    }
    if (newPassword !== confirmPassword) {
      return res.status(400).json({ success: false, error: 'New password and confirm password do not match.' });
    }
    if (currentPassword === newPassword) {
      return res.status(400).json({ success: false, error: 'New password must be different from your current password.' });
    }
    const pwErr = validateStrongPassword(newPassword);
    if (pwErr) {
      return res.status(400).json({ success: false, error: pwErr });
    }

    const userRow = await queryOne('SELECT * FROM auth_users WHERE id = $1', [req.user.id]);
    if (!userRow || !(await verifyPassword(currentPassword, userRow.password_hash))) {
      await logAuthAudit({
        userId: req.user.id,
        workspaceId: req.user.workspaceId,
        eventType: 'password_change_failed',
        status: 'failed',
        email: req.user.email,
        req
      });
      return res.status(401).json({ success: false, error: 'Current password is incorrect.' });
    }

    const newHash = await hashPassword(newPassword);
    await withTransaction(async (tx) => {
      await tx.execute(
        'UPDATE auth_users SET password_hash = $1, password_changed_at = NOW(), updated_at = NOW() WHERE id = $2',
        [newHash, userRow.id]
      );
      await tx.execute(
        'UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
        [userRow.id]
      );
    });

    // Issue a fresh rotated session for the active client while invalidating all prior sessions
    const freshSess = await createUserSession(userRow, req, req.user.workspaceId, req.user.role, {
      rememberMe: Boolean(req.user.rememberMe)
    });
    setSessionCookies(res, freshSess.token, freshSess.csrfToken, req, { ttlSeconds: freshSess.ttlSeconds });

    await logAuthAudit({
      userId: userRow.id,
      workspaceId: req.user.workspaceId,
      eventType: 'password_changed',
      status: 'success',
      email: userRow.email,
      req
    });
    if (userRow.email) {
      sendPasswordChangedNotice({ to: userRow.email, fullName: userRow.display_name }).catch(() => {});
    }

    res.json({
      success: true,
      token: freshSess.token,
      message: 'Password updated. All previous sessions have been signed out.'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/sessions', requireAuth, async (req, res) => {
  try {
    const sessions = await query(
      `SELECT s.id, s.workspace_id, w.name AS workspace_name, s.role, s.ip_address, s.user_agent,
              s.remember_me, s.last_seen_at, s.created_at, s.expires_at
       FROM auth_sessions s
       LEFT JOIN workspaces w ON w.id = s.workspace_id
       WHERE s.user_id = $1 AND s.revoked_at IS NULL AND s.expires_at > NOW()
       ORDER BY s.last_seen_at DESC`,
      [req.user.id]
    );

    res.json({
      success: true,
      sessions: sessions.map((s) => ({
        ...s,
        isCurrent: s.id === req.user.sessionId
      }))
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/sessions/:id', requireAuth, async (req, res) => {
  try {
    const targetId = String(req.params.id || '').trim();
    const result = await execute(
      'UPDATE auth_sessions SET revoked_at = NOW() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL',
      [targetId, req.user.id]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Active session not found.' });
    }
    if (targetId === req.user.sessionId) {
      clearSessionCookies(res, req);
    }
    await logAuthAudit({
      userId: req.user.id,
      workspaceId: req.user.workspaceId,
      eventType: 'session_revoked',
      status: 'success',
      email: req.user.email,
      req,
      metadata: { revokedSessionId: targetId }
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/logout-all', requireAuth, async (req, res) => {
  try {
    await revokeAllUserSessions(req.user.id);
    clearSessionCookies(res, req);
    await logAuthAudit({
      userId: req.user.id,
      workspaceId: req.user.workspaceId,
      eventType: 'logout_all',
      status: 'success',
      email: req.user.email,
      req
    });
    res.json({ success: true, message: 'All sessions signed out.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// WORKSPACES, TEAM MEMBERS, ROLES & API KEYS (MULTI-TENANCY)
// ============================================================================
router.get('/workspaces', requireAuth, async (req, res) => {
  try {
    const workspaces = await query(
      `SELECT w.id, w.slug, w.name, w.plan, w.status, w.owner_user_id, m.role_name, m.created_at AS joined_at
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
        `INSERT INTO workspaces (slug, name, plan, status, owner_user_id)
         VALUES ($1, $2, 'pro', 'active', $3)
         RETURNING *`,
        [`${rawSlug}-${crypto.randomBytes(3).toString('hex')}`, name, req.user.id]
      );
      await tx.execute(
        `INSERT INTO workspace_members (workspace_id, user_id, role_id, role_name, status)
         VALUES ($1, $2, $3, 'owner', 'active')`,
        [ws.id, req.user.id, ROLE_UUIDS.owner]
      );
      return ws;
    });

    await seedWorkspaceDefaults(createdWs.id);
    await ensureExtendedSchema(createdWs.id);
    await ensureEmailSchema(createdWs.id);

    await logAuthAudit({
      userId: req.user.id,
      workspaceId: createdWs.id,
      eventType: 'workspace_created',
      status: 'success',
      email: req.user.email,
      req,
      metadata: { workspaceName: createdWs.name }
    });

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

    const userRow = await queryOne('SELECT id, username, email, display_name, role, workspace_id, is_super_admin FROM auth_users WHERE id = $1', [req.user.id]);
    const sess = await createUserSession(userRow, req, targetWsId, membership.role_name, {
      rememberMe: Boolean(req.user.rememberMe),
      revokeSessionId: req.user.authSource === 'cookie' ? (req.user.sessionId || null) : null
    });
    setSessionCookies(res, sess.token, sess.csrfToken, req, { ttlSeconds: sess.ttlSeconds });

    res.json({
      success: true,
      token: sess.token,
      user: {
        id: userRow.id,
        username: userRow.username,
        email: userRow.email || null,
        displayName: userRow.display_name,
        role: sess.role,
        workspaceId: targetWsId,
        workspaceName: membership.workspace_name,
        isSuperAdmin: Boolean(userRow.is_super_admin)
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
      `SELECT m.id, u.id AS user_id, u.username, u.email, u.display_name, m.role_name, m.status, u.email_verified, m.created_at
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

router.post('/workspaces/:id/members', requireAuth, requireRole('owner', 'admin'), async (req, res) => {
  if (isSingleAdminMode()) return rejectInSingleAdminMode(res);
  try {
    if (req.params.id !== req.user.workspaceId) {
      return res.status(403).json({ success: false, error: 'Cannot manage another workspace.' });
    }
    const identifier = String(req.body?.email || req.body?.username || '').trim().toLowerCase();
    const role = String(req.body?.role || 'member').trim().toLowerCase();
    if (!VALID_ROLES.has(role)) return res.status(400).json({ success: false, error: 'Invalid role.' });
    if (role === 'owner' && req.user.role !== 'owner' && !req.user.isSuperAdmin) {
      return res.status(403).json({ success: false, error: 'Only a workspace owner can grant the owner role.' });
    }

    const user = await queryOne(
      'SELECT id, username, email, display_name FROM auth_users WHERE LOWER(email) = LOWER($1) OR LOWER(username) = LOWER($1)',
      [identifier]
    );
    if (!user) return res.status(404).json({ success: false, error: 'User not found.' });

    const member = await queryOne(
      `INSERT INTO workspace_members (workspace_id, user_id, role_id, role_name, status)
       VALUES ($1, $2, $3, $4, 'active')
       ON CONFLICT (workspace_id, user_id) DO UPDATE SET role_id = excluded.role_id, role_name = excluded.role_name, status = 'active', updated_at = NOW()
       RETURNING *`,
      [req.user.workspaceId, user.id, ROLE_UUIDS[role], role]
    );

    await logAuthAudit({
      userId: req.user.id,
      workspaceId: req.user.workspaceId,
      eventType: 'member_added',
      status: 'success',
      email: user.email,
      req,
      metadata: { targetUserId: user.id, role }
    });

    res.status(201).json({ success: true, member });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.patch('/workspaces/:id/members/:memberId', requireAuth, requireRole('owner', 'admin'), async (req, res) => {
  try {
    if (req.params.id !== req.user.workspaceId) {
      return res.status(403).json({ success: false, error: 'Cannot manage another workspace.' });
    }
    const targetMember = await queryOne(
      'SELECT * FROM workspace_members WHERE id = $1 AND workspace_id = $2',
      [req.params.memberId, req.user.workspaceId]
    );
    if (!targetMember) {
      return res.status(404).json({ success: false, error: 'Workspace member not found.' });
    }

    const nextRole = req.body?.role ? String(req.body.role).trim().toLowerCase() : targetMember.role_name;
    const nextStatus = req.body?.status ? String(req.body.status).trim().toLowerCase() : targetMember.status;

    if (!VALID_ROLES.has(nextRole)) {
      return res.status(400).json({ success: false, error: 'Invalid role.' });
    }
    if (!['active', 'suspended'].includes(nextStatus)) {
      return res.status(400).json({ success: false, error: 'Invalid member status.' });
    }

    if ((targetMember.role_name === 'owner' || nextRole === 'owner') && req.user.role !== 'owner' && !req.user.isSuperAdmin) {
      return res.status(403).json({ success: false, error: 'Only a workspace owner can modify owner privileges.' });
    }

    if (targetMember.role_name === 'owner' && (nextRole !== 'owner' || nextStatus !== 'active')) {
      const ownerCount = await queryOne(
        "SELECT COUNT(*)::int AS c FROM workspace_members WHERE workspace_id = $1 AND role_name = 'owner' AND status = 'active'",
        [req.user.workspaceId]
      );
      if (Number(ownerCount?.c || 0) <= 1) {
        return res.status(400).json({ success: false, error: 'Workspace must retain at least one active owner.' });
      }
    }

    const updated = await queryOne(
      `UPDATE workspace_members
       SET role_id = $1, role_name = $2, status = $3, updated_at = NOW()
       WHERE id = $4 AND workspace_id = $5
       RETURNING *`,
      [ROLE_UUIDS[nextRole], nextRole, nextStatus, targetMember.id, req.user.workspaceId]
    );

    await logAuthAudit({
      userId: req.user.id,
      workspaceId: req.user.workspaceId,
      eventType: 'role_updated',
      status: 'success',
      req,
      metadata: { memberId: targetMember.id, targetUserId: targetMember.user_id, role: nextRole, memberStatus: nextStatus }
    });

    res.json({ success: true, member: updated });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/workspaces/:id/members/:memberId', requireAuth, requireRole('owner', 'admin'), async (req, res) => {
  try {
    if (req.params.id !== req.user.workspaceId) {
      return res.status(403).json({ success: false, error: 'Cannot manage another workspace.' });
    }
    const targetMember = await queryOne(
      'SELECT * FROM workspace_members WHERE id = $1 AND workspace_id = $2',
      [req.params.memberId, req.user.workspaceId]
    );
    if (!targetMember) {
      return res.status(404).json({ success: false, error: 'Workspace member not found.' });
    }
    if (targetMember.role_name === 'owner') {
      if (req.user.role !== 'owner' && !req.user.isSuperAdmin) {
        return res.status(403).json({ success: false, error: 'Only a workspace owner can remove an owner.' });
      }
      const ownerCount = await queryOne(
        "SELECT COUNT(*)::int AS c FROM workspace_members WHERE workspace_id = $1 AND role_name = 'owner' AND status = 'active'",
        [req.user.workspaceId]
      );
      if (Number(ownerCount?.c || 0) <= 1) {
        return res.status(400).json({ success: false, error: 'Cannot remove the last active owner of the workspace.' });
      }
    }

    await execute('DELETE FROM workspace_members WHERE id = $1 AND workspace_id = $2', [targetMember.id, req.user.workspaceId]);
    await execute('UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = $1 AND workspace_id = $2 AND revoked_at IS NULL', [targetMember.user_id, req.user.workspaceId]);

    await logAuthAudit({
      userId: req.user.id,
      workspaceId: req.user.workspaceId,
      eventType: 'member_removed',
      status: 'success',
      req,
      metadata: { memberId: targetMember.id, targetUserId: targetMember.user_id }
    });

    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/audit-logs', requireAuth, requireRole('owner', 'admin'), async (req, res) => {
  try {
    const limit = Math.max(1, Math.min(200, Number(req.query.limit || 50)));
    const logs = await query(
      `SELECT id, user_id, workspace_id, event_type, status, email_masked, ip_address, user_agent, metadata, created_at
       FROM auth_audit_logs
       WHERE workspace_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [req.user.workspaceId, limit]
    );
    res.json({ success: true, logs });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Workspace-scoped API Keys
router.get('/api-keys', requireAuth, requireRole('owner', 'admin'), async (req, res) => {
  const keys = await query(
    `SELECT id, workspace_id, name, key_prefix, role_name, scopes, last_used_at, expires_at, revoked_at, created_at
     FROM api_keys WHERE workspace_id = $1 ORDER BY created_at DESC`,
    [req.user.workspaceId]
  );
  res.json({ success: true, apiKeys: keys });
});

router.post('/api-keys', requireAuth, requireRole('owner', 'admin'), async (req, res) => {
  try {
    const name = String(req.body?.name || 'Workspace Key').trim();
    const roleName = VALID_ROLES.has(req.body?.role) ? req.body.role : 'member';
    if (roleName === 'owner' && req.user.role !== 'owner' && !req.user.isSuperAdmin) {
      return res.status(403).json({ success: false, error: 'Only a workspace owner can create owner-scoped API keys.' });
    }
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

router.delete('/api-keys/:id', requireAuth, requireRole('owner', 'admin'), async (req, res) => {
  await execute('UPDATE api_keys SET revoked_at = NOW() WHERE id = $1 AND workspace_id = $2', [req.params.id, req.user.workspaceId]);
  res.json({ success: true });
});

router.get('/users', requireAuth, requireRole('owner', 'admin'), async (req, res) => {
  const users = await query(
    `SELECT u.id, u.username, u.email, u.display_name, m.role_name AS role, m.workspace_id, u.status, u.email_verified, u.last_login_at, u.created_at
     FROM workspace_members m
     JOIN auth_users u ON u.id = m.user_id
     WHERE m.workspace_id = $1
     ORDER BY u.created_at ASC`,
    [req.user.workspaceId]
  );
  res.json({ success: true, users });
});

router.post('/users', requireAuth, requireRole('owner', 'admin'), async (req, res) => {
  if (isSingleAdminMode()) return rejectInSingleAdminMode(res);
  try {
    const email = req.body?.email ? normalizeEmail(req.body.email) : null;
    const username = String(req.body?.username || (email ? email.split('@')[0] : '')).trim().toLowerCase();
    const password = String(req.body?.password || '');
    const displayName = String(req.body?.displayName || req.body?.fullName || username).trim();
    const role = String(req.body?.role || 'member').trim().toLowerCase();
    const workspaceId = req.user.workspaceId;

    if (!/^[a-z0-9_.-]{3,40}$/.test(username)) return res.status(400).json({ success: false, error: 'Invalid username format.' });
    if (email && !EMAIL_RE.test(email)) return res.status(400).json({ success: false, error: 'Invalid email address.' });
    if (!VALID_ROLES.has(role)) return res.status(400).json({ success: false, error: 'Invalid workspace role.' });
    if (role === 'owner' && req.user.role !== 'owner' && !req.user.isSuperAdmin) {
      return res.status(403).json({ success: false, error: 'Only a workspace owner can create another owner.' });
    }
    if (password.length < 10) return res.status(400).json({ success: false, error: 'Password must be at least 10 characters.' });

    const passwordHash = await hashPassword(password);

    const created = await withTransaction(async (tx) => {
      const u = await tx.queryOne(
        `INSERT INTO auth_users (
           username, email, display_name, role, workspace_id, password_hash, status,
           email_verified, email_verified_at, is_super_admin
         )
         VALUES ($1, $2, $3, $4, $5, $6, 'active', TRUE, NOW(), FALSE)
         RETURNING id, username, email, display_name, role, workspace_id, status, email_verified, created_at`,
        [username, email, displayName, role, workspaceId, passwordHash]
      );
      await tx.execute(
        `INSERT INTO workspace_members (workspace_id, user_id, role_id, role_name, status)
         VALUES ($1, $2, $3, $4, 'active')`,
        [workspaceId, u.id, ROLE_UUIDS[role], role]
      );
      return u;
    });

    await logAuthAudit({
      userId: req.user.id,
      workspaceId,
      eventType: 'workspace_user_created',
      status: 'success',
      email: created.email,
      req,
      metadata: { targetUserId: created.id, role }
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
// FACEBOOK PAGE OAUTH (Facebook Login with the workspace's own Meta app)
// ============================================================================
router.get('/facebook', async (req, res) => {
  const wsId = req.user?.workspaceId || DEFAULT_WORKSPACE_ID;
  const returnOrigin = await resolveSafeReturnOrigin(req, wsId);
  try {
    const redirectUri = await resolveFacebookRedirectUri(req, wsId);
    const state = await createSignedOAuthState({ provider: 'facebook_oauth', redirectUri, returnOrigin, workspaceId: wsId });
    res.redirect(await getFacebookAuthUrl(redirectUri, state, wsId));
  } catch (err) {
    // This is a page visit, not an API call: go back to the app, which shows the message.
    res.redirect(`${returnOrigin}/?error=${encodeURIComponent(`${err.message}. To connect through Uplika, use Add Facebook, then Connect Facebook.`)}`);
  }
});

router.get('/facebook/callback', async (req, res) => {
  const { code, error, error_description, state } = req.query;
  let returnOrigin = await resolveSafeReturnOrigin(req);

  let stateData;
  try {
    stateData = await consumeSignedOAuthState(String(state || ''), 'facebook_oauth');
    if (stateData.returnOrigin) returnOrigin = stateData.returnOrigin;
  } catch (stateErr) {
    return res.status(403).json({ success: false, error: stateErr.message });
  }

  if (error) return res.redirect(`${returnOrigin}/?error=${encodeURIComponent(String(error_description || error))}`);
  if (!code) return res.redirect(`${returnOrigin}/?error=no_code_provided`);

  try {
    const wsId = stateData.workspaceId || DEFAULT_WORKSPACE_ID;
    const redirectUri = stateData.redirectUri || (await resolveFacebookRedirectUri(req, wsId));
    const { pages, grantedScopes } = await exchangeFacebookCode(String(code), redirectUri, wsId);
    if (pages.length === 0) {
      return res.redirect(`${returnOrigin}/?error=${encodeURIComponent('No Facebook Page was shared. Select at least one Page during login.')}`);
    }

    for (const page of pages) {
      const baseId = `fb_${page.pageId}`;
      const channelId = wsId === DEFAULT_WORKSPACE_ID ? baseId : `${baseId}_${wsId.slice(0, 8)}`;
      await execute(
        `INSERT INTO channels (
          id, workspace_id, platform, platform_id, display_name, custom_label, username, avatar_url,
          access_token, token_expires_at, metadata, status, updated_at
        ) VALUES ($1,$2,'facebook',$3,$4,NULL,$5,$6,$7,NULL,$8::jsonb,'active',NOW())
        ON CONFLICT(id) DO UPDATE SET
          display_name = excluded.display_name,
          username = excluded.username,
          avatar_url = excluded.avatar_url,
          access_token = excluded.access_token,
          token_expires_at = NULL,
          metadata = COALESCE(channels.metadata, '{}'::jsonb) || excluded.metadata,
          status = 'active',
          updated_at = NOW()`,
        [
          channelId, wsId, page.pageId, page.name, `@${page.username || page.name}`, page.avatarUrl,
          encryptChannelToken(page.pageAccessToken),
          JSON.stringify({ provider: 'meta', pageId: page.pageId, pageName: page.name, grantedScopes })
        ]
      );
      await logActivity('facebook', 'channel_connect', 'success', `Connected Facebook Page "${page.name}"`, wsId);
    }

    res.redirect(`${returnOrigin}/?connected=facebook&count=${pages.length}`);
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
