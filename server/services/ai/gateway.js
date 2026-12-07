const crypto = require('node:crypto');
const { query, queryOne, execute } = require('../../config/postgres');
const { getSetting } = require('../../db');
const { getCurrentWorkspaceId } = require('../requestContext');
const { SECRET_SETTING_KEYS, sanitizeForLogs } = require('../cryptoVault');
const { guardAiOutput } = require('../promptGuard');
const { consumeRateLimit } = require('../../middleware/security');
const {
  PROVIDER_CATALOG,
  DEFAULT_FALLBACK_ORDER,
  estimateTokensFromText,
  estimateCostUsd
} = require('./pricing');
const {
  AiProviderError,
  invokeProviderAdapter,
  probeProviderHealth
} = require('./adapters');
const { buildPromptContext } = require('./promptContext');
const { executeToolCallingLoop, validateJsonSchemaValue } = require('./toolRuntime');

class AiBudgetExceededError extends Error {
  constructor(message, { code = 'BUDGET_EXCEEDED', statusCode = 429, details = {} } = {}) {
    super(message);
    this.name = 'AiBudgetExceededError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

// Active in-flight requests for cancellation by requestId + workspaceId
const activeRequests = new Map();

function sleep(ms, signal = null) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason || new Error('Aborted during retry backoff'));
    };
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        reject(signal.reason || new Error('Aborted during retry backoff'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

async function collectRuntimeSensitiveValues(workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const values = [];
  for (const k of SECRET_SETTING_KEYS) {
    try {
      const v = await getSetting(k, wsId);
      if (v && String(v).trim().length >= 8) {
        values.push(String(v).trim());
      }
    } catch {}
  }
  for (const envKey of ['SOCIALMANAGER_MASTER_KEY', 'AUTH_JWT_SECRET', 'OAUTH_STATE_SECRET']) {
    if (process.env[envKey] && String(process.env[envKey]).trim().length >= 8) {
      values.push(String(process.env[envKey]).trim());
    }
  }
  return values;
}

function parseJsonArraySetting(raw, fallback) {
  if (Array.isArray(raw)) return raw.map((s) => String(s).trim().toLowerCase()).filter(Boolean);
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map((s) => String(s).trim().toLowerCase()).filter(Boolean);
    } catch {
      return raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    }
  }
  return fallback;
}

async function getWorkspaceAiBudget(workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  let row = null;
  try {
    row = await queryOne('SELECT * FROM ai_workspace_budgets WHERE workspace_id = $1', [wsId]);
  } catch {}

  const settingDaily = await getSetting('AI_DAILY_BUDGET_USD', wsId).catch(() => null);
  const settingMonthly = await getSetting('AI_MONTHLY_BUDGET_USD', wsId).catch(() => null);
  const settingFallback = await getSetting('AI_FALLBACK_ORDER', wsId).catch(() => null);
  const settingProvider = await getSetting('AI_PROVIDER', wsId).catch(() => null);

  return {
    workspaceId: wsId,
    defaultProvider: String(row?.default_provider || settingProvider || 'auto').trim().toLowerCase(),
    fallbackOrder: parseJsonArraySetting(row?.fallback_order ?? settingFallback, DEFAULT_FALLBACK_ORDER),
    dailyLimitUsd: Number(row?.daily_limit_usd ?? (settingDaily || 10)),
    monthlyLimitUsd: Number(row?.monthly_limit_usd ?? (settingMonthly || 200)),
    dailyTokenLimit: Number(row?.daily_token_limit ?? 2000000),
    monthlyTokenLimit: Number(row?.monthly_token_limit ?? 30000000),
    maxRequestsPerMinute: Number(row?.max_requests_per_minute ?? (process.env.RATE_LIMIT_AI_MAX || 60)),
    enforceHardLimit: row?.enforce_hard_limit !== undefined ? Boolean(row.enforce_hard_limit) : true
  };
}

