/**
 * Ask Claude chat panel API.
 *   GET  /api/assistant/settings                      model, effort, whether the API key is set
 *   PUT  /api/assistant/settings                      admin: change model / effort
 *   GET  /api/assistant/conversations                 this user's chats
 *   GET  /api/assistant/conversations/:id             one chat (display form)
 *   POST /api/assistant/chat                          { conversationId?, message } -> SSE stream
 *   POST /api/assistant/conversations/:id/actions/:actionId  { decision: approve|decline } -> SSE stream
 *   POST /api/assistant/conversations/:id/stop        stop the answer being written
 *
 * SSE events (one JSON object per `data:` line): conversation, text, tool_start, tool_result,
 * confirm, action_status, awaiting_confirmation, notice, error, done.
 */
const express = require('express');
const { createAssistantService, AssistantError } = require('../services/assistant/chat');

function createAssistantRouter(service = createAssistantService()) {
  const router = express.Router();

  function sendError(res, err) {
    const status = err instanceof AssistantError ? err.statusCode : Number(err?.statusCode) || 500;
    res.status(status).json({ success: false, code: err?.code || 'ERROR', error: friendlyError(err) });
  }

  function friendlyError(err) {
    const msg = String(err?.message || 'Something went wrong');
    if (err?.code === 'AUTH_ERROR' && !/Settings/.test(msg)) return 'The Anthropic API key was rejected. Check it in Settings > AI.';
    if (err?.code === 'RATE_LIMITED') return 'The Claude API is busy (rate limited). Try again in a minute.';
    if (err?.code === 'ABORTED') return 'Stopped.';
    return msg;
  }

  /** Runs fn(emit) and streams its events as Server-Sent Events. */
  async function streamEvents(res, fn) {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    const emit = (event) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    const keepAlive = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) res.write(': keep-alive\n\n');
    }, 15000);
    try {
      await fn(emit);
    } catch (err) {
      emit({ type: 'error', code: err?.code || 'ERROR', message: friendlyError(err) });
    } finally {
      clearInterval(keepAlive);
      if (!res.writableEnded) res.end();
    }
  }

  router.get('/settings', async (req, res) => {
    try {
      res.json({ success: true, settings: await service.getSettings(req.user.workspaceId) });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.put('/settings', async (req, res) => {
    try {
      const { model, effort } = req.body || {};
      res.json({ success: true, settings: await service.saveSettings(req.user.workspaceId, req.user, { model, effort }) });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.get('/conversations', async (req, res) => {
    try {
      res.json({ success: true, conversations: await service.listConversations(req.user.workspaceId, req.user) });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.get('/conversations/:id', async (req, res) => {
    try {
      res.json({ success: true, ...(await service.getConversation(req.user.workspaceId, req.user, req.params.id)) });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.post('/chat', async (req, res) => {
    const { conversationId = null, message } = req.body || {};
    if (!String(message || '').trim()) return sendError(res, new AssistantError('Type a message first.'));
    return streamEvents(res, (emit) =>
      service.sendMessage({ workspaceId: req.user.workspaceId, user: req.user, conversationId, text: message, emit })
    );
  });

  router.post('/conversations/:id/actions/:actionId', async (req, res) => {
    const decision = String(req.body?.decision || '');
    return streamEvents(res, (emit) =>
      service.decideAction({
        workspaceId: req.user.workspaceId,
        user: req.user,
        conversationId: req.params.id,
        actionId: req.params.actionId,
        decision,
        emit
      })
    );
  });

  router.post('/conversations/:id/stop', async (req, res) => {
    try {
      res.json({ success: true, ...(await service.stop(req.user.workspaceId, req.user, req.params.id)) });
    } catch (err) {
      sendError(res, err);
    }
  });

  return router;
}

const router = createAssistantRouter();
router.createAssistantRouter = createAssistantRouter;
module.exports = router;
