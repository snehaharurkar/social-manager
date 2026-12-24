/**
 * Ask Claude chat panel — MOCKED tests.
 * Real PostgreSQL (TEST_DATABASE_URL). The Claude API is replaced by a scripted fake client,
 * and the comment-reply sender is a spy, so nothing is posted and no API is billed.
 */
const crypto = require('node:crypto');
const express = require('express');
const request = require('supertest');
const { resetTestDatabase, createAppAndAdminSession } = require('../helpers/testHarness');
const { DEFAULT_WORKSPACE_ID, setSetting, queryOne, execute } = require('../../server/db');
const { createAssistantService } = require('../../server/services/assistant/chat');
const { createAssistantRouter } = require('../../server/routes/assistant');
const { defaultDeps } = require('../../server/services/assistant/tools');
const { encryptSecret } = require('../../server/services/cryptoVault');
const { streamAnthropicChat, anthropicModelSupportsServerFallback } = require('../../server/services/ai/adapters');

const WS = DEFAULT_WORKSPACE_ID;
const ADMIN = { id: 'admin-1', role: 'owner', workspaceId: WS, displayName: 'Sneha' };

/** Fake Anthropic client: each call to stream() takes the next scripted reply. */
function fakeClaude(script) {
  const calls = [];
  const stream = (params) => {
    calls.push(JSON.parse(JSON.stringify(params)));
    const step = script.shift();
    if (!step) throw new Error('fake Claude: no scripted reply left');
    const content = typeof step === 'function' ? step(params) : step.content;
    const stop_reason = step.stop_reason || (content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn');
    const message = { id: `msg_${calls.length}`, type: 'message', role: 'assistant', model: params.model, content, stop_reason, usage: { input_tokens: 1200, output_tokens: 80 } };
    const events = [];
    content.forEach((block, index) => {
      if (block.type === 'text') {
        events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
        for (const piece of block.text.match(/.{1,12}/gs) || []) {
          events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: piece } });
        }
      } else if (block.type === 'tool_use') {
        events.push({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
      }
    });
    return {
      async *[Symbol.asyncIterator]() {
        for (const e of events) yield e;
      },
      finalMessage: async () => message
    };
  };
  return { calls, client: { messages: { stream }, beta: { messages: { stream } } } };
}

const text = (t) => ({ content: [{ type: 'text', text: t }] });
const toolUse = (name, input, id = `toolu_${crypto.randomUUID().slice(0, 8)}`, extra = []) => ({
  content: [...extra, { type: 'tool_use', id, name, input }]
});

function collect() {
  const events = [];
  return { events, emit: (e) => events.push(e) };
}

async function seedComment() {
  const channelId = 'yt_chan_1';
  await execute(
    `INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, access_token, status)
     VALUES ($1, $2, 'youtube', 'UC123', 'SnehaHarmony', $3, 'active')
     ON CONFLICT (id) DO NOTHING`,
    [channelId, WS, encryptSecret('SECRET-TOKEN-VALUE')]
  );
  const id = crypto.randomUUID();
  await execute(
    `INSERT INTO social_comments (id, workspace_id, channel_id, platform, platform_comment_id, author_name, comment_text, post_title, status)
     VALUES ($1, $2, $3, 'youtube', $4, 'Ravi', 'What is the fee for the AWS course?', 'AWS in 60 seconds', 'analyzed')`,
    [id, WS, channelId, `yt_c_${id.slice(0, 6)}`]
  );
  return { id, channelId };
}

function makeService({ script, replySpy } = {}) {
  const fake = fakeClaude(script);
  const deps = defaultDeps();
  if (replySpy) deps.executeCommentReplyDraft = replySpy;
  const service = createAssistantService({ clientImpl: fake.client, deps });
  return { service, fake };
}

