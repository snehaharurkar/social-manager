const { getSetting } = require('../db');
const {
  SECRET_SETTING_KEYS
} = require('./cryptoVault');
const {
  sanitizeUntrustedInput,
  detectPromptInjection,
  wrapUntrustedData,
  buildSystemInstructionBoundary,
  guardAiOutput
} = require('./promptGuard');

function collectRuntimeSensitiveValues() {
  const values = [];
  for (const k of SECRET_SETTING_KEYS) {
    try {
      const v = getSetting(k);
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

/**
 * AI Response & Rephrasing Service
 * Uses Google Gemini API (free tier) or OpenAI/Groq compatible endpoints
 */

async function polishReplyWithAi(baseTemplate, incomingComment, customPrompt = '') {
  const geminiKey = getSetting('GEMINI_API_KEY');
  const openAiKey = getSetting('OPENAI_API_KEY');
  const aiBaseUrl = getSetting('AI_BASE_URL') || 'https://api.openai.com/v1';
  const aiModel = getSetting('AI_MODEL') || 'gpt-4o-mini';

  const safeComment = wrapUntrustedData('incoming_comment', incomingComment, { maxLength: 1500 });
  const injection = detectPromptInjection(incomingComment);
  if (injection.severity === 'high') {
    console.warn('[AI PromptGuard] High-severity injection attempt blocked in comment reply:', injection.reasons);
    return guardAiOutput(baseTemplate, { sensitiveValues: collectRuntimeSensitiveValues() });
  }

  // 1. Try Gemini first if key is present
  if (geminiKey) {
    try {
      const systemInstruction = customPrompt
        ? `Tone instruction: ${customPrompt}`
        : 'Tone: Warm, conversational, human, and authentic.';

      const prompt = `${buildSystemInstructionBoundary(`You are an AI assistant managing comments for a creator.\n${systemInstruction}`)}
The viewer commented:
${safeComment}
The base response message to deliver is: "${sanitizeUntrustedInput(baseTemplate, { maxLength: 1500 })}"

Task: Rephrase this response naturally in response to their comment. Keep any links or important specifics intact. Return ONLY the final reply text to be sent directly to the user, with no quotation marks or meta commentary.`;

      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.7,
            maxOutputTokens: 250
          }
        })
      });

      const data = await res.json();
      const candidateText = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (candidateText && candidateText.trim()) {
        return guardAiOutput(candidateText.trim(), { sensitiveValues: collectRuntimeSensitiveValues() });
      }
    } catch (err) {
      console.error('[AI] Gemini rephrasing error:', err.message);
    }
  }

  // 2. Try OpenAI / Groq compatible endpoint if key is present
  if (openAiKey) {
    try {
      const res = await fetch(`${aiBaseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${openAiKey}`
        },
        body: JSON.stringify({
          model: aiModel,
          messages: [
            {
              role: 'system',
              content: buildSystemInstructionBoundary(`You are an AI assistant helping a creator reply to comments. ${customPrompt || 'Keep it friendly, human, and concise.'} Output only the exact reply text.`)
            },
            {
              role: 'user',
              content: `${safeComment}\nTemplate to send: "${sanitizeUntrustedInput(baseTemplate, { maxLength: 1500 })}"`
            }
          ],
          temperature: 0.7,
          max_tokens: 250
        })
      });

      const data = await res.json();
      const content = data.choices?.[0]?.message?.content;
      if (content && content.trim()) {
        return guardAiOutput(content.trim(), { sensitiveValues: collectRuntimeSensitiveValues() });
      }
    } catch (err) {
      console.error('[AI] OpenAI/Groq rephrasing error:', err.message);
    }
  }

  // Fallback: return base template unchanged if no AI key or if API call fails
  return guardAiOutput(baseTemplate, { sensitiveValues: collectRuntimeSensitiveValues() });
}

/**
 * Returns status of configured AI providers without exposing raw keys.
 */
function getAvailableAiProviders() {
  const geminiKey = getSetting('GEMINI_API_KEY');
  const openAiKey = getSetting('OPENAI_API_KEY');
  const aiBaseUrl = getSetting('AI_BASE_URL') || 'https://api.openai.com/v1';
  const aiModel = getSetting('AI_MODEL') || 'gpt-4o-mini';

  return {
    geminiConfigured: Boolean(geminiKey && geminiKey.trim()),
    openAiConfigured: Boolean(openAiKey && openAiKey.trim()),
    aiBaseUrl,
    aiModel
  };
}

/**
 * Multi-turn chat completion for Telegram AI Auto-Replies & Assistant workflows.
 * Supports Gemini and OpenAI/Groq-compatible APIs cleanly.
 */
