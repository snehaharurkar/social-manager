const { db, getSetting, logActivity, createNotification } = require('../db');
const {
  upsertEmailContact,
  formatContactRow,
  isEmailSuppressed,
  recalculateContactScore
} = require('./emailContacts');
const {
  sendEmailMessage,
  resolveEmailAccount,
  renderTemplateVariables,
  logEmailAudit,
  registerAutomationTriggerHook
} = require('./emailService');
const { generateOrTransformEmail, analyzeEmailThreadWithAi } = require('./emailAi');
const { triggerNotificationEvent } = require('./notificationsEngine');

function parseJson(raw, fallback) {
  if (!raw) return fallback;
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return fallback; }
}

function isWithinQuietHours(startStr = '21:00', endStr = '08:00', now = new Date()) {
  if (!startStr || !endStr) return false;
  const toMinutes = (s) => {
    const [h, m] = String(s).split(':').map(Number);
    return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
  };
  const start = toMinutes(startStr);
  const end = toMinutes(endStr);
  const cur = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (start === end) return false;
  if (start > end) {
    return cur >= start || cur < end;
  }
  return cur >= start && cur < end;
}

function computeNextIsoOffset(value = 1, unit = 'days') {
  const msMap = {
    minutes: 60 * 1000,
    hours: 60 * 60 * 1000,
    days: 24 * 60 * 60 * 1000
  };
  const ms = Math.max(1, Number(value || 1)) * (msMap[unit] || msMap.days);
  return new Date(Date.now() + ms).toISOString();
}

// ============================================================================
// CONDITION EVALUATOR (Shared by Visual Automations & Sequences)
// ============================================================================
function evaluateCondition(condition = {}, context = {}) {
  const { type = 'always', field = '', operator = 'equals', value = '' } = condition || {};
  if (!type || type === 'always') return true;

  const contact = context.contact || {};
  const event = context.event || {};
  const tags = Array.isArray(contact.tags) ? contact.tags.map(t => String(t).toLowerCase()) : [];

  const compare = (actual, expected, op) => {
    const a = actual === undefined || actual === null ? '' : String(actual).toLowerCase();
    const b = expected === undefined || expected === null ? '' : String(expected).toLowerCase();
    switch (op) {
      case 'not_equals': return a !== b;
      case 'contains': return a.includes(b);
      case 'not_contains': return !a.includes(b);
      case 'greater_than': return Number(actual) > Number(expected);
      case 'less_than': return Number(actual) < Number(expected);
      case 'is_empty': return !a;
      case 'not_empty': return Boolean(a);
      case 'equals':
      default:
        return a === b;
    }
  };

  switch (type) {
    case 'contact_property':
    case 'contact_type': {
      const val = contact[field || 'lead_status'];
      return compare(val, value, operator);
    }
    case 'tags':
    case 'has_tag': {
      const target = String(value || '').trim().toLowerCase();
      return operator === 'not_contains' ? !tags.includes(target) : tags.includes(target);
    }
    case 'custom_field': {
      const cf = contact.custom_fields || {};
      return compare(cf[field], value, operator);
    }
    case 'email_engagement': {
      if (field === 'opened') return Boolean(contact.last_opened_at);
      if (field === 'clicked') return Boolean(contact.last_clicked_at);
      if (field === 'replied') return Boolean(contact.last_replied_at || Number(contact.emails_replied_count || 0) > 0);
      return Number(contact.lead_score || 0) >= Number(value || 0);
    }
    case 'previous_replies': {
      const hasReplied = Number(contact.emails_replied_count || 0) > 0;
      return value === 'none' || operator === 'equals' && value === 'false' ? !hasReplied : hasReplied;
    }
    case 'campaign_status': {
      if (!event.campaignId && !field) return false;
      const campId = Number(field || event.campaignId);
      const rec = db.prepare('SELECT status, opened_at, clicked_at, replied_at FROM email_campaign_recipients WHERE campaign_id = ? AND email = ?')
        .get(campId, contact.email || event.email || '');
      if (!rec) return false;
      return compare(rec.status, value, operator);
    }
    case 'ai_intent': {
      const detected = String(context.aiAnalysis?.intent || context.aiAnalysis?.category || event.aiIntent || '').toLowerCase();
      return compare(detected, value, operator || 'contains');
    }
    case 'date_time': {
      const now = new Date();
      if (field === 'business_hours') {
        const start = getSetting('EMAIL_BUSINESS_HOURS_START') || '09:00';
        const end = getSetting('EMAIL_BUSINESS_HOURS_END') || '18:00';
        return !isWithinQuietHours(end, start, now);
      }
      if (field === 'day_of_week') {
        return String(now.getUTCDay()) === String(value);
      }
      return true;
    }
    default:
      return true;
  }
}

