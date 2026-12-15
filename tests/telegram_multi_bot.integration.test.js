// MOCKED integration test: real PostgreSQL + real Express app, but every Telegram
// Bot API call and every LLM call is mocked (MSW / vi.spyOn). It proves the
// shared-knowledge-base, multi-bot architecture end to end inside SocialManager.
// It does NOT talk to the real Telegram servers.
const crypto = require('node:crypto');
const request = require('supertest');
const { mswServer, http, HttpResponse } = require('./helpers/mswServer');
const { query, queryOne, execute, closePool } = require('../server/config/postgres');
const { resetTestDatabase, createAppAndAdminSession } = require('./helpers/testHarness');
const { activateKnowledgeGeneration } = require('../server/services/knowledge/retrieval');
const messagingKnowledge = require('../server/services/knowledge/messagingKnowledge');
const ai = require('../server/services/ai');
const telegram = require('../server/services/telegram');
const { triggerNotificationEvent } = require('../server/services/notificationsEngine');
const { setSetting } = require('../server/db');

const TOKEN_A = '111111:PERSONAL_BOT_TOKEN';
const TOKEN_B = '222222:COMPANY_BOT_TOKEN';

describe('Telegram multi-bot: one shared knowledge base + enquiry flow, independent bots (mocked Telegram)', () => {
  let app;
  let adminToken;
  let workspaceId;
  let botA;
  let botB;
  const calls = [];

  const auth = (req) => req.set('Authorization', `Bearer ${adminToken}`);
  const callsFor = (token, kind = 'sendMessage') => calls.filter((c) => c.token === token && c.method === kind);

  function mockTelegramForToken(token, me) {
    return [
      http.get(`https://api.telegram.org/bot${token}/getMe`, () => HttpResponse.json({ ok: true, result: me })),
      http.post(`https://api.telegram.org/bot${token}/:method`, async ({ request: req, params }) => {
        let body = {};
        try { body = await req.clone().json(); } catch { body = {}; }
        calls.push({ token, method: params.method, body });
        return HttpResponse.json({ ok: true, result: params.method === 'answerCallbackQuery' ? true : { message_id: calls.length } });
      })
    ];
  }

  async function seedKnowledgeSource({ name, chunks, channelId = null }) {
    const sourceId = crypto.randomUUID();
    await execute(
      `INSERT INTO knowledge_sources (id, workspace_id, source_type, source_name, metadata, ingestion_status, is_active, channel_id)
       VALUES ($1, $2, 'text', $3, '{}'::jsonb, 'pending', TRUE, $4)`,
      [sourceId, workspaceId, name, channelId]
    );
    await writeGeneration(sourceId, name, 1, chunks);
    return sourceId;
  }

  async function writeGeneration(sourceId, name, generation, chunks) {
    await execute(
      `INSERT INTO knowledge_source_generations (workspace_id, source_id, generation, status, expected_chunk_count)
       VALUES ($1, $2, $3, 'processing', $4)`,
      [workspaceId, sourceId, generation, chunks.length]
    );
    for (let i = 0; i < chunks.length; i++) {
      await execute(
        `INSERT INTO knowledge_chunks (workspace_id, source_id, generation, chunk_index, source_title, content)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [workspaceId, sourceId, generation, i, name, chunks[i]]
      );
    }
    await execute(
      `UPDATE knowledge_source_generations SET status = 'ready', updated_at = NOW()
       WHERE source_id = $1 AND workspace_id = $2 AND generation = $3`,
      [sourceId, workspaceId, generation]
    );
    await activateKnowledgeGeneration({ workspaceId, sourceId, generation });
  }

  const sendStart = (botId, chatId, updateId) => telegram.processTelegramUpdate({
    update_id: updateId,
    message: { message_id: updateId, chat: { id: chatId, type: 'private' }, from: { id: chatId, first_name: 'Asha' }, text: '/start' }
  }, botId, null, null, workspaceId);

  const sendText = (botId, chatId, updateId, text) => telegram.processTelegramUpdate({
    update_id: updateId,
    message: { message_id: updateId, chat: { id: chatId, type: 'private' }, from: { id: chatId, first_name: 'Asha' }, text }
  }, botId, null, null, workspaceId);

  beforeAll(async () => {
    await resetTestDatabase();
    const boot = await createAppAndAdminSession();
    app = boot.app;
    adminToken = boot.token;
    workspaceId = boot.workspaceId;
  });

  beforeEach(() => {
    mswServer.use(
      ...mockTelegramForToken(TOKEN_A, { id: 111111, username: 'personal_course_bot', first_name: 'Personal Bot' }),
      ...mockTelegramForToken(TOKEN_B, { id: 222222, username: 'company_course_bot', first_name: 'Company Bot' })
    );
  });

  afterAll(async () => {
    telegram.stopTelegramPolling();
    await closePool();
  });

  it('connects Bot A then Bot B; Bot B inherits everything shared and gets no AI overrides', async () => {
    const resA = await auth(request(app).post('/api/channels/connect-telegram')).send({ botToken: TOKEN_A, customLabel: 'Personal Bot' });
    expect(resA.status).toBe(200);
    botA = resA.body.channelId;
    const resB = await auth(request(app).post('/api/channels/connect-telegram')).send({ botToken: TOKEN_B, customLabel: 'Company Bot' });
    expect(resB.status).toBe(200);
    botB = resB.body.channelId;
    expect(botA).not.toBe(botB);

    const bots = await auth(request(app).get('/api/telegram/bots'));
    expect(bots.status).toBe(200);
    // The first bot is pinned as the explicit default alert bot.
    expect(bots.body.defaultBotId).toBe(botA);
    const b = bots.body.bots.find((x) => x.id === botB);
    expect(Object.keys(b.botOverrides).sort()).toEqual(['autoReplyEnabled', 'autoWelcomeMenu']);
    expect(b.aiConfig.legacyOverrides).toEqual([]);
    // Webhook secrets never reach the browser.
    expect(JSON.stringify(bots.body)).not.toContain('webhookSecret"');
  });

  it('both bots run the same shared enquiry flow immediately (same /start menu), each via its own token', async () => {
    calls.length = 0;
    await sendStart(botA, 70001, 1);
    await sendStart(botB, 70002, 1);
    const startA = callsFor(TOKEN_A).at(-1);
    const startB = callsFor(TOKEN_B).at(-1);
    expect(startA.body.chat_id).toBe(70001);
    expect(startB.body.chat_id).toBe(70002);
    expect(startA.body.text).toBe(startB.body.text);
    expect(startA.body.reply_markup.inline_keyboard).toEqual(startB.body.reply_markup.inline_keyboard);
    expect(startB.body.reply_markup.inline_keyboard.flat().map((x) => x.text)).toContain('📚 Course Details');
    // No call for chat 70002 ever used Bot A's token, and vice versa.
    expect(calls.filter((c) => c.token === TOKEN_A && c.body.chat_id === 70002)).toHaveLength(0);
    expect(calls.filter((c) => c.token === TOKEN_B && c.body.chat_id === 70001)).toHaveLength(0);
  });

  it('both bots read ONE shared knowledge base, including sources scoped to another Telegram bot, and see updates at once', async () => {
    const unscoped = await seedKnowledgeSource({ name: 'Data Science Brochure', chunks: ['Data Science Bootcamp covers Python pandas and machine learning in 12 weeks.'] });
    const scopedToA = await seedKnowledgeSource({ name: 'Cyber Security Brochure', channelId: botA, chunks: ['Cyber Security Bootcamp covers ethical hacking and SOC analysis in 10 weeks.'] });

    for (const q of ['Data Science Bootcamp', 'Cyber Security Bootcamp']) {
      const fromA = await messagingKnowledge.retrieveMessagingKnowledge({ query: q, integration: 'telegram', workspaceId, channelId: botA });
      const fromB = await messagingKnowledge.retrieveMessagingKnowledge({ query: q, integration: 'telegram', workspaceId, channelId: botB });
      expect(fromA.chunks.length).toBeGreaterThan(0);
      expect(fromB.chunks.map((c) => c.id)).toEqual(fromA.chunks.map((c) => c.id));
    }
    const coursesA = await messagingKnowledge.listKnowledgeCourses({ workspaceId, channelId: botA });
    const coursesB = await messagingKnowledge.listKnowledgeCourses({ workspaceId, channelId: botB });
    expect(coursesB.map((c) => c.sourceId || c.id)).toEqual(coursesA.map((c) => c.sourceId || c.id));

    // Other integrations keep their own scoping (WhatsApp unchanged).
    const wa = await messagingKnowledge.retrieveMessagingKnowledge({ query: 'Cyber Security Bootcamp', integration: 'whatsapp', workspaceId, channelId: null });
    expect(wa.chunks.some((c) => c.content.includes('Cyber Security'))).toBe(false);

    // Update the shared KB (new generation) -> both bots see the new content.
    await writeGeneration(unscoped, 'Data Science Brochure', 2, ['Data Science Bootcamp now runs 16 weeks with a capstone on MLOps.']);
    for (const botId of [botA, botB]) {
      const r = await messagingKnowledge.retrieveMessagingKnowledge({ query: 'Data Science Bootcamp', integration: 'telegram', workspaceId, channelId: botId });
      expect(r.chunks[0].content).toContain('16 weeks');
      expect(r.chunks.some((c) => c.content.includes('12 weeks'))).toBe(false);
    }
    expect(scopedToA).toBeTruthy();
  });

  it('gives consistent AI answers: both bots send the same shared knowledge and settings to the model', async () => {
    const prompts = [];
    const spy = vi.spyOn(ai, 'generateTelegramChatReply').mockImplementation(async (args) => {
      prompts.push(args);
      return { reply: 'Data Science Bootcamp runs 16 weeks.', provider: 'gemini', model: 'gemini-2.5-flash' };
    });
    try {
      calls.length = 0;
      await sendText(botA, 70001, 2, 'How long is the Data Science Bootcamp?');
      await sendText(botB, 70002, 2, 'How long is the Data Science Bootcamp?');
      expect(prompts).toHaveLength(2);
      for (const p of prompts) expect(p.systemPrompt).toContain('16 weeks');
      expect(prompts[0].preferredProvider).toBe(prompts[1].preferredProvider);
      expect(prompts[0].preferredModel).toBe(prompts[1].preferredModel);
      const normalize = (p) => p.systemPrompt.replace(/Personal Bot|Company Bot/g, 'BOT');
      expect(normalize(prompts[1])).toBe(normalize(prompts[0]));
      expect(callsFor(TOKEN_A).at(-1).body.text).toBe(callsFor(TOKEN_B).at(-1).body.text);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps conversations and leads separate per bot, even for the same Telegram user', async () => {
    const spy = vi.spyOn(ai, 'generateTelegramChatReply').mockResolvedValue({ reply: 'ok', provider: 'gemini', model: 'x' });
    try {
      await sendText(botA, 80000, 10, 'hello from the same user to A');
      await sendText(botB, 80000, 10, 'hello from the same user to B');
    } finally {
      spy.mockRestore();
    }
    const leads = await query('SELECT bot_channel_id FROM telegram_leads WHERE workspace_id = $1 AND chat_id = $2 ORDER BY bot_channel_id', [workspaceId, '80000']);
    expect(leads.map((l) => l.bot_channel_id).sort()).toEqual([botA, botB].sort());

    const msgsA = await query("SELECT message_text FROM telegram_messages WHERE workspace_id = $1 AND chat_id = '80000' AND bot_channel_id = $2 AND direction = 'inbound'", [workspaceId, botA]);
    expect(msgsA.map((m) => m.message_text)).toEqual(['hello from the same user to A']);

    const convB = await auth(request(app).get('/api/telegram/conversations').query({ botChannelId: botB }));
    expect(convB.status).toBe(200);
    expect(convB.body.conversations.length).toBeGreaterThan(0);
    expect(convB.body.conversations.every((c) => c.bot_channel_id === botB)).toBe(true);
  });

  it('uses a per-bot human-support contact and branding, falling back to the shared contact', async () => {
    await auth(request(app).post('/api/telegram/settings')).send({
      TELEGRAM_HUMAN_HELP_NAME: 'Shared Admissions',
      TELEGRAM_HUMAN_HELP_PHONE: '+91 11111 11111'
    });
    const put = await auth(request(app).put(`/api/telegram/bots/${encodeURIComponent(botB)}/settings`)).send({
      aiConfig: { humanHelp: { name: 'Company Desk', phone: '+91 22222 22222' }, brandName: 'Company Academy' }
    });
    expect(put.status).toBe(200);
    expect(put.body.aiConfig.humanHelp).toMatchObject({ name: 'Company Desk', phone: '+91 22222 22222' });

    const msgA = await telegram.getHumanEscalationMessage('Asha', botA, workspaceId);
    const msgB = await telegram.getHumanEscalationMessage('Asha', botB, workspaceId);
    expect(msgA).toContain('Shared Admissions');
    expect(msgA).toContain('+91 11111 11111');
    expect(msgB).toContain('Company Desk');
    expect(msgB).toContain('+91 22222 22222');
    expect(msgB).not.toContain('11111');

    // Handoff through the real flow goes out on the asking bot only.
    calls.length = 0;
    await sendText(botB, 70002, 20, '/human');
    const handoff = callsFor(TOKEN_B).find((c) => /Company Desk/.test(c.body.text || ''));
    expect(handoff).toBeTruthy();
    expect(callsFor(TOKEN_A)).toHaveLength(0);
  });

  it('blank per-bot fields inherit shared settings instead of wiping them; saving settings keeps the polling position', async () => {
    await auth(request(app).post('/api/telegram/settings')).send({ TELEGRAM_HUMAN_HANDOFF_KEYWORDS: 'human,advisor', TELEGRAM_KNOWLEDGE_BASE: 'Shared note' });
    await execute(
      `UPDATE channels SET metadata = jsonb_set(metadata, '{lastUpdateId}', '777'::jsonb) WHERE id = $1`,
      [botB]
    );
    const put = await auth(request(app).put(`/api/telegram/bots/${encodeURIComponent(botB)}/settings`)).send({
      aiConfig: { handoffKeywords: '', knowledgeBase: '', model: '' }
    });
    expect(put.status).toBe(200);
    expect(put.body.aiConfig.handoffKeywords).toBe('human,advisor');
    expect(put.body.aiConfig.knowledgeBase).toBe('Shared note');
    const row = await queryOne('SELECT metadata FROM channels WHERE id = $1', [botB]);
    expect(Number(row.metadata.lastUpdateId)).toBe(777);
  });

  it('moves a bot\'s legacy AI overrides into the shared settings on request', async () => {
    await auth(request(app).put(`/api/telegram/bots/${encodeURIComponent(botA)}/settings`)).send({ aiConfig: { personality: 'Warm admissions advisor' } });
    let bots = await auth(request(app).get('/api/telegram/bots'));
    expect(bots.body.bots.find((x) => x.id === botA).aiConfig.legacyOverrides).toEqual(['personality']);

    const res = await auth(request(app).post(`/api/telegram/bots/${encodeURIComponent(botA)}/use-shared-settings`)).send({ promote: true });
    expect(res.status).toBe(200);
    expect(res.body.promoted).toEqual(['personality']);
    bots = await auth(request(app).get('/api/telegram/bots'));
    for (const b of bots.body.bots) expect(b.aiConfig.personality).toBe('Warm admissions advisor');
    expect(bots.body.bots.find((x) => x.id === botA).aiConfig.legacyOverrides).toEqual([]);
  });

  it('routes alerts to the chosen bot and its own alert chat; never falls back to the oldest bot', async () => {
    await auth(request(app).put(`/api/telegram/bots/${encodeURIComponent(botB)}/settings`)).send({ aiConfig: { notifyChatId: '-100222' } });
    await auth(request(app).post('/api/telegram/settings')).send({ TELEGRAM_DEFAULT_NOTIFY_CHAT_ID: '-100111' });

    const ruleB = await auth(request(app).post('/api/automations/notifications')).send({
      name: 'Company lead alert', event_type: 'test_multi_bot_b', template: 'Lead {name}', bot_channel_id: botB
    });
    expect(ruleB.status).toBe(200);
    const ruleDefault = await auth(request(app).post('/api/automations/notifications')).send({
      name: 'Default alert', event_type: 'test_multi_bot_default', template: 'Hi {name}'
    });
    expect(ruleDefault.status).toBe(200);
    const badRule = await auth(request(app).post('/api/automations/notifications')).send({
      name: 'Bad', event_type: 'x', template: 'x', bot_channel_id: 'tg_bot_not_mine'
    });
    expect(badRule.status).toBe(400);

    calls.length = 0;
    const r1 = await triggerNotificationEvent('test_multi_bot_b', { name: 'Ravi' }, { workspaceId });
    expect(r1.results[0]).toMatchObject({ status: 'sent', botChannelId: botB });
    expect(callsFor(TOKEN_B).at(-1).body.chat_id).toBe('-100222');
    expect(callsFor(TOKEN_A)).toHaveLength(0);

    calls.length = 0;
    const r2 = await triggerNotificationEvent('test_multi_bot_default', { name: 'Meera' }, { workspaceId });
    expect(r2.results[0]).toMatchObject({ status: 'sent', botChannelId: botA });
    expect(callsFor(TOKEN_A).at(-1).body.chat_id).toBe('-100111');
    expect(callsFor(TOKEN_B)).toHaveLength(0);

    // With two bots and no default chosen, an unrouted alert is skipped, not sent via the oldest bot.
    await setSetting('TELEGRAM_DEFAULT_BOT_ID', '', workspaceId);
    calls.length = 0;
    const r3 = await triggerNotificationEvent('test_multi_bot_default', { name: 'Kiran' }, { workspaceId, forceRetry: true });
    expect(r3.results[0].status).toBe('skipped');
    expect(r3.results[0].reason).toMatch(/No Telegram bot selected/);
    expect(calls).toHaveLength(0);
    await setSetting('TELEGRAM_DEFAULT_BOT_ID', botA, workspaceId);
  });

  it('never uses one bot\'s token for another: legacy workspace token is ignored once bots exist', async () => {
    expect(await telegram.getLegacyBotToken(workspaceId)).toBe('');
    calls.length = 0;
    await telegram.sendTelegramMessage('70002', 'Reply from company', null, { botChannelId: botB, workspaceId });
    expect(callsFor(TOKEN_B)).toHaveLength(1);
    expect(callsFor(TOKEN_A)).toHaveLength(0);
  });

  it('isolates webhooks per bot: own secret only, unknown bot rejected, bot-less URL refused with several bots', async () => {
    await execute(
      `UPDATE channels SET metadata = metadata || $1::jsonb WHERE id = $2`,
      [JSON.stringify({ webhookSecret: 'secret-for-b' }), botB]
    );
    await execute(
      `UPDATE channels SET metadata = metadata || $1::jsonb WHERE id = $2`,
      [JSON.stringify({ webhookSecret: 'secret-for-a' }), botA]
    );
    const update = { update_id: 9100, message: { message_id: 1, chat: { id: 1, type: 'private' }, from: { id: 1 }, text: 'hi' } };

    const wrong = await request(app).post(`/api/telegram/webhook/${encodeURIComponent(botB)}`)
      .set('X-Telegram-Bot-Api-Secret-Token', 'secret-for-a').send(update);
    expect(wrong.status).toBe(401);

    const right = await request(app).post(`/api/telegram/webhook/${encodeURIComponent(botB)}`)
      .set('X-Telegram-Bot-Api-Secret-Token', 'secret-for-b').send(update);
    expect(right.status).toBe(200);
    const outbox = await queryOne(
      "SELECT account_id, payload_json FROM webhook_outbox_events WHERE provider = 'telegram' ORDER BY created_at DESC LIMIT 1"
    );
    expect(outbox.account_id).toBe(botB);
    expect(outbox.payload_json.botId).toBe(botB);

    const unknown = await request(app).post('/api/telegram/webhook/tg_bot_unknown')
      .set('X-Telegram-Bot-Api-Secret-Token', 'secret-for-b').send(update);
    expect(unknown.status).toBe(404);

    const botless = await request(app).post(`/api/telegram/webhook?workspaceId=${workspaceId}`)
      .set('X-Telegram-Bot-Api-Secret-Token', 'secret-for-b').send({ ...update, update_id: 9101 });
    expect(botless.status).toBe(400);
  });

  it('polling: restart replays nothing and keeps each bot\'s own offset', async () => {
    let served = 0;
    mswServer.use(
      http.get(`https://api.telegram.org/bot${TOKEN_A}/getUpdates`, () => {
        served += 1;
        return HttpResponse.json({ ok: true, result: [{ update_id: 5000, message: { message_id: 5000, chat: { id: 90001, type: 'private' }, from: { id: 90001, first_name: 'Poll' }, text: '/start' } }] });
      })
    );
    const startsBefore = (await query("SELECT id FROM telegram_messages WHERE chat_id = '90001' AND direction = 'inbound'")).length;

    const runPollerUntil = async (minServed) => {
      const row = await queryOne('SELECT * FROM channels WHERE id = $1', [botA]);
      telegram.startBotPolling({ ...row, access_token: TOKEN_A });
      const deadline = Date.now() + 5000;
      while (served < minServed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      await new Promise((r) => setTimeout(r, 300));
      telegram.stopBotPolling(botA);
      await new Promise((r) => setTimeout(r, 100));
    };

    await runPollerUntil(1);
    const offsetA = Number((await queryOne('SELECT metadata FROM channels WHERE id = $1', [botA])).metadata.lastUpdateId);
    expect(offsetA).toBe(5000);
    const offsetB = Number((await queryOne('SELECT metadata FROM channels WHERE id = $1', [botB])).metadata.lastUpdateId);
    expect(offsetB).toBe(777);

    // Simulate a crash before the offset was saved: Telegram re-delivers update 5000.
    await execute(`UPDATE channels SET metadata = jsonb_set(metadata, '{lastUpdateId}', '4999'::jsonb) WHERE id = $1`, [botA]);
    const servedBefore = served;
    await runPollerUntil(servedBefore + 1);

    const startsAfter = (await query("SELECT id FROM telegram_messages WHERE chat_id = '90001' AND direction = 'inbound'")).length;
    expect(startsAfter - startsBefore).toBe(1);
  });
});
