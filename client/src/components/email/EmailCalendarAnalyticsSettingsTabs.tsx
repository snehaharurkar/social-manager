import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  BarChart3,
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Edit2,
  ExternalLink,
  KeyRound,
  Loader2,
  Lock,
  Mail,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  ShieldAlert,
  ShieldCheck,
  Trash2
} from 'lucide-react';
import { api } from '../../api';
import type { EmailAccount, EmailAnalyticsData, EmailCampaign, EmailMessage, GmailOAuthConfig } from '../../types';
import { HowToConnectButton } from '../SetupGuideDrawer';
import type { IntegrationGuideId } from '../../data/integrationGuides';

// ============================================================================
// 1. EMAIL SCHEDULING & CALENDAR TAB
// ============================================================================
export const EmailCalendarTab: React.FC<{
  selectedAccountId: string;
  onNotify: (type: 'ok' | 'err', msg: string) => void;
}> = ({ selectedAccountId, onNotify }) => {
  const [scheduledMsgs, setScheduledMsgs] = useState<EmailMessage[]>([]);
  const [failedMsgs, setFailedMsgs] = useState<EmailMessage[]>([]);
  const [campaigns, setCampaigns] = useState<EmailCampaign[]>([]);
  const [loading, setLoading] = useState(true);

  const loadSchedule = async () => {
    setLoading(true);
    try {
      const [sched, sentOrFailed, camps] = await Promise.all([
        api.getEmailMessages({ folder: 'scheduled', accountId: selectedAccountId }),
        api.getEmailMessages({ folder: 'sent', accountId: selectedAccountId }),
        api.getEmailCampaigns()
      ]);
      setScheduledMsgs(sched);
      setFailedMsgs(sentOrFailed.filter((m: EmailMessage) => m.status === 'failed'));
      setCampaigns(camps.filter((c: EmailCampaign) => c.status === 'scheduled' || (c.repeat_interval && c.repeat_interval !== 'none')));
    } catch (err: any) {
      onNotify('err', err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadSchedule();
  }, [selectedAccountId]);

  return (
    <div className="space-y-5 text-xs">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-sm font-bold text-slate-900">Email Queue, Recurring Newsletters &amp; Failed Send Retries</h3>
          <p className="text-slate-500">Processed automatically every 60s on the backend SQLite scheduler (persists across restarts).</p>
        </div>
        <button onClick={loadSchedule} className="px-3 py-1.5 rounded-xl border border-slate-200 bg-white font-semibold flex items-center gap-1.5">
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh Queue
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
          <div className="font-bold text-slate-900 flex items-center gap-1.5"><Calendar className="w-4 h-4 text-indigo-600" /> Scheduled Individual Emails ({scheduledMsgs.length})</div>
          {scheduledMsgs.length === 0 ? (
            <p className="text-slate-400 py-6 text-center">No scheduled individual emails in queue.</p>
          ) : (
            <div className="divide-y divide-slate-100">
              {scheduledMsgs.map(m => (
                <div key={m.id} className="py-2.5 flex items-center justify-between gap-2">
                  <div>
                    <div className="font-bold text-slate-900">{m.subject}</div>
                    <div className="text-[11px] text-slate-500">
                      To: {JSON.parse(m.to_json || '[]')[0]?.email || ''} • Scheduled: {m.scheduled_at ? new Date(m.scheduled_at).toLocaleString() : ''} ({m.timezone || 'UTC'})
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={async () => {
                        const nextIso = prompt('Enter new ISO/date-time (e.g. 2026-12-30T14:00:00Z):', m.scheduled_at || '');
                        if (nextIso) {
                          await api.patchEmailMessage(m.id, { scheduled_at: new Date(nextIso).toISOString() });
                          await loadSchedule();
                        }
                      }}
                      className="px-2 py-1 rounded-lg border border-slate-200 hover:bg-slate-50 font-semibold"
                    >
                      Reschedule
                    </button>
                    <button
                      onClick={async () => {
                        await api.retryEmailMessage(m.id);
                        onNotify('ok', 'Email dispatched immediately!');
                        await loadSchedule();
                      }}
                      className="px-2 py-1 rounded-lg bg-indigo-600 text-white font-semibold"
                    >
                      Send Now
                    </button>
                    <button onClick={async () => { await api.deleteEmailMessage(m.id, true); await loadSchedule(); }} className="text-slate-400 hover:text-rose-600 p-1">
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
          <div className="font-bold text-slate-900 flex items-center gap-1.5"><Clock className="w-4 h-4 text-sky-600" /> Scheduled &amp; Recurring Campaigns ({campaigns.length})</div>
          {campaigns.length === 0 ? (
            <p className="text-slate-400 py-6 text-center">No scheduled or recurring campaigns.</p>
          ) : (
            <div className="divide-y divide-slate-100">
              {campaigns.map(c => (
                <div key={c.id} className="py-2.5 flex items-center justify-between gap-2">
                  <div>
                    <div className="font-bold text-slate-900">{c.name}</div>
                    <div className="text-[11px] text-slate-500">
                      Next Run: {c.scheduled_at ? new Date(c.scheduled_at).toLocaleString() : 'N/A'} • Repeat: {c.repeat_interval || 'none'}
                    </div>
                  </div>
                  <span className="px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800 text-[10px] font-bold uppercase">{c.status}</span>
                </div>
              ))}
            </div>
          )}

          {failedMsgs.length > 0 && (
            <div className="pt-3 border-t border-slate-100 space-y-2">
              <div className="font-bold text-rose-800">Failed Emails Pending Retry ({failedMsgs.length})</div>
              {failedMsgs.map(m => (
                <div key={m.id} className="p-2 rounded-xl bg-rose-50 border border-rose-200 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-bold truncate">{m.subject}</div>
                    <div className="text-[10px] text-rose-700 truncate">{m.error_message}</div>
                  </div>
                  <button
                    onClick={async () => {
                      try {
                        await api.retryEmailMessage(m.id);
                        onNotify('ok', 'Retry succeeded!');
                        await loadSchedule();
                      } catch (err: any) {
                        onNotify('err', err.message);
                      }
                    }}
                    className="px-2.5 py-1 bg-rose-600 text-white rounded-lg font-semibold flex items-center gap-1 shrink-0"
                  >
                    <RotateCcw className="w-3 h-3" /> Retry
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

// ============================================================================
// 2. ANALYTICS, DELIVERY LOGS & AUDIT LOGS TAB
// ============================================================================
export const EmailAnalyticsTab: React.FC<{ selectedAccountId: string }> = ({ selectedAccountId }) => {
  const [data, setData] = useState<EmailAnalyticsData | null>(null);
  const [deliveryLogs, setDeliveryLogs] = useState<any[]>([]);
  const [auditLogs, setAuditLogs] = useState<any[]>([]);

  useEffect(() => {
    Promise.all([
      api.getEmailAnalytics(selectedAccountId),
      api.getEmailDeliveryLogs(),
      api.getEmailAuditLogs()
    ]).then(([a, d, au]) => {
      setData(a);
      setDeliveryLogs(d);
      setAuditLogs(au);
    }).catch(() => {});
  }, [selectedAccountId]);

  const ov = data?.overview;

  return (
    <div className="space-y-5 text-xs">
      {data?.trackingNotice && (
        <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
          <span>{data.trackingNotice}</span>
        </div>
      )}

      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
        {[
          { label: 'Total Sent', value: ov?.totalSent ?? 0 },
          { label: 'Delivered', value: ov?.delivered ?? 0 },
          { label: 'Failed / Bounced', value: `${ov?.failed ?? 0} / ${ov?.bounced ?? 0}` },
          { label: 'Tracked Opens / Clicks', value: `${ov?.opens ?? 0} / ${ov?.clicks ?? 0}` },
          { label: 'Replies / Conversion', value: `${ov?.replies ?? 0} (${ov?.conversionRate ?? 0}%)` }
        ].map((k, idx) => (
          <div key={idx} className="bg-white border border-slate-200 rounded-2xl p-4">
            <div className="text-[11px] font-semibold text-slate-500">{k.label}</div>
            <div className="text-lg font-bold text-slate-900 mt-1">{k.value}</div>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-2.5">
          <div className="font-bold text-slate-900 flex items-center gap-1.5"><BarChart3 className="w-4 h-4 text-indigo-600" /> Recent Delivery Logs</div>
          <div className="divide-y divide-slate-100 max-h-72 overflow-y-auto">
            {deliveryLogs.length === 0 ? (
              <p className="text-slate-400 py-6 text-center">No email deliveries logged yet.</p>
            ) : (
              deliveryLogs.map(l => (
                <div key={l.id} className="py-2 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-semibold text-slate-800 truncate">{l.recipient_email} — {l.subject}</div>
                    {l.error_message && <div className="text-[10px] text-rose-600 truncate">{l.error_message}</div>}
                  </div>
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                    l.status === 'sent' || l.status === 'delivered' ? 'bg-emerald-100 text-emerald-800'
                      : l.status === 'failed' || l.status === 'bounced' ? 'bg-rose-100 text-rose-800'
                      : 'bg-amber-100 text-amber-800'
                  }`}>{l.status}</span>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-2.5">
          <div className="font-bold text-slate-900 flex items-center gap-1.5"><ShieldCheck className="w-4 h-4 text-emerald-600" /> Audit Logs</div>
          <div className="divide-y divide-slate-100 max-h-72 overflow-y-auto">
            {auditLogs.length === 0 ? (
              <p className="text-slate-400 py-6 text-center">No audit events recorded yet.</p>
            ) : (
              auditLogs.map(a => (
                <div key={a.id} className="py-2 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-100 mr-2">{a.action}</span>
                    <span className="text-slate-700">{a.details}</span>
                  </div>
                  <span className="text-[10px] text-slate-400 shrink-0">{new Date(a.created_at).toLocaleTimeString()}</span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

// ============================================================================
// 3. MULTI-ACCOUNT CONNECTIONS, GMAIL OAUTH CONFIG & EMAIL SETTINGS TAB
// ============================================================================
export const EmailSettingsTab: React.FC<{
  accounts: EmailAccount[];
  onRefresh: () => void;
  onNotify: (type: 'ok' | 'err', msg: string) => void;
  onOpenGuide: (id: IntegrationGuideId) => void;
}> = ({ accounts, onRefresh, onNotify, onOpenGuide }) => {
  const [testingId, setTestingId] = useState<string | null>(null);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [showSmtpModal, setShowSmtpModal] = useState(false);

  // Gmail OAuth App Configuration State
  const [gmailConfig, setGmailConfig] = useState<GmailOAuthConfig | null>(null);
  const [gmailClientId, setGmailClientId] = useState('');
  const [gmailClientSecret, setGmailClientSecret] = useState('');
  const [gmailCustomRedirect, setGmailCustomRedirect] = useState('');
  const [showAdvancedRedirect, setShowAdvancedRedirect] = useState(false);
  const [savingGmailCfg, setSavingGmailCfg] = useState(false);
  const [testingGmailCfg, setTestingGmailCfg] = useState(false);
  const [clearingGmailCfg, setClearingGmailCfg] = useState(false);
  const [copiedRedirect, setCopiedRedirect] = useState(false);
  const [gmailCfgResult, setGmailCfgResult] = useState<{ ok: boolean; msg: string } | null>(null);

  const [smtpForm, setSmtpForm] = useState({
    email_address: '',
    custom_label: '',
    sender_name: '',
    smtp_host: '',
    smtp_port: 587,
    smtp_secure: false,
    smtp_user: '',
    smtp_pass: '',
    imap_host: '',
    imap_port: 993,
    imap_secure: true,
    daily_limit: 500
  });
  const [connectingSmtp, setConnectingSmtp] = useState(false);

  const [settings, setSettings] = useState<Record<string, any>>({});
  const [msSecretInput, setMsSecretInput] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);
  const [editingAccount, setEditingAccount] = useState<EmailAccount | null>(null);

  const loadConfigAndSettings = async () => {
    try {
      const [gmCfg, settRes] = await Promise.all([
        api.getGmailOAuthConfig().catch(() => null),
        api.getEmailSettings().catch(() => ({ settings: {} }))
      ]);
      if (gmCfg) {
        setGmailConfig(gmCfg);
        setGmailClientId(gmCfg.clientId || '');
        setGmailCustomRedirect(gmCfg.customRedirectUri || '');
        if (gmCfg.customRedirectUri) setShowAdvancedRedirect(true);
      }
      setSettings(settRes.settings || {});
    } catch {}
  };

  useEffect(() => {
    loadConfigAndSettings();
  }, []);

  const gmailAccounts = accounts.filter(a => a.provider === 'gmail_oauth');
  const gmailConfigured = gmailConfig?.status === 'configured';

  const handleSaveGmailConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingGmailCfg(true);
    setGmailCfgResult(null);
    try {
      const cfg = await api.saveGmailOAuthConfig({
        clientId: gmailClientId.trim(),
        clientSecret: gmailClientSecret.trim() || undefined,
        customRedirectUri: gmailCustomRedirect.trim()
      });
      setGmailConfig(cfg);
      setGmailClientSecret('');
      const okMsg = 'Gmail OAuth configuration saved securely on the backend.';
      setGmailCfgResult({ ok: true, msg: okMsg });
      onNotify('ok', okMsg);
    } catch (err: any) {
      setGmailCfgResult({ ok: false, msg: err.message });
      onNotify('err', err.message);
    } finally {
      setSavingGmailCfg(false);
    }
  };

  const handleTestGmailConfig = async () => {
    setTestingGmailCfg(true);
    setGmailCfgResult(null);
    try {
      const res = await api.testGmailOAuthConfig();
      setGmailCfgResult({ ok: true, msg: res.message });
      onNotify('ok', res.message);
    } catch (err: any) {
      setGmailCfgResult({ ok: false, msg: err.message });
      onNotify('err', err.message);
    } finally {
      setTestingGmailCfg(false);
    }
  };

  const handleClearGmailConfig = async () => {
    if (!confirm('Clear Gmail OAuth Client ID and Client Secret from SocialManager? Existing connected Gmail mailboxes will require new OAuth credentials to sync or send until reconfigured.')) {
      return;
    }
    setClearingGmailCfg(true);
    setGmailCfgResult(null);
    try {
      const cfg = await api.clearGmailOAuthConfig();
      setGmailConfig(cfg);
      setGmailClientId('');
      setGmailClientSecret('');
      setGmailCustomRedirect('');
      onNotify('ok', 'Gmail OAuth credentials cleared.');
    } catch (err: any) {
      onNotify('err', err.message);
    } finally {
      setClearingGmailCfg(false);
    }
  };

  const handleCopyRedirectUri = async () => {
    const uri = gmailConfig?.redirectUri;
    if (!uri) return;
    try {
      await navigator.clipboard.writeText(uri);
      setCopiedRedirect(true);
      setTimeout(() => setCopiedRedirect(false), 2000);
    } catch {}
  };

  const handleConnectSmtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setConnectingSmtp(true);
    try {
      await api.connectSmtpEmailAccount(smtpForm);
      setShowSmtpModal(false);
      setSmtpForm(f => ({ ...f, email_address: '', smtp_pass: '' }));
      onNotify('ok', 'SMTP / IMAP mailbox verified and connected!');
      onRefresh();
    } catch (err: any) {
      onNotify('err', err.message);
    } finally {
      setConnectingSmtp(false);
    }
  };

  const handleSaveGlobalSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    try {
      await api.saveEmailSettings({
        ...settings,
        ...(msSecretInput.trim() ? { MICROSOFT_CLIENT_SECRET: msSecretInput.trim() } : {})
      });
      setMsSecretInput('');
      onNotify('ok', 'Email AI, Tracking, Compliance & Outlook OAuth settings saved!');
      const refreshed = await api.getEmailSettings();
      setSettings(refreshed.settings || {});
    } catch (err: any) {
      onNotify('err', err.message);
    } finally {
      setSavingSettings(false);
    }
  };

  const getStatusBadge = (status: string) => {
    switch (status) {
      case 'active':
        return { label: 'Connected', cls: 'bg-emerald-100 text-emerald-800 border-emerald-200' };
      case 'needs_reauth':
        return { label: 'Needs Reauthorization', cls: 'bg-amber-100 text-amber-900 border-amber-200' };
      case 'error':
        return { label: 'Error', cls: 'bg-rose-100 text-rose-800 border-rose-200' };
      default:
        return { label: status || 'Disconnected', cls: 'bg-slate-100 text-slate-700 border-slate-200' };
    }
  };

  const getProviderMeta = (provider: string) => {
    if (provider === 'gmail_oauth') return { label: 'Gmail OAuth', badgeCls: 'bg-rose-50 text-rose-700 border-rose-200', icon: Mail };
    if (provider === 'microsoft_oauth') return { label: 'Outlook / M365', badgeCls: 'bg-sky-50 text-sky-700 border-sky-200', icon: Mail };
    return { label: 'SMTP / IMAP', badgeCls: 'bg-slate-100 text-slate-700 border-slate-200', icon: Server };
  };

  return (
    <div className="space-y-6 text-xs">
      {/* SECTION 1: GMAIL INTEGRATION CONFIGURATION (APP-LEVEL CREDENTIALS) */}
      <form onSubmit={handleSaveGmailConfig} className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <KeyRound className="w-4 h-4 text-rose-600" />
              <h3 className="text-sm font-bold text-slate-900">Gmail Integration Configuration</h3>
              <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase border ${
                gmailConfig?.status === 'configured'
                  ? 'bg-emerald-100 text-emerald-800 border-emerald-200'
                  : gmailConfig?.status === 'partial'
                    ? 'bg-amber-100 text-amber-800 border-amber-200'
                    : 'bg-slate-100 text-slate-600 border-slate-200'
              }`}>
                {gmailConfig?.status === 'configured' ? 'Configured' : gmailConfig?.status === 'partial' ? 'Incomplete Credentials' : 'Not Configured'}
              </span>
              <HowToConnectButton onClick={() => onOpenGuide('gmail_email')} label="Setup Guide" />
            </div>
            <p className="text-slate-500">
              Configure SocialManager's Google OAuth 2.0 application credentials once here (kept separate from YouTube OAuth). After saving, connect as many individual Gmail mailboxes as you want below.
            </p>
          </div>
        </div>

        {/* Exact Backend-Calculated OAuth Redirect URI */}
        <div className="p-3.5 bg-indigo-50/60 border border-indigo-200 rounded-xl space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="font-bold text-indigo-950">OAuth Redirect URI (Add to Google Cloud Console → Authorized redirect URIs)</span>
            <button
              type="button"
              onClick={() => setShowAdvancedRedirect(v => !v)}
              className="text-[11px] font-semibold text-indigo-700 hover:underline"
            >
              {showAdvancedRedirect ? 'Hide Override' : 'Custom Proxy Override'}
            </button>
          </div>
          <div className="flex items-center gap-2">
            <code className="flex-1 px-3 py-2 rounded-lg bg-white border border-indigo-200 font-mono text-[11px] text-slate-800 break-all">
              {gmailConfig?.redirectUri || 'Resolving callback URI...'}
            </code>
            <button
              type="button"
              onClick={handleCopyRedirectUri}
              className="px-3 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-semibold flex items-center gap-1.5 shrink-0"
            >
              {copiedRedirect ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedRedirect ? 'Copied!' : 'Copy URI'}</span>
            </button>
          </div>
          <p className="text-[11px] text-indigo-800/80">
            Calculated live from this server environment. Must match character-for-character in Google Cloud Console to prevent <code className="font-mono">Error 400: redirect_uri_mismatch</code>.
          </p>
          {showAdvancedRedirect && (
            <div className="pt-2">
              <label className="block font-semibold text-indigo-950 mb-1">Optional Custom Redirect URI Override (leave blank for automatic)</label>
              <input
                type="url"
                value={gmailCustomRedirect}
                onChange={e => setGmailCustomRedirect(e.target.value)}
                placeholder="https://your-production-domain.com/api/auth/gmail/callback"
                className="w-full px-3 py-2 rounded-lg border border-indigo-200 bg-white font-mono text-[11px]"
              />
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <label className="font-semibold text-slate-700 block mb-1">Google OAuth Client ID</label>
            <input
              type="text"
              value={gmailClientId}
              onChange={e => setGmailClientId(e.target.value)}
              placeholder="xxxxxxxxxxxx-xxxxxxxxxxxxxxxx.apps.googleusercontent.com"
              className="w-full px-3 py-2 rounded-xl border border-slate-200 font-mono text-[11px] outline-none focus:border-indigo-500"
            />
          </div>
          <div>
            <label className="font-semibold text-slate-700 block mb-1 flex items-center gap-1.5">
              <Lock className="w-3 h-3 text-slate-500" />
              <span>Google OAuth Client Secret {gmailConfig?.hasClientSecret ? '(Saved & Encrypted — enter new value to update)' : ''}</span>
            </label>
            <input
              type="password"
              value={gmailClientSecret}
              onChange={e => setGmailClientSecret(e.target.value)}
              placeholder={gmailConfig?.hasClientSecret ? '••••••••••••••••••••' : 'GOCSPX-...'}
              className="w-full px-3 py-2 rounded-xl border border-slate-200 font-mono text-[11px] outline-none focus:border-indigo-500"
            />
          </div>
        </div>

        {gmailCfgResult && (
          <div className={`p-3 rounded-xl border flex items-center gap-2 ${
            gmailCfgResult.ok ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}>
            {gmailCfgResult.ok ? <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" /> : <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />}
            <span>{gmailCfgResult.msg}</span>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span className="text-[11px] text-slate-400">
            {gmailConfig?.updatedAt ? `Last updated: ${new Date(gmailConfig.updatedAt).toLocaleString()}` : 'Secrets are encrypted with AES-256-GCM server-side.'}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {(gmailConfig?.clientId || gmailConfig?.hasClientSecret) && (
              <button
                type="button"
                onClick={handleClearGmailConfig}
                disabled={clearingGmailCfg}
                className="px-3 py-2 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 font-semibold"
              >
                {clearingGmailCfg ? 'Clearing...' : 'Clear Credentials'}
              </button>
            )}
            <button
              type="button"
              onClick={handleTestGmailConfig}
              disabled={testingGmailCfg || !gmailConfigured}
              className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 font-semibold flex items-center gap-1.5 disabled:opacity-50"
            >
              {testingGmailCfg ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />}
              Test Configuration
            </button>
            <button
              type="submit"
              disabled={savingGmailCfg}
              className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold flex items-center gap-1.5 disabled:opacity-50"
            >
              {savingGmailCfg ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
              Save Configuration
            </button>
          </div>
        </div>
      </form>

      {/* SECTION 2: REDESIGNED MULTI-ACCOUNT CONNECTED MAILBOXES */}
      <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
          <div>
            <h3 className="text-sm font-bold text-slate-900">Connected Email Accounts ({accounts.length})</h3>
            <p className="text-slate-500">Connect multiple Gmail, Outlook / Microsoft 365, and SMTP/IMAP accounts independently without overwriting sibling mailboxes.</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {gmailConfigured ? (
              <a
                href={api.getGmailConnectHref()}
                className="px-3.5 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold flex items-center gap-1.5 shadow-2xs"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{gmailAccounts.length > 0 ? 'Connect Another Gmail Account' : 'Connect Gmail'}</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            ) : (
              <button
                type="button"
                onClick={() => onNotify('err', 'Configure and save Gmail OAuth Client ID & Client Secret in the panel above before connecting Gmail accounts.')}
                className="px-3.5 py-2 rounded-xl bg-rose-100 text-rose-700 border border-rose-200 font-bold flex items-center gap-1.5 cursor-not-allowed"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Connect Gmail (Setup Required Above)</span>
              </button>
            )}

            <div className="flex items-center gap-1">
              <a
                href={api.getOutlookConnectHref()}
                className="px-3.5 py-2 rounded-xl bg-sky-600 hover:bg-sky-700 text-white font-bold flex items-center gap-1.5 shadow-2xs"
              >
                <Plus className="w-3.5 h-3.5" /> Connect Outlook
                <ExternalLink className="w-3 h-3" />
              </a>
              <HowToConnectButton onClick={() => onOpenGuide('outlook_email')} label="" />
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setShowSmtpModal(true)}
                className="px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold flex items-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" /> Add SMTP / IMAP
              </button>
              <HowToConnectButton onClick={() => onOpenGuide('smtp_imap')} label="" />
            </div>
          </div>
        </div>

        {accounts.length === 0 ? (
          <div className="p-8 border border-dashed border-slate-300 rounded-xl text-center space-y-2 text-slate-500">
            <Mail className="w-7 h-7 text-slate-300 mx-auto" />
            <div className="font-semibold text-slate-700">No email accounts connected yet.</div>
            <p className="text-[11px] max-w-md mx-auto">
              Save your Google OAuth credentials above to connect multiple Gmail accounts, authorize Outlook / M365, or add custom SMTP/IMAP credentials.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            {accounts.map(a => {
              const badge = getStatusBadge(a.status);
              const prov = getProviderMeta(a.provider);
              const ProvIcon = prov.icon;
              return (
                <div key={a.id} className="p-4 rounded-2xl border border-slate-200 bg-slate-50/70 space-y-3 flex flex-col justify-between">
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2.5">
                      <div className="flex items-start gap-2.5 min-w-0">
                        {a.avatar_url ? (
                          <img src={a.avatar_url} alt="" className="w-9 h-9 rounded-full object-cover border border-slate-200 shrink-0" />
                        ) : (
                          <div className="w-9 h-9 rounded-xl bg-white border border-slate-200 flex items-center justify-center shrink-0">
                            <ProvIcon className="w-4 h-4 text-slate-700" />
                          </div>
                        )}
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-bold text-slate-900 text-sm truncate">
                              {a.custom_label || a.display_name}
                            </span>
                            {a.is_default === 1 && (
                              <span className="px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800 text-[10px] font-bold uppercase">Default</span>
                            )}
                          </div>
                          <div className="font-mono text-[11px] text-slate-600 truncate">{a.email_address}</div>
                        </div>
                      </div>

                      <div className="flex flex-col items-end gap-1 shrink-0">
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border ${badge.cls}`}>
                          {badge.label}
                        </span>
                        <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${prov.badgeCls}`}>
                          {prov.label}
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500">
                      <span>Last sync: <strong>{a.last_synced_at ? new Date(a.last_synced_at).toLocaleString() : 'Never'}</strong></span>
                      <span>•</span>
                      <span>Quota today: <strong>{a.sent_today}/{a.daily_limit}</strong></span>
                      {a.custom_label && a.display_name !== a.custom_label && (
                        <>
                          <span>•</span>
                          <span>Profile: {a.display_name}</span>
                        </>
                      )}
                    </div>

                    {a.last_error && (
                      <div className="p-2 rounded-lg bg-rose-50 border border-rose-200 text-[11px] text-rose-700 flex items-start gap-1.5">
                        <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>{a.last_error}</span>
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 pt-2.5 border-t border-slate-200/80">
                    <button
                      type="button"
                      onClick={async () => {
                        setTestingId(a.id);
                        try {
                          const r = await api.testEmailAccount(a.id);
                          onNotify('ok', r.message);
                          onRefresh();
                        } catch (err: any) {
                          onNotify('err', err.message);
                          onRefresh();
                        } finally {
                          setTestingId(null);
                        }
                      }}
                      disabled={testingId === a.id}
                      className="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 hover:bg-indigo-50 text-slate-700 font-semibold flex items-center gap-1"
                    >
                      {testingId === a.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3 text-emerald-600" />}
                      Test Connection
                    </button>

                    <button
                      type="button"
                      onClick={async () => {
                        setSyncingId(a.id);
                        try {
                          const r = await api.syncEmailAccount(a.id);
                          onNotify('ok', `Synced ${a.email_address}: ${r.synced} new message(s).`);
                          onRefresh();
                        } catch (err: any) {
                          onNotify('err', err.message);
                          onRefresh();
                        } finally {
                          setSyncingId(null);
                        }
                      }}
                      disabled={syncingId === a.id}
                      className="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 font-semibold flex items-center gap-1"
                    >
                      <RefreshCw className={`w-3 h-3 ${syncingId === a.id ? 'animate-spin' : ''}`} />
                      Sync
                    </button>

                    {a.provider === 'gmail_oauth' ? (
                      <a
                        href={api.getGmailConnectHref({ reconnectEmail: a.email_address, accountId: a.id })}
                        className={`px-2.5 py-1.5 rounded-lg font-semibold flex items-center gap-1 border ${
                          a.status === 'needs_reauth'
                            ? 'bg-amber-500 border-amber-500 text-white hover:bg-amber-600'
                            : 'bg-white border-slate-200 hover:bg-slate-100 text-slate-700'
                        }`}
                      >
                        <RotateCcw className="w-3 h-3" /> Reconnect
                      </a>
                    ) : a.provider === 'microsoft_oauth' ? (
                      <a
                        href={api.getOutlookConnectHref({ accountId: a.id })}
                        className="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 font-semibold flex items-center gap-1"
                      >
                        <RotateCcw className="w-3 h-3" /> Reconnect
                      </a>
                    ) : null}

                    <button
                      type="button"
                      onClick={() => setEditingAccount(a)}
                      className="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 font-semibold flex items-center gap-1"
                    >
                      <Edit2 className="w-3 h-3" /> Settings
                    </button>

                    <button
                      type="button"
                      onClick={async () => {
                        if (!confirm(`Disconnect "${a.email_address}"? Other connected email accounts will not be affected.`)) return;
                        await api.deleteEmailAccount(a.id);
                        onNotify('ok', `Disconnected ${a.email_address}.`);
                        onRefresh();
                      }}
                      className="px-2.5 py-1.5 rounded-lg bg-white border border-rose-200 hover:bg-rose-50 text-rose-600 font-semibold ml-auto flex items-center gap-1"
                    >
                      <Trash2 className="w-3 h-3" /> Disconnect
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Global AI, Tracking, Business Hours & Microsoft OAuth Credentials */}
      <form onSubmit={handleSaveGlobalSettings} className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
        <h3 className="text-sm font-bold text-slate-900 border-b border-slate-100 pb-2">Email AI, Tracking, Working Hours &amp; OAuth Preferences</h3>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label className="font-semibold text-slate-700 block mb-1">Email AI Provider</label>
            <select value={settings.EMAIL_AI_PROVIDER || 'auto'} onChange={e => setSettings(s => ({ ...s, EMAIL_AI_PROVIDER: e.target.value }))} className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white">
              <option value="auto">Auto (Gemini / OpenAI)</option>
              <option value="gemini">Google Gemini</option>
              <option value="openai">OpenAI / Compatible</option>
            </select>
          </div>
          <div>
            <label className="font-semibold text-slate-700 block mb-1">Default AI Tone</label>
            <select value={settings.EMAIL_AI_DEFAULT_TONE || 'professional'} onChange={e => setSettings(s => ({ ...s, EMAIL_AI_DEFAULT_TONE: e.target.value }))} className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white">
              <option value="professional">Professional</option>
              <option value="friendly">Friendly</option>
              <option value="casual">Casual</option>
              <option value="persuasive">Persuasive</option>
              <option value="formal">Formal</option>
            </select>
          </div>
          <div>
            <label className="font-semibold text-slate-700 block mb-1">Global Daily Limit Default</label>
            <input type="number" value={settings.EMAIL_DAILY_SEND_LIMIT || '500'} onChange={e => setSettings(s => ({ ...s, EMAIL_DAILY_SEND_LIMIT: e.target.value }))} className="w-full px-3 py-2 rounded-xl border border-slate-200" />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label className="font-semibold text-slate-700 block mb-1">Business Hours Start (UTC)</label>
            <input value={settings.EMAIL_BUSINESS_HOURS_START || '09:00'} onChange={e => setSettings(s => ({ ...s, EMAIL_BUSINESS_HOURS_START: e.target.value }))} className="w-full px-3 py-2 rounded-xl border border-slate-200" />
          </div>
          <div>
            <label className="font-semibold text-slate-700 block mb-1">Business Hours End (UTC)</label>
            <input value={settings.EMAIL_BUSINESS_HOURS_END || '18:00'} onChange={e => setSettings(s => ({ ...s, EMAIL_BUSINESS_HOURS_END: e.target.value }))} className="w-full px-3 py-2 rounded-xl border border-slate-200" />
          </div>
          <div>
            <label className="font-semibold text-slate-700 block mb-1">Default Timezone</label>
            <input value={settings.EMAIL_DEFAULT_TIMEZONE || 'UTC'} onChange={e => setSettings(s => ({ ...s, EMAIL_DEFAULT_TIMEZONE: e.target.value }))} className="w-full px-3 py-2 rounded-xl border border-slate-200" />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-slate-100">
          <div>
            <label className="font-semibold text-slate-700 block mb-1">Microsoft Client ID (Outlook OAuth)</label>
            <input value={settings.MICROSOFT_CLIENT_ID || ''} onChange={e => setSettings(s => ({ ...s, MICROSOFT_CLIENT_ID: e.target.value }))} className="w-full px-3 py-2 rounded-xl border border-slate-200 font-mono" />
          </div>
          <div>
            <label className="font-semibold text-slate-700 block mb-1">Microsoft Client Secret {settings.hasMicrosoftSecret ? '(Configured)' : ''}</label>
            <input type="password" value={msSecretInput} onChange={e => setMsSecretInput(e.target.value)} placeholder="Leave blank to keep existing" className="w-full px-3 py-2 rounded-xl border border-slate-200 font-mono" />
          </div>
          <div>
            <label className="font-semibold text-slate-700 block mb-1">Microsoft Tenant ID</label>
            <input value={settings.MICROSOFT_TENANT_ID || 'common'} onChange={e => setSettings(s => ({ ...s, MICROSOFT_TENANT_ID: e.target.value }))} className="w-full px-3 py-2 rounded-xl border border-slate-200 font-mono" />
          </div>
        </div>

        <div className="flex flex-wrap gap-4">
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={settings.EMAIL_TRACK_OPENS !== '0'} onChange={e => setSettings(s => ({ ...s, EMAIL_TRACK_OPENS: e.target.checked ? '1' : '0' }))} />
            <span>Enable Open Tracking Pixel</span>
          </label>
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={settings.EMAIL_TRACK_CLICKS !== '0'} onChange={e => setSettings(s => ({ ...s, EMAIL_TRACK_CLICKS: e.target.checked ? '1' : '0' }))} />
            <span>Enable Link Click Tracking</span>
          </label>
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={settings.EMAIL_AUTO_CREATE_CONTACTS !== '0'} onChange={e => setSettings(s => ({ ...s, EMAIL_AUTO_CREATE_CONTACTS: e.target.checked ? '1' : '0' }))} />
            <span>Auto-create deduplicated contacts from emails</span>
          </label>
        </div>

        <div className="flex justify-end">
          <button type="submit" disabled={savingSettings} className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-bold flex items-center gap-1.5">
            {savingSettings ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            Save Email Settings
          </button>
        </div>
      </form>

      {/* SMTP / IMAP Connect Modal */}
      {showSmtpModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <form onSubmit={handleConnectSmtp} className="bg-white rounded-2xl border border-slate-200 w-full max-w-lg p-5 space-y-3">
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <span className="font-bold text-sm text-slate-900">Connect SMTP / IMAP Mailbox</span>
              <button type="button" onClick={() => setShowSmtpModal(false)}>✕</button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input required type="email" value={smtpForm.email_address} onChange={e => setSmtpForm(f => ({ ...f, email_address: e.target.value, smtp_user: f.smtp_user || e.target.value }))} placeholder="Email Address *" className="px-3 py-2 rounded-xl border border-slate-200" />
              <input value={smtpForm.custom_label} onChange={e => setSmtpForm(f => ({ ...f, custom_label: e.target.value }))} placeholder="Custom Label (e.g. Sales Inbox)" className="px-3 py-2 rounded-xl border border-slate-200" />
            </div>
            <div className="grid grid-cols-3 gap-2">
              <input required value={smtpForm.smtp_host} onChange={e => setSmtpForm(f => ({ ...f, smtp_host: e.target.value }))} placeholder="SMTP Host *" className="col-span-2 px-3 py-2 rounded-xl border border-slate-200" />
              <input required type="number" value={smtpForm.smtp_port} onChange={e => setSmtpForm(f => ({ ...f, smtp_port: Number(e.target.value) }))} placeholder="Port" className="px-3 py-2 rounded-xl border border-slate-200" />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input required value={smtpForm.smtp_user} onChange={e => setSmtpForm(f => ({ ...f, smtp_user: e.target.value }))} placeholder="SMTP Username *" className="px-3 py-2 rounded-xl border border-slate-200" />
              <input required type="password" value={smtpForm.smtp_pass} onChange={e => setSmtpForm(f => ({ ...f, smtp_pass: e.target.value }))} placeholder="SMTP / App Password *" className="px-3 py-2 rounded-xl border border-slate-200" />
            </div>
            <div className="grid grid-cols-3 gap-2">
              <input value={smtpForm.imap_host} onChange={e => setSmtpForm(f => ({ ...f, imap_host: e.target.value }))} placeholder="IMAP Host (optional)" className="col-span-2 px-3 py-2 rounded-xl border border-slate-200" />
              <input type="number" value={smtpForm.imap_port} onChange={e => setSmtpForm(f => ({ ...f, imap_port: Number(e.target.value) }))} placeholder="993" className="px-3 py-2 rounded-xl border border-slate-200" />
            </div>
            <button type="submit" disabled={connectingSmtp} className="w-full py-2.5 bg-slate-900 text-white rounded-xl font-bold">
              {connectingSmtp ? 'Verifying Handshake...' : 'Verify & Connect Mailbox'}
            </button>
          </form>
        </div>
      )}

      {/* Edit Account Settings Modal */}
      {editingAccount && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 w-full max-w-md p-5 space-y-3">
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <span className="font-bold text-sm">Edit Account — {editingAccount.email_address}</span>
              <button onClick={() => setEditingAccount(null)}>✕</button>
            </div>
            <input value={editingAccount.custom_label || ''} onChange={e => setEditingAccount({ ...editingAccount, custom_label: e.target.value })} placeholder="Custom Label" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            <input value={editingAccount.sender_name || ''} onChange={e => setEditingAccount({ ...editingAccount, sender_name: e.target.value })} placeholder="Sender Display Name" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            <input value={editingAccount.reply_to || ''} onChange={e => setEditingAccount({ ...editingAccount, reply_to: e.target.value })} placeholder="Reply-To Email" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            <textarea rows={3} value={editingAccount.signature_html || ''} onChange={e => setEditingAccount({ ...editingAccount, signature_html: e.target.value })} placeholder="HTML Email Signature" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={editingAccount.is_default === 1} onChange={e => setEditingAccount({ ...editingAccount, is_default: e.target.checked ? 1 : 0 })} />
              <span>Set as Default Sending Account</span>
            </label>
            <button
              onClick={async () => {
                await api.updateEmailAccount(editingAccount.id, {
                  custom_label: editingAccount.custom_label,
                  sender_name: editingAccount.sender_name,
                  reply_to: editingAccount.reply_to,
                  signature_html: editingAccount.signature_html,
                  is_default: editingAccount.is_default === 1
                });
                setEditingAccount(null);
                onNotify('ok', 'Account settings updated!');
                onRefresh();
              }}
              className="w-full py-2.5 bg-indigo-600 text-white rounded-xl font-bold"
            >
              Save Changes
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
