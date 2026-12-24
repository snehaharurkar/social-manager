/**
 * The Telegram bot's course menu, for WhatsApp.
 *
 * Same categories, courses, brochures and wording, built from the shared course catalog
 * and Knowledge Hub. WhatsApp allows 3 buttons or one list of 10 rows per message and no
 * link buttons, so long lists are split into pages and links go into the message text.
 *
 * On for partner (BSP) accounts, off for direct Meta accounts unless switched on.
 */
const { query, parseJsonField } = require('../db');
const courseCatalog = require('./knowledge/courseCatalog');
const messagingKnowledge = require('./knowledge/messagingKnowledge');
const { isBspAccount } = require('./whatsappBsp');
const { clip } = require('./whatsappBsp/common');
const { buildDefaultWelcomeConfig } = require('./whatsappSchema');
const { logger } = require('./logger');

const PORTAL_URL = 'https://virajetechcontent.netlify.app/';
const COMPANY_URL = 'http://www.virajetech.com/';
const WELCOME_MESSAGE = [
  'Welcome to VirajeTech! 👋',
  '',
  "I'm the VirajeTech course assistant. I can help you explore our programs, understand course details, and connect with our admissions team.",
  '',
  'How can I help you today?'
].join('\n');
const UNAVAILABLE_MESSAGE = "I don't have those exact details right now. Please connect with our admissions team via Talk to Human, or tap Main Menu to explore other options.";

const MAX_BODY = 1024;
const MAX_ROWS = 10;
const BTN_MENU = { id: 'cmd_menu', title: '🏠 Main Menu' };
const BTN_HUMAN = { id: 'cmd_human', title: '👤 Talk to Human' };
const BTN_CATEGORIES = { id: 'menu:course_details', title: '⬅️ All Categories' };
const NAV_BUTTONS = [BTN_MENU, BTN_HUMAN];

const MAIN_MENU_ROWS = [
  { id: 'menu:course_details', title: '📚 Course Details', description: 'Browse courses by category' },
  { id: 'menu:fees_payment', title: '💰 Fees' },
  { id: 'menu:online_classes', title: '💻 Online Classes' },
  { id: 'menu:class_timings', title: '🕒 Class Timings' },
  { id: 'menu:about_company', title: '🏢 About Company' },
  { id: 'menu:explore_all', title: '🌐 Explore All Courses' },
  BTN_HUMAN
];

const GREETING_RE = /^(hi+|hello+|hey+|good morning|good afternoon|good evening|howdy|namaste|menu|main menu|options|start|start over)(\s+(there|bot|team|assistant))?[!. ,]*$/i;
const MENU_WORD_RE = /^(menu|main menu|options|start over)[!. ,]*$/i;
const TEXT_ACTIONS = {
  'course details': 'menu:course_details', courses: 'menu:course_details', 'all courses': 'menu:course_details',
  fees: 'menu:fees_payment', 'fees & payment': 'menu:fees_payment', 'online classes': 'menu:online_classes',
  'class timings': 'menu:class_timings', timings: 'menu:class_timings', 'about company': 'menu:about_company',
  'explore all courses': 'menu:explore_all', 'talk to human': 'cmd_human'
};
const ACTION_RE = /^(cmd_menu|cmd_human|menu:[a-z_]+|cats:\d+|cat:[0-9a-f-]{36}(:\d+)?|crs:[0-9a-f-]{36}|course_src:[0-9a-f-]{36}|course_pdf:[0-9a-f-]{36})$/i;

const TOPIC_QUERIES = Object.fromEntries(
  Object.entries(messagingKnowledge.TELEGRAM_TOPIC_DEFINITIONS).map(([id, topic]) => [id, topic.promptQuery])
);

function isCourseMenuEnabled(account) {
  const setting = account?.aiConfig?.courseMenuEnabled;
  return typeof setting === 'boolean' ? setting : isBspAccount(account);
}

const squash = (value) => String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** WhatsApp rejects repeated titles, and some partners return only the title of a tap. */
function uniqueTitles(items, max) {
  const seen = new Set();
  return items.map((item) => {
    let title = clip(item.title, max);
    for (let n = 2; seen.has(title); n++) title = `${clip(item.title, max - String(n).length - 1)} ${n}`;
    seen.add(title);
    const cut = title !== item.title;
    return { ...item, title, ...(cut && !item.description ? { description: clip(item.title, 72) } : {}) };
  });
}

