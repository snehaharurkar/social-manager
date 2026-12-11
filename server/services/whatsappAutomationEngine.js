const { query, queryOne, execute, parseJsonField, createNotification } = require('../db');
const { getCurrentWorkspaceId } = require('./requestContext');
const { GRAPH_BASE, formatPhoneNumber, resolveWhatsAppAccount } = require('./whatsappAccounts');
const {
  sendRichWhatsAppMessage,
  isWithinCustomerServiceWindow,
  renderWhatsAppTemplate,
  getHumanEscalationMessage
} = require('./whatsapp');
const { isWithinBusinessHours, generateWhatsAppAiReply } = require('./whatsappAi');

async function logWhatsAppAutomation({
  accountId = '',
  sourceType,
  sourceId = '',
  phoneNumber = '',
  eventName,
  status,
  details = '',
  errorMessage = null,
  workspaceId = null
}) {
  try {
    const wsId = getCurrentWorkspaceId(workspaceId);
    await execute(
      `INSERT INTO whatsapp_automation_logs (workspace_id, account_id, source_type, source_id, phone_number, event_name, status, details, error_message)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [wsId, accountId || '', sourceType, String(sourceId || ''), phoneNumber || '', eventName, status, String(details || '').slice(0, 500), errorMessage]
    );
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

async function evaluateWorkflowCondition(config = {}, { account, contact, payload = {} }) {
  const condType = config.conditionType || 'always';
  if (!condType || condType === 'always') return true;

  const text = String(payload.text || payload.message || '').toLowerCase();
  const tags = String(contact?.tags || '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
  const operator = config.operator || 'equals';
  const expected = String(config.value || '').trim().toLowerCase();

  const compare = (actualRaw) => {
    const actual = actualRaw === undefined || actualRaw === null ? '' : String(actualRaw).trim().toLowerCase();
    switch (operator) {
      case 'not_equals':
        return actual !== expected;
      case 'contains':
        return actual.includes(expected);
      case 'not_contains':
        return !actual.includes(expected);
      case 'is_empty':
        return !actual;
      case 'not_empty':
        return Boolean(actual);
      case 'greater_than':
        return Number(actualRaw) > Number(config.value);
      case 'less_than':
        return Number(actualRaw) < Number(config.value);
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
      return operator === 'not_contains' || operator === 'not_equals' ? !tags.includes(expected) : tags.includes(expected);
    case 'lead_status':
      return compare(contact?.status || '');
    case 'lead_quality':
      return compare(contact?.lead_quality || '');
    case 'contact_field': {
      const cf = parseJsonField(contact?.custom_fields_json, {});
      const val = contact?.[config.field] !== undefined ? contact[config.field] : cf[config.field];
      return compare(val);
    }
    case 'customer_replied': {
      const row = payload.startedAt
        ? await queryOne(
            "SELECT COUNT(*)::int as c FROM whatsapp_messages WHERE account_id = $1 AND phone_number = $2 AND direction = 'inbound' AND created_at > $3::timestamptz",
            [account.id, contact?.phone_number || '', payload.startedAt]
          )
        : null;
      const didReply = (row?.c || 0) > 0;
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

async function executeWorkflowRun(runId, { depth = 0, allowSimulated = false } = {}) {
  if (depth > 4) return null;
  const run = await queryOne('SELECT * FROM whatsapp_workflow_runs WHERE id = $1', [runId]);
  if (!run || ['completed', 'stopped'].includes(run.status)) return run;
  const wsId = run.workspace_id;

  const wf = await queryOne('SELECT * FROM whatsapp_workflows WHERE id = $1', [run.workflow_id]);
  if (!wf) {
    await execute("UPDATE whatsapp_workflow_runs SET status = 'failed', error_message = 'Workflow deleted', updated_at = NOW() WHERE id = $1", [run.id]);
    return null;
  }

  const account = await resolveWhatsAppAccount(run.account_id || wf.account_id, null, wsId);
  if (!account) {
    await execute("UPDATE whatsapp_workflow_runs SET status = 'failed', error_message = 'WhatsApp account not found', updated_at = NOW() WHERE id = $1", [run.id]);
    return null;
  }

  const nodes = parseJsonField(wf.nodes_json, []);
  const edges = parseJsonField(wf.edges_json, []);
  const context = parseJsonField(run.context_json, {});
  const history = parseJsonField(run.step_history_json, []);

  let contact = run.contact_id
    ? await queryOne('SELECT * FROM whatsapp_contacts WHERE id = $1', [run.contact_id])
    : run.phone_number
      ? await queryOne('SELECT * FROM whatsapp_contacts WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3', [wsId, account.id, formatPhoneNumber(run.phone_number)])
      : null;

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
        const result = await evaluateWorkflowCondition(cfg, { account, contact, payload: context });
        branchPicked = result ? 'true' : 'false';
        history.push({ nodeId: node.id, type: node.type, label: node.label, result, at: new Date().toISOString() });
      } else if (node.type === 'wait') {
        const nextAt = computeNextIsoOffset(cfg.delayValue || 1, cfg.delayUnit || 'hours');
        const nextEdge = edges.find((e) => e.from === node.id);
        const resumeNodeId = nextEdge ? nextEdge.to : null;
        history.push({ nodeId: node.id, type: 'wait', label: node.label, resumeAt: nextAt, at: new Date().toISOString() });

        await execute(
          `UPDATE whatsapp_workflow_runs
           SET status = $1, current_node_id = $2, next_run_at = $3, step_history_json = $4::jsonb, updated_at = NOW()
           WHERE id = $5`,
          [resumeNodeId ? 'waiting' : 'completed', resumeNodeId, resumeNodeId ? nextAt : null, JSON.stringify(history), run.id]
        );

        await logWhatsAppAutomation({ accountId: account.id, sourceType: 'workflow', sourceId: wf.id, phoneNumber: contact?.phone_number || run.phone_number, eventName: wf.name, status: 'waiting', details: `Waiting until ${nextAt}`, workspaceId: wsId });
        return await queryOne('SELECT * FROM whatsapp_workflow_runs WHERE id = $1', [run.id]);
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
          messageType: cfg.interactive ? 'interactive' : cfg.mediaUrl ? (cfg.mediaType || 'image') : 'text',
          content: text,
          mediaUrl: cfg.mediaUrl || null,
          interactive: cfg.interactive || null,
          allowSimulated: Boolean(allowSimulated || context.allowSimulated),
          senderName: account.account_name,
          workspaceId: wsId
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
            components:
              params.length > 0
                ? [
                    {
                      type: 'body',
                      parameters: params.map((p) => ({
                        type: 'text',
                        text: renderWhatsAppTemplate(String(p), { name: contact?.name || context.name || 'Customer', ...context })
                      }))
                    }
                  ]
                : []
          },
          allowSimulated: Boolean(allowSimulated || context.allowSimulated),
          senderName: account.account_name,
          workspaceId: wsId
        });
        history.push({ nodeId: node.id, type: 'send_template', template: cfg.templateName, at: new Date().toISOString() });
      } else if (node.type === 'ai_reply') {
        const phone = contact?.phone_number || formatPhoneNumber(run.phone_number || context.phone_number);
        if (phone) {
          const msgs = await query('SELECT * FROM whatsapp_messages WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3 ORDER BY created_at ASC LIMIT 20', [wsId, account.id, phone]);
          const aiRes = await generateWhatsAppAiReply({
            account,
            contact,
            conversationHistory: msgs,
            incomingText: cfg.promptOverride || context.text || 'Help this customer',
            workspaceId: wsId
          });
          const replyText = !aiRes.escalate && aiRes.answer ? aiRes.answer : (account.aiConfig?.fallbackMessage || (await getHumanEscalationMessage(contact?.name, account, wsId)));
          await sendRichWhatsAppMessage({
            accountId: account.id,
            toPhone: phone,
            content: replyText,
            allowSimulated: Boolean(allowSimulated || context.allowSimulated),
            aiGenerated: !aiRes.escalate,
            modelUsed: aiRes.model || null,
            workspaceId: wsId
          });
          history.push({ nodeId: node.id, type: 'ai_reply', escalated: aiRes.escalate, at: new Date().toISOString() });
        }
      } else if (node.type === 'add_contact' || node.type === 'update_contact' || node.type === 'create_crm_lead') {
        const phone = contact?.phone_number || formatPhoneNumber(run.phone_number || context.phone_number);
        if (phone) {
          await execute(
            `INSERT INTO whatsapp_contacts (workspace_id, account_id, phone_number, name, email, source, status, tags, lead_quality)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
             ON CONFLICT (workspace_id, account_id, phone_number) DO UPDATE SET
               name = COALESCE(NULLIF(EXCLUDED.name, ''), whatsapp_contacts.name),
               email = COALESCE(EXCLUDED.email, whatsapp_contacts.email),
               status = COALESCE(NULLIF(EXCLUDED.status, ''), whatsapp_contacts.status),
               lead_quality = COALESCE(NULLIF(EXCLUDED.lead_quality, ''), whatsapp_contacts.lead_quality),
               updated_at = NOW()`,
            [
              wsId,
              account.id,
              phone,
              cfg.name || context.name || contact?.name || `WhatsApp ${phone}`,
              cfg.email || context.email || null,
              cfg.source || 'workflow',
              cfg.status || contact?.status || 'engaged',
              cfg.tag || contact?.tags || 'lead',
              cfg.lead_quality || contact?.lead_quality || 'warm'
            ]
          );
          contact = await queryOne('SELECT * FROM whatsapp_contacts WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3', [wsId, account.id, phone]);
          history.push({ nodeId: node.id, type: node.type, contactId: contact?.id, at: new Date().toISOString() });
        }
      } else if (node.type === 'add_tag' && contact) {
        const existingTags = String(contact.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
        const newTag = String(cfg.tag || '').trim();
        if (newTag && !existingTags.includes(newTag)) {
          existingTags.push(newTag);
          await execute('UPDATE whatsapp_contacts SET tags = $1, updated_at = NOW() WHERE id = $2', [existingTags.join(','), contact.id]);
          contact.tags = existingTags.join(',');
        }
        history.push({ nodeId: node.id, type: 'add_tag', tag: newTag, at: new Date().toISOString() });
      } else if (node.type === 'assign_member' && contact) {
        await execute('UPDATE whatsapp_contacts SET assigned_to = $1, updated_at = NOW() WHERE id = $2', [cfg.member || 'Support Team', contact.id]);
        history.push({ nodeId: node.id, type: 'assign_member', member: cfg.member, at: new Date().toISOString() });
      } else if (node.type === 'transfer_human' && contact) {
        await execute("UPDATE whatsapp_contacts SET status = 'escalated', ai_paused = 1, updated_at = NOW() WHERE id = $1", [contact.id]);
        await createNotification('WhatsApp Human Transfer', `Workflow "${wf.name}" transferred ${contact.name || contact.phone_number} to human agent.`, 'whatsapp', 'warning', 'whatsapp_workflow', contact.id, null, wsId);
        history.push({ nodeId: node.id, type: 'transfer_human', at: new Date().toISOString() });
      } else if (node.type === 'resolve_conversation' && contact) {
        await execute("UPDATE whatsapp_contacts SET conversation_status = 'resolved', unread_count = 0, updated_at = NOW() WHERE id = $1", [contact.id]);
        history.push({ nodeId: node.id, type: 'resolve_conversation', at: new Date().toISOString() });
      } else if (node.type === 'notify_admin') {
        const msg = renderWhatsAppTemplate(cfg.message || `Workflow "${wf.name}" triggered for {{name}} ({{phone}})`, {
          name: contact?.name || context.name || 'Lead',
          phone: contact?.phone_number || run.phone_number || '',
          ...context
        });
        await createNotification(`WhatsApp Alert: ${wf.name}`, msg, 'whatsapp', 'info', 'whatsapp_workflow', wf.id, null, wsId);
        history.push({ nodeId: node.id, type: 'notify_admin', message: msg, at: new Date().toISOString() });
      } else if (node.type === 'trigger_workflow' && cfg.targetWorkflowId) {
        const childRes = await triggerWorkflowById(
          Number(cfg.targetWorkflowId),
          { ...context, accountId: account.id, contactId: contact?.id, phone_number: contact?.phone_number || run.phone_number },
          { depth: depth + 1, allowSimulated, workspaceId: wsId }
        );
        history.push({ nodeId: node.id, type: 'trigger_workflow', childRunId: childRes?.id || null, at: new Date().toISOString() });
      } else if (node.type === 'stop') {
        history.push({ nodeId: node.id, type: 'stop', at: new Date().toISOString() });
        break;
      }

      let nextEdge = null;
      if (branchPicked) {
        nextEdge = edges.find((e) => e.from === node.id && (e.branch === branchPicked || e.condition === branchPicked));
      }
      if (!nextEdge && !branchPicked) {
        nextEdge = edges.find((e) => e.from === node.id);
      }
      currentNodeId = nextEdge ? nextEdge.to : null;
    }

    await execute(
      `UPDATE whatsapp_workflow_runs
       SET status = 'completed', current_node_id = NULL, next_run_at = NULL, error_message = NULL,
           step_history_json = $1::jsonb, updated_at = NOW()
       WHERE id = $2`,
      [JSON.stringify(history), run.id]
    );

    await execute(
      "UPDATE whatsapp_workflows SET run_count = COALESCE(run_count, 0) + 1, last_run_at = NOW(), last_status = 'completed', last_error = NULL WHERE id = $1",
      [wf.id]
    );

    await logWhatsAppAutomation({ accountId: account.id, sourceType: 'workflow', sourceId: wf.id, phoneNumber: contact?.phone_number || run.phone_number, eventName: wf.name, status: 'completed', details: `Executed ${history.length} step(s)`, workspaceId: wsId });
    return await queryOne('SELECT * FROM whatsapp_workflow_runs WHERE id = $1', [run.id]);
  } catch (err) {
    await execute(
      `UPDATE whatsapp_workflow_runs
       SET status = 'failed', current_node_id = $1, error_message = $2, step_history_json = $3::jsonb, updated_at = NOW()
       WHERE id = $4`,
      [currentNodeId, err.message, JSON.stringify(history), run.id]
    );

    await execute("UPDATE whatsapp_workflows SET last_run_at = NOW(), last_status = 'failed', last_error = $1 WHERE id = $2", [err.message, wf.id]);
    await logWhatsAppAutomation({ accountId: account.id, sourceType: 'workflow', sourceId: wf.id, phoneNumber: contact?.phone_number || run.phone_number, eventName: wf.name, status: 'failed', errorMessage: err.message, workspaceId: wsId });
    return await queryOne('SELECT * FROM whatsapp_workflow_runs WHERE id = $1', [run.id]);
  }
}

async function triggerWorkflowById(workflowId, payload = {}, { depth = 0, allowSimulated = false, workspaceId = null } = {}) {
  const wf = workspaceId
    ? await queryOne('SELECT * FROM whatsapp_workflows WHERE id = $1 AND workspace_id = $2', [workflowId, workspaceId])
    : await queryOne('SELECT * FROM whatsapp_workflows WHERE id = $1', [workflowId]);
  if (!wf) throw new Error('Workflow not found.');
  const wsId = wf.workspace_id;

  const acct = await resolveWhatsAppAccount(payload.accountId || wf.account_id, null, wsId);
  const accountId = acct ? acct.id : wf.account_id || 'wa_default';
  const phone = formatPhoneNumber(payload.phone_number || payload.phone || '');
  const contextPayload = {
    ...payload,
    startedAt: new Date().toISOString(),
    allowSimulated: Boolean(allowSimulated || payload.allowSimulated)
  };

  const runRow = await queryOne(
    `INSERT INTO whatsapp_workflow_runs (workspace_id, workflow_id, account_id, contact_id, phone_number, trigger_event, context_json, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,'pending')
     RETURNING id`,
    [wsId, wf.id, accountId, payload.contactId || null, phone, wf.trigger_type, JSON.stringify(contextPayload)]
  );

  return await executeWorkflowRun(Number(runRow.id), { depth, allowSimulated });
}

async function triggerWhatsAppWorkflowEvent(triggerType, payload = {}, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId || payload.workspaceId);
  const accountId = payload.accountId || '';
  const workflows = await query(
    `SELECT * FROM whatsapp_workflows
     WHERE workspace_id = $1 AND is_enabled = 1 AND is_draft = 0 AND trigger_type = $2
       AND (account_id = $3 OR account_id = '' OR account_id IS NULL)
     ORDER BY id ASC`,
    [wsId, triggerType, accountId]
  );

  const runs = [];
  for (const wf of workflows) {
    const tCfg = parseJsonField(wf.trigger_config_json, {});
    if (triggerType === 'keyword_match' || (triggerType === 'incoming_message' && tCfg.keyword)) {
      const kw = String(tCfg.keyword || '').trim().toLowerCase();
      if (kw && !String(payload.text || '').toLowerCase().includes(kw)) continue;
    }
    if (tCfg.customEventName && payload.eventName && String(tCfg.customEventName).toLowerCase() !== String(payload.eventName).toLowerCase()) {
      continue;
    }

    const dedupKey = payload.dedupKey ? `${wf.id}:${payload.dedupKey}` : null;
    if (dedupKey) {
      const exists = await queryOne('SELECT id FROM whatsapp_workflow_runs WHERE workspace_id = $1 AND event_dedup_key = $2', [wsId, dedupKey]);
      if (exists) continue;
    }

    try {
      const run = await triggerWorkflowById(wf.id, payload, { allowSimulated: Boolean(payload.allowSimulated), workspaceId: wsId });
      if (dedupKey && run?.id) {
        await execute('UPDATE whatsapp_workflow_runs SET event_dedup_key = $1 WHERE id = $2', [dedupKey, run.id]);
      }
      if (run) runs.push(run);
    } catch {}
  }
  return runs;
}

async function retryWorkflowRun(runId, options = {}, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const run = await queryOne('SELECT * FROM whatsapp_workflow_runs WHERE id = $1 AND workspace_id = $2', [runId, wsId]);
  if (!run) throw new Error('Workflow run not found.');
  await execute(
    "UPDATE whatsapp_workflow_runs SET status = 'pending', error_message = NULL, retry_count = COALESCE(retry_count, 0) + 1, updated_at = NOW() WHERE id = $1",
    [runId]
  );
  return await executeWorkflowRun(runId, options);
}

async function enrollContactInFollowup(sequenceId, contact, context = {}) {
  const seq = await queryOne('SELECT * FROM whatsapp_followup_sequences WHERE id = $1 AND is_enabled = 1', [sequenceId]);
  if (!seq || !contact) return null;
  if (seq.stop_on_opt_out && contact.opt_in_status === 'opted_out') return null;

  const existingActive = await queryOne(
    "SELECT * FROM whatsapp_followup_enrollments WHERE sequence_id = $1 AND phone_number = $2 AND status = 'active'",
    [seq.id, contact.phone_number]
  );
  if (existingActive) return existingActive;

  const steps = parseJsonField(seq.steps_json, []);
  if (steps.length === 0) return null;

  const firstStep = steps[0];
  const nextSend = computeNextIsoOffset(firstStep.delayValue || 24, firstStep.delayUnit || 'hours');

  const inserted = await queryOne(
    `INSERT INTO whatsapp_followup_enrollments (workspace_id, sequence_id, account_id, contact_id, phone_number, current_step, status, next_send_at, context_json)
     VALUES ($1,$2,$3,$4,$5,0,'active',$6,$7::jsonb)
     RETURNING *`,
    [seq.workspace_id, seq.id, seq.account_id, contact.id, contact.phone_number, nextSend, JSON.stringify(context)]
  );

  await execute('UPDATE whatsapp_followup_sequences SET enrolled_count = COALESCE(enrolled_count, 0) + 1 WHERE id = $1', [seq.id]);
  return inserted;
}

async function processDueFollowups({ allowSimulated = false } = {}) {
  const dueRuns = await query(`
    SELECT id FROM whatsapp_workflow_runs
    WHERE status = 'waiting' AND next_run_at IS NOT NULL AND next_run_at <= NOW()
    ORDER BY next_run_at ASC
    LIMIT 25
  `);
  for (const r of dueRuns) {
    await executeWorkflowRun(r.id, { allowSimulated });
  }

  const dueEnrollments = await query(`
    SELECT * FROM whatsapp_followup_enrollments
    WHERE status = 'active' AND next_send_at IS NOT NULL AND next_send_at <= NOW()
    ORDER BY next_send_at ASC
    LIMIT 25
  `);

  for (const enr of dueEnrollments) {
    const seq = await queryOne('SELECT * FROM whatsapp_followup_sequences WHERE id = $1', [enr.sequence_id]);
    const contact = await queryOne('SELECT * FROM whatsapp_contacts WHERE id = $1', [enr.contact_id]);
    if (!seq || !seq.is_enabled || !contact) {
      await execute("UPDATE whatsapp_followup_enrollments SET status = 'stopped', stop_reason = 'sequence_disabled_or_missing', updated_at = NOW() WHERE id = $1", [enr.id]);
      continue;
    }

    if (seq.stop_on_opt_out && contact.opt_in_status === 'opted_out') {
      await execute("UPDATE whatsapp_followup_enrollments SET status = 'stopped', stop_reason = 'opted_out', updated_at = NOW() WHERE id = $1", [enr.id]);
      continue;
    }

    if (seq.stop_on_converted && ['closed', 'converted', 'customer'].includes(String(contact.status || '').toLowerCase())) {
      await execute("UPDATE whatsapp_followup_enrollments SET status = 'stopped', stop_reason = 'lead_converted', updated_at = NOW() WHERE id = $1", [enr.id]);
      continue;
    }

    const acct = await resolveWhatsAppAccount(seq.account_id, null, seq.workspace_id);
    if (!acct) continue;

    if (seq.respect_business_hours && !isWithinBusinessHours(acct.aiConfig?.businessHours)) {
      await execute('UPDATE whatsapp_followup_enrollments SET next_send_at = $1, updated_at = NOW() WHERE id = $2', [
        computeNextIsoOffset(30, 'minutes'),
        enr.id
      ]);
      continue;
    }

    const steps = parseJsonField(seq.steps_json, []);
    const step = steps[enr.current_step];
    if (!step || enr.current_step >= Number(seq.max_followups || steps.length)) {
      await execute("UPDATE whatsapp_followup_enrollments SET status = 'completed', updated_at = NOW() WHERE id = $1", [enr.id]);
      await execute('UPDATE whatsapp_followup_sequences SET completed_count = COALESCE(completed_count, 0) + 1 WHERE id = $1', [seq.id]);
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
        allowSimulated,
        workspaceId: seq.workspace_id
      });

      const nextIdx = enr.current_step + 1;
      if (nextIdx >= steps.length || nextIdx >= Number(seq.max_followups || steps.length)) {
        await execute("UPDATE whatsapp_followup_enrollments SET current_step = $1, status = 'completed', next_send_at = NULL, updated_at = NOW() WHERE id = $2", [nextIdx, enr.id]);
        await execute('UPDATE whatsapp_followup_sequences SET completed_count = COALESCE(completed_count, 0) + 1 WHERE id = $1', [seq.id]);
      } else {
        const nextDelay = steps[nextIdx];
        await execute('UPDATE whatsapp_followup_enrollments SET current_step = $1, next_send_at = $2, updated_at = NOW() WHERE id = $3', [
          nextIdx,
          computeNextIsoOffset(nextDelay.delayValue || 24, nextDelay.delayUnit || 'hours'),
          enr.id
        ]);
      }
      await logWhatsAppAutomation({ accountId: acct.id, sourceType: 'followup', sourceId: seq.id, phoneNumber: contact.phone_number, eventName: seq.name, status: 'sent', details: `Sent follow-up step ${enr.current_step + 1}`, workspaceId: seq.workspace_id });
    } catch (err) {
      await logWhatsAppAutomation({ accountId: acct.id, sourceType: 'followup', sourceId: seq.id, phoneNumber: contact.phone_number, eventName: seq.name, status: 'failed', errorMessage: err.message, workspaceId: seq.workspace_id });
      await execute("UPDATE whatsapp_followup_enrollments SET status = 'stopped', stop_reason = $1, updated_at = NOW() WHERE id = $2", [err.message, enr.id]);
    }
  }
}

async function triggerApplicationEvent({ accountId = '', eventType, payload = {}, allowSimulated = false, workspaceId = null }) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const cleanEvent = String(eventType || 'custom_event').trim();
  const phone = formatPhoneNumber(payload.phone_number || payload.phone || '');
  const acct = await resolveWhatsAppAccount(accountId, null, wsId);
  const resolvedAcctId = acct ? acct.id : '';

  let contact = null;
  if (phone && resolvedAcctId) {
    contact = await queryOne('SELECT * FROM whatsapp_contacts WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3', [wsId, resolvedAcctId, phone]);
    if (!contact) {
      contact = await queryOne(
        `INSERT INTO whatsapp_contacts (workspace_id, account_id, phone_number, name, email, source, status, tags)
         VALUES ($1,$2,$3,$4,$5,$6,'new',$7)
         ON CONFLICT (workspace_id, account_id, phone_number) DO UPDATE SET updated_at = NOW()
         RETURNING *`,
        [wsId, resolvedAcctId, phone, payload.name || payload.customer_name || `Contact ${phone}`, payload.email || null, cleanEvent, cleanEvent]
      );
    }
  }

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
          allowSimulated,
          workspaceId: wsId
        });
        await execute(
          `INSERT INTO whatsapp_ecommerce_events (workspace_id, account_id, event_type, order_id, phone_number, customer_name, amount, payload_json, status, message_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'sent',$9)`,
          [wsId, acct.id, cleanEvent, payload.order_id || null, phone, payload.name || '', String(payload.amount || ''), JSON.stringify(payload), sent.messageId]
        );
        ecommerceResult = { sent: true, messageId: sent.messageId };
      } catch (err) {
        await execute(
          `INSERT INTO whatsapp_ecommerce_events (workspace_id, account_id, event_type, order_id, phone_number, customer_name, amount, payload_json, status, error_message)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'failed',$9)`,
          [wsId, acct.id, cleanEvent, payload.order_id || null, phone, payload.name || '', String(payload.amount || ''), JSON.stringify(payload), err.message]
        );
        ecommerceResult = { sent: false, error: err.message };
      }
    } else {
      await execute(
        `INSERT INTO whatsapp_ecommerce_events (workspace_id, account_id, event_type, order_id, phone_number, customer_name, amount, payload_json, status, error_message)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'skipped',$9)`,
        [wsId, acct?.id || '', cleanEvent, payload.order_id || null, phone || null, payload.name || '', String(payload.amount || ''), JSON.stringify(payload), !ecomCfg.enabled ? 'E-commerce automation disabled for this account' : 'Missing customer phone number']
      );
      ecommerceResult = { sent: false, skipped: true };
    }
  }

  const wfRuns = await triggerWhatsAppWorkflowEvent(
    cleanEvent,
    {
      ...payload,
      accountId: resolvedAcctId,
      contactId: contact?.id,
      phone_number: phone,
      eventName: cleanEvent,
      allowSimulated
    },
    wsId
  );

  return {
    eventType: cleanEvent,
    accountId: resolvedAcctId,
    contactId: contact?.id || null,
    ecommerceResult,
    triggeredWorkflowRuns: wfRuns.length,
    runs: wfRuns
  };
}

async function syncFlowsFromMeta(accountId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const acct = await resolveWhatsAppAccount(accountId, null, wsId);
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
    const existing = await queryOne('SELECT id FROM whatsapp_flows WHERE workspace_id = $1 AND account_id = $2 AND meta_flow_id = $3', [wsId, acct.id, fl.id]);
    if (existing) {
      await execute('UPDATE whatsapp_flows SET name = $1, status = $2, updated_at = NOW() WHERE id = $3', [fl.name, fl.status || 'DRAFT', existing.id]);
    } else {
      await execute(
        'INSERT INTO whatsapp_flows (workspace_id, account_id, meta_flow_id, name, category, status) VALUES ($1,$2,$3,$4,$5,$6)',
        [wsId, acct.id, fl.id, fl.name, (fl.categories && fl.categories[0]) || 'OTHER', fl.status || 'DRAFT']
      );
    }
  }
  return { syncedCount: flows.length };
}

async function publishFlowToMeta(flowId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const fl = await queryOne('SELECT * FROM whatsapp_flows WHERE id = $1 AND workspace_id = $2', [flowId, wsId]);
  if (!fl) throw new Error('Flow not found.');
  const acct = await resolveWhatsAppAccount(fl.account_id, null, wsId);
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
      await execute('UPDATE whatsapp_flows SET sync_error = $1, updated_at = NOW() WHERE id = $2', [createData.error?.message || 'Create failed', fl.id]);
      throw new Error(createData.error?.message || `Meta Flow create failed (${createRes.status})`);
    }
    metaFlowId = createData.id;
  }

  const flowJsonText = typeof fl.flow_json === 'string' ? fl.flow_json : JSON.stringify(fl.flow_json || {});
  const form = new FormData();
  form.append('name', 'flow.json');
  form.append('asset_type', 'FLOW_JSON');
  form.append('file', new Blob([flowJsonText], { type: 'application/json' }), 'flow.json');

  const assetRes = await fetch(`${GRAPH_BASE}/${encodeURIComponent(metaFlowId)}/assets`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${acct.accessToken}` },
    body: form
  });
  const assetData = await assetRes.json().catch(() => ({}));
  if (!assetRes.ok || assetData.error) {
    const err = assetData.error?.message || 'Flow JSON asset upload failed';
    await execute('UPDATE whatsapp_flows SET meta_flow_id = $1, sync_error = $2, updated_at = NOW() WHERE id = $3', [metaFlowId, err, fl.id]);
    throw new Error(err);
  }

  await execute("UPDATE whatsapp_flows SET meta_flow_id = $1, sync_error = NULL, status = 'DRAFT', updated_at = NOW() WHERE id = $2", [metaFlowId, fl.id]);
  return await queryOne('SELECT * FROM whatsapp_flows WHERE id = $1', [fl.id]);
}

