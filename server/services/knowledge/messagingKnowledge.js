const fs = require('node:fs');
const path = require('node:path');
const { query, queryOne } = require('../../db');
const mediaStorage = require('../mediaStorage');
const { searchKnowledge } = require('./retrieval');

const COURSE_TOPICS = [
  { id: 'courses', title: 'Courses', query: 'Which courses are available?', matches: /\b(courses?|programs?|training)\b/i },
  { id: 'syllabus', title: 'Syllabus', query: 'Tell me about the syllabus.', matches: /\b(syllabus|curriculum|modules?|topics?)\b/i },
  { id: 'fees', title: 'Fees', query: 'What are the course fees?', matches: /\b(fees?|tuition|pricing|cost)\b/i },
  { id: 'duration', title: 'Duration', query: 'What is the course duration?', matches: /\b(duration|weeks?|months?|hours?)\b/i },
  { id: 'eligibility', title: 'Eligibility', query: 'What are the eligibility requirements?', matches: /\b(eligib|prerequisite|qualification|requirements?)\b/i },
  { id: 'batches', title: 'Upcoming batches', query: 'What upcoming batches are available?', matches: /\b(batches?|cohorts?|upcoming|start dates?)\b/i },
  { id: 'placement', title: 'Placement support', query: 'What placement support is available?', matches: /\b(placement|career|jobs?|internships?)\b/i },
  { id: 'enrolment', title: 'Enrolment', query: 'How can I enrol?', matches: /\b(enrol|enroll|admission|registration)\b/i },
  { id: 'payment', title: 'Payment details', query: 'What payment methods or details are available?', matches: /\b(payment|pay|installments?|instalments?|bank transfer|upi)\b/i },
  { id: 'counsellor', title: 'Talk to counsellor', query: 'I would like to talk to a counsellor.', matches: null }
];

function isCourseQuestion(text) {
  return /\b(courses?|programs?|training|syllabus|curriculum|tuition|fees?|batches?|enrol|enroll|placement|eligibility|payment|pay|installments?|instalments?|upi)\b/i.test(String(text || ''));
}

function isBroadCourseQuestion(text) {
  const value = String(text || '').trim();
  return /\b(courses?|programs?|training)\b/i.test(value)
    && !/\b(syllabus|curriculum|fee|fees|price|cost|duration|eligib|batch|placement|enrol|enroll|admission|payment|pay|installments?|instalments?|upi)\b/i.test(value);
}

function getCourseTopicQuery(topicId) {
  const value = String(topicId || '');
  if (value.startsWith('course_name:')) {
    try {
      const name = Buffer.from(value.slice('course_name:'.length), 'base64url').toString('utf8').trim();
      return name && name.length <= 120 ? `Tell me about the ${name} course.` : null;
    } catch {
      return null;
    }
  }
  return COURSE_TOPICS.find((topic) => topic.id === value.replace(/^course_topic:/, ''))?.query || null;
}

function getAvailableCourses(chunks = []) {
  const text = chunks.map((chunk) => String(chunk.content || '')).join('\n');
  const names = new Set();
  const patterns = [
    /(?:^|\n)\s*(?:course|program)(?:\s+name)?\s*:\s*([^\n.;]{2,120})/gi,
    /(?:available|offered|our)\s+(?:courses?|programs?)\s*:\s*\n((?:\s*(?:[-*•]|\d+[.)])\s*[^\n]+\n?)+)/gi
  ];

  for (const match of text.matchAll(patterns[0])) {
    const name = match[1].trim().replace(/[\s,]+$/, '');
    if (name.length >= 2 && !/^(?:courses?|programs?)$/i.test(name)) names.add(name);
  }
  for (const match of text.matchAll(patterns[1])) {
    for (const line of match[1].split('\n')) {
      const name = line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim();
      if (name.length >= 2 && name.length <= 120 && !/^(?:courses?|programs?)$/i.test(name)) names.add(name);
    }
  }

  return [...names].slice(0, 10);
}

