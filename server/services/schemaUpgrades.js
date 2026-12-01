const { db, getSetting, setSetting } = require('../db');

let initialized = false;

/**
 * Ensures all tables, columns, and default configuration required for
 * multi-platform publishing overrides, Telegram AI Bot & interactive builder,
 * scheduled Telegram messages, and event-triggered notifications exist.
 * Safe and idempotent to call multiple times.
 */
function ensureExtendedSchema() {
  if (initialized) return;
  initialized = true;

  const safeAlter = (sql) => {
    try {
      db.exec(sql);
    } catch {
      // Column likely already exists
    }
  };

  // 1. Channels custom label & Scheduled Posts platform-specific fields
  safeAlter('ALTER TABLE channels ADD COLUMN custom_label TEXT');
  safeAlter('ALTER TABLE scheduled_posts ADD COLUMN hashtags TEXT');
  safeAlter('ALTER TABLE scheduled_posts ADD COLUMN link_url TEXT');
  safeAlter('ALTER TABLE scheduled_posts ADD COLUMN platform_meta_json TEXT');

  // 2. Telegram Messages / Leads / Scheduled / Broadcasts multi-bot enhancements
  safeAlter("ALTER TABLE telegram_messages ADD COLUMN message_type TEXT DEFAULT 'text'");
  safeAlter('ALTER TABLE telegram_messages ADD COLUMN media_url TEXT');
  safeAlter('ALTER TABLE telegram_messages ADD COLUMN reply_markup_json TEXT');
  safeAlter('ALTER TABLE telegram_messages ADD COLUMN ai_generated INTEGER DEFAULT 0');
  safeAlter('ALTER TABLE telegram_messages ADD COLUMN model_used TEXT');
  safeAlter('ALTER TABLE telegram_messages ADD COLUMN escalated_reason TEXT');
  safeAlter('ALTER TABLE telegram_messages ADD COLUMN bot_channel_id TEXT');

  safeAlter('ALTER TABLE telegram_leads ADD COLUMN bot_paused INTEGER DEFAULT 0');
  safeAlter('ALTER TABLE telegram_leads ADD COLUMN tags TEXT');
  safeAlter('ALTER TABLE telegram_leads ADD COLUMN notes TEXT');
  safeAlter('ALTER TABLE telegram_leads ADD COLUMN bot_channel_id TEXT');

  // Migrate telegram_leads from chat_id UNIQUE to per-(bot_channel_id, chat_id) uniqueness if still old schema
  try {
    const leadsMeta = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='telegram_leads'").get();
    if (leadsMeta && /chat_id\s+TEXT\s+UNIQUE/i.test(leadsMeta.sql)) {
      db.exec('BEGIN TRANSACTION');
      db.exec(`
        CREATE TABLE telegram_leads_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          chat_id TEXT NOT NULL,
          bot_channel_id TEXT DEFAULT '',
          username TEXT,
          first_name TEXT,
          last_name TEXT,
          source TEXT DEFAULT 'bot_direct',
          status TEXT DEFAULT 'new',
          tags TEXT DEFAULT 'lead',
          notes TEXT,
          bot_paused INTEGER DEFAULT 0,
          last_interaction_at DATETIME,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO telegram_leads_new (id, chat_id, bot_channel_id, username, first_name, last_name, source, status, tags, notes, bot_paused, last_interaction_at, created_at, updated_at)
        SELECT id, chat_id, COALESCE(bot_channel_id, ''), username, first_name, last_name, source, status, tags, notes, COALESCE(bot_paused, 0), last_interaction_at, created_at, updated_at FROM telegram_leads;
        DROP TABLE telegram_leads;
        ALTER TABLE telegram_leads_new RENAME TO telegram_leads;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_tg_leads_bot_chat ON telegram_leads(bot_channel_id, chat_id);
      `);
      db.exec('COMMIT');
    } else {
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_tg_leads_bot_chat ON telegram_leads(bot_channel_id, chat_id)');
    }
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    console.warn('[SchemaUpgrades] telegram_leads migration warning:', err.message);
  }

  // 2b. Multiple Telegram Channels / Groups Registry
  db.exec(`
    CREATE TABLE IF NOT EXISTS telegram_destinations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      dest_type TEXT DEFAULT 'channel',
      bot_channel_id TEXT NOT NULL,
      title TEXT,
      username TEXT,
      can_post INTEGER DEFAULT 1,
      member_status TEXT,
      status TEXT DEFAULT 'active',
      last_error TEXT,
      is_active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(bot_channel_id, chat_id)
    )
  `);

  // 3. Telegram Commands Registry (scoped per bot or global when bot_channel_id = '')
  db.exec(`
    CREATE TABLE IF NOT EXISTS telegram_commands (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_channel_id TEXT DEFAULT '',
      command TEXT NOT NULL,
      description TEXT NOT NULL,
      response_text TEXT NOT NULL,
      reply_markup_json TEXT,
      is_active INTEGER DEFAULT 1,
      sort_order INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  safeAlter("ALTER TABLE telegram_commands ADD COLUMN bot_channel_id TEXT DEFAULT ''");

  try {
    const cmdMeta = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='telegram_commands'").get();
    if (cmdMeta && /command\s+TEXT\s+UNIQUE/i.test(cmdMeta.sql)) {
      db.exec('BEGIN TRANSACTION');
      db.exec(`
        CREATE TABLE telegram_commands_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          bot_channel_id TEXT DEFAULT '',
          command TEXT NOT NULL,
          description TEXT NOT NULL,
          response_text TEXT NOT NULL,
          reply_markup_json TEXT,
          is_active INTEGER DEFAULT 1,
          sort_order INTEGER DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO telegram_commands_new (id, bot_channel_id, command, description, response_text, reply_markup_json, is_active, sort_order, created_at, updated_at)
        SELECT id, COALESCE(bot_channel_id, ''), command, description, response_text, reply_markup_json, is_active, sort_order, created_at, updated_at FROM telegram_commands;
        DROP TABLE telegram_commands;
        ALTER TABLE telegram_commands_new RENAME TO telegram_commands;
      `);
      db.exec('COMMIT');
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_tg_commands_bot_cmd ON telegram_commands(bot_channel_id, command)');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    console.warn('[SchemaUpgrades] telegram_commands migration warning:', err.message);
  }

  // 4. Scheduled Telegram Messages (Text, Media, Interactive Buttons, Polls, Quizzes)
  db.exec(`
    CREATE TABLE IF NOT EXISTS telegram_scheduled_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_channel_id TEXT,
      destination_id INTEGER,
      title TEXT,
      chat_id TEXT NOT NULL,
      message_type TEXT NOT NULL DEFAULT 'text',
      content TEXT,
      media_url TEXT,
      link_url TEXT,
      disable_link_preview INTEGER DEFAULT 0,
      reply_markup_json TEXT,
      poll_config_json TEXT,
      scheduled_at DATETIME NOT NULL,
      repeat_interval TEXT DEFAULT 'none',
      status TEXT DEFAULT 'pending',
      sent_at DATETIME,
      last_error TEXT,
      retry_count INTEGER DEFAULT 0,
      telegram_message_id TEXT,
      dispatch_key TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  safeAlter('ALTER TABLE telegram_scheduled_messages ADD COLUMN bot_channel_id TEXT');
  safeAlter('ALTER TABLE telegram_scheduled_messages ADD COLUMN destination_id INTEGER');

  // 5. Telegram Broadcasts Log
  db.exec(`
    CREATE TABLE IF NOT EXISTS telegram_broadcasts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_channel_id TEXT,
      destination_ids_json TEXT,
      title TEXT,
      audience TEXT DEFAULT 'all',
      message_type TEXT DEFAULT 'text',
      content TEXT,
      media_url TEXT,
      link_url TEXT,
      reply_markup_json TEXT,
      poll_config_json TEXT,
      total_targets INTEGER DEFAULT 0,
      delivered_count INTEGER DEFAULT 0,
      failed_count INTEGER DEFAULT 0,
      status TEXT DEFAULT 'completed',
      results_json TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  safeAlter('ALTER TABLE telegram_broadcasts ADD COLUMN bot_channel_id TEXT');
  safeAlter('ALTER TABLE telegram_broadcasts ADD COLUMN destination_ids_json TEXT');

  // 6. Automated Event-Triggered Telegram Notification Rules & Logs
  db.exec(`
    CREATE TABLE IF NOT EXISTS telegram_notification_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      event_type TEXT NOT NULL,
      description TEXT,
      chat_id TEXT,
      template TEXT NOT NULL,
      is_enabled INTEGER DEFAULT 1,
      include_link_preview INTEGER DEFAULT 0,
      trigger_count INTEGER DEFAULT 0,
      last_triggered_at DATETIME,
      last_status TEXT,
      last_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS telegram_notification_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rule_id INTEGER,
      event_type TEXT NOT NULL,
      chat_id TEXT,
      message_text TEXT,
      payload_json TEXT,
      status TEXT NOT NULL,
      error_message TEXT,
      telegram_message_id TEXT,
      event_dedup_key TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Seed default commands if empty
  const cmdCount = db.prepare('SELECT COUNT(*) as c FROM telegram_commands').get().c;
  if (cmdCount === 0) {
    const insertCmd = db.prepare(`
      INSERT INTO telegram_commands (command, description, response_text, reply_markup_json, is_active, sort_order)
      VALUES (?, ?, ?, ?, 1, ?)
    `);
    insertCmd.run(
      'start',
      'Start conversation & view welcome menu',
      'Welcome to {brand_name}! Ask me any question in natural language, or choose an option below to get started.',
      JSON.stringify({
        type: 'inline',
        rows: [
          [{ text: 'Ask a Question', callback_data: 'cmd_help' }],
          [{ text: 'Talk to a Human', callback_data: 'cmd_human' }]
        ]
      }),
      1
    );
    insertCmd.run(
      'help',
      'Show available commands and how I can assist',
      'Here is what I can help with:\n• Answer questions using our knowledge base\n• Share product, pricing, and booking info\n• Connect you with a human team member (/human)\n\nAvailable commands:\n{commands_list}',
      null,
      2
    );
    insertCmd.run(
      'human',
      'Request handoff to a human support agent',
      'Connecting you with our support team now. Please share your question or contact details and someone will follow up shortly.',
      null,
      3
    );
  }

  // Seed default Telegram event notification rules if empty
  const notifCount = db.prepare('SELECT COUNT(*) as c FROM telegram_notification_rules').get().c;
  if (notifCount === 0) {
    const insertRule = db.prepare(`
      INSERT INTO telegram_notification_rules (name, event_type, description, chat_id, template, is_enabled)
      VALUES (?, ?, ?, '', ?, ?)
    `);
    insertRule.run(
      'New Lead Captured Alert',
      'new_lead',
      'Notify your team chat whenever a new lead registers or is captured across any channel.',
      '🆕 <b>New Lead Captured</b>\nName: {name}\nSource: {source}\nContact: {contact}\nTime: {timestamp}',
      1
    );
    insertRule.run(
      'Post Failed Alert',
      'post_failed',
      'Immediate Telegram alert when a scheduled or multi-platform post fails to publish.',
      '⚠️ <b>Post Publishing Failed</b>\nPlatform: {platform}\nChannel: {channel}\nTitle: {title}\nError: {error}',
      1
    );
    insertRule.run(
      'Post Published Confirmation',
      'post_published',
      'Confirmation alert when content publishes successfully.',
      '✅ <b>Post Published</b>\nPlatform: {platform}\nChannel: {channel}\nTitle: {title}\nURL: {url}',
      0
    );
    insertRule.run(
      'Calling Campaign Outcome',
      'calling_outcome',
      'Summary alert when an AI outbound call completes or captures an interested lead.',
      '📞 <b>AI Call Outcome</b>\nLead: {name} ({phone})\nStatus: {status}\nSummary: {summary}',
      1
    );
    insertRule.run(
      'Integration & Sync Alert',
      'integration_alert',
      'Alert on token expiration, webhook errors, or integration health warnings.',
      '🔌 <b>Integration Alert</b>\nService: {service}\nStatus: {status}\nDetails: {message}',
      1
    );
    insertRule.run(
      'Form or Webhook Submission',
      'form_submission',
      'Send form, webhook, or custom external app events directly to Telegram.',
      '📩 <b>New Submission ({event_name})</b>\nFrom: {name}\nDetails: {details}',
      1
    );
  }

  // Seed default Telegram bot customization settings if absent
  const defaults = {
    TELEGRAM_BOT_PERSONALITY: 'Helpful, knowledgeable, concise assistant representing the brand.',
    TELEGRAM_BOT_STYLE: 'conversational',
    TELEGRAM_BOT_FALLBACK: 'Thanks for your message! I am not 100% sure about that detail yet — would you like me to connect you with a human team member?',
    TELEGRAM_BOT_WELCOME: 'Hi there! Welcome to our Telegram assistant. Ask any question below or type /help to see commands.',
    TELEGRAM_AI_PROVIDER: 'auto',
    TELEGRAM_AI_MODEL: '',
    TELEGRAM_HUMAN_HANDOFF_KEYWORDS: 'human,agent,support,representative,help me,call me,complaint,refund',
    TELEGRAM_HUMAN_HANDOFF_MESSAGE: 'I have flagged this conversation for a human team member. Someone will assist you shortly!',
    TELEGRAM_LAST_UPDATE_ID: '0'
  };

  for (const [k, v] of Object.entries(defaults)) {
    if (!getSetting(k)) {
      setSetting(k, v);
    }
  }

  // Backfill existing Telegram bot's channel target into telegram_destinations once if empty
  try {
    const destCount = db.prepare('SELECT COUNT(*) as c FROM telegram_destinations').get().c;
    if (destCount === 0) {
      const tgBots = db.prepare("SELECT * FROM channels WHERE platform = 'telegram'").all();
      const globalChan = (getSetting('TELEGRAM_CHANNEL_ID') || '').trim();
      for (const bot of tgBots) {
        let meta = {};
        try { meta = JSON.parse(bot.metadata || '{}'); } catch {}
        const chatTarget = (meta.targetChatId || (bot.platform_id && bot.platform_id !== meta.botId ? bot.platform_id : '') || globalChan || '').trim();
        if (chatTarget && (/^-100\d+/.test(chatTarget) || chatTarget.startsWith('@') || /^-?\d+$/.test(chatTarget))) {
          db.prepare(`
            INSERT OR IGNORE INTO telegram_destinations (label, chat_id, dest_type, bot_channel_id, title, can_post, status)
            VALUES (?, ?, ?, ?, ?, 1, 'active')
          `).run(
            `${bot.display_name} Channel`,
            chatTarget,
            chatTarget.startsWith('-100') || chatTarget.startsWith('@') ? 'channel' : 'group',
            bot.id,
            meta.channelTitle || chatTarget
          );
        }
      }
    }
  } catch (err) {
    console.warn('[SchemaUpgrades] telegram_destinations backfill warning:', err.message);
  }
}

module.exports = {
  ensureExtendedSchema
};