async function getWhatsAppAnalytics({ accountId = 'all', days = 30, workspaceId = null } = {}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const useFilter = accountId && accountId !== 'all';
  const whereAcct = useFilter ? 'AND account_id = $3' : '';
  const sinceDate = new Date(Date.now() - Math.max(1, Number(days || 30)) * 86400 * 1000).toISOString();
  const params = useFilter ? [wsId, sinceDate, accountId] : [wsId, sinceDate];
  const convParams = useFilter ? [wsId, accountId] : [wsId];
  const convWhereAcct = useFilter ? 'AND account_id = $2' : '';

  const msgStats = await queryOne(
    `SELECT
       COALESCE(SUM(CASE WHEN direction = 'outbound' THEN 1 ELSE 0 END), 0)::int as sent,
       COALESCE(SUM(CASE WHEN direction = 'inbound' THEN 1 ELSE 0 END), 0)::int as received,
       COALESCE(SUM(CASE WHEN direction = 'outbound' AND status IN ('delivered', 'read') THEN 1 ELSE 0 END), 0)::int as delivered,
       COALESCE(SUM(CASE WHEN direction = 'outbound' AND status = 'read' THEN 1 ELSE 0 END), 0)::int as read_count,
       COALESCE(SUM(CASE WHEN direction = 'outbound' AND status = 'failed' THEN 1 ELSE 0 END), 0)::int as failed,
       COALESCE(SUM(CASE WHEN ai_generated = 1 THEN 1 ELSE 0 END), 0)::int as ai_replies
     FROM whatsapp_messages
     WHERE workspace_id = $1 AND created_at >= $2::timestamptz ${whereAcct}`,
    params
  );

  const convStats = await queryOne(
    `SELECT
       COUNT(*)::int as total_contacts,
       COALESCE(SUM(CASE WHEN conversation_status != 'resolved' THEN 1 ELSE 0 END), 0)::int as active_conversations,
       COALESCE(SUM(CASE WHEN status = 'escalated' OR ai_paused = 1 THEN 1 ELSE 0 END), 0)::int as human_handled,
       COALESCE(SUM(CASE WHEN status IN ('engaged', 'closed') AND ai_paused = 0 THEN 1 ELSE 0 END), 0)::int as ai_handled,
       COALESCE(SUM(CASE WHEN status IN ('closed', 'converted') THEN 1 ELSE 0 END), 0)::int as converted_leads
     FROM whatsapp_contacts
     WHERE workspace_id = $1 ${convWhereAcct}`,
    convParams
  );

  const recentContacts = await queryOne(
    `SELECT COUNT(*)::int as new_contacts
     FROM whatsapp_contacts
     WHERE workspace_id = $1 AND created_at >= $2::timestamptz ${whereAcct}`,
    params
  );

  const wfStats = await queryOne(
    `SELECT
       COUNT(*)::int as total_runs,
       COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0)::int as completed_runs,
       COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0)::int as failed_runs
     FROM whatsapp_workflow_runs
     WHERE workspace_id = $1 AND created_at >= $2::timestamptz ${whereAcct}`,
    params
  );

  const campStats = await queryOne(
    `SELECT
       COUNT(*)::int as total_campaigns,
       COALESCE(SUM(total_recipients), 0)::int as campaign_recipients,
       COALESCE(SUM(sent_count), 0)::int as campaign_sent,
       COALESCE(SUM(delivered_count), 0)::int as campaign_delivered,
       COALESCE(SUM(read_count), 0)::int as campaign_read,
       COALESCE(SUM(reply_count), 0)::int as campaign_replies
     FROM whatsapp_campaigns
     WHERE workspace_id = $1 AND created_at >= $2::timestamptz ${whereAcct}`,
    params
  );

  const dailySeries = await query(
    `SELECT
       to_char(created_at, 'YYYY-MM-DD') as day,
       COALESCE(SUM(CASE WHEN direction = 'outbound' THEN 1 ELSE 0 END), 0)::int as outbound,
       COALESCE(SUM(CASE WHEN direction = 'inbound' THEN 1 ELSE 0 END), 0)::int as inbound,
       COALESCE(SUM(CASE WHEN ai_generated = 1 THEN 1 ELSE 0 END), 0)::int as ai
     FROM whatsapp_messages
     WHERE workspace_id = $1 AND created_at >= $2::timestamptz ${whereAcct}
     GROUP BY day
     ORDER BY day ASC`,
    params
  );

  const sent = msgStats?.sent || 0;
  const received = msgStats?.received || 0;
  const responseRate = sent > 0 ? Math.min(100, Math.round((received / sent) * 100)) : 0;

  return {
    days: Number(days || 30),
    messages: {
      sent,
      received,
      delivered: msgStats?.delivered || 0,
      read: msgStats?.read_count || 0,
      failed: msgStats?.failed || 0,
      aiReplies: msgStats?.ai_replies || 0
    },
    conversations: {
      total: convStats?.total_contacts || 0,
      active: convStats?.active_conversations || 0,
      aiHandled: convStats?.ai_handled || 0,
      humanHandled: convStats?.human_handled || 0,
      convertedLeads: convStats?.converted_leads || 0,
      newContactsInPeriod: recentContacts?.new_contacts || 0,
      responseRate
    },
    campaigns: {
      total: campStats?.total_campaigns || 0,
      recipients: campStats?.campaign_recipients || 0,
      sent: campStats?.campaign_sent || 0,
      delivered: campStats?.campaign_delivered || 0,
      read: campStats?.campaign_read || 0,
      replies: campStats?.campaign_replies || 0
    },
    automations: {
      executions: wfStats?.total_runs || 0,
      completed: wfStats?.completed_runs || 0,
      failures: wfStats?.failed_runs || 0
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
