const express = require('express');
const crypto = require('node:crypto');
const router = express.Router();
const { db, getSetting, setSetting, logActivity } = require('../db');
const { getYouTubeAuthUrl, exchangeYouTubeCode, getYouTubeChannelsInfo } = require('../services/youtube');
const { getInstagramAuthUrl, exchangeInstagramCode } = require('../services/instagram');
const { ensureEmailSchema } = require('../services/emailSchema');
const { encryptSecret } = require('../services/cryptoVault');
const {
  getGmailAuthUrl,
  exchangeGmailCode,
  resolveBackendOrigin,
  resolveGmailRedirectUri,
  getMicrosoftAuthUrl,
  exchangeMicrosoftCode
} = require('../services/emailProviders');
const { logEmailAudit, syncEmailAccount } = require('../services/emailService');

ensureEmailSchema();

function getOAuthStateSecret() {
  let secret = (process.env.OAUTH_STATE_SECRET || getSetting('OAUTH_STATE_SECRET') || '').trim();
  if (!secret) {
    secret = crypto.randomBytes(32).toString('hex');
    setSetting('OAUTH_STATE_SECRET', secret);
  }
  return secret;
}

function resolveSafeReturnOrigin(req) {
  const candidate = String(req.query.returnOrigin || '').trim()
    || (() => {
      const ref = req.get('referer');
      if (!ref) return '';
      try { return new URL(ref).origin; } catch { return ''; }
    })();

  const fallback = (process.env.CLIENT_APP_URL || getSetting('CLIENT_APP_URL') || `${resolveBackendOrigin(req)}`).replace(/\/+$/, '');

  if (candidate && /^https?:\/\/[^/]+$/i.test(candidate)) {
    try {
      const host = new URL(candidate).hostname.toLowerCase();
      if (
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host.endsWith('.netlify.app') ||
        candidate.toLowerCase() === fallback.toLowerCase()
      ) {
        return candidate;
      }
    } catch {}
  }
  return fallback;
}

function createSignedOAuthState({ provider, redirectUri, returnOrigin, accountId = null }) {
  const now = Date.now();
  const expiresAt = now + 15 * 60 * 1000;
  const nonce = crypto.randomBytes(18).toString('hex');

  try {
    db.prepare('DELETE FROM email_oauth_states WHERE expires_at < ?').run(now);
    db.prepare(`
      INSERT INTO email_oauth_states (state_nonce, provider, redirect_uri, return_origin, account_id, expires_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(nonce, provider, redirectUri, returnOrigin, accountId || null, expiresAt);
  } catch {}

  const payloadB64 = Buffer.from(JSON.stringify({ n: nonce, p: provider, exp: expiresAt })).toString('base64url');
  const sig = crypto.createHmac('sha256', getOAuthStateSecret()).update(payloadB64).digest('hex');
  return `${payloadB64}.${sig}`;
}

function consumeSignedOAuthState(rawState, expectedProvider) {
  if (!rawState || typeof rawState !== 'string' || !rawState.includes('.')) {
    throw new Error('Missing or malformed OAuth state parameter.');
  }
  const [payloadB64, sigHex] = rawState.split('.');
  if (!payloadB64 || !sigHex) {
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

  const row = db.prepare('SELECT * FROM email_oauth_states WHERE state_nonce = ? AND provider = ?').get(parsed.n, expectedProvider);
  if (!row) {
    throw new Error('OAuth state already used or unknown.');
  }
  db.prepare('DELETE FROM email_oauth_states WHERE state_nonce = ?').run(parsed.n);

  return {
    redirectUri: row.redirect_uri,
    returnOrigin: row.return_origin,
    accountId: row.account_id
  };
}

// YouTube OAuth entrypoint
router.get('/youtube', (req, res) => {
  try {
    const redirectUri = `${req.protocol}://${req.get('host')}/api/auth/youtube/callback`;
    const url = getYouTubeAuthUrl(redirectUri, 'yt_auth');
    res.redirect(url);
  } catch (err) {
    res.status(400).send(`YouTube OAuth Error: ${err.message}. Please configure GOOGLE_CLIENT_ID in Settings.`);
  }
});

