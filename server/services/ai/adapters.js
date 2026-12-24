const { safeFetch } = require('../ssrfGuard');
const { estimateTokensFromText } = require('./pricing');

class AiProviderError extends Error {
  constructor(message, { provider, statusCode = 500, code = 'PROVIDER_ERROR', retryable = false } = {}) {
    super(message);
    this.name = 'AiProviderError';
    this.provider = provider;
    this.statusCode = statusCode;
    this.code = code;
    this.retryable = retryable;
  }
}

function stripReasoningArtifacts(rawText) {
  if (!rawText) return '';
  return String(rawText)
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '')
    .trim();
}

function classifyHttpError(provider, statusCode, message) {
  const retryable = [408, 429, 500, 502, 503, 504].includes(Number(statusCode));
  const code =
    statusCode === 429
      ? 'RATE_LIMITED'
      : statusCode === 401 || statusCode === 403
        ? 'AUTH_ERROR'
        : statusCode === 408
          ? 'TIMEOUT'
          : statusCode >= 400 && statusCode < 500
            ? 'BAD_REQUEST'
            : 'PROVIDER_ERROR';
  return new AiProviderError(message, { provider, statusCode, code, retryable });
}

function mapAbortOrNetworkError(provider, err) {
  if (err instanceof AiProviderError) return err;
  const msg = String(err?.message || err || 'Unknown error');
  if (err?.name === 'TimeoutError' || /timed?\s*out/i.test(msg)) {
    return new AiProviderError(`${provider} request timed out: ${msg}`, {
      provider,
      statusCode: 408,
      code: 'TIMEOUT',
      retryable: true
    });
  }
  if (err?.name === 'AbortError' || /aborted/i.test(msg)) {
    return new AiProviderError(`${provider} request aborted: ${msg}`, {
      provider,
      statusCode: 499,
      code: 'ABORTED',
      retryable: false
    });
  }
  if (/ssrf blocked/i.test(msg)) {
    return new AiProviderError(msg, {
      provider,
      statusCode: 400,
      code: 'SSRF_BLOCKED',
      retryable: false
    });
  }
  return new AiProviderError(`${provider} transport error: ${msg}`, {
    provider,
    statusCode: 503,
    code: 'NETWORK_ERROR',
    retryable: true
  });
}

function parseToolArgsJson(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return { parsed: rawArgs, rawString: JSON.stringify(rawArgs), parseError: null };
  }
  const str = typeof rawArgs === 'string' ? rawArgs.trim() : '';
  if (!str) return { parsed: {}, rawString: '{}', parseError: null };
  try {
    const parsed = JSON.parse(str);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { parsed: null, rawString: str, parseError: 'Tool arguments must decode to a JSON object.' };
    }
    return { parsed, rawString: str, parseError: null };
  } catch (err) {
    return { parsed: null, rawString: str, parseError: `Invalid JSON arguments: ${err.message}` };
  }
}

function formatOpenAiMessages(systemPrompt, messages = []) {
  const out = [];
  if (systemPrompt) {
    out.push({ role: 'system', content: systemPrompt });
  }
  for (const m of messages) {
    if (!m) continue;
    if (m.role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: m.toolCallId || 'call_0',
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? {})
      });
      continue;
    }
    if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
      out.push({
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc, i) => ({
          id: tc.id || `call_${i}`,
          type: 'function',
          function: {
            name: tc.name,
            arguments: typeof tc.rawArguments === 'string' ? tc.rawArguments : JSON.stringify(tc.arguments || {})
          }
        }))
      });
      continue;
    }
    out.push({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: String(m.content || '')
    });
  }
  return out;
}

