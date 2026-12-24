const express = require('express');
const { requireNumericParams } = require('../middleware/validateParams');
const router = express.Router();
const { query, queryOne, execute, logActivity } = require('../db');
const { polishReplyWithAi } = require('../services/ai');

function matchRule(commentText, rule) {
  if (!rule.is_active) return false;
  const text = (commentText || '').trim().toLowerCase();
  const keywords = (rule.keywords || '')
    .split(',')
    .map(k => k.trim().toLowerCase())
    .filter(Boolean);
  if (keywords.length === 0) return false;

  switch (rule.trigger_type) {
    case 'exact':
      return keywords.some(k => text === k);
    case 'starts_with':
      return keywords.some(k => text.startsWith(k));
    case 'regex':
      return keywords.some(k => {
        try { return new RegExp(k, 'i').test(commentText || ''); } catch { return false; }
      });
    case 'contains':
    default:
      return keywords.some(k => text.includes(k));
  }
}

router.get('/', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const rules = await query('SELECT * FROM rules WHERE workspace_id = $1 ORDER BY created_at DESC', [wsId]);
    res.json({ success: true, rules });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const {
      name,
      platform = 'all',
      trigger_type = 'contains',
      keywords,
      reply_template,
      use_ai_polish = 0,
      ai_prompt = '',
      cooldown_seconds = 60
    } = req.body;

    if (!name || !keywords || !reply_template) {
      return res.status(400).json({ success: false, error: 'Name, keywords, and reply template are required.' });
    }

    const row = await queryOne(
      `INSERT INTO rules (
        workspace_id, name, platform, trigger_type, keywords, reply_template,
        use_ai_polish, ai_prompt, cooldown_seconds, is_active
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1)
      RETURNING id`,
      [
        wsId,
        name.trim(),
        platform,
        trigger_type,
        keywords.trim(),
        reply_template.trim(),
        use_ai_polish ? 1 : 0,
        ai_prompt ? ai_prompt.trim() : '',
        Number(cooldown_seconds) || 60
      ]
    );

    await logActivity(platform, 'rule_created', 'success', `Created auto-reply rule "${name}"`, wsId);
    res.json({ success: true, ruleId: Number(row.id) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { id } = req.params;
    const { name, platform, trigger_type, keywords, reply_template, use_ai_polish, ai_prompt, cooldown_seconds, is_active } = req.body;

    const existing = await queryOne('SELECT * FROM rules WHERE id = $1 AND workspace_id = $2', [Number(id), wsId]);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Rule not found' });
    }

    await execute(
      `UPDATE rules SET
        name = COALESCE($1, name),
        platform = COALESCE($2, platform),
        trigger_type = COALESCE($3, trigger_type),
        keywords = COALESCE($4, keywords),
        reply_template = COALESCE($5, reply_template),
        use_ai_polish = COALESCE($6, use_ai_polish),
        ai_prompt = COALESCE($7, ai_prompt),
        cooldown_seconds = COALESCE($8, cooldown_seconds),
        is_active = COALESCE($9, is_active),
        updated_at = NOW()
      WHERE id = $10 AND workspace_id = $11`,
      [
        name !== undefined ? name.trim() : null,
        platform ?? null,
        trigger_type ?? null,
        keywords !== undefined ? keywords.trim() : null,
        reply_template !== undefined ? reply_template.trim() : null,
        use_ai_polish !== undefined ? (use_ai_polish ? 1 : 0) : null,
        ai_prompt !== undefined ? ai_prompt.trim() : null,
        cooldown_seconds !== undefined ? Number(cooldown_seconds) : null,
        is_active !== undefined ? (is_active ? 1 : 0) : null,
        Number(id),
        wsId
      ]
    );

    res.json({ success: true, message: 'Rule updated' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const info = await execute('DELETE FROM rules WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), wsId]);
    if (info.rowCount === 0) {
      return res.status(404).json({ success: false, error: 'Rule not found' });
    }
    res.json({ success: true, message: 'Rule deleted' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/test', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { text, platform = 'all', author_name = 'Alex' } = req.body;
    if (!text) {
      return res.status(400).json({ success: false, error: 'Please provide test comment text' });
    }

    const rules = await query(
      `SELECT * FROM rules WHERE workspace_id = $1 AND is_active = 1 AND (platform = 'all' OR platform = $2)`,
      [wsId, platform]
    );

    for (const rule of rules) {
      if (matchRule(text, rule)) {
        const reply = rule.reply_template.replace(/\{name\}/gi, author_name);
        let aiPolished = null;
        if (rule.use_ai_polish) {
          aiPolished = await polishReplyWithAi(reply, text, rule.ai_prompt);
        }
        return res.json({
          success: true,
          matched: true,
          ruleName: rule.name,
          rawReply: reply,
          aiPolishedReply: aiPolished || reply
        });
      }
    }

    res.json({ success: true, matched: false, message: 'No rules matched that comment' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
