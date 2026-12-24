const express = require('express');
const router = express.Router();
const { query, queryOne, execute, logActivity, decryptChannelRow } = require('../db');
const { replyToYouTubeComment } = require('../services/youtube');
const { replyToInstagramComment } = require('../services/instagram');
const { replyToFacebookComment } = require('../services/commentAgent/platforms/facebookAdapter');

router.get('/', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { platform, filter } = req.query;

    let sql = 'SELECT * FROM comments WHERE workspace_id = $1';
    const params = [wsId];

    if (platform && platform !== 'all') {
      params.push(platform);
      sql += ` AND platform = $${params.length}`;
    }

    if (filter === 'unreplied') {
      sql += ' AND replied = 0';
    } else if (filter === 'replied') {
      sql += ' AND replied = 1';
    }

    sql += ' ORDER BY published_at DESC NULLS LAST LIMIT 100';
    const comments = await query(sql, params);
    res.json({ success: true, comments });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/:id/reply', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { id } = req.params;
    const { text } = req.body;

    if (!text || !text.trim()) {
      return res.status(400).json({ success: false, error: 'Reply text is required' });
    }

    const comment = await queryOne('SELECT * FROM comments WHERE id = $1 AND workspace_id = $2', [id, wsId]);
    if (!comment) {
      return res.status(404).json({ success: false, error: 'Comment not found' });
    }

    const channel = decryptChannelRow(
      await queryOne('SELECT * FROM channels WHERE id = $1 AND workspace_id = $2', [comment.channel_id, wsId])
    );
    if (!channel) {
      return res.status(404).json({ success: false, error: 'Channel not found' });
    }

    if (channel.platform === 'youtube') {
      await replyToYouTubeComment(channel.access_token, comment.id, text.trim());
    } else if (channel.platform === 'instagram') {
      await replyToInstagramComment(channel.access_token, comment.id, text.trim());
    } else if (channel.platform === 'facebook') {
      const reply = await replyToFacebookComment({
        channel,
        postId: comment.video_or_post_id,
        platformCommentId: comment.id,
        replyText: text.trim()
      });
      if (!reply.replied) {
        return res.status(502).json({ success: false, error: 'Facebook has not confirmed the reply yet. Check the post before replying again.' });
      }
    } else {
      return res.status(400).json({ success: false, error: `Replying to comments is not supported on ${channel.platform}.` });
    }

    await execute(
      'UPDATE comments SET replied = 1, reply_text = $1 WHERE id = $2 AND workspace_id = $3',
      [text.trim(), id, wsId]
    );

    await logActivity(channel.platform, 'comment_reply', 'success', `Manually replied to ${comment.author_name}`, wsId);
    res.json({ success: true, message: 'Reply posted successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
