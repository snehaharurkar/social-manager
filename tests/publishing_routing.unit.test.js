const db = require('../server/db');
const query = vi.spyOn(db, 'query');
const queryOne = vi.spyOn(db, 'queryOne');
const execute = vi.spyOn(db, 'execute');
const getSetting = vi.spyOn(db, 'getSetting');
const ensureExtendedSchema = vi.spyOn(require('../server/services/schemaUpgrades'), 'ensureExtendedSchema');
const telegram = require('../server/services/telegram');
const emailAutomation = require('../server/services/emailAutomationEngine');
const whatsappAutomation = require('../server/services/whatsappAutomationEngine');

const sendRichTelegramMessage = vi.spyOn(telegram, 'sendRichTelegramMessage');
const triggerEmailEvent = vi.spyOn(emailAutomation, 'triggerEmailEvent');
const triggerApplicationEvent = vi.spyOn(whatsappAutomation, 'triggerApplicationEvent');

const { triggerNotificationEvent } = require('../server/services/notificationsEngine');
const {
  buildPublishingEventPayload,
  buildInstagramFailureMetadata,
  getPublishingFailureStatus
} = require('../server/services/publishingEvents');
const { createInstagramStageError } = require('../server/services/uplika');
const {
  getAvailableCourseTopics,
  getCourseTopicQuery,
  isBroadCourseQuestion
} = require('../server/services/knowledge/messagingKnowledge');

const WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';

describe('publishing notification routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    query.mockResolvedValue([]);
    queryOne.mockResolvedValue(null);
    execute.mockResolvedValue({ rowCount: 1 });
    ensureExtendedSchema.mockResolvedValue(undefined);
    getSetting.mockImplementation(async (key) => {
      if (key === 'TELEGRAM_BOT_TOKEN') return 'mock-token';
      if (key === 'TELEGRAM_CHANNEL_ID') return '-100-publishing-destination';
      return '';
    });
    sendRichTelegramMessage.mockResolvedValue({ messageId: 'message-1' });
    triggerEmailEvent.mockResolvedValue(undefined);
    triggerApplicationEvent.mockResolvedValue(undefined);
  });

  it('does not send an Instagram failure to the Telegram publishing destination by default', async () => {
    query.mockResolvedValue([{
      id: 1,
      workspace_id: WORKSPACE_ID,
      event_type: 'post_failed',
      is_enabled: 1,
      chat_id: '',
      include_link_preview: false,
      template: '{platform} publishing failed'
    }]);

    await triggerNotificationEvent('post_failed', {
      workspaceId: WORKSPACE_ID,
      postId: 55,
      platform: 'INSTAGRAM'
    }, { workspaceId: WORKSPACE_ID });

    expect(sendRichTelegramMessage).not.toHaveBeenCalled();
    expect(getSetting).toHaveBeenCalledWith('TELEGRAM_DEFAULT_NOTIFY_CHAT_ID', WORKSPACE_ID);
    expect(getSetting).not.toHaveBeenCalledWith('TELEGRAM_CHANNEL_ID', WORKSPACE_ID);
    expect(execute.mock.calls[0][0]).toContain("'skipped'");
  });

  it('sends a status event only to the destination explicitly configured by its notification rule', async () => {
    query.mockResolvedValue([{
      id: 2,
      workspace_id: WORKSPACE_ID,
      event_type: 'post_failed',
      is_enabled: 1,
      chat_id: '-100-notifications',
      include_link_preview: false,
      template: '{platform} publishing failed'
    }]);

    await triggerNotificationEvent('post_failed', {
      workspaceId: WORKSPACE_ID,
      postId: 56,
      platform: 'INSTAGRAM'
    }, { workspaceId: WORKSPACE_ID });

    expect(sendRichTelegramMessage).toHaveBeenCalledWith(expect.objectContaining({
      chatId: '-100-notifications',
      workspaceId: WORKSPACE_ID
    }));
  });

  it('deduplicates retries of the same post event', async () => {
    query.mockResolvedValue([{
      id: 3,
      workspace_id: WORKSPACE_ID,
      event_type: 'post_failed',
      is_enabled: 1,
      chat_id: '-100-notifications',
      include_link_preview: false,
      template: '{platform} publishing failed'
    }]);
    // Answer only the dedup lookups (bot routing also uses queryOne now).
    let dedupLookups = 0;
    queryOne.mockImplementation(async (sql) => {
      if (String(sql).includes('FROM telegram_notification_logs')) {
        dedupLookups += 1;
        return dedupLookups === 1 ? null : { id: 9, status: 'sent' };
      }
      return null;
    });

    await triggerNotificationEvent('post_failed', { workspaceId: WORKSPACE_ID, postId: 57 }, { workspaceId: WORKSPACE_ID });
    const retry = await triggerNotificationEvent('post_failed', { workspaceId: WORKSPACE_ID, postId: 57 }, { workspaceId: WORKSPACE_ID });

    expect(sendRichTelegramMessage).toHaveBeenCalledTimes(1);
    expect(retry.results).toEqual([{ ruleId: 3, status: 'deduplicated' }]);
  });
});

describe('publishing metadata and safe Instagram retry states', () => {
  it('keeps Telegram account and selected destination separate in event metadata', () => {
    const payload = buildPublishingEventPayload({
      id: 'tg_dest_23',
      platform: 'telegram',
      platform_id: '-100123456'
    }, { id: 81, platform: 'telegram' }, WORKSPACE_ID);

    expect(payload).toMatchObject({
      workspaceId: WORKSPACE_ID,
      postId: 81,
      platform: 'TELEGRAM',
      accountId: 'tg_dest_23',
      platformDestinationId: '-100123456',
      destinationId: 23,
      eventType: 'post_published'
    });
  });

  it('marks a final-publish timeout as unknown and prevents automatic retry', () => {
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'AbortError' });
    const error = createInstagramStageError('provider publish', timeout, { outcomeUnknown: true });

    expect(getPublishingFailureStatus(error)).toBe('unknown');
    expect(error.retryable).toBe(false);
    expect(buildInstagramFailureMetadata({
      id: 'ig_account_4',
      platform: 'instagram',
      metadata: '{"provider":"uplika"}'
    }, error)).toMatchObject({
      instagram_publish: {
        provider: 'uplika',
        status: 'unknown',
        stage: 'provider publish'
      }
    });
  });

  it('permits bounded retries for transient pre-publish failures only', () => {
    const timeout = Object.assign(new Error('request timeout'), { name: 'TimeoutError' });
    const error = createInstagramStageError('media upload', timeout);
    const providerTimeout = createInstagramStageError('provider publish', timeout, { outcomeUnknown: true });

    expect(error.retryable).toBe(true);
    expect(error.outcomeUnknown).toBe(false);
    expect(providerTimeout.retryable).toBe(false);
  });
});

describe('knowledge-backed course options', () => {
  it('offers only course topics supported by retrieved knowledge and maps selected topics to retrieval queries', () => {
    expect(isBroadCourseQuestion('Tell me about your courses')).toBe(true);
    expect(getAvailableCourseTopics([{ content: 'Our syllabus has 12 modules. Fees and placement support are available.' }])).toEqual([
      { id: 'syllabus', title: 'Syllabus' },
      { id: 'fees', title: 'Fees' },
      { id: 'placement', title: 'Placement support' },
      { id: 'counsellor', title: 'Talk to counsellor' }
    ]);
    expect(getCourseTopicQuery('course_topic:fees')).toBe('What are the course fees?');
    expect(getAvailableCourseTopics([])).toEqual([]);
  });
});
