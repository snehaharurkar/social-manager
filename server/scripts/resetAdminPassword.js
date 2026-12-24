// Reset the admin login's password from this computer, without signing in.
// Usage (from the project folder):  npm run admin:reset-password
//   optional:  npm run admin:reset-password -- --username <name>
// It asks for the new password twice (typing is hidden), unlocks the account and
// signs out every existing session. Nothing is printed except the account name.
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const { queryOne, query, withTransaction, closePool } = require('../config/postgres');
const { hashPassword } = require('../middleware/auth');

function argValue(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : '';
}

function validateStrongPassword(pw) {
  if (pw.length < 10 || pw.length > 128) return 'Password must be between 10 and 128 characters.';
  if (!/[A-Z]/.test(pw) || !/[a-z]/.test(pw) || !/\d/.test(pw) || !/[^A-Za-z0-9]/.test(pw)) {
    return 'Password must include uppercase, lowercase, a number, and a special character.';
  }
  return null;
}

function askHidden(label) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      reject(new Error('Run this in a terminal window so the password can be typed.'));
      return;
    }
    process.stdout.write(label);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener('data', onData);
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') { // Ctrl+C
          stdin.setRawMode(false);
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u0008' || ch === '\u007f') {
          if (value.length) { value = value.slice(0, -1); process.stdout.write('\b \b'); }
          continue;
        }
        value += ch;
        process.stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}

async function main() {
  const wanted = argValue('username').trim().toLowerCase();
  let user;
  if (wanted) {
    user = await queryOne(
      'SELECT id, username, status FROM auth_users WHERE LOWER(username) = $1 OR LOWER(email) = $1 LIMIT 1',
      [wanted]
    );
    if (!user) throw new Error(`No account named "${wanted}".`);
  } else {
    const active = await query("SELECT id, username, status FROM auth_users WHERE status = 'active' ORDER BY created_at");
    if (active.length !== 1) {
      throw new Error(`Found ${active.length} active accounts. Run again with --username <name>.`);
    }
    user = active[0];
  }
  if (user.status !== 'active') {
    throw new Error(`Account "${user.username}" is ${user.status}, not the active admin login.`);
  }

  console.log(`Resetting the password for: ${user.username}`);
  const pw1 = await askHidden('New password: ');
  const err = validateStrongPassword(pw1);
  if (err) throw new Error(err);
  const pw2 = await askHidden('Type it again: ');
  if (pw1 !== pw2) throw new Error('The two passwords do not match. Nothing was changed.');

  const hash = await hashPassword(pw1);
  await withTransaction(async (tx) => {
    await tx.execute(
      `UPDATE auth_users
       SET password_hash = $1, password_changed_at = NOW(), failed_attempts = 0, locked_until = NULL, updated_at = NOW()
       WHERE id = $2`,
      [hash, user.id]
    );
    await tx.execute('UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [user.id]);
  });
  console.log('Done. The password was changed and everyone was signed out. Sign in with the new password.');
}

main()
  .catch((e) => {
    console.error(`[ERROR] ${e.message}`);
    process.exitCode = 1;
  })
  .finally(() => closePool().catch(() => {}));
