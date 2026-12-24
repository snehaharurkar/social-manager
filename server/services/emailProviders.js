const path = require('node:path');
const fs = require('node:fs');
const nodemailer = require('nodemailer');
const MailComposer = require('nodemailer/lib/mail-composer');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const { queryOne, execute, getSetting } = require('../db');
const { encryptSecret, decryptSecret } = require('./cryptoVault');
const { getCurrentWorkspaceId } = require('./requestContext');
const {
  resolveSafeContainedPath,
  getWorkspaceScopedUploadDir,
  resolveWorkspaceMediaFile
} = require('./pathSecurity');
const { assertSafePublicHostname } = require('./ssrfGuard');

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const MS_GRAPH_BASE = 'https://graph.microsoft.com/v1.0/me';

async function getGmailOAuthCredentials(workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const clientId = ((await getSetting('GMAIL_CLIENT_ID', wsId)) || '').trim();
  const encryptedOrRawSecret =
    (await getSetting('GMAIL_CLIENT_SECRET_ENC', wsId)) ||
    (await getSetting('GMAIL_CLIENT_SECRET', wsId)) ||
    '';
  const clientSecret = decryptSecret(encryptedOrRawSecret).trim();
  if (!clientId || !clientSecret) {
    throw new Error('Gmail OAuth Client ID and Client Secret are not configured. Configure them in Email Automation -> Accounts & Settings.');
  }
  return { clientId, clientSecret };
}

async function getGmailOAuthConfigSummary(workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const clientId = ((await getSetting('GMAIL_CLIENT_ID', wsId)) || '').trim();
  const encOrRaw =
    (await getSetting('GMAIL_CLIENT_SECRET_ENC', wsId)) ||
    (await getSetting('GMAIL_CLIENT_SECRET', wsId)) ||
    '';
  const hasSecret = Boolean(encOrRaw.trim());
  const customRedirectUri = ((await getSetting('GMAIL_REDIRECT_URI', wsId)) || '').trim();
  const updatedAt = (await getSetting('GMAIL_CONFIG_UPDATED_AT', wsId)) || null;
  let status = 'not_configured';
  if (clientId && hasSecret) status = 'configured';
  else if (clientId || hasSecret) status = 'partial';

  return {
    clientId,
    hasClientSecret: hasSecret,
    maskedSecret: hasSecret ? '••••••••••••••••' : '',
    customRedirectUri,
    status,
    updatedAt
  };
}

async function resolveBackendOrigin(req, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId || req?.user?.workspaceId);
  const reqHost = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
  const reqProto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
  const isLocalReq = !reqHost || reqHost.startsWith('localhost') || reqHost.startsWith('127.0.0.1');

  const envBackend = (process.env.BACKEND_PUBLIC_URL || (await getSetting('BACKEND_PUBLIC_URL', wsId)) || '').trim().replace(/\/+$/, '');
  if (!isLocalReq && envBackend && /^https?:\/\//i.test(envBackend)) {
    return envBackend;
  }

  const host = reqHost || 'localhost:5000';
  return `${reqProto}://${host}`;
}

async function resolveProviderRedirectUri(req, { envKey, settingKey, callbackPath, workspaceId = null }) {
  const wsId = getCurrentWorkspaceId(workspaceId || req?.user?.workspaceId);
  const explicit = ((envKey && process.env[envKey]) || (settingKey && (await getSetting(settingKey, wsId))) || '').trim();
  if (explicit && /^https?:\/\//i.test(explicit)) {
    return explicit;
  }
  const origin = await resolveBackendOrigin(req, wsId);
  return `${origin}${callbackPath}`;
}

async function resolveGmailRedirectUri(req, workspaceId = null) {
  return await resolveProviderRedirectUri(req, {
    envKey: 'GMAIL_REDIRECT_URI',
    settingKey: 'GMAIL_REDIRECT_URI',
    callbackPath: '/api/auth/gmail/callback',
    workspaceId
  });
}

async function resolveYouTubeRedirectUri(req, workspaceId = null) {
  return await resolveProviderRedirectUri(req, {
    envKey: 'YOUTUBE_REDIRECT_URI',
    settingKey: 'YOUTUBE_REDIRECT_URI',
    callbackPath: '/api/auth/youtube/callback',
    workspaceId
  });
}

async function resolveInstagramRedirectUri(req, workspaceId = null) {
  return await resolveProviderRedirectUri(req, {
    envKey: 'INSTAGRAM_REDIRECT_URI',
    settingKey: 'INSTAGRAM_REDIRECT_URI',
    callbackPath: '/api/auth/instagram/callback',
    workspaceId
  });
}

async function resolveFacebookRedirectUri(req, workspaceId = null) {
  return await resolveProviderRedirectUri(req, {
    envKey: 'FACEBOOK_REDIRECT_URI',
    settingKey: 'FACEBOOK_REDIRECT_URI',
    callbackPath: '/api/auth/facebook/callback',
    workspaceId
  });
}

