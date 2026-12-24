const { query, queryOne, execute, parseJsonField, logActivity } = require('../db');
const { getCurrentWorkspaceId } = require('./requestContext');
const { readSpreadsheetMatrix } = require('./spreadsheet');
const { GRAPH_BASE, formatPhoneNumber, resolveWhatsAppAccount } = require('./whatsappAccounts');
const { isBspAccount } = require('./whatsappBsp');
const { syncBspTemplates } = require('./whatsappBsp/accounts');
const { sendRichWhatsAppMessage, isWithinCustomerServiceWindow, renderWhatsAppTemplate } = require('./whatsapp');

async function importWhatsAppContactsFromFile(filePath, { accountId = '', source = 'import', listId = null, defaultOptIn = 'opted_in', workspaceId = null } = {}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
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

  const acct = await resolveWhatsAppAccount(accountId, null, wsId);
  const targetAcctId = acct ? acct.id : accountId || '';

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

    const existing = await queryOne(
      'SELECT id FROM whatsapp_contacts WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3',
      [wsId, targetAcctId, cleanPhone]
    );
    const saved = await queryOne(
      `INSERT INTO whatsapp_contacts (
         workspace_id, account_id, phone_number, name, email, location, source, status, tags, notes, custom_fields_json, opt_in_status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12)
       ON CONFLICT (workspace_id, account_id, phone_number) DO UPDATE SET
         name = COALESCE(NULLIF(EXCLUDED.name, ''), whatsapp_contacts.name),
         email = COALESCE(EXCLUDED.email, whatsapp_contacts.email),
         location = COALESCE(EXCLUDED.location, whatsapp_contacts.location),
         tags = COALESCE(NULLIF(EXCLUDED.tags, ''), whatsapp_contacts.tags),
         notes = COALESCE(NULLIF(EXCLUDED.notes, ''), whatsapp_contacts.notes),
         updated_at = NOW()
       RETURNING id`,
      [
        wsId,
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
      ]
    );

    if (listId && saved) {
      await execute(
        'INSERT INTO whatsapp_list_members (workspace_id, list_id, contact_id) VALUES ($1, $2, $3) ON CONFLICT (list_id, contact_id) DO NOTHING',
        [wsId, Number(listId), saved.id]
      );
    }

    if (existing) updated++;
    else imported++;
  }

  await logActivity('whatsapp', 'contacts_import', 'success', `Imported ${imported}, updated ${updated}, skipped ${skipped} WhatsApp contacts`, wsId);
  return { imported, updated, skipped, accountId: targetAcctId };
}

async function queryAudienceContacts(accountId, filter = {}, excludedIds = [], workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const cleanFilter = parseJsonField(filter, {});
  const excludeSet = new Set((Array.isArray(excludedIds) ? excludedIds : parseJsonField(excludedIds, [])).map((x) => Number(x)));

  let sql = 'SELECT DISTINCT c.* FROM whatsapp_contacts c';
  const params = [];
  let p = 1;

  if (cleanFilter.listId) {
    sql += ` INNER JOIN whatsapp_list_members lm ON lm.contact_id = c.id AND lm.list_id = $${p++}`;
    params.push(Number(cleanFilter.listId));
  }

  sql += ` WHERE c.workspace_id = $${p++}`;
  params.push(wsId);

  if (accountId && accountId !== 'all') {
    sql += ` AND c.account_id = $${p++}`;
    params.push(accountId);
  }
  if (cleanFilter.optInOnly !== false) {
    sql += " AND COALESCE(c.opt_in_status, 'opted_in') != 'opted_out'";
  }
  if (cleanFilter.optInStatus && cleanFilter.optInStatus !== 'all') {
    sql += ` AND c.opt_in_status = $${p++}`;
    params.push(cleanFilter.optInStatus);
  }
  if (cleanFilter.status && cleanFilter.status !== 'all') {
    sql += ` AND c.status = $${p++}`;
    params.push(cleanFilter.status);
  }
  if (cleanFilter.leadQuality && cleanFilter.leadQuality !== 'all') {
    sql += ` AND c.lead_quality = $${p++}`;
    params.push(cleanFilter.leadQuality);
  }
  if (cleanFilter.tag) {
    sql += ` AND COALESCE(c.tags, '') ILIKE $${p++}`;
    params.push(`%${String(cleanFilter.tag).trim()}%`);
  }
  if (cleanFilter.location) {
    sql += ` AND COALESCE(c.location, '') ILIKE $${p++}`;
    params.push(`%${String(cleanFilter.location).trim()}%`);
  }
  if (cleanFilter.search) {
    sql += ` AND (COALESCE(c.name, '') ILIKE $${p} OR c.phone_number ILIKE $${p} OR COALESCE(c.tags, '') ILIKE $${p})`;
    params.push(`%${String(cleanFilter.search).trim()}%`);
    p++;
  }
  if (Array.isArray(cleanFilter.contactIds) && cleanFilter.contactIds.length > 0) {
    sql += ` AND c.id = ANY($${p++}::bigint[])`;
    params.push(cleanFilter.contactIds.map(Number));
  }

  sql += ' ORDER BY c.id DESC';
  let rows = await query(sql, params);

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
      const cf = parseJsonField(r.custom_fields_json, {});
      return String(cf[key] || '').toLowerCase().includes(val);
    });
  }
  if (cleanFilter.daysSinceInteraction) {
    const cutoff = Date.now() - Number(cleanFilter.daysSinceInteraction) * 86400 * 1000;
    rows = rows.filter((r) => !r.last_contacted_at || Date.parse(r.last_contacted_at) >= cutoff);
  }

  return rows;
}

