/**
 * Daily jobs from the local folder to Telegram leads and email — MOCKED tests.
 * Real PostgreSQL (TEST_DATABASE_URL). Telegram and Gmail are fakes: nothing is sent.
 */
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const { resetTestDatabase, query, execute } = require('../helpers/testHarness');
const { DEFAULT_WORKSPACE_ID, queryOne } = require('../../server/db');
const drive = require('../../server/services/dailyJobs/drive');
const pipeline = require('../../server/services/dailyJobs/pipeline');

const WS = DEFAULT_WORKSPACE_ID;
let FOLDER;
const day = (n) => new Date(Date.now() + n * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const TODAY = day(0);
const JOBS = [
  { title: 'Software Engineer', company: 'Infosys', location: 'Pune', postedDate: day(-1), lastDate: day(9), applyUrl: 'https://careers.infosys.com/job/1?a=1&b=2' },
  { title: 'Data Analyst', company: 'TCS', location: 'Mumbai', postedDate: '', lastDate: '', applyUrl: 'https://ibegin.tcs.com/jobs/2' },
  { title: 'Closed', company: 'Old Co', location: '', lastDate: day(-2), applyUrl: 'https://old.example/3' }
];

async function writeFile(body = { date: TODAY, jobs: JOBS }, name = `${TODAY}.json`) {
  await fs.writeFile(path.join(FOLDER, name), typeof body === 'string' ? body : JSON.stringify(body));
  const at = new Date(Date.now() - 60000);
  await fs.utimes(path.join(FOLDER, name), at, at);
}

function makeDeps(overrides = {}) {
  const sent = [];
  return {
    sent,
    deps: {
      leadPauseMs: 0,
      renderPack: async () => ({ files: { image: '/tmp/x.png', gif: '/tmp/x.gif', brochure: '/tmp/x.pdf', video: '/tmp/x.mp4' }, errors: {} }),
      saveMedia: async ({ originalName }) => ({ id: originalName, public_url: `/m/${originalName}`, original_name: originalName, size_bytes: 1 }),
      sendTelegramText: async (msg) => { sent.push(msg); return { messageId: '1' }; },
      ...overrides
    }
  };
}

async function insertRun(trigger = 'manual', extra = '') {
  return await queryOne(
    `INSERT INTO daily_jobs_runs (workspace_id, run_date, trigger, status, created_at) VALUES ($1, $2, $3, 'queued', NOW() ${extra}) RETURNING *`,
    [WS, TODAY, trigger]
  );
}

async function addBot(id, status = 'active') {
  await execute("INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, access_token, status) VALUES ($1, $2, 'telegram', $1, $1, 'tok', $3)", [id, WS, status]);
}

async function addLead(chatId, bot = 'bot_a', name = 'Asha', minutesAgo = 5) {
  await execute(
    `INSERT INTO telegram_leads (workspace_id, chat_id, bot_channel_id, first_name, last_interaction_at) VALUES ($1, $2, $3, $4, NOW() - ($5 || ' minutes')::interval)`,
    [WS, chatId, bot, name, String(minutesAgo)]
  );
}

async function configure(patch = {}) {
  return await pipeline.saveDailyJobsSettings(WS, {
    enabled: true,
    config: { telegramLeads: { enabled: true }, ...patch }
  });
}

beforeEach(async () => {
  await resetTestDatabase();
  await addBot('bot_a');
  FOLDER = await fs.mkdtemp(path.join(os.tmpdir(), 'daily-jobs-'));
  process.env.DAILY_JOBS_FOLDER = FOLDER;
  await writeFile();
});

afterEach(async () => {
  delete process.env.DAILY_JOBS_FOLDER;
  await fs.rm(FOLDER, { recursive: true, force: true });
});

describe('Jobs folder reader (real files in a temp folder)', () => {
  it('lists only finished job files from the last 24 hours', async () => {
    await writeFile({ date: TODAY, jobs: [] }, `${TODAY}-0143.json`);
    await writeFile({ date: day(-3), jobs: [] }, `${day(-3)}.json`);
    const old = new Date(Date.now() - 3 * 86400000);
    await fs.utimes(path.join(FOLDER, `${day(-3)}.json`), old, old);
    await fs.writeFile(path.join(FOLDER, `${TODAY}-0543.json`), '{"da'); // still being copied
    await writeFile('{}', 'notes.json');
    expect(await drive.listJobFiles()).toEqual([`${TODAY}-0143.json`, `${TODAY}.json`]);
    expect(await drive.listJobFiles({ folder: path.join(FOLDER, 'missing') })).toEqual([]);
  });

  it('reads one file and explains a bad one', async () => {
    const name = `${TODAY}.json`;
    expect(await drive.readJobFile(name)).toHaveLength(3);
    await expect(drive.readJobFile('../.env')).rejects.toThrow(/Invalid job file name/);
    await writeFile({ date: '2020-01-01', jobs: [] });
    await expect(drive.readJobFile(name)).rejects.toThrow(/is for 2020-01-01/);
    await writeFile({ rows: [] });
    await expect(drive.readJobFile(name)).rejects.toThrow(/no "jobs" list/);
    await writeFile('{"date":');
    await expect(drive.readJobFile(name)).rejects.toThrow(/not valid JSON/);
  });

  it('uses the daily-jobs folder next to the app by default', () => {
    delete process.env.DAILY_JOBS_FOLDER;
    expect(drive.jobsFolder()).toBe(path.resolve(__dirname, '../../daily-jobs'));
  });
});

describe('Folder jobs to Telegram leads (mocked)', () => {
  it('messages each lead once, with exact links', async () => {
    await configure();
    await addBot('bot_b');
    await addBot('bot_off', 'disconnected');
    await addLead('111');
    await addLead('111', 'bot_b', 'Asha', 1); // same person on two bots: newest chat wins
    await addLead('222', 'bot_a', '');
    await addLead('-100555'); // group
    await addLead('333', 'bot_off');
    await addLead('444');
    await execute("UPDATE telegram_leads SET daily_jobs_opt_out_at = NOW() WHERE chat_id = '444'");
    const { deps, sent } = makeDeps();
    const run = await insertRun();
    const out = await pipeline.runDailyJobsPipeline(run.id, deps);

    expect(out.status).toBe('completed');
    expect(out.results).toEqual([expect.objectContaining({ channel: 'telegram', targetId: 'leads', status: 'sent', detail: '2 leads messaged.' })]);
    expect(sent.map((s) => [s.chatId, s.botChannelId])).toEqual([['111', 'bot_b'], ['222', 'bot_a']]);
    expect(sent[0].content).toMatch(/^Hi Asha!\n\n2 new openings at Infosys and TCS/);
    expect(sent[1].content).toMatch(/^Hi!\n/);
    expect(sent[0].content).toContain('https://careers.infosys.com/job/1?a=1&b=2');
    expect(sent[0].content).toContain('/stopjobs');
    expect(sent[0].content).not.toContain('old.example');
  });

  it('waits out flood control, remembers blocked chats and does not repeat on a second pass', async () => {
    await configure();
    await addLead('111', 'bot_a', 'A', 1);
    await addLead('222', 'bot_a', 'B', 2);
    let flooded = false;
    const got = [];
    const { deps } = makeDeps({
      sendTelegramText: async (msg) => {
        if (msg.chatId === '222') throw new Error('Telegram sendMessage failed: Forbidden: bot was blocked by the user');
        if (!flooded) { flooded = true; throw new Error('Telegram sendMessage failed: Too Many Requests: retry after 0'); }
        got.push(msg.chatId);
      }
    });
    const run = await insertRun();
    const out = await pipeline.runDailyJobsPipeline(run.id, deps);
    expect(out.results[0].detail).toBe('1 leads messaged, 1 have blocked the bot.');
    await execute("UPDATE daily_jobs_runs SET status = 'queued' WHERE id = $1", [run.id]);
    await execute("UPDATE daily_jobs_deliveries SET status = 'pending'");
    await pipeline.runDailyJobsPipeline(run.id, deps);
    expect(got).toEqual(['111']);
    const { listLeadRecipients } = require('../../server/services/dailyJobs/leads');
    expect((await listLeadRecipients(WS, 10)).map((l) => l.chat_id)).toEqual(['111']);
  });

  it('/stopjobs and /startjobs change only the daily jobs messages', async () => {
    await addLead('777');
    const { handleIncomingTelegramMessage } = require('../../server/services/telegram');
    const say = (text, id) => handleIncomingTelegramMessage({ chatId: '777', botChannelId: 'bot_a', firstName: 'Asha', text, messageId: id, workspaceId: WS });
    const optOut = async () => (await query("SELECT daily_jobs_opt_out_at AS at FROM telegram_leads WHERE chat_id = '777'")).every((r) => r.at !== null);
    expect((await say('/stopjobs', 1)).command).toBe('stopjobs');
    expect(await optOut()).toBe(true);
    expect((await say('/startjobs', 2)).command).toBe('startjobs');
    expect(await optOut()).toBe(false);
  });
});

describe('Email without a public address (mocked)', () => {
  it('points unsubscribe at a reply email only while there is no public address', async () => {
    const emailService = require('../../server/services/emailService');
    expect(emailService.parseUnsubscribeRequest('Unsubscribe abcdef123456')).toEqual({ token: 'abcdef123456' });
    expect(emailService.parseUnsubscribeRequest('How do I unsubscribe from the course?')).toBeNull();
    const base = { token: 'tok12345', recipient: 'a@b.com', accountEmail: 'me@gmail.com' };
    expect(emailService.unsubscribeTarget({ ...base, publicOrigin: 'http://localhost:3000' })).toBe('mailto:me@gmail.com?subject=Unsubscribe%20tok12345');
    expect(emailService.unsubscribeTarget({ ...base, publicOrigin: 'https://jobs.example.com' })).toBe('https://jobs.example.com/api/email/unsubscribe/tok12345');
  });

  it('sends the link through Gmail, and unsubscribes the person when their reply arrives', async () => {
    const { http, HttpResponse } = require('msw');
    const { mswServer } = require('../helpers/mswServer');
    const { encryptSecret } = require('../../server/services/cryptoVault');
    const { sendEmailMessage, syncEmailAccount } = require('../../server/services/emailService');
    const { isEmailSuppressed } = require('../../server/services/emailContacts');
    await execute(
      `INSERT INTO email_accounts (id, workspace_id, provider, email_address, status, oauth_access_token_enc, token_expires_at)
       VALUES ('acc1', $1, 'gmail_oauth', 'me@gmail.com', 'active', $2, $3)`,
      [WS, encryptSecret('g-access'), Math.floor(Date.now() / 1000) + 3000]
    );
    await execute("INSERT INTO email_contacts (workspace_id, email, name, unsubscribe_token) VALUES ($1, 'student@example.com', 'Student', 'tok-abc12345')", [WS]);
    let raw = '';
    mswServer.use(
      http.post('https://gmail.googleapis.com/*', async ({ request: req }) => {
        raw = Buffer.from((await req.json()).raw || '', 'base64url').toString('utf8');
        return HttpResponse.json({ id: 'sent1', threadId: 't1' });
      }),
      http.get('https://gmail.googleapis.com/gmail/v1/users/me/messages', ({ request: req }) =>
        HttpResponse.json({ messages: new URL(req.url).searchParams.get('labelIds') === 'INBOX' ? [{ id: 'in1' }] : [] })),
      http.get('https://gmail.googleapis.com/gmail/v1/users/me/messages/in1', () => HttpResponse.json({
        id: 'in1', threadId: 't2', labelIds: ['INBOX'], snippet: '',
        payload: { headers: [{ name: 'From', value: 'Student Alias <alias@example.com>' }, { name: 'To', value: 'me@gmail.com' }, { name: 'Subject', value: 'Unsubscribe tok-abc12345' }] }
      }))
    );
    await sendEmailMessage({ accountId: 'acc1', to: 'student@example.com', subject: 'Jobs', bodyHtml: '<p>Hi</p>', bodyText: 'Hi', trackOpens: false, trackClicks: false, includeUnsubscribe: true, workspaceId: WS });
    expect(raw.replace(/\r\n /g, ' ')).toMatch(/List-Unsubscribe:\s*<mailto:me@gmail.com\?subject=Unsubscribe%20tok-abc12345>/i);
    expect(await isEmailSuppressed('student@example.com', WS)).toBe(false);
    await syncEmailAccount('acc1', { workspaceId: WS });
    expect(await isEmailSuppressed('student@example.com', WS)).toMatchObject({ reason: 'unsubscribed' });
  });
});

describe('Folder routes (mocked)', () => {
  function appAs(role = 'owner') {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { workspaceId: WS, role }; next(); });
    app.use('/api/daily-jobs', require('../../server/routes/dailyJobs'));
    return app;
  }

  it('shows the folder and checks the newest file, for admins only', async () => {
    const app = appAs();
    expect((await request(app).get('/api/daily-jobs/settings')).body.checks.jobsFolder).toBe(FOLDER);
    expect((await request(appAs('viewer')).post('/api/daily-jobs/folder-test')).status).toBe(403);
    expect((await request(app).post('/api/daily-jobs/folder-test')).body).toEqual({ success: true, file: `${TODAY}.json`, jobCount: 3, sent: false });
    await fs.rm(path.join(FOLDER, `${TODAY}.json`));
    expect((await request(app).post('/api/daily-jobs/folder-test')).body).toMatchObject({ file: null, jobCount: 0 });
  });
});
