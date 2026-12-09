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

function normalizeHeaderKey(header = '') {
  return String(header || '').trim().toLowerCase().replace(/[_\s-]+/g, ' ').trim();
}

function extractSpreadsheetHeaderAndRows(rawMatrix = []) {
  if (!Array.isArray(rawMatrix) || rawMatrix.length === 0) {
    throw new Error('The uploaded spreadsheet contains no data.');
  }

  let headerIndex = -1;
  for (let i = 0; i < Math.min(rawMatrix.length, 15); i++) {
    const row = rawMatrix[i];
    if (Array.isArray(row) && row.filter((c) => String(c ?? '').trim() !== '').length >= 2) {
      headerIndex = i;
      break;
    }
  }
  if (headerIndex === -1) {
    headerIndex = rawMatrix.findIndex(
      (row) => Array.isArray(row) && row.some((c) => String(c ?? '').trim() !== '')
    );
  }
  if (headerIndex === -1) {
    throw new Error('The uploaded spreadsheet contains no readable header row or contact data.');
  }

  const rawHeaderRow = rawMatrix[headerIndex] || [];
  const maxWidth = rawMatrix.reduce(
    (max, r) => (Array.isArray(r) ? Math.max(max, r.length) : max),
    rawHeaderRow.length
  );

  const headers = [];
  const seenHeaders = new Set();
  for (let c = 0; c < maxWidth; c++) {
    const rawVal = rawHeaderRow[c] !== undefined && rawHeaderRow[c] !== null ? String(rawHeaderRow[c]).trim() : '';
    let clean = rawVal || `Column_${c + 1}`;
    if (seenHeaders.has(clean.toLowerCase())) {
      clean = `${clean}_${c + 1}`;
    }
    seenHeaders.add(clean.toLowerCase());
    headers.push(clean);
  }

  // Trim trailing empty synthetic columns if no data rows have values there
  let lastUsedCol = headers.length - 1;
  while (lastUsedCol >= 0) {
    const hasHeaderText = !headers[lastUsedCol].startsWith('Column_');
    const hasDataInCol = rawMatrix
      .slice(headerIndex + 1)
      .some((r) => Array.isArray(r) && String(r[lastUsedCol] ?? '').trim() !== '');
    if (hasHeaderText || hasDataInCol) break;
    lastUsedCol--;
  }
  const finalHeaders = headers.slice(0, lastUsedCol + 1);

  const rows = [];
  let emptyRowsSkipped = 0;
  for (let r = headerIndex + 1; r < rawMatrix.length; r++) {
    const row = rawMatrix[r];
    if (!Array.isArray(row) || row.every((cell) => String(cell ?? '').trim() === '')) {
      emptyRowsSkipped++;
      continue;
    }
    rows.push(finalHeaders.map((_, idx) => (row[idx] !== undefined && row[idx] !== null ? String(row[idx]).trim() : '')));
  }

  return {
    headerIndex,
    headers: finalHeaders,
    rows,
    emptyRowsSkipped
  };
}

function autoDetectContactMapping(headers = []) {
  const normalized = headers.map((h) => ({
    raw: h,
    compact: String(h || '').toLowerCase().replace(/[^a-z0-9]/g, ''),
    spaced: normalizeHeaderKey(h)
  }));

  const findHeader = (exactCandidates = [], partialCandidates = [], excludeCompact = []) => {
    for (const cand of exactCandidates) {
      const hit = normalized.find((h) => h.compact === cand);
      if (hit) return hit.raw;
    }
    for (const cand of partialCandidates) {
      const hit = normalized.find(
        (h) => h.compact.includes(cand) && !excludeCompact.some((ex) => h.compact.includes(ex))
      );
      if (hit) return hit.raw;
    }
    return '';
  };

  return {
    email: findHeader(
      ['email', 'emailaddress', 'emailid', 'mail', 'e_mail'],
      ['email', 'mail']
    ),
    name: findHeader(
      ['fullname', 'contactname', 'name', 'leadname', 'customername', 'clientname', 'firstname'],
      ['fullname', 'contactname', 'name'],
      ['company', 'organization', 'organisation', 'business', 'domain', 'filename', 'sheetname', 'lastname']
    ),
    first_name: findHeader(['firstname', 'fname'], ['firstname']),
    last_name: findHeader(['lastname', 'lname', 'surname'], ['lastname']),
    phone: findHeader(
      ['phone', 'phonenumber', 'mobile', 'mobilenumber', 'contactnumber', 'telephone', 'tel', 'cell', 'whatsapp'],
      ['phone', 'mobile', 'contactnumber', 'tel', 'whatsapp']
    ),
    company: findHeader(
      ['company', 'companyname', 'organization', 'organisation', 'org', 'business', 'firm'],
      ['company', 'organization', 'organisation', 'business']
    ),
    job_title: findHeader(
      ['designation', 'jobtitle', 'title', 'role', 'position'],
      ['designation', 'jobtitle', 'position']
    ),
    website: findHeader(
      ['website', 'websiteurl', 'url', 'web', 'homepage', 'site'],
      ['website', 'url']
    ),
    tags: findHeader(
      ['tags', 'tag', 'segment', 'category', 'label'],
      ['tag', 'segment']
    )
  };
}