const listStep = (type, text, rows, buttonText, extra = {}) => ({ type, text, list: { rows: uniqueTitles(rows, 24), buttonText }, ...extra });
const buttonStep = (type, text, buttons = NAV_BUTTONS, extra = {}) => ({ type, text, buttons: uniqueTitles(buttons, 20), ...extra });

/** One page of rows plus navigation rows, never more than WhatsApp's 10. */
function pageRows(items, page, pageId, nav) {
  if (items.length + nav.length <= MAX_ROWS) return [...items, ...nav];
  const size = MAX_ROWS - nav.length - 2;
  const pages = Math.ceil(items.length / size);
  const current = Math.min(Math.max(1, page), pages);
  const rows = items.slice((current - 1) * size, current * size);
  if (current < pages) rows.push({ id: pageId(current + 1), title: '➡️ More', description: `Page ${current + 1} of ${pages}` });
  if (current > 1) rows.push({ id: pageId(current - 1), title: '⬅️ Previous', description: `Page ${current - 1} of ${pages}` });
  return [...rows, ...nav];
}

function linkLines(links) {
  return links.slice(0, 3).map((l) => `🔗 ${l.title}: ${l.url}`);
}

function mainMenuStep(account, { welcome, contactName }) {
  const configured = String(account.welcomeConfig?.message || '').trim();
  const custom = configured && configured !== buildDefaultWelcomeConfig().message ? configured.replace(/\{\{?name\}?\}/gi, contactName || 'there') : WELCOME_MESSAGE;
  return listStep('course_menu_main', welcome ? custom : 'Please select an option below to get started.', MAIN_MENU_ROWS, 'Main Menu');
}

async function categoriesStep(workspaceId, page, intro = 'Please choose a course category:') {
  const categories = await courseCatalog.listCategories(workspaceId, { activeOnly: true });
  if (categories.length === 0) return buttonStep('catalog_empty', `Browse our full course catalog and program details here:\n${PORTAL_URL}`);
  const items = categories.map((c) => ({ id: `cat:${c.id}`, title: `${c.emoji ? `${c.emoji} ` : ''}${c.name}` }));
  return listStep('catalog_categories', intro, pageRows(items, page, (n) => `cats:${n}`, [BTN_MENU]), 'View Categories');
}

async function categoryStep(workspaceId, categoryId, page) {
  const offerings = await courseCatalog.getCategoryOfferings(workspaceId, categoryId);
  if (!offerings) return categoriesStep(workspaceId, 1, 'That course category is no longer available. Please choose another one:');
  const { category, documents, courses, links } = offerings;
  const items = [
    ...documents.map((d) => ({ id: `course_src:${d.sourceId}`, title: `📘 ${d.title}` })),
    ...courses.map((c) => ({ id: `crs:${c.id}`, title: `🎓 ${c.name}` }))
  ];
  const heading = [`*${category.emoji ? `${category.emoji} ` : ''}${category.name}*`, category.description || ''].filter(Boolean).join('\n');
  const linkText = links.length ? `\n\n${linkLines(links).join('\n')}` : '';
  if (items.length === 0) {
    return buttonStep('catalog_category', `${heading}\n\nCourse details for ${category.name} are being updated. Our team can share them with you right away.${linkText}`, [BTN_HUMAN, BTN_CATEGORIES, BTN_MENU]);
  }
  return listStep('catalog_category', `${heading}\n\nChoose a course to see its details:${linkText}`, pageRows(items, page, (n) => `cat:${category.id}:${n}`, [BTN_CATEGORIES, BTN_MENU]), 'View Courses', { categoryId: category.id });
}

const backButton = (category) => (category ? { id: `cat:${category.id}`, title: `⬅️ ${category.name}` } : BTN_CATEGORIES);