async function invokeOpenAiStyleAdapter({
  provider,
  model,
  apiKey = '',
  baseUrl,
  systemPrompt = '',
  messages = [],
  tools = [],
  toolChoice = null,
  temperature = 0.6,
  maxTokens = 700,
  responseMimeType = null,
  signal = null,
  workspaceId = null,
  fetchImpl = null
}) {
  const cleanBase = String(baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const formattedMessages = formatOpenAiMessages(systemPrompt, messages);
  const body = {
    model,
    messages: formattedMessages,
    temperature,
    max_tokens: maxTokens
  };

  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description || '',
        parameters: t.parameters || { type: 'object', properties: {} }
      }
    }));
    if (toolChoice) body.tool_choice = toolChoice;
  }

  if (responseMimeType === 'application/json' && provider !== 'local') {
    body.response_format = { type: 'json_object' };
  }

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  let res;
  try {
    res = await safeFetch(
      `${cleanBase}/chat/completions`,
      { method: 'POST', headers, body: JSON.stringify(body), signal },
      { workspaceId, fetchImpl }
    );
  } catch (err) {
    throw mapAbortOrNetworkError(provider, err);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw classifyHttpError(provider, res.status, data?.error?.message || data?.message || `${provider} HTTP ${res.status}`);
  }

  const choice = data.choices?.[0];
  const msg = choice?.message || {};
  const text = stripReasoningArtifacts(msg.content || '');
  const rawToolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

  const toolCalls = rawToolCalls.map((tc, idx) => {
    const argsInfo = parseToolArgsJson(tc.function?.arguments);
    return {
      id: tc.id || `call_${idx}_${Date.now()}`,
      name: tc.function?.name || '',
      arguments: argsInfo.parsed,
      rawArguments: argsInfo.rawString,
      parseError: argsInfo.parseError
    };
  });

  if (!text && toolCalls.length === 0) {
    throw new AiProviderError(`${provider} returned empty completion content`, {
      provider,
      statusCode: 502,
      code: 'EMPTY_RESPONSE',
      retryable: true
    });
  }

  const inputTokens = Number(data.usage?.prompt_tokens ?? estimateTokensFromText(formattedMessages));
  const outputTokens = Number(
    data.usage?.completion_tokens ?? estimateTokensFromText(text || JSON.stringify(toolCalls))
  );

  return {
    provider,
    model: data.model || model,
    text,
    toolCalls,
    finishReason: choice?.finish_reason || (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
    usage: {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens
    }
  };
}

function formatGeminiContents(messages = []) {
  const contents = [];
  for (const m of messages) {
    if (!m) continue;
    if (m.role === 'tool') {
      let responseObj = m.content;
      if (typeof responseObj === 'string') {
        try {
          responseObj = JSON.parse(responseObj);
        } catch {
          responseObj = { result: responseObj };
        }
      }
      contents.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: m.toolName || m.name || 'tool_output',
              response: responseObj && typeof responseObj === 'object' ? responseObj : { result: responseObj }
            }
          }
        ]
      });
      continue;
    }

    if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
      const parts = [];
      if (m.content) parts.push({ text: String(m.content) });
      for (const tc of m.toolCalls) {
        parts.push({
          functionCall: {
            name: tc.name,
            args: tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : {}
          }
        });
      }
      contents.push({ role: 'model', parts });
      continue;
    }

    contents.push({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: String(m.content || '') }]
    });
  }
  return contents;
}

