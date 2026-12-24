/**
 * Sends the job list on WhatsApp for free: only to people who wrote to the business number in the
 * last 24 hours, because WhatsApp needs a paid template for everyone else. Meta gives each number
 * 1,000 free replies a month (since 1 October 2026), so all replies count towards a monthly cap.
 * STOP opts a person out (handled in whatsapp.js).
 */
const { query, queryOne } = require('../../db');

const PAUSE_MS = 200;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listWhatsAppRecipients(workspaceId, accountId) {
  return await query(
    `SELECT phone_number, name FROM whatsapp_contacts
     WHERE workspace_id = $1 AND account_id = $2
       AND COALESCE(opt_in_status, 'opted_in') <> 'opted_out'
       AND last_inbound_at > NOW() - INTERVAL '23 hours 45 minutes'
     ORDER BY last_inbound_at DESC`,
    [workspaceId, accountId]
  );
}

async function repliesThisMonth(workspaceId, accountId) {
  const row = await queryOne(
    `SELECT COUNT(*)::int AS c FROM whatsapp_messages
     WHERE workspace_id = $1 AND account_id = $2 AND direction = 'outbound'
       AND message_type <> 'template' AND status <> 'failed'
       AND created_at >= date_trunc('month', NOW() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata'`,
    [workspaceId, accountId]
  );
  return row?.c || 0;
}

async function deliverWhatsApp(run, { monthlyLimit }, content, files, { canSendImage = () => true, ...deps } = {}) {
  const send = deps.sendWhatsApp || require('../whatsapp').sendRichWhatsAppMessage;
  const accounts = await query("SELECT id, connection_type FROM whatsapp_accounts WHERE workspace_id = $1 AND status = 'active' ORDER BY id", [run.workspace_id]);
  if (!accounts.length) return { status: 'skipped', detail: 'WhatsApp is not connected yet.' };

  let people = 0;
  let sent = 0;
  let failed = 0;
  let held = 0;
  let lastError = '';
  for (const account of accounts) {
    const recipients = await listWhatsAppRecipients(run.workspace_id, account.id);
    const withImage = Boolean(files.image) && canSendImage(account);
    const perPerson = content.whatsappMessages.length + (withImage ? 1 : 0);
    let left = monthlyLimit - (await repliesThisMonth(run.workspace_id, account.id));
    for (const person of recipients) {
      people++;
      if (left < perPerson) { held++; continue; }
      const base = { accountId: account.id, toPhone: person.phone_number, enforce24hWindow: true, senderName: 'Daily Jobs', workspaceId: run.workspace_id };
      // clientMsgId makes a retried run skip what this person already got.
      const id = `daily_jobs_${run.id}_${account.id}_${person.phone_number}`;
      if (withImage) {
        try {
          await send({ ...base, messageType: 'image', content: content.headline, mediaUrl: files.image.url, mediaMime: 'image/png', clientMsgId: `${id}_image` });
          left--;
        } catch (err) {
          lastError = err.message; // the job list still goes out as text
        }
      }
      try {
        for (const [i, text] of content.whatsappMessages.entries()) {
          await send({ ...base, messageType: 'text', content: text, clientMsgId: `${id}_${i}` });
          left--;
          await sleep(deps.leadPauseMs ?? PAUSE_MS);
        }
        sent++;
      } catch (err) {
        failed++;
        lastError = err.message;
      }
    }
  }
  if (!people) return { status: 'skipped', detail: 'Nobody wrote to your WhatsApp number in the last 24 hours, so there was no one to message for free.' };
  const parts = [`${sent} people messaged`];
  if (held) parts.push(`${held} held back to stay inside the free monthly limit`);
  if (failed) parts.push(`${failed} failed (${lastError})`);
  return { status: sent ? 'sent' : failed ? 'failed' : 'skipped', detail: `${parts.join(', ')}.` };
}

module.exports = { listWhatsAppRecipients, repliesThisMonth, deliverWhatsApp };
