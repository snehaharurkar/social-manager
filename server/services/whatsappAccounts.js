const crypto = require('node:crypto');
const { query, queryOne, execute, parseJsonField, logActivity } = require('../db');
const { getCurrentWorkspaceId } = require('./requestContext');
const { encryptSecret, decryptSecret } = require('./cryptoVault');
const {
  buildDefaultAiConfig,
  buildDefaultWelcomeConfig,
  buildDefaultMessagingSettings,
  buildDefaultEcommerceConfig
} = require('./whatsappSchema');
const baileys = require('./baileys');

const GRAPH_BASE = 'https://graph.facebook.com/v20.0';

function formatPhoneNumber(rawPhone) {
  if (!rawPhone) return '';
  return String(rawPhone).replace(/[^0-9]/g, '');
}

function sanitizeAccount(row) {
  if (!row) return null;
  const aiConfig = { ...buildDefaultAiConfig(), ...parseJsonField(row.ai_config_json, {}) };
  const welcomeConfig = { ...buildDefaultWelcomeConfig(), ...parseJsonField(row.welcome_config_json, {}) };
  const messagingSettings = { ...buildDefaultMessagingSettings(), ...parseJsonField(row.messaging_settings_json, {}) };
  const ecommerceConfig = { ...buildDefaultEcommerceConfig(), ...parseJsonField(row.ecommerce_config_json, {}) };
  const businessProfile = parseJsonField(row.business_profile_json, {});

  let liveQr = null;
  let liveWebStatus = null;
  if (row.connection_type === 'baileys_qr') {
    const st = baileys.getStatus(row.id);
    liveWebStatus = st.status;
    liveQr = st.qrCode;
  }

  return {
    id: row.id,
    workspace_id: row.workspace_id,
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

async function listWhatsAppAccounts(workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const rows = await query('SELECT * FROM whatsapp_accounts WHERE workspace_id = $1 ORDER BY is_default DESC, created_at ASC', [wsId]);
  return rows.map(sanitizeAccount);
}

async function getWhatsAppAccount(id, { includeSecrets = false, workspaceId = null } = {}) {
  const row = workspaceId
    ? await queryOne('SELECT * FROM whatsapp_accounts WHERE id = $1 AND workspace_id = $2', [id, workspaceId])
    : await queryOne('SELECT * FROM whatsapp_accounts WHERE id = $1', [id]);
  if (!row) return null;
  if (!includeSecrets) return sanitizeAccount(row);
  return {
    ...sanitizeAccount(row),
    accessToken: decryptSecret(row.access_token_enc),
    appSecret: decryptSecret(row.app_secret_enc)
  };
}

async function resolveWhatsAppAccount(accountId = null, phoneNumberId = null, workspaceId = null) {
  let row = null;
  if (phoneNumberId) {
    const params = [String(phoneNumberId).trim()];
    let sql = 'SELECT * FROM whatsapp_accounts WHERE phone_number_id = $1';
    if (workspaceId) {
      params.push(getCurrentWorkspaceId(workspaceId));
      sql += ' AND workspace_id = $2';
    }
    sql += ' ORDER BY created_at ASC LIMIT 2';
    const matches = await query(sql, params);
    if (matches.length > 1) {
      throw new Error('WhatsApp phone number ID resolves to multiple accounts; provide a workspace-scoped account.');
    }
    row = matches[0] || null;
    if (!row || (accountId && accountId !== 'all' && String(row.id) !== String(accountId))) return null;
  }
  const wsId = getCurrentWorkspaceId(workspaceId || row?.workspace_id);
  if (!phoneNumberId && !row && accountId && accountId !== 'all') {
    row = workspaceId
      ? await queryOne('SELECT * FROM whatsapp_accounts WHERE id = $1 AND workspace_id = $2', [String(accountId).trim(), wsId])
      : await queryOne('SELECT * FROM whatsapp_accounts WHERE id = $1', [String(accountId).trim()]);
  }
  if (!row && !phoneNumberId && accountId && accountId !== 'all') return null;
  if (!row) {
    row = await queryOne(
      "SELECT * FROM whatsapp_accounts WHERE workspace_id = $1 ORDER BY is_default DESC, CASE WHEN status = 'active' THEN 0 ELSE 1 END, created_at ASC LIMIT 1",
      [wsId]
    );
  }
  if (!row) return null;
  return {
    ...sanitizeAccount(row),
    accessToken: decryptSecret(row.access_token_enc),
    appSecret: decryptSecret(row.app_secret_enc)
  };
}

async function saveWhatsAppAccount(payload = {}, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId || payload.workspace_id);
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
      accountId = `wa_cloud_${crypto.createHash('md5').update(`${wsId}:${cleanPhoneId}`).digest('hex').slice(0, 12)}`;
    } else {
      accountId = `wa_qr_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    }
  }

  const existing = await queryOne('SELECT * FROM whatsapp_accounts WHERE id = $1', [accountId]);
  if (existing && existing.workspace_id !== wsId) {
    throw new Error('Account belongs to another workspace.');
  }
  const existingCount = (await queryOne('SELECT COUNT(*)::int as c FROM whatsapp_accounts WHERE workspace_id = $1', [wsId]))?.c || 0;
  const finalIsDefault = is_default || existingCount === 0 ? 1 : existing ? existing.is_default : 0;

  if (finalIsDefault) {
    await execute('UPDATE whatsapp_accounts SET is_default = 0 WHERE workspace_id = $1', [wsId]);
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
    ...(existing ? parseJsonField(existing.ai_config_json, {}) : {}),
    ...(aiConfig || {})
  });
  const mergedWelcome = JSON.stringify({
    ...buildDefaultWelcomeConfig(),
    ...(existing ? parseJsonField(existing.welcome_config_json, {}) : {}),
    ...(welcomeConfig || {})
  });
  const mergedMessaging = JSON.stringify({
    ...buildDefaultMessagingSettings(),
    ...(existing ? parseJsonField(existing.messaging_settings_json, {}) : {}),
    ...(messagingSettings || {})
  });
  const mergedEcommerce = JSON.stringify({
    ...buildDefaultEcommerceConfig(),
    ...(existing ? parseJsonField(existing.ecommerce_config_json, {}) : {}),
    ...(ecommerceConfig || {})
  });

  const initialStatus = existing
    ? existing.status
    : cleanType === 'cloud_api' && nextAccessEnc && cleanPhoneId
      ? 'configured'
      : 'disconnected';

  await execute(
    `INSERT INTO whatsapp_accounts (
       id, workspace_id, account_name, business_name, phone_number, connection_type,
       phone_number_id, waba_id, app_secret_enc, access_token_enc, verify_token,
       status, is_default, ai_config_json, welcome_config_json, messaging_settings_json, ecommerce_config_json
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb,$16::jsonb,$17::jsonb)
     ON CONFLICT (id) DO UPDATE SET
       account_name = EXCLUDED.account_name,
       business_name = COALESCE(NULLIF(EXCLUDED.business_name, ''), whatsapp_accounts.business_name),
       phone_number = COALESCE(NULLIF(EXCLUDED.phone_number, ''), whatsapp_accounts.phone_number),
       connection_type = EXCLUDED.connection_type,
       phone_number_id = EXCLUDED.phone_number_id,
       waba_id = EXCLUDED.waba_id,
       app_secret_enc = EXCLUDED.app_secret_enc,
       access_token_enc = EXCLUDED.access_token_enc,
       verify_token = EXCLUDED.verify_token,
       is_default = EXCLUDED.is_default,
       ai_config_json = EXCLUDED.ai_config_json,
       welcome_config_json = EXCLUDED.welcome_config_json,
       messaging_settings_json = EXCLUDED.messaging_settings_json,
       ecommerce_config_json = EXCLUDED.ecommerce_config_json,
       updated_at = NOW()`,
    [
      accountId,
      wsId,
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
    ]
  );

  await logActivity('whatsapp', 'account_saved', 'success', `Saved WhatsApp account ${account_name || accountId}`, wsId);
  return await getWhatsAppAccount(accountId, { workspaceId: wsId });
}

async function updateAccountConfigs(accountId, updates = {}, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const existing = await queryOne('SELECT * FROM whatsapp_accounts WHERE id = $1 AND workspace_id = $2', [accountId, wsId]);
  if (!existing) throw new Error('WhatsApp account not found.');

  if (updates.is_default) {
    await execute('UPDATE whatsapp_accounts SET is_default = 0 WHERE workspace_id = $1', [wsId]);
  }

  const nextAi = JSON.stringify({
    ...buildDefaultAiConfig(),
    ...parseJsonField(existing.ai_config_json, {}),
    ...(updates.aiConfig || {})
  });
  const nextWelcome = JSON.stringify({
    ...buildDefaultWelcomeConfig(),
    ...parseJsonField(existing.welcome_config_json, {}),
    ...(updates.welcomeConfig || {})
  });
  const nextMsg = JSON.stringify({
    ...buildDefaultMessagingSettings(),
    ...parseJsonField(existing.messaging_settings_json, {}),
    ...(updates.messagingSettings || {})
  });
  const nextEcom = JSON.stringify({
    ...buildDefaultEcommerceConfig(),
    ...parseJsonField(existing.ecommerce_config_json, {}),
    ...(updates.ecommerceConfig || {})
  });

  await execute(
    `UPDATE whatsapp_accounts
     SET account_name = COALESCE($1, account_name),
         business_name = COALESCE($2, business_name),
         phone_number = COALESCE($3, phone_number),
         phone_number_id = COALESCE($4, phone_number_id),
         waba_id = COALESCE($5, waba_id),
         verify_token = COALESCE($6, verify_token),
         is_default = COALESCE($7, is_default),
         ai_config_json = $8::jsonb,
         welcome_config_json = $9::jsonb,
         messaging_settings_json = $10::jsonb,
         ecommerce_config_json = $11::jsonb,
         updated_at = NOW()
     WHERE id = $12 AND workspace_id = $13`,
    [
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
      accountId,
      wsId
    ]
  );

  return await getWhatsAppAccount(accountId, { workspaceId: wsId });
}

async function testWhatsAppAccount(accountId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const acct = await getWhatsAppAccount(accountId, { includeSecrets: true, workspaceId: wsId });
  if (!acct) throw new Error('WhatsApp account not found.');

  if (acct.connection_type === 'baileys_qr') {
    const st = baileys.getStatus(acct.id);
    const nextStatus = st.status === 'connected' ? 'active' : 'disconnected';
    await execute(
      `UPDATE whatsapp_accounts
       SET status = $1, phone_number = COALESCE(NULLIF($2, ''), phone_number),
           last_tested_at = NOW(), last_error = $3, updated_at = NOW()
       WHERE id = $4`,
      [nextStatus, st.user?.phone || '', st.status === 'connected' ? null : 'QR session is not connected yet.', acct.id]
    );

    if (st.status !== 'connected') {
      throw new Error('WhatsApp Web QR session is currently disconnected. Click Connect QR to link device.');
    }
    return { success: true, account: await getWhatsAppAccount(acct.id, { workspaceId: wsId }), details: st.user };
  }

  if (!acct.phone_number_id || !acct.accessToken) {
    await execute("UPDATE whatsapp_accounts SET status = 'error', last_error = $1, last_tested_at = NOW() WHERE id = $2", [
      'Phone Number ID and Access Token are required.',
      acct.id
    ]);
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
    await execute('UPDATE whatsapp_accounts SET status = $1, last_error = $2, last_tested_at = NOW(), updated_at = NOW() WHERE id = $3', [
      isAuth ? 'needs_reauth' : 'error',
      errMsg,
      acct.id
    ]);
    throw new Error(errMsg);
  }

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
  await execute(
    `UPDATE whatsapp_accounts
     SET phone_number = COALESCE(NULLIF($1, ''), phone_number),
         business_name = COALESCE(NULLIF($2, ''), business_name),
         profile_picture_url = COALESCE($3, profile_picture_url),
         business_profile_json = $4::jsonb,
         status = 'active',
         last_error = NULL,
         last_tested_at = NOW(),
         updated_at = NOW()
     WHERE id = $5`,
    [
      cleanPhone,
      data.verified_name || '',
      profileData.profile_picture_url || null,
      JSON.stringify({ ...profileData, quality_rating: data.quality_rating, verified_name: data.verified_name }),
      acct.id
    ]
  );

  await logActivity('whatsapp', 'account_tested', 'success', `Verified WhatsApp Cloud API for ${data.display_phone_number || acct.phone_number_id}`, wsId);
  return {
    success: true,
    account: await getWhatsAppAccount(acct.id, { workspaceId: wsId }),
    details: { ...data, profile: profileData }
  };
}

async function updateRemoteBusinessProfile(accountId, profile = {}, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const acct = await getWhatsAppAccount(accountId, { includeSecrets: true, workspaceId: wsId });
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

  await execute('UPDATE whatsapp_accounts SET business_profile_json = $1::jsonb, updated_at = NOW() WHERE id = $2', [
    JSON.stringify({ ...(acct.businessProfile || {}), ...profile }),
    acct.id
  ]);

  return await getWhatsAppAccount(acct.id, { workspaceId: wsId });
}

function verifyWebhookSignature(rawBodyBuffer, signatureHeader, account) {
  if (!account || !account.appSecret) {
    return { checked: false, valid: true };
  }
  if (!signatureHeader || !String(signatureHeader).startsWith('sha256=')) {
    return { checked: true, valid: false, reason: 'Missing X-Hub-Signature-256 header' };
  }
  const providedHex = String(signatureHeader).slice(7).trim();
  const expectedHex = crypto.createHmac('sha256', account.appSecret).update(rawBodyBuffer).digest('hex');

  try {
    const a = Buffer.from(providedHex, 'hex');
    const b = Buffer.from(expectedHex, 'hex');
    if (a.length !== b.length) return { checked: true, valid: false, reason: 'Signature digest length mismatch' };
    return { checked: true, valid: crypto.timingSafeEqual(a, b) };
  } catch {
    return { checked: true, valid: false, reason: 'Invalid signature format' };
  }
}

async function deleteWhatsAppAccount(accountId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const existing = await queryOne('SELECT * FROM whatsapp_accounts WHERE id = $1 AND workspace_id = $2', [accountId, wsId]);
  if (!existing) throw new Error('WhatsApp account not found.');

  if (existing.connection_type === 'baileys_qr') {
    await baileys.disconnectWhatsAppWeb(accountId).catch(() => {});
  }

  await execute('DELETE FROM whatsapp_accounts WHERE id = $1 AND workspace_id = $2', [accountId, wsId]);
  if (existing.is_default) {
    const next = await queryOne('SELECT id FROM whatsapp_accounts WHERE workspace_id = $1 ORDER BY created_at ASC LIMIT 1', [wsId]);
    if (next) await execute('UPDATE whatsapp_accounts SET is_default = 1 WHERE id = $1', [next.id]);
  }
  await logActivity('whatsapp', 'account_deleted', 'info', `Disconnected WhatsApp account ${existing.account_name}`, wsId);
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