async function updateWorkspaceAiBudget(workspaceId, patch = {}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const current = await getWorkspaceAiBudget(wsId);

  const next = {
    defaultProvider: String(patch.defaultProvider ?? current.defaultProvider).trim().toLowerCase() || 'auto',
    fallbackOrder: Array.isArray(patch.fallbackOrder) && patch.fallbackOrder.length > 0
      ? patch.fallbackOrder.map((s) => String(s).trim().toLowerCase()).filter((p) => PROVIDER_CATALOG[p])
      : current.fallbackOrder,
    dailyLimitUsd: Math.max(0, Number(patch.dailyLimitUsd ?? current.dailyLimitUsd)),
    monthlyLimitUsd: Math.max(0, Number(patch.monthlyLimitUsd ?? current.monthlyLimitUsd)),
    dailyTokenLimit: Math.max(0, Math.round(Number(patch.dailyTokenLimit ?? current.dailyTokenLimit))),
    monthlyTokenLimit: Math.max(0, Math.round(Number(patch.monthlyTokenLimit ?? current.monthlyTokenLimit))),
    maxRequestsPerMinute: Math.max(1, Math.round(Number(patch.maxRequestsPerMinute ?? current.maxRequestsPerMinute))),
    enforceHardLimit: patch.enforceHardLimit !== undefined ? Boolean(patch.enforceHardLimit) : current.enforceHardLimit
  };

  await execute(
    `INSERT INTO ai_workspace_budgets (
      workspace_id, default_provider, fallback_order, daily_limit_usd, monthly_limit_usd,
      daily_token_limit, monthly_token_limit, max_requests_per_minute, enforce_hard_limit, updated_at
    ) VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7,$8,$9,NOW())
    ON CONFLICT (workspace_id) DO UPDATE SET
      default_provider = EXCLUDED.default_provider,
      fallback_order = EXCLUDED.fallback_order,
      daily_limit_usd = EXCLUDED.daily_limit_usd,
      monthly_limit_usd = EXCLUDED.monthly_limit_usd,
      daily_token_limit = EXCLUDED.daily_token_limit,
      monthly_token_limit = EXCLUDED.monthly_token_limit,
      max_requests_per_minute = EXCLUDED.max_requests_per_minute,
      enforce_hard_limit = EXCLUDED.enforce_hard_limit,
      updated_at = NOW()`,
    [
      wsId,
      next.defaultProvider,
      JSON.stringify(next.fallbackOrder.length > 0 ? next.fallbackOrder : DEFAULT_FALLBACK_ORDER),
      next.dailyLimitUsd,
      next.monthlyLimitUsd,
      next.dailyTokenLimit,
      next.monthlyTokenLimit,
      next.maxRequestsPerMinute,
      next.enforceHardLimit
    ]
  );

  return next;
}

async function resolveWorkspaceAiConfig(workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const [
    geminiKey,
    openAiKey,
    anthropicKey,
    groqKey,
    customKey,
    localKey,
    aiBaseUrl,
    groqBaseUrl,
    customBaseUrl,
    localBaseUrl,
    aiModel,
    geminiModel,
    anthropicModel,
    groqModel,
    customModel,
    localModel,
    budget
  ] = await Promise.all([
    getSetting('GEMINI_API_KEY', wsId),
    getSetting('OPENAI_API_KEY', wsId),
    getSetting('ANTHROPIC_API_KEY', wsId),
    getSetting('GROQ_API_KEY', wsId),
    getSetting('CUSTOM_AI_API_KEY', wsId),
    getSetting('LOCAL_AI_API_KEY', wsId),
    getSetting('AI_BASE_URL', wsId),
    getSetting('GROQ_BASE_URL', wsId),
    getSetting('CUSTOM_AI_BASE_URL', wsId),
    getSetting('LOCAL_AI_BASE_URL', wsId),
    getSetting('AI_MODEL', wsId),
    getSetting('GEMINI_MODEL', wsId),
    getSetting('ANTHROPIC_MODEL', wsId),
    getSetting('GROQ_MODEL', wsId),
    getSetting('CUSTOM_AI_MODEL', wsId),
    getSetting('LOCAL_AI_MODEL', wsId),
    getWorkspaceAiBudget(wsId)
  ]);

  const providers = {
    gemini: {
      configured: Boolean(String(geminiKey || '').trim()),
      apiKey: String(geminiKey || '').trim(),
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      defaultModel: String(geminiModel || PROVIDER_CATALOG.gemini.defaultModel).trim()
    },
    openai: {
      configured: Boolean(String(openAiKey || '').trim()),
      apiKey: String(openAiKey || '').trim(),
      baseUrl: String(aiBaseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, ''),
      defaultModel: String(aiModel || PROVIDER_CATALOG.openai.defaultModel).trim()
    },
    anthropic: {
      configured: Boolean(String(anthropicKey || '').trim()),
      apiKey: String(anthropicKey || '').trim(),
      baseUrl: 'https://api.anthropic.com/v1',
      defaultModel: String(anthropicModel || PROVIDER_CATALOG.anthropic.defaultModel).trim()
    },
    groq: {
      configured: Boolean(String(groqKey || '').trim()),
      apiKey: String(groqKey || '').trim(),
      baseUrl: String(groqBaseUrl || 'https://api.groq.com/openai/v1').trim().replace(/\/+$/, ''),
      defaultModel: String(groqModel || PROVIDER_CATALOG.groq.defaultModel).trim()
    },
    openai_compatible: {
      configured: Boolean(String(customBaseUrl || '').trim() && String(customKey || openAiKey || '').trim()),
      apiKey: String(customKey || openAiKey || '').trim(),
      baseUrl: String(customBaseUrl || '').trim().replace(/\/+$/, ''),
      defaultModel: String(customModel || aiModel || PROVIDER_CATALOG.openai_compatible.defaultModel).trim()
    },
    local: {
      configured: Boolean(String(localBaseUrl || '').trim()),
      apiKey: String(localKey || '').trim(),
      baseUrl: String(localBaseUrl || '').trim().replace(/\/+$/, ''),
      defaultModel: String(localModel || PROVIDER_CATALOG.local.defaultModel).trim()
    }
  };

  return { workspaceId: wsId, providers, budget };
}

