const path = require('node:path');
const fs = require('node:fs');
const qrcode = require('qrcode');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');

const sessions = new Map(); // accountId -> { sock, qrCode, status, user, sessionDir }
let onIncomingMessageCallback = null;

const legacySessionDir = path.join(__dirname, '../../whatsapp_session');
const multiSessionRoot = path.join(__dirname, '../../whatsapp_sessions');
if (!fs.existsSync(multiSessionRoot)) {
  fs.mkdirSync(multiSessionRoot, { recursive: true });
}

function getSessionDir(accountId = 'wa_default') {
  const safeId = String(accountId || 'wa_default').replace(/[^a-zA-Z0-9_-]/g, '_');
  if (safeId === 'wa_default' || safeId === 'default') {
    if (!fs.existsSync(legacySessionDir)) {
      fs.mkdirSync(legacySessionDir, { recursive: true });
    }
    return legacySessionDir;
  }
  const dir = path.join(multiSessionRoot, safeId);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function getOrCreateSession(accountId = 'wa_default') {
  const key = String(accountId || 'wa_default');
  if (!sessions.has(key)) {
    sessions.set(key, {
      accountId: key,
      sock: null,
      qrCode: null,
      status: 'disconnected', // 'disconnected' | 'connecting' | 'scan_qr' | 'connected'
      user: null,
      sessionDir: getSessionDir(key)
    });
  }
  return sessions.get(key);
}

function setIncomingMessageCallback(cb) {
  onIncomingMessageCallback = cb;
}

function getStatus(accountId = 'wa_default') {
  const s = getOrCreateSession(accountId);
  return {
    accountId: s.accountId,
    status: s.status,
    qrCode: s.qrCode,
    user: s.user
  };
}

function listAllSessionStatuses() {
  const out = {};
  for (const [id, s] of sessions.entries()) {
    out[id] = {
      accountId: id,
      status: s.status,
      qrCode: s.qrCode,
      user: s.user
    };
  }
  return out;
}

async function startWhatsAppWeb(accountId = 'wa_default') {
  const session = getOrCreateSession(accountId);
  if (session.status === 'connected' && session.sock) {
    return getStatus(accountId);
  }

  session.status = 'connecting';
  session.qrCode = null;
  session.sessionDir = getSessionDir(accountId);

  try {
    const { state, saveCreds } = await useMultiFileAuthState(session.sessionDir);
    const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: [2, 3000, 1015901307] }));

    const sock = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      logger: pino({ level: 'silent' }),
      browser: [`SocialManager-${accountId.slice(0, 12)}`, 'Chrome', '1.0.0']
    });
    session.sock = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        session.status = 'scan_qr';
        try {
          session.qrCode = await qrcode.toDataURL(qr, { scale: 6, margin: 2 });
          console.log(`[WhatsApp Web:${accountId}] New QR Code generated`);
        } catch (err) {
          console.error(`[WhatsApp QR Error:${accountId}]:`, err);
        }
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        console.log(`[WhatsApp Web:${accountId}] Closed (code: ${statusCode}). Reconnect: ${shouldReconnect}`);

        session.status = 'disconnected';
        session.qrCode = null;
        session.user = null;
        session.sock = null;

        if (shouldReconnect) {
          setTimeout(() => startWhatsAppWeb(accountId), 3000);
        } else {
          try {
            fs.rmSync(session.sessionDir, { recursive: true, force: true });
            fs.mkdirSync(session.sessionDir, { recursive: true });
          } catch {}
        }
      } else if (connection === 'open') {
        session.status = 'connected';
        session.qrCode = null;
        const phone = sock.user?.id?.split(':')[0] || sock.user?.id?.split('@')[0] || '';
        session.user = {
          id: sock.user?.id,
          name: sock.user?.name || 'Connected Device',
          phone
        };
        try {
          const { db } = require('../db');
          db.prepare(`
            UPDATE whatsapp_accounts
            SET phone_number = COALESCE(NULLIF(phone_number, ''), ?),
                business_name = COALESCE(NULLIF(business_name, ''), ?),
                status = 'active',
                last_error = NULL,
                last_tested_at = CURRENT_TIMESTAMP,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(phone, sock.user?.name || 'Connected Device', accountId);
        } catch {}
        console.log(`[WhatsApp Web:${accountId}] Connected! Phone: +${phone}`);
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const msg of messages) {
        if (msg.key.fromMe) continue;
        if (!msg.message) continue;

        const remoteJid = msg.key.remoteJid || '';
        if (remoteJid.endsWith('@g.us')) continue;

        const from = remoteJid.replace('@s.whatsapp.net', '');
        const senderName = msg.pushName || '';
        const interactiveReply =
          msg.message.buttonsResponseMessage?.selectedButtonId ||
          msg.message.listResponseMessage?.singleSelectReply?.selectedRowId ||
          msg.message.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson ||
          null;
        const interactiveTitle =
          msg.message.buttonsResponseMessage?.selectedDisplayText ||
          msg.message.listResponseMessage?.title ||
          '';

        let messageType = 'text';
        let text =
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          msg.message.imageMessage?.caption ||
          msg.message.videoMessage?.caption ||
          msg.message.documentMessage?.caption ||
          interactiveTitle ||
          '';

        if (msg.message.imageMessage) messageType = 'image';
        else if (msg.message.videoMessage) messageType = 'video';
        else if (msg.message.documentMessage) messageType = 'document';
        else if (interactiveReply) messageType = 'interactive';

        if (!text.trim() && !interactiveReply) continue;

        if (onIncomingMessageCallback) {
          try {
            await onIncomingMessageCallback({
              accountId,
              from,
              senderName,
              text: text || interactiveTitle || '[Interactive Reply]',
              messageType,
              interactiveReplyId: interactiveReply,
              interactiveReplyTitle: interactiveTitle,
              messageId: msg.key.id
            });
          } catch (err) {
            console.error(`[WhatsApp Web:${accountId} Inbound Error]:`, err);
          }
        }
      }
    });

    return getStatus(accountId);
  } catch (err) {
    console.error(`[WhatsApp Web:${accountId} Init Error]:`, err);
    session.status = 'disconnected';
    session.qrCode = null;
    session.sock = null;
    return getStatus(accountId);
  }
}

async function sendBaileysMessage(accountIdOrPhone, phoneOrText, maybeText, mediaOpts = null) {
  let accountId = 'wa_default';
  let phone = accountIdOrPhone;
  let text = phoneOrText;

  // Support both (phone, text) legacy signature and (accountId, phone, text, mediaOpts)
  if (maybeText !== undefined) {
    accountId = accountIdOrPhone || 'wa_default';
    phone = phoneOrText;
    text = maybeText;
  }

  const session = getOrCreateSession(accountId);
  if (!session.sock || session.status !== 'connected') {
    throw new Error(`WhatsApp Web (${accountId}) is not connected. Please scan the QR code first.`);
  }

  const jid = `${String(phone).replace(/[^0-9]/g, '')}@s.whatsapp.net`;

  if (mediaOpts && mediaOpts.mediaPath && fs.existsSync(mediaOpts.mediaPath)) {
    const buf = fs.readFileSync(mediaOpts.mediaPath);
    if (mediaOpts.messageType === 'image') {
      await session.sock.sendMessage(jid, { image: buf, caption: text || '' });
      return true;
    }
    if (mediaOpts.messageType === 'video') {
      await session.sock.sendMessage(jid, { video: buf, caption: text || '' });
      return true;
    }
    if (mediaOpts.messageType === 'document') {
      await session.sock.sendMessage(jid, {
        document: buf,
        mimetype: mediaOpts.mimeType || 'application/octet-stream',
        fileName: mediaOpts.filename || path.basename(mediaOpts.mediaPath),
        caption: text || ''
      });
      return true;
    }
  }

  await session.sock.sendMessage(jid, { text: text || '' });
  return true;
}

async function disconnectWhatsAppWeb(accountId = 'wa_default') {
  const session = getOrCreateSession(accountId);
  try {
    if (session.sock) {
      await session.sock.logout().catch(() => {});
      session.sock.end();
      session.sock = null;
    }
    fs.rmSync(session.sessionDir, { recursive: true, force: true });
    fs.mkdirSync(session.sessionDir, { recursive: true });
    session.status = 'disconnected';
    session.qrCode = null;
    session.user = null;
    return true;
  } catch (err) {
    console.error(`[WhatsApp Web:${accountId} Disconnect Error]:`, err);
    return false;
  }
}

module.exports = {
  startWhatsAppWeb,
  getStatus,
  listAllSessionStatuses,
  setIncomingMessageCallback,
  sendBaileysMessage,
  disconnectWhatsAppWeb
};
