const { query, queryOne, execute, parseJsonField, createNotification, getSetting } = require('../db');
const { getCurrentWorkspaceId } = require('./requestContext');
const { filterContactsBySegment, isEmailSuppressed, isValidEmailAddress } = require('./emailContacts');
const { sendEmailMessage, resolveEmailAccount, logEmailAudit } = require('./emailService');
const { enqueueJob } = require('../jobs/boss');
const { QUEUES } = require('../jobs/queues');

async function prepareCampaignRecipients(campaignId, explicitEmails = null, workspaceId = null) {
  const campaign = workspaceId
    ? await queryOne('SELECT * FROM email_campaigns WHERE id = $1 AND workspace_id = $2', [campaignId, workspaceId])
    : await queryOne('SELECT * FROM email_campaigns WHERE id = $1', [campaignId]);
  if (!campaign) throw new Error('Campaign not found');
  const wsId = campaign.workspace_id;

  let contacts = [];
  const hasExplicitSelection = Array.isArray(explicitEmails);
  if (hasExplicitSelection) {
    const seenEmails = new Set();
    for (const item of explicitEmails) {
      const email = String(typeof item === 'string' ? item : item?.email || '').trim().toLowerCase();
      if (!isValidEmailAddress(email) || seenEmails.has(email)) continue;
      seenEmails.add(email);
      const existing = await queryOne('SELECT * FROM email_contacts WHERE workspace_id = $1 AND email = $2', [wsId, email]);
      contacts.push(
        existing || {
          id: null,
          email,
          name: typeof item === 'object' && item?.name ? item.name : email.split('@')[0],
          company: typeof item === 'object' ? item?.company || '' : '',
          custom_fields: {}
        }
      );
    }
  } else {
    let segmentRules = {};
    if (campaign.segment_id) {
      const seg = await queryOne('SELECT * FROM email_segments WHERE id = $1 AND workspace_id = $2', [campaign.segment_id, wsId]);
      if (seg) segmentRules = parseJsonField(seg.rules_json, {});
    } else if (campaign.segment_rules_json) {
      segmentRules = parseJsonField(campaign.segment_rules_json, {});
    }

    contacts = await filterContactsBySegment({
      listId: campaign.list_id || null,
      segmentRules,
      excludeUnsubscribed: Boolean(campaign.exclude_unsubscribed),
      workspaceId: wsId
    });
  }

  const selectedEmails = [];
  const insertedEmails = new Set();
  for (const c of contacts) {
    const email = String(c.email || '').trim().toLowerCase();
    if (!isValidEmailAddress(email) || insertedEmails.has(email)) continue;
    insertedEmails.add(email);
    selectedEmails.push(email);
    const vars = {
      name: c.name || '',
      first_name: c.first_name || '',
      last_name: c.last_name || '',
      company: c.company || '',
      email: c.email,
      ...(c.custom_fields || {})
    };
    const suppression = await isEmailSuppressed(email, wsId);
    if (suppression) {
      await execute(
        `INSERT INTO email_campaign_recipients (workspace_id, campaign_id, contact_id, email, variables_json, status, error_message)
         VALUES ($1, $2, $3, $4, $5::jsonb, 'suppressed', $6)
         ON CONFLICT (campaign_id, email) DO UPDATE SET
           contact_id = COALESCE(EXCLUDED.contact_id, email_campaign_recipients.contact_id),
           variables_json = EXCLUDED.variables_json,
           status = CASE WHEN email_campaign_recipients.status IN ('pending', 'failed', 'skipped', 'suppressed') THEN 'suppressed' ELSE email_campaign_recipients.status END,
           error_message = CASE WHEN email_campaign_recipients.status IN ('pending', 'failed', 'skipped', 'suppressed') THEN EXCLUDED.error_message ELSE email_campaign_recipients.error_message END`,
        [wsId, campaignId, c.id || null, email, JSON.stringify(vars), `Suppressed: ${suppression.reason || 'recipient is not eligible'}`]
      );
      continue;
    }
    await execute(
      `INSERT INTO email_campaign_recipients (workspace_id, campaign_id, contact_id, email, variables_json, status)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'pending')
       ON CONFLICT (campaign_id, email) DO UPDATE SET
         contact_id = COALESCE(EXCLUDED.contact_id, email_campaign_recipients.contact_id),
         variables_json = EXCLUDED.variables_json,
         status = CASE WHEN email_campaign_recipients.status IN ('pending', 'failed', 'skipped', 'suppressed') THEN 'pending' ELSE email_campaign_recipients.status END,
         error_message = CASE WHEN email_campaign_recipients.status IN ('pending', 'failed', 'skipped', 'suppressed') THEN NULL ELSE email_campaign_recipients.error_message END`,
      [wsId, campaignId, c.id || null, email, JSON.stringify(vars)]
    );
  }

  if (hasExplicitSelection) {
    await execute(
      `DELETE FROM email_campaign_recipients
       WHERE campaign_id = $1 AND workspace_id = $2
         AND status IN ('pending', 'failed', 'skipped')
         AND NOT (LOWER(email) = ANY($3::text[]))`,
      [campaignId, wsId, selectedEmails]
    );
  }

  const totalRow = await queryOne('SELECT COUNT(*)::int AS c FROM email_campaign_recipients WHERE campaign_id = $1 AND workspace_id = $2', [campaignId, wsId]);
  const total = totalRow?.c || 0;
  await execute('UPDATE email_campaigns SET total_recipients = $1, updated_at = NOW() WHERE id = $2 AND workspace_id = $3', [total, campaignId, wsId]);
  return { totalRecipients: total };
}

