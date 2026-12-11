const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const { withTransaction, query, closePool, dbHealthCheck } = require('../config/postgres');
const { runMigrations } = require('../db/migrator');
const { logger } = require('../services/logger');

const DEFAULT_WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';
const ADMIN_ROLE_ID = '10000000-0000-4000-8000-000000000001';
const OPERATOR_ROLE_ID = '10000000-0000-4000-8000-000000000002';
const VIEWER_ROLE_ID = '10000000-0000-4000-8000-000000000003';

const ROLE_ID_BY_NAME = {
  admin: ADMIN_ROLE_ID,
  operator: OPERATOR_ROLE_ID,
  viewer: VIEWER_ROLE_ID
};

// Explicit parent-first ordering respecting ALL PostgreSQL foreign-key dependencies
const ORDERED_TABLES = [
  'settings',
  'auth_users',
  'auth_sessions',
  'channels',
  'rules',
  'automation_executions',
  'scheduled_posts',
  'comments',
  'activity_logs',
  'brand_knowledge',
  'notifications',
  'calling_campaigns',
  'calling_leads',
  'call_logs',
  'do_not_contact',
  'instagram_leads',
  'instagram_messages',
  'telegram_destinations',
  'telegram_commands',
  'telegram_leads',
  'telegram_messages',
  'telegram_broadcasts',
  'telegram_scheduled_messages',
  'telegram_notification_rules',
  'telegram_notification_logs',
  'webhook_replay_events',
  'email_accounts',
  'email_contacts',
  'email_contact_lists',
  'email_contact_list_members',
  'email_segments',
  'email_templates',
  'email_campaigns',
  'email_campaign_recipients',
  'email_messages',
  'email_automations',
  'email_automation_runs',
  'email_sequences',
  'email_sequence_steps',
  'email_sequence_enrollments',
  'email_event_rules',
  'email_followup_rules',
  'email_suppressions',
  'email_tasks',
  'email_delivery_logs',
  'email_audit_logs',
  'email_oauth_states',
  'whatsapp_accounts',
  'whatsapp_contacts',
  'whatsapp_messages',
  'whatsapp_lists',
  'whatsapp_list_members',
  'whatsapp_segments',
  'whatsapp_templates',
  'whatsapp_campaigns',
  'whatsapp_campaign_recipients',
  'whatsapp_scheduled_messages',
  'whatsapp_knowledge_sources',
  'whatsapp_conversation_notes',
  'whatsapp_workflows',
  'whatsapp_workflow_runs',
  'whatsapp_followup_sequences',
  'whatsapp_followup_enrollments',
  'whatsapp_flows',
  'whatsapp_flow_submissions',
  'whatsapp_ecommerce_events',
  'whatsapp_automation_logs',
  'whatsapp_webhook_events'
];

const JSONB_COLUMNS_BY_TABLE = {
  channels: new Set(['metadata']),
  rules: new Set(['conditions_json', 'actions_json']),
  scheduled_posts: new Set(['platform_meta_json']),
  notifications: new Set(['metadata_json']),
  calling_leads: new Set(['custom_fields']),
  telegram_commands: new Set(['reply_markup_json']),
  telegram_messages: new Set(['reply_markup_json']),
  telegram_broadcasts: new Set(['reply_markup_json', 'poll_config_json', 'results_json', 'destination_ids_json']),
  telegram_scheduled_messages: new Set(['reply_markup_json', 'poll_config_json']),
  telegram_notification_logs: new Set(['payload_json']),
  email_accounts: new Set(['metadata_json']),
  email_contacts: new Set(['tags_json', 'custom_fields_json']),
  email_segments: new Set(['rules_json']),
  email_templates: new Set(['blocks_json', 'brand_config_json']),
  email_campaigns: new Set(['segment_rules_json']),
  email_campaign_recipients: new Set(['variables_json']),
  email_messages: new Set(['to_json', 'cc_json', 'bcc_json', 'attachments_json', 'labels_json', 'ai_extracted_json']),
  email_automations: new Set(['trigger_config_json', 'nodes_json', 'edges_json']),
  email_automation_runs: new Set(['context_json', 'log_json']),
  email_sequence_steps: new Set(['condition_json']),
  email_event_rules: new Set(['conditions_json']),
  email_followup_rules: new Set(['conditions_json']),
  email_delivery_logs: new Set(['metadata_json']),
  whatsapp_accounts: new Set(['business_profile_json', 'ai_config_json', 'welcome_config_json', 'messaging_settings_json', 'ecommerce_config_json']),
  whatsapp_contacts: new Set(['custom_fields_json', 'list_ids_json']),
  whatsapp_messages: new Set(['interactive_json']),
  whatsapp_segments: new Set(['rules_json']),
  whatsapp_templates: new Set(['buttons_json', 'variables_json', 'components_json']),
  whatsapp_campaigns: new Set(['template_params_json', 'interactive_json', 'audience_filter_json', 'excluded_contact_ids_json']),
  whatsapp_scheduled_messages: new Set(['recipients_json', 'interactive_json', 'template_params_json']),
  whatsapp_workflows: new Set(['trigger_config_json', 'nodes_json', 'edges_json']),
  whatsapp_workflow_runs: new Set(['context_json', 'step_history_json']),
  whatsapp_followup_sequences: new Set(['steps_json']),
  whatsapp_followup_enrollments: new Set(['context_json']),
  whatsapp_flows: new Set(['flow_json']),
  whatsapp_flow_submissions: new Set(['response_json']),
  whatsapp_ecommerce_events: new Set(['payload_json'])
};

