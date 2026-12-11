const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { getPool } = require('../config/postgres');
const { logger } = require('../services/logger');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');
const MIGRATION_LOCK_KEY = 92847102; // Fixed advisory lock ID for schema migrations

let migrationsAppliedForConn = null;

function computeChecksum(sql) {
  return crypto.createHash('sha256').update(sql, 'utf8').digest('hex');
}

function listMigrationFiles() {
  if (!fs.existsSync(MIGRATIONS_DIR)) return [];
  return fs.readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d+_.*\.sql$/i.test(f))
    .sort()
    .map((filename) => {
      const fullPath = path.join(MIGRATIONS_DIR, filename);
      const sql = fs.readFileSync(fullPath, 'utf8');
      return {
        version: filename.replace(/\.sql$/i, ''),
        filename,
        sql,
        checksum: computeChecksum(sql)
      };
    });
}

async function runMigrations({ force = false } = {}) {
  const pool = getPool();
  const connKey = `${pool.options?.connectionString || 'default'}`;
  if (!force && migrationsAppliedForConn === connKey) {
    return { applied: [], skipped: [], alreadyInitialized: true };
  }

  const client = await pool.connect();
  const applied = [];
  const skipped = [];

  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const existingRows = (await client.query('SELECT version, checksum FROM schema_migrations')).rows;
    const existingMap = new Map(existingRows.map((r) => [r.version, r.checksum]));

    const files = listMigrationFiles();
    for (const mig of files) {
      const prevChecksum = existingMap.get(mig.version);
      if (prevChecksum) {
        if (prevChecksum !== mig.checksum) {
          throw new Error(
            `Migration checksum mismatch for ${mig.version}: stored=${prevChecksum.slice(0, 12)}, file=${mig.checksum.slice(0, 12)}. Create a new migration instead of modifying applied SQL.`
          );
        }
        skipped.push(mig.version);
        continue;
      }

      await client.query('BEGIN');
      try {
        await client.query(mig.sql);
        await client.query(
          'INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
          [mig.version, mig.filename, mig.checksum]
        );
        await client.query('COMMIT');
        applied.push(mig.version);
        logger.info('migration_applied', { version: mig.version, filename: mig.filename });
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${mig.filename} failed: ${err.message}`);
      }
    }

    migrationsAppliedForConn = connKey;
    return { applied, skipped, alreadyInitialized: false };
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
    } catch {}
    client.release();
  }
}

module.exports = {
  runMigrations,
  listMigrationFiles
};

if (require.main === module) {
  if (process.env.SOCIALMANAGER_SKIP_ENV_FILE !== 'true') {
    require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
  }
  const { closePool } = require('../config/postgres');
  runMigrations()
    .then(async (result) => {
      console.log(JSON.stringify({ success: true, ...result }));
      await closePool();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('[Migrator] Failed to apply database migrations:', err?.message || err);
      try {
        await closePool();
      } catch {}
      process.exit(1);
    });
}