async function recalculateCampaignMetrics(campaignId) {
  const counts = await queryOne(
    `SELECT
       COUNT(*)::int as total,
       SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END)::int as sent,
       SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END)::int as failed,
       SUM(CASE WHEN status = 'bounced' THEN 1 ELSE 0 END)::int as bounced,
       SUM(CASE WHEN opened_at IS NOT NULL THEN 1 ELSE 0 END)::int as opens,
       SUM(CASE WHEN clicked_at IS NOT NULL THEN 1 ELSE 0 END)::int as clicks,
       SUM(CASE WHEN replied_at IS NOT NULL THEN 1 ELSE 0 END)::int as replies
     FROM email_campaign_recipients
     WHERE campaign_id = $1`,
    [campaignId]
  );

  const sent = counts?.sent || 0;
  const bounced = counts?.bounced || 0;

  await execute(
    `UPDATE email_campaigns
     SET total_recipients = $1,
         sent_count = $2,
         delivered_count = $3,
         failed_count = $4,
         bounce_count = $5,
         open_count = $6,
         click_count = $7,
         reply_count = $8,
         updated_at = NOW()
     WHERE id = $9`,
    [
      counts?.total || 0,
      sent,
      Math.max(0, sent - bounced),
      counts?.failed || 0,
      bounced,
      counts?.opens || 0,
      counts?.clicks || 0,
      counts?.replies || 0,
      campaignId
    ]
  );
}

