// Mocked (MSW + test DB) tests for the shared course catalog, category-filed documents,
// Knowledge Hub links, the Telegram category flow and links in agent knowledge.
const crypto = require('node:crypto');
const request = require('supertest');
const { mswServer, http, HttpResponse } = require('./helpers/mswServer');
const { execute, closePool } = require('../server/config/postgres');
const { resetTestDatabase, createAppAndAdminSession } = require('./helpers/testHarness');
const { activateKnowledgeGeneration } = require('../server/services/knowledge/retrieval');
const ai = require('../server/services/ai');
const telegram = require('../server/services/telegram');
const catalog = require('../server/services/knowledge/courseCatalog');
const { retrieveBusinessKnowledge } = require('../server/services/commentAgent/knowledgeRetriever');

describe('Course catalog, category documents and Knowledge Hub links', () => {
  let app;
  let token;
  let workspaceId;
  let botId;
  const botToken = '777111:TEST_CATALOG_BOT_TOKEN';
  const sends = [];

  async function seedSource(sourceName, content) {
    const sourceId = crypto.randomUUID();
    await execute(
      `INSERT INTO knowledge_sources (id, workspace_id, source_type, source_name, metadata, ingestion_status, is_active)
       VALUES ($1, $2, 'file', $3, '{}'::jsonb, 'pending', TRUE)`,
      [sourceId, workspaceId, sourceName]
    );
    await execute(
      `INSERT INTO knowledge_source_generations (workspace_id, source_id, generation, status, expected_chunk_count)
       VALUES ($1, $2, 1, 'processing', 1)`,
      [workspaceId, sourceId]
    );
    await execute(
      `INSERT INTO knowledge_chunks (workspace_id, source_id, generation, chunk_index, source_title, content)
       VALUES ($1, $2, 1, 0, $3, $4)`,
      [workspaceId, sourceId, sourceName, content]
    );
    await execute(
      `UPDATE knowledge_source_generations SET status = 'ready' WHERE source_id = $1 AND workspace_id = $2`,
      [sourceId, workspaceId]
    );
    await activateKnowledgeGeneration({ workspaceId, sourceId, generation: 1 });
    return sourceId;
  }

  const auth = (req) => req.set('Authorization', `Bearer ${token}`);
  const lastSend = () => sends.filter((c) => c.kind === 'send').at(-1).body;
  async function press(data, updateId) {
    await telegram.processTelegramUpdate({
      update_id: updateId,
      callback_query: {
        id: `cb-${updateId}`,
        data,
        from: { id: 99001, first_name: 'Asha' },
        message: { message_id: updateId, chat: { id: 99001, type: 'private' } }
      }
    }, botId, null, null, workspaceId);
    return lastSend();
  }
  async function say(text, updateId) {
    await telegram.processTelegramUpdate({
      update_id: updateId,
      message: { message_id: updateId, chat: { id: 99001, type: 'private' }, from: { id: 99001, first_name: 'Asha' }, text }
    }, botId, null, null, workspaceId);
    return lastSend();
  }

  beforeAll(async () => {
    await resetTestDatabase();
    const boot = await createAppAndAdminSession();
    app = boot.app;
    token = boot.token;
    workspaceId = boot.workspaceId;

    mswServer.use(
      http.get(`https://api.telegram.org/bot${botToken}/getMe`, () =>
        HttpResponse.json({ ok: true, result: { id: 777111, username: 'catalog_test_bot', first_name: 'Catalog Bot' } })
      )
    );
    const connRes = await auth(request(app).post('/api/channels/connect-telegram')).send({ botToken, customLabel: 'Catalog Bot' });
    expect(connRes.status).toBe(200);
    botId = connRes.body.channelId;
  });

  beforeEach(() => {
    mswServer.use(
      http.post(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, () => HttpResponse.json({ ok: true, result: true })),
      http.post(`https://api.telegram.org/bot${botToken}/sendMessage`, async ({ request: req }) => {
        sends.push({ kind: 'send', body: await req.json() });
        return HttpResponse.json({ ok: true, result: { message_id: 5000 + sends.length } });
      })
    );
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await closePool();
  });

  it('derives readable course titles from brochure file names', () => {
    expect(catalog.titleFromFileName('AWSkuberenetes.pdf')).toBe('AWS Kubernetes');
    expect(catalog.titleFromFileName('aws-advancednetworkingspecialty2 (1).pdf')).toBe('AWS Advanced Networking Specialty');
    expect(catalog.titleFromFileName('My New Course.pdf')).toBe('My New Course');
    expect(catalog.guessCategorySlugForName('scenarios.pdf')).toBeNull();
    expect(catalog.guessCategorySlugForName('VirajeTech_MultiCloud_DevOps_Course.pdf')).toBe('devops');
  });

  it('keeps the original menu while no category exists', async () => {
    const markup = await telegram.buildWorkspaceMainMenuMarkup(workspaceId);
    expect(markup.inline_keyboard[0][0].text).toBe('📚 Course Details');
  });

  it('adds the 12 main courses once and manages categories through the API', async () => {
    const first = await auth(request(app).post('/api/knowledge-catalog/categories/defaults')).send({});
    expect(first.status).toBe(200);
    expect(first.body.created).toBe(12);
    const again = await auth(request(app).post('/api/knowledge-catalog/categories/defaults')).send({});
    expect(again.body.created).toBe(0);
    expect(again.body.categories.map((c) => c.name)).toEqual([
      'AWS', 'GCP', 'Azure', 'DevOps', 'App Development', 'Java', 'Python', 'Full Stack',
      'Generative AI', 'Digital Marketing', 'Prompt Engineering', 'MLOps'
    ]);

    const dup = await auth(request(app).post('/api/knowledge-catalog/categories')).send({ name: 'aws' });
    expect(dup.status).toBe(409);
    const bad = await request(app).get('/api/knowledge-catalog');
    expect(bad.status).toBe(401);
  });

  it('files documents by name and on request, without touching the documents', async () => {
    const awsDoc = await seedSource('AWSAnsible.pdf', 'CERTIFIED AWS ANSIBLE PROGRAM BROCHURE 1. Ansible basics 2. Playbooks on AWS.');
    const sapDoc = await seedSource('SAP.pdf', 'AWS SAP Specialty course outline. Module 1: SAP on AWS.');
    await seedSource('Company profile.pdf', 'About the company.');

    const auto = await auth(request(app).post('/api/knowledge-catalog/document-categories/auto')).send({});
    expect(auto.status).toBe(200);
    expect(auto.body.tagged).toBe(1);

    const cats = await catalog.listCategories(workspaceId);
    const aws = cats.find((c) => c.slug === 'aws');
    const tag = await auth(request(app).post('/api/knowledge-catalog/document-categories')).send({ sourceIds: [sapDoc], categoryId: aws.id });
    expect(tag.status).toBe(200);

    const full = await auth(request(app).get('/api/knowledge-catalog'));
    const awsRow = full.body.categories.find((c) => c.slug === 'aws');
    expect(awsRow.document_count).toBe(2);
    expect(full.body.sourceCategories.map((r) => r.source_id)).toEqual(expect.arrayContaining([awsDoc, sapDoc]));

    // Un-filing keeps the document in the Knowledge Hub.
    await auth(request(app).post('/api/knowledge-catalog/document-categories')).send({ sourceIds: [sapDoc], categoryId: null });
    const src = await auth(request(app).get(`/api/knowledge/sources/${sapDoc}`));
    expect(src.status).toBe(200);
    await catalog.setSourceCategories(workspaceId, [sapDoc], aws.id);
  });

  it('shows the categories as the Telegram main menu and walks category -> course', async () => {
    const cats = await catalog.listCategories(workspaceId);
    const aws = cats.find((c) => c.slug === 'aws');
    const python = cats.find((c) => c.slug === 'python');
    const course = await catalog.createCourse(workspaceId, {
      categoryId: aws.id,
      name: 'AWS Cloud Practitioner Course',
      durationText: '25 Hours · Online',
      feeText: 'On request',
      pageUrl: 'https://virajetechcontent.netlify.app/aws/awscloudpractioner'
    });

    const start = await say('/start', 7001);
    const rows = start.reply_markup.inline_keyboard;
    expect(rows[0].map((b) => b.text)).toEqual(['☁️ AWS', '🌐 GCP']);
    expect(rows[0][0].callback_data).toBe(`cat:${aws.id}`);
    expect(rows.flat().map((b) => b.text)).toEqual(expect.arrayContaining(['🧩 Full Stack', '🔁 MLOps', '💰 Fees', '👤 Talk to Human']));
    expect(rows.flat().every((b) => !b.callback_data || Buffer.byteLength(b.callback_data) <= 64)).toBe(true);

    const awsReply = await press(`cat:${aws.id}`, 7002);
    expect(awsReply.text).toContain('<b>☁️ AWS</b>');
    const awsButtons = awsReply.reply_markup.inline_keyboard.flat();
    expect(awsButtons.some((b) => /^course_src:/.test(b.callback_data || ''))).toBe(true);
    expect(awsButtons.find((b) => b.callback_data === `crs:${course.id}`).text).toBe('🎓 AWS Cloud Practitioner Course');

    const card = await press(`crs:${course.id}`, 7003);
    expect(card.text).toContain('<b>AWS Cloud Practitioner Course</b>');
    expect(card.text).toContain('25 Hours · Online');
    expect(card.text).toContain('Fee: On request');
    const cardButtons = card.reply_markup.inline_keyboard.flat();
    expect(cardButtons.find((b) => b.url)?.url).toBe('https://virajetechcontent.netlify.app/aws/awscloudpractioner');
    expect(cardButtons.find((b) => b.callback_data === `cat:${aws.id}`).text).toBe('⬅️ Back to AWS');

    // An empty category offers a human instead of a dead end.
    const empty = await press(`cat:${python.id}`, 7004);
    expect(empty.text).toContain('being updated');
    expect(empty.reply_markup.inline_keyboard.flat().map((b) => b.callback_data)).toContain('cmd_human');

    // "Course Details" now lists the categories; typing a category name opens it.
    const list = await press('menu:course_details', 7005);
    expect(list.text).toBe('Please choose a course category:');
    const typed = await say('aws courses', 7006);
    expect(typed.text).toContain('<b>☁️ AWS</b>');

    // A hidden category leaves the menu.
    await catalog.updateCategory(workspaceId, python.id, { isActive: false });
    const menu = await telegram.buildWorkspaceMainMenuMarkup(workspaceId);
    expect(menu.inline_keyboard.flat().map((b) => b.text)).not.toContain('🐍 Python');
  });

  it('stores links and offers the matching one to Telegram and comment agents', async () => {
    const cats = await catalog.listCategories(workspaceId);
    const aws = cats.find((c) => c.slug === 'aws');

    const invalid = await auth(request(app).post('/api/knowledge-catalog/links')).send({ title: 'Bad', url: 'javascript:alert(1)' });
    expect(invalid.status).toBe(400);

    const demo = await auth(request(app).post('/api/knowledge-catalog/links')).send({
      title: 'Free demo class registration',
      url: 'https://example.com/demo',
      purpose: 'Book a free live demo class',
      shareWhen: 'Someone asks how to join a demo or try a class',
      keywords: 'demo, trial class',
      categoryId: aws.id
    });
    expect(demo.status).toBe(200);
    await auth(request(app).post('/api/knowledge-catalog/links')).send({
      title: 'Telegram-only community',
      url: 'https://example.com/tg-group',
      shareWhen: 'Someone wants the student community group',
      keywords: 'community, group',
      platforms: ['telegram']
    });

    const picked = await auth(request(app).post('/api/knowledge-catalog/links/preview')).send({ text: 'how do I book a demo for AWS?', platform: 'comments' });
    expect(picked.body.links.map((l) => l.title)).toEqual(['Free demo class registration']);
    const tgOnly = await catalog.findRelevantLinks({ workspaceId, text: 'join the community group', platform: 'comments' });
    expect(tgOnly).toHaveLength(0);
    const tgOk = await catalog.findRelevantLinks({ workspaceId, text: 'join the community group', platform: 'telegram' });
    expect(tgOk.map((l) => l.url)).toEqual(['https://example.com/tg-group']);

    // The category page in Telegram shows the category's link as a URL button.
    const awsReply = await press(`cat:${aws.id}`, 7101);
    expect(awsReply.reply_markup.inline_keyboard.flat().find((b) => b.url === 'https://example.com/demo')).toBeTruthy();

    // Comment agent knowledge carries the link, so the URL guard accepts it.
    const kb = await retrieveBusinessKnowledge({ workspaceId, queryText: 'Can you send the demo link?' });
    expect(kb.factsBlock).toContain('[SHAREABLE LINKS]');
    expect(kb.factsBlock).toContain('https://example.com/demo');
    expect(kb.links.map((l) => l.url)).toEqual(['https://example.com/demo']);

    // Telegram AI prompt includes the link and the course catalog.
    const spy = vi.spyOn(ai, 'generateTelegramChatReply').mockImplementation(async ({ systemPrompt }) => {
      expect(systemPrompt).toContain('SHAREABLE LINKS');
      expect(systemPrompt).toContain('https://example.com/demo');
      expect(systemPrompt).toContain('AWS Cloud Practitioner Course');
      return { reply: 'You can book a free demo here: https://example.com/demo', provider: 'test', model: 'test' };
    });
    const answer = await telegram.answerTelegramWithAi('How do I join a demo for the AWS course?', 'Asha', null, botId, workspaceId, null, { preferAiAnswer: true });
    expect(spy).toHaveBeenCalled();
    expect(answer.usedFallback).toBe(false);
    expect(answer.answer).toContain('https://example.com/demo');
  });

  it('refuses to delete a category that still has courses, and import is idempotent', async () => {
    const cats = await catalog.listCategories(workspaceId);
    const aws = cats.find((c) => c.slug === 'aws');
    const del = await auth(request(app).delete(`/api/knowledge-catalog/categories/${aws.id}`));
    expect(del.status).toBe(409);

    const first = await auth(request(app).post('/api/knowledge-catalog/import-site-courses')).send({});
    expect(first.status).toBe(200);
    expect(first.body.created).toBeGreaterThan(70);
    expect(first.body.skipped).toBe(1); // the AWS Cloud Practitioner course added above
    const second = await auth(request(app).post('/api/knowledge-catalog/import-site-courses')).send({});
    expect(second.body.created).toBe(0);
  });
});