// YouTube OAuth Callback
router.get('/youtube/callback', async (req, res) => {
  const { code, error } = req.query;
  const clientAppUrl = getSetting('CLIENT_APP_URL') || 'http://localhost:5000';

  if (error) {
    return res.redirect(`${clientAppUrl}/?error=${encodeURIComponent(error)}`);
  }

  if (!code) {
    return res.redirect(`${clientAppUrl}/?error=no_code_provided`);
  }

  try {
    const redirectUri = `${req.protocol}://${req.get('host')}/api/auth/youtube/callback`;
    const tokens = await exchangeYouTubeCode(code, redirectUri);
    const ytChannels = await getYouTubeChannelsInfo(tokens.accessToken);

    const stmt = db.prepare(`
      INSERT INTO channels (
        id, platform, platform_id, display_name, custom_label, username, avatar_url, 
        access_token, refresh_token, token_expires_at, metadata, status, updated_at
      ) VALUES (?, 'youtube', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        display_name = COALESCE(NULLIF(channels.custom_label, ''), excluded.display_name),
        username = excluded.username,
        avatar_url = excluded.avatar_url,
        access_token = excluded.access_token,
        refresh_token = COALESCE(excluded.refresh_token, channels.refresh_token),
        token_expires_at = excluded.token_expires_at,
        metadata = excluded.metadata,
        status = 'active',
        updated_at = CURRENT_TIMESTAMP
    `);

    for (const channelInfo of ytChannels) {
      const channelId = `yt_${channelInfo.channelId}`;
      stmt.run(
        channelId,
        channelInfo.channelId,
        channelInfo.title,
        null,
        channelInfo.customUrl,
        channelInfo.avatarUrl,
        tokens.accessToken,
        tokens.refreshToken || null,
        tokens.expiresAt,
        JSON.stringify(channelInfo)
      );
      logActivity('youtube', 'channel_connect', 'success', `Connected YouTube channel "${channelInfo.title}"`);
    }

    const connectedSummary = ytChannels.length > 1
      ? `${ytChannels.length} channels`
      : ytChannels[0].title;
    res.redirect(`${clientAppUrl}/channels?connected=youtube&count=${ytChannels.length}&name=${encodeURIComponent(connectedSummary)}`);
  } catch (err) {
    console.error('[YouTube OAuth Callback Error]:', err);
    res.redirect(`${clientAppUrl}/channels?error=${encodeURIComponent(err.message)}`);
  }
});

// Instagram OAuth entrypoint
router.get('/instagram', (req, res) => {
  try {
    const redirectUri = `${req.protocol}://${req.get('host')}/api/auth/instagram/callback`;
    const url = getInstagramAuthUrl(redirectUri, 'ig_auth');
    res.redirect(url);
  } catch (err) {
    res.status(400).send(`Instagram OAuth Error: ${err.message}. Please configure META_APP_ID in Settings.`);
  }
});

// Instagram OAuth Callback
router.get('/instagram/callback', async (req, res) => {
  const { code, error, error_description } = req.query;
  const clientAppUrl = getSetting('CLIENT_APP_URL') || 'http://localhost:5000';

  if (error) {
    return res.redirect(`${clientAppUrl}/channels?error=${encodeURIComponent(error_description || error)}`);
  }

  if (!code) {
    return res.redirect(`${clientAppUrl}/channels?error=no_code_provided`);
  }

  try {
    const redirectUri = `${req.protocol}://${req.get('host')}/api/auth/instagram/callback`;
    const { accessToken, expiresAt, accounts } = await exchangeInstagramCode(code, redirectUri);

    if (accounts.length === 0) {
      return res.redirect(`${clientAppUrl}/channels?error=${encodeURIComponent('No Instagram Business/Creator account found linked to your Facebook account')}`);
    }

    for (const acc of accounts) {
      const channelId = `ig_${acc.igUserId}`;
      db.prepare(`
        INSERT INTO channels (
          id, platform, platform_id, display_name, custom_label, username, avatar_url,
          access_token, token_expires_at, metadata, status, updated_at
        ) VALUES (?, 'instagram', ?, ?, ?, ?, ?, ?, ?, ?, 'active', CURRENT_TIMESTAMP)
        ON CONFLICT(id) DO UPDATE SET
          display_name = COALESCE(NULLIF(channels.custom_label, ''), excluded.display_name),
          username = excluded.username,
          avatar_url = excluded.avatar_url,
          access_token = excluded.access_token,
          token_expires_at = excluded.token_expires_at,
          metadata = excluded.metadata,
          status = 'active',
          updated_at = CURRENT_TIMESTAMP
      `).run(
        channelId,
        acc.igUserId,
        acc.name,
        null,
        `@${acc.username}`,
        acc.avatarUrl,
        acc.pageAccessToken || accessToken,
        expiresAt,
        JSON.stringify(acc)
      );

      logActivity('instagram', 'channel_connect', 'success', `Connected Instagram account @${acc.username}`);
    }

    res.redirect(`${clientAppUrl}/channels?connected=instagram&count=${accounts.length}`);
  } catch (err) {
    console.error('[Instagram OAuth Callback Error]:', err);
    res.redirect(`${clientAppUrl}/channels?error=${encodeURIComponent(err.message)}`);
  }
});

