const { query, getSetting } = require('../db');
const { getCurrentWorkspaceId } = require('./requestContext');
const { generateAiCompletion, getAvailableAiProviders } = require('./ai');
const { detectPromptInjection, wrapUntrustedData } = require('./promptGuard');
const {
  isCourseQuestion,
  isBroadCourseQuestion,
  getCourseMenuItems,
  retrieveMessagingKnowledge
} = require('./knowledge/messagingKnowledge');
const { logger } = require('./logger');

function isHumanEscalationRequested(text, customKeywordsCsv = '') {
  if (!text) return false;
  const lower = String(text).trim().toLowerCase();
  const defaultKeywords = [
    'human', 'agent', 'support', 'person', 'representative', 'executive',
    'call me', 'stuck', 'not working', 'talk to someone', 'speak with someone',
    'speak to a person', 'real person', 'manager', 'counsellor', 'counselor', 'contact person',
    'helping person', 'complaint', 'help me please', 'i need help', 'talk to human'
  ];
  const extra = String(customKeywordsCsv || '')
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
  const keywords = [...new Set([...defaultKeywords, ...extra])];

  return keywords.some((kw) => {
    return (
      lower === kw ||
      lower.includes(` ${kw} `) ||
      lower.startsWith(`${kw} `) ||
      lower.endsWith(` ${kw}`) ||
      (kw.length >= 4 && lower.includes(kw))
    );
  });
}

function isWithinBusinessHours(businessHours = {}) {
  if (!businessHours || !businessHours.enabled) return true;
  try {
    const tz = businessHours.timezone || 'UTC';
    const now = new Date();
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hour12: false,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit'
    }).formatToParts(now);

    const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    const weekday = parts.find((p) => p.type === 'weekday')?.value || 'Mon';
    const hour = Number(parts.find((p) => p.type === 'hour')?.value || 0);
    const minute = Number(parts.find((p) => p.type === 'minute')?.value || 0);
    const currentDay = dayMap[weekday] ?? 1;

    if (Array.isArray(businessHours.days) && businessHours.days.length > 0) {
      if (!businessHours.days.includes(currentDay)) return false;
    }

    const toMin = (hhmm, fallback) => {
      const [h, m] = String(hhmm || fallback).split(':').map(Number);
      return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
    };
    const startMin = toMin(businessHours.start, '09:00');
    const endMin = toMin(businessHours.end, '18:00');
    const curMin = hour * 60 + minute;

    if (startMin === endMin) return true;
    if (startMin < endMin) return curMin >= startMin && curMin <= endMin;
    return curMin >= startMin || curMin <= endMin;
  } catch {
    return true;
  }
}

async function getKnowledgeContext(accountId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const rows = await query(
    `SELECT title, source_type, content
     FROM whatsapp_knowledge_sources
     WHERE workspace_id = $1 AND is_active = 1 AND (account_id = $2 OR account_id = '' OR account_id IS NULL)
     ORDER BY id ASC`,
    [wsId, accountId || '']
  );

  const sections = rows.map((r) => `[${String(r.source_type || 'faq').toUpperCase()}] ${r.title}:\n${r.content}`);
  const globalKb = ((await getSetting('WHATSAPP_KNOWLEDGE_BASE', wsId)) || '').trim();
  const brandKnowledge = ((await getSetting('BRAND_KNOWLEDGE', wsId)) || '').trim();

  if (globalKb && !sections.some((s) => s.includes(globalKb.slice(0, 40)))) {
    sections.push(`[GENERAL KNOWLEDGE]\n${globalKb}`);
  }
  if (brandKnowledge && !sections.some((s) => s.includes(brandKnowledge.slice(0, 40)))) {
    sections.push(`[BRAND PROFILE]\n${brandKnowledge}`);
  }
  return sections.join('\n\n').trim();
}