async function courseCardStep(workspaceId, courseId) {
  const course = await courseCatalog.getCourse(workspaceId, courseId);
  if (!course || !course.is_active) return buttonStep('catalog_course_missing', 'That course is no longer listed. Please choose another one.', [BTN_CATEGORIES, BTN_MENU]);
  const links = await courseCatalog.listLinks(workspaceId, { activeOnly: true, courseId: course.id }).catch(() => []);
  const lines = [`*${course.name}*`, `Category: ${course.category_name}`];
  if (course.duration_text) lines.push(`⏱ ${course.duration_text}`);
  lines.push(`💰 Fee: ${course.fee_text || 'On request'}`);
  if (course.description) lines.push('', course.description);
  if (course.page_url || links.length) lines.push('');
  if (course.page_url) lines.push(`🌐 Course page: ${course.page_url}`);
  lines.push(...linkLines(links));
  return buttonStep('catalog_course', lines.join('\n'), [
    ...(course.knowledge_source_id ? [{ id: `course_src:${course.knowledge_source_id}`, title: '📄 Brochure' }] : []),
    backButton({ id: course.category_id, name: course.category_name }),
    BTN_MENU
  ], { courseId: course.id });
}

async function loadBrochureCourse(workspaceId, sourceId) {
  const course = await messagingKnowledge.getKnowledgeCourseById({ workspaceId, sourceId });
  if (!course) return { course: null, category: null };
  const category = await courseCatalog.getSourceCategory(workspaceId, sourceId).catch(() => null);
  // A brochure header that only names the category gets its title from the file name instead.
  if (category && squash(course.title) === squash(category.name)) course.title = courseCatalog.titleFromFileName(course.sourceName, course.title);
  return { course, category };
}

async function courseDetailStep(workspaceId, sourceId) {
  const { course, category } = await loadBrochureCourse(workspaceId, sourceId);
  if (!course) return buttonStep('catalog_course_missing', 'That course is no longer listed. Please choose another one.', [BTN_CATEGORIES, BTN_MENU]);
  const lines = [`*${course.title}*`, '', `*Overview*\n${course.overview}`];
  if (course.topics?.length) lines.push('', '*Key Topics Covered*', ...course.topics.map((t) => `• ${t}`));
  if (course.outcomes?.length) lines.push('', '*What You Will Gain*', ...course.outcomes.map((o) => `• ${o}`));
  if (!course.pdfAvailable) lines.push('', 'Note: Course PDF brochure is temporarily unavailable. Contact admissions for a copy.');
  return buttonStep('course_details', lines.join('\n'), [
    ...(course.pdfAvailable ? [{ id: `course_pdf:${course.sourceId}`, title: '📄 Download PDF' }] : []),
    backButton(category),
    BTN_MENU
  ], { sourceId: course.sourceId });
}

async function contactLines(workspaceId) {
  const contacts = await messagingKnowledge.extractVerifiedContactDetails({ workspaceId }).catch(() => ({}));
  const lines = [contacts.phone ? `Phone: ${contacts.phone}` : '', contacts.email ? `Email: ${contacts.email}` : ''].filter(Boolean);
  return { contacts, lines };
}

async function aboutCompanyStep(workspaceId) {
  const sources = await messagingKnowledge.listCompanyKnowledgeSources({ workspaceId, integration: 'telegram' });
  if (sources.length === 0) return null;
  const { contacts } = await contactLines(workspaceId);
  const website = contacts.website && !/virajetech\.com/i.test(contacts.website) ? contacts.website : COMPANY_URL;
  return buttonStep('about_company', [
    '🏢 *About VirajeTech*', '',
    'VirajeTech is a global software development, IT training, and placement company focused on helping individuals build industry-ready technology skills.', '',
    '*What We Do*',
    '• AI & Generative AI Training', '• Cloud Computing (AWS, Azure & GCP)', '• DevOps and MLOps', '• Agentic AI and Automation', '• Practical, project-based learning', '',
    '*Career Support*',
    '• Resume preparation', '• Mock interviews', '• Mentorship', '• Placement assistance and HR referrals', '',
    '*Contact Us*',
    `🌐 ${website}`, `📧 ${contacts.email || 'info@virajetech.com'}`, `📞 ${contacts.phone || '+91-8618501719'}`, '',
    `📚 All courses: ${PORTAL_URL}`
  ].join('\n'));
}

