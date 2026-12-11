const path = require('node:path');
const { Client } = require('pg');
const { sanitizeForLogs } = require('../services/cryptoVault');

function parseTargetFromEnv({ fromTestVars = false } = {}) {
  if (fromTestVars) {
    const host = (process.env.SM_TEST_PGHOST || '127.0.0.1').trim();
    const port = Number(process.env.SM_TEST_PGPORT || 5432);
    const database = (process.env.SM_TEST_PGDATABASE || 'socialmanager').trim();
    const user = (process.env.SM_TEST_PGUSER || 'postgres').trim();
    const password = process.env.SM_TEST_PGPASSWORD || '';
    const ssl = String(process.env.SM_TEST_PGSSL || '').toLowerCase() === 'true';
    return {
      host,
      port,
      database,
      user,
      password,
      ssl,
      connectionString: `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(database)}`
    };
  }

  if (process.env.SOCIALMANAGER_SKIP_ENV_FILE !== 'true') {
    require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
  }

  const { resolveConnectionString } = require('../config/postgres');
  const connStr = resolveConnectionString();
  const useSsl =
    String(process.env.PGSSL || '').toLowerCase() === 'true' ||
    String(process.env.DATABASE_SSL || '').toLowerCase() === 'true';

  let host = process.env.PGHOST || '127.0.0.1';
  let port = Number(process.env.PGPORT || 5432);
  let database = process.env.PGDATABASE || 'socialmanager';
  let user = process.env.PGUSER || 'socialmanager';

  try {
    const parsed = new URL(connStr);
    host = parsed.hostname || host;
    port = Number(parsed.port || port || 5432);
    database = decodeURIComponent(parsed.pathname.replace(/^\//, '')) || database;
    user = decodeURIComponent(parsed.username || user);
  } catch {
    // Keep defaults if custom connection string format
  }

  return {
    host,
    port,
    database,
    user,
    ssl: useSsl,
    connectionString: connStr
  };
}

function buildClientConfig(target, overrideDb = null) {
  const sslOpt = target.ssl
    ? { rejectUnauthorized: process.env.PGSSL_REJECT_UNAUTHORIZED !== 'false' }
    : undefined;

  if (overrideDb) {
    const url = new URL(target.connectionString);
    url.pathname = `/${encodeURIComponent(overrideDb)}`;
    return {
      connectionString: url.toString(),
      connectionTimeoutMillis: 5000,
      ssl: sslOpt
    };
  }

  return {
    connectionString: target.connectionString,
    connectionTimeoutMillis: 5000,
    ssl: sslOpt
  };
}

async function probeDatabase(target) {
  const client = new Client(buildClientConfig(target));
  try {
    await client.connect();
    const res = await client.query('SELECT current_database() AS db, version() AS ver');
    return {
      ok: true,
      host: target.host,
      port: target.port,
      database: res.rows[0]?.db || target.database,
      user: target.user,
      version: res.rows[0]?.ver || ''
    };
  } finally {
    await client.end().catch(() => {});
  }
}

async function createDatabaseIfMissing(target) {
  const maintenanceClient = new Client(buildClientConfig(target, 'postgres'));
  try {
    await maintenanceClient.connect();
    const existsRes = await maintenanceClient.query(
      'SELECT 1 FROM pg_database WHERE datname = $1',
      [target.database]
    );
    if (existsRes.rowCount === 0) {
      const safeIdent = `"${String(target.database).replace(/"/g, '""')}"`;
      await maintenanceClient.query(`CREATE DATABASE ${safeIdent}`);
      return true;
    }
    return false;
  } finally {
    await maintenanceClient.end().catch(() => {});
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const fromTestVars = args.has('--from-env-vars');
  const allowCreateDb = args.has('--create-db-if-missing');
  const target = parseTargetFromEnv({ fromTestVars });

  try {
    const result = await probeDatabase(target);
    console.log(JSON.stringify(result));
    process.exit(0);
  } catch (err) {
    if (allowCreateDb && err && err.code === '3D000' && target.database) {
      try {
        const created = await createDatabaseIfMissing(target);
        const result = await probeDatabase(target);
        console.log(JSON.stringify({ ...result, createdDatabase: created }));
        process.exit(0);
      } catch (createErr) {
        console.log(
          JSON.stringify({
            ok: false,
            host: target.host,
            port: target.port,
            database: target.database,
            code: createErr?.code || 'CREATE_DB_FAILED',
            error: sanitizeForLogs(createErr?.message || 'Could not create database')
          })
        );
        process.exit(1);
      }
    }

    console.log(
      JSON.stringify({
        ok: false,
        host: target.host,
        port: target.port,
        database: target.database,
        code: err?.code || 'CONNECTION_FAILED',
        error: sanitizeForLogs(err?.message || 'Unable to connect to PostgreSQL')
      })
    );
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  parseTargetFromEnv,
  probeDatabase,
  createDatabaseIfMissing
};
