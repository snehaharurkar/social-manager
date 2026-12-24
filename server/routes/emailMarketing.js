const express = require('express');
const { requireNumericParams } = require('../middleware/validateParams');
const router = express.Router();
const multer = require('multer');
const path = require('node:path');
const fs = require('node:fs');
const { query, queryOne, execute, parseJsonField, getSetting, setSetting } = require('../db');
const { readSpreadsheetMatrix } = require('../services/spreadsheet');
const { QUEUES, enqueueJob } = require('../jobs/boss');
const {
  upsertEmailContact,
  filterContactsBySegment,
  isValidEmailAddress,
  extractSpreadsheetHeaderAndRows,
  autoDetectContactMapping,
  importContactsFromSpreadsheet,
  exportContactsToXlsxBuffer,
  syncCallingAndExternalLeadsToEmailContacts,
  addEmailSuppression,
  removeEmailSuppression
} = require('../services/emailContacts');
const { sendEmailMessage, logEmailAudit } = require('../services/emailService');
const { getGmailOAuthConfigSummary } = require('../services/emailProviders');
const { prepareCampaignRecipients, runCampaignDispatch } = require('../services/emailCampaigns');
const {
  triggerAutomationsByEvent,
  testAutomationWorkflowById,
  enrollInSequence,
  processDueSequenceEnrollments,
  processSmartFollowUpRules,
  triggerEmailEvent
} = require('../services/emailAutomationEngine');
const {
  resolveSafeContainedPath,
  getWorkspaceScopedUploadDir,
  ALLOWED_SPREADSHEET_EXTENSIONS
} = require('../services/pathSecurity');

const sheetStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, getWorkspaceScopedUploadDir(req.user?.workspaceId, 'sheets'));
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const cleanBase = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
    cb(null, `contacts_${Date.now()}_${cleanBase}${ext}`);
  }
});

const sheetUpload = multer({
  storage: sheetStorage,
  limits: { fileSize: 20 * 1024 * 1024, files: 10 },
  fileFilter: (req, file, cb) => {
    if (/\.(xlsx|xls|csv)$/i.test(file.originalname)) cb(null, true);
    else cb(new Error('Unsupported file format. Upload a valid .xlsx, .xls, or .csv file.'));
  }
});

function handleSheetUpload(req, res, next) {
  sheetUpload.single('file')(req, res, (err) => {
    if (err) {
      return res.status(400).json({ success: false, error: err.message || 'Invalid spreadsheet upload.' });
    }
    next();
  });
}

function handleBatchSheetUpload(req, res, next) {
  sheetUpload.array('files', 10)(req, res, (err) => {
    if (err) {
      for (const f of req.files || []) {
        if (f?.path && fs.existsSync(f.path)) {
          try { fs.unlinkSync(f.path); } catch {}
        }
      }
      return res.status(400).json({ success: false, error: err.message || 'Invalid batch spreadsheet upload.' });
    }
    next();
  });
}