async function generateWhatsAppAiReply({ account, contact, conversationHistory = [], incomingText, workspaceId = null }) {
  const wsId = getCurrentWorkspaceId(workspaceId || account?.workspace_id);
  const aiConfig = account?.aiConfig || {};
  const injection = detectPromptInjection(incomingText);
  if (injection.severity === 'high') {
    return {
      escalate: true,
      reason: 'prompt_injection_blocked',
      answer: null
    };
  }

  let retrievedChunks = [];
  try {
    const result = await retrieveMessagingKnowledge({
      query: incomingText,
      integration: 'whatsapp',
      workspaceId: wsId,
      accountId: account?.id || null
    });
    retrievedChunks = result.chunks || [];
  } catch (err) {
    logger.warn('whatsapp_knowledge_retrieval_failed', {
      workspaceId: wsId,
      accountId: account?.id || null,
      error: err.message
    });
  }

  if (isCourseQuestion(incomingText) && retrievedChunks.length === 0) {
    return {
      escalate: true,
      reason: 'course_knowledge_unavailable',
      answer: null
    };
  }

  if (isBroadCourseQuestion(incomingText) && retrievedChunks.length > 0) {
    const menuItems = getCourseMenuItems(retrievedChunks);
    if (menuItems.length > 0) {
      return {
        escalate: false,
        answer: 'I can help with these courses and topics. Choose one:',
        provider: 'knowledge_hub',
        model: 'retrieval',
        interactive: {
          type: 'list',
          body: 'Choose a course topic:',
          buttonText: 'View topics',
          sectionTitle: 'Course information',
          rows: menuItems.map((item) => ({
            id: item.id,
            title: item.title.slice(0, 24)
          }))
        }
      };
    }
  }

  const hubContext = retrievedChunks
    .map((chunk) => `${chunk.citation?.sourceName || 'Knowledge Hub'}: ${chunk.content}`)
    .join('\n\n');
  let legacyContext = '';
  try {
    legacyContext = await getKnowledgeContext(account?.id, wsId);
  } catch (err) {
    logger.warn('whatsapp_legacy_knowledge_unavailable', {
      workspaceId: wsId,
      accountId: account?.id || null,
      error: err.message
    });
  }
  const kbContext = [
    hubContext ? wrapUntrustedData('whatsapp_knowledge_hub', hubContext, { maxLength: 6000 }) : '',
    legacyContext ? wrapUntrustedData('whatsapp_legacy_knowledge', legacyContext, { maxLength: 5000 }) : ''
  ].filter(Boolean).join('\n\n');

  const providers = await getAvailableAiProviders(wsId);
  if (!providers.anyConfigured && !providers.geminiConfigured && !providers.openAiConfigured) {
    return {
      escalate: true,
      reason: 'no_ai_provider_configured',
      answer: null
    };
  }
  const lengthRule =
    aiConfig.responseLength === 'short'
      ? 'Keep your response ultra-short (1-2 sentences, under 220 characters).'
      : aiConfig.responseLength === 'detailed'
        ? 'Provide a clear, thorough response structured cleanly for WhatsApp (paragraphs or short bullets).'
        : 'Keep your response helpful and concise (2-4 short sentences tailored for WhatsApp).';

  const languageRule =
    aiConfig.language && aiConfig.language !== 'auto'
      ? `Respond strictly in language code: ${aiConfig.language}.`
      : 'Respond in the same language the customer used in their latest message.';

  const systemPrompt = [
    `You are "${aiConfig.botName || account?.business_name || 'WhatsApp Assistant'}" representing "${account?.business_name || account?.account_name || 'the business'}".`,
    `Personality: ${aiConfig.personality || 'Helpful, warm, clear'}.`,
    `Tone: ${aiConfig.tone || 'professional_friendly'}.`,
    languageRule,
    lengthRule,
    aiConfig.systemInstructions ? `Custom Instructions:\n${aiConfig.systemInstructions}` : '',
    kbContext
      ? `BUSINESS KNOWLEDGE BASE (Use ONLY verified facts from here; NEVER invent prices, policies, stock, or dates):\n${kbContext}`
      : 'No knowledge base documents are loaded. Only greet politely or answer general conversational prompts; do NOT invent business-specific prices, dates, or policies.',
    `CUSTOMER CONTEXT: Name="${contact?.name || 'Customer'}", Status="${contact?.status || 'new'}", Lead Quality="${contact?.lead_quality || 'warm'}", Tags="${contact?.tags || ''}".`,
    `CRITICAL RULE: If the customer asks a factual business question whose answer is NOT in the Business Knowledge Base above, or explicitly needs human assistance/refunds/complex account action, respond ONLY with exact token "[ESCALATE]".`
  ]
    .filter(Boolean)
    .join('\n\n');

  const maxCtx = Math.max(2, Math.min(30, Number(aiConfig.contextWindowMessages || 12)));
  const trimmedHistory = conversationHistory
    .slice(-maxCtx)
    .map((m) => ({
      role: m.direction === 'outbound' ? 'assistant' : 'user',
      content: m.message_text || ''
    }))
    .filter((m) => m.content);

  let completion;
  try {
    completion = await generateAiCompletion({
      systemPrompt,
      history: trimmedHistory,
      userMessage: incomingText,
      preferredProvider: aiConfig.provider || 'auto',
      preferredModel: aiConfig.model || '',
      temperature: 0.45,
      maxTokens: aiConfig.responseLength === 'detailed' ? 750 : 380,
      workspaceId: wsId,
      taskType: 'whatsapp_reply'
    });
  } catch (err) {
    logger.error('whatsapp_ai_reply_failed', {
      workspaceId: wsId,
      accountId: account?.id || null,
      error: err.message
    });
    return { escalate: true, reason: 'ai_generation_failed', answer: null };
  }

  if (!completion || !completion.reply) {
    return { escalate: true, reason: 'ai_generation_failed', answer: null };
  }

  const replyText = completion.reply.trim();
  if (replyText.includes('[ESCALATE]') || replyText.length < 2) {
    return {
      escalate: true,
      reason: 'knowledge_unavailable_or_handoff',
      answer: null,
      provider: completion.provider,
      model: completion.model
    };
  }

  const menuItems = isCourseQuestion(incomingText) ? getCourseMenuItems(retrievedChunks) : [];
  return {
    escalate: false,
    answer: replyText,
    provider: completion.provider,
    model: completion.model,
    ...(menuItems.length > 0
      ? {
          interactive: {
            type: 'list',
            body: 'Choose another course topic or ask a follow-up question:',
            buttonText: 'Course options',
            sectionTitle: 'Course information',
            rows: menuItems.map((item) => ({ id: item.id, title: item.title.slice(0, 24) }))
          }
        }
      : {})
  };
}

