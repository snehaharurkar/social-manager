const db = require('../server/db');
const query = vi.spyOn(db, 'query');
const queryOne = vi.spyOn(db, 'queryOne');
const execute = vi.spyOn(db, 'execute');
const getSetting = vi.spyOn(db, 'getSetting');
const logActivity = vi.spyOn(db, 'logActivity');
const logAutomationExecution = vi.spyOn(db, 'logAutomationExecution');
const createNotification = vi.spyOn(db, 'createNotification');
const decryptChannelRow = vi.spyOn(db, 'decryptChannelRow');
const ai = require('../server/services/ai');
const generateAiCompletion = vi.spyOn(ai, 'generateAiCompletion');
const getAvailableAiProviders = vi.spyOn(ai, 'getAvailableAiProviders');
const generateTelegramChatReply = vi.spyOn(ai, 'generateTelegramChatReply');
const { mswServer, http, HttpResponse } = require('./helpers/mswServer');
const knowledge = require('../server/services/knowledge/messagingKnowledge');
const retrieveMessagingKnowledge = vi.spyOn(knowledge, 'retrieveMessagingKnowledge');
const getCourseTopicQuery = knowledge.getCourseTopicQuery;
const getAvailableCourses = knowledge.getAvailableCourses;
const whatsappAccounts = require('../server/services/whatsappAccounts');
const resolveWhatsAppAccount = vi.spyOn(whatsappAccounts, 'resolveWhatsAppAccount');
const whatsappAi = require('../server/services/whatsappAi');
const generateWhatsAppAiReplyImpl = whatsappAi.generateWhatsAppAiReply;
const generateWhatsAppAiReply = vi.spyOn(whatsappAi, 'generateWhatsAppAiReply');
const isHumanEscalationRequested = vi.spyOn(whatsappAi, 'isHumanEscalationRequested');
const isWithinBusinessHours = vi.spyOn(whatsappAi, 'isWithinBusinessHours');
const qualifyLeadFromConversation = vi.spyOn(whatsappAi, 'qualifyLeadFromConversation');
const loggerModule = require('../server/services/logger');
const loggerInfo = vi.spyOn(loggerModule.logger, 'info');
const loggerWarn = vi.spyOn(loggerModule.logger, 'warn');
const loggerError = vi.spyOn(loggerModule.logger, 'error');
const whatsappAutomation = require('../server/services/whatsappAutomationEngine');
const triggerWhatsAppWorkflowEvent = vi.spyOn(whatsappAutomation, 'triggerWhatsAppWorkflowEvent');
const triggerApplicationEvent = vi.spyOn(whatsappAutomation, 'triggerApplicationEvent');
const emailAutomation = require('../server/services/emailAutomationEngine');
const triggerEmailEvent = vi.spyOn(emailAutomation, 'triggerEmailEvent');

const telegram = require('../server/services/telegram');
const whatsapp = require('../server/services/whatsapp');

const WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';
const sentTelegramMessageIds = new Set();
const seenWhatsAppEventKeys = new Set();
let botRow;
let leadRow;
let contactRow;
let account;

function createTelegramUpdate({ id = 100, type = 'private', isBot = false, userId = 70001, text = 'Hello' } = {}) {
  return {
    update_id: id,
    message: {
      message_id: id + 10,
      chat: { id: type === 'private' ? 10001 : -10001, type, title: 'Support group' },
      from: { id: userId, is_bot: isBot, first_name: 'Customer' },
      text
    }
  };
}

