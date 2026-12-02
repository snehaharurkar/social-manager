const { db, logActivity } = require('../db');
const { readSpreadsheetMatrix } = require('./spreadsheet');
const {
  GRAPH_BASE,
  formatPhoneNumber,
  resolveWhatsAppAccount
} = require('./whatsappAccounts');
const {
  sendRichWhatsAppMessage,
  isWithinCustomerServiceWindow,
  renderWhatsAppTemplate
} = require('./whatsapp');

function parseJson(raw, fallback) {
  if (!raw) return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

// ============================================================================
// CONTACT IMPORT & AUDIENCE SEGMENTATION
// ============================================================================
async function importWhatsAppContactsFromFile(filePath, { accountId = '', source = 'import', listId = null, defaultOptIn = 'opted_in' } = {}) {
  const { rawMatrix } = await readSpreadsheetMatrix(filePath);
  if (!rawMatrix || rawMatrix.length < 2) {
    throw new Error('Spreadsheet must include a header row and at least one contact row.');
  }

  const headers = rawMatrix[0].map((h) => String(h || '').trim().toLowerCase());
  const findCol = (candidates) => headers.findIndex((h) => candidates.some((c) => h.includes(c)));

  const phoneIdx = findCol(['phone', 'whatsapp', 'mobile', 'number', 'tel']);
  const nameIdx = findCol(['name', 'full_name', 'customer', 'lead']);
  const emailIdx = findCol(['email', 'mail']);
  const locIdx = findCol(['location', 'city', 'country', 'state']);
  const tagsIdx = findCol(['tag', 'label', 'segment']);
  const statusIdx = findCol(['status', 'stage']);
  const notesIdx = findCol(['note', 'remark', 'comment']);

  if (phoneIdx === -1) {
    throw new Error('Could not find a Phone / WhatsApp / Mobile column in the uploaded file.');
  }

  const acct = resolveWhatsAppAccount(accountId);
  const targetAcctId = acct ? acct.id : (accountId || '');

  let imported = 0;
  let updated = 0;
  let skipped = 0;

  for (let i = 1; i < rawMatrix.length; i++) {
    const row = rawMatrix[i];
    if (!Array.isArray(row)) continue;
    const rawPhone = String(row[phoneIdx] || '').trim();
    const cleanPhone = formatPhoneNumber(rawPhone);
    if (!cleanPhone || cleanPhone.length < 7) {
      skipped++;
      continue;
    }

    const name = nameIdx >= 0 ? String(row[nameIdx] || '').trim() : '';
    const email = emailIdx >= 0 ? String(row[emailIdx] || '').trim() : null;
    const location = locIdx >= 0 ? String(row[locIdx] || '').trim() : null;
    const tags = tagsIdx >= 0 ? String(row[tagsIdx] || '').trim() : 'imported';
    const status = statusIdx >= 0 && row[statusIdx] ? String(row[statusIdx]).trim().toLowerCase() : 'new';
    const notes = notesIdx >= 0 ? String(row[notesIdx] || '').trim() : '';

    const customFields = {};
    headers.forEach((h, idx) => {
      if (![phoneIdx, nameIdx, emailIdx, locIdx, tagsIdx, statusIdx, notesIdx].includes(idx) && h && row[idx] !== '') {
        customFields[h] = String(row[idx]);
      }
    });

    const existing = db.prepare('SELECT id FROM whatsapp_contacts WHERE account_id = ? AND phone_number = ?').get(targetAcctId, cleanPhone);
    db.prepare(`
      INSERT INTO whatsapp_contacts (
        account_id, phone_number, name, email, location, source, status, tags, notes, custom_fields_json, opt_in_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, phone_number) DO UPDATE SET
        name = COALESCE(NULLIF(excluded.name, ''), whatsapp_contacts.name),
        email = COALESCE(excluded.email, whatsapp_contacts.email),
        location = COALESCE(excluded.location, whatsapp_contacts.location),
        tags = COALESCE(NULLIF(excluded.tags, ''), whatsapp_contacts.tags),
        notes = COALESCE(NULLIF(excluded.notes, ''), whatsapp_contacts.notes),
        updated_at = CURRENT_TIMESTAMP
    `).run(
      targetAcctId,
      cleanPhone,
      name || `Contact ${cleanPhone}`,
      email || null,
      location || null,
      source,
      status || 'new',
      tags,
      notes,
      JSON.stringify(customFields),
      defaultOptIn
    );

    const saved = db.prepare('SELECT id FROM whatsapp_contacts WHERE account_id = ? AND phone_number = ?').get(targetAcctId, cleanPhone);
    if (listId && saved) {
      db.prepare('INSERT OR IGNORE INTO whatsapp_list_members (list_id, contact_id) VALUES (?, ?)').run(Number(listId), saved.id);
    }

    if (existing) updated++;
    else imported++;
  }

  logActivity('whatsapp', 'contacts_import', 'success', `Imported ${imported}, updated ${updated}, skipped ${skipped} WhatsApp contacts`);
  return { imported, updated, skipped, accountId: targetAcctId };
}

function queryAudienceContacts(accountId, filter = {}, excludedIds = []) {
  const cleanFilter = parseJson(filter, {});
  const excludeSet = new Set((Array.isArray(excludedIds) ? excludedIds : parseJson(excludedIds, [])).map((x) => Number(x)));

  let sql = 'SELECT DISTINCT c.* FROM whatsapp_contacts c';
  const params = [];

  if (cleanFilter.listId) {
    sql += ' INNER JOIN whatsapp_list_members lm ON lm.contact_id = c.id AND lm.list_id = ?';
    params.push(Number(cleanFilter.listId));
  }

  sql += ' WHERE 1=1';
  if (accountId && accountId !== 'all') {
    sql += ' AND c.account_id = ?';
    params.push(accountId);
  }
  if (cleanFilter.optInOnly !== false) {
    sql += " AND COALESCE(c.opt_in_status, 'opted_in') != 'opted_out'";
  }
  if (cleanFilter.optInStatus && cleanFilter.optInStatus !== 'all') {
    sql += ' AND c.opt_in_status = ?';
    params.push(cleanFilter.optInStatus);
  }
  if (cleanFilter.status && cleanFilter.status !== 'all') {
    sql += ' AND c.status = ?';
    params.push(cleanFilter.status);
  }
  if (cleanFilter.leadQuality && cleanFilter.leadQuality !== 'all') {
    sql += ' AND c.lead_quality = ?';
    params.push(cleanFilter.leadQuality);
  }
  if (cleanFilter.tag) {
    sql += ' AND LOWER(COALESCE(c.tags, \'\')) LIKE ?';
    params.push(`%${String(cleanFilter.tag).trim().toLowerCase()}%`);
  }
  if (cleanFilter.location) {
    sql += ' AND LOWER(COALESCE(c.location, \'\')) LIKE ?';
    params.push(`%${String(cleanFilter.location).trim().toLowerCase()}%`);
  }
  if (cleanFilter.search) {
    sql += ' AND (LOWER(COALESCE(c.name, \'\')) LIKE ? OR c.phone_number LIKE ? OR LOWER(COALESCE(c.tags, \'\')) LIKE ?)';
    const q = `%${String(cleanFilter.search).trim().toLowerCase()}%`;
    params.push(q, q, q);
  }
  if (Array.isArray(cleanFilter.contactIds) && cleanFilter.contactIds.length > 0) {
    sql += ` AND c.id IN (${cleanFilter.contactIds.map(() => '?').join(',')})`;
    params.push(...cleanFilter.contactIds.map(Number));
  }

  sql += ' ORDER BY c.id DESC';
  let rows = db.prepare(sql).all(...params);

  if (excludeSet.size > 0) {
    rows = rows.filter((r) => !excludeSet.has(Number(r.id)));
  }
  if (cleanFilter.require24hWindow) {
    rows = rows.filter((r) => isWithinCustomerServiceWindow(r));
  }
  if (cleanFilter.customFieldKey && cleanFilter.customFieldValue !== undefined) {
    const key = String(cleanFilter.customFieldKey);
    const val = String(cleanFilter.customFieldValue).toLowerCase();
    rows = rows.filter((r) => {
      const cf = parseJson(r.custom_fields_json, {});
      return String(cf[key] || '').toLowerCase().includes(val);
    });
  }
  if (cleanFilter.daysSinceInteraction) {
    const cutoff = Date.now() - Number(cleanFilter.daysSinceInteraction) * 86400 * 1000;
    rows = rows.filter((r) => !r.last_contacted_at || Date.parse(r.last_contacted_at) >= cutoff);
  }

  return rows;
}

// ============================================================================
// TEMPLATE MANAGEMENT (LOCAL + OFFICIAL META GRAPH API SYNC/SUBMIT)
// ============================================================================
function extractTemplateVariables(text = '') {
  const vars = new Set();
  const str = String(text || '');
  for (const m of str.matchAll(/\{\{([a-zA-Z0-9_]+)\}\}/g)) {
    vars.add(m[1]);
  }
  return [...vars];
}

async function syncTemplatesFromMeta(accountId) {
  const acct = resolveWhatsAppAccount(accountId);
  if (!acct) throw new Error('WhatsApp account not found.');
  if (acct.connection_type !== 'cloud_api' || !acct.waba_id || !acct.accessToken) {
    throw new Error('Syncing Meta templates requires a Cloud API account with WABA ID (WhatsApp Business Account ID) and Access Token configured.');
  }

  const res = await fetch(
    `${GRAPH_BASE}/${encodeURIComponent(acct.waba_id)}/message_templates?limit=100`,
    { headers: { Authorization: `Bearer ${acct.accessToken}` } }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    throw new Error(data.error?.message || `Meta Template Sync failed (${res.status})`);
  }

  const list = Array.isArray(data.data) ? data.data : [];
  for (const tpl of list) {
    const comps = Array.isArray(tpl.components) ? tpl.components : [];
    const headerComp = comps.find((c) => c.type === 'HEADER');
    const bodyComp = comps.find((c) => c.type === 'BODY');
    const footerComp = comps.find((c) => c.type === 'FOOTER');
    const buttonsComp = comps.find((c) => c.type === 'BUTTONS');
    const bodyText = bodyComp?.text || '';
    const vars = extractTemplateVariables(bodyText);

    db.prepare(`
      INSERT INTO whatsapp_templates (
        account_id, meta_template_id, name, category, language, status,
        header_type, header_text, body_text, footer_text, buttons_json,
        variables_json, components_json, rejection_reason, synced_from_meta
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT(account_id, name, language) DO UPDATE SET
        meta_template_id = excluded.meta_template_id,
        category = excluded.category,
        status = excluded.status,
        header_type = excluded.header_type,
        header_text = excluded.header_text,
        body_text = excluded.body_text,
        footer_text = excluded.footer_text,
        buttons_json = excluded.buttons_json,
        variables_json = excluded.variables_json,
        components_json = excluded.components_json,
        rejection_reason = excluded.rejection_reason,
        synced_from_meta = 1,
        updated_at = CURRENT_TIMESTAMP
    `).run(
      acct.id,
      tpl.id || null,
      tpl.name,
      tpl.category || 'UTILITY',
      tpl.language || 'en_US',
      tpl.status || 'PENDING',
      headerComp?.format || (headerComp ? 'TEXT' : 'NONE'),
      headerComp?.text || '',
      bodyText,
      footerComp?.text || '',
      JSON.stringify(buttonsComp?.buttons || []),
      JSON.stringify(vars),
      JSON.stringify(comps),
      tpl.rejected_reason || null
    );
  }

  return { syncedCount: list.length };
}

async function submitTemplateToMeta(templateId) {
  const tpl = db.prepare('SELECT * FROM whatsapp_templates WHERE id = ?').get(templateId);
  if (!tpl) throw new Error('Template not found.');
  const acct = resolveWhatsAppAccount(tpl.account_id);
  if (!acct || acct.connection_type !== 'cloud_api' || !acct.waba_id || !acct.accessToken) {
    throw new Error('Submitting templates to Meta requires Cloud API credentials including WABA ID.');
  }

  const components = [];
  if (tpl.header_type && tpl.header_type !== 'NONE' && tpl.header_text) {
    components.push({ type: 'HEADER', format: 'TEXT', text: tpl.header_text });
  }
  components.push({ type: 'BODY', text: tpl.body_text });
  if (tpl.footer_text) {
    components.push({ type: 'FOOTER', text: tpl.footer_text });
  }
  const btns = parseJson(tpl.buttons_json, []);
  if (Array.isArray(btns) && btns.length > 0) {
    components.push({ type: 'BUTTONS', buttons: btns });
  }

  const res = await fetch(`${GRAPH_BASE}/${encodeURIComponent(acct.waba_id)}/message_templates`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${acct.accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      name: tpl.name.toLowerCase().replace(/[^a-z0-9_]/g, '_'),
      category: tpl.category || 'UTILITY',
      language: tpl.language || 'en_US',
      components
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    throw new Error(data.error?.message || `Meta template submission failed (${res.status})`);
  }

  db.prepare(`
    UPDATE whatsapp_templates
    SET meta_template_id = ?, status = ?, synced_from_meta = 1, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(data.id || tpl.meta_template_id, data.status || 'PENDING', tpl.id);

  return db.prepare('SELECT * FROM whatsapp_templates WHERE id = ?').get(tpl.id);
}

// ============================================================================
// CAMPAIGN EXECUTION & SAFE FAILED-ONLY RETRY
// ============================================================================
async function launchWhatsAppCampaign(campaignId, { retryFailedOnly = false, allowSimulated = false } = {}) {
  const campaign = db.prepare('SELECT * FROM whatsapp_campaigns WHERE id = ?').get(campaignId);
  if (!campaign) throw new Error('Campaign not found.');

  const acct = resolveWhatsAppAccount(campaign.account_id);
  if (!acct) throw new Error('Target WhatsApp Business account not found.');

  if (!retryFailedOnly) {
    const existingRecipients = db.prepare('SELECT COUNT(*) as c FROM whatsapp_campaign_recipients WHERE campaign_id = ?').get(campaign.id).c;
    if (existingRecipients === 0) {
      const audience = queryAudienceContacts(
        acct.id,
        parseJson(campaign.audience_filter_json, {}),
        parseJson(campaign.excluded_contact_ids_json, [])
      );
      if (audience.length === 0) {
        throw new Error('No eligible opted-in recipients match the campaign audience filters.');
      }

      const insertStmt = db.prepare(`
        INSERT INTO whatsapp_campaign_recipients (campaign_id, account_id, contact_id, phone_number, contact_name, status)
        VALUES (?, ?, ?, ?, ?, 'pending')
      `);
      for (const c of audience) {
        insertStmt.run(campaign.id, acct.id, c.id, c.phone_number, c.name || c.phone_number);
      }
      db.prepare('UPDATE whatsapp_campaigns SET total_recipients = ?, status = ?, started_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(audience.length, 'sending', campaign.id);
    } else {
      db.prepare("UPDATE whatsapp_campaigns SET status = 'sending', started_at = COALESCE(started_at, CURRENT_TIMESTAMP) WHERE id = ?").run(campaign.id);
    }
  } else {
    db.prepare("UPDATE whatsapp_campaigns SET status = 'sending' WHERE id = ?").run(campaign.id);
  }

  const targetStatus = retryFailedOnly ? 'failed' : 'pending';
  const queue = db.prepare('SELECT * FROM whatsapp_campaign_recipients WHERE campaign_id = ? AND status = ? ORDER BY id ASC')
    .all(campaign.id, targetStatus);

  const tplParams = parseJson(campaign.template_params_json, []);
  const interactive = parseJson(campaign.interactive_json, null);

  for (const rec of queue) {
    const contact = db.prepare('SELECT * FROM whatsapp_contacts WHERE id = ?').get(rec.contact_id);
    if (contact && contact.opt_in_status === 'opted_out') {
      db.prepare("UPDATE whatsapp_campaign_recipients SET status = 'skipped', error_message = 'Opted out' WHERE id = ?").run(rec.id);
      continue;
    }

    // Build template components if template campaign
    let templatePayload = null;
    if (campaign.message_type === 'template' && campaign.template_name) {
      const components = tplParams.length > 0
        ? [{
            type: 'body',
            parameters: tplParams.map((p) => ({
              type: 'text',
              text: renderWhatsAppTemplate(String(p), {
                name: contact?.name || rec.contact_name || 'Customer',
                phone: rec.phone_number,
                email: contact?.email || ''
              })
            }))
          }]
        : [];
      templatePayload = {
        name: campaign.template_name,
        language: campaign.template_language || 'en_US',
        components
      };
    }

    try {
      const sendRes = await sendRichWhatsAppMessage({
        accountId: acct.id,
        toPhone: rec.phone_number,
        messageType: campaign.message_type || 'text',
        content: campaign.body_text || '',
        mediaUrl: campaign.media_url || null,
        interactive,
        template: templatePayload,
        allowSimulated,
        enforce24hWindow: campaign.message_type !== 'template' && acct.messagingSettings?.enforce24hWindowForFreeform === true,
        senderName: acct.account_name
      });

      db.prepare(`
        UPDATE whatsapp_campaign_recipients
        SET status = ?, external_message_id = ?, error_message = NULL, sent_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(sendRes.status === 'delivered' ? 'delivered' : 'sent', sendRes.externalMessageId, rec.id);
    } catch (err) {
      db.prepare(`
        UPDATE whatsapp_campaign_recipients
        SET status = 'failed', error_message = ?
        WHERE id = ?
      `).run(err.message, rec.id);
    }
  }

  const counts = db.prepare(`
    SELECT
      COUNT(*) as total_c,
      SUM(CASE WHEN status IN ('sent','delivered','read') THEN 1 ELSE 0 END) as sent_c,
      SUM(CASE WHEN status IN ('delivered','read') THEN 1 ELSE 0 END) as deliv_c,
      SUM(CASE WHEN status = 'read' THEN 1 ELSE 0 END) as read_c,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as fail_c,
      SUM(CASE WHEN replied_at IS NOT NULL THEN 1 ELSE 0 END) as rep_c
    FROM whatsapp_campaign_recipients WHERE campaign_id = ?
  `).get(campaign.id);

  const finalStatus = (counts.sent_c || 0) === 0 && (counts.fail_c || 0) > 0 ? 'failed' : 'completed';
  db.prepare(`
    UPDATE whatsapp_campaigns
    SET status = ?, total_recipients = ?, sent_count = ?, delivered_count = ?, read_count = ?, failed_count = ?, reply_count = ?,
        completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(
    finalStatus,
    counts.total_c || 0,
    counts.sent_c || 0,
    counts.deliv_c || 0,
    counts.read_c || 0,
    counts.fail_c || 0,
    counts.rep_c || 0,
    campaign.id
  );

  logActivity('whatsapp', 'campaign_completed', finalStatus === 'completed' ? 'success' : 'failed', `Campaign "${campaign.name}": ${counts.sent_c || 0} sent, ${counts.fail_c || 0} failed`);
  return db.prepare('SELECT * FROM whatsapp_campaigns WHERE id = ?').get(campaign.id);
}

// ============================================================================
// SCHEDULER HOOKS: SCHEDULED MESSAGES & SCHEDULED CAMPAIGNS
// ============================================================================
function computeNextRecurrence(currentIso, recurrence = 'none') {
  if (!recurrence || recurrence === 'none') return null;
  const base = Date.parse(currentIso) || Date.now();
  const d = new Date(base);
  if (recurrence === 'daily') d.setUTCDate(d.getUTCDate() + 1);
  else if (recurrence === 'weekly') d.setUTCDate(d.getUTCDate() + 7);
  else if (recurrence === 'monthly') d.setUTCMonth(d.getUTCMonth() + 1);
  else return null;
  return d.toISOString();
}

async function executeScheduledWhatsAppRow(row, { allowSimulated = false } = {}) {
  const recipients = parseJson(row.recipients_json, []);
  if (!Array.isArray(recipients) || recipients.length === 0) {
    db.prepare("UPDATE whatsapp_scheduled_messages SET status = 'failed', error_message = 'No recipients configured', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(row.id);
    return;
  }

  let sentCount = 0;
  let failedCount = 0;
  let lastError = null;
  const interactive = parseJson(row.interactive_json, null);
  const tplParams = parseJson(row.template_params_json, []);

  for (const phoneRaw of recipients) {
    const cleanPhone = formatPhoneNumber(typeof phoneRaw === 'string' ? phoneRaw : phoneRaw?.phone_number);
    if (!cleanPhone) continue;
    try {
      const tplPayload = row.message_type === 'template' && row.template_name
        ? {
            name: row.template_name,
            language: row.template_language || 'en_US',
            components: tplParams.length > 0 ? [{ type: 'body', parameters: tplParams.map((p) => ({ type: 'text', text: String(p) })) }] : []
          }
        : null;

      await sendRichWhatsAppMessage({
        accountId: row.account_id,
        toPhone: cleanPhone,
        messageType: row.message_type || 'text',
        content: row.content || '',
        mediaUrl: row.media_url || null,
        interactive,
        template: tplPayload,
        allowSimulated
      });
      sentCount++;
    } catch (err) {
      failedCount++;
      lastError = err.message;
    }
  }

  const nextSchedule = sentCount > 0 ? computeNextRecurrence(row.scheduled_at, row.recurrence) : null;
  if (nextSchedule) {
    db.prepare(`
      UPDATE whatsapp_scheduled_messages
      SET scheduled_at = ?, sent_count = COALESCE(sent_count, 0) + ?, failed_count = COALESCE(failed_count, 0) + ?,
          status = 'pending', error_message = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(nextSchedule, sentCount, failedCount, lastError, row.id);
  } else {
    db.prepare(`
      UPDATE whatsapp_scheduled_messages
      SET status = ?, sent_count = COALESCE(sent_count, 0) + ?, failed_count = COALESCE(failed_count, 0) + ?,
          error_message = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(sentCount === 0 && failedCount > 0 ? 'failed' : 'sent', sentCount, failedCount, lastError, row.id);
  }
}

async function processDueScheduledWhatsAppMessages() {
  const dueMsgs = db.prepare(`
    SELECT * FROM whatsapp_scheduled_messages
    WHERE status = 'pending' AND datetime(scheduled_at) <= datetime('now')
    ORDER BY datetime(scheduled_at) ASC
    LIMIT 25
  `).all();

  for (const row of dueMsgs) {
    await executeScheduledWhatsAppRow(row);
  }

  const dueCampaigns = db.prepare(`
    SELECT id FROM whatsapp_campaigns
    WHERE status = 'scheduled' AND scheduled_at IS NOT NULL AND datetime(scheduled_at) <= datetime('now')
    ORDER BY datetime(scheduled_at) ASC
    LIMIT 10
  `).all();

  for (const camp of dueCampaigns) {
    try {
      await launchWhatsAppCampaign(camp.id);
    } catch (err) {
      db.prepare("UPDATE whatsapp_campaigns SET status = 'failed', last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .run(err.message, camp.id);
    }
  }
}

module.exports = {
  importWhatsAppContactsFromFile,
  queryAudienceContacts,
  extractTemplateVariables,
  syncTemplatesFromMeta,
  submitTemplateToMeta,
  launchWhatsAppCampaign,
  executeScheduledWhatsAppRow,
  processDueScheduledWhatsAppMessages
};
