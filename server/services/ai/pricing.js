// Pricing catalog (USD per 1M tokens) and supported model registry

const PROVIDER_CATALOG = {
  gemini: {
    id: 'gemini',
    label: 'Google Gemini',
    defaultModel: 'gemini-2.5-flash',
    models: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash']
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1']
  },
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic Claude',
    defaultModel: 'claude-3-5-haiku-latest',
    models: ['claude-3-5-haiku-latest', 'claude-3-5-sonnet-latest', 'claude-sonnet-4-20250514']
  },
  groq: {
    id: 'groq',
    label: 'Groq',
    defaultModel: 'llama-3.3-70b-versatile',
    models: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'mixtral-8x7b-32768']
  },
  openai_compatible: {
    id: 'openai_compatible',
    label: 'OpenAI-Compatible Custom',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini']
  },
  local: {
    id: 'local',
    label: 'Local Model (Ollama / vLLM / LM Studio)',
    defaultModel: 'llama3.1',
    models: ['llama3.1', 'qwen2.5', 'mistral']
  }
};

// [inputUsdPer1M, outputUsdPer1M]
const MODEL_PRICING_PER_1M = {
  'gemini-2.5-flash': [0.15, 0.60],
  'gemini-2.5-pro': [1.25, 10.00],
  'gemini-2.0-flash': [0.10, 0.40],
  'gpt-4o-mini': [0.15, 0.60],
  'gpt-4o': [2.50, 10.00],
  'gpt-4.1-mini': [0.40, 1.60],
  'gpt-4.1': [2.00, 8.00],
  'claude-3-5-haiku-latest': [0.80, 4.00],
  'claude-3-5-sonnet-latest': [3.00, 15.00],
  'claude-sonnet-4-20250514': [3.00, 15.00],
  'llama-3.3-70b-versatile': [0.59, 0.79],
  'llama-3.1-8b-instant': [0.05, 0.08],
  'mixtral-8x7b-32768': [0.24, 0.24]
};

const DEFAULT_FALLBACK_ORDER = [
  'gemini',
  'openai',
  'anthropic',
  'groq',
  'openai_compatible',
  'local'
];

function estimateTokensFromText(text) {
  if (!text) return 0;
  const str = typeof text === 'string' ? text : JSON.stringify(text);
  return Math.max(1, Math.ceil(str.length / 4));
}

function estimateCostUsd(provider, model, inputTokens = 0, outputTokens = 0) {
  if (provider === 'local') return 0;
  const rates = MODEL_PRICING_PER_1M[String(model || '').trim()] || [0.50, 1.50];
  const inCost = (Math.max(0, Number(inputTokens || 0)) / 1_000_000) * rates[0];
  const outCost = (Math.max(0, Number(outputTokens || 0)) / 1_000_000) * rates[1];
  return Number((inCost + outCost).toFixed(6));
}

module.exports = {
  PROVIDER_CATALOG,
  MODEL_PRICING_PER_1M,
  DEFAULT_FALLBACK_ORDER,
  estimateTokensFromText,
  estimateCostUsd
};
