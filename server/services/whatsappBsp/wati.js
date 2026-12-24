/** WATI API v3. Buttons and list rows carry no ids, so taps are matched by title. */
const fs = require('node:fs');
const crypto = require('node:crypto');
const { BspError, requestJson, digits, extractReply, messageKind, mediaLabel, languageCode, httpsUrlOrNull, toIso, clip } = require('./common');

const LABEL = 'WATI';
const DEFAULT_HOST = 'https://live-mt-server.wati.io';

/** Only https addresses on wati.io are accepted, so the token cannot be sent elsewhere. */
function normalizeBaseUrl(value) {
  const raw = String(value || '').trim() || DEFAULT_HOST;
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.port || url.username || !/^[a-z0-9-]+(\.[a-z0-9-]+)*\.wati\.io$/.test(host)) return null;
  // API v3 is served from the host itself; a tenant path from the older API is dropped.
  return `https://${host}`;
}

const apiUrl = ({ config }, path) => {
  const base = normalizeBaseUrl(config.baseUrl);
  if (!base) throw new BspError('The WATI API address must be an https address on wati.io.');
  return `${base}/api/ext/v3/${path}`;
};
const headers = ({ secrets }) => ({ Authorization: `Bearer ${secrets.apiKey.replace(/^Bearer\s+/i, '')}` });

function interactiveBody(to, i) {
  const text = i.body.text;
  if (i.type === 'button') {
    return {
      target: to,
      type: 'buttons',
      button_message: {
        ...(i.header ? { header: { type: 'text', text: i.header.text } } : {}),
        body: text,
        ...(i.footer ? { footer: i.footer.text } : {}),
        buttons: i.action.buttons.map((b) => ({ text: b.reply.title }))
      }
    };
  }
  if (i.type === 'list') {
    return {
      target: to,
      type: 'list',
      list_message: {
        ...(i.header ? { header: i.header.text } : {}),
        body: text,
        ...(i.footer ? { footer: i.footer.text } : {}),
        button_text: i.action.button,
        sections: i.action.sections.map((s) => ({ title: s.title, rows: s.rows.map((r) => ({ title: r.title, ...(r.description ? { description: r.description } : {}) })) }))
      }
    };
  }
  throw new BspError(`WATI cannot send "${i.type}" messages from this app.`);
}

function readSent(data) {
  const message = data.message && typeof data.message === 'object' ? data.message : null;
  if (!message || String(message.status || '').toLowerCase() === 'failed') {
    throw new BspError(`${LABEL}: ${message?.failed_detail || message?.failedDetail || data.error || 'the message was not accepted. The customer may be outside the 24-hour window.'}`);
  }
  const altIds = [message.local_message_id, message.whatsapp_message_id].filter(Boolean).map(String);
  return { id: String(message.local_message_id || message.id || '') || null, altIds };
}

async function sendTemplate(ctx, msg) {
  if (msg.media?.url) throw new BspError('WATI templates take their header file as a named parameter. Remove the attachment and set it as a template parameter.');
  const names = msg.template.variableNames || [];
  const localId = `sm-${crypto.randomUUID()}`;
  const data = await requestJson(LABEL, apiUrl(ctx, 'messageTemplates/send'), {
    method: 'POST',
    headers: headers(ctx),
    json: {
      template_name: msg.template.name,
      broadcast_name: clip(`${msg.template.name}_${new Date().toISOString().slice(0, 10)}`, 80),
      recipients: [{
        phone_number: msg.to,
        local_message_id: localId,
        custom_params: msg.template.params.map((value, i) => ({ name: names[i] || String(i + 1), value }))
      }]
    }
  });
  const recipient = data.recipients?.[0];
  const errors = (recipient?.errors || []).map((e) => (typeof e === 'string' ? e : e?.message || JSON.stringify(e)));
  if (data.success === false || !recipient || errors.length > 0) {
    throw new BspError(`${LABEL}: ${errors.join('; ') || data.error || 'the template message was not accepted'}`);
  }
  return { id: String(recipient.local_message_id || localId) };
}