async function runCampaignDispatch(campaignId, { batchSize = 50, onlyFailed = false, workspaceId = null } = {}) {
  const campaign = workspaceId
    ? await queryOne('SELECT * FROM email_campaigns WHERE id = $1 AND workspace_id = $2', [campaignId, workspaceId])
    : await queryOne('SELECT * FROM email_campaigns WHERE id = $1', [campaignId]);
  if (!campaign) throw new Error('Campaign not found');
  const wsId = campaign.workspace_id;

  const account = await resolveEmailAccount(campaign.account_id, wsId);
  if (!account) throw new Error('No email account available to send this campaign.');

  const configuredBatchSize = Number(await getSetting('EMAIL_CAMPAIGN_BATCH_SIZE', wsId));
  const effectiveBatchSize = Number.isInteger(configuredBatchSize) && configuredBatchSize > 0
    ? Math.min(configuredBatchSize, 500)
    : Math.max(1, Math.min(Number(batchSize) || 50, 500));
  const rawBatchDelay = await getSetting('EMAIL_CAMPAIGN_BATCH_DELAY_MS', wsId);
  const configuredBatchDelay = rawBatchDelay === null || rawBatchDelay === undefined || String(rawBatchDelay).trim() === ''
    ? Number.NaN
    : Number(rawBatchDelay);
  const batchDelayMs = Number.isFinite(configuredBatchDelay) && configuredBatchDelay >= 0
    ? Math.min(configuredBatchDelay, 3600000)
    : 1000;

  if (!onlyFailed) {
    const countRow = await queryOne('SELECT COUNT(*)::int as c FROM email_campaign_recipients WHERE campaign_id = $1', [campaignId]);
    if ((countRow?.c || 0) === 0) {
      await prepareCampaignRecipients(campaignId, null, wsId);
    }
  }

  await execute(
    "UPDATE email_campaigns SET status = 'running', started_at = COALESCE(started_at, NOW()), last_error = NULL, updated_at = NOW() WHERE id = $1",
    [campaignId]
  );

  const targetStatus = onlyFailed ? 'failed' : 'pending';
  const recipients = await query(
    `WITH claimed AS (
       SELECT id
       FROM email_campaign_recipients
       WHERE campaign_id = $1 AND workspace_id = $2 AND status = $3
       ORDER BY id ASC
       LIMIT $4
       FOR UPDATE SKIP LOCKED
     )
     UPDATE email_campaign_recipients recipient
     SET status = 'sending'
     FROM claimed
     WHERE recipient.id = claimed.id
     RETURNING recipient.*`,
    [campaignId, wsId, targetStatus, effectiveBatchSize]
  );

  let sentNow = 0;
  let failedNow = 0;

  for (const rec of recipients) {
    const fresh = await queryOne('SELECT status FROM email_campaigns WHERE id = $1', [campaignId]);
    if (fresh?.status === 'paused') {
      break;
    }

    const suppression = isValidEmailAddress(rec.email) ? await isEmailSuppressed(rec.email, wsId) : false;
    if (!isValidEmailAddress(rec.email) || suppression) {
      await execute(
        'UPDATE email_campaign_recipients SET status = $1, error_message = $2 WHERE id = $3 AND workspace_id = $4',
        [
          suppression ? 'suppressed' : 'skipped',
          suppression ? `Suppressed: ${suppression.reason || 'recipient is not eligible'}` : 'Invalid recipient email address',
          rec.id,
          wsId
        ]
      );
      continue;
    }

    try {
      const vars = parseJsonField(rec.variables_json, {});
      const sendRes = await sendEmailMessage({
        accountId: account.id,
        to: rec.email,
        subject: campaign.subject,
        bodyHtml: campaign.body_html,
        bodyText: campaign.body_text,
        contactId: rec.contact_id,
        campaignId: campaign.id,
        variables: vars,
        trackOpens: Boolean(campaign.track_opens),
        trackClicks: Boolean(campaign.track_clicks),
        includeUnsubscribe: true,
        workspaceId: wsId
      });

      await execute(
        `UPDATE email_campaign_recipients
         SET status = 'sent',
             message_row_id = $1,
             tracking_token = $2,
             error_message = NULL,
             sent_at = NOW()
         WHERE id = $3`,
        [sendRes.message?.id || null, sendRes.trackingToken || null, rec.id]
      );
      sentNow++;
    } catch (err) {
      await execute(
        `UPDATE email_campaign_recipients
         SET status = 'failed',
             error_message = $1,
             retry_count = COALESCE(retry_count, 0) + 1
         WHERE id = $2`,
        [err.message, rec.id]
      );
      failedNow++;
    }
  }

  await recalculateCampaignMetrics(campaignId);

  const pendingRow = await queryOne("SELECT COUNT(*)::int as c FROM email_campaign_recipients WHERE campaign_id = $1 AND status = 'pending'", [campaignId]);
  const pendingLeft = pendingRow?.c || 0;
  const sendingRow = await queryOne("SELECT COUNT(*)::int AS c FROM email_campaign_recipients WHERE campaign_id = $1 AND status = 'sending'", [campaignId]);
  const freshAfter = await queryOne('SELECT * FROM email_campaigns WHERE id = $1', [campaignId]);

  if (pendingLeft > 0 && freshAfter.status !== 'paused') {
    await enqueueJob(
      QUEUES.EMAIL_CAMPAIGN,
      { campaignId, batchSize: effectiveBatchSize, onlyFailed: false, workspaceId: wsId },
      {
        startAfter: new Date(Date.now() + batchDelayMs),
        singletonKey: `email-campaign-${campaignId}-pending-${pendingLeft}`
      }
    );
  }

  if (freshAfter.status !== 'paused' && pendingLeft === 0 && Number(sendingRow?.c || 0) === 0) {
    if (freshAfter.repeat_interval && freshAfter.repeat_interval !== 'none') {
      const days = freshAfter.repeat_interval === 'monthly' ? 30 : 7;
      await execute(
        `UPDATE email_campaigns
         SET status = 'scheduled',
             scheduled_at = COALESCE(scheduled_at, NOW()) + ($1 || ' days')::interval,
             updated_at = NOW()
         WHERE id = $2`,
        [String(days), campaignId]
      );
    } else {
      const finalStatus = freshAfter.sent_count === 0 && freshAfter.failed_count > 0 ? 'failed' : 'completed';
      await execute('UPDATE email_campaigns SET status = $1, completed_at = NOW(), updated_at = NOW() WHERE id = $2', [finalStatus, campaignId]);
    }
    await createNotification(
      'Email Campaign Completed',
      `"${freshAfter.name}": ${freshAfter.sent_count} sent, ${freshAfter.failed_count} failed.`,
      'email',
      freshAfter.failed_count > 0 ? 'warning' : 'success',
      'email_campaign',
      campaignId,
      null,
      wsId
    );
  }

  await logEmailAudit(
    account.id,
    'system',
    onlyFailed ? 'campaign_retry' : 'campaign_dispatch',
    'email_campaign',
    campaignId,
    `Sent ${sentNow}, failed ${failedNow}`,
    failedNow > 0 && sentNow === 0 ? 'failed' : 'success',
    wsId
  );

  return { sentNow, failedNow, pendingLeft, campaign: await queryOne('SELECT * FROM email_campaigns WHERE id = $1', [campaignId]) };
}

async function processDueEmailCampaigns() {
  const due = await query(`
    SELECT * FROM email_campaigns
    WHERE status = 'scheduled'
      AND scheduled_at IS NOT NULL
      AND scheduled_at <= NOW()
    ORDER BY scheduled_at ASC
    LIMIT 10
  `);

  for (const camp of due) {
    try {
      await runCampaignDispatch(camp.id, { batchSize: 100, workspaceId: camp.workspace_id });
    } catch (err) {
      await execute("UPDATE email_campaigns SET status = 'failed', last_error = $1, updated_at = NOW() WHERE id = $2", [err.message, camp.id]);
    }
  }
}

module.exports = {
  prepareCampaignRecipients,
  recalculateCampaignMetrics,
  runCampaignDispatch,
  processDueEmailCampaigns
};
