/**
 * AiSensy. Project API for chat replies, media and templates; Campaign API as an
 * alternative for template broadcasts when only a campaign key is available.
 */
const { BspError, requestJson, digits, extractReply, parseMaybeJson, messageKind, mediaLabel, languageCode, httpsUrlOrNull, toIso } = require('./common');

const PROJECT_API = 'https://apis.aisensy.com/project-apis/v1';
const CAMPAIGN_API = 'https://backend.aisensy.com/campaign/t1/api/v2';
const LABEL = 'AiSensy';

const hasProjectApi = ({ config, secrets }) => Boolean(config.projectId && secrets.projectPassword);
const projectUrl = ({ config }) => `${PROJECT_API}/project/${encodeURIComponent(config.projectId)}`;
const projectHeaders = ({ secrets }) => ({ 'X-AiSensy-Project-API-Pwd': secrets.projectPassword });

function requireProjectApi(ctx) {
  if (!hasProjectApi(ctx)) throw new BspError('AiSensy chat replies need the Project ID and Project API password. A campaign key alone only sends template broadcasts.');
}

async function sendCampaign(ctx, msg) {
  const data = await requestJson(LABEL, CAMPAIGN_API, {
    method: 'POST',
    json: {
      apiKey: ctx.secrets.campaignApiKey,
      campaignName: msg.template.name,
      destination: msg.to,
      userName: msg.recipientName || msg.to,
      ...(msg.media?.url ? { media: { url: msg.media.url, filename: msg.media.filename || 'file' } } : {}),
      templateParams: msg.template.params
    }
  });
  if (String(data.success) !== 'true') throw new BspError(`${LABEL}: ${data.message || 'the campaign message was not accepted'}`);
  return { id: data.submitted_message_id || null };
}

function mediaBody(msg) {
  const { url, filename } = msg.media;
  if (msg.kind === 'audio') return { link: url };
  return { link: url, ...(msg.text ? { caption: msg.text } : {}), ...(msg.kind === 'document' ? { filename: filename || 'document.pdf' } : {}) };
}

async function send(ctx, msg) {
  if (msg.kind === 'template' && !hasProjectApi(ctx) && ctx.secrets.campaignApiKey) return sendCampaign(ctx, msg);
  requireProjectApi(ctx);

  const payload = { to: msg.to, type: msg.kind, recipient_type: 'individual' };
  if (msg.kind === 'template') {
    const components = [];
    if (msg.media?.url) {
      const type = msg.media.kind || 'image';
      components.push({ type: 'header', parameters: [{ type, [type]: { link: msg.media.url, ...(type === 'document' ? { filename: msg.media.filename || 'document.pdf' } : {}) } }] });
    }
    if (msg.template.params.length > 0) {
      components.push({ type: 'body', parameters: msg.template.params.map((text) => ({ type: 'text', text })) });
    }
    payload.template = { name: msg.template.name, language: { policy: 'deterministic', code: languageCode(msg.template.language) }, components };
  } else if (msg.kind === 'interactive') {
    payload.interactive = msg.interactive;
  } else if (msg.kind === 'text') {
    payload.text = { body: msg.text };
  } else {
    payload[msg.kind] = mediaBody(msg);
  }

  const data = await requestJson(LABEL, `${projectUrl(ctx)}/messages`, { method: 'POST', headers: projectHeaders(ctx), json: payload });
  const id = data.messages?.[0]?.id || null;
  if (!id) throw new BspError(`${LABEL}: ${data.message || 'the message was not accepted'}`);
  return { id };
}

async function test(ctx) {
  if (!hasProjectApi(ctx)) {
    return { checked: false, message: 'Campaign key saved. AiSensy has no way to check it without sending a message, and it only covers template broadcasts. Add the Project ID and Project API password for the chat bot.' };
  }
  const data = await requestJson(LABEL, projectUrl(ctx), { headers: projectHeaders(ctx) });
  return {
    checked: true,
    displayName: data.wa_display_name || data.name || '',
    phone: digits(data.wa_number),
    quality: data.wa_quality_rating || null,
    message: `Connected to AiSensy project ${data.name || ctx.config.projectId}.`
  };
}

async function listTemplates(ctx) {
  requireProjectApi(ctx);
  const data = await requestJson(LABEL, `${projectUrl(ctx)}/wa_template/?limit=100`, { headers: projectHeaders(ctx) });
  const rows = Array.isArray(data) ? data : data.data || data.templates || [];
  return rows.map((t) => ({
    id: t.id,
    name: t.name,
    status: t.status,
    category: t.category,
    language: languageCode(t.language),
    headerType: ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(String(t.type || '').toUpperCase()) ? String(t.type).toUpperCase() : 'NONE',
    body: t.text || '',
    buttons: Array.isArray(t.quick_replies) ? t.quick_replies : []
  }));
}

function parseWebhook(body, { config = {} } = {}) {
  const topic = String(body?.topic || '');
  const message = body?.data?.message;
  if (!message || (config.projectId && body.project_id && String(body.project_id) !== String(config.projectId))) return { messages: [], statuses: [] };
  const ids = [message.messageId, message.id, message.submitted_message_id].filter(Boolean).map(String);

  if (topic === 'message.status.updated') {
    const status = String(message.status || '').toLowerCase();
    const failure = message.failureResponse || {};
    return { messages: [], statuses: [{ ids, status, error: status === 'failed' ? failure.reason || failure.code || 'Delivery failed' : null }] };
  }
  if (topic !== 'message.sender.user') return { messages: [], statuses: [] };

  const type = String(message.message_type || 'TEXT').toUpperCase();
  const content = parseMaybeJson(message.message_content);
  const obj = content && typeof content === 'object' ? content : {};
  const isReply = /REPLY$/.test(type) || type === 'BUTTON' || type === 'INTERACTIVE';
  const reply = isReply ? extractReply(content) : { id: null, title: null };
  if (isReply && !reply.title && typeof content === 'string') reply.title = content;
  const kind = isReply ? 'interactive' : messageKind(type);
  const text = typeof content === 'string' ? content : obj.text?.body || obj.text || obj.body || obj.caption || '';
  return {
    statuses: [],
    messages: [{
      id: ids[0] || null,
      from: digits(message.phone_number),
      senderName: message.userName || body.data.contact?.name || '',
      kind,
      text: String(reply.title || text || mediaLabel(kind)),
      replyId: reply.id,
      replyTitle: reply.title,
      mediaUrl: kind === 'text' || isReply ? null : httpsUrlOrNull(obj.url || obj.link || obj.mediaUrl),
      mediaFilename: obj.filename || obj.fileName || null,
      timestamp: toIso(body.created_at)
    }]
  };
}

module.exports = {
  id: 'aisensy',
  label: LABEL,
  docsUrl: 'https://wiki.aisensy.com/',
  signatureHeader: 'x-aisensy-signature',
  webhookHint: 'In the webhook settings of your AiSensy project, add this address and turn on the topics message.sender.user and message.status.updated.',
  fields: [
    { key: 'projectId', label: 'Project ID', secret: false, help: 'From your AiSensy project settings. Needed for the chat bot.' },
    { key: 'projectPassword', label: 'Project API password', secret: true, help: 'Generated in the project API settings. Needed for the chat bot.' },
    { key: 'campaignApiKey', label: 'Campaign API key', secret: true, help: 'Optional. On its own it only sends template broadcasts.' }
  ],
  validate({ config, secrets }) {
    if (hasProjectApi({ config, secrets }) || secrets.campaignApiKey) return null;
    return 'AiSensy needs the Project ID with its API password, or a Campaign API key.';
  },
  send, test, listTemplates, parseWebhook
};