describe('Telegram inbound AI replies', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    generateTelegramChatReply.mockReset();
    retrieveMessagingKnowledge.mockReset();
    generateAiCompletion.mockReset();
    sentTelegramMessageIds.clear();
    seenWhatsAppEventKeys.clear();
    query.mockResolvedValue([]);
    queryOne.mockResolvedValue(null);
    execute.mockResolvedValue({ rowCount: 1 });
    getSetting.mockResolvedValue('');
    logActivity.mockResolvedValue(undefined);
    logAutomationExecution.mockResolvedValue(undefined);
    createNotification.mockResolvedValue(null);
    isHumanEscalationRequested.mockReturnValue(false);
    isWithinBusinessHours.mockReturnValue(true);
    qualifyLeadFromConversation.mockResolvedValue(null);
    triggerWhatsAppWorkflowEvent.mockResolvedValue(undefined);
    triggerApplicationEvent.mockResolvedValue(undefined);
    triggerEmailEvent.mockResolvedValue(undefined);
    loggerModule.logger.info.mockImplementation(() => {});
    loggerModule.logger.warn.mockImplementation(() => {});
    loggerModule.logger.error.mockImplementation(() => {});
    botRow = {
      id: 'tg-bot-1',
      workspace_id: WORKSPACE_ID,
      access_token: 'telegram-mock-token',
      display_name: 'Support Bot',
      username: 'support_bot',
      metadata: '{"aiConfig":{"autoReplyEnabled":true}}'
    };
    leadRow = { id: 41, bot_paused: 0, status: 'new' };
    contactRow = null;
    query.mockResolvedValue([]);
    queryOne.mockImplementation(async (sql) => {
      if (sql.includes('FROM channels')) return botRow;
      if (sql.includes('FROM telegram_leads')) return leadRow;
      if (sql.includes('FROM whatsapp_contacts')) return contactRow;
      if (sql.includes('FROM knowledge_account_scopes')) return null;
      return null;
    });
    execute.mockImplementation(async (sql, params = []) => {
      if (sql.includes('INSERT INTO telegram_messages')) {
        const id = String(params[0]);
        if (sentTelegramMessageIds.has(id)) return { rowCount: 0 };
        sentTelegramMessageIds.add(id);
      }
      if (sql.includes('INSERT INTO whatsapp_webhook_events')) {
        const eventKey = String(params[0]);
        if (seenWhatsAppEventKeys.has(eventKey)) return { rowCount: 0 };
        seenWhatsAppEventKeys.add(eventKey);
      }
      return { rowCount: 1 };
    });
    getSetting.mockImplementation(async (key) => {
      if (key === 'TELEGRAM_BOT_TOKEN') return 'telegram-mock-token';
      if (key === 'TELEGRAM_AUTO_REPLY_ENABLED') return '1';
      if (key === 'TELEGRAM_BOT_FALLBACK') return 'I will connect you with our team.';
      return '';
    });
    decryptChannelRow.mockImplementation((row) => row);
    generateTelegramChatReply.mockResolvedValue({
      reply: 'Hello! How can I help?',
      provider: 'mock',
      model: 'mock-model'
    });
    retrieveMessagingKnowledge.mockResolvedValue({ chunks: [] });
    generateAiCompletion.mockResolvedValue({
      reply: 'The verified course fee is documented.',
      provider: 'mock',
      model: 'mock-model'
    });
    getAvailableAiProviders.mockResolvedValue({ anyConfigured: true, geminiConfigured: false, openAiConfigured: true });
  });

  it.each(['private', 'group', 'supergroup'])('answers supported %s messages with AI', async (chatType) => {
    retrieveMessagingKnowledge.mockResolvedValueOnce({
      chunks: [{ id: 'chunk-1', sourceId: 'src-1', content: 'Generative AI course lasts 2 months.' }]
    });
    const update = createTelegramUpdate({ id: 100 + chatType.length, type: chatType, text: 'What is the Generative AI duration?' });
    const result = await telegram.processTelegramUpdate(update, 'tg-bot-1', 'telegram-mock-token', 'support_bot', WORKSPACE_ID);

    expect(result).toEqual({ status: 'processed' });
    expect(generateTelegramChatReply).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls.some(([sql]) => sql.includes('INSERT INTO telegram_messages'))).toBe(true);
  });

  it('ignores the bot own messages and channel broadcasts', async () => {
    await telegram.processTelegramUpdate(createTelegramUpdate({ id: 110, isBot: true }), 'tg-bot-1', 'token', 'support_bot', WORKSPACE_ID);
    await telegram.processTelegramUpdate({
      update_id: 111,
      channel_post: { chat: { id: -1001, type: 'channel' }, message_id: 4, text: 'broadcast' }
    }, 'tg-bot-1', 'token', 'support_bot', WORKSPACE_ID);

    expect(generateTelegramChatReply).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('does not reply when auto-reply is disabled', async () => {
    botRow.metadata = '{"aiConfig":{"autoReplyEnabled":"false"}}';

    await telegram.processTelegramUpdate(createTelegramUpdate({ id: 120 }), 'tg-bot-1', 'token', 'support_bot', WORKSPACE_ID);

    expect(generateTelegramChatReply).not.toHaveBeenCalled();
    expect(loggerModule.logger.info).toHaveBeenCalledWith('telegram_inbound_ignored', expect.objectContaining({
      reason: 'auto_reply_disabled'
    }));
  });

  it('deduplicates Telegram update IDs before generating a second response', async () => {
    retrieveMessagingKnowledge.mockResolvedValue({
      chunks: [{ id: 'chunk-1', sourceId: 'src-1', content: 'Generative AI course lasts 2 months.' }]
    });
    const update = createTelegramUpdate({ id: 130, text: 'What is the Generative AI duration?' });

    await telegram.processTelegramUpdate(update, 'tg-bot-1', 'token', 'support_bot', WORKSPACE_ID);
    await telegram.processTelegramUpdate(update, 'tg-bot-1', 'token', 'support_bot', WORKSPACE_ID);

    expect(generateTelegramChatReply).toHaveBeenCalledTimes(1);
  });

  it('keeps group message history scoped to each Telegram user in the same chat', async () => {
    const first = createTelegramUpdate({ id: 131, type: 'group', userId: 70101, text: 'First question' });
    const second = createTelegramUpdate({ id: 132, type: 'group', userId: 70102, text: 'Second question' });

    await telegram.processTelegramUpdate(first, 'tg-bot-1', 'telegram-mock-token', 'support_bot', WORKSPACE_ID);
    await telegram.processTelegramUpdate(second, 'tg-bot-1', 'telegram-mock-token', 'support_bot', WORKSPACE_ID);

    const historyQueries = query.mock.calls
      .filter(([sql]) => sql.includes('FROM telegram_messages') && sql.includes('telegram_user_id IS NOT DISTINCT FROM $4'))
      .map(([, params]) => params[3]);
    expect(historyQueries).toEqual(['70101', '70102']);

    const leadLookups = queryOne.mock.calls
      .filter(([sql]) => sql.includes('FROM telegram_leads') && sql.includes('telegram_user_id IS NOT DISTINCT FROM $4'))
      .map(([, params]) => params[3]);
    expect(leadLookups).toEqual(['70101', '70102']);

    const inboundInserts = execute.mock.calls
      .filter(([sql]) => sql.includes("VALUES ($1,$2,$3,$4,$5,'inbound'"))
      .map(([, params]) => params[4]);
    expect(inboundInserts).toEqual(['70101', '70102']);
  });

  it('grounds course answers and safely falls back when retrieved course knowledge is absent', async () => {
    retrieveMessagingKnowledge.mockResolvedValueOnce({
      chunks: [{ content: 'Available courses include a syllabus and published fee details.' }]
    });
    const menu = await telegram.answerTelegramWithAi('Tell me about your courses', 'Customer', null, 'tg-bot-1', WORKSPACE_ID);
    expect(menu.replyMarkup.inline_keyboard.map((row) => row[0].callback_data)).toEqual([
      'course_topic:courses',
      'course_topic:syllabus',
      'course_topic:fees',
      'course_topic:counsellor'
    ]);

    retrieveMessagingKnowledge.mockResolvedValueOnce({ chunks: [] });
    const fallback = await telegram.answerTelegramWithAi('What are the course fees?', 'Customer', null, 'tg-bot-1', WORKSPACE_ID);
    expect(fallback.usedFallback).toBe(true);
    expect(fallback.fallbackReason).toBe('question_without_retrieved_knowledge');
    expect(fallback.answer).not.toMatch(/knowledge hub/i);
    expect(fallback.answer).toContain('I will connect you with our team.');
    expect(generateTelegramChatReply).toHaveBeenCalledTimes(0);
  });

  it('includes retrieved Knowledge Hub content in the Telegram AI prompt', async () => {
    retrieveMessagingKnowledge.mockResolvedValueOnce({
      chunks: [{
        id: 'chunk-fee-1',
        sourceId: 'source-course-guide',
        content: 'The published course fee is 1200 credits.',
        citation: { sourceId: 'source-course-guide', sourceName: 'Course guide', chunkId: 'chunk-fee-1' }
      }]
    });
    generateTelegramChatReply.mockResolvedValueOnce({
      reply: 'The course guide lists the published fee as 1200 credits.',
      provider: 'mock',
      model: 'mock-model'
    });

    const answer = await telegram.answerTelegramWithAi('What is the course fee?', 'Customer', null, 'tg-bot-1', WORKSPACE_ID);

    expect(generateTelegramChatReply).toHaveBeenCalledWith(expect.objectContaining({
      systemPrompt: expect.stringContaining('The published course fee is 1200 credits.')
    }));
    expect(generateTelegramChatReply.mock.calls[0][0].systemPrompt).toContain(
      "Reply in simple, clear, professional English in the user's language unless they ask for another language."
    );
    expect(answer.usedFallback).toBe(false);
    expect(answer.answer).toContain('1200 credits');
    expect(loggerModule.logger.info).toHaveBeenCalledWith(
      'telegram_knowledge_retrieval_completed',
      expect.objectContaining({
        resultCount: 1,
        sourceIds: ['source-course-guide'],
        chunkIds: ['chunk-fee-1']
      })
    );
    expect(loggerModule.logger.info).toHaveBeenCalledWith(
      'telegram_ai_generation_completed',
      expect.objectContaining({ retrievedChunkCount: 1 })
    );
  });

  it('uses the safe handoff when an unrelated question has no retrieved knowledge', async () => {
    retrieveMessagingKnowledge.mockResolvedValueOnce({ chunks: [] });

    const answer = await telegram.answerTelegramWithAi(
      'What is the current balance of my private bank account?',
      'Customer',
      null,
      'tg-bot-1',
      WORKSPACE_ID
    );

    expect(answer).toMatchObject({
      usedFallback: true,
      fallbackReason: 'question_without_retrieved_knowledge',
      answer: expect.stringContaining('I will connect you with our team.')
    });
    expect(generateTelegramChatReply).not.toHaveBeenCalled();
  });

  it('records a safe fallback reason when AI generation fails despite retrieved knowledge', async () => {
    retrieveMessagingKnowledge.mockResolvedValueOnce({
      chunks: [{ id: 'chunk-course', sourceId: 'source-course', content: 'Course duration is 12 weeks.' }]
    });
    generateTelegramChatReply.mockRejectedValueOnce(new Error('provider failed'));

    const answer = await telegram.answerTelegramWithAi(
      'What is the course duration?',
      'Customer',
      null,
      'tg-bot-1',
      WORKSPACE_ID
    );

    expect(answer).toMatchObject({
      usedFallback: true,
      fallbackReason: 'ai_generation_failed',
      answer: 'I will connect you with our team.'
    });
    expect(loggerModule.logger.info).toHaveBeenCalledWith(
      'telegram_ai_fallback',
      expect.objectContaining({ reason: 'ai_generation_failed', retrievedChunkCount: 1 })
    );
    expect(loggerModule.logger.error).toHaveBeenCalledWith(
      'telegram_ai_reply_failed',
      expect.not.objectContaining({ error: expect.anything() })
    );
  });

  it('distinguishes an unconfigured AI provider from an empty model reply', async () => {
    retrieveMessagingKnowledge.mockResolvedValueOnce({
      chunks: [{ id: 'chunk-prompt', sourceId: 'source-prompt', content: 'Prompt engineering designs effective AI instructions.' }]
    });
    generateTelegramChatReply.mockResolvedValueOnce({
      status: 'error',
      reply: '',
      errors: ['No AI providers are configured for this workspace.'],
      provider: 'none',
      model: 'none',
      metadata: { attempts: 0 }
    });

    const answer = await telegram.answerTelegramWithAi(
      'What is prompt engineering?',
      'Customer',
      null,
      'tg-bot-1',
      WORKSPACE_ID
    );

    expect(answer).toMatchObject({
      usedFallback: true,
      fallbackReason: 'no_ai_provider_configured',
      answer: 'I will connect you with our team.',
      modelUsed: null
    });
    expect(loggerModule.logger.info).toHaveBeenCalledWith(
      'telegram_ai_fallback',
      expect.objectContaining({
        reason: 'no_ai_provider_configured',
        aiStatus: 'error',
        retrievedChunkCount: 1
      })
    );
  });

  it('logs a safe provider-auth fallback reason without logging provider error text', async () => {
    retrieveMessagingKnowledge.mockResolvedValueOnce({
      chunks: [{ id: 'chunk-prompt', sourceId: 'source-prompt', content: 'Prompt engineering designs effective AI instructions.' }]
    });
    generateTelegramChatReply.mockResolvedValueOnce({
      status: 'error',
      errorCode: 'AUTH_ERROR',
      reply: '',
      errors: ['Provider rejected the configured credentials.'],
      provider: 'openai',
      model: 'none',
      metadata: { attempts: 2 }
    });

    const answer = await telegram.answerTelegramWithAi(
      'What is prompt engineering?',
      'Customer',
      null,
      'tg-bot-1',
      WORKSPACE_ID
    );

    expect(answer.fallbackReason).toBe('ai_provider_auth_error');
    expect(loggerModule.logger.info).toHaveBeenCalledWith(
      'telegram_ai_fallback',
      expect.objectContaining({
        reason: 'ai_provider_auth_error',
        aiErrorCode: 'AUTH_ERROR',
        provider: 'openai',
        errorCount: 1
      })
    );
    const fallbackLog = loggerModule.logger.info.mock.calls.find(([event]) => event === 'telegram_ai_fallback');
    expect(fallbackLog[1]).not.toHaveProperty('error');
  });

  it('offers payment follow-ups only when Knowledge Hub contains payment information', async () => {
    retrieveMessagingKnowledge.mockResolvedValueOnce({
      chunks: [{ content: 'Payment may be made by bank transfer or monthly installments.' }]
    });

    const answer = await telegram.answerTelegramWithAi('What payment options are available?', 'Customer', null, 'tg-bot-1', WORKSPACE_ID);

    expect(answer.replyMarkup.inline_keyboard.flat()).toContainEqual(
      expect.objectContaining({ callback_data: 'course_topic:payment' })
    );
    expect(getCourseTopicQuery('course_topic:payment')).toMatch(/payment/i);
  });

  it('offers only course names found in Knowledge Hub content and maps course callbacks to grounded follow-ups', async () => {
    const chunks = [{
      content: 'Available courses:\n- Python Essentials\n- Data Analytics\n\nThe syllabus covers programming and reporting.',
      citation: { sourceName: 'Course catalog' }
    }];
    expect(getAvailableCourses(chunks)).toEqual(['Python Essentials', 'Data Analytics']);

    retrieveMessagingKnowledge.mockResolvedValueOnce({ chunks });
    const menu = await telegram.answerTelegramWithAi('What courses do you offer?', 'Customer', null, 'tg-bot-1', WORKSPACE_ID);
    const courseButton = menu.replyMarkup.inline_keyboard.flat().find((button) => button.text === 'Python Essentials');

    expect(menu.answer).toContain('Python Essentials');
    expect(menu.answer).toContain('Data Analytics');
    expect(courseButton.callback_data).toMatch(/^course_name:/);
    expect(getCourseTopicQuery(courseButton.callback_data)).toContain('Python Essentials');
  });

  it('shows inline 2-column 8-button main menu on /start with zero ReplyKeyboardMarkup', async () => {
    const sentRequests = [];
    mswServer.use(http.post('https://api.telegram.org/bottelegram-mock-token/sendMessage', async ({ request }) => {
      sentRequests.push(await request.json());
      return HttpResponse.json({ ok: true, result: { message_id: 501 } });
    }));

    await telegram.processTelegramUpdate(
      createTelegramUpdate({ id: 140, text: '/start' }),
      'tg-bot-1',
      'telegram-mock-token',
      'support_bot',
      WORKSPACE_ID
    );

    expect(sentRequests).toHaveLength(1);
    expect(sentRequests[0].text).toBe(
      "Welcome to VirajeTech! 👋\n\nI'm the VirajeTech course assistant. I can help you explore our programs, understand course details, and connect with our admissions team.\n\nHow can I help you today?"
    );
    expect(sentRequests[0].reply_markup.keyboard).toBeUndefined();
    expect(sentRequests[0].reply_markup.is_persistent).toBeUndefined();
    expect(sentRequests[0].reply_markup.resize_keyboard).toBeUndefined();
    expect(sentRequests[0].reply_markup.one_time_keyboard).toBeUndefined();
    expect(sentRequests[0].reply_markup.inline_keyboard.map((row) => row.map((b) => b.text))).toEqual([
      ['📚 Course Details', '💰 Fees'],
      ['💻 Online Classes', '🕒 Class Timings'],
      ['🏢 About Company', '👤 Talk to Human'],
      ['🌐 Explore All Courses', '🏠 Main Menu']
    ]);
  });

  it('acknowledges callback queries and routes menu selections through Knowledge Hub using inline navigation only', async () => {
    const requests = [];
    mswServer.use(
      http.post('https://api.telegram.org/bottelegram-mock-token/answerCallbackQuery', async ({ request }) => {
        requests.push({ path: new URL(request.url).pathname, body: await request.json() });
        return HttpResponse.json({ ok: true, result: true });
      }),
      http.post('https://api.telegram.org/bottelegram-mock-token/sendMessage', async ({ request }) => {
        requests.push({ path: new URL(request.url).pathname, body: await request.json() });
        return HttpResponse.json({ ok: true, result: { message_id: 502 } });
      })
    );
    retrieveMessagingKnowledge.mockResolvedValueOnce({
      chunks: [{ content: 'The course fee is documented in the Course Guide.' }]
    });
    generateTelegramChatReply.mockResolvedValueOnce({
      reply: 'The fee is available in the course guide.',
      provider: 'mock',
      model: 'mock-model'
    });
    const update = {
      update_id: 141,
      callback_query: {
        id: 'callback-141',
        data: 'course_topic:fees',
        from: { id: 70001, first_name: 'Customer' },
        message: { message_id: 151, chat: { id: 10001, type: 'private' } }
      }
    };

    await telegram.processTelegramUpdate(update, 'tg-bot-1', 'telegram-mock-token', 'support_bot', WORKSPACE_ID);

    expect(requests[0]).toMatchObject({
      path: '/bottelegram-mock-token/answerCallbackQuery',
      body: { callback_query_id: 'callback-141' }
    });
    expect(retrieveMessagingKnowledge).toHaveBeenCalledWith(expect.objectContaining({
      query: expect.stringMatching(/fee/i),
      integration: 'telegram',
      workspaceId: WORKSPACE_ID,
      channelId: 'tg-bot-1'
    }));
    const sent = requests.find((request) => request.path.endsWith('/sendMessage'));
    expect(sent.body.reply_markup.keyboard).toBeUndefined();
    expect(sent.body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data)).toEqual([
      'cmd_menu',
      'cmd_human'
    ]);
  });

  it('deduplicates callback updates so one button press creates only one AI reply', async () => {
    const sentRequests = [];
    mswServer.use(http.post('https://api.telegram.org/bottelegram-mock-token/sendMessage', async ({ request }) => {
      sentRequests.push(await request.json());
      return HttpResponse.json({ ok: true, result: { message_id: 503 } });
    }));
    retrieveMessagingKnowledge.mockResolvedValue({ chunks: [{ content: 'The published course fee is listed in the Course Guide.' }] });
    const update = {
      update_id: 142,
      callback_query: {
        id: 'callback-142',
        data: 'course_topic:fees',
        from: { id: 70001, first_name: 'Customer' },
        message: { message_id: 152, chat: { id: 10001, type: 'private' } }
      }
    };

    await telegram.processTelegramUpdate(update, 'tg-bot-1', 'telegram-mock-token', 'support_bot', WORKSPACE_ID);
    await telegram.processTelegramUpdate(update, 'tg-bot-1', 'telegram-mock-token', 'support_bot', WORKSPACE_ID);

    expect(generateTelegramChatReply).toHaveBeenCalledTimes(1);
    expect(sentRequests).toHaveLength(1);
  });

  it('offers human assistance without locking the bot when Knowledge Hub lacks an answer', async () => {
    retrieveMessagingKnowledge.mockResolvedValueOnce({ chunks: [] });
    const sentRequests = [];
    mswServer.use(http.post('https://api.telegram.org/bottelegram-mock-token/sendMessage', async ({ request }) => {
      sentRequests.push(await request.json());
      return HttpResponse.json({ ok: true, result: { message_id: 504 } });
    }));

    const result = await telegram.handleIncomingTelegramMessage({
      chatId: '10001',
      botChannelId: 'tg-bot-1',
      firstName: 'Customer',
      text: 'What are the course fees?',
      messageId: 'missing-course-fees',
      source: 'bot_direct',
      workspaceId: WORKSPACE_ID
    });

    expect(result.type).toBe('human_handoff');
    expect(result.usedFallback).toBe(true);
    expect(result.reply).not.toMatch(/knowledge hub/i);
    expect(result.reply).toContain('I will connect you with our team.');
    expect(execute.mock.calls.some(([sql]) => sql.includes('bot_paused = 1'))).toBe(false);
    expect(sentRequests[0].reply_markup.keyboard).toBeUndefined();
    expect(sentRequests[0].reply_markup.inline_keyboard.flat().map((b) => b.callback_data)).toEqual([
      'cmd_menu',
      'cmd_human'
    ]);
  });

  it('displays welcome menu automatically for greetings without repeating welcome banner for returning users', async () => {
    const sentRequests = [];
    mswServer.use(http.post('https://api.telegram.org/bottelegram-mock-token/sendMessage', async ({ request }) => {
      sentRequests.push(await request.json());
      return HttpResponse.json({ ok: true, result: { message_id: 510 + sentRequests.length } });
    }));

    await telegram.processTelegramUpdate(
      createTelegramUpdate({ id: 201, text: 'Hello!' }),
      'tg-bot-1',
      'telegram-mock-token',
      'support_bot',
      WORKSPACE_ID
    );
    expect(sentRequests).toHaveLength(1);
    expect(sentRequests[0].text).toContain('Welcome to VirajeTech!');
    expect(sentRequests[0].reply_markup.keyboard).toBeUndefined();
    expect(sentRequests[0].reply_markup.inline_keyboard.flat().map((b) => b.text)).toEqual([
      '📚 Course Details',
      '💰 Fees',
      '💻 Online Classes',
      '🕒 Class Timings',
      '🏢 About Company',
      '👤 Talk to Human',
      '🌐 Explore All Courses',
      '🏠 Main Menu'
    ]);

    // Simulate returning user (prior outbound message exists)
    queryOne.mockImplementation(async (sql) => {
      if (sql.includes('FROM channels')) return botRow;
      if (sql.includes('FROM telegram_leads')) return leadRow;
      if (sql.includes('FROM telegram_messages') && sql.includes("direction = 'outbound'")) return { id: 'tg_out_1' };
      return null;
    });
    retrieveMessagingKnowledge.mockResolvedValueOnce({
      chunks: [{ id: 'c-1', sourceId: 's-1', content: 'Generative AI course is 2 months.' }]
    });
    generateTelegramChatReply.mockResolvedValueOnce({
      reply: 'The Generative AI course is 2 months long.',
      provider: 'mock',
      model: 'mock-model'
    });

    await telegram.processTelegramUpdate(
      createTelegramUpdate({ id: 202, text: 'How long is Generative AI?' }),
      'tg-bot-1',
      'telegram-mock-token',
      'support_bot',
      WORKSPACE_ID
    );
    expect(sentRequests).toHaveLength(2);
    expect(sentRequests[1].text).toBe('The Generative AI course is 2 months long.');
    expect(sentRequests[1].text).not.toContain('Welcome');
    expect(sentRequests[1].reply_markup.keyboard).toBeUndefined();
    expect(sentRequests[1].reply_markup.inline_keyboard.flat().map((b) => b.text)).toContain('🏠 Main Menu');
  });

  it.each([
    ['menu:course_details', /course|syllabus|curriculum/i],
    ['menu:fees_payment', /fee|payment|installment/i],
    ['menu:online_classes', /online|live|instructor/i],
    ['menu:class_timings', /timing|schedule|batch|hours/i],
    ['menu:about_company', /company|contact|services/i],
    ['menu:help_support', /support|admissions|help/i]
  ])('handles menu callback %s via Knowledge Hub and keeps persistent ReplyKeyboard visible', async (callbackData, queryPattern) => {
    const requests = [];
    mswServer.use(
      http.post('https://api.telegram.org/bottelegram-mock-token/answerCallbackQuery', async ({ request }) => {
        requests.push({ path: 'ack', body: await request.json() });
        return HttpResponse.json({ ok: true, result: true });
      }),
      http.post('https://api.telegram.org/bottelegram-mock-token/sendMessage', async ({ request }) => {
        requests.push({ path: 'send', body: await request.json() });
        return HttpResponse.json({ ok: true, result: { message_id: 601 } });
      })
    );
    retrieveMessagingKnowledge.mockResolvedValueOnce({
      chunks: [{ id: 'c-topic', sourceId: 's-topic', content: `Grounded content for ${callbackData}` }]
    });
    generateTelegramChatReply.mockResolvedValueOnce({
      reply: `Grounded answer for ${callbackData}`,
      provider: 'mock',
      model: 'mock-model'
    });

    const out = await telegram.processTelegramUpdate({
      update_id: 300 + callbackData.length,
      callback_query: {
        id: `cb-${callbackData}`,
        data: callbackData,
        from: { id: 70001, first_name: 'Customer' },
        message: { message_id: 199, chat: { id: 10001, type: 'private' } }
      }
    }, 'tg-bot-1', 'telegram-mock-token', 'support_bot', WORKSPACE_ID);

    expect(out.status).toBe('processed_callback');
    expect(requests.find((r) => r.path === 'ack')?.body).toEqual({ callback_query_id: `cb-${callbackData}` });
    expect(retrieveMessagingKnowledge).toHaveBeenCalledWith(expect.objectContaining({
      query: expect.stringMatching(queryPattern),
      integration: 'telegram',
      workspaceId: WORKSPACE_ID
    }));
    const sent = requests.find((r) => r.path === 'send')?.body;
    if (callbackData === 'menu:fees_payment') {
      expect(sent.text).toContain('For course fee details, please connect with our admissions team.');
    } else if (callbackData === 'menu:class_timings') {
      expect(sent.text).toContain('For the latest batch schedules and class timings, please contact our admissions team.');
    } else {
      expect(sent.text).toContain(`Grounded answer for ${callbackData}`);
    }
    expect(sent.reply_markup.keyboard).toBeUndefined();
    expect(sent.reply_markup.inline_keyboard.flat().map((b) => b.callback_data)).toContain('cmd_human');
  });

  it('handles reply keyboard button text, Help/Main Menu, broad course queries, paused recovery, and channel_post ignore', async () => {
    const sentRequests = [];
    mswServer.use(
      http.post('https://api.telegram.org/bottelegram-mock-token/answerCallbackQuery', () =>
        HttpResponse.json({ ok: true, result: true })
      ),
      http.post('https://api.telegram.org/bottelegram-mock-token/sendMessage', async ({ request }) => {
        sentRequests.push(await request.json());
        return HttpResponse.json({ ok: true, result: { message_id: 701 + sentRequests.length } });
      })
    );

    // Even if user was previously paused after escalation, tapping Class Timings works & unpauses
    leadRow = { id: 41, bot_paused: 1, status: 'escalated' };
    retrieveMessagingKnowledge.mockResolvedValueOnce({
      chunks: [{ id: 'c-timings', sourceId: 's-1', content: '20 hours a week live online classes.' }]
    });

    await telegram.processTelegramUpdate(
      createTelegramUpdate({ id: 401, text: 'Class Timings' }),
      'tg-bot-1',
      'telegram-mock-token',
      'support_bot',
      WORKSPACE_ID
    );
    expect(retrieveMessagingKnowledge).toHaveBeenCalledWith(expect.objectContaining({
      query: expect.stringMatching(/timing|schedule|batch/i)
    }));
    expect(sentRequests[0].text).toContain('For the latest batch schedules and class timings, please contact our admissions team.');
    expect(sentRequests[0].reply_markup.keyboard).toBeUndefined();
    expect(sentRequests[0].reply_markup.inline_keyboard.flat().map((b) => b.callback_data)).toContain('cmd_menu');
    expect(execute.mock.calls.some(([sql]) => sql.includes('bot_paused = 0'))).toBe(true);

    // Broad question "What courses do you offer?" uses AI + Knowledge Hub directly (not bypassed)
    leadRow = { id: 41, bot_paused: 0, status: 'contacted' };
    retrieveMessagingKnowledge.mockResolvedValueOnce({
      chunks: [{ id: 'c-courses', sourceId: 's-1', content: 'We offer Generative AI and Python Essentials.' }]
    });
    generateTelegramChatReply.mockResolvedValueOnce({
      reply: 'We offer Generative AI and Python Essentials.',
      provider: 'mock',
      model: 'mock-model'
    });
    await telegram.processTelegramUpdate(
      createTelegramUpdate({ id: 402, text: 'What courses do you offer?' }),
      'tg-bot-1',
      'telegram-mock-token',
      'support_bot',
      WORKSPACE_ID
    );
    expect(sentRequests[1].text).toContain('Generative AI and Python Essentials');

    // Help and Main Menu buttons
    await telegram.processTelegramUpdate(
      createTelegramUpdate({ id: 403, text: 'Help' }),
      'tg-bot-1',
      'telegram-mock-token',
      'support_bot',
      WORKSPACE_ID
    );
    expect(sentRequests[2].text).toContain('Course Details');
    expect(sentRequests[2].text).toContain('Talk to Human');
    expect(sentRequests[2].reply_markup.inline_keyboard.flat().map((b) => b.text)).toContain('🏠 Main Menu');

    await telegram.processTelegramUpdate(
      createTelegramUpdate({ id: 404, text: 'Main Menu' }),
      'tg-bot-1',
      'telegram-mock-token',
      'support_bot',
      WORKSPACE_ID
    );
    expect(sentRequests[3].text).toContain('Please select an option below to get started.');
    expect(sentRequests[3].reply_markup.keyboard).toBeUndefined();
    expect(sentRequests[3].reply_markup.inline_keyboard.flat().map((b) => b.text)).toHaveLength(8);

    // Channel posts are ignored (private bot menu is not applied to channel broadcasts)
    const chOut = await telegram.processTelegramUpdate(
      { update_id: 405, channel_post: { message_id: 99, chat: { id: -100999, type: 'channel' }, text: 'Channel update' } },
      'tg-bot-1',
      'telegram-mock-token',
      'support_bot',
      WORKSPACE_ID
    );
    expect(chOut.status).toBe('ignored_channel_broadcast');

    // Custom Message Builder inline callback label
    retrieveMessagingKnowledge.mockResolvedValueOnce({
      chunks: [{ id: 'c-genai', sourceId: 's-2', content: 'Generative AI syllabus covers transformers and LLMs.' }]
    });
    generateTelegramChatReply.mockResolvedValueOnce({
      reply: 'The Generative AI syllabus covers transformers and LLMs.',
      provider: 'mock',
      model: 'mock-model'
    });

    await telegram.processTelegramUpdate({
      update_id: 406,
      callback_query: {
        id: 'cb-custom-builder',
        data: 'custom_genai_btn',
        from: { id: 70001, first_name: 'Customer' },
        message: {
          message_id: 210,
          chat: { id: 10001, type: 'private' },
          reply_markup: {
            inline_keyboard: [[{ text: 'Generative AI Syllabus', callback_data: 'custom_genai_btn' }]]
          }
        }
      }
    }, 'tg-bot-1', 'telegram-mock-token', 'support_bot', WORKSPACE_ID);

    expect(retrieveMessagingKnowledge).toHaveBeenLastCalledWith(expect.objectContaining({
      query: 'Generative AI Syllabus'
    }));
    expect(sentRequests[4].text).toContain('Generative AI syllabus covers transformers and LLMs.');
  });

  it('unpauses paused users on greetings and evaluates ENABLE_HTTP_POLLER + startBotPolling update offset safely', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevVitest = process.env.VITEST;
    const prevPoller = process.env.ENABLE_HTTP_POLLER;
    const prevDisable = process.env.DISABLE_WORKER_POLLERS;
    try {
      expect(telegram.isHttpPollerEnabled()).toBe(false);
      delete process.env.NODE_ENV;
      delete process.env.VITEST;
      delete process.env.DISABLE_WORKER_POLLERS;
      process.env.ENABLE_HTTP_POLLER = 'true';
      expect(telegram.isHttpPollerEnabled()).toBe(true);
      process.env.ENABLE_HTTP_POLLER = 'false';
      expect(telegram.isHttpPollerEnabled()).toBe(false);
      process.env.ENABLE_HTTP_POLLER = 'true';
      process.env.DISABLE_WORKER_POLLERS = 'true';
      expect(telegram.isHttpPollerEnabled()).toBe(false);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevVitest !== undefined) process.env.VITEST = prevVitest;
      else delete process.env.VITEST;
      if (prevPoller !== undefined) process.env.ENABLE_HTTP_POLLER = prevPoller;
      else delete process.env.ENABLE_HTTP_POLLER;
      if (prevDisable !== undefined) process.env.DISABLE_WORKER_POLLERS = prevDisable;
      else delete process.env.DISABLE_WORKER_POLLERS;
    }

    botRow = { ...botRow, status: 'active' };
    leadRow = { id: 41, bot_paused: 1, status: 'escalated' };
    let polledOnce = false;
    const sentRequests = [];
    let resolvePollDone;
    const pollDone = new Promise((resolve) => { resolvePollDone = resolve; });
    mswServer.use(
      http.get('https://api.telegram.org/bottelegram-mock-token/getUpdates', () => {
        if (!polledOnce) {
          polledOnce = true;
          return HttpResponse.json({
            ok: true,
            result: [createTelegramUpdate({ id: 901, text: 'hi' })]
          });
        }
        telegram.stopBotPolling('tg-bot-1');
        resolvePollDone();
        return HttpResponse.json({ ok: true, result: [] });
      }),
      http.post('https://api.telegram.org/bottelegram-mock-token/sendMessage', async ({ request }) => {
        sentRequests.push(await request.json());
        return HttpResponse.json({ ok: true, result: { message_id: 990 } });
      })
    );
    telegram.startBotPolling({
      id: 'tg-bot-1',
      workspace_id: WORKSPACE_ID,
      platform_id: 'bot_901',
      username: '@support_bot',
      access_token: 'telegram-mock-token',
      metadata: { lastUpdateId: 900, botId: 'bot_901' }
    });

    await pollDone;
    telegram.stopBotPolling('tg-bot-1');

    expect(sentRequests.length).toBeGreaterThanOrEqual(1);
    expect(sentRequests[0].reply_markup.inline_keyboard.flat().map((b) => b.text)).toHaveLength(8);
    expect(sentRequests[0].reply_markup.keyboard).toBeUndefined();
    expect(execute.mock.calls.some(([sql]) => sql.includes('bot_paused = 0'))).toBe(true);
    expect(execute.mock.calls.some(([sql]) => sql.includes("jsonb_set") && sql.includes("lastUpdateId"))).toBe(true);
  });

  it('supports follow-up questions using prior conversation history', async () => {
    query.mockImplementation(async (sql) => {
      if (sql.includes('FROM telegram_messages')) {
        return [
          { direction: 'inbound', message_text: 'What is the duration?' },
          { direction: 'outbound', message_text: 'Prompt Engineering covers GPT prompting techniques.' },
          { direction: 'inbound', message_text: 'Tell me about Prompt Engineering' }
        ];
      }
      return [];
    });
    retrieveMessagingKnowledge
      .mockResolvedValueOnce({ chunks: [{ id: 'c-gen', sourceId: 's-1', content: 'Generative AI duration: 2 months.' }] })
      .mockResolvedValueOnce({ chunks: [{ id: 'c-pe', sourceId: 's-2', content: 'Prompt Engineering duration: 35 hours.' }] });
    generateTelegramChatReply.mockResolvedValueOnce({
      reply: 'The Prompt Engineering program duration is 35 hours.',
      provider: 'mock',
      model: 'mock-model'
    });

    const answer = await telegram.answerTelegramWithAi(
      'What is the duration?',
      'Customer',
      '10001',
      'tg-bot-1',
      WORKSPACE_ID
    );

    expect(retrieveMessagingKnowledge).toHaveBeenCalledTimes(2);
    expect(retrieveMessagingKnowledge.mock.calls[1][0].query).toContain('prompt');
    expect(generateTelegramChatReply).toHaveBeenCalledWith(expect.objectContaining({
      history: expect.arrayContaining([
        expect.objectContaining({ role: 'user', content: 'Tell me about Prompt Engineering' })
      ]),
      systemPrompt: expect.stringContaining('Prompt Engineering duration: 35 hours.')
    }));
    expect(answer.answer).toContain('35 hours');
  });

  it('creates a handoff notification when a user selects Talk to a Human', async () => {
    const result = await telegram.handleIncomingTelegramMessage({
      chatId: '10001',
      botChannelId: 'tg-bot-1',
      firstName: 'Customer',
      text: '/human',
      messageId: 'human-request',
      source: 'simulator',
      workspaceId: WORKSPACE_ID
    });

    expect(result.type).toBe('escalated');
    expect(createNotification).toHaveBeenCalledWith(
      expect.stringContaining('Telegram Human Handoff'),
      expect.stringContaining('requested a human'),
      'telegram',
      'warning',
      'telegram',
      '10001',
      null,
      WORKSPACE_ID
    );
  });

  it('rejects a bot resolved outside the update workspace', async () => {
    const otherWorkspace = '00000000-0000-4000-8000-000000000002';
    queryOne.mockImplementation(async (sql) => {
      if (sql.includes('FROM channels')) return null;
      return null;
    });

    const result = await telegram.handleIncomingTelegramMessage({
      chatId: '10001',
      botChannelId: 'tg-bot-1',
      text: 'Hello',
      messageId: 'wrong-workspace',
      workspaceId: otherWorkspace
    });

    expect(result).toEqual({ status: 'bot_not_found' });
    expect(generateTelegramChatReply).not.toHaveBeenCalled();
  });

  it('never sends a secondary callback error message if post-delivery logging throws after reply succeeded', async () => {
    const sentRequests = [];
    mswServer.use(
      http.post('https://api.telegram.org/bottelegram-mock-token/answerCallbackQuery', () =>
        HttpResponse.json({ ok: true, result: true })
      ),
      http.post('https://api.telegram.org/bottelegram-mock-token/sendMessage', async ({ request: req }) => {
        sentRequests.push(await req.json());
        return HttpResponse.json({ ok: true, result: { message_id: 991 } });
      })
    );
    retrieveMessagingKnowledge.mockResolvedValueOnce({
      chunks: [{ content: 'Our training programs run live online.' }]
    });
    generateTelegramChatReply.mockResolvedValueOnce({
      reply: 'VirajeTech runs live online programs.',
      provider: 'mock',
      model: 'mock-model'
    });
    logAutomationExecution.mockRejectedValueOnce(new Error('Transient logging failure'));

    const res = await telegram.processTelegramUpdate({
      update_id: 890,
      callback_query: {
        id: 'cb-post-err',
        data: 'menu:online_classes',
        from: { id: 70001, first_name: 'Customer' },
        message: { message_id: 211, chat: { id: 10001, type: 'private' } }
      }
    }, 'tg-bot-1', 'telegram-mock-token', 'support_bot', WORKSPACE_ID);

    expect(res.status).toBe('processed_callback');
    expect(sentRequests).toHaveLength(1);
    expect(sentRequests[0].text).not.toContain('Sorry, I had trouble handling that button right now');
  });
});

