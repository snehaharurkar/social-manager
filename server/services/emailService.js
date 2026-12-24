const crypto = require('node:crypto');
const fs = require('node:fs');
const { query, queryOne, execute, parseJsonField, getSetting, logActivity } = require('../db');
const { getCurrentWorkspaceId } = require('./requestContext');
const {
  resolveSafeContainedPath,
  getWorkspaceScopedUploadDir,
  resolveWorkspaceMediaFile
} = require('./pathSecurity');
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

function cleanAccountLabel(value) {
  if (value === null || value === undefined) return '';
  const trimmed = String(value).trim();
  if (!trimmed || trimmed.toLowerCase() === 'null' || trimmed.toLowerCase() === 'undefined') return '';
  return trimmed;
}

function sanitizeAccount(row) {
  if (!row) return null;
  const metadata = parseJsonField(row.metadata_json, {});
  const customLabel = cleanAccountLabel(row.custom_label);
  const rawDisplayName = cleanAccountLabel(row.display_name);
  const rawSenderName = cleanAccountLabel(row.sender_name);
  const emailAddress = cleanAccountLabel(row.email_address);
  const resolvedDisplayName = customLabel || rawDisplayName || rawSenderName || emailAddress || 'Email Account';
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    provider: row.provider,
    email_address: row.email_address,
    display_name: resolvedDisplayName,
    custom_label: customLabel || null,
    avatar_url: row.avatar_url || null,
    sender_name: rawSenderName || customLabel || rawDisplayName || '',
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

async function logEmailAudit(accountId, actor, action, targetType, targetId, details, status = 'info', workspaceId = null) {
  try {
    const wsId = getCurrentWorkspaceId(workspaceId);
    await execute(
      `INSERT INTO email_audit_logs (workspace_id, account_id, actor, action, target_type, target_id, details, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [wsId, accountId || null, actor || 'system', action, targetType || null, targetId ? String(targetId) : null, details || '', status]
    );
  } catch {}
}

async function resolveEmailAccount(accountId = null, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  if (accountId) {
    const exact = await queryOne('SELECT * FROM email_accounts WHERE id = $1 AND workspace_id = $2', [String(accountId), wsId]);
    if (exact) return exact;
  }
  const def = await queryOne(
    "SELECT * FROM email_accounts WHERE workspace_id = $1 AND is_default = 1 AND status = 'active' ORDER BY updated_at DESC LIMIT 1",
    [wsId]
  );
  if (def) return def;
  const anyActive = await queryOne(
    "SELECT * FROM email_accounts WHERE workspace_id = $1 AND status = 'active' ORDER BY created_at ASC LIMIT 1",
    [wsId]
  );
  if (anyActive) return anyActive;
  return await queryOne('SELECT * FROM email_accounts WHERE workspace_id = $1 ORDER BY created_at ASC LIMIT 1', [wsId]);
}

async function checkAndResetAccountDailyLimit(account) {
  const todayStr = new Date().toISOString().slice(0, 10);
  let sentToday = Number(account.sent_today || 0);
  if (account.last_sent_date !== todayStr) {
    await execute('UPDATE email_accounts SET sent_today = 0, last_sent_date = $1 WHERE id = $2', [todayStr, account.id]);
    sentToday = 0;
  }
  const limit = Number(account.daily_limit || (await getSetting('EMAIL_DAILY_SEND_LIMIT', account.workspace_id)) || 500);
  if (sentToday >= limit) {
    throw new Error(`Daily sending limit (${limit}) reached for "${account.email_address}".`);
  }
}

async function incrementAccountSentCount(accountId) {
  const todayStr = new Date().toISOString().slice(0, 10);
  await execute(
    `UPDATE email_accounts
     SET sent_today = CASE WHEN last_sent_date = $1 THEN COALESCE(sent_today, 0) + 1 ELSE 1 END,
         last_sent_date = $2,
         updated_at = NOW()
     WHERE id = $3`,
    [todayStr, todayStr, accountId]
  );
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

async function getPublicBaseOrigin(workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const origin = (
    process.env.BACKEND_PUBLIC_URL ||
    (await getSetting('BACKEND_PUBLIC_URL', wsId)) ||
    process.env.CLIENT_APP_URL ||
    (await getSetting('CLIENT_APP_URL', wsId)) ||
    'http://localhost:5000'
  )
    .trim()
    .replace(/\/$/, '');
  return origin;
}

/**
 * Where "Unsubscribe" points. With a public https address it is the app's one-click page. While the
 * app only runs on a private computer that page cannot open for readers, so it becomes a reply
 * email that syncEmailAccount recognises (see parseUnsubscribeRequest).
 */
function unsubscribeTarget({ publicOrigin, token, recipient, accountEmail }) {
  const isPublic = /^https:\/\//i.test(publicOrigin) && !/^https:\/\/(localhost|127\.|10\.|192\.168\.)/i.test(publicOrigin);
  if (isPublic || !isValidEmailAddress(accountEmail)) {
    return token
      ? `${publicOrigin}/api/email/unsubscribe/${encodeURIComponent(token)}`
      : `${publicOrigin}/api/email/unsubscribe?email=${encodeURIComponent(recipient)}`;
  }
  return `mailto:${accountEmail}?subject=${encodeURIComponent(token ? `Unsubscribe ${token}` : 'Unsubscribe')}`;
}

/** Returns { token } when an incoming email asks to unsubscribe, otherwise null. */
function parseUnsubscribeRequest(subject) {
  const match = String(subject || '').trim().match(/^unsubscribe(?:\s+([A-Za-z0-9_-]{8,128}))?$/i);
  return match ? { token: match[1] || null } : null;
}

function rewriteTrackingLinksAndPixel(html = '', token, { trackOpens = true, trackClicks = true, baseOrigin = 'http://localhost:5000' } = {}) {
  if (!token) return html;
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
  const status = Number(err?.statusCode || err?.status || err?.response?.status || 0);
  const code = String(err?.code || '').toUpperCase();
  if (status === 429 || /\b429\b/.test(msg) || msg.includes('rate limit')) return true;

  // These failures happen before the provider can accept a send. Timeouts and
  // connection resets are intentionally excluded because delivery may be unknown.
  return ['EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED'].includes(code);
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
        await new Promise((r) => setTimeout(r, 400 * attempt));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function testEmailAccountConnection(accountId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const account = await queryOne('SELECT * FROM email_accounts WHERE id = $1 AND workspace_id = $2', [accountId, wsId]);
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

    await execute("UPDATE email_accounts SET status = 'active', last_error = NULL, updated_at = NOW() WHERE id = $1", [account.id]);
    await logEmailAudit(account.id, 'user', 'account_test', 'email_account', account.id, 'Verified live connection', 'success', wsId);
    return { success: true, message: `Verified ${account.email_address} (${account.provider})`, details };
  } catch (err) {
    const isAuthErr = /reauth|reconnect|revoked|expired|refresh token|invalid credentials|invalid_grant|unauthorized/i.test(err.message || '');
    const nextStatus = isAuthErr ? 'needs_reauth' : 'error';
    await execute('UPDATE email_accounts SET status = $1, last_error = $2, updated_at = NOW() WHERE id = $3', [nextStatus, err.message, account.id]);
    await logEmailAudit(account.id, 'user', 'account_test', 'email_account', account.id, err.message, 'failed', wsId);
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
  headers = {},
  workspaceId = null
}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const toList = parseAddressList(to);
  if (toList.length === 0 && !isDraft) {
    throw new Error('At least one valid recipient email address (To) is required.');
  }

  const account = await resolveEmailAccount(accountId, wsId);
  if (!account) {
    throw new Error('No connected email account found. Connect Gmail, Outlook, or SMTP/IMAP first.');
  }

  const primaryRecipient = toList[0]?.email || '';
  if (!isDraft && !bypassSuppression && primaryRecipient) {
    const sup = await isEmailSuppressed(primaryRecipient, wsId);
    if (sup) {
      await execute(
        `INSERT INTO email_delivery_logs (
           workspace_id, account_id, campaign_id, sequence_id, automation_id, event_rule_id, recipient_email, subject, provider, status, error_message
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'skipped',$10)`,
        [wsId, account.id, campaignId || null, sequenceId || null, automationId || null, eventRuleId || null, primaryRecipient, subject, account.provider, `Blocked: recipient is ${sup.reason}`]
      );
      throw new Error(`Recipient ${primaryRecipient} is suppressed (${sup.reason}).`);
    }
  }

  let contactRow = contactId
    ? await queryOne('SELECT * FROM email_contacts WHERE id = $1 AND workspace_id = $2', [contactId, wsId])
    : null;
  if (!contactRow && primaryRecipient && isValidEmailAddress(primaryRecipient)) {
    contactRow = await queryOne('SELECT * FROM email_contacts WHERE workspace_id = $1 AND email = $2', [wsId, primaryRecipient]);
  }
  const customFields = parseJsonField(contactRow?.custom_fields_json, {});
  const publicOrigin = await getPublicBaseOrigin(wsId);
  const mergedVars = {
    name: contactRow?.name || toList[0]?.name || primaryRecipient.split('@')[0] || '',
    first_name: contactRow?.first_name || contactRow?.name?.split(' ')?.[0] || '',
    last_name: contactRow?.last_name || '',
    company: contactRow?.company || '',
    email: primaryRecipient,
    custom_fields: customFields,
    ...variables
  };

  mergedVars.unsubscribe_url = unsubscribeTarget({
    publicOrigin,
    token: contactRow?.unsubscribe_token,
    recipient: primaryRecipient,
    accountEmail: account.email_address
  });

  const finalSubject = renderTemplateVariables(subject || '(No Subject)', mergedVars);
  let finalHtml = renderTemplateVariables(bodyHtml || '', mergedVars);
  let finalText = renderTemplateVariables(bodyText || '', mergedVars);

  if (!finalHtml && finalText) {
    finalHtml = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;">${finalText.replace(/\n/g, '<br/>')}</div>`;
  }
  if (!finalText && finalHtml) {
    finalText = finalHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }

  if (account.signature_html && !finalHtml.includes('data-sm-signature="1"')) {
    finalHtml = `${finalHtml}<div data-sm-signature="1" style="margin-top:16px;padding-top:12px;border-top:1px solid #e2e8f0;">${account.signature_html}</div>`;
  }

  if (includeUnsubscribe) {
    const unsubHtml = `<div style="margin-top:24px;padding-top:12px;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;text-align:center;">Don't want to receive these emails? <a href="${mergedVars.unsubscribe_url}" style="color:#4f46e5;">Unsubscribe</a>.</div>`;
    finalHtml = `${finalHtml}${unsubHtml}`;
    finalText = `${finalText}\n\nUnsubscribe: ${mergedVars.unsubscribe_url}`;
  }

  const ccList = parseAddressList(cc);
  const bccList = parseAddressList(bcc);
  const effectiveReplyTo = replyTo || account.reply_to || account.email_address;
  const trackingToken = crypto.randomBytes(16).toString('hex');
  const shouldTrackOpens = trackOpens !== undefined ? Boolean(trackOpens) : (await getSetting('EMAIL_TRACK_OPENS', wsId)) !== '0';
  const shouldTrackClicks = trackClicks !== undefined ? Boolean(trackClicks) : (await getSetting('EMAIL_TRACK_CLICKS', wsId)) !== '0';

  if (!isDraft && !scheduledAt && (shouldTrackOpens || shouldTrackClicks)) {
    finalHtml = rewriteTrackingLinksAndPixel(finalHtml, trackingToken, {
      trackOpens: shouldTrackOpens,
      trackClicks: shouldTrackClicks,
      baseOrigin: publicOrigin
    });
  }

  const normalizedThreadId = threadId || inReplyTo || `th_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const snippet = String(finalText || '').slice(0, 180);

  let rowId = draftId ? Number(draftId) : null;
  const folderVal = isDraft ? 'drafts' : scheduledAt ? 'scheduled' : 'sent';
  const statusVal = isDraft ? 'draft' : scheduledAt ? 'scheduled' : 'sending';

  if (rowId) {
    await execute(
      `UPDATE email_messages
       SET account_id = $1, thread_id = $2, folder = $3, to_json = $4::jsonb, cc_json = $5::jsonb, bcc_json = $6::jsonb, reply_to = $7,
           subject = $8, snippet = $9, body_text = $10, body_html = $11, attachments_json = $12::jsonb, has_attachments = $13,
           contact_id = $14, tracking_token = $15, status = $16, scheduled_at = $17, timezone = $18, error_message = NULL,
           updated_at = NOW()
       WHERE id = $19 AND workspace_id = $20`,
      [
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
        rowId,
        wsId
      ]
    );
  } else {
    const inserted = await queryOne(
      `INSERT INTO email_messages (
         workspace_id, account_id, thread_id, in_reply_to, references_header, folder, direction,
         from_name, from_email, to_json, cc_json, bcc_json, reply_to,
         subject, snippet, body_text, body_html, attachments_json, has_attachments,
         is_read, contact_id, campaign_id, sequence_id, automation_id,
         tracking_token, status, scheduled_at, timezone
       ) VALUES ($1,$2,$3,$4,$5,$6,'outbound',$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16,$17::jsonb,$18,1,$19,$20,$21,$22,$23,$24,$25,$26)
       RETURNING id`,
      [
        wsId,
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
      ]
    );
    rowId = Number(inserted.id);
  }

  if (isDraft || scheduledAt) {
    const saved = await queryOne('SELECT * FROM email_messages WHERE id = $1', [rowId]);
    await logEmailAudit(account.id, 'user', isDraft ? 'draft_saved' : 'email_scheduled', 'email_message', rowId, `${finalSubject} -> ${primaryRecipient}`, 'success', wsId);
    return { success: true, message: saved, status: statusVal };
  }

  try {
    await checkAndResetAccountDailyLimit(account);

    const fromFormatted = account.sender_name
      ? `"${String(account.sender_name).replace(/"/g, '')}" <${account.email_address}>`
      : account.email_address;

    const providerResult = await dispatchThroughProvider(account, {
      from: fromFormatted,
      to: toList.map((r) => (r.name ? `"${r.name}" <${r.email}>` : r.email)).join(', '),
      cc: ccList.length > 0 ? ccList.map((r) => r.email).join(', ') : undefined,
      bcc: bccList.length > 0 ? bccList.map((r) => r.email).join(', ') : undefined,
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

    await incrementAccountSentCount(account.id);

    await execute(
      `UPDATE email_messages
       SET provider_message_id = COALESCE($1, provider_message_id),
           thread_id = COALESCE($2, thread_id),
           message_id_header = COALESCE($3, message_id_header),
           folder = 'sent',
           status = 'sent',
           error_message = NULL,
           sent_at = NOW(),
           updated_at = NOW()
       WHERE id = $4`,
      [providerResult.providerMessageId, providerResult.providerThreadId, providerResult.messageIdHeader, rowId]
    );

    await execute(
      `INSERT INTO email_delivery_logs (
         workspace_id, account_id, message_row_id, campaign_id, sequence_id, automation_id, event_rule_id, recipient_email, subject, provider, status, provider_message_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'sent',$11)`,
      [wsId, account.id, rowId, campaignId || null, sequenceId || null, automationId || null, eventRuleId || null, primaryRecipient, finalSubject, account.provider, providerResult.providerMessageId || null]
    );

    if (!contactRow && isValidEmailAddress(primaryRecipient) && (await getSetting('EMAIL_AUTO_CREATE_CONTACTS', wsId)) !== '0') {
      contactRow = (await upsertEmailContact({ email: primaryRecipient, name: toList[0]?.name || undefined, source: 'outbound_email' }, wsId)).contact;
    }
    if (contactRow?.id) {
      await execute(
        `UPDATE email_contacts
         SET emails_sent_count = COALESCE(emails_sent_count, 0) + 1,
             last_emailed_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [contactRow.id]
      );
      await recalculateContactScore(contactRow.id);
    }

    await logActivity('email', 'email_sent', 'success', `Sent "${finalSubject}" to ${primaryRecipient} via ${account.email_address}`, wsId);
    await logEmailAudit(account.id, 'user', 'email_sent', 'email_message', rowId, `To: ${primaryRecipient} | Subject: ${finalSubject}`, 'success', wsId);

    const sentRow = await queryOne('SELECT * FROM email_messages WHERE id = $1', [rowId]);
    return { success: true, message: sentRow, trackingToken };
  } catch (err) {
    await execute(
      `UPDATE email_messages
       SET status = 'failed',
           error_message = $1,
           retry_count = COALESCE(retry_count, 0) + 1,
           updated_at = NOW()
       WHERE id = $2`,
      [err.message, rowId]
    );

    await execute(
      `INSERT INTO email_delivery_logs (
         workspace_id, account_id, message_row_id, campaign_id, sequence_id, automation_id, event_rule_id, recipient_email, subject, provider, status, error_message
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'failed',$11)`,
      [wsId, account.id, rowId, campaignId || null, sequenceId || null, automationId || null, eventRuleId || null, primaryRecipient, finalSubject, account.provider, err.message]
    );

    await logActivity('email', 'email_failed', 'failed', `Email to ${primaryRecipient} failed: ${err.message}`, wsId);
    await logEmailAudit(account.id, 'system', 'email_failed', 'email_message', rowId, err.message, 'failed', wsId);
    throw err;
  }
}

async function syncEmailAccount(accountId, { maxResults = 25, workspaceId = null } = {}) {
  const account = workspaceId
    ? await queryOne('SELECT * FROM email_accounts WHERE id = $1 AND workspace_id = $2', [accountId, workspaceId])
    : await queryOne('SELECT * FROM email_accounts WHERE id = $1', [accountId]);
  if (!account) throw new Error('Email account not found');
  const wsId = account.workspace_id;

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
    await execute("UPDATE email_accounts SET status = 'error', last_error = $1, updated_at = NOW() WHERE id = $2", [err.message, account.id]);
    throw err;
  }

  let insertedCount = 0;
  const autoCreateContacts = (await getSetting('EMAIL_AUTO_CREATE_CONTACTS', wsId)) !== '0';

  for (const m of fetched) {
    let contactId = null;
    const isBounce =
      /mailer-daemon|postmaster/i.test(m.fromEmail || '') ||
      /delivery status notification|undeliverable|mail delivery failed|returned mail/i.test(m.subject || '');

    if (m.direction === 'inbound' && !isBounce && isValidEmailAddress(m.fromEmail)) {
      const existingC = await queryOne('SELECT id FROM email_contacts WHERE workspace_id = $1 AND email = $2', [wsId, normalizeEmail(m.fromEmail)]);
      if (existingC) {
        contactId = existingC.id;
      } else if (autoCreateContacts) {
        const created = await upsertEmailContact(
          {
            email: m.fromEmail,
            name: m.fromName || undefined,
            source: 'inbound_email',
            lead_status: 'new'
          },
          wsId
        );
        contactId = created.contact.id;
      }
    }

    const inserted = await queryOne(
      `INSERT INTO email_messages (
         workspace_id, account_id, provider_message_id, thread_id, message_id_header, in_reply_to, references_header,
         folder, direction, from_name, from_email, to_json, cc_json, reply_to,
         subject, snippet, body_text, body_html, attachments_json, has_attachments,
         is_read, is_starred, labels_json, contact_id, status, received_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15,$16,$17,$18,$19::jsonb,$20,$21,$22,$23::jsonb,$24,'received',$25)
       ON CONFLICT (account_id, provider_message_id) WHERE provider_message_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [
        wsId,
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
      ]
    );

    if (inserted) {
      insertedCount++;
      const newMsgId = Number(inserted.id);

      const unsubscribe = m.direction === 'inbound' && !isBounce ? parseUnsubscribeRequest(m.subject) : null;
      if (unsubscribe) {
        // The token finds the address we wrote to, even when the reply comes from another one.
        const tokenContact = unsubscribe.token
          ? await queryOne('SELECT email FROM email_contacts WHERE workspace_id = $1 AND unsubscribe_token = $2', [wsId, unsubscribe.token])
          : null;
        await addEmailSuppression(tokenContact?.email || m.fromEmail, 'unsubscribed', 'reply_email', wsId);
      }

      if (isBounce && m.bodyText) {
        const failedMatch = m.bodyText.match(/([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g) || [];
        const bouncedTarget = failedMatch.find((e) => e.toLowerCase() !== account.email_address.toLowerCase() && !/mailer-daemon|postmaster/i.test(e));
        if (bouncedTarget) {
          await addEmailSuppression(bouncedTarget, 'hard_bounce', 'bounce_detector', wsId);
          await execute(
            "UPDATE email_messages SET bounced_at = NOW(), status = 'bounced' WHERE workspace_id = $1 AND direction = 'outbound' AND to_json::text ILIKE $2",
            [wsId, `%${bouncedTarget.toLowerCase()}%`]
          );
          await execute(
            "UPDATE email_campaign_recipients SET status = 'bounced' WHERE workspace_id = $1 AND email = $2",
            [wsId, bouncedTarget.toLowerCase()]
          );
        }
      } else if (m.direction === 'inbound' && contactId) {
        await execute(
          `UPDATE email_contacts
           SET last_replied_at = NOW(),
               emails_replied_count = COALESCE(emails_replied_count, 0) + 1,
               updated_at = NOW()
           WHERE id = $1`,
          [contactId]
        );
        await recalculateContactScore(contactId);

        const stoppedSeqs = await query(
          `UPDATE email_sequence_enrollments
           SET status = 'stopped_reply',
               stop_reason = 'Recipient replied via email',
               updated_at = NOW()
           WHERE workspace_id = $1 AND email = $2 AND status = 'active'
             AND sequence_id IN (SELECT id FROM email_sequences WHERE stop_on_reply = 1)
           RETURNING sequence_id`,
          [wsId, normalizeEmail(m.fromEmail)]
        );

        if (stoppedSeqs.length > 0) {
          const seqIds = Array.from(new Set(stoppedSeqs.map((s) => s.sequence_id)));
          await execute(
            'UPDATE email_sequences SET replied_count = COALESCE(replied_count, 0) + 1 WHERE id = ANY($1::bigint[])',
            [seqIds]
          );
        }

        if (m.threadId) {
          await execute(
            "UPDATE email_messages SET replied_at = COALESCE(replied_at, NOW()) WHERE workspace_id = $1 AND direction = 'outbound' AND thread_id = $2",
            [wsId, m.threadId]
          );
        }
        await execute(
          "UPDATE email_campaign_recipients SET replied_at = COALESCE(replied_at, NOW()) WHERE workspace_id = $1 AND email = $2 AND status = 'sent'",
          [wsId, normalizeEmail(m.fromEmail)]
        );

        if (triggerEmailAutomationHook) {
          triggerEmailAutomationHook(
            'incoming_email',
            {
              accountId: account.id,
              messageId: newMsgId,
              contactId,
              email: normalizeEmail(m.fromEmail),
              name: m.fromName,
              subject: m.subject,
              bodyText: m.bodyText
            },
            wsId
          ).catch(() => {});
        }
      }
    }
  }

  await execute("UPDATE email_accounts SET status = 'active', last_error = NULL, last_synced_at = NOW(), updated_at = NOW() WHERE id = $1", [account.id]);

  return { synced: insertedCount, totalScanned: fetched.length };
}

async function syncAllActiveEmailAccounts(workspaceId = null) {
  const accounts = workspaceId
    ? await query("SELECT * FROM email_accounts WHERE workspace_id = $1 AND status = 'active'", [workspaceId])
    : await query("SELECT * FROM email_accounts WHERE status = 'active'");
  let total = 0;
  for (const acc of accounts) {
    try {
      const res = await syncEmailAccount(acc.id, { maxResults: 15, workspaceId: acc.workspace_id });
      total += res.synced;
    } catch (err) {
      console.warn(`[Email Sync] Account ${acc.email_address} sync error:`, err.message);
    }
  }
  return total;
}

async function processDueScheduledEmails() {
  const due = await query(`
    SELECT * FROM email_messages
    WHERE status = 'scheduled'
      AND scheduled_at IS NOT NULL
      AND scheduled_at <= NOW()
    ORDER BY scheduled_at ASC
    LIMIT 20
  `);

  for (const msg of due) {
    try {
      const claim = await execute("UPDATE email_messages SET status = 'sending' WHERE id = $1 AND status = 'scheduled'", [msg.id]);
      if (claim.rowCount === 0) continue;

      await sendEmailMessage({
        accountId: msg.account_id,
        to: parseJsonField(msg.to_json, []),
        cc: parseJsonField(msg.cc_json, []),
        bcc: parseJsonField(msg.bcc_json, []),
        replyTo: msg.reply_to,
        subject: msg.subject,
        bodyHtml: msg.body_html,
        bodyText: msg.body_text,
        attachments: parseJsonField(msg.attachments_json, []),
        inReplyTo: msg.in_reply_to,
        referencesHeader: msg.references_header,
        threadId: msg.thread_id,
        contactId: msg.contact_id,
        draftId: msg.id,
        workspaceId: msg.workspace_id
      });
    } catch (err) {
      console.error(`[Scheduled Email] Failed ID ${msg.id}:`, err.message);
    }
  }
}

async function downloadMessageAttachment(messageId, attachmentId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const msg = await queryOne('SELECT * FROM email_messages WHERE id = $1 AND workspace_id = $2', [messageId, wsId]);
  if (!msg) throw new Error('Message not found');
  const attachments = parseJsonField(msg.attachments_json, []);
  const att = attachments.find((a) => String(a.attachmentId) === String(attachmentId));
  if (!att) throw new Error('Attachment not found on message');

  if (att.assetId || att.url) {
    const resolved = await resolveWorkspaceMediaFile({
      assetId: att.assetId || null,
      mediaUrl: att.url || null,
      workspaceId: wsId
    }).catch(() => null);
    if (resolved?.filePath && fs.existsSync(resolved.filePath)) {
      return {
        filename: att.filename,
        contentType: att.contentType || 'application/octet-stream',
        buffer: fs.readFileSync(resolved.filePath)
      };
    }
  }

  if (att.localPath) {
    const wsAttachDir = getWorkspaceScopedUploadDir(wsId, 'email_attachments');
    const safePath = resolveSafeContainedPath(att.localPath, wsAttachDir, { mustExist: true });
    return {
      filename: att.filename,
      contentType: att.contentType || 'application/octet-stream',
      buffer: fs.readFileSync(safePath)
    };
  }

  const account = await queryOne('SELECT * FROM email_accounts WHERE id = $1', [msg.account_id]);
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
  const msg = await queryOne('SELECT * FROM email_messages WHERE id = $1', [messageId]);
  if (!msg || !msg.provider_message_id) return;
  const account = await queryOne('SELECT * FROM email_accounts WHERE id = $1', [msg.account_id]);
  if (!account) return;

  if (account.provider === 'gmail_oauth') {
    const addLabelIds = [];
    const removeLabelIds = [];
    if (patch.is_read === 1) removeLabelIds.push('UNREAD');
    if (patch.is_read === 0) addLabelIds.push('UNREAD');
    if (patch.is_starred === 1) addLabelIds.push('STARRED');
    if (patch.is_starred === 0) removeLabelIds.push('STARRED');
    if (patch.folder === 'archive') removeLabelIds.push('INBOX');
    if (patch.folder === 'spam') {
      addLabelIds.push('SPAM');
      removeLabelIds.push('INBOX');
    }
    if (patch.folder === 'trash') {
      addLabelIds.push('TRASH');
      removeLabelIds.push('INBOX');
    }
    if (addLabelIds.length || removeLabelIds.length) {
      await modifyGmailMessageLabels(account, msg.provider_message_id, { addLabelIds, removeLabelIds });
    }
  }
}

module.exports = {
  sanitizeAccount,
  isRetryableNetworkError,
  logEmailAudit,
  resolveEmailAccount,
  checkAndResetAccountDailyLimit,
  incrementAccountSentCount,
  renderTemplateVariables,
  testEmailAccountConnection,
  sendEmailMessage,
  unsubscribeTarget,
  parseUnsubscribeRequest,
  syncEmailAccount,
  syncAllActiveEmailAccounts,
  processDueScheduledEmails,
  downloadMessageAttachment,
  syncMessageFlagsToProvider,
  registerAutomationTriggerHook
};
