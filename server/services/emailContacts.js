const crypto = require('node:crypto');
const { query, queryOne, execute, parseJsonField } = require('../db');
const { readSpreadsheetMatrix, writeObjectsToXlsxBuffer } = require('./spreadsheet');
const { getCurrentWorkspaceId } = require('./requestContext');

function normalizeEmail(raw = '') {
  return String(raw || '').trim().toLowerCase();
}

function isValidEmailAddress(email = '') {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalizeEmail(email));
}

async function isEmailSuppressed(email, workspaceId = null) {
  const clean = normalizeEmail(email);
  if (!clean) return false;
  const wsId = getCurrentWorkspaceId(workspaceId);
  const sup = await queryOne(
    'SELECT * FROM email_suppressions WHERE workspace_id = $1 AND email = $2',
    [wsId, clean]
  );
  if (sup) return sup;
  const contact = await queryOne(
    'SELECT consent_status FROM email_contacts WHERE workspace_id = $1 AND email = $2',
    [wsId, clean]
  );
  if (contact && ['unsubscribed', 'bounced', 'suppressed'].includes(contact.consent_status)) {
    return { email: clean, reason: contact.consent_status };
  }
  return false;
}

async function addEmailSuppression(email, reason = 'unsubscribed', source = 'system', workspaceId = null) {
  const clean = normalizeEmail(email);
  if (!isValidEmailAddress(clean)) return null;
  const wsId = getCurrentWorkspaceId(workspaceId);

  await execute(
    `INSERT INTO email_suppressions (workspace_id, email, reason, source)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (workspace_id, email) DO UPDATE SET reason = EXCLUDED.reason, source = EXCLUDED.source`,
    [wsId, clean, reason, source]
  );

  const consentVal = reason === 'hard_bounce' || reason === 'bounced' ? 'bounced' : 'unsubscribed';
  await execute(
    `UPDATE email_contacts
     SET consent_status = $1,
         unsubscribed_at = CASE WHEN $2 = 'unsubscribed' THEN NOW() ELSE unsubscribed_at END,
         bounced_at = CASE WHEN $3 = 'bounced' THEN NOW() ELSE bounced_at END,
         updated_at = NOW()
     WHERE workspace_id = $4 AND email = $5`,
    [consentVal, consentVal, consentVal, wsId, clean]
  );

  await execute(
    `UPDATE email_sequence_enrollments
     SET status = 'stopped_unsubscribed',
         stop_reason = $1,
         updated_at = NOW()
     WHERE workspace_id = $2 AND email = $3 AND status = 'active'`,
    [`Stopped automatically (${reason})`, wsId, clean]
  );

  return { email: clean, reason };
}

async function removeEmailSuppression(email, workspaceId = null) {
  const clean = normalizeEmail(email);
  const wsId = getCurrentWorkspaceId(workspaceId);
  await execute('DELETE FROM email_suppressions WHERE workspace_id = $1 AND email = $2', [wsId, clean]);
  await execute(
    "UPDATE email_contacts SET consent_status = 'subscribed', updated_at = NOW() WHERE workspace_id = $1 AND email = $2",
    [wsId, clean]
  );
}

function computeContactLeadScore(contactRow = {}) {
  let score = 20;
  const status = String(contactRow.lead_status || '').toLowerCase();
  if (status === 'contacted' || status === 'engaged') score += 15;
  if (status === 'interested') score += 30;
  if (status === 'qualified') score += 40;
  if (status === 'customer' || status === 'converted') score += 55;
  if (status === 'lost') score -= 15;

  const sentCount = Number(contactRow.emails_sent_count || 0);
  const replyCount = Number(contactRow.emails_replied_count || 0);
  if (contactRow.last_opened_at) score += 10;
  if (contactRow.last_clicked_at) score += 15;
  if (replyCount > 0) score += Math.min(replyCount * 15, 30);
  if (sentCount > 0 && replyCount === 0 && !contactRow.last_opened_at) score -= 2;

  return Math.max(5, Math.min(100, score));
}

async function recalculateContactScore(contactId) {
  const row = await queryOne('SELECT * FROM email_contacts WHERE id = $1', [contactId]);
  if (!row) return 0;
  const score = computeContactLeadScore(row);
  await execute('UPDATE email_contacts SET lead_score = $1, updated_at = NOW() WHERE id = $2', [score, contactId]);
  return score;
}

function formatContactRow(row) {
  if (!row) return null;
  return {
    ...row,
    tags: parseJsonField(row.tags_json, []),
    custom_fields: parseJsonField(row.custom_fields_json, {})
  };
}

