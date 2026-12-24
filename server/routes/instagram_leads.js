const express = require('express');
const { requireNumericParams } = require('../middleware/validateParams');
const router = express.Router();
const { query, queryOne, execute, getSetting, setSetting, logActivity } = require('../db');
const { formatInstagramUsername, sendInstagramDirectMessage, handleIncomingInstagramMessage } = require('../services/instagram_leads');
const { verifyMetaHmacSignature, persistWebhookOutboxEvent, computeBodyHash } = require('../middleware/webhookSecurity');
const { PROTECTED_SYSTEM_SETTINGS, isMaskedPlaceholder } = require('../services/cryptoVault');
const { DEFAULT_WORKSPACE_ID } = require('../services/requestContext');

router.get('/webhook', async (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const configuredToken = (await getSetting('INSTAGRAM_VERIFY_TOKEN', DEFAULT_WORKSPACE_ID)) || 'social_manager_ig_token';

  if (mode && token) {
    if (mode === 'subscribe' && token === configuredToken) {
      return res.status(200).send(challenge);
    }
    return res.sendStatus(403);
  }
  res.sendStatus(400);
});

router.post('/webhook', async (req, res) => {
  try {
    const body = req.body;
    if (req.query?.workspaceId || body?.workspaceId) {
      return res.status(403).json({ success: false, error: 'Client-supplied workspaceId override is not permitted on Meta webhooks.' });
    }

    const entry = body?.entry?.[0];
    const igPageId = entry?.id ? String(entry.id) : null;

    // Resolve owning workspace strictly by connected Instagram channel/account ID
    let ch = null;
    if (igPageId) {
      ch = await queryOne(
        `SELECT workspace_id FROM channels
         WHERE platform = 'instagram' AND status = 'active'
           AND (platform_id = $1 OR metadata->>'igUserId' = $1 OR metadata->>'pageId' = $1)
         LIMIT 1`,
        [igPageId]
      );
    }

    const wsId = ch?.workspace_id || DEFAULT_WORKSPACE_ID;
    const appSecret = await getSetting('META_APP_SECRET', wsId);
    const candidateSecrets = ch && wsId !== DEFAULT_WORKSPACE_ID
      ? [appSecret]
      : [appSecret, process.env.META_APP_SECRET];

    const sigCheck = verifyMetaHmacSignature(req, candidateSecrets);
    if (!sigCheck.valid) {
      return res.status(sigCheck.status || 401).json({ success: false, error: sigCheck.reason });
    }

    if (body?.object === 'instagram') {
      const hasChanges = Array.isArray(entry?.changes) && entry.changes.some((c) => ['comments', 'live_comments'].includes(String(c?.field || '').toLowerCase()));
      if (hasChanges) {
        if (!ch) {
          return res.status(200).json({ received: true, ignored: true, reason: 'unregistered_instagram_account' });
        }
        const commentId = entry.changes[0]?.value?.id || entry.changes[0]?.value?.comment_id || '';
        const replayKey = commentId ? `ig_comment_${wsId}_${commentId}` : `ig_comment_body_${computeBodyHash(req.rawBody, body)}`;
        const outbox = await persistWebhookOutboxEvent({
          workspaceId: wsId,
          provider: 'instagram_comment',
          eventType: 'comments',
          eventKey: replayKey,
          accountId: igPageId,
          headers: req.headers,
          payload: body
        });
        if (outbox.duplicate) {
          return res.status(200).json({ received: true, duplicate: true });
        }
        return res.status(200).send('EVENT_RECEIVED');
      }

      const messaging = entry?.messaging?.[0];
      const mid = messaging?.message?.mid || entry?.id || '';
      const replayKey = mid ? `ig_${mid}` : `ig_body_${computeBodyHash(req.rawBody, body)}`;

      const outbox = await persistWebhookOutboxEvent({
        workspaceId: wsId,
        provider: 'instagram',
        eventType: messaging?.message ? 'direct_message' : 'instagram_event',
        eventKey: replayKey,
        accountId: igPageId,
        headers: req.headers,
        payload: body
      });

      if (outbox.duplicate) {
        return res.status(200).json({ received: true, duplicate: true });
      }
      return res.status(200).send('EVENT_RECEIVED');
    }

    res.sendStatus(404);
  } catch (err) {
    console.error('[Instagram Inbound Webhook Error]:', err.message);
    res.status(500).send('ERROR');
  }
});

