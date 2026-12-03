const { generateAiCompletion, getAvailableAiProviders } = require('./ai');
const { getSetting } = require('../db');
const { wrapUntrustedData } = require('./promptGuard');
const { getCurrentWorkspaceId } = require('./requestContext');

function parseJsonSafe(rawText, fallback) {
  if (!rawText) return fallback;
  const cleaned = String(rawText)
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      } catch {}
    }
    return fallback;
  }
}

async function getAiPrefs(overrides = {}, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  return {
    provider: overrides.provider || (await getSetting('EMAIL_AI_PROVIDER', wsId)) || 'auto',
    model: overrides.model !== undefined ? overrides.model : ((await getSetting('EMAIL_AI_MODEL', wsId)) || ''),
    tone: overrides.tone || (await getSetting('EMAIL_AI_DEFAULT_TONE', wsId)) || 'professional',
    customInstructions: overrides.customInstructions !== undefined
      ? overrides.customInstructions
      : ((await getSetting('EMAIL_AI_CUSTOM_INSTRUCTIONS', wsId)) || '')
  };
}

async function ensureAiConfigured(workspaceId = null) {
  const status = await getAvailableAiProviders(getCurrentWorkspaceId(workspaceId));
  if (!status.anyConfigured && !status.geminiConfigured && !status.openAiConfigured) {
    throw new Error('No AI provider configured. Add an AI provider API key (Gemini, OpenAI, Anthropic, Groq, or Local) in Settings.');
  }
}