function parseTimestamp(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') {
    const ms = val > 1e12 ? val : val * 1000;
    return new Date(ms).toISOString();
  }
  const str = String(val).trim();
  if (/^\d+$/.test(str)) {
    const num = Number(str);
    return new Date(num > 1e12 ? num : num * 1000).toISOString();
  }
  // Convert SQLite 'YYYY-MM-DD HH:MM:SS' (stored in UTC) safely to ISO-8601 UTC
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(str)) {
    return `${str.replace(' ', 'T')}Z`;
  }
  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function parseJsonValue(raw, colName) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'object') return JSON.stringify(raw);
  try {
    const parsed = JSON.parse(String(raw));
    return JSON.stringify(parsed);
  } catch {
    // Preserve unparseable raw strings wrapped cleanly as JSON string or empty fallback
    if (colName && /tags|list|ids|steps|nodes|edges|recipients|params|buttons|variables|components|to_|cc_|bcc_|labels|attachments|log_|history/i.test(colName)) {
      return JSON.stringify([]);
    }
    return JSON.stringify({});
  }
}

function deterministicUuid(seed) {
  const hash = crypto.createHash('sha256').update(String(seed)).digest();
  hash[6] = (hash[6] & 0x0f) | 0x40;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.slice(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function inferMediaType(filename) {
  const ext = path.extname(filename).toLowerCase();
  if (['.mp4', '.mov', '.avi', '.mkv', '.webm', '.m4v'].includes(ext)) return 'video';
  if (['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext)) return 'image';
  if (['.xlsx', '.xls', '.csv', '.pdf', '.doc', '.docx'].includes(ext)) return 'document';
  return 'other';
}

function createSqliteBackup(sqlitePath, backupDir) {
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const destPath = path.join(backupDir, `sqlite-pre-pg-${stamp}.db`);
  const src = new DatabaseSync(sqlitePath);
  src.exec(`VACUUM INTO '${destPath.replace(/\\/g, '/')}'`);
  src.close();
  const chk = new DatabaseSync(destPath);
  const res = chk.prepare('PRAGMA integrity_check').get();
  chk.close();
  if (res.integrity_check !== 'ok') {
    throw new Error(`SQLite backup integrity check failed: ${JSON.stringify(res)}`);
  }
  return destPath;
}

async function getPgColumnMetadata(tx, tableName) {
  const rows = await tx.query(
    `SELECT column_name, data_type, udt_name
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1`,
    [tableName]
  );
  const map = new Map();
  for (const r of rows) {
    map.set(r.column_name, r);
  }
  return map;
}

async function migrateSqliteToPostgres({
  sqlitePath = path.join(__dirname, '..', '..', 'data', 'app.db'),
  uploadsDir = path.join(__dirname, '..', '..', 'uploads'),
  backupDir = 'D:\\social-manager-backups\\pre-pg-migration',
  skipBackup = false,
  resetTargetTables = false
} = {}) {
  if (!fs.existsSync(sqlitePath)) {
    throw new Error(`SQLite database not found at: ${sqlitePath}`);
  }

  const backupPath = skipBackup ? null : createSqliteBackup(sqlitePath, backupDir);
  await runMigrations();

  const sqlite = new DatabaseSync(sqlitePath, { readOnly: true });
  const userUuidMap = new Map(); // legacy user id -> deterministic UUID
  const validIdsByTable = new Map(); // track valid PKs for FK sanitization
  const report = {
    backupPath,
    workspaceId: DEFAULT_WORKSPACE_ID,
    tablesMigrated: 0,
    totalSqliteRows: 0,
    totalPostgresRows: 0,
    mediaAssetsRegistered: 0,
    fkAdjustments: [],
    mismatches: []
  };

  try {
    await withTransaction(async (tx) => {
      if (resetTargetTables) {
        const reverseTables = [...ORDERED_TABLES].reverse();
        for (const t of reverseTables) {
          await tx.execute(`DELETE FROM "${t}"`);
        }
        await tx.execute('DELETE FROM workspace_members');
      }

      // Ensure Default Workspace exists
      await tx.execute(
        `INSERT INTO workspaces (id, slug, name, plan, status)
         VALUES ($1, 'default', 'Default Workspace', 'pro', 'active')
         ON CONFLICT (id) DO NOTHING`,
        [DEFAULT_WORKSPACE_ID]
      );

      for (const table of ORDERED_TABLES) {
        const exists = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(table);
        if (!exists) continue;

        const pgCols = await getPgColumnMetadata(tx, table);
        const sqliteRows = sqlite.prepare(`SELECT * FROM "${table}"`).all();
        report.totalSqliteRows += sqliteRows.length;

        // Special handling: auth_users maps TEXT id -> UUID + populates workspace_members
        if (table === 'auth_users') {
          const validUsers = new Set();
          for (const row of sqliteRows) {
            const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(row.id))
              ? String(row.id)
              : deterministicUuid(`user:${row.id}`);
            userUuidMap.set(String(row.id), uuid);
            validUsers.add(uuid);

            const roleName = ROLE_ID_BY_NAME[row.role] ? row.role : 'operator';
            const roleId = ROLE_ID_BY_NAME[roleName];

            await tx.execute(
              `INSERT INTO auth_users (
                id, legacy_id, username, display_name, role, workspace_id,
                password_hash, status, failed_attempts, locked_until, last_login_at,
                created_at, updated_at
              ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
              ON CONFLICT (username) DO UPDATE SET
                legacy_id = COALESCE(auth_users.legacy_id, excluded.legacy_id),
                display_name = excluded.display_name,
                password_hash = excluded.password_hash,
                status = excluded.status,
                updated_at = excluded.updated_at`,
              [
                uuid,
                String(row.id),
                row.username,
                row.display_name,
                roleName,
                DEFAULT_WORKSPACE_ID,
                row.password_hash,
                row.status || 'active',
                Number(row.failed_attempts || 0),
                parseTimestamp(row.locked_until),
                parseTimestamp(row.last_login_at),
                parseTimestamp(row.created_at) || new Date().toISOString(),
                parseTimestamp(row.updated_at) || new Date().toISOString()
              ]
            );

            await tx.execute(
              `INSERT INTO workspace_members (workspace_id, user_id, role_id, role_name, status)
               VALUES ($1, $2, $3, $4, 'active')
               ON CONFLICT (workspace_id, user_id) DO NOTHING`,
              [DEFAULT_WORKSPACE_ID, uuid, roleId, roleName]
            );
          }
          validIdsByTable.set('auth_users', validUsers);
          report.tablesMigrated++;
          continue;
        }

        // Special handling: auth_sessions maps user_id & session id -> UUID
        if (table === 'auth_sessions') {
          for (const row of sqliteRows) {
            const sessUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(row.id))
              ? String(row.id)
              : deterministicUuid(`session:${row.id}`);
            const mappedUserUuid = userUuidMap.get(String(row.user_id));
            if (!mappedUserUuid) continue;
            await tx.execute(
              `INSERT INTO auth_sessions (
                id, legacy_id, user_id, role, workspace_id, expires_at, revoked_at, ip_address, user_agent, created_at
              ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
              ON CONFLICT (legacy_id) DO NOTHING`,
              [
                sessUuid,
                String(row.id),
                mappedUserUuid,
                row.role || 'operator',
                DEFAULT_WORKSPACE_ID,
                parseTimestamp(row.expires_at) || new Date(Date.now() + 86400000).toISOString(),
                parseTimestamp(row.revoked_at),
                row.ip_address || null,
                row.user_agent || null,
                parseTimestamp(row.created_at) || new Date().toISOString()
              ]
            );
          }
          report.tablesMigrated++;
          continue;
        }

        const insertedIds = new Set();
        const jsonCols = JSONB_COLUMNS_BY_TABLE[table] || new Set();

        for (const row of sqliteRows) {
          const colsToInsert = [];
          const vals = [];

          if (pgCols.has('workspace_id') && row.workspace_id === undefined) {
            colsToInsert.push('workspace_id');
            vals.push(DEFAULT_WORKSPACE_ID);
          }

          for (const [col, rawVal] of Object.entries(row)) {
            if (!pgCols.has(col)) continue;
            const colMeta = pgCols.get(col);
            let finalVal = rawVal;

            if (col === 'workspace_id') {
              finalVal = DEFAULT_WORKSPACE_ID;
            } else if (jsonCols.has(col) || colMeta.data_type === 'jsonb') {
              finalVal = parseJsonValue(rawVal, col);
            } else if (colMeta.data_type === 'timestamp with time zone') {
              finalVal = parseTimestamp(rawVal);
            } else if (colMeta.data_type === 'bigint' || colMeta.data_type === 'integer') {
              finalVal = rawVal === null || rawVal === undefined || rawVal === '' ? null : Number(rawVal);
            }

            // Sanitize orphan foreign-key pointers cleanly so PG FK integrity holds 100%
            if (table === 'calling_leads' && col === 'campaign_id' && finalVal !== null) {
              const valid = validIdsByTable.get('calling_campaigns');
              if (valid && !valid.has(Number(finalVal))) {
                report.fkAdjustments.push({ table, rowId: row.id, col, clearedValue: finalVal });
                finalVal = null;
              }
            }
            if (table === 'automation_executions' && col === 'rule_id' && finalVal !== null) {
              const valid = validIdsByTable.get('rules');
              if (valid && !valid.has(Number(finalVal))) {
                report.fkAdjustments.push({ table, rowId: row.id, col, clearedValue: finalVal });
                finalVal = null;
              }
            }
            if (table === 'call_logs' && col === 'lead_id' && finalVal !== null) {
              const valid = validIdsByTable.get('calling_leads');
              if (valid && !valid.has(Number(finalVal))) {
                report.fkAdjustments.push({ table, rowId: row.id, col, clearedValue: finalVal });
                finalVal = null;
              }
            }
            if (table === 'call_logs' && col === 'campaign_id' && finalVal !== null) {
              const valid = validIdsByTable.get('calling_campaigns');
              if (valid && !valid.has(Number(finalVal))) {
                report.fkAdjustments.push({ table, rowId: row.id, col, clearedValue: finalVal });
                finalVal = null;
              }
            }
            if (table === 'telegram_scheduled_messages' && col === 'destination_id' && finalVal !== null) {
              const valid = validIdsByTable.get('telegram_destinations');
              if (valid && !valid.has(Number(finalVal))) {
                report.fkAdjustments.push({ table, rowId: row.id, col, clearedValue: finalVal });
                finalVal = null;
              }
            }
            if (table === 'telegram_notification_logs' && col === 'rule_id' && finalVal !== null) {
              const valid = validIdsByTable.get('telegram_notification_rules');
              if (valid && !valid.has(Number(finalVal))) {
                report.fkAdjustments.push({ table, rowId: row.id, col, clearedValue: finalVal });
                finalVal = null;
              }
            }

            colsToInsert.push(`"${col}"`);
            vals.push(finalVal);
          }

          if (row.id !== undefined && row.id !== null) {
            insertedIds.add(typeof row.id === 'number' ? Number(row.id) : row.id);
          }

          const placeholders = colsToInsert.map((c, idx) => {
            const rawName = c.replaceAll('"', '');
            return jsonCols.has(rawName) ? `$${idx + 1}::jsonb` : `$${idx + 1}`;
          });

          const sql = `INSERT INTO "${table}" (${colsToInsert.join(', ')}) VALUES (${placeholders.join(', ')}) ON CONFLICT DO NOTHING`;
          await tx.execute(sql, vals);
        }

        validIdsByTable.set(table, insertedIds);

        // Advance BIGSERIAL sequence cleanly so future inserts never collide
        if (pgCols.has('id') && (pgCols.get('id').data_type === 'bigint' || pgCols.get('id').data_type === 'integer')) {
          await tx.execute(
            `SELECT setval(pg_get_serial_sequence($1, 'id'), COALESCE((SELECT MAX(id) FROM "${table}"), 1), COALESCE((SELECT MAX(id) IS NOT NULL FROM "${table}"), false))`,
            [table]
          );
        }

        report.tablesMigrated++;
      }

      // Register existing uploaded files in media_assets if absent
      if (uploadsDir && fs.existsSync(uploadsDir)) {
        const walk = (dirPath, prefix = '') => {
          const entries = fs.readdirSync(dirPath, { withFileTypes: true });
          for (const entry of entries) {
            if (entry.name === '.gitkeep') continue;
            const full = path.join(dirPath, entry.name);
            const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
              walk(full, rel);
            } else {
              mediaFiles.push({ full, rel, name: entry.name });
            }
          }
        };
        const mediaFiles = [];
        walk(uploadsDir);
        for (const mf of mediaFiles) {
          const stat = fs.statSync(mf.full);
          const storageKey = `uploads/${mf.rel}`;
          const publicUrl = `/uploads/${mf.rel}`;
          const mediaType = inferMediaType(mf.name);
          const mimeMap = {
            '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
            '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
            '.webp': 'image/webp', '.gif': 'image/gif',
            '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            '.csv': 'text/csv', '.pdf': 'application/pdf'
          };
          const mimeType = mimeMap[path.extname(mf.name).toLowerCase()] || 'application/octet-stream';
          const ins = await tx.execute(
            `INSERT INTO media_assets (
              workspace_id, storage_driver, storage_key, public_url,
              original_name, mime_type, media_type, size_bytes
            ) VALUES ($1, 'local', $2, $3, $4, $5, $6, $7)
            ON CONFLICT (storage_key) DO NOTHING`,
            [DEFAULT_WORKSPACE_ID, storageKey, publicUrl, mf.name, mimeType, mediaType, stat.size]
          );
          if (ins.rowCount > 0) report.mediaAssetsRegistered++;
        }
      }
    });

    // Strict Row-Count & Integrity Validation outside transaction (after COMMIT)
    for (const table of ORDERED_TABLES) {
      const exists = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(table);
      if (!exists) continue;
      const sqliteCount = Number(sqlite.prepare(`SELECT COUNT(*) as c FROM "${table}"`).get().c);
      const pgRow = await query(`SELECT COUNT(*) as c FROM "${table}"`);
      const pgCount = Number(pgRow[0]?.c || 0);
      report.totalPostgresRows += pgCount;
      if (sqliteCount !== pgCount) {
        report.mismatches.push({ table, sqliteCount, pgCount });
      }
    }

    const fkIntegrity = await query(`
      SELECT
        (SELECT COUNT(*) FROM channels WHERE workspace_id IS NULL) AS null_channels_ws,
        (SELECT COUNT(*) FROM scheduled_posts WHERE workspace_id IS NULL) AS null_posts_ws,
        (SELECT COUNT(*) FROM calling_leads l LEFT JOIN calling_campaigns c ON l.campaign_id = c.id WHERE l.campaign_id IS NOT NULL AND c.id IS NULL) AS broken_calling_fks,
        (SELECT COUNT(*) FROM workspace_members m LEFT JOIN auth_users u ON m.user_id = u.id WHERE u.id IS NULL) AS broken_member_fks
    `);

    report.integrityChecks = fkIntegrity[0];
    report.verified = report.mismatches.length === 0
      && report.integrityChecks.null_channels_ws === 0
      && report.integrityChecks.null_posts_ws === 0
      && report.integrityChecks.broken_calling_fks === 0
      && report.integrityChecks.broken_member_fks === 0;

    return report;
  } finally {
    sqlite.close();
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const reset = args.includes('--reset');
  const skipBackup = args.includes('--skip-backup');
  const verifyOnly = args.includes('--verify-only');

  (async () => {
    try {
      const health = await dbHealthCheck();
      if (!health.ok) {
        throw new Error(`PostgreSQL unreachable: ${health.error}`);
      }
      if (verifyOnly) {
        await runMigrations();
        console.log(JSON.stringify({ success: true, health }, null, 2));
        return;
      }
      const res = await migrateSqliteToPostgres({ resetTargetTables: reset, skipBackup });
      console.log(JSON.stringify({ success: res.verified, report: res }, null, 2));
      if (!res.verified) {
        process.exitCode = 1;
      }
    } catch (err) {
      logger.error('sqlite_to_pg_migration_failed', { error: err.message });
      console.error(err);
      process.exitCode = 1;
    } finally {
      await closePool();
    }
  })();
}

module.exports = {
  ORDERED_TABLES,
  DEFAULT_WORKSPACE_ID,
  createSqliteBackup,
  migrateSqliteToPostgres
};
