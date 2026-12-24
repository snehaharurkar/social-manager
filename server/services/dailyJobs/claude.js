/**
 * Daily jobs pack: Claude calls.
 *  1. researchJobs: Claude with the web search server tool finds current openings.
 *  2. structureJobs: Claude turns the research notes into validated JSON plus short marketing copy.
 * The app's own code (not the model) builds the final job lists and links from the JSON, and keeps
 * only jobs whose links came back in the search results.
 */
const crypto = require('node:crypto');
const { execute } = require('../../config/postgres');

const DEFAULT_MODEL = 'claude-opus-5-5';

// USD per 1M tokens [input, output]; web search is billed per search.
const PRICING = {
  'claude-opus-5-5': [4, 20],
  'claude-opus-5': [5, 25],
  'claude-sonnet-5-5': [2, 10],
  'claude-sonnet-5': [2, 10],
  'claude-haiku-5-5': [0.1, 0.5],
  'claude-opus-4-8': [5, 25],
  'claude-sonnet-4-6': [3, 15]
};
const WEB_SEARCH_USD_PER_SEARCH = 0.01;

function supportsDynamicWebSearch(model) {
  return /^claude-(opus|sonnet|haiku|fable|mythos)-(5|4-[6-9])/.test(String(model || ''));
}

function supportsServerFallbacks(model) {
  return /^claude-(opus-5-5|opus-5$|sonnet-5-5|fable-5-[12])/.test(String(model || ''));
}

function createClient(apiKey) {
  const Anthropic = require('@anthropic-ai/sdk');
  const Ctor = Anthropic.default || Anthropic;
  return new Ctor({ apiKey, maxRetries: 2, timeout: 15 * 60 * 1000 });
}

function estimateCost(model, usage = {}) {
  const [inUsd, outUsd] = PRICING[model] || PRICING[DEFAULT_MODEL];
  const input = Number(usage.input_tokens || 0) + Number(usage.cache_creation_input_tokens || 0) * 1.25 + Number(usage.cache_read_input_tokens || 0) * 0.1;
  const searches = Number(usage.server_tool_use?.web_search_requests || 0);
  return (input * inUsd + Number(usage.output_tokens || 0) * outUsd) / 1e6 + searches * WEB_SEARCH_USD_PER_SEARCH;
}

async function logUsage({ workspaceId, model, taskType, usage, latencyMs, status = 'success', error = null }) {
  try {
    const inputTokens = Number(usage?.input_tokens || 0);
    const outputTokens = Number(usage?.output_tokens || 0);
    await execute(
      `INSERT INTO ai_usage_logs (
         request_id, workspace_id, task_type, provider, model, status,
         input_tokens, output_tokens, total_tokens, estimated_cost_usd,
         latency_ms, tool_calls_count, attempts_count, error_code, error_message
       ) VALUES ($1,$2,$3,'anthropic',$4,$5,$6,$7,$8,$9,$10,$11,1,$12,$13)`,
      [
        crypto.randomUUID(), workspaceId, taskType, model, status,
        inputTokens, outputTokens, inputTokens + outputTokens,
        estimateCost(model, usage || {}), Math.round(latencyMs || 0),
        Number(usage?.server_tool_use?.web_search_requests || 0),
        error ? 'daily_jobs_error' : null, error ? String(error).slice(0, 400) : null
      ]
    );
  } catch {
    // usage logging must never break the pipeline
  }
}

function sumUsage(a = {}, b = {}) {
  return {
    input_tokens: Number(a.input_tokens || 0) + Number(b.input_tokens || 0),
    output_tokens: Number(a.output_tokens || 0) + Number(b.output_tokens || 0),
    cache_creation_input_tokens: Number(a.cache_creation_input_tokens || 0) + Number(b.cache_creation_input_tokens || 0),
    cache_read_input_tokens: Number(a.cache_read_input_tokens || 0) + Number(b.cache_read_input_tokens || 0),
    server_tool_use: {
      web_search_requests: Number(a.server_tool_use?.web_search_requests || 0) + Number(b.server_tool_use?.web_search_requests || 0)
    }
  };
}