async function resolveOutlookRedirectUri(req, workspaceId = null) {
  return await resolveProviderRedirectUri(req, {
    envKey: 'OUTLOOK_REDIRECT_URI',
    settingKey: 'OUTLOOK_REDIRECT_URI',
    callbackPath: '/api/auth/outlook/callback',
    workspaceId
  });
}

async function getMicrosoftCredentials(workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const clientId = (process.env.MICROSOFT_CLIENT_ID || (await getSetting('MICROSOFT_CLIENT_ID', wsId)) || '').trim();
  const clientSecret = decryptSecret(
    process.env.MICROSOFT_CLIENT_SECRET || (await getSetting('MICROSOFT_CLIENT_SECRET', wsId)) || ''
  ).trim();
  const tenant = (process.env.MICROSOFT_TENANT_ID || (await getSetting('MICROSOFT_TENANT_ID', wsId)) || 'common').trim();
  if (!clientId || !clientSecret) {
    throw new Error('Microsoft Entra Client ID and Client Secret are missing. Configure them in Settings.');
  }
  return { clientId, clientSecret, tenant };
}

function parseAddressHeader(raw = '') {
  const str = String(raw || '').trim();
  if (!str) return { name: '', email: '' };
  const angleMatch = str.match(/^(.*?)\s*<([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})>\s*$/);
  if (angleMatch) {
    return {
      name: (angleMatch[1] || '').trim().replace(/^"|"$/g, ''),
      email: angleMatch[2].trim().toLowerCase()
    };
  }
  const plainMatch = str.match(/([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/);
  return {
    name: plainMatch ? str.replace(plainMatch[1], '').replace(/[<>"]/g, '').trim() : '',
    email: plainMatch ? plainMatch[1].toLowerCase() : str.toLowerCase()
  };
}

function parseAddressList(raw = '') {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw
      .map((item) =>
        typeof item === 'string'
          ? parseAddressHeader(item)
          : {
              name: item.name || '',
              email: String(item.email || item.address || '').trim().toLowerCase()
            }
      )
      .filter((x) => x.email);
  }
  return String(raw)
    .split(',')
    .map((part) => parseAddressHeader(part))
    .filter((x) => x.email);
}

// ============================================================================
// GMAIL OAUTH2 + REST API
// ============================================================================
async function getGmailAuthUrl(redirectUri, state, { loginHint = '', workspaceId = null } = {}) {
  const { clientId } = await getGmailOAuthCredentials(workspaceId);
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    access_type: 'offline',
    include_granted_scopes: 'true',
    prompt: 'select_account consent',
    state,
    scope: [
      'https://www.googleapis.com/auth/gmail.modify',
      'https://www.googleapis.com/auth/gmail.send',
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/userinfo.profile'
    ].join(' ')
  });
  if (loginHint && String(loginHint).trim()) {
    params.set('login_hint', String(loginHint).trim());
  }
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

async function testGmailOAuthConfiguration(redirectUri, workspaceId = null) {
  const { clientId, clientSecret } = await getGmailOAuthCredentials(workspaceId);
  if (!clientId.includes('.apps.googleusercontent.com') && clientId.length < 15) {
    throw new Error('Google OAuth Client ID format looks invalid (expected *.apps.googleusercontent.com).');
  }
  if (!/^https?:\/\/.+\/api\/auth\/gmail\/callback$/i.test(redirectUri) && !/^https?:\/\//i.test(redirectUri)) {
    throw new Error('Resolved Gmail Redirect URI must be a valid http:// or https:// URL.');
  }

  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: 'sm_config_verification_probe',
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri
    })
  });
  const data = await res.json().catch(() => ({}));
  if (data.error === 'invalid_client') {
    throw new Error(data.error_description || 'Google rejected Client ID or Client Secret (invalid_client). Check your Web Application OAuth credentials.');
  }
  if (data.error === 'deleted_client' || data.error === 'disabled_client') {
    throw new Error(`Google OAuth client is disabled or deleted (${data.error}).`);
  }
  if (data.error === 'invalid_grant' || data.error === 'redirect_uri_mismatch') {
    return {
      success: true,
      verifiedWithGoogle: true,
      redirectUri,
      message: 'Google OAuth Client ID & Client Secret verified! Ensure the exact Redirect URI shown above is saved in Google Cloud Console -> Authorized redirect URIs.'
    };
  }
  throw new Error(data.error_description || data.error || `Unexpected Google OAuth response (${res.status})`);
}

