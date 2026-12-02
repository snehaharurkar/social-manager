const { db, logActivity, createNotification } = require('../db');
const {
  GRAPH_BASE,
  formatPhoneNumber,
  resolveWhatsAppAccount
} = require('./whatsappAccounts');
const {
  sendRichWhatsAppMessage,
  isWithinCustomerServiceWindow,
  renderWhatsAppTemplate,
  getHumanEscalationMessage
} = require('./whatsapp');
const { isWithinBusinessHours, generateWhatsAppAiReply } = require('./whatsappAi');

function parseJson(raw, fallback) {
  if (!raw) return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function logWhatsAppAutomation({ accountId = '', sourceType, sourceId = '', phoneNumber = '', eventName, status, details = '', errorMessage = null }) {
  try {
    db.prepare(`
      INSERT INTO whatsapp_automation_logs (account_id, source_type, source_id, phone_number, event_name, status, details, error_message)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(accountId || '', sourceType, String(sourceId || ''), phoneNumber || '', eventName, status, String(details || '').slice(0, 500), errorMessage);
  } catch {}
}

function computeNextIsoOffset(value = 1, unit = 'hours') {
  const unitMs = {
    seconds: 1000,
    minutes: 60 * 1000,
    hours: 60 * 60 * 1000,
    days: 24 * 60 * 60 * 1000
  };
  const ms = Math.max(1, Number(value || 1)) * (unitMs[unit] || unitMs.hours);
  return new Date(Date.now() + ms).toISOString();
}

// ============================================================================
// CONDITION EVALUATOR FOR NATIVE VISUAL WORKFLOWS
// ============================================================================
function evaluateWorkflowCondition(config = {}, { account, contact, payload = {} }) {
  const condType = config.conditionType || 'always';
  if (!condType || condType === 'always') return true;

  const text = String(payload.text || payload.message || '').toLowerCase();
  const tags = String(contact?.tags || '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
  const operator = config.operator || 'equals';
  const expected = String(config.value || '').trim().toLowerCase();

  const compare = (actualRaw) => {
    const actual = actualRaw === undefined || actualRaw === null ? '' : String(actualRaw).trim().toLowerCase();
    switch (operator) {
      case 'not_equals': return actual !== expected;
      case 'contains': return actual.includes(expected);
      case 'not_contains': return !actual.includes(expected);
      case 'is_empty': return !actual;
      case 'not_empty': return Boolean(actual);
      case 'greater_than': return Number(actualRaw) > Number(config.value);
      case 'less_than': return Number(actualRaw) < Number(config.value);
      case 'equals':
      default:
        return actual === expected;
    }
  };

  switch (condType) {
    case 'message_contains':
      return expected ? text.includes(expected) : false;
    case 'ai_intent':
      return compare(contact?.intent || payload.intent || '');
    case 'contact_tag':
      return operator === 'not_contains' || operator === 'not_equals'
        ? !tags.includes(expected)
        : tags.includes(expected);
    case 'lead_status':
      return compare(contact?.status || '');
    case 'lead_quality':
      return compare(contact?.lead_quality || '');
    case 'contact_field': {
      const cf = parseJson(contact?.custom_fields_json, {});
      const val = contact?.[config.field] !== undefined ? contact[config.field] : cf[config.field];
      return compare(val);
    }
    case 'customer_replied': {
      const repliedSince = payload.startedAt
        ? db.prepare("SELECT COUNT(*) as c FROM whatsapp_messages WHERE account_id = ? AND phone_number = ? AND direction = 'inbound' AND datetime(created_at) > datetime(?)").get(account.id, contact?.phone_number || '', payload.startedAt)?.c || 0
        : 0;
      const didReply = repliedSince > 0;
      return expected === 'false' || expected === 'no' ? !didReply : didReply;
    }
    case 'business_hours':
      return isWithinBusinessHours(account?.aiConfig?.businessHours);
    case 'window_24h':
      return isWithinCustomerServiceWindow(contact);
    default:
      return true;
  }
}

// ============================================================================
// WORKFLOW STEP EXECUTOR (SEQUENTIAL + BRANCHING + WAIT/DELAY PAUSE/RESUME)
// ============================================================================
async function executeWorkflowRun(runId, { depth = 0, allowSimulated = false } = {}) {
  if (depth > 4) return null;
  const run = db.prepare('SELECT * FROM whatsapp_workflow_runs WHERE id = ?').get(runId);
  if (!run || ['completed', 'stopped'].includes(run.status)) return run;

  const wf = db.prepare('SELECT * FROM whatsapp_workflows WHERE id = ?').get(run.workflow_id);
  if (!wf) {
    db.prepare("UPDATE whatsapp_workflow_runs SET status = 'failed', error_message = 'Workflow deleted', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(run.id);
    return null;
  }

  const account = resolveWhatsAppAccount(run.account_id || wf.account_id);
  if (!account) {
    db.prepare("UPDATE whatsapp_workflow_runs SET status = 'failed', error_message = 'WhatsApp account not found', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(run.id);
    return null;
  }

  const nodes = parseJson(wf.nodes_json, []);
  const edges = parseJson(wf.edges_json, []);
  const context = parseJson(run.context_json, {});
  const history = parseJson(run.step_history_json, []);

  let contact = run.contact_id
    ? db.prepare('SELECT * FROM whatsapp_contacts WHERE id = ?').get(run.contact_id)
    : (run.phone_number
      ? db.prepare('SELECT * FROM whatsapp_contacts WHERE account_id = ? AND phone_number = ?').get(account.id, formatPhoneNumber(run.phone_number))
      : null);

  let currentNodeId = run.current_node_id || nodes[0]?.id || null;
  let safetySteps = 0;

  try {
    while (currentNodeId && safetySteps < 25) {
      safetySteps++;
      const node = nodes.find((n) => n.id === currentNodeId);
      if (!node) break;

      const cfg = node.config || {};
      let branchPicked = null;

      if (node.type === 'condition') {
        const result = evaluateWorkflowCondition(cfg, { account, contact, payload: context });
        branchPicked = result ? 'true' : 'false';
        history.push({ nodeId: node.id, type: node.type, label: node.label, result, at: new Date().toISOString() });
      } else if (node.type === 'wait') {
        const nextAt = computeNextIsoOffset(cfg.delayValue || 1, cfg.delayUnit || 'hours');
        const nextEdge = edges.find((e) => e.from === node.id);
        const resumeNodeId = nextEdge ? nextEdge.to : null;
        history.push({ nodeId: node.id, type: 'wait', label: node.label, resumeAt: nextAt, at: new Date().toISOString() });

        db.prepare(`
          UPDATE whatsapp_workflow_runs
          SET status = ?, current_node_id = ?, next_run_at = ?, step_history_json = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(resumeNodeId ? 'waiting' : 'completed', resumeNodeId, resumeNodeId ? nextAt : null, JSON.stringify(history), run.id);

        logWhatsAppAutomation({ accountId: account.id, sourceType: 'workflow', sourceId: wf.id, phoneNumber: contact?.phone_number || run.phone_number, eventName: wf.name, status: 'waiting', details: `Waiting until ${nextAt}` });
        return db.prepare('SELECT * FROM whatsapp_workflow_runs WHERE id = ?').get(run.id);
      } else if (node.type === 'send_whatsapp' || node.type === 'send_followup') {
        const phone = contact?.phone_number || formatPhoneNumber(run.phone_number || context.phone_number);
        if (!phone) throw new Error('Recipient phone number missing for Send WhatsApp action.');
        const text = renderWhatsAppTemplate(cfg.message || cfg.content || '', {
          name: contact?.name || context.name || 'there',
          phone,
          ...context
        });
        await sendRichWhatsAppMessage({
          accountId: account.id,
          toPhone: phone,
          messageType: cfg.interactive ? 'interactive' : (cfg.mediaUrl ? (cfg.mediaType || 'image') : 'text'),
          content: text,
          mediaUrl: cfg.mediaUrl || null,
          interactive: cfg.interactive || null,
          allowSimulated: Boolean(allowSimulated || context.allowSimulated),
          senderName: account.account_name
        });
        history.push({ nodeId: node.id, type: node.type, label: node.label, sentTo: phone, at: new Date().toISOString() });
      } else if (node.type === 'send_template') {
        const phone = contact?.phone_number || formatPhoneNumber(run.phone_number || context.phone_number);
        if (!phone) throw new Error('Recipient phone number missing for Template action.');
        const params = Array.isArray(cfg.parameters) ? cfg.parameters : [];
        await sendRichWhatsAppMessage({
          accountId: account.id,
          toPhone: phone,
          messageType: 'template',
          content: cfg.previewText || `[Template: ${cfg.templateName}]`,
          template: {
            name: cfg.templateName,
            language: cfg.language || 'en_US',
            components: params.length > 0
              ? [{
                  type: 'body',
                  parameters: params.map((p) => ({
                    type: 'text',
                    text: renderWhatsAppTemplate(String(p), { name: contact?.name || context.name || 'Customer', ...context })
                  }))
                }]
              : []
          },
          allowSimulated: Boolean(allowSimulated || context.allowSimulated),
          senderName: account.account_name
        });
        history.push({ nodeId: node.id, type: 'send_template', template: cfg.templateName, at: new Date().toISOString() });
      } else if (node.type === 'ai_reply') {
        const phone = contact?.phone_number || formatPhoneNumber(run.phone_number || context.phone_number);
        if (phone) {
          const msgs = db.prepare('SELECT * FROM whatsapp_messages WHERE account_id = ? AND phone_number = ? ORDER BY datetime(created_at) ASC LIMIT 20').all(account.id, phone);
          const aiRes = await generateWhatsAppAiReply({
            account,
            contact,
            conversationHistory: msgs,
            incomingText: cfg.promptOverride || context.text || 'Help this customer'
          });
          const replyText = (!aiRes.escalate && aiRes.answer) ? aiRes.answer : (account.aiConfig?.fallbackMessage || getHumanEscalationMessage(contact?.name, account));
          await sendRichWhatsAppMessage({
            accountId: account.id,
            toPhone: phone,
            content: replyText,
            allowSimulated: Boolean(allowSimulated || context.allowSimulated),
            aiGenerated: !aiRes.escalate,
            modelUsed: aiRes.model || null
          });
          history.push({ nodeId: node.id, type: 'ai_reply', escalated: aiRes.escalate, at: new Date().toISOString() });
        }
      } else if (node.type === 'add_contact' || node.type === 'update_contact' || node.type === 'create_crm_lead') {
        const phone = contact?.phone_number || formatPhoneNumber(run.phone_number || context.phone_number);
        if (phone) {
          db.prepare(`
            INSERT INTO whatsapp_contacts (account_id, phone_number, name, email, source, status, tags, lead_quality)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(account_id, phone_number) DO UPDATE SET
              name = COALESCE(NULLIF(excluded.name, ''), whatsapp_contacts.name),
              email = COALESCE(excluded.email, whatsapp_contacts.email),
              status = COALESCE(NULLIF(excluded.status, ''), whatsapp_contacts.status),
              lead_quality = COALESCE(NULLIF(excluded.lead_quality, ''), whatsapp_contacts.lead_quality),
              updated_at = CURRENT_TIMESTAMP
          `).run(
            account.id,
            phone,
            cfg.name || context.name || contact?.name || `WhatsApp ${phone}`,
            cfg.email || context.email || null,
            cfg.source || 'workflow',
            cfg.status || contact?.status || 'engaged',
            cfg.tag || contact?.tags || 'lead',
            cfg.lead_quality || contact?.lead_quality || 'warm'
          );
          contact = db.prepare('SELECT * FROM whatsapp_contacts WHERE account_id = ? AND phone_number = ?').get(account.id, phone);
          history.push({ nodeId: node.id, type: node.type, contactId: contact?.id, at: new Date().toISOString() });
        }
      } else if (node.type === 'add_tag' && contact) {
        const existingTags = String(contact.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
        const newTag = String(cfg.tag || '').trim();
        if (newTag && !existingTags.includes(newTag)) {
          existingTags.push(newTag);
          db.prepare('UPDATE whatsapp_contacts SET tags = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(existingTags.join(','), contact.id);
          contact.tags = existingTags.join(',');
        }
        history.push({ nodeId: node.id, type: 'add_tag', tag: newTag, at: new Date().toISOString() });
      } else if (node.type === 'assign_member' && contact) {
        db.prepare('UPDATE whatsapp_contacts SET assigned_to = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(cfg.member || 'Support Team', contact.id);
        history.push({ nodeId: node.id, type: 'assign_member', member: cfg.member, at: new Date().toISOString() });
      } else if (node.type === 'transfer_human' && contact) {
        db.prepare("UPDATE whatsapp_contacts SET status = 'escalated', ai_paused = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(contact.id);
        createNotification('WhatsApp Human Transfer', `Workflow "${wf.name}" transferred ${contact.name || contact.phone_number} to human agent.`, 'whatsapp', 'warning', 'whatsapp_workflow', contact.id);
        history.push({ nodeId: node.id, type: 'transfer_human', at: new Date().toISOString() });
      } else if (node.type === 'resolve_conversation' && contact) {
        db.prepare("UPDATE whatsapp_contacts SET conversation_status = 'resolved', unread_count = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(contact.id);
        history.push({ nodeId: node.id, type: 'resolve_conversation', at: new Date().toISOString() });
      } else if (node.type === 'notify_admin') {
        const msg = renderWhatsAppTemplate(cfg.message || `Workflow "${wf.name}" triggered for {{name}} ({{phone}})`, {
          name: contact?.name || context.name || 'Lead',
          phone: contact?.phone_number || run.phone_number || '',
          ...context
        });
        createNotification(`WhatsApp Alert: ${wf.name}`, msg, 'whatsapp', 'info', 'whatsapp_workflow', wf.id);
        history.push({ nodeId: node.id, type: 'notify_admin', message: msg, at: new Date().toISOString() });
      } else if (node.type === 'trigger_workflow' && cfg.targetWorkflowId) {
        const childRes = await triggerWorkflowById(Number(cfg.targetWorkflowId), { ...context, accountId: account.id, contactId: contact?.id, phone_number: contact?.phone_number || run.phone_number }, { depth: depth + 1, allowSimulated });
        history.push({ nodeId: node.id, type: 'trigger_workflow', childRunId: childRes?.id || null, at: new Date().toISOString() });
      } else if (node.type === 'stop') {
        history.push({ nodeId: node.id, type: 'stop', at: new Date().toISOString() });
        break;
      }

      // Advance to next edge
      let nextEdge = null;
      if (branchPicked) {
        nextEdge = edges.find((e) => e.from === node.id && (e.branch === branchPicked || e.condition === branchPicked));
      }
      if (!nextEdge && !branchPicked) {
        nextEdge = edges.find((e) => e.from === node.id);
      }
      currentNodeId = nextEdge ? nextEdge.to : null;
    }

    db.prepare(`
      UPDATE whatsapp_workflow_runs
      SET status = 'completed', current_node_id = NULL, next_run_at = NULL, error_message = NULL,
          step_history_json = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(JSON.stringify(history), run.id);

    db.prepare(`
      UPDATE whatsapp_workflows
      SET run_count = COALESCE(run_count, 0) + 1, last_run_at = CURRENT_TIMESTAMP, last_status = 'completed', last_error = NULL
      WHERE id = ?
    `).run(wf.id);

    logWhatsAppAutomation({ accountId: account.id, sourceType: 'workflow', sourceId: wf.id, phoneNumber: contact?.phone_number || run.phone_number, eventName: wf.name, status: 'completed', details: `Executed ${history.length} step(s)` });
    return db.prepare('SELECT * FROM whatsapp_workflow_runs WHERE id = ?').get(run.id);
  } catch (err) {
    db.prepare(`
      UPDATE whatsapp_workflow_runs
      SET status = 'failed', current_node_id = ?, error_message = ?, step_history_json = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(currentNodeId, err.message, JSON.stringify(history), run.id);

    db.prepare(`
      UPDATE whatsapp_workflows
      SET last_run_at = CURRENT_TIMESTAMP, last_status = 'failed', last_error = ?
      WHERE id = ?
    `).run(err.message, wf.id);

    logWhatsAppAutomation({ accountId: account.id, sourceType: 'workflow', sourceId: wf.id, phoneNumber: contact?.phone_number || run.phone_number, eventName: wf.name, status: 'failed', errorMessage: err.message });
    return db.prepare('SELECT * FROM whatsapp_workflow_runs WHERE id = ?').get(run.id);
  }
}

async function triggerWorkflowById(workflowId, payload = {}, { depth = 0, allowSimulated = false } = {}) {
  const wf = db.prepare('SELECT * FROM whatsapp_workflows WHERE id = ?').get(workflowId);
  if (!wf) throw new Error('Workflow not found.');

  const acct = resolveWhatsAppAccount(payload.accountId || wf.account_id);
  const accountId = acct ? acct.id : (wf.account_id || 'wa_default');
  const phone = formatPhoneNumber(payload.phone_number || payload.phone || '');
  const contextPayload = {
    ...payload,
    startedAt: new Date().toISOString(),
    allowSimulated: Boolean(allowSimulated || payload.allowSimulated)
  };

  const info = db.prepare(`
    INSERT INTO whatsapp_workflow_runs (workflow_id, account_id, contact_id, phone_number, trigger_event, context_json, status)
    VALUES (?, ?, ?, ?, ?, ?, 'pending')
  `).run(wf.id, accountId, payload.contactId || null, phone, wf.trigger_type, JSON.stringify(contextPayload));

  return await executeWorkflowRun(Number(info.lastInsertRowid), { depth, allowSimulated });
}

async function triggerWhatsAppWorkflowEvent(triggerType, payload = {}) {
  const accountId = payload.accountId || '';
  const workflows = db.prepare(`
    SELECT * FROM whatsapp_workflows
    WHERE is_enabled = 1 AND is_draft = 0 AND trigger_type = ?
      AND (account_id = ? OR account_id = '' OR account_id IS NULL)
    ORDER BY id ASC
  `).all(triggerType, accountId);

  const runs = [];
  for (const wf of workflows) {
    const tCfg = parseJson(wf.trigger_config_json, {});
    if (triggerType === 'keyword_match' || (triggerType === 'incoming_message' && tCfg.keyword)) {
      const kw = String(tCfg.keyword || '').trim().toLowerCase();
      if (kw && !String(payload.text || '').toLowerCase().includes(kw)) continue;
    }
    if (tCfg.customEventName && payload.eventName && String(tCfg.customEventName).toLowerCase() !== String(payload.eventName).toLowerCase()) {
      continue;
    }

    const dedupKey = payload.dedupKey ? `${wf.id}:${payload.dedupKey}` : null;
    if (dedupKey) {
      const exists = db.prepare('SELECT id FROM whatsapp_workflow_runs WHERE event_dedup_key = ?').get(dedupKey);
      if (exists) continue;
    }

    try {
      const run = await triggerWorkflowById(wf.id, payload, { allowSimulated: Boolean(payload.allowSimulated) });
      if (dedupKey && run?.id) {
        db.prepare('UPDATE whatsapp_workflow_runs SET event_dedup_key = ? WHERE id = ?').run(dedupKey, run.id);
      }
      if (run) runs.push(run);
    } catch {}
  }
  return runs;
}

async function retryWorkflowRun(runId, options = {}) {
  const run = db.prepare('SELECT * FROM whatsapp_workflow_runs WHERE id = ?').get(runId);
  if (!run) throw new Error('Workflow run not found.');
  db.prepare(`
    UPDATE whatsapp_workflow_runs
    SET status = 'pending', error_message = NULL, retry_count = COALESCE(retry_count, 0) + 1, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(runId);
  return await executeWorkflowRun(runId, options);
}

// ============================================================================
// FOLLOW-UP AUTOMATION SEQUENCES
// ============================================================================
function enrollContactInFollowup(sequenceId, contact, context = {}) {
  const seq = db.prepare('SELECT * FROM whatsapp_followup_sequences WHERE id = ? AND is_enabled = 1').get(sequenceId);
  if (!seq || !contact) return null;
  if (seq.stop_on_opt_out && contact.opt_in_status === 'opted_out') return null;

  const existingActive = db.prepare(`
    SELECT id FROM whatsapp_followup_enrollments
    WHERE sequence_id = ? AND phone_number = ? AND status = 'active'
  `).get(seq.id, contact.phone_number);
  if (existingActive) return existingActive;

  const steps = parseJson(seq.steps_json, []);
  if (steps.length === 0) return null;

  const firstStep = steps[0];
  const nextSend = computeNextIsoOffset(firstStep.delayValue || 24, firstStep.delayUnit || 'hours');

  const info = db.prepare(`
    INSERT INTO whatsapp_followup_enrollments (sequence_id, account_id, contact_id, phone_number, current_step, status, next_send_at, context_json)
    VALUES (?, ?, ?, ?, 0, 'active', ?, ?)
  `).run(seq.id, seq.account_id, contact.id, contact.phone_number, nextSend, JSON.stringify(context));

  db.prepare('UPDATE whatsapp_followup_sequences SET enrolled_count = COALESCE(enrolled_count, 0) + 1 WHERE id = ?').run(seq.id);
  return db.prepare('SELECT * FROM whatsapp_followup_enrollments WHERE id = ?').get(Number(info.lastInsertRowid));
}

async function processDueFollowups({ allowSimulated = false } = {}) {
  // 1. Due waiting workflow runs
  const dueRuns = db.prepare(`
    SELECT id FROM whatsapp_workflow_runs
    WHERE status = 'waiting' AND next_run_at IS NOT NULL AND datetime(next_run_at) <= datetime('now')
    ORDER BY datetime(next_run_at) ASC
    LIMIT 25
  `).all();
  for (const r of dueRuns) {
    await executeWorkflowRun(r.id, { allowSimulated });
  }

  // 2. Due follow-up sequence steps
  const dueEnrollments = db.prepare(`
    SELECT * FROM whatsapp_followup_enrollments
    WHERE status = 'active' AND next_send_at IS NOT NULL AND datetime(next_send_at) <= datetime('now')
    ORDER BY datetime(next_send_at) ASC
    LIMIT 25
  `).all();

  for (const enr of dueEnrollments) {
    const seq = db.prepare('SELECT * FROM whatsapp_followup_sequences WHERE id = ?').get(enr.sequence_id);
    const contact = db.prepare('SELECT * FROM whatsapp_contacts WHERE id = ?').get(enr.contact_id);
    if (!seq || !seq.is_enabled || !contact) {
      db.prepare("UPDATE whatsapp_followup_enrollments SET status = 'stopped', stop_reason = 'sequence_disabled_or_missing', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(enr.id);
      continue;
    }

    if (seq.stop_on_opt_out && contact.opt_in_status === 'opted_out') {
      db.prepare("UPDATE whatsapp_followup_enrollments SET status = 'stopped', stop_reason = 'opted_out', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(enr.id);
      continue;
    }

    if (seq.stop_on_converted && ['closed', 'converted', 'customer'].includes(String(contact.status || '').toLowerCase())) {
      db.prepare("UPDATE whatsapp_followup_enrollments SET status = 'stopped', stop_reason = 'lead_converted', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(enr.id);
      continue;
    }

    const acct = resolveWhatsAppAccount(seq.account_id);
    if (!acct) continue;

    if (seq.respect_business_hours && !isWithinBusinessHours(acct.aiConfig?.businessHours)) {
      // Defer 30 minutes until business hours resume
      db.prepare('UPDATE whatsapp_followup_enrollments SET next_send_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(computeNextIsoOffset(30, 'minutes'), enr.id);
      continue;
    }

    const steps = parseJson(seq.steps_json, []);
    const step = steps[enr.current_step];
    if (!step || enr.current_step >= Number(seq.max_followups || steps.length)) {
      db.prepare("UPDATE whatsapp_followup_enrollments SET status = 'completed', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(enr.id);
      db.prepare('UPDATE whatsapp_followup_sequences SET completed_count = COALESCE(completed_count, 0) + 1 WHERE id = ?').run(seq.id);
      continue;
    }

    try {
      await sendRichWhatsAppMessage({
        accountId: acct.id,
        toPhone: contact.phone_number,
        messageType: step.templateName ? 'template' : 'text',
        content: renderWhatsAppTemplate(step.message || '', { name: contact.name, phone: contact.phone_number }),
        template: step.templateName ? { name: step.templateName, language: step.language || 'en_US' } : null,
        enforce24hWindow: !step.templateName && acct.messagingSettings?.enforce24hWindowForFreeform !== false,
        allowSimulated
      });

      const nextIdx = enr.current_step + 1;
      if (nextIdx >= steps.length || nextIdx >= Number(seq.max_followups || steps.length)) {
        db.prepare("UPDATE whatsapp_followup_enrollments SET current_step = ?, status = 'completed', next_send_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(nextIdx, enr.id);
        db.prepare('UPDATE whatsapp_followup_sequences SET completed_count = COALESCE(completed_count, 0) + 1 WHERE id = ?').run(seq.id);
      } else {
        const nextDelay = steps[nextIdx];
        db.prepare('UPDATE whatsapp_followup_enrollments SET current_step = ?, next_send_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .run(nextIdx, computeNextIsoOffset(nextDelay.delayValue || 24, nextDelay.delayUnit || 'hours'), enr.id);
      }
      logWhatsAppAutomation({ accountId: acct.id, sourceType: 'followup', sourceId: seq.id, phoneNumber: contact.phone_number, eventName: seq.name, status: 'sent', details: `Sent follow-up step ${enr.current_step + 1}` });
    } catch (err) {
      logWhatsAppAutomation({ accountId: acct.id, sourceType: 'followup', sourceId: seq.id, phoneNumber: contact.phone_number, eventName: seq.name, status: 'failed', errorMessage: err.message });
      db.prepare("UPDATE whatsapp_followup_enrollments SET status = 'stopped', stop_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(err.message, enr.id);
    }
  }
}

// ============================================================================
// APPLICATION & E-COMMERCE EVENT TRIGGER DISPATCHER
// ============================================================================
async function triggerApplicationEvent({ accountId = '', eventType, payload = {}, allowSimulated = false }) {
  const cleanEvent = String(eventType || 'custom_event').trim();
  const phone = formatPhoneNumber(payload.phone_number || payload.phone || '');
  const acct = resolveWhatsAppAccount(accountId);
  const resolvedAcctId = acct ? acct.id : '';

  let contact = null;
  if (phone && resolvedAcctId) {
    contact = db.prepare('SELECT * FROM whatsapp_contacts WHERE account_id = ? AND phone_number = ?').get(resolvedAcctId, phone);
    if (!contact) {
      db.prepare(`
        INSERT INTO whatsapp_contacts (account_id, phone_number, name, email, source, status, tags)
        VALUES (?, ?, ?, ?, ?, 'new', ?)
      `).run(resolvedAcctId, phone, payload.name || payload.customer_name || `Contact ${phone}`, payload.email || null, cleanEvent, cleanEvent);
      contact = db.prepare('SELECT * FROM whatsapp_contacts WHERE account_id = ? AND phone_number = ?').get(resolvedAcctId, phone);
    }
  }

  // Handle E-Commerce automated notification ONLY if configured & enabled on the WhatsApp account
  const ecommerceEvents = {
    order_placed: 'orderConfirmationTemplate',
    payment_completed: 'paymentConfirmationTemplate',
    payment_pending: 'paymentPendingTemplate',
    order_shipped: 'shippingUpdateTemplate',
    order_delivered: 'deliveryNotificationTemplate',
    abandoned_cart: 'abandonedCartTemplate',
    post_purchase_feedback: 'feedbackRequestTemplate'
  };

  let ecommerceResult = null;
  if (acct && ecommerceEvents[cleanEvent]) {
    const ecomCfg = acct.ecommerceConfig || {};
    if (ecomCfg.enabled && phone) {
      const tpl = ecomCfg[ecommerceEvents[cleanEvent]];
      const rendered = renderWhatsAppTemplate(tpl, {
        name: payload.name || payload.customer_name || contact?.name || 'Customer',
        order_id: payload.order_id || '',
        amount: payload.amount || '',
        carrier: payload.carrier || '',
        tracking_url: payload.tracking_url || '',
        cart_summary: payload.cart_summary || ''
      });
      try {
        const sent = await sendRichWhatsAppMessage({
          accountId: acct.id,
          toPhone: phone,
          content: rendered,
          allowSimulated
        });
        db.prepare(`
          INSERT INTO whatsapp_ecommerce_events (account_id, event_type, order_id, phone_number, customer_name, amount, payload_json, status, message_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'sent', ?)
        `).run(acct.id, cleanEvent, payload.order_id || null, phone, payload.name || '', String(payload.amount || ''), JSON.stringify(payload), sent.messageId);
        ecommerceResult = { sent: true, messageId: sent.messageId };
      } catch (err) {
        db.prepare(`
          INSERT INTO whatsapp_ecommerce_events (account_id, event_type, order_id, phone_number, customer_name, amount, payload_json, status, error_message)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'failed', ?)
        `).run(acct.id, cleanEvent, payload.order_id || null, phone, payload.name || '', String(payload.amount || ''), JSON.stringify(payload), err.message);
        ecommerceResult = { sent: false, error: err.message };
      }
    } else {
      db.prepare(`
        INSERT INTO whatsapp_ecommerce_events (account_id, event_type, order_id, phone_number, customer_name, amount, payload_json, status, error_message)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'skipped', ?)
      `).run(acct?.id || '', cleanEvent, payload.order_id || null, phone || null, payload.name || '', String(payload.amount || ''), JSON.stringify(payload), !ecomCfg.enabled ? 'E-commerce automation disabled for this account' : 'Missing customer phone number');
      ecommerceResult = { sent: false, skipped: true };
    }
  }

  // Trigger matching visual workflows
  const wfRuns = await triggerWhatsAppWorkflowEvent(cleanEvent, {
    ...payload,
    accountId: resolvedAcctId,
    contactId: contact?.id,
    phone_number: phone,
    eventName: cleanEvent,
    allowSimulated
  });

  return {
    eventType: cleanEvent,
    accountId: resolvedAcctId,
    contactId: contact?.id || null,
    ecommerceResult,
    triggeredWorkflowRuns: wfRuns.length,
    runs: wfRuns
  };
}

// ============================================================================
// WHATSAPP FLOWS (OFFICIAL CLOUD API WHEN CONFIGURED)
// ============================================================================
async function syncFlowsFromMeta(accountId) {
  const acct = resolveWhatsAppAccount(accountId);
  if (!acct) throw new Error('WhatsApp account not found.');
  if (acct.connection_type !== 'cloud_api' || !acct.waba_id || !acct.accessToken) {
    throw new Error('WhatsApp Flows API requires a Cloud API account with WABA ID and Access Token.');
  }

  const res = await fetch(`${GRAPH_BASE}/${encodeURIComponent(acct.waba_id)}/flows?fields=id,name,status,categories,validation_errors`, {
    headers: { Authorization: `Bearer ${acct.accessToken}` }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    throw new Error(data.error?.message || `Failed fetching Meta Flows (${res.status})`);
  }

  const flows = Array.isArray(data.data) ? data.data : [];
  for (const fl of flows) {
    const existing = db.prepare('SELECT id FROM whatsapp_flows WHERE account_id = ? AND meta_flow_id = ?').get(acct.id, fl.id);
    if (existing) {
      db.prepare('UPDATE whatsapp_flows SET name = ?, status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(fl.name, fl.status || 'DRAFT', existing.id);
    } else {
      db.prepare(`
        INSERT INTO whatsapp_flows (account_id, meta_flow_id, name, category, status)
        VALUES (?, ?, ?, ?, ?)
      `).run(acct.id, fl.id, fl.name, (fl.categories && fl.categories[0]) || 'OTHER', fl.status || 'DRAFT');
    }
  }
  return { syncedCount: flows.length };
}

async function publishFlowToMeta(flowId) {
  const fl = db.prepare('SELECT * FROM whatsapp_flows WHERE id = ?').get(flowId);
  if (!fl) throw new Error('Flow not found.');
  const acct = resolveWhatsAppAccount(fl.account_id);
  if (!acct || acct.connection_type !== 'cloud_api' || !acct.waba_id || !acct.accessToken) {
    throw new Error('Creating/publishing official WhatsApp Flows requires Meta Cloud API WABA ID, Access Token, and Flow permissions.');
  }

  let metaFlowId = fl.meta_flow_id;
  if (!metaFlowId) {
    const createRes = await fetch(`${GRAPH_BASE}/${encodeURIComponent(acct.waba_id)}/flows`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${acct.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: fl.name,
        categories: [fl.category || 'OTHER'],
        ...(fl.endpoint_uri ? { endpoint_uri: fl.endpoint_uri } : {})
      })
    });
    const createData = await createRes.json().catch(() => ({}));
    if (!createRes.ok || createData.error) {
      db.prepare('UPDATE whatsapp_flows SET sync_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(createData.error?.message || 'Create failed', fl.id);
      throw new Error(createData.error?.message || `Meta Flow create failed (${createRes.status})`);
    }
    metaFlowId = createData.id;
  }

  // Upload Flow JSON asset
  const form = new FormData();
  form.append('name', 'flow.json');
  form.append('asset_type', 'FLOW_JSON');
  form.append('file', new Blob([fl.flow_json || '{}'], { type: 'application/json' }), 'flow.json');

  const assetRes = await fetch(`${GRAPH_BASE}/${encodeURIComponent(metaFlowId)}/assets`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${acct.accessToken}` },
    body: form
  });
  const assetData = await assetRes.json().catch(() => ({}));
  if (!assetRes.ok || assetData.error) {
    const err = assetData.error?.message || 'Flow JSON asset upload failed';
    db.prepare('UPDATE whatsapp_flows SET meta_flow_id = ?, sync_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(metaFlowId, err, fl.id);
    throw new Error(err);
  }

  db.prepare('UPDATE whatsapp_flows SET meta_flow_id = ?, sync_error = NULL, status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(metaFlowId, 'DRAFT', fl.id);
  return db.prepare('SELECT * FROM whatsapp_flows WHERE id = ?').get(fl.id);
}

// ============================================================================
// REAL ANALYTICS AGGREGATOR
// ============================================================================
function getWhatsAppAnalytics({ accountId = 'all', days = 30 } = {}) {
  const useFilter = accountId && accountId !== 'all';
  const whereAcct = useFilter ? 'AND account_id = ?' : '';
  const acctParams = useFilter ? [accountId] : [];
  const sinceDate = new Date(Date.now() - Math.max(1, Number(days || 30)) * 86400 * 1000).toISOString();

  const msgStats = db.prepare(`
    SELECT
      SUM(CASE WHEN direction = 'outbound' THEN 1 ELSE 0 END) as sent,
      SUM(CASE WHEN direction = 'inbound' THEN 1 ELSE 0 END) as received,
      SUM(CASE WHEN direction = 'outbound' AND status IN ('delivered', 'read') THEN 1 ELSE 0 END) as delivered,
      SUM(CASE WHEN direction = 'outbound' AND status = 'read' THEN 1 ELSE 0 END) as read_count,
      SUM(CASE WHEN direction = 'outbound' AND status = 'failed' THEN 1 ELSE 0 END) as failed,
      SUM(CASE WHEN ai_generated = 1 THEN 1 ELSE 0 END) as ai_replies
    FROM whatsapp_messages
    WHERE datetime(created_at) >= datetime(?) ${whereAcct}
  `).get(sinceDate, ...acctParams);

  const convStats = db.prepare(`
    SELECT
      COUNT(*) as total_contacts,
      SUM(CASE WHEN conversation_status != 'resolved' THEN 1 ELSE 0 END) as active_conversations,
      SUM(CASE WHEN status = 'escalated' OR ai_paused = 1 THEN 1 ELSE 0 END) as human_handled,
      SUM(CASE WHEN status IN ('engaged', 'closed') AND ai_paused = 0 THEN 1 ELSE 0 END) as ai_handled,
      SUM(CASE WHEN status IN ('closed', 'converted') THEN 1 ELSE 0 END) as converted_leads
    FROM whatsapp_contacts
    WHERE 1=1 ${whereAcct}
  `).get(...acctParams);

  const recentContacts = db.prepare(`
    SELECT COUNT(*) as new_contacts
    FROM whatsapp_contacts
    WHERE datetime(created_at) >= datetime(?) ${whereAcct}
  `).get(sinceDate, ...acctParams);

  const wfStats = db.prepare(`
    SELECT
      COUNT(*) as total_runs,
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed_runs,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed_runs
    FROM whatsapp_workflow_runs
    WHERE datetime(created_at) >= datetime(?) ${whereAcct}
  `).get(sinceDate, ...acctParams);

  const campStats = db.prepare(`
    SELECT
      COUNT(*) as total_campaigns,
      COALESCE(SUM(total_recipients), 0) as campaign_recipients,
      COALESCE(SUM(sent_count), 0) as campaign_sent,
      COALESCE(SUM(delivered_count), 0) as campaign_delivered,
      COALESCE(SUM(read_count), 0) as campaign_read,
      COALESCE(SUM(reply_count), 0) as campaign_replies
    FROM whatsapp_campaigns
    WHERE datetime(created_at) >= datetime(?) ${whereAcct}
  `).get(sinceDate, ...acctParams);

  const dailySeries = db.prepare(`
    SELECT
      date(created_at) as day,
      SUM(CASE WHEN direction = 'outbound' THEN 1 ELSE 0 END) as outbound,
      SUM(CASE WHEN direction = 'inbound' THEN 1 ELSE 0 END) as inbound,
      SUM(CASE WHEN ai_generated = 1 THEN 1 ELSE 0 END) as ai
    FROM whatsapp_messages
    WHERE datetime(created_at) >= datetime(?) ${whereAcct}
    GROUP BY date(created_at)
    ORDER BY day ASC
  `).all(sinceDate, ...acctParams);

  const sent = msgStats.sent || 0;
  const received = msgStats.received || 0;
  const delivered = msgStats.delivered || 0;
  const readCount = msgStats.read_count || 0;
  const responseRate = sent > 0 ? Math.min(100, Math.round((received / sent) * 100)) : 0;

  return {
    days: Number(days || 30),
    messages: {
      sent,
      received,
      delivered,
      read: readCount,
      failed: msgStats.failed || 0,
      aiReplies: msgStats.ai_replies || 0
    },
    conversations: {
      total: convStats.total_contacts || 0,
      active: convStats.active_conversations || 0,
      aiHandled: convStats.ai_handled || 0,
      humanHandled: convStats.human_handled || 0,
      convertedLeads: convStats.converted_leads || 0,
      newContactsInPeriod: recentContacts.new_contacts || 0,
      responseRate
    },
    campaigns: {
      total: campStats.total_campaigns || 0,
      recipients: campStats.campaign_recipients || 0,
      sent: campStats.campaign_sent || 0,
      delivered: campStats.campaign_delivered || 0,
      read: campStats.campaign_read || 0,
      replies: campStats.campaign_replies || 0
    },
    automations: {
      executions: wfStats.total_runs || 0,
      completed: wfStats.completed_runs || 0,
      failures: wfStats.failed_runs || 0
    },
    dailySeries
  };
}

module.exports = {
  logWhatsAppAutomation,
  evaluateWorkflowCondition,
  executeWorkflowRun,
  triggerWorkflowById,
  triggerWhatsAppWorkflowEvent,
  retryWorkflowRun,
  enrollContactInFollowup,
  processDueFollowups,
  triggerApplicationEvent,
  syncFlowsFromMeta,
  publishFlowToMeta,
  getWhatsAppAnalytics
};
