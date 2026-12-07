const { queryOne } = require('../../db');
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
    limit
  });
}

module.exports = {
  COURSE_TOPICS,
  isCourseQuestion,
  isBroadCourseQuestion,
  getCourseTopicQuery,
  getAvailableCourses,
  getCourseMenuItems,
  getAvailableCourseTopics,
  retrieveMessagingKnowledge
};
