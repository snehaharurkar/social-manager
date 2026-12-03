const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const pgBin = path.join(process.env.LOCALAPPDATA, 'postgres-portable', 'pgsql', 'bin');
const dataDir = path.join(process.env.LOCALAPPDATA, 'postgres-portable', 'pgdata-live');
const logFile = path.join(process.env.LOCALAPPDATA, 'postgres-portable', 'postgres-live.log');
const envPath = path.join(__dirname, '..', '..', '.env');

let envContent = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
const hasDbUrl = /^DATABASE_URL=/m.test(envContent);
let dbPass = '';

if (hasDbUrl) {
  const m = envContent.match(/^DATABASE_URL=postgresql:\/\/[^:]+:([^@]+)@/m);
  if (m) dbPass = decodeURIComponent(m[1]);
}
if (!dbPass) {
  dbPass = crypto.randomBytes(20).toString('hex');
}

const pgExe = (name) => path.join(pgBin, `${name}.exe`);

if (!fs.existsSync(path.join(dataDir, 'PG_VERSION'))) {
  fs.mkdirSync(dataDir, { recursive: true });
  const pwFile = path.join(process.env.TEMP || path.dirname(dataDir), 'pg_init_pw.txt');
  fs.writeFileSync(pwFile, `${dbPass}\n`, 'utf8');
  try {
    execFileSync(pgExe('initdb'), [
      '-D', dataDir,
      '-U', 'socialmanager',
      '--pwfile', pwFile,
      '-A', 'scram-sha-256',
      '-E', 'UTF8',
      '--locale=C'
    ], { stdio: 'inherit' });
  } finally {
    if (fs.existsSync(pwFile)) fs.unlinkSync(pwFile);
  }
}

// Start PostgreSQL if not already running
let running = false;
try {
  execFileSync(pgExe('pg_isready'), ['-h', '127.0.0.1', '-p', '5432', '-U', 'socialmanager'], { stdio: 'ignore' });
  running = true;
} catch {
  running = false;
}

if (!running) {
  execFileSync(pgExe('pg_ctl'), [
    '-D', dataDir,
    '-l', logFile,
    '-o', '-p 5432 -h 127.0.0.1',
    '-w', 'start'
  ], { stdio: 'inherit' });
}

// Create target databases if missing
const pgEnv = { ...process.env, PGPASSWORD: dbPass };
for (const dbName of ['socialmanager', 'socialmanager_test']) {
  try {
    execFileSync(pgExe('psql'), [
      '-h', '127.0.0.1', '-p', '5432', '-U', 'socialmanager', '-d', 'postgres',
      '-tAc', `SELECT 1 FROM pg_database WHERE datname='${dbName}'`
    ], { env: pgEnv, encoding: 'utf8' });
    const exists = execFileSync(pgExe('psql'), [
      '-h', '127.0.0.1', '-p', '5432', '-U', 'socialmanager', '-d', 'postgres',
      '-tAc', `SELECT 1 FROM pg_database WHERE datname='${dbName}'`
    ], { env: pgEnv, encoding: 'utf8' }).trim();
    if (exists !== '1') {
      execFileSync(pgExe('createdb'), ['-h', '127.0.0.1', '-p', '5432', '-U', 'socialmanager', dbName], {
        env: pgEnv,
        stdio: 'inherit'
      });
    }
  } catch (err) {
    console.error(`Failed checking/creating database ${dbName}:`, err.message);
    process.exit(1);
  }
}

if (!hasDbUrl) {
  const prefix = envContent && !envContent.endsWith('\n') ? '\n' : '';
  const dbUrl = `postgresql://socialmanager:${dbPass}@127.0.0.1:5432/socialmanager`;
  const testDbUrl = `postgresql://socialmanager:${dbPass}@127.0.0.1:5432/socialmanager_test`;
  fs.writeFileSync(envPath, `${envContent}${prefix}DATABASE_URL=${dbUrl}\nTEST_DATABASE_URL=${testDbUrl}\n`, { encoding: 'utf8', mode: 0o600 });
}

const ver = execFileSync(pgExe('psql'), [
  '-h', '127.0.0.1', '-p', '5432', '-U', 'socialmanager', '-d', 'socialmanager',
  '-tAc', 'SELECT version()'
], { env: pgEnv, encoding: 'utf8' }).trim();

console.log(JSON.stringify({ success: true, port: 5432, databases: ['socialmanager', 'socialmanager_test'], version: ver }));
