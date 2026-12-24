/** Shared helpers for the WhatsApp partner (BSP) adapters. */
const REQUEST_TIMEOUT_MS = 20_000;

class BspError extends Error {
  constructor(message, { status = null, code = null, auth = false } = {}) {
    super(message);
    this.name = 'BspError';
    this.status = status;
    this.code = code;
    this.auth = auth;
  }
}

function digits(value) {
  return String(value || '').replace(/[^0-9]/g, '');
}

function clip(value, max) {
  const chars = Array.from(String(value ?? ''));
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

function parseMaybeJson(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!/^[[{]/.test(trimmed)) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function errorTextFrom(data, status) {
  const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const nested = data && typeof data === 'object'
    ? pick(data.message) || pick(data.error) || pick(data.error?.message) || pick(data.info) || pick(data.detail) || pick(data.title)
    : null;
  return clip(nested || `HTTP ${status}`, 300);
}

/** Calls a partner API. Never follows redirects, so a key cannot travel to another host. */
async function requestJson(label, url, { method = 'GET', headers = {}, json, form, body } = {}) {
  const init = { method, headers: { Accept: 'application/json', ...headers }, redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) };
  if (json !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(json);
  } else if (form) {
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    init.body = new URLSearchParams(form).toString();
  } else if (body) {
    init.body = body;
  }

  let res;
  try {
    res = await fetch(url, init);
  } catch (err) {
    const timedOut = err.name === 'TimeoutError' || err.name === 'AbortError';
    throw new BspError(timedOut ? `${label} did not answer in time.` : `Could not reach ${label}.`, { code: timedOut ? 'TIMEOUT' : 'NETWORK' });
  }

  const raw = await res.text().catch(() => '');
  let data = {};
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = {};
  }
  if (res.status === 401 || res.status === 403) {
    throw new BspError(`${label} rejected the key: ${errorTextFrom(data, res.status)}`, { status: res.status, auth: true });
  }
  if (!res.ok) {
    throw new BspError(`${label}: ${errorTextFrom(data, res.status)}`, { status: res.status });
  }
  return data;
}

function httpsUrlOrNull(value) {
  try {
    const url = new URL(String(value || '').trim());
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

function toIso(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  const date = Number.isFinite(num) ? new Date(num < 1e12 ? num * 1000 : num) : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Reads the id and title of a tapped button or list row from the shapes partners use
 * (Meta's button_reply/list_reply, camelCase variants, or a bare {id,title}).
 */
function extractReply(...candidates) {
  for (const candidate of candidates) {
    const value = parseMaybeJson(candidate);
    if (!value || typeof value !== 'object') continue;
    const inner = value.button_reply || value.list_reply || value.buttonReply || value.listReply
      || value.interactive?.button_reply || value.interactive?.list_reply || value;
    const id = inner.id ?? inner.payload ?? null;
    const title = inner.title ?? inner.text ?? inner.name ?? (typeof inner.payload === 'string' ? inner.payload : null);
    if (title || id) return { id: id ? String(id) : null, title: title ? String(title) : null };
  }
  return { id: null, title: null };
}

const MESSAGE_KINDS = new Set(['text', 'image', 'video', 'document', 'audio', 'sticker', 'location', 'contacts']);
function messageKind(value) {
  const key = String(value || 'text').toLowerCase();
  if (key === 'file') return 'document';
  if (key === 'voice') return 'audio';
  if (key === 'contact') return 'contacts';
  return MESSAGE_KINDS.has(key) ? key : 'text';
}

/** Body text for a non-text inbound message, worded like the Meta webhook does. */
function mediaLabel(kind) {
  return kind === 'text' ? '' : `[${kind.toUpperCase()} Attachment]`;
}

const LANGUAGE_CODES = {
  english: 'en', 'english (us)': 'en_US', 'english (uk)': 'en_GB', hindi: 'hi', telugu: 'te', tamil: 'ta',
  kannada: 'kn', malayalam: 'ml', marathi: 'mr', bengali: 'bn', gujarati: 'gu', punjabi: 'pa', urdu: 'ur'
};
function languageCode(value, fallback = 'en') {
  const raw = String(value || '').trim();
  return LANGUAGE_CODES[raw.toLowerCase()] || raw || fallback;
}

module.exports = {
  BspError, digits, clip, parseMaybeJson, requestJson, httpsUrlOrNull, toIso, extractReply, messageKind, mediaLabel, languageCode
};
