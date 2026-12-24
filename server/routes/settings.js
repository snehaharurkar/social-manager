const express = require('express');
const router = express.Router();
const fs = require('node:fs');
const path = require('node:path');
const {
  query, queryOne, execute, getSetting, setSetting, getAllSettings, logActivity,
  dbHealthCheck, encryptChannelToken, decryptChannelRow
} = require('../db');
const { PROTECTED_SYSTEM_SETTINGS, isMaskedPlaceholder } = require('../services/cryptoVault');
const { verifyTelegramBot, verifyTelegramChannel } = require('../services/telegram');
const { getUplikaInstagramAccount } = require('../services/uplika');
const { getUplikaFacebookPages } = require('../services/facebook');
const { refreshYouTubeAccessToken } = require('../services/youtube');
const { listWhatsAppAccounts, testWhatsAppAccount } = require('../services/whatsappAccounts');
const providerManager = require('../services/calling/providerManager');
const {
  resolveBackendOrigin,
  resolveGmailRedirectUri,
  resolveYouTubeRedirectUri,
  resolveInstagramRedirectUri,
  resolveFacebookRedirectUri,
  resolveOutlookRedirectUri,
  testGmailOAuthConfiguration
} = require('../services/emailProviders');
const { getQueueHealth } = require('../jobs/boss');
const { storageHealthCheck } = require('../services/mediaStorage');
const { assertSafeTargetUrl, safeFetch } = require('../services/ssrfGuard');
const { resolveSafeContainedPath } = require('../services/pathSecurity');
const {
  getAvailableAiProviders,
  checkAiProviderHealth,
  getWorkspaceAiBudget,
  updateWorkspaceAiBudget,
  getWorkspaceAiUsageSummary
} = require('../services/ai');

const dataDir = path.join(__dirname, '..', '..', 'data');
const backupsDir = path.join(dataDir, 'backups');
if (!fs.existsSync(backupsDir)) {
  fs.mkdirSync(backupsDir, { recursive: true });
}

