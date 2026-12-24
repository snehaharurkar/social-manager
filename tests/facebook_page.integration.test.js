/**
 * Facebook Pages: connect, publish now, multi-post, schedule, comments and replies.
 * Every provider call is mocked; nothing here reaches Uplika or Facebook.
 */
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const request = require('supertest');
const ssrfGuard = require('../server/services/ssrfGuard');

const safeFetch = vi.spyOn(ssrfGuard, 'safeFetch');

const { mswServer, http, HttpResponse } = require('./helpers/mswServer');
const { queryOne, execute, closePool } = require('../server/config/postgres');
const { getSetting, setSetting, encryptChannelToken } = require('../server/db');
const { deleteWorkspaceMedia } = require('../server/services/mediaStorage');
const { resetTestDatabase, createAppAndAdminSession } = require('./helpers/testHarness');
const facebook = require('../server/services/facebook');
const { publishScheduledPostById } = require('../server/services/scheduler');
const { getPlatformCommentCapabilities } = require('../server/services/commentAgent/platformCapabilities');

const API = 'https://api.uplika.com';
const PAGE = { id: 'conn_fb_1', platform: 'facebook', handle: 'Test Page', displayName: 'Test Page', status: 'active', publishMissing: [], replyMissing: [] };

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Fake Uplika. Records what was sent; `overrides` replaces single answers. */
function mockUplika(overrides = {}) {
  const seen = { posts: [], replies: [], uploads: [], presigned: [], statusChecks: 0 };
  safeFetch.mockImplementation(async (rawUrl, options = {}) => {
    const url = new URL(String(rawUrl));
    const method = options.method || 'GET';
    if (url.host === 'api.openai.com') return await fetch(rawUrl, options); // answered by MSW
    if (url.host === 'storage.example') {
      seen.uploads.push(options.body);
      return new Response('', { status: 200 });
    }
    if (url.pathname === '/v1/accounts') return json({ data: overrides.accounts || [{ id: 'conn_ig', platform: 'instagram' }, PAGE] });
    if (url.pathname === '/v1/media/presign') {
      seen.presigned.push(JSON.parse(options.body));
      return json({ id: `media_${seen.presigned.length}`, uploadUrl: 'https://storage.example/put' });
    }
    if (/^\/v1\/media\/[^/]+\/complete$/.test(url.pathname)) return json({ ok: true });
    if (url.pathname === '/v1/posts' && method === 'POST') {
      seen.posts.push(JSON.parse(options.body));
      if (overrides.publish) return overrides.publish(seen);
      return json({ id: 'post_1', status: 'published', targets: [{ connectionId: PAGE.id, status: 'published', externalId: '99_1', url: 'https://www.facebook.com/99_1' }] });
    }
    if (url.pathname === '/v1/posts/post_1' && method === 'GET') {
      seen.statusChecks += 1;
      return overrides.status(seen);
    }
    if (url.pathname === '/v1/channels/posts') return json({ data: overrides.channelPosts || [] });
    if (/\/replies$/.test(url.pathname)) {
      if (method === 'GET') return json({ data: overrides.thread || [] });
      seen.replies.push({ path: url.pathname, body: JSON.parse(options.body) });
      return overrides.reply ? overrides.reply() : json({ id: 'post_reply', status: 'published', targets: [{ connectionId: PAGE.id, status: 'published', externalId: '99_1_reply' }] });
    }
    throw new Error(`Unexpected mocked request: ${method} ${rawUrl}`);
  });
  return seen;
}

function picture(width, height, type = 'image/png') {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#336699';
  context.fillRect(0, 0, width, height);
  return canvas.toBuffer(type);
}

