require('dotenv').config({ path: require('node:path').join(__dirname, '../../.env') });
const path = require('node:path');
const { ensureLocalEnvFile, migrateStoredCredentialsToMasterKey } = require('../services/secretMigration');
const { closePool } = require('../config/postgres');

(async () => {
  try {
    const envRes = ensureLocalEnvFile(path.join(__dirname, '../..'));
    const stats = await migrateStoredCredentialsToMasterKey();
    console.log('[migrateSecrets] Completed successfully:', JSON.stringify({ addedEnvKeys: envRes.addedKeys, ...stats }));
  } finally {
    await closePool();
  }
})();
