const path = require('node:path');
const readline = require('node:readline');
if (process.env.SOCIALMANAGER_SKIP_ENV_FILE !== 'true') {
  require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
}

const { queryOne, withTransaction, closePool } = require('../config/postgres');
const { runMigrations } = require('../db/migrator');
const { seedWorkspaceDefaults, DEFAULT_WORKSPACE_ID } = require('../db');
const { hashPassword, ROLE_UUIDS, logAuthAudit } = require('../middleware/auth');

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = 'true';
      }
    }
  }
  return args;
}

function promptQuestion(rl, label, { hidden = false } = {}) {
  return new Promise((resolve) => {
    if (!hidden) {
      rl.question(label, (ans) => resolve(ans));
      return;
    }
    const onData = (char) => {
      const s = String(char);
      if (s === '\r' || s === '\n' || s === '\u0004') {
        process.stdin.removeListener('data', onData);
      } else {
        process.stdout.write('\x1B[2K\x1B[200D' + label);
      }
    };
    process.stdin.on('data', onData);
    rl.question(label, (ans) => {
      process.stdin.removeListener('data', onData);
      process.stdout.write('\n');
      resolve(ans);
    });
  });
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  await runMigrations();

  let email = (args.email || process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  let username = (args.username || process.env.ADMIN_USERNAME || '').trim().toLowerCase();
  let displayName = (args.name || process.env.ADMIN_NAME || 'Global Super Administrator').trim();
  let password = (args.password || process.env.ADMIN_PASSWORD || '').trim();

  if (!email || !password) {
    if (!process.stdin.isTTY) {
      console.error('Missing required credentials. Provide --email and --password (or set ADMIN_EMAIL and ADMIN_PASSWORD env vars).');
      process.exit(1);
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (!email) email = (await promptQuestion(rl, 'Super-Admin Email: ')).trim().toLowerCase();
      if (!username) username = (await promptQuestion(rl, `Username [${email.split('@')[0] || 'admin'}]: `)).trim().toLowerCase();
      if (!args.name && !process.env.ADMIN_NAME) {
        const enteredName = (await promptQuestion(rl, `Display Name [${displayName}]: `)).trim();
        if (enteredName) displayName = enteredName;
      }
      if (!password) password = (await promptQuestion(rl, 'Password (min 10 chars, mixed case + number + symbol): ', { hidden: true })).trim();
    } finally {
      rl.close();
    }
  }

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    console.error('Valid email address is required.');
    process.exit(1);
  }
  if (!username) {
    username = email.split('@')[0].replace(/[^a-z0-9_.-]/g, '').slice(0, 32) || 'admin';
  }
  if (!password || password.length < 10) {
    console.error('Password must be at least 10 characters.');
    process.exit(1);
  }

  const passwordHash = await hashPassword(password);

  const result = await withTransaction(async (tx) => {
    await tx.execute(
      `INSERT INTO workspaces (id, slug, name, plan, status)
       VALUES ($1, 'default', 'Default Workspace', 'pro', 'active')
       ON CONFLICT (id) DO NOTHING`,
      [DEFAULT_WORKSPACE_ID]
    );

    const existing = await tx.queryOne(
      'SELECT id, username, email FROM auth_users WHERE LOWER(email) = LOWER($1) OR LOWER(username) = LOWER($2) LIMIT 1',
      [email, username]
    );

    if (existing) {
      const updated = await tx.queryOne(
        `UPDATE auth_users
         SET email = COALESCE(email, $1),
             display_name = $2,
             password_hash = $3,
             password_changed_at = NOW(),
             email_verified = TRUE,
             email_verified_at = COALESCE(email_verified_at, NOW()),
             is_super_admin = TRUE,
             status = 'active',
             failed_attempts = 0,
             locked_until = NULL,
             updated_at = NOW()
         WHERE id = $4
         RETURNING id, username, email, display_name, workspace_id, is_super_admin`,
        [email, displayName, passwordHash, existing.id]
      );
      await tx.execute(
        `INSERT INTO workspace_members (workspace_id, user_id, role_id, role_name, status)
         VALUES ($1, $2, $3, 'owner', 'active')
         ON CONFLICT (workspace_id, user_id) DO UPDATE SET role_id = excluded.role_id, role_name = 'owner', status = 'active'`,
        [DEFAULT_WORKSPACE_ID, updated.id, ROLE_UUIDS.owner]
      );
      return { action: 'promoted', user: updated };
    }

    const created = await tx.queryOne(
      `INSERT INTO auth_users (
         username, email, display_name, role, workspace_id, password_hash, status,
         email_verified, email_verified_at, is_super_admin
       )
       VALUES ($1, $2, $3, 'owner', $4, $5, 'active', TRUE, NOW(), TRUE)
       RETURNING id, username, email, display_name, workspace_id, is_super_admin`,
      [username, email, displayName, DEFAULT_WORKSPACE_ID, passwordHash]
    );
    await tx.execute(
      `UPDATE workspaces SET owner_user_id = COALESCE(owner_user_id, $1) WHERE id = $2`,
      [created.id, DEFAULT_WORKSPACE_ID]
    );
    await tx.execute(
      `INSERT INTO workspace_members (workspace_id, user_id, role_id, role_name, status)
       VALUES ($1, $2, $3, 'owner', 'active')`,
      [DEFAULT_WORKSPACE_ID, created.id, ROLE_UUIDS.owner]
    );
    return { action: 'created', user: created };
  });

  await seedWorkspaceDefaults(DEFAULT_WORKSPACE_ID);
  await logAuthAudit({
    userId: result.user.id,
    workspaceId: DEFAULT_WORKSPACE_ID,
    eventType: 'super_admin_bootstrap',
    status: 'success',
    email: result.user.email,
    metadata: { source: 'cli', action: result.action }
  });

  console.log(JSON.stringify({
    success: true,
    action: result.action,
    user: {
      id: result.user.id,
      username: result.user.username,
      email: result.user.email,
      displayName: result.user.display_name,
      workspaceId: result.user.workspace_id,
      isSuperAdmin: result.user.is_super_admin
    }
  }, null, 2));
}

main()
  .then(async () => {
    await closePool();
    process.exit(0);
  })
  .catch(async (err) => {
    console.error('[bootstrapAdmin] Error:', err?.message || err);
    try { await closePool(); } catch {}
    process.exit(1);
  });
