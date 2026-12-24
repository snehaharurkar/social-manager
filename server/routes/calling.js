const express = require('express');
const { requireNumericParams } = require('../middleware/validateParams');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { query, queryOne, execute, DEFAULT_WORKSPACE_ID, getSetting, setSetting, logActivity } = require('../db');
const { maskSecret, isMaskedPlaceholder } = require('../services/cryptoVault');
const { verifyCallingWebhookRequest, persistWebhookOutboxEvent, computeBodyHash } = require('../middleware/webhookSecurity');
const { assertSafeTargetUrl } = require('../services/ssrfGuard');
const {
  formatPhoneNumber,
  isNumberSuppressed,
  addToDoNotContact,
  diagnoseVapi,
  dispatchVapiCall,
  syncCallDetails,
  endVapiCall
} = require('../services/vapi');
const providerManager = require('../services/calling/providerManager');
const {
  startCampaign,
  pauseCampaign,
  stopCampaign,
  retryLead,
  activeCampaigns
} = require('../services/campaignRunner');
const {
  inspectSpreadsheet,
  importLeadsToCampaign
} = require('../services/sheetImporter');
const { writeObjectsToXlsxBuffer } = require('../services/spreadsheet');
const {
  resolveSafeContainedPath,
  getWorkspaceScopedUploadDir,
  ALLOWED_SPREADSHEET_EXTENSIONS
} = require('../services/pathSecurity');

// Multer storage for workspace-scoped spreadsheet uploads (.xlsx, .xls, .csv)
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, getWorkspaceScopedUploadDir(req.user?.workspaceId, 'sheets'));
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const cleanBase = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
    const uniqueName = `sheet_${Date.now()}_${cleanBase}${ext}`;
    cb(null, uniqueName);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 25 * 1024 * 1024, files: 10 }, // 25 MB max per file, max 10 files
  fileFilter: (req, file, cb) => {
    const allowed = /\.(xlsx|xls|csv)$/i;
    if (allowed.test(file.originalname)) {
      cb(null, true);
    } else {
      cb(new Error('Please upload an Excel spreadsheet (.xlsx, .xls) or CSV file.'));
    }
  }
});