const ADMISSIONS_TOPICS = {
  'menu:fees_payment': {
    type: 'fees_admissions',
    isVerified: messagingKnowledge.hasExplicitFeeAmounts,
    text: '*Course Fees & Payment*\n\nFor course fee details, please connect with our admissions team. Our team will help you with the latest fee structure and available payment options.'
  },
  'menu:class_timings': {
    type: 'class_timings_admissions',
    isVerified: messagingKnowledge.hasExplicitClassTimings,
    text: '*Class Timings & Batch Schedules*\n\nFor the latest batch schedules and class timings, please contact our admissions team.'
  }
};

/** Fees and timings are only answered by AI when a document states them; otherwise admissions. */
async function admissionsStep(workspaceId, topicId) {
  const topic = ADMISSIONS_TOPICS[topicId];
  const found = await messagingKnowledge.retrieveTopicKnowledge({ topicId, query: '', integration: 'telegram', workspaceId, limit: 10 }).catch(() => ({ chunks: [] }));
  if (topic.isVerified(found?.chunks || [])) return null;
  const { lines } = await contactLines(workspaceId);
  return buttonStep(topic.type, [topic.text, lines.join('\n')].filter(Boolean).join('\n\n'));
}

const ONLINE_CLASSES_FALLBACK = '*Online Classes at VirajeTech*\n\nOur programs are delivered through 100% live instructor-led online training with hands-on labs, real-world capstone projects, guided mentor doubt-clearing, and career placement support.';

/** Finds the id behind a tapped title when the partner sent only the title. */
async function resolveReplyId({ account, phone, workspaceId, title }) {
  const wanted = String(title || '').trim();
  if (!wanted || wanted.length > 80) return null;
  const rows = await query(
    `SELECT interactive_json FROM whatsapp_messages
     WHERE workspace_id = $1 AND account_id = $2 AND phone_number = $3 AND direction = 'outbound' AND interactive_json IS NOT NULL
     ORDER BY created_at DESC LIMIT 10`,
    [workspaceId, account.id, phone]
  );
  const key = wanted.toLowerCase();
  const bare = squash(wanted);
  for (const row of rows) {
    const interactive = parseJsonField(row.interactive_json, {}) || {};
    const options = interactive.buttons || interactive.rows || [];
    const hit = options.find((o) => String(o.title || '').trim().toLowerCase() === key)
      || (bare && options.find((o) => squash(o.title) === bare));
    if (hit?.id) return String(hit.id);
  }
  return null;
}

/** Category named by a typed message such as "aws", "AWS courses" or "Full Stack". */
async function findTypedCategory(workspaceId, text) {
  const wanted = squash(String(text || '').replace(/\s+(courses?|programs?|training)\s*$/i, ''));
  if (!wanted || wanted.length > 40) return null;
  const categories = await courseCatalog.listCategories(workspaceId, { activeOnly: true });
  return categories.find((c) => squash(c.name) === wanted || c.slug.replace(/-/g, '') === wanted) || null;
}

/** What the customer asked the menu for, or null when the message is an ordinary question. */
async function readAction({ workspaceId, text, replyId, tapped }) {
  if (replyId && ACTION_RE.test(replyId)) return { id: replyId.toLowerCase(), tapped };
  const clean = String(text || '').trim();
  if (MENU_WORD_RE.test(clean)) return { id: 'cmd_menu', tapped: true };
  if (GREETING_RE.test(clean)) return { id: 'greeting', tapped: false };
  const typed = TEXT_ACTIONS[clean.toLowerCase().replace(/^[^\p{L}\p{N}]+/u, '').replace(/[!.?\s]+$/, '')];
  if (typed) return { id: typed, tapped: false };
  const category = await findTypedCategory(workspaceId, clean).catch(() => null);
  return category ? { id: `cat:${category.id}`, tapped: false } : null;
}

/** Message payloads for one step. Text over WhatsApp's limit goes first, the options follow. */
function stepMessages(step) {
  const out = [];
  let body = step.text;
  if (body.length > MAX_BODY) {
    out.push({ messageType: 'text', content: body });
    body = 'What would you like to do next?';
  }
  const interactive = step.list
    ? { type: 'list', body, buttonText: step.list.buttonText, sectionTitle: 'Options', rows: step.list.rows }
    : { type: 'button', body, buttons: step.buttons };
  out.push({ messageType: 'interactive', content: body, interactive });
  return out;
}