async function getAvailableAiProviders(workspaceId = null) {
  const cfg = await resolveWorkspaceAiConfig(workspaceId);
  const p = cfg.providers;
  const configuredProviders = Object.entries(p)
    .filter(([, v]) => v.configured)
    .map(([k]) => k);

  return {
    geminiConfigured: p.gemini.configured,
    openAiConfigured: p.openai.configured,
    anthropicConfigured: p.anthropic.configured,
    groqConfigured: p.groq.configured,
    openaiCompatibleConfigured: p.openai_compatible.configured,
    localConfigured: p.local.configured,
    anyConfigured: configuredProviders.length > 0,
    configuredProviders,
    defaultProvider: cfg.budget.defaultProvider,
    fallbackOrder: cfg.budget.fallbackOrder,
    aiBaseUrl: p.openai.baseUrl,
    aiModel: p.openai.defaultModel,
    catalog: PROVIDER_CATALOG
  };
}

async function getWorkspaceAiUsageSummary(workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const budget = await getWorkspaceAiBudget(wsId);

  let dailyRow = null;
  let monthlyRow = null;
  let byProvider = [];
  try {
    dailyRow = await queryOne(
      `SELECT COUNT(*)::int AS requests,
              COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
              COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
              COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
              COALESCE(SUM(estimated_cost_usd), 0)::float AS cost_usd
       FROM ai_usage_logs
       WHERE workspace_id = $1
         AND created_at >= DATE_TRUNC('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
         AND status IN ('success', 'tool_calls')`,
      [wsId]
    );
    monthlyRow = await queryOne(
      `SELECT COUNT(*)::int AS requests,
              COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
              COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
              COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
              COALESCE(SUM(estimated_cost_usd), 0)::float AS cost_usd
       FROM ai_usage_logs
       WHERE workspace_id = $1
         AND created_at >= DATE_TRUNC('month', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
         AND status IN ('success', 'tool_calls')`,
      [wsId]
    );
    byProvider = await query(
      `SELECT provider,
              COUNT(*)::int AS requests,
              COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
              COALESCE(SUM(estimated_cost_usd), 0)::float AS cost_usd,
              COALESCE(SUM(CASE WHEN status IN ('error', 'timeout') THEN 1 ELSE 0 END), 0)::int AS errors
       FROM ai_usage_logs
       WHERE workspace_id = $1
         AND created_at >= DATE_TRUNC('month', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
       GROUP BY provider
       ORDER BY cost_usd DESC`,
      [wsId]
    );
  } catch {}

  return {
    workspaceId: wsId,
    budget,
    daily: {
      requests: Number(dailyRow?.requests || 0),
      inputTokens: Number(dailyRow?.input_tokens || 0),
      outputTokens: Number(dailyRow?.output_tokens || 0),
      totalTokens: Number(dailyRow?.total_tokens || 0),
      costUsd: Number(Number(dailyRow?.cost_usd || 0).toFixed(6))
    },
    monthly: {
      requests: Number(monthlyRow?.requests || 0),
      inputTokens: Number(monthlyRow?.input_tokens || 0),
      outputTokens: Number(monthlyRow?.output_tokens || 0),
      totalTokens: Number(monthlyRow?.total_tokens || 0),
      costUsd: Number(Number(monthlyRow?.cost_usd || 0).toFixed(6))
    },
    byProvider
  };
}