async function exchangeGmailCode(code, redirectUri, workspaceId = null) {
  const { clientId, clientSecret } = await getGmailOAuthCredentials(workspaceId);
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code'
    })
  });
  const data = await res.json();
  if (!res.ok || data.error) {
    throw new Error(data.error_description || data.error || 'Failed to exchange Gmail authorization code');
  }

  const profileRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${data.access_token}` }
  });
  const userInfo = await profileRes.json();
  let gmailEmail = String(userInfo.email || '').trim().toLowerCase();

  let historyId = null;
  try {
    const gmProfileRes = await fetch(`${GMAIL_API_BASE}/profile`, {
      headers: { Authorization: `Bearer ${data.access_token}` }
    });
    if (gmProfileRes.ok) {
      const gmProfile = await gmProfileRes.json();
      if (gmProfile.emailAddress) gmailEmail = String(gmProfile.emailAddress).trim().toLowerCase();
      historyId = gmProfile.historyId || null;
    }
  } catch {}

  if (!gmailEmail) {
    throw new Error('Could not resolve Gmail email address from Google profile.');
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || null,
    expiresAt: Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600),
    scopes: data.scope || '',
    providerAccountId: userInfo.id ? String(userInfo.id) : gmailEmail,
    email: gmailEmail,
    displayName: userInfo.name || gmailEmail,
    avatarUrl: userInfo.picture || null,
    historyId
  };
}

async function ensureFreshGmailToken(account) {
  const nowSec = Math.floor(Date.now() / 1000);
  const currentAccess = decryptSecret(account.oauth_access_token_enc);
  if (currentAccess && account.token_expires_at && Number(account.token_expires_at) > nowSec + 90) {
    return currentAccess;
  }

  const refreshToken = decryptSecret(account.oauth_refresh_token_enc);
  if (!refreshToken) {
    await execute(
      "UPDATE email_accounts SET status = 'needs_reauth', last_error = $1, updated_at = NOW() WHERE id = $2",
      ['Gmail refresh token missing. Click Reconnect to authorize.', account.id]
    );
    throw new Error('Gmail refresh token missing. Click Reconnect to authorize.');
  }

  const { clientId, clientSecret } = await getGmailOAuthCredentials(account.workspace_id);
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token'
    })
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    const errText =
      data.error === 'invalid_grant'
        ? 'Gmail authorization expired or was revoked. Click Reconnect to re-authorize.'
        : data.error_description || data.error || 'Gmail token refresh failed; please reconnect.';
    await execute(
      "UPDATE email_accounts SET status = 'needs_reauth', last_error = $1, updated_at = NOW() WHERE id = $2",
      [errText, account.id]
    );
    throw new Error(errText);
  }

  const nextExpiry = Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600);
  await execute(
    `UPDATE email_accounts
     SET oauth_access_token_enc = $1, token_expires_at = $2, status = 'active', last_error = NULL, updated_at = NOW()
     WHERE id = $3`,
    [encryptSecret(data.access_token), nextExpiry, account.id]
  );

  return data.access_token;
}

async function verifyGmailConnection(account) {
  const accessToken = await ensureFreshGmailToken(account);
  const res = await fetch(`${GMAIL_API_BASE}/profile`, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error?.message || `Gmail API returned ${res.status}`);
  }
  return {
    emailAddress: data.emailAddress,
    messagesTotal: data.messagesTotal,
    threadsTotal: data.threadsTotal,
    historyId: data.historyId
  };
}

async function buildComposerAttachments(attachments = [], workspaceId = null) {
  const out = [];
  const wsId = getCurrentWorkspaceId(workspaceId);
  const wsAttachDir = getWorkspaceScopedUploadDir(wsId, 'email_attachments');

  for (const att of attachments || []) {
    if (!att) continue;
    if (att.contentBase64) {
      out.push({
        filename: att.filename || 'attachment.bin',
        content: Buffer.from(att.contentBase64, 'base64'),
        contentType: att.contentType || undefined
      });
      continue;
    }

    if (att.assetId || att.url) {
      const resolved = await resolveWorkspaceMediaFile({
        assetId: att.assetId || null,
        mediaUrl: att.url || null,
        workspaceId: wsId
      });
      if (resolved?.filePath && fs.existsSync(resolved.filePath)) {
        out.push({
          filename: att.filename || resolved.asset?.original_name || path.basename(resolved.filePath),
          path: resolved.filePath,
          contentType: att.contentType || resolved.asset?.mime_type || undefined
        });
        continue;
      }
    }

    if (att.localPath) {
      const safePath = resolveSafeContainedPath(att.localPath, wsAttachDir, { mustExist: true });
      out.push({
        filename: att.filename || path.basename(safePath),
        path: safePath,
        contentType: att.contentType || undefined
      });
      continue;
    }

    if (att.attachmentId) {
      const safeById = await resolveWorkspaceMediaFile({
        assetId: null,
        mediaUrl: `/uploads/${String(att.attachmentId).replace(/^\/+/, '')}`,
        workspaceId: wsId
      }).catch(() => null);
      if (safeById?.filePath && fs.existsSync(safeById.filePath)) {
        out.push({
          filename: att.filename || safeById.asset?.original_name || path.basename(safeById.filePath),
          path: safeById.filePath,
          contentType: att.contentType || safeById.asset?.mime_type || undefined
        });
        continue;
      }
      const safeAttachPath = resolveSafeContainedPath(String(att.attachmentId), wsAttachDir, { mustExist: true });
      out.push({
        filename: att.filename || path.basename(safeAttachPath),
        path: safeAttachPath,
        contentType: att.contentType || undefined
      });
    }
  }
  return out;
}

async function compileRawRfc2822(mailOptions) {
  const composer = new MailComposer(mailOptions);
  return await new Promise((resolve, reject) => {
    composer.compile().build((err, messageBuffer) => {
      if (err) reject(err);
      else resolve(messageBuffer);
    });
  });
}

async function sendViaGmail(account, mailOptions) {
  const accessToken = await ensureFreshGmailToken(account);
  const composerOpts = {
    from: mailOptions.from,
    to: mailOptions.to,
    cc: mailOptions.cc || undefined,
    bcc: mailOptions.bcc || undefined,
    replyTo: mailOptions.replyTo || undefined,
    subject: mailOptions.subject || '(No Subject)',
    text: mailOptions.text || undefined,
    html: mailOptions.html || undefined,
    inReplyTo: mailOptions.inReplyTo || undefined,
    references: mailOptions.references || undefined,
    headers: mailOptions.headers || undefined,
    attachments: await buildComposerAttachments(mailOptions.attachments, mailOptions.workspaceId || account?.workspace_id)
  };
  const rawBuffer = await compileRawRfc2822(composerOpts);
  const rawBase64Url = rawBuffer
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

  const payload = { raw: rawBase64Url };
  if (mailOptions.providerThreadId) {
    payload.threadId = mailOptions.providerThreadId;
  }

  const res = await fetch(`${GMAIL_API_BASE}/messages/send`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error?.message || `Gmail send failed (${res.status})`);
  }

  return {
    providerMessageId: data.id,
    providerThreadId: data.threadId || mailOptions.providerThreadId || null,
    messageIdHeader: null
  };
}

function extractGmailParts(payload, result = { text: '', html: '', attachments: [] }) {
  if (!payload) return result;
  const mime = String(payload.mimeType || '').toLowerCase();
  const filename = payload.filename || '';

  if (filename && payload.body?.attachmentId) {
    result.attachments.push({
      attachmentId: payload.body.attachmentId,
      filename,
      contentType: mime || 'application/octet-stream',
      size: Number(payload.body.size || 0)
    });
  } else if (payload.body?.data && (!payload.parts || payload.parts.length === 0)) {
    const decoded = Buffer.from(
      payload.body.data.replace(/-/g, '+').replace(/_/g, '/'),
      'base64'
    ).toString('utf8');
    if (mime === 'text/html') {
      result.html = result.html ? `${result.html}\n${decoded}` : decoded;
    } else if (mime === 'text/plain' || !mime.startsWith('multipart/')) {
      result.text = result.text ? `${result.text}\n${decoded}` : decoded;
    }
  }

  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      extractGmailParts(part, result);
    }
  }
  return result;
}

function mapGmailLabelsToFolder(labelIds = []) {
  if (labelIds.includes('TRASH')) return 'trash';
  if (labelIds.includes('SPAM')) return 'spam';
  if (labelIds.includes('DRAFT')) return 'drafts';
  if (labelIds.includes('SENT') && !labelIds.includes('INBOX')) return 'sent';
  if (labelIds.includes('INBOX')) return 'inbox';
  return 'archive';
}

async function syncGmailMessages(account, { maxResults = 30, labelIds = ['INBOX', 'SENT', 'SPAM'] } = {}) {
  const accessToken = await ensureFreshGmailToken(account);
  const collected = [];
  const seenIds = new Set();

  for (const labelId of labelIds) {
    const listUrl = `${GMAIL_API_BASE}/messages?maxResults=${Math.min(maxResults, 50)}&labelIds=${encodeURIComponent(labelId)}`;
    const listRes = await fetch(listUrl, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    const listData = await listRes.json();
    if (!listRes.ok) {
      throw new Error(listData.error?.message || `Gmail list failed (${listRes.status})`);
    }
    for (const m of listData.messages || []) {
      if (!seenIds.has(m.id)) {
        seenIds.add(m.id);
        collected.push(m.id);
      }
    }
  }

  const parsedMessages = [];
  for (const msgId of collected) {
    const existing = await queryOne(
      'SELECT id FROM email_messages WHERE account_id = $1 AND provider_message_id = $2',
      [account.id, msgId]
    );
    if (existing) continue;

    const msgRes = await fetch(`${GMAIL_API_BASE}/messages/${encodeURIComponent(msgId)}?format=full`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!msgRes.ok) continue;
    const rawMsg = await msgRes.json();
    const headers = {};
    for (const h of rawMsg.payload?.headers || []) {
      headers[String(h.name || '').toLowerCase()] = h.value;
    }

    const from = parseAddressHeader(headers.from || '');
    const toList = parseAddressList(headers.to || '');
    const ccList = parseAddressList(headers.cc || '');
    const extracted = extractGmailParts(rawMsg.payload);
    const folder = mapGmailLabelsToFolder(rawMsg.labelIds || []);
    const isOutbound = (rawMsg.labelIds || []).includes('SENT') || from.email === String(account.email_address).toLowerCase();

    parsedMessages.push({
      providerMessageId: rawMsg.id,
      threadId: rawMsg.threadId || headers.subject || rawMsg.id,
      messageIdHeader: headers['message-id'] || null,
      inReplyTo: headers['in-reply-to'] || null,
      referencesHeader: headers.references || null,
      folder,
      direction: isOutbound ? 'outbound' : 'inbound',
      fromName: from.name || from.email,
      fromEmail: from.email,
      toList,
      ccList,
      replyTo: headers['reply-to'] || null,
      subject: headers.subject || '(No Subject)',
      snippet: rawMsg.snippet || '',
      bodyText: extracted.text || (extracted.html ? extracted.html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : rawMsg.snippet || ''),
      bodyHtml: extracted.html || '',
      attachments: extracted.attachments,
      isRead: !(rawMsg.labelIds || []).includes('UNREAD'),
      isStarred: (rawMsg.labelIds || []).includes('STARRED'),
      labels: rawMsg.labelIds || [],
      receivedAt: rawMsg.internalDate ? new Date(Number(rawMsg.internalDate)).toISOString() : new Date().toISOString()
    });
  }

  return parsedMessages;
}

async function fetchGmailAttachment(account, messageId, attachmentId) {
  const accessToken = await ensureFreshGmailToken(account);
  const res = await fetch(`${GMAIL_API_BASE}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  const data = await res.json();
  if (!res.ok || !data.data) {
    throw new Error(data.error?.message || 'Failed to download Gmail attachment');
  }
  return Buffer.from(data.data.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

async function modifyGmailMessageLabels(account, providerMessageId, { addLabelIds = [], removeLabelIds = [] }) {
  if (!providerMessageId) return;
  const accessToken = await ensureFreshGmailToken(account);
  await fetch(`${GMAIL_API_BASE}/messages/${encodeURIComponent(providerMessageId)}/modify`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ addLabelIds, removeLabelIds })
  }).catch(() => {});
}