// ============================================================================
// GMAIL OAUTH ENTRYPOINT & MULTI-ACCOUNT CALLBACK (CSRF-SIGNED STATE)
// ============================================================================
router.get('/gmail', (req, res) => {
  const returnOrigin = resolveSafeReturnOrigin(req);
  try {
    const redirectUri = resolveGmailRedirectUri(req);
    const loginHint = req.query.reconnectEmail ? String(req.query.reconnectEmail).trim() : '';
    const accountId = req.query.accountId ? String(req.query.accountId).trim() : null;
    const state = createSignedOAuthState({
      provider: 'gmail_oauth',
      redirectUri,
      returnOrigin,
      accountId
    });
    const url = getGmailAuthUrl(redirectUri, state, { loginHint });
    res.redirect(url);
  } catch (err) {
    res.redirect(`${returnOrigin}/?tab=email&emailTab=settings&error=${encodeURIComponent(err.message)}`);
  }
});

router.get('/gmail/callback', async (req, res) => {
  const { code, error, error_description, state } = req.query;
  let returnOrigin = resolveSafeReturnOrigin(req);

  // Consume & verify signed CSRF state first whenever present so returnOrigin & exact redirectUri match
  let stateData = null;
  if (state) {
    try {
      stateData = consumeSignedOAuthState(String(state), 'gmail_oauth');
      if (stateData.returnOrigin) returnOrigin = stateData.returnOrigin;
    } catch (stateErr) {
      return res.redirect(`${returnOrigin}/?tab=email&emailTab=settings&error=${encodeURIComponent(stateErr.message)}`);
    }
  } else if (!error) {
    return res.redirect(`${returnOrigin}/?tab=email&emailTab=settings&error=${encodeURIComponent('Missing OAuth CSRF state parameter.')}`);
  }

  if (error) {
    const humanErr = error === 'access_denied'
      ? 'Gmail authorization was cancelled.'
      : (error_description || String(error));
    return res.redirect(`${returnOrigin}/?tab=email&emailTab=settings&error=${encodeURIComponent(humanErr)}`);
  }

  if (!code) {
    return res.redirect(`${returnOrigin}/?tab=email&emailTab=settings&error=${encodeURIComponent('No authorization code returned by Google.')}`);
  }

  try {
    const redirectUri = stateData?.redirectUri || resolveGmailRedirectUri(req);
    const tokens = await exchangeGmailCode(String(code), redirectUri);
    const accountId = `em_gmail_${crypto.createHash('md5').update(tokens.email).digest('hex').slice(0, 12)}`;
    const existingAccount = db.prepare('SELECT id, oauth_refresh_token_enc FROM email_accounts WHERE id = ?').get(accountId);
    const existingCount = db.prepare('SELECT COUNT(*) as c FROM email_accounts').get().c;

    db.prepare(`
      INSERT INTO email_accounts (
        id, provider, email_address, display_name, custom_label, avatar_url,
        sender_name, reply_to, is_default,
        oauth_access_token_enc, oauth_refresh_token_enc, token_expires_at, scopes,
        provider_account_id, sync_cursor, connected_at, last_reauth_at,
        status, last_error, updated_at
      ) VALUES (?, 'gmail_oauth', ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 'active', NULL, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        display_name = COALESCE(NULLIF(email_accounts.custom_label, ''), excluded.display_name),
        avatar_url = excluded.avatar_url,
        oauth_access_token_enc = excluded.oauth_access_token_enc,
        oauth_refresh_token_enc = COALESCE(excluded.oauth_refresh_token_enc, email_accounts.oauth_refresh_token_enc),
        token_expires_at = excluded.token_expires_at,
        scopes = excluded.scopes,
        provider_account_id = excluded.provider_account_id,
        sync_cursor = COALESCE(excluded.sync_cursor, email_accounts.sync_cursor),
        connected_at = COALESCE(email_accounts.connected_at, CURRENT_TIMESTAMP),
        last_reauth_at = CURRENT_TIMESTAMP,
        status = 'active',
        last_error = NULL,
        updated_at = CURRENT_TIMESTAMP
    `).run(
      accountId,
      tokens.email,
      tokens.displayName,
      tokens.avatarUrl,
      tokens.displayName,
      tokens.email,
      existingCount === 0 ? 1 : 0,
      encryptSecret(tokens.accessToken),
      tokens.refreshToken ? encryptSecret(tokens.refreshToken) : null,
      tokens.expiresAt,
      tokens.scopes,
      tokens.providerAccountId || tokens.email,
      tokens.historyId || null
    );

    if (!tokens.refreshToken && !existingAccount?.oauth_refresh_token_enc) {
      db.prepare("UPDATE email_accounts SET last_error = ? WHERE id = ?")
        .run('Connected without refresh token — if token expires later, revoke app access in Google Account and reconnect with consent.', accountId);
    }

    logActivity('email', 'gmail_connect', 'success', `Connected Gmail account ${tokens.email}`);
    logEmailAudit(accountId, 'user', existingAccount ? 'oauth_reconnected' : 'oauth_connected', 'email_account', accountId, `Connected Gmail (${tokens.email})`, 'success');

    // Trigger non-blocking initial mailbox sync so Inbox populates immediately
    syncEmailAccount(accountId, { maxResults: 20 }).catch(() => {});

    res.redirect(`${returnOrigin}/?connected=gmail&tab=email&emailTab=settings&name=${encodeURIComponent(tokens.email)}`);
  } catch (err) {
    console.error('[Gmail OAuth Callback Error]:', err);
    res.redirect(`${returnOrigin}/?tab=email&emailTab=settings&error=${encodeURIComponent(err.message)}`);
  }
});

