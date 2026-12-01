const { db, createNotification } = require('../db');
const { filterContactsBySegment, isEmailSuppressed } = require('./emailContacts');
const { sendEmailMessage, resolveEmailAccount, logEmailAudit } = require('./emailService');

function prepareCampaignRecipients(campaignId, explicitEmails = null) {
  const campaign = db.prepare('SELECT * FROM email_campaigns WHERE id = ?').get(campaignId);
  if (!campaign) throw new Error('Campaign not found');

  let contacts = [];
  if (Array.isArray(explicitEmails) && explicitEmails.length > 0) {
    for (const item of explicitEmails) {
      const email = String(typeof item === 'string' ? item : item.email || '').trim().toLowerCase();
      if (!email) continue;
      if (campaign.exclude_unsubscribed && isEmailSuppressed(email)) continue;
      const existing = db.prepare('SELECT * FROM email_contacts WHERE email = ?').get(email);
      contacts.push(existing || { id: null, email, name: item.name || email.split('@')[0], company: item.company || '', custom_fields: {} });
    }
  } else {
    let segmentRules = {};
    if (campaign.segment_id) {
      const seg = db.prepare('SELECT * FROM email_segments WHERE id = ?').get(campaign.segment_id);
      if (seg) {
        try { segmentRules = JSON.parse(seg.rules_json || '{}'); } catch {}
      }
    } else if (campaign.segment_rules_json) {
      try { segmentRules = JSON.parse(campaign.segment_rules_json || '{}'); } catch {}
    }

    contacts = filterContactsBySegment({
      listId: campaign.list_id || null,
      segmentRules,
      excludeUnsubscribed: Boolean(campaign.exclude_unsubscribed)
    });
  }

  const insertRec = db.prepare(`
    INSERT OR IGNORE INTO email_campaign_recipients (campaign_id, contact_id, email, variables_json, status)
    VALUES (?, ?, ?, ?, 'pending')
  `);

  for (const c of contacts) {
    const vars = {
      name: c.name || '',
      first_name: c.first_name || '',
      last_name: c.last_name || '',
      company: c.company || '',
      email: c.email,
      ...(c.custom_fields || {})
    };
    insertRec.run(campaignId, c.id || null, c.email, JSON.stringify(vars));
  }

  const total = db.prepare('SELECT COUNT(*) as c FROM email_campaign_recipients WHERE campaign_id = ?').get(campaignId).c;
  db.prepare('UPDATE email_campaigns SET total_recipients = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(total, campaignId);
  return { totalRecipients: total };
}

function recalculateCampaignMetrics(campaignId) {
  const counts = db.prepare(`
    SELECT
      COUNT(*) as total,
      SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) as sent,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed,
      SUM(CASE WHEN status = 'bounced' THEN 1 ELSE 0 END) as bounced,
      SUM(CASE WHEN opened_at IS NOT NULL THEN 1 ELSE 0 END) as opens,
      SUM(CASE WHEN clicked_at IS NOT NULL THEN 1 ELSE 0 END) as clicks,
      SUM(CASE WHEN replied_at IS NOT NULL THEN 1 ELSE 0 END) as replies
    FROM email_campaign_recipients
    WHERE campaign_id = ?
  `).get(campaignId);

  db.prepare(`
    UPDATE email_campaigns
    SET total_recipients = ?,
        sent_count = ?,
        delivered_count = ?,
        failed_count = ?,
        bounce_count = ?,
        open_count = ?,
        click_count = ?,
        reply_count = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(
    counts.total || 0,
    counts.sent || 0,
    Math.max(0, (counts.sent || 0) - (counts.bounced || 0)),
    counts.failed || 0,
    counts.bounced || 0,
    counts.opens || 0,
    counts.clicks || 0,
    counts.replies || 0,
    campaignId
  );
}

async function runCampaignDispatch(campaignId, { batchSize = 50, onlyFailed = false } = {}) {
  const campaign = db.prepare('SELECT * FROM email_campaigns WHERE id = ?').get(campaignId);
  if (!campaign) throw new Error('Campaign not found');

  const account = resolveEmailAccount(campaign.account_id);
  if (!account) throw new Error('No email account available to send this campaign.');

  if (!onlyFailed) {
    const existingCount = db.prepare('SELECT COUNT(*) as c FROM email_campaign_recipients WHERE campaign_id = ?').get(campaignId).c;
    if (existingCount === 0) {
      prepareCampaignRecipients(campaignId);
    }
  }

  db.prepare("UPDATE email_campaigns SET status = 'running', started_at = COALESCE(started_at, CURRENT_TIMESTAMP), last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
    .run(campaignId);

  const statusFilter = onlyFailed ? "('failed')" : "('pending')";
  const recipients = db.prepare(`
    SELECT * FROM email_campaign_recipients
    WHERE campaign_id = ? AND status IN ${statusFilter}
    ORDER BY id ASC
    LIMIT ?
  `).all(campaignId, batchSize);

  let sentNow = 0;
  let failedNow = 0;

  for (const rec of recipients) {
    // Re-check pause state between recipients
    const fresh = db.prepare('SELECT status FROM email_campaigns WHERE id = ?').get(campaignId);
    if (fresh?.status === 'paused') {
      break;
    }

    if (campaign.exclude_unsubscribed && isEmailSuppressed(rec.email)) {
      db.prepare("UPDATE email_campaign_recipients SET status = 'skipped', error_message = 'Suppressed or unsubscribed' WHERE id = ?")
        .run(rec.id);
      continue;
    }

    db.prepare("UPDATE email_campaign_recipients SET status = 'sending' WHERE id = ?").run(rec.id);
    try {
      const vars = JSON.parse(rec.variables_json || '{}');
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
        includeUnsubscribe: true
      });

      db.prepare(`
        UPDATE email_campaign_recipients
        SET status = 'sent',
            message_row_id = ?,
            tracking_token = ?,
            error_message = NULL,
            sent_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(sendRes.message?.id || null, sendRes.trackingToken || null, rec.id);
      sentNow++;
    } catch (err) {
      db.prepare(`
        UPDATE email_campaign_recipients
        SET status = 'failed',
            error_message = ?,
            retry_count = COALESCE(retry_count, 0) + 1
        WHERE id = ?
      `).run(err.message, rec.id);
      failedNow++;
    }
  }

  recalculateCampaignMetrics(campaignId);

  const pendingLeft = db.prepare("SELECT COUNT(*) as c FROM email_campaign_recipients WHERE campaign_id = ? AND status = 'pending'").get(campaignId).c;
  const freshAfter = db.prepare('SELECT * FROM email_campaigns WHERE id = ?').get(campaignId);

  if (freshAfter.status !== 'paused' && pendingLeft === 0) {
    // Handle recurring newsletter rescheduling if repeat_interval is weekly/monthly
    if (freshAfter.repeat_interval && freshAfter.repeat_interval !== 'none') {
      const days = freshAfter.repeat_interval === 'monthly' ? 30 : 7;
      db.prepare(`
        UPDATE email_campaigns
        SET status = 'scheduled',
            scheduled_at = datetime(COALESCE(scheduled_at, CURRENT_TIMESTAMP), '+' || ? || ' days'),
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(days, campaignId);
    } else {
      const finalStatus = freshAfter.sent_count === 0 && freshAfter.failed_count > 0 ? 'failed' : 'completed';
      db.prepare("UPDATE email_campaigns SET status = ?, completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .run(finalStatus, campaignId);
    }
    createNotification(
      'Email Campaign Completed',
      `"${freshAfter.name}": ${freshAfter.sent_count} sent, ${freshAfter.failed_count} failed.`,
      'email',
      freshAfter.failed_count > 0 ? 'warning' : 'success',
      'email_campaign',
      campaignId
    );
  }

  logEmailAudit(account.id, 'system', onlyFailed ? 'campaign_retry' : 'campaign_dispatch', 'email_campaign', campaignId, `Sent ${sentNow}, failed ${failedNow}`, failedNow > 0 && sentNow === 0 ? 'failed' : 'success');
  return { sentNow, failedNow, pendingLeft, campaign: db.prepare('SELECT * FROM email_campaigns WHERE id = ?').get(campaignId) };
}

async function processDueEmailCampaigns() {
  const due = db.prepare(`
    SELECT * FROM email_campaigns
    WHERE status = 'scheduled'
      AND scheduled_at IS NOT NULL
      AND datetime(scheduled_at) <= datetime('now')
    ORDER BY scheduled_at ASC
    LIMIT 10
  `).all();

  for (const camp of due) {
    try {
      await runCampaignDispatch(camp.id, { batchSize: 100 });
    } catch (err) {
      db.prepare("UPDATE email_campaigns SET status = 'failed', last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .run(err.message, camp.id);
    }
  }
}

module.exports = {
  prepareCampaignRecipients,
  recalculateCampaignMetrics,
  runCampaignDispatch,
  processDueEmailCampaigns
};