// ----------------------------------------------------
// 0. SUMMARY DASHBOARD STATS (Real DB values only)
// ----------------------------------------------------
router.get('/stats', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const statsRow = await queryOne(
      `SELECT
         COUNT(*)::int AS "totalLeads",
         COUNT(*) FILTER (WHERE do_not_contact = 0 AND call_status != 'dnc')::int AS "eligibleLeads",
         COUNT(*) FILTER (WHERE call_status = 'pending' AND do_not_contact = 0)::int AS "pendingCalls",
         COUNT(*) FILTER (WHERE call_status = 'calling')::int AS "inProgressCalls",
         COUNT(*) FILTER (WHERE call_status NOT IN ('pending', 'queued', 'calling'))::int AS "completedCalls",
         COUNT(*) FILTER (WHERE call_status = 'interested')::int AS "interestedLeads",
         COUNT(*) FILTER (WHERE call_status IN ('failed', 'dnc'))::int AS "failedCalls",
         COUNT(*) FILTER (WHERE follow_up_date IS NOT NULL AND follow_up_status = 'pending' AND do_not_contact = 0)::int AS "followUpsDue"
       FROM calling_leads
       WHERE workspace_id = $1`,
      [wsId]
    );
    const campRow = await queryOne('SELECT COUNT(*)::int AS count FROM calling_campaigns WHERE workspace_id = $1', [wsId]);
    const logsRow = await queryOne('SELECT COUNT(*)::int AS count FROM call_logs WHERE workspace_id = $1', [wsId]);

    res.json({
      success: true,
      stats: {
        totalLeads: statsRow?.totalLeads || 0,
        eligibleLeads: statsRow?.eligibleLeads || 0,
        pendingCalls: statsRow?.pendingCalls || 0,
        inProgressCalls: statsRow?.inProgressCalls || 0,
        completedCalls: statsRow?.completedCalls || 0,
        interestedLeads: statsRow?.interestedLeads || 0,
        failedCalls: statsRow?.failedCalls || 0,
        followUpsDue: statsRow?.followUpsDue || 0,
        totalCampaigns: campRow?.count || 0,
        totalCallLogs: logsRow?.count || 0
      }
    });
  } catch (err) {
    console.error('Error fetching calling stats:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// 1. VAPI TELEPHONY DIAGNOSTICS & SYSTEM HEALTH
// ----------------------------------------------------
router.get('/diagnostics', async (req, res) => {
  try {
    const diagnostics = await diagnoseVapi(req.user.workspaceId);
    res.json({ success: true, diagnostics });
  } catch (err) {
    console.error('Vapi diagnostics error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// 1. MULTI-PROVIDER AI CALLING (VAPI, RETELL, OMNIDIMENSION)
// ----------------------------------------------------
router.get('/providers', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const activeProvider = await providerManager.getActiveProviderId(wsId);
    const providers = await providerManager.listProviders(wsId);
    res.json({ success: true, activeProvider, providers });
  } catch (err) {
    console.error('Error listing providers:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/providers/active', async (req, res) => {
  try {
    const { providerId } = req.body;
    const result = await providerManager.setActiveProviderId(providerId, req.user.workspaceId);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/providers/:provider/test', async (req, res) => {
  try {
    const result = await providerManager.testProvider(req.params.provider);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/providers/:provider/assistants', async (req, res) => {
  try {
    const assistants = await providerManager.listAssistants(req.params.provider);
    res.json({ success: true, assistants });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/providers/:provider/phone-numbers', async (req, res) => {
  try {
    const phoneNumbers = await providerManager.listPhoneNumbers(req.params.provider);
    res.json({ success: true, phoneNumbers });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/providers/:provider/config', async (req, res) => {
  try {
    const result = await providerManager.saveProviderConfig(req.params.provider, req.body, req.user.workspaceId);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Auto-select or fix default assistant and phone number
router.post('/diagnostics/auto-configure', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const diag = await diagnoseVapi(wsId);
    if (!diag.apiKeyValid) {
      return res.status(400).json({ success: false, error: 'Cannot auto-configure: Vapi API Key is invalid.' });
    }

    if (diag.assistants.length > 0 && !(await getSetting('VAPI_ASSISTANT_ID', wsId))) {
      await setSetting('VAPI_ASSISTANT_ID', diag.assistants[0].id, wsId);
    }
    if (diag.phoneNumbers.length > 0 && !(await getSetting('VAPI_PHONE_NUMBER_ID', wsId))) {
      await setSetting('VAPI_PHONE_NUMBER_ID', diag.phoneNumbers[0].id, wsId);
    }
    await setSetting('CALLING_MODE', 'live', wsId);

    const updated = await diagnoseVapi(wsId);
    res.json({ success: true, message: 'Vapi assistant & phone number auto-configured successfully.', diagnostics: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// 2. INDIVIDUAL LEAD CALLING & MANAGEMENT
// ----------------------------------------------------
router.post('/leads/:id/call', async (req, res) => {
  try {
    const leadId = Number(req.params.id);
    const { provider, customOpeningMessage, assistantId, fromNumber } = req.body;

    const result = await providerManager.dispatchCall({
      leadId,
      providerId: provider,
      customOpeningMessage,
      assistantId,
      fromNumber,
      workspaceId: req.user.workspaceId
    });

    res.json({ success: true, call: result });
  } catch (err) {
    console.error(`Error calling lead #${req.params.id}:`, err.message);
    res.status(400).json({ success: false, error: err.message });
  }
});

// Retry a lead
router.post('/leads/:id/retry', async (req, res) => {
  try {
    const leadId = Number(req.params.id);
    const result = await retryLead(leadId, req.user.workspaceId);
    res.json({ success: true, call: result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Suppress a lead (Mark as Do Not Contact)
router.post('/leads/:id/dnc', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const leadId = Number(req.params.id);
    const lead = await queryOne('SELECT phone_number, name FROM calling_leads WHERE id = $1 AND workspace_id = $2', [leadId, wsId]);
    if (!lead) return res.status(404).json({ success: false, error: 'Lead not found' });

    await addToDoNotContact(lead.phone_number, req.body.reason || 'Manually marked Do Not Contact', 'crm_ui', wsId);
    res.json({ success: true, message: `${lead.name} (${lead.phone_number}) marked as Do Not Contact.` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Sync live call details from provider
router.get('/calls/:callId/sync', async (req, res) => {
  try {
    const details = await providerManager.syncCall(req.params.callId, req.query.provider, req.user.workspaceId);
    if (!details) return res.status(404).json({ success: false, error: 'Call not found' });
    res.json({ success: true, call: details });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Terminate live call
router.post('/calls/:callId/end', async (req, res) => {
  try {
    const success = await providerManager.endCall(req.params.callId, req.body.provider, req.user.workspaceId);
    res.json({ success, message: success ? 'Call terminated successfully' : 'Failed to terminate call' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Fetch all calling leads with search and filters
router.get('/leads', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { campaignId, status, search, limit = 500, offset = 0 } = req.query;
    const params = [wsId];
    let idx = 2;
    let sql = `
      SELECT
        l.*,
        c.title as campaign_title
      FROM calling_leads l
      LEFT JOIN calling_campaigns c ON l.campaign_id = c.id AND c.workspace_id = l.workspace_id
      WHERE l.workspace_id = $1
    `;

    if (campaignId && campaignId !== 'all') {
      sql += ` AND l.campaign_id = $${idx++}`;
      params.push(Number(campaignId));
    }

    if (status && status !== 'all') {
      sql += ` AND l.call_status = $${idx++}`;
      params.push(status);
    }

    if (search && search.trim()) {
      const term = `%${search.trim()}%`;
      sql += ` AND (l.name ILIKE $${idx} OR l.phone_number ILIKE $${idx} OR l.email ILIKE $${idx} OR l.notes ILIKE $${idx} OR l.interest ILIKE $${idx})`;
      idx++;
      params.push(term);
    }

    sql += ` ORDER BY l.id DESC LIMIT $${idx++} OFFSET $${idx++}`;
    params.push(Number(limit), Number(offset));

    const leads = await query(sql, params);
    res.json({ success: true, leads });
  } catch (err) {
    console.error('Error fetching leads:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Fetch single lead details with call history
router.get('/leads/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const lead = await queryOne(
      `SELECT l.*, c.title as campaign_title
       FROM calling_leads l
       LEFT JOIN calling_campaigns c ON l.campaign_id = c.id
       WHERE l.id = $1 AND l.workspace_id = $2`,
      [req.params.id, wsId]
    );

    if (!lead) return res.status(404).json({ success: false, error: 'Lead not found' });

    // Fetch full call history for this lead
    const callHistory = await query(
      `SELECT * FROM call_logs
       WHERE workspace_id = $1 AND (lead_id = $2 OR phone_number = $3)
       ORDER BY created_at DESC`,
      [wsId, lead.id, lead.phone_number]
    );

    res.json({ success: true, lead, callHistory });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Create single manual lead
router.post('/leads', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { name, phone_number, email, company, interest, notes, campaign_id, provider } = req.body;
    if (!phone_number) return res.status(400).json({ success: false, error: 'Phone number is required.' });

    const cleanPhone = formatPhoneNumber(phone_number);
    const isDnd = (await isNumberSuppressed(cleanPhone, wsId)) ? 1 : 0;
    const resolvedProvider = provider || (await providerManager.getActiveProviderId(wsId));

    const lead = await queryOne(
      `INSERT INTO calling_leads (
        workspace_id, campaign_id, name, phone_number, email, company, interest, notes,
        lead_source, call_status, do_not_contact, provider
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'manual', $9, $10, $11)
      RETURNING *`,
      [
        wsId,
        campaign_id ? Number(campaign_id) : null,
        name ? name.trim() : 'Unnamed Lead',
        cleanPhone,
        email ? email.trim() : null,
        company ? company.trim() : null,
        interest ? interest.trim() : 'General Inquiry',
        notes ? notes.trim() : null,
        isDnd ? 'dnc' : 'pending',
        isDnd,
        resolvedProvider
      ]
    );

    res.json({ success: true, lead });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Update lead
router.put('/leads/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { name, phone_number, email, company, interest, notes, call_status, follow_up_date, follow_up_notes } = req.body;

    const updated = await queryOne(
      `UPDATE calling_leads
       SET name = COALESCE($1, name),
           phone_number = COALESCE($2, phone_number),
           email = COALESCE($3, email),
           company = COALESCE($4, company),
           interest = COALESCE($5, interest),
           notes = COALESCE($6, notes),
           call_status = COALESCE($7, call_status),
           follow_up_date = COALESCE($8, follow_up_date),
           follow_up_notes = COALESCE($9, follow_up_notes),
           updated_at = NOW()
       WHERE id = $10 AND workspace_id = $11
       RETURNING *`,
      [
        name ? name.trim() : null,
        phone_number ? formatPhoneNumber(phone_number) : null,
        email ? email.trim() : null,
        company ? company.trim() : null,
        interest ? interest.trim() : null,
        notes ? notes.trim() : null,
        call_status || null,
        follow_up_date || null,
        follow_up_notes || null,
        req.params.id,
        wsId
      ]
    );

    if (!updated) return res.status(404).json({ success: false, error: 'Lead not found' });
    res.json({ success: true, lead: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Delete lead
router.delete('/leads/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const resDel = await execute('DELETE FROM calling_leads WHERE id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    if (resDel.rowCount === 0) return res.status(404).json({ success: false, error: 'Lead not found' });
    res.json({ success: true, message: 'Lead deleted successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// 3. EXCEL / CSV BULK LEAD IMPORT WORKFLOW
// ----------------------------------------------------
router.post('/upload-sheet', upload.single('sheet'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No file uploaded.' });
    }

    const inspection = await inspectSpreadsheet(req.file.path);
    res.json({
      success: true,
      filePath: req.file.filename,
      fileName: req.file.originalname,
      ...inspection
    });
  } catch (err) {
    console.error('Error uploading sheet:', err);
    if (req.file?.path && fs.existsSync(req.file.path)) {
      try { fs.unlinkSync(req.file.path); } catch {}
    }
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/upload-sheets', (req, res, next) => {
  upload.array('sheets', 10)(req, res, (err) => {
    if (err) {
      for (const f of req.files || []) {
        if (f?.path && fs.existsSync(f.path)) {
          try { fs.unlinkSync(f.path); } catch {}
        }
      }
      return res.status(400).json({ success: false, error: err.message || 'Invalid spreadsheet batch.' });
    }
    next();
  });
}, async (req, res) => {
  const uploaded = req.files || [];
  if (uploaded.length === 0) {
    return res.status(400).json({ success: false, error: 'At least one spreadsheet file is required.' });
  }

  const sheets = [];
  const errors = [];
  for (const f of uploaded) {
    try {
      const inspection = await inspectSpreadsheet(f.path);
      sheets.push({
        filePath: f.filename,
        fileName: f.originalname,
        size: Number(f.size || 0),
        ...inspection
      });
    } catch (err) {
      if (f.path && fs.existsSync(f.path)) {
        try { fs.unlinkSync(f.path); } catch {}
      }
      errors.push({ fileName: f.originalname, error: err.message || 'Failed to parse spreadsheet' });
    }
  }

  return res.status(sheets.length === 0 ? 400 : 200).json({
    success: sheets.length > 0,
    sheets,
    errors,
    summary: { total: uploaded.length, succeeded: sheets.length, failed: errors.length }
  });
});

// Re-apply custom mapping on an uploaded spreadsheet
router.post('/apply-mapping', async (req, res) => {
  try {
    const wsSheetsDir = getWorkspaceScopedUploadDir(req.user.workspaceId, 'sheets');
    const { filePath, mapping } = req.body;
    if (!filePath) {
      return res.status(400).json({ success: false, error: 'Spreadsheet file session has expired. Please re-upload.' });
    }

    const safePath = resolveSafeContainedPath(filePath, wsSheetsDir, {
      mustExist: true,
      allowedExtensions: ALLOWED_SPREADSHEET_EXTENSIONS
    });
    const inspection = await inspectSpreadsheet(safePath, mapping);
    res.json({ success: true, ...inspection });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Confirm import and create campaign queue
router.post('/import-confirmed', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { campaignTitle, fileName, leads, customScript, delaySeconds, assistantId, provider } = req.body;
    if (!leads || !Array.isArray(leads) || leads.length === 0) {
      return res.status(400).json({ success: false, error: 'No leads provided for import.' });
    }

    const resolvedProvider = provider || (await providerManager.getActiveProviderId(wsId));

    const imported = await importLeadsToCampaign({
      campaignTitle,
      fileName,
      leads,
      customScript,
      delaySeconds,
      assistantId,
      provider: resolvedProvider,
      workspaceId: wsId
    });

    res.json({ success: true, ...imported });
  } catch (err) {
    console.error('Error importing leads:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// 4. CAMPAIGN CONTROLS (START / PAUSE / RESUME / STOP)
// ----------------------------------------------------
router.get('/campaigns', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const campaigns = await query(
      `SELECT
        c.*,
        (SELECT COUNT(*)::int FROM calling_leads WHERE campaign_id = c.id AND workspace_id = $1) as total_lead_count,
        (SELECT COUNT(*)::int FROM calling_leads WHERE campaign_id = c.id AND workspace_id = $1 AND call_status = 'pending') as pending_count,
        (SELECT COUNT(*)::int FROM calling_leads WHERE campaign_id = c.id AND workspace_id = $1 AND call_status NOT IN ('pending', 'queued', 'calling')) as completed_count,
        (SELECT COUNT(*)::int FROM calling_leads WHERE campaign_id = c.id AND workspace_id = $1 AND call_status = 'interested') as interested_count,
        (SELECT COUNT(*)::int FROM calling_leads WHERE campaign_id = c.id AND workspace_id = $1 AND call_status IN ('failed', 'dnc')) as failed_count
      FROM calling_campaigns c
      WHERE c.workspace_id = $1
      ORDER BY c.id DESC`,
      [wsId]
    );

    res.json({ success: true, campaigns });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/campaigns/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const campaign = await queryOne('SELECT * FROM calling_campaigns WHERE id = $1 AND workspace_id = $2', [req.params.id, req.user.workspaceId]);
    if (!campaign) return res.status(404).json({ success: false, error: 'Campaign not found' });
    res.json({ success: true, campaign });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/campaigns/:id/start', async (req, res) => {
  try {
    const campaignId = Number(req.params.id);
    const result = await startCampaign(campaignId, req.user.workspaceId);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/campaigns/:id/pause', async (req, res) => {
  try {
    const campaignId = Number(req.params.id);
    const result = await pauseCampaign(campaignId, req.user.workspaceId);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/campaigns/:id/stop', async (req, res) => {
  try {
    const campaignId = Number(req.params.id);
    const result = await stopCampaign(campaignId, req.user.workspaceId);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/campaigns/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const campaignId = Number(req.params.id);
    await stopCampaign(campaignId, wsId);
    await execute('DELETE FROM calling_leads WHERE campaign_id = $1 AND workspace_id = $2', [campaignId, wsId]);
    await execute('DELETE FROM calling_campaigns WHERE id = $1 AND workspace_id = $2', [campaignId, wsId]);
    res.json({ success: true, message: 'Campaign and associated leads deleted' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Export campaign leads to Excel buffer
router.get('/campaigns/:id/export', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const campaignId = Number(req.params.id);
    const campaign = await queryOne('SELECT * FROM calling_campaigns WHERE id = $1 AND workspace_id = $2', [campaignId, wsId]);
    if (!campaign) return res.status(404).json({ success: false, error: 'Campaign not found' });
    const leads = await query('SELECT * FROM calling_leads WHERE campaign_id = $1 AND workspace_id = $2 ORDER BY id ASC', [campaignId, wsId]);

    const exportRows = leads.map((l, idx) => ({
      'No.': idx + 1,
      'Name': l.name,
      'Phone': l.phone_number,
      'Email': l.email || '',
      'Company': l.company || '',
      'Call Status': l.call_status,
      'Last Outcome': l.last_call_outcome || '',
      'Duration (sec)': l.call_duration || 0,
      'Follow-up Date': l.follow_up_date || '',
      'Follow-up Notes': l.follow_up_notes || '',
      'Notes': l.notes || ''
    }));

    const buffer = await writeObjectsToXlsxBuffer(
      exportRows,
      'Campaign Leads',
      ['No.', 'Name', 'Phone', 'Email', 'Company', 'Call Status', 'Last Outcome', 'Duration (sec)', 'Follow-up Date', 'Follow-up Notes', 'Notes']
    );

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="campaign_${campaignId}_leads.xlsx"`);
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// 5. CALL HISTORY & TRANSCRIPTS
// ----------------------------------------------------
router.get('/history', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { limit = 200, status, search, campaignId, provider } = req.query;
    const params = [wsId];
    let idx = 2;
    let sql = `
      SELECT
        l.*,
        c.title as campaign_title
      FROM call_logs l
      LEFT JOIN calling_campaigns c ON l.campaign_id = c.id
      WHERE l.workspace_id = $1
    `;

    if (status && status !== 'all') {
      sql += ` AND l.status = $${idx++}`;
      params.push(status);
    }

    if (provider && provider !== 'all') {
      sql += ` AND l.provider = $${idx++}`;
      params.push(provider);
    }

    if (campaignId && campaignId !== 'all') {
      sql += ` AND l.campaign_id = $${idx++}`;
      params.push(Number(campaignId));
    }

    if (search && search.trim()) {
      const term = `%${search.trim()}%`;
      sql += ` AND (l.lead_name ILIKE $${idx} OR l.phone_number ILIKE $${idx} OR l.outcome ILIKE $${idx} OR l.transcript ILIKE $${idx} OR l.ai_summary ILIKE $${idx})`;
      idx++;
      params.push(term);
    }

    sql += ` ORDER BY l.created_at DESC LIMIT $${idx++}`;
    params.push(Number(limit));

    const logs = await query(sql, params);
    res.json({ success: true, logs });
  } catch (err) {
    console.error('Error fetching call history:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// 6. FOLLOW-UP MANAGEMENT
// ----------------------------------------------------
router.get('/follow-ups', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const followUps = await query(
      `SELECT
        l.id as lead_id,
        l.name as lead_name,
        l.phone_number,
        l.email,
        l.follow_up_date,
        l.follow_up_notes,
        l.follow_up_status,
        l.call_status,
        l.last_call_outcome,
        l.last_called_at,
        c.id as campaign_id,
        c.title as campaign_title
      FROM calling_leads l
      LEFT JOIN calling_campaigns c ON l.campaign_id = c.id AND c.workspace_id = l.workspace_id
      WHERE l.workspace_id = $1
        AND l.follow_up_date IS NOT NULL
        AND l.do_not_contact = 0
      ORDER BY l.follow_up_date ASC`,
      [wsId]
    );

    res.json({ success: true, followUps });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/leads/:id/follow-up', requireNumericParams('id'), async (req, res) => {
  try {
    const { follow_up_date, notes } = req.body;
    await execute(
      `UPDATE calling_leads
       SET follow_up_date = $1,
           follow_up_notes = $2,
           follow_up_status = 'pending',
           updated_at = NOW()
       WHERE id = $3 AND workspace_id = $4`,
      [follow_up_date, notes || null, req.params.id, req.user.workspaceId]
    );

    res.json({ success: true, message: 'Follow-up saved' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/follow-ups/:leadId/complete', requireNumericParams('leadId'), async (req, res) => {
  try {
    await execute(
      `UPDATE calling_leads
       SET follow_up_status = 'completed',
           updated_at = NOW()
       WHERE id = $1 AND workspace_id = $2`,
      [req.params.leadId, req.user.workspaceId]
    );
    res.json({ success: true, message: 'Follow-up completed' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/follow-ups/:leadId/cancel', requireNumericParams('leadId'), async (req, res) => {
  try {
    await execute(
      `UPDATE calling_leads
       SET follow_up_status = 'cancelled',
           updated_at = NOW()
       WHERE id = $1 AND workspace_id = $2`,
      [req.params.leadId, req.user.workspaceId]
    );
    res.json({ success: true, message: 'Follow-up cancelled' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// 7. DO NOT CONTACT (DND / SUPPRESSION) LIST
// ----------------------------------------------------
router.get('/dnc', async (req, res) => {
  try {
    const list = await query('SELECT * FROM do_not_contact WHERE workspace_id = $1 ORDER BY created_at DESC', [req.user.workspaceId]);
    res.json({ success: true, list });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/dnc', async (req, res) => {
  try {
    const { phone_number, reason } = req.body;
    if (!phone_number) return res.status(400).json({ success: false, error: 'Phone number required' });

    await addToDoNotContact(phone_number, reason || 'Manually added to suppression list', 'manual', req.user.workspaceId);
    res.json({ success: true, message: 'Phone number added to Do Not Contact list' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/dnc/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const row = await queryOne('SELECT phone_number FROM do_not_contact WHERE id = $1 AND workspace_id = $2', [req.params.id, wsId]);
    if (row) {
      await execute('DELETE FROM do_not_contact WHERE id = $1 AND workspace_id = $2', [req.params.id, wsId]);
      await execute('UPDATE calling_leads SET do_not_contact = 0, updated_at = NOW() WHERE phone_number = $1 AND workspace_id = $2', [row.phone_number, wsId]);
    }
    res.json({ success: true, message: 'Number removed from Do Not Contact list' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// 8. CALLER KNOWLEDGE & TELEPHONY SETTINGS
// ----------------------------------------------------
router.get('/settings', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const [
      vapiKey, retellKey, omniKey, twilioToken
    ] = await Promise.all([
      getSetting('VAPI_API_KEY', wsId),
      getSetting('RETELL_API_KEY', wsId),
      getSetting('OMNIDIMENSION_API_KEY', wsId),
      getSetting('TWILIO_AUTH_TOKEN', wsId)
    ]);

    const settings = {
      ACTIVE_CALLING_PROVIDER: await providerManager.getActiveProviderId(wsId),
      CALLING_MODE: (await getSetting('CALLING_MODE', wsId)) || 'live',
      CALLING_PROVIDER: (await getSetting('CALLING_PROVIDER', wsId)) || 'vapi',
      VAPI_API_KEY: maskSecret(vapiKey),
      hasVapiApiKey: Boolean(vapiKey),
      VAPI_PHONE_NUMBER_ID: (await getSetting('VAPI_PHONE_NUMBER_ID', wsId)) || '',
      VAPI_ASSISTANT_ID: (await getSetting('VAPI_ASSISTANT_ID', wsId)) || '',
      RETELL_API_KEY: maskSecret(retellKey),
      hasRetellApiKey: Boolean(retellKey),
      RETELL_AGENT_ID: (await getSetting('RETELL_AGENT_ID', wsId)) || '',
      RETELL_PHONE_NUMBER: (await getSetting('RETELL_PHONE_NUMBER', wsId)) || '',
      OMNIDIMENSION_API_KEY: maskSecret(omniKey),
      hasOmniDimensionApiKey: Boolean(omniKey),
      OMNIDIMENSION_AGENT_ID: (await getSetting('OMNIDIMENSION_AGENT_ID', wsId)) || '',
      OMNIDIMENSION_PHONE_NUMBER: (await getSetting('OMNIDIMENSION_PHONE_NUMBER', wsId)) || '',
      OMNIDIMENSION_BASE_URL: (await getSetting('OMNIDIMENSION_BASE_URL', wsId)) || 'https://omnidim.io/api/v1',
      CALLING_AGENT_NAME: (await getSetting('CALLING_AGENT_NAME', wsId)) || 'Aria',
      CALLING_AGENT_VOICE: (await getSetting('CALLING_AGENT_VOICE', wsId)) || 'Elliot',
      CALLING_COMPANY_NAME: (await getSetting('CALLING_COMPANY_NAME', wsId)) || '',
      CALLING_BUSINESS_DESCRIPTION: (await getSetting('CALLING_BUSINESS_DESCRIPTION', wsId)) || '',
      CALLING_PRODUCT_DETAILS: (await getSetting('CALLING_PRODUCT_DETAILS', wsId)) || '',
      CALLING_PRICING: (await getSetting('CALLING_PRICING', wsId)) || '',
      CALLING_OFFERS: (await getSetting('CALLING_OFFERS', wsId)) || '',
      CALLING_ELIGIBILITY: (await getSetting('CALLING_ELIGIBILITY', wsId)) || '',
      CALLING_FAQS: (await getSetting('CALLING_FAQS', wsId)) || '',
      CALLING_SALES_OBJECTIVES: (await getSetting('CALLING_SALES_OBJECTIVES', wsId)) || '',
      CALLING_DEFAULT_SCRIPT: (await getSetting('CALLING_DEFAULT_SCRIPT', wsId)) || '',
      CALLING_QUALIFICATION_QUESTIONS: (await getSetting('CALLING_QUALIFICATION_QUESTIONS', wsId)) || '',
      CALLING_OBJECTION_HANDLING: (await getSetting('CALLING_OBJECTION_HANDLING', wsId)) || '',
      CALLING_HUMAN_HANDOFF_CONTACT: (await getSetting('CALLING_HUMAN_HANDOFF_CONTACT', wsId)) || '',
      CALLING_CLOSING_MESSAGE: (await getSetting('CALLING_CLOSING_MESSAGE', wsId)) || '',
      CALLING_DELAY_BETWEEN_CALLS: (await getSetting('CALLING_DELAY_BETWEEN_CALLS', wsId)) || '8',
      CALLING_MAX_ATTEMPTS: (await getSetting('CALLING_MAX_ATTEMPTS', wsId)) || '3',
      CALLING_WINDOW_START: (await getSetting('CALLING_WINDOW_START', wsId)) || '10:00',
      CALLING_WINDOW_END: (await getSetting('CALLING_WINDOW_END', wsId)) || '19:00',
      CALLING_TIMEZONE: (await getSetting('CALLING_TIMEZONE', wsId)) || 'Asia/Kolkata',
      CALLING_RECORDING_ENABLED: (await getSetting('CALLING_RECORDING_ENABLED', wsId)) || '1',
      TWILIO_ACCOUNT_SID: (await getSetting('TWILIO_ACCOUNT_SID', wsId)) || '',
      TWILIO_AUTH_TOKEN: maskSecret(twilioToken),
      hasTwilioAuthToken: Boolean(twilioToken),
      TWILIO_PHONE_NUMBER: (await getSetting('TWILIO_PHONE_NUMBER', wsId)) || ''
    };

    res.json({ success: true, settings });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/settings', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const newSettings = req.body || {};
    for (const [k, v] of Object.entries(newSettings)) {
      if (isMaskedPlaceholder(v) || k.startsWith('has')) continue;
      if (typeof v === 'string' || typeof v === 'number') {
        const strVal = String(v).trim();
        if ((k === 'OMNIDIMENSION_BASE_URL' || k === 'AI_BASE_URL') && strVal) {
          await assertSafeTargetUrl(strVal, { workspaceId: wsId });
        }
        await setSetting(k, strVal, wsId);
      }
    }

    await logActivity('calling', 'settings_updated', 'success', 'Updated AI Telecaller knowledge & voice configuration.', wsId);
    res.json({ success: true, message: 'Calling settings saved successfully' });
  } catch (err) {
    res.status(/ssrf blocked/i.test(err.message) ? 400 : 500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// 9. MULTI-PROVIDER WEBHOOK HANDLERS (VAPI, RETELL, OMNIDIMENSION)
// ----------------------------------------------------
const handleProviderWebhook = (providerId) => async (req, res) => {
  try {
    const cleanProvider = String(providerId || 'vapi').trim().toLowerCase();
    const callId = req.body?.message?.call?.id || req.body?.call?.call_id || req.body?.call_id || req.body?.id || null;

    let resolvedWsId = null;
    if (callId) {
      const matched = await queryOne('SELECT workspace_id FROM calling_leads WHERE external_call_id = $1 LIMIT 1', [String(callId)]);
      if (matched?.workspace_id) {
        resolvedWsId = matched.workspace_id;
      } else {
        const matchedLog = await queryOne('SELECT workspace_id FROM call_logs WHERE external_call_id = $1 LIMIT 1', [String(callId)]);
        if (matchedLog?.workspace_id) resolvedWsId = matchedLog.workspace_id;
      }
    }

    if (!resolvedWsId) {
      resolvedWsId = req.user?.workspaceId || String(req.query?.workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
    }

    const verification = await verifyCallingWebhookRequest(req, cleanProvider, resolvedWsId);
    if (!verification.valid) {
      return res.status(verification.status || 401).json({ success: false, error: verification.reason });
    }
    if (verification.isDuplicate) {
      return res.status(200).json({ received: true, duplicate: true });
    }

    const outbox = await persistWebhookOutboxEvent({
      workspaceId: resolvedWsId,
      provider: `calling_${cleanProvider}`,
      eventType: String(req.body?.message?.type || req.body?.event || req.body?.type || 'webhook'),
      eventKey: verification.replayKey || `calling_${cleanProvider}_${computeBodyHash(req.rawBody, req.body)}`,
      accountId: callId ? String(callId) : null,
      headers: req.headers,
      payload: req.body || {},
      enqueue: true
    });

    res.status(200).json({
      received: true,
      queued: outbox.persisted,
      duplicate: outbox.duplicate,
      outboxId: outbox.outboxId
    });
  } catch (err) {
    console.error(`[${providerId}] Webhook processing warning:`, err.message);
    res.status(200).json({ received: true, warning: err.message });
  }
};

router.post('/webhook/vapi', handleProviderWebhook('vapi'));
router.post('/webhook/retell', handleProviderWebhook('retell'));
router.post('/webhook/omnidimension', handleProviderWebhook('omnidimension'));
router.post('/webhook/:provider', async (req, res) => {
  return handleProviderWebhook(req.params.provider)(req, res);
});
router.post('/webhook', handleProviderWebhook('vapi'));

module.exports = router;