describe('Facebook Pages', () => {
  let app;
  let token;
  let workspaceId;
  let channelId;
  const assets = [];

  const api = (method, url) => request(app)[method](url).set('Authorization', `Bearer ${token}`);

  async function upload(name, buffer) {
    const res = await api('post', '/api/upload/batch').attach('files', buffer, name);
    const file = res.body.files[0];
    assets.push(file.id);
    return { url: file.url, media_type: file.mediaType, name };
  }

  const postRow = (id) => queryOne('SELECT * FROM scheduled_posts WHERE id = $1', [id]);

  beforeAll(async () => {
    facebook.polling.intervalMs = 5;
    await resetTestDatabase();
    const boot = await createAppAndAdminSession();
    app = boot.app;
    token = boot.token;
    workspaceId = boot.workspaceId;
  });

  afterAll(async () => {
    for (const id of assets) await deleteWorkspaceMedia(id, workspaceId).catch(() => {});
    await closePool();
  });

  beforeEach(() => {
    safeFetch.mockReset();
    facebook.polling.imageTimeoutMs = 2000;
  });

  describe('connecting', () => {
    it('asks for a key when none is sent or saved', async () => {
      const res = await api('post', '/api/channels/connect-facebook').send({});
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Uplika API key/);
    });

    it('connects the Page with the saved Uplika key and never returns the key', async () => {
      mockUplika();
      await setSetting('UPLIKA_API_KEY', 'sk_saved_key', workspaceId);
      const res = await api('post', '/api/channels/connect-facebook').send({});
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ success: true, count: 1, displayName: 'Test Page' });
      expect(JSON.stringify(res.body)).not.toContain('sk_saved_key');
      channelId = res.body.channelId;

      const row = await queryOne('SELECT * FROM channels WHERE id = $1', [channelId]);
      expect(row).toMatchObject({ platform: 'facebook', platform_id: PAGE.id, status: 'active' });
      expect(row.access_token).not.toContain('sk_saved_key');
      expect(row.metadata).toMatchObject({ provider: 'uplika', connectionId: PAGE.id });
    });

    it('reconnecting updates the same Page instead of adding a second one', async () => {
      mockUplika();
      await api('post', '/api/channels/connect-facebook').send({});
      const { c } = await queryOne("SELECT COUNT(*)::int AS c FROM channels WHERE platform = 'facebook'");
      expect(c).toBe(1);
    });

    it('connects from Settings: ignores the masked key, and saves a new one only after it worked', async () => {
      mockUplika();
      const masked = await api('post', '/api/channels/connect-facebook').send({ apiKey: '••••••••••••••••', saveKey: true });
      expect(masked.status).toBe(200);
      expect(await getSetting('UPLIKA_API_KEY', workspaceId)).toBe('sk_saved_key');

      mockUplika({ accounts: [] });
      await api('post', '/api/channels/connect-facebook').send({ apiKey: 'sk_wrong', saveKey: true });
      expect(await getSetting('UPLIKA_API_KEY', workspaceId)).toBe('sk_saved_key');

      mockUplika();
      await api('post', '/api/channels/connect-facebook').send({ apiKey: 'sk_other' });
      expect(await getSetting('UPLIKA_API_KEY', workspaceId)).toBe('sk_saved_key');
      await api('post', '/api/channels/connect-facebook').send({ apiKey: 'sk_new', saveKey: true });
      expect(await getSetting('UPLIKA_API_KEY', workspaceId)).toBe('sk_new');
    });

    it('connects Instagram with the saved key too', async () => {
      // Instagram accounts are discovered from the candidates Uplika lists when no account is chosen.
      mockUplika({ publish: () => json({ error: { code: 'ambiguous', candidates: [{ id: 'conn_ig', platform: 'instagram', handle: 'tester', displayName: 'Tester' }] } }, 400) });
      const res = await api('post', '/api/channels/connect-uplika').send({});
      expect(res.body).toMatchObject({ success: true, count: 1, username: '@tester' });
    });

    it('explains when Uplika has no Facebook Page', async () => {
      mockUplika({ accounts: [{ id: 'conn_ig', platform: 'instagram' }] });
      const res = await api('post', '/api/channels/connect-facebook').send({});
      expect(res.body.success).toBe(false);
      expect(res.body.error).toMatch(/No Facebook Page is connected/);
    });

    it('tests the connection without publishing', async () => {
      const seen = mockUplika();
      const res = await api('post', `/api/channels/${channelId}/test`);
      expect(res.body).toMatchObject({ success: true, message: 'Verified Facebook Page "Test Page" via Uplika.' });
      expect(seen.posts).toHaveLength(0);
    });
  });

  describe('publishing', () => {
    const publishNow = (body) => api('post', '/api/posts/multi').send({ channel_ids: [channelId], action: 'publish_now', ...body });

    it('publishes a text post with its link as a preview card', async () => {
      const seen = mockUplika();
      const res = await publishNow({ content: 'New batch', hashtags: '#java', link_url: 'https://example.com/java' });
      expect(res.body.results[0]).toMatchObject({ status: 'published', published_url: 'https://www.facebook.com/99_1' });
      expect(seen.posts).toEqual([{
        accountIds: [PAGE.id], content: 'New batch\n\n#java', wait: true, options: { facebook: { link: 'https://example.com/java' } }
      }]);
      const row = await postRow(res.body.results[0].id);
      expect(row.platform_meta_json.facebook_publish).toMatchObject({ provider: 'uplika', providerPostId: 'post_1', externalId: '99_1' });
    });

    it('publishes several photos in one post and converts the ones Facebook would refuse', async () => {
      const seen = mockUplika();
      const media_items = [
        await upload('small.png', picture(800, 600)),
        await upload('large.png', picture(3000, 1500)),
        await upload('modern.webp', picture(600, 600, 'image/webp'))
      ];
      const res = await publishNow({ content: 'Album', link_url: 'https://example.com', media_items });
      expect(res.body.results[0].status).toBe('published');
      expect(seen.posts[0]).toMatchObject({ content: 'Album\n\nhttps://example.com', mediaIds: ['media_1', 'media_2', 'media_3'] });
      expect(seen.posts[0].options).toBeUndefined();
      expect(seen.presigned.map((p) => p.contentType)).toEqual(['image/png', 'image/jpeg', 'image/jpeg']);
      const resized = await loadImage(seen.uploads[1]);
      expect([resized.width, resized.height]).toEqual([2048, 1024]);
    });

    it('waits until Facebook has finished processing', async () => {
      const seen = mockUplika({
        publish: () => json({ id: 'post_1', status: 'publishing', targets: [{ connectionId: PAGE.id, status: 'publishing' }] }, 202),
        status: (s) => json({ id: 'post_1', targets: [{ connectionId: PAGE.id, status: s.statusChecks < 3 ? 'publishing' : 'published', url: 'https://www.facebook.com/late' }] })
      });
      const res = await publishNow({ content: 'Slow one' });
      expect(res.body.results[0]).toMatchObject({ status: 'published', published_url: 'https://www.facebook.com/late' });
      expect(seen.statusChecks).toBe(3);
    });

    it('reports a refused post as failed with the reason', async () => {
      mockUplika({ publish: () => json({ id: 'post_1', status: 'failed', targets: [{ connectionId: PAGE.id, status: 'failed', error: { message: 'Page restricted' } }] }) });
      const res = await publishNow({ content: 'Refused' });
      expect(res.body.results[0].status).toBe('failed');
      expect(res.body.results[0].error).toMatch(/Page restricted/);
    });

    it('marks the outcome unknown, not failed, when the post may already be live', async () => {
      mockUplika({ publish: () => { throw Object.assign(new Error('aborted due to timeout'), { name: 'AbortError' }); } });
      const lost = await publishNow({ content: 'Lost answer' });
      expect(lost.body.results[0].status).toBe('unknown');

      facebook.polling.imageTimeoutMs = 20;
      mockUplika({
        publish: () => json({ id: 'post_1', status: 'publishing' }, 202),
        status: () => json({ id: 'post_1', status: 'publishing' })
      });
      const stuck = await publishNow({ content: 'Never settles' });
      expect(stuck.body.results[0].status).toBe('unknown');
    });

    it.each([
      ['a mix of photos and video', [{ url: 'https://x.test/a.jpg', media_type: 'image' }, { url: 'https://x.test/b.mp4', media_type: 'video' }], /cannot mix/],
      ['two videos', [{ url: 'https://x.test/a.mp4' }, { url: 'https://x.test/b.mp4' }], /only 1 video/],
      ['eleven photos', Array.from({ length: 11 }, (_, i) => ({ url: `https://x.test/${i}.jpg` })), /at most 10 photos/],
      ['a GIF', [{ url: 'https://x.test/a.gif' }], /JPG, PNG or WebP/]
    ])('refuses %s before anything is sent', async (_name, media_items, message) => {
      const seen = mockUplika();
      const res = await publishNow({ content: 'x', media_items });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(message);
      expect(seen.posts).toHaveLength(0);
    });

    it('never reports success for a platform the app cannot publish to', async () => {
      await execute(
        "INSERT INTO channels (id, workspace_id, platform, platform_id, display_name, access_token, status) VALUES ('x_1', $1, 'myspace', '1', 'Other', $2, 'active')",
        [workspaceId, encryptChannelToken('t')]
      );
      const res = await api('post', '/api/posts/multi').send({ channel_ids: ['x_1'], action: 'publish_now', content: 'hi' });
      expect(res.body.results[0]).toMatchObject({ status: 'failed' });
      await execute("DELETE FROM channels WHERE id = 'x_1'");
    });
  });

  describe('scheduling', () => {
    it('schedules the post, then publishes all photos when it is due', async () => {
      const seen = mockUplika();
      const media_items = [await upload('one.png', picture(400, 400)), await upload('two.png', picture(400, 400))];
      const res = await api('post', '/api/posts/multi').send({
        channel_ids: [channelId], action: 'schedule', scheduled_at: new Date(Date.now() + 3600_000).toISOString(), content: 'Later', media_items
      });
      expect(res.body.posts[0]).toMatchObject({ platform: 'facebook', status: 'pending' });
      expect(seen.posts).toHaveLength(0);

      const result = await publishScheduledPostById(res.body.posts[0].id, workspaceId);
      expect(result).toMatchObject({ success: true, publishedUrl: 'https://www.facebook.com/99_1' });
      expect(seen.posts[0].mediaIds).toEqual(['media_1', 'media_2']);
      expect((await postRow(res.body.posts[0].id)).status).toBe('published');

      // A duplicate job must not post again.
      expect((await publishScheduledPostById(res.body.posts[0].id, workspaceId)).skipped).toBe(true);
      expect(seen.posts).toHaveLength(1);
    });
  });

  describe('Pages connected with Facebook Login', () => {
    const channel = { platform: 'facebook', platform_id: '77', access_token: 'page-token', metadata: { provider: 'meta', pageId: '77' } };

    it('uploads several photos unpublished and attaches them to one post', async () => {
      const media = [await upload('m1.png', picture(400, 400)), await upload('m2.png', picture(400, 400))];
      let photos = 0;
      let feed = null;
      mswServer.use(
        http.post('https://graph.facebook.com/v21.0/77/photos', async ({ request: req }) => {
          const form = await req.formData();
          expect(form.get('published')).toBe('false');
          expect(req.headers.get('authorization')).toBe('Bearer page-token');
          photos += 1;
          return HttpResponse.json({ id: `p${photos}` });
        }),
        http.post('https://graph.facebook.com/v21.0/77/feed', async ({ request: req }) => {
          feed = await req.json();
          return HttpResponse.json({ id: '77_5' });
        })
      );
      const result = await facebook.publishFacebookPost(channel, { content: 'Hi', mediaItems: media, workspaceId });
      expect(feed).toEqual({ message: 'Hi', attached_media: [{ media_fbid: 'p1' }, { media_fbid: 'p2' }] });
      expect(result).toMatchObject({ postId: '77_5', postUrl: 'https://www.facebook.com/77_5' });
    });

    it('returns to the app with a readable message when no Meta app is set up', async () => {
      await setSetting('META_APP_ID', '', workspaceId);
      const res = await api('get', '/api/auth/facebook?returnOrigin=http%3A%2F%2Flocalhost%3A5000');
      expect(res.status).toBe(302);
      expect(decodeURIComponent(res.headers.location)).toMatch(/\/\?error=META_APP_ID is not configured/);
    });

    it('lets the login callback through and rejects a forged state', async () => {
      const res = await request(app).get('/api/auth/facebook/callback?code=x&state=forged');
      expect(res.status).toBe(403);
    });
  });

  describe('comments', () => {
    const channelPosts = [{ externalId: '99_1', text: 'New batch', permalink: 'https://www.facebook.com/99_1' }];
    const load = () => queryOne('SELECT * FROM channels WHERE id = $1', [channelId]);

    it('offers comments and public replies, but not private messages, through Uplika', async () => {
      expect(getPlatformCommentCapabilities(await load())).toMatchObject({ monitoring: true, publicReply: true, privateDm: false });
    });

    it('reads nested threads and recognises the Page\'s own answers', () => {
      const rows = facebook.flattenUplikaReplies([
        {
          id: 'c1', text: 'What is the fee?', author: { id: 'u1', name: 'Asha' }, publishedAt: '2026-12-20T10:00:00Z',
          replies: [
            { id: 'c2', text: 'See our site', author: { name: 'Test Page' } },
            { id: 'c3', text: 'Thanks', authorName: 'Asha' },
            { id: 'c4', text: 'No name on this one' }
          ]
        },
        { id: 'c5' }
      ], { channel: { display_name: 'Test Page', platform_id: PAGE.id }, post: channelPosts[0] });
      expect(rows.map((r) => [r.platformCommentId, r.parentCommentId, r.isOwnReply])).toEqual([
        ['c1', null, false], ['c2', 'c1', true], ['c3', 'c1', false], ['c4', 'c1', true]
      ]);
      expect(rows[0]).toMatchObject({ postId: '99_1', authorName: 'Asha', commentText: 'What is the fee?' });
    });

    it('syncs comments into the agent, holds the reply for approval, then sends it to the right comment', async () => {
      await setSetting('OPENAI_API_KEY', 'sk-test', workspaceId);
      await setSetting('AI_DEFAULT_PROVIDER', 'openai', workspaceId);
      mswServer.use(http.post('https://api.openai.com/v1/chat/completions', () => HttpResponse.json({
        choices: [{ message: { content: JSON.stringify({
          intent: 'general_question', sentiment: 'positive', language: 'en', confidence: 0.9, knowledge_sources: [], knowledge_gaps: [],
          suggested_response: 'Thank you for your interest!', escalation_reason: null, lead_signals: { interested: false }
        }) } }]
      })));
      const seen = mockUplika({ channelPosts, thread: [{ id: 'c10', text: 'Looks great, how do I join?', author: { id: 'u9', name: 'Ravi' } }] });

      const sync = await api('post', `/api/comment-engagement/sync/${channelId}`).send({});
      expect(sync.body).toMatchObject({ success: true, synced: 1, published: 0 });
      expect(seen.replies).toHaveLength(0);

      const comment = await queryOne("SELECT * FROM social_comments WHERE platform_comment_id = 'c10'");
      expect(comment).toMatchObject({ platform: 'facebook', post_id: '99_1', is_own_reply: false });
      const draft = await queryOne('SELECT * FROM comment_reply_drafts WHERE social_comment_id = $1', [comment.id]);
      const sent = await api('post', `/api/comment-engagement/drafts/${draft.id}/approve`).send({ text: 'Thank you for your interest!' });
      expect(sent.status).toBe(200);
      expect(seen.replies).toHaveLength(1);
      expect(seen.replies[0].path).toBe('/v1/posts/99_1/replies');
      expect(seen.replies[0].body).toMatchObject({ replyTo: 'c10', accountId: PAGE.id, wait: true });
      const after = await queryOne('SELECT status, provider_reply_id FROM comment_reply_drafts WHERE id = $1', [draft.id]);
      expect(after).toEqual({ status: 'published', provider_reply_id: '99_1_reply' });
    });

    it('does not claim a reply was sent while Uplika is still sending it', async () => {
      mockUplika({ reply: () => json({ id: 'post_reply', status: 'publishing' }, 202) });
      const channel = { ...(await load()), access_token: 'k' };
      const reply = await facebook.replyToFacebookCommentViaUplika(channel, { postId: '99_1', platformCommentId: 'c1', replyText: 'Hi' });
      expect(reply).toMatchObject({ replied: false, replyId: null });
    });

    it('treats a refusal as a definite failure', async () => {
      mockUplika({ reply: () => json({ error: { code: 'invalid', message: 'Comment was deleted' } }, 422) });
      const channel = { ...(await load()), access_token: 'k' };
      await expect(facebook.replyToFacebookCommentViaUplika(channel, { postId: '99_1', platformCommentId: 'c1', replyText: 'Hi' }))
        .rejects.toMatchObject({ statusCode: 400, message: 'Comment was deleted' });
    });
  });

  it('counts Facebook in the overview', async () => {
    const res = await api('get', '/api/analytics/command-centre?platform=facebook');
    expect(res.body.platform).toBe('facebook');
    expect(res.body.kpis.connectedAccounts.byPlatform.facebook).toBe(1);
    expect(res.body.platformComparison.find((p) => p.platform === 'facebook').publishedPosts).toBeGreaterThan(0);
  });
});
