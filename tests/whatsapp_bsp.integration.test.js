// Mocked (MSW + test DB) tests for WhatsApp through partner services: AiSensy, Interakt,
// WATI and Gupshup. No partner is contacted; request shapes follow their published docs.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const request = require('supertest');
const { mswServer, http, HttpResponse } = require('./helpers/mswServer');
const { query, queryOne, execute, closePool } = require('../server/config/postgres');
const { resetTestDatabase, createAppAndAdminSession } = require('./helpers/testHarness');
const { activateKnowledgeGeneration } = require('../server/services/knowledge/retrieval');
const { processOutboxEventById } = require('../server/jobs/outboxDispatcher');
const catalog = require('../server/services/knowledge/courseCatalog');
const { sendRichWhatsAppMessage } = require('../server/services/whatsapp');
const { LOCAL_UPLOADS_DIR } = require('../server/services/pathSecurity');
const wati = require('../server/services/whatsappBsp/wati');
const interakt = require('../server/services/whatsappBsp/interakt');

const PHONE = '919812345678';
const PUBLIC_URL = 'https://bot.example.com';

const CREDENTIALS = {
  aisensy: { projectId: 'proj1', projectPassword: 'pwd-secret-aisensy' },
  interakt: { apiKey: 'key-secret-interakt' },
  wati: { apiKey: 'key-secret-wati', baseUrl: 'eu-api.wati.io' },
  gupshup: { apiKey: 'key-secret-gupshup', appName: 'ViraApp', sourceNumber: '+91 90000 00001', appId: 'app-1' }
};

/** Inbound webhook bodies as each partner documents them. */
const INBOUND = {
  aisensy: ({ id, text, reply }) => ({
    id: `evt-${id}`, topic: 'message.sender.user', project_id: 'proj1', created_at: '2026-12-23T08:00:00Z',
    data: { message: { id: `in-${id}`, messageId: `wamid.${id}`, phone_number: PHONE, sender: 'USER', userName: 'Asha', message_type: reply ? 'LIST_REPLY' : 'TEXT', message_content: reply ? { id: reply.id, title: reply.title } : { text } } }
  }),
  interakt: ({ id, text, reply }) => ({
    version: '1.0', timestamp: '2026-12-23T08:00:00Z', type: 'message_received',
    data: { customer: { channel_phone_number: PHONE, traits: { name: 'Asha' } }, message: { id, message_content_type: reply ? 'InteractiveListReply' : 'Text', message: reply ? JSON.stringify({ type: 'list_reply', list_reply: { id: reply.id, title: reply.title } }) : text } }
  }),
  wati: ({ id, text, reply }) => ({
    eventType: 'message', id, whatsappMessageId: `wamid.${id}`, waId: PHONE, senderName: 'Asha', type: reply ? 'interactive' : 'text', text: reply ? '' : text,
    listReply: reply ? { id: '1-0', title: reply.title } : null, owner: false, timestamp: '1798012800'
  }),
  gupshup: ({ id, text, reply }) => ({
    app: 'ViraApp', timestamp: 1798012800000, version: 2, type: 'message',
    payload: { id, source: PHONE, type: reply ? 'list_reply' : 'text', sender: { phone: PHONE, name: 'Asha' }, payload: reply ? { title: reply.title, id: 'menu', reply: `${reply.title} 1`, postbackText: reply.id } : { text } }
  })
};

const STATUS = {
  aisensy: (id, status) => ({ topic: 'message.status.updated', project_id: 'proj1', data: { message: { id: 'other', messageId: id, status: status.toUpperCase() } } }),
  interakt: (id, status) => ({ type: `message_api_${status}`, data: { customer: {}, message: { id } } }),
  wati: (id, status) => ({ eventType: `sentMessage${status.toUpperCase()}_v2`, id: 'x', localMessageId: id, whatsappMessageId: 'wamid.z' }),
  gupshup: (id, status) => ({ app: 'ViraApp', type: 'message-event', payload: { id: 'wamid.z', gsId: id, type: status, payload: {} } })
};