// ============================================================================
// NATIVE VISUAL AUTOMATION ENGINE
// ============================================================================
async function triggerAutomationsByEvent(triggerType, payload = {}) {
  const workflows = db.prepare('SELECT * FROM email_automations WHERE trigger_type = ? AND is_active = 1').all(triggerType);
  if (workflows.length === 0) return { started: 0, runs: [] };

  let contact = null;
  if (payload.contactId) {
    const row = db.prepare('SELECT * FROM email_contacts WHERE id = ?').get(payload.contactId);
    if (row) contact = formatContactRow(row);
  } else if (payload.email) {
    const row = db.prepare('SELECT * FROM email_contacts WHERE email = ?').get(String(payload.email).toLowerCase());
    if (row) {
      contact = formatContactRow(row);
    } else {
      contact = upsertEmailContact({
        email: payload.email,
        name: payload.name || undefined,
        company: payload.company || undefined,
        source: payload.source || triggerType
      }).contact;
    }
  }

  const startedRuns = [];
  for (const wf of workflows) {
    const trigCfg = parseJson(wf.trigger_config_json, {});
    if (trigCfg.tag && triggerType === 'tag_added' && String(payload.tag || '').toLowerCase() !== String(trigCfg.tag).toLowerCase()) {
      continue;
    }
    if (trigCfg.status && triggerType === 'status_changed' && String(payload.status || '').toLowerCase() !== String(trigCfg.status).toLowerCase()) {
      continue;
    }

    const dedupKey = payload.dedupKey ? `${wf.id}:${payload.dedupKey}` : null;
    if (dedupKey) {
      const dup = db.prepare('SELECT id FROM email_automation_runs WHERE dedup_key = ?').get(dedupKey);
      if (dup) continue;
    }

    const nodes = parseJson(wf.nodes_json, []);
    const startNode = nodes.find(n => n.type !== 'trigger') || nodes[0];
    const runRes = db.prepare(`
      INSERT INTO email_automation_runs (
        automation_id, contact_id, email, trigger_event, context_json,
        current_node_id, next_run_at, status, log_json, dedup_key
      ) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, 'running', '[]', ?)
    `).run(
      wf.id,
      contact?.id || null,
      contact?.email || payload.email || null,
      triggerType,
      JSON.stringify({ event: payload, contact }),
      startNode ? String(startNode.id) : null,
      dedupKey
    );

    db.prepare('UPDATE email_automations SET run_count = COALESCE(run_count, 0) + 1, last_run_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(wf.id);

    const runId = Number(runRes.lastInsertRowid);
    const executed = await executeAutomationRun(runId);
    startedRuns.push(executed);
  }

  return { started: startedRuns.length, runs: startedRuns };
}

function getNextNodeId(nodes, edges, currentNode, branchOutcome = null) {
  if (!currentNode) return null;
  if (Array.isArray(edges) && edges.length > 0) {
    const matching = edges.filter(e => String(e.from) === String(currentNode.id));
    if (branchOutcome !== null && matching.length > 0) {
      const branchEdge = matching.find(e => String(e.branch || e.label || '').toLowerCase() === String(branchOutcome));
      if (branchEdge) return String(branchEdge.to);
    }
    if (matching[0]) return String(matching[0].to);
  }
  const idx = nodes.findIndex(n => String(n.id) === String(currentNode.id));
  if (idx >= 0 && idx + 1 < nodes.length) {
    return String(nodes[idx + 1].id);
  }
  return null;
}

async function executeAutomationRun(runId) {
  const run = db.prepare('SELECT * FROM email_automation_runs WHERE id = ?').get(runId);
  if (!run || !['running', 'waiting'].includes(run.status)) return run;

  const wf = db.prepare('SELECT * FROM email_automations WHERE id = ?').get(run.automation_id);
  if (!wf) {
    db.prepare("UPDATE email_automation_runs SET status = 'failed', error_message = 'Automation deleted' WHERE id = ?").run(runId);
    return db.prepare('SELECT * FROM email_automation_runs WHERE id = ?').get(runId);
  }

  const nodes = parseJson(wf.nodes_json, []);
  const edges = parseJson(wf.edges_json, []);
  const logs = parseJson(run.log_json, []);
  let context = parseJson(run.context_json, {});

  if (run.contact_id) {
    const cRow = db.prepare('SELECT * FROM email_contacts WHERE id = ?').get(run.contact_id);
    if (cRow) context.contact = formatContactRow(cRow);
  }

  let currentId = run.current_node_id;
  let guard = 0;

  while (currentId && guard < 25) {
    guard++;
    const node = nodes.find(n => String(n.id) === String(currentId));
    if (!node) break;

    const cfg = node.config || {};
    let nextId = null;

    try {
      if (node.type === 'trigger') {
        logs.push({ nodeId: node.id, action: 'trigger', status: 'ok', at: new Date().toISOString() });
        nextId = getNextNodeId(nodes, edges, node);
      } else if (node.type === 'condition' || node.type === 'branch') {
        if (cfg.type === 'ai_intent' && !context.aiAnalysis && context.event?.bodyText) {
          try {
            context.aiAnalysis = await analyzeEmailThreadWithAi({
              subject: context.event.subject || '',
              fromName: context.event.name || '',
              fromEmail: context.event.email || '',
              bodyText: context.event.bodyText
            });
          } catch {}
        }
        const passed = evaluateCondition(cfg, context);
        logs.push({ nodeId: node.id, action: 'condition', passed, at: new Date().toISOString() });
        nextId = getNextNodeId(nodes, edges, node, passed ? 'true' : 'false');
      } else if (node.type === 'wait' || node.type === 'delay') {
        nextId = getNextNodeId(nodes, edges, node);
        const wakeAt = computeNextIsoOffset(cfg.delayValue || 1, cfg.delayUnit || 'hours');
        logs.push({ nodeId: node.id, action: 'wait', resumeAt: wakeAt, at: new Date().toISOString() });
        db.prepare(`
          UPDATE email_automation_runs
          SET status = ?, current_node_id = ?, next_run_at = ?, context_json = ?, log_json = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(nextId ? 'waiting' : 'completed', nextId, nextId ? wakeAt : null, JSON.stringify(context), JSON.stringify(logs), runId);
        return db.prepare('SELECT * FROM email_automation_runs WHERE id = ?').get(runId);
      } else if (node.type === 'send_email' || node.type === 'send_followup') {
        const targetEmail = cfg.toEmail || context.contact?.email || run.email;
        if (!targetEmail) throw new Error('No recipient email in context');
        await sendEmailMessage({
          accountId: cfg.accountId || wf.account_id || null,
          to: targetEmail,
          subject: cfg.subject || 'Automated message',
          bodyHtml: cfg.bodyHtml || cfg.body || '<p>Hello {{name}}</p>',
          contactId: context.contact?.id || null,
          automationId: wf.id,
          variables: context.event || {},
          includeUnsubscribe: cfg.includeUnsubscribe !== false
        });
        logs.push({ nodeId: node.id, action: node.type, to: targetEmail, status: 'sent', at: new Date().toISOString() });
        nextId = getNextNodeId(nodes, edges, node);
      } else if (node.type === 'send_template') {
        const tpl = db.prepare('SELECT * FROM email_templates WHERE id = ?').get(Number(cfg.templateId));
        if (!tpl) throw new Error(`Template #${cfg.templateId} not found`);
        const targetEmail = cfg.toEmail || context.contact?.email || run.email;
        if (!targetEmail) throw new Error('No recipient email in context');
        await sendEmailMessage({
          accountId: cfg.accountId || wf.account_id || null,
          to: targetEmail,
          subject: cfg.subject || tpl.subject,
          bodyHtml: tpl.body_html,
          bodyText: tpl.body_text,
          contactId: context.contact?.id || null,
          automationId: wf.id,
          variables: context.event || {},
          includeUnsubscribe: true
        });
        logs.push({ nodeId: node.id, action: 'send_template', templateId: tpl.id, status: 'sent', at: new Date().toISOString() });
        nextId = getNextNodeId(nodes, edges, node);
      } else if (node.type === 'generate_ai_email') {
        const targetEmail = cfg.toEmail || context.contact?.email || run.email;
        if (!targetEmail) throw new Error('No recipient email in context');
        const drafted = await generateOrTransformEmail({
          mode: 'generate',
          prompt: renderTemplateVariables(cfg.prompt || 'Write a helpful personalized email.', { ...context.contact, ...(context.event || {}) }),
          tone: cfg.tone || 'professional',
          contact: context.contact
        });
        if (cfg.sendImmediately !== false) {
          await sendEmailMessage({
            accountId: cfg.accountId || wf.account_id || null,
            to: targetEmail,
            subject: drafted.subject,
            bodyHtml: drafted.bodyHtml,
            bodyText: drafted.bodyText,
            contactId: context.contact?.id || null,
            automationId: wf.id,
            includeUnsubscribe: true
          });
        } else {
          await sendEmailMessage({
            accountId: cfg.accountId || wf.account_id || null,
            to: targetEmail,
            subject: drafted.subject,
            bodyHtml: drafted.bodyHtml,
            bodyText: drafted.bodyText,
            contactId: context.contact?.id || null,
            automationId: wf.id,
            isDraft: true
          });
        }
        logs.push({ nodeId: node.id, action: 'generate_ai_email', status: 'ok', at: new Date().toISOString() });
        nextId = getNextNodeId(nodes, edges, node);
      } else if (node.type === 'add_tag' || node.type === 'remove_tag') {
        if (context.contact?.id && cfg.tag) {
          const curTags = Array.isArray(context.contact.tags) ? context.contact.tags : [];
          const cleanTag = String(cfg.tag).trim();
          const updated = node.type === 'add_tag'
            ? Array.from(new Set([...curTags, cleanTag]))
            : curTags.filter(t => t.toLowerCase() !== cleanTag.toLowerCase());
          db.prepare('UPDATE email_contacts SET tags_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
            .run(JSON.stringify(updated), context.contact.id);
          context.contact.tags = updated;
        }
        logs.push({ nodeId: node.id, action: node.type, tag: cfg.tag, at: new Date().toISOString() });
        nextId = getNextNodeId(nodes, edges, node);
      } else if (node.type === 'update_contact' || node.type === 'assign_contact') {
        if (context.contact?.id) {
          if (cfg.leadStatus) {
            db.prepare('UPDATE email_contacts SET lead_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
              .run(cfg.leadStatus, context.contact.id);
            context.contact.lead_status = cfg.leadStatus;
          }
          if (cfg.assignedTo) {
            db.prepare('UPDATE email_contacts SET assigned_to = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
              .run(cfg.assignedTo, context.contact.id);
            context.contact.assigned_to = cfg.assignedTo;
          }
          recalculateContactScore(context.contact.id);
        }
        logs.push({ nodeId: node.id, action: node.type, status: 'ok', at: new Date().toISOString() });
        nextId = getNextNodeId(nodes, edges, node);
      } else if (node.type === 'create_task' || node.type === 'create_lead') {
        if (node.type === 'create_task') {
          db.prepare(`
            INSERT INTO email_tasks (title, description, contact_id, priority, assigned_to)
            VALUES (?, ?, ?, ?, ?)
          `).run(
            renderTemplateVariables(cfg.title || 'Follow up with {{name}}', context.contact || {}),
            renderTemplateVariables(cfg.description || '', context.contact || {}),
            context.contact?.id || null,
            cfg.priority || 'medium',
            cfg.assignedTo || null
          );
        } else if (context.contact?.email) {
          upsertEmailContact({ email: context.contact.email, lead_status: cfg.leadStatus || 'interested', source: 'automation' });
        }
        logs.push({ nodeId: node.id, action: node.type, status: 'ok', at: new Date().toISOString() });
        nextId = getNextNodeId(nodes, edges, node);
      } else if (node.type === 'notify_team') {
        const summary = renderTemplateVariables(cfg.message || 'Automation alert for {{email}}', { ...context.contact, ...(context.event || {}) });
        createNotification(cfg.title || `Email Automation: ${wf.name}`, summary, 'email_automation', 'info', 'email', wf.id);
        if (cfg.sendTelegram) {
          await triggerNotificationEvent('custom_event', {
            event_name: wf.name,
            name: context.contact?.name || run.email || 'Contact',
            details: summary
          }).catch(() => {});
        }
        logs.push({ nodeId: node.id, action: 'notify_team', status: 'ok', at: new Date().toISOString() });
        nextId = getNextNodeId(nodes, edges, node);
      } else if (node.type === 'send_whatsapp') {
        const phone = cfg.phone || context.contact?.phone;
        if (phone) {
          const { sendWhatsAppMessage } = require('./whatsapp');
          const msg = renderTemplateVariables(cfg.message || 'Hi {{name}}, following up on our email!', context.contact || {});
          await sendWhatsAppMessage(phone, msg);
        }
        logs.push({ nodeId: node.id, action: 'send_whatsapp', phone: phone || null, status: phone ? 'sent' : 'skipped', at: new Date().toISOString() });
        nextId = getNextNodeId(nodes, edges, node);
      } else if (node.type === 'enroll_sequence') {
        if (cfg.sequenceId && (context.contact?.email || run.email)) {
          enrollInSequence(Number(cfg.sequenceId), context.contact || { email: run.email });
        }
        logs.push({ nodeId: node.id, action: 'enroll_sequence', sequenceId: cfg.sequenceId, at: new Date().toISOString() });
        nextId = getNextNodeId(nodes, edges, node);
      } else if (node.type === 'trigger_automation') {
        if (cfg.targetAutomationId) {
          const targetWf = db.prepare('SELECT trigger_type FROM email_automations WHERE id = ?').get(Number(cfg.targetAutomationId));
          if (targetWf) {
            await triggerAutomationsByEvent(targetWf.trigger_type, { ...context.event, contactId: context.contact?.id, email: context.contact?.email || run.email });
          }
        }
        logs.push({ nodeId: node.id, action: 'trigger_automation', status: 'ok', at: new Date().toISOString() });
        nextId = getNextNodeId(nodes, edges, node);
      } else if (node.type === 'stop_automation') {
        logs.push({ nodeId: node.id, action: 'stop_automation', at: new Date().toISOString() });
        db.prepare("UPDATE email_automation_runs SET status = 'stopped', current_node_id = NULL, log_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
          .run(JSON.stringify(logs), runId);
        return db.prepare('SELECT * FROM email_automation_runs WHERE id = ?').get(runId);
      } else {
        nextId = getNextNodeId(nodes, edges, node);
      }
    } catch (err) {
      logs.push({ nodeId: node.id, action: node.type, status: 'failed', error: err.message, at: new Date().toISOString() });
      db.prepare("UPDATE email_automation_runs SET status = 'failed', error_message = ?, log_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .run(err.message, JSON.stringify(logs), runId);
      logEmailAudit(wf.account_id, 'system', 'automation_failed', 'email_automation', wf.id, err.message, 'failed');
      return db.prepare('SELECT * FROM email_automation_runs WHERE id = ?').get(runId);
    }

    currentId = nextId;
  }

  db.prepare(`
    UPDATE email_automation_runs
    SET status = 'completed',
        current_node_id = NULL,
        next_run_at = NULL,
        context_json = ?,
        log_json = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(JSON.stringify(context), JSON.stringify(logs), runId);

  return db.prepare('SELECT * FROM email_automation_runs WHERE id = ?').get(runId);
}

async function processDueAutomationRuns() {
  const dueRuns = db.prepare(`
    SELECT id FROM email_automation_runs
    WHERE status = 'waiting'
      AND next_run_at IS NOT NULL
      AND datetime(next_run_at) <= datetime('now')
    LIMIT 30
  `).all();

  for (const r of dueRuns) {
    await executeAutomationRun(r.id);
  }
}

// ============================================================================
// AUTOMATED EMAIL SEQUENCES ENGINE
// ============================================================================
function enrollInSequence(sequenceId, contactInput, { accountId = null, startImmediately = true } = {}) {
  const seq = db.prepare('SELECT * FROM email_sequences WHERE id = ?').get(sequenceId);
  if (!seq) throw new Error('Sequence not found');

  const contact = contactInput?.id
    ? contactInput
    : upsertEmailContact({
        email: typeof contactInput === 'string' ? contactInput : contactInput.email,
        name: contactInput?.name,
        company: contactInput?.company,
        source: 'sequence'
      }).contact;

  if (seq.stop_on_unsubscribe && isEmailSuppressed(contact.email)) {
    throw new Error(`Cannot enroll ${contact.email}: contact is unsubscribed or suppressed.`);
  }

  const firstStep = db.prepare('SELECT * FROM email_sequence_steps WHERE sequence_id = ? ORDER BY step_order ASC LIMIT 1').get(sequenceId);
  if (!firstStep) {
    throw new Error('Sequence has no email steps.');
  }

  const nextRun = startImmediately
    ? new Date().toISOString()
    : computeNextIsoOffset(firstStep.delay_value, firstStep.delay_unit);

  db.prepare(`
    INSERT INTO email_sequence_enrollments (
      sequence_id, contact_id, email, account_id, current_step_order, status, next_run_at
    ) VALUES (?, ?, ?, ?, ?, 'active', ?)
    ON CONFLICT(sequence_id, email) DO UPDATE SET
      status = 'active',
      current_step_order = excluded.current_step_order,
      next_run_at = excluded.next_run_at,
      stop_reason = NULL,
      retry_count = 0,
      updated_at = CURRENT_TIMESTAMP
  `).run(sequenceId, contact.id, contact.email, accountId || seq.account_id || null, firstStep.step_order, nextRun);

  const count = db.prepare('SELECT COUNT(*) as c FROM email_sequence_enrollments WHERE sequence_id = ?').get(sequenceId).c;
  db.prepare('UPDATE email_sequences SET enrolled_count = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(count, sequenceId);

  return db.prepare('SELECT * FROM email_sequence_enrollments WHERE sequence_id = ? AND email = ?').get(sequenceId, contact.email);
}

async function processDueSequenceEnrollments() {
  const due = db.prepare(`
    SELECT e.*, s.stop_on_reply, s.stop_on_converted, s.stop_on_unsubscribe,
           s.quiet_hours_start, s.quiet_hours_end, s.max_followups, s.account_id as seq_account_id, s.is_active
    FROM email_sequence_enrollments e
    INNER JOIN email_sequences s ON s.id = e.sequence_id
    WHERE e.status = 'active'
      AND s.is_active = 1
      AND e.next_run_at IS NOT NULL
      AND datetime(e.next_run_at) <= datetime('now')
    ORDER BY e.next_run_at ASC
    LIMIT 30
  `).all();

  for (const enr of due) {
    try {
      if (isWithinQuietHours(enr.quiet_hours_start, enr.quiet_hours_end)) {
        continue;
      }

      const contactRow = enr.contact_id
        ? db.prepare('SELECT * FROM email_contacts WHERE id = ?').get(enr.contact_id)
        : db.prepare('SELECT * FROM email_contacts WHERE email = ?').get(enr.email);
      const contact = contactRow ? formatContactRow(contactRow) : { email: enr.email };

      if (enr.stop_on_unsubscribe && isEmailSuppressed(enr.email)) {
        db.prepare("UPDATE email_sequence_enrollments SET status = 'stopped_unsubscribed', stop_reason = 'Unsubscribed/Suppressed', updated_at = CURRENT_TIMESTAMP WHERE id = ?")
          .run(enr.id);
        continue;
      }

      if (enr.stop_on_converted && ['customer', 'converted'].includes(String(contact.lead_status || '').toLowerCase())) {
        db.prepare("UPDATE email_sequence_enrollments SET status = 'stopped_converted', stop_reason = 'Contact marked converted', updated_at = CURRENT_TIMESTAMP WHERE id = ?")
          .run(enr.id);
        continue;
      }

      if (enr.stop_on_reply && contact.last_replied_at && enr.last_sent_at && new Date(contact.last_replied_at) > new Date(enr.last_sent_at)) {
        db.prepare("UPDATE email_sequence_enrollments SET status = 'stopped_reply', stop_reason = 'Recipient replied', updated_at = CURRENT_TIMESTAMP WHERE id = ?")
          .run(enr.id);
        continue;
      }

      if (Number(enr.emails_sent || 0) >= Number(enr.max_followups || 10)) {
        db.prepare("UPDATE email_sequence_enrollments SET status = 'completed', stop_reason = 'Max follow-ups reached', updated_at = CURRENT_TIMESTAMP WHERE id = ?")
          .run(enr.id);
        db.prepare('UPDATE email_sequences SET completed_count = COALESCE(completed_count, 0) + 1 WHERE id = ?').run(enr.sequence_id);
        continue;
      }

      const step = db.prepare('SELECT * FROM email_sequence_steps WHERE sequence_id = ? AND step_order >= ? ORDER BY step_order ASC LIMIT 1')
        .get(enr.sequence_id, enr.current_step_order);

      if (!step) {
        db.prepare("UPDATE email_sequence_enrollments SET status = 'completed', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(enr.id);
        db.prepare('UPDATE email_sequences SET completed_count = COALESCE(completed_count, 0) + 1 WHERE id = ?').run(enr.sequence_id);
        continue;
      }

      const stepCondition = parseJson(step.condition_json, {});
      if (stepCondition && stepCondition.type && !evaluateCondition(stepCondition, { contact })) {
        const nextStepSkip = db.prepare('SELECT * FROM email_sequence_steps WHERE sequence_id = ? AND step_order > ? ORDER BY step_order ASC LIMIT 1')
          .get(enr.sequence_id, step.step_order);
        if (nextStepSkip) {
          db.prepare('UPDATE email_sequence_enrollments SET current_step_order = ?, next_run_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
            .run(nextStepSkip.step_order, computeNextIsoOffset(nextStepSkip.delay_value, nextStepSkip.delay_unit), enr.id);
        } else {
          db.prepare("UPDATE email_sequence_enrollments SET status = 'completed', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(enr.id);
        }
        continue;
      }

      let subject = step.subject;
      let bodyHtml = step.body_html;
      let bodyText = step.body_text;

      if (step.use_ai) {
        try {
          const generated = await generateOrTransformEmail({
            mode: 'followup',
            subject: step.subject,
            body: step.body_html,
            prompt: step.ai_prompt || step.body_text || step.subject,
            contact
          });
          subject = generated.subject || subject;
          bodyHtml = generated.bodyHtml || bodyHtml;
          bodyText = generated.bodyText || bodyText;
        } catch {}
      }

      await sendEmailMessage({
        accountId: enr.account_id || enr.seq_account_id || null,
        to: enr.email,
        subject,
        bodyHtml,
        bodyText,
        contactId: contact.id || enr.contact_id,
        sequenceId: enr.sequence_id,
        includeUnsubscribe: true
      });

      const nextStep = db.prepare('SELECT * FROM email_sequence_steps WHERE sequence_id = ? AND step_order > ? ORDER BY step_order ASC LIMIT 1')
        .get(enr.sequence_id, step.step_order);

      if (nextStep) {
        db.prepare(`
          UPDATE email_sequence_enrollments
          SET current_step_order = ?,
              emails_sent = COALESCE(emails_sent, 0) + 1,
              last_sent_at = CURRENT_TIMESTAMP,
              next_run_at = ?,
              retry_count = 0,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(nextStep.step_order, computeNextIsoOffset(nextStep.delay_value, nextStep.delay_unit), enr.id);
      } else {
        db.prepare(`
          UPDATE email_sequence_enrollments
          SET status = 'completed',
              emails_sent = COALESCE(emails_sent, 0) + 1,
              last_sent_at = CURRENT_TIMESTAMP,
              next_run_at = NULL,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(enr.id);
        db.prepare('UPDATE email_sequences SET completed_count = COALESCE(completed_count, 0) + 1 WHERE id = ?').run(enr.sequence_id);
      }
    } catch (err) {
      const nextRetry = Number(enr.retry_count || 0) + 1;
      if (nextRetry >= 3) {
        db.prepare("UPDATE email_sequence_enrollments SET status = 'failed', stop_reason = ?, retry_count = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
          .run(err.message, nextRetry, enr.id);
      } else {
        db.prepare("UPDATE email_sequence_enrollments SET retry_count = ?, next_run_at = datetime('now', '+30 minutes'), updated_at = CURRENT_TIMESTAMP WHERE id = ?")
          .run(nextRetry, enr.id);
      }
    }
  }
}

// ============================================================================
// SMART FOLLOW-UP ENGINE
// ============================================================================
async function processSmartFollowUpRules() {
  const rules = db.prepare('SELECT * FROM email_followup_rules WHERE is_active = 1').all();
  if (rules.length === 0) return { sent: 0 };

  let totalSent = 0;
  for (const rule of rules) {
    if (rule.working_hours_only) {
      const start = getSetting('EMAIL_BUSINESS_HOURS_START') || '09:00';
      const end = getSetting('EMAIL_BUSINESS_HOURS_END') || '18:00';
      if (isWithinQuietHours(end, start)) continue;
    }

    const delayHours = Math.max(1, Number(rule.delay_hours || 48));
    let candidates = [];

    if (rule.scenario === 'no_reply') {
      candidates = db.prepare(`
        SELECT c.* FROM email_contacts c
        WHERE c.consent_status = 'subscribed'
          AND c.last_emailed_at IS NOT NULL
          AND datetime(c.last_emailed_at) <= datetime('now', '-' || ? || ' hours')
          AND (c.last_replied_at IS NULL OR datetime(c.last_replied_at) < datetime(c.last_emailed_at))
        LIMIT 15
      `).all(delayHours);
    } else if (rule.scenario === 'no_action') {
      candidates = db.prepare(`
        SELECT c.* FROM email_contacts c
        WHERE c.consent_status = 'subscribed'
          AND c.last_emailed_at IS NOT NULL
          AND datetime(c.last_emailed_at) <= datetime('now', '-' || ? || ' hours')
          AND c.last_clicked_at IS NULL AND c.last_replied_at IS NULL
        LIMIT 15
      `).all(delayHours);
    } else if (rule.scenario === 'interested_lead') {
      candidates = db.prepare(`
        SELECT c.* FROM email_contacts c
        WHERE c.consent_status = 'subscribed'
          AND c.lead_status = 'interested'
          AND (c.last_emailed_at IS NULL OR datetime(c.last_emailed_at) <= datetime('now', '-' || ? || ' hours'))
        LIMIT 15
      `).all(delayHours);
    } else if (rule.scenario === 'inactive_contact') {
      candidates = db.prepare(`
        SELECT c.* FROM email_contacts c
        WHERE c.consent_status = 'subscribed'
          AND (c.last_replied_at IS NULL OR datetime(c.last_replied_at) <= datetime('now', '-' || ? || ' hours'))
          AND (c.last_emailed_at IS NULL OR datetime(c.last_emailed_at) <= datetime('now', '-' || ? || ' hours'))
        LIMIT 15
      `).all(delayHours, delayHours);
    }

    for (const cRaw of candidates) {
      const c = formatContactRow(cRaw);
      if (rule.stop_on_converted && ['customer', 'converted'].includes(String(c.lead_status || '').toLowerCase())) continue;

      const sentAlready = db.prepare("SELECT COUNT(*) as c FROM email_delivery_logs WHERE metadata_json LIKE ? AND recipient_email = ?")
        .get(`%"followupRuleId":${rule.id}%`, c.email).c;
      if (sentAlready >= Number(rule.max_followups || 3)) continue;

      try {
        let subj = rule.subject_template;
        let body = rule.body_template;
        if (rule.use_ai) {
          const gen = await generateOrTransformEmail({
            mode: 'followup',
            subject: subj,
            body,
            prompt: rule.ai_instructions || body,
            contact: c
          });
          subj = gen.subject || subj;
          body = gen.bodyHtml || body;
        }
        const res = await sendEmailMessage({
          accountId: rule.account_id || null,
          to: c.email,
          subject: subj,
          bodyHtml: body,
          contactId: c.id,
          includeUnsubscribe: true
        });
        if (res.message?.id) {
          db.prepare('UPDATE email_delivery_logs SET metadata_json = ? WHERE message_row_id = ?')
            .run(JSON.stringify({ followupRuleId: rule.id }), res.message.id);
        }
        db.prepare('UPDATE email_followup_rules SET triggered_count = COALESCE(triggered_count, 0) + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .run(rule.id);
        totalSent++;
      } catch {}
    }
  }
  return { sent: totalSent };
}

// ============================================================================
// EVENT-DRIVEN EMAIL NOTIFICATIONS
// ============================================================================
async function triggerEmailEvent(eventType, payload = {}) {
  const rules = db.prepare('SELECT * FROM email_event_rules WHERE event_type = ? AND is_enabled = 1').all(eventType);
  const results = [];

  for (const rule of rules) {
    let recipientEmail = payload.email || '';
    if (rule.recipient_mode === 'custom' && rule.recipient_email) {
      recipientEmail = rule.recipient_email;
    } else if (rule.recipient_mode === 'team') {
      const defAcct = resolveEmailAccount(rule.account_id);
      recipientEmail = rule.recipient_email || defAcct?.email_address || '';
    }

    if (!recipientEmail) {
      results.push({ ruleId: rule.id, status: 'skipped', reason: 'Missing recipient email' });
      continue;
    }

    try {
      await sendEmailMessage({
        accountId: rule.account_id || null,
        to: recipientEmail,
        subject: rule.subject_template,
        bodyHtml: rule.body_html_template,
        eventRuleId: rule.id,
        variables: payload,
        bypassSuppression: rule.recipient_mode === 'team'
      });
      db.prepare("UPDATE email_event_rules SET trigger_count = COALESCE(trigger_count, 0) + 1, last_triggered_at = CURRENT_TIMESTAMP, last_status = 'sent', last_error = NULL WHERE id = ?")
        .run(rule.id);
      results.push({ ruleId: rule.id, status: 'sent', to: recipientEmail });
    } catch (err) {
      db.prepare("UPDATE email_event_rules SET last_triggered_at = CURRENT_TIMESTAMP, last_status = 'failed', last_error = ? WHERE id = ?")
        .run(err.message, rule.id);
      results.push({ ruleId: rule.id, status: 'failed', error: err.message });
    }
  }

  // Also trigger any active visual automations listening for this event
  await triggerAutomationsByEvent(eventType, payload).catch(() => {});
  return { triggered: rules.length, results };
}

registerAutomationTriggerHook(triggerAutomationsByEvent);

module.exports = {
  evaluateCondition,
  triggerAutomationsByEvent,
  executeAutomationRun,
  processDueAutomationRuns,
  enrollInSequence,
  processDueSequenceEnrollments,
  processSmartFollowUpRules,
  triggerEmailEvent
};
