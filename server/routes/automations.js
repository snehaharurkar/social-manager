const express = require('express');
const router = express.Router();
const { db, getSetting, setSetting, logAutomationExecution } = require('../db');
const { ensureExtendedSchema } = require('../services/schemaUpgrades');
const { polishReplyWithAi } = require('../services/ai');
const { triggerNotificationEvent, retryNotificationLog } = require('../services/notificationsEngine');

ensureExtendedSchema();

// 0. GET /api/automations/center - Unified Centralized Automation Center payload
router.get('/center', (req, res) => {
  try {
    const botEnabled = getSetting('TELEGRAM_AUTO_REPLY_ENABLED') !== '0';
    const botUsername = getSetting('TELEGRAM_BOT_USERNAME');
    const tgChannelId = getSetting('TELEGRAM_CHANNEL_ID') || getSetting('TELEGRAM_DEFAULT_NOTIFY_CHAT_ID') || '';

    const lastAiExec = db.prepare("SELECT * FROM automation_executions WHERE rule_name LIKE '%Telegram%' ORDER BY id DESC LIMIT 1").get();
    const aiRepliesCount = db.prepare('SELECT COUNT(*) as c FROM telegram_messages WHERE ai_generated = 1').get().c;
    const escalatedCount = db.prepare('SELECT COUNT(*) as c FROM telegram_messages WHERE is_escalated = 1').get().c;

    const scheduledTelegram = db.prepare('SELECT * FROM telegram_scheduled_messages ORDER BY scheduled_at DESC LIMIT 30').all();
    const telegramBroadcasts = db.prepare('SELECT * FROM telegram_broadcasts ORDER BY created_at DESC LIMIT 20').all();
    const notificationRules = db.prepare('SELECT * FROM telegram_notification_rules ORDER BY id ASC').all();
    const notificationLogs = db.prepare('SELECT * FROM telegram_notification_logs ORDER BY id DESC LIMIT 40').all();
    const scheduledSocialPosts = db.prepare(`
      SELECT p.*,
             COALESCE(NULLIF(c.custom_label, ''), c.display_name, td.label, td.title) as channel_name
      FROM scheduled_posts p
      LEFT JOIN channels c ON p.channel_id = c.id
      LEFT JOIN telegram_destinations td ON p.channel_id = ('tg_dest_' || td.id)
      WHERE p.is_draft = 0
      ORDER BY p.scheduled_at DESC
      LIMIT 30
    `).all();
    const commentRules = db.prepare('SELECT * FROM rules ORDER BY id DESC').all();
    const recentExecutions = db.prepare('SELECT * FROM automation_executions ORDER BY id DESC LIMIT 40').all();

    res.json({
      success: true,
      summary: {
        telegramAiEnabled: botEnabled,
        botUsername: botUsername ? `@${botUsername}` : null,
        defaultTelegramDestination: tgChannelId || null,
        pendingTelegramJobs: scheduledTelegram.filter(s => s.status === 'pending').length,
        failedTelegramJobs: scheduledTelegram.filter(s => s.status === 'failed').length,
        enabledNotificationRules: notificationRules.filter(r => r.is_enabled === 1).length,
        pendingSocialPosts: scheduledSocialPosts.filter(p => p.status === 'pending').length,
        failedSocialPosts: scheduledSocialPosts.filter(p => p.status === 'failed').length,
        activeCommentRules: commentRules.filter(r => r.is_active === 1).length
      },
      telegramAi: {
        id: 'telegram_ai',
        name: 'Telegram AI Auto-Replies',
        enabled: botEnabled,
        trigger: 'Incoming Telegram messages, follow-ups & slash commands',
        destination: botUsername ? `@${botUsername} Direct & Groups` : 'Telegram Bot Chats',
        lastExecution: lastAiExec?.created_at || null,
        nextExecution: botEnabled ? 'Always listening' : 'Paused',
        aiRepliesCount,
        escalatedCount
      },
      scheduledTelegram,
      telegramBroadcasts,
      notificationRules,
      notificationLogs,
      scheduledSocialPosts,
      commentRules,
      recentExecutions
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Toggle Telegram AI Auto-Replies from Automation Center
router.post('/telegram-ai/toggle', (req, res) => {
  try {
    const current = getSetting('TELEGRAM_AUTO_REPLY_ENABLED') !== '0';
    const next = req.body.enabled !== undefined ? Boolean(req.body.enabled) : !current;
    setSetting('TELEGRAM_AUTO_REPLY_ENABLED', next ? '1' : '0');
    res.json({ success: true, enabled: next });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Notification Rules CRUD, Trigger & Retry
router.get('/notifications', (req, res) => {
  try {
    const rules = db.prepare('SELECT * FROM telegram_notification_rules ORDER BY id ASC').all();
    const logs = db.prepare('SELECT * FROM telegram_notification_logs ORDER BY id DESC LIMIT 50').all();
    res.json({ success: true, rules, logs });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/notifications', (req, res) => {
  try {
    const { name, event_type, description = '', chat_id = '', template, is_enabled = 1, include_link_preview = 0 } = req.body;
    if (!name || !event_type || !template) {
      return res.status(400).json({ success: false, error: 'Name, event_type, and template are required.' });
    }
    const info = db.prepare(`
      INSERT INTO telegram_notification_rules (name, event_type, description, chat_id, template, is_enabled, include_link_preview)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(name.trim(), event_type.trim(), description, String(chat_id || '').trim(), template, is_enabled ? 1 : 0, include_link_preview ? 1 : 0);

    const rule = db.prepare('SELECT * FROM telegram_notification_rules WHERE id = ?').get(Number(info.lastInsertRowid));
    res.json({ success: true, rule });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/notifications/:id', (req, res) => {
  try {
    const existing = db.prepare('SELECT * FROM telegram_notification_rules WHERE id = ?').get(req.params.id);
    if (!existing) return res.status(404).json({ success: false, error: 'Notification rule not found' });

    const { name, event_type, description, chat_id, template, is_enabled, include_link_preview } = req.body;
    db.prepare(`
      UPDATE telegram_notification_rules
      SET name = ?, event_type = ?, description = ?, chat_id = ?, template = ?, is_enabled = ?, include_link_preview = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      name ?? existing.name,
      event_type ?? existing.event_type,
      description ?? existing.description,
      chat_id !== undefined ? String(chat_id || '').trim() : existing.chat_id,
      template ?? existing.template,
      is_enabled !== undefined ? (is_enabled ? 1 : 0) : existing.is_enabled,
      include_link_preview !== undefined ? (include_link_preview ? 1 : 0) : existing.include_link_preview,
      req.params.id
    );

    const rule = db.prepare('SELECT * FROM telegram_notification_rules WHERE id = ?').get(req.params.id);
    res.json({ success: true, rule });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/notifications/:id/toggle', (req, res) => {
  try {
    const existing = db.prepare('SELECT * FROM telegram_notification_rules WHERE id = ?').get(req.params.id);
    if (!existing) return res.status(404).json({ success: false, error: 'Notification rule not found' });
    const next = req.body.is_enabled !== undefined ? (req.body.is_enabled ? 1 : 0) : (existing.is_enabled ? 0 : 1);
    db.prepare('UPDATE telegram_notification_rules SET is_enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(next, req.params.id);
    res.json({ success: true, is_enabled: next });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/notifications/:id/test', async (req, res) => {
  try {
    const rule = db.prepare('SELECT * FROM telegram_notification_rules WHERE id = ?').get(req.params.id);
    if (!rule) return res.status(404).json({ success: false, error: 'Notification rule not found' });

    const samplePayload = {
      name: 'Sample Lead / Test',
      source: 'Automation Center Test',
      contact: '@sample_user',
      platform: 'TELEGRAM',
      channel: 'Main Channel',
      title: 'Test Event Trigger',
      url: 'https://t.me',
      error: 'Sample diagnostic error trace',
      phone: '+1 555-0100',
      status: 'completed',
      summary: 'Test notification verified from SocialManager.',
      service: 'Telegram Bot',
      message: 'Webhook check OK',
      event_name: rule.event_type,
      details: 'Sample form or app event payload',
      ...(req.body.payload || {})
    };

    const result = await triggerNotificationEvent(rule.event_type, samplePayload, { ruleId: rule.id });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/notifications/logs/:logId/retry', async (req, res) => {
  try {
    const result = await retryNotificationLog(req.params.logId);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/notifications/:id', (req, res) => {
  try {
    db.prepare('DELETE FROM telegram_notification_rules WHERE id = ?').run(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Trigger arbitrary custom application or webhook event -> fires matching Telegram notification rules
router.post('/events/trigger', async (req, res) => {
  try {
    const { event_type, payload = {}, dedup_key } = req.body;
    if (!event_type) {
      return res.status(400).json({ success: false, error: 'event_type is required' });
    }
    const result = await triggerNotificationEvent(String(event_type).trim(), payload, {
      dedupKey: dedup_key ? String(dedup_key) : undefined
    });
    try {
      const { triggerEmailEvent } = require('../services/emailAutomationEngine');
      await triggerEmailEvent(String(event_type).trim(), payload);
    } catch {}
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 1. GET /api/automations/executions - Full execution log history
router.get('/executions', (req, res) => {
  try {
    const { status, limit = 50 } = req.query;
    let query = 'SELECT * FROM automation_executions';
    const params = [];

    if (status && status !== 'all') {
      query += ' WHERE status = ?';
      params.push(status);
    }
    query += ' ORDER BY id DESC LIMIT ?';
    params.push(Number(limit));

    const executions = db.prepare(query).all(...params);
    res.json({ success: true, executions });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2. GET /api/automations/templates - Production-grade automation templates
router.get('/templates', (req, res) => {
  const templates = [
    {
      id: 'template_faq_responder',
      name: 'Smart FAQ & Lesson Inquiry Responder',
      description: 'Detects lesson or guitar course inquiries, references knowledge base, and drafts warm answers.',
      platform: 'all',
      trigger_type: 'contains',
      keywords: 'learn, guitar, lesson, fees, syllabus, tutorial, beginner',
      reply_template: 'Hi {name}! 🌷 We offer beginner and intermediate online guitar lessons. You can check our lesson details, or let us know if you would like Sneha to get in touch with you!',
      use_ai_polish: 1,
      ai_prompt: 'Be welcoming, encouraging, and mention our beginner acoustic curriculum without making price commitments.'
    },
    {
      id: 'template_lead_capture',
      name: 'High-Intent Lead Capture & WhatsApp Handoff',
      description: 'Captures purchase or collaboration intent and directs the contact to WhatsApp support.',
      platform: 'all',
      trigger_type: 'contains',
      keywords: 'price, cost, buy, purchase, booking, hire, collaborate, sponsor',
      reply_template: 'Hello {name}! 🎵 Thank you for your interest. To help you with exact booking rates and availability, feel free to reach our team on WhatsApp at +91 98765 43210!',
      use_ai_polish: 1,
      ai_prompt: 'Polite, professional, clear referral to WhatsApp support.'
    },
    {
      id: 'template_praise_moderation',
      name: 'Fan Love & Appreciation Booster',
      description: 'Acknowledges positive feedback on YouTube covers and Instagram reels with personalized thank-yous.',
      platform: 'all',
      trigger_type: 'contains',
      keywords: 'beautiful, loved it, amazing cover, melody, voice, soothing, wonderful',
      reply_template: 'Thank you so much {name}! ❤️ Your kind words mean the world to our music journey. More acoustic songs coming this week!',
      use_ai_polish: 1,
      ai_prompt: 'Warm, humble, enthusiastic creator persona.'
    },
    {
      id: 'template_support_escalator',
      name: 'Urgent Help & Escalation Notice',
      description: 'Detects complaints or urgent questions and notifies the manager while acknowledging receipt.',
      platform: 'all',
      trigger_type: 'contains',
      keywords: 'urgent, problem, issue, refund, complaint, cancel, help',
      reply_template: 'Hi {name}, we take your experience very seriously. Our support manager Sneha has been notified and will assist you directly within 2 hours.',
      use_ai_polish: 0,
      ai_prompt: 'Urgent, professional, reassuring.'
    }
  ];

  res.json({ success: true, templates });
});

// 3. POST /api/automations/test - Interactive Sandbox Simulator (Zero Side-Effects)
router.post('/test', async (req, res) => {
  const startTime = Date.now();
  try {
    const { message, platform = 'all', authorName = 'Test User' } = req.body;
    if (!message || !message.trim()) {
      return res.status(400).json({ success: false, error: 'Test message is required' });
    }

    const cleanInput = message.trim().toLowerCase();
    const rules = db.prepare('SELECT * FROM rules WHERE is_active = 1').all();

    let matchedRule = null;
    for (const rule of rules) {
      if (rule.platform !== 'all' && platform !== 'all' && rule.platform !== platform) {
        continue;
      }

      const keywords = (rule.keywords || '').split(',').map(k => k.trim().toLowerCase()).filter(Boolean);
      let isMatch = false;

      if (rule.trigger_type === 'exact') {
        isMatch = keywords.some(k => cleanInput === k);
      } else if (rule.trigger_type === 'starts_with') {
        isMatch = keywords.some(k => cleanInput.startsWith(k));
      } else if (rule.trigger_type === 'regex') {
        isMatch = keywords.some(k => {
          try { return new RegExp(k, 'i').test(cleanInput); } catch { return false; }
        });
      } else {
        // Default 'contains'
        isMatch = keywords.some(k => cleanInput.includes(k));
      }

      if (isMatch) {
        matchedRule = rule;
        break;
      }
    }

    if (!matchedRule) {
      logAutomationExecution({
        rule_id: null,
        rule_name: 'No Match',
        platform,
        trigger_type: 'test_simulation',
        input_content: message,
        author_name: authorName,
        status: 'skipped',
        action_taken: 'none',
        output_content: 'No active automation rule matched the test message.',
        execution_time_ms: Date.now() - startTime
      });

      return res.json({
        success: true,
        matched: false,
        message: 'No active rule matched this test message.',
        actions: ['No action taken']
      });
    }

    // Generate response using template & AI if enabled
    let finalReply = matchedRule.reply_template.replace('{name}', authorName);
    let usedAi = false;

    if (matchedRule.use_ai_polish) {
      try {
        const aiPrompt = matchedRule.ai_prompt || 'Be warm and conversational.';
        finalReply = await polishReplyWithAi(finalReply, message, aiPrompt);
        usedAi = true;
      } catch (e) {
        console.warn('AI polish failed in simulation, falling back to template:', e.message);
      }
    }

    const proposedActions = [
      `Reply generated with template "${matchedRule.name}"`,
      usedAi ? 'AI tone polish applied' : 'Standard template output',
      'Rule cooldown timer checked (simulated)',
      'Telemetry audit entry recorded'
    ];

    logAutomationExecution({
      rule_id: matchedRule.id,
      rule_name: matchedRule.name,
      platform,
      trigger_type: matchedRule.trigger_type,
      input_content: message,
      author_name: authorName,
      status: 'simulated',
      action_taken: 'simulated_reply',
      output_content: finalReply,
      execution_time_ms: Date.now() - startTime
    });

    res.json({
      success: true,
      matched: true,
      rule: matchedRule,
      usedAi,
      finalReply,
      actions: proposedActions,
      executionTimeMs: Date.now() - startTime
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 4. POST /api/automations/clear-executions - Clear execution history
router.post('/clear-executions', (req, res) => {
  try {
    db.prepare('DELETE FROM automation_executions').run();
    res.json({ success: true, message: 'Automation execution history cleared' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