function getWorkspaceBackupsDir(workspaceId) {
  const safeWsId = String(workspaceId || '').replace(/[^a-zA-Z0-9-]/g, '');
  if (!safeWsId) throw new Error('Invalid workspace identifier.');
  const dir = path.join(backupsDir, safeWsId);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

router.get('/', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const raw = await getAllSettings(wsId);
    const safe = {
      GOOGLE_CLIENT_ID: raw.GOOGLE_CLIENT_ID || '',
      GOOGLE_CLIENT_SECRET: raw.GOOGLE_CLIENT_SECRET ? '••••••••••••••••' : '',
      META_APP_ID: raw.META_APP_ID || '',
      META_APP_SECRET: raw.META_APP_SECRET ? '••••••••••••••••' : '',
      GEMINI_API_KEY: raw.GEMINI_API_KEY ? '••••••••••••••••' : '',
      OPENAI_API_KEY: raw.OPENAI_API_KEY ? '••••••••••••••••' : '',
      ANTHROPIC_API_KEY: raw.ANTHROPIC_API_KEY ? '••••••••••••••••' : '',
      GROQ_API_KEY: raw.GROQ_API_KEY ? '••••••••••••••••' : '',
      CUSTOM_AI_API_KEY: raw.CUSTOM_AI_API_KEY ? '••••••••••••••••' : '',
      LOCAL_AI_API_KEY: raw.LOCAL_AI_API_KEY ? '••••••••••••••••' : '',
      UPLIKA_API_KEY: raw.UPLIKA_API_KEY ? '••••••••••••••••' : '',
      UPLIKA_MCP_URL: raw.UPLIKA_MCP_URL || 'https://api.uplika.com/mcp',
      AI_PROVIDER: raw.AI_PROVIDER || 'auto',
      AI_BASE_URL: raw.AI_BASE_URL || 'https://api.openai.com/v1',
      AI_MODEL: raw.AI_MODEL || 'gpt-4o-mini',
      GEMINI_MODEL: raw.GEMINI_MODEL || 'gemini-2.5-flash',
      ANTHROPIC_MODEL: raw.ANTHROPIC_MODEL || 'claude-haiku-5-5',
      GROQ_BASE_URL: raw.GROQ_BASE_URL || 'https://api.groq.com/openai/v1',
      GROQ_MODEL: raw.GROQ_MODEL || 'llama-3.3-70b-versatile',
      CUSTOM_AI_BASE_URL: raw.CUSTOM_AI_BASE_URL || '',
      CUSTOM_AI_MODEL: raw.CUSTOM_AI_MODEL || '',
      LOCAL_AI_BASE_URL: raw.LOCAL_AI_BASE_URL || '',
      LOCAL_AI_MODEL: raw.LOCAL_AI_MODEL || 'llama3.1',
      AI_FALLBACK_ORDER: raw.AI_FALLBACK_ORDER || '',
      AI_DAILY_BUDGET_USD: raw.AI_DAILY_BUDGET_USD || '10',
      AI_MONTHLY_BUDGET_USD: raw.AI_MONTHLY_BUDGET_USD || '200',
      CLIENT_APP_URL: raw.CLIENT_APP_URL || 'http://localhost:3000',
      TRUSTED_INTERNAL_HOSTS: raw.TRUSTED_INTERNAL_HOSTS || ''
    };
    res.json({ success: true, settings: safe });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

const SSRF_PROTECTED_URL_KEYS = new Set([
  'AI_BASE_URL',
  'GROQ_BASE_URL',
  'CUSTOM_AI_BASE_URL',
  'LOCAL_AI_BASE_URL',
  'OMNIDIMENSION_BASE_URL',
  'UPLIKA_MCP_URL'
]);

const GMAIL_ONLY_SETTING_KEYS = new Set([
  'GMAIL_CLIENT_ID',
  'GMAIL_CLIENT_SECRET',
  'GMAIL_CLIENT_SECRET_ENC',
  'GMAIL_REDIRECT_URI',
  'GMAIL_CONFIG_UPDATED_AT'
]);

router.post('/', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const updates = req.body || {};
    if (updates.TRUSTED_INTERNAL_HOSTS !== undefined && updates.TRUSTED_INTERNAL_HOSTS !== null && !isMaskedPlaceholder(updates.TRUSTED_INTERNAL_HOSTS)) {
      await setSetting('TRUSTED_INTERNAL_HOSTS', String(updates.TRUSTED_INTERNAL_HOSTS).trim(), wsId);
    }
    const budgetPatch = {};
    for (const [key, val] of Object.entries(updates)) {
      if (key === 'TRUSTED_INTERNAL_HOSTS') continue;
      if (PROTECTED_SYSTEM_SETTINGS.has(key) || GMAIL_ONLY_SETTING_KEYS.has(key)) continue;
      if (val !== undefined && val !== null) {
        if (isMaskedPlaceholder(val)) continue;
        const trimmed = String(val).trim();
        if (SSRF_PROTECTED_URL_KEYS.has(key) && trimmed) {
          await assertSafeTargetUrl(trimmed, { workspaceId: wsId });
        }
        await setSetting(key, trimmed, wsId);
        if (key === 'AI_PROVIDER') budgetPatch.defaultProvider = trimmed || 'auto';
        if (key === 'AI_DAILY_BUDGET_USD' && trimmed !== '') budgetPatch.dailyLimitUsd = Number(trimmed);
        if (key === 'AI_MONTHLY_BUDGET_USD' && trimmed !== '') budgetPatch.monthlyLimitUsd = Number(trimmed);
        if (key === 'AI_FALLBACK_ORDER' && trimmed !== '') {
          budgetPatch.fallbackOrder = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
        }
      }
    }
    if (Object.keys(budgetPatch).length > 0) {
      await updateWorkspaceAiBudget(wsId, budgetPatch);
    }
    res.json({ success: true, message: 'Settings saved successfully' });
  } catch (err) {
    const status = /ssrf blocked/i.test(err.message) ? 400 : 500;
    res.status(status).json({ success: false, error: err.message });
  }
});