describe('WhatsApp through partner services', () => {
  let app;
  let token;
  let workspaceId;
  let categoryId;
  let sourceId;
  let assetId;
  const accounts = {};
  const sent = [];
  let counter = 0;
  const auth = (req) => req.set('Authorization', `Bearer ${token}`);

  function record(provider, respond) {
    return async ({ request: req }) => {
      const type = req.headers.get('content-type') || '';
      const body = type.includes('urlencoded') ? Object.fromEntries(new URLSearchParams(await req.text())) : type.includes('multipart') ? Object.fromEntries((await req.formData()).entries()) : await req.json();
      const id = `ext-${provider}-${++counter}`;
      sent.push({ provider, url: req.url, headers: Object.fromEntries(req.headers), body, id });
      return HttpResponse.json(respond(id));
    };
  }

  /** The text and tappable options of a recorded request, whichever partner it went to. */
  function read(call) {
    const b = call.body;
    const fromMeta = (i) => ({ text: i.body.text, options: i.type === 'list' ? i.action.sections.flatMap((s) => s.rows).map((r) => ({ id: r.id, title: r.title })) : i.action.buttons.map((x) => x.reply) });
    if (call.provider === 'aisensy') return b.interactive ? fromMeta(b.interactive) : { text: b.text?.body, options: [], document: b.document };
    if (call.provider === 'interakt') return b.type.startsWith('Interactive') ? fromMeta(b.data.message) : { text: b.data?.message, options: [], document: b.data?.mediaUrl ? { link: b.data.mediaUrl, filename: b.data.fileName } : undefined };
    if (call.provider === 'wati') {
      const m = b.button_message || b.list_message;
      return m ? { text: m.body, options: b.button_message ? m.buttons.map((x) => ({ title: x.text })) : m.sections.flatMap((s) => s.rows) } : { text: b.text || b.caption, options: [], document: b.file ? { filename: b.file.name } : undefined };
    }
    const m = JSON.parse(b.message);
    if (m.type === 'list') return { text: m.body, options: m.items.flatMap((i) => i.options).map((o) => ({ id: o.postbackText, title: o.title })) };
    if (m.type === 'quick_reply') return { text: m.content.text, options: m.options.map((o) => ({ id: o.postbackText, title: o.title })) };
    return { text: m.text || m.caption, options: [], document: m.type === 'file' ? { link: m.url, filename: m.filename } : undefined };
  }

  async function webhook(provider, body, { headers = {}, path: override } = {}) {
    const res = await request(app).post(override || accounts[provider].path).set(headers).send(body);
    const pending = await query("SELECT id FROM webhook_outbox_events WHERE status IN ('pending','dispatched') ORDER BY received_at ASC");
    for (const row of pending) await processOutboxEventById(row.id);
    return res;
  }

  async function chat(provider, input) {
    const before = sent.length;
    const res = await webhook(provider, INBOUND[provider]({ id: `m${++counter}`, ...input }));
    expect(res.status).toBe(200);
    return sent.slice(before).map(read);
  }

  const pick = (reply, title) => {
    const option = reply.options.find((o) => o.title.includes(title));
    expect(option, `option "${title}" in ${JSON.stringify(reply.options)}`).toBeTruthy();
    return option;
  };

  beforeAll(async () => {
    process.env.BACKEND_PUBLIC_URL = PUBLIC_URL;
    await resetTestDatabase();
    ({ app, token, workspaceId } = await createAppAndAdminSession());

    await catalog.ensureDefaultCategories(workspaceId);
    const categories = await catalog.listCategories(workspaceId, { activeOnly: true });
    expect(categories.length).toBeGreaterThan(9);
    categoryId = categories.find((c) => c.slug === 'aws').id;
    await catalog.createCourse(workspaceId, { categoryId, name: 'AWS Solutions Architect', durationText: '8 weeks', pageUrl: 'https://example.com/aws-sa' });
    await catalog.createLink(workspaceId, { title: 'AWS demo class', url: 'https://example.com/aws-demo', categoryId, platforms: ['whatsapp'] });

    assetId = crypto.randomUUID();
    fs.mkdirSync(LOCAL_UPLOADS_DIR, { recursive: true });
    fs.writeFileSync(path.join(LOCAL_UPLOADS_DIR, `bsp_test_${assetId}.pdf`), '%PDF-1.4 test');
    await execute(
      `INSERT INTO media_assets (id, workspace_id, storage_driver, storage_key, public_url, original_name, mime_type, media_type, size_bytes)
       VALUES ($1,$2,'local',$3,$4,'AWSkuberenetes.pdf','application/pdf','document',13)`,
      [assetId, workspaceId, `uploads/bsp_test_${assetId}.pdf`, `/api/upload/assets/${assetId}`]
    );
    sourceId = crypto.randomUUID();
    await execute(
      `INSERT INTO knowledge_sources (id, workspace_id, source_type, source_name, media_asset_id, metadata, ingestion_status, is_active)
       VALUES ($1,$2,'file','AWSkuberenetes.pdf',$3,'{}'::jsonb,'pending',TRUE)`,
      [sourceId, workspaceId, assetId]
    );
    await execute("INSERT INTO knowledge_source_generations (workspace_id, source_id, generation, status, expected_chunk_count) VALUES ($1,$2,1,'processing',1)", [workspaceId, sourceId]);
    await execute(
      "INSERT INTO knowledge_chunks (workspace_id, source_id, generation, chunk_index, source_title, content) VALUES ($1,$2,1,0,'AWSkuberenetes.pdf',$3)",
      [workspaceId, sourceId, 'About the Course This AWS Kubernetes training covers clusters, networking and hands-on real-world projects for working engineers. Module 1: EKS Basics']
    );
    await execute("UPDATE knowledge_source_generations SET status = 'ready' WHERE source_id = $1", [sourceId]);
    await activateKnowledgeGeneration({ workspaceId, sourceId, generation: 1 });
    await catalog.setSourceCategories(workspaceId, [sourceId], categoryId);
  });

  beforeEach(() => {
    mswServer.use(
      http.get('https://apis.aisensy.com/project-apis/v1/project/proj1', () => HttpResponse.json({ name: 'Vira', wa_number: '919000000002', wa_display_name: 'VirajeTech', wa_quality_rating: 'GREEN' })),
      http.get('https://apis.aisensy.com/project-apis/v1/project/proj1/wa_template/', () => HttpResponse.json([{ id: 't1', name: 'offer', status: 'APPROVED', type: 'TEXT', language: 'English', text: 'Hi {{1}}' }])),
      http.post('https://apis.aisensy.com/project-apis/v1/project/proj1/messages', record('aisensy', (id) => ({ messages: [{ id }] }))),
      http.get('https://api.interakt.ai/v1/public/track/organization/templates', () => HttpResponse.json({ count: 1, has_next: false, results: { templates: [{ id: 't2', name: 'offer', language: 'en', category: 'MARKETING', body: 'Hi {{1}}' }] } })),
      http.post('https://api.interakt.ai/v1/public/message/', record('interakt', (id) => ({ result: true, message: 'queued', id }))),
      http.get('https://eu-api.wati.io/api/ext/v3/messageTemplates', () => HttpResponse.json({ templates: [{ id: 't3', name: 'offer', status: 'APPROVED', category: 'MARKETING', language_option: { value: 'en' }, body: 'Hi {{name}}', custom_params: [{ name: 'name', value: 'x' }] }], total: 1 })),
      http.post('https://eu-api.wati.io/api/ext/v3/messageTemplates/send', record('wati', (id) => ({ success: true, recipients: [{ local_message_id: id, errors: [] }] }))),
      http.post('https://eu-api.wati.io/api/ext/v3/conversations/messages/:kind', record('wati', (id) => ({ message: { id: `db-${id}`, local_message_id: id, status: 'sent' } }))),
      http.get('https://api.gupshup.io/wa/app/app-1/template', () => HttpResponse.json({ status: 'success', templates: [{ id: 'gs-tpl-1', elementName: 'offer', status: 'APPROVED', category: 'MARKETING', languageCode: 'en', data: 'Hi {{1}}' }] })),
      http.post('https://api.gupshup.io/wa/api/v1/msg', record('gupshup', (id) => ({ status: 'submitted', messageId: id }))),
      http.post('https://api.gupshup.io/wa/api/v1/template/msg', record('gupshup', (id) => ({ status: 'submitted', messageId: id })))
    );
  });

  afterAll(async () => {
    delete process.env.BACKEND_PUBLIC_URL;
    fs.rmSync(path.join(LOCAL_UPLOADS_DIR, `bsp_test_${assetId}.pdf`), { force: true });
    await closePool();
  });

  it('lists the four partners and asks only for the chosen one\'s keys', async () => {
    const res = await auth(request(app).get('/api/whatsapp/bsp/providers'));
    expect(res.body.providers.map((p) => p.id)).toEqual(['aisensy', 'interakt', 'wati', 'gupshup']);
    const missing = await auth(request(app).post('/api/whatsapp/accounts/bsp')).send({ provider: 'gupshup', credentials: { apiKey: 'x' } });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toMatch(/Gupshup needs/);
    const unknown = await auth(request(app).post('/api/whatsapp/accounts/bsp')).send({ provider: '__proto__', credentials: {} });
    expect(unknown.status).toBe(400);
    expect((await request(app).post('/api/whatsapp/accounts/bsp').send({ provider: 'interakt' })).status).toBe(401);
  });

  it.each(Object.keys(CREDENTIALS))('%s: saves, checks the key and keeps secrets out of responses', async (provider) => {
    const res = await auth(request(app).post('/api/whatsapp/accounts/bsp')).send({ provider, credentials: CREDENTIALS[provider], verifyOnSave: true });
    expect(res.status).toBe(200);
    expect(res.body.check).toMatchObject({ ok: true, checked: true });
    expect(res.body.account).toMatchObject({ connection_type: `bsp_${provider}`, status: 'active', verify_token: '' });
    expect(res.body.webhook.url.startsWith(`${PUBLIC_URL}/api/whatsapp/webhook/bsp/`)).toBe(true);
    accounts[provider] = { id: res.body.account.id, path: res.body.webhook.path };

    const list = await auth(request(app).get('/api/whatsapp/accounts'));
    const raw = JSON.stringify([res.body.account, list.body]);
    expect(raw).not.toMatch(/-secret-/);
    expect(raw).not.toContain(res.body.webhook.path.split('/').at(-1));
    const row = await queryOne('SELECT access_token_enc FROM whatsapp_accounts WHERE id = $1', [accounts[provider].id]);
    expect(row.access_token_enc).not.toMatch(/-secret-/);
  });

  it.each(Object.keys(CREDENTIALS))('%s: runs the course menu from greeting to brochure', async (provider) => {
    const [menu] = await chat(provider, { text: 'Hi' });
    expect(menu.text).toMatch(/Welcome to VirajeTech/);
    const [categories] = await chat(provider, { reply: pick(menu, 'Course Details') });
    expect(categories.options.length).toBeLessThanOrEqual(10);
    const [page2] = await chat(provider, { reply: pick(categories, 'More') });
    expect(page2.options.some((o) => o.title.includes('MLOps'))).toBe(true);
    const [courses] = await chat(provider, { reply: pick(categories, 'AWS') });
    expect(courses.text).toContain('https://example.com/aws-demo');
    const [card] = await chat(provider, { reply: pick(courses, 'AWS Solutions') });
    expect(card.text).toMatch(/8 weeks[\s\S]*On request[\s\S]*example\.com\/aws-sa/);
    const [detail] = await chat(provider, { reply: pick(courses, 'AWS Kubernetes') });
    expect(detail.text).toMatch(/Overview/);
    const [pdf, after] = await chat(provider, { reply: pick(detail, 'Download PDF') });
    expect(pdf.document.filename).toBe('AWSkuberenetes.pdf');
    expect(after.options.some((o) => o.title.includes('Main Menu'))).toBe(true);
    if (provider !== 'wati') {
      const link = new URL(pdf.document.link);
      expect(link.origin).toBe(PUBLIC_URL);
      const file = await request(app).get(link.pathname + link.search);
      expect(file.status).toBe(200);
      expect((await request(app).get(link.pathname)).status).toBe(401);
    }
  });

  it.each(Object.keys(CREDENTIALS))('%s: handles duplicates, typed categories, handoff and resume', async (provider) => {
    const body = INBOUND[provider]({ id: `dup-${provider}`, text: 'aws courses' });
    const before = sent.length;
    await webhook(provider, body);
    await webhook(provider, body);
    expect(sent.length - before).toBe(1);
    expect(read(sent.at(-1)).text).toContain('AWS');

    const [handoff] = await chat(provider, { text: 'Talk to Human' });
    expect(handoff.options.map((o) => o.title)).toEqual(['🏠 Main Menu']);
    expect(await chat(provider, { text: 'hello' })).toHaveLength(0);
    const [menu] = await chat(provider, { reply: { id: 'cmd_menu', title: '🏠 Main Menu' } });
    expect(menu.options.length).toBe(7);
  });

  it.each(Object.keys(CREDENTIALS))('%s: applies delivery updates in order and only to its own messages', async (provider) => {
    await chat(provider, { text: 'menu' });
    const id = sent.at(-1).id;
    const statusOf = async () => (await queryOne('SELECT status FROM whatsapp_messages WHERE external_message_id = $1', [id])).status;
    await webhook(provider, STATUS[provider](id, 'read'));
    expect(await statusOf()).toBe('read');
    await webhook(provider, STATUS[provider](id, 'delivered'));
    expect(await statusOf()).toBe('read');

    const other = provider === 'wati' ? 'gupshup' : 'wati';
    await chat(other, { text: 'menu' });
    const foreign = sent.at(-1).id;
    await webhook(provider, STATUS[provider](foreign, 'read'));
    expect((await queryOne('SELECT status FROM whatsapp_messages WHERE external_message_id = $1', [foreign])).status).toBe('sent');
  });

  it('answers questions with AI from the shared knowledge, catalog and links', async () => {
    let prompt = '';
    await execute("INSERT INTO settings (workspace_id, key, value) VALUES ($1,'OPENAI_API_KEY','sk-test-key') ON CONFLICT (workspace_id, key) DO UPDATE SET value = EXCLUDED.value", [workspaceId]);
    mswServer.use(http.post('https://api.openai.com/v1/chat/completions', async ({ request: req }) => {
      const body = JSON.stringify(await req.json());
      if (body.includes('COURSE ENQUIRY RULES')) prompt = body;
      return HttpResponse.json({ choices: [{ message: { content: 'EKS basics come first. Demo: https://example.com/aws-demo' } }] });
    }));
    const [answer] = await chat('interakt', { text: 'What does the AWS Kubernetes training cover, and is there an AWS demo link?' });
    expect(answer.text).toContain('EKS basics');
    expect(answer.options.map((o) => o.title)).toEqual(['🏠 Main Menu', '👤 Talk to Human']);
    expect(prompt).toContain('clusters, networking');
    expect(prompt).toContain('https://example.com/aws-demo');
  });

  it('rejects wrong tokens, bad signatures and tampered addresses', async () => {
    const { path: good, id } = accounts.interakt;
    const before = sent.length;
    const body = INBOUND.interakt({ id: 'evil', text: 'hi' });
    expect((await webhook('interakt', body, { path: `${good.slice(0, -1)}x` })).status).toBe(401);
    expect((await webhook('interakt', body, { path: `/api/whatsapp/webhook/bsp/nope/${good.split('/').at(-1)}` })).status).toBe(401);

    const secret = 'examplekey';
    await auth(request(app).put(`/api/whatsapp/accounts/${id}/bsp`)).send({ webhook_secret: secret });
    expect((await webhook('interakt', body)).status).toBe(401);
    expect((await webhook('interakt', body, { headers: { 'Interakt-Signature': 'sha256=00' } })).status).toBe(401);
    expect(sent.length).toBe(before);
    const raw = JSON.stringify(body);
    const signature = `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
    const ok = await request(app).post(good).set('Content-Type', 'application/json').set('Interakt-Signature', signature).send(raw);
    expect(ok.status).toBe(200);
    await webhook('gupshup', {}); // processes the queued message above
    expect(sent.length).toBe(before + 1);
    await auth(request(app).put(`/api/whatsapp/accounts/${id}/bsp`)).send({ clear_webhook_secret: true });
  });

  it('keeps saved keys when a form is sent back blank or masked, and never turns into a Meta account', async () => {
    const { id } = accounts.gupshup;
    const res = await auth(request(app).put(`/api/whatsapp/accounts/${id}/bsp`)).send({ account_name: 'Renamed', credentials: { apiKey: '••••••••', appName: 'ViraApp' } });
    expect(res.body.account).toMatchObject({ account_name: 'Renamed', status: 'active' });
    const general = await auth(request(app).put(`/api/whatsapp/accounts/${id}`)).send({ messagingSettings: { dailyRateLimit: 5, bsp: { config: { appName: 'hijack' } } }, verify_token: 'guessable' });
    expect(general.body.account).toMatchObject({ connection_type: 'bsp_gupshup', bsp: { config: { appName: 'ViraApp' } } });
    expect((await chat('gupshup', { text: 'menu' })).length).toBe(1);
    const meta = await auth(request(app).put(`/api/whatsapp/accounts/${id}`)).send({ access_token: 'EAAG', phone_number_id: '1' });
    expect(meta.status).toBe(400);
    expect((await auth(request(app).post('/api/whatsapp/accounts/bsp')).send({ provider: 'wati', credentials: { apiKey: 'k', baseUrl: 'https://wati.io.evil.com' } })).status).toBe(400);
  });

  it.each(Object.keys(CREDENTIALS))('%s: syncs templates and broadcasts one with its parameters', async (provider) => {
    const accountId = accounts[provider].id;
    const sync = await auth(request(app).post('/api/whatsapp/templates/sync')).send({ accountId });
    expect(sync.body).toMatchObject({ success: true, syncedCount: 1 });
    await sendRichWhatsAppMessage({
      accountId, toPhone: PHONE, workspaceId, messageType: 'template',
      template: { name: 'offer', language: 'en_US', components: [{ type: 'body', parameters: [{ type: 'text', text: 'Asha' }] }] }
    });
    const { body } = sent.at(-1);
    if (provider === 'aisensy') expect(body.template).toMatchObject({ name: 'offer', language: { code: 'en' }, components: [{ type: 'body', parameters: [{ type: 'text', text: 'Asha' }] }] });
    if (provider === 'interakt') expect(body).toMatchObject({ type: 'Template', fullPhoneNumber: PHONE, template: { name: 'offer', languageCode: 'en', bodyValues: ['Asha'] } });
    if (provider === 'wati') expect(body.recipients[0]).toMatchObject({ phone_number: PHONE, custom_params: [{ name: 'name', value: 'Asha' }] });
    if (provider === 'gupshup') expect(JSON.parse(body.template)).toEqual({ id: 'gs-tpl-1', params: ['Asha'] });
  });

  it('skips free-text broadcasts to people outside the 24-hour window', async () => {
    const accountId = accounts.interakt.id;
    await execute("INSERT INTO whatsapp_contacts (workspace_id, account_id, phone_number, name, last_inbound_at) VALUES ($1,$2,'919800000000','Old', NOW() - interval '3 days')", [workspaceId, accountId]);
    const res = await auth(request(app).post('/api/whatsapp/broadcast')).send({ accountId, message_template: 'Hi {name}' });
    expect(res.body).toMatchObject({ sentCount: 1, outsideWindowCount: 1, total: 2 });
  });

  it('uses the AiSensy campaign key for broadcasts when it is the only key', async () => {
    const calls = [];
    mswServer.use(http.post('https://backend.aisensy.com/campaign/t1/api/v2', async ({ request: req }) => {
      calls.push(await req.json());
      return HttpResponse.json({ success: 'true', submitted_message_id: 'sub-1' });
    }));
    const saved = await auth(request(app).post('/api/whatsapp/accounts/bsp')).send({ provider: 'aisensy', credentials: { campaignApiKey: 'camp' }, verifyOnSave: true });
    expect(saved.body.check).toMatchObject({ ok: true, checked: false });
    const accountId = saved.body.account.id;
    await sendRichWhatsAppMessage({ accountId, toPhone: PHONE, workspaceId, messageType: 'template', template: { name: 'live_campaign', components: [{ type: 'body', parameters: [{ text: 'Asha' }] }] } });
    expect(calls[0]).toMatchObject({ apiKey: 'camp', campaignName: 'live_campaign', destination: PHONE, templateParams: ['Asha'] });
    await expect(sendRichWhatsAppMessage({ accountId, toPhone: PHONE, workspaceId, content: 'hello' })).rejects.toThrow(/Project ID/);
  });

  it('reports a rejected key, sends no real message in the simulator, and explains a missing public address', async () => {
    mswServer.use(http.get('https://api.interakt.ai/v1/public/track/organization/templates', () => HttpResponse.json({ message: 'Invalid API key' }, { status: 401 })));
    const bad = await auth(request(app).post(`/api/whatsapp/accounts/${accounts.interakt.id}/test`));
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/rejected the key/);
    expect((await queryOne('SELECT status FROM whatsapp_accounts WHERE id = $1', [accounts.interakt.id])).status).toBe('needs_reauth');

    const before = sent.length;
    const sim = await auth(request(app).post('/api/whatsapp/simulate')).send({ accountId: accounts.wati.id, phone_number: '919811111111', message: 'hi' });
    expect(sim.body.result.type).toBe('course_menu_main');
    expect(sent.length).toBe(before);

    delete process.env.BACKEND_PUBLIC_URL;
    const address = await auth(request(app).post(`/api/whatsapp/accounts/${accounts.gupshup.id}/bsp/webhook-address`)).send({});
    expect(address.body.webhook).toMatchObject({ url: null, publicAddressReady: false });
    const replies = await chat('gupshup', { reply: { id: `course_pdf:${sourceId}`, title: 'x' } });
    process.env.BACKEND_PUBLIC_URL = PUBLIC_URL;
    expect(replies).toHaveLength(1);
    expect(replies[0].text).toMatch(/currently unavailable/);
  });

  it('checks signatures and addresses the way the partners document them', () => {
    expect(`sha256=${crypto.createHmac('sha256', 'examplekey').update('{"foo":1,"bar":2}').digest('hex')}`).toBe('sha256=b84783d10ede5bd6ed771e8b16fbe5a7093340159d6e49ec4248350b6ec2c7b4');
    expect(interakt.signatureHeader).toBe('interakt-signature');
    expect(wati.normalizeBaseUrl('')).toBe('https://live-mt-server.wati.io');
    expect(wati.normalizeBaseUrl('http://eu-api.wati.io')).toBeNull();
    expect(wati.normalizeBaseUrl('https://evilwati.io')).toBeNull();
  });
});
