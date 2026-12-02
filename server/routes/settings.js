const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const { Database, db, getSetting, setSetting, getAllSettings, logActivity, encryptChannelToken, decryptChannelRow } = require('../db');
const { PROTECTED_SYSTEM_SETTINGS, isMaskedPlaceholder } = require('../services/cryptoVault');
const { verifyTelegramBot, verifyTelegramChannel } = require('../services/telegram');
const { getUplikaInstagramAccount } = require('../services/uplika');
const { refreshYouTubeAccessToken } = require('../services/youtube');
const baileys = require('../services/baileys');
const providerManager = require('../services/calling/providerManager');
const { resolveBackendOrigin, resolveGmailRedirectUri } = require('../services/emailProviders');

const dataDir = path.join(__dirname, '..', '..', 'data');
const backupsDir = path.join(dataDir, 'backups');
if (!fs.existsSync(backupsDir)) {
  fs.mkdirSync(backupsDir, { recursive: true });
}

// Get all settings (masked)
router.get('/', (req, res) => {
  try {
    const raw = getAllSettings();
    const safe = {
      GOOGLE_CLIENT_ID: raw.GOOGLE_CLIENT_ID || '',
      GOOGLE_CLIENT_SECRET: raw.GOOGLE_CLIENT_SECRET ? '••••••••••••••••' : '',
      META_APP_ID: raw.META_APP_ID || '',
      META_APP_SECRET: raw.META_APP_SECRET ? '••••••••••••••••' : '',
      GEMINI_API_KEY: raw.GEMINI_API_KEY ? '••••••••••••••••' : '',
      OPENAI_API_KEY: raw.OPENAI_API_KEY ? '••••••••••••••••' : '',
      UPLIKA_API_KEY: raw.UPLIKA_API_KEY ? '••••••••••••••••' : '',
      UPLIKA_MCP_URL: raw.UPLIKA_MCP_URL || 'https://api.uplika.com/mcp',
      AI_BASE_URL: raw.AI_BASE_URL || 'https://api.openai.com/v1',
      AI_MODEL: raw.AI_MODEL || 'gpt-4o-mini',
      CLIENT_APP_URL: raw.CLIENT_APP_URL || 'http://localhost:3000'
    };

    res.json({ success: true, settings: safe });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Update settings
router.post('/', (req, res) => {
  try {
    const updates = req.body || {};

    for (const [key, val] of Object.entries(updates)) {
      if (PROTECTED_SYSTEM_SETTINGS.has(key)) continue;
      if (val !== undefined && val !== null) {
        // Skip if value is masked placeholder
        if (isMaskedPlaceholder(val)) {
          continue;
        }
        setSetting(key, String(val).trim());
      }
    }

    res.json({ success: true, message: 'Settings saved successfully' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Dashboard stats endpoint
router.get('/stats', (req, res) => {
  try {
    const activeChannels = db.prepare("SELECT count(*) as count FROM channels WHERE status = 'active'").get().count;
    const activeRules = db.prepare("SELECT count(*) as count FROM rules WHERE is_active = 1").get().count;
    const totalReplies = db.prepare("SELECT count(*) as count FROM comments WHERE replied = 1").get().count;
    const pendingScheduled = db.prepare("SELECT count(*) as count FROM scheduled_posts WHERE status = 'pending'").get().count;
    const totalComments = db.prepare("SELECT count(*) as count FROM comments").get().count;

    const recentLogs = db.prepare(`
      SELECT * FROM activity_logs 
      ORDER BY created_at DESC 
      LIMIT 15
    `).all();

    res.json({
      success: true,
      stats: {
        activeChannels,
        activeRules,
        totalReplies,
        pendingScheduled,
        totalComments
      },
      recentLogs
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 1. Create a Snapshot Backup
router.post('/backup', (req, res) => {
  try {
    const dbPath = path.join(dataDir, 'app.db');
    if (!fs.existsSync(dbPath)) {
      return res.status(404).json({ success: false, error: 'Source database file not found' });
    }

    // Flush WAL to main DB file before taking copy
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupFileName = `backup-${timestamp}.db`;
    const targetPath = path.join(backupsDir, backupFileName);

    fs.copyFileSync(dbPath, targetPath);
    const stats = fs.statSync(targetPath);

    logActivity('system', 'backup_created', 'success', `Created snapshot backup ${backupFileName} (${(stats.size / 1024).toFixed(1)} KB)`);

    res.json({
      success: true,
      backupFile: backupFileName,
      size: stats.size,
      path: targetPath,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    console.error('Error creating database backup:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2. List all existing backups
router.get('/backups', (req, res) => {
  try {
    const files = fs.readdirSync(backupsDir)
      .filter(f => f.endsWith('.db'))
      .map(name => {
        const full = path.join(backupsDir, name);
        const st = fs.statSync(full);
        return {
          filename: name,
          size: st.size,
          createdAt: st.mtime
        };
      })
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    res.json({ success: true, backups: files });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3. Verify Backup Integrity
router.post('/backup/verify', (req, res) => {
  try {
    const { filename } = req.body;
    if (!filename) {
      return res.status(400).json({ success: false, error: 'Backup filename is required' });
    }

    const cleanName = path.basename(filename);
    const targetPath = path.join(backupsDir, cleanName);

    if (!fs.existsSync(targetPath)) {
      return res.status(404).json({ success: false, error: 'Backup file does not exist' });
    }

    const testDb = new Database(targetPath);
    const integrity = testDb.prepare('PRAGMA integrity_check;').all();
    const tables = testDb.prepare("SELECT name FROM sqlite_master WHERE type='table';").all().map(t => t.name);
    testDb.close();

    const isOk = integrity.length === 1 && integrity[0].integrity_check === 'ok';

    res.json({
      success: true,
      filename: cleanName,
      integrity: isOk ? 'ok' : 'corrupted',
      tableCount: tables.length,
      tables
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 4. Dynamic Integration Callback / Redirect / Webhook URLs
router.get('/integration-urls', (req, res) => {
  try {
    const baseOrigin = resolveBackendOrigin(req);

    res.json({
      success: true,
      baseOrigin,
      youtubeRedirectUri: `${baseOrigin}/api/auth/youtube/callback`,
      instagramRedirectUri: `${baseOrigin}/api/auth/instagram/callback`,
      gmailRedirectUri: resolveGmailRedirectUri(req),
      outlookRedirectUri: `${baseOrigin}/api/auth/outlook/callback`,
      instagramWebhookUrl: `${baseOrigin}/api/instagram/webhook`,
      whatsappWebhookUrl: `${baseOrigin}/api/whatsapp/webhook`,
      vapiWebhookUrl: `${baseOrigin}/api/calling/webhook/vapi`,
      retellWebhookUrl: `${baseOrigin}/api/calling/webhook/retell`,
      omnidimensionWebhookUrl: `${baseOrigin}/api/calling/webhook/omnidimension`
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 5. Real Live Integration Connection Tester (Never fakes success)
router.post('/test-integration', async (req, res) => {
  const { integration } = req.body || {};
  const id = String(integration || '').toLowerCase().trim();

  try {
    switch (id) {
      case 'backend': {
        const row = db.prepare('SELECT 1 as ok').get();
        return res.json({
          success: Boolean(row?.ok),
          message: `Backend SQLite & Express API reachable (${Math.round(process.uptime())}s uptime).`
        });
      }

      case 'youtube': {
        const clientId = getSetting('GOOGLE_CLIENT_ID');
        const clientSecret = getSetting('GOOGLE_CLIENT_SECRET');
        if (!clientId || !clientSecret) {
          return res.json({
            success: false,
            message: 'Missing GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET in Settings.'
          });
        }
        const ytChannel = decryptChannelRow(db.prepare("SELECT * FROM channels WHERE platform = 'youtube' ORDER BY updated_at DESC LIMIT 1").get());
        if (!ytChannel) {
          return res.json({
            success: false,
            message: 'Google OAuth Client ID & Secret are saved, but no YouTube channel has completed OAuth yet. Go to Connected Accounts -> Connect YouTube.'
          });
        }

        let accessToken = ytChannel.access_token;
        if (ytChannel.refresh_token && ytChannel.token_expires_at && Date.now() > ytChannel.token_expires_at - 60000) {
          const refreshed = await refreshYouTubeAccessToken(ytChannel.refresh_token);
          accessToken = refreshed.accessToken;
          db.prepare('UPDATE channels SET access_token = ?, token_expires_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
            .run(encryptChannelToken(refreshed.accessToken), refreshed.expiresAt, ytChannel.id);
        }

        const ytRes = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
          headers: { Authorization: `Bearer ${accessToken}` }
        });
        const ytJson = await ytRes.json().catch(() => ({}));
        if (!ytRes.ok) {
          return res.json({
            success: false,
            message: `YouTube API returned HTTP ${ytRes.status}: ${ytJson.error?.message || 'OAuth token invalid or expired. Please reconnect YouTube.'}`
          });
        }
        const title = ytJson.items?.[0]?.snippet?.title || ytChannel.display_name;
        return res.json({
          success: true,
          message: `Verified live connection to YouTube channel "${title}".`
        });
      }

      case 'instagram_meta': {
        const appId = getSetting('META_APP_ID');
        const appSecret = getSetting('META_APP_SECRET');
        if (!appId || !appSecret) {
          return res.json({
            success: false,
            message: 'Missing META_APP_ID or META_APP_SECRET in Settings.'
          });
        }
        const tokenRes = await fetch(
          `https://graph.facebook.com/v21.0/oauth/access_token?` +
            new URLSearchParams({
              client_id: appId,
              client_secret: appSecret,
              grant_type: 'client_credentials'
            })
        );
        const tokenJson = await tokenRes.json().catch(() => ({}));
        if (!tokenRes.ok || !tokenJson.access_token) {
          return res.json({
            success: false,
            message: `Meta Graph API rejected credentials (${tokenRes.status}): ${tokenJson.error?.message || 'Invalid App ID or App Secret'}`
          });
        }
        return res.json({
          success: true,
          message: 'Meta App ID & App Secret verified against Meta Graph API (v21.0).'
        });
      }

      case 'instagram_uplika': {
        const apiKey = getSetting('UPLIKA_API_KEY');
        if (!apiKey) {
          return res.json({
            success: false,
            message: 'Missing UPLIKA_API_KEY. Paste your Uplika API key in Settings or Connected Accounts.'
          });
        }
        const account = await getUplikaInstagramAccount(apiKey);
        return res.json({
          success: true,
          message: `Verified Uplika connection for @${account.handle} (${account.displayName}).`
        });
      }

      case 'telegram': {
        const botToken = getSetting('TELEGRAM_BOT_TOKEN');
        if (!botToken) {
          return res.json({
            success: false,
            message: 'Missing TELEGRAM_BOT_TOKEN. Add your @BotFather token first.'
          });
        }
        const bot = await verifyTelegramBot(botToken);
        const channelId = getSetting('TELEGRAM_CHANNEL_ID');
        if (channelId) {
          const ch = await verifyTelegramChannel(channelId, botToken);
          return res.json({
            success: true,
            message: `Bot @${bot.username} verified & connected to "${ch.title || channelId}" (${ch.canPost ? 'Can Post' : ch.status}).`
          });
        }
        return res.json({
          success: true,
          message: `Bot @${bot.username} verified via Telegram getMe. Add a Target Channel ID to verify posting rights.`
        });
      }

      case 'whatsapp': {
        const waWeb = baileys.getStatus();
        const phoneId = getSetting('WHATSAPP_PHONE_NUMBER_ID');
        const accessToken = getSetting('WHATSAPP_ACCESS_TOKEN');

        if (phoneId && accessToken) {
          const waRes = await fetch(`https://graph.facebook.com/v20.0/${encodeURIComponent(phoneId)}?fields=display_phone_number,verified_name`, {
            headers: { Authorization: `Bearer ${accessToken}` }
          });
          const waJson = await waRes.json().catch(() => ({}));
          if (waRes.ok) {
            return res.json({
              success: true,
              message: `WhatsApp Cloud API verified: ${waJson.verified_name || 'Business'} (${waJson.display_phone_number || phoneId}).`
            });
          }
          if (waWeb.status === 'connected') {
            return res.json({
              success: true,
              message: `WhatsApp Web QR active (${waWeb.user?.id || 'Linked'}), though Cloud API returned HTTP ${waRes.status}: ${waJson.error?.message || 'Check token'}.`
            });
          }
          return res.json({
            success: false,
            message: `WhatsApp Cloud API error (${waRes.status}): ${waJson.error?.message || 'Invalid Phone Number ID or Access Token'}`
          });
        }

        if (waWeb.status === 'connected') {
          return res.json({
            success: true,
            message: `WhatsApp Web session connected (${waWeb.user?.name || waWeb.user?.id || 'Active'}).`
          });
        }

        return res.json({
          success: false,
          message: 'WhatsApp is not connected yet. Either pair via QR Code in WhatsApp -> Connect, or enter Cloud API Phone Number ID & Token.'
        });
      }

      case 'gemini': {
        const geminiKey = getSetting('GEMINI_API_KEY');
        if (!geminiKey) {
          return res.json({
            success: false,
            message: 'Missing GEMINI_API_KEY in Settings.'
          });
        }
        const gRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(geminiKey)}`);
        const gJson = await gRes.json().catch(() => ({}));
        if (!gRes.ok) {
          return res.json({
            success: false,
            message: `Gemini API rejected key (${gRes.status}): ${gJson.error?.message || 'Invalid API key'}`
          });
        }
        const count = Array.isArray(gJson.models) ? gJson.models.length : 0;
        return res.json({
          success: true,
          message: `Verified Google Gemini API key (${count} models accessible).`
        });
      }

      case 'openai': {
        const openAiKey = getSetting('OPENAI_API_KEY');
        const baseUrl = (getSetting('AI_BASE_URL') || 'https://api.openai.com/v1').replace(/\/+$/, '');
        if (!openAiKey) {
          return res.json({
            success: false,
            message: 'Missing OPENAI_API_KEY in Settings.'
          });
        }
        const oRes = await fetch(`${baseUrl}/models`, {
          headers: { Authorization: `Bearer ${openAiKey}` }
        });
        const oJson = await oRes.json().catch(() => ({}));
        if (!oRes.ok) {
          return res.json({
            success: false,
            message: `AI endpoint (${baseUrl}) returned HTTP ${oRes.status}: ${oJson.error?.message || 'Authentication failed'}`
          });
        }
        const count = Array.isArray(oJson.data) ? oJson.data.length : 0;
        return res.json({
          success: true,
          message: `Verified OpenAI/Groq endpoint at ${baseUrl} (${count} models available).`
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

module.exports = router;
