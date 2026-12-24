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
const { isBspAccount, describeAccountRow, readSecrets } = require('./whatsappBsp');

const GRAPH_BASE = 'https://graph.facebook.com/v20.0';
const REQUIRED_WHATSAPP_PERMISSIONS = [
  'whatsapp_business_messaging',
  'whatsapp_business_management',
  'business_management'
];

function formatPhoneNumber(rawPhone) {
  if (!rawPhone) return '';
  return String(rawPhone).replace(/[^0-9]/g, '');
}

/** Decrypted secrets of a row. Partner (BSP) secrets are kept apart so they never reach a Meta call. */
function decryptAccountSecrets(row) {
  if (isBspAccount(row)) {
    return {
      accessToken: '',
      appSecret: '',
      bspSecrets: readSecrets(row),
      bspWebhookSecret: decryptSecret(row.app_secret_enc),
      bspWebhookToken: row.verify_token
    };
  }
  return { accessToken: decryptSecret(row.access_token_enc), appSecret: decryptSecret(row.app_secret_enc) };
}

function sanitizeAccount(row) {
  if (!row) return null;
  const bsp = describeAccountRow(row);
  const aiConfig = { ...buildDefaultAiConfig(), ...parseJsonField(row.ai_config_json, {}) };
  const welcomeConfig = { ...buildDefaultWelcomeConfig(), ...parseJsonField(row.welcome_config_json, {}) };
  const { bsp: _bspSettings, ...storedMessaging } = parseJsonField(row.messaging_settings_json, {});
  const messagingSettings = { ...buildDefaultMessagingSettings(), ...storedMessaging };
  const ecommerceConfig = { ...buildDefaultEcommerceConfig(), ...parseJsonField(row.ecommerce_config_json, {}) };
  const businessProfile = parseJsonField(row.business_profile_json, {});
  const permissions = parseJsonField(row.permissions_json, []);
  const connectionHealth = parseJsonField(row.connection_health_json, {});

  return {
    id: row.id,
    workspace_id: row.workspace_id,
    account_name: row.account_name,
    business_name: row.business_name || '',
    phone_number: row.phone_number || '',
    connection_type: bsp ? row.connection_type : 'cloud_api',
    ...(bsp ? { bsp } : {}),
    meta_app_id: row.meta_app_id || '',
    embedded_signup_config_id: row.embedded_signup_config_id || '',
    phone_number_id: row.phone_number_id || '',
    waba_id: row.waba_id || '',
    // A partner account's token is part of its webhook address, so it is only given out on request.
    verify_token: bsp ? '' : row.verify_token || 'social_manager_wa_token',
    hasAccessToken: Boolean(row.access_token_enc),
    hasAppSecret: Boolean(row.app_secret_enc),
    maskedAccessToken: row.access_token_enc ? '••••••••••••••••' : '',
    maskedAppSecret: row.app_secret_enc ? '••••••••••••••••' : '',
    token_status: row.token_status || (row.access_token_enc ? 'unverified' : 'missing'),
    permissions: Array.isArray(permissions) ? permissions : [],
    required_permissions: REQUIRED_WHATSAPP_PERMISSIONS,
    webhook_subscribed: Boolean(row.webhook_subscribed),
    connection_health: connectionHealth,
    profile_picture_url: row.profile_picture_url || null,
    businessProfile,
    status: row.status || 'disconnected',
    last_error: row.last_error || null,
    last_tested_at: row.last_tested_at || null,
    last_connected_at: row.last_connected_at || null,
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
  return { ...sanitizeAccount(row), ...decryptAccountSecrets(row) };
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
  return { ...sanitizeAccount(row), ...decryptAccountSecrets(row) };
}

async function saveWhatsAppAccount(payload = {}, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId || payload.workspace_id);
  const {
    id,
    account_name,
    business_name = '',
    phone_number = '',
    connection_type = 'cloud_api',
    meta_app_id = '',
    embedded_signup_config_id = '',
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

  if (connection_type && connection_type !== 'cloud_api') {
    throw new Error('Unofficial WhatsApp Web QR connections are disabled. Configure Official Meta Business Cloud API instead.');
  }

  const cleanPhoneId = String(phone_number_id || '').trim();
  const cleanWabaId = String(waba_id || '').trim();
  const cleanAppId = String(meta_app_id || '').trim();
  const cleanEmbeddedConfigId = String(embedded_signup_config_id || '').trim();
  const cleanPhone = formatPhoneNumber(phone_number);

  let accountId = id ? String(id).trim() : '';
  const existing = accountId
    ? await queryOne('SELECT * FROM whatsapp_accounts WHERE id = $1', [accountId])
    : null;
  if (existing && existing.workspace_id !== wsId) {
    throw new Error('Account belongs to another workspace.');
  }
  if (isBspAccount(existing)) {
    throw new Error('This account is connected through a partner service. Edit it in the partner settings.');
  }

  const effectivePhoneId = cleanPhoneId || existing?.phone_number_id || '';
  if (!effectivePhoneId && !payload.allowEmptyPhoneId) {
    throw new Error('Meta Cloud API requires a Phone Number ID.');
  }

  if (!accountId && effectivePhoneId) {
    accountId = `wa_cloud_${crypto.createHash('md5').update(`${wsId}:${effectivePhoneId}`).digest('hex').slice(0, 12)}`;
  } else if (!accountId) {
    accountId = `wa_cloud_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  }

  const existingById = existing || (await queryOne('SELECT * FROM whatsapp_accounts WHERE id = $1', [accountId]));
  if (existingById && existingById.workspace_id !== wsId) {
    throw new Error('Account belongs to another workspace.');
  }

  const existingCount = (await queryOne('SELECT COUNT(*)::int as c FROM whatsapp_accounts WHERE workspace_id = $1', [wsId]))?.c || 0;
  const finalIsDefault = is_default || existingCount === 0 ? 1 : existingById ? existingById.is_default : 0;

  if (finalIsDefault) {
    await execute('UPDATE whatsapp_accounts SET is_default = 0 WHERE workspace_id = $1', [wsId]);
  }

  let nextAccessEnc = existingById ? existingById.access_token_enc : null;
  let nextTokenStatus = existingById?.token_status || 'missing';
  if (access_token !== undefined && String(access_token).trim() && !String(access_token).includes('••••')) {
    nextAccessEnc = encryptSecret(String(access_token).trim());
    nextTokenStatus = 'unverified';
  } else if (nextAccessEnc && nextTokenStatus === 'missing') {
    nextTokenStatus = 'unverified';
  }

  let nextSecretEnc = existingById ? existingById.app_secret_enc : null;
  if (app_secret !== undefined && String(app_secret).trim() && !String(app_secret).includes('••••')) {
    nextSecretEnc = encryptSecret(String(app_secret).trim());
  }

  const mergedAi = JSON.stringify({
    ...buildDefaultAiConfig(),
    ...(existingById ? parseJsonField(existingById.ai_config_json, {}) : {}),
    ...(aiConfig || {})
  });
  const mergedWelcome = JSON.stringify({
    ...buildDefaultWelcomeConfig(),
    ...(existingById ? parseJsonField(existingById.welcome_config_json, {}) : {}),
    ...(welcomeConfig || {})
  });
  const mergedMessaging = JSON.stringify({
    ...buildDefaultMessagingSettings(),
    ...(existingById ? parseJsonField(existingById.messaging_settings_json, {}) : {}),
    ...(messagingSettings || {})
  });
  const mergedEcommerce = JSON.stringify({
    ...buildDefaultEcommerceConfig(),
    ...(existingById ? parseJsonField(existingById.ecommerce_config_json, {}) : {}),
    ...(ecommerceConfig || {})
  });

  const hasValidShape = Boolean(nextAccessEnc && effectivePhoneId);
  const initialStatus = existingById
    ? (existingById.status === 'active' && hasValidShape ? 'active' : hasValidShape ? 'configured' : 'disconnected')
    : (hasValidShape ? 'configured' : 'disconnected');

  await execute(
    `INSERT INTO whatsapp_accounts (
       id, workspace_id, account_name, business_name, phone_number, connection_type,
       meta_app_id, embedded_signup_config_id, phone_number_id, waba_id, app_secret_enc, access_token_enc, verify_token,
       status, token_status, is_default, ai_config_json, welcome_config_json, messaging_settings_json, ecommerce_config_json
     ) VALUES ($1,$2,$3,$4,$5,'cloud_api',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17::jsonb,$18::jsonb,$19::jsonb)
     ON CONFLICT (id) DO UPDATE SET
       account_name = EXCLUDED.account_name,
       business_name = COALESCE(NULLIF(EXCLUDED.business_name, ''), whatsapp_accounts.business_name),
       phone_number = COALESCE(NULLIF(EXCLUDED.phone_number, ''), whatsapp_accounts.phone_number),
       connection_type = 'cloud_api',
       meta_app_id = COALESCE(NULLIF(EXCLUDED.meta_app_id, ''), whatsapp_accounts.meta_app_id),
       embedded_signup_config_id = COALESCE(NULLIF(EXCLUDED.embedded_signup_config_id, ''), whatsapp_accounts.embedded_signup_config_id),
       phone_number_id = EXCLUDED.phone_number_id,
       waba_id = COALESCE(NULLIF(EXCLUDED.waba_id, ''), whatsapp_accounts.waba_id),
       app_secret_enc = EXCLUDED.app_secret_enc,
       access_token_enc = EXCLUDED.access_token_enc,
       verify_token = EXCLUDED.verify_token,
       status = EXCLUDED.status,
       token_status = EXCLUDED.token_status,
       is_default = EXCLUDED.is_default,
       ai_config_json = EXCLUDED.ai_config_json,
       welcome_config_json = EXCLUDED.welcome_config_json,
       messaging_settings_json = EXCLUDED.messaging_settings_json,
       ecommerce_config_json = EXCLUDED.ecommerce_config_json,
       updated_at = NOW()`,
    [
      accountId,
      wsId,
      (String(account_name || '').trim() || existingById?.account_name || String(business_name || '').trim() || `WhatsApp ${cleanPhone || existingById?.phone_number || effectivePhoneId || 'Business'}`).trim(),
      String(business_name || '').trim(),
      cleanPhone,
      cleanAppId,
      cleanEmbeddedConfigId,
      effectivePhoneId,
      cleanWabaId,
      nextSecretEnc,
      nextAccessEnc,
      String(verify_token || existingById?.verify_token || 'social_manager_wa_token').trim(),
      initialStatus,
      nextTokenStatus,
      finalIsDefault,
      mergedAi,
      mergedWelcome,
      mergedMessaging,
      mergedEcommerce
    ]
  );

  await logActivity('whatsapp', 'account_saved', 'success', `Saved WhatsApp Cloud API account ${account_name || accountId}`, wsId);
  return await getWhatsAppAccount(accountId, { workspaceId: wsId });
}

async function updateAccountConfigs(accountId, updates = {}, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const existing = await queryOne('SELECT * FROM whatsapp_accounts WHERE id = $1 AND workspace_id = $2', [accountId, wsId]);
  if (!existing) throw new Error('WhatsApp account not found.');

  const isBsp = isBspAccount(existing);
  if (updates.connection_type && updates.connection_type !== (isBsp ? existing.connection_type : 'cloud_api')) {
    throw new Error('Unofficial WhatsApp Web QR connections are disabled. Use Official Meta Business Cloud API.');
  }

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
  const existingMessaging = parseJsonField(existing.messaging_settings_json, {});
  const { bsp: _ignoredBsp, ...messagingUpdates } = updates.messagingSettings || {};
  const nextMsg = JSON.stringify({
    ...buildDefaultMessagingSettings(),
    ...existingMessaging,
    ...messagingUpdates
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
         meta_app_id = COALESCE($6, meta_app_id),
         embedded_signup_config_id = COALESCE($7, embedded_signup_config_id),
         verify_token = COALESCE($8, verify_token),
         is_default = COALESCE($9, is_default),
         connection_type = $16,
         ai_config_json = $10::jsonb,
         welcome_config_json = $11::jsonb,
         messaging_settings_json = $12::jsonb,
         ecommerce_config_json = $13::jsonb,
         updated_at = NOW()
     WHERE id = $14 AND workspace_id = $15`,
    [
      updates.account_name !== undefined ? String(updates.account_name).trim() : null,
      updates.business_name !== undefined ? String(updates.business_name).trim() : null,
      updates.phone_number !== undefined ? formatPhoneNumber(updates.phone_number) : null,
      updates.phone_number_id !== undefined && !isBsp ? String(updates.phone_number_id).trim() : null,
      updates.waba_id !== undefined ? String(updates.waba_id).trim() : null,
      updates.meta_app_id !== undefined ? String(updates.meta_app_id).trim() : null,
      updates.embedded_signup_config_id !== undefined ? String(updates.embedded_signup_config_id).trim() : null,
      updates.verify_token !== undefined && !isBsp ? String(updates.verify_token).trim() : null,
      updates.is_default !== undefined ? (updates.is_default ? 1 : 0) : null,
      nextAi,
      nextWelcome,
      nextMsg,
      nextEcom,
      accountId,
      wsId,
      isBsp ? existing.connection_type : 'cloud_api'
    ]
  );

  return await getWhatsAppAccount(accountId, { workspaceId: wsId });
}

async function testWhatsAppAccount(accountId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const acct = await getWhatsAppAccount(accountId, { includeSecrets: true, workspaceId: wsId });
  if (!acct) throw new Error('WhatsApp account not found.');
  if (isBspAccount(acct)) return require('./whatsappBsp/accounts').testBspAccount(acct.id, wsId);

  if (!acct.phone_number_id || !acct.accessToken) {
    const errMsg = 'Phone Number ID and Permanent Access Token are required.';
    await execute(
      `UPDATE whatsapp_accounts
       SET status = 'error',
           token_status = CASE WHEN access_token_enc IS NULL OR access_token_enc = '' THEN 'missing' ELSE token_status END,
           last_error = $1,
           last_tested_at = NOW(),
           updated_at = NOW()
       WHERE id = $2 AND workspace_id = $3`,
      [errMsg, acct.id, wsId]
    );
    throw new Error(errMsg);
  }

  const res = await fetch(
    `${GRAPH_BASE}/${encodeURIComponent(acct.phone_number_id)}?fields=id,display_phone_number,verified_name,quality_rating,code_verification_status,name_status`,
    { headers: { Authorization: `Bearer ${acct.accessToken}` } }
  );
  const data = await res.json().catch(() => ({}));

  if (!res.ok || data.error) {
    const errMsg = data.error?.message || `Meta Graph API returned HTTP ${res.status}`;
    const isExpired = data.error?.code === 190 && /expired/i.test(errMsg);
    const isAuth = res.status === 401 || data.error?.code === 190 || /token|oauth|session|permission/i.test(errMsg);
    const nextTokenStatus = isExpired ? 'expired' : isAuth ? 'invalid' : 'error';
    await execute(
      `UPDATE whatsapp_accounts
       SET status = $1,
           token_status = $2,
           last_error = $3,
           last_tested_at = NOW(),
           connection_health_json = $4::jsonb,
           updated_at = NOW()
       WHERE id = $5 AND workspace_id = $6`,
      [
        isAuth ? 'needs_reauth' : 'error',
        nextTokenStatus,
        errMsg,
        JSON.stringify({ ok: false, errorCode: data.error?.code || res.status, checkedAt: new Date().toISOString() }),
        acct.id,
        wsId
      ]
    );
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

  let wabaDetails = null;
  let webhookSubscribed = Boolean(acct.webhook_subscribed);
  if (acct.waba_id) {
    try {
      const wabaRes = await fetch(
        `${GRAPH_BASE}/${encodeURIComponent(acct.waba_id)}?fields=id,name,currency,timezone_id,message_template_namespace`,
        { headers: { Authorization: `Bearer ${acct.accessToken}` } }
      );
      const wabaJson = await wabaRes.json().catch(() => ({}));
      if (wabaRes.ok && !wabaJson.error) wabaDetails = wabaJson;
    } catch {}

    try {
      const subRes = await fetch(
        `${GRAPH_BASE}/${encodeURIComponent(acct.waba_id)}/subscribed_apps`,
        { headers: { Authorization: `Bearer ${acct.accessToken}` } }
      );
      const subJson = await subRes.json().catch(() => ({}));
      if (subRes.ok && Array.isArray(subJson.data)) {
        webhookSubscribed = subJson.data.length > 0;
      }
    } catch {}
  }

  let permissions = [...REQUIRED_WHATSAPP_PERMISSIONS];
  let tokenExpiresAt = null;
  if (acct.meta_app_id && acct.appSecret) {
    try {
      const appAccessToken = `${acct.meta_app_id}|${acct.appSecret}`;
      const dbgRes = await fetch(
        `${GRAPH_BASE}/debug_token?input_token=${encodeURIComponent(acct.accessToken)}&access_token=${encodeURIComponent(appAccessToken)}`
      );
      const dbgJson = await dbgRes.json().catch(() => ({}));
      const dbgData = dbgJson?.data;
      if (dbgRes.ok && dbgData) {
        if (Array.isArray(dbgData.scopes) && dbgData.scopes.length > 0) {
          permissions = dbgData.scopes;
        }
        if (dbgData.expires_at) {
          tokenExpiresAt = dbgData.expires_at;
        }
      }
    } catch {}
  }

  const cleanPhone = formatPhoneNumber(data.display_phone_number || acct.phone_number);
  const healthPayload = {
    ok: true,
    checkedAt: new Date().toISOString(),
    qualityRating: data.quality_rating || null,
    codeVerificationStatus: data.code_verification_status || null,
    nameStatus: data.name_status || null,
    wabaName: wabaDetails?.name || null,
    webhookSubscribed,
    tokenExpiresAt
  };

  await execute(
    `UPDATE whatsapp_accounts
     SET phone_number = COALESCE(NULLIF($1, ''), phone_number),
         business_name = COALESCE(NULLIF($2, ''), COALESCE(NULLIF($3, ''), business_name)),
         profile_picture_url = COALESCE($4, profile_picture_url),
         business_profile_json = $5::jsonb,
         status = 'active',
         token_status = 'valid',
         permissions_json = $6::jsonb,
         webhook_subscribed = $7,
         connection_health_json = $8::jsonb,
         last_error = NULL,
         last_tested_at = NOW(),
         last_connected_at = NOW(),
         updated_at = NOW()
     WHERE id = $9 AND workspace_id = $10`,
    [
      cleanPhone,
      data.verified_name || '',
      wabaDetails?.name || '',
      profileData.profile_picture_url || null,
      JSON.stringify({ ...profileData, quality_rating: data.quality_rating, verified_name: data.verified_name }),
      JSON.stringify(permissions),
      webhookSubscribed ? 1 : 0,
      JSON.stringify(healthPayload),
      acct.id,
      wsId
    ]
  );

  await logActivity('whatsapp', 'account_tested', 'success', `Verified WhatsApp Cloud API for ${data.display_phone_number || acct.phone_number_id}`, wsId);
  return {
    success: true,
    account: await getWhatsAppAccount(acct.id, { workspaceId: wsId }),
    details: { ...data, profile: profileData, waba: wabaDetails, health: healthPayload }
  };
}

async function reconnectWhatsAppAccount(accountId, credentials = {}, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const current = await getWhatsAppAccount(accountId, { workspaceId: wsId });
  if (isBspAccount(current)) return await testWhatsAppAccount(accountId, wsId);
  const saved = await saveWhatsAppAccount({ ...credentials, id: accountId }, wsId);
  if (credentials.verifyOnReconnect === false) {
    return { success: true, account: saved };
  }
  return await testWhatsAppAccount(saved.id, wsId);
}

async function verifyWhatsAppWebhookSubscription(accountId, { subscribeOnMeta = false } = {}, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const acct = await getWhatsAppAccount(accountId, { includeSecrets: true, workspaceId: wsId });
  if (!acct) throw new Error('WhatsApp account not found.');
  if (isBspAccount(acct)) return require('./whatsappBsp/accounts').describeBspWebhookStatus(acct.id, wsId);

  if (!acct.verify_token || !String(acct.verify_token).trim()) {
    await execute(
      "UPDATE whatsapp_accounts SET webhook_status = 'failed', last_error = $1, updated_at = NOW() WHERE id = $2 AND workspace_id = $3",
      ['Webhook Verify Token is missing.', acct.id, wsId]
    );
    throw new Error('Webhook Verify Token is required before verifying.');
  }

  let subscribed = Boolean(acct.webhook_subscribed);
  let metaCheckMessage = 'Verify token saved locally for GET /api/whatsapp/webhook challenge.';

  if (acct.waba_id && acct.accessToken) {
    if (subscribeOnMeta) {
      const subRes = await fetch(
        `${GRAPH_BASE}/${encodeURIComponent(acct.waba_id)}/subscribed_apps`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${acct.accessToken}` }
        }
      );
      const subJson = await subRes.json().catch(() => ({}));
      if (!subRes.ok || subJson.error) {
        const msg = subJson.error?.message || `Meta subscribed_apps failed (${subRes.status})`;
        await execute(
          "UPDATE whatsapp_accounts SET webhook_status = 'failed', last_error = $1, updated_at = NOW() WHERE id = $2 AND workspace_id = $3",
          [msg, acct.id, wsId]
        );
        throw new Error(msg);
      }
      subscribed = Boolean(subJson.success !== false);
      metaCheckMessage = 'App subscribed to WABA webhooks on Meta Graph API.';
    } else {
      const checkRes = await fetch(
        `${GRAPH_BASE}/${encodeURIComponent(acct.waba_id)}/subscribed_apps`,
        { headers: { Authorization: `Bearer ${acct.accessToken}` } }
      );
      const checkJson = await checkRes.json().catch(() => ({}));
      if (checkRes.ok && Array.isArray(checkJson.data)) {
        subscribed = checkJson.data.length > 0;
        metaCheckMessage = subscribed
          ? 'Meta WABA webhook app subscription confirmed.'
          : 'Webhook Verify Token is ready locally; subscribe your Meta App to this WABA in Meta Developer Portal.';
      }
    }
  }

  const nextWebhookStatus = subscribed ? 'verified' : 'ready';
  const nextHealth = {
    ...(acct.connection_health || {}),
    webhookVerifiedAt: new Date().toISOString(),
    webhookSubscribed: subscribed,
    verifyTokenConfigured: true,
    appSecretConfigured: Boolean(acct.hasAppSecret)
  };

  await execute(
    `UPDATE whatsapp_accounts
     SET webhook_status = $1,
         webhook_subscribed = $2,
         connection_health_json = $3::jsonb,
         last_error = NULL,
         updated_at = NOW()
     WHERE id = $4 AND workspace_id = $5`,
    [nextWebhookStatus, subscribed ? 1 : 0, JSON.stringify(nextHealth), acct.id, wsId]
  );

  await logActivity('whatsapp', 'webhook_verified', 'success', `Verified WhatsApp webhook setup for ${acct.account_name}`, wsId);
  return {
    success: true,
    webhook_status: nextWebhookStatus,
    webhook_subscribed: subscribed,
    message: metaCheckMessage,
    account: await getWhatsAppAccount(acct.id, { workspaceId: wsId })
  };
}

async function updateRemoteBusinessProfile(accountId, profile = {}, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const acct = await getWhatsAppAccount(accountId, { includeSecrets: true, workspaceId: wsId });
  if (!acct) throw new Error('WhatsApp account not found.');
  if (!acct.phone_number_id || !acct.accessToken) {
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
  REQUIRED_WHATSAPP_PERMISSIONS,
  formatPhoneNumber,
  sanitizeAccount,
  listWhatsAppAccounts,
  getWhatsAppAccount,
  resolveWhatsAppAccount,
  saveWhatsAppAccount,
  updateAccountConfigs,
  testWhatsAppAccount,
  reconnectWhatsAppAccount,
  verifyWhatsAppWebhookSubscription,
  updateRemoteBusinessProfile,
  verifyWebhookSignature,
  deleteWhatsAppAccount
};