async function invokeGeminiAdapter({
  provider = 'gemini',
  model,
  apiKey,
  baseUrl = 'https://generativelanguage.googleapis.com/v1beta',
  systemPrompt = '',
  messages = [],
  tools = [],
  temperature = 0.6,
  maxTokens = 700,
  responseMimeType = null,
  signal = null,
  workspaceId = null,
  fetchImpl = null
}) {
  const cleanBase = String(baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  const contents = formatGeminiContents(messages);

  const generationConfig = {
    temperature,
    maxOutputTokens: maxTokens
  };
  if (responseMimeType && (!Array.isArray(tools) || tools.length === 0)) {
    generationConfig.responseMimeType = responseMimeType;
  }

  const body = {
    contents,
    generationConfig
  };
  if (systemPrompt) {
    body.systemInstruction = { parts: [{ text: systemPrompt }] };
  }
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: tools.map((t) => ({
          name: t.name,
          description: t.description || '',
          parameters: t.parameters || { type: 'object', properties: {} }
        }))
      }
    ];
  }

  let res;
  try {
    res = await safeFetch(
      `${cleanBase}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal },
      { workspaceId, fetchImpl }
    );
  } catch (err) {
    throw mapAbortOrNetworkError(provider, err);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw classifyHttpError(provider, res.status, data?.error?.message || `Gemini HTTP ${res.status}`);
  }

  const candidate = data.candidates?.[0];
  const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
  const textParts = [];
  const toolCalls = [];

  parts.forEach((part, idx) => {
    if (part.thought === true) return; // Strip private Gemini thinking parts
    if (part.text) {
      textParts.push(part.text);
    }
    if (part.functionCall) {
      const argsObj = part.functionCall.args && typeof part.functionCall.args === 'object' ? part.functionCall.args : {};
      toolCalls.push({
        id: part.functionCall.id || `call_gemini_${idx}_${Date.now()}`,
        name: part.functionCall.name || '',
        arguments: argsObj,
        rawArguments: JSON.stringify(argsObj),
        parseError: null
      });
    }
  });

  const text = stripReasoningArtifacts(textParts.join('\n'));
  if (!text && toolCalls.length === 0) {
    throw new AiProviderError('Gemini returned empty completion content', {
      provider,
      statusCode: 502,
      code: 'EMPTY_RESPONSE',
      retryable: true
    });
  }

  const inputTokens = Number(
    data.usageMetadata?.promptTokenCount ?? estimateTokensFromText({ systemPrompt, contents })
  );
  const outputTokens = Number(
    data.usageMetadata?.candidatesTokenCount ?? estimateTokensFromText(text || JSON.stringify(toolCalls))
  );

  return {
    provider,
    model,
    text,
    toolCalls,
    finishReason: candidate?.finishReason || (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
    usage: {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens
    }
  };
}

function formatAnthropicMessages(messages = []) {
  const out = [];
  for (const m of messages) {
    if (!m) continue;
    if (m.role === 'tool') {
      const block = {
        type: 'tool_result',
        tool_use_id: m.toolCallId || 'call_0',
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? {})
      };
      const prev = out[out.length - 1];
      if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
        prev.content.push(block);
      } else {
        out.push({ role: 'user', content: [block] });
      }
      continue;
    }

    if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
      const blocks = [];
      if (m.content) blocks.push({ type: 'text', text: String(m.content) });
      for (const tc of m.toolCalls) {
        blocks.push({
          type: 'tool_use',
          id: tc.id || 'call_0',
          name: tc.name,
          input: tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : {}
        });
      }
      out.push({ role: 'assistant', content: blocks });
      continue;
    }

    out.push({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: String(m.content || '')
    });
  }
  return out;
}

/**
 * Older Claude models (3.x and 4.0-4.6) accept `temperature`; Claude 4.7+ and the
 * 5.x family return HTTP 400 when sampling parameters are sent.
 */
function anthropicModelAcceptsSampling(model) {
  const id = String(model || '').trim().toLowerCase();
  if (!id) return false;
  if (/^claude-3/.test(id)) return true;
  if (/^claude-(opus|sonnet|haiku)-4(-[0-6])?(-\d{8}|$|-latest)/.test(id)) return true;
  return false;
}

async function invokeAnthropicAdapter({
  provider = 'anthropic',
  model,
  apiKey,
  baseUrl = 'https://api.anthropic.com/v1',
  systemPrompt = '',
  messages = [],
  tools = [],
  temperature = 0.6,
  maxTokens = 700,
  signal = null,
  workspaceId = null,
  fetchImpl = null
}) {
  const cleanBase = String(baseUrl || 'https://api.anthropic.com/v1').replace(/\/+$/, '');
  const formattedMessages = formatAnthropicMessages(messages);
  const body = {
    model,
    messages: formattedMessages,
    max_tokens: maxTokens
  };
  if (anthropicModelAcceptsSampling(model)) {
    body.temperature = temperature;
  } else {
    // Claude 4.7+ and the 5.x family reject sampling parameters (temperature/top_p/top_k)
    // and think adaptively by default. Thinking tokens count toward max_tokens, so give
    // them headroom and keep effort low for short social replies.
    body.max_tokens = Math.max(Number(maxTokens) || 0, 4096);
    body.output_config = { effort: 'low' };
  }
  if (systemPrompt) body.system = systemPrompt;
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools.map((t) => ({
      name: t.name,
      description: t.description || '',
      input_schema: t.parameters || { type: 'object', properties: {} }
    }));
  }

  let res;
  try {
    res = await safeFetch(
      `${cleanBase}/messages`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify(body),
        signal
      },
      { workspaceId, fetchImpl }
    );
  } catch (err) {
    throw mapAbortOrNetworkError(provider, err);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw classifyHttpError(provider, res.status, data?.error?.message || `Anthropic HTTP ${res.status}`);
  }

  const blocks = Array.isArray(data.content) ? data.content : [];
  const textParts = [];
  const toolCalls = [];

  for (const block of blocks) {
    if (block.type === 'thinking' || block.type === 'redacted_thinking') continue;
    if (block.type === 'text' && block.text) {
      textParts.push(block.text);
    } else if (block.type === 'tool_use') {
      const inputObj = block.input && typeof block.input === 'object' ? block.input : {};
      toolCalls.push({
        id: block.id || `call_anthropic_${toolCalls.length}`,
        name: block.name || '',
        arguments: inputObj,
        rawArguments: JSON.stringify(inputObj),
        parseError: null
      });
    }
  }

  const text = stripReasoningArtifacts(textParts.join('\n'));
  if (!text && toolCalls.length === 0) {
    throw new AiProviderError('Anthropic returned empty completion content', {
      provider,
      statusCode: 502,
      code: 'EMPTY_RESPONSE',
      retryable: true
    });
  }

  const inputTokens = Number(data.usage?.input_tokens ?? estimateTokensFromText({ systemPrompt, formattedMessages }));
  const outputTokens = Number(
    data.usage?.output_tokens ?? estimateTokensFromText(text || JSON.stringify(toolCalls))
  );

  return {
    provider,
    model: data.model || model,
    text,
    toolCalls,
    finishReason: data.stop_reason || (toolCalls.length > 0 ? 'tool_use' : 'end_turn'),
    usage: {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens
    }
  };
}

/**
 * Models that accept the server-side refusal fallback (`fallbacks: "default"`,
 * beta server-side-fallback-2026-07-01).
 */
function anthropicModelSupportsServerFallback(model) {
  return /^claude-(fable-5-[12]|mythos-5-[12]|opus-5-5|opus-5$|sonnet-5-5)/.test(String(model || '').trim().toLowerCase());
}

function createAnthropicSdkClient(apiKey) {
  const Anthropic = require('@anthropic-ai/sdk');
  const Ctor = Anthropic.default || Anthropic;
  return new Ctor({ apiKey, maxRetries: 2, timeout: 10 * 60 * 1000 });
}

/**
 * Streaming Messages call for chat UIs (used by the Ask Claude panel).
 *
 * Unlike invokeAnthropicAdapter, `messages` are passed through as raw Anthropic
 * content blocks, so thinking / tool_use / fallback blocks go back to the API
 * unchanged on the next turn (required by Claude 5.x preserved thinking).
 * The host is always api.anthropic.com through the official SDK.
 *
 * onText(delta) is called for each streamed text fragment; onToolStart({id,name})
 * when Claude starts a tool call. Returns the final Message object.
 */
async function streamAnthropicChat({
  apiKey,
  model,
  systemPrompt = '',
  messages = [],
  tools = [],
  maxTokens = 16000,
  effort = 'medium',
  signal = null,
  onText = null,
  onToolStart = null,
  clientImpl = null
}) {
  if (!apiKey && !clientImpl) {
    throw new AiProviderError('Add your Anthropic API key in Settings > AI first.', {
      provider: 'anthropic',
      statusCode: 400,
      code: 'AUTH_ERROR'
    });
  }
  const client = clientImpl || createAnthropicSdkClient(apiKey);
  const params = {
    model,
    max_tokens: maxTokens,
    messages,
    output_config: { effort }
  };
  if (systemPrompt) {
    params.system = [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }];
  }
  if (Array.isArray(tools) && tools.length > 0) {
    params.tools = tools.map((t) => ({
      name: t.name,
      description: t.description || '',
      input_schema: t.input_schema || t.parameters || { type: 'object', properties: {} }
    }));
  }
  if (/^claude-(3|haiku-4|(sonnet|opus)-4(-[0-5])?($|-\d{8}))/.test(String(model || '').toLowerCase())) {
    // Older models reject the effort parameter.
    delete params.output_config;
  }

  const useFallback = anthropicModelSupportsServerFallback(model);
  let stream;
  try {
    stream = useFallback
      ? client.beta.messages.stream(
          { ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' },
          signal ? { signal } : undefined
        )
      : client.messages.stream(params, signal ? { signal } : undefined);

    for await (const event of stream) {
      if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use' && onToolStart) {
        onToolStart({ id: event.content_block.id, name: event.content_block.name });
      } else if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta' && onText) {
        onText(event.delta.text);
      }
    }
    return await stream.finalMessage();
  } catch (err) {
    const status = Number(err?.status || 0);
    if (status) {
      throw classifyHttpError('anthropic', status, err?.error?.error?.message || err.message || `Anthropic HTTP ${status}`);
    }
    throw mapAbortOrNetworkError('anthropic', err);
  }
}

async function invokeProviderAdapter(params) {
  const provider = String(params.provider || '').toLowerCase();
  switch (provider) {
    case 'gemini':
      return await invokeGeminiAdapter(params);
    case 'anthropic':
      return await invokeAnthropicAdapter(params);
    case 'openai':
    case 'groq':
    case 'openai_compatible':
    case 'local':
      return await invokeOpenAiStyleAdapter(params);
    default:
      throw new AiProviderError(`Unsupported AI provider: "${provider}"`, {
        provider,
        statusCode: 400,
        code: 'UNSUPPORTED_PROVIDER',
        retryable: false
      });
  }
}

async function probeProviderHealth({ provider, config, workspaceId = null, timeoutMs = 8000, fetchImpl = null }) {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Health check timed out after ${timeoutMs}ms`)), timeoutMs);

  try {
    let url = '';
    const headers = {};
    let method = 'GET';
    let body = undefined;

    if (provider === 'gemini') {
      const cleanBase = String(config.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
      url = `${cleanBase}/models?key=${encodeURIComponent(config.apiKey)}`;
    } else if (provider === 'anthropic') {
      const cleanBase = String(config.baseUrl || 'https://api.anthropic.com/v1').replace(/\/+$/, '');
      url = `${cleanBase}/models`;
      headers['x-api-key'] = config.apiKey;
      headers['anthropic-version'] = '2023-06-01';
    } else {
      const cleanBase = String(config.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
      url = `${cleanBase}/models`;
      if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
    }

    const res = await safeFetch(url, { method, headers, body, signal: controller.signal }, { workspaceId, fetchImpl });
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      return {
        provider,
        ok: false,
        status: res.status === 401 || res.status === 403 ? 'down' : 'degraded',
        latencyMs,
        error: errJson?.error?.message || errJson?.message || `HTTP ${res.status}`
      };
    }

    return {
      provider,
      ok: true,
      status: 'healthy',
      latencyMs,
      error: null
    };
  } catch (err) {
    return {
      provider,
      ok: false,
      status: 'down',
      latencyMs: Date.now() - startedAt,
      error: err.message
    };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  AiProviderError,
  stripReasoningArtifacts,
  invokeProviderAdapter,
  probeProviderHealth,
  streamAnthropicChat,
  anthropicModelSupportsServerFallback
};