// ============================================================================
// MICROSOFT / OUTLOOK OAUTH ENTRYPOINT & MULTI-ACCOUNT CALLBACK
// ============================================================================
router.get('/outlook', (req, res) => {
  try {
    const redirectUri = `${req.protocol}://${req.get('host')}/api/auth/outlook/callback`;
    const url = getMicrosoftAuthUrl(redirectUri, 'ms_auth');
    res.redirect(url);
  } catch (err) {
    res.status(400).send(`Outlook OAuth Error: ${err.message}`);
  }
});

router.get('/outlook/callback', async (req, res) => {
  const { code, error, error_description } = req.query;
  const clientAppUrl = getSetting('CLIENT_APP_URL') || 'http://localhost:5000';
  if (error) return res.redirect(`${clientAppUrl}/?error=${encodeURIComponent(error_description || error)}`);
  if (!code) return res.redirect(`${clientAppUrl}/?error=no_code_provided`);

  try {
    const redirectUri = `${req.protocol}://${req.get('host')}/api/auth/outlook/callback`;
    const tokens = await exchangeMicrosoftCode(code, redirectUri);
    const accountId = `em_outlook_${crypto.createHash('md5').update(tokens.email).digest('hex').slice(0, 12)}`;
    const existingCount = db.prepare('SELECT COUNT(*) as c FROM email_accounts').get().c;

    db.prepare(`
      INSERT INTO email_accounts (
        id, provider, email_address, display_name, custom_label,
        sender_name, reply_to, is_default,
        oauth_access_token_enc, oauth_refresh_token_enc, token_expires_at, scopes, metadata_json, status, last_error, updated_at
      ) VALUES (?, 'microsoft_oauth', ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        display_name = COALESCE(NULLIF(email_accounts.custom_label, ''), excluded.display_name),
        oauth_access_token_enc = excluded.oauth_access_token_enc,
        oauth_refresh_token_enc = COALESCE(excluded.oauth_refresh_token_enc, email_accounts.oauth_refresh_token_enc),
        token_expires_at = excluded.token_expires_at,
        scopes = excluded.scopes,
        status = 'active',
        last_error = NULL,
        updated_at = CURRENT_TIMESTAMP
    `).run(
      accountId,
      tokens.email,
      tokens.displayName,
      tokens.displayName,
      tokens.email,
      existingCount === 0 ? 1 : 0,
      encryptSecret(tokens.accessToken),
      tokens.refreshToken ? encryptSecret(tokens.refreshToken) : null,
      tokens.expiresAt,
      tokens.scopes,
      JSON.stringify({ microsoftId: tokens.microsoftId })
    );

    logActivity('email', 'outlook_connect', 'success', `Connected Outlook account ${tokens.email}`);
    logEmailAudit(accountId, 'user', 'oauth_connected', 'email_account', accountId, `Connected Outlook (${tokens.email})`, 'success');
    res.redirect(`${clientAppUrl}/?connected=outlook&name=${encodeURIComponent(tokens.email)}`);
  } catch (err) {
    console.error('[Outlook OAuth Callback Error]:', err);
    res.redirect(`${clientAppUrl}/?error=${encodeURIComponent(err.message)}`);
  }
});

module.exports = router;
