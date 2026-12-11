const express = require('express');
const router = express.Router();
const {
  MissionError,
  createMission,
  runMissionCycle,
  approveMissionPlan,
  pauseMission,
  resumeMission,
  cancelMission,
  submitMissionInput,
  replanMission,
  listMissions,
  getMissionTasks,
  getMissionEvents,
  getMissionDetails,
  getRelevantMissionMemories
} = require('../services/missionEngine');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getActor(req) {
  return req.user || {
    id: 'anonymous',
    workspaceId: req.workspaceId,
    role: 'viewer',
    authType: 'jwt'
  };
}

function sendMissionError(res, err) {
  if (err instanceof MissionError) {
    return res.status(err.statusCode).json({
      success: false,
      code: err.code,
      error: err.message,
      ...(err.details ? { details: err.details } : {})
    });
  }
  const msg = String(err?.message || 'Mission operation failed');
  const status = err?.statusCode || (msg.includes('Forbidden') ? 403 : 500);
  return res.status(status).json({ success: false, error: msg });
}

function ensureValidMissionId(req, res, next) {
  if (!UUID_RE.test(String(req.params.id || ''))) {
    return res.status(400).json({ success: false, code: 'INVALID_ID', error: 'Invalid mission ID format.' });
  }
  return next();
}

// GET /api/missions/memories
router.get('/memories', async (req, res) => {
  try {
    const actor = getActor(req);
    const memories = await getRelevantMissionMemories(
      actor.workspaceId,
      String(req.query.q || ''),
      Number(req.query.limit || 12)
    );
    return res.json({ success: true, memories });
  } catch (err) {
    return sendMissionError(res, err);
  }
});

// POST /api/missions
router.post('/', async (req, res) => {
  try {
    const actor = getActor(req);
    const {
      objective,
      title,
      executionMode = 'AUTONOMOUS',
      priority = 5,
      budgetOverrides = {},
      userAnswers = {},
      executeSynchronously = false
    } = req.body || {};

    const created = await createMission({
      objective,
      title,
      executionMode,
      actor,
      priority,
      budgetOverrides,
      userAnswers,
      autoEnqueue: !executeSynchronously
    });

    if (executeSynchronously) {
      const details = await runMissionCycle(created.id, actor.workspaceId, { actor });
      return res.status(201).json({ success: true, ...details });
    }

    const details = await getMissionDetails(created.id, actor.workspaceId);
    return res.status(201).json({ success: true, ...details });
  } catch (err) {
    return sendMissionError(res, err);
  }
});

// GET /api/missions
router.get('/', async (req, res) => {
  try {
    const actor = getActor(req);
    const status = req.query.status ? String(req.query.status) : null;
    const limit = req.query.limit ? Number(req.query.limit) : 30;
    const missions = await listMissions(actor.workspaceId, { status, limit });
    return res.json({ success: true, missions });
  } catch (err) {
    return sendMissionError(res, err);
  }
});

// GET /api/missions/:id
router.get('/:id', ensureValidMissionId, async (req, res) => {
  try {
    const actor = getActor(req);
    const details = await getMissionDetails(req.params.id, actor.workspaceId);
    if (!details) {
      return res.status(404).json({ success: false, error: 'Mission not found in workspace.' });
    }
    return res.json({ success: true, ...details });
  } catch (err) {
    return sendMissionError(res, err);
  }
});

// GET /api/missions/:id/tasks
router.get('/:id/tasks', ensureValidMissionId, async (req, res) => {
  try {
    const actor = getActor(req);
    const details = await getMissionDetails(req.params.id, actor.workspaceId);
    if (!details) {
      return res.status(404).json({ success: false, error: 'Mission not found in workspace.' });
    }
    const tasks = await getMissionTasks(req.params.id, actor.workspaceId);
    return res.json({ success: true, missionId: req.params.id, tasks });
  } catch (err) {
    return sendMissionError(res, err);
  }
});

// GET /api/missions/:id/events
router.get('/:id/events', ensureValidMissionId, async (req, res) => {
  try {
    const actor = getActor(req);
    const details = await getMissionDetails(req.params.id, actor.workspaceId);
    if (!details) {
      return res.status(404).json({ success: false, error: 'Mission not found in workspace.' });
    }
    const events = await getMissionEvents(req.params.id, actor.workspaceId, Number(req.query.limit || 120));
    return res.json({ success: true, missionId: req.params.id, events });
  } catch (err) {
    return sendMissionError(res, err);
  }
});

// POST /api/missions/:id/approve-plan
router.post('/:id/approve-plan', ensureValidMissionId, async (req, res) => {
  try {
    const actor = getActor(req);
    const { taskIds = null, autoResume = true, executeSynchronously = false } = req.body || {};
    const result = await approveMissionPlan(req.params.id, actor, {
      taskIds,
      autoResume,
      enqueue: !executeSynchronously
    });
    if (executeSynchronously && autoResume) {
      const details = await runMissionCycle(req.params.id, actor.workspaceId, { actor });
      return res.json({ success: true, ...details });
    }
    return res.json({ success: true, ...result });
  } catch (err) {
    return sendMissionError(res, err);
  }
});

// POST /api/missions/:id/pause
router.post('/:id/pause', ensureValidMissionId, async (req, res) => {
  try {
    const actor = getActor(req);
    const result = await pauseMission(req.params.id, actor);
    return res.json({ success: true, ...result });
  } catch (err) {
    return sendMissionError(res, err);
  }
});

// POST /api/missions/:id/resume
router.post('/:id/resume', ensureValidMissionId, async (req, res) => {
  try {
    const actor = getActor(req);
    const { executeSynchronously = false } = req.body || {};
    const result = await resumeMission(req.params.id, actor, { enqueue: !executeSynchronously });
    if (executeSynchronously) {
      const details = await runMissionCycle(req.params.id, actor.workspaceId, { actor });
      return res.json({ success: true, ...details });
    }
    return res.json({ success: true, ...result });
  } catch (err) {
    return sendMissionError(res, err);
  }
});

// POST /api/missions/:id/cancel
router.post('/:id/cancel', ensureValidMissionId, async (req, res) => {
  try {
    const actor = getActor(req);
    const result = await cancelMission(req.params.id, actor);
    return res.json({ success: true, ...result });
  } catch (err) {
    return sendMissionError(res, err);
  }
});

// POST /api/missions/:id/replan
router.post('/:id/replan', ensureValidMissionId, async (req, res) => {
  try {
    const actor = getActor(req);
    const { instructions = '', executeSynchronously = false } = req.body || {};
    const result = await replanMission(req.params.id, actor, {
      instructions,
      enqueue: !executeSynchronously
    });
    if (executeSynchronously) {
      const details = await runMissionCycle(req.params.id, actor.workspaceId, { actor });
      return res.json({ success: true, ...details });
    }
    return res.json({ success: true, ...result });
  } catch (err) {
    return sendMissionError(res, err);
  }
});

// POST /api/missions/:id/input
router.post('/:id/input', ensureValidMissionId, async (req, res) => {
  try {
    const actor = getActor(req);
    const { answers = {}, executeSynchronously = false } = req.body || {};
    const result = await submitMissionInput(req.params.id, actor, answers, {
      enqueue: !executeSynchronously
    });
    if (executeSynchronously) {
      const details = await runMissionCycle(req.params.id, actor.workspaceId, { actor });
      return res.json({ success: true, ...details });
    }
    return res.json({ success: true, ...result });
  } catch (err) {
    return sendMissionError(res, err);
  }
});

module.exports = router;
