const crypto = require('node:crypto');
const { db, getSetting, logActivity, createNotification } = require('../db');
const {
  verifyGmailConnection,
  sendViaGmail,
  syncGmailMessages,
  fetchGmailAttachment,
  modifyGmailMessageLabels,
  verifyMicrosoftConnection,
  sendViaMicrosoftGraph,
  syncMicrosoftMessages,
  fetchMicrosoftAttachment,
  verifySmtpImapConnection,
  sendViaSmtp,
  syncImapMessages,
  parseAddressList
} = require('./emailProviders');
const {
  normalizeEmail,
  isValidEmailAddress,
  isEmailSuppressed,
  addEmailSuppression,
  upsertEmailContact,
  recalculateContactScore
} = require('./emailContacts');

let triggerEmailAutomationHook = null;
function registerAutomationTriggerHook(fn) {
  triggerEmailAutomationHook = fn;
}

function sanitizeAccount(row) {
  if (!row) return null;
  let metadata = {};
  try { metadata = JSON.parse(row.metadata_json || '{}'); } catch {}
  return {
    id: row.id,
    provider: row.provider,
    email_address: row.email_address,
    display_name: row.custom_label || row.display_name || row.email_address,
    custom_label: row.custom_label || null,
    avatar_url: row.avatar_url || null,
    sender_name: row.sender_name || row.custom_label || row.display_name || '',
    reply_to: row.reply_to || row.email_address,
    signature_html: row.signature_html || '',
    is_default: Number(row.is_default || 0),
    daily_limit: Number(row.daily_limit || 500),
    sent_today: Number(row.sent_today || 0),
    last_sent_date: row.last_sent_date || null,
    smtp_host: row.smtp_host || null,
    smtp_port: row.smtp_port || null,
    smtp_secure: Number(row.smtp_secure ?? 1),
    smtp_user: row.smtp_user || null,
    imap_host: row.imap_host || null,
    imap_port: row.imap_port || null,
    imap_secure: Number(row.imap_secure ?? 1),
    imap_user: row.imap_user || null,
    hasSmtpPassword: Boolean(row.smtp_pass_enc),
    hasImapPassword: Boolean(row.imap_pass_enc),
    hasOAuthToken: Boolean(row.oauth_access_token_enc || row.oauth_refresh_token_enc),
    token_expires_at: row.token_expires_at || null,
    scopes: row.scopes || null,
    status: row.status || 'active',
    last_error: row.last_error || null,
    last_synced_at: row.last_synced_at || null,
    provider_account_id: row.provider_account_id || null,
    connected_at: row.connected_at || row.created_at || null,
    last_reauth_at: row.last_reauth_at || null,
    metadata,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function logEmailAudit(accountId, actor, action, targetType, targetId, details, status = 'info') {
  try {
    db.prepare(`
      INSERT INTO email_audit_logs (account_id, actor, action, target_type, target_id, details, status)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(accountId || null, actor || 'system', action, targetType || null, targetId ? String(targetId) : null, details || '', status);
  } catch {}
}

function resolveEmailAccount(accountId = null) {
  if (accountId) {
    const exact = db.prepare('SELECT * FROM email_accounts WHERE id = ?').get(String(accountId));
    if (exact) return exact;
  }
  const def = db.prepare("SELECT * FROM email_accounts WHERE is_default = 1 AND status = 'active' ORDER BY updated_at DESC LIMIT 1").get();
  if (def) return def;
  const anyActive = db.prepare("SELECT * FROM email_accounts WHERE status = 'active' ORDER BY created_at ASC LIMIT 1").get();
  if (anyActive) return anyActive;
  return db.prepare('SELECT * FROM email_accounts ORDER BY created_at ASC LIMIT 1').get();
}

function checkAndResetAccountDailyLimit(account) {
  const todayStr = new Date().toISOString().slice(0, 10);
  let sentToday = Number(account.sent_today || 0);
  if (account.last_sent_date !== todayStr) {
    db.prepare('UPDATE email_accounts SET sent_today = 0, last_sent_date = ? WHERE id = ?').run(todayStr, account.id);
    sentToday = 0;
  }
  const limit = Number(account.daily_limit || getSetting('EMAIL_DAILY_SEND_LIMIT') || 500);
  if (sentToday >= limit) {
    throw new Error(`Daily sending limit (${limit}) reached for "${account.email_address}".`);
  }
}

function incrementAccountSentCount(accountId) {
  const todayStr = new Date().toISOString().slice(0, 10);
  db.prepare(`
    UPDATE email_accounts
    SET sent_today = CASE WHEN last_sent_date = ? THEN COALESCE(sent_today, 0) + 1 ELSE 1 END,
        last_sent_date = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(todayStr, todayStr, accountId);
}

function renderTemplateVariables(str = '', variables = {}) {
  if (!str) return '';
  return String(str).replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (match, key) => {
    if (variables[key] !== undefined && variables[key] !== null) return String(variables[key]);
    if (key.startsWith('custom.') && variables.custom_fields) {
      const subKey = key.slice(7);
      if (variables.custom_fields[subKey] !== undefined) return String(variables.custom_fields[subKey]);
    }
    if (variables.custom_fields && variables.custom_fields[key] !== undefined) {
      return String(variables.custom_fields[key]);
    }
    return '';
  });
}

function getPublicBaseOrigin() {
  const origin = (
    process.env.BACKEND_PUBLIC_URL ||
    getSetting('BACKEND_PUBLIC_URL') ||
    process.env.CLIENT_APP_URL ||
    getSetting('CLIENT_APP_URL') ||
    'http://localhost:5000'
  ).trim().replace(/\/$/, '');
  return origin;
}

function rewriteTrackingLinksAndPixel(html = '', token, { trackOpens = true, trackClicks = true } = {}) {
  if (!token) return html;
  const baseOrigin = getPublicBaseOrigin();
  let updated = String(html || '');

  if (trackClicks && updated) {
    updated = updated.replace(/href=(["'])(https?:\/\/[^"']+)\1/gi, (full, quote, url) => {
      if (url.includes('/api/email/unsubscribe/') || url.includes('/api/email/track/')) {
        return full;
      }
      const wrapped = `${baseOrigin}/api/email/track/click/${encodeURIComponent(token)}?url=${encodeURIComponent(url)}`;
      return `href=${quote}${wrapped}${quote}`;
    });
  }

  if (trackOpens) {
    const pixelTag = `<img src="${baseOrigin}/api/email/track/open/${encodeURIComponent(token)}.gif" width="1" height="1" alt="" style="display:none;border:0;width:1px;height:1px;" />`;
    if (updated.includes('</body>')) {
      updated = updated.replace('</body>', `${pixelTag}</body>`);
    } else {
      updated = `${updated}\n${pixelTag}`;
    }
  }
  return updated;
}

function isRetryableNetworkError(err) {
  const msg = String(err?.message || '').toLowerCase();
  return (
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('rate limit') ||
    msg.includes('429') ||
    msg.includes('temporarily') ||
    msg.includes('try again') ||
    msg.includes('503')
  );
}

async function dispatchThroughProvider(account, mailOptions, maxRetries = 2) {
  let attempt = 0;
  let lastErr;
  while (attempt <= maxRetries) {
    try {
      if (account.provider === 'gmail_oauth') {
        return await sendViaGmail(account, mailOptions);
      }
      if (account.provider === 'microsoft_oauth') {
        return await sendViaMicrosoftGraph(account, mailOptions);
      }
      if (account.provider === 'smtp_imap') {
        return await sendViaSmtp(account, mailOptions);
      }
      throw new Error(`Unsupported email provider: ${account.provider}`);
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries && isRetryableNetworkError(err)) {
        attempt++;
        await new Promise(r => setTimeout(r, 400 * attempt));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function testEmailAccountConnection(accountId) {
  const account = db.prepare('SELECT * FROM email_accounts WHERE id = ?').get(accountId);
  if (!account) throw new Error('Email account not found.');

  try {
    let details;
    if (account.provider === 'gmail_oauth') {
      details = await verifyGmailConnection(account);
    } else if (account.provider === 'microsoft_oauth') {
      details = await verifyMicrosoftConnection(account);
    } else if (account.provider === 'smtp_imap') {
      details = await verifySmtpImapConnection(account);
    } else {
      throw new Error(`Unknown provider: ${account.provider}`);
    }

    db.prepare("UPDATE email_accounts SET status = 'active', last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(account.id);
    logEmailAudit(account.id, 'user', 'account_test', 'email_account', account.id, 'Verified live connection', 'success');
    return { success: true, message: `Verified ${account.email_address} (${account.provider})`, details };
  } catch (err) {
    const isAuthErr = /reauth|reconnect|revoked|expired|refresh token|invalid credentials|invalid_grant|unauthorized/i.test(err.message || '');
    const nextStatus = isAuthErr ? 'needs_reauth' : 'error';
    db.prepare("UPDATE email_accounts SET status = ?, last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(nextStatus, err.message, account.id);
    logEmailAudit(account.id, 'user', 'account_test', 'email_account', account.id, err.message, 'failed');
    throw err;
  }
}

async function sendEmailMessage({
  accountId = null,
  to,
  cc = [],
  bcc = [],
  replyTo = '',
  subject = '',
  bodyHtml = '',
  bodyText = '',
  attachments = [],
  inReplyTo = null,
  referencesHeader = null,
  threadId = null,
  providerThreadId = null,
  contactId = null,
  campaignId = null,
  sequenceId = null,
  automationId = null,
  eventRuleId = null,
  variables = {},
  trackOpens = undefined,
  trackClicks = undefined,
  includeUnsubscribe = false,
  bypassSuppression = false,
  scheduledAt = null,
  timezone = 'UTC',
  isDraft = false,
  draftId = null,
  headers = {}
}) {
  const toList = parseAddressList(to);
  if (toList.length === 0 && !isDraft) {
    throw new Error('At least one valid recipient email address (To) is required.');
  }

  const account = resolveEmailAccount(accountId);
  if (!account) {
    throw new Error('No connected email account found. Connect Gmail, Outlook, or SMTP/IMAP first.');
  }

  const primaryRecipient = toList[0]?.email || '';
  if (!isDraft && !bypassSuppression && primaryRecipient) {
    const sup = isEmailSuppressed(primaryRecipient);
    if (sup) {
      db.prepare(`
        INSERT INTO email_delivery_logs (account_id, campaign_id, sequence_id, automation_id, event_rule_id, recipient_email, subject, provider, status, error_message)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'skipped', ?)
      `).run(account.id, campaignId || null, sequenceId || null, automationId || null, eventRuleId || null, primaryRecipient, subject, account.provider, `Blocked: recipient is ${sup.reason}`);
      throw new Error(`Recipient ${primaryRecipient} is suppressed (${sup.reason}).`);
    }
  }

  // Merge contact variables if contact exists
  let contactRow = contactId ? db.prepare('SELECT * FROM email_contacts WHERE id = ?').get(contactId) : null;
  if (!contactRow && primaryRecipient && isValidEmailAddress(primaryRecipient)) {
    contactRow = db.prepare('SELECT * FROM email_contacts WHERE email = ?').get(primaryRecipient);
  }
  const customFields = contactRow?.custom_fields_json ? JSON.parse(contactRow.custom_fields_json || '{}') : {};
  const mergedVars = {
    name: contactRow?.name || toList[0]?.name || primaryRecipient.split('@')[0] || '',
    first_name: contactRow?.first_name || contactRow?.name?.split(' ')?.[0] || '',
    last_name: contactRow?.last_name || '',
    company: contactRow?.company || '',
    email: primaryRecipient,
    custom_fields: customFields,
    ...variables
  };

  if (contactRow?.unsubscribe_token) {
    mergedVars.unsubscribe_url = `${getPublicBaseOrigin()}/api/email/unsubscribe/${encodeURIComponent(contactRow.unsubscribe_token)}`;
  } else {
    mergedVars.unsubscribe_url = `${getPublicBaseOrigin()}/api/email/unsubscribe?email=${encodeURIComponent(primaryRecipient)}`;
  }

  const finalSubject = renderTemplateVariables(subject || '(No Subject)', mergedVars);
  let finalHtml = renderTemplateVariables(bodyHtml || '', mergedVars);
  let finalText = renderTemplateVariables(bodyText || '', mergedVars);

  if (!finalHtml && finalText) {
    finalHtml = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;">${finalText.replace(/\n/g, '<br/>')}</div>`;
  }
  if (!finalText && finalHtml) {
    finalText = finalHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }

  // Append account signature once
  if (account.signature_html && !finalHtml.includes('data-sm-signature="1"')) {
    finalHtml = `${finalHtml}<div data-sm-signature="1" style="margin-top:16px;padding-top:12px;border-top:1px solid #e2e8f0;">${account.signature_html}</div>`;
  }

  // Append unsubscribe compliance footer when requested (campaigns/sequences/automations)
  if (includeUnsubscribe) {
    const unsubHtml = `<div style="margin-top:24px;padding-top:12px;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;text-align:center;">Don't want to receive these emails? <a href="${mergedVars.unsubscribe_url}" style="color:#4f46e5;">Unsubscribe</a>.</div>`;
    finalHtml = `${finalHtml}${unsubHtml}`;
    finalText = `${finalText}\n\nUnsubscribe: ${mergedVars.unsubscribe_url}`;
  }

  const ccList = parseAddressList(cc);
  const bccList = parseAddressList(bcc);
  const effectiveReplyTo = replyTo || account.reply_to || account.email_address;
  const trackingToken = crypto.randomBytes(16).toString('hex');
  const shouldTrackOpens = trackOpens !== undefined ? Boolean(trackOpens) : getSetting('EMAIL_TRACK_OPENS') !== '0';
  const shouldTrackClicks = trackClicks !== undefined ? Boolean(trackClicks) : getSetting('EMAIL_TRACK_CLICKS') !== '0';

  if (!isDraft && !scheduledAt && (shouldTrackOpens || shouldTrackClicks)) {
    finalHtml = rewriteTrackingLinksAndPixel(finalHtml, trackingToken, {
      trackOpens: shouldTrackOpens,
      trackClicks: shouldTrackClicks
    });
  }

  const normalizedThreadId = threadId || inReplyTo || `th_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const snippet = String(finalText || '').slice(0, 180);

  let rowId = draftId ? Number(draftId) : null;
  const folderVal = isDraft ? 'drafts' : (scheduledAt ? 'scheduled' : 'sent');
  const statusVal = isDraft ? 'draft' : (scheduledAt ? 'scheduled' : 'sending');

  if (rowId) {
    db.prepare(`
      UPDATE email_messages
      SET account_id = ?, thread_id = ?, folder = ?, to_json = ?, cc_json = ?, bcc_json = ?, reply_to = ?,
          subject = ?, snippet = ?, body_text = ?, body_html = ?, attachments_json = ?, has_attachments = ?,
          contact_id = ?, tracking_token = ?, status = ?, scheduled_at = ?, timezone = ?, error_message = NULL,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      account.id,
      normalizedThreadId,
      folderVal,
      JSON.stringify(toList),
      JSON.stringify(ccList),
      JSON.stringify(bccList),
      effectiveReplyTo,
      finalSubject,
      snippet,
      finalText,
      finalHtml,
      JSON.stringify(attachments || []),
      attachments?.length ? 1 : 0,
      contactRow?.id || contactId || null,
      trackingToken,
      statusVal,
      scheduledAt || null,
      timezone || 'UTC',
      rowId
    );
  } else {
    const insertRes = db.prepare(`
      INSERT INTO email_messages (
        account_id, thread_id, in_reply_to, references_header, folder, direction,
        from_name, from_email, to_json, cc_json, bcc_json, reply_to,
        subject, snippet, body_text, body_html, attachments_json, has_attachments,
        is_read, contact_id, campaign_id, sequence_id, automation_id,
        tracking_token, status, scheduled_at, timezone
      ) VALUES (?, ?, ?, ?, ?, 'outbound', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      account.id,
      normalizedThreadId,
      inReplyTo || null,
      referencesHeader || null,
      folderVal,
      account.sender_name || account.display_name || account.email_address,
      account.email_address,
      JSON.stringify(toList),
      JSON.stringify(ccList),
      JSON.stringify(bccList),
      effectiveReplyTo,
      finalSubject,
      snippet,
      finalText,
      finalHtml,
      JSON.stringify(attachments || []),
      attachments?.length ? 1 : 0,
      contactRow?.id || contactId || null,
      campaignId || null,
      sequenceId || null,
      automationId || null,
      trackingToken,
      statusVal,
      scheduledAt || null,
      timezone || 'UTC'
    );
    rowId = Number(insertRes.lastInsertRowid);
  }

  if (isDraft || scheduledAt) {
    const saved = db.prepare('SELECT * FROM email_messages WHERE id = ?').get(rowId);
    logEmailAudit(account.id, 'user', isDraft ? 'draft_saved' : 'email_scheduled', 'email_message', rowId, `${finalSubject} -> ${primaryRecipient}`, 'success');
    return { success: true, message: saved, status: statusVal };
  }

  // Live send
  try {
    checkAndResetAccountDailyLimit(account);

    const fromFormatted = account.sender_name
      ? `"${String(account.sender_name).replace(/"/g, '')}" <${account.email_address}>`
      : account.email_address;

    const providerResult = await dispatchThroughProvider(account, {
      from: fromFormatted,
      to: toList.map(r => (r.name ? `"${r.name}" <${r.email}>` : r.email)).join(', '),
      cc: ccList.length > 0 ? ccList.map(r => r.email).join(', ') : undefined,
      bcc: bccList.length > 0 ? bccList.map(r => r.email).join(', ') : undefined,
      replyTo: effectiveReplyTo,
      subject: finalSubject,
      text: finalText,
      html: finalHtml,
      inReplyTo,
      references: referencesHeader,
      providerThreadId: providerThreadId || (threadId && !String(threadId).startsWith('th_') ? threadId : null),
      attachments,
      headers: {
        ...(includeUnsubscribe && mergedVars.unsubscribe_url ? { 'List-Unsubscribe': `<${mergedVars.unsubscribe_url}>` } : {}),
        ...headers
      }
    });

    incrementAccountSentCount(account.id);

    db.prepare(`
      UPDATE email_messages
      SET provider_message_id = COALESCE(?, provider_message_id),
          thread_id = COALESCE(?, thread_id),
          message_id_header = COALESCE(?, message_id_header),
          folder = 'sent',
          status = 'sent',
          error_message = NULL,
          sent_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(providerResult.providerMessageId, providerResult.providerThreadId, providerResult.messageIdHeader, rowId);

    db.prepare(`
      INSERT INTO email_delivery_logs (account_id, message_row_id, campaign_id, sequence_id, automation_id, event_rule_id, recipient_email, subject, provider, status, provider_message_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'sent', ?)
    `).run(account.id, rowId, campaignId || null, sequenceId || null, automationId || null, eventRuleId || null, primaryRecipient, finalSubject, account.provider, providerResult.providerMessageId || null);

    // Update contact counters
    if (!contactRow && isValidEmailAddress(primaryRecipient) && getSetting('EMAIL_AUTO_CREATE_CONTACTS') !== '0') {
      contactRow = upsertEmailContact({ email: primaryRecipient, name: toList[0]?.name || undefined, source: 'outbound_email' }).contact;
    }
    if (contactRow?.id) {
      db.prepare(`
        UPDATE email_contacts
        SET emails_sent_count = COALESCE(emails_sent_count, 0) + 1,
            last_emailed_at = CURRENT_TIMESTAMP,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(contactRow.id);
      recalculateContactScore(contactRow.id);
    }

    logActivity('email', 'email_sent', 'success', `Sent "${finalSubject}" to ${primaryRecipient} via ${account.email_address}`);
    logEmailAudit(account.id, 'user', 'email_sent', 'email_message', rowId, `To: ${primaryRecipient} | Subject: ${finalSubject}`, 'success');

    const sentRow = db.prepare('SELECT * FROM email_messages WHERE id = ?').get(rowId);
    return { success: true, message: sentRow, trackingToken };
  } catch (err) {
    db.prepare(`
      UPDATE email_messages
      SET status = 'failed',
          error_message = ?,
          retry_count = COALESCE(retry_count, 0) + 1,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(err.message, rowId);

    db.prepare(`
      INSERT INTO email_delivery_logs (account_id, message_row_id, campaign_id, sequence_id, automation_id, event_rule_id, recipient_email, subject, provider, status, error_message)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'failed', ?)
    `).run(account.id, rowId, campaignId || null, sequenceId || null, automationId || null, eventRuleId || null, primaryRecipient, finalSubject, account.provider, err.message);

    logActivity('email', 'email_failed', 'failed', `Email to ${primaryRecipient} failed: ${err.message}`);
    logEmailAudit(account.id, 'system', 'email_failed', 'email_message', rowId, err.message, 'failed');
    throw err;
  }
}

async function syncEmailAccount(accountId, { maxResults = 25 } = {}) {
  const account = db.prepare('SELECT * FROM email_accounts WHERE id = ?').get(accountId);
  if (!account) throw new Error('Email account not found');

  let fetched = [];
  try {
    if (account.provider === 'gmail_oauth') {
      fetched = await syncGmailMessages(account, { maxResults });
    } else if (account.provider === 'microsoft_oauth') {
      fetched = await syncMicrosoftMessages(account, { top: maxResults });
    } else if (account.provider === 'smtp_imap') {
      fetched = await syncImapMessages(account, { limit: maxResults });
    } else {
      throw new Error(`Unsupported provider: ${account.provider}`);
    }
  } catch (err) {
    db.prepare("UPDATE email_accounts SET status = 'error', last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(err.message, account.id);
    throw err;
  }

  let insertedCount = 0;
  const autoCreateContacts = getSetting('EMAIL_AUTO_CREATE_CONTACTS') !== '0';

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO email_messages (
      account_id, provider_message_id, thread_id, message_id_header, in_reply_to, references_header,
      folder, direction, from_name, from_email, to_json, cc_json, reply_to,
      subject, snippet, body_text, body_html, attachments_json, has_attachments,
      is_read, is_starred, labels_json, contact_id, status, received_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?)
  `);

  for (const m of fetched) {
    let contactId = null;
    const isBounce =
      /mailer-daemon|postmaster/i.test(m.fromEmail || '') ||
      /delivery status notification|undeliverable|mail delivery failed|returned mail/i.test(m.subject || '');

    if (m.direction === 'inbound' && !isBounce && isValidEmailAddress(m.fromEmail)) {
      const existingC = db.prepare('SELECT id FROM email_contacts WHERE email = ?').get(normalizeEmail(m.fromEmail));
      if (existingC) {
        contactId = existingC.id;
      } else if (autoCreateContacts) {
        const created = upsertEmailContact({
          email: m.fromEmail,
          name: m.fromName || undefined,
          source: 'inbound_email',
          lead_status: 'new'
        });
        contactId = created.contact.id;
      }
    }

    const res = insertStmt.run(
      account.id,
      m.providerMessageId,
      m.threadId,
      m.messageIdHeader,
      m.inReplyTo,
      m.referencesHeader,
      m.folder,
      m.direction,
      m.fromName,
      m.fromEmail,
      JSON.stringify(m.toList || []),
      JSON.stringify(m.ccList || []),
      m.replyTo,
      m.subject,
      m.snippet,
      m.bodyText,
      m.bodyHtml,
      JSON.stringify(m.attachments || []),
      m.attachments?.length ? 1 : 0,
      m.isRead ? 1 : 0,
      m.isStarred ? 1 : 0,
      JSON.stringify(m.labels || []),
      contactId,
      m.receivedAt
    );

    if (res.changes > 0) {
      insertedCount++;
      const newMsgId = Number(res.lastInsertRowid);

      // Handle bounce notification detection
      if (isBounce && m.bodyText) {
        const failedMatch = m.bodyText.match(/([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g) || [];
        const bouncedTarget = failedMatch.find(e => e.toLowerCase() !== account.email_address.toLowerCase() && !/mailer-daemon|postmaster/i.test(e));
        if (bouncedTarget) {
          addEmailSuppression(bouncedTarget, 'hard_bounce', 'bounce_detector');
          db.prepare("UPDATE email_messages SET bounced_at = CURRENT_TIMESTAMP, status = 'bounced' WHERE direction = 'outbound' AND to_json LIKE ?")
            .run(`%${bouncedTarget.toLowerCase()}%`);
          db.prepare("UPDATE email_campaign_recipients SET status = 'bounced' WHERE email = ?")
            .run(bouncedTarget.toLowerCase());
        }
      } else if (m.direction === 'inbound' && contactId) {
        // Record inbound reply on contact & stop active reply-sensitive sequences
        db.prepare(`
          UPDATE email_contacts
          SET last_replied_at = CURRENT_TIMESTAMP,
              emails_replied_count = COALESCE(emails_replied_count, 0) + 1,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(contactId);
        recalculateContactScore(contactId);

        // Stop reply-sensitive sequences for this contact email
        const stoppedSeqs = db.prepare(`
          UPDATE email_sequence_enrollments
          SET status = 'stopped_reply',
              stop_reason = 'Recipient replied via email',
              updated_at = CURRENT_TIMESTAMP
          WHERE email = ? AND status = 'active' AND sequence_id IN (SELECT id FROM email_sequences WHERE stop_on_reply = 1)
        `).run(normalizeEmail(m.fromEmail));

        if (stoppedSeqs.changes > 0) {
          db.prepare('UPDATE email_sequences SET replied_count = COALESCE(replied_count, 0) + 1 WHERE id IN (SELECT sequence_id FROM email_sequence_enrollments WHERE email = ? AND status = \'stopped_reply\')')
            .run(normalizeEmail(m.fromEmail));
        }

        // Update matching thread / campaign recipient replied_at
        if (m.threadId) {
          db.prepare("UPDATE email_messages SET replied_at = COALESCE(replied_at, CURRENT_TIMESTAMP) WHERE direction = 'outbound' AND thread_id = ?")
            .run(m.threadId);
        }
        db.prepare("UPDATE email_campaign_recipients SET replied_at = COALESCE(replied_at, CURRENT_TIMESTAMP) WHERE email = ? AND status = 'sent'")
          .run(normalizeEmail(m.fromEmail));

        // Fire incoming_email trigger into native automation engine
        if (triggerEmailAutomationHook) {
          triggerEmailAutomationHook('incoming_email', {
            accountId: account.id,
            messageId: newMsgId,
            contactId,
            email: normalizeEmail(m.fromEmail),
            name: m.fromName,
            subject: m.subject,
            bodyText: m.bodyText
          }).catch(() => {});
        }
      }
    }
  }

  db.prepare("UPDATE email_accounts SET status = 'active', last_error = NULL, last_synced_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
    .run(account.id);

  return { synced: insertedCount, totalScanned: fetched.length };
}

async function syncAllActiveEmailAccounts() {
  const accounts = db.prepare("SELECT * FROM email_accounts WHERE status = 'active'").all();
  let total = 0;
  for (const acc of accounts) {
    try {
      const res = await syncEmailAccount(acc.id, { maxResults: 15 });
      total += res.synced;
    } catch (err) {
      console.warn(`[Email Sync] Account ${acc.email_address} sync error:`, err.message);
    }
  }
  return total;
}

async function processDueScheduledEmails() {
  const due = db.prepare(`
    SELECT * FROM email_messages
    WHERE status = 'scheduled'
      AND scheduled_at IS NOT NULL
      AND datetime(scheduled_at) <= datetime('now')
    ORDER BY scheduled_at ASC
    LIMIT 20
  `).all();

  for (const msg of due) {
    try {
      const claim = db.prepare("UPDATE email_messages SET status = 'sending' WHERE id = ? AND status = 'scheduled'").run(msg.id);
      if (claim.changes === 0) continue;

      const toList = JSON.parse(msg.to_json || '[]');
      const ccList = JSON.parse(msg.cc_json || '[]');
      const bccList = JSON.parse(msg.bcc_json || '[]');
      const attachments = JSON.parse(msg.attachments_json || '[]');

      await sendEmailMessage({
        accountId: msg.account_id,
        to: toList,
        cc: ccList,
        bcc: bccList,
        replyTo: msg.reply_to,
        subject: msg.subject,
        bodyHtml: msg.body_html,
        bodyText: msg.body_text,
        attachments,
        inReplyTo: msg.in_reply_to,
        referencesHeader: msg.references_header,
        threadId: msg.thread_id,
        contactId: msg.contact_id,
        draftId: msg.id
      });
    } catch (err) {
      console.error(`[Scheduled Email] Failed ID ${msg.id}:`, err.message);
    }
  }
}

async function downloadMessageAttachment(messageId, attachmentId) {
  const msg = db.prepare('SELECT * FROM email_messages WHERE id = ?').get(messageId);
  if (!msg) throw new Error('Message not found');
  const attachments = JSON.parse(msg.attachments_json || '[]');
  const att = attachments.find(a => String(a.attachmentId) === String(attachmentId));
  if (!att) throw new Error('Attachment not found on message');

  if (att.localPath && require('node:fs').existsSync(att.localPath)) {
    return {
      filename: att.filename,
      contentType: att.contentType || 'application/octet-stream',
      buffer: require('node:fs').readFileSync(att.localPath)
    };
  }

  const account = db.prepare('SELECT * FROM email_accounts WHERE id = ?').get(msg.account_id);
  if (!account) throw new Error('Email account no longer exists');

  if (account.provider === 'gmail_oauth') {
    const buffer = await fetchGmailAttachment(account, msg.provider_message_id, att.attachmentId);
    return { filename: att.filename, contentType: att.contentType || 'application/octet-stream', buffer };
  }
  if (account.provider === 'microsoft_oauth') {
    const buffer = await fetchMicrosoftAttachment(account, msg.provider_message_id, att.attachmentId);
    return { filename: att.filename, contentType: att.contentType || 'application/octet-stream', buffer };
  }

  throw new Error('Attachment binary unavailable on this account');
}

async function syncMessageFlagsToProvider(messageId, patch = {}) {
  const msg = db.prepare('SELECT * FROM email_messages WHERE id = ?').get(messageId);
  if (!msg || !msg.provider_message_id) return;
  const account = db.prepare('SELECT * FROM email_accounts WHERE id = ?').get(msg.account_id);
  if (!account) return;

  if (account.provider === 'gmail_oauth') {
    const addLabelIds = [];
    const removeLabelIds = [];
    if (patch.is_read === 1) removeLabelIds.push('UNREAD');
    if (patch.is_read === 0) addLabelIds.push('UNREAD');
    if (patch.is_starred === 1) addLabelIds.push('STARRED');
    if (patch.is_starred === 0) removeLabelIds.push('STARRED');
    if (patch.folder === 'archive') removeLabelIds.push('INBOX');
    if (patch.folder === 'spam') { addLabelIds.push('SPAM'); removeLabelIds.push('INBOX'); }
    if (patch.folder === 'trash') { addLabelIds.push('TRASH'); removeLabelIds.push('INBOX'); }
    if (addLabelIds.length || removeLabelIds.length) {
      await modifyGmailMessageLabels(account, msg.provider_message_id, { addLabelIds, removeLabelIds });
    }
  }
}

module.exports = {
  sanitizeAccount,
  logEmailAudit,
  resolveEmailAccount,
  checkAndResetAccountDailyLimit,
  incrementAccountSentCount,
  renderTemplateVariables,
  testEmailAccountConnection,
  sendEmailMessage,
  syncEmailAccount,
  syncAllActiveEmailAccounts,
  processDueScheduledEmails,
  downloadMessageAttachment,
  syncMessageFlagsToProvider,
  registerAutomationTriggerHook
};
