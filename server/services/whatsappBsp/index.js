/**
 * WhatsApp through a partner service (BSP), next to the direct Meta Cloud API path.
 *
 * Accounts live in whatsapp_accounts with connection_type = 'bsp_<provider>':
 *   access_token_enc          encrypted JSON of the partner's secret fields
 *   app_secret_enc            optional webhook signing secret
 *   verify_token              random token that forms part of the webhook address
 *   messaging_settings_json   .bsp holds the non-secret fields
 */
const crypto = require('node:crypto');
const path = require('node:path');
const { queryOne, parseJsonField, getSetting } = require('../../db');
const { decryptSecret } = require('../cryptoVault');
const { createSignedAssetUrl, resolveWorkspaceMediaFile } = require('../pathSecurity');
const mediaStorage = require('../mediaStorage');
const { BspError, digits, httpsUrlOrNull } = require('./common');

const PROVIDERS = {};
for (const adapter of [require('./aisensy'), require('./interakt'), require('./wati'), require('./gupshup')]) {
  PROVIDERS[adapter.id] = adapter;
}

const CONNECTION_PREFIX = 'bsp_';
// Partners fetch media soon after a send; a day leaves room for their own retries.
const MEDIA_LINK_TTL_SECONDS = 24 * 60 * 60;

function providerIdOf(connectionType) {
  const value = String(connectionType || '');
  const id = value.startsWith(CONNECTION_PREFIX) ? value.slice(CONNECTION_PREFIX.length) : '';
  return Object.hasOwn(PROVIDERS, id) ? id : null;
}

const isBspAccount = (account) => Boolean(providerIdOf(account?.connection_type));

function getAdapter(providerId) {
  const id = String(providerId || '').trim().toLowerCase();
  if (!Object.hasOwn(PROVIDERS, id)) throw new BspError(`Choose one of these partners: ${Object.values(PROVIDERS).map((p) => p.label).join(', ')}.`);
  return PROVIDERS[id];
}

function describeProviders() {
  return Object.values(PROVIDERS).map(({ id, label, docsUrl, webhookHint, signatureHeader, fields }) => ({
    id, label, docsUrl, webhookHint, supportsWebhookSecret: Boolean(signatureHeader), fields
  }));
}

/** Public (non-secret) view of the partner settings of an account row. */
function describeAccountRow(row) {
  const providerId = providerIdOf(row?.connection_type);
  if (!providerId) return null;
  const { config = {}, savedSecrets = [] } = parseJsonField(row.messaging_settings_json, {}).bsp || {};
  return {
    provider: providerId,
    label: PROVIDERS[providerId].label,
    config,
    savedSecrets,
    hasWebhookSecret: Boolean(row.app_secret_enc),
    webhookHint: PROVIDERS[providerId].webhookHint
  };
}

function readSecrets(row) {
  try {
    return JSON.parse(decryptSecret(row?.access_token_enc) || '{}') || {};
  } catch {
    return {};
  }
}

function contextFor(account) {
  const adapter = PROVIDERS[providerIdOf(account.connection_type)];
  const ctx = { config: account.bsp?.config || {}, secrets: account.bspSecrets || {} };
  const problem = adapter.validate(ctx);
  if (problem) throw new BspError(problem);
  return { adapter, ctx };
}