// ============================================================================
// MICROSOFT / OUTLOOK OAUTH2 + GRAPH MAIL API
// ============================================================================
async function getMicrosoftAuthUrl(redirectUri, state = 'ms_auth', workspaceId = null) {
  const { clientId, tenant } = await getMicrosoftCredentials(workspaceId);
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    response_mode: 'query',
    prompt: 'select_account',
    state,
    scope: 'offline_access openid profile email User.Read Mail.ReadWrite Mail.Send'
  });
  return `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize?${params.toString()}`;
}

async function exchangeMicrosoftCode(code, redirectUri, workspaceId = null) {
  const { clientId, clientSecret, tenant } = await getMicrosoftCredentials(workspaceId);
  const res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      scope: 'offline_access openid profile email User.Read Mail.ReadWrite Mail.Send'
    })
  });
  const data = await res.json();
  if (!res.ok || data.error) {
    throw new Error(data.error_description || data.error || 'Failed to exchange Microsoft authorization code');
  }

  const meRes = await fetch(MS_GRAPH_BASE, {
    headers: { Authorization: `Bearer ${data.access_token}` }
  });
  const me = await meRes.json();
  const email = (me.mail || me.userPrincipalName || '').trim().toLowerCase();
  if (!email) {
    throw new Error('Could not resolve Outlook email address from Microsoft Graph /me.');
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || null,
    expiresAt: Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600),
    scopes: data.scope || '',
    microsoftId: me.id,
    email,
    displayName: me.displayName || email
  };
}

