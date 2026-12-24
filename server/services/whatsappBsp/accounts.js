/** Saving, checking and wiring up partner (BSP) WhatsApp accounts. */
const crypto = require('node:crypto');
const { queryOne, execute, parseJsonField, logActivity } = require('../../db');
const { getCurrentWorkspaceId } = require('../requestContext');
const { encryptSecret, isMaskedPlaceholder } = require('../cryptoVault');
const { buildDefaultAiConfig, buildDefaultWelcomeConfig, buildDefaultMessagingSettings, buildDefaultEcommerceConfig } = require('../whatsappSchema');
const { getWhatsAppAccount, formatPhoneNumber } = require('../whatsappAccounts');
const { BspError, CONNECTION_PREFIX, getAdapter, providerIdOf, describeAccountRow, readSecrets, getPublicBaseUrl, testBspConnection, listBspTemplates } = require('./index');

const newWebhookToken = () => crypto.randomBytes(24).toString('hex');
const typed = (value) => (typeof value === 'string' && value.trim() && !isMaskedPlaceholder(value) ? value.trim() : null);

async function requireBspRow(accountId, workspaceId) {
  const row = await queryOne('SELECT * FROM whatsapp_accounts WHERE id = $1 AND workspace_id = $2', [String(accountId || ''), workspaceId]);
  if (!row) throw new BspError('WhatsApp account not found.');
  if (!providerIdOf(row.connection_type)) throw new BspError('This account is connected to Meta directly, not through a partner.');
  return row;
}

/** Creates or updates a partner account. Empty secret fields keep the saved value. */
async function saveBspAccount(payload = {}, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const existing = payload.id ? await requireBspRow(payload.id, wsId) : null;
  const adapter = getAdapter(existing ? providerIdOf(existing.connection_type) : payload.provider);
  if (existing && payload.provider && payload.provider !== adapter.id) {
    throw new BspError('An account cannot change partner. Add a new account for the other partner instead.');
  }

  const input = payload.credentials || {};
  const secrets = existing ? readSecrets(existing) : {};
  let config = { ...(existing ? describeAccountRow(existing).config : {}) };
  let secretsChanged = !existing;
  for (const field of adapter.fields) {
    if (field.secret) {
      const value = typed(input[field.key]);
      if (value && value !== secrets[field.key]) {
        secrets[field.key] = value;
        secretsChanged = true;
      }
    } else if (input[field.key] !== undefined) {
      const value = String(input[field.key] || '').trim().slice(0, 300);
      if (value !== (config[field.key] || '')) secretsChanged = true;
      config[field.key] = value;
    }
  }
  if (adapter.normalizeConfig) config = adapter.normalizeConfig(config);
  const problem = adapter.validate({ config, secrets });
  if (problem) throw new BspError(problem);

  const accountId = existing?.id || `wa_${adapter.id}_${crypto.randomBytes(6).toString('hex')}`;
  const count = (await queryOne('SELECT COUNT(*)::int AS c FROM whatsapp_accounts WHERE workspace_id = $1', [wsId]))?.c || 0;
  const isDefault = payload.is_default || count === 0 ? 1 : existing?.is_default || 0;
  const savedSecrets = adapter.fields.filter((f) => f.secret && secrets[f.key]).map((f) => f.key);
  const merge = (defaults, column, updates) => JSON.stringify({ ...defaults, ...parseJsonField(existing?.[column], {}), ...(updates || {}) });
  const webhookSecret = typed(payload.webhook_secret);

  if (isDefault) await execute('UPDATE whatsapp_accounts SET is_default = 0 WHERE workspace_id = $1', [wsId]);
  await execute(
    `INSERT INTO whatsapp_accounts (
       id, workspace_id, account_name, business_name, phone_number, connection_type, phone_number_id, waba_id,
       access_token_enc, app_secret_enc, verify_token, status, token_status, is_default,
       ai_config_json, welcome_config_json, messaging_settings_json, ecommerce_config_json
     ) VALUES ($1,$2,$3,$4,$5,$6,'','',$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15::jsonb,$16::jsonb)
     ON CONFLICT (id) DO UPDATE SET
       account_name = EXCLUDED.account_name,
       business_name = EXCLUDED.business_name,
       phone_number = EXCLUDED.phone_number,
       access_token_enc = EXCLUDED.access_token_enc,
       app_secret_enc = EXCLUDED.app_secret_enc,
       status = EXCLUDED.status,
       token_status = EXCLUDED.token_status,
       is_default = EXCLUDED.is_default,
       ai_config_json = EXCLUDED.ai_config_json,
       welcome_config_json = EXCLUDED.welcome_config_json,
       messaging_settings_json = EXCLUDED.messaging_settings_json,
       updated_at = NOW()`,
    [
      accountId,
      wsId,
      String(payload.account_name || '').trim() || existing?.account_name || `WhatsApp via ${adapter.label}`,
      String(payload.business_name || '').trim() || existing?.business_name || '',
      formatPhoneNumber(payload.phone_number || config.sourceNumber) || existing?.phone_number || '',
      `${CONNECTION_PREFIX}${adapter.id}`,
      encryptSecret(JSON.stringify(secrets)),
      webhookSecret ? encryptSecret(webhookSecret) : payload.clear_webhook_secret ? null : existing?.app_secret_enc || null,
      existing?.verify_token || newWebhookToken(),
      secretsChanged ? 'configured' : existing.status,
      secretsChanged ? 'unverified' : existing.token_status,
      isDefault,
      merge(buildDefaultAiConfig(), 'ai_config_json', payload.aiConfig),
      merge(buildDefaultWelcomeConfig(), 'welcome_config_json', payload.welcomeConfig),
      JSON.stringify({ ...buildDefaultMessagingSettings(), ...parseJsonField(existing?.messaging_settings_json, {}), bsp: { config, savedSecrets } }),
      JSON.stringify(buildDefaultEcommerceConfig())
    ]
  );
  await logActivity('whatsapp', 'account_saved', 'success', `Saved WhatsApp account through ${adapter.label}`, wsId);
  return getWhatsAppAccount(accountId, { workspaceId: wsId });
}

