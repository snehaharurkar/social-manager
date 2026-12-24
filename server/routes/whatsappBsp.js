/** WhatsApp through partner services: account settings and the partners' webhook. */
const express = require('express');
const { computeBodyHash, persistWebhookOutboxEvent } = require('../middleware/webhookSecurity');
const { resolveWhatsAppAccount } = require('../services/whatsappAccounts');
const { describeProviders, isBspAccount, verifyBspWebhook, parseBspWebhook } = require('../services/whatsappBsp');
const { saveBspAccount, testBspAccount, getBspWebhookAddress } = require('../services/whatsappBsp/accounts');
const { execute } = require('../db');
const { logger } = require('../services/logger');

const router = express.Router();

router.get('/bsp/providers', (_req, res) => {
  res.json({ success: true, providers: describeProviders() });
});

/** Saves first, then checks the key, so a failed check never loses what was typed. */
async function saveAndMaybeTest(req, res, id) {
  try {
    const wsId = req.user.workspaceId;
    const { verifyOnSave, ...payload } = req.body || {};
    let account = await saveBspAccount({ ...payload, id }, wsId);
    const webhook = await getBspWebhookAddress(account.id, {}, wsId);
    let check = null;
    if (verifyOnSave) {
      try {
        const result = await testBspAccount(account.id, wsId);
        account = result.account;
        check = { ok: true, checked: result.details.checked, message: result.message };
      } catch (err) {
        check = { ok: false, message: err.message };
      }
    }
    res.json({ success: true, account, webhook, check });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
}

router.post('/accounts/bsp', (req, res) => saveAndMaybeTest(req, res, undefined));
router.put('/accounts/:id/bsp', (req, res) => saveAndMaybeTest(req, res, req.params.id));

router.post('/accounts/:id/bsp/webhook-address', async (req, res) => {
  try {
    const webhook = await getBspWebhookAddress(req.params.id, { regenerate: req.body?.regenerate === true }, req.user.workspaceId);
    res.json({ success: true, webhook });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/** Queued like the Meta webhook, so the partner gets its answer within its time limit. */
router.post('/webhook/bsp/:accountId/:token', async (req, res) => {
  try {
    const account = await resolveWhatsAppAccount(req.params.accountId);
    const check = isBspAccount(account)
      ? verifyBspWebhook(account, req.params.token, { rawBody: req.rawBody, headers: req.headers })
      : { valid: false, reason: 'Unknown webhook address.' };
    if (!check.valid) {
      logger.warn('whatsapp_bsp_webhook_rejected', { reason: check.reason });
      return res.status(401).json({ success: false, error: check.reason });
    }

    const { messages, statuses } = parseBspWebhook(account, req.body || {});
    const base = { workspaceId: account.workspace_id, provider: 'whatsapp', accountId: account.id, enqueue: true };
    for (const m of messages) {
      const messageId = m.id || `body_${computeBodyHash(req.rawBody, req.body)}`;
      await persistWebhookOutboxEvent({
        ...base,
        eventType: 'message',
        eventKey: `wa_bsp_msg_${account.id}_${messageId}`,
        payload: {
          kind: 'message',
          messagePayload: {
            accountId: account.id,
            from: m.from,
            senderName: m.senderName,
            text: m.text,
            messageType: m.kind,
            mediaUrl: m.mediaUrl || null,
            mediaMime: m.mediaMime || null,
            mediaFilename: m.mediaFilename || null,
            interactiveReplyId: m.replyId || null,
            interactiveReplyTitle: m.replyTitle || null,
            replyToExternalId: m.replyToExternalId || null,
            providerTimestamp: m.timestamp || null,
            messageId
          }
        }
      });
    }
    for (const s of statuses) {
      await persistWebhookOutboxEvent({
        ...base,
        eventType: 'status',
        eventKey: `wa_bsp_st_${account.id}_${s.ids[0]}_${s.status}`,
        payload: {
          kind: 'status',
          statusObj: { id: s.ids[0], altIds: s.ids.slice(1), status: s.status, bspAccountId: account.id, ...(s.error ? { errors: [{ message: String(s.error) }] } : {}) }
        }
      });
    }
    await execute("UPDATE whatsapp_accounts SET webhook_status = 'verified', webhook_subscribed = 1, last_webhook_at = NOW() WHERE id = $1", [account.id]);
    res.status(200).json({ received: true });
  } catch (err) {
    logger.error('whatsapp_bsp_webhook_failed', { error: err.message });
    res.status(500).json({ success: false, error: 'Webhook could not be processed.' });
  }
});

module.exports = router;