async function getPublicBaseUrl(workspaceId) {
  const raw = String(process.env.BACKEND_PUBLIC_URL || (await getSetting('BACKEND_PUBLIC_URL', workspaceId)) || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\//i.test(raw) || /\/\/(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(raw)) return null;
  return raw;
}

/** A link the partner can download the file from, or a local file for partners that take uploads. */
async function resolveMedia({ adapter, mediaUrl, mime, filename, kind, workspaceId, localPath }) {
  const media = { kind, mime, filename: filename || (localPath ? path.basename(localPath) : null) };
  if (localPath && adapter.acceptsFileUpload) return { ...media, localPath };

  const resolved = await resolveWorkspaceMediaFile({ mediaUrl, workspaceId });
  if (resolved?.isRemoteUrl) {
    const url = httpsUrlOrNull(mediaUrl);
    if (!url) throw new BspError('Partner services only accept files from https links.');
    return { ...media, url };
  }
  const asset = resolved?.asset;
  if (!asset) throw new BspError('The attached file could not be found.');
  media.filename = media.filename || asset.original_name || null;
  if (asset.storage_driver === 's3') {
    const stored = await mediaStorage.resolveMediaStreamOrUrl(asset);
    return { ...media, url: stored.signedUrl };
  }
  const base = await getPublicBaseUrl(workspaceId);
  if (!base) {
    throw new BspError(`${adapter.label} downloads files from a link, so sending files needs a public https address for this app (BACKEND_PUBLIC_URL).`);
  }
  return { ...media, url: `${base}${createSignedAssetUrl(asset.id, workspaceId, MEDIA_LINK_TTL_SECONDS)}` };
}

async function resolveTemplate(account, template, workspaceId) {
  const record = await queryOne(
    `SELECT meta_template_id, language, header_type, variables_json FROM whatsapp_templates
     WHERE workspace_id = $1 AND account_id = $2 AND name = $3
     ORDER BY CASE WHEN language = $4 THEN 0 ELSE 1 END, updated_at DESC LIMIT 1`,
    [workspaceId, account.id, template.name, template.language || '']
  );
  const body = (Array.isArray(template.components) ? template.components : []).find((c) => String(c.type).toLowerCase() === 'body');
  return {
    name: template.name,
    id: record?.meta_template_id || null,
    language: record?.language || template.language || 'en',
    headerType: String(record?.header_type || 'NONE').toLowerCase(),
    variableNames: parseJsonField(record?.variables_json, []),
    params: (body?.parameters || []).map((p) => String(p.text ?? ''))
  };
}

/** Sends one message through the account's partner. Returns { externalMessageId }. */
async function sendViaBsp(account, { to, messageType, text, mediaUrl, mediaMime, mediaFilename, localFilePath, cloudInteractive, template, recipientName, workspaceId }) {
  const { adapter, ctx } = contextFor(account);
  const msg = { to: digits(to), kind: 'text', text, recipientName };
  if (messageType === 'template' && template?.name) {
    msg.kind = 'template';
    msg.template = await resolveTemplate(account, template, workspaceId);
  } else if (messageType === 'interactive' && cloudInteractive) {
    msg.kind = 'interactive';
    msg.interactive = cloudInteractive;
  } else if (['image', 'video', 'document', 'audio'].includes(messageType) && mediaUrl) {
    msg.kind = messageType;
  }
  if (mediaUrl && msg.kind !== 'text' && msg.kind !== 'interactive') {
    const kind = msg.kind === 'template' ? (['image', 'video', 'document'].includes(msg.template.headerType) ? msg.template.headerType : 'image') : msg.kind;
    msg.media = await resolveMedia({ adapter, mediaUrl, mime: mediaMime, filename: mediaFilename, kind, workspaceId, localPath: localFilePath });
  }
  if (msg.kind === 'text' && !String(text || '').trim()) throw new BspError('The message is empty.');
  const { id } = await adapter.send(ctx, msg);
  return { externalMessageId: id };
}

async function testBspConnection(account) {
  const { adapter, ctx } = contextFor(account);
  return adapter.test(ctx);
}

async function listBspTemplates(account) {
  const { adapter, ctx } = contextFor(account);
  return adapter.listTemplates(ctx);
}

function sameText(a, b) {
  const x = crypto.createHash('sha256').update(String(a || '')).digest();
  const y = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(x, y);
}

/**
 * The random token in the webhook address authenticates every call. When a signing secret
 * is saved for a partner that signs its calls, the signature is required as well.
 */
function verifyBspWebhook(account, token, { rawBody, headers = {} }) {
  const expected = account?.bspWebhookToken;
  if (!expected || !token || !sameText(token, expected)) return { valid: false, reason: 'Unknown webhook address.' };
  const { signatureHeader } = PROVIDERS[providerIdOf(account.connection_type)];
  if (!signatureHeader || !account.bspWebhookSecret) return { valid: true };
  const given = String(headers[signatureHeader] || '').trim().replace(/^sha256=/i, '').toLowerCase();
  const digest = crypto.createHmac('sha256', account.bspWebhookSecret).update(rawBody || Buffer.alloc(0)).digest('hex');
  return given && sameText(given, digest) ? { valid: true } : { valid: false, reason: 'Webhook signature does not match.' };
}

function parseBspWebhook(account, body) {
  const { messages, statuses } = PROVIDERS[providerIdOf(account.connection_type)].parseWebhook(body, { config: account.bsp?.config || {} });
  return {
    messages: messages.filter((m) => m.from),
    statuses: statuses.filter((s) => ['sent', 'delivered', 'read', 'failed'].includes(s.status))
  };
}

module.exports = {
  BspError,
  CONNECTION_PREFIX,
  isBspAccount,
  providerIdOf,
  getAdapter,
  describeProviders,
  describeAccountRow,
  readSecrets,
  getPublicBaseUrl,
  sendViaBsp,
  testBspConnection,
  listBspTemplates,
  verifyBspWebhook,
  parseBspWebhook
};
