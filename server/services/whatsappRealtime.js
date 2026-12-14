const { EventEmitter } = require('node:events');
const { getPool } = require('../config/postgres');
const { getCurrentWorkspaceId } = require('./requestContext');

const CHANNEL_NAME = 'whatsapp_realtime';
const emitter = new EventEmitter();
emitter.setMaxListeners(200);

// Map<workspaceId, Set<http.ServerResponse>>
const sseClientsByWorkspace = new Map();
let pgListenerClient = null;
let pgListenerPromise = null;

function broadcastLocal(eventPayload) {
  if (!eventPayload || !eventPayload.workspaceId) return;
  const wsKey = String(eventPayload.workspaceId);

  emitter.emit(wsKey, eventPayload);

  const clients = sseClientsByWorkspace.get(wsKey);
  if (!clients || clients.size === 0) return;

  const dataLine = `event: ${eventPayload.type}\ndata: ${JSON.stringify(eventPayload)}\n\n`;
  for (const res of clients) {
    try {
      res.write(dataLine);
    } catch {
      clients.delete(res);
    }
  }
}

async function ensurePgRealtimeListener() {
  if (pgListenerClient) return;
  if (pgListenerPromise) return pgListenerPromise;

  pgListenerPromise = (async () => {
    try {
      const client = await getPool().connect();
      client.on('notification', (msg) => {
        if (msg.channel !== CHANNEL_NAME || !msg.payload) return;
        try {
          const parsed = JSON.parse(msg.payload);
          if (parsed && parsed.__sourcePid !== process.pid) {
            broadcastLocal(parsed);
          }
        } catch {}
      });
      client.on('error', () => {
        try { client.release(true); } catch {}
        pgListenerClient = null;
        pgListenerPromise = null;
      });
      await client.query(`LISTEN ${CHANNEL_NAME}`);
      pgListenerClient = client;
    } catch {
      pgListenerClient = null;
      pgListenerPromise = null;
    }
  })();

  return pgListenerPromise;
}

/**
 * Publishes a workspace-scoped WhatsApp real-time event to local SSE subscribers
 * and notifies separate processes (e.g., standalone worker -> API SSE clients).
 */
async function publishWhatsAppRealtimeEvent(type, data = {}, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId || data.workspaceId);
  if (!wsId) return;

  const payload = {
    type,
    workspaceId: String(wsId),
    ts: new Date().toISOString(),
    __sourcePid: process.pid,
    ...data
  };

  broadcastLocal(payload);

  // Bridge cross-process notifications via PostgreSQL NOTIFY when payload stays well under 8KB
  try {
    const serialized = JSON.stringify(payload);
    if (serialized.length < 7500) {
      await getPool().query('SELECT pg_notify($1, $2)', [CHANNEL_NAME, serialized]);
    }
  } catch {
    // Non-blocking: local SSE already received the event
  }
}

function subscribeWhatsAppSseClient(workspaceId, res) {
  const wsKey = String(workspaceId);
  ensurePgRealtimeListener().catch(() => {});

  if (!sseClientsByWorkspace.has(wsKey)) {
    sseClientsByWorkspace.set(wsKey, new Set());
  }
  const set = sseClientsByWorkspace.get(wsKey);
  set.add(res);

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(heartbeat);
      set.delete(res);
    }
  }, 25000);

  return () => {
    clearInterval(heartbeat);
    set.delete(res);
    if (set.size === 0) {
      sseClientsByWorkspace.delete(wsKey);
    }
    if (getRealtimeSubscriberCount() === 0 && pgListenerClient) {
      const client = pgListenerClient;
      pgListenerClient = null;
      pgListenerPromise = null;
      client.query(`UNLISTEN ${CHANNEL_NAME}`).catch(() => {}).finally(() => {
        try { client.release(); } catch {}
      });
    }
  };
}

function getRealtimeSubscriberCount(workspaceId = null) {
  if (workspaceId) {
    return sseClientsByWorkspace.get(String(workspaceId))?.size || 0;
  }
  let total = 0;
  for (const s of sseClientsByWorkspace.values()) total += s.size;
  return total;
}

module.exports = {
  publishWhatsAppRealtimeEvent,
  subscribeWhatsAppSseClient,
  getRealtimeSubscriberCount,
  whatsappRealtimeEmitter: emitter
};
