#!/usr/bin/env node
/**
 * READ-ONLY diagnostic for the AI Comment Agent.  Usage:  npm run diagnose:comments
 *
 * Answers "why did Mode 4 not reply to this comment?" from your own PostgreSQL data.
 * It only runs SELECT statements: nothing is written, updated or deleted, and no access tokens
 * or secrets are read.
 */
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
const { Pool } = require('pg');

function short(text, n = 70) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

async function safeQuery(pool, sql, params = []) {
  try {
    return (await pool.query(sql, params)).rows;
  } catch (err) {
    return { error: err.message };
  }
}

function printRows(title, rows) {
  console.log(`\n=== ${title} ===`);
  if (rows && rows.error) {
    console.log(`  (query failed: ${rows.error})`);
    return;
  }
  if (!rows || rows.length === 0) {
    console.log('  (none)');
    return;
  }
  console.table(rows);
}

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is not set in .env');
    process.exit(1);
  }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  await pool.query('SET default_transaction_read_only = on');

  printRows('Schema migrations (latest 3)', await safeQuery(pool,
    `SELECT version, applied_at FROM schema_migrations ORDER BY version DESC LIMIT 3`));

  printRows('Background worker heartbeats (the worker must be running for automatic processing)', await safeQuery(pool,
    `SELECT worker_id, status, last_heartbeat_at, NOW() - last_heartbeat_at AS age
     FROM worker_heartbeats ORDER BY last_heartbeat_at DESC LIMIT 5`));

  printRows('Comment channels and agent settings', await safeQuery(pool,
    `SELECT c.platform, c.display_name, c.status AS channel_status,
            COALESCE(s.autonomy_mode, '(no settings row → approval_required)') AS mode,
            s.emergency_paused AS paused, s.confidence_threshold AS threshold,
            s.max_daily_replies AS daily_max, s.reply_cooldown_seconds AS cooldown_s,
            s.max_comment_age_hours AS max_age_h,
            s.escalation_rules->>'alwaysEscalateMissingKnowledge' AS escalate_missing_kb,
            s.allowed_intents,
            s.last_synced_at, s.last_sync_status, s.last_sync_error,
            to_timestamp(NULLIF(c.token_expires_at, 0) / 1000.0) AS token_expires_at,
            (c.refresh_token IS NOT NULL AND c.refresh_token <> '') AS has_refresh_token
     FROM channels c
     LEFT JOIN comment_agent_settings s ON s.channel_id = c.id AND s.workspace_id = c.workspace_id
     WHERE c.platform IN ('youtube', 'instagram', 'facebook')
     ORDER BY c.platform, c.display_name`));

  printRows('Comment status counts, last 7 days', await safeQuery(pool,
    `SELECT platform, status, COUNT(*)::int AS count
     FROM social_comments
     WHERE created_at >= NOW() - INTERVAL '7 days'
     GROUP BY platform, status ORDER BY platform, count DESC`));

  printRows('Policy decisions and reasons, last 7 days (why replies were or were not sent)', await safeQuery(pool,
    `SELECT e.event_type, r.reason, COUNT(*)::int AS count
     FROM comment_events e
     LEFT JOIN LATERAL jsonb_array_elements_text(COALESCE(e.metadata_json->'reasons', '[]'::jsonb)) AS r(reason) ON TRUE
     WHERE (e.event_type LIKE 'policy_%' OR e.event_type LIKE 'autonomy_reevaluated_%')
       AND e.created_at >= NOW() - INTERVAL '7 days'
     GROUP BY 1, 2 ORDER BY count DESC LIMIT 25`));

  printRows('Latest 20 comments', await safeQuery(pool,
    `SELECT sc.platform, sc.created_at, LEFT(sc.author_name, 20) AS author, sc.is_own_reply AS own,
            LEFT(REGEXP_REPLACE(sc.comment_text, '\\s+', ' ', 'g'), 60) AS comment,
            sc.status, ca.intent, ca.confidence, d.status AS draft_status,
            LEFT(COALESCE(d.failure_reason, sc.last_error, ''), 80) AS error
     FROM social_comments sc
     LEFT JOIN comment_analysis ca ON ca.social_comment_id = sc.id
     LEFT JOIN LATERAL (
       SELECT status, failure_reason FROM comment_reply_drafts
       WHERE social_comment_id = sc.id ORDER BY created_at DESC LIMIT 1
     ) d ON TRUE
     ORDER BY sc.created_at DESC LIMIT 20`));

  printRows('Latest 10 reply delivery failures', await safeQuery(pool,
    `SELECT d.platform, d.status, d.delivery_attempts, d.updated_at, LEFT(d.failure_reason, 120) AS failure_reason
     FROM comment_reply_drafts d
     WHERE d.status IN ('failed', 'delivery_unconfirmed')
     ORDER BY d.updated_at DESC LIMIT 10`));

  printRows('Comment jobs in the last 24h (pg-boss job log)', await safeQuery(pool,
    `SELECT queue_name, status, COUNT(*)::int AS count, MAX(started_at) AS latest,
            LEFT(MAX(error_message), 120) AS sample_error
     FROM job_execution_logs
     WHERE queue_name IN ('social.comment_sync', 'comment.engagement')
       AND started_at >= NOW() - INTERVAL '24 hours'
     GROUP BY 1, 2 ORDER BY 1, 2`));

  await pool.end();
  console.log('\nDone. This script made no changes to the database.');
}

main().catch((err) => {
  console.error('Diagnostic failed:', err.message);
  process.exit(1);
});
