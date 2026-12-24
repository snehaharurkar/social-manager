/**
 * Daily jobs pipeline — LIVE test (real Claude API with web search, costs about $0.30 a run).
 * Skipped unless DAILY_JOBS_LIVE=1 and ANTHROPIC_API_KEY are set. It never posts anywhere.
 *   set DAILY_JOBS_LIVE=1 && npx vitest run tests/daily_jobs/daily_jobs.live.test.js
 */
const { researchJobs, structureJobs, validateJobs } = require('../../server/services/dailyJobs/claude');

const live = process.env.DAILY_JOBS_LIVE === '1' && Boolean(process.env.ANTHROPIC_API_KEY);

describe.skipIf(!live)('daily jobs (LIVE Claude web search, no posting)', () => {
  it('finds current openings with links that came from the search results', async () => {
    const todayIst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const research = await researchJobs({
      apiKey: process.env.ANTHROPIC_API_KEY,
      todayIst,
      focus: 'Software and cloud jobs in Bengaluru for freshers',
      maxJobs: 5,
      workspaceId: null
    });
    expect(research.urls.length).toBeGreaterThan(0);
    const structured = await structureJobs({ apiKey: process.env.ANTHROPIC_API_KEY, notes: research.notes, todayIst, workspaceId: null });
    const { jobs, dropped } = validateJobs(structured.jobs, { searchUrls: research.urls, todayIst, maxJobs: 5 });
    console.log(JSON.stringify({ jobs, dropped }, null, 2));
    expect(jobs.length).toBeGreaterThan(0);
    for (const j of jobs) expect(j.applyUrl).toMatch(/^https:\/\//);
  }, 600000);
});