async function upsertEmailContact(input = {}, workspaceId = null) {
  const cleanEmail = normalizeEmail(input.email);
  if (!isValidEmailAddress(cleanEmail)) {
    throw new Error(`Invalid email address: "${input.email || ''}"`);
  }
  const wsId = getCurrentWorkspaceId(workspaceId || input.workspace_id);

  const existing = await queryOne(
    'SELECT * FROM email_contacts WHERE workspace_id = $1 AND email = $2',
    [wsId, cleanEmail]
  );

  const incomingTags = Array.isArray(input.tags)
    ? input.tags
    : typeof input.tags === 'string' && input.tags.trim()
      ? input.tags.split(',').map((t) => t.trim()).filter(Boolean)
      : [];
  const incomingCustom = input.custom_fields && typeof input.custom_fields === 'object' ? input.custom_fields : {};

  if (existing) {
    const existingTags = parseJsonField(existing.tags_json, []);
    const mergedTags = Array.from(new Set([...existingTags, ...incomingTags].filter(Boolean)));
    const existingCustom = parseJsonField(existing.custom_fields_json, {});
    const mergedCustom = { ...existingCustom, ...incomingCustom };

    const nextName =
      (input.name && input.name.trim()) ||
      existing.name ||
      [input.first_name || existing.first_name, input.last_name || existing.last_name].filter(Boolean).join(' ') ||
      null;
    const nextFirst = (input.first_name && input.first_name.trim()) || existing.first_name || (nextName ? nextName.split(' ')[0] : null);
    const nextLast = (input.last_name && input.last_name.trim()) || existing.last_name || (nextName && nextName.includes(' ') ? nextName.split(' ').slice(1).join(' ') : null);

    await execute(
      `UPDATE email_contacts
       SET name = COALESCE($1, name),
           first_name = COALESCE($2, first_name),
           last_name = COALESCE($3, last_name),
           company = COALESCE(NULLIF($4, ''), company),
           phone = COALESCE(NULLIF($5, ''), phone),
           job_title = COALESCE(NULLIF($6, ''), job_title),
           lead_status = COALESCE(NULLIF($7, ''), lead_status),
           tags_json = $8::jsonb,
           custom_fields_json = $9::jsonb,
           assigned_to = COALESCE(NULLIF($10, ''), assigned_to),
           notes = COALESCE(NULLIF($11, ''), notes),
           consent_status = COALESCE(NULLIF($12, ''), consent_status),
           updated_at = NOW()
       WHERE id = $13`,
      [
        nextName,
        nextFirst,
        nextLast,
        input.company || '',
        input.phone || '',
        input.job_title || '',
        input.lead_status || '',
        JSON.stringify(mergedTags),
        JSON.stringify(mergedCustom),
        input.assigned_to || '',
        input.notes || '',
        input.consent_status || '',
        existing.id
      ]
    );

    await recalculateContactScore(existing.id);
    const updated = await queryOne('SELECT * FROM email_contacts WHERE id = $1', [existing.id]);
    return { contact: formatContactRow(updated), created: false };
  }

  const fullName = (input.name || '').trim() || [input.first_name, input.last_name].filter(Boolean).join(' ').trim() || cleanEmail.split('@')[0];
  const firstName = (input.first_name || '').trim() || fullName.split(' ')[0] || '';
  const lastName = (input.last_name || '').trim() || (fullName.includes(' ') ? fullName.split(' ').slice(1).join(' ') : '');
  const unsubToken = crypto.randomBytes(18).toString('hex');
  const suppressed = await isEmailSuppressed(cleanEmail, wsId);
  const initialConsent = suppressed ? 'unsubscribed' : input.consent_status || 'subscribed';

  const row = await queryOne(
    `INSERT INTO email_contacts (
       workspace_id, email, name, first_name, last_name, company, phone, job_title,
       source, lead_status, lead_score, tags_json, custom_fields_json,
       consent_status, unsubscribe_token, assigned_to, notes
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15,$16,$17)
     RETURNING *`,
    [
      wsId,
      cleanEmail,
      fullName,
      firstName,
      lastName,
      input.company || null,
      input.phone || null,
      input.job_title || null,
      input.source || 'manual',
      input.lead_status || 'new',
      20,
      JSON.stringify(incomingTags),
      JSON.stringify(incomingCustom),
      initialConsent,
      unsubToken,
      input.assigned_to || null,
      input.notes || null
    ]
  );

  await recalculateContactScore(row.id);
  const refreshed = await queryOne('SELECT * FROM email_contacts WHERE id = $1', [row.id]);
  return { contact: formatContactRow(refreshed), created: true };
}