async function ensureFreshMicrosoftToken(account) {
  const nowSec = Math.floor(Date.now() / 1000);
  const currentAccess = decryptSecret(account.oauth_access_token_enc);
  if (currentAccess && account.token_expires_at && Number(account.token_expires_at) > nowSec + 90) {
    return currentAccess;
  }

  const refreshToken = decryptSecret(account.oauth_refresh_token_enc);
  if (!refreshToken) {
    if (currentAccess) return currentAccess;
    throw new Error('Microsoft refresh token missing. Reconnect this Outlook account.');
  }

  const { clientId, clientSecret, tenant } = await getMicrosoftCredentials(account.workspace_id);
  const res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
      scope: 'offline_access openid profile email User.Read Mail.ReadWrite Mail.Send'
    })
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    await execute(
      "UPDATE email_accounts SET status = 'needs_reauth', last_error = $1, updated_at = NOW() WHERE id = $2",
      [data.error_description || data.error || 'Microsoft token expired', account.id]
    );
    throw new Error(data.error_description || data.error || 'Microsoft token refresh failed; please reconnect.');
  }

  const nextExpiry = Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600);
  await execute(
    `UPDATE email_accounts
     SET oauth_access_token_enc = $1,
         oauth_refresh_token_enc = COALESCE($2, oauth_refresh_token_enc),
         token_expires_at = $3,
         status = 'active',
         last_error = NULL,
         updated_at = NOW()
     WHERE id = $4`,
    [encryptSecret(data.access_token), data.refresh_token ? encryptSecret(data.refresh_token) : null, nextExpiry, account.id]
  );

  return data.access_token;
}

