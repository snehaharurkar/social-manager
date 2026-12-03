const fs = require('fs');
const path = require('path');
const { query, queryOne, execute, getSetting, logActivity } = require('../db');
const { withTransaction } = require('../config/postgres');
const { getCurrentWorkspaceId } = require('./requestContext');
const { readSpreadsheetMatrix, writeObjectsToXlsxBuffer } = require('./spreadsheet');

// Clean and normalize phone numbers into E.164 (strictly validate length)
function formatPhoneNumber(phone) {
  if (!phone) return '';
  const str = String(phone).trim();
  const digitsOnly = str.replace(/[^0-9]/g, '');
  if (digitsOnly.length < 7 || digitsOnly.length > 15) {
    return ''; // Invalid length
  }
  let formatted = str.replace(/[^0-9+]/g, '');
  if (!formatted.startsWith('+')) {
    if (digitsOnly.length === 10 && /^[6-9]/.test(digitsOnly)) {
      formatted = `+91${digitsOnly}`;
    } else {
      formatted = `+${digitsOnly}`;
    }
  }
  return formatted;
}

/**
 * Intelligent Header Detection: Scans the top 15 rows of a spreadsheet
 * to find the row that most strongly represents column headers.
 */
function detectHeaderRowIndex(rawMatrix) {
  if (!rawMatrix || rawMatrix.length === 0) return 0;

  const headerKeywords = [
    'name', 'full name', 'candidate', 'student', 'lead', 'customer', 'client', 'contact name',
    'phone', 'mobile', 'contact', 'cell', 'tel', 'whatsapp', 'phone number', 'mobile number', 'contact number',
    'email', 'mail', 'email id', 'email address',
    'interest', 'course', 'topic', 'program', 'subject', 'service', 'inquiry', 'query',
    'consent', 'permission', 'opt in', 'opt-in', 'agree', 'allow call',
    'notes', 'remarks', 'comment', 'status'
  ];

  let bestIndex = 0;
  let highestScore = -1;

  const maxScanRows = Math.min(rawMatrix.length, 15);
  for (let i = 0; i < maxScanRows; i++) {
    const row = rawMatrix[i];
    if (!Array.isArray(row) || row.length === 0) continue;

    let score = 0;
    const nonEmptyCells = row.filter(cell => cell !== null && cell !== undefined && String(cell).trim() !== '');
    if (nonEmptyCells.length === 0) continue;

    // Check cells against keywords
    for (const cell of nonEmptyCells) {
      const cellText = String(cell).toLowerCase().trim().replace(/[_\s-]+/g, ' ');
      for (const kw of headerKeywords) {
        if (cellText === kw || cellText.includes(kw)) {
          score += (cellText === kw ? 3 : 1);
        }
      }
    }

    // A row with multiple matches and diverse string cells is very likely the header
    if (score > highestScore) {
      highestScore = score;
      bestIndex = i;
    }
  }

  return bestIndex;
}

/**
 * Intelligent Sheet Inspector & Parser with User Column Mapping and Strict Validation
 */
