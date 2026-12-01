const crypto = require('node:crypto');
const { getSetting, setSetting } = require('../db');

const ALGO = 'aes-256-gcm';

function getEncryptionKeyBuffer() {
  let rawKey = (process.env.EMAIL_ENCRYPTION_KEY || '').trim();
  if (!rawKey) {
    rawKey = (getSetting('EMAIL_ENCRYPTION_SECRET') || '').trim();
    if (!rawKey) {
      rawKey = crypto.randomBytes(32).toString('hex');
      setSetting('EMAIL_ENCRYPTION_SECRET', rawKey);
    }
  }
  return crypto.createHash('sha256').update(rawKey).digest();
}

function encryptSecret(plaintext) {
  if (plaintext === null || plaintext === undefined || plaintext === '') return null;
  const text = String(plaintext);
  if (text.startsWith('enc_v1:')) return text;
  const key = getEncryptionKeyBuffer();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc_v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptSecret(payload) {
  if (!payload) return '';
  const str = String(payload);
  if (!str.startsWith('enc_v1:')) return str;
  const parts = str.split(':');
  if (parts.length !== 4) return '';
  try {
    const [, ivHex, tagHex, dataHex] = parts;
    const key = getEncryptionKeyBuffer();
    const decipher = crypto.createDecipheriv(ALGO, key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataHex, 'hex')),
      decipher.final()
    ]);
    return decrypted.toString('utf8');
  } catch (err) {
    console.error('[CryptoVault] Failed to decrypt secret:', err.message);
    return '';
  }
}

module.exports = {
  encryptSecret,
  decryptSecret
};
