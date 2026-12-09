const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const request = require('supertest');
const { mswServer, http, HttpResponse } = require('./helpers/mswServer');
const { queryOne, execute, closePool } = require('../server/config/postgres');
const { resetTestDatabase, createAppAndAdminSession } = require('./helpers/testHarness');
const { activateKnowledgeGeneration } = require('../server/services/knowledge/retrieval');
const { LOCAL_UPLOADS_DIR } = require('../server/services/pathSecurity');
const ai = require('../server/services/ai');
const telegram = require('../server/services/telegram');

describe('Telegram AI Enquiry Bot & Message Builder Integration', () => {
  let app;
  let adminToken;
  let workspaceId;
  let botId;
  const createdTempPdfPaths = [];
  let sourceIds = {};
  const botToken = '123456:TEST_TELEGRAM_BOT_TOKEN';

  async function seedPdfKnowledgeSource(sourceName, chunks, { createFile = true } = {}) {
    let assetId = null;
    if (createFile) {
      assetId = crypto.randomUUID();
      const storedName = `test_${assetId}_${sourceName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
      const absPath = path.join(LOCAL_UPLOADS_DIR, storedName);
      fs.writeFileSync(absPath, `%PDF-1.4\n% Test Brochure for ${sourceName}\n%%EOF\n`);
      createdTempPdfPaths.push(absPath);
      await execute(
        `INSERT INTO media_assets (
           id, workspace_id, storage_driver, storage_key, public_url, original_name, mime_type, media_type, size_bytes, sha256
         ) VALUES ($1, $2, 'local', $3, $4, $5, 'application/pdf', 'document', $6, $7)`,
        [assetId, workspaceId, `uploads/${storedName}`, `/api/upload/assets/${assetId}`, sourceName, 64, crypto.createHash('sha256').update(sourceName).digest('hex')]
      );
    } else {
      assetId = crypto.randomUUID();
      await execute(
        `INSERT INTO media_assets (
           id, workspace_id, storage_driver, storage_key, public_url, original_name, mime_type, media_type, size_bytes, sha256
         ) VALUES ($1, $2, 'local', $3, $4, $5, 'application/pdf', 'document', 64, $6)`,
        [assetId, workspaceId, `uploads/missing_${assetId}.pdf`, `/api/upload/assets/${assetId}`, sourceName, crypto.createHash('sha256').update(sourceName).digest('hex')]
      );
    }

    const sourceId = crypto.randomUUID();
    await execute(
      `INSERT INTO knowledge_sources (
         id, workspace_id, source_type, source_name, media_asset_id, metadata, ingestion_status, is_active
       ) VALUES ($1, $2, 'file', $3, $4, $5::jsonb, 'pending', TRUE)`,
      [sourceId, workspaceId, sourceName, assetId, JSON.stringify({ mimeType: 'application/pdf', originalName: sourceName })]
    );
    await execute(
      `INSERT INTO knowledge_source_generations (
         workspace_id, source_id, generation, status, expected_chunk_count
       ) VALUES ($1, $2, 1, 'processing', $3)`,
      [workspaceId, sourceId, chunks.length]
    );
    for (let i = 0; i < chunks.length; i++) {
      await execute(
        `INSERT INTO knowledge_chunks (
           workspace_id, source_id, generation, chunk_index, source_title, content
         ) VALUES ($1, $2, 1, $3, $4, $5)`,
        [workspaceId, sourceId, i, sourceName, chunks[i]]
      );
    }
    await execute(
      `UPDATE knowledge_source_generations
       SET status = 'ready', updated_at = NOW()
       WHERE source_id = $1 AND workspace_id = $2 AND generation = 1`,
      [sourceId, workspaceId]
    );
    await activateKnowledgeGeneration({ workspaceId, sourceId, generation: 1 });
    return sourceId;
  }

  beforeAll(async () => {
    await resetTestDatabase();
    const boot = await createAppAndAdminSession();
    app = boot.app;
    adminToken = boot.token;
    workspaceId = boot.workspaceId;

    mswServer.use(
      http.get(`https://api.telegram.org/bot${botToken}/getMe`, () =>
        HttpResponse.json({
          ok: true,
          result: { id: 9014945910, username: 'ratalyabot_bot', first_name: 'VirajeTech Bot' }
        })
      )
    );

    const connRes = await request(app)
      .post('/api/channels/connect-telegram')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ botToken, customLabel: 'VirajeTech Assistant' });
    expect(connRes.status).toBe(200);
    botId = connRes.body.channelId;

    sourceIds = {
      company: await seedPdfKnowledgeSource('ViraJeTech_Alumni_Testimonials.pdf', [
        'ALUMNI SUCCESS STORIES Real People. Real Transformations. ViraJeTech — Global AI & Cloud Training Excellence. 10,000+ Placed Globally. Contact +91-8618501719 | info@virajetech.com | www.virajetech.com'
      ]),
      multiCloud: await seedPdfKnowledgeSource('VirajeTech_MultiCloud_DevOps_Course (1) (1).pdf', [
        'AWS | Azure | GCP – Cloud Architecture & DevOps Training. About the Course: Master Multi-Cloud Architecture & DevOps across AWS, Azure, and GCP with hands-on projects. Module 1: Cloud Computing & Multi-Cloud Fundamentals Module 2: AWS Solutions Architecture'
      ]),
      megaAi: await seedPdfKnowledgeSource('ViraJeTech_MegaAIJobsProgram.pdf', [
        'MEGA AI JOBS PROGRAM Agentic AI & Quantum Computing – 30 Days. SPECIALISATIONS & CAREER PATHS Agentic AI Databricks Snowflake Prompt Engineering Solution Architect. Salaries range $140K-$320K+.'
      ]),
      aiMaster: await seedPdfKnowledgeSource('virajetech-usa-jobs-ai-master-program.pdf', [
        'VIRAJETECH AI MASTER PROGRAM 2026 100% Live Training with Project & Job Support across Generative AI, Agentic AI, AWS Cloud, and Data Science.'
      ]),
      genAi: await seedPdfKnowledgeSource('GENERATIVE AI.pdf', [
        'CERTIFIED GENERATIVE AI PROGRAM BROCHURE LEARNING : ONLINE MODE Instructor led live online learning and high quality videos. 1. Introduction to Generative AI 2. Fundamentals of Generative Models 3. LLMs & Transformers. Duration 2-month program with hands-on capstone projects.'
      ]),
      promptEng: await seedPdfKnowledgeSource('PROMPT ENGINEERING.pdf', [
        'CERTIFIED PROMPT ENGINEERING PROGRAM BROCHURE 1. Introduction to Prompt Engineering 2. Fundamentals of NLP 3. Understanding Prompts in GPT Models. Online Mode live interactive sessions.'
      ]),
      brokenPdfCourse: await seedPdfKnowledgeSource('Kubernetes Bootcamp.pdf', [
        'CERTIFIED KUBERNETES BOOTCAMP PROGRAM BROCHURE 1. Container Orchestration 2. Cluster Operations. Hands-on labs.'
      ], { createFile: false })
    };
  });

  afterAll(async () => {
    for (const absPath of createdTempPdfPaths) {
      try { if (fs.existsSync(absPath)) fs.unlinkSync(absPath); } catch {}
    }
    await closePool();
  });

  it('automatically enables welcome menu and preserves per-bot AI settings', async () => {
    const botsRes = await request(app)
      .get('/api/telegram/bots')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(botsRes.status).toBe(200);
    const bot = botsRes.body.bots.find((b) => b.id === botId);
    expect(bot.aiConfig.autoWelcomeMenu).toBe(true);
    expect(bot.aiConfig.autoReplyEnabled).toBe(true);

    const updateRes = await request(app)
      .put(`/api/telegram/bots/${encodeURIComponent(botId)}/settings`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        aiConfig: {
          provider: 'openai',
          model: 'gpt-4o-mini',
          personality: 'Friendly course advisor',
          fallbackMessage: 'Please contact our admissions team for more help.',
          handoffKeywords: 'human,advisor,counsellor',
          autoWelcomeMenu: true
        }
      });
    expect(updateRes.status).toBe(200);
    expect(updateRes.body.aiConfig).toMatchObject({
      provider: 'openai',
      model: 'gpt-4o-mini',
      personality: 'Friendly course advisor',
      fallbackMessage: 'Please contact our admissions team for more help.',
      handoffKeywords: 'human,advisor,counsellor',
      autoWelcomeMenu: true
    });
  });

  it('handles full VirajeTech enquiry flow with dynamic courses, verified PDF delivery, strict fees/timings, AI Q&A, and multi-user isolation', async () => {
    const telegramCalls = [];
    mswServer.use(
      http.post(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, async ({ request: req }) => {
        telegramCalls.push({ kind: 'ack', body: await req.json() });
        return HttpResponse.json({ ok: true, result: true });
      }),
      http.post(`https://api.telegram.org/bot${botToken}/sendMessage`, async ({ request: req }) => {
        const body = await req.json();
        telegramCalls.push({ kind: 'send', body });
        return HttpResponse.json({ ok: true, result: { message_id: 900 + telegramCalls.length } });
      }),
      http.post(`https://api.telegram.org/bot${botToken}/sendDocument`, async ({ request: req }) => {
        const formData = await req.formData();
        const doc = formData.get('document');
        telegramCalls.push({
          kind: 'document',
          chatId: formData.get('chat_id'),
          fileName: doc?.name || null,
          caption: formData.get('caption')
        });
        return HttpResponse.json({ ok: true, result: { message_id: 1900 + telegramCalls.length } });
      })
    );

    const aiSpy = vi.spyOn(ai, 'generateTelegramChatReply').mockImplementation(async ({ systemPrompt, userMessage }) => {
      expect(systemPrompt).not.toContain('RETRIEVED KNOWLEDGE HUB CONTENT');
      if (/virajetech/i.test(systemPrompt) && /overview about VirajeTech/i.test(userMessage)) {
        return { reply: 'VirajeTech is a global AI & Cloud training excellence provider with 10,000+ alumni placed globally.', provider: 'gemini', model: 'gemini-2.5-flash' };
      }
      if (/generative ai/i.test(userMessage)) {
        return { reply: 'Generative AI covers LLMs, transformers, and hands-on capstone projects in online instructor-led mode.', provider: 'gemini', model: 'gemini-2.5-flash' };
      }
      if (/aws/i.test(userMessage)) {
        return { reply: 'Our Multi-Cloud & DevOps program covers AWS Solutions Architecture alongside Azure and GCP.', provider: 'gemini', model: 'gemini-2.5-flash' };
      }
      if (/online/i.test(userMessage)) {
        return { reply: 'Yes, VirajeTech offers live instructor-led online classes along with guided videos and mentor doubt sessions.', provider: 'gemini', model: 'gemini-2.5-flash' };
      }
      return { reply: 'Based on our course materials, Generative AI is a 2-month instructor-led online program.', provider: 'gemini', model: 'gemini-2.5-flash' };
    });

    try {
      // 1. /start displays exact concise VirajeTech welcome message and ONLY 2-column 8-button InlineKeyboardMarkup (zero ReplyKeyboardMarkup)
      await telegram.processTelegramUpdate({
        update_id: 5001,
        message: { message_id: 1, chat: { id: 88001, type: 'private' }, from: { id: 88001, first_name: 'Priya' }, text: '/start' }
      }, botId, null, null, workspaceId);

      const startSend = telegramCalls.filter((c) => c.kind === 'send').at(-1);
      expect(startSend.body.text).toBe(
        "Welcome to VirajeTech! 👋\n\nI'm the VirajeTech course assistant. I can help you explore our programs, understand course details, and connect with our admissions team.\n\nHow can I help you today?"
      );
      expect(startSend.body.reply_markup.keyboard).toBeUndefined();
      expect(startSend.body.reply_markup.is_persistent).toBeUndefined();
      expect(startSend.body.reply_markup.resize_keyboard).toBeUndefined();
      expect(startSend.body.reply_markup.one_time_keyboard).toBeUndefined();
      expect(startSend.body.reply_markup.inline_keyboard.map((row) => row.map((b) => b.text))).toEqual([
        ['📚 Course Details', '💰 Fees'],
        ['💻 Online Classes', '🕒 Class Timings'],
        ['🏢 About Company', '👤 Talk to Human'],
        ['🌐 Explore All Courses', '🏠 Main Menu']
      ]);
      expect(startSend.body.reply_markup.inline_keyboard[3][0].url).toBe('https://virajetechcontent.netlify.app/');

      // 2. Course Details dynamically extracts uploaded course PDFs & excludes company PDF
      await telegram.processTelegramUpdate({
        update_id: 5002,
        callback_query: {
          id: 'cb-course-details',
          data: 'menu:course_details',
          from: { id: 88001, first_name: 'Priya' },
          message: { message_id: 2, chat: { id: 88001, type: 'private' } }
        }
      }, botId, null, null, workspaceId);

      const courseMenuSend = telegramCalls.filter((c) => c.kind === 'send').at(-1);
      expect(courseMenuSend.body.text).toBe('Please select a course to view its details.');
      expect(courseMenuSend.body.reply_markup.keyboard).toBeUndefined();
      const inlineButtons = courseMenuSend.body.reply_markup.inline_keyboard.flat();
      expect(inlineButtons.map((b) => b.text)).toEqual(expect.arrayContaining([
        expect.stringContaining('Generative AI'),
        expect.stringContaining('Prompt Engineering'),
        expect.stringContaining('Multi-Cloud & DevOps'),
        expect.stringContaining('Mega AI Jobs Program'),
        expect.stringContaining('VirajeTech AI Master Program'),
        '⬅️ Back to Main Menu'
      ]));
      expect(inlineButtons.some((b) => /alumni|testimonials/i.test(b.text))).toBe(false);
      expect(inlineButtons.some((b) => b.callback_data === `course_src:${sourceIds.company}`)).toBe(false);

      // 3. Verify every valid individual course renders description, Download Course PDF, Back to Courses & Main Menu
      for (const [idx, [key, expectedTitle]] of [
        ['multiCloud', 'Multi-Cloud & DevOps'],
        ['megaAi', 'Mega AI Jobs Program'],
        ['aiMaster', 'VirajeTech AI Master Program'],
        ['genAi', 'Generative AI'],
        ['promptEng', 'Prompt Engineering']
      ].entries()) {
        await telegram.processTelegramUpdate({
          update_id: 5020 + idx,
          callback_query: {
            id: `cb-course-${key}`,
            data: `course_src:${sourceIds[key]}`,
            from: { id: 88001, first_name: 'Priya' },
            message: { message_id: 30 + idx, chat: { id: 88001, type: 'private' } }
          }
        }, botId, null, null, workspaceId);
        const courseDetail = telegramCalls.filter((c) => c.kind === 'send').at(-1);
        expect(courseDetail.body.text).not.toContain('&amp;amp;');
        expect(courseDetail.body.text.replace(/&amp;/g, '&')).toContain(expectedTitle);
        expect(courseDetail.body.reply_markup.keyboard).toBeUndefined();
        expect(courseDetail.body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data)).toEqual([
          `course_pdf:${sourceIds[key]}`,
          'menu:course_details',
          'cmd_menu'
        ]);
      }

      // 4. Download Course PDF delivers exact PDF via sendDocument with safe filename and Back to Courses
      await telegram.processTelegramUpdate({
        update_id: 5004,
        callback_query: {
          id: 'cb-pdf-genai',
          data: `course_pdf:${sourceIds.genAi}`,
          from: { id: 88001, first_name: 'Priya' },
          message: { message_id: 4, chat: { id: 88001, type: 'private' } }
        }
      }, botId, null, null, workspaceId);

      const docCall = telegramCalls.filter((c) => c.kind === 'document').at(-1);
      expect(docCall).toMatchObject({
        chatId: '88001',
        fileName: 'GENERATIVE AI.pdf'
      });

      // Back to Courses returns course selection submenu
      await telegram.processTelegramUpdate({
        update_id: 50041,
        callback_query: {
          id: 'cb-back-courses',
          data: 'menu:course_details',
          from: { id: 88001, first_name: 'Priya' },
          message: { message_id: 41, chat: { id: 88001, type: 'private' } }
        }
      }, botId, null, null, workspaceId);
      expect(telegramCalls.filter((c) => c.kind === 'send').at(-1).body.text).toBe('Please select a course to view its details.');

      // 5. Course with missing physical PDF omits Download button & rejects broken PDF cleanly
      await telegram.processTelegramUpdate({
        update_id: 5005,
        callback_query: {
          id: 'cb-course-broken',
          data: `course_src:${sourceIds.brokenPdfCourse}`,
          from: { id: 88001, first_name: 'Priya' },
          message: { message_id: 5, chat: { id: 88001, type: 'private' } }
        }
      }, botId, null, null, workspaceId);
      const brokenCourseSend = telegramCalls.filter((c) => c.kind === 'send').at(-1);
      expect(brokenCourseSend.body.reply_markup.inline_keyboard.flat().some((b) => String(b.callback_data).startsWith('course_pdf:'))).toBe(false);

      await telegram.processTelegramUpdate({
        update_id: 5006,
        callback_query: {
          id: 'cb-pdf-broken',
          data: `course_pdf:${sourceIds.brokenPdfCourse}`,
          from: { id: 88001, first_name: 'Priya' },
          message: { message_id: 6, chat: { id: 88001, type: 'private' } }
        }
      }, botId, null, null, workspaceId);
      const brokenPdfReply = telegramCalls.filter((c) => c.kind === 'send').at(-1);
      expect(brokenPdfReply.body.text).toContain('unavailable');
      expect(brokenPdfReply.body.text).not.toMatch(/uploads[\\/]/i);

      // 6. Fees returns strict admissions message with contextual inline navigation (never duplicates 8-button main menu)
      await telegram.processTelegramUpdate({
        update_id: 5007,
        callback_query: {
          id: 'cb-fees',
          data: 'menu:fees_payment',
          from: { id: 88001, first_name: 'Priya' },
          message: { message_id: 7, chat: { id: 88001, type: 'private' } }
        }
      }, botId, null, null, workspaceId);
      const feesSend = telegramCalls.filter((c) => c.kind === 'send').at(-1);
      expect(feesSend.body.text).toContain('For course fee details, please connect with our admissions team.');
      expect(feesSend.body.text).not.toContain('$140K');
      expect(feesSend.body.reply_markup.keyboard).toBeUndefined();
      expect(feesSend.body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data)).toEqual(['cmd_menu', 'cmd_human']);

      // 7. Class Timings returns verified admissions message (never invents schedules)
      await telegram.processTelegramUpdate({
        update_id: 5008,
        callback_query: {
          id: 'cb-timings',
          data: 'menu:class_timings',
          from: { id: 88001, first_name: 'Priya' },
          message: { message_id: 8, chat: { id: 88001, type: 'private' } }
        }
      }, botId, null, null, workspaceId);
      const timingsSend = telegramCalls.filter((c) => c.kind === 'send').at(-1);
      expect(timingsSend.body.text).toContain('For the latest batch schedules and class timings, please contact our admissions team.');
      expect(timingsSend.body.reply_markup.keyboard).toBeUndefined();
      expect(timingsSend.body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data)).toEqual(['cmd_menu', 'cmd_human']);

      // 8. Online Classes & About Company
      await telegram.processTelegramUpdate({
        update_id: 5009,
        callback_query: {
          id: 'cb-online',
          data: 'menu:online_classes',
          from: { id: 88001, first_name: 'Priya' },
          message: { message_id: 9, chat: { id: 88001, type: 'private' } }
        }
      }, botId, null, null, workspaceId);
      const onlineSend = telegramCalls.filter((c) => c.kind === 'send').at(-1);
      expect(onlineSend.body.text).toContain('live instructor-led online classes');
      expect(onlineSend.body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data)).toEqual(['cmd_menu', 'cmd_human']);

      const sendCountBeforeAbout = telegramCalls.filter((c) => c.kind === 'send').length;
      await telegram.processTelegramUpdate({
        update_id: 5010,
        callback_query: {
          id: 'cb-about',
          data: 'menu:about_company',
          from: { id: 88001, first_name: 'Priya' },
          message: { message_id: 10, chat: { id: 88001, type: 'private' } }
        }
      }, botId, null, null, workspaceId);
      const aboutSends = telegramCalls.filter((c) => c.kind === 'send').slice(sendCountBeforeAbout);
      expect(aboutSends).toHaveLength(1);
      const aboutSend = aboutSends[0];
      expect(aboutSend.body.text).toContain('🏢 <b>About VirajeTech</b>');
      expect(aboutSend.body.text).toContain('<b>What We Do</b>');
      expect(aboutSend.body.text).toContain('<b>Career Support</b>');
      expect(aboutSend.body.text).toContain('http://www.virajetech.com/');
      expect(aboutSend.body.text).toContain('info@virajetech.com');
      expect(aboutSend.body.text).toContain('+91-8618501719');
      expect(aboutSend.body.text).not.toContain('Sorry, I had trouble');
      expect(aboutSend.body.reply_markup.keyboard).toBeUndefined();
      expect(aboutSend.body.reply_markup.inline_keyboard.flat()).toEqual([
        { text: '🌐 Visit Our Website', url: 'http://www.virajetech.com/' },
        { text: '📚 Explore All Courses', url: 'https://virajetechcontent.netlify.app/' },
        { text: '🏠 Main Menu', callback_data: 'cmd_menu' },
        { text: '👤 Talk to Human', callback_data: 'cmd_human' }
      ]);

      // 9. Explore All Courses button opens virajetechcontent.netlify.app URL button cleanly
      await telegram.processTelegramUpdate({
        update_id: 5011,
        message: { message_id: 11, chat: { id: 88001, type: 'private' }, from: { id: 88001, first_name: 'Priya' }, text: 'Explore All Courses' }
      }, botId, null, null, workspaceId);
      const exploreSend = telegramCalls.filter((c) => c.kind === 'send').at(-1);
      expect(exploreSend.body.reply_markup.inline_keyboard.flat()).toEqual([
        { text: 'Explore All Courses', url: 'https://virajetechcontent.netlify.app/' },
        { text: '🏠 Main Menu', callback_data: 'cmd_menu' }
      ]);

      // 10. Free-text AI questions & unknown fallback (Knowledge Hub answers + inline navigation, never repeated welcome banner)
      await telegram.processTelegramUpdate({
        update_id: 5012,
        message: { message_id: 12, chat: { id: 88001, type: 'private' }, from: { id: 88001, first_name: 'Priya' }, text: 'What is covered in AWS?' }
      }, botId, null, null, workspaceId);
      const awsReply = telegramCalls.filter((c) => c.kind === 'send').at(-1);
      expect(awsReply.body.text).toContain('AWS Solutions Architecture');
      expect(awsReply.body.text).not.toContain('Welcome to VirajeTech');
      expect(awsReply.body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data)).toEqual(['cmd_menu', 'cmd_human']);

      await telegram.processTelegramUpdate({
        update_id: 5013,
        message: { message_id: 13, chat: { id: 88001, type: 'private' }, from: { id: 88001, first_name: 'Priya' }, text: 'Do you sell espresso machines?' }
      }, botId, null, null, workspaceId);
      const unknownSend = telegramCalls.filter((c) => c.kind === 'send').at(-1);
      expect(unknownSend.body.text).not.toMatch(/knowledge hub/i);
      expect(unknownSend.body.text).toContain('admissions team');

      // 11. Human handoff escalates user 88001 clearly without affecting independent user 88002
      await telegram.processTelegramUpdate({
        update_id: 5014,
        callback_query: {
          id: 'cb-human',
          data: 'cmd_human',
          from: { id: 88001, first_name: 'Priya' },
          message: { message_id: 14, chat: { id: 88001, type: 'private' } }
        }
      }, botId, null, null, workspaceId);
      const handoffSend = telegramCalls.filter((c) => c.kind === 'send').at(-1);
      expect(handoffSend.body.text.toLowerCase()).toContain('your enquiry has been forwarded');
      expect(handoffSend.body.text).toContain('Main Menu');
      const lead1 = await queryOne(
        'SELECT status, bot_paused FROM telegram_leads WHERE workspace_id = $1 AND chat_id = $2 AND bot_channel_id = $3',
        [workspaceId, '88001', botId]
      );
      expect(lead1).toMatchObject({ status: 'escalated', bot_paused: 1 });

      // Independent second user 88002 is NOT paused & gets 2-column InlineKeyboardMarkup on first greeting
      await telegram.processTelegramUpdate({
        update_id: 5015,
        message: { message_id: 15, chat: { id: 88002, type: 'private' }, from: { id: 88002, first_name: 'Arjun' }, text: 'Hi' }
      }, botId, null, null, workspaceId);
      const user2Send = telegramCalls.filter((c) => c.kind === 'send' && String(c.body.chat_id) === '88002').at(-1);
      expect(user2Send.body.text).toBe(
        "Welcome to VirajeTech! 👋\n\nI'm the VirajeTech course assistant. I can help you explore our programs, understand course details, and connect with our admissions team.\n\nHow can I help you today?"
      );
      expect(user2Send.body.reply_markup.inline_keyboard.flat()).toHaveLength(8);
      expect(user2Send.body.reply_markup.keyboard).toBeUndefined();
      const lead2 = await queryOne(
        'SELECT status, bot_paused FROM telegram_leads WHERE workspace_id = $1 AND chat_id = $2 AND bot_channel_id = $3',
        [workspaceId, '88002', botId]
      );
      expect(lead2.bot_paused).toBe(0);

      // 12. Legacy bottom ReplyKeyboard drawer is automatically cleared ONCE via remove_keyboard: true, then Main Menu displays inline buttons
      await execute(
        `INSERT INTO telegram_messages (id, workspace_id, chat_id, bot_channel_id, direction, sender_name, message_text, status, reply_markup_json, created_at)
         VALUES
           ('legacy_kb_msg', $1, '88001', $2, 'outbound', 'Bot', 'Old menu', 'delivered', $3::jsonb, NOW() - INTERVAL '2 minutes'),
           ('later_inline_msg', $1, '88001', $2, 'outbound', 'Bot', 'Later inline', 'delivered', $4::jsonb, NOW() - INTERVAL '1 minute')`,
        [
          workspaceId,
          botId,
          JSON.stringify({ keyboard: [[{ text: 'Course Details' }]], resize_keyboard: true }),
          JSON.stringify({ inline_keyboard: [[{ text: '🏠 Main Menu', callback_data: 'cmd_menu' }]] })
        ]
      );
      await telegram.processTelegramUpdate({
        update_id: 5016,
        callback_query: {
          id: 'cb-main-menu-1',
          data: 'cmd_menu',
          from: { id: 88001, first_name: 'Priya' },
          message: { message_id: 16, chat: { id: 88001, type: 'private' } }
        }
      }, botId, null, null, workspaceId);
      expect(telegramCalls.filter((c) => c.kind === 'send' && c.body?.reply_markup?.remove_keyboard === true)).toHaveLength(1);

      // Subsequent interaction must NOT send remove_keyboard a second time
      await telegram.processTelegramUpdate({
        update_id: 5017,
        message: { message_id: 17, chat: { id: 88001, type: 'private' }, from: { id: 88001, first_name: 'Priya' }, text: 'Main Menu' }
      }, botId, null, null, workspaceId);
      expect(telegramCalls.filter((c) => c.kind === 'send' && c.body?.reply_markup?.remove_keyboard === true)).toHaveLength(1);

      const mainMenuCall = telegramCalls.filter((c) => c.kind === 'send').at(-1);
      expect(mainMenuCall.body.text).toBe('Please select an option below to get started.');
      expect(mainMenuCall.body.reply_markup.keyboard).toBeUndefined();
      expect(mainMenuCall.body.reply_markup.inline_keyboard.flat().map((b) => b.text)).toHaveLength(8);

      // Global invariant check: NO outgoing message in the entire flow ever contained ReplyKeyboardMarkup (keyboard / is_persistent / resize_keyboard)
      const allSentPayloads = telegramCalls.filter((c) => c.kind === 'send').map((c) => c.body);
      expect(allSentPayloads.some((b) => Boolean(b?.reply_markup?.keyboard || b?.reply_markup?.is_persistent || b?.reply_markup?.resize_keyboard))).toBe(false);

      const resumedLead1 = await queryOne(
        'SELECT bot_paused FROM telegram_leads WHERE workspace_id = $1 AND chat_id = $2 AND bot_channel_id = $3',
        [workspaceId, '88001', botId]
      );
      expect(resumedLead1.bot_paused).toBe(0);
    } finally {
      aiSpy.mockRestore();
    }
  });

  it('saves and reloads Message Builder drafts without sending, then sends saved message with working buttons', async () => {
    const sentMessages = [];
    mswServer.use(
      http.post(`https://api.telegram.org/bot${botToken}/sendMessage`, async ({ request: req }) => {
        sentMessages.push(await req.json());
        return HttpResponse.json({ ok: true, result: { message_id: 950 + sentMessages.length } });
      }),
      http.post(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, () =>
        HttpResponse.json({ ok: true, result: true })
      )
    );

    const saveRes = await request(app)
      .post('/api/telegram/drafts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        botChannelId: botId,
        draftName: 'Autumn Cohort Promo',
        messageType: 'text',
        sendMode: 'now',
        targetMode: 'manual',
        chatId: '777001',
        title: 'New AI Cohort',
        content: 'Tap a button below to view fees or course details.',
        keyboardType: 'inline',
        buttonRows: [
          [
            { text: 'Online Classes', actionType: 'callback', value: 'menu:online_classes' },
            { text: 'Visit Site', actionType: 'url', value: 'https://virajetechcontent.netlify.app/' }
          ]
        ]
      });
    expect(saveRes.status).toBe(201);
    expect(saveRes.body.draft).toMatchObject({
      draftName: 'Autumn Cohort Promo',
      keyboardType: 'inline'
    });
    // Saving must NOT send or broadcast
    expect(sentMessages).toHaveLength(0);

    // Reload drafts
    const listRes = await request(app)
      .get(`/api/telegram/drafts?botChannelId=${encodeURIComponent(botId)}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.drafts).toHaveLength(1);
    const loaded = listRes.body.drafts[0];
    expect(loaded.buttonRows[0][0]).toEqual({
      text: 'Online Classes',
      actionType: 'callback',
      value: 'menu:online_classes'
    });

    // Send the saved draft message via send-interactive
    const sendRes = await request(app)
      .post('/api/telegram/send-interactive')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        botChannelId: loaded.botChannelId,
        chatId: loaded.chatId,
        messageType: loaded.messageType,
        title: loaded.title,
        content: loaded.content,
        replyMarkup: loaded.replyMarkup
      });
    expect(sendRes.status).toBe(200);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].reply_markup).toEqual({
      inline_keyboard: [[
        { text: 'Online Classes', callback_data: 'menu:online_classes' },
        { text: 'Visit Site', url: 'https://virajetechcontent.netlify.app/' }
      ]]
    });

    // Clicking the sent button triggers Knowledge Hub answer
    const aiSpy = vi.spyOn(ai, 'generateTelegramChatReply').mockResolvedValueOnce({
      reply: 'Live online classes include interactive mentor sessions.',
      provider: 'gemini',
      model: 'gemini-2.5-flash'
    });
    try {
      await telegram.processTelegramUpdate({
        update_id: 5099,
        callback_query: {
          id: 'cb-saved-btn-1',
          data: sentMessages[0].reply_markup.inline_keyboard[0][0].callback_data,
          from: { id: 777001, first_name: 'Student' },
          message: {
            message_id: 951,
            chat: { id: 777001, type: 'private' },
            reply_markup: sentMessages[0].reply_markup
          }
        }
      }, botId, null, null, workspaceId);

      expect(sentMessages).toHaveLength(2);
      expect(sentMessages[1].text).toContain('Live online classes');
    } finally {
      aiSpy.mockRestore();
    }
  });
});
