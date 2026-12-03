const { queryOne, execute, getSetting, logActivity } = require('../db');
const { getCurrentWorkspaceId } = require('./requestContext');
const { QUEUES, enqueueJob } = require('../jobs/boss');

const VAPI_BASE_URL = 'https://api.vapi.ai';

/**
 * Format any input phone string into clean E.164 format.
 * Defaults to India (+91) for 10-digit mobile numbers starting with 6, 7, 8, or 9.
 */
function formatPhoneNumber(phone) {
  if (!phone) return '';
  const raw = String(phone).trim();
  // Strip non-digit characters except leading plus
  let cleaned = raw.replace(/[^\d+]/g, '');

  if (cleaned.startsWith('+')) {
    return cleaned;
  }

  // If 10 digits starting with Indian mobile prefixes (6, 7, 8, 9)
  if (/^[6-9]\d{9}$/.test(cleaned)) {
    return `+91${cleaned}`;
  }

  // If 11 digits starting with 0 followed by 10-digit mobile
  if (/^0[6-9]\d{9}$/.test(cleaned)) {
    return `+91${cleaned.slice(1)}`;
  }

  // If 12 digits starting with 91
  if (/^91[6-9]\d{9}$/.test(cleaned)) {
    return `+${cleaned}`;
  }

  // If 10 digits US/Canada
  if (/^[2-9]\d{9}$/.test(cleaned)) {
    return `+1${cleaned}`;
  }

  // If 11 digits starting with 1
  if (/^1[2-9]\d{9}$/.test(cleaned)) {
    return `+${cleaned}`;
  }

  return cleaned.startsWith('+') ? cleaned : `+${cleaned}`;
}

/**
 * Check if a phone number is on the Do Not Contact list
 */
async function isNumberSuppressed(phoneNumber, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const formatted = formatPhoneNumber(phoneNumber);
  const row = await queryOne('SELECT id, reason FROM do_not_contact WHERE workspace_id = $1 AND phone_number = $2', [wsId, formatted]);
  return row || null;
}

/**
 * Add a phone number to the Do Not Contact list
 */
async function addToDoNotContact(phoneNumber, reason = 'Customer requested opt-out during call', source = 'call_optout', workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const formatted = formatPhoneNumber(phoneNumber);
  try {
    await execute(
      `INSERT INTO do_not_contact (workspace_id, phone_number, reason, source)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (workspace_id, phone_number) DO UPDATE SET reason = EXCLUDED.reason, source = EXCLUDED.source`,
      [wsId, formatted, reason, source]
    );

    // Also mark in calling_leads
    await execute(
      `UPDATE calling_leads
       SET do_not_contact = 1, call_status = 'dnc', updated_at = NOW()
       WHERE workspace_id = $1 AND (phone_number = $2 OR phone_number LIKE $3)`,
      [wsId, formatted, `%${formatted.slice(-10)}`]
    );

    await logActivity('calling', 'dnc_added', 'success', `Added ${formatted} to Do Not Contact list (${reason})`, wsId);
  } catch (err) {
    console.error('Failed to add to DNC:', err.message);
  }
}

/**
 * Build dynamic assistant prompt & variables combining all user business settings
 */