async function syncCallingAndExternalLeadsToEmailContacts(workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  let synced = 0;
  try {
    const callingLeads = await query(
      "SELECT id, name, phone_number, email, interest, call_status, notes FROM calling_leads WHERE workspace_id = $1 AND email IS NOT NULL AND TRIM(email) != ''",
      [wsId]
    );
    for (const l of callingLeads) {
      if (!isValidEmailAddress(l.email)) continue;
      const res = await upsertEmailContact(
        {
          email: l.email,
          name: l.name || undefined,
          phone: l.phone_number || undefined,
          source: 'calling',
          lead_status: l.call_status === 'interested' ? 'interested' : 'new',
          tags: l.interest ? [l.interest, 'calling'] : ['calling'],
          notes: l.notes || undefined
        },
        wsId
      );
      if (res.created) synced++;
    }
  } catch {}
  return { synced };
}

async function filterContactsBySegment({ listId = null, segmentRules = {}, excludeUnsubscribed = true, search = '', workspaceId = null } = {}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  let rows;
  if (listId) {
    rows = await query(
      `SELECT c.*
       FROM email_contacts c
       INNER JOIN email_contact_list_members m ON m.contact_id = c.id
       WHERE m.list_id = $1 AND c.workspace_id = $2
       ORDER BY c.id DESC`,
      [Number(listId), wsId]
    );
  } else {
    rows = await query('SELECT * FROM email_contacts WHERE workspace_id = $1 ORDER BY id DESC', [wsId]);
  }

  const rules = parseJsonField(segmentRules, {});
  const q = String(search || '').trim().toLowerCase();

  return rows.map(formatContactRow).filter((c) => {
    if (excludeUnsubscribed && ['unsubscribed', 'bounced', 'suppressed'].includes(String(c.consent_status || '').toLowerCase())) {
      return false;
    }
    if (q) {
      const hay = `${c.email} ${c.name || ''} ${c.company || ''} ${(c.tags || []).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (rules.lead_status && rules.lead_status !== 'all') {
      if (String(c.lead_status || '').toLowerCase() !== String(rules.lead_status).toLowerCase()) return false;
    }
    if (rules.source && rules.source !== 'all') {
      if (String(c.source || '').toLowerCase() !== String(rules.source).toLowerCase()) return false;
    }
    if (rules.consent_status && rules.consent_status !== 'all') {
      if (String(c.consent_status || '').toLowerCase() !== String(rules.consent_status).toLowerCase()) return false;
    }
    if (rules.tag && String(rules.tag).trim()) {
      const needle = String(rules.tag).trim().toLowerCase();
      if (!(c.tags || []).some((t) => String(t).toLowerCase().includes(needle))) return false;
    }
    if (rules.min_score && Number(c.lead_score || 0) < Number(rules.min_score)) {
      return false;
    }
    if (rules.engagement === 'opened' && !c.last_opened_at) return false;
    if (rules.engagement === 'replied' && !c.last_replied_at) return false;
    if (rules.engagement === 'unengaged' && (c.last_opened_at || c.last_replied_at)) return false;
    if (rules.custom_field_key && rules.custom_field_value !== undefined) {
      const val = String(c.custom_fields?.[rules.custom_field_key] ?? '').toLowerCase();
      if (!val.includes(String(rules.custom_field_value).toLowerCase())) return false;
    }
    return true;
  });
}

async function importContactsFromSpreadsheet(filePath, { mapping = {}, listId = null, tags = [], source = 'excel_import', workspaceId = null } = {}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const { rawMatrix } = await readSpreadsheetMatrix(filePath);
  if (!Array.isArray(rawMatrix) || rawMatrix.length < 2) {
    throw new Error('Spreadsheet must include a header row and at least one contact row.');
  }

  const headers = rawMatrix[0].map((h) => String(h || '').trim());
  const findColIdx = (mappedVal, guesses) => {
    if (mappedVal !== undefined && mappedVal !== null && mappedVal !== '') {
      if (typeof mappedVal === 'number') return mappedVal;
      const idx = headers.findIndex((h) => h.toLowerCase() === String(mappedVal).toLowerCase());
      if (idx !== -1) return idx;
    }
    return headers.findIndex((h) => guesses.some((g) => h.toLowerCase().includes(g)));
  };

  const emailIdx = findColIdx(mapping.email, ['email', 'e-mail', 'mail']);
  if (emailIdx === -1) {
    throw new Error('Could not find an Email column. Please verify your spreadsheet headers.');
  }
  const nameIdx = findColIdx(mapping.name, ['full name', 'name', 'contact']);
  const firstIdx = findColIdx(mapping.first_name, ['first name', 'firstname', 'first']);
  const lastIdx = findColIdx(mapping.last_name, ['last name', 'lastname', 'last']);
  const companyIdx = findColIdx(mapping.company, ['company', 'organization', 'business', 'org']);
  const phoneIdx = findColIdx(mapping.phone, ['phone', 'mobile', 'tel']);
  const titleIdx = findColIdx(mapping.job_title, ['title', 'role', 'position']);
  const tagsIdx = findColIdx(mapping.tags, ['tag', 'segment', 'category']);

  const reservedIndices = new Set([emailIdx, nameIdx, firstIdx, lastIdx, companyIdx, phoneIdx, titleIdx, tagsIdx].filter((i) => i >= 0));
  const summary = { totalRows: rawMatrix.length - 1, created: 0, updated: 0, skippedInvalid: 0, contactIds: [] };

  for (let r = 1; r < rawMatrix.length; r++) {
    const row = rawMatrix[r];
    if (!Array.isArray(row) || row.every((cell) => !String(cell || '').trim())) continue;
    const rawEmail = String(row[emailIdx] || '').trim();
    if (!isValidEmailAddress(rawEmail)) {
      summary.skippedInvalid++;
      continue;
    }

    const customFields = {};
    headers.forEach((h, idx) => {
      if (!reservedIndices.has(idx) && h && row[idx] !== undefined && String(row[idx]).trim() !== '') {
        customFields[h] = String(row[idx]).trim();
      }
    });

    const rowTags =
      tagsIdx >= 0 && row[tagsIdx]
        ? String(row[tagsIdx]).split(',').map((t) => t.trim()).filter(Boolean)
        : [];

    const out = await upsertEmailContact(
      {
        email: rawEmail,
        name: nameIdx >= 0 ? String(row[nameIdx] || '').trim() : undefined,
        first_name: firstIdx >= 0 ? String(row[firstIdx] || '').trim() : undefined,
        last_name: lastIdx >= 0 ? String(row[lastIdx] || '').trim() : undefined,
        company: companyIdx >= 0 ? String(row[companyIdx] || '').trim() : undefined,
        phone: phoneIdx >= 0 ? String(row[phoneIdx] || '').trim() : undefined,
        job_title: titleIdx >= 0 ? String(row[titleIdx] || '').trim() : undefined,
        tags: [...tags, ...rowTags],
        custom_fields: customFields,
        source
      },
      wsId
    );

    if (out.created) summary.created++;
    else summary.updated++;

    summary.contactIds.push(out.contact.id);
    if (listId) {
      await execute(
        'INSERT INTO email_contact_list_members (workspace_id, list_id, contact_id) VALUES ($1, $2, $3) ON CONFLICT (list_id, contact_id) DO NOTHING',
        [wsId, Number(listId), out.contact.id]
      );
    }
  }

  return summary;
}

async function exportContactsToXlsxBuffer(contacts = []) {
  const rows = contacts.map((c) => ({
    Email: c.email,
    Name: c.name || '',
    Company: c.company || '',
    Phone: c.phone || '',
    Title: c.job_title || '',
    Status: c.lead_status || 'new',
    Consent: c.consent_status || 'subscribed',
    Score: Number(c.lead_score || 0),
    Tags: Array.isArray(c.tags) ? c.tags.join(', ') : '',
    Source: c.source || 'manual',
    EmailsSent: Number(c.emails_sent_count || 0),
    Replies: Number(c.emails_replied_count || 0),
    CreatedAt: c.created_at || ''
  }));
  return await writeObjectsToXlsxBuffer(rows, { sheetName: 'Email Contacts' });
}

module.exports = {
  normalizeEmail,
  isValidEmailAddress,
  isEmailSuppressed,
  addEmailSuppression,
  removeEmailSuppression,
  computeContactLeadScore,
  recalculateContactScore,
  upsertEmailContact,
  formatContactRow,
  syncCallingAndExternalLeadsToEmailContacts,
  filterContactsBySegment,
  importContactsFromSpreadsheet,
  exportContactsToXlsxBuffer
};