router.get('/stats', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const activeChannels = (await queryOne("SELECT COUNT(*)::int AS count FROM channels WHERE workspace_id = $1 AND status = 'active'", [wsId]))?.count || 0;
    const activeRules = (await queryOne('SELECT COUNT(*)::int AS count FROM rules WHERE workspace_id = $1 AND is_active = 1', [wsId]))?.count || 0;
    const totalReplies = (await queryOne('SELECT COUNT(*)::int AS count FROM comments WHERE workspace_id = $1 AND replied = 1', [wsId]))?.count || 0;
    const pendingScheduled = (await queryOne("SELECT COUNT(*)::int AS count FROM scheduled_posts WHERE workspace_id = $1 AND status = 'pending'", [wsId]))?.count || 0;
    const totalComments = (await queryOne('SELECT COUNT(*)::int AS count FROM comments WHERE workspace_id = $1', [wsId]))?.count || 0;

    const recentLogs = await query(
      'SELECT * FROM activity_logs WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 15',
      [wsId]
    );

    res.json({
      success: true,
      stats: { activeChannels, activeRules, totalReplies, pendingScheduled, totalComments },
      recentLogs
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Operational infrastructure monitoring endpoint (PostgreSQL + pg-boss queues + worker heartbeats + storage)
router.get('/infra-health', async (req, res) => {
  try {
    const [dbHealth, queueHealth, storageHealth] = await Promise.all([
      dbHealthCheck(),
      getQueueHealth(),
      storageHealthCheck()
    ]);
    res.json({
      success: true,
      database: dbHealth,
      queues: queueHealth,
      storage: storageHealth,
      uptimeSeconds: Math.round(process.uptime())
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Create workspace-scoped PostgreSQL snapshot JSON export (excludes raw encrypted secrets)
router.post('/backup', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const wsBackupsDir = getWorkspaceBackupsDir(wsId);
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupFileName = `pg-workspace-backup-${wsId.slice(0, 8)}-${timestamp}.json`;
    const targetPath = resolveSafeContainedPath(backupFileName, wsBackupsDir, { mustExist: false });

    const snapshot = {
      version: 'pg-v1',
      workspaceId: wsId,
      exportedAt: new Date().toISOString(),
      tables: {
        channelsCount: (await queryOne('SELECT COUNT(*)::int AS c FROM channels WHERE workspace_id = $1', [wsId]))?.c || 0,
        rules: await query('SELECT * FROM rules WHERE workspace_id = $1', [wsId]),
        scheduled_posts: await query('SELECT * FROM scheduled_posts WHERE workspace_id = $1', [wsId]),
        calling_campaigns: await query('SELECT * FROM calling_campaigns WHERE workspace_id = $1', [wsId]),
        brand_knowledge: await query('SELECT * FROM brand_knowledge WHERE workspace_id = $1', [wsId])
      }
    };

    fs.writeFileSync(targetPath, JSON.stringify(snapshot, null, 2), 'utf8');
    const stats = fs.statSync(targetPath);

    await logActivity('system', 'backup_created', 'success', `Created PostgreSQL snapshot export ${backupFileName} (${(stats.size / 1024).toFixed(1)} KB)`, wsId);
    res.json({ success: true, backupFile: backupFileName, size: stats.size, timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/backups', (req, res) => {
  try {
    const wsBackupsDir = getWorkspaceBackupsDir(req.user.workspaceId);
    const files = fs.readdirSync(wsBackupsDir)
      .filter(f => f.endsWith('.json') || f.endsWith('.db'))
      .map(name => {
        const st = fs.statSync(resolveSafeContainedPath(name, wsBackupsDir, { mustExist: true }));
        return { filename: name, size: st.size, createdAt: st.mtime };
      })
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json({ success: true, backups: files });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/backup/verify', (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const wsBackupsDir = getWorkspaceBackupsDir(wsId);
    const { filename } = req.body;
    if (!filename) return res.status(400).json({ success: false, error: 'Backup filename is required' });

    const targetPath = resolveSafeContainedPath(filename, wsBackupsDir, { mustExist: true });
    const cleanName = path.basename(targetPath);

    if (cleanName.endsWith('.json')) {
      const parsed = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
      if (parsed.workspaceId && parsed.workspaceId !== wsId) {
        return res.status(403).json({ success: false, error: 'Backup file belongs to a different workspace.' });
      }
      const keys = Object.keys(parsed.tables || {});
      return res.json({ success: true, filename: cleanName, integrity: 'ok', tableCount: keys.length, tables: keys });
    }
    const stat = fs.statSync(targetPath);
    res.json({ success: true, filename: cleanName, integrity: stat.size > 0 ? 'ok' : 'corrupted', tableCount: 0, tables: [] });
  } catch (err) {
    const status = /does not exist/i.test(err.message) ? 404 : /access denied|invalid/i.test(err.message) ? 403 : 500;
    res.status(status).json({ success: false, error: err.message });
  }
});

router.get('/integration-urls', async (req, res) => {
  try {
    const wsId = req.user?.workspaceId || null;
    const [
      baseOrigin,
      youtubeRedirectUri,
      instagramRedirectUri,
      facebookRedirectUri,
      gmailRedirectUri,
      outlookRedirectUri
    ] = await Promise.all([
      resolveBackendOrigin(req, wsId),
      resolveYouTubeRedirectUri(req, wsId),
      resolveInstagramRedirectUri(req, wsId),
      resolveFacebookRedirectUri(req, wsId),
      resolveGmailRedirectUri(req, wsId),
      resolveOutlookRedirectUri(req, wsId)
    ]);
    res.json({
      success: true,
      baseOrigin,
      youtubeRedirectUri,
      instagramRedirectUri,
      facebookRedirectUri,
      gmailRedirectUri,
      outlookRedirectUri,
      instagramWebhookUrl: `${baseOrigin}/api/instagram/webhook`,
      metaCommentWebhookUrl: `${baseOrigin}/api/comment-engagement/webhook/meta`,
      whatsappWebhookUrl: `${baseOrigin}/api/whatsapp/webhook`,
      vapiWebhookUrl: `${baseOrigin}/api/calling/webhook/vapi`,
      retellWebhookUrl: `${baseOrigin}/api/calling/webhook/retell`,
      omnidimensionWebhookUrl: `${baseOrigin}/api/calling/webhook/omnidimension`
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/test-integration', async (req, res) => {
  const wsId = req.user.workspaceId;
  const { integration } = req.body || {};
  const id = String(integration || '').toLowerCase().trim();

  try {
    switch (id) {
      case 'backend': {
        const health = await dbHealthCheck();
        return res.json({
          success: Boolean(health.ok),
          message: `Backend PostgreSQL & Express API reachable (${health.latencyMs}ms DB latency, ${Math.round(process.uptime())}s uptime).`
        });
      }

      case 'youtube': {
        const clientId = await getSetting('GOOGLE_CLIENT_ID', wsId);
        const clientSecret = await getSetting('GOOGLE_CLIENT_SECRET', wsId);
        if (!clientId || !clientSecret) {
          return res.json({ success: false, message: 'Missing YouTube GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET in Settings.' });
        }
        const ytChannel = decryptChannelRow(
          await queryOne("SELECT * FROM channels WHERE workspace_id = $1 AND platform = 'youtube' ORDER BY updated_at DESC LIMIT 1", [wsId])
        );
        if (!ytChannel) {
          return res.json({ success: false, message: 'YouTube OAuth configured, but no YouTube channel connected yet.' });
        }
        let accessToken = ytChannel.access_token;
        if (ytChannel.refresh_token && ytChannel.token_expires_at && Date.now() > Number(ytChannel.token_expires_at) - 60000) {
          const refreshed = await refreshYouTubeAccessToken(ytChannel.refresh_token, wsId);
          accessToken = refreshed.accessToken;
          await execute(
            'UPDATE channels SET access_token = $1, token_expires_at = $2, updated_at = NOW() WHERE id = $3 AND workspace_id = $4',
            [encryptChannelToken(refreshed.accessToken), refreshed.expiresAt, ytChannel.id, wsId]
          );
        }
        const ytRes = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
          headers: { Authorization: `Bearer ${accessToken}` }
        });
        const ytJson = await ytRes.json().catch(() => ({}));
        if (!ytRes.ok) {
          return res.json({ success: false, message: `YouTube API returned HTTP ${ytRes.status}: ${ytJson.error?.message || 'OAuth token invalid'}` });
        }
        const title = ytJson.items?.[0]?.snippet?.title || ytChannel.display_name;
        return res.json({ success: true, message: `Verified live connection to YouTube channel "${title}".` });
      }

      case 'gmail_email': {
        const redirectUri = await resolveGmailRedirectUri(req, wsId);
        const result = await testGmailOAuthConfiguration(redirectUri, wsId);
        return res.json(result);
      }

      case 'instagram_meta': {
        const appId = await getSetting('META_APP_ID', wsId);
        const appSecret = await getSetting('META_APP_SECRET', wsId);
        if (!appId || !appSecret) return res.json({ success: false, message: 'Missing META_APP_ID or META_APP_SECRET in Settings.' });
        const tokenRes = await fetch(
          `https://graph.facebook.com/v21.0/oauth/access_token?` +
            new URLSearchParams({ client_id: appId, client_secret: appSecret, grant_type: 'client_credentials' })
        );
        const tokenJson = await tokenRes.json().catch(() => ({}));
        if (!tokenRes.ok || !tokenJson.access_token) {
          return res.json({ success: false, message: `Meta Graph API rejected credentials (${tokenRes.status}).` });
        }
        return res.json({ success: true, message: 'Meta App ID & App Secret verified against Meta Graph API (v21.0).' });
      }

      case 'instagram_uplika': {
        const apiKey = await getSetting('UPLIKA_API_KEY', wsId);
        if (!apiKey) return res.json({ success: false, message: 'Missing UPLIKA_API_KEY.' });
        const account = await getUplikaInstagramAccount(apiKey);
        return res.json({ success: true, message: `Verified Uplika connection for @${account.handle} (${account.displayName}).` });
      }

      case 'facebook_uplika': {
        const apiKey = await getSetting('UPLIKA_API_KEY', wsId);
        if (!apiKey) return res.json({ success: false, message: 'Missing UPLIKA_API_KEY.' });
        const pages = await getUplikaFacebookPages(apiKey);
        return res.json({ success: true, message: `Verified Facebook Page${pages.length > 1 ? 's' : ''} in Uplika: ${pages.map((p) => p.displayName).join(', ')}.` });
      }

      case 'telegram': {
        const botToken = await getSetting('TELEGRAM_BOT_TOKEN', wsId);
        if (!botToken) return res.json({ success: false, message: 'Missing TELEGRAM_BOT_TOKEN.' });
        const bot = await verifyTelegramBot(botToken);
        const channelId = await getSetting('TELEGRAM_CHANNEL_ID', wsId);
        if (channelId) {
          const ch = await verifyTelegramChannel(channelId, botToken);
          return res.json({ success: true, message: `Bot @${bot.username} verified & connected to "${ch.title || channelId}".` });
        }
        return res.json({ success: true, message: `Bot @${bot.username} verified via Telegram getMe.` });
      }

      case 'whatsapp': {
        const accounts = await listWhatsAppAccounts(wsId);
        if (accounts.length > 0) {
          const targetAcct = accounts.find((a) => a.is_default) || accounts[0];
          const tested = await testWhatsAppAccount(targetAcct.id, wsId);
          return res.json({
            success: true,
            message: `WhatsApp Cloud API verified: ${tested.details?.verified_name || targetAcct.business_name || targetAcct.account_name} (${tested.account?.phone_number || targetAcct.phone_number_id}).`
          });
        }
        const phoneId = await getSetting('WHATSAPP_PHONE_NUMBER_ID', wsId);
        const accessToken = await getSetting('WHATSAPP_ACCESS_TOKEN', wsId);
        if (phoneId && accessToken) {
          const waRes = await fetch(`https://graph.facebook.com/v20.0/${encodeURIComponent(phoneId)}?fields=display_phone_number,verified_name`, {
            headers: { Authorization: `Bearer ${accessToken}` }
          });
          const waJson = await waRes.json().catch(() => ({}));
          if (waRes.ok) {
            return res.json({ success: true, message: `WhatsApp Cloud API verified: ${waJson.verified_name || 'Business'}.` });
          }
          return res.json({ success: false, message: `WhatsApp Cloud API error (${waRes.status}): ${waJson.error?.message || 'Check token'}` });
        }
        return res.json({ success: false, message: 'No WhatsApp Business Cloud API account configured yet in Settings.' });
      }

      case 'gemini': {
        const geminiKey = await getSetting('GEMINI_API_KEY', wsId);
        if (!geminiKey) return res.json({ success: false, message: 'Missing GEMINI_API_KEY in Settings.' });
        const gRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(geminiKey)}`);
        const gJson = await gRes.json().catch(() => ({}));
        if (!gRes.ok) return res.json({ success: false, message: `Gemini API rejected key (${gRes.status}).` });
        return res.json({ success: true, message: `Verified Google Gemini API key (${Array.isArray(gJson.models) ? gJson.models.length : 0} models).` });
      }

      case 'openai': {
        const openAiKey = await getSetting('OPENAI_API_KEY', wsId);
        const baseUrl = ((await getSetting('AI_BASE_URL', wsId)) || 'https://api.openai.com/v1').replace(/\/+$/, '');
        if (!openAiKey) return res.json({ success: false, message: 'Missing OPENAI_API_KEY in Settings.' });
        const oRes = await safeFetch(`${baseUrl}/models`, { headers: { Authorization: `Bearer ${openAiKey}` } }, { workspaceId: wsId });
        const oJson = await oRes.json().catch(() => ({}));
        if (!oRes.ok) return res.json({ success: false, message: `AI endpoint returned HTTP ${oRes.status}.` });
        return res.json({ success: true, message: `Verified OpenAI/Groq endpoint (${Array.isArray(oJson.data) ? oJson.data.length : 0} models).` });
      }

      case 'anthropic':
      case 'groq':
      case 'openai_compatible':
      case 'local': {
        const probes = await checkAiProviderHealth(wsId, { provider: id });
        const probe = probes[0];
        return res.json({
          success: Boolean(probe?.ok),
          message: probe?.ok
            ? `Verified ${id} provider (${probe.latencyMs}ms).`
            : `${id} health check failed: ${probe?.error || 'Unconfigured'}`
        });
      }

      case 'vapi':
      case 'retell':
      case 'omnidimension': {
        const result = await providerManager.testProvider(id);
        return res.json(result);
      }

      default:
        return res.status(400).json({ success: false, error: `Unknown integration: ${id}` });
    }
  } catch (err) {
    return res.json({ success: false, message: `Connection test failed: ${err.message}` });
  }
});

router.get('/ai-runtime', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const [providers, budget, usage, healthRows] = await Promise.all([
      getAvailableAiProviders(wsId),
      getWorkspaceAiBudget(wsId),
      getWorkspaceAiUsageSummary(wsId),
      query('SELECT provider, status, last_checked_at, last_success_at, consecutive_failures, avg_latency_ms, last_error FROM ai_provider_health WHERE workspace_id = $1', [wsId])
    ]);
    res.json({ success: true, providers, budget, usage, health: healthRows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/ai-budget', async (req, res) => {
  try {
    const budget = await updateWorkspaceAiBudget(req.user.workspaceId, req.body || {});
    res.json({ success: true, budget });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/ai-health', async (req, res) => {
  try {
    const results = await checkAiProviderHealth(req.user.workspaceId, { provider: req.body?.provider || null });
    res.json({ success: true, results });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