async function buildAssistantOverrides(lead, campaign, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId || lead?.workspace_id || campaign?.workspace_id);
  const companyName = (await getSetting('CALLING_COMPANY_NAME', wsId)) || 'Sneharmony Music Academy';
  const callerName = (await getSetting('CALLING_AGENT_NAME', wsId)) || 'Aria';
  const businessDesc = (await getSetting('CALLING_BUSINESS_DESCRIPTION', wsId)) || '';
  const productDetails = (await getSetting('CALLING_PRODUCT_DETAILS', wsId)) || '';
  const pricing = (await getSetting('CALLING_PRICING', wsId)) || '';
  const offers = (await getSetting('CALLING_OFFERS', wsId)) || '';
  const eligibility = (await getSetting('CALLING_ELIGIBILITY', wsId)) || '';
  const faqs = (await getSetting('CALLING_FAQS', wsId)) || '';
  const salesObjectives = (await getSetting('CALLING_SALES_OBJECTIVES', wsId)) || '';
  const qualQuestions = (await getSetting('CALLING_QUALIFICATION_QUESTIONS', wsId)) || '';
  const objections = (await getSetting('CALLING_OBJECTION_HANDLING', wsId)) || '';
  const handoff = (await getSetting('CALLING_HUMAN_HANDOFF_CONTACT', wsId)) || '';
  const closingMsg = (await getSetting('CALLING_CLOSING_MESSAGE', wsId)) || '';

  const rawScript = campaign?.call_script || (await getSetting('CALLING_DEFAULT_SCRIPT', wsId)) || `Hello {name}! This is Aria calling on behalf of ${companyName}.`;
  
  const greeting = rawScript
    .replace(/\{name\}/gi, lead.name || 'there')
    .replace(/\{company_name\}/gi, companyName)
    .replace(/\{agent_name\}/gi, callerName)
    .replace(/\{interest\}/gi, lead.interest || 'our programs');

  const closing = closingMsg
    .replace(/\{name\}/gi, lead.name || 'there')
    .replace(/\{company_name\}/gi, companyName);

  const dynamicSystemPrompt = `You are ${callerName}, an empathetic, friendly, and honest outbound AI telecaller calling on behalf of ${companyName}.

ABOUT THE BUSINESS:
${businessDesc}

PRODUCTS / SERVICES / COURSES:
${productDetails}

OFFICIAL PRICING:
${pricing}

ACTIVE OFFERS & PROMOTIONS:
${offers}

TARGET AUDIENCE & ELIGIBILITY:
${eligibility}

FREQUENTLY ASKED QUESTIONS:
${faqs}

PRIMARY SALES & CONVERSATION OBJECTIVES:
${salesObjectives}

QUALIFICATION QUESTIONS TO ASK:
${qualQuestions}

OBJECTION HANDLING PROTOCOLS:
${objections}

HUMAN ADVISOR CONTACT & ESCALATION:
${handoff}

CLOSING MESSAGE:
${closing}

IMPORTANT CONVERSATION RULES:
1. Honestly introduce yourself as an AI assistant calling on behalf of ${companyName}.
2. Confirm if the customer has a quick 2 minutes to speak. If they are busy, in a meeting, driving, or ask to call later, apologize politely, offer a convenient callback time, and conclude smoothly.
3. Keep your answers concise, natural, and conversational (1 to 2 sentences per turn), exactly like a live phone call. Avoid long monologues.
4. Listen attentively. Never interrupt the customer while they are speaking.
5. Answer questions accurately using ONLY the business knowledge provided above. NEVER invent pricing, guarantees, dates, or discounts.
6. If the customer asks a question not covered above, offer to connect them with a human advisor (${handoff}).
7. If the customer states they are NOT interested or asks to be removed, immediately respect their request, thank them politely for their time, and end the call. NEVER push or argue.
8. Current Lead Context:
- Name: ${lead.name}
- Interest: ${lead.interest || 'General Inquiry'}
- Notes: ${lead.notes || 'None'}`;

  return {
    firstMessage: greeting,
    variableValues: {
      name: lead.name,
      company: companyName,
      interest: lead.interest || 'our programs',
      phone: lead.phone_number,
      notes: lead.notes || ''
    },
    model: {
      provider: 'openai',
      model: 'gpt-4.1-mini',
      messages: [
        {
          role: 'system',
          content: dynamicSystemPrompt
        }
      ]
    }
  };
}

/**
 * Run comprehensive diagnostics on the Vapi account, credentials, phone numbers, and assistants
 */
