const crypto = require('node:crypto');

const ALGO = 'aes-256-gcm';
const HKDF_SALT = Buffer.from('socialmanager-vault-v2', 'utf8');
const HKDF_INFO = Buffer.from('aes-256-gcm-credentials', 'utf8');

const SECRET_SETTING_KEYS = new Set([
  'GOOGLE_CLIENT_SECRET',
  'META_APP_SECRET',
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GROQ_API_KEY',
  'CUSTOM_AI_API_KEY',
  'LOCAL_AI_API_KEY',
  'UPLIKA_API_KEY',
  'VAPI_API_KEY',
  'RETELL_API_KEY',
  'OMNIDIMENSION_API_KEY',
  'TWILIO_AUTH_TOKEN',
  'TELEGRAM_BOT_TOKEN',
  'GMAIL_CLIENT_SECRET',
  'GMAIL_CLIENT_SECRET_ENC',
  'MICROSOFT_CLIENT_SECRET',
  'WHATSAPP_ACCESS_TOKEN',
  'WHATSAPP_APP_SECRET',
  'OAUTH_STATE_SECRET',
  'TELEGRAM_WEBHOOK_SECRET',
  'VAPI_WEBHOOK_SECRET',
  'RETELL_WEBHOOK_SECRET',
  'OMNIDIMENSION_WEBHOOK_SECRET'
]);

const PROTECTED_SYSTEM_SETTINGS = new Set([
  'SOCIALMANAGER_MASTER_KEY',
  'EMAIL_ENCRYPTION_KEY',
  'EMAIL_ENCRYPTION_SECRET',
  'AUTH_JWT_SECRET',
  'ADMIN_PASSWORD',
  'OAUTH_STATE_SECRET'
]);

function getExternalMasterKeyRaw() {
  const key = (process.env.SOCIALMANAGER_MASTER_KEY || process.env.EMAIL_ENCRYPTION_KEY || '').trim();
  if (!key) {
    throw new Error('SOCIALMANAGER_MASTER_KEY environment variable is required to encrypt or decrypt stored credentials.');
  }
  return key;
}

function hasMasterKey() {
  return Boolean((process.env.SOCIALMANAGER_MASTER_KEY || process.env.EMAIL_ENCRYPTION_KEY || '').trim());
}

function deriveV2Key(rawKey) {
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(String(rawKey), 'utf8'), HKDF_SALT, HKDF_INFO, 32));
}

function deriveV1Key(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey)).digest();
}

function isEncryptedPayload(value) {
  if (typeof value !== 'string') return false;
  return value.startsWith('enc_v2:') || value.startsWith('enc_v1:');
}

function encryptWithKey(plaintext, keyBuf, prefix = 'enc_v2') {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, keyBuf, iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${prefix}:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptWithExplicitKey(payload, explicitRawKey) {
  if (!payload) return '';
  const str = String(payload);
  if (!isEncryptedPayload(str)) return str;
  const parts = str.split(':');
  if (parts.length !== 4) {
    throw new Error('Malformed encrypted credential payload.');
  }
  const [version, ivHex, tagHex, dataHex] = parts;
  const keyBuf = version === 'enc_v2' ? deriveV2Key(explicitRawKey) : deriveV1Key(explicitRawKey);
  const decipher = crypto.createDecipheriv(ALGO, keyBuf, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final()
  ]);
  return decrypted.toString('utf8');
}

function encryptSecret(plaintext) {
  if (plaintext === null || plaintext === undefined || plaintext === '') return null;
  const text = String(plaintext);
  if (text.startsWith('enc_v2:')) return text;
  const rawKey = getExternalMasterKeyRaw();
  return encryptWithKey(text, deriveV2Key(rawKey), 'enc_v2');
}

function decryptSecret(payload) {
  if (!payload) return '';
  const str = String(payload);
  if (!isEncryptedPayload(str)) return str;
  const rawKey = getExternalMasterKeyRaw();
  return decryptWithExplicitKey(str, rawKey);
}

function maskSecret(val) {
  return val && String(val).trim() ? '••••••••••••••••' : '';
}

function isMaskedPlaceholder(val) {
  return typeof val === 'string' && val.includes('••••');
}

function sanitizeForLogs(input) {
  if (input === null || input === undefined) return '';
  let str = typeof input === 'string' ? input : JSON.stringify(input);
  return str
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1[REDACTED]')
    .replace(/enc_v[12]:[0-9a-f]+:[0-9a-f]+:[0-9a-f]+/gi, '[REDACTED_CIPHER]')
    .replace(/\b(GOCSPX-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,}|gsk_[A-Za-z0-9]{12,}|sk-[A-Za-z0-9_-]{16,}|EAA[A-Za-z0-9]{16,})\b/g, '[REDACTED_TOKEN]')
    .replace(/(bot)(\d+:[A-Za-z0-9_-]{20,})/gi, '$1[REDACTED_BOT_TOKEN]');
}

module.exports = {
  SECRET_SETTING_KEYS,
  PROTECTED_SYSTEM_SETTINGS,
  hasMasterKey,
  isEncryptedPayload,
  encryptSecret,
  decryptSecret,
  decryptWithExplicitKey,
  maskSecret,
  isMaskedPlaceholder,
  sanitizeForLogs
};
