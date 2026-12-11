const db = require('../server/db');
const requestContext = require('../server/services/requestContext');
const targetResolver = require('../server/services/targetResolver');
const uplika = require('../server/services/uplika');
const telegram = require('../server/services/telegram');
const notificationsEngine = require('../server/services/notificationsEngine');

const queryOne = vi.spyOn(db, 'queryOne');
const execute = vi.spyOn(db, 'execute');
const logActivity = vi.spyOn(db, 'logActivity');
const createNotification = vi.spyOn(db, 'createNotification');
const resolvePublishingTarget = vi.spyOn(targetResolver, 'resolvePublishingTarget');
const publishPostViaUplika = vi.spyOn(uplika, 'publishPostViaUplika');
const publishToTelegram = vi.spyOn(telegram, 'publishToTelegram');
const triggerNotificationEvent = vi.spyOn(notificationsEngine, 'triggerNotificationEvent');

const { publishScheduledPostById } = require('../server/services/scheduler');

const WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';
let post;

function createPost(platform = 'instagram') {
  return {
    id: 501,
    workspace_id: WORKSPACE_ID,
    platform,
    channel_id: platform === 'telegram' ? 'tg_dest_23' : 'instagram-channel-1',
    title: 'Scheduled test',
    content: 'Test content',
    media_url: '/api/upload/assets/asset-id',
    media_type: platform === 'telegram' ? 'text' : 'image',
    status: 'pending',
    platform_meta_json: '{}'
  };
}

function createChannel(platform = 'instagram') {
  if (platform === 'telegram') {
    return {
      id: 'tg_dest_23',
      workspace_id: WORKSPACE_ID,
      platform: 'telegram',
      platform_id: '-100selected-destination',
      display_name: 'Selected Telegram destination',
      access_token: 'telegram-token',
      metadata: '{}'
    };
  }
  return {
    id: 'instagram-channel-1',
    workspace_id: WORKSPACE_ID,
    platform: 'instagram',
    platform_id: 'instagram-account-1',
    display_name: 'Instagram account',
    access_token: 'uplika-token',
    metadata: '{"provider":"uplika","connectionId":"uplika-connection-1"}'
  };
}

describe('scheduled publishing state and destinations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    post = createPost();
    queryOne.mockImplementation(async (sql) => sql.includes('FROM scheduled_posts') ? post : null);
    resolvePublishingTarget.mockImplementation(async () => createChannel(post.platform));
    execute.mockImplementation(async (sql, params = []) => {
      if (sql.includes("SET status = 'publishing'")) {
        if (!['pending', 'queued', 'failed'].includes(post.status)) return { rowCount: 0 };
        post.status = 'publishing';
        return { rowCount: 1 };
      }
      if (sql.includes("SET status = 'published'")) {
        post.status = 'published';
        post.published_url = params[0];
        post.platform_meta_json = params[3] ? JSON.stringify({
          ...JSON.parse(post.platform_meta_json || '{}'),
          ...JSON.parse(params[3])
        }) : post.platform_meta_json;
        return { rowCount: 1 };
      }
      if (sql.includes('SET status = $1')) {
        post.status = params[0];
        post.error_message = params[1];
        if (params[2]) {
          post.platform_meta_json = JSON.stringify({
            ...JSON.parse(post.platform_meta_json || '{}'),
            ...JSON.parse(params[2])
          });
        }
        return { rowCount: 1 };
      }
      return { rowCount: 1 };
    });
    logActivity.mockResolvedValue(undefined);
    createNotification.mockResolvedValue(null);
    triggerNotificationEvent.mockResolvedValue({ triggered: 0, results: [] });
    publishPostViaUplika.mockResolvedValue({
      success: true,
      postId: 'uplika-post-77',
      postUrl: 'https://instagram.com/p/mock/',
      status: 'published',
      mediaId: 'media-77',
      connectionId: 'uplika-connection-1'
    });
    publishToTelegram.mockResolvedValue({
      success: true,
      messageId: 903,
      postUrl: 'https://t.me/mock/903'
    });
  });

  it('persists Instagram provider IDs and changes only the matching workspace post to published', async () => {
    const result = await requestContext.runWithContext(
      { workspaceId: WORKSPACE_ID, jobId: 'pgboss-job-77' },
      () => publishScheduledPostById(post.id, WORKSPACE_ID, { retryCount: 0, retryLimit: 5 })
    );

    expect(result).toMatchObject({ success: true, publishedUrl: 'https://instagram.com/p/mock/' });
    expect(post.status).toBe('published');
    expect(JSON.parse(post.platform_meta_json).instagram_publish).toMatchObject({
      provider: 'uplika',
      status: 'published',
      providerPostId: 'uplika-post-77',
      mediaId: 'media-77',
      connectionId: 'uplika-connection-1'
    });
    expect(execute.mock.calls.find(([sql]) => sql.includes("SET status = 'published'"))[0]).toContain('workspace_id = $3');
  });

  it('persists ambiguous Instagram outcomes and refuses to publish that post again', async () => {
    const error = Object.assign(new Error('Instagram provider publish outcome is unknown'), {
      stage: 'provider publish',
      outcomeUnknown: true,
      retryable: false,
      providerOperationId: 'operation-99'
    });
    publishPostViaUplika.mockRejectedValue(error);

    const result = await publishScheduledPostById(post.id, WORKSPACE_ID, { retryCount: 0, retryLimit: 5 });
    expect(result).toMatchObject({ success: false, status: 'unknown' });
    expect(post.status).toBe('unknown');
    expect(JSON.parse(post.platform_meta_json).instagram_publish).toMatchObject({
      status: 'unknown',
      stage: 'provider publish',
      providerOperationId: 'operation-99'
    });

    const retry = await publishScheduledPostById(post.id, WORKSPACE_ID, { retryCount: 1, retryLimit: 5 });
    expect(retry.skipped).toBe(true);
    expect(publishPostViaUplika).toHaveBeenCalledTimes(1);
  });

  it('does not emit duplicate failure notifications during scheduled transient retries', async () => {
    const error = Object.assign(new Error('Instagram media upload timed out'), {
      stage: 'media upload',
      outcomeUnknown: false,
      retryable: true
    });
    publishPostViaUplika.mockRejectedValue(error);

    await expect(publishScheduledPostById(post.id, WORKSPACE_ID, { retryCount: 0, retryLimit: 5 })).rejects.toBe(error);

    expect(post.status).toBe('failed');
    expect(createNotification).not.toHaveBeenCalled();
    expect(triggerNotificationEvent).not.toHaveBeenCalled();
  });

  it('publishes a Telegram post only to its selected destination', async () => {
    post = createPost('telegram');

    await publishScheduledPostById(post.id, WORKSPACE_ID, { retryCount: 0, retryLimit: 5 });

    expect(publishToTelegram).toHaveBeenCalledWith(
      '-100selected-destination',
      expect.objectContaining({ content: 'Test content' }),
      'telegram-token',
      WORKSPACE_ID
    );
    expect(post.status).toBe('published');
  });
});