async function generateAiCompletion({
  systemPrompt = '',
  history = [],
  userMessage,
  preferredProvider = 'auto',
  preferredModel = '',
  temperature = 0.6,
  maxTokens = 700,
  responseMimeType = null
}) {
  const geminiKey = (getSetting('GEMINI_API_KEY') || '').trim();
  const openAiKey = (getSetting('OPENAI_API_KEY') || '').trim();
  const aiBaseUrl = (getSetting('AI_BASE_URL') || 'https://api.openai.com/v1').replace(/\/$/, '');
  const defaultOpenAiModel = getSetting('AI_MODEL') || 'gpt-4o-mini';

  const boundedSystemPrompt = buildSystemInstructionBoundary(systemPrompt);
  const safeUserMessage = String(userMessage || '').includes('<untrusted_data')
    ? sanitizeUntrustedInput(userMessage, { maxLength: 6000 })
    : wrapUntrustedData('user_message', userMessage, { maxLength: 4000 });

  const injectionCheck = detectPromptInjection(userMessage);
  if (injectionCheck.flagged) {
    console.warn('[AI PromptGuard] Injection signal detected in completion input:', injectionCheck.reasons);
  }

  const tryGemini = async () => {
    if (!geminiKey) return null;
    const modelName = (preferredProvider === 'gemini' || preferredProvider === 'auto') && preferredModel
      ? preferredModel.trim()
      : 'gemini-2.5-flash';

    const contents = [];
    for (const msg of history) {
      if (!msg?.content) continue;
      contents.push({
        role: msg.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: String(msg.content) }]
      });
    }
    contents.push({
      role: 'user',
      parts: [{ text: safeUserMessage }]
    });

    const generationConfig = {
      temperature,
      maxOutputTokens: maxTokens
    };
    if (responseMimeType) {
      generationConfig.responseMimeType = responseMimeType;
    }

    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${geminiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            systemInstruction: boundedSystemPrompt ? { parts: [{ text: boundedSystemPrompt }] } : undefined,
            contents,
            generationConfig
          })
        }
      );

      const data = await res.json().catch(() => ({}));
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (text && text.trim()) {
        return { reply: guardAiOutput(text.trim(), { sensitiveValues: collectRuntimeSensitiveValues() }), provider: 'gemini', model: modelName };
      }
      if (!res.ok) {
        console.error('[AI] Gemini completion HTTP error:', res.status, data.error?.message || '');
      }
    } catch (err) {
      console.error('[AI] Gemini completion error:', err.message);
    }
    return null;
  };

  const tryOpenAi = async () => {
    if (!openAiKey) return null;
    const modelName = (preferredProvider === 'openai' || preferredProvider === 'auto') && preferredModel
      ? preferredModel.trim()
      : defaultOpenAiModel;

    const messages = [];
    if (boundedSystemPrompt) {
      messages.push({ role: 'system', content: boundedSystemPrompt });
    }
    for (const msg of history) {
      if (!msg?.content) continue;
      messages.push({
        role: msg.role === 'assistant' ? 'assistant' : 'user',
        content: msg.role === 'assistant'
          ? sanitizeUntrustedInput(msg.content, { maxLength: 4000 })
          : wrapUntrustedData('conversation_history', msg.content, { maxLength: 3000 })
      });
    }
    messages.push({ role: 'user', content: safeUserMessage });

    try {
      const res = await fetch(`${aiBaseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${openAiKey}`
        },
        body: JSON.stringify({
          model: modelName,
          messages,
          temperature,
          max_tokens: maxTokens
        })
      });

      const data = await res.json().catch(() => ({}));
      const content = data.choices?.[0]?.message?.content;
      if (content && content.trim()) {
        return { reply: guardAiOutput(content.trim(), { sensitiveValues: collectRuntimeSensitiveValues() }), provider: 'openai', model: modelName };
      }
      if (!res.ok) {
        console.error('[AI] OpenAI/Groq completion HTTP error:', res.status, data.error?.message || '');
      }
    } catch (err) {
      console.error('[AI] OpenAI/Groq completion error:', err.message);
    }
    return null;
  };

  if (preferredProvider === 'openai') {
    const first = await tryOpenAi();
    if (first) return first;
    return await tryGemini();
  }

  const first = await tryGemini();
  if (first) return first;
  return await tryOpenAi();
}

async function generateTelegramChatReply(params) {
  return await generateAiCompletion(params);
}

module.exports = {
  polishReplyWithAi,
  generateTelegramChatReply,
  generateAiCompletion,
  getAvailableAiProviders
};
