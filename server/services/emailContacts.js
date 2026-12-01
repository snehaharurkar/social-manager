const crypto = require('node:crypto');
const { db } = require('../db');
const { readSpreadsheetMatrix, writeObjectsToXlsxBuffer } = require('./spreadsheet');

function normalizeEmail(raw = '') {
  return String(raw || '').trim().toLowerCase();
}

function isValidEmailAddress(email = '') {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalizeEmail(email));
}

function parseJsonField(raw, fallback) {
  if (!raw) return fallback;
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return fallback; }
}

function isEmailSuppressed(email) {
  const clean = normalizeEmail(email);
  if (!clean) return false;
  const sup = db.prepare('SELECT * FROM email_suppressions WHERE email = ?').get(clean);
  if (sup) return sup;
  const contact = db.prepare("SELECT consent_status FROM email_contacts WHERE email = ?").get(clean);
  if (contact && ['unsubscribed', 'bounced', 'suppressed'].includes(contact.consent_status)) {
    return { email: clean, reason: contact.consent_status };
  }
  return false;
}

function addEmailSuppression(email, reason = 'unsubscribed', source = 'system') {
  const clean = normalizeEmail(email);
  if (!isValidEmailAddress(clean)) return null;
  db.prepare(`
    INSERT INTO email_suppressions (email, reason, source)
    VALUES (?, ?, ?)
    ON CONFLICT(email) DO UPDATE SET reason = excluded.reason, source = excluded.source
  `).run(clean, reason, source);

  const consentVal = reason === 'hard_bounce' || reason === 'bounced' ? 'bounced' : 'unsubscribed';
  db.prepare(`
    UPDATE email_contacts
    SET consent_status = ?,
        unsubscribed_at = CASE WHEN ? = 'unsubscribed' THEN CURRENT_TIMESTAMP ELSE unsubscribed_at END,
        bounced_at = CASE WHEN ? = 'bounced' THEN CURRENT_TIMESTAMP ELSE bounced_at END,
        updated_at = CURRENT_TIMESTAMP
    WHERE email = ?
  `).run(consentVal, consentVal, consentVal, clean);

  // Automatically halt active sequence enrollments on unsubscribe/bounce
  db.prepare(`
    UPDATE email_sequence_enrollments
    SET status = 'stopped_unsubscribed',
        stop_reason = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE email = ? AND status = 'active'
  `).run(`Stopped automatically (${reason})`, clean);

  return { email: clean, reason };
}