describe('WhatsApp inbound AI replies', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seenWhatsAppEventKeys.clear();
    query.mockResolvedValue([]);
    logActivity.mockResolvedValue(undefined);
    logAutomationExecution.mockResolvedValue(undefined);
    createNotification.mockResolvedValue(null);
    isHumanEscalationRequested.mockReturnValue(false);
    isWithinBusinessHours.mockReturnValue(true);
    qualifyLeadFromConversation.mockResolvedValue(null);
    triggerWhatsAppWorkflowEvent.mockResolvedValue(undefined);
    triggerApplicationEvent.mockResolvedValue(undefined);
    triggerEmailEvent.mockResolvedValue(undefined);
    loggerModule.logger.info.mockImplementation(() => {});
    loggerModule.logger.warn.mockImplementation(() => {});
    loggerModule.logger.error.mockImplementation(() => {});
    account = {
      id: 'wa-account-1',
      workspace_id: WORKSPACE_ID,
      account_name: 'Support WhatsApp',
      business_name: 'Support',
      connection_type: 'cloud_api',
      phone_number_id: 'phone-id-1',
      accessToken: 'mock-access-token',
      aiConfig: { enabled: true, autoReplyEnabled: true, handoffEnabled: false, qualifyLeads: false },
      welcomeConfig: { enabled: false },
      messagingSettings: {}
    };
    contactRow = {
      id: 52,
      workspace_id: WORKSPACE_ID,
      account_id: account.id,
      phone_number: '15550123456',
      name: 'Customer',
      status: 'new',
      opt_in_status: 'opted_in',
      ai_paused: 0,
      tags: ''
    };
    resolveWhatsAppAccount.mockImplementation(async (accountId, _phoneNumberId, workspaceId) => {
      if (workspaceId !== WORKSPACE_ID || (accountId && accountId !== account.id)) return null;
      return account;
    });
    query.mockResolvedValue([]);
    queryOne.mockImplementation(async (sql) => {
      if (sql.includes('FROM whatsapp_contacts')) return contactRow;
      return null;
    });
    execute.mockImplementation(async (sql, params = []) => {
      if (sql.includes('INSERT INTO whatsapp_webhook_events')) {
        const eventKey = String(params[0]);
        if (seenWhatsAppEventKeys.has(eventKey)) return { rowCount: 0 };
        seenWhatsAppEventKeys.add(eventKey);
      }
      return { rowCount: 1 };
    });
    retrieveMessagingKnowledge.mockResolvedValue({ chunks: [] });
    generateAiCompletion.mockResolvedValue({
      reply: 'The verified course fee is documented.',
      provider: 'mock',
      model: 'mock-model'
    });
    getAvailableAiProviders.mockResolvedValue({ anyConfigured: true, geminiConfigured: false, openAiConfigured: true });
    generateWhatsAppAiReply.mockResolvedValue({
      escalate: false,
      answer: 'The verified answer is available.',
      provider: 'mock',
      model: 'mock-model'
    });
  });

  async function sendInbound(messageId = 'wamid.1', text = 'Can you help me?') {
    return await whatsapp.handleIncomingWhatsAppMessage({
      accountId: account.id,
      phoneNumberId: account.phone_number_id,
      from: '15550123456',
      text,
      messageId,
      workspaceId: WORKSPACE_ID
    });
  }

  it('sends an AI reply through the resolved workspace account', async () => {
    const result = await sendInbound();

    expect(result.type).toBe('ai_answered');
    expect(resolveWhatsAppAccount).toHaveBeenCalledWith(account.id, account.phone_number_id, WORKSPACE_ID);
    expect(generateWhatsAppAiReply).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: WORKSPACE_ID,
      account: expect.objectContaining({ id: account.id })
    }));
    expect(execute.mock.calls.some(([sql]) => sql.includes("VALUES") && sql.includes("'outbound'"))).toBe(true);
  });

  it('does not generate replies when account auto-reply is disabled or the contact opted out', async () => {
    account.aiConfig.autoReplyEnabled = 'false';
    await sendInbound('wamid.disabled');
    expect(generateWhatsAppAiReply).not.toHaveBeenCalled();

    account.aiConfig.autoReplyEnabled = true;
    contactRow.opt_in_status = 'opted_out';
    const result = await sendInbound('wamid.opted-out');
    expect(result.type).toBe('opted_out_no_reply');
    expect(generateWhatsAppAiReply).not.toHaveBeenCalled();
  });

  it('logs a failed opt-out confirmation instead of silently swallowing it', async () => {
    const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ error: { message: 'provider unavailable' } })
    });

    try {
      const result = await sendInbound('wamid.opt-out-confirmation', 'STOP');

      expect(result.type).toBe('opted_out');
      expect(loggerModule.logger.warn).toHaveBeenCalledWith('whatsapp_opt_out_confirmation_failed', expect.objectContaining({
        workspaceId: WORKSPACE_ID,
        accountId: account.id,
        error: 'provider unavailable'
      }));
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('uses account-scoped Knowledge Hub results and safely escalates missing course knowledge', async () => {
    retrieveMessagingKnowledge.mockResolvedValueOnce({
      chunks: [{ content: 'The published course fee is 1200 credits.', citation: { sourceName: 'Course guide' } }]
    });
    const grounded = await generateWhatsAppAiReplyImpl({
      account,
      contact: contactRow,
      incomingText: 'What is the course fee?',
      workspaceId: WORKSPACE_ID
    });

    expect(retrieveMessagingKnowledge).toHaveBeenCalledWith(expect.objectContaining({
      query: 'What is the course fee?',
      integration: 'whatsapp',
      workspaceId: WORKSPACE_ID,
      accountId: account.id
    }));
    expect(generateAiCompletion).toHaveBeenCalledWith(expect.objectContaining({
      systemPrompt: expect.stringContaining('The published course fee is 1200 credits.')
    }));
    expect(grounded.answer).toBe('The verified course fee is documented.');

    retrieveMessagingKnowledge.mockResolvedValueOnce({ chunks: [] });
    const missing = await generateWhatsAppAiReplyImpl({
      account,
      contact: contactRow,
      incomingText: 'What are the course fees?',
      workspaceId: WORKSPACE_ID
    });
    expect(missing).toMatchObject({ escalate: true, reason: 'course_knowledge_unavailable' });
  });

  it('offers WhatsApp follow-up options only when the Knowledge Hub supports course content', async () => {
    retrieveMessagingKnowledge.mockResolvedValueOnce({
      chunks: [{
        content: 'Course fees are listed in the published fee guide.',
        citation: { sourceName: 'Course guide' }
      }]
    });
    const answer = await generateWhatsAppAiReplyImpl({
      account,
      contact: contactRow,
      incomingText: 'What are the course fees?',
      workspaceId: WORKSPACE_ID
    });

    expect(answer.interactive.rows.map((row) => row.id)).toEqual([
      'course_topic:courses',
      'course_topic:fees',
      'course_topic:counsellor'
    ]);
  });

  it('ignores duplicate webhook message IDs without generating duplicate replies', async () => {
    await sendInbound('wamid.duplicate');
    const duplicate = await sendInbound('wamid.duplicate');

    expect(duplicate.status).toBe('duplicate_skipped');
    expect(generateWhatsAppAiReply).toHaveBeenCalledTimes(1);
  });
});