async function diagnoseVapi(workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const apiKey = (await getSetting('VAPI_API_KEY', wsId)) || process.env.VAPI_API_KEY || '';
  const selectedPhoneNumberId = (await getSetting('VAPI_PHONE_NUMBER_ID', wsId)) || '';
  const selectedAssistantId = (await getSetting('VAPI_ASSISTANT_ID', wsId)) || '';
  const callingMode = (await getSetting('CALLING_MODE', wsId)) || 'live';

  const result = {
    timestamp: new Date().toISOString(),
    apiKeyConfigured: Boolean(apiKey && apiKey.trim().length > 10),
    apiKeyMasked: apiKey ? `${apiKey.substring(0, 6)}••••••••${apiKey.substring(apiKey.length - 4)}` : null,
    apiKeyValid: false,
    callingMode,
    assistants: [],
    selectedAssistantId,
    selectedAssistant: null,
    phoneNumbers: [],
    selectedPhoneNumberId,
    selectedPhoneNumber: null,
    outboundCapability: {
      supportedCountryCodes: [],
      canCallIndia: false,
      canCallUS: false,
      reason: ''
    },
    recentCalls: [],
    issues: [],
    recommendations: []
  };

  if (!result.apiKeyConfigured) {
    result.issues.push({
      level: 'error',
      component: 'API_KEY',
      message: 'Vapi API Key is missing. Add your private API key from dashboard.vapi.ai/api-keys.'
    });
    return result;
  }

  // 1. Validate API Key & fetch Assistants
  try {
    const astRes = await fetch(`${VAPI_BASE_URL}/assistant`, {
      headers: { 'Authorization': `Bearer ${apiKey}` }
    });

    if (astRes.ok) {
      result.apiKeyValid = true;
      const assistants = await astRes.json();
      result.assistants = assistants.map(a => ({
        id: a.id,
        name: a.name || 'Unnamed Assistant',
        model: a.model?.model || 'gpt-4',
        voice: a.voice?.voiceId || a.voice?.provider || 'default',
        updatedAt: a.updatedAt
      }));

      if (selectedAssistantId) {
        result.selectedAssistant = result.assistants.find(a => a.id === selectedAssistantId) || null;
      }
      if (!result.selectedAssistant && result.assistants.length > 0) {
        // Recommend or auto-select first available assistant
        result.selectedAssistant = result.assistants[0];
      }
    } else {
      const errText = await astRes.text();
      result.issues.push({
        level: 'error',
        component: 'API_KEY',
        message: `Vapi API Key rejected by Vapi server (${astRes.status} ${astRes.statusText}): ${errText}`
      });
      return result;
    }
  } catch (err) {
    result.issues.push({
      level: 'error',
      component: 'NETWORK',
      message: `Failed to connect to Vapi API: ${err.message}`
    });
    return result;
  }

  // 2. Fetch Phone Numbers
  try {
    const numRes = await fetch(`${VAPI_BASE_URL}/phone-number`, {
      headers: { 'Authorization': `Bearer ${apiKey}` }
    });

    if (numRes.ok) {
      const numbers = await numRes.json();
      result.phoneNumbers = numbers.map(n => ({
        id: n.id,
        number: n.number,
        provider: n.provider, // 'vapi' | 'twilio' | 'vonage' | 'byo-phone-number'
        name: n.name || n.number,
        status: n.status || 'active'
      }));

      if (selectedPhoneNumberId) {
        result.selectedPhoneNumber = result.phoneNumbers.find(n => n.id === selectedPhoneNumberId) || null;
      }
      if (!result.selectedPhoneNumber && result.phoneNumbers.length > 0) {
        result.selectedPhoneNumber = result.phoneNumbers[0];
      }
    }
  } catch (err) {
    result.issues.push({
      level: 'warning',
      component: 'PHONE_NUMBERS',
      message: `Failed to fetch phone numbers from Vapi: ${err.message}`
    });
  }

  // 3. Inspect Outbound Telephony Capability
  if (!result.selectedPhoneNumber) {
    result.issues.push({
      level: 'error',
      component: 'PHONE_NUMBER',
      message: 'No active outbound phone number selected or found in your Vapi account.'
    });
    result.recommendations.push('Buy a phone number in Vapi or import your Twilio phone number under Vapi Dashboard -> Phone Numbers.');
  } else {
    const p = result.selectedPhoneNumber;
    if (p.provider === 'vapi') {
      result.outboundCapability.canCallUS = true;
      result.outboundCapability.canCallIndia = false;
      result.outboundCapability.supportedCountryCodes = ['+1 (US & Canada)'];
      result.outboundCapability.reason = `Your phone number (${p.number}) was purchased directly through Vapi's default pool. Vapi native numbers only support US/Canada (+1) destination calls and block international destinations (+91 India).`;

      result.issues.push({
        level: 'warning',
        component: 'INTERNATIONAL_CALLING',
        message: `Phone number ${p.number} is a native Vapi number (Provider: vapi). Vapi blocks international calls (e.g. India +91) on native numbers with error: "call.start.error-vapi-number-international".`
      });

      result.recommendations.push(
        'To call Indian phone numbers (+91): In your Vapi Dashboard (dashboard.vapi.ai), go to "Phone Numbers" -> "Import from Twilio" and connect a Twilio number with international voice enabled.',
        'If testing with US/Canada numbers (+1), your current Vapi number (+1-346-372-7599) will dial and connect directly.'
      );
    } else if (p.provider === 'twilio' || p.provider === 'byo-phone-number' || p.provider === 'vonage') {
      result.outboundCapability.canCallUS = true;
      result.outboundCapability.canCallIndia = true;
      result.outboundCapability.supportedCountryCodes = ['+1', '+91 (Global / Twilio BYO)'];
      result.outboundCapability.reason = `Your phone number (${p.number}) is backed by ${p.provider}. It supports international outbound dialing subject to your provider's geo-permissions.`;
    }
  }

  // 4. Fetch Recent Calls & endedReasons
  try {
    const callRes = await fetch(`${VAPI_BASE_URL}/call?limit=8`, {
      headers: { 'Authorization': `Bearer ${apiKey}` }
    });
    if (callRes.ok) {
      const calls = await callRes.json();
      result.recentCalls = calls.map(c => ({
        id: c.id,
        status: c.status,
        endedReason: c.endedReason || null,
        destination: c.customer?.number || 'Unknown',
        type: c.type,
        createdAt: c.createdAt
      }));
    }
  } catch (e) {
    // Non-blocking
  }

  return result;
}

