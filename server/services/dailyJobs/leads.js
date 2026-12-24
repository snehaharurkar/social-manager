/**
 * Sends the daily jobs message to people who have chatted with the workspace's Telegram bots.
 * Telegram only lets a bot message people who started it, so telegram_leads is the full audience.
 * Every chat has its own row per run: a retry repeats only the ones that failed.
 */
const { query, queryOne, execute } = require('../../db');

const PAUSE_MS = 60; // Telegram allows about 30 messages a second per bot
const BLOCKED = /bot was blocked|user is deactivated|chat not found|bot can't initiate/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Private chats of active bots, newest first, one per person, minus opted-out and blocked ones. */
async function listLeadRecipients(workspaceId, limit) {
  return await query(
    `SELECT * FROM (
       SELECT DISTINCT ON (l.chat_id) l.chat_id, l.bot_channel_id, l.first_name, l.last_interaction_at
       FROM telegram_leads l
       JOIN channels c ON c.id = l.bot_channel_id AND c.workspace_id = l.workspace_id
         AND c.platform = 'telegram' AND c.status = 'active'
       WHERE l.workspace_id = $1
         AND l.chat_id ~ '^[0-9]+$'
         AND NOT EXISTS (
           SELECT 1 FROM telegram_leads o
           WHERE o.workspace_id = l.workspace_id AND o.chat_id = l.chat_id AND o.daily_jobs_opt_out_at IS NOT NULL)
         AND NOT EXISTS (
           SELECT 1 FROM daily_jobs_lead_sends s
           WHERE s.workspace_id = l.workspace_id AND s.chat_id = l.chat_id AND s.status = 'blocked'
             AND s.updated_at > NOW() - INTERVAL '30 days')
       ORDER BY l.chat_id, l.last_interaction_at DESC NULLS LAST
     ) people
     ORDER BY last_interaction_at DESC NULLS LAST
     LIMIT $2`,
    [workspaceId, limit]
  );
}

async function sendWithFloodWait(send, args) {
  try {
    return await send(args);
  } catch (err) {
    const wait = String(err.message).match(/retry after (\d+)/i);
    if (!wait || Number(wait[1]) > 120) throw err;
    await sleep((Number(wait[1]) + 1) * 1000);
    return await send(args);
  }
}

async function deliverTelegramLeads(run, { maxPerRun }, content, deps = {}) {
  const send = deps.sendTelegramText || require('../telegram').sendRichTelegramMessage;
  const recipients = await listLeadRecipients(run.workspace_id, maxPerRun);
  if (!recipients.length) return { status: 'skipped', detail: 'No Telegram leads to message yet.' };

  for (const lead of recipients) {
    const claimed = await queryOne(
      `INSERT INTO daily_jobs_lead_sends (run_id, workspace_id, bot_channel_id, chat_id) VALUES ($1, $2, $3, $4)
       ON CONFLICT (run_id, chat_id) DO UPDATE SET status = 'sending', error = NULL, updated_at = NOW()
         WHERE daily_jobs_lead_sends.status = 'failed'
       RETURNING id`,
      [run.id, run.workspace_id, lead.bot_channel_id, lead.chat_id]
    );
    if (!claimed) continue; // already messaged in this run

    let status = 'sent';
    let error = null;
    let sentParts = 0;
    const name = String(lead.first_name || '').trim();
    try {
      for (const [i, text] of content.telegramLeadMessages.entries()) {
        await sendWithFloodWait(send, {
          chatId: lead.chat_id,
          botChannelId: lead.bot_channel_id,
          messageType: 'text',
          content: i === 0 ? `Hi${name ? ` ${name}` : ''}!\n\n${text}` : text,
          disableLinkPreview: true,
          senderName: 'Daily Jobs',
          workspaceId: run.workspace_id
        });
        sentParts++;
        await sleep(deps.leadPauseMs ?? PAUSE_MS);
      }
    } catch (err) {
      error = String(err.message || err).slice(0, 500);
      // Once part of the list arrived, a retry would repeat it, so the chat counts as sent.
      if (sentParts === 0) status = BLOCKED.test(error) ? 'blocked' : 'failed';
    }
    await execute('UPDATE daily_jobs_lead_sends SET status = $2, error = $3, updated_at = NOW() WHERE id = $1', [claimed.id, status, error]);
  }

  const counts = Object.fromEntries(
    (await query('SELECT status, COUNT(*)::int AS c FROM daily_jobs_lead_sends WHERE run_id = $1 GROUP BY status', [run.id])).map((r) => [r.status, r.c])
  );
  const parts = [`${counts.sent || 0} leads messaged`];
  if (counts.blocked) parts.push(`${counts.blocked} have blocked the bot`);
  if (counts.failed) {
    const sample = await queryOne("SELECT error FROM daily_jobs_lead_sends WHERE run_id = $1 AND status = 'failed' LIMIT 1", [run.id]);
    parts.push(`${counts.failed} failed (${sample?.error || 'unknown error'})`);
  }
  // A few failed chats do not fail the run: those people get the next day's message.
  const status = counts.sent ? 'sent' : counts.failed ? 'failed' : 'skipped';
  return { status, detail: `${parts.join(', ')}.` };
}

/** /stopjobs and /startjobs from a lead's chat. */
async function setLeadOptOut(workspaceId, chatId, optedOut) {
  await execute(
    `UPDATE telegram_leads SET daily_jobs_opt_out_at = ${optedOut ? 'NOW()' : 'NULL'}, updated_at = NOW()
     WHERE workspace_id = $1 AND chat_id = $2`,
    [workspaceId, String(chatId)]
  );
}

module.exports = { listLeadRecipients, deliverTelegramLeads, setLeadOptOut };