async function inspectAndParseSheet(filePath, customMapping = null, customHeaderIndex = null) {
  const normalizedPath = path.isAbsolute(filePath) ? path.normalize(filePath) : path.join(process.cwd(), filePath);
  if (!fs.existsSync(normalizedPath)) {
    throw new Error(`File not found: ${normalizedPath}`);
  }

  const { sheetName, rawMatrix } = await readSpreadsheetMatrix(normalizedPath);

  if (!rawMatrix || rawMatrix.length === 0) {
    throw new Error('The uploaded Excel sheet contains no rows.');
  }

  // 1. Determine header row
  const headerIndex = typeof customHeaderIndex === 'number' && customHeaderIndex >= 0
    ? customHeaderIndex
    : detectHeaderRowIndex(rawMatrix);

  const headerRow = rawMatrix[headerIndex] || [];
  
  // Clean column names
  const detectedColumns = [];
  const colIndexMap = {}; // name -> colIndex

  headerRow.forEach((cell, idx) => {
    let colName = String(cell || '').trim();
    if (!colName) {
      colName = `Column_${idx + 1}`;
    }
    // Handle duplicates in header names
    if (detectedColumns.includes(colName)) {
      colName = `${colName}_${idx + 1}`;
    }
    detectedColumns.push(colName);
    colIndexMap[colName] = idx;
  });

  // 2. Determine suggested mapping if none provided
  const findBestCol = (candidates) => {
    for (const cand of candidates) {
      const match = detectedColumns.find(c => {
        const clean = c.toLowerCase().replace(/[_\s-]+/g, '');
        return clean === cand || clean.includes(cand);
      });
      if (match) return match;
    }
    return '';
  };

  const suggestedMapping = {
    nameCol: findBestCol(['name', 'fullname', 'student', 'candidate', 'lead', 'client', 'customer']),
    phoneCol: findBestCol(['phone', 'phonenumber', 'mobile', 'mobilenumber', 'contact', 'contactnumber', 'cell', 'whatsapp']),
    emailCol: findBestCol(['email', 'mail', 'emailaddress', 'emailid']),
    interestCol: findBestCol(['interest', 'course', 'service', 'subject', 'program', 'topic', 'inquiry', 'query']),
    notesCol: findBestCol(['notes', 'remark', 'remarks', 'comment', 'description', 'message']),
    consentCol: findBestCol(['consent', 'permission', 'optin', 'optin', 'agree', 'allowcall'])
  };

  const mappingToUse = customMapping ? { ...suggestedMapping, ...customMapping } : suggestedMapping;

  // 3. Extract sample rows (top 5 data rows after header)
  const sampleRows = [];
  const maxSampleRows = Math.min(rawMatrix.length, headerIndex + 6);
  for (let i = headerIndex + 1; i < maxSampleRows; i++) {
    const rawR = rawMatrix[i];
    if (Array.isArray(rawR) && rawR.some(c => String(c).trim() !== '')) {
      const rowObj = {};
      detectedColumns.forEach((col, idx) => {
        rowObj[col] = rawR[idx] !== undefined ? String(rawR[idx]).trim() : '';
      });
      sampleRows.push(rowObj);
    }
  }

  // 4. Parse all data rows with strict validation
  const validLeads = [];
  const phoneSeen = new Set();

  let missingPhoneCount = 0;
  let missingConsentCount = 0;
  let duplicateCount = 0;
  let skippedRowsCount = 0;
  let validCallableCount = 0;

  const dataRows = rawMatrix.slice(headerIndex + 1);

  dataRows.forEach((rawR, rowIdx) => {
    if (!Array.isArray(rawR) || !rawR.some(c => String(c || '').trim() !== '')) {
      skippedRowsCount++;
      return;
    }

    const getVal = (colName) => {
      if (!colName) return '';
      const colIdx = colIndexMap[colName];
      return colIdx !== undefined && rawR[colIdx] !== undefined ? String(rawR[colIdx]).trim() : '';
    };

    const rawName = getVal(mappingToUse.nameCol);
    const rawPhone = getVal(mappingToUse.phoneCol);
    const rawEmail = getVal(mappingToUse.emailCol);
    const rawInterest = getVal(mappingToUse.interestCol);
    const rawNotes = getVal(mappingToUse.notesCol);
    const rawConsent = getVal(mappingToUse.consentCol);

    // If every single mapped column is blank, skip this row
    if (!rawName && !rawPhone && !rawEmail && !rawInterest) {
      skippedRowsCount++;
      return;
    }

    const cleanPhone = formatPhoneNumber(rawPhone);
    let isCallable = true;
    let exclusionReason = null;

    // Check Phone Validity (NO fake phone numbers allowed)
    if (!cleanPhone) {
      isCallable = false;
      exclusionReason = 'Missing or invalid phone number';
      missingPhoneCount++;
    }

    // Check Consent (if consent column is mapped)
    if (isCallable && mappingToUse.consentCol) {
      const consentLower = rawConsent.toLowerCase().trim();
      if (['no', 'false', '0', 'denied', 'opt-out', 'optout', 'refused', 'n'].includes(consentLower)) {
        isCallable = false;
        exclusionReason = 'Explicit opt-out / consent refused';
        missingConsentCount++;
      } else if (!rawConsent) {
        // Missing explicit consent value
        isCallable = false;
        exclusionReason = 'Consent value missing';
        missingConsentCount++;
      }
    }

    // Check Duplicate Phone Numbers
    if (isCallable) {
      if (phoneSeen.has(cleanPhone)) {
        isCallable = false;
        exclusionReason = 'Duplicate phone number in sheet';
        duplicateCount++;
      } else {
        phoneSeen.add(cleanPhone);
      }
    }

    if (isCallable) {
      validCallableCount++;
    }

    validLeads.push({
      rowIndex: headerIndex + 1 + rowIdx + 1, // 1-based Excel row number
      name: rawName || 'Unnamed Contact',
      phone_number: cleanPhone || (rawPhone ? `Invalid: ${rawPhone}` : 'Missing'),
      email: rawEmail || '',
      interest: rawInterest || 'General Inquiry',
      notes: rawNotes || '',
      consent: rawConsent || 'Yes',
      is_callable: isCallable,
      exclusion_reason: exclusionReason
    });
  });

  return {
    sheetName,
    totalRows: dataRows.length,
    validCallableLeads: validCallableCount,
    excludedLeadsCount: validLeads.length - validCallableCount,
    missingPhoneCount,
    missingConsentCount,
    duplicateCount,
    skippedRowsCount,
    detectedColumns,
    headerRowIndex: headerIndex,
    suggestedMapping,
    currentMapping: mappingToUse,
    sampleRows,
    validLeads
  };
}