/** Collects every https URL anywhere in the response content (search results, citations, text). */
function collectUrls(value, out = new Set()) {
  const text = typeof value === 'string' ? value : JSON.stringify(value || '');
  const re = /https?:\/\/[^\s"'<>\\)\]]+/g;
  let m;
  while ((m = re.exec(text))) out.add(m[0].replace(/[.,;:]+$/, ''));
  return out;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function textOf(message) {
  return (message?.content || [])
    .filter((b) => b.type === 'text' && b.text)
    .map((b) => b.text)
    .join('\n')
    .trim();
}

async function streamFinal(client, params) {
  const useBeta = Boolean(params.betas);
  const stream = useBeta ? client.beta.messages.stream(params) : client.messages.stream(params);
  return await stream.finalMessage();
}

function buildResearchPrompt({ todayIst, focus, maxJobs, maxAgeDays, recentJobs }) {
  const recent = recentJobs.length
    ? `\nWe already posted these in the last two weeks. Do not repeat them unless the opening is new:\n${recentJobs.map((j) => `- ${j}`).join('\n')}\n`
    : '';
  return `Today is ${todayIst} (India time).

Find up to ${maxJobs} real job openings that are open today for this audience:
${focus}

Rules:
- Use web search. Only list openings you found in today's search results. Never invent a job, company, salary or link.
- Each opening must have an apply link: the company's own careers page or a well-known job board page for that exact opening.
- Skip openings posted more than ${maxAgeDays} days ago, and openings whose last date to apply has passed.
- Skip anything that asks candidates to pay a fee, and anything that looks like a scam.
- Prefer a mix of companies and cities. Prefer openings for freshers and early-career candidates when the audience allows it.
${recent}
For each opening write: job title, company, location, experience needed, qualification, salary (only if the source shows it), job type, posted date, last date to apply (only if the source shows it), apply link, and the page where you found it.`;
}

/** Step 1: web research. Returns { notes, urls, usage, model }. */
async function researchJobs({ apiKey, model = DEFAULT_MODEL, todayIst, focus, maxJobs = 8, maxAgeDays = 7, recentJobs = [], workspaceId, clientImpl = null }) {
  const client = clientImpl || createClient(apiKey);
  const started = Date.now();
  const tools = [
    {
      type: supportsDynamicWebSearch(model) ? 'web_search_20260318' : 'web_search_20250305',
      name: 'web_search',
      max_uses: 15,
      user_location: { type: 'approximate', country: 'IN', timezone: 'Asia/Kolkata' }
    }
  ];
  const messages = [{ role: 'user', content: buildResearchPrompt({ todayIst, focus, maxJobs, maxAgeDays, recentJobs }) }];
  const base = {
    model,
    max_tokens: 32000,
    system: 'You research current job openings for Virajetech, an IT training institute in India, which shares free daily job updates with its students. Be accurate: a wrong link or a closed opening hurts students.',
    tools,
    output_config: { effort: 'medium' }
  };
  if (supportsServerFallbacks(model)) {
    base.betas = ['server-side-fallback-2026-07-01'];
    base.fallbacks = 'default';
  }

  let usage = {};
  let message;
  const urls = new Set();
  const texts = [];
  try {
    for (let turn = 0; turn < 5; turn++) {
      message = await streamFinal(client, { ...base, messages });
      usage = sumUsage(usage, message.usage);
      collectUrls(message.content, urls);
      const t = textOf(message);
      if (t) texts.push(t);
      if (message.stop_reason !== 'pause_turn') break;
      // Server tool loop hit its iteration limit: send the turn back so Claude continues.
      messages.push({ role: 'assistant', content: message.content });
    }
  } catch (err) {
    await logUsage({ workspaceId, model, taskType: 'daily_jobs_research', usage, latencyMs: Date.now() - started, status: 'failed', error: err.message });
    throw err;
  }
  await logUsage({ workspaceId, model, taskType: 'daily_jobs_research', usage, latencyMs: Date.now() - started });

  if (message?.stop_reason === 'refusal') {
    throw new Error('Claude declined the job search request. Check the search focus text in Daily Jobs settings.');
  }
  const notes = texts.join('\n\n').trim();
  if (!notes) throw new Error('Claude returned no job research notes.');
  return { notes, urls: [...urls], usage, model: message?.model || model };
}

const STRUCTURE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['jobs', 'headline', 'intro', 'hashtags'],
  properties: {
    jobs: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'company', 'location', 'experience', 'qualification', 'salary', 'jobType', 'postedDate', 'lastDate', 'applyUrl', 'sourceUrl', 'category'],
        properties: {
          title: { type: 'string' },
          company: { type: 'string' },
          location: { type: 'string' },
          experience: { type: 'string' },
          qualification: { type: 'string' },
          salary: { type: 'string', description: 'Empty when the source does not show it' },
          jobType: { type: 'string', description: 'Full-time, Internship, Contract and so on' },
          postedDate: { type: 'string', description: 'YYYY-MM-DD or empty' },
          lastDate: { type: 'string', description: 'YYYY-MM-DD or empty' },
          applyUrl: { type: 'string' },
          sourceUrl: { type: 'string' },
          category: { type: 'string', description: 'For example Software, Data, Cloud, Testing, Government' }
        }
      }
    },
    headline: { type: 'string', description: 'One short sentence for the top of the post, no emojis' },
    intro: { type: 'string', description: 'Two friendly sentences in simple English for students. No promises of jobs or placement.' },
    hashtags: { type: 'array', items: { type: 'string' }, description: '5 to 8 hashtags without the # sign' }
  }
};