function extractTemplateVariables(text = '') {
  const vars = new Set();
  const str = String(text || '');
  for (const m of str.matchAll(/\{\{([a-zA-Z0-9_]+)\}\}/g)) {
    vars.add(m[1]);
  }
  return [...vars];
}

async function syncTemplatesFromMeta(accountId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const acct = await resolveWhatsAppAccount(accountId, null, wsId);
  if (!acct) throw new Error('WhatsApp account not found.');
  if (isBspAccount(acct)) {
    return await syncBspTemplates(acct, wsId, { extractVariables: extractTemplateVariables });
  }
  if (acct.connection_type !== 'cloud_api' || !acct.waba_id || !acct.accessToken) {
    throw new Error('Syncing Meta templates requires a Cloud API account with WABA ID and Access Token configured.');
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

    await execute(
      `INSERT INTO whatsapp_templates (
         workspace_id, account_id, meta_template_id, name, category, language, status,
         header_type, header_text, body_text, footer_text, buttons_json,
         variables_json, components_json, rejection_reason, synced_from_meta
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15,1)
       ON CONFLICT (workspace_id, account_id, name, language) DO UPDATE SET
         meta_template_id = EXCLUDED.meta_template_id,
         category = EXCLUDED.category,
         status = EXCLUDED.status,
         header_type = EXCLUDED.header_type,
         header_text = EXCLUDED.header_text,
         body_text = EXCLUDED.body_text,
         footer_text = EXCLUDED.footer_text,
         buttons_json = EXCLUDED.buttons_json,
         variables_json = EXCLUDED.variables_json,
         components_json = EXCLUDED.components_json,
         rejection_reason = EXCLUDED.rejection_reason,
         synced_from_meta = 1,
         updated_at = NOW()`,
      [
        wsId,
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
      ]
    );
  }

  return { syncedCount: list.length };
}

async function submitTemplateToMeta(templateId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const tpl = await queryOne('SELECT * FROM whatsapp_templates WHERE id = $1 AND workspace_id = $2', [templateId, wsId]);
  if (!tpl) throw new Error('Template not found.');
  const acct = await resolveWhatsAppAccount(tpl.account_id, null, wsId);
  if (isBspAccount(acct)) {
    throw new Error(`Create and submit templates in your ${acct.bsp.label} dashboard, then use Sync here to bring them in.`);
  }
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
  const btns = parseJsonField(tpl.buttons_json, []);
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

  await execute(
    `UPDATE whatsapp_templates
     SET meta_template_id = $1, status = $2, synced_from_meta = 1, updated_at = NOW()
     WHERE id = $3`,
    [data.id || tpl.meta_template_id, data.status || 'PENDING', tpl.id]
  );

  return await queryOne('SELECT * FROM whatsapp_templates WHERE id = $1', [tpl.id]);
}