async function recordUsageLog({
  requestId,
  workspaceId,
  taskType = 'completion',
  provider = 'none',
  model = 'none',
  status = 'success',
  inputTokens = 0,
  outputTokens = 0,
  totalTokens = 0,
  estimatedCostUsd = 0,
  latencyMs = 0,
  toolCallsCount = 0,
  attemptsCount = 1,
  errorCode = null,
  errorMessage = null
}) {
  try {
    const cleanErr = errorMessage ? sanitizeForLogs(String(errorMessage)).slice(0, 400) : null;
    await execute(
      `INSERT INTO ai_usage_logs (
         request_id, workspace_id, task_type, provider, model, status,
         input_tokens, output_tokens, total_tokens, estimated_cost_usd,
         latency_ms, tool_calls_count, attempts_count, error_code, error_message
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        String(requestId || crypto.randomUUID()),
        workspaceId,
        String(taskType || 'completion').slice(0, 80),
        String(provider || 'none').slice(0, 48),
        String(model || 'none').slice(0, 120),
        String(status || 'success').slice(0, 32),
        Math.max(0, Math.round(Number(inputTokens || 0))),
        Math.max(0, Math.round(Number(outputTokens || 0))),
        Math.max(0, Math.round(Number(totalTokens || 0))),
        Number(estimatedCostUsd || 0),
        Math.max(0, Math.round(Number(latencyMs || 0))),
        Math.max(0, Math.round(Number(toolCallsCount || 0))),
        Math.max(1, Math.round(Number(attemptsCount || 1))),
        errorCode ? String(errorCode).slice(0, 48) : null,
        cleanErr
      ]
    );
  } catch (err) {
    console.warn('[AI Telemetry] Failed to persist usage log:', err.message);
  }
}

async function updateProviderHealth(workspaceId, provider, { ok, status = null, latencyMs = 0, error = null }) {
  try {
    const nextStatus = status || (ok ? 'healthy' : 'down');
    const cleanErr = error ? sanitizeForLogs(String(error)).slice(0, 300) : null;
    await execute(
      `INSERT INTO ai_provider_health (
         workspace_id, provider, status, last_checked_at, last_success_at, last_error_at,
         consecutive_failures, avg_latency_ms, last_error
       ) VALUES (
         $1, $2, $3, NOW(),
         CASE WHEN $4 THEN NOW() ELSE NULL END,
         CASE WHEN $4 THEN NULL ELSE NOW() END,
         CASE WHEN $4 THEN 0 ELSE 1 END,
         $5, $6
       )
       ON CONFLICT (workspace_id, provider) DO UPDATE SET
         status = EXCLUDED.status,
         last_checked_at = NOW(),
         last_success_at = CASE WHEN $4 THEN NOW() ELSE ai_provider_health.last_success_at END,
         last_error_at = CASE WHEN $4 THEN ai_provider_health.last_error_at ELSE NOW() END,
         consecutive_failures = CASE WHEN $4 THEN 0 ELSE ai_provider_health.consecutive_failures + 1 END,
         avg_latency_ms = CASE
           WHEN ai_provider_health.avg_latency_ms = 0 THEN $5
           ELSE ((ai_provider_health.avg_latency_ms * 3) + $5) / 4
         END,
         last_error = CASE WHEN $4 THEN NULL ELSE EXCLUDED.last_error END`,
      [workspaceId, provider, nextStatus, Boolean(ok), Math.max(0, Math.round(Number(latencyMs || 0))), cleanErr]
    );
  } catch {}
}

async function checkAiProviderHealth(workspaceId = null, { provider = null, fetchImpl = null } = {}) {
  const cfg = await resolveWorkspaceAiConfig(workspaceId);
  const wsId = cfg.workspaceId;
  const targets = provider
    ? [String(provider).toLowerCase()]
    : Object.keys(PROVIDER_CATALOG);

  const results = [];
  for (const p of targets) {
    const provCfg = cfg.providers[p];
    if (!provCfg || !provCfg.configured) {
      results.push({ provider: p, status: 'unconfigured', ok: false, latencyMs: 0, error: 'Not configured' });
      continue;
    }
    const probe = await probeProviderHealth({ provider: p, config: provCfg, workspaceId: wsId, fetchImpl });
    await updateProviderHealth(wsId, p, probe);
    results.push(probe);
  }
  return results;
}

function buildProviderChain(cfg, preferredProvider = 'auto', explicitFallbackOrder = null) {
  const pref = String(preferredProvider || cfg.budget.defaultProvider || 'auto').trim().toLowerCase();
  const baseOrder = Array.isArray(explicitFallbackOrder) && explicitFallbackOrder.length > 0
    ? explicitFallbackOrder
    : (cfg.budget.fallbackOrder || DEFAULT_FALLBACK_ORDER);

  const rawList = [];
  if (pref && pref !== 'auto' && cfg.providers[pref]) {
    rawList.push(pref);
  }
  for (const p of baseOrder) {
    if (!rawList.includes(p)) rawList.push(p);
  }
  for (const p of DEFAULT_FALLBACK_ORDER) {
    if (!rawList.includes(p)) rawList.push(p);
  }

  return rawList.filter((p) => cfg.providers[p]?.configured);
}

function resolveModelForProvider(provider, cfg, preferredProvider, preferredModel) {
  const prefModel = String(preferredModel || '').trim();
  const prefProv = String(preferredProvider || '').trim().toLowerCase();
  const providerSupportsPreferredModel = PROVIDER_CATALOG[provider]?.models.includes(prefModel);
  if (
    prefModel
    && (prefProv === provider || ((prefProv === '' || prefProv === 'auto') && providerSupportsPreferredModel))
  ) {
    return prefModel;
  }
  return cfg.providers[provider]?.defaultModel || PROVIDER_CATALOG[provider]?.defaultModel || 'gpt-4o-mini';
}

function stripPrivateReasoningFields(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(stripPrivateReasoningFields);
  const clean = {};
  for (const [k, v] of Object.entries(obj)) {
    if (/^(thinking|reasoning|chain_of_thought|internal_reasoning|private_notes|_thought)$/i.test(k)) {
      continue;
    }
    clean[k] = stripPrivateReasoningFields(v);
  }
  return clean;
}

function parseJsonSafe(rawText) {
  if (!rawText) return null;
  const cleaned = String(rawText)
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {}
    }
    return null;
  }
}

async function enforceWorkspaceBudgetAndRate(wsId, cfg) {
  const rateDecision = await consumeRateLimit({
    bucketKey: `ai_gateway:${wsId}`,
    category: 'ai_gateway',
    workspaceId: wsId,
    windowMs: 60_000,
    maxRequests: cfg.budget.maxRequestsPerMinute || 60
  });
  if (!rateDecision.allowed) {
    throw new AiBudgetExceededError('Workspace AI rate limit exceeded. Please retry after cooldown.', {
      code: 'RATE_LIMITED',
      statusCode: 429,
      details: rateDecision
    });
  }

  const summary = await getWorkspaceAiUsageSummary(wsId);
  const b = cfg.budget;
  if (b.enforceHardLimit) {
    if (b.dailyLimitUsd > 0 && summary.daily.costUsd >= b.dailyLimitUsd) {
      throw new AiBudgetExceededError(
        `Daily AI spend budget reached ($${summary.daily.costUsd.toFixed(4)} / $${b.dailyLimitUsd.toFixed(2)}).`,
        { code: 'BUDGET_EXCEEDED', statusCode: 429, details: { period: 'daily', ...summary.daily, limitUsd: b.dailyLimitUsd } }
      );
    }
    if (b.monthlyLimitUsd > 0 && summary.monthly.costUsd >= b.monthlyLimitUsd) {
      throw new AiBudgetExceededError(
        `Monthly AI spend budget reached ($${summary.monthly.costUsd.toFixed(4)} / $${b.monthlyLimitUsd.toFixed(2)}).`,
        { code: 'BUDGET_EXCEEDED', statusCode: 429, details: { period: 'monthly', ...summary.monthly, limitUsd: b.monthlyLimitUsd } }
      );
    }
    if (b.dailyTokenLimit > 0 && summary.daily.totalTokens >= b.dailyTokenLimit) {
      throw new AiBudgetExceededError(
        `Daily AI token quota reached (${summary.daily.totalTokens} / ${b.dailyTokenLimit}).`,
        { code: 'BUDGET_EXCEEDED', statusCode: 429, details: { period: 'daily_tokens', ...summary.daily, limitTokens: b.dailyTokenLimit } }
      );
    }
    if (b.monthlyTokenLimit > 0 && summary.monthly.totalTokens >= b.monthlyTokenLimit) {
      throw new AiBudgetExceededError(
        `Monthly AI token quota reached (${summary.monthly.totalTokens} / ${b.monthlyTokenLimit}).`,
        { code: 'BUDGET_EXCEEDED', statusCode: 429, details: { period: 'monthly_tokens', ...summary.monthly, limitTokens: b.monthlyTokenLimit } }
      );
    }
  }
}

async function invokeSingleTurnWithFailover({
  requestId,
  wsId,
  cfg,
  systemPrompt,
  messages,
  tools,
  toolChoice,
  preferredProvider,
  preferredModel,
  fallbackOrder,
  temperature,
  maxTokens,
  responseMimeType,
  timeoutMs,
  maxRetries,
  retryBackoffMs,
  taskType,
  combinedController,
  fetchImpl
}) {
  const chain = buildProviderChain(cfg, preferredProvider, fallbackOrder);
  if (chain.length === 0) {
    throw new AiProviderError('No AI providers are configured for this workspace.', {
      provider: 'none',
      statusCode: 400,
      code: 'NO_PROVIDER_CONFIGURED',
      retryable: false
    });
  }

  let totalAttempts = 0;
  let lastError = null;
  const startedAll = Date.now();

  for (let pIdx = 0; pIdx < chain.length; pIdx += 1) {
    const provider = chain[pIdx];
    const provCfg = cfg.providers[provider];
    const model = resolveModelForProvider(provider, cfg, preferredProvider, preferredModel);

    for (let retryIdx = 0; retryIdx <= maxRetries; retryIdx += 1) {
      if (combinedController.signal.aborted) {
        throw new AiProviderError('AI request was cancelled', {
          provider,
          statusCode: 499,
          code: 'ABORTED',
          retryable: false
        });
      }

      totalAttempts += 1;
      const attemptController = new AbortController();
      const timeoutTimer = timeoutMs > 0
        ? setTimeout(() => attemptController.abort(new DOMException(`Provider ${provider} timed out after ${timeoutMs}ms`, 'TimeoutError')), timeoutMs)
        : null;

      const onParentAbort = () => attemptController.abort(combinedController.signal.reason || new Error('Cancelled'));
      combinedController.signal.addEventListener('abort', onParentAbort, { once: true });

      const attemptStart = Date.now();
      try {
        const res = await invokeProviderAdapter({
          provider,
          model,
          apiKey: provCfg.apiKey,
          baseUrl: provCfg.baseUrl,
          systemPrompt,
          messages,
          tools,
          toolChoice,
          temperature,
          maxTokens,
          responseMimeType,
          signal: attemptController.signal,
          workspaceId: wsId,
          fetchImpl
        });

        const latencyMs = Date.now() - attemptStart;
        const estimatedCostUsd = estimateCostUsd(provider, res.model || model, res.usage.inputTokens, res.usage.outputTokens);
        await updateProviderHealth(wsId, provider, { ok: true, latencyMs });
        await recordUsageLog({
          requestId,
          workspaceId: wsId,
          taskType,
          provider,
          model: res.model || model,
          status: res.toolCalls?.length ? 'tool_calls' : 'success',
          inputTokens: res.usage.inputTokens,
          outputTokens: res.usage.outputTokens,
          totalTokens: res.usage.totalTokens,
          estimatedCostUsd,
          latencyMs,
          toolCallsCount: res.toolCalls?.length || 0,
          attemptsCount: totalAttempts
        });

        return {
          ...res,
          usage: {
            ...res.usage,
            estimatedCostUsd
          },
          metadata: {
            provider,
            model: res.model || model,
            attempts: totalAttempts,
            latencyMs: Date.now() - startedAll,
            fallbackUsed: pIdx > 0
          }
        };
      } catch (err) {
        const mapped = err instanceof AiProviderError
          ? err
          : new AiProviderError(err?.message || 'AI error', { provider, code: 'PROVIDER_ERROR', retryable: false });
        lastError = mapped;

        const latencyMs = Date.now() - attemptStart;
        const isAborted = mapped.code === 'ABORTED' || combinedController.signal.aborted;
        const logStatus = isAborted ? 'aborted' : mapped.code === 'TIMEOUT' ? 'timeout' : 'error';

        await updateProviderHealth(wsId, provider, { ok: false, latencyMs, error: mapped.message });
        await recordUsageLog({
          requestId,
          workspaceId: wsId,
          taskType,
          provider,
          model,
          status: logStatus,
          latencyMs,
          attemptsCount: totalAttempts,
          errorCode: mapped.code,
          errorMessage: mapped.message
        });

        if (isAborted) {
          throw mapped;
        }
        if (mapped.retryable && retryIdx < maxRetries) {
          const backoff = retryBackoffMs * Math.pow(2, retryIdx);
          await sleep(backoff, combinedController.signal);
          continue;
        }
        break; // Move to next fallback provider
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        combinedController.signal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  throw lastError || new AiProviderError('All AI providers failed', { provider: 'none', code: 'ALL_FAILED' });
}

/**
 * Cancels an active in-flight AI request belonging to `workspaceId`.
 */
function cancelAiRequest(requestId, workspaceId = null) {
  const entry = activeRequests.get(String(requestId || ''));
  if (!entry) return { cancelled: false, requestId, reason: 'Request not found or already completed' };
  if (workspaceId && String(entry.workspaceId) !== String(workspaceId)) {
    throw new Error('Access denied: cannot cancel AI request belonging to another workspace.');
  }
  entry.controller.abort(new Error(`Cancelled request ${requestId}`));
  return { cancelled: true, requestId };
}

/**
 * Unified Phase 2.1 AI Runtime entrypoint supporting:
 * - Multi-provider routing, automatic fallback, retries with backoff, timeouts & cancellation
 * - Budget & rate-limit enforcement
 * - Native tool-calling & multi-turn tool loop
 * - Structured validated outputs & secret scrubbing
 */
async function runAiTask({
  requestId = crypto.randomUUID(),
  workspaceId = null,
  taskType = 'completion',
  templateName = null,
  templateVars = {},
  systemPrompt = '',
  systemInstructions = '',
  workspaceContext = null,
  taskContext = null,
  history = [],
  userMessage = '',
  untrustedInputs = [],
  maxContextChars = 24000,
  wrapUserMessage = true,
  blockOnHighInjection = true,
  preferredProvider = 'auto',
  preferredModel = '',
  fallbackOrder = null,
  temperature = 0.6,
  maxTokens = 700,
  responseMimeType = null,
  responseSchema = null,
  tools = [],
  toolChoice = null,
  toolExecutor = null,
  maxToolRounds = 5,
  timeoutMs = Number(process.env.AI_REQUEST_TIMEOUT_MS || 30000),
  maxRetries = 1,
  retryBackoffMs = 200,
  signal = null,
  fetchImpl = null,
  throwOnBudgetError = true
} = {}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const mergedSys = [systemPrompt, systemInstructions].filter(Boolean).join('\n\n');

  const promptCtx = buildPromptContext({
    templateName,
    templateVars,
    systemInstructions: mergedSys,
    workspaceContext,
    taskContext,
    history,
    userMessage,
    untrustedInputs,
    maxContextChars,
    wrapUserMessage
  });

  if (blockOnHighInjection && promptCtx.injection.severity === 'high') {
    await recordUsageLog({
      requestId,
      workspaceId: wsId,
      taskType,
      provider: 'guard',
      model: 'prompt_guard',
      status: 'blocked',
      errorCode: 'PROMPT_INJECTION_BLOCKED',
      errorMessage: `Blocked reasons: ${promptCtx.injection.reasons.join(', ')}`
    });
    return {
      requestId,
      status: 'blocked',
      result: null,
      reply: '',
      confidence: 0,
      toolCalls: [],
      toolResults: [],
      errors: [`Blocked high-severity prompt injection: ${promptCtx.injection.reasons.join(', ')}`],
      metadata: {
        provider: 'guard',
        model: 'prompt_guard',
        taskType,
        workspaceId: wsId,
        attempts: 0,
        rounds: 0,
        latencyMs: 0,
        fallbackUsed: false,
        injection: promptCtx.injection,
        contextMetrics: promptCtx.contextMetrics
      },
      provider: 'guard',
      model: 'prompt_guard',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0 }
    };
  }

  const cfg = await resolveWorkspaceAiConfig(wsId);

  try {
    await enforceWorkspaceBudgetAndRate(wsId, cfg);
  } catch (err) {
    if (err instanceof AiBudgetExceededError) {
      await recordUsageLog({
        requestId,
        workspaceId: wsId,
        taskType,
        provider: preferredProvider || cfg.budget.defaultProvider || 'auto',
        model: preferredModel || 'budget_gate',
        status: err.code === 'RATE_LIMITED' ? 'rate_limited' : 'budget_blocked',
        errorCode: err.code,
        errorMessage: err.message
      });
    }
    if (throwOnBudgetError) throw err;
    return {
      requestId,
      status: 'budget_exceeded',
      result: null,
      reply: '',
      confidence: null,
      toolCalls: [],
      toolResults: [],
      errors: [err.message],
      metadata: { provider: 'budget', model: 'none', taskType, workspaceId: wsId, attempts: 0, rounds: 0, latencyMs: 0, fallbackUsed: false },
      provider: 'budget',
      model: 'none',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0 }
    };
  }

  const combinedController = new AbortController();
  const onExternalAbort = () => combinedController.abort(signal?.reason || new Error('Cancelled by caller'));
  if (signal) {
    if (signal.aborted) {
      combinedController.abort(signal.reason || new Error('Already aborted'));
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  activeRequests.set(requestId, { controller: combinedController, workspaceId: wsId, startedAt: Date.now() });

  const sensitiveValues = await collectRuntimeSensitiveValues(wsId);
  const startedAt = Date.now();

  try {
    const loopResult = await executeToolCallingLoop({
      initialMessages: promptCtx.messages,
      tools,
      toolExecutor,
      maxRounds: maxToolRounds,
      signal: combinedController.signal,
      invokeTurnFn: async (turnMessages, normalizedTools) => {
        // Re-check budget between multi-turn tool calls so long loops never exceed configured caps
        await enforceWorkspaceBudgetAndRate(wsId, cfg);
        return await invokeSingleTurnWithFailover({
          requestId,
          wsId,
          cfg,
          systemPrompt: promptCtx.systemPrompt,
          messages: turnMessages,
          tools: normalizedTools,
          toolChoice,
          preferredProvider,
          preferredModel,
          fallbackOrder,
          temperature,
          maxTokens,
          responseMimeType: responseSchema ? 'application/json' : responseMimeType,
          timeoutMs,
          maxRetries,
          retryBackoffMs,
          taskType,
          combinedController,
          fetchImpl
        });
      }
    });

    const finalTurn = loopResult.turnResult;
    const rawReply = finalTurn?.text || '';
    const scrubbedReply = guardAiOutput(rawReply, { sensitiveValues });

    let structuredResult = scrubbedReply;
    let confidence = null;
    const errors = [...(loopResult.errors || [])];

    if ((responseMimeType === 'application/json' || responseSchema) && scrubbedReply) {
      const parsed = parseJsonSafe(scrubbedReply);
      if (parsed && typeof parsed === 'object') {
        const sanitizedObj = stripPrivateReasoningFields(parsed);
        if (typeof sanitizedObj.confidence === 'number') {
          confidence = Math.max(0, Math.min(1, sanitizedObj.confidence));
        }
        if (responseSchema) {
          const schemaErrors = validateJsonSchemaValue(sanitizedObj, responseSchema, '$');
          if (schemaErrors.length > 0) {
            errors.push(...schemaErrors);
          }
        }
        structuredResult = sanitizedObj;
      } else if (responseSchema) {
        errors.push('Response did not parse into valid JSON object matching schema.');
      }
    }

    const usedProvider = finalTurn?.provider || finalTurn?.metadata?.provider || 'none';
    const usedModel = finalTurn?.model || finalTurn?.metadata?.model || 'none';

    return {
      requestId,
      status: loopResult.status === 'ok' && responseSchema && errors.length > 0 ? 'invalid_output' : loopResult.status,
      result: structuredResult,
      reply: scrubbedReply,
      confidence,
      toolCalls: loopResult.pendingToolCalls?.length > 0 ? loopResult.pendingToolCalls : loopResult.executedCalls,
      toolResults: loopResult.executedCalls,
      errors,
      metadata: {
        provider: usedProvider,
        model: usedModel,
        taskType,
        workspaceId: wsId,
        attempts: loopResult.totals.attempts,
        rounds: loopResult.rounds,
        latencyMs: Date.now() - startedAt,
        fallbackUsed: Boolean(finalTurn?.metadata?.fallbackUsed),
        injection: promptCtx.injection,
        contextMetrics: promptCtx.contextMetrics
      },
      provider: usedProvider,
      model: usedModel,
      usage: loopResult.totals
    };
  } catch (err) {
    const isAborted = err?.code === 'ABORTED' || err?.name === 'AbortError' || combinedController.signal.aborted;
    const isBudget = err instanceof AiBudgetExceededError;
    if (isBudget && throwOnBudgetError) throw err;

    return {
      requestId,
      status: isBudget ? 'budget_exceeded' : isAborted ? 'aborted' : 'error',
      result: null,
      reply: '',
      confidence: null,
      toolCalls: [],
      toolResults: [],
      errors: [sanitizeForLogs(err?.message || 'AI gateway failure')],
      errorCode: err?.code ? String(err.code).slice(0, 48) : null,
      metadata: {
        provider: err?.provider || 'none',
        model: 'none',
        taskType,
        workspaceId: wsId,
        attempts: 0,
        rounds: 0,
        latencyMs: Date.now() - startedAt,
        fallbackUsed: false,
        injection: promptCtx.injection,
        contextMetrics: promptCtx.contextMetrics
      },
      provider: err?.provider || 'none',
      model: 'none',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0 }
    };
  } finally {
    activeRequests.delete(requestId);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

module.exports = {
  AiBudgetExceededError,
  AiProviderError,
  runAiTask,
  cancelAiRequest,
  checkAiProviderHealth,
  resolveWorkspaceAiConfig,
  getAvailableAiProviders,
  getWorkspaceAiBudget,
  updateWorkspaceAiBudget,
  getWorkspaceAiUsageSummary,
  collectRuntimeSensitiveValues,
  buildPromptContext,
  estimateTokensFromText,
  estimateCostUsd
};