async function send(ctx, msg) {
  if (msg.kind === 'template') return sendTemplate(ctx, msg);
  if (msg.kind === 'interactive') {
    return readSent(await requestJson(LABEL, apiUrl(ctx, 'conversations/messages/interactive'), { method: 'POST', headers: headers(ctx), json: interactiveBody(msg.to, msg.interactive) }));
  }
  if (msg.kind === 'text') {
    return readSent(await requestJson(LABEL, apiUrl(ctx, 'conversations/messages/text'), { method: 'POST', headers: headers(ctx), json: { target: msg.to, text: msg.text } }));
  }
  if (msg.media.localPath) {
    const form = new FormData();
    form.append('target', msg.to);
    form.append('file', new Blob([await fs.promises.readFile(msg.media.localPath)], { type: msg.media.mime }), msg.media.filename || 'file');
    if (msg.text && msg.kind !== 'audio') form.append('caption', msg.text);
    return readSent(await requestJson(LABEL, apiUrl(ctx, 'conversations/messages/file'), { method: 'POST', headers: headers(ctx), body: form }));
  }
  return readSent(await requestJson(LABEL, apiUrl(ctx, 'conversations/messages/fileViaUrl'), {
    method: 'POST',
    headers: headers(ctx),
    json: { target: msg.to, file_url: msg.media.url, ...(msg.text && msg.kind !== 'audio' ? { caption: msg.text } : {}) }
  }));
}

const fetchTemplates = (ctx, page, size) => requestJson(LABEL, apiUrl(ctx, `messageTemplates?page_number=${page}&page_size=${size}`), { headers: headers(ctx) });

async function test(ctx) {
  const data = await fetchTemplates(ctx, 1, 1);
  if (!Array.isArray(data.templates)) throw new BspError('WATI answered in an unexpected way. Check the API address.');
  const count = Number(data.total ?? data.templates.length);
  return { checked: true, message: `Connected to WATI. ${count} template${count === 1 ? '' : 's'} found.` };
}

async function listTemplates(ctx) {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const rows = (await fetchTemplates(ctx, page, 100)).templates || [];
    all.push(...rows);
    if (rows.length < 100) break;
  }
  return all.map((t) => ({
    id: t.id,
    name: t.name,
    status: t.status,
    category: t.category,
    language: languageCode(t.language_option?.value),
    body: t.body || '',
    buttons: Array.isArray(t.buttons) ? t.buttons : [],
    variables: Array.isArray(t.custom_params) ? t.custom_params.map((p) => p.name).filter(Boolean) : undefined
  }));
}

function parseWebhook(body) {
  const event = String(body?.eventType || '');
  const ids = [body?.localMessageId, body?.whatsappMessageId, body?.id].filter(Boolean).map(String);
  const failed = /^(session|template)MessageFailed/i.test(event);
  const sent = event.match(/^sentMessage(DELIVERED|READ)(_v2)?$/i);
  if (failed || sent) {
    return { messages: [], statuses: ids.length ? [{ ids, status: failed ? 'failed' : sent[1].toLowerCase(), error: failed ? body.failedDetail || body.failedCode || 'Delivery failed' : null }] : [] };
  }
  if (event !== 'message' || body.owner === true) return { messages: [], statuses: [] };

  const reply = extractReply(body.listReply, body.interactiveButtonReply, body.buttonReply);
  const isReply = Boolean(reply.id || reply.title);
  const kind = isReply ? 'interactive' : messageKind(body.type);
  return {
    statuses: [],
    messages: [{
      id: String(body.whatsappMessageId || body.id || '') || null,
      from: digits(body.waId),
      senderName: body.senderName || '',
      kind,
      text: String(reply.title || body.text || mediaLabel(kind)),
      // WATI returns its own row number here, not one of our ids: match by title instead.
      replyId: null,
      replyTitle: reply.title,
      mediaUrl: kind === 'text' || isReply ? null : httpsUrlOrNull(body.data),
      replyToExternalId: body.replyContextId || null,
      timestamp: toIso(body.timestamp)
    }]
  };
}

module.exports = {
  id: 'wati',
  label: LABEL,
  docsUrl: 'https://docs.wati.io/',
  webhookHint: 'In your WATI webhook settings, add this address and turn on the message received event and the delivered, read and failed events.',
  fields: [
    { key: 'apiKey', label: 'Access token', secret: true, required: true, help: 'The API access token from your WATI dashboard.' },
    { key: 'baseUrl', label: 'API address', secret: false, placeholder: DEFAULT_HOST, help: 'Shown next to your token in WATI. Leave empty for the standard address.' }
  ],
  acceptsFileUpload: true,
  normalizeConfig(config) {
    if (!config.baseUrl) return config;
    const baseUrl = normalizeBaseUrl(config.baseUrl);
    if (!baseUrl) throw new BspError('The WATI API address must be an https address on wati.io.');
    return { ...config, baseUrl };
  },
  validate: ({ secrets }) => (secrets.apiKey ? null : 'WATI needs its access token.'),
  normalizeBaseUrl, send, test, listTemplates, parseWebhook
};