async function launchWhatsAppCampaign(campaignId, { retryFailedOnly = false, allowSimulated = false, workspaceId = null } = {}) {
  const campaign = workspaceId
    ? await queryOne('SELECT * FROM whatsapp_campaigns WHERE id = $1 AND workspace_id = $2', [campaignId, workspaceId])
    : await queryOne('SELECT * FROM whatsapp_campaigns WHERE id = $1', [campaignId]);
  if (!campaign) throw new Error('Campaign not found.');
  const wsId = campaign.workspace_id;

  const acct = await resolveWhatsAppAccount(campaign.account_id, null, wsId);
  if (!acct) throw new Error('Target WhatsApp Business account not found.');

  if (!retryFailedOnly) {
    const existingRecipients = (await queryOne('SELECT COUNT(*)::int as c FROM whatsapp_campaign_recipients WHERE campaign_id = $1', [campaign.id]))?.c || 0;
    if (existingRecipients === 0) {
      const audience = await queryAudienceContacts(
        acct.id,
        parseJsonField(campaign.audience_filter_json, {}),
        parseJsonField(campaign.excluded_contact_ids_json, []),
        wsId
      );
      if (audience.length === 0) {
        throw new Error('No eligible opted-in recipients match the campaign audience filters.');
      }

      for (const c of audience) {
        await execute(
          `INSERT INTO whatsapp_campaign_recipients (workspace_id, campaign_id, account_id, contact_id, phone_number, contact_name, status)
           VALUES ($1,$2,$3,$4,$5,$6,'pending')`,
          [wsId, campaign.id, acct.id, c.id, c.phone_number, c.name || c.phone_number]
        );
      }
      await execute("UPDATE whatsapp_campaigns SET total_recipients = $1, status = 'sending', started_at = NOW(), updated_at = NOW() WHERE id = $2", [
        audience.length,
        campaign.id
      ]);
    } else {
      await execute("UPDATE whatsapp_campaigns SET status = 'sending', started_at = COALESCE(started_at, NOW()), updated_at = NOW() WHERE id = $1", [campaign.id]);
    }
  } else {
    await execute("UPDATE whatsapp_campaigns SET status = 'sending', updated_at = NOW() WHERE id = $1", [campaign.id]);
  }

  const targetStatus = retryFailedOnly ? 'failed' : 'pending';
  const recQueue = await query('SELECT * FROM whatsapp_campaign_recipients WHERE campaign_id = $1 AND status = $2 ORDER BY id ASC', [campaign.id, targetStatus]);

  const tplParams = parseJsonField(campaign.template_params_json, []);
  const interactive = parseJsonField(campaign.interactive_json, null);

  for (const rec of recQueue) {
    const contact = rec.contact_id ? await queryOne('SELECT * FROM whatsapp_contacts WHERE id = $1', [rec.contact_id]) : null;
    if (contact && contact.opt_in_status === 'opted_out') {
      await execute("UPDATE whatsapp_campaign_recipients SET status = 'skipped', error_message = 'Opted out' WHERE id = $1", [rec.id]);
      continue;
    }

    let templatePayload = null;
    if (campaign.message_type === 'template' && campaign.template_name) {
      const components =
        tplParams.length > 0
          ? [
              {
                type: 'body',
                parameters: tplParams.map((p) => ({
                  type: 'text',
                  text: renderWhatsAppTemplate(String(p), {
                    name: contact?.name || rec.contact_name || 'Customer',
                    phone: rec.phone_number,
                    email: contact?.email || ''
                  })
                }))
              }
            ]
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
        senderName: acct.account_name,
        workspaceId: wsId
      });

      await execute(
        `UPDATE whatsapp_campaign_recipients
         SET status = $1, external_message_id = $2, error_message = NULL, sent_at = NOW()
         WHERE id = $3`,
        [sendRes.status === 'delivered' ? 'delivered' : 'sent', sendRes.externalMessageId, rec.id]
      );
    } catch (err) {
      await execute("UPDATE whatsapp_campaign_recipients SET status = 'failed', error_message = $1 WHERE id = $2", [err.message, rec.id]);
    }
  }

  const counts = await queryOne(
    `SELECT
       COUNT(*)::int as total_c,
       COALESCE(SUM(CASE WHEN status IN ('sent','delivered','read') THEN 1 ELSE 0 END), 0)::int as sent_c,
       COALESCE(SUM(CASE WHEN status IN ('delivered','read') THEN 1 ELSE 0 END), 0)::int as deliv_c,
       COALESCE(SUM(CASE WHEN status = 'read' THEN 1 ELSE 0 END), 0)::int as read_c,
       COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0)::int as fail_c,
       COALESCE(SUM(CASE WHEN replied_at IS NOT NULL THEN 1 ELSE 0 END), 0)::int as rep_c
     FROM whatsapp_campaign_recipients WHERE campaign_id = $1`,
    [campaign.id]
  );

  const finalStatus = (counts?.sent_c || 0) === 0 && (counts?.fail_c || 0) > 0 ? 'failed' : 'completed';
  await execute(
    `UPDATE whatsapp_campaigns
     SET status = $1, total_recipients = $2, sent_count = $3, delivered_count = $4, read_count = $5, failed_count = $6, reply_count = $7,
         completed_at = NOW(), updated_at = NOW()
     WHERE id = $8`,
    [finalStatus, counts?.total_c || 0, counts?.sent_c || 0, counts?.deliv_c || 0, counts?.read_c || 0, counts?.fail_c || 0, counts?.rep_c || 0, campaign.id]
  );

  await logActivity(
    'whatsapp',
    'campaign_completed',
    finalStatus === 'completed' ? 'success' : 'failed',
    `Campaign "${campaign.name}": ${counts?.sent_c || 0} sent, ${counts?.fail_c || 0} failed`,
    wsId
  );
  return await queryOne('SELECT * FROM whatsapp_campaigns WHERE id = $1', [campaign.id]);
}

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
  const wsId = row.workspace_id;
  const recipients = parseJsonField(row.recipients_json, []);
  if (!Array.isArray(recipients) || recipients.length === 0) {
    await execute("UPDATE whatsapp_scheduled_messages SET status = 'failed', error_message = 'No recipients configured', updated_at = NOW() WHERE id = $1", [row.id]);
    return;
  }

  let sentCount = 0;
  let failedCount = 0;
  let lastError = null;
  const interactive = parseJsonField(row.interactive_json, null);
  const tplParams = parseJsonField(row.template_params_json, []);

  for (const phoneRaw of recipients) {
    const cleanPhone = formatPhoneNumber(typeof phoneRaw === 'string' ? phoneRaw : phoneRaw?.phone_number);
    if (!cleanPhone) continue;
    try {
      const tplPayload =
        row.message_type === 'template' && row.template_name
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
        allowSimulated,
        workspaceId: wsId
      });
      sentCount++;
    } catch (err) {
      failedCount++;
      lastError = err.message;
    }
  }

  const nextSchedule = sentCount > 0 ? computeNextRecurrence(row.scheduled_at, row.recurrence) : null;
  if (nextSchedule) {
    await execute(
      `UPDATE whatsapp_scheduled_messages
       SET scheduled_at = $1, sent_count = COALESCE(sent_count, 0) + $2, failed_count = COALESCE(failed_count, 0) + $3,
           status = 'pending', error_message = $4, updated_at = NOW()
       WHERE id = $5`,
      [nextSchedule, sentCount, failedCount, lastError, row.id]
    );
  } else {
    await execute(
      `UPDATE whatsapp_scheduled_messages
       SET status = $1, sent_count = COALESCE(sent_count, 0) + $2, failed_count = COALESCE(failed_count, 0) + $3,
           error_message = $4, updated_at = NOW()
       WHERE id = $5`,
      [sentCount === 0 && failedCount > 0 ? 'failed' : 'sent', sentCount, failedCount, lastError, row.id]
    );
  }
}

async function processDueScheduledWhatsAppMessages() {
  const dueMsgs = await query(`
    SELECT * FROM whatsapp_scheduled_messages
    WHERE status = 'pending' AND scheduled_at <= NOW()
    ORDER BY scheduled_at ASC
    LIMIT 25
  `);

  for (const row of dueMsgs) {
    await executeScheduledWhatsAppRow(row);
  }

  const dueCampaigns = await query(`
    SELECT id, workspace_id FROM whatsapp_campaigns
    WHERE status = 'scheduled' AND scheduled_at IS NOT NULL AND scheduled_at <= NOW()
    ORDER BY scheduled_at ASC
    LIMIT 10
  `);

  for (const camp of dueCampaigns) {
    try {
      await launchWhatsAppCampaign(camp.id, { workspaceId: camp.workspace_id });
    } catch (err) {
      await execute("UPDATE whatsapp_campaigns SET status = 'failed', last_error = $1, updated_at = NOW() WHERE id = $2", [err.message, camp.id]);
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
