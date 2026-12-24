const express = require('express');
const { requireNumericParams } = require('../middleware/validateParams');
const router = express.Router();
const { query, queryOne, execute, getSetting, setSetting, logAutomationExecution } = require('../db');
const { ensureExtendedSchema } = require('../services/schemaUpgrades');
const { polishReplyWithAi } = require('../services/ai');
const { triggerNotificationEvent, retryNotificationLog } = require('../services/notificationsEngine');

router.get('/center', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    await ensureExtendedSchema(wsId);

    const botEnabled = (await getSetting('TELEGRAM_AUTO_REPLY_ENABLED', wsId)) !== '0';
    const botUsername = await getSetting('TELEGRAM_BOT_USERNAME', wsId);
    const tgChannelId = (await getSetting('TELEGRAM_CHANNEL_ID', wsId)) || (await getSetting('TELEGRAM_DEFAULT_NOTIFY_CHAT_ID', wsId)) || '';

    const lastAiExec = await queryOne("SELECT * FROM automation_executions WHERE workspace_id = $1 AND rule_name LIKE '%Telegram%' ORDER BY id DESC LIMIT 1", [wsId]);
    const aiRepliesCount = (await queryOne('SELECT COUNT(*)::int AS c FROM telegram_messages WHERE workspace_id = $1 AND ai_generated = 1', [wsId]))?.c || 0;
    const escalatedCount = (await queryOne('SELECT COUNT(*)::int AS c FROM telegram_messages WHERE workspace_id = $1 AND is_escalated = 1', [wsId]))?.c || 0;

    const scheduledTelegram = await query('SELECT * FROM telegram_scheduled_messages WHERE workspace_id = $1 ORDER BY scheduled_at DESC LIMIT 30', [wsId]);
    const telegramBroadcasts = await query('SELECT * FROM telegram_broadcasts WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 20', [wsId]);
    const notificationRules = await query('SELECT * FROM telegram_notification_rules WHERE workspace_id = $1 ORDER BY id ASC', [wsId]);
    const notificationLogs = await query('SELECT * FROM telegram_notification_logs WHERE workspace_id = $1 ORDER BY id DESC LIMIT 40', [wsId]);
    const scheduledSocialPosts = await query(
      `SELECT p.*,
              COALESCE(NULLIF(c.custom_label, ''), c.display_name, td.label, td.title) AS channel_name
       FROM scheduled_posts p
       LEFT JOIN channels c ON p.channel_id = c.id AND c.workspace_id = p.workspace_id
       LEFT JOIN telegram_destinations td ON p.channel_id = ('tg_dest_' || td.id::text) AND td.workspace_id = p.workspace_id
       WHERE p.workspace_id = $1 AND p.is_draft = 0
       ORDER BY p.scheduled_at DESC
       LIMIT 30`,
      [wsId]
    );
    const commentRules = await query('SELECT * FROM rules WHERE workspace_id = $1 ORDER BY id DESC', [wsId]);
    const recentExecutions = await query('SELECT * FROM automation_executions WHERE workspace_id = $1 ORDER BY id DESC LIMIT 40', [wsId]);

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

router.post('/telegram-ai/toggle', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const current = (await getSetting('TELEGRAM_AUTO_REPLY_ENABLED', wsId)) !== '0';
    const next = req.body.enabled !== undefined ? Boolean(req.body.enabled) : !current;
    await setSetting('TELEGRAM_AUTO_REPLY_ENABLED', next ? '1' : '0', wsId);
    res.json({ success: true, enabled: next });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// A rule's bot must be a Telegram bot of the same workspace ('' = workspace default bot).
async function normalizeRuleBotId(value, wsId) {
  const botId = String(value || '').trim();
  if (!botId) return null;
  const bot = await queryOne("SELECT 1 FROM channels WHERE id = $1 AND workspace_id = $2 AND platform = 'telegram'", [botId, wsId]);
  if (!bot) {
    const err = new Error('Selected Telegram bot is not connected to this workspace.');
    err.status = 400;
    throw err;
  }
  return botId;
}

router.get('/notifications', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const rules = await query('SELECT * FROM telegram_notification_rules WHERE workspace_id = $1 ORDER BY id ASC', [wsId]);
    const logs = await query('SELECT * FROM telegram_notification_logs WHERE workspace_id = $1 ORDER BY id DESC LIMIT 50', [wsId]);
    res.json({ success: true, rules, logs });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/notifications', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { name, event_type, description = '', chat_id = '', template, is_enabled = 1, include_link_preview = 0, bot_channel_id = '' } = req.body;
    if (!name || !event_type || !template) {
      return res.status(400).json({ success: false, error: 'Name, event_type, and template are required.' });
    }
    const botId = await normalizeRuleBotId(bot_channel_id, wsId);
    const rule = await queryOne(
      `INSERT INTO telegram_notification_rules (workspace_id, name, event_type, description, chat_id, template, is_enabled, include_link_preview, bot_channel_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [wsId, name.trim(), event_type.trim(), description, String(chat_id || '').trim(), template, is_enabled ? 1 : 0, include_link_preview ? 1 : 0, botId]
    );
    res.json({ success: true, rule });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

router.put('/notifications/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const existing = await queryOne('SELECT * FROM telegram_notification_rules WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), wsId]);
    if (!existing) return res.status(404).json({ success: false, error: 'Notification rule not found' });

    const { name, event_type, description, chat_id, template, is_enabled, include_link_preview, bot_channel_id } = req.body;
    const botId = bot_channel_id !== undefined ? await normalizeRuleBotId(bot_channel_id, wsId) : (existing.bot_channel_id || null);
    const rule = await queryOne(
      `UPDATE telegram_notification_rules
       SET name = $1, event_type = $2, description = $3, chat_id = $4, template = $5, is_enabled = $6, include_link_preview = $7, bot_channel_id = $10, updated_at = NOW()
       WHERE id = $8 AND workspace_id = $9
       RETURNING *`,
      [
        name ?? existing.name,
        event_type ?? existing.event_type,
        description ?? existing.description,
        chat_id !== undefined ? String(chat_id || '').trim() : existing.chat_id,
        template ?? existing.template,
        is_enabled !== undefined ? (is_enabled ? 1 : 0) : existing.is_enabled,
        include_link_preview !== undefined ? (include_link_preview ? 1 : 0) : existing.include_link_preview,
        Number(req.params.id),
        wsId,
        botId
      ]
    );
    res.json({ success: true, rule });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

router.post('/notifications/:id/toggle', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const existing = await queryOne('SELECT * FROM telegram_notification_rules WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), wsId]);
    if (!existing) return res.status(404).json({ success: false, error: 'Notification rule not found' });
    const next = req.body.is_enabled !== undefined ? (req.body.is_enabled ? 1 : 0) : (existing.is_enabled ? 0 : 1);
    await execute('UPDATE telegram_notification_rules SET is_enabled = $1, updated_at = NOW() WHERE id = $2 AND workspace_id = $3', [next, Number(req.params.id), wsId]);
    res.json({ success: true, is_enabled: next });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/notifications/:id/test', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const rule = await queryOne('SELECT * FROM telegram_notification_rules WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), wsId]);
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

    const result = await triggerNotificationEvent(rule.event_type, samplePayload, { workspaceId: wsId, ruleId: rule.id });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/notifications/logs/:logId/retry', requireNumericParams('logId'), async (req, res) => {
  try {
    const result = await retryNotificationLog(Number(req.params.logId), req.user.workspaceId);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/notifications/:id', requireNumericParams('id'), async (req, res) => {
  try {
    await execute('DELETE FROM telegram_notification_rules WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), req.user.workspaceId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/events/trigger', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { event_type, payload = {}, dedup_key } = req.body;
    if (!event_type) {
      return res.status(400).json({ success: false, error: 'event_type is required' });
    }
    const result = await triggerNotificationEvent(String(event_type).trim(), payload, {
      workspaceId: wsId,
      dedupKey: dedup_key ? String(dedup_key) : undefined
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/executions', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { status, limit = 50 } = req.query;
    const params = [wsId];
    let sql = 'SELECT * FROM automation_executions WHERE workspace_id = $1';
    if (status && status !== 'all') {
      params.push(status);
      sql += ` AND status = $${params.length}`;
    }
    params.push(Number(limit));
    sql += ` ORDER BY id DESC LIMIT $${params.length}`;

    const executions = await query(sql, params);
    res.json({ success: true, executions });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/templates', (req, res) => {
  const templates = [
    {
      id: 'template_faq_responder',
      name: 'Smart FAQ & Lesson Inquiry Responder',
      description: 'Detects lesson or guitar course inquiries, references knowledge base, and drafts warm answers.',
      platform: 'all',
      trigger_type: 'contains',
      keywords: 'learn, guitar, lesson, fees, syllabus, tutorial, beginner',
      reply_template: 'Hi {name}! We offer beginner and intermediate online lessons. Let us know if you would like more details!',
      use_ai_polish: 1,
      ai_prompt: 'Be welcoming, encouraging, and clear.'
    },
    {
      id: 'template_lead_capture',
      name: 'High-Intent Lead Capture & WhatsApp Handoff',
      description: 'Captures purchase or collaboration intent and directs the contact to support.',
      platform: 'all',
      trigger_type: 'contains',
      keywords: 'price, cost, buy, purchase, booking, hire, collaborate, sponsor',
      reply_template: 'Hello {name}! Thank you for your interest. Our team can share pricing and availability on WhatsApp!',
      use_ai_polish: 1,
      ai_prompt: 'Polite, professional, clear.'
    },
    {
      id: 'template_praise_moderation',
      name: 'Fan Love & Appreciation Booster',
      description: 'Acknowledges positive feedback on videos and posts with personalized thank-yous.',
      platform: 'all',
      trigger_type: 'contains',
      keywords: 'beautiful, loved it, amazing cover, melody, voice, soothing, wonderful',
      reply_template: 'Thank you so much {name}! Your kind words mean a lot to us!',
      use_ai_polish: 1,
      ai_prompt: 'Warm, humble, enthusiastic creator persona.'
    },
    {
      id: 'template_support_escalator',
      name: 'Urgent Help & Escalation Notice',
      description: 'Detects complaints or urgent questions and notifies the manager.',
      platform: 'all',
      trigger_type: 'contains',
      keywords: 'urgent, problem, issue, refund, complaint, cancel, help',
      reply_template: 'Hi {name}, our support manager has been notified and will assist you directly shortly.',
      use_ai_polish: 0,
      ai_prompt: 'Urgent, professional, reassuring.'
    }
  ];
  res.json({ success: true, templates });
});

router.post('/test', async (req, res) => {
  const startTime = Date.now();
  try {
    const wsId = req.user.workspaceId;
    const { message, platform = 'all', authorName = 'Test User' } = req.body;
    if (!message || !message.trim()) {
      return res.status(400).json({ success: false, error: 'Test message is required' });
    }

    const cleanInput = message.trim().toLowerCase();
    const rules = await query('SELECT * FROM rules WHERE workspace_id = $1 AND is_active = 1', [wsId]);

    let matchedRule = null;
    for (const rule of rules) {
      if (rule.platform !== 'all' && platform !== 'all' && rule.platform !== platform) continue;
      const keywords = (rule.keywords || '').split(',').map(k => k.trim().toLowerCase()).filter(Boolean);
      let isMatch = false;
      if (rule.trigger_type === 'exact') isMatch = keywords.some(k => cleanInput === k);
      else if (rule.trigger_type === 'starts_with') isMatch = keywords.some(k => cleanInput.startsWith(k));
      else if (rule.trigger_type === 'regex') {
        isMatch = keywords.some(k => { try { return new RegExp(k, 'i').test(cleanInput); } catch { return false; } });
      } else {
        isMatch = keywords.some(k => cleanInput.includes(k));
      }
      if (isMatch) {
        matchedRule = rule;
        break;
      }
    }

    if (!matchedRule) {
      await logAutomationExecution({
        workspaceId: wsId,
        ruleId: null,
        ruleName: 'No Match',
        platform,
        triggerType: 'test_simulation',
        inputContent: message,
        authorName,
        status: 'skipped',
        actionTaken: 'none',
        outputContent: 'No active automation rule matched the test message.',
        executionTimeMs: Date.now() - startTime
      });
      return res.json({ success: true, matched: false, message: 'No active rule matched this test message.', actions: ['No action taken'] });
    }

    let finalReply = matchedRule.reply_template.replace('{name}', authorName);
    let usedAi = false;
    if (matchedRule.use_ai_polish) {
      try {
        finalReply = await polishReplyWithAi(finalReply, message, matchedRule.ai_prompt || 'Be warm and conversational.');
        usedAi = true;
      } catch {}
    }

    await logAutomationExecution({
      workspaceId: wsId,
      ruleId: matchedRule.id,
      ruleName: matchedRule.name,
      platform,
      triggerType: matchedRule.trigger_type,
      inputContent: message,
      authorName,
      status: 'simulated',
      actionTaken: 'simulated_reply',
      outputContent: finalReply,
      executionTimeMs: Date.now() - startTime
    });

    res.json({
      success: true,
      matched: true,
      rule: matchedRule,
      usedAi,
      finalReply,
      actions: [`Reply generated with "${matchedRule.name}"`, usedAi ? 'AI tone polish applied' : 'Standard template output'],
      executionTimeMs: Date.now() - startTime
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/clear-executions', async (req, res) => {
  try {
    await execute('DELETE FROM automation_executions WHERE workspace_id = $1', [req.user.workspaceId]);
    res.json({ success: true, message: 'Automation execution history cleared' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
