const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  SECRET_SETTING_KEYS,
  hasMasterKey,
  isEncryptedPayload,
  encryptSecret,
  decryptWithExplicitKey
} = require('./cryptoVault');

/**
 * Ensures local .env exists (only in non-production environments if absent) with strong random secrets.
 * Never logs secret values. .env is strictly gitignored.
 */
function ensureLocalEnvFile(repoRoot = path.join(__dirname, '../..')) {
  const envPath = path.join(repoRoot, '.env');
  let content = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const updates = [];

  const ensureVar = (name, valueGenerator) => {
    const hasInProcess = Boolean((process.env[name] || '').trim());
    const hasInFile = new RegExp(`^${name}=`, 'm').test(content);
    if (!hasInProcess && !hasInFile) {
      const val = valueGenerator();
      process.env[name] = val;
      updates.push(`${name}=${val}`);
    }
  };

  if (process.env.NODE_ENV !== 'production' && process.env.SOCIALMANAGER_SKIP_ENV_FILE !== '1') {
    ensureVar('SOCIALMANAGER_MASTER_KEY', () => crypto.randomBytes(32).toString('hex'));
    ensureVar('AUTH_JWT_SECRET', () => crypto.randomBytes(32).toString('hex'));
    ensureVar('OAUTH_STATE_SECRET', () => crypto.randomBytes(32).toString('hex'));
  }

  if (updates.length > 0) {
    const prefix = content && !content.endsWith('\n') ? '\n' : '';
    fs.writeFileSync(envPath, `${content}${prefix}${updates.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
  }
  return { envPath, addedKeys: updates.map((u) => u.split('=')[0]) };
}

/**
 * Migrates legacy DB-resident EMAIL_ENCRYPTION_SECRET & plaintext tokens to external SOCIALMANAGER_MASTER_KEY (enc_v2).
 * Idempotent and safe to run multiple times without losing existing credentials.
 */
function migrateStoredCredentialsToMasterKey(db) {
  if (!hasMasterKey()) {
    throw new Error('SOCIALMANAGER_MASTER_KEY must be set before migrating stored credentials.');
  }

  const stats = {
    reencryptedSettings: 0,
    reencryptedChannels: 0,
    reencryptedEmailAccounts: 0,
    reencryptedWhatsAppAccounts: 0,
    purgedDbMasterSecret: false
  };

  const legacySecretRow = db.prepare("SELECT value FROM settings WHERE key = 'EMAIL_ENCRYPTION_SECRET'").get();
  const legacyKey = legacySecretRow?.value ? String(legacySecretRow.value).trim() : null;
  const masterKey = (process.env.SOCIALMANAGER_MASTER_KEY || process.env.EMAIL_ENCRYPTION_KEY || '').trim();

  const tryReencryptValue = (rawVal) => {
    if (!rawVal) return { changed: false, value: rawVal };
    const str = String(rawVal);
    if (str.startsWith('enc_v2:')) return { changed: false, value: str };

    if (str.startsWith('enc_v1:')) {
      const candidateKeys = [masterKey, legacyKey].filter(Boolean);
      for (const k of candidateKeys) {
        try {
          const plain = decryptWithExplicitKey(str, k);
          return { changed: true, value: encryptSecret(plain) };
        } catch {}
      }
      return { changed: false, value: str };
    }

    return { changed: true, value: encryptSecret(str) };
  };

  // 1. Encrypt sensitive settings in SQLite
  const settingRows = db.prepare('SELECT key, value FROM settings').all();
  for (const row of settingRows) {
    if (!SECRET_SETTING_KEYS.has(row.key)) continue;
    if (!row.value || String(row.value).trim() === '') continue;
    const next = tryReencryptValue(row.value);
    if (next.changed) {
      db.prepare('UPDATE settings SET value = ?, updated_at = CURRENT_TIMESTAMP WHERE key = ?').run(next.value, row.key);
      stats.reencryptedSettings++;
    }
  }

  // 2. Encrypt channel access_token / refresh_token and remove duplicate raw metadata.apiKey
  const channelRows = db.prepare('SELECT id, access_token, refresh_token, metadata FROM channels').all();
  for (const ch of channelRows) {
    const nextAccess = ch.access_token ? tryReencryptValue(ch.access_token) : { changed: false, value: ch.access_token };
    const nextRefresh = ch.refresh_token ? tryReencryptValue(ch.refresh_token) : { changed: false, value: ch.refresh_token };
    let nextMeta = ch.metadata;
    let metaChanged = false;
    if (ch.metadata) {
      try {
        const parsed = JSON.parse(ch.metadata);
        if (parsed && parsed.apiKey) {
          delete parsed.apiKey;
          nextMeta = JSON.stringify(parsed);
          metaChanged = true;
        }
      } catch {}
    }

    if (nextAccess.changed || nextRefresh.changed || metaChanged) {
      db.prepare('UPDATE channels SET access_token = ?, refresh_token = ?, metadata = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(nextAccess.value, nextRefresh.value, nextMeta, ch.id);
      stats.reencryptedChannels++;
    }
  }

  // 3. Re-encrypt email_accounts secrets from enc_v1 (DB key) -> enc_v2 (external master key)
  try {
    const emailRows = db.prepare('SELECT id, oauth_access_token_enc, oauth_refresh_token_enc, smtp_pass_enc, imap_pass_enc FROM email_accounts').all();
    for (const em of emailRows) {
      const a = tryReencryptValue(em.oauth_access_token_enc);
      const r = tryReencryptValue(em.oauth_refresh_token_enc);
      const s = tryReencryptValue(em.smtp_pass_enc);
      const im = tryReencryptValue(em.imap_pass_enc);
      if (a.changed || r.changed || s.changed || im.changed) {
        db.prepare(`
          UPDATE email_accounts
          SET oauth_access_token_enc = ?, oauth_refresh_token_enc = ?, smtp_pass_enc = ?, imap_pass_enc = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(a.value, r.value, s.value, im.value, em.id);
        stats.reencryptedEmailAccounts++;
      }
    }
  } catch {}

  // 4. Re-encrypt whatsapp_accounts secrets from enc_v1 -> enc_v2
  try {
    const waRows = db.prepare('SELECT id, app_secret_enc, access_token_enc FROM whatsapp_accounts').all();
    for (const wa of waRows) {
      const s = tryReencryptValue(wa.app_secret_enc);
      const t = tryReencryptValue(wa.access_token_enc);
      if (s.changed || t.changed) {
        db.prepare('UPDATE whatsapp_accounts SET app_secret_enc = ?, access_token_enc = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .run(s.value, t.value, wa.id);
        stats.reencryptedWhatsAppAccounts++;
      }
    }
  } catch {}

  // 5. Remove legacy DB-resident encryption secret once transitioned
  if (legacySecretRow) {
    db.prepare("DELETE FROM settings WHERE key = 'EMAIL_ENCRYPTION_SECRET'").run();
    stats.purgedDbMasterSecret = true;
  }

  return stats;
}

module.exports = {
  ensureLocalEnvFile,
  migrateStoredCredentialsToMasterKey
};