function removeEmailSuppression(email) {
  const clean = normalizeEmail(email);
  db.prepare('DELETE FROM email_suppressions WHERE email = ?').run(clean);
  db.prepare("UPDATE email_contacts SET consent_status = 'subscribed', updated_at = CURRENT_TIMESTAMP WHERE email = ?").run(clean);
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

function recalculateContactScore(contactId) {
  const row = db.prepare('SELECT * FROM email_contacts WHERE id = ?').get(contactId);
  if (!row) return 0;
  const score = computeContactLeadScore(row);
  db.prepare('UPDATE email_contacts SET lead_score = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(score, contactId);
  return score;
}

function upsertEmailContact(input = {}) {
  const cleanEmail = normalizeEmail(input.email);
  if (!isValidEmailAddress(cleanEmail)) {
    throw new Error(`Invalid email address: "${input.email || ''}"`);
  }

  const existing = db.prepare('SELECT * FROM email_contacts WHERE email = ?').get(cleanEmail);
  const incomingTags = Array.isArray(input.tags)
    ? input.tags
    : (typeof input.tags === 'string' && input.tags.trim()
        ? input.tags.split(',').map(t => t.trim()).filter(Boolean)
        : []);
  const incomingCustom = input.custom_fields && typeof input.custom_fields === 'object' ? input.custom_fields : {};

  if (existing) {
    const existingTags = parseJsonField(existing.tags_json, []);
    const mergedTags = Array.from(new Set([...existingTags, ...incomingTags].filter(Boolean)));
    const existingCustom = parseJsonField(existing.custom_fields_json, {});
    const mergedCustom = { ...existingCustom, ...incomingCustom };

    const nextName = (input.name && input.name.trim()) || existing.name || [input.first_name || existing.first_name, input.last_name || existing.last_name].filter(Boolean).join(' ') || null;
    const nextFirst = (input.first_name && input.first_name.trim()) || existing.first_name || (nextName ? nextName.split(' ')[0] : null);
    const nextLast = (input.last_name && input.last_name.trim()) || existing.last_name || (nextName && nextName.includes(' ') ? nextName.split(' ').slice(1).join(' ') : null);

    db.prepare(`
      UPDATE email_contacts
      SET name = COALESCE(?, name),
          first_name = COALESCE(?, first_name),
          last_name = COALESCE(?, last_name),
          company = COALESCE(NULLIF(?, ''), company),
          phone = COALESCE(NULLIF(?, ''), phone),
          job_title = COALESCE(NULLIF(?, ''), job_title),
          lead_status = COALESCE(NULLIF(?, ''), lead_status),
          tags_json = ?,
          custom_fields_json = ?,
          assigned_to = COALESCE(NULLIF(?, ''), assigned_to),
          notes = COALESCE(NULLIF(?, ''), notes),
          consent_status = COALESCE(NULLIF(?, ''), consent_status),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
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
    );

    recalculateContactScore(existing.id);
    const updated = db.prepare('SELECT * FROM email_contacts WHERE id = ?').get(existing.id);
    return { contact: formatContactRow(updated), created: false };
  }

  const fullName = (input.name || '').trim() || [input.first_name, input.last_name].filter(Boolean).join(' ').trim() || cleanEmail.split('@')[0];
  const firstName = (input.first_name || '').trim() || fullName.split(' ')[0] || '';
  const lastName = (input.last_name || '').trim() || (fullName.includes(' ') ? fullName.split(' ').slice(1).join(' ') : '');
  const unsubToken = crypto.randomBytes(18).toString('hex');
  const suppressed = isEmailSuppressed(cleanEmail);
  const initialConsent = suppressed ? 'unsubscribed' : (input.consent_status || 'subscribed');

  const res = db.prepare(`
    INSERT INTO email_contacts (
      email, name, first_name, last_name, company, phone, job_title,
      source, lead_status, lead_score, tags_json, custom_fields_json,
      consent_status, unsubscribe_token, assigned_to, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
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
  );

  recalculateContactScore(Number(res.lastInsertRowid));
  const row = db.prepare('SELECT * FROM email_contacts WHERE id = ?').get(Number(res.lastInsertRowid));
  return { contact: formatContactRow(row), created: true };
}

function formatContactRow(row) {
  if (!row) return null;
  return {
    ...row,
    tags: parseJsonField(row.tags_json, []),
    custom_fields: parseJsonField(row.custom_fields_json, {})
  };
}

function syncCallingAndExternalLeadsToEmailContacts() {
  let synced = 0;
  try {
    const callingLeads = db.prepare("SELECT id, name, phone_number, email, interest, call_status, notes FROM calling_leads WHERE email IS NOT NULL AND TRIM(email) != ''").all();
    for (const l of callingLeads) {
      if (!isValidEmailAddress(l.email)) continue;
      const res = upsertEmailContact({
        email: l.email,
        name: l.name || undefined,
        phone: l.phone_number || undefined,
        source: 'calling',
        lead_status: l.call_status === 'interested' ? 'interested' : 'new',
        tags: l.interest ? [l.interest, 'calling'] : ['calling'],
        notes: l.notes || undefined
      });
      if (res.created) synced++;
    }
  } catch {}
  return { synced };
}

function filterContactsBySegment({ listId = null, segmentRules = {}, excludeUnsubscribed = true, search = '' } = {}) {
  let rows;
  if (listId) {
    rows = db.prepare(`
      SELECT c.*
      FROM email_contacts c
      INNER JOIN email_contact_list_members m ON m.contact_id = c.id
      WHERE m.list_id = ?
      ORDER BY c.id DESC
    `).all(Number(listId));
  } else {
    rows = db.prepare('SELECT * FROM email_contacts ORDER BY id DESC').all();
  }

  const rules = typeof segmentRules === 'string' ? parseJsonField(segmentRules, {}) : (segmentRules || {});
  const q = String(search || '').trim().toLowerCase();

  return rows.map(formatContactRow).filter(c => {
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
      if (!(c.tags || []).some(t => String(t).toLowerCase().includes(needle))) return false;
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

async function importContactsFromSpreadsheet(filePath, { mapping = {}, listId = null, tags = [], source = 'excel_import' } = {}) {
  const { rawMatrix } = await readSpreadsheetMatrix(filePath);
  if (!Array.isArray(rawMatrix) || rawMatrix.length < 2) {
    throw new Error('Spreadsheet must include a header row and at least one contact row.');
  }

  const headers = rawMatrix[0].map(h => String(h || '').trim());
  const findColIdx = (mappedVal, guesses) => {
    if (mappedVal !== undefined && mappedVal !== null && mappedVal !== '') {
      if (typeof mappedVal === 'number') return mappedVal;
      const idx = headers.findIndex(h => h.toLowerCase() === String(mappedVal).toLowerCase());
      if (idx !== -1) return idx;
    }
    return headers.findIndex(h => guesses.some(g => h.toLowerCase().includes(g)));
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

  const reservedIndices = new Set([emailIdx, nameIdx, firstIdx, lastIdx, companyIdx, phoneIdx, titleIdx, tagsIdx].filter(i => i >= 0));
  const summary = { totalRows: rawMatrix.length - 1, created: 0, updated: 0, skippedInvalid: 0, contactIds: [] };

  const addMemberStmt = listId
    ? db.prepare('INSERT OR IGNORE INTO email_contact_list_members (list_id, contact_id) VALUES (?, ?)')
    : null;

  for (let r = 1; r < rawMatrix.length; r++) {
    const row = rawMatrix[r];
    if (!Array.isArray(row) || row.every(cell => !String(cell || '').trim())) continue;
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

    const rowTags = tagsIdx >= 0 && row[tagsIdx]
      ? String(row[tagsIdx]).split(',').map(t => t.trim()).filter(Boolean)
      : [];

    const out = upsertEmailContact({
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
    });

    if (out.created) summary.created++;
    else summary.updated++;

    summary.contactIds.push(out.contact.id);
    if (addMemberStmt) {
      addMemberStmt.run(Number(listId), out.contact.id);
    }
  }

  return summary;
}

async function exportContactsToXlsxBuffer(contacts = []) {
  const rows = contacts.map(c => ({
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