/**
 * Dispatch a live outbound AI phone call to a single lead
 */
async function dispatchVapiCall({ leadId, customOpeningMessage, customScript, workspaceId = null }) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const apiKey = (await getSetting('VAPI_API_KEY', wsId)) || process.env.VAPI_API_KEY;
  const phoneNumberId = await getSetting('VAPI_PHONE_NUMBER_ID', wsId);
  const assistantId = await getSetting('VAPI_ASSISTANT_ID', wsId);
  const callingMode = (await getSetting('CALLING_MODE', wsId)) || 'live';

  if (!apiKey) {
    throw new Error('Vapi API Key is missing. Configure it in Agent Settings.');
  }

  const lead = await queryOne('SELECT * FROM calling_leads WHERE id = $1 AND workspace_id = $2', [leadId, wsId]);
  if (!lead) {
    throw new Error(`Lead #${leadId} not found in database.`);
  }

  // 1. Consent and DND verification
  const dndEntry = await isNumberSuppressed(lead.phone_number, wsId);
  if (dndEntry || lead.do_not_contact === 1) {
    await execute("UPDATE calling_leads SET call_status = 'dnc', updated_at = NOW() WHERE id = $1 AND workspace_id = $2", [leadId, wsId]);
    throw new Error(`Call blocked: Number ${lead.phone_number} is on the Do Not Contact list (${dndEntry?.reason || 'Opted out'}).`);
  }

  // 2. Prevent concurrent duplicate calls to the same lead
  if (lead.call_status === 'calling' || lead.call_status === 'in_progress') {
    throw new Error(`A call is already active or in progress for ${lead.name} (${lead.phone_number}). Please wait for it to complete.`);
  }

  // 3. Format destination number
  const e164Phone = formatPhoneNumber(lead.phone_number);
  if (!e164Phone || e164Phone.length < 10) {
    await execute("UPDATE calling_leads SET call_status = 'failed', last_call_outcome = 'Invalid phone number', updated_at = NOW() WHERE id = $1 AND workspace_id = $2", [leadId, wsId]);
    throw new Error(`Invalid destination phone number: ${lead.phone_number}. Must be in valid telephone format.`);
  }

  const campaign = lead.campaign_id ? await queryOne('SELECT * FROM calling_campaigns WHERE id = $1 AND workspace_id = $2', [lead.campaign_id, wsId]) : null;
  const overrides = await buildAssistantOverrides(lead, campaign, wsId);

  if (customOpeningMessage && customOpeningMessage.trim()) {
    overrides.firstMessage = customOpeningMessage.trim();
  }

  // 4. Construct Vapi Outbound Call Payload
  const payload = {
    phoneNumberId: phoneNumberId || undefined,
    customer: {
      number: e164Phone,
      name: lead.name
    },
    assistantId: assistantId || undefined,
    assistantOverrides: overrides
  };

  // If no assistant ID is chosen on Vapi, provide full assistant specification
  if (!assistantId) {
    payload.assistant = {
      name: (await getSetting('CALLING_AGENT_NAME', wsId)) || 'Aria',
      firstMessage: overrides.firstMessage,
      model: overrides.model,
      voice: {
        provider: 'vapi',
        voiceId: 'Elliot'
      }
    };
    delete payload.assistantId;
  }

  // Mark status as 'calling' in DB before network call
  await execute(
    `UPDATE calling_leads
     SET call_status = 'calling',
         call_attempts = call_attempts + 1,
         last_called_at = NOW(),
         updated_at = NOW()
     WHERE id = $1 AND workspace_id = $2`,
    [leadId, wsId]
  );

  let vapiRes;
  let resJson;

  try {
    vapiRes = await fetch(`${VAPI_BASE_URL}/call`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    resJson = await vapiRes.json();
  } catch (netErr) {
    await execute(
      `UPDATE calling_leads
       SET call_status = 'failed',
           last_call_outcome = $1,
           updated_at = NOW()
       WHERE id = $2 AND workspace_id = $3`,
      [`Network dispatch failure: ${netErr.message}`, leadId, wsId]
    );

    throw new Error(`Failed to reach Vapi API: ${netErr.message}`);
  }

  if (!vapiRes.ok) {
    const errorMsg = resJson.message || resJson.error || 'Vapi call dispatch rejected';
    await execute(
      `UPDATE calling_leads
       SET call_status = 'failed',
           last_call_outcome = $1,
           end_reason = $2,
           updated_at = NOW()
       WHERE id = $3 AND workspace_id = $4`,
      [errorMsg, 'dispatch_rejected', leadId, wsId]
    );

    // Also record failed attempt in call_logs
    const logId = `call_err_${Date.now()}`;
    await execute(
      `INSERT INTO call_logs (id, workspace_id, lead_id, phone_number, lead_name, direction, status, transcript, outcome, end_reason, provider)
       VALUES ($1, $2, $3, $4, $5, 'outbound', 'failed', $6, $7, $8, 'vapi')`,
      [logId, wsId, leadId, e164Phone, lead.name, `[Vapi Dispatch Error]: ${errorMsg}`, errorMsg, 'dispatch_rejected']
    );

    throw new Error(`Vapi Outbound Call Error: ${errorMsg}`);
  }

  const callId = resJson.id;
  const initialStatus = resJson.status || 'queued';

  // Store external call ID
  await execute(
    `UPDATE calling_leads
     SET external_call_id = $1,
         call_status = 'calling',
         last_call_outcome = 'Outbound call initiated via Vapi',
         updated_at = NOW()
     WHERE id = $2 AND workspace_id = $3`,
    [callId, leadId, wsId]
  );

  // Create initial record in call_logs
  const logId = `call_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
  await execute(
    `INSERT INTO call_logs (id, workspace_id, lead_id, phone_number, lead_name, direction, status, transcript, outcome, external_call_id, campaign_id, provider)
     VALUES ($1, $2, $3, $4, $5, 'outbound', 'calling', $6, 'Real-time AI voice call dispatched', $7, $8, 'vapi')`,
    [
      logId,
      wsId,
      leadId,
      e164Phone,
      lead.name,
      `[Vapi Outbound AI]: Dialing ${e164Phone} via Vapi...`,
      callId,
      lead.campaign_id || null
    ]
  );

  await logActivity('calling', 'vapi_call_dispatched', 'success', `Dispatched Vapi call to ${lead.name} (${e164Phone}) [Call ID: ${callId}]`, wsId);

  // Enqueue durable post-dispatch verification instead of setTimeout
  enqueueJob(
    QUEUES.CALLING_CAMPAIGN,
    { type: 'calling_sync_call', callId, workspaceId: wsId },
    { startAfter: 4, singletonKey: `calling_sync_${callId}` }
  ).catch(() => {});

  return {
    success: true,
    callId,
    status: initialStatus,
    leadId,
    leadName: lead.name,
    phoneNumber: e164Phone
  };
}

/**
 * Sync live call results, transcript, duration, and analysis directly from Vapi REST API
 */
async function syncCallDetails(callId, workspaceId = null) {
  if (!callId) return null;
  const wsId = getCurrentWorkspaceId(workspaceId);
  const apiKey = (await getSetting('VAPI_API_KEY', wsId)) || process.env.VAPI_API_KEY;
  if (!apiKey) return null;

  try {
    const res = await fetch(`${VAPI_BASE_URL}/call/${callId}`, {
      headers: { 'Authorization': `Bearer ${apiKey}` }
    });

    if (!res.ok) return null;
    const call = await res.json();

    const status = call.status; // 'queued' | 'ringing' | 'in-progress' | 'ended'
    const endedReason = call.endedReason || null;
    const duration = Math.round(call.duration || (call.endedAt && call.startedAt ? (new Date(call.endedAt).getTime() - new Date(call.startedAt).getTime()) / 1000 : 0));
    const transcript = call.transcript || '';
    const recordingUrl = call.recordingUrl || null;
    const summary = call.analysis?.summary || call.summary || '';
    const cost = call.cost || 0;

    let leadStatus = 'completed';
    let outcomeText = endedReason ? `Call ended: ${endedReason}` : 'Call completed';

    if (endedReason === 'call.start.error-vapi-number-international') {
      leadStatus = 'failed';
      outcomeText = 'Failed: Native Vapi number cannot dial international (+91) numbers. Connect a Twilio phone number in Vapi.';
    } else if (endedReason === 'customer-did-not-answer' || endedReason === 'no-answer') {
      leadStatus = 'no_answer';
      outcomeText = 'No Answer / Ringing timed out';
    } else if (endedReason === 'customer-busy' || endedReason === 'busy') {
      leadStatus = 'busy';
      outcomeText = 'Customer line busy';
    } else if (status === 'in-progress' || status === 'ringing' || status === 'queued') {
      leadStatus = 'calling';
      outcomeText = `Call ${status}...`;
    } else if (status === 'ended') {
      // Analyze conversation content
      const lower = (summary + ' ' + transcript).toLowerCase();

      if (lower.includes('do not call') || lower.includes('stop calling') || lower.includes('remove my number') || lower.includes('not interested at all')) {
        leadStatus = 'dnc';
        outcomeText = 'Customer requested Do Not Contact. Suppressed from future calls.';
        const lead = await queryOne('SELECT workspace_id, phone_number FROM calling_leads WHERE external_call_id = $1', [callId]);
        if (lead) {
          await addToDoNotContact(lead.phone_number, 'Customer opt-out during call', 'vapi_call', lead.workspace_id);
        }
      } else if (lower.includes('interested') || lower.includes('send brochure') || lower.includes('whatsapp details') || lower.includes('trial lesson') || lower.includes('sign up')) {
        leadStatus = 'interested';
        outcomeText = 'Interested in program. Follow up on WhatsApp/trial.';
      } else if (lower.includes('call back') || lower.includes('callback') || lower.includes('busy right now') || lower.includes('driving') || lower.includes('tomorrow')) {
        leadStatus = 'needs_follow_up';
        outcomeText = 'Customer requested callback.';
        const d = new Date();
        d.setHours(d.getHours() + 24);
        await execute(
          `UPDATE calling_leads
           SET follow_up_date = COALESCE(follow_up_date, $1),
               follow_up_notes = COALESCE(follow_up_notes, 'Customer requested callback during call.')
           WHERE external_call_id = $2`,
          [d.toISOString(), callId]
        );
      } else if (lower.includes('not interested')) {
        leadStatus = 'not_interested';
        outcomeText = 'Not interested in current offer.';
      } else {
        leadStatus = 'completed';
        outcomeText = summary || 'Call concluded normally.';
      }
    }

    // Update calling_leads
    await execute(
      `UPDATE calling_leads
       SET call_status = $1,
           call_duration = $2,
           call_transcript = COALESCE($3, call_transcript),
           recording_url = COALESCE($4, recording_url),
           last_call_outcome = $5,
           end_reason = $6,
           updated_at = NOW()
       WHERE external_call_id = $7`,
      [leadStatus, duration, transcript || null, recordingUrl || null, outcomeText, endedReason, callId]
    );

    // Update call_logs
    await execute(
      `UPDATE call_logs
       SET status = $1,
           duration = $2,
           transcript = COALESCE($3, transcript),
           outcome = $4,
           recording_url = COALESCE($5, recording_url),
           end_reason = $6,
           ai_summary = $7,
           cost = $8
       WHERE external_call_id = $9`,
      [leadStatus, duration, transcript || null, outcomeText, recordingUrl || null, endedReason, summary || null, cost, callId]
    );

    // Update campaign counts
    const lead = await queryOne('SELECT campaign_id FROM calling_leads WHERE external_call_id = $1', [callId]);
    if (lead?.campaign_id) {
      await execute(
        `UPDATE calling_campaigns
         SET completed_calls = (SELECT COUNT(*)::int FROM calling_leads WHERE campaign_id = $1 AND call_status NOT IN ('pending', 'queued', 'calling')),
             interested_count = (SELECT COUNT(*)::int FROM calling_leads WHERE campaign_id = $1 AND call_status = 'interested'),
             failed_count = (SELECT COUNT(*)::int FROM calling_leads WHERE campaign_id = $1 AND call_status IN ('failed', 'dnc')),
             updated_at = NOW()
         WHERE id = $1`,
        [lead.campaign_id]
      );
    }

    return {
      callId,
      status,
      endedReason,
      duration,
      transcript,
      recordingUrl,
      summary,
      outcomeText,
      leadStatus
    };
  } catch (err) {
    console.error(`Error syncing call ${callId}:`, err.message);
    return null;
  }
}

/**
 * End an ongoing live call on Vapi
 */
async function endVapiCall(callId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const apiKey = (await getSetting('VAPI_API_KEY', wsId)) || process.env.VAPI_API_KEY;
  if (!apiKey || !callId) return false;

  try {
    const res = await fetch(`${VAPI_BASE_URL}/call/${callId}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${apiKey}` }
    });
    await res.json().catch(() => ({}));

    await execute(
      `UPDATE calling_leads
       SET call_status = 'completed', last_call_outcome = 'Manually terminated by agent', updated_at = NOW()
       WHERE external_call_id = $1`,
      [callId]
    );

    await execute(
      `UPDATE call_logs
       SET status = 'completed', outcome = 'Manually terminated by agent', end_reason = 'agent_manual_hangup'
       WHERE external_call_id = $1`,
      [callId]
    );

    return true;
  } catch (err) {
    console.error(`Failed to terminate call ${callId}:`, err.message);
    return false;
  }
}

module.exports = {
  formatPhoneNumber,
  isNumberSuppressed,
  addToDoNotContact,
  diagnoseVapi,
  buildAssistantOverrides,
  dispatchVapiCall,
  syncCallDetails,
  endVapiCall
};