/** Step 2: turn notes into JSON (structured outputs). Returns { jobs, headline, intro, hashtags, usage }. */
async function structureJobs({ apiKey, model = DEFAULT_MODEL, notes, todayIst, brandName = 'Virajetech', workspaceId, clientImpl = null }) {
  const client = clientImpl || createClient(apiKey);
  const started = Date.now();
  const params = {
    model,
    max_tokens: 16000,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: STRUCTURE_SCHEMA } },
    system: `You turn job research notes into clean data for ${brandName}'s daily job post. Copy facts and links exactly from the notes. Leave a field empty when the notes do not give it. Drop any opening that has no apply link.`,
    messages: [{ role: 'user', content: `Today is ${todayIst}.\n\nResearch notes:\n\n${notes}` }]
  };
  let message;
  try {
    message = await streamFinal(client, params);
  } catch (err) {
    await logUsage({ workspaceId, model, taskType: 'daily_jobs_structure', usage: {}, latencyMs: Date.now() - started, status: 'failed', error: err.message });
    throw err;
  }
  await logUsage({ workspaceId, model, taskType: 'daily_jobs_structure', usage: message.usage, latencyMs: Date.now() - started });
  if (message.stop_reason === 'refusal') throw new Error('Claude declined to format the job list.');
  if (message.stop_reason === 'max_tokens') throw new Error('The job list was cut off (max tokens). Lower "jobs per day" in Daily Jobs settings.');
  let parsed;
  try {
    parsed = JSON.parse(textOf(message));
  } catch {
    throw new Error('Claude returned job data that is not valid JSON.');
  }
  return { ...parsed, usage: message.usage };
}

function normalizeDate(value) {
  const s = String(value || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}

/**
 * Keeps only jobs that are complete, still open, and whose apply link (or source page) is on a
 * site that appeared in the search results. Returns { jobs, dropped: [{ title, reason }] }.
 */
function validateJobs(rawJobs = [], { searchUrls = [], todayIst, maxAgeDays = 7, maxJobs = 8 }) {
  const searchHosts = new Set(searchUrls.map(hostOf).filter(Boolean));
  const today = new Date(`${todayIst}T00:00:00Z`);
  const jobs = [];
  const dropped = [];
  const seen = new Set();
  for (const raw of rawJobs) {
    const job = {
      title: String(raw.title || '').trim().slice(0, 160),
      company: String(raw.company || '').trim().slice(0, 120),
      location: String(raw.location || '').trim().slice(0, 120),
      experience: String(raw.experience || '').trim().slice(0, 80),
      qualification: String(raw.qualification || '').trim().slice(0, 120),
      salary: String(raw.salary || '').trim().slice(0, 80),
      jobType: String(raw.jobType || '').trim().slice(0, 40),
      postedDate: normalizeDate(raw.postedDate),
      lastDate: normalizeDate(raw.lastDate),
      applyUrl: String(raw.applyUrl || '').trim(),
      sourceUrl: String(raw.sourceUrl || '').trim(),
      category: String(raw.category || '').trim().slice(0, 40)
    };
    const label = `${job.title || '?'} at ${job.company || '?'}`;
    if (!job.title || !job.company) { dropped.push({ title: label, reason: 'missing title or company' }); continue; }
    if (!/^https:\/\//i.test(job.applyUrl)) { dropped.push({ title: label, reason: 'no https apply link' }); continue; }
    const applyHost = hostOf(job.applyUrl);
    const sourceHost = hostOf(job.sourceUrl);
    const hostSeen = (h) => h && [...searchHosts].some((s) => s === h || s.endsWith(`.${h}`) || h.endsWith(`.${s}`));
    if (searchHosts.size > 0 && !hostSeen(applyHost) && !hostSeen(sourceHost)) {
      dropped.push({ title: label, reason: 'link not found in search results' });
      continue;
    }
    if (job.lastDate && new Date(`${job.lastDate}T00:00:00Z`) < today) { dropped.push({ title: label, reason: 'last date has passed' }); continue; }
    if (job.postedDate) {
      const ageDays = (today - new Date(`${job.postedDate}T00:00:00Z`)) / 86400000;
      if (ageDays > maxAgeDays) { dropped.push({ title: label, reason: `posted ${Math.round(ageDays)} days ago` }); continue; }
    }
    const key = jobKey(job);
    if (seen.has(key)) { dropped.push({ title: label, reason: 'duplicate in today\'s list' }); continue; }
    seen.add(key);
    jobs.push(job);
    if (jobs.length >= maxJobs) break;
  }
  return { jobs, dropped };
}

/** Stable key used to avoid posting the same opening twice across days. */
function jobKey(job) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  // Same company, role and city counts as the same opening even if a job board gives it a new link.
  const basis = `${norm(job.company)}|${norm(job.title)}|${norm(job.location)}`;
  return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 32);
}

module.exports = {
  DEFAULT_MODEL,
  researchJobs,
  structureJobs,
  validateJobs,
  jobKey,
  collectUrls,
  estimateCost,
  supportsDynamicWebSearch,
  STRUCTURE_SCHEMA,
  buildResearchPrompt
};
