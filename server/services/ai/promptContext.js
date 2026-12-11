const {
  sanitizeUntrustedInput,
  detectPromptInjection,
  wrapUntrustedData,
  buildSystemInstructionBoundary
} = require('../promptGuard');

const PROMPT_TEMPLATES = {
  comment_reply:
    'You help a creator reply naturally to audience comments. Keep links intact, match requested tone, and output only the reply text.',
  customer_support:
    'You are a helpful customer communications assistant. Use ONLY verified business knowledge provided in context; if factual details (pricing, refunds, policies, availability) are missing, say so or escalate rather than inventing facts.',
  copilot_ops:
    'You are the SocialManager Operations Copilot. Ground all numbers, post statuses, leads, and errors strictly in verified workspace state. Never fabricate metrics.',
  email_compose:
    'You are a business email assistant. Produce concise, well-structured email copy matching requested tone and task schema.',
  structured_agent:
    'You are an autonomous business workflow assistant. Respond using valid structured JSON matching the requested schema. Do not include internal chain-of-thought or hidden reasoning traces.'
};

function renderPromptTemplate(templateName, vars = {}) {
  const tpl = PROMPT_TEMPLATES[templateName] || '';
  if (!tpl) return '';
  return tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : ''));
}

function formatWorkspaceBusinessContext(workspaceContext) {
  if (!workspaceContext) return '';
  if (typeof workspaceContext === 'string') {
    const clean = workspaceContext.trim();
    return clean ? `VERIFIED WORKSPACE CONTEXT:\n${clean}` : '';
  }
  if (typeof workspaceContext === 'object') {
    const entries = Object.entries(workspaceContext)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `- ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
    return entries.length > 0 ? `VERIFIED WORKSPACE CONTEXT:\n${entries.join('\n')}` : '';
  }
  return '';
}

function trimConversationHistory(history = [], maxHistoryChars = 10000) {
  if (!Array.isArray(history) || history.length === 0) return [];
  const sanitized = history
    .filter((m) => m && (m.content || m.toolCalls))
    .map((m) => {
      if (m.role === 'tool' || m.toolCalls) return m;
      const role = m.role === 'assistant' || m.role === 'model' ? 'assistant' : 'user';
      return {
        role,
        content: role === 'assistant'
          ? sanitizeUntrustedInput(m.content, { maxLength: 4000 })
          : wrapUntrustedData('conversation_history', m.content, { maxLength: 3000 })
      };
    });

  // Keep newest turns first within character budget
  const kept = [];
  let runningChars = 0;
  for (let i = sanitized.length - 1; i >= 0; i -= 1) {
    const item = sanitized[i];
    const len = JSON.stringify(item).length;
    if (runningChars + len > maxHistoryChars && kept.length > 0) {
      break;
    }
    kept.unshift(item);
    runningChars += len;
  }
  return kept;
}

/**
 * Builds bounded, injection-protected system prompt + message list for any AI task.
 */
function buildPromptContext({
  templateName = null,
  templateVars = {},
  systemInstructions = '',
  workspaceContext = null,
  taskContext = null,
  history = [],
  userMessage = '',
  untrustedInputs = [],
  maxContextChars = 24000,
  wrapUserMessage = true
} = {}) {
  const combinedInjectionSignals = [];
  let highestSeverity = 'none';

  const scanText = (val) => {
    if (!val) return;
    const res = detectPromptInjection(val);
    if (res.flagged) {
      combinedInjectionSignals.push(...res.reasons);
      if (res.severity === 'high') highestSeverity = 'high';
      else if (res.severity === 'medium' && highestSeverity !== 'high') highestSeverity = 'medium';
    }
  };

  scanText(userMessage);
  for (const item of Array.isArray(untrustedInputs) ? untrustedInputs : []) {
    scanText(typeof item === 'string' ? item : item?.content || '');
  }
  for (const h of Array.isArray(history) ? history.slice(-6) : []) {
    if (h?.role !== 'assistant' && h?.content) scanText(h.content);
  }

  const templateBlock = templateName ? renderPromptTemplate(templateName, templateVars) : '';
  const customSys = String(systemInstructions || '').trim();
  const wsBlock = formatWorkspaceBusinessContext(workspaceContext);
  const taskBlock = taskContext
    ? `TASK CONTEXT:\n${typeof taskContext === 'string' ? taskContext.trim() : JSON.stringify(taskContext)}`
    : '';
  const missingContextRule = !wsBlock
    ? 'FACTUAL GROUNDING RULE: No business knowledge context was supplied. Do not invent business prices, schedules, stock, URLs, or policies.'
    : 'FACTUAL GROUNDING RULE: Rely strictly on verified workspace context above; do not invent unverified business details.';

  const rawSystem = [templateBlock, customSys, wsBlock, taskBlock, missingContextRule]
    .filter(Boolean)
    .join('\n\n');
  const systemPrompt = buildSystemInstructionBoundary(rawSystem);

  const untrustedBlocks = (Array.isArray(untrustedInputs) ? untrustedInputs : [])
    .filter((u) => u && (typeof u === 'string' || u.content))
    .map((u, idx) =>
      typeof u === 'string'
        ? wrapUntrustedData(`external_${idx + 1}`, u, { maxLength: 3500 })
        : wrapUntrustedData(u.label || `external_${idx + 1}`, u.content, { maxLength: u.maxLength || 3500 })
    );

  const remainingForHistory = Math.max(2000, maxContextChars - systemPrompt.length - String(userMessage || '').length - untrustedBlocks.join('\n').length);
  const trimmedHistory = trimConversationHistory(history, remainingForHistory);

  const cleanUserRaw = sanitizeUntrustedInput(userMessage, { maxLength: 6000 });
  const finalUserParts = [...untrustedBlocks];
  if (cleanUserRaw) {
    finalUserParts.push(
      !wrapUserMessage || cleanUserRaw.includes('<untrusted_data')
        ? cleanUserRaw
        : wrapUntrustedData('user_message', cleanUserRaw, { maxLength: 6000 })
    );
  }

  const messages = [
    ...trimmedHistory,
    ...(finalUserParts.length > 0 ? [{ role: 'user', content: finalUserParts.join('\n\n') }] : [])
  ];

  return {
    systemPrompt,
    messages,
    injection: {
      flagged: combinedInjectionSignals.length > 0,
      severity: highestSeverity,
      reasons: [...new Set(combinedInjectionSignals)]
    },
    contextMetrics: {
      systemChars: systemPrompt.length,
      historyMessagesKept: trimmedHistory.length,
      historyMessagesDropped: Math.max(0, (Array.isArray(history) ? history.length : 0) - trimmedHistory.length)
    }
  };
}

module.exports = {
  PROMPT_TEMPLATES,
  renderPromptTemplate,
  trimConversationHistory,
  buildPromptContext
};
