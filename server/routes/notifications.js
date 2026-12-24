const express = require('express');
const { requireNumericParams } = require('../middleware/validateParams');
const router = express.Router();
const { query, queryOne, execute, createNotification } = require('../db');

router.get('/', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { category, is_read, limit = 50, offset = 0 } = req.query;

    let sql = 'SELECT * FROM notifications WHERE workspace_id = $1';
    const params = [wsId];

    if (category && category !== 'all') {
      params.push(category);
      sql += ` AND category = $${params.length}`;
    }

    if (is_read !== undefined && is_read !== '') {
      params.push(is_read === 'true' || is_read === '1' ? 1 : 0);
      sql += ` AND is_read = $${params.length}`;
    }

    params.push(Number(limit), Number(offset));
    sql += ` ORDER BY created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`;

    const notifications = await query(sql, params);
    const unreadCount = (await queryOne('SELECT COUNT(*)::int AS count FROM notifications WHERE workspace_id = $1 AND is_read = 0', [wsId]))?.count || 0;
    const totalCount = (await queryOne('SELECT COUNT(*)::int AS count FROM notifications WHERE workspace_id = $1', [wsId]))?.count || 0;

    res.json({ success: true, notifications, unreadCount, totalCount });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.patch('/:id/read', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const id = Number(req.params.id);
    const { is_read = 1 } = req.body;

    const updated = await queryOne(
      'UPDATE notifications SET is_read = $1 WHERE id = $2 AND workspace_id = $3 RETURNING *',
      [Number(is_read) ? 1 : 0, id, wsId]
    );
    if (!updated) return res.status(404).json({ success: false, error: 'Notification not found' });

    const unreadCount = (await queryOne('SELECT COUNT(*)::int AS count FROM notifications WHERE workspace_id = $1 AND is_read = 0', [wsId]))?.count || 0;
    res.json({ success: true, notification: updated, unreadCount });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/mark-all-read', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    await execute('UPDATE notifications SET is_read = 1 WHERE workspace_id = $1 AND is_read = 0', [wsId]);
    res.json({ success: true, message: 'All notifications marked as read', unreadCount: 0 });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/:id', requireNumericParams('id'), async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const info = await execute('DELETE FROM notifications WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), wsId]);
    if (info.rowCount === 0) return res.status(404).json({ success: false, error: 'Notification not found' });
    const unreadCount = (await queryOne('SELECT COUNT(*)::int AS count FROM notifications WHERE workspace_id = $1 AND is_read = 0', [wsId]))?.count || 0;
    res.json({ success: true, message: 'Notification deleted', unreadCount });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { only_read } = req.query;
    if (only_read === 'true' || only_read === '1') {
      await execute('DELETE FROM notifications WHERE workspace_id = $1 AND is_read = 1', [wsId]);
    } else {
      await execute('DELETE FROM notifications WHERE workspace_id = $1', [wsId]);
    }
    const unreadCount = (await queryOne('SELECT COUNT(*)::int AS count FROM notifications WHERE workspace_id = $1 AND is_read = 0', [wsId]))?.count || 0;
    res.json({ success: true, message: 'Notifications cleared', unreadCount });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/test', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { title = 'Test In-App Notification', message = 'This is a live test notification generated inside SocialManager.', category = 'system', level = 'info', linkTab = 'overview' } = req.body;
    const notifId = await createNotification(title, message, category, level, linkTab, null, null, wsId);
    res.json({ success: true, id: notifId });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
