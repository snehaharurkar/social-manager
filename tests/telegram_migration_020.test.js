// Verifies migration 020 is additive and keeps existing Telegram data intact.
const fs = require('node:fs');
const path = require('node:path');
const { query, queryOne, execute, closePool } = require('../server/config/postgres');
const { resetTestDatabase } = require('./helpers/testHarness');
const { DEFAULT_WORKSPACE_ID } = require('../server/db');

const SQL = fs.readFileSync(path.join(__dirname, '..', 'server', 'db', 'migrations', '020_telegram_shared_kb_multi_bot.sql'), 'utf8');

describe('migration 020 (shared KB + multi-bot Telegram)', () => {
  beforeAll(async () => { await resetTestDatabase(); });
  afterAll(async () => { await closePool(); });

  it('pins the oldest active bot as default alert bot, keeps every existing row, and is safe to re-run', async () => {
    const ws = DEFAULT_WORKSPACE_ID;
    await execute(`DELETE FROM settings WHERE workspace_id = $1 AND key = 'TELEGRAM_DEFAULT_BOT_ID'`, [ws]);
    await execute(
      `INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, access_token, metadata, status, created_at)
       VALUES ('tg_bot_personal', $1, 'telegram', '1', 'Personal', 'enc-token-a', '{"lastUpdateId": 4242, "aiConfig": {"personality": "Mine"}}'::jsonb, 'active', NOW() - INTERVAL '30 days'),
              ('tg_bot_company', $1, 'telegram', '2', 'Company', 'enc-token-b', '{"lastUpdateId": 17}'::jsonb, 'active', NOW())`,
      [ws]
    );
    await execute(`INSERT INTO telegram_leads (workspace_id, chat_id, bot_channel_id, first_name) VALUES ($1, '500', 'tg_bot_personal', 'Old Lead')`, [ws]);
    await execute(
      `INSERT INTO telegram_notification_rules (workspace_id, name, event_type, chat_id, template) VALUES ($1, 'Old rule', 'new_lead', '-100', 'x')`,
      [ws]
    );
    const before = {
      channels: await query('SELECT id, access_token, metadata FROM channels ORDER BY id'),
      leads: await query('SELECT * FROM telegram_leads ORDER BY id'),
      rules: await query('SELECT id, name, chat_id, template FROM telegram_notification_rules ORDER BY id')
    };

    await execute(SQL);
    await execute(SQL); // idempotent

    const setting = await queryOne(`SELECT value FROM settings WHERE workspace_id = $1 AND key = 'TELEGRAM_DEFAULT_BOT_ID'`, [ws]);
    expect(setting.value).toBe('tg_bot_personal');
    expect(await query('SELECT id, access_token, metadata FROM channels ORDER BY id')).toEqual(before.channels);
    expect(await query('SELECT * FROM telegram_leads ORDER BY id')).toEqual(before.leads);
    expect(await query('SELECT id, name, chat_id, template FROM telegram_notification_rules ORDER BY id')).toEqual(before.rules);
    const rule = await queryOne('SELECT bot_channel_id FROM telegram_notification_rules LIMIT 1');
    expect(rule.bot_channel_id).toBeNull();

    // An existing explicit choice is never overwritten.
    await execute(`UPDATE settings SET value = 'tg_bot_company' WHERE workspace_id = $1 AND key = 'TELEGRAM_DEFAULT_BOT_ID'`, [ws]);
    await execute(SQL);
    expect((await queryOne(`SELECT value FROM settings WHERE workspace_id = $1 AND key = 'TELEGRAM_DEFAULT_BOT_ID'`, [ws])).value).toBe('tg_bot_company');
  });
});
