const { getCurrentWorkspaceId } = require('./requestContext');
const { sanitizeUntrustedInput, guardAiOutput } = require('./promptGuard');
const { PROVIDER_CATALOG } = require('./ai/pricing');
const { PROMPT_TEMPLATES, buildPromptContext } = require('./ai/promptContext');
const { validateToolCall, normalizeToolDefinitions } = require('./ai/toolRuntime');
const {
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
  collectRuntimeSensitiveValues
} = require('./ai/gateway');

/**
 * AI Response & Rephrasing Service (unified facade over Phase 2.1 AI Runtime Gateway).
 */
async function polishReplyWithAi(baseTemplate, incomingComment, customPrompt = '', workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const sensitiveValues = await collectRuntimeSensitiveValues(wsId);

  try {
    const out = await runAiTask({
      workspaceId: wsId,
      taskType: 'comment_reply',
      templateName: 'comment_reply',
      systemInstructions: customPrompt ? `Additional guidance: ${customPrompt}` : '',
      taskContext: `Base response template to adapt naturally:\n"${sanitizeUntrustedInput(baseTemplate, { maxLength: 1500 })}"`,
      userMessage: incomingComment || baseTemplate || '',
      untrustedInputs: incomingComment ? [{ label: 'incoming_comment', content: incomingComment, maxLength: 1500 }] : [],
      temperature: 0.7,
      maxTokens: 250,
      throwOnBudgetError: false
    });

    if (out && out.status === 'ok' && out.reply) {
      return out.reply;
    }
  } catch (err) {
    console.warn('[AI] polishReplyWithAi fallback:', err.message);
  }

  return guardAiOutput(baseTemplate, { sensitiveValues });
}

/**
 * Unified chat completion used by Email AI, WhatsApp AI, Telegram AI, and Copilot.
 */
async function generateAiCompletion({
  systemPrompt = '',
  history = [],
  userMessage,
  preferredProvider = 'auto',
  preferredModel = '',
  temperature = 0.6,
  maxTokens = 700,
  responseMimeType = null,
  workspaceId = null,
  taskType = 'completion',
  tools = [],
  toolExecutor = null,
  responseSchema = null,
  signal = null,
  timeoutMs = undefined,
  throwOnBudgetError = false
}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const out = await runAiTask({
    workspaceId: wsId,
    taskType,
    systemPrompt,
    history,
    userMessage,
    preferredProvider,
    preferredModel,
    temperature,
    maxTokens,
    responseMimeType,
    responseSchema,
    tools,
    toolExecutor,
    signal,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    throwOnBudgetError
  });

  if (!out || out.status === 'blocked' || out.status === 'budget_exceeded' || out.status === 'aborted' || out.status === 'error') {
    return null;
  }

  if (!out.reply && (!out.toolCalls || out.toolCalls.length === 0)) {
    return null;
  }

  return out;
}

async function generateTelegramChatReply(params) {
  const wsId = getCurrentWorkspaceId(params?.workspaceId);
  return await runAiTask({ taskType: 'telegram_reply', ...params, workspaceId: wsId });
}

module.exports = {
  // Existing backward-compatible integrations
  polishReplyWithAi,
  generateTelegramChatReply,
  generateAiCompletion,
  getAvailableAiProviders,

  // Phase 2.1 AI Runtime & LLM Gateway API
  PROVIDER_CATALOG,
  PROMPT_TEMPLATES,
  AiBudgetExceededError,
  AiProviderError,
  runAiTask,
  cancelAiRequest,
  checkAiProviderHealth,
  resolveWorkspaceAiConfig,
  getWorkspaceAiBudget,
  updateWorkspaceAiBudget,
  getWorkspaceAiUsageSummary,
  buildPromptContext,
  normalizeToolDefinitions,
  validateToolCall
};
