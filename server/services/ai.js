const { getSetting } = require('../db');

/**
 * AI Response & Rephrasing Service
 * Uses Google Gemini API (free tier) or OpenAI/Groq compatible endpoints
 */

async function polishReplyWithAi(baseTemplate, incomingComment, customPrompt = '') {
  const geminiKey = getSetting('GEMINI_API_KEY');
  const openAiKey = getSetting('OPENAI_API_KEY');
  const aiBaseUrl = getSetting('AI_BASE_URL') || 'https://api.openai.com/v1';
  const aiModel = getSetting('AI_MODEL') || 'gpt-4o-mini';

  // 1. Try Gemini first if key is present
  if (geminiKey) {
    try {
      const systemInstruction = customPrompt
        ? `Tone instruction: ${customPrompt}`
        : 'Tone: Warm, conversational, human, and authentic.';

      const prompt = `You are an AI assistant managing comments for a creator.
${systemInstruction}
The viewer commented: "${incomingComment}"
The base response message to deliver is: "${baseTemplate}"

Task: Rephrase this response naturally in response to their comment. Keep any links or important specifics intact. Return ONLY the final reply text to be sent directly to the user, with no quotation marks or meta commentary.`;

      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${geminiKey}`, {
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
        return candidateText.trim();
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
              content: `You are an AI assistant helping a creator reply to comments. ${customPrompt || 'Keep it friendly, human, and concise.'} Output only the exact reply text.`
            },
            {
              role: 'user',
              content: `User comment: "${incomingComment}"\nTemplate to send: "${baseTemplate}"`
            }
          ],
          temperature: 0.7,
          max_tokens: 250
        })
      });

      const data = await res.json();
      const content = data.choices?.[0]?.message?.content;
      if (content && content.trim()) {
        return content.trim();
      }
    } catch (err) {
      console.error('[AI] OpenAI/Groq rephrasing error:', err.message);
    }
  }

  // Fallback: return base template unchanged if no AI key or if API call fails
  return baseTemplate;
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

  const tryGemini = async () => {
    if (!geminiKey) return null;
    const modelName = (preferredProvider === 'gemini' || preferredProvider === 'auto') && preferredModel
      ? preferredModel.trim()
      : 'gemini-2.0-flash';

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
      parts: [{ text: String(userMessage) }]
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
            systemInstruction: systemPrompt ? { parts: [{ text: systemPrompt }] } : undefined,
            contents,
            generationConfig
          })
        }
      );

      const data = await res.json().catch(() => ({}));
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (text && text.trim()) {
        return { reply: text.trim(), provider: 'gemini', model: modelName };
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
    if (systemPrompt) {
      messages.push({ role: 'system', content: systemPrompt });
    }
    for (const msg of history) {
      if (!msg?.content) continue;
      messages.push({
        role: msg.role === 'assistant' ? 'assistant' : 'user',
        content: String(msg.content)
      });
    }
    messages.push({ role: 'user', content: String(userMessage) });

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
        return { reply: content.trim(), provider: 'openai', model: modelName };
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