async function verifyMicrosoftConnection(account) {
  const accessToken = await ensureFreshMicrosoftToken(account);
  const res = await fetch(MS_GRAPH_BASE, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error?.message || `Microsoft Graph returned ${res.status}`);
  }
  return {
    emailAddress: data.mail || data.userPrincipalName,
    displayName: data.displayName,
    id: data.id
  };
}

function toMsRecipients(list) {
  return parseAddressList(list).map((r) => ({
    emailAddress: { address: r.email, name: r.name || undefined }
  }));
}

async function sendViaMicrosoftGraph(account, mailOptions) {
  const accessToken = await ensureFreshMicrosoftToken(account);
  const resolvedAtts = await buildComposerAttachments(mailOptions.attachments, mailOptions.workspaceId || account?.workspace_id);
  const attachments = resolvedAtts.map((att) => {
    const contentBuf = att.path ? fs.readFileSync(att.path) : att.content;
    return {
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: att.filename,
      contentType: att.contentType || 'application/octet-stream',
      contentBytes: contentBuf.toString('base64')
    };
  });

  const message = {
    subject: mailOptions.subject || '(No Subject)',
    body: {
      contentType: mailOptions.html ? 'HTML' : 'Text',
      content: mailOptions.html || mailOptions.text || ''
    },
    toRecipients: toMsRecipients(mailOptions.to),
    ccRecipients: mailOptions.cc ? toMsRecipients(mailOptions.cc) : [],
    bccRecipients: mailOptions.bcc ? toMsRecipients(mailOptions.bcc) : [],
    replyTo: mailOptions.replyTo ? toMsRecipients(mailOptions.replyTo) : [],
    attachments
  };

  if (mailOptions.inReplyTo) {
    message.internetMessageHeaders = [{ name: 'In-Reply-To', value: String(mailOptions.inReplyTo) }];
    if (mailOptions.references) {
      message.internetMessageHeaders.push({ name: 'References', value: String(mailOptions.references) });
    }
  }

  const res = await fetch(`${MS_GRAPH_BASE}/sendMail`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      message,
      saveToSentItems: true
    })
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error?.message || `Microsoft sendMail failed (${res.status})`);
  }

  return {
    providerMessageId: null,
    providerThreadId: mailOptions.providerThreadId || null,
    messageIdHeader: null
  };
}

async function syncMicrosoftMessages(account, { top = 30, folders = ['inbox', 'sentitems', 'junkemail'] } = {}) {
  const accessToken = await ensureFreshMicrosoftToken(account);
  const folderMap = {
    inbox: 'inbox',
    sentitems: 'sent',
    drafts: 'drafts',
    archive: 'archive',
    junkemail: 'spam',
    deleteditems: 'trash'
  };

  const results = [];
  for (const msFolder of folders) {
    const url = `${MS_GRAPH_BASE}/mailFolders/${msFolder}/messages?$top=${Math.min(top, 50)}&$orderby=receivedDateTime desc&$select=id,conversationId,internetMessageId,subject,bodyPreview,body,from,toRecipients,ccRecipients,replyTo,isRead,flag,hasAttachments,receivedDateTime,sentDateTime`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error?.message || `Microsoft Graph list failed (${res.status})`);
    }

    for (const msg of data.value || []) {
      const existing = await queryOne(
        'SELECT id FROM email_messages WHERE account_id = $1 AND provider_message_id = $2',
        [account.id, msg.id]
      );
      if (existing) continue;

      let attachments = [];
      if (msg.hasAttachments) {
        const attRes = await fetch(`${MS_GRAPH_BASE}/messages/${encodeURIComponent(msg.id)}/attachments?$select=id,name,contentType,size`, {
          headers: { Authorization: `Bearer ${accessToken}` }
        });
        if (attRes.ok) {
          const attData = await attRes.json();
          attachments = (attData.value || []).map((a) => ({
            attachmentId: a.id,
            filename: a.name,
            contentType: a.contentType || 'application/octet-stream',
            size: Number(a.size || 0)
          }));
        }
      }

      const fromEmail = (msg.from?.emailAddress?.address || '').toLowerCase();
      const bodyHtml = msg.body?.contentType === 'html' ? msg.body.content : '';
      const bodyText =
        msg.body?.contentType === 'html'
          ? String(msg.body.content || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
          : String(msg.body?.content || msg.bodyPreview || '');

      results.push({
        providerMessageId: msg.id,
        threadId: msg.conversationId || msg.subject || msg.id,
        messageIdHeader: msg.internetMessageId || null,
        inReplyTo: null,
        referencesHeader: null,
        folder: folderMap[msFolder] || 'inbox',
        direction: msFolder === 'sentitems' || fromEmail === String(account.email_address).toLowerCase() ? 'outbound' : 'inbound',
        fromName: msg.from?.emailAddress?.name || fromEmail,
        fromEmail,
        toList: (msg.toRecipients || []).map((r) => ({ name: r.emailAddress?.name || '', email: (r.emailAddress?.address || '').toLowerCase() })),
        ccList: (msg.ccRecipients || []).map((r) => ({ name: r.emailAddress?.name || '', email: (r.emailAddress?.address || '').toLowerCase() })),
        replyTo: msg.replyTo?.[0]?.emailAddress?.address || null,
        subject: msg.subject || '(No Subject)',
        snippet: msg.bodyPreview || '',
        bodyText,
        bodyHtml,
        attachments,
        isRead: Boolean(msg.isRead),
        isStarred: msg.flag?.flagStatus === 'flagged',
        labels: [msFolder],
        receivedAt: msg.receivedDateTime || msg.sentDateTime || new Date().toISOString()
      });
    }
  }
  return results;
}

