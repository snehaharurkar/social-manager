const express = require('express');
const { requireNumericParams } = require('../middleware/validateParams');
const router = express.Router();
const { query, queryOne, execute, getSetting, setSetting, logActivity } = require('../db');

router.get('/knowledge', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { category = 'all' } = req.query;
    const items = category !== 'all'
      ? await query('SELECT * FROM brand_knowledge WHERE workspace_id = $1 AND category = $2 ORDER BY id DESC', [wsId, category])
      : await query('SELECT * FROM brand_knowledge WHERE workspace_id = $1 ORDER BY id DESC', [wsId]);

    const brandVoice = {
      brandName: (await getSetting('BRAND_NAME', wsId)) || 'SocialManager',
      brandDescription: (await getSetting('BRAND_DESCRIPTION', wsId)) || '',
      brandTone: (await getSetting('BRAND_TONE', wsId)) || 'warm, helpful, professional',
      restrictedTopics: (await getSetting('BRAND_RESTRICTED_TOPICS', wsId)) || '',
      humanEscalationName: (await getSetting('BRAND_ESCALATION_NAME', wsId)) || 'Support Manager',
      humanEscalationPhone: (await getSetting('BRAND_ESCALATION_PHONE', wsId)) || '',
      humanEscalationEmail: (await getSetting('BRAND_ESCALATION_EMAIL', wsId)) || ''
    };

    res.json({ success: true, items, brandVoice });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/knowledge', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { title, category = 'faq', content, tags = '' } = req.body;
    if (!title || !content) {
      return res.status(400).json({ success: false, error: 'Title and content are required' });
    }

    const newItem = await queryOne(
      `INSERT INTO brand_knowledge (workspace_id, title, category, content, tags)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [wsId, title.trim(), category.trim(), content.trim(), tags ? tags.trim() : '']
    );
    await logActivity('brand', 'knowledge_created', 'success', `Created knowledge entry: "${title}"`, wsId);
    res.json({ success: true, item: newItem });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/knowledge/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const id = Number(req.params.id);
    const { title, category, content, tags, is_active } = req.body;

    const updated = await queryOne(
      `UPDATE brand_knowledge
       SET title = COALESCE($1, title),
           category = COALESCE($2, category),
           content = COALESCE($3, content),
           tags = COALESCE($4, tags),
           is_active = COALESCE($5, is_active),
           updated_at = NOW()
       WHERE id = $6 AND workspace_id = $7
       RETURNING *`,
      [title ?? null, category ?? null, content ?? null, tags ?? null, is_active !== undefined ? Number(is_active) : null, id, wsId]
    );
    if (!updated) return res.status(404).json({ success: false, error: 'Knowledge entry not found' });
    res.json({ success: true, item: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/knowledge/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const id = Number(req.params.id);
    const info = await execute('DELETE FROM brand_knowledge WHERE id = $1 AND workspace_id = $2', [id, wsId]);
    if (info.rowCount === 0) return res.status(404).json({ success: false, error: 'Knowledge entry not found' });
    await logActivity('brand', 'knowledge_deleted', 'success', `Deleted knowledge entry ID ${id}`, wsId);
    res.json({ success: true, message: 'Knowledge entry deleted' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/voice', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const brandVoice = {
      brandName: (await getSetting('BRAND_NAME', wsId)) || 'SocialManager',
      brandDescription: (await getSetting('BRAND_DESCRIPTION', wsId)) || '',
      brandTone: (await getSetting('BRAND_TONE', wsId)) || 'warm, helpful, professional',
      restrictedTopics: (await getSetting('BRAND_RESTRICTED_TOPICS', wsId)) || '',
      humanEscalationName: (await getSetting('BRAND_ESCALATION_NAME', wsId)) || 'Support Manager',
      humanEscalationPhone: (await getSetting('BRAND_ESCALATION_PHONE', wsId)) || '',
      humanEscalationEmail: (await getSetting('BRAND_ESCALATION_EMAIL', wsId)) || ''
    };
    res.json({ success: true, brandVoice });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/voice', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { brandName, brandDescription, brandTone, restrictedTopics, humanEscalationName, humanEscalationPhone, humanEscalationEmail } = req.body;
    if (brandName) await setSetting('BRAND_NAME', brandName.trim(), wsId);
    if (brandDescription) await setSetting('BRAND_DESCRIPTION', brandDescription.trim(), wsId);
    if (brandTone) await setSetting('BRAND_TONE', brandTone.trim(), wsId);
    if (restrictedTopics !== undefined) await setSetting('BRAND_RESTRICTED_TOPICS', restrictedTopics.trim(), wsId);
    if (humanEscalationName) await setSetting('BRAND_ESCALATION_NAME', humanEscalationName.trim(), wsId);
    if (humanEscalationPhone) await setSetting('BRAND_ESCALATION_PHONE', humanEscalationPhone.trim(), wsId);
    if (humanEscalationEmail) await setSetting('BRAND_ESCALATION_EMAIL', humanEscalationEmail.trim(), wsId);
    await logActivity('brand', 'voice_updated', 'success', 'Updated global brand voice configuration', wsId);
    res.json({ success: true, message: 'Brand voice settings saved' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
