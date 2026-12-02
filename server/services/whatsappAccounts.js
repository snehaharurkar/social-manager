const crypto = require('node:crypto');
const { db, logActivity } = require('../db');
const { encryptSecret, decryptSecret } = require('./cryptoVault');
const {
  ensureWhatsAppSchema,
  buildDefaultAiConfig,
  buildDefaultWelcomeConfig,
  buildDefaultMessagingSettings,
  buildDefaultEcommerceConfig
} = require('./whatsappSchema');
const baileys = require('./baileys');

ensureWhatsAppSchema();

const GRAPH_BASE = 'https://graph.facebook.com/v20.0';

function parseJson(raw, fallback) {
  if (!raw) return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function formatPhoneNumber(rawPhone) {
  if (!rawPhone) return '';
  return String(rawPhone).replace(/[^0-9]/g, '');
}

function sanitizeAccount(row) {
  if (!row) return null;
  const aiConfig = { ...buildDefaultAiConfig(), ...parseJson(row.ai_config_json, {}) };
  const welcomeConfig = { ...buildDefaultWelcomeConfig(), ...parseJson(row.welcome_config_json, {}) };
  const messagingSettings = { ...buildDefaultMessagingSettings(), ...parseJson(row.messaging_settings_json, {}) };
  const ecommerceConfig = { ...buildDefaultEcommerceConfig(), ...parseJson(row.ecommerce_config_json, {}) };
  const businessProfile = parseJson(row.business_profile_json, {});

  let liveQr = null;
  let liveWebStatus = null;
  if (row.connection_type === 'baileys_qr') {
    const st = baileys.getStatus(row.id);
    liveWebStatus = st.status;
    liveQr = st.qrCode;
  }

  return {
    id: row.id,
    account_name: row.account_name,
    business_name: row.business_name || '',
    phone_number: row.phone_number || '',
    connection_type: row.connection_type || 'cloud_api',
    phone_number_id: row.phone_number_id || '',
    waba_id: row.waba_id || '',
    verify_token: row.verify_token || 'social_manager_wa_token',
    hasAccessToken: Boolean(row.access_token_enc),
    hasAppSecret: Boolean(row.app_secret_enc),
    profile_picture_url: row.profile_picture_url || null,
    businessProfile,
    status: row.connection_type === 'baileys_qr' && liveWebStatus === 'connected' ? 'active' : (row.status || 'disconnected'),
    liveWebStatus,
    liveQr,
    last_error: row.last_error || null,
    last_tested_at: row.last_tested_at || null,
    last_webhook_at: row.last_webhook_at || null,
    webhook_status: row.webhook_status || 'unverified',
    is_default: Boolean(row.is_default),
    aiConfig,
    welcomeConfig,
    messagingSettings,
    ecommerceConfig,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function listWhatsAppAccounts() {
  const rows = db.prepare('SELECT * FROM whatsapp_accounts ORDER BY is_default DESC, created_at ASC').all();
  return rows.map(sanitizeAccount);
}

function getWhatsAppAccount(id, { includeSecrets = false } = {}) {
  const row = db.prepare('SELECT * FROM whatsapp_accounts WHERE id = ?').get(id);
  if (!row) return null;
  if (!includeSecrets) return sanitizeAccount(row);
  return {
    ...sanitizeAccount(row),
    accessToken: decryptSecret(row.access_token_enc),
    appSecret: decryptSecret(row.app_secret_enc)
  };
}

function resolveWhatsAppAccount(accountId = null, phoneNumberId = null) {
  let row = null;
  if (phoneNumberId) {
    row = db.prepare('SELECT * FROM whatsapp_accounts WHERE phone_number_id = ?').get(String(phoneNumberId).trim());
  }
  if (!row && accountId && accountId !== 'all') {
    row = db.prepare('SELECT * FROM whatsapp_accounts WHERE id = ?').get(String(accountId).trim());
  }
  if (!row) {
    row = db.prepare('SELECT * FROM whatsapp_accounts ORDER BY is_default DESC, CASE WHEN status = \'active\' THEN 0 ELSE 1 END, created_at ASC LIMIT 1').get();
  }
  if (!row) return null;
  return {
    ...sanitizeAccount(row),
    accessToken: decryptSecret(row.access_token_enc),
    appSecret: decryptSecret(row.app_secret_enc)
  };
}

function saveWhatsAppAccount(payload = {}) {
  const {
    id,
    account_name,
    business_name = '',
    phone_number = '',
    connection_type = 'cloud_api',
    phone_number_id = '',
    waba_id = '',
    access_token = '',
    app_secret = '',
    verify_token = 'social_manager_wa_token',
    is_default = false,
    aiConfig,
    welcomeConfig,
    messagingSettings,
    ecommerceConfig
  } = payload;

  const cleanType = connection_type === 'baileys_qr' ? 'baileys_qr' : 'cloud_api';
  const cleanPhoneId = String(phone_number_id || '').trim();
  const cleanPhone = formatPhoneNumber(phone_number);

  if (cleanType === 'cloud_api' && !cleanPhoneId && !id) {
    throw new Error('Meta Cloud API requires a Phone Number ID.');
  }

  let accountId = id ? String(id).trim() : '';
  if (!accountId) {
    if (cleanType === 'cloud_api' && cleanPhoneId) {
      accountId = `wa_cloud_${crypto.createHash('md5').update(cleanPhoneId).digest('hex').slice(0, 12)}`;
    } else {
      accountId = `wa_qr_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    }
  }

  const existing = db.prepare('SELECT * FROM whatsapp_accounts WHERE id = ?').get(accountId);
  const existingCount = db.prepare('SELECT COUNT(*) as c FROM whatsapp_accounts').get().c;
  const finalIsDefault = is_default || existingCount === 0 ? 1 : (existing ? existing.is_default : 0);

  if (finalIsDefault) {
    db.prepare('UPDATE whatsapp_accounts SET is_default = 0').run();
  }

  let nextAccessEnc = existing ? existing.access_token_enc : null;
  if (access_token && !String(access_token).includes('••••')) {
    nextAccessEnc = encryptSecret(String(access_token).trim());
  }

  let nextSecretEnc = existing ? existing.app_secret_enc : null;
  if (app_secret && !String(app_secret).includes('••••')) {
    nextSecretEnc = encryptSecret(String(app_secret).trim());
  }

  const mergedAi = JSON.stringify({
    ...buildDefaultAiConfig(),
    ...(existing ? parseJson(existing.ai_config_json, {}) : {}),
    ...(aiConfig || {})
  });
  const mergedWelcome = JSON.stringify({
    ...buildDefaultWelcomeConfig(),
    ...(existing ? parseJson(existing.welcome_config_json, {}) : {}),
    ...(welcomeConfig || {})
  });
  const mergedMessaging = JSON.stringify({
    ...buildDefaultMessagingSettings(),
    ...(existing ? parseJson(existing.messaging_settings_json, {}) : {}),
    ...(messagingSettings || {})
  });
  const mergedEcommerce = JSON.stringify({
    ...buildDefaultEcommerceConfig(),
    ...(existing ? parseJson(existing.ecommerce_config_json, {}) : {}),
    ...(ecommerceConfig || {})
  });

  const initialStatus = existing
    ? existing.status
    : (cleanType === 'cloud_api' && nextAccessEnc && cleanPhoneId ? 'configured' : 'disconnected');

  db.prepare(`
    INSERT INTO whatsapp_accounts (
      id, account_name, business_name, phone_number, connection_type,
      phone_number_id, waba_id, app_secret_enc, access_token_enc, verify_token,
      status, is_default, ai_config_json, welcome_config_json, messaging_settings_json, ecommerce_config_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      account_name = excluded.account_name,
      business_name = COALESCE(NULLIF(excluded.business_name, ''), whatsapp_accounts.business_name),
      phone_number = COALESCE(NULLIF(excluded.phone_number, ''), whatsapp_accounts.phone_number),
      connection_type = excluded.connection_type,
      phone_number_id = excluded.phone_number_id,
      waba_id = excluded.waba_id,
      app_secret_enc = excluded.app_secret_enc,
      access_token_enc = excluded.access_token_enc,
      verify_token = excluded.verify_token,
      is_default = excluded.is_default,
      ai_config_json = excluded.ai_config_json,
      welcome_config_json = excluded.welcome_config_json,
      messaging_settings_json = excluded.messaging_settings_json,
      ecommerce_config_json = excluded.ecommerce_config_json,
      updated_at = CURRENT_TIMESTAMP
  `).run(
    accountId,
    (account_name || business_name || `WhatsApp ${cleanPhone || cleanPhoneId || 'Desk'}`).trim(),
    String(business_name || '').trim(),
    cleanPhone,
    cleanType,
    cleanPhoneId,
    String(waba_id || '').trim(),
    nextSecretEnc,
    nextAccessEnc,
    String(verify_token || 'social_manager_wa_token').trim(),
    initialStatus,
    finalIsDefault,
    mergedAi,
    mergedWelcome,
    mergedMessaging,
    mergedEcommerce
  );

  logActivity('whatsapp', 'account_saved', 'success', `Saved WhatsApp account ${account_name || accountId}`);
  return getWhatsAppAccount(accountId);
}

function updateAccountConfigs(accountId, updates = {}) {
  const existing = db.prepare('SELECT * FROM whatsapp_accounts WHERE id = ?').get(accountId);
  if (!existing) throw new Error('WhatsApp account not found.');

  if (updates.is_default) {
    db.prepare('UPDATE whatsapp_accounts SET is_default = 0').run();
  }

  const nextAi = updates.aiConfig
    ? JSON.stringify({ ...buildDefaultAiConfig(), ...parseJson(existing.ai_config_json, {}), ...updates.aiConfig })
    : existing.ai_config_json;
  const nextWelcome = updates.welcomeConfig
    ? JSON.stringify({ ...buildDefaultWelcomeConfig(), ...parseJson(existing.welcome_config_json, {}), ...updates.welcomeConfig })
    : existing.welcome_config_json;
  const nextMsg = updates.messagingSettings
    ? JSON.stringify({ ...buildDefaultMessagingSettings(), ...parseJson(existing.messaging_settings_json, {}), ...updates.messagingSettings })
    : existing.messaging_settings_json;
  const nextEcom = updates.ecommerceConfig
    ? JSON.stringify({ ...buildDefaultEcommerceConfig(), ...parseJson(existing.ecommerce_config_json, {}), ...updates.ecommerceConfig })
    : existing.ecommerce_config_json;

  db.prepare(`
    UPDATE whatsapp_accounts
    SET account_name = COALESCE(?, account_name),
        business_name = COALESCE(?, business_name),
        phone_number = COALESCE(?, phone_number),
        phone_number_id = COALESCE(?, phone_number_id),
        waba_id = COALESCE(?, waba_id),
        verify_token = COALESCE(?, verify_token),
        is_default = COALESCE(?, is_default),
        ai_config_json = ?,
        welcome_config_json = ?,
        messaging_settings_json = ?,
        ecommerce_config_json = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(
    updates.account_name !== undefined ? String(updates.account_name).trim() : null,
    updates.business_name !== undefined ? String(updates.business_name).trim() : null,
    updates.phone_number !== undefined ? formatPhoneNumber(updates.phone_number) : null,
    updates.phone_number_id !== undefined ? String(updates.phone_number_id).trim() : null,
    updates.waba_id !== undefined ? String(updates.waba_id).trim() : null,
    updates.verify_token !== undefined ? String(updates.verify_token).trim() : null,
    updates.is_default !== undefined ? (updates.is_default ? 1 : 0) : null,
    nextAi,
    nextWelcome,
    nextMsg,
    nextEcom,
    accountId
  );

  return getWhatsAppAccount(accountId);
}

async function testWhatsAppAccount(accountId) {
  const acct = getWhatsAppAccount(accountId, { includeSecrets: true });
  if (!acct) throw new Error('WhatsApp account not found.');

  if (acct.connection_type === 'baileys_qr') {
    const st = baileys.getStatus(acct.id);
    const nextStatus = st.status === 'connected' ? 'active' : 'disconnected';
    db.prepare(`
      UPDATE whatsapp_accounts
      SET status = ?, phone_number = COALESCE(NULLIF(?, ''), phone_number),
          last_tested_at = CURRENT_TIMESTAMP, last_error = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(nextStatus, st.user?.phone || '', st.status === 'connected' ? null : 'QR session is not connected yet.', acct.id);

    if (st.status !== 'connected') {
      throw new Error('WhatsApp Web QR session is currently disconnected. Click Connect QR to link device.');
    }
    return { success: true, account: getWhatsAppAccount(acct.id), details: st.user };
  }

  if (!acct.phone_number_id || !acct.accessToken) {
    db.prepare("UPDATE whatsapp_accounts SET status = 'error', last_error = ?, last_tested_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run('Phone Number ID and Access Token are required.', acct.id);
    throw new Error('Phone Number ID and Access Token are required to test Cloud API.');
  }

  const res = await fetch(
    `${GRAPH_BASE}/${encodeURIComponent(acct.phone_number_id)}?fields=id,display_phone_number,verified_name,quality_rating,code_verification_status`,
    { headers: { Authorization: `Bearer ${acct.accessToken}` } }
  );
  const data = await res.json().catch(() => ({}));

  if (!res.ok || data.error) {
    const errMsg = data.error?.message || `Meta Graph API returned HTTP ${res.status}`;
    const isAuth = res.status === 401 || data.error?.code === 190 || /token|oauth|session|permission/i.test(errMsg);
    db.prepare('UPDATE whatsapp_accounts SET status = ?, last_error = ?, last_tested_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(isAuth ? 'needs_reauth' : 'error', errMsg, acct.id);
    throw new Error(errMsg);
  }

  // Fetch WhatsApp Business Profile when available
  let profileData = {};
  try {
    const profRes = await fetch(
      `${GRAPH_BASE}/${encodeURIComponent(acct.phone_number_id)}/whatsapp_business_profile?fields=about,address,description,email,profile_picture_url,websites,vertical`,
      { headers: { Authorization: `Bearer ${acct.accessToken}` } }
    );
    const profJson = await profRes.json().catch(() => ({}));
    if (profRes.ok && Array.isArray(profJson.data) && profJson.data[0]) {
      profileData = profJson.data[0];
    }
  } catch {}

  const cleanPhone = formatPhoneNumber(data.display_phone_number || acct.phone_number);
  db.prepare(`
    UPDATE whatsapp_accounts
    SET phone_number = COALESCE(NULLIF(?, ''), phone_number),
        business_name = COALESCE(NULLIF(?, ''), business_name),
        profile_picture_url = COALESCE(?, profile_picture_url),
        business_profile_json = ?,
        status = 'active',
        last_error = NULL,
        last_tested_at = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(
    cleanPhone,
    data.verified_name || '',
    profileData.profile_picture_url || null,
    JSON.stringify({ ...profileData, quality_rating: data.quality_rating, verified_name: data.verified_name }),
    acct.id
  );

  logActivity('whatsapp', 'account_tested', 'success', `Verified WhatsApp Cloud API for ${data.display_phone_number || acct.phone_number_id}`);
  return {
    success: true,
    account: getWhatsAppAccount(acct.id),
    details: { ...data, profile: profileData }
  };
}

async function updateRemoteBusinessProfile(accountId, profile = {}) {
  const acct = getWhatsAppAccount(accountId, { includeSecrets: true });
  if (!acct) throw new Error('WhatsApp account not found.');
  if (acct.connection_type !== 'cloud_api' || !acct.phone_number_id || !acct.accessToken) {
    throw new Error('Business Profile updates via Graph API require an active Cloud API connection.');
  }

  const body = {
    messaging_product: 'whatsapp',
    about: profile.about,
    address: profile.address,
    description: profile.description,
    email: profile.email,
    vertical: profile.vertical,
    websites: Array.isArray(profile.websites) ? profile.websites : undefined
  };

  const res = await fetch(`${GRAPH_BASE}/${encodeURIComponent(acct.phone_number_id)}/whatsapp_business_profile`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${acct.accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    throw new Error(data.error?.message || `Failed updating Meta Business Profile (${res.status})`);
  }

  db.prepare('UPDATE whatsapp_accounts SET business_profile_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(JSON.stringify({ ...(acct.businessProfile || {}), ...profile }), acct.id);

  return getWhatsAppAccount(acct.id);
}

function verifyWebhookSignature(rawBodyBuffer, signatureHeader, account) {
  if (!account || !account.appSecret) {
    return { checked: false, valid: true };
  }
  if (!signatureHeader || !String(signatureHeader).startsWith('sha256=')) {
    return { checked: true, valid: false, reason: 'Missing X-Hub-Signature-256 header' };
  }
  const providedHex = String(signatureHeader).slice(7).trim();
  const expectedHex = crypto
    .createHmac('sha256', account.appSecret)
    .update(rawBodyBuffer)
    .digest('hex');

  try {
    const a = Buffer.from(providedHex, 'hex');
    const b = Buffer.from(expectedHex, 'hex');
    if (a.length !== b.length) return { checked: true, valid: false, reason: 'Signature digest length mismatch' };
    return { checked: true, valid: crypto.timingSafeEqual(a, b) };
  } catch {
    return { checked: true, valid: false, reason: 'Invalid signature format' };
  }
}

async function deleteWhatsAppAccount(accountId) {
  const existing = db.prepare('SELECT * FROM whatsapp_accounts WHERE id = ?').get(accountId);
  if (!existing) throw new Error('WhatsApp account not found.');

  if (existing.connection_type === 'baileys_qr') {
    await baileys.disconnectWhatsAppWeb(accountId).catch(() => {});
  }

  db.prepare('DELETE FROM whatsapp_accounts WHERE id = ?').run(accountId);
  if (existing.is_default) {
    const next = db.prepare('SELECT id FROM whatsapp_accounts ORDER BY created_at ASC LIMIT 1').get();
    if (next) db.prepare('UPDATE whatsapp_accounts SET is_default = 1 WHERE id = ?').run(next.id);
  }
  logActivity('whatsapp', 'account_deleted', 'info', `Disconnected WhatsApp account ${existing.account_name}`);
  return true;
}

module.exports = {
  GRAPH_BASE,
  formatPhoneNumber,
  sanitizeAccount,
  listWhatsAppAccounts,
  getWhatsAppAccount,
  resolveWhatsAppAccount,
  saveWhatsAppAccount,
  updateAccountConfigs,
  testWhatsAppAccount,
  updateRemoteBusinessProfile,
  verifyWebhookSignature,
  deleteWhatsAppAccount
};
