/**
 * Daily jobs pipeline — MOCKED tests.
 * Real PostgreSQL (TEST_DATABASE_URL) and real job files in a temp folder. Telegram, Instagram,
 * email and (mostly) media rendering are replaced with fakes, so nothing is posted.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const { resetTestDatabase, query, execute } = require('../helpers/testHarness');
const { DEFAULT_WORKSPACE_ID, setSetting, queryOne } = require('../../server/db');
const { validateJobs, jobKey } = require('../../server/services/dailyJobs/validate');
const { composePack, writeCopy } = require('../../server/services/dailyJobs/compose');
const { mergeBrand } = require('../../server/services/dailyJobs/assets');
const pipeline = require('../../server/services/dailyJobs/pipeline');

const WS = DEFAULT_WORKSPACE_ID;
const daysFromNow = (n) => new Date(Date.now() + n * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const TODAY = daysFromNow(0);

function job(overrides = {}) {
  return {
    title: 'Software Engineer',
    company: 'Infosys',
    location: 'Bengaluru',
    experience: '0-2 years',
    qualification: 'B.E/B.Tech',
    salary: '',
    jobType: 'Full-time',
    postedDate: daysFromNow(-1),
    lastDate: daysFromNow(10),
    applyUrl: 'https://careers.infosys.com/job/123',
    sourceUrl: 'https://careers.infosys.com/job/123',
    category: 'Software',
    ...overrides
  };
}

const FILE_JOBS = [
  job(),
  job({ title: 'Cloud Support Associate', company: 'Amazon', location: 'Hyderabad', applyUrl: 'https://amazon.jobs/en/jobs/2900000', sourceUrl: 'https://amazon.jobs/en/jobs/2900000' }),
  job({ title: 'Closed Role', company: 'TCS', applyUrl: 'https://ibegin.tcs.com/jobs/1', lastDate: daysFromNow(-5) })
];

let FOLDER;
function writeJobs(jobs = FILE_JOBS, name = `${TODAY}.json`, ageMs = 60000) {
  const file = path.join(FOLDER, name);
  fs.writeFileSync(file, JSON.stringify({ date: name.slice(0, 10), jobs }));
  const at = new Date(Date.now() - ageMs);
  fs.utimesSync(file, at, at);
}
beforeEach(() => {
  FOLDER = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-jobs-'));
  process.env.DAILY_JOBS_FOLDER = FOLDER;
  writeJobs();
});
afterEach(() => {
  delete process.env.DAILY_JOBS_FOLDER;
  fs.rmSync(FOLDER, { recursive: true, force: true });
});

function fakeDeps(overrides = {}) {
  const posted = { telegram: [], posts: [] };
  return {
    posted,
    deps: {
      renderPack: async () => ({
        files: { image: '/tmp/x.png', gif: '/tmp/x.gif', brochure: '/tmp/x.pdf', video: '/tmp/x.mp4' },
        errors: {}
      }),
      saveMedia: async ({ originalName }) => ({
        id: `asset-${originalName}`,
        public_url: `/api/upload/assets/${originalName}`,
        original_name: originalName,
        size_bytes: 10
      }),
      resolvePublishingTarget: async (id) => ({ id, platform: 'telegram', platform_id: '-100123', access_token: 'tok' }),
      publishToTelegram: async (chatId, payload) => {
        posted.telegram.push({ chatId, payload });
        return { postUrl: `https://t.me/c/123/${posted.telegram.length}` };
      },
      publishScheduledPostById: async (postId, wsId) => {
        posted.posts.push(await queryOne('SELECT * FROM scheduled_posts WHERE id = $1', [postId]));
        await execute("UPDATE scheduled_posts SET status = 'published', published_url = 'https://instagram.com/p/abc' WHERE id = $1 AND workspace_id = $2", [postId, wsId]);
        return { success: true, publishedUrl: 'https://instagram.com/p/abc' };
      },
      ...overrides
    }
  };
}

async function insertRun(trigger = 'manual') {
  return await queryOne(
    "INSERT INTO daily_jobs_runs (workspace_id, run_date, trigger, status) VALUES ($1, $2, $3, 'queued') RETURNING *",
    [WS, TODAY, trigger]
  );
}

async function configure(patch = {}) {
  await pipeline.saveDailyJobsSettings(WS, {
    enabled: true,
    config: { targets: { telegram: ['tg_dest_1'], instagram: [] }, ...patch }
  });
}

describe('validateJobs (mocked)', () => {
  it('keeps only complete, open jobs', () => {
    const { jobs, dropped } = validateJobs(FILE_JOBS, { todayIst: TODAY, maxJobs: 10 });
    expect(jobs.map((j) => j.company)).toEqual(['Infosys', 'Amazon']);
    expect(dropped.map((d) => d.reason)).toEqual(['last date has passed']);
  });

  it('drops old postings, missing links and duplicates', () => {
    const { jobs, dropped } = validateJobs(
      [job(), job(), job({ title: 'Old', postedDate: daysFromNow(-45) }), job({ title: 'No link', applyUrl: 'http://x.com' })],
      { todayIst: TODAY, maxAgeDays: 7 }
    );
    expect(jobs).toHaveLength(1);
    expect(dropped.map((d) => d.reason)).toEqual(["duplicate in today's list", 'posted 45 days ago', 'no https apply link']);
  });
});

describe('composePack (mocked)', () => {
  it('fits each platform limit and keeps links exact', () => {
    const jobs = Array.from({ length: 15 }, (_, i) => job({ title: `Role ${i} ${'x'.repeat(60)}`, applyUrl: `https://careers.infosys.com/job/${i}?ref=a&b=c` }));
    const c = composePack({ jobs, headline: 'Today', intro: 'Hi', hashtags: ['IT Jobs!', 'Freshers'], brand: mergeBrand({}), runDate: TODAY });
    expect(c.telegramCaption.length).toBeLessThanOrEqual(1024);
    for (const m of c.telegramListMessages) expect(m.length).toBeLessThanOrEqual(4096);
    expect(c.telegramListMessages.join('\n')).toContain('https://careers.infosys.com/job/14?ref=a&b=c');
    for (const m of c.whatsappMessages) expect(m.length).toBeLessThanOrEqual(4096);
    expect(c.whatsappMessages.at(-1)).toMatch(/Reply STOP/);
    expect(c.instagramCaption.length).toBeLessThanOrEqual(2200);
    expect(c.hashtags).toContain('#ITJobs');
    expect(c.instagramCaption).not.toContain('https://'); // 15 links do not fit
    const few = composePack({ jobs: jobs.slice(0, 2), brand: mergeBrand({}), runDate: TODAY });
    expect(few.instagramCaption).toContain('Apply: https://careers.infosys.com/job/1?ref=a&b=c');
    expect(c.emailHtml).toContain('href="https://careers.infosys.com/job/3?ref=a&amp;b=c"');
  });
});

describe('sending hours (mocked)', () => {
  it('sends from 06:00 to 22:30 IST, and handles hours that cross midnight', () => {
    const at = (time, hours = { sendFrom: '06:00', sendUntil: '22:30' }) => pipeline.inSendHours(hours, 'Asia/Kolkata', new Date(`2026-12-16T${time}:00Z`));
    expect([at('00:29'), at('00:30'), at('16:59'), at('17:00')]).toEqual([false, true, true, false]);
    const late = { sendFrom: '20:00', sendUntil: '02:00' };
    expect([at('15:00', late), at('20:00', late), at('21:00', late)]).toEqual([true, true, false]);
  });
});

describe('writeCopy (mocked)', () => {
  it('writes a different headline, intro and hashtags for each batch, with no AI', () => {
    const one = writeCopy([job()]);
    expect(one.headline).toBe('New opening: Software Engineer at Infosys');
    const many = writeCopy([job(), job({ company: 'TCS', location: 'Pune, MH' }), job({ company: 'Wipro', experience: '3-5 years', category: '' }), job({ company: 'IBM', experience: '10 years', location: '' })]);
    expect(many.headline).toBe('4 new openings at Infosys, TCS, Wipro and 1 more');
    expect(many.intro).toBe('Locations: Bengaluru and Pune. 2 of them are open to freshers. Apply directly on the official links.');
    expect(many.hashtags).toEqual(['JobUpdates', 'FreshersJobs', 'SoftwareJobs', 'JobsInBengaluru', 'JobsInPune']);
  });
});

describe('daily jobs pipeline with database (mocked)', () => {
  afterAll(() => {
    const { LOCAL_UPLOADS_DIR } = require('../../server/services/pathSecurity');
    for (const f of fs.readdirSync(LOCAL_UPLOADS_DIR)) {
      if (/_virajetech_jobs_\d{4}-\d{2}-\d{2}\.(png|gif|pdf|mp4)$/.test(f)) fs.rmSync(path.join(LOCAL_UPLOADS_DIR, f), { force: true });
    }
  });

  beforeEach(async () => {
    await resetTestDatabase();
  });

  const NOON = new Date(`${TODAY}T06:30:00Z`); // 12:00 IST

  it('starts one run per new file, joins waiting files, and never uses a file twice', async () => {
    await configure();
    writeJobs(FILE_JOBS, `${TODAY}-1000.json`);
    writeJobs(FILE_JOBS, `${TODAY}-1001.json`, 1000); // still being copied
    expect((await pipeline.sweepDueRuns(new Date(`${TODAY}T20:00:00Z`))).queued).toHaveLength(0); // 01:30 IST waits for morning
    const first = await pipeline.sweepDueRuns(NOON);
    expect(first.queued).toHaveLength(1);
    expect((await pipeline.sweepDueRuns(NOON)).queued).toHaveLength(0); // busy
    await execute("UPDATE daily_jobs_runs SET status = 'completed'");
    expect((await pipeline.sweepDueRuns(NOON)).queued).toHaveLength(0); // nothing new
    writeJobs(FILE_JOBS, `${TODAY}-1400.json`);
    expect((await pipeline.sweepDueRuns(NOON)).queued).toHaveLength(1);
    const rows = await query('SELECT trigger, source_files FROM daily_jobs_runs ORDER BY id');
    expect(rows).toEqual([
      { trigger: 'file', source_files: [`${TODAY}-1000.json`, `${TODAY}.json`] },
      { trigger: 'file', source_files: [`${TODAY}-1400.json`] }
    ]);
  });

  it('does nothing when the daily run is switched off', async () => {
    await configure();
    await pipeline.saveDailyJobsSettings(WS, { enabled: false });
    const res = await pipeline.sweepDueRuns(NOON);
    expect(res.queued).toHaveLength(0);
  });

  it('reads the file, builds the pack and posts to Telegram with the GIF, never to YouTube', async () => {
    await configure({ targets: { telegram: ['tg_dest_1'], instagram: [], youtube: ['yt_chan_1'] } }); // ticked in older settings
    const { deps, posted } = fakeDeps();
    const run = await insertRun('file');
    const out = await pipeline.runDailyJobsPipeline(run.id, deps);

    expect(out.status).toBe('completed');
    const saved = await queryOne('SELECT * FROM daily_jobs_runs WHERE id = $1', [run.id]);
    expect(saved.jobs_json.map((j) => j.company)).toEqual(['Infosys', 'Amazon']);
    expect(saved.source_files).toEqual([`${TODAY}.json`]);
    expect(saved.content_json.headline).toBe('2 new openings at Infosys and Amazon');
    expect(Number(saved.ai_cost_usd)).toBe(0);
    expect(Object.keys(saved.assets_json.files).sort()).toEqual(['brochure', 'gif', 'image', 'video']);
    expect(posted.telegram.map((t) => t.payload.mediaItems?.[0].name || 'text')).toEqual(['x.png', 'text', 'x.gif', 'x.pdf']);
    expect(posted.telegram[1].payload.content).toContain('https://amazon.jobs/en/jobs/2900000');
    expect(posted.posts).toHaveLength(0);
    const seen = await query('SELECT job_key FROM daily_jobs_seen');
    expect(seen.map((s) => s.job_key).sort()).toEqual(saved.jobs_json.map(jobKey).sort());
  });

  it('explains a file it cannot read', async () => {
    await configure();
    const file = path.join(FOLDER, `${TODAY}.json`);
    fs.writeFileSync(file, '{"date":');
    fs.utimesSync(file, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
    const out = await pipeline.runDailyJobsPipeline((await insertRun()).id, fakeDeps().deps);
    expect(out).toMatchObject({ status: 'failed', error: expect.stringMatching(/not valid JSON/) });
  });

  it('renders the real image, GIF, PDF and video and stores them as workspace media', async () => {
    await configure({ targets: { telegram: ['tg_dest_1'], instagram: [] } });
    const { deps, posted } = fakeDeps();
    delete deps.renderPack;
    delete deps.saveMedia;
    const run = await insertRun();
    const out = await pipeline.runDailyJobsPipeline(run.id, deps);
    expect(out.status).toBe('completed');
    const saved = await queryOne('SELECT assets_json FROM daily_jobs_runs WHERE id = $1', [run.id]);
    const files = saved.assets_json.files;
    expect(Object.keys(files).sort()).toEqual(['brochure', 'gif', 'image', 'video']);
    const assets = await query('SELECT media_type, mime_type, size_bytes FROM media_assets ORDER BY mime_type');
    expect(assets.map((a) => a.mime_type)).toEqual(['application/pdf', 'image/gif', 'image/png', 'video/mp4']);
    for (const a of assets) expect(Number(a.size_bytes)).toBeGreaterThan(1000);
    expect(posted.telegram[0].payload.mediaItems[0].url).toBe(files.image.url);
  }, 120000);

  it('does not post the same jobs again the next day', async () => {
    await configure();
    const first = fakeDeps();
    await pipeline.runDailyJobsPipeline((await insertRun()).id, first.deps);
    const second = fakeDeps();
    const out = await pipeline.runDailyJobsPipeline((await insertRun()).id, second.deps);
    expect(out.status).toBe('no_jobs');
    expect(second.posted.telegram).toHaveLength(0);
  });

  it('retry resumes the failed delivery without posting twice elsewhere', async () => {
    await addInstagram('ig_1', { provider: 'uplika' });
    await configure({ targets: { telegram: ['tg_dest_1'], instagram: ['ig_1'] } });
    let failTelegram = true;
    const { deps, posted } = fakeDeps({
      publishToTelegram: async (chatId, payload) => {
        if (failTelegram) throw new Error('Bot is not an admin of the channel');
        posted.telegram.push({ chatId, payload });
        return { postUrl: 'https://t.me/c/1/1' };
      }
    });
    const run = await insertRun();
    expect((await pipeline.runDailyJobsPipeline(run.id, deps)).status).toBe('partial');
    expect(posted.posts).toHaveLength(2);

    failTelegram = false;
    await execute("UPDATE daily_jobs_runs SET status = 'queued' WHERE id = $1", [run.id]);
    expect((await pipeline.runDailyJobsPipeline(run.id, deps)).status).toBe('completed');
    expect(posted.posts).toHaveLength(2); // not posted again
    expect(posted.telegram).toHaveLength(4);
  });

  async function addInstagram(id, metadata) {
    await execute("INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, access_token, status, metadata) VALUES ($1, $2, 'instagram', $1, $1, 'tok', 'active', $3)", [id, WS, JSON.stringify(metadata)]);
  }

  it('Instagram through Uplika gets the image from this computer each time and one Reel a day', async () => {
    await addInstagram('ig_1', { provider: 'uplika' });
    await configure({ targets: { telegram: [], instagram: ['ig_1'] } });
    const { deps, posted } = fakeDeps();
    await pipeline.runDailyJobsPipeline((await insertRun('file')).id, deps);
    writeJobs([job({ title: 'New role' })], `${TODAY}-1400.json`);
    await pipeline.runDailyJobsPipeline((await insertRun('file')).id, deps);
    expect(posted.posts.map((p) => [p.media_type, p.media_url])).toEqual([
      ['image', '/api/upload/assets/x.png'], ['video', '/api/upload/assets/x.mp4'], ['image', '/api/upload/assets/x.png']
    ]);
  });

  it('Instagram through Meta login gets a Reel while there is no public address', async () => {
    await addInstagram('ig_2', {});
    await configure({ targets: { telegram: [], instagram: ['ig_2'] } });
    const { deps, posted } = fakeDeps();
    expect((await pipeline.runDailyJobsPipeline((await insertRun('file')).id, deps)).status).toBe('completed');
    expect(posted.posts.map((p) => p.media_type)).toEqual(['video']);
  });

  it('uploads a Reel to Meta from the file itself', async () => {
    const { http, HttpResponse } = require('msw');
    const { mswServer } = require('../helpers/mswServer');
    const { publishInstagramReelFromFile } = require('../../server/services/instagram');
    const file = path.join(FOLDER, 'v.mp4');
    fs.writeFileSync(file, 'video-bytes');
    const got = {};
    let checks = 0;
    mswServer.use(
      http.post('https://graph.facebook.com/v21.0/ig9/media', async ({ request: q }) => { got.setup = await q.json(); return HttpResponse.json({ id: 'c1' }); }),
      http.post('https://rupload.facebook.com/ig-api-upload/v21.0/c1', async ({ request: q }) => { got.size = q.headers.get('file_size'); got.body = await q.text(); return HttpResponse.json({ success: true }); }),
      http.get('https://graph.facebook.com/v21.0/c1', () => HttpResponse.json({ status_code: ++checks < 2 ? 'IN_PROGRESS' : 'FINISHED' })),
      http.post('https://graph.facebook.com/v21.0/ig9/media_publish', async ({ request: q }) => { got.publish = await q.json(); return HttpResponse.json({ id: 'm1' }); })
    );
    expect(await publishInstagramReelFromFile('tok', 'ig9', file, 'Hi', { pollMs: 0 })).toEqual({ id: 'm1' });
    expect(got).toEqual({ setup: { media_type: 'REELS', upload_type: 'resumable', caption: 'Hi' }, size: '11', body: 'video-bytes', publish: { creation_id: 'c1' } });
  });

  it('WhatsApp goes only to people inside the free window, within the monthly limit', async () => {
    await execute("INSERT INTO whatsapp_accounts (id, workspace_id, account_name, phone_number_id, status) VALUES ('wa1', $1, 'Main', 'p1', 'active')", [WS]);
    const person = (phone, hours, opt = 'opted_in') => execute(
      "INSERT INTO whatsapp_contacts (workspace_id, account_id, phone_number, name, last_inbound_at, opt_in_status) VALUES ($2, 'wa1', $1, 'A', NOW() - ($3 || ' hours')::interval, $4)",
      [phone, WS, String(hours), opt]
    );
    await person('911', 1);
    await person('912', 2);
    await person('913', 30); // outside 24 hours
    await person('914', 1, 'opted_out');
    await configure({ targets: { telegram: [], instagram: [] }, whatsapp: { enabled: true, monthlyLimit: 3 } });
    const sent = [];
    const { deps } = fakeDeps({ leadPauseMs: 0, sendWhatsApp: async (m) => { sent.push([m.toPhone, m.messageType, m.enforce24hWindow]); } });
    const out = await pipeline.runDailyJobsPipeline((await insertRun('file')).id, deps);
    expect(sent).toEqual([['911', 'image', true], ['911', 'text', true]]);
    expect(out.results).toEqual([expect.objectContaining({ channel: 'whatsapp', status: 'sent', detail: '1 people messaged, 1 held back to stay inside the free monthly limit.' })]);
  });

  it('skips Instagram when it is not connected', async () => {
    await configure({ targets: { telegram: [], instagram: ['ig_missing'] } });
    const { deps } = fakeDeps();
    const run = await insertRun();
    const out = await pipeline.runDailyJobsPipeline(run.id, deps);
    expect(out.status).toBe('completed');
    expect(out.results).toEqual([expect.objectContaining({ channel: 'instagram', status: 'skipped', detail: 'Instagram is not connected yet.' })]);
  });

  it('queues a capped email campaign, with open tracking only when a public https address exists', async () => {
    const list = await queryOne("INSERT INTO email_contact_lists (workspace_id, name) VALUES ($1, 'Students') RETURNING id", [WS]);
    for (let i = 0; i < 5; i++) {
      const c = await queryOne(
        "INSERT INTO email_contacts (workspace_id, email, name, consent_status) VALUES ($1, $2, $3, 'subscribed') RETURNING id",
        [WS, `student${i}@example.com`, `Student ${i}`]
      );
      await execute('INSERT INTO email_contact_list_members (list_id, contact_id) VALUES ($1, $2)', [list.id, c.id]);
    }
    await configure({ targets: { telegram: [], instagram: [] }, email: { enabled: true, listId: list.id, maxPerRun: 3 } });

    const run1 = await insertRun();
    const out1 = await pipeline.runDailyJobsPipeline(run1.id, fakeDeps({
      queues: { QUEUES: { EMAIL_CAMPAIGN: 'email.campaign' }, enqueueJob: async () => {} }
    }).deps);
    expect(out1.results[0]).toMatchObject({ channel: 'email', status: 'sent' });
    expect((await queryOne('SELECT track_opens FROM email_campaigns ORDER BY id DESC LIMIT 1')).track_opens).toBe(0);

    await setSetting('BACKEND_PUBLIC_URL', 'https://jobs.example.com', WS);
    const enqueued = [];
    const run2 = await insertRun();
    await execute('DELETE FROM daily_jobs_seen');
    const out2 = await pipeline.runDailyJobsPipeline(run2.id, fakeDeps({
      queues: { QUEUES: { EMAIL_CAMPAIGN: 'email.campaign' }, enqueueJob: async (...args) => enqueued.push(args) }
    }).deps);
    expect(out2.results[0]).toMatchObject({ channel: 'email', status: 'sent' });
    const campaign = await queryOne('SELECT * FROM email_campaigns ORDER BY id DESC LIMIT 1');
    expect(campaign.track_clicks).toBe(0);
    expect(campaign.track_opens).toBe(1);
    const recipients = await query('SELECT status FROM email_campaign_recipients WHERE campaign_id = $1', [campaign.id]);
    expect(recipients.filter((r) => r.status === 'pending')).toHaveLength(3);
    expect(recipients.filter((r) => r.status === 'skipped')).toHaveLength(2);
    expect(enqueued).toHaveLength(1);
  });

  it('stops emailing at the 24-hour limit', async () => {
    const list = await queryOne("INSERT INTO email_contact_lists (workspace_id, name) VALUES ($1, 'S') RETURNING id", [WS]);
    for (const e of ['a@example.com', 'b@example.com']) {
      const c = await queryOne("INSERT INTO email_contacts (workspace_id, email, name, consent_status) VALUES ($1, $2, 'S', 'subscribed') RETURNING id", [WS, e]);
      await execute('INSERT INTO email_contact_list_members (list_id, contact_id) VALUES ($1, $2)', [list.id, c.id]);
    }
    await configure({ targets: { telegram: [], instagram: [] }, email: { enabled: true, listId: list.id, maxPerDay: 3 } });
    const { deps } = fakeDeps({ queues: { QUEUES: { EMAIL_CAMPAIGN: 'e' }, enqueueJob: async () => {} } });
    const counts = [];
    for (let i = 0; i < 3; i++) {
      writeJobs([job({ title: `Role ${i}` })], `${TODAY}-100${i}.json`);
      await pipeline.runDailyJobsPipeline((await insertRun('file')).id, deps);
      counts.push((await queryOne("SELECT COUNT(*)::int AS c FROM email_campaign_recipients WHERE status = 'pending'")).c);
    }
    expect(counts).toEqual([2, 3, 3]);
  });
});

describe('daily jobs routes (mocked)', () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  function appAs(role = 'owner') {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { workspaceId: WS, role };
      next();
    });
    app.use('/api/daily-jobs', require('../../server/routes/dailyJobs'));
    return app;
  }

  it('reads and saves settings', async () => {
    const app = appAs();
    const get = await request(app).get('/api/daily-jobs/settings');
    expect(get.status).toBe(200);
    expect(get.body.settings).toMatchObject({ enabled: false, timezone: 'Asia/Kolkata' });
    expect(get.body.checks).toEqual({ jobsFolder: FOLDER, publicUrl: false });

    const put = await request(app).put('/api/daily-jobs/settings').send({ enabled: true, config: { folder: { sendFrom: '07:15', sendUntil: 'bad' } } });
    expect(put.status).toBe(200);
    expect(put.body.settings).toMatchObject({ enabled: true });
    expect(put.body.settings.config.folder).toEqual({ sendFrom: '07:15', sendUntil: '22:30' });
  });

  it('blocks viewers from changing settings', async () => {
    const res = await request(appAs('viewer')).put('/api/daily-jobs/settings').send({ enabled: true });
    expect(res.status).toBe(403);
  });

  it('refuses a second manual run while one is queued', async () => {
    await insertRun();
    const res = await request(appAs()).post('/api/daily-jobs/run-now');
    expect(res.status).toBe(409);
  });
});