async function generateOrTransformEmail({
  mode = 'generate',
  prompt = '',
  subject = '',
  body = '',
  tone = '',
  customInstructions = '',
  contact = null,
  threadHistory = [],
  provider = '',
  model = '',
  workspaceId = null
}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  await ensureAiConfigured(wsId);
  const prefs = await getAiPrefs({ provider, model, tone, customInstructions }, wsId);

  const brandName = (await getSetting('BRAND_NAME', wsId)) || 'SocialManager';
  const contactContext = contact
    ? `Recipient Contact Data:\n- Name: ${contact.name || contact.first_name || 'Unknown'}\n- Email: ${contact.email || ''}\n- Company: ${contact.company || ''}\n- Job Title: ${contact.job_title || ''}\n- Lead Status: ${contact.lead_status || ''}\n- Tags: ${JSON.stringify(contact.tags || [])}\n- Notes: ${contact.notes || ''}`
    : '';

  const threadText = Array.isArray(threadHistory) && threadHistory.length > 0
    ? wrapUntrustedData(
        'email_thread',
        'Conversation History (oldest to newest):\n' + threadHistory
          .slice(-8)
          .map((m) => `[${m.direction === 'outbound' ? 'Us' : (m.from_name || m.from_email || 'Sender')}] Subject: ${m.subject || ''}\n${(m.body_text || m.snippet || '').slice(0, 700)}`)
          .join('\n---\n'),
        { maxLength: 6000 }
      )
    : '';

  const systemPrompt = `You are an expert B2B/B2C email copywriter and inbox assistant for "${brandName}".
Target tone: ${prefs.tone}.
${prefs.customInstructions ? `Custom user instructions: ${prefs.customInstructions}` : ''}
${contactContext}
${threadText}

Return STRICT JSON only (no markdown wrapper) matching this schema:
{
  "subject": "Suggested or refined subject line",
  "subjectSuggestions": ["alt subject 1", "alt subject 2", "alt subject 3"],
  "bodyHtml": "<p>Clean HTML email paragraphs with inline spacing if needed</p>",
  "bodyText": "Plain text equivalent"
}`;

  let taskInstruction = '';
  switch (mode) {
    case 'rewrite':
      taskInstruction = `Rewrite this email cleanly while keeping the core message intact.\nOriginal Subject: ${subject}\nOriginal Body:\n${body}\nAdditional guidance: ${prompt || 'Improve flow and clarity.'}`;
      break;
    case 'shorten':
      taskInstruction = `Make this email significantly shorter, punchier, and scannable.\nOriginal Subject: ${subject}\nOriginal Body:\n${body}`;
      break;
    case 'expand':
      taskInstruction = `Expand this email with helpful detail, clarity, and persuasive structure.\nOriginal Subject: ${subject}\nOriginal Body:\n${body}\nGoal: ${prompt}`;
      break;
    case 'improve':
      taskInstruction = `Polish phrasing, clarity, call-to-action, and persuasiveness.\nOriginal Subject: ${subject}\nOriginal Body:\n${body}`;
      break;
    case 'correct':
      taskInstruction = `Fix spelling, grammar, punctuation, and sentence clarity without changing meaning.\nOriginal Subject: ${subject}\nOriginal Body:\n${body}`;
      break;
    case 'tone':
      taskInstruction = `Rewrite this email strictly in a "${prefs.tone}" tone.\nOriginal Subject: ${subject}\nOriginal Body:\n${body}`;
      break;
    case 'subjects':
      taskInstruction = `Generate 5 compelling, high-open-rate subject lines (put top pick in "subject" and 4 alternatives in "subjectSuggestions") and keep body intact.\nContext/Goal: ${prompt}\nDraft Body:\n${body}`;
      break;
    case 'reply_draft':
      taskInstruction = `Draft a contextual, helpful reply addressing every question in the conversation history.\nUser guidance: ${prompt || 'Respond clearly and propose next steps.'}`;
      break;
    case 'followup':
      taskInstruction = `Write a polite, persuasive follow-up email based on previous conversation or contact context.\nFollow-up scenario/instructions: ${prompt || 'Gentle check-in asking if they had a chance to review.'}`;
      break;
    case 'generate':
    default:
      taskInstruction = `Write a complete email from scratch.\nPrompt: ${prompt}\n${subject ? `Requested Subject hint: ${subject}` : ''}`;
      break;
  }

  const out = await generateAiCompletion({
    systemPrompt,
    userMessage: taskInstruction,
    preferredProvider: prefs.provider,
    preferredModel: prefs.model,
    temperature: 0.65,
    maxTokens: 1100,
    responseMimeType: 'application/json',
    workspaceId: wsId,
    taskType: `email_${mode || 'generate'}`
  });

  if (!out || !out.reply) {
    throw new Error('AI provider did not return a response. Verify API key and quota.');
  }

  const parsed = parseJsonSafe(out.reply, null);
  if (parsed && (parsed.bodyHtml || parsed.bodyText || parsed.subjectSuggestions)) {
    return {
      subject: parsed.subject || subject || '',
      subjectSuggestions: Array.isArray(parsed.subjectSuggestions) ? parsed.subjectSuggestions : [],
      bodyHtml: parsed.bodyHtml || `<p>${String(parsed.bodyText || '').replace(/\n/g, '</p><p>')}</p>`,
      bodyText: parsed.bodyText || String(parsed.bodyHtml || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
      provider: out.provider,
      model: out.model
    };
  }

  const fallbackText = String(out.reply).trim();
  return {
    subject: subject || 'Draft Email',
    subjectSuggestions: [],
    bodyHtml: `<p>${fallbackText.replace(/\n\n+/g, '</p><p>').replace(/\n/g, '<br/>')}</p>`,
    bodyText: fallbackText,
    provider: out.provider,
    model: out.model
  };
}

async function analyzeEmailThreadWithAi({
  subject = '',
  fromName = '',
  fromEmail = '',
  bodyText = '',
  threadMessages = [],
  provider = '',
  model = '',
  workspaceId = null
}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  await ensureAiConfigured(wsId);
  const prefs = await getAiPrefs({ provider, model }, wsId);

  const historyBlock = Array.isArray(threadMessages) && threadMessages.length > 0
    ? threadMessages.map((m) => `[${m.direction} | ${m.from_email || ''}] ${m.subject || ''}\n${(m.body_text || m.snippet || '').slice(0, 1200)}`).join('\n---\n')
    : `[inbound | ${fromEmail}] ${subject}\n${bodyText.slice(0, 2500)}`;

  const systemPrompt = `You analyze incoming customer/prospect emails and email threads.
Return STRICT JSON only matching:
{
  "category": "sales_inquiry | support | billing | partnership | spam | internal | feedback | general",
  "intent": "concise intent phrase",
  "sentiment": "positive | neutral | negative | urgent",
  "urgencyScore": 1 to 10 integer,
  "isUrgent": boolean,
  "summary": "2-3 sentence summary of the email/thread",
  "unansweredQuestions": ["question 1"],
  "extracted": {
    "names": ["..."],
    "companies": ["..."],
    "dates": ["..."],
    "requirements": ["..."],
    "followUpActions": ["..."]
  },
  "suggestedNextSteps": ["actionable next step 1", "actionable next step 2"],
  "suggestedReplyBrief": "1-2 sentence recommendation on how to reply"
}`;

  const out = await generateAiCompletion({
    systemPrompt,
    userMessage: `Analyze this email from ${fromName || fromEmail}:\n\n${historyBlock}`,
    preferredProvider: prefs.provider,
    preferredModel: prefs.model,
    temperature: 0.25,
    maxTokens: 900,
    responseMimeType: 'application/json',
    workspaceId: wsId,
    taskType: 'email_thread_analysis'
  });

  if (!out || !out.reply) {
    throw new Error('AI analysis failed to produce output.');
  }

  const parsed = parseJsonSafe(out.reply, null);
  if (!parsed) {
    return {
      category: 'general',
      intent: 'general_inquiry',
      sentiment: 'neutral',
      urgencyScore: 5,
      isUrgent: false,
      summary: out.reply.slice(0, 400),
      unansweredQuestions: [],
      extracted: { names: [], companies: [], dates: [], requirements: [], followUpActions: [] },
      suggestedNextSteps: [],
      suggestedReplyBrief: ''
    };
  }

  return {
    category: parsed.category || 'general',
    intent: parsed.intent || 'inquiry',
    sentiment: parsed.sentiment || 'neutral',
    urgencyScore: Number(parsed.urgencyScore || 5),
    isUrgent: Boolean(parsed.isUrgent || Number(parsed.urgencyScore || 0) >= 8),
    summary: parsed.summary || '',
    unansweredQuestions: Array.isArray(parsed.unansweredQuestions) ? parsed.unansweredQuestions : [],
    extracted: {
      names: Array.isArray(parsed.extracted?.names) ? parsed.extracted.names : [],
      companies: Array.isArray(parsed.extracted?.companies) ? parsed.extracted.companies : [],
      dates: Array.isArray(parsed.extracted?.dates) ? parsed.extracted.dates : [],
      requirements: Array.isArray(parsed.extracted?.requirements) ? parsed.extracted.requirements : [],
      followUpActions: Array.isArray(parsed.extracted?.followUpActions) ? parsed.extracted.followUpActions : []
    },
    suggestedNextSteps: Array.isArray(parsed.suggestedNextSteps) ? parsed.suggestedNextSteps : [],
    suggestedReplyBrief: parsed.suggestedReplyBrief || ''
  };
}

async function generateResponsiveEmailTemplate({
  prompt = '',
  category = 'newsletter',
  brandName = '',
  primaryColor = '#4f46e5',
  ctaText = 'Learn More',
  ctaUrl = 'https://example.com',
  provider = '',
  model = '',
  workspaceId = null
}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  await ensureAiConfigured(wsId);
  const prefs = await getAiPrefs({ provider, model }, wsId);
  const resolvedBrand = brandName || (await getSetting('BRAND_NAME', wsId)) || 'SocialManager';

  const systemPrompt = `You build email-client-safe HTML templates using table-based layouts (role="presentation", max-width:600px, inline CSS ONLY, NO CSS Grid/Flexbox/position:fixed/external stylesheets so Gmail, Outlook Desktop, and Apple Mail render reliably).
Supports merge variables: {{name}}, {{first_name}}, {{company}}, {{email}}.
Return STRICT JSON only:
{
  "name": "Template Title",
  "subject": "Email Subject with optional {{name}}",
  "preheader": "Short preview snippet",
  "bodyHtml": "<table role=\\"presentation\\" ...>complete responsive table HTML</table>",
  "bodyText": "Clean plain text fallback"
}`;

  const out = await generateAiCompletion({
    systemPrompt,
    userMessage: `Create a "${category}" email template for brand "${resolvedBrand}".\nPrimary accent color: ${primaryColor}\nCTA Button Text: ${ctaText} (${ctaUrl})\nRequirements: ${prompt || `Create a modern, clean ${category} email template.`}`,
    preferredProvider: prefs.provider,
    preferredModel: prefs.model,
    temperature: 0.6,
    maxTokens: 1600,
    responseMimeType: 'application/json',
    workspaceId: wsId,
    taskType: 'email_template'
  });

  const parsed = parseJsonSafe(out?.reply, null);
  if (!parsed || !parsed.bodyHtml) {
    throw new Error('Failed to generate responsive email template.');
  }
  return {
    name: parsed.name || `AI ${category} Template`,
    category,
    subject: parsed.subject || `Update from ${resolvedBrand}`,
    preheader: parsed.preheader || '',
    bodyHtml: parsed.bodyHtml,
    bodyText: parsed.bodyText || String(parsed.bodyHtml).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  };
}

module.exports = {
  generateOrTransformEmail,
  analyzeEmailThreadWithAi,
  generateResponsiveEmailTemplate,
  getAiPrefs
};