// ============================================================================
// CONTACTS, LISTS, SEGMENTS, IMPORT / EXPORT & SUPPRESSIONS
// ============================================================================
router.get('/contacts', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { listId, segmentId, lead_status, consent_status, tag, search, campaignEligible } = req.query;
    let rules = {};
    if (segmentId) {
      const seg = await queryOne('SELECT * FROM email_segments WHERE id = $1 AND workspace_id = $2', [Number(segmentId), wsId]);
      if (seg) rules = parseJsonField(seg.rules_json, {});
    }
    if (lead_status && lead_status !== 'all') rules.lead_status = lead_status;
    if (consent_status && consent_status !== 'all') rules.consent_status = consent_status;
    if (tag) rules.tag = tag;

    const contacts = await filterContactsBySegment({
      listId: listId ? Number(listId) : null,
      segmentRules: rules,
      excludeUnsubscribed: campaignEligible === 'true',
      search: search || '',
      workspaceId: wsId
    });

    if (campaignEligible === 'true') {
      const suppressions = await query('SELECT LOWER(email) AS email FROM email_suppressions WHERE workspace_id = $1', [wsId]);
      const suppressedEmails = new Set(suppressions.map((row) => row.email));
      res.json({
        success: true,
        contacts: contacts.filter((contact) => isValidEmailAddress(contact.email) && !suppressedEmails.has(String(contact.email).toLowerCase()))
      });
      return;
    }

    res.json({ success: true, contacts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/contacts', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const out = await upsertEmailContact(req.body, wsId);
    if (out.created) {
      await triggerAutomationsByEvent(
        'new_contact',
        { contactId: out.contact.id, email: out.contact.email, name: out.contact.name, company: out.contact.company },
        wsId
      ).catch(() => {});
    }
    if (req.body.listId) {
      await execute(
        'INSERT INTO email_contact_list_members (workspace_id, list_id, contact_id) VALUES ($1, $2, $3) ON CONFLICT (list_id, contact_id) DO NOTHING',
        [wsId, Number(req.body.listId), out.contact.id]
      );
    }
    res.json({ success: true, ...out });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.put('/contacts/:id', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const existing = await queryOne('SELECT * FROM email_contacts WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), wsId]);
    if (!existing) return res.status(404).json({ success: false, error: 'Contact not found' });

    const prevStatus = existing.lead_status;
    const prevTags = parseJsonField(existing.tags_json, []);
    const out = await upsertEmailContact({ ...req.body, email: req.body.email || existing.email }, wsId);

    if (req.body.lead_status && req.body.lead_status !== prevStatus) {
      await triggerAutomationsByEvent('status_changed', { contactId: existing.id, email: existing.email, status: req.body.lead_status }, wsId).catch(() => {});
      if (['customer', 'converted'].includes(String(req.body.lead_status).toLowerCase())) {
        await execute(
          `UPDATE email_sequence_enrollments
           SET status = 'stopped_converted', stop_reason = 'Contact converted', updated_at = NOW()
           WHERE contact_id = $1 AND workspace_id = $2 AND status = 'active'`,
          [existing.id, wsId]
        );
      }
    }
    if (Array.isArray(req.body.tags)) {
      const added = req.body.tags.filter((t) => !prevTags.includes(t));
      for (const tag of added) {
        await triggerAutomationsByEvent('tag_added', { contactId: existing.id, email: existing.email, tag }, wsId).catch(() => {});
      }
    }
    res.json({ success: true, contact: out.contact });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/contacts/bulk-delete', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const ids = Array.from(new Set(rawIds.map((v) => Number(v)).filter((v) => Number.isInteger(v) && v > 0)));
    if (ids.length === 0) {
      return res.status(400).json({ success: false, error: 'Select at least one contact to delete.' });
    }

    const deletedIds = [];
    const failed = [];
    for (const id of ids) {
      try {
        await execute('DELETE FROM email_contact_list_members WHERE contact_id = $1 AND workspace_id = $2', [id, wsId]);
        const deleted = await queryOne(
          'DELETE FROM email_contacts WHERE id = $1 AND workspace_id = $2 RETURNING id, email',
          [id, wsId]
        );
        if (deleted) {
          deletedIds.push(Number(deleted.id));
        } else {
          failed.push({ id, error: 'Contact not found in this workspace.' });
        }
      } catch (err) {
        failed.push({ id, error: err.message || 'Delete failed' });
      }
    }

    await logEmailAudit(null, 'user', 'contacts_bulk_deleted', 'email_contacts', null, `Deleted ${deletedIds.length} contact(s)`, 'success', wsId);
    res.json({
      success: deletedIds.length > 0 || failed.length === 0,
      deletedIds,
      failed,
      deletedCount: deletedIds.length,
      failedCount: failed.length
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/contacts/bulk-status', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const ids = Array.from(new Set(rawIds.map((v) => Number(v)).filter((v) => Number.isInteger(v) && v > 0)));
    const leadStatus = String(req.body?.lead_status || '').trim().toLowerCase();
    const allowedStatuses = new Set(['new', 'contacted', 'engaged', 'interested', 'qualified', 'customer', 'converted', 'lost']);
    if (ids.length === 0 || !allowedStatuses.has(leadStatus)) {
      return res.status(400).json({ success: false, error: 'Provide contact IDs and a valid lead status.' });
    }

    const updatedIds = [];
    const failed = [];
    for (const id of ids) {
      try {
        const updated = await queryOne(
          'UPDATE email_contacts SET lead_status = $1, updated_at = NOW() WHERE id = $2 AND workspace_id = $3 RETURNING id, email',
          [leadStatus, id, wsId]
        );
        if (updated) {
          updatedIds.push(Number(updated.id));
          await triggerAutomationsByEvent('status_changed', { contactId: updated.id, email: updated.email, status: leadStatus }, wsId).catch(() => {});
        } else {
          failed.push({ id, error: 'Contact not found.' });
        }
      } catch (err) {
        failed.push({ id, error: err.message });
      }
    }

    res.json({ success: true, updatedIds, failed, updatedCount: updatedIds.length, failedCount: failed.length });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/contacts/bulk-list', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const ids = Array.from(new Set(rawIds.map((v) => Number(v)).filter((v) => Number.isInteger(v) && v > 0)));
    const listId = Number(req.body?.listId);
    const action = req.body?.action === 'remove' ? 'remove' : 'add';
    if (ids.length === 0 || !Number.isInteger(listId) || listId <= 0) {
      return res.status(400).json({ success: false, error: 'Provide contact IDs and a valid list.' });
    }

    const listRow = await queryOne('SELECT id, name FROM email_contact_lists WHERE id = $1 AND workspace_id = $2', [listId, wsId]);
    if (!listRow) {
      return res.status(404).json({ success: false, error: 'Contact list not found.' });
    }

    let affectedCount = 0;
    for (const id of ids) {
      const contactExists = await queryOne('SELECT id FROM email_contacts WHERE id = $1 AND workspace_id = $2', [id, wsId]);
      if (!contactExists) continue;
      if (action === 'add') {
        await execute(
          'INSERT INTO email_contact_list_members (workspace_id, list_id, contact_id) VALUES ($1, $2, $3) ON CONFLICT (list_id, contact_id) DO NOTHING',
          [wsId, listId, id]
        );
      } else {
        await execute(
          'DELETE FROM email_contact_list_members WHERE workspace_id = $1 AND list_id = $2 AND contact_id = $3',
          [wsId, listId, id]
        );
      }
      affectedCount++;
    }

    res.json({ success: true, affectedCount, listId, listName: listRow.name, action });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/contacts/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const id = Number(req.params.id);
    await execute('DELETE FROM email_contact_list_members WHERE contact_id = $1 AND workspace_id = $2', [id, wsId]);
    const deleted = await queryOne('DELETE FROM email_contacts WHERE id = $1 AND workspace_id = $2 RETURNING id', [id, wsId]);
    if (!deleted) return res.status(404).json({ success: false, error: 'Contact not found' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/contacts/sync-crm', async (req, res) => {
  try {
    const out = await syncCallingAndExternalLeadsToEmailContacts(req.user.workspaceId);
    res.json({ success: true, ...out });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/contacts/import/inspect', handleSheetUpload, async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, error: 'Spreadsheet file is required' });
    const { rawMatrix, sheetName, sheetNames } = await readSpreadsheetMatrix(req.file.path);
    const { headers, rows, emptyRowsSkipped } = extractSpreadsheetHeaderAndRows(rawMatrix);
    if (rows.length === 0) {
      throw new Error('No contact rows found beneath the header row.');
    }
    const suggestedMapping = autoDetectContactMapping(headers);
    const previewRows = rows.slice(0, 50);
    res.json({
      success: true,
      filePath: req.file.filename,
      sheetName,
      sheetNames: sheetNames || [sheetName],
      headers,
      suggestedMapping,
      rows: rows.slice(0, 2000),
      previewRows,
      totalRows: rows.length,
      emptyRowsSkipped
    });
  } catch (err) {
    if (req.file?.path && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/contacts/import', handleSheetUpload, async (req, res) => {
  let resolvedTempPath = req.file?.path || null;
  try {
    const wsId = req.user.workspaceId;
    const wsSheetsDir = getWorkspaceScopedUploadDir(wsId, 'sheets');
    if (!resolvedTempPath) {
      if (!req.body.filePath) {
        return res.status(400).json({ success: false, error: 'Spreadsheet file or filePath is required' });
      }
      resolvedTempPath = resolveSafeContainedPath(req.body.filePath, wsSheetsDir, {
        mustExist: true,
        allowedExtensions: ALLOWED_SPREADSHEET_EXTENSIONS
      });
    }
    const mapping = typeof req.body.mapping === 'string' ? JSON.parse(req.body.mapping || '{}') : (req.body.mapping || {});
    const tags = typeof req.body.tags === 'string'
      ? req.body.tags.split(',').map((t) => t.trim()).filter(Boolean)
      : (Array.isArray(req.body.tags) ? req.body.tags : []);
    const listId = req.body.listId ? Number(req.body.listId) : null;
    const summary = await importContactsFromSpreadsheet(resolvedTempPath, { mapping, listId, tags, workspaceId: wsId });
    await logEmailAudit(null, 'user', 'contacts_imported', 'email_contacts', null, `Imported ${summary.created} created, ${summary.updated} updated`, 'success', wsId);
    res.json({ success: true, ...summary });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  } finally {
    try {
      if (resolvedTempPath) {
        const wsSheetsDir = getWorkspaceScopedUploadDir(req.user?.workspaceId, 'sheets');
        const safeCleanup = resolveSafeContainedPath(resolvedTempPath, wsSheetsDir, { mustExist: false });
        if (fs.existsSync(safeCleanup)) fs.unlinkSync(safeCleanup);
      }
    } catch {}
  }
});

router.post('/contacts/import/batch', handleBatchSheetUpload, async (req, res) => {
  const uploaded = req.files || [];
  try {
    const wsId = req.user.workspaceId;
    if (uploaded.length === 0) {
      return res.status(400).json({ success: false, error: 'At least one .xlsx, .xls, or .csv file is required.' });
    }
    const tags = typeof req.body.tags === 'string'
      ? req.body.tags.split(',').map((t) => t.trim()).filter(Boolean)
      : (Array.isArray(req.body.tags) ? req.body.tags : []);
    const listId = req.body.listId ? Number(req.body.listId) : null;

    let created = 0;
    let updated = 0;
    let skipped = 0;
    const fileResults = [];

    for (const f of uploaded) {
      try {
        const { rawMatrix } = await readSpreadsheetMatrix(f.path);
        const { headers, rows } = extractSpreadsheetHeaderAndRows(rawMatrix);
        if (rows.length === 0) {
          throw new Error('No contact rows found beneath header row.');
        }
        const detectedMapping = autoDetectContactMapping(headers);
        const summary = await importContactsFromSpreadsheet(f.path, {
          mapping: detectedMapping,
          listId,
          tags,
          workspaceId: wsId
        });
        created += Number(summary.created || 0);
        updated += Number(summary.updated || 0);
        skipped += Number(summary.skipped || 0);
        fileResults.push({ fileName: f.originalname, success: true, ...summary });
      } catch (err) {
        fileResults.push({ fileName: f.originalname, success: false, error: err.message || 'Import failed' });
      }
    }

    const succeeded = fileResults.filter((r) => r.success).length;
    if (succeeded > 0) {
      await logEmailAudit(null, 'user', 'contacts_batch_imported', 'email_contacts', null, `Batch imported ${created} created, ${updated} updated from ${succeeded}/${uploaded.length} file(s)`, 'success', wsId);
    }
    return res.status(succeeded === 0 ? 400 : 200).json({
      success: succeeded > 0,
      created,
      updated,
      skipped,
      fileResults,
      summary: { total: uploaded.length, succeeded, failed: uploaded.length - succeeded }
    });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  } finally {
    for (const f of uploaded) {
      if (f?.path && fs.existsSync(f.path)) {
        try { fs.unlinkSync(f.path); } catch {}
      }
    }
  }
});

router.get('/contacts/export', async (req, res) => {
  try {
    const contacts = await filterContactsBySegment({
      listId: req.query.listId ? Number(req.query.listId) : null,
      excludeUnsubscribed: false,
      search: req.query.search || '',
      workspaceId: req.user.workspaceId
    });
    const buffer = await exportContactsToXlsxBuffer(contacts);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="email_contacts.xlsx"');
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Lists & Segments
router.get('/lists', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const lists = await query(
      `SELECT l.*, COUNT(m.contact_id)::int as member_count
       FROM email_contact_lists l
       LEFT JOIN email_contact_list_members m ON m.list_id = l.id
       WHERE l.workspace_id = $1
       GROUP BY l.id
       ORDER BY l.created_at DESC`,
      [wsId]
    );
    res.json({ success: true, lists });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/lists', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { name, description = '' } = req.body;
    if (!name || !String(name).trim()) return res.status(400).json({ success: false, error: 'List name is required' });
    const list = await queryOne(
      'INSERT INTO email_contact_lists (workspace_id, name, description) VALUES ($1, $2, $3) RETURNING *',
      [wsId, String(name).trim(), description]
    );
    res.json({ success: true, list });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/lists/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    await execute('DELETE FROM email_contact_list_members WHERE list_id = $1 AND workspace_id = $2', [Number(req.params.id), wsId]);
    await execute('DELETE FROM email_contact_lists WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), wsId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/segments', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const rows = await query('SELECT * FROM email_segments WHERE workspace_id = $1 ORDER BY created_at DESC', [wsId]);
    const segs = [];
    for (const s of rows) {
      const rules = parseJsonField(s.rules_json, {});
      const matching = await filterContactsBySegment({ segmentRules: rules, excludeUnsubscribed: false, workspaceId: wsId });
      segs.push({ ...s, rules, matchingCount: matching.length });
    }
    res.json({ success: true, segments: segs });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/segments', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { name, description = '', rules = {} } = req.body;
    if (!name || !String(name).trim()) return res.status(400).json({ success: false, error: 'Segment name is required' });
    const segment = await queryOne(
      'INSERT INTO email_segments (workspace_id, name, description, rules_json) VALUES ($1, $2, $3, $4::jsonb) RETURNING *',
      [wsId, String(name).trim(), description, JSON.stringify(rules)]
    );
    res.json({ success: true, segment });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/segments/:id', requireNumericParams('id'), async (req, res) => {
  try {
    await execute('DELETE FROM email_segments WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), req.user.workspaceId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Suppressions
router.get('/suppressions', async (req, res) => {
  try {
    const suppressions = await query('SELECT * FROM email_suppressions WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 200', [req.user.workspaceId]);
    res.json({ success: true, suppressions });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/suppressions', async (req, res) => {
  try {
    const { email, reason = 'manual', source = 'admin' } = req.body;
    const added = await addEmailSuppression(email, reason, source, req.user.workspaceId);
    if (!added) return res.status(400).json({ success: false, error: 'Valid email is required' });
    res.json({ success: true, suppression: added });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/suppressions/:email', async (req, res) => {
  try {
    await removeEmailSuppression(req.params.email, req.user.workspaceId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// EMAIL TEMPLATES CRUD
// ============================================================================
router.get('/templates', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { category } = req.query;
    const rows =
      category && category !== 'all'
        ? await query('SELECT * FROM email_templates WHERE workspace_id = $1 AND category = $2 ORDER BY is_system DESC, updated_at DESC', [wsId, category])
        : await query('SELECT * FROM email_templates WHERE workspace_id = $1 ORDER BY is_system DESC, updated_at DESC', [wsId]);
    res.json({ success: true, templates: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/templates', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { name, category = 'general', subject = '', preheader = '', body_html, body_text = '', blocks_json = null, brand_config_json = null } = req.body;
    if (!name || !body_html) return res.status(400).json({ success: false, error: 'Template name and HTML body are required' });
    const template = await queryOne(
      `INSERT INTO email_templates (workspace_id, name, category, subject, preheader, body_html, body_text, blocks_json, brand_config_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb)
       RETURNING *`,
      [
        wsId,
        name.trim(),
        category,
        subject,
        preheader,
        body_html,
        body_text || String(body_html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
        blocks_json ? (typeof blocks_json === 'string' ? blocks_json : JSON.stringify(blocks_json)) : null,
        brand_config_json ? (typeof brand_config_json === 'string' ? brand_config_json : JSON.stringify(brand_config_json)) : null
      ]
    );
    res.json({ success: true, template });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/templates/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const existing = await queryOne('SELECT * FROM email_templates WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), wsId]);
    if (!existing) return res.status(404).json({ success: false, error: 'Template not found' });
    const { name, category, subject, preheader, body_html, body_text, blocks_json, brand_config_json } = req.body;
    await execute(
      `UPDATE email_templates
       SET name = $1, category = $2, subject = $3, preheader = $4, body_html = $5, body_text = $6,
           blocks_json = COALESCE($7::jsonb, blocks_json), brand_config_json = COALESCE($8::jsonb, brand_config_json), updated_at = NOW()
       WHERE id = $9 AND workspace_id = $10`,
      [
        name ?? existing.name,
        category ?? existing.category,
        subject ?? existing.subject,
        preheader ?? existing.preheader,
        body_html ?? existing.body_html,
        body_text ?? existing.body_text,
        blocks_json ? (typeof blocks_json === 'string' ? blocks_json : JSON.stringify(blocks_json)) : null,
        brand_config_json ? (typeof brand_config_json === 'string' ? brand_config_json : JSON.stringify(brand_config_json)) : null,
        existing.id,
        wsId
      ]
    );
    res.json({ success: true, template: await queryOne('SELECT * FROM email_templates WHERE id = $1', [existing.id]) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/templates/:id', requireNumericParams('id'), async (req, res) => {
  try {
    await execute('DELETE FROM email_templates WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), req.user.workspaceId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// EMAIL CAMPAIGNS CRUD & PG-BOSS DISPATCH
// ============================================================================
router.get('/campaigns', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const campaigns = await query(
      `SELECT c.*,
              a.email_address as account_email,
              COALESCE(
                NULLIF(NULLIF(BTRIM(a.custom_label), ''), 'null'),
                NULLIF(NULLIF(BTRIM(a.display_name), ''), 'null'),
                a.email_address
              ) as account_label,
              (SELECT COUNT(*)::int FROM email_campaign_recipients r
               WHERE r.campaign_id = c.id AND r.workspace_id = c.workspace_id AND r.status = 'suppressed') AS suppressed_count
       FROM email_campaigns c
       LEFT JOIN email_accounts a ON a.id = c.account_id AND a.workspace_id = c.workspace_id
       WHERE c.workspace_id = $1
       ORDER BY c.created_at DESC`,
      [wsId]
    );
    res.json({ success: true, campaigns });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/campaigns', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const {
      name,
      campaign_type = 'newsletter',
      account_id = null,
      template_id = null,
      subject,
      preheader = '',
      body_html,
      body_text = '',
      list_id = null,
      segment_id = null,
      segment_rules = null,
      exclude_unsubscribed = 1,
      track_opens = 1,
      track_clicks = 1,
      scheduled_at = null,
      repeat_interval = 'none',
      timezone = 'UTC',
      explicit_recipients = null
    } = req.body;

    if (!name || !subject || !body_html) {
      return res.status(400).json({ success: false, error: 'Campaign name, subject, and body_html are required.' });
    }
    if (explicit_recipients !== null && !Array.isArray(explicit_recipients)) {
      return res.status(400).json({ success: false, error: 'explicit_recipients must be an array of email addresses.' });
    }
    if (scheduled_at && Array.isArray(explicit_recipients) && explicit_recipients.length === 0) {
      return res.status(400).json({ success: false, error: 'Select at least one recipient before scheduling this campaign.' });
    }

    const status = scheduled_at ? 'scheduled' : 'draft';
    const created = await queryOne(
      `INSERT INTO email_campaigns (
         workspace_id, name, campaign_type, account_id, template_id, subject, preheader, body_html, body_text,
         list_id, segment_id, segment_rules_json, exclude_unsubscribed, track_opens, track_clicks,
         status, scheduled_at, repeat_interval, timezone
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16,$17,$18,$19)
       RETURNING id`,
      [
        wsId,
        name.trim(),
        campaign_type,
        account_id || null,
        template_id ? Number(template_id) : null,
        subject,
        preheader,
        body_html,
        body_text || String(body_html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
        list_id ? Number(list_id) : null,
        segment_id ? Number(segment_id) : null,
        segment_rules ? JSON.stringify(segment_rules) : null,
        exclude_unsubscribed ? 1 : 0,
        track_opens ? 1 : 0,
        track_clicks ? 1 : 0,
        status,
        scheduled_at || null,
        repeat_interval || 'none',
        timezone || 'UTC'
      ]
    );

    const campId = Number(created.id);
    if (Array.isArray(explicit_recipients) || list_id || segment_id || segment_rules) {
      await prepareCampaignRecipients(campId, explicit_recipients, wsId);
    }

    if (scheduled_at) {
      await enqueueJob(
        QUEUES.EMAIL_CAMPAIGN,
        { workspaceId: wsId, campaignId: campId, batchSize: 100, onlyFailed: false },
        { startAfter: new Date(scheduled_at), singletonKey: `email-camp-${campId}` }
      ).catch(() => {});
    }

    res.json({ success: true, campaign: await queryOne('SELECT * FROM email_campaigns WHERE id = $1 AND workspace_id = $2', [campId, wsId]) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.put('/campaigns/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const existing = await queryOne('SELECT * FROM email_campaigns WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), wsId]);
    if (!existing) return res.status(404).json({ success: false, error: 'Campaign not found' });

    const { name, campaign_type, account_id, subject, preheader, body_html, body_text, list_id, segment_id, segment_rules, exclude_unsubscribed, scheduled_at, repeat_interval, timezone, explicit_recipients } = req.body;
    if (explicit_recipients !== undefined && !Array.isArray(explicit_recipients)) {
      return res.status(400).json({ success: false, error: 'explicit_recipients must be an array of email addresses.' });
    }
    if (scheduled_at && Array.isArray(explicit_recipients) && explicit_recipients.length === 0) {
      return res.status(400).json({ success: false, error: 'Select at least one recipient before scheduling this campaign.' });
    }
    await execute(
      `UPDATE email_campaigns
       SET name = $1, campaign_type = $2, account_id = $3, subject = $4, preheader = $5, body_html = $6, body_text = $7,
           list_id = $8, segment_id = $9, segment_rules_json = COALESCE($10::jsonb, segment_rules_json),
           exclude_unsubscribed = $11, scheduled_at = $12, repeat_interval = $13, timezone = $14, updated_at = NOW()
       WHERE id = $15 AND workspace_id = $16`,
      [
        name ?? existing.name,
        campaign_type ?? existing.campaign_type,
        account_id !== undefined ? account_id : existing.account_id,
        subject ?? existing.subject,
        preheader ?? existing.preheader,
        body_html ?? existing.body_html,
        body_text ?? existing.body_text,
        list_id !== undefined ? (list_id ? Number(list_id) : null) : existing.list_id,
        segment_id !== undefined ? (segment_id ? Number(segment_id) : null) : existing.segment_id,
        segment_rules ? JSON.stringify(segment_rules) : null,
        exclude_unsubscribed !== undefined ? (exclude_unsubscribed ? 1 : 0) : existing.exclude_unsubscribed,
        scheduled_at !== undefined ? scheduled_at : existing.scheduled_at,
        repeat_interval ?? existing.repeat_interval,
        timezone ?? existing.timezone,
        existing.id,
        wsId
      ]
    );
    if (Array.isArray(explicit_recipients)) {
      await prepareCampaignRecipients(existing.id, explicit_recipients, wsId);
    }
    res.json({ success: true, campaign: await queryOne('SELECT * FROM email_campaigns WHERE id = $1 AND workspace_id = $2', [existing.id, wsId]) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/campaigns/:id/duplicate', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const c = await queryOne('SELECT * FROM email_campaigns WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), wsId]);
    if (!c) return res.status(404).json({ success: false, error: 'Campaign not found' });
    const dup = await queryOne(
      `INSERT INTO email_campaigns (workspace_id, name, campaign_type, account_id, template_id, subject, preheader, body_html, body_text, list_id, segment_id, segment_rules_json, exclude_unsubscribed, track_opens, track_clicks, status, timezone)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,'draft',$16)
       RETURNING *`,
      [
        wsId,
        `${c.name} (Copy)`,
        c.campaign_type,
        c.account_id,
        c.template_id,
        c.subject,
        c.preheader,
        c.body_html,
        c.body_text,
        c.list_id,
        c.segment_id,
        c.segment_rules_json ? JSON.stringify(c.segment_rules_json) : null,
        c.exclude_unsubscribed,
        c.track_opens,
        c.track_clicks,
        c.timezone
      ]
    );
    res.json({ success: true, campaign: dup });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/campaigns/:id/test', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const camp = await queryOne('SELECT * FROM email_campaigns WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), wsId]);
    if (!camp) return res.status(404).json({ success: false, error: 'Campaign not found' });
    const testEmail = req.body.testEmail;
    if (!testEmail) return res.status(400).json({ success: false, error: 'Test recipient email is required' });

    await sendEmailMessage({
      accountId: req.body.accountId || camp.account_id,
      to: testEmail,
      subject: `[TEST] ${camp.subject}`,
      bodyHtml: camp.body_html,
      bodyText: camp.body_text,
      variables: { name: 'Preview User', first_name: 'Preview', company: 'SocialManager', email: testEmail },
      bypassSuppression: true,
      trackOpens: false,
      trackClicks: false,
      workspaceId: wsId
    });
    res.json({ success: true, message: `Test email sent to ${testEmail}` });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/campaigns/:id/send', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const campId = Number(req.params.id);
    const camp = await queryOne('SELECT id FROM email_campaigns WHERE id = $1 AND workspace_id = $2', [campId, wsId]);
    if (!camp) return res.status(404).json({ success: false, error: 'Campaign not found' });

    const { action = 'send_now', scheduled_at = null, explicit_recipients = null } = req.body || {};
    if (explicit_recipients !== null && !Array.isArray(explicit_recipients)) {
      return res.status(400).json({ success: false, error: 'explicit_recipients must be an array of email addresses.' });
    }
    await prepareCampaignRecipients(campId, explicit_recipients, wsId);
    const pending = await queryOne(
      "SELECT COUNT(*)::int AS count FROM email_campaign_recipients WHERE campaign_id = $1 AND workspace_id = $2 AND status = 'pending'",
      [campId, wsId]
    );
    if (!pending?.count) {
      return res.status(400).json({
        success: false,
        error: 'No eligible selected recipients. Select at least one valid, subscribed email address before sending.'
      });
    }

    if (action === 'schedule' && scheduled_at) {
      await execute("UPDATE email_campaigns SET status = 'scheduled', scheduled_at = $1, updated_at = NOW() WHERE id = $2", [scheduled_at, campId]);
      let jobId;
      try {
        jobId = await enqueueJob(
          QUEUES.EMAIL_CAMPAIGN,
          { workspaceId: wsId, campaignId: campId, batchSize: 100, onlyFailed: false },
          { startAfter: new Date(scheduled_at), singletonKey: `email-camp-${campId}` }
        );
      } catch (error) {
        await execute("UPDATE email_campaigns SET status = 'draft', scheduled_at = NULL, updated_at = NOW() WHERE id = $1 AND workspace_id = $2", [campId, wsId]);
        throw error;
      }
      return res.json({ success: true, queued: true, jobId, campaign: await queryOne('SELECT * FROM email_campaigns WHERE id = $1 AND workspace_id = $2', [campId, wsId]) });
    }

    if (process.env.EMAIL_INLINE_DISPATCH === 'true') {
      const result = await runCampaignDispatch(campId, { batchSize: 100, workspaceId: wsId });
      return res.json({ success: true, ...result });
    }

    await execute("UPDATE email_campaigns SET status = 'queued', updated_at = NOW() WHERE id = $1 AND workspace_id = $2", [campId, wsId]);
    const jobId = await enqueueJob(
      QUEUES.EMAIL_CAMPAIGN,
      { workspaceId: wsId, campaignId: campId, batchSize: 100, onlyFailed: false },
      { singletonKey: `email-camp-now-${campId}` }
    );
    res.json({
      success: true,
      queued: true,
      jobId,
      campaign: await queryOne('SELECT * FROM email_campaigns WHERE id = $1 AND workspace_id = $2', [campId, wsId])
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/campaigns/:id/pause', requireNumericParams('id'), async (req, res) => {
  try {
    await execute("UPDATE email_campaigns SET status = 'paused', updated_at = NOW() WHERE id = $1 AND workspace_id = $2", [Number(req.params.id), req.user.workspaceId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/campaigns/:id/resume', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const campId = Number(req.params.id);
    const camp = await queryOne('SELECT id FROM email_campaigns WHERE id = $1 AND workspace_id = $2', [campId, wsId]);
    if (!camp) return res.status(404).json({ success: false, error: 'Campaign not found' });

    await execute("UPDATE email_campaigns SET status = 'queued', updated_at = NOW() WHERE id = $1 AND workspace_id = $2", [campId, wsId]);
    const jobId = await enqueueJob(QUEUES.EMAIL_CAMPAIGN, { workspaceId: wsId, campaignId: campId, batchSize: 100, onlyFailed: false });
    res.json({ success: true, queued: true, jobId, campaign: await queryOne('SELECT * FROM email_campaigns WHERE id = $1 AND workspace_id = $2', [campId, wsId]) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/campaigns/:id/retry-failed', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const campId = Number(req.params.id);
    const camp = await queryOne('SELECT id FROM email_campaigns WHERE id = $1 AND workspace_id = $2', [campId, wsId]);
    if (!camp) return res.status(404).json({ success: false, error: 'Campaign not found' });

    const jobId = await enqueueJob(QUEUES.EMAIL_CAMPAIGN, { workspaceId: wsId, campaignId: campId, batchSize: 100, onlyFailed: true });
    res.json({ success: true, queued: true, jobId, campaign: await queryOne('SELECT * FROM email_campaigns WHERE id = $1 AND workspace_id = $2', [campId, wsId]) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/campaigns/:id/recipients', requireNumericParams('id'), async (req, res) => {
  try {
    const campaignId = Number(req.params.id);
    const workspaceId = req.user.workspaceId;
    const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 500));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const total = await queryOne(
      'SELECT COUNT(*)::int AS count FROM email_campaign_recipients WHERE campaign_id = $1 AND workspace_id = $2',
      [campaignId, workspaceId]
    );
    const recipients = await query(
      'SELECT * FROM email_campaign_recipients WHERE campaign_id = $1 AND workspace_id = $2 ORDER BY id ASC LIMIT $3 OFFSET $4',
      [campaignId, workspaceId, limit, offset]
    );
    res.json({ success: true, recipients, total: total?.count || 0, limit, offset });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/campaigns/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const id = Number(req.params.id);
    await execute('DELETE FROM email_campaign_recipients WHERE campaign_id = $1 AND workspace_id = $2', [id, wsId]);
    await execute('DELETE FROM email_campaigns WHERE id = $1 AND workspace_id = $2', [id, wsId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// NATIVE VISUAL AUTOMATION BUILDER ROUTES
// ============================================================================
router.get('/automations', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const rows = await query('SELECT * FROM email_automations WHERE workspace_id = $1 ORDER BY created_at DESC', [wsId]);
    const automations = rows.map((a) => ({
      ...a,
      triggerConfig: parseJsonField(a.trigger_config_json, {}),
      nodes: parseJsonField(a.nodes_json, []),
      edges: parseJsonField(a.edges_json, [])
    }));
    const runs = await query('SELECT * FROM email_automation_runs WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 40', [wsId]);
    res.json({ success: true, automations, runs });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/automations', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { name, description = '', trigger_type, triggerConfig = {}, nodes = [], edges = [], account_id = null, is_active = 1 } = req.body;
    if (!name || !trigger_type) return res.status(400).json({ success: false, error: 'Automation name and trigger_type are required.' });
    const automation = await queryOne(
      `INSERT INTO email_automations (workspace_id, name, description, trigger_type, trigger_config_json, nodes_json, edges_json, account_id, is_active)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8,$9)
       RETURNING *`,
      [wsId, name.trim(), description, trigger_type, JSON.stringify(triggerConfig), JSON.stringify(nodes), JSON.stringify(edges), account_id || null, is_active ? 1 : 0]
    );
    res.json({ success: true, automation });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.put('/automations/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const existing = await queryOne('SELECT * FROM email_automations WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), wsId]);
    if (!existing) return res.status(404).json({ success: false, error: 'Automation not found' });
    const { name, description, trigger_type, triggerConfig, nodes, edges, account_id, is_active } = req.body;
    await execute(
      `UPDATE email_automations
       SET name = $1, description = $2, trigger_type = $3, trigger_config_json = COALESCE($4::jsonb, trigger_config_json),
           nodes_json = COALESCE($5::jsonb, nodes_json), edges_json = COALESCE($6::jsonb, edges_json),
           account_id = COALESCE($7, account_id), is_active = $8, updated_at = NOW()
       WHERE id = $9 AND workspace_id = $10`,
      [
        name ?? existing.name,
        description ?? existing.description,
        trigger_type ?? existing.trigger_type,
        triggerConfig ? JSON.stringify(triggerConfig) : null,
        nodes ? JSON.stringify(nodes) : null,
        edges ? JSON.stringify(edges) : null,
        account_id !== undefined ? account_id : existing.account_id,
        is_active !== undefined ? (is_active ? 1 : 0) : existing.is_active,
        existing.id,
        wsId
      ]
    );
    res.json({ success: true, automation: await queryOne('SELECT * FROM email_automations WHERE id = $1', [existing.id]) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/automations/:id/toggle', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const existing = await queryOne('SELECT * FROM email_automations WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), wsId]);
    if (!existing) return res.status(404).json({ success: false, error: 'Automation not found' });
    const next = req.body.is_active !== undefined ? (req.body.is_active ? 1 : 0) : existing.is_active ? 0 : 1;
    await execute('UPDATE email_automations SET is_active = $1, updated_at = NOW() WHERE id = $2', [next, existing.id]);
    res.json({ success: true, is_active: next });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/automations/:id/trigger', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const out = await testAutomationWorkflowById(Number(req.params.id), req.body || {}, wsId);
    res.json({ success: true, ...out });
  } catch (err) {
    const status = err.message === 'Automation not found' ? 404 : 400;
    res.status(status).json({ success: false, error: err.message });
  }
});

router.delete('/automations/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const id = Number(req.params.id);
    await execute('DELETE FROM email_automation_runs WHERE automation_id = $1 AND workspace_id = $2', [id, wsId]);
    await execute('DELETE FROM email_automations WHERE id = $1 AND workspace_id = $2', [id, wsId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// AUTOMATED SEQUENCES (DRIP) ROUTES
// ============================================================================
router.get('/sequences', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const rows = await query('SELECT * FROM email_sequences WHERE workspace_id = $1 ORDER BY created_at DESC', [wsId]);
    const sequences = [];
    for (const s of rows) {
      const steps = await query('SELECT * FROM email_sequence_steps WHERE sequence_id = $1 ORDER BY step_order ASC', [s.id]);
      const enrollments = await query('SELECT * FROM email_sequence_enrollments WHERE sequence_id = $1 ORDER BY created_at DESC LIMIT 50', [s.id]);
      sequences.push({ ...s, steps, enrollments });
    }
    res.json({ success: true, sequences });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/sequences', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const {
      name,
      sequence_type = 'nurture',
      account_id = null,
      description = '',
      stop_on_reply = 1,
      stop_on_converted = 1,
      stop_on_unsubscribe = 1,
      quiet_hours_start = '21:00',
      quiet_hours_end = '08:00',
      timezone = 'UTC',
      max_followups = 5,
      steps = []
    } = req.body;
    if (!name) return res.status(400).json({ success: false, error: 'Sequence name is required' });

    const created = await queryOne(
      `INSERT INTO email_sequences (workspace_id, name, sequence_type, account_id, description, stop_on_reply, stop_on_converted, stop_on_unsubscribe, quiet_hours_start, quiet_hours_end, timezone, max_followups)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       RETURNING *`,
      [
        wsId,
        name.trim(),
        sequence_type,
        account_id || null,
        description,
        stop_on_reply ? 1 : 0,
        stop_on_converted ? 1 : 0,
        stop_on_unsubscribe ? 1 : 0,
        quiet_hours_start,
        quiet_hours_end,
        timezone,
        Number(max_followups || 5)
      ]
    );

    const seqId = Number(created.id);
    for (let idx = 0; idx < (steps || []).length; idx++) {
      const st = steps[idx];
      await execute(
        `INSERT INTO email_sequence_steps (workspace_id, sequence_id, step_order, delay_value, delay_unit, subject, body_html, body_text, template_id, use_ai, ai_prompt, condition_json)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)`,
        [
          wsId,
          seqId,
          st.step_order ?? idx + 1,
          Number(st.delay_value ?? 1),
          st.delay_unit || 'days',
          st.subject || `Step ${idx + 1}`,
          st.body_html || '<p>Hello {{name}}</p>',
          st.body_text || '',
          st.template_id ? Number(st.template_id) : null,
          st.use_ai ? 1 : 0,
          st.ai_prompt || '',
          JSON.stringify(st.condition || {})
        ]
      );
    }

    res.json({ success: true, sequence: created });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/sequences/:id/enroll', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const seqId = Number(req.params.id);
    const { contacts = [], email = '', accountId = null, startImmediately = true } = req.body;
    const targets = Array.isArray(contacts) && contacts.length > 0 ? contacts : email ? [{ email }] : [];
    if (targets.length === 0) return res.status(400).json({ success: false, error: 'Provide contact email(s) to enroll.' });

    const enrolled = [];
    for (const t of targets) {
      enrolled.push(await enrollInSequence(seqId, t, { accountId, startImmediately, workspaceId: wsId }));
    }
    if (startImmediately) {
      await processDueSequenceEnrollments();
    }
    res.json({ success: true, enrolledCount: enrolled.length, enrollments: enrolled });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/sequences/:id/toggle', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const existing = await queryOne('SELECT * FROM email_sequences WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), wsId]);
    if (!existing) return res.status(404).json({ success: false, error: 'Sequence not found' });
    const next = req.body.is_active !== undefined ? (req.body.is_active ? 1 : 0) : existing.is_active ? 0 : 1;
    await execute('UPDATE email_sequences SET is_active = $1, updated_at = NOW() WHERE id = $2', [next, existing.id]);
    res.json({ success: true, is_active: next });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/sequences/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const id = Number(req.params.id);
    await execute('DELETE FROM email_sequence_enrollments WHERE sequence_id = $1 AND workspace_id = $2', [id, wsId]);
    await execute('DELETE FROM email_sequence_steps WHERE sequence_id = $1 AND workspace_id = $2', [id, wsId]);
    await execute('DELETE FROM email_sequences WHERE id = $1 AND workspace_id = $2', [id, wsId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// FOLLOW-UP ENGINE ROUTES
// ============================================================================
router.get('/followups', async (req, res) => {
  try {
    const rules = await query('SELECT * FROM email_followup_rules WHERE workspace_id = $1 ORDER BY created_at DESC', [req.user.workspaceId]);
    res.json({ success: true, rules });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/followups', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { name, scenario = 'no_reply', account_id = null, delay_hours = 48, max_followups = 3, subject_template, body_template, use_ai = 0, ai_instructions = '', stop_on_reply = 1, stop_on_converted = 1, working_hours_only = 1 } = req.body;
    if (!name || !subject_template || !body_template) {
      return res.status(400).json({ success: false, error: 'Name, subject template, and body template are required.' });
    }
    const rule = await queryOne(
      `INSERT INTO email_followup_rules (workspace_id, name, scenario, account_id, delay_hours, max_followups, subject_template, body_template, use_ai, ai_instructions, stop_on_reply, stop_on_converted, working_hours_only)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING *`,
      [wsId, name.trim(), scenario, account_id || null, Number(delay_hours || 48), Number(max_followups || 3), subject_template, body_template, use_ai ? 1 : 0, ai_instructions, stop_on_reply ? 1 : 0, stop_on_converted ? 1 : 0, working_hours_only ? 1 : 0]
    );
    res.json({ success: true, rule });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/followups/run', async (req, res) => {
  try {
    const out = await processSmartFollowUpRules(req.user.workspaceId);
    res.json({ success: true, ...out });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/followups/:id', requireNumericParams('id'), async (req, res) => {
  try {
    await execute('DELETE FROM email_followup_rules WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), req.user.workspaceId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// EVENT NOTIFICATIONS, TASKS, ANALYTICS, LOGS & SETTINGS
// ============================================================================
router.get('/event-rules', async (req, res) => {
  try {
    const rules = await query('SELECT * FROM email_event_rules WHERE workspace_id = $1 ORDER BY id ASC', [req.user.workspaceId]);
    res.json({ success: true, rules });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/event-rules', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { name, event_type, account_id = null, recipient_mode = 'contact', recipient_email = '', subject_template, body_html_template, is_enabled = 1 } = req.body;
    if (!name || !event_type || !subject_template || !body_html_template) {
      return res.status(400).json({ success: false, error: 'Name, event_type, subject_template, and body_html_template are required.' });
    }
    const rule = await queryOne(
      `INSERT INTO email_event_rules (workspace_id, name, event_type, account_id, recipient_mode, recipient_email, subject_template, body_html_template, is_enabled)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING *`,
      [wsId, name.trim(), event_type, account_id || null, recipient_mode, recipient_email, subject_template, body_html_template, is_enabled ? 1 : 0]
    );
    res.json({ success: true, rule });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.put('/event-rules/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const existing = await queryOne('SELECT * FROM email_event_rules WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), wsId]);
    if (!existing) return res.status(404).json({ success: false, error: 'Event rule not found' });
    const { name, event_type, account_id, recipient_mode, recipient_email, subject_template, body_html_template, is_enabled } = req.body;
    await execute(
      `UPDATE email_event_rules
       SET name = $1, event_type = $2, account_id = $3, recipient_mode = $4, recipient_email = $5,
           subject_template = $6, body_html_template = $7, is_enabled = $8, updated_at = NOW()
       WHERE id = $9 AND workspace_id = $10`,
      [
        name ?? existing.name,
        event_type ?? existing.event_type,
        account_id !== undefined ? account_id : existing.account_id,
        recipient_mode ?? existing.recipient_mode,
        recipient_email ?? existing.recipient_email,
        subject_template ?? existing.subject_template,
        body_html_template ?? existing.body_html_template,
        is_enabled !== undefined ? (is_enabled ? 1 : 0) : existing.is_enabled,
        existing.id,
        wsId
      ]
    );
    res.json({ success: true, rule: await queryOne('SELECT * FROM email_event_rules WHERE id = $1', [existing.id]) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/event-rules/trigger', async (req, res) => {
  try {
    const { eventType, payload = {} } = req.body;
    if (!eventType) return res.status(400).json({ success: false, error: 'eventType is required' });
    const out = await triggerEmailEvent(eventType, payload, req.user.workspaceId);
    res.json({ success: true, ...out });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/event-rules/:id', requireNumericParams('id'), async (req, res) => {
  try {
    await execute('DELETE FROM email_event_rules WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), req.user.workspaceId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Tasks
router.get('/tasks', async (req, res) => {
  try {
    const tasks = await query(
      `SELECT t.*, c.email as contact_email, c.name as contact_name
       FROM email_tasks t
       LEFT JOIN email_contacts c ON c.id = t.contact_id
       WHERE t.workspace_id = $1
       ORDER BY t.created_at DESC LIMIT 200`,
      [req.user.workspaceId]
    );
    res.json({ success: true, tasks });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/tasks', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { title, description = '', contact_id = null, email_message_id = null, priority = 'medium', assigned_to = null, due_date = null } = req.body;
    if (!title) return res.status(400).json({ success: false, error: 'Task title is required' });
    const task = await queryOne(
      `INSERT INTO email_tasks (workspace_id, title, description, contact_id, email_message_id, priority, assigned_to, due_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING *`,
      [wsId, title.trim(), description, contact_id || null, email_message_id || null, priority, assigned_to, due_date || null]
    );
    res.json({ success: true, task });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.patch('/tasks/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const { status, priority, assigned_to } = req.body;
    await execute(
      `UPDATE email_tasks
       SET status = COALESCE($1, status), priority = COALESCE($2, priority), assigned_to = COALESCE($3, assigned_to), updated_at = NOW()
       WHERE id = $4 AND workspace_id = $5`,
      [status ?? null, priority ?? null, assigned_to ?? null, Number(req.params.id), req.user.workspaceId]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/tasks/:id', requireNumericParams('id'), async (req, res) => {
  try {
    await execute('DELETE FROM email_tasks WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), req.user.workspaceId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Delivery & Audit Logs
router.get('/delivery-logs', async (req, res) => {
  try {
    const logs = await query('SELECT * FROM email_delivery_logs WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 150', [req.user.workspaceId]);
    res.json({ success: true, logs });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/audit-logs', async (req, res) => {
  try {
    const logs = await query('SELECT * FROM email_audit_logs WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 150', [req.user.workspaceId]);
    res.json({ success: true, logs });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Real Analytics & Reports
router.get('/analytics', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const accountFilter = req.query.accountId && req.query.accountId !== 'all' ? String(req.query.accountId) : null;
    const rawDays = req.query.days && req.query.days !== 'all' ? Number(req.query.days) : null;
    const daysFilter = rawDays && Number.isFinite(rawDays) && rawDays > 0 ? Math.min(3650, Math.floor(rawDays)) : null;

    const params = [wsId];
    let idx = 2;
    let acctWhere = '';
    if (accountFilter) {
      acctWhere += ` AND account_id = $${idx++}`;
      params.push(accountFilter);
    }
    let dateWhere = '';
    if (daysFilter) {
      dateWhere = ` AND COALESCE(sent_at, created_at) >= NOW() - ($${idx++} || ' days')::interval`;
      params.push(String(daysFilter));
    }

    const msgStats = await queryOne(
      `SELECT
         COALESCE(SUM(CASE WHEN direction = 'outbound' AND status IN ('sent', 'delivered') THEN 1 ELSE 0 END), 0)::int as "totalSent",
         COALESCE(SUM(CASE WHEN direction = 'outbound' AND status = 'failed' THEN 1 ELSE 0 END), 0)::int as "totalFailed",
         COALESCE(SUM(CASE WHEN direction = 'outbound' AND (status = 'bounced' OR bounced_at IS NOT NULL) THEN 1 ELSE 0 END), 0)::int as "totalBounced",
         COALESCE(SUM(CASE WHEN direction = 'outbound' AND opened_at IS NOT NULL THEN 1 ELSE 0 END), 0)::int as "uniqueOpens",
         COALESCE(SUM(CASE WHEN direction = 'outbound' AND clicked_at IS NOT NULL THEN 1 ELSE 0 END), 0)::int as "uniqueClicks",
         COALESCE(SUM(CASE WHEN direction = 'outbound' AND replied_at IS NOT NULL THEN 1 ELSE 0 END), 0)::int as "uniqueReplies"
       FROM email_messages
       WHERE workspace_id = $1 ${acctWhere} ${dateWhere}`,
      params
    );

    const totalUnsubscribed = (await queryOne("SELECT COUNT(*)::int as c FROM email_contacts WHERE workspace_id = $1 AND consent_status = 'unsubscribed'", [wsId]))?.c || 0;
    const totalContacts = (await queryOne('SELECT COUNT(*)::int as c FROM email_contacts WHERE workspace_id = $1', [wsId]))?.c || 0;
    const convertedContacts = (await queryOne("SELECT COUNT(*)::int as c FROM email_contacts WHERE workspace_id = $1 AND lead_status IN ('customer', 'converted')", [wsId]))?.c || 0;

    const campParams = [wsId];
    let campWhere = '';
    let campIdx = 2;
    if (accountFilter) {
      campWhere += ` AND account_id = $${campIdx++}`;
      campParams.push(accountFilter);
    }
    if (daysFilter) {
      campWhere += ` AND created_at >= NOW() - ($${campIdx++} || ' days')::interval`;
      campParams.push(String(daysFilter));
    }

    const topCampaigns = await query(
      `SELECT id, name, campaign_type, status, total_recipients, sent_count, delivered_count, failed_count, open_count, click_count, reply_count, bounce_count, created_at
       FROM email_campaigns
       WHERE workspace_id = $1 ${campWhere}
       ORDER BY sent_count DESC, created_at DESC LIMIT 20`,
      campParams
    );
    const sequenceStats = await query('SELECT id, name, sequence_type, enrolled_count, completed_count, replied_count, is_active FROM email_sequences WHERE workspace_id = $1 ORDER BY enrolled_count DESC LIMIT 10', [wsId]);
    const automationStats = await query('SELECT id, name, trigger_type, run_count, last_run_at, is_active FROM email_automations WHERE workspace_id = $1 ORDER BY run_count DESC LIMIT 10', [wsId]);

    const dailySeriesRows = await query(
      `SELECT to_char(COALESCE(sent_at, created_at), 'YYYY-MM-DD') as day,
              SUM(CASE WHEN status IN ('sent', 'delivered') THEN 1 ELSE 0 END)::int as sent,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END)::int as failed,
              SUM(CASE WHEN opened_at IS NOT NULL THEN 1 ELSE 0 END)::int as opens
       FROM email_messages
       WHERE workspace_id = $1 AND direction = 'outbound' ${acctWhere} ${dateWhere}
       GROUP BY day
       ORDER BY day DESC
       LIMIT 30`,
      params
    );

    const sent = Number(msgStats?.totalSent || 0);
    const bounced = Number(msgStats?.totalBounced || 0);
    const delivered = Math.max(0, sent - bounced);

    res.json({
      success: true,
      overview: {
        totalSent: sent,
        delivered,
        failed: Number(msgStats?.totalFailed || 0),
        bounced,
        opens: Number(msgStats?.uniqueOpens || 0),
        clicks: Number(msgStats?.uniqueClicks || 0),
        replies: Number(msgStats?.uniqueReplies || 0),
        unsubscribes: totalUnsubscribed,
        totalContacts,
        convertedContacts,
        conversionRate: totalContacts > 0 ? Number(((convertedContacts / totalContacts) * 100).toFixed(1)) : 0
      },
      trackingNotice: 'Sent, failed, reply, and unsubscribe metrics are exact DB/provider counts. Opens and clicks reflect tracking pixel/redirect requests when tracking is enabled.',
      topCampaigns,
      sequenceStats,
      automationStats,
      dailySeries: dailySeriesRows.reverse()
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Email Settings
router.get('/settings', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const gmailSummary = await getGmailOAuthConfigSummary(wsId);
    res.json({
      success: true,
      settings: {
        EMAIL_AI_PROVIDER: (await getSetting('EMAIL_AI_PROVIDER', wsId)) || 'auto',
        EMAIL_AI_MODEL: (await getSetting('EMAIL_AI_MODEL', wsId)) || '',
        EMAIL_AI_DEFAULT_TONE: (await getSetting('EMAIL_AI_DEFAULT_TONE', wsId)) || 'professional',
        EMAIL_AI_CUSTOM_INSTRUCTIONS: (await getSetting('EMAIL_AI_CUSTOM_INSTRUCTIONS', wsId)) || '',
        EMAIL_TRACK_OPENS: (await getSetting('EMAIL_TRACK_OPENS', wsId)) || '1',
        EMAIL_TRACK_CLICKS: (await getSetting('EMAIL_TRACK_CLICKS', wsId)) || '1',
        EMAIL_BUSINESS_HOURS_START: (await getSetting('EMAIL_BUSINESS_HOURS_START', wsId)) || '09:00',
        EMAIL_BUSINESS_HOURS_END: (await getSetting('EMAIL_BUSINESS_HOURS_END', wsId)) || '18:00',
        EMAIL_DEFAULT_TIMEZONE: (await getSetting('EMAIL_DEFAULT_TIMEZONE', wsId)) || 'UTC',
        EMAIL_DAILY_SEND_LIMIT: (await getSetting('EMAIL_DAILY_SEND_LIMIT', wsId)) || '500',
        EMAIL_AUTO_CREATE_CONTACTS: (await getSetting('EMAIL_AUTO_CREATE_CONTACTS', wsId)) || '1',
        EMAIL_INCLUDE_UNSUBSCRIBE_DEFAULT: (await getSetting('EMAIL_INCLUDE_UNSUBSCRIBE_DEFAULT', wsId)) || '1',
        EMAIL_ONBOARDING_DISMISSED: (await getSetting('EMAIL_ONBOARDING_DISMISSED', wsId)) || '0',
        EMAIL_ONBOARDING_TEST_SENT: (await getSetting('EMAIL_ONBOARDING_TEST_SENT', wsId)) || '0',
        MICROSOFT_CLIENT_ID: (await getSetting('MICROSOFT_CLIENT_ID', wsId)) || '',
        MICROSOFT_TENANT_ID: (await getSetting('MICROSOFT_TENANT_ID', wsId)) || 'common',
        hasMicrosoftSecret: Boolean((await getSetting('MICROSOFT_CLIENT_SECRET', wsId)) || process.env.MICROSOFT_CLIENT_SECRET),
        hasGoogleCredentials: gmailSummary.status === 'configured',
        hasGmailCredentials: gmailSummary.status === 'configured'
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/settings', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const allowed = [
      'EMAIL_AI_PROVIDER',
      'EMAIL_AI_MODEL',
      'EMAIL_AI_DEFAULT_TONE',
      'EMAIL_AI_CUSTOM_INSTRUCTIONS',
      'EMAIL_TRACK_OPENS',
      'EMAIL_TRACK_CLICKS',
      'EMAIL_BUSINESS_HOURS_START',
      'EMAIL_BUSINESS_HOURS_END',
      'EMAIL_DEFAULT_TIMEZONE',
      'EMAIL_DAILY_SEND_LIMIT',
      'EMAIL_AUTO_CREATE_CONTACTS',
      'EMAIL_INCLUDE_UNSUBSCRIBE_DEFAULT',
      'EMAIL_ONBOARDING_DISMISSED',
      'EMAIL_ONBOARDING_TEST_SENT',
      'MICROSOFT_CLIENT_ID',
      'MICROSOFT_CLIENT_SECRET',
      'MICROSOFT_TENANT_ID'
    ];
    for (const key of allowed) {
      if (req.body[key] !== undefined && (key !== 'MICROSOFT_CLIENT_SECRET' || String(req.body[key]).trim() !== '')) {
        await setSetting(key, req.body[key], wsId);
      }
    }
    await logEmailAudit(null, 'user', 'email_settings_updated', 'settings', null, 'Updated email preferences', 'success', wsId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