/** Navigation buttons under an ordinary answer, when the answer fits next to them. */
function answerWithNavigation(text) {
  if (String(text).length > MAX_BODY) return { messageType: 'text', content: text, interactive: null };
  return stepMessages(buttonStep('answer', text))[0];
}

async function sendBrochure({ workspaceId, sourceId, send }) {
  const { course, category } = await loadBrochureCourse(workspaceId, sourceId);
  const nav = [backButton(category), BTN_MENU];
  if (course?.pdfAvailable) {
    try {
      await send({
        messageType: 'document',
        content: `📄 ${course.title} — Official Course Brochure`,
        mediaUrl: `/api/upload/assets/${course.pdfAccess.assetId}`,
        mediaMime: 'application/pdf',
        mediaFilename: course.pdfAccess.fileName
      });
      return buttonStep('course_pdf_sent', `Here is the ${course.title} brochure. What would you like to do next?`, nav, { sourceId, fileName: course.pdfAccess.fileName });
    } catch (err) {
      logger.warn('whatsapp_brochure_send_failed', { workspaceId, sourceId, error: err.message });
    }
  }
  return buttonStep('course_pdf_unavailable', 'Sorry, the brochure PDF for this course is currently unavailable. Please choose another course or contact our admissions team.', [BTN_HUMAN, ...nav], { sourceId });
}

/**
 * Handles menu taps, greetings and typed menu words.
 * Returns null when the message should go on to the normal rules and AI answers.
 */
async function handleCourseMenuMessage({ account, workspaceId, text, replyId, tapped, contactName, isNewContact, paused, send, answerWithAi, handOff, resume }) {
  const action = await readAction({ workspaceId, text, replyId, tapped });
  // While a person has taken over, only a clear menu request brings the bot back.
  if (paused && !action?.tapped) return null;
  if (!action) {
    if (isNewContact) for (const message of stepMessages(mainMenuStep(account, { welcome: true, contactName }))) await send(message);
    return null;
  }
  if (paused) await resume();

  if (action.id === 'cmd_human') return handOff({ buttons: [BTN_MENU] });

  const id = action.id;
  const [kind, uuid, page] = id.split(':');
  let step = null;
  if (id === 'cmd_menu' || id === 'greeting') step = mainMenuStep(account, { welcome: id === 'greeting' || isNewContact, contactName });
  else if (id === 'menu:course_details') step = await categoriesStep(workspaceId, 1);
  else if (kind === 'cats') step = await categoriesStep(workspaceId, Number(uuid));
  else if (kind === 'cat') step = await categoryStep(workspaceId, uuid, Number(page || 1));
  else if (kind === 'crs') step = await courseCardStep(workspaceId, uuid);
  else if (kind === 'course_src') step = await courseDetailStep(workspaceId, uuid);
  else if (kind === 'course_pdf') step = await sendBrochure({ workspaceId, sourceId: uuid, send });
  else if (id === 'menu:explore_all') step = buttonStep('explore_all', `Browse our full course catalog and program details on the VirajeTech portal:\n${PORTAL_URL}`);
  else if (id === 'menu:about_company') step = await aboutCompanyStep(workspaceId);
  else if (ADMISSIONS_TOPICS[id]) step = await admissionsStep(workspaceId, id);

  if (!step) {
    const question = TOPIC_QUERIES[id];
    if (!question) step = mainMenuStep(account, { welcome: false });
    else {
      const ai = await answerWithAi(question, id);
      if (ai) {
        await send({ ...answerWithNavigation(ai.answer), aiGenerated: true, modelUsed: `${ai.provider}:${ai.model}` });
        return { type: 'ai_answered', topicId: id, reply: ai.answer, model: ai.model };
      }
      step = buttonStep('topic_fallback', id === 'menu:online_classes' ? ONLINE_CLASSES_FALLBACK : UNAVAILABLE_MESSAGE);
    }
  }

  for (const message of stepMessages(step)) await send(message);
  const { list: _list, buttons: _buttons, text: reply, ...meta } = step;
  return { ...meta, reply };
}

module.exports = {
  UNAVAILABLE_MESSAGE,
  isCourseMenuEnabled,
  resolveReplyId,
  answerWithNavigation,
  handleCourseMenuMessage
};