function getCourseMenuItems(chunks = []) {
  const courseItems = getAvailableCourses(chunks)
    .map((name) => {
      const callbackData = `course_name:${Buffer.from(name, 'utf8').toString('base64url')}`;
      return Buffer.byteLength(callbackData, 'utf8') <= 64
        ? { id: callbackData, title: name }
        : null;
    })
    .filter(Boolean)
    .slice(0, 4);
  const topics = getAvailableCourseTopics(chunks)
    .map((topic) => ({ id: `course_topic:${topic.id}`, title: topic.title }))
    .slice(0, Math.max(0, 10 - courseItems.length));
  return [...courseItems, ...topics];
}

function getAvailableCourseTopics(chunks = []) {
  const content = chunks.map((chunk) => chunk.content || '').join('\n');
  if (!content.trim()) return [];
  return COURSE_TOPICS
    .filter((topic) => topic.id === 'counsellor' || topic.matches.test(content))
    .map(({ id, title }) => ({ id, title }));
}

// Telegram uses ONE shared knowledge base for every connected bot: a source scoped
// to any Telegram bot of the workspace is visible to all Telegram bots. Other
// integrations (e.g. WhatsApp) keep their existing per-channel scoping.
const SHARED_KB_PLATFORMS = new Set(['telegram']);
function sharedPlatformFor(integration) {
  const key = String(integration || '').trim().toLowerCase();
  return SHARED_KB_PLATFORMS.has(key) ? key : null;
}

async function retrieveMessagingKnowledge({ query: searchText, integration, workspaceId, accountId = null, channelId = null, limit = 8 }) {
  let scopedAccountId = null;
  if (accountId) {
    const scope = await queryOne(
      `SELECT 1
       FROM knowledge_account_scopes
       WHERE workspace_id = $1 AND integration = $2 AND external_account_id = $3`,
      [workspaceId, integration, String(accountId)]
    );
    if (scope) scopedAccountId = String(accountId);
  }

  return await searchKnowledge({
    workspaceId,
    query: searchText,
    integration,
    accountId: scopedAccountId,
    channelId,
    // Telegram: one shared knowledge base for every connected bot.
    sharedChannelPlatform: sharedPlatformFor(integration),
    limit
  });
}

const TELEGRAM_TOPIC_DEFINITIONS = {
  'menu:course_details': {
    label: 'Course Details',
    promptQuery: 'What courses are available, and what are their descriptions, curriculum, eligibility requirements, and duration?',
    searchQuery: 'course OR courses OR program OR programs OR training OR syllabus OR curriculum OR duration OR eligibility'
  },
  'menu:fees_payment': {
    label: 'Fees',
    promptQuery: 'What are the course fees, tuition structure, and payment options?',
    searchQuery: 'tuition OR course fee OR fees OR pricing OR payment options OR installments OR emi'
  },
  'menu:online_classes': {
    label: 'Online Classes',
    promptQuery: 'How are online classes delivered, and what online learning options are available?',
    searchQuery: 'online OR live OR virtual OR remote OR instructor OR self-study OR mode OR learning'
  },
  'menu:class_timings': {
    label: 'Class Timings',
    promptQuery: 'What batch schedules and class timings are available?',
    searchQuery: 'timing OR timings OR schedule OR batch OR batches OR am OR pm OR timezone OR session'
  },
  'menu:about_company': {
    label: 'About Company',
    promptQuery: 'What does VirajeTech do, what are its background, services, training approach, and contact details?',
    searchQuery: 'virajetech OR company OR background OR services OR training OR mentor OR placement OR alumni OR contact OR address'
  },
  'menu:help_support': {
    label: 'Help',
    promptQuery: 'What support is available and what enquiry options can I ask about?',
    searchQuery: 'support OR admissions OR contact OR help OR mentoring OR doubts OR placement'
  }
};