async function importContactsFromSpreadsheet(filePath, { mapping = {}, listId = null, tags = [], source = 'excel_import', workspaceId = null } = {}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const { rawMatrix } = await readSpreadsheetMatrix(filePath);
  const { headers, rows } = extractSpreadsheetHeaderAndRows(rawMatrix);
  if (rows.length === 0) {
    throw new Error('Spreadsheet must include a header row and at least one contact row.');
  }

  const autoMap = autoDetectContactMapping(headers);
  const effectiveMap = {
    email: mapping.email || autoMap.email,
    name: mapping.name || autoMap.name,
    first_name: mapping.first_name || autoMap.first_name,
    last_name: mapping.last_name || autoMap.last_name,
    company: mapping.company || autoMap.company,
    phone: mapping.phone || autoMap.phone,
    job_title: mapping.job_title || autoMap.job_title,
    website: mapping.website || autoMap.website,
    tags: mapping.tags || autoMap.tags
  };

  const resolveColIdx = (mappedVal) => {
    if (mappedVal === undefined || mappedVal === null || mappedVal === '') return -1;
    if (typeof mappedVal === 'number') return mappedVal;
    return headers.findIndex((h) => h.toLowerCase() === String(mappedVal).trim().toLowerCase());
  };

  const emailIdx = resolveColIdx(effectiveMap.email);
  if (emailIdx === -1) {
    throw new Error('Could not find an Email column. Please map the Email column before importing.');
  }
  const nameIdx = resolveColIdx(effectiveMap.name);
  const firstIdx = resolveColIdx(effectiveMap.first_name);
  const lastIdx = resolveColIdx(effectiveMap.last_name);
  const companyIdx = resolveColIdx(effectiveMap.company);
  const phoneIdx = resolveColIdx(effectiveMap.phone);
  const titleIdx = resolveColIdx(effectiveMap.job_title);
  const websiteIdx = resolveColIdx(effectiveMap.website);
  const tagsIdx = resolveColIdx(effectiveMap.tags);

  const reservedIndices = new Set(
    [emailIdx, nameIdx, firstIdx, lastIdx, companyIdx, phoneIdx, titleIdx, websiteIdx, tagsIdx].filter((i) => i >= 0)
  );
  const summary = {
    totalRows: rows.length,
    created: 0,
    updated: 0,
    skippedInvalid: 0,
    duplicatesInSheet: 0,
    contactIds: []
  };
  const seenEmailsInSheet = new Set();

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    if (!Array.isArray(row) || row.every((cell) => !String(cell || '').trim())) continue;
    const rawEmail = String(row[emailIdx] || '').trim();
    if (!isValidEmailAddress(rawEmail)) {
      summary.skippedInvalid++;
      continue;
    }

    const cleanEmail = normalizeEmail(rawEmail);
    if (seenEmailsInSheet.has(cleanEmail)) {
      summary.duplicatesInSheet++;
    } else {
      seenEmailsInSheet.add(cleanEmail);
    }

    const customFields = {};
    if (websiteIdx >= 0 && row[websiteIdx] !== undefined && String(row[websiteIdx]).trim() !== '') {
      customFields.website = String(row[websiteIdx]).trim();
    }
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
  return await writeObjectsToXlsxBuffer(rows, 'Email Contacts');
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
  extractSpreadsheetHeaderAndRows,
  autoDetectContactMapping,
  importContactsFromSpreadsheet,
  exportContactsToXlsxBuffer
};