async function testBspAccount(accountId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const row = await requireBspRow(accountId, wsId);
  const account = await getWhatsAppAccount(row.id, { includeSecrets: true, workspaceId: wsId });
  let result;
  try {
    result = await testBspConnection(account);
  } catch (err) {
    await execute(
      `UPDATE whatsapp_accounts SET status = $1, token_status = $2, last_error = $3, last_tested_at = NOW(),
         connection_health_json = $4::jsonb, updated_at = NOW() WHERE id = $5 AND workspace_id = $6`,
      [err.auth ? 'needs_reauth' : 'error', err.auth ? 'invalid' : 'error', err.message, JSON.stringify({ ok: false, errorCode: err.status || err.code || null, checkedAt: new Date().toISOString() }), row.id, wsId]
    );
    throw err;
  }
  const health = { ok: true, verified: result.checked, qualityRating: result.quality || null, checkedAt: new Date().toISOString() };
  await execute(
    `UPDATE whatsapp_accounts SET status = $1, token_status = $2, last_error = NULL, last_tested_at = NOW(),
       last_connected_at = CASE WHEN $3 THEN NOW() ELSE last_connected_at END,
       phone_number = COALESCE(NULLIF($4, ''), phone_number),
       business_name = COALESCE(NULLIF(business_name, ''), $5),
       connection_health_json = $6::jsonb, updated_at = NOW()
     WHERE id = $7 AND workspace_id = $8`,
    [result.checked ? 'active' : 'configured', result.checked ? 'valid' : 'unverified', result.checked, result.phone || '', result.displayName || '', JSON.stringify(health), row.id, wsId]
  );
  return {
    success: true,
    account: await getWhatsAppAccount(row.id, { workspaceId: wsId }),
    message: result.message,
    details: { verified_name: result.displayName || account.account_name, display_phone_number: result.phone || account.phone_number, checked: result.checked, health }
  };
}

/** The address to paste into the partner's webhook settings. Admin only: it contains the token. */
async function getBspWebhookAddress(accountId, { regenerate = false } = {}, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const row = await requireBspRow(accountId, wsId);
  let token = row.verify_token;
  if (regenerate || !token) {
    token = newWebhookToken();
    await execute("UPDATE whatsapp_accounts SET verify_token = $1, webhook_status = 'unverified', updated_at = NOW() WHERE id = $2 AND workspace_id = $3", [token, row.id, wsId]);
  }
  const path = `/api/whatsapp/webhook/bsp/${encodeURIComponent(row.id)}/${token}`;
  const base = await getPublicBaseUrl(wsId);
  return {
    path,
    url: base ? `${base}${path}` : null,
    publicAddressReady: Boolean(base),
    hint: getAdapter(providerIdOf(row.connection_type)).webhookHint
  };
}

async function describeBspWebhookStatus(accountId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const row = await requireBspRow(accountId, wsId);
  const { label } = getAdapter(providerIdOf(row.connection_type));
  return {
    success: true,
    webhook_status: row.webhook_status || 'unverified',
    webhook_subscribed: row.webhook_status === 'verified',
    message: row.last_webhook_at
      ? `${label} last called this app at ${new Date(row.last_webhook_at).toISOString()}.`
      : `${label} has not called this app yet. Paste the webhook address in ${label} and send a WhatsApp message to your number.`,
    account: await getWhatsAppAccount(row.id, { workspaceId: wsId })
  };
}

async function syncBspTemplates(account, workspaceId, { extractVariables }) {
  const templates = (await listBspTemplates(account)).filter((t) => t.name);
  for (const t of templates) {
    const buttons = Array.isArray(t.buttons) ? t.buttons : [];
    await execute(
      `INSERT INTO whatsapp_templates (
         workspace_id, account_id, meta_template_id, name, category, language, status,
         header_type, header_text, body_text, footer_text, buttons_json, variables_json, components_json, rejection_reason, synced_from_meta
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,'[]'::jsonb,$14,1)
       ON CONFLICT (workspace_id, account_id, name, language) DO UPDATE SET
         meta_template_id = EXCLUDED.meta_template_id, category = EXCLUDED.category, status = EXCLUDED.status,
         header_type = EXCLUDED.header_type, header_text = EXCLUDED.header_text, body_text = EXCLUDED.body_text,
         footer_text = EXCLUDED.footer_text, buttons_json = EXCLUDED.buttons_json, variables_json = EXCLUDED.variables_json,
         rejection_reason = EXCLUDED.rejection_reason, synced_from_meta = 1, updated_at = NOW()`,
      [
        workspaceId, account.id, t.id ? String(t.id) : null, t.name,
        String(t.category || 'UTILITY').toUpperCase(), t.language || 'en', String(t.status || 'PENDING').toUpperCase(),
        t.headerType || 'NONE', t.header || '', t.body || '', t.footer || '',
        JSON.stringify(buttons), JSON.stringify(t.variables || extractVariables(t.body || '')), t.rejectionReason || null
      ]
    );
  }
  return { syncedCount: templates.length };
}

module.exports = { saveBspAccount, testBspAccount, getBspWebhookAddress, describeBspWebhookStatus, syncBspTemplates };
