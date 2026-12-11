const { Pool, types } = require('pg');
const { sanitizeForLogs } = require('../services/cryptoVault');

// Preserve exact JS numeric semantics for BIGINT (OID 20) and NUMERIC (OID 1700)
types.setTypeParser(20, (val) => (val === null ? null : Number(val)));
types.setTypeParser(1700, (val) => (val === null ? null : Number(val)));

let sharedPool = null;
let activeConnectionString = null;

function resolveConnectionString() {
  if (process.env.DATABASE_URL && process.env.DATABASE_URL.trim()) {
    return process.env.DATABASE_URL.trim();
  }
  const host = process.env.PGHOST || '127.0.0.1';
  const port = process.env.PGPORT || '5432';
  const dbName = process.env.PGDATABASE || 'socialmanager';
  const user = process.env.PGUSER || 'socialmanager';
  const pass = process.env.PGPASSWORD || '';
  if (pass) {
    return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}/${dbName}`;
  }
  return `postgresql://${encodeURIComponent(user)}@${host}:${port}/${dbName}`;
}

function getPool() {
  const connStr = resolveConnectionString();
  if (sharedPool && activeConnectionString === connStr) {
    return sharedPool;
  }
  if (sharedPool && activeConnectionString !== connStr) {
    // Swap pool cleanly when test suite switches DATABASE_URL
    sharedPool.end().catch(() => {});
    sharedPool = null;
  }

  const useSsl = String(process.env.PGSSL || '').toLowerCase() === 'true'
    || String(process.env.DATABASE_SSL || '').toLowerCase() === 'true';

  sharedPool = new Pool({
    connectionString: connStr,
    max: Number(process.env.PG_POOL_MAX || 20),
    idleTimeoutMillis: Number(process.env.PG_IDLE_TIMEOUT_MS || 30000),
    connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS || 5000),
    ssl: useSsl ? { rejectUnauthorized: process.env.PGSSL_REJECT_UNAUTHORIZED !== 'false' } : undefined
  });

  sharedPool.on('error', (err) => {
    console.error('[Postgres Pool Error]:', sanitizeForLogs(err?.message || 'Unexpected pool error'));
  });

  activeConnectionString = connStr;
  return sharedPool;
}

async function query(sql, params = []) {
  const pool = getPool();
  const res = await pool.query(sql, params);
  return res.rows;
}

async function queryOne(sql, params = []) {
  const pool = getPool();
  const res = await pool.query(sql, params);
  return res.rows[0] || null;
}

async function execute(sql, params = []) {
  const pool = getPool();
  return await pool.query(sql, params);
}

/**
 * Executes a callback inside an ACID PostgreSQL transaction with automatic rollback on failure.
 */
async function withTransaction(fn) {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const tx = {
      query: async (sql, params = []) => (await client.query(sql, params)).rows,
      queryOne: async (sql, params = []) => (await client.query(sql, params)).rows[0] || null,
      execute: async (sql, params = []) => await client.query(sql, params),
      client
    };
    const out = await fn(tx);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {}
    throw err;
  } finally {
    client.release();
  }
}

async function dbHealthCheck() {
  const start = process.hrtime.bigint();
  try {
    const pool = getPool();
    const res = await pool.query('SELECT 1 AS ok, NOW() AS server_time');
    const latencyMs = Number((process.hrtime.bigint() - start) / 1_000_000n);
    return {
      ok: res.rows[0]?.ok === 1,
      latencyMs,
      serverTime: res.rows[0]?.server_time || null,
      pool: {
        totalCount: pool.totalCount,
        idleCount: pool.idleCount,
        waitingCount: pool.waitingCount
      }
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Number((process.hrtime.bigint() - start) / 1_000_000n),
      error: sanitizeForLogs(err?.message || 'Database unreachable')
    };
  }
}

async function closePool() {
  if (sharedPool) {
    const p = sharedPool;
    sharedPool = null;
    activeConnectionString = null;
    await p.end();
  }
}

/**
 * Safely parses JSONB (returned as JS object by node-postgres) OR legacy serialized JSON strings.
 */
function parseJsonField(val, fallback = {}) {
  if (val === null || val === undefined || val === '') return fallback;
  if (typeof val === 'object') return val;
  try {
    return JSON.parse(String(val));
  } catch {
    return fallback;
  }
}

module.exports = {
  resolveConnectionString,
  getPool,
  query,
  queryOne,
  execute,
  withTransaction,
  dbHealthCheck,
  closePool,
  parseJsonField
};