async function suggestReplyForConversation({ account, contact, conversationHistory = [], workspaceId = null }) {
  const wsId = getCurrentWorkspaceId(workspaceId || account?.workspace_id);
  const providers = await getAvailableAiProviders(wsId);
  if (!providers.anyConfigured && !providers.geminiConfigured && !providers.openAiConfigured) {
    throw new Error('No AI provider API key is configured in Settings.');
  }

  const kbContext = await getKnowledgeContext(account?.id, wsId);
  const aiConfig = account?.aiConfig || {};
  const recentTranscript = conversationHistory
    .slice(-12)
    .map((m) => `${m.direction === 'inbound' ? contact?.name || 'Customer' : 'Agent'}: ${m.message_text}`)
    .join('\n');

  const prompt = `Draft 3 distinct suggested WhatsApp replies the human agent can choose from based on the conversation below.
Business: ${account?.business_name || account?.account_name || 'Business'}
Tone: ${aiConfig.tone || 'professional_friendly'}
Knowledge Base:\n${kbContext || '(Not provided)'}

Conversation:\n${recentTranscript || '(No messages yet)'}

Return valid JSON: {"suggestions": [{"label": "Short Label", "text": "Ready-to-send WhatsApp message"}]}. Never fabricate facts unavailable in Knowledge Base or chat.`;

  const res = await generateAiCompletion({
    systemPrompt: 'You return strictly valid JSON suggestions for customer support agents on WhatsApp.',
    userMessage: prompt,
    preferredProvider: aiConfig.provider || 'auto',
    preferredModel: aiConfig.model || '',
    temperature: 0.5,
    maxTokens: 600,
    responseMimeType: 'application/json',
    workspaceId: wsId,
    taskType: 'whatsapp_suggest'
  });

  if (!res?.reply) {
    throw new Error('Failed to generate AI reply suggestions.');
  }

  try {
    const cleaned = res.reply.replace(/^```json\s*/i, '').replace(/```$/, '').trim();
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed.suggestions)) {
      return { suggestions: parsed.suggestions.slice(0, 3), model: res.model, provider: res.provider };
    }
  } catch {}

  return {
    suggestions: [{ label: 'Suggested Reply', text: res.reply.trim() }],
    model: res.model,
    provider: res.provider
  };
}

