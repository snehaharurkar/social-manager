const { z } = require('zod');
const { detectPromptInjection, sanitizeUntrustedInput } = require('./promptGuard');

const RISK_LEVELS = [
  'READ',
  'DRAFT',
  'INTERNAL_MUTATION',
  'OUTBOUND_MESSAGE',
  'BULK_CAMPAIGN',
  'VOICE_CALL',
  'ADMIN_CONFIGURATION',
  'DESTRUCTIVE'
];

const EXECUTION_MODES = [
  'DRY_RUN',
  'MANUAL',
  'APPROVAL_REQUIRED',
  'AUTONOMOUS'
];

function schemaToJsonSchema(zodSchema) {
  if (!zodSchema) return { type: 'object', properties: {} };
  try {
    return z.toJSONSchema(zodSchema, { unrepresentable: 'any' });
  } catch {
    return { type: 'object', properties: {} };
  }
}

/**
 * Recursively scans validated string parameters for high-severity prompt injection payloads.
 */
function scanToolInputStrings(value, path = '$', findings = []) {
  if (typeof value === 'string') {
    const clean = sanitizeUntrustedInput(value, { maxLength: 16000 });
    const inj = detectPromptInjection(clean);
    if (inj.severity === 'high') {
      findings.push({ path, reasons: inj.reasons });
    }
    return findings;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => scanToolInputStrings(item, `${path}[${idx}]`, findings));
    return findings;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      scanToolInputStrings(v, `${path}.${k}`, findings);
    }
  }
  return findings;
}

function validateToolInput(tool, rawInput, { allowPromptLikeContent = true } = {}) {
  const candidate = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
  const parsed = tool.inputSchema.safeParse(candidate);

  if (!parsed.success) {
    const issues = (parsed.error?.issues || []).map((iss) => {
      const loc = Array.isArray(iss.path) && iss.path.length > 0 ? iss.path.join('.') : '$';
      return `${loc}: ${iss.message}`;
    });
    return {
      valid: false,
      errors: issues.length > 0 ? issues : ['Invalid tool input arguments'],
      data: null
    };
  }

  // Enforce strict prompt-injection boundary unless explicitly passive draft/email content tool where content stays boundary-wrapped
  const findings = scanToolInputStrings(parsed.data);
  if (findings.length > 0 && !allowPromptLikeContent) {
    return {
      valid: false,
      errors: findings.map((f) => `Prompt injection boundary violation at ${f.path}: ${f.reasons.join(', ')}`),
      data: null,
      injectionBlocked: true
    };
  }

  return {
    valid: true,
    errors: [],
    data: parsed.data,
    injectionSignals: findings
  };
}

function validateToolOutput(tool, output) {
  if (!tool.outputSchema) return { valid: true, data: output };
  const parsed = tool.outputSchema.safeParse(output);
  if (!parsed.success) {
    return {
      valid: false,
      errors: (parsed.error?.issues || []).map((i) => `${(i.path || []).join('.') || '$'}: ${i.message}`),
      data: output
    };
  }
  return { valid: true, errors: [], data: parsed.data };
}

// Reusable Zod building blocks
const nonEmptyId = z.union([z.string().trim().min(1).max(160), z.number().int().positive()]);
const optionalLimit = z.number().int().min(1).max(200).optional().default(50);

module.exports = {
  z,
  RISK_LEVELS,
  EXECUTION_MODES,
  nonEmptyId,
  optionalLimit,
  schemaToJsonSchema,
  validateToolInput,
  validateToolOutput,
  scanToolInputStrings
};
