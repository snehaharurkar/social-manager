const { queryOne, execute, getSetting, setSetting } = require('../db');
const { DEFAULT_WORKSPACE_ID, getCurrentWorkspaceId } = require('./requestContext');

const seededWorkspaces = new Set();

/**
 * Ensures initial Telegram commands, notification rules, and defaults are seeded for a workspace.
 * Database tables/columns are managed exclusively by PostgreSQL versioned migrations.
 */
async function ensureExtendedSchema(workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  if (seededWorkspaces.has(wsId)) return;

  try {
    const cmdRow = await queryOne(
      'SELECT COUNT(*)::int AS c FROM telegram_commands WHERE workspace_id = $1',
      [wsId]
    );
    if (Number(cmdRow?.c || 0) === 0) {
      const insertSql = `
        INSERT INTO telegram_commands (workspace_id, bot_channel_id, command, description, response_text, reply_markup_json, is_active, sort_order)
        VALUES ($1, '', $2, $3, $4, $5::jsonb, 1, $6)
        ON CONFLICT (workspace_id, bot_channel_id, command) DO NOTHING
      `;
      await execute(insertSql, [
        wsId,
        'start',
        'Start interacting with our AI assistant',
        'Hello {name}! Welcome to {bot_name}. Send any question and I will respond right away, or tap an option below.',
        JSON.stringify({
          type: 'inline',
          rows: [
            [{ text: 'Ask a Question', callback_data: 'cmd_help' }],
            [{ text: 'Talk to a Human', callback_data: 'cmd_human' }]
          ]
        }),
        1
      ]);
      await execute(insertSql, [
        wsId,
        'help',
        'Show available commands and how I can assist',
        'Here is what I can help with:\n• Answer questions using our knowledge base\n• Share product, pricing, and booking info\n• Connect you with a human team member (/human)\n\nAvailable commands:\n{commands_list}',
        null,
        2
      ]);
      await execute(insertSql, [
        wsId,
        'human',
        'Request handoff to a human support agent',
        'Connecting you with our support team now. Please share your question or contact details and someone will follow up shortly.',
        null,
        3
      ]);
    }

    const notifRow = await queryOne(
      'SELECT COUNT(*)::int AS c FROM telegram_notification_rules WHERE workspace_id = $1',
      [wsId]
    );
    if (Number(notifRow?.c || 0) === 0) {
      const ruleSql = `
        INSERT INTO telegram_notification_rules (workspace_id, name, event_type, description, chat_id, template, is_enabled)
        VALUES ($1, $2, $3, $4, '', $5, $6)
      `;
      await execute(ruleSql, [wsId, 'New Lead Captured Alert', 'new_lead', 'Notify your team chat whenever a new lead registers or is captured across any channel.', '🆕 <b>New Lead Captured</b>\nName: {name}\nSource: {source}\nContact: {contact}\nTime: {timestamp}', 1]);
      await execute(ruleSql, [wsId, 'Post Failed Alert', 'post_failed', 'Immediate Telegram alert when a scheduled or multi-platform post fails to publish.', '⚠️ <b>Post Publishing Failed</b>\nPlatform: {platform}\nChannel: {channel}\nTitle: {title}\nError: {error}', 1]);
      await execute(ruleSql, [wsId, 'Post Published Confirmation', 'post_published', 'Confirmation alert when content publishes successfully.', '✅ <b>Post Published</b>\nPlatform: {platform}\nChannel: {channel}\nTitle: {title}\nURL: {url}', 0]);
      await execute(ruleSql, [wsId, 'Calling Campaign Outcome', 'calling_outcome', 'Summary alert when an AI outbound call completes or captures an interested lead.', '📞 <b>AI Call Outcome</b>\nLead: {name} ({phone})\nStatus: {status}\nSummary: {summary}', 1]);
      await execute(ruleSql, [wsId, 'Integration & Sync Alert', 'integration_alert', 'Alert on token expiration, webhook errors, or integration health warnings.', '🔌 <b>Integration Alert</b>\nService: {service}\nStatus: {status}\nDetails: {message}', 1]);
      await execute(ruleSql, [wsId, 'Form or Webhook Submission', 'form_submission', 'Send form, webhook, or custom external app events directly to Telegram.', '📩 <b>New Submission ({event_name})</b>\nFrom: {name}\nDetails: {details}', 1]);
    }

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
      const existing = await getSetting(k, wsId);
      if (!existing) {
        await setSetting(k, v, wsId);
      }
    }

    seededWorkspaces.add(wsId);
  } catch (err) {
    console.warn('[SchemaUpgrades] Seed warning:', err.message);
  }
}

module.exports = {
  DEFAULT_WORKSPACE_ID,
  ensureExtendedSchema
};