function cleanPdfArtifactText(rawText) {
  let text = String(rawText || '')
    .replace(/©\s*\d{4}[^\n]*DataMites[^\n]*/gi, ' ')
    .replace(/Certified\s+[A-Z ]+\s*\|\s*Brochure\s*\|\s*©?\s*\d{4}[^\n]*/gi, ' ')
    .replace(/(?:^|\s)(?:n{1,6}|u|H)(?=\s+[A-Z|•✓🚀])/g, ' ')
    .replace(/\s{2,}/g, '  ')
    .trim();
  // Collapse spaced-out single-letter PDF headings like "G E N E R A T I V E" without merging adjacent words
  text = text.replace(/\b(?:[A-Z]\s){2,}[A-Z](?=\s{2,}|\s*[·—–|-]|$)/g, (seq) => seq.replace(/\s+/g, ''));
  return text.replace(/\s{2,}/g, ' ').trim();
}

function smartTitleCase(value) {
  const acronyms = new Map([
    ['ai', 'AI'],
    ['ml', 'ML'],
    ['nlp', 'NLP'],
    ['gpt', 'GPT'],
    ['aws', 'AWS'],
    ['gcp', 'GCP'],
    ['devops', 'DevOps'],
    ['mlops', 'MLOps'],
    ['aiops', 'AIOps'],
    ['rag', 'RAG'],
    ['llm', 'LLM'],
    ['llms', 'LLMs'],
    ['api', 'API'],
    ['apis', 'APIs'],
    ['virajetech', 'VirajeTech'],
    ['usa', 'USA'],
    ['uk', 'UK'],
    ['it', 'IT']
  ]);
  return String(value || '')
    .split(/\s+/)
    .filter(Boolean)
    .map((word, idx) => {
      const lower = word.toLowerCase();
      if (acronyms.has(lower)) return acronyms.get(lower);
      if (idx > 0 && ['and', 'or', 'for', 'of', 'to', 'in', 'with', 'the', '&'].includes(lower)) return lower;
      if (lower.includes('-')) {
        return lower.split('-').map((part) => acronyms.get(part) || (part.charAt(0).toUpperCase() + part.slice(1))).join('-');
      }
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ');
}

function isCompanyOnlySource(source, chunks = []) {
  const fileName = String(source?.source_name || source?.metadata?.originalName || '').toLowerCase();
  const normalizedFile = fileName.replace(/[_.-]+/g, ' ');
  const combined = cleanPdfArtifactText(chunks.slice(0, 3).map((c) => c.content || '').join(' '));
  const opening = combined.slice(0, 400);

  if (/\b(alumni|testimonials?|company\s*profile|about\s*(company|us))\b/i.test(normalizedFile)) {
    return true;
  }
  const hasCompanyHeader = /\b(alumni success stories|real people\.\s*real transformations|company profile|about the company)\b/i.test(opening);
  const hasIndividualCourseHeader = /\b(program brochure|about the course|module\s*1\b|syllabus|mega ai jobs program|ai master program|training)\b/i.test(opening);
  return hasCompanyHeader && !hasIndividualCourseHeader;
}

function extractCourseTitleFromSource(source, chunks = []) {
  const rawName = String(source?.source_name || source?.metadata?.originalName || '').trim();
  const baseName = rawName.replace(/\.pdf$/i, '').replace(/\s*\(\d+\)\s*/g, ' ').replace(/[_-]+/g, ' ').trim();
  const headText = cleanPdfArtifactText(chunks.slice(0, 2).map((c) => c.content || '').join(' ')).slice(0, 500);

  // 1. "CERTIFIED <COURSE> PROGRAM BROCHURE"
  const brochureMatch = headText.match(/CERTIFIED\s+([A-Z0-9 &/+-]{3,45}?)\s+PROGRAM\s+BROCHURE/i);
  if (brochureMatch) {
    return smartTitleCase(brochureMatch[1].trim());
  }

  // 2. Named Multi-Cloud / DevOps header or Course filename
  if (/multi[\s-]*cloud/i.test(baseName) || /aws\s*\|\s*azure\s*\|\s*gcp/i.test(headText)) {
    return 'Multi-Cloud & DevOps';
  }

  // 3. Explicit program title in document header
  if (/mega\s+ai\s+jobs\s+program/i.test(headText) || /mega\s*ai\s*jobs\s*program/i.test(baseName)) {
    return 'Mega AI Jobs Program';
  }
  if (/ai\s+master\s+program/i.test(headText) || /ai\s+master\s+program/i.test(baseName)) {
    return 'VirajeTech AI Master Program';
  }

  // 4. Generic fallback cleanly derived from source filename
  const cleaned = baseName
    .replace(/^virajetech\s+/i, '')
    .replace(/\bcourse\b/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return smartTitleCase(cleaned || baseName || 'Course Brochure');
}

function extractCourseHighlights(courseTitle, chunks = []) {
  const joinedRaw = chunks.map((c) => cleanPdfArtifactText(c.content || '')).join('\n');
  const joined = joinedRaw.replace(/\s+/g, ' ').trim();

  // Overview sentence extraction (prefer explicit "About the Course" or descriptive course paragraphs)
  let overview = '';
  const aboutMatch = joined.match(/About the Course\s+([^•●]{40,360}?)(?=\s+Module\s+\d|$)/i);
  if (aboutMatch) {
    overview = aboutMatch[1].trim();
  } else {
    const cleanSentences = joined
      .replace(/CERTIFIED\s+[A-Z ]+\s+PROGRAM\s+BROCHURE.*?(?=\b(?:Generative AI courses|Prompt Engineering|The course|This is a|Master\s)|$)/i, ' ')
      .replace(/\b(?:GENERATIVE\s*AI|PROMPT\s*ENGINEERING)\b(?=\s+(?:Generative|Prompt|courses))/g, ' ')
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.replace(/^[🚀🔥🏆🤖•●✓|\s]+/, '').trim())
      .filter((s) => (
        s.length >= 40
        && s.length <= 420
        && !/copyright|reproducing|datamites|limited seats|type "join"|table of contents|admissions and contacts|info@virajetech|h1b visa|tech layoffs|whatsapp/i.test(s)
      ));
    overview = cleanSentences.slice(0, 2).join(' ');
  }
  if (!overview) {
    overview = `${courseTitle} offers structured, hands-on industry training with mentor guidance.`;
  }
  if (overview.length > 340) {
    overview = `${overview.slice(0, 336).trim()}...`;
  }

  // Key modules / topics / specializations
  const topics = [];
  const seenTopics = new Set();
  const pushTopic = (rawTopic) => {
    const t = cleanPdfArtifactText(rawTopic)
      .replace(/^[-•●✓·\d.)\s]+/, '')
      .replace(/\s*[:\-–—]\s*$/, '')
      .trim();
    if (!t || t.length < 4 || t.length > 75) return;
    if (/^(table of contents|admissions|contacts|feedback|brochure|why virajetech)/i.test(t)) return;
    const key = t.toLowerCase();
    if (!seenTopics.has(key)) {
      seenTopics.add(key);
      topics.push(t);
    }
  };

  for (const m of joinedRaw.matchAll(/Module\s+\d+\s*:\s*([^\n•●]{4,70})/gi)) {
    pushTopic(m[1]);
  }
  if (topics.length === 0) {
    for (const m of joinedRaw.matchAll(/\b(\d{1,2})\.\s*([A-Z][A-Za-z0-9 &(),/-]{4,60})(?=\s+[A-Z0-9])/g)) {
      pushTopic(m[2]);
    }
  }
  if (topics.length === 0) {
    const specMatch = joined.match(/SPECIALISATIONS\s*&\s*CAREER PATHS\s+(.{20,400}?)(?=VISA TYPES|$)/i);
    if (specMatch) {
      for (const kw of ['Agentic AI', 'LangGraph & CrewAI', 'Databricks & Snowflake', 'Prompt Engineering', 'Solution Architecture', 'Quantum Computing']) {
        if (joined.toLowerCase().includes(kw.split(' ')[0].toLowerCase())) pushTopic(kw);
      }
    }
  }
  if (topics.length === 0) {
    for (const kw of ['Generative AI', 'Agentic AI', 'RAG & LangChain', 'AWS Cloud', 'Azure Cloud', 'DevOps & Kubernetes', 'Data Science & ML', 'Java Full Stack']) {
      if (joined.toLowerCase().includes(kw.split(' ')[0].toLowerCase())) pushTopic(kw);
    }
  }

  // Outcomes / structure highlights
  const outcomes = [];
  if (/hands-on|capstone|real[- ]world projects/i.test(joined)) {
    outcomes.push('Hands-on real-world projects & practical implementation');
  }
  if (/live\s+(?:training|online|instructor)|instructor[- ]led/i.test(joined)) {
    outcomes.push('Live instructor-led online sessions and mentor doubt clearing');
  }
  if (/placement\s+assistance|interview|resume|career/i.test(joined)) {
    outcomes.push('Resume support, interview preparation, and career assistance');
  }

  return {
    overview,
    topics: topics.slice(0, 6),
    outcomes: outcomes.slice(0, 3)
  };
}

async function verifyCoursePdfAccess(source, workspaceId) {
  if (!source?.media_asset_id) {
    return { accessible: false, reason: 'no_media_asset' };
  }
  const asset = await mediaStorage.getWorkspaceMediaById(source.media_asset_id, workspaceId);
  if (!asset) {
    return { accessible: false, reason: 'asset_not_found' };
  }
  const resolved = await mediaStorage.resolveMediaStreamOrUrl(asset);
  const safeFileName = String(asset.original_name || source.source_name || 'course-brochure.pdf').trim();
  if (resolved?.driver === 's3') {
    return {
      accessible: Boolean(resolved.signedUrl),
      driver: 's3',
      assetId: asset.id,
      fileName: safeFileName,
      sizeBytes: Number(asset.size_bytes || 0),
      signedUrl: resolved.signedUrl || null
    };
  }
  const accessible = Boolean(resolved?.exists && resolved?.filePath && fs.existsSync(resolved.filePath));
  return {
    accessible,
    driver: 'local',
    assetId: asset.id,
    fileName: safeFileName,
    sizeBytes: Number(asset.size_bytes || 0),
    filePath: accessible ? resolved.filePath : null
  };
}

async function listKnowledgeCourses({ workspaceId, channelId = null, integration = 'telegram' } = {}) {
  const sources = await query(
    `SELECT *
     FROM knowledge_sources
     WHERE workspace_id = $1
       AND is_active = true
       AND ingestion_status = 'ready'
       AND (
         channel_id IS NULL
         OR ($2::text IS NOT NULL AND channel_id = $2)
         OR ($4::text IS NOT NULL AND EXISTS (
           SELECT 1 FROM channels ch
           WHERE ch.id = knowledge_sources.channel_id AND ch.workspace_id = knowledge_sources.workspace_id AND ch.platform = $4
         ))
       )
       AND (integration_scope IS NULL OR integration_scope @> ARRAY[$3::text])
     ORDER BY created_at ASC`,
    [workspaceId, channelId || null, integration, sharedPlatformFor(integration)]
  );

  const courses = [];
  for (const source of sources) {
    const chunks = await query(
      `SELECT id, chunk_index, content, metadata
       FROM knowledge_chunks
       WHERE workspace_id = $1
         AND source_id = $2
         AND generation = $3
       ORDER BY chunk_index ASC`,
      [workspaceId, source.id, source.active_generation || 1]
    );
    if (chunks.length === 0) continue;
    if (isCompanyOnlySource(source, chunks)) continue;

    const title = extractCourseTitleFromSource(source, chunks);
    const highlights = extractCourseHighlights(title, chunks);
    const pdfAccess = await verifyCoursePdfAccess(source, workspaceId);
    courses.push({
      sourceId: source.id,
      sourceName: source.source_name,
      title,
      shortButtonTitle: title.length > 36 ? `${title.slice(0, 33).trim()}...` : title,
      mediaAssetId: source.media_asset_id || null,
      pdfAvailable: Boolean(pdfAccess.accessible),
      pdfFileName: pdfAccess.fileName || source.source_name,
      ...highlights,
      chunks
    });
  }

  return courses;
}

async function getKnowledgeCourseById({ workspaceId, sourceId }) {
  if (!sourceId || !/^[0-9a-f-]{36}$/i.test(String(sourceId).trim())) {
    return null;
  }
  const source = await queryOne(
    `SELECT *
     FROM knowledge_sources
     WHERE id = $1 AND workspace_id = $2 AND is_active = true AND ingestion_status = 'ready'`,
    [String(sourceId).trim(), workspaceId]
  );
  if (!source) return null;

  const chunks = await query(
    `SELECT id, chunk_index, content, metadata
     FROM knowledge_chunks
     WHERE workspace_id = $1 AND source_id = $2 AND generation = $3
     ORDER BY chunk_index ASC`,
    [workspaceId, source.id, source.active_generation || 1]
  );
  if (chunks.length === 0 || isCompanyOnlySource(source, chunks)) return null;

  const title = extractCourseTitleFromSource(source, chunks);
  const highlights = extractCourseHighlights(title, chunks);
  const pdfAccess = await verifyCoursePdfAccess(source, workspaceId);

  return {
    sourceId: source.id,
    sourceName: source.source_name,
    title,
    mediaAssetId: source.media_asset_id || null,
    pdfAvailable: Boolean(pdfAccess.accessible),
    pdfAccess,
    ...highlights,
    chunks
  };
}

async function listCompanyKnowledgeSources({ workspaceId, channelId = null, integration = 'telegram' } = {}) {
  const sources = await query(
    `SELECT *
     FROM knowledge_sources
     WHERE workspace_id = $1
       AND is_active = true
       AND ingestion_status = 'ready'
       AND (
         channel_id IS NULL
         OR ($2::text IS NOT NULL AND channel_id = $2)
         OR ($4::text IS NOT NULL AND EXISTS (
           SELECT 1 FROM channels ch
           WHERE ch.id = knowledge_sources.channel_id AND ch.workspace_id = knowledge_sources.workspace_id AND ch.platform = $4
         ))
       )
       AND (integration_scope IS NULL OR integration_scope @> ARRAY[$3::text])
     ORDER BY created_at ASC`,
    [workspaceId, channelId || null, integration, sharedPlatformFor(integration)]
  );

  const companySources = [];
  for (const source of sources) {
    const chunks = await query(
      `SELECT id, chunk_index, content, metadata
       FROM knowledge_chunks
       WHERE workspace_id = $1 AND source_id = $2 AND generation = $3
       ORDER BY chunk_index ASC`,
      [workspaceId, source.id, source.active_generation || 1]
    );
    if (chunks.length === 0) continue;
    const combined = chunks.map((c) => c.content || '').join(' ');
    const companyOnly = isCompanyOnlySource(source, chunks);
    const hasCompanySection = companyOnly
      || /\b(about virajetech|global software development|why 12,000\+ professionals|alumni success|virajetech\s+—?\s*global ai)\b/i.test(combined);
    if (hasCompanySection) {
      companySources.push({
        sourceId: source.id,
        sourceName: source.source_name,
        companyOnly,
        chunks
      });
    }
  }
  return companySources;
}

function hasExplicitFeeAmounts(chunks = []) {
  const joined = chunks.map((c) => cleanPdfArtifactText(c.content || '')).join('\n');
  if (!joined.trim()) return false;
  // Look for explicit currency fee figures near tuition/fee/cost/price words (NOT salary ranges!)
  const lines = joined.split(/(?<=[.!?\n])\s+/);
  return lines.some((line) => {
    const hasFeeWord = /\b(tuition|course fee|program fee|fees structure|fee is|cost is|price is|installment|emi)\b/i.test(line);
    const hasCurrencyNum = /(?:[$₹€£]|INR|USD|Rs\.?)\s*\d[\d,]*/i.test(line);
    const isSalaryLine = /\b(salary|salaries|package|placed|year|\/yr)\b/i.test(line);
    return hasFeeWord && hasCurrencyNum && !isSalaryLine;
  });
}

function hasExplicitClassTimings(chunks = []) {
  const joined = chunks.map((c) => cleanPdfArtifactText(c.content || '')).join('\n');
  if (!joined.trim()) return false;
  // Look for concrete clock schedules (e.g. 7:00 PM IST, 10 AM - 2 PM, Mon-Fri 8:00 AM)
  return /\b\d{1,2}(?::\d{2})?\s*(?:AM|PM)(?:\s*[-–to]+\s*\d{1,2}(?::\d{2})?\s*(?:AM|PM))?(?:\s*(?:IST|EST|PST|UTC|GMT))?\b/i.test(joined);
}

async function extractVerifiedContactDetails({ workspaceId } = {}) {
  const phoneSetting = await queryOne("SELECT value FROM settings WHERE workspace_id = $1 AND key = 'TELEGRAM_HUMAN_HELP_PHONE'", [workspaceId]);
  const emailSetting = await queryOne("SELECT value FROM settings WHERE workspace_id = $1 AND key = 'TELEGRAM_HUMAN_HELP_EMAIL'", [workspaceId]);

  const chunks = await query(
    `SELECT c.content
     FROM knowledge_chunks c
     JOIN knowledge_sources s ON s.id = c.source_id AND s.workspace_id = c.workspace_id
     WHERE c.workspace_id = $1 AND s.is_active = true AND c.generation = s.active_generation
     LIMIT 30`,
    [workspaceId]
  );
  const text = chunks.map((c) => cleanPdfArtifactText(c.content || '')).join(' ');

  let phone = String(phoneSetting?.value || '').trim();
  let email = String(emailSetting?.value || '').trim();
  let website = '';

  if (!phone) {
    const m = text.match(/(\+?\d{1,3}[-\s]?)?\b86185[\s-]*01719\b|\+\d{1,3}[-\s]\d{8,12}/);
    if (m) phone = m[0].replace(/\s+/g, '');
  }
  if (!email) {
    const m = text.match(/[a-z0-9._%+-]+@virajetech\.com\b/i);
    if (m) email = m[0].toLowerCase().replace(/\s+/g, '');
  }
  const webMatch = text.match(/(?:https?:\/\/)?(?:www\.)?virajetech\.com\b/i);
  if (webMatch) {
    website = webMatch[0].startsWith('http') ? webMatch[0] : `https://${webMatch[0].replace(/^www\./i, 'www.')}`;
  }

  return { phone: phone || null, email: email || null, website: website || null };
}

async function retrieveTopicKnowledge({ topicId = null, query: searchText, integration, workspaceId, accountId = null, channelId = null, limit = 10 }) {
  const topic = topicId ? TELEGRAM_TOPIC_DEFINITIONS[topicId] : null;
  const effectiveQuery = topic ? topic.searchQuery : searchText;
  return await module.exports.retrieveMessagingKnowledge({
    query: effectiveQuery,
    integration,
    workspaceId,
    accountId,
    channelId,
    limit
  });
}

module.exports = {
  COURSE_TOPICS,
  TELEGRAM_TOPIC_DEFINITIONS,
  cleanPdfArtifactText,
  isCompanyOnlySource,
  extractCourseTitleFromSource,
  extractCourseHighlights,
  verifyCoursePdfAccess,
  listKnowledgeCourses,
  getKnowledgeCourseById,
  listCompanyKnowledgeSources,
  hasExplicitFeeAmounts,
  hasExplicitClassTimings,
  extractVerifiedContactDetails,
  isCourseQuestion,
  isBroadCourseQuestion,
  getCourseTopicQuery,
  getAvailableCourses,
  getCourseMenuItems,
  getAvailableCourseTopics,
  retrieveMessagingKnowledge,
  retrieveTopicKnowledge
};