async function fetchMicrosoftAttachment(account, messageId, attachmentId) {
  const accessToken = await ensureFreshMicrosoftToken(account);
  const res = await fetch(`${MS_GRAPH_BASE}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  const data = await res.json();
  if (!res.ok || !data.contentBytes) {
    throw new Error(data.error?.message || 'Failed to download Outlook attachment');
  }
  return Buffer.from(data.contentBytes, 'base64');
}

// ============================================================================
// SMTP / IMAP GENERIC ACCOUNTS
// ============================================================================
function createSmtpTransport(account) {
  const pass = decryptSecret(account.smtp_pass_enc || account.smtpPass || '');
  return nodemailer.createTransport({
    host: account.smtp_host || account.smtpHost,
    port: Number(account.smtp_port || account.smtpPort || 587),
    secure: Boolean(account.smtp_secure !== undefined ? account.smtp_secure : Number(account.smtp_port) === 465),
    auth:
      account.smtp_user || account.smtpUser
        ? {
            user: account.smtp_user || account.smtpUser,
            pass
          }
        : undefined,
    connectionTimeout: 15000,
    greetingTimeout: 10000
  });
}

async function verifySmtpImapConnection(account) {
  const smtpHost = account.smtp_host || account.smtpHost;
  const imapHost = account.imap_host || account.imapHost;
  await assertSafePublicHostname(smtpHost, { workspaceId: account.workspace_id, port: String(account.smtp_port || account.smtpPort || '') });
  if (imapHost) {
    await assertSafePublicHostname(imapHost, { workspaceId: account.workspace_id, port: String(account.imap_port || account.imapPort || '') });
  }

  const transport = createSmtpTransport(account);
  await transport.verify();

  let imapVerified = false;
  if (imapHost) {
    const client = new ImapFlow({
      host: imapHost,
      port: Number(account.imap_port || account.imapPort || 993),
      secure: account.imap_secure !== undefined ? Boolean(account.imap_secure) : true,
      auth: {
        user: account.imap_user || account.imapUser || account.smtp_user || account.smtpUser,
        pass: decryptSecret(account.imap_pass_enc || account.imapPass || account.smtp_pass_enc || account.smtpPass || '')
      },
      logger: false
    });
    await client.connect();
    await client.mailboxOpen('INBOX');
    await client.logout();
    imapVerified = true;
  }

  return { smtpVerified: true, imapVerified };
}

async function sendViaSmtp(account, mailOptions) {
  await assertSafePublicHostname(account.smtp_host || account.smtpHost, {
    workspaceId: account.workspace_id,
    port: String(account.smtp_port || account.smtpPort || '')
  });
  const transport = createSmtpTransport(account);
  const info = await transport.sendMail({
    from: mailOptions.from,
    to: mailOptions.to,
    cc: mailOptions.cc || undefined,
    bcc: mailOptions.bcc || undefined,
    replyTo: mailOptions.replyTo || undefined,
    subject: mailOptions.subject || '(No Subject)',
    text: mailOptions.text || undefined,
    html: mailOptions.html || undefined,
    inReplyTo: mailOptions.inReplyTo || undefined,
    references: mailOptions.references || undefined,
    headers: mailOptions.headers || undefined,
    attachments: await buildComposerAttachments(mailOptions.attachments, mailOptions.workspaceId || account?.workspace_id)
  });

  return {
    providerMessageId: info.messageId || null,
    providerThreadId: mailOptions.providerThreadId || null,
    messageIdHeader: info.messageId || null
  };
}

async function syncImapMessages(account, { limit = 25, mailbox = 'INBOX' } = {}) {
  if (!account.imap_host) {
    throw new Error('IMAP host is not configured for this account (SMTP-only accounts cannot pull inbox messages).');
  }
  await assertSafePublicHostname(account.imap_host, {
    workspaceId: account.workspace_id,
    port: String(account.imap_port || '')
  });
  const pass = decryptSecret(account.imap_pass_enc || account.smtp_pass_enc || '');
  const client = new ImapFlow({
    host: account.imap_host,
    port: Number(account.imap_port || 993),
    secure: Boolean(account.imap_secure),
    auth: {
      user: account.imap_user || account.smtp_user,
      pass
    },
    logger: false
  });

  const attachDir = getWorkspaceScopedUploadDir(account.workspace_id, 'email_attachments');

  const parsedMessages = [];
  await client.connect();
  try {
    const lock = await client.getMailboxLock(mailbox);
    try {
      const total = client.mailbox.exists || 0;
      if (total > 0) {
        const startSeq = Math.max(1, total - Math.min(limit, 50) + 1);
        for await (const msg of client.fetch(`${startSeq}:${total}`, { uid: true, flags: true, source: true })) {
          const provId = `imap_${mailbox}_${msg.uid}`;
          const existing = await queryOne(
            'SELECT id FROM email_messages WHERE account_id = $1 AND provider_message_id = $2',
            [account.id, provId]
          );
          if (existing) continue;

          const parsed = await simpleParser(msg.source);
          const fromAddr = parsed.from?.value?.[0] || {};
          const savedAttachments = [];
          for (const att of parsed.attachments || []) {
            const safeName = `${Date.now()}_${String(att.filename || 'file').replace(/[^a-zA-Z0-9._-]/g, '_')}`;
            const diskPath = resolveSafeContainedPath(safeName, attachDir, { mustExist: false });
            fs.writeFileSync(diskPath, att.content);
            savedAttachments.push({
              attachmentId: safeName,
              filename: att.filename || safeName,
              contentType: att.contentType || 'application/octet-stream',
              size: att.size || att.content.length,
              localPath: diskPath
            });
          }

          parsedMessages.push({
            providerMessageId: provId,
            threadId: parsed.inReplyTo || (Array.isArray(parsed.references) ? parsed.references[0] : parsed.references) || parsed.messageId || parsed.subject || provId,
            messageIdHeader: parsed.messageId || null,
            inReplyTo: parsed.inReplyTo || null,
            referencesHeader: Array.isArray(parsed.references) ? parsed.references.join(' ') : parsed.references || null,
            folder: mailbox.toLowerCase().includes('sent') ? 'sent' : mailbox.toLowerCase().includes('spam') || mailbox.toLowerCase().includes('junk') ? 'spam' : 'inbox',
            direction: String(fromAddr.address || '').toLowerCase() === String(account.email_address).toLowerCase() ? 'outbound' : 'inbound',
            fromName: fromAddr.name || fromAddr.address || '',
            fromEmail: String(fromAddr.address || '').toLowerCase(),
            toList: (parsed.to?.value || []).map((v) => ({ name: v.name || '', email: String(v.address || '').toLowerCase() })),
            ccList: (parsed.cc?.value || []).map((v) => ({ name: v.name || '', email: String(v.address || '').toLowerCase() })),
            replyTo: parsed.replyTo?.value?.[0]?.address || null,
            subject: parsed.subject || '(No Subject)',
            snippet: String(parsed.text || '').replace(/\s+/g, ' ').trim().slice(0, 180),
            bodyText: parsed.text || '',
            bodyHtml: parsed.html || '',
            attachments: savedAttachments,
            isRead: msg.flags?.has('\\Seen') || false,
            isStarred: msg.flags?.has('\\Flagged') || false,
            labels: [mailbox],
            receivedAt: parsed.date ? parsed.date.toISOString() : new Date().toISOString()
          });
        }
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }

  return parsedMessages;
}

module.exports = {
  getGmailOAuthCredentials,
  getGmailOAuthConfigSummary,
  resolveBackendOrigin,
  resolveProviderRedirectUri,
  resolveGmailRedirectUri,
  resolveYouTubeRedirectUri,
  resolveInstagramRedirectUri,
  resolveFacebookRedirectUri,
  resolveOutlookRedirectUri,
  testGmailOAuthConfiguration,
  getGmailAuthUrl,
  exchangeGmailCode,
  ensureFreshGmailToken,
  verifyGmailConnection,
  sendViaGmail,
  syncGmailMessages,
  fetchGmailAttachment,
  modifyGmailMessageLabels,
  getMicrosoftAuthUrl,
  exchangeMicrosoftCode,
  ensureFreshMicrosoftToken,
  verifyMicrosoftConnection,
  sendViaMicrosoftGraph,
  syncMicrosoftMessages,
  fetchMicrosoftAttachment,
  verifySmtpImapConnection,
  sendViaSmtp,
  syncImapMessages,
  buildComposerAttachments,
  parseAddressHeader,
  parseAddressList
};