router.get('/leads', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { status, search } = req.query;
    let sql = 'SELECT * FROM instagram_leads WHERE workspace_id = $1';
    const params = [wsId];

    if (status && status !== 'all') {
      params.push(status);
      sql += ` AND status = $${params.length}`;
    }
    if (search) {
      params.push(`%${search}%`);
      const p = `$${params.length}`;
      sql += ` AND (ig_username ILIKE ${p} OR full_name ILIKE ${p} OR tags ILIKE ${p})`;
    }

    sql += ' ORDER BY COALESCE(last_interaction_at, created_at) DESC';
    const leads = await query(sql, params);
    res.json({ success: true, leads });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/leads', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { ig_username, full_name, source, status, tags, notes } = req.body;
    const cleanUsername = formatInstagramUsername(ig_username);
    if (!cleanUsername) {
      return res.status(400).json({ success: false, error: 'Valid Instagram username is required' });
    }

    const lead = await queryOne(
      `INSERT INTO instagram_leads (workspace_id, ig_username, full_name, source, status, tags, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (workspace_id, ig_username) DO UPDATE SET
         full_name = COALESCE(excluded.full_name, instagram_leads.full_name),
         status = COALESCE(excluded.status, instagram_leads.status),
         tags = COALESCE(excluded.tags, instagram_leads.tags),
         notes = COALESCE(excluded.notes, instagram_leads.notes),
         updated_at = NOW()
       RETURNING *`,
      [wsId, cleanUsername, full_name || `@${cleanUsername}`, source || 'manual', status || 'new', tags || 'lead', notes || null]
    );
    res.json({ success: true, lead });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/leads/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { full_name, status, tags, notes } = req.body;
    await execute(
      `UPDATE instagram_leads
       SET full_name = COALESCE($1, full_name), status = COALESCE($2, status), tags = COALESCE($3, tags), notes = COALESCE($4, notes), updated_at = NOW()
       WHERE id = $5 AND workspace_id = $6`,
      [full_name ?? null, status ?? null, tags ?? null, notes ?? null, Number(req.params.id), wsId]
    );
    res.json({ success: true, message: 'Lead updated successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/leads/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const lead = await queryOne('SELECT ig_username FROM instagram_leads WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), wsId]);
    if (lead) {
      await execute('DELETE FROM instagram_messages WHERE ig_username = $1 AND workspace_id = $2', [lead.ig_username, wsId]);
      await execute('DELETE FROM instagram_leads WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), wsId]);
    }
    res.json({ success: true, message: 'Lead and messages deleted' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/messages/:username', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const cleanUsername = formatInstagramUsername(req.params.username);
    const messages = await query(
      'SELECT * FROM instagram_messages WHERE workspace_id = $1 AND ig_username = $2 ORDER BY created_at ASC',
      [wsId, cleanUsername]
    );
    res.json({ success: true, messages });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/messages/send', async (req, res) => {
  try {
    const { username, text } = req.body;
    if (!username || !text) {
      return res.status(400).json({ success: false, error: 'Username and message text are required' });
    }
    const result = await sendInstagramDirectMessage(username, text, req.user.workspaceId);
    res.json({ success: true, result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/simulate', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { username, fullName, messageText } = req.body;
    if (!messageText) return res.status(400).json({ success: false, error: 'Message text is required' });

    const cleanUsername = formatInstagramUsername(username || 'lead_test');
    const result = await handleIncomingInstagramMessage({
      workspaceId: wsId,
      username: cleanUsername,
      fullName: fullName || 'Interested Follower',
      text: messageText,
      source: 'simulator'
    });

    const history = await query(
      'SELECT * FROM instagram_messages WHERE workspace_id = $1 AND ig_username = $2 ORDER BY created_at DESC LIMIT 10',
      [wsId, cleanUsername]
    );
    res.json({ success: true, botAction: result?.type || 'received', reply: result?.reply || null, history: history.reverse() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/broadcast', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { template, targetStatus, targetTag } = req.body;
    if (!template || !template.trim()) return res.status(400).json({ success: false, error: 'Message template is required' });

    let sql = 'SELECT * FROM instagram_leads WHERE workspace_id = $1';
    const params = [wsId];
    if (targetStatus && targetStatus !== 'all') {
      params.push(targetStatus);
      sql += ` AND status = $${params.length}`;
    }
    if (targetTag && targetTag.trim()) {
      params.push(`%${targetTag.trim()}%`);
      sql += ` AND tags ILIKE $${params.length}`;
    }

    const targets = await query(sql, params);
    let sentCount = 0;
    for (const lead of targets) {
      const personalized = template
        .replace(/\{name\}/gi, lead.full_name || `@${lead.ig_username}`)
        .replace(/\{username\}/gi, `@${lead.ig_username}`);
      try {
        await sendInstagramDirectMessage(lead.ig_username, personalized, wsId);
        sentCount++;
      } catch {}
    }

    await logActivity('instagram', 'instagram_broadcast', 'success', `Sent Instagram broadcast to ${sentCount} leads`, wsId);
    res.json({ success: true, count: sentCount });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/settings', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    res.json({
      success: true,
      settings: {
        INSTAGRAM_AUTO_REPLY_ENABLED: (await getSetting('INSTAGRAM_AUTO_REPLY_ENABLED', wsId)) || '1',
        INSTAGRAM_HUMAN_HELP_NAME: (await getSetting('INSTAGRAM_HUMAN_HELP_NAME', wsId)) || 'Support Manager',
        INSTAGRAM_HUMAN_HELP_PHONE: (await getSetting('INSTAGRAM_HUMAN_HELP_PHONE', wsId)) || '',
        INSTAGRAM_HUMAN_HELP_EMAIL: (await getSetting('INSTAGRAM_HUMAN_HELP_EMAIL', wsId)) || '',
        INSTAGRAM_HUMAN_HELP_HANDLE: (await getSetting('INSTAGRAM_HUMAN_HELP_HANDLE', wsId)) || '',
        INSTAGRAM_WELCOME_MESSAGE: (await getSetting('INSTAGRAM_WELCOME_MESSAGE', wsId)) || 'Hey {name}! How can we help you today?',
        INSTAGRAM_KNOWLEDGE_BASE: (await getSetting('INSTAGRAM_KNOWLEDGE_BASE', wsId)) || '',
        INSTAGRAM_VERIFY_TOKEN: (await getSetting('INSTAGRAM_VERIFY_TOKEN', wsId)) || 'social_manager_ig_token'
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/settings', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const allowedKeys = [
      'INSTAGRAM_AUTO_REPLY_ENABLED', 'INSTAGRAM_HUMAN_HELP_NAME', 'INSTAGRAM_HUMAN_HELP_PHONE',
      'INSTAGRAM_HUMAN_HELP_EMAIL', 'INSTAGRAM_HUMAN_HELP_HANDLE', 'INSTAGRAM_WELCOME_MESSAGE',
      'INSTAGRAM_KNOWLEDGE_BASE', 'INSTAGRAM_VERIFY_TOKEN'
    ];
    for (const key of allowedKeys) {
      const val = req.body[key];
      if (val !== undefined && !PROTECTED_SYSTEM_SETTINGS.has(key) && !isMaskedPlaceholder(val)) {
        await setSetting(key, val, wsId);
      }
    }
    await logActivity('instagram', 'settings_update', 'success', 'Updated Instagram settings', wsId);
    res.json({ success: true, message: 'Instagram settings saved successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
