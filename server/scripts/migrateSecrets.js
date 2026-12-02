const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });

const { ensureLocalEnvFile, migrateStoredCredentialsToMasterKey } = require('../services/secretMigration');

const envRes = ensureLocalEnvFile(path.join(__dirname, '../..'));
const { db } = require('../db');

const stats = migrateStoredCredentialsToMasterKey(db);

console.log(JSON.stringify({
  success: true,
  envAddedKeys: envRes.addedKeys,
  migration: stats
}, null, 2));