// Backwards-compatible alias
function parseExcelFile(filePath) {
  return inspectAndParseSheet(filePath);
}

// Create a Campaign from parsed leads
async function createCampaign(title, fileName, leads, customScript, delaySeconds = 8, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const defaultScript = customScript || (await getSetting('CALLING_DEFAULT_SCRIPT', wsId));

  let callableCount = 0;
  let excludedCount = 0;

  const campaignId = await withTransaction(async (tx) => {
    const campRow = await tx.queryOne(
      `INSERT INTO calling_campaigns (workspace_id, title, file_name, total_leads, completed_calls, status, call_script, delay_seconds)
       VALUES ($1, $2, $3, $4, 0, 'idle', $5, $6)
       RETURNING id`,
      [
        wsId,
        title || `Calling Campaign - ${new Date().toLocaleDateString()}`,
        fileName || 'leads.xlsx',
        leads.length,
        defaultScript,
        Number(delaySeconds) || 8
      ]
    );
    const id = Number(campRow.id);

    for (const lead of leads) {
      const isCallable = lead.is_callable !== false && lead.phone_number && !lead.phone_number.startsWith('Invalid') && lead.phone_number !== 'Missing';
      const initialStatus = isCallable ? 'pending' : 'excluded';
      if (isCallable) callableCount++; else excludedCount++;

      const notesToSave = !isCallable && lead.exclusion_reason
        ? `[EXCLUDED: ${lead.exclusion_reason}] ${lead.notes || ''}`.trim()
        : (lead.notes || null);

      await tx.execute(
        `INSERT INTO calling_leads (
          workspace_id, campaign_id, name, phone_number, email, interest, notes, call_status, follow_up_date
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          wsId,
          id,
          lead.name || 'Unnamed Contact',
          lead.phone_number,
          lead.email || null,
          lead.interest || null,
          notesToSave,
          initialStatus,
          lead.follow_up_date || null
        ]
      );
    }
    return id;
  });

  await logActivity('calling', 'campaign_created', 'success', `Created campaign "${title}" with ${leads.length} leads (${callableCount} callable, ${excludedCount} excluded)`, wsId);
  return { campaignId, totalLeads: leads.length, callableLeads: callableCount, excludedLeads: excludedCount };
}

// ----------------------------------------------------
// 1. LIVE VAPI.AI VOICE AGENT INTEGRATION
// ----------------------------------------------------
async function callVapiVoiceAgent(lead, campaign, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId || lead?.workspace_id || campaign?.workspace_id);
  const apiKey = await getSetting('VAPI_API_KEY', wsId);
  const phoneNumberId = await getSetting('VAPI_PHONE_NUMBER_ID', wsId);
  const assistantId = await getSetting('VAPI_ASSISTANT_ID', wsId);
  const callerName = (await getSetting('CALLING_AGENT_NAME', wsId)) || 'Aria (Sneharmony)';
  const scriptTemplate = campaign?.call_script || (await getSetting('CALLING_DEFAULT_SCRIPT', wsId)) || 'Hello {name}!';
  const greeting = scriptTemplate.replace(/\{name\}/gi, lead.name);
  const systemPrompt = (await getSetting('CALLING_SYSTEM_PROMPT', wsId)) || 'You are Aria, an AI phone assistant for Sneha Harmony.';

  if (!apiKey) {
    throw new Error('Vapi API Key is missing. Please add it in Agent Settings.');
  }

  const e164Phone = formatPhoneNumber(lead.phone_number);

  const payload = {
    phoneNumberId: phoneNumberId || undefined,
    customer: {
      number: e164Phone,
      name: lead.name
    }
  };

  if (assistantId && assistantId.trim()) {
    payload.assistantId = assistantId.trim();
  } else {
    payload.assistant = {
      name: callerName,
      firstMessage: greeting,
      model: {
        provider: 'openai',
        model: 'gpt-4o-mini',
        messages: [
          {
            role: 'system',
            content: `${systemPrompt}\n\nCustomer Name: ${lead.name}\nCustomer Interest: ${lead.interest || 'Guitar Lessons'}`
          }
        ]
      },
      voice: {
        provider: '11labs',
        voiceId: 'sarah'
      }
    };
  }

  const response = await fetch('https://api.vapi.ai/call/phone', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });

  const resJson = await response.json();
  if (!response.ok) {
    throw new Error(resJson.message || resJson.error || 'Vapi call dispatch failed');
  }

  const callId = resJson.id;

  // Mark in-call with external call ID
  await execute(
    `UPDATE calling_leads
     SET call_status = 'calling',
         external_call_id = $1,
         call_attempts = call_attempts + 1,
         last_called_at = NOW(),
         updated_at = NOW()
     WHERE id = $2 AND workspace_id = $3`,
    [callId, lead.id, wsId]
  );

  // Log in call_logs
  await execute(
    `INSERT INTO call_logs (id, workspace_id, lead_id, phone_number, lead_name, direction, status, transcript, outcome, external_call_id, provider)
     VALUES ($1, $2, $3, $4, $5, 'outbound', 'calling', $6, 'Real-time Voice AI call placed via Vapi.ai', $7, 'vapi')`,
    [`call_${Date.now()}`, wsId, lead.id, lead.phone_number, lead.name, `[Vapi Outbound AI]: Dialing ${e164Phone}...`, callId]
  );

  await logActivity('calling', 'live_call_dispatched', 'success', `Vapi live call dispatched to ${lead.name} (${e164Phone}) [Call ID: ${callId}]`, wsId);

  return {
    isLive: true,
    provider: 'vapi',
    callId,
    name: lead.name,
    phoneNumber: e164Phone,
    status: 'calling',
    transcript: `[Live Call Dispatched via Vapi.ai]\nAI Agent: ${callerName}\nDialing Number: ${e164Phone}\nStatus: Ringing...`,
    outcome: 'Real-time Voice AI call dispatched to phone. Conversation in progress.'
  };
}

// ----------------------------------------------------
// 2. LIVE TWILIO VOICE INTEGRATION
// ----------------------------------------------------
async function callTwilioVoice(lead, campaign, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId || lead?.workspace_id || campaign?.workspace_id);
  const accountSid = await getSetting('TWILIO_ACCOUNT_SID', wsId);
  const authToken = await getSetting('TWILIO_AUTH_TOKEN', wsId);
  const fromNumber = await getSetting('TWILIO_PHONE_NUMBER', wsId);
  const scriptTemplate = campaign?.call_script || (await getSetting('CALLING_DEFAULT_SCRIPT', wsId)) || 'Hello {name}!';
  const greeting = scriptTemplate.replace(/\{name\}/gi, lead.name);

  if (!accountSid || !authToken || !fromNumber) {
    throw new Error('Twilio Account SID, Auth Token, or From Number missing. Please check Agent Settings.');
  }

  const toPhone = formatPhoneNumber(lead.phone_number);
  const twiml = `<Response><Say voice="Polly.Aditi">${greeting}</Say><Pause length="1"/><Say voice="Polly.Aditi">Sneha Harmony will send you lesson details on WhatsApp. Have a great day!</Say></Response>`;

  const formData = new URLSearchParams();
  formData.append('To', toPhone);
  formData.append('From', fromNumber);
  formData.append('Twiml', twiml);

  const authHeader = 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64');
  const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Calls.json`, {
    method: 'POST',
    headers: {
      'Authorization': authHeader,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: formData.toString()
  });

  const resJson = await response.json();
  if (!response.ok) {
    throw new Error(resJson.message || 'Twilio call placement failed');
  }

  const callSid = resJson.sid;

  await execute(
    `UPDATE calling_leads
     SET call_status = 'calling',
         external_call_id = $1,
         call_attempts = call_attempts + 1,
         last_called_at = NOW(),
         updated_at = NOW()
     WHERE id = $2 AND workspace_id = $3`,
    [callSid, lead.id, wsId]
  );

  await execute(
    `INSERT INTO call_logs (id, workspace_id, lead_id, phone_number, lead_name, direction, status, transcript, outcome, external_call_id, provider)
     VALUES ($1, $2, $3, $4, $5, 'outbound', 'calling', $6, 'Real-time Twilio voice call placed', $7, 'twilio')`,
    [`call_${Date.now()}`, wsId, lead.id, lead.phone_number, lead.name, `[Twilio Outbound]: Dialing ${toPhone}...`, callSid]
  );

  await logActivity('calling', 'live_call_dispatched', 'success', `Twilio live call dispatched to ${lead.name} (${toPhone}) [SID: ${callSid}]`, wsId);

  return {
    isLive: true,
    provider: 'twilio',
    callId: callSid,
    name: lead.name,
    phoneNumber: toPhone,
    status: 'calling',
    transcript: `[Live Call Dispatched via Twilio]\nCalling Number: ${toPhone}\nCall SID: ${callSid}\nStatus: ${resJson.status}`,
    outcome: 'Twilio call initiated.'
  };
}

// ----------------------------------------------------
// 3. SIMULATED TEST CALL ENGINE (Fallback / Free Demo)
// ----------------------------------------------------
async function simulateCallToLead(leadId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const lead = await queryOne('SELECT * FROM calling_leads WHERE id = $1 AND workspace_id = $2', [leadId, wsId]);
  if (!lead) {
    throw new Error(`Lead #${leadId} not found`);
  }

  const campaign = lead.campaign_id ? await queryOne('SELECT * FROM calling_campaigns WHERE id = $1 AND workspace_id = $2', [lead.campaign_id, wsId]) : null;
  const scriptTemplate = campaign?.call_script || (await getSetting('CALLING_DEFAULT_SCRIPT', wsId)) || 'Hello {name}!';
  const greeting = scriptTemplate.replace(/\{name\}/gi, lead.name);

  // Mark in-call
  await execute("UPDATE calling_leads SET call_status = 'calling', call_attempts = call_attempts + 1, last_called_at = NOW() WHERE id = $1 AND workspace_id = $2", [leadId, wsId]);

  const callDuration = Math.floor(Math.random() * 70) + 25;

  const scenarios = [
    {
      status: 'interested',
      outcome: 'Interested in beginner acoustic lessons. Wants course outline sent on WhatsApp.',
      followUpHours: 48,
      followUpNotes: 'Send WhatsApp brochure and price package. Call back Friday 4 PM.',
      transcript: `[Agent]: "${greeting}"
[${lead.name}]: "Hi Aria! Yes, I was actually looking at Sneha's guitar covers on YouTube! Do you teach complete beginners?"
[Agent]: "Absolutely! Sneha teaches step-by-step acoustic guitar from scratch, holding chords, strumming rhythms, and playing your favorite songs. We have 1-on-1 online sessions available."
[${lead.name}]: "That sounds perfect! Can you send me the schedule and fees so I can pick a slot?"
[Agent]: "I'd love to! I'll send the details over WhatsApp right after this call, and our team will follow up to help you book your first trial session."
[${lead.name}]: "Awesome, thank you so much!"`
    },
    {
      status: 'needs_follow_up',
      outcome: 'Lead requested a callback tomorrow afternoon.',
      followUpHours: 24,
      followUpNotes: 'Call back tomorrow between 3:00 PM - 5:00 PM.',
      transcript: `[Agent]: "${greeting}"
[${lead.name}]: "Hello! Yes, I am interested, but I'm driving right now. Can you call me back tomorrow afternoon?"
[Agent]: "Of course, ${lead.name}! I completely understand. I will schedule a follow-up call for tomorrow afternoon around 3:30 PM. Drive safe!"
[${lead.name}]: "Thanks a lot, speak to you then."`
    },
    {
      status: 'interested',
      outcome: 'Collaborator inquiry: Wants to collaborate on an acoustic YouTube / Reel video.',
      followUpHours: 72,
      followUpNotes: 'Discuss creator collab track and dates. Send email to support@sneharmony.com.',
      transcript: `[Agent]: "${greeting}"
[${lead.name}]: "Hey! Yes, I'm a music producer and creator, loved Sneha's acoustic tone. Wanted to see if she does collaborations?"
[Agent]: "Yes! Sneha actively collaborates with artists, vocalists, and creators. Could you share a quick link to your channel or portfolio?"
[${lead.name}]: "Sure, I'll send it over WhatsApp or email."
[Agent]: "Perfect! Sneha's manager contact is also noted, and we will follow up with you on collaboration dates."`
    },
    {
      status: 'completed',
      outcome: 'Information provided. Lead will review channel and sign up online.',
      followUpHours: null,
      followUpNotes: 'Information provided, no urgent callback needed.',
      transcript: `[Agent]: "${greeting}"
[${lead.name}]: "Hi Aria! I was just curious about lesson timings."
[Agent]: "Our sessions run Monday through Saturday between 10 AM and 7 PM IST, with flexible evening slots."
[${lead.name}]: "Got it, that fits my routine. I'll check the channel and book a slot online."
[Agent]: "Wonderful! Have a great day and happy strumming!"`
    },
    {
      status: 'busy',
      outcome: 'Call rang out / Voicemail reached.',
      followUpHours: 6,
      followUpNotes: 'No answer. Retry call later today.',
      transcript: `[Call Dialing]: +${lead.phone_number}...
[System]: Ringing (4 rings)...
[Voicemail]: "Please leave your message after the tone."
[Agent]: "Hi ${lead.name}, this is Aria from Sneharmony calling regarding your music inquiry. We will try reaching you again later today, or feel free to message us on WhatsApp!"`
    }
  ];

  const scenario = scenarios[leadId % scenarios.length];

  let followUpDate = null;
  if (scenario.followUpHours) {
    const d = new Date();
    d.setHours(d.getHours() + scenario.followUpHours);
    followUpDate = d.toISOString();
  }

  // Update lead in DB
  await execute(
    `UPDATE calling_leads
     SET call_status = $1,
         call_duration = $2,
         call_transcript = $3,
         follow_up_date = COALESCE($4, follow_up_date),
         follow_up_notes = COALESCE($5, follow_up_notes),
         follow_up_status = CASE WHEN $4 IS NOT NULL THEN 'pending' ELSE follow_up_status END,
         updated_at = NOW()
     WHERE id = $6 AND workspace_id = $7`,
    [
      scenario.status,
      callDuration,
      scenario.transcript,
      followUpDate,
      scenario.followUpNotes,
      leadId,
      wsId
    ]
  );

  // Update campaign completed_calls count
  if (lead.campaign_id) {
    await execute(
      `UPDATE calling_campaigns
       SET completed_calls = (SELECT COUNT(*)::int FROM calling_leads WHERE campaign_id = $1 AND call_status != 'pending'),
           updated_at = NOW()
       WHERE id = $1 AND workspace_id = $2`,
      [lead.campaign_id, wsId]
    );
  }

  // Log to call_logs
  const logId = `call_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  await execute(
    `INSERT INTO call_logs (id, workspace_id, lead_id, phone_number, lead_name, direction, duration, status, transcript, outcome, provider)
     VALUES ($1, $2, $3, $4, $5, 'outbound', $6, $7, $8, $9, 'simulation')`,
    [
      logId,
      wsId,
      lead.id,
      lead.phone_number,
      lead.name,
      callDuration,
      scenario.status,
      scenario.transcript,
      scenario.outcome
    ]
  );

  await logActivity('calling', 'call_completed', 'success', `Called ${lead.name} (${lead.phone_number}): ${scenario.status} [${callDuration}s]`, wsId);

  return {
    isLive: false,
    leadId,
    name: lead.name,
    phoneNumber: lead.phone_number,
    status: scenario.status,
    duration: callDuration,
    transcript: scenario.transcript,
    outcome: scenario.outcome,
    followUpDate,
    followUpNotes: scenario.followUpNotes
  };
}

// ----------------------------------------------------
// 4. MAIN DISPATCHER: LIVE OR SIMULATION
// ----------------------------------------------------
async function dispatchCallToLead(leadId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const lead = await queryOne('SELECT * FROM calling_leads WHERE id = $1 AND workspace_id = $2', [leadId, wsId]);
  if (!lead) {
    throw new Error(`Lead #${leadId} not found`);
  }

  const campaign = lead.campaign_id ? await queryOne('SELECT * FROM calling_campaigns WHERE id = $1 AND workspace_id = $2', [lead.campaign_id, wsId]) : null;
  const callingMode = (await getSetting('CALLING_MODE', wsId)) || 'simulation';
  const provider = (await getSetting('CALLING_PROVIDER', wsId)) || 'vapi';

  if (callingMode === 'live') {
    if (provider === 'vapi' && (await getSetting('VAPI_API_KEY', wsId))) {
      return await callVapiVoiceAgent(lead, campaign, wsId);
    } else if (provider === 'twilio' && (await getSetting('TWILIO_ACCOUNT_SID', wsId))) {
      return await callTwilioVoice(lead, campaign, wsId);
    } else {
      console.warn('Live mode enabled but API credentials are empty. Running simulation.');
      return await simulateCallToLead(leadId, wsId);
    }
  }

  return await simulateCallToLead(leadId, wsId);
}

// Schedule or update Follow-Up for a lead
async function scheduleLeadFollowUp(leadId, followUpDate, notes, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const existing = await queryOne('SELECT * FROM calling_leads WHERE id = $1 AND workspace_id = $2', [leadId, wsId]);
  if (!existing) {
    throw new Error(`Lead #${leadId} not found`);
  }

  await execute(
    `UPDATE calling_leads
     SET follow_up_date = $1,
         follow_up_notes = $2,
         call_status = 'needs_follow_up',
         follow_up_status = 'pending',
         updated_at = NOW()
     WHERE id = $3 AND workspace_id = $4`,
    [followUpDate, notes, leadId, wsId]
  );

  const lead = await queryOne('SELECT * FROM calling_leads WHERE id = $1 AND workspace_id = $2', [leadId, wsId]);
  await logActivity('calling', 'followup_scheduled', 'success', `Scheduled follow-up for ${lead?.name} on ${followUpDate}`, wsId);
  return lead;
}

// Generate Exportable Excel File buffer with updated statuses & follow-ups
async function exportCampaignToExcelBuffer(campaignId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const campaign = await queryOne('SELECT * FROM calling_campaigns WHERE id = $1 AND workspace_id = $2', [campaignId, wsId]);
  const leads = await query('SELECT * FROM calling_leads WHERE campaign_id = $1 AND workspace_id = $2 ORDER BY id ASC', [campaignId, wsId]);

  const exportRows = leads.map((l, idx) => ({
    'No.': idx + 1,
    'Lead Name': l.name,
    'Phone Number': l.phone_number,
    'Email': l.email || '',
    'Interest': l.interest || '',
    'Call Status': (l.call_status || 'pending').toUpperCase(),
    'Call Duration (sec)': l.call_duration || 0,
    'Call Attempts': l.call_attempts || 0,
    'Last Called At': l.last_called_at || '',
    'Follow-Up Date': l.follow_up_date || '',
    'Follow-Up Notes': l.follow_up_notes || '',
    'Follow-Up Status': (l.follow_up_status || '').toUpperCase(),
    'Lead Notes': l.notes || '',
    'Call Transcript Summary': (l.call_transcript || '').slice(0, 300)
  }));

  return await writeObjectsToXlsxBuffer(
    exportRows,
    'Call_Results_&_FollowUps',
    ['No.', 'Lead Name', 'Phone Number', 'Email', 'Interest', 'Call Status', 'Call Duration (sec)', 'Call Attempts', 'Last Called At', 'Follow-Up Date', 'Follow-Up Notes', 'Follow-Up Status', 'Lead Notes', 'Call Transcript Summary']
  );
}

module.exports = {
  formatPhoneNumber,
  parseExcelFile,
  inspectAndParseSheet,
  createCampaign,
  dispatchCallToLead,
  simulateCallToLead,
  callVapiVoiceAgent,
  callTwilioVoice,
  scheduleLeadFollowUp,
  exportCampaignToExcelBuffer
};
