/** Interakt public API. */
const { BspError, requestJson, digits, extractReply, parseMaybeJson, messageKind, mediaLabel, languageCode, httpsUrlOrNull, toIso } = require('./common');

const API = 'https://api.interakt.ai/v1/public';
const LABEL = 'Interakt';

const headers = ({ secrets }) => ({ Authorization: `Basic ${secrets.apiKey.replace(/^Basic\s+/i, '')}` });
const MEDIA_TYPES = { image: 'Image', video: 'Video', document: 'Document', audio: 'Audio' };

function buildBody(msg) {
  if (msg.kind === 'template') {
    return {
      type: 'Template',
      template: {
        name: msg.template.name,
        languageCode: languageCode(msg.template.language),
        ...(msg.media?.url ? { headerValues: [msg.media.url], ...(msg.media.kind === 'document' ? { fileName: msg.media.filename || 'document.pdf' } : {}) } : {}),
        bodyValues: msg.template.params
      }
    };
  }
  if (msg.kind === 'interactive') {
    const type = { button: 'InteractiveButton', list: 'InteractiveList' }[msg.interactive.type];
    if (!type) throw new BspError(`Interakt cannot send "${msg.interactive.type}" messages from this app.`);
    return { type, data: { message: msg.interactive } };
  }
  if (msg.kind === 'text') return { type: 'Text', data: { message: msg.text } };
  return {
    type: MEDIA_TYPES[msg.kind],
    data: { message: msg.kind === 'audio' ? '' : msg.text || '', mediaUrl: msg.media.url, ...(msg.kind === 'document' ? { fileName: msg.media.filename || 'document.pdf' } : {}) }
  };
}

async function send(ctx, msg) {
  const data = await requestJson(LABEL, `${API}/message/`, {
    method: 'POST',
    headers: headers(ctx),
    json: { fullPhoneNumber: msg.to, callbackData: 'socialmanager', ...buildBody(msg) }
  });
  if (data.result !== true || !data.id) throw new BspError(`${LABEL}: ${data.message || 'the message was not accepted'}`);
  return { id: String(data.id) };
}

async function fetchTemplatePage(ctx, offset) {
  const qs = new URLSearchParams({ offset: String(offset), template_name: '', autosubmitted_for: 'all', approval_status: 'APPROVED', variable_present: '', language: 'all' });
  return requestJson(LABEL, `${API}/track/organization/templates?${qs}`, { headers: headers(ctx) });
}

async function test(ctx) {
  const data = await fetchTemplatePage(ctx, 0);
  const count = Number(data.count ?? data.results?.templates?.length ?? 0);
  return { checked: true, message: `Connected to Interakt. ${count} approved template${count === 1 ? '' : 's'} found.` };
}

async function listTemplates(ctx) {
  const all = [];
  for (let page = 0; page < 20; page++) {
    const data = await fetchTemplatePage(ctx, all.length);
    const rows = data.results?.templates || [];
    all.push(...rows);
    if (!data.has_next || rows.length === 0) break;
  }
  return all.map((t) => ({
    id: t.id,
    name: t.name,
    status: t.approval_status || 'APPROVED',
    category: t.category,
    language: languageCode(t.language),
    headerType: t.header_format ? String(t.header_format).toUpperCase() : 'NONE',
    header: t.header || '',
    body: t.body || '',
    footer: t.footer || '',
    buttons: parseMaybeJson(t.buttons)
  }));
}

function parseWebhook(body) {
  const type = String(body?.type || '');
  const { customer = {}, message } = body?.data || {};
  if (!message) return { messages: [], statuses: [] };

  const statusMatch = type.match(/^message_(?:api|campaign)_(sent|delivered|read|failed)$/);
  if (statusMatch) {
    const failed = statusMatch[1] === 'failed';
    return {
      messages: [],
      statuses: message.id ? [{ ids: [String(message.id)], status: statusMatch[1], error: failed ? message.channel_failure_reason || message.channel_error_code || 'Delivery failed' : null }] : []
    };
  }
  if (type !== 'message_received') return { messages: [], statuses: [] };

  const contentType = String(message.message_content_type || 'Text');
  const isReply = /reply$/i.test(contentType) || /^button$/i.test(contentType);
  const content = parseMaybeJson(message.message);
  const reply = isReply ? extractReply(content, message.meta_data) : { id: null, title: null };
  if (isReply && !reply.title && typeof content === 'string') reply.title = content;
  const kind = isReply ? 'interactive' : messageKind(contentType);
  const text = typeof content === 'string' ? content : content?.text || content?.caption || '';
  return {
    statuses: [],
    messages: [{
      id: message.id ? String(message.id) : null,
      from: digits(customer.channel_phone_number || `${customer.country_code || ''}${customer.phone_number || ''}`),
      senderName: customer.traits?.name || '',
      kind,
      text: String(reply.title || text || mediaLabel(kind)),
      replyId: reply.id,
      replyTitle: reply.title,
      mediaUrl: isReply ? null : httpsUrlOrNull(message.media_url),
      timestamp: toIso(message.received_at_utc || body.timestamp)
    }]
  };
}

module.exports = {
  id: 'interakt',
  label: LABEL,
  docsUrl: 'https://www.interakt.shop/resource-center/',
  signatureHeader: 'interakt-signature',
  webhookHint: 'In your Interakt developer settings, paste this address as the webhook URL and turn on incoming messages and message status events. Interakt includes incoming webhooks only on its higher plans.',
  fields: [
    { key: 'apiKey', label: 'API key', secret: true, required: true, help: 'The secret key from your Interakt developer settings. Paste it exactly as shown.' }
  ],
  validate: ({ secrets }) => (secrets.apiKey ? null : 'Interakt needs its API key.'),
  send, test, listTemplates, parseWebhook
};