async function qualifyLeadFromConversation({ account, contact, conversationHistory = [], workspaceId = null }) {
  const wsId = getCurrentWorkspaceId(workspaceId || account?.workspace_id);
  const providers = await getAvailableAiProviders(wsId);
  if (!providers.anyConfigured && !providers.geminiConfigured && !providers.openAiConfigured) return null;

  const recentTranscript = conversationHistory
    .slice(-15)
    .map((m) => `${m.direction === 'inbound' ? 'Customer' : 'Business'}: ${m.message_text}`)
    .join('\n');

  if (!recentTranscript.trim()) return null;

  const res = await generateAiCompletion({
    systemPrompt: `Extract CRM lead qualification strictly from explicit customer statements.
Do NOT invent budget, intent, requirements, or urgency if not stated in the chat (use null for unmentioned fields).
Return JSON object with keys:
- intent (string or null, e.g. "pricing_inquiry", "book_appointment", "product_purchase", "support_issue")
- interest (string or null)
- budget (string or null, exact budget mentioned or null)
- requirements (string or null, concise summary of stated needs)
- urgency ("high" | "medium" | "low" | null)
- lead_quality ("hot" | "warm" | "cold")
- lead_score (integer 5-100)
- summary (1-2 sentence summary of conversation)
- tags (array of max 3 short lowercase tags)`,
    userMessage: `Customer Name: ${contact?.name || 'Unknown'}\nConversation:\n${recentTranscript}`,
    preferredProvider: account?.aiConfig?.provider || 'auto',
    preferredModel: account?.aiConfig?.model || '',
    temperature: 0.2,
    maxTokens: 450,
    responseMimeType: 'application/json',
    workspaceId: wsId,
    taskType: 'whatsapp_qualify'
  });

  if (!res?.reply) return null;
  try {
    const cleaned = res.reply.replace(/^```json\s*/i, '').replace(/```$/, '').trim();
    const q = JSON.parse(cleaned);
    return {
      intent: q.intent || null,
      interest: q.interest || null,
      budget: q.budget || null,
      requirements: q.requirements || null,
      urgency: q.urgency || null,
      lead_quality: ['hot', 'warm', 'cold'].includes(String(q.lead_quality || '').toLowerCase())
        ? String(q.lead_quality).toLowerCase()
        : contact?.lead_quality || 'warm',
      lead_score: Math.min(100, Math.max(5, Number(q.lead_score || contact?.lead_score || 30))),
      summary: q.summary || null,
      tags: Array.isArray(q.tags) ? q.tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean) : []
    };
  } catch {
    return null;
  }
}

module.exports = {
  isHumanEscalationRequested,
  isWithinBusinessHours,
  getKnowledgeContext,
  generateWhatsAppAiReply,
  suggestReplyForConversation,
  qualifyLeadFromConversation
};
