/** Gupshup WhatsApp API (self-serve). */
const { BspError, requestJson, digits, messageKind, mediaLabel, languageCode, httpsUrlOrNull, toIso } = require('./common');

const API = 'https://api.gupshup.io/wa';
const LABEL = 'Gupshup';
const headers = ({ secrets }) => ({ apikey: secrets.apiKey });

function interactiveBody(i) {
  if (i.type === 'button') {
    return {
      type: 'quick_reply',
      msgid: 'menu',
      content: { type: 'text', ...(i.header ? { header: i.header.text } : {}), text: i.body.text, ...(i.footer ? { caption: i.footer.text } : {}) },
      options: i.action.buttons.map((b) => ({ type: 'text', title: b.reply.title, postbackText: b.reply.id }))
    };
  }
  if (i.type === 'list') {
    return {
      type: 'list',
      title: i.header?.text || '',
      body: i.body.text,
      msgid: 'menu',
      globalButtons: [{ type: 'text', title: i.action.button }],
      items: i.action.sections.map((s) => ({ title: s.title, options: s.rows.map((r) => ({ type: 'text', title: r.title, description: r.description || '', postbackText: r.id })) }))
    };
  }
  throw new BspError(`Gupshup cannot send "${i.type}" messages from this app.`);
}

function messageBody(msg) {
  if (msg.kind === 'text') return { type: 'text', text: msg.text };
  if (msg.kind === 'interactive') return interactiveBody(msg.interactive);
  const { url, filename } = msg.media;
  if (msg.kind === 'image') return { type: 'image', originalUrl: url, previewUrl: url, caption: msg.text || '' };
  if (msg.kind === 'audio') return { type: 'audio', url };
  if (msg.kind === 'video') return { type: 'video', url, caption: msg.text || '' };
  return { type: 'file', url, filename: filename || 'document.pdf', caption: msg.text || '' };
}

async function send(ctx, msg) {
  const base = { channel: 'whatsapp', source: digits(ctx.config.sourceNumber), destination: msg.to, 'src.name': ctx.config.appName };
  let path = 'api/v1/msg';
  let form;
  if (msg.kind === 'template') {
    if (!msg.template.id) throw new BspError('Gupshup sends templates by id. Sync templates for this account first, then pick the template again.');
    if (msg.media?.url) throw new BspError('Gupshup templates with a header file are not supported here yet. Pick a text template.');
    path = 'api/v1/template/msg';
    form = { ...base, template: JSON.stringify({ id: msg.template.id, params: msg.template.params }) };
  } else {
    form = { ...base, message: JSON.stringify(messageBody(msg)) };
  }
  const data = await requestJson(LABEL, `${API}/${path}`, { method: 'POST', headers: headers(ctx), form });
  if (data.status !== 'submitted' || !data.messageId) throw new BspError(`${LABEL}: ${data.message || 'the message was not accepted'}`);
  return { id: String(data.messageId) };
}

const fetchTemplates = (ctx) => requestJson(LABEL, `${API}/app/${encodeURIComponent(ctx.config.appId)}/template`, { headers: headers(ctx) });

async function test(ctx) {
  if (!ctx.config.appId) return { checked: false, message: 'Saved. Add the App ID to let the app check the key and sync templates.' };
  const data = await fetchTemplates(ctx);
  if (data.status === 'error') throw new BspError(`${LABEL}: ${data.message || 'the key was not accepted'}`);
  const count = (data.templates || []).length;
  return { checked: true, displayName: ctx.config.appName, message: `Connected to Gupshup app ${ctx.config.appName}. ${count} template${count === 1 ? '' : 's'} found.` };
}

async function listTemplates(ctx) {
  if (!ctx.config.appId) throw new BspError('Add the Gupshup App ID first. It is needed to read your templates.');
  const data = await fetchTemplates(ctx);
  return (data.templates || []).map((t) => ({
    id: t.id,
    name: t.elementName || t.name,
    status: t.status,
    category: t.category,
    language: languageCode(t.languageCode),
    headerType: ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(String(t.templateType || '').toUpperCase()) ? String(t.templateType).toUpperCase() : 'NONE',
    body: t.data || '',
    rejectionReason: t.reason || null
  }));
}

function parseWebhook(body, { config = {} } = {}) {
  const p = body?.payload;
  const none = { messages: [], statuses: [] };
  if (!p || (config.appName && body.app && String(body.app).toLowerCase() !== String(config.appName).toLowerCase())) return none;

  if (body.type === 'message-event') {
    const status = String(p.type || '').toLowerCase();
    if (!['sent', 'delivered', 'read', 'failed'].includes(status)) return none;
    const ids = [p.gsId, p.id].filter(Boolean).map(String);
    return { messages: [], statuses: ids.length ? [{ ids, status, error: status === 'failed' ? p.payload?.reason || p.payload?.code || 'Delivery failed' : null }] : [] };
  }
  if (body.type !== 'message') return none;

  const inner = p.payload || {};
  const isReply = /reply$/i.test(String(p.type || ''));
  const kind = isReply ? 'interactive' : messageKind(p.type);
  const title = isReply ? inner.title || inner.text || inner.reply || null : null;
  return {
    statuses: [],
    messages: [{
      id: p.id ? String(p.id) : null,
      from: digits(p.source || p.sender?.phone),
      senderName: p.sender?.name || '',
      kind,
      text: String(title || inner.text || inner.caption || mediaLabel(kind)),
      // "id" is Gupshup's own message id; ours comes back as postbackText.
      replyId: isReply && inner.postbackText ? String(inner.postbackText) : null,
      replyTitle: title,
      mediaUrl: kind === 'text' || isReply ? null : httpsUrlOrNull(inner.url),
      mediaMime: inner.contentType || null,
      mediaFilename: inner.name || inner.filename || null,
      replyToExternalId: p.context?.gsId || p.context?.id || null,
      timestamp: toIso(body.timestamp)
    }]
  };
}

module.exports = {
  id: 'gupshup',
  label: LABEL,
  docsUrl: 'https://docs.gupshup.io/',
  webhookHint: 'In the webhook settings of your Gupshup app, add this address with payload format v2 and turn on Message and the sent, delivered, read and failed events.',
  fields: [
    { key: 'apiKey', label: 'API key', secret: true, required: true, help: 'The API key from your Gupshup dashboard.' },
    { key: 'appName', label: 'App name', secret: false, required: true, help: 'The app name exactly as shown in Gupshup.' },
    { key: 'sourceNumber', label: 'WhatsApp number', secret: false, required: true, help: 'The number connected to the app, with country code.' },
    { key: 'appId', label: 'App ID', secret: false, help: 'Optional. Needed to check the key and sync templates.' }
  ],
  normalizeConfig: (config) => ({ ...config, sourceNumber: digits(config.sourceNumber) }),
  validate: ({ config, secrets }) => (secrets.apiKey && config.appName && config.sourceNumber ? null : 'Gupshup needs the API key, the app name and the WhatsApp number.'),
  send, test, listTemplates, parseWebhook
};