describe('Ask Claude (mocked Claude API)', () => {
  beforeEach(async () => {
    await resetTestDatabase();
    await setSetting('ANTHROPIC_API_KEY', 'sk-ant-test-key-not-real', WS);
  });

  it('runs read-only tools without asking, streams text, and stores history per user', async () => {
    const thinking = { type: 'thinking', thinking: '', signature: 'sig-abc' };
    const { service, fake } = makeService({
      script: [toolUse('get_channel_status', {}, 'toolu_1', [thinking]), text('All 1 channel is **active**.')]
    });
    await seedComment();
    const { events, emit } = collect();
    const convId = await service.sendMessage({ workspaceId: WS, user: ADMIN, text: 'Are my channels ok?', emit });

    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['conversation', 'tool_start', 'tool_result', 'text', 'done']));
    expect(events.filter((e) => e.type === 'text').map((e) => e.text).join('')).toBe('All 1 channel is **active**.');

    // default model, effort, adaptive thinking left to the model, server-side fallback on Sonnet 5.5
    expect(fake.calls[0].model).toBe('claude-sonnet-5-5');
    expect(fake.calls[0].output_config).toEqual({ effort: 'medium' });
    expect(fake.calls[0].fallbacks).toBe('default');
    expect(fake.calls[0].tools.map((t) => t.name)).toContain('reply_to_comment');

    // 2nd call sends Claude's own blocks back unchanged (thinking block kept) + the tool result
    const second = fake.calls[1].messages;
    expect(second[1]).toEqual({ role: 'assistant', content: [thinking, { type: 'tool_use', id: 'toolu_1', name: 'get_channel_status', input: {} }] });
    expect(second[2].role).toBe('user');
    expect(second[2].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_1' });
    const toolResult = second[2].content[0].content;
    expect(toolResult).toContain('SnehaHarmony');
    expect(toolResult).not.toContain('SECRET-TOKEN-VALUE');
    expect(toolResult).not.toMatch(/enc_v\d/);

    const conv = await queryOne('SELECT state, user_id FROM assistant_conversations WHERE id = $1', [convId]);
    expect(conv).toMatchObject({ state: 'idle', user_id: 'admin-1' });
    const view = await service.getConversation(WS, ADMIN, convId);
    expect(view.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant']);
    expect(view.messages[1].actions[0]).toMatchObject({ toolName: 'get_channel_status', status: 'completed' });

    // another user can't see this chat
    await expect(service.getConversation(WS, { ...ADMIN, id: 'someone-else' }, convId)).rejects.toMatchObject({ statusCode: 404 });
    expect(await service.listConversations(WS, { ...ADMIN, id: 'someone-else' })).toHaveLength(0);
  });

  it('never posts a reply until the admin approves it in the chat', async () => {
    const replySpy = vi.fn(async () => ({ ok: true, status: 'published', providerReplyId: 'yt_reply_1' }));
    const { id: commentId } = await seedComment();
    const { service, fake } = makeService({
      replySpy,
      script: [
        toolUse('reply_to_comment', { comment_id: commentId, text: 'Hi Ravi! The AWS course fee is on our site.' }, 'toolu_r'),
        text('Done, the reply is live.')
      ]
    });
    const first = collect();
    const convId = await service.sendMessage({ workspaceId: WS, user: ADMIN, text: 'Reply to Ravi', emit: first.emit });

    const card = first.events.find((e) => e.type === 'confirm');
    expect(card.action).toMatchObject({ toolName: 'reply_to_comment', status: 'pending', details: 'Hi Ravi! The AWS course fee is on our site.' });
    expect(first.events.some((e) => e.type === 'awaiting_confirmation')).toBe(true);
    expect(replySpy).not.toHaveBeenCalled();
    expect(fake.calls).toHaveLength(1);
    expect((await queryOne('SELECT state FROM assistant_conversations WHERE id = $1', [convId])).state).toBe('awaiting_confirmation');

    // a non-admin cannot approve
    await expect(service.decideAction({ workspaceId: WS, user: { ...ADMIN, role: 'operator' }, conversationId: convId, actionId: card.action.id, decision: 'approve' }))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(replySpy).not.toHaveBeenCalled();

    const second = collect();
    await service.decideAction({ workspaceId: WS, user: ADMIN, conversationId: convId, actionId: card.action.id, decision: 'approve', emit: second.emit });
    expect(replySpy).toHaveBeenCalledTimes(1);
    expect(replySpy.mock.calls[0][0]).toMatchObject({ workspaceId: WS, mode: 'MANUAL', manualText: 'Hi Ravi! The AWS course fee is on our site.' });
    const draft = await queryOne('SELECT status, approved_by FROM comment_reply_drafts WHERE social_comment_id = $1', [commentId]);
    expect(draft).toMatchObject({ status: 'approved', approved_by: 'admin-1' });

    expect(fake.calls[1].messages.at(-1).content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_r' });
    expect(fake.calls[1].messages.at(-1).content[0].content).toContain('"posted":true');
    const action = await queryOne('SELECT status, decided_by FROM assistant_actions WHERE id = $1', [card.action.id]);
    expect(action).toMatchObject({ status: 'completed', decided_by: 'admin-1' });

    // approving twice does nothing
    await expect(service.decideAction({ workspaceId: WS, user: ADMIN, conversationId: convId, actionId: card.action.id, decision: 'approve' }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(replySpy).toHaveBeenCalledTimes(1);
  });

  it('tells Claude the action was not done when the admin declines', async () => {
    const replySpy = vi.fn();
    const { id: commentId } = await seedComment();
    const { service, fake } = makeService({
      replySpy,
      script: [toolUse('reply_to_comment', { comment_id: commentId, text: 'Hello' }, 'toolu_d'), text('Okay, I did not post it.')]
    });
    const first = collect();
    const convId = await service.sendMessage({ workspaceId: WS, user: ADMIN, text: 'Reply to Ravi', emit: first.emit });
    const card = first.events.find((e) => e.type === 'confirm');
    await service.decideAction({ workspaceId: WS, user: ADMIN, conversationId: convId, actionId: card.action.id, decision: 'decline', emit: () => {} });
    expect(replySpy).not.toHaveBeenCalled();
    const result = fake.calls[1].messages.at(-1).content[0];
    expect(result.tool_use_id).toBe('toolu_d');
    expect(result.content).toMatch(/did not approve/);
  });

  it('a new message while a card is waiting declines it and keeps the history valid', async () => {
    const replySpy = vi.fn();
    const { id: commentId } = await seedComment();
    const { service, fake } = makeService({
      replySpy,
      script: [toolUse('run_daily_jobs_now', {}, 'toolu_j'), text('Sure, what would you like instead?')]
    });
    const convId = await service.sendMessage({ workspaceId: WS, user: ADMIN, text: 'Run daily jobs', emit: () => {} });
    await service.sendMessage({ workspaceId: WS, user: ADMIN, conversationId: convId, text: 'Actually, wait.', emit: () => {} });
    const lastUser = fake.calls[1].messages.at(-1);
    expect(lastUser.role).toBe('user');
    expect(lastUser.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_j' });
    expect(lastUser.content[1]).toEqual({ type: 'text', text: 'Actually, wait.' });
    expect(await queryOne(`SELECT COUNT(*)::int AS n FROM daily_jobs_runs`)).toEqual({ n: 0 });
    expect((await queryOne(`SELECT status FROM assistant_actions WHERE tool_use_id = 'toolu_j'`)).status).toBe('declined');
    expect(commentId).toBeTruthy();
  });

  it('rejects bad tool input and unknown tools as errors instead of running them', async () => {
    const { service, fake } = makeService({
      script: [
        { content: [
          { type: 'tool_use', id: 'toolu_bad', name: 'get_comment', input: { comment_id: 'not-a-uuid', extra: 1 } },
          { type: 'tool_use', id: 'toolu_unknown', name: 'delete_everything', input: {} }
        ] },
        text('Sorry, that did not work.')
      ]
    });
    await service.sendMessage({ workspaceId: WS, user: ADMIN, text: 'show comment', emit: () => {} });
    const results = fake.calls[1].messages.at(-1).content;
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.is_error === true)).toBe(true);
    expect(results[0].content).toMatch(/Unknown field/);
    expect(results[1].content).toMatch(/Unknown tool/);
  });

  it('searches the knowledge base and links, and saves post drafts without publishing', async () => {
    await execute(
      `INSERT INTO brand_knowledge (workspace_id, title, category, content, tags, is_active)
       VALUES ($1, 'AWS course', 'courses', 'AWS Solutions Architect course: 8 weeks, fee 25000 INR.', 'aws', 1)`,
      [WS]
    );
    await execute(
      `INSERT INTO knowledge_links (workspace_id, title, url, purpose, keywords, platforms, is_active)
       VALUES ($1, 'AWS course page', 'https://example.org/aws', 'Course details', ARRAY['aws'], ARRAY['youtube']::text[], TRUE)`,
      [WS]
    );
    await seedComment();
    const { service, fake } = makeService({
      script: [
        toolUse('search_knowledge', { query: 'AWS course fee' }, 'toolu_k'),
        toolUse('save_post_draft', { channel_id: 'yt_chan_1', title: 'AWS course', content: 'Join our 8-week AWS course!' }, 'toolu_s'),
        text('Saved the draft.')
      ]
    });
    await service.sendMessage({ workspaceId: WS, user: ADMIN, text: 'Draft a post about the AWS course', emit: () => {} });
    const kb = JSON.parse(fake.calls[1].messages.at(-1).content[0].content);
    expect(kb.knowledge[0].excerpt).toContain('25000');
    expect(kb.links[0]).toMatchObject({ url: 'https://example.org/aws' });
    const post = await queryOne(`SELECT status, is_draft, content FROM scheduled_posts WHERE channel_id = 'yt_chan_1'`);
    expect(post).toMatchObject({ status: 'draft', is_draft: 1, content: 'Join our 8-week AWS course!' });
  });

  it('asks for an API key when none is saved, and leaves the chat usable', async () => {
    await execute(`DELETE FROM settings WHERE workspace_id = $1 AND key = 'ANTHROPIC_API_KEY'`, [WS]);
    const service = createAssistantService({ deps: defaultDeps() });
    await expect(service.sendMessage({ workspaceId: WS, user: ADMIN, text: 'hi', emit: () => {} })).rejects.toMatchObject({ code: 'NO_API_KEY' });
    const conv = await queryOne('SELECT state FROM assistant_conversations LIMIT 1');
    expect(conv.state).toBe('idle');
  });

  it('streams Server-Sent Events from the route', async () => {
    const { service } = makeService({ script: [text('Hello from Claude')] });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = ADMIN; next(); });
    app.use('/api/assistant', createAssistantRouter(service));
    const res = await request(app).post('/api/assistant/chat').send({ message: 'hello' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/event-stream/);
    const events = res.text.split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['conversation', 'text', 'done']));

    const list = await request(app).get('/api/assistant/conversations');
    expect(list.body.conversations).toHaveLength(1);
    const bad = await request(app).put('/api/assistant/settings').send({ model: 'gpt-4o' });
    expect(bad.status).toBe(400);
    const ok = await request(app).put('/api/assistant/settings').send({ model: 'claude-opus-5-5', effort: 'low' });
    expect(ok.body.settings).toMatchObject({ model: 'claude-opus-5-5', effort: 'low', hasApiKey: true });
    expect(JSON.stringify(ok.body)).not.toContain('sk-ant-test');
  });

  it('is mounted in the real app behind login', async () => {
    const { app, token } = await createAppAndAdminSession();
    const anon = await request(app).get('/api/assistant/settings');
    expect(anon.status).toBe(401);
    const res = await request(app).get('/api/assistant/settings').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.settings).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'medium' });
  });
});

describe('streamAnthropicChat adapter', () => {
  it('uses server-side fallback only on models that support it', () => {
    expect(anthropicModelSupportsServerFallback('claude-sonnet-5-5')).toBe(true);
    expect(anthropicModelSupportsServerFallback('claude-opus-5-5')).toBe(true);
    expect(anthropicModelSupportsServerFallback('claude-haiku-5-5')).toBe(false);
  });

  it('calls the plain endpoint for Haiku and maps API errors', async () => {
    const calls = [];
    const client = {
      messages: {
        stream: (params) => {
          calls.push(params);
          const err = Object.assign(new Error('invalid x-api-key'), { status: 401 });
          return { async *[Symbol.asyncIterator]() { throw err; }, finalMessage: async () => { throw err; } };
        }
      },
      beta: { messages: { stream: () => { throw new Error('should not use beta for haiku'); } } }
    };
    await expect(streamAnthropicChat({ apiKey: 'x', model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'hi' }], clientImpl: client }))
      .rejects.toMatchObject({ code: 'AUTH_ERROR', statusCode: 401 });
    expect(calls[0].fallbacks).toBeUndefined();
    expect(calls[0].system).toBeUndefined();
  });
});
