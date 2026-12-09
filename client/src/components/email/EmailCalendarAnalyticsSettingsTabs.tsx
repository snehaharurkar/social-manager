import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  BarChart3,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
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
import {
  ConfirmDialog,
  InfoHint,
  getAccountDisplayName,
  getAccountStatusInfo,
  getProviderDisplayName
} from './emailUiUtils';

// ============================================================================
// 1. EMAIL SCHEDULING & CALENDAR TAB (Kept for backwards compatibility)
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
          <h3 className="text-sm font-bold text-slate-900">Scheduled Emails &amp; Failed Retries</h3>
          <p className="text-slate-500">Queued emails are dispatched automatically on schedule.</p>
        </div>
        <button type="button" onClick={loadSchedule} className="px-3 py-1.5 rounded-xl border border-slate-200 bg-white font-semibold flex items-center gap-1.5">
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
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
                      To: {JSON.parse(m.to_json || '[]')[0]?.email || ''} · {m.scheduled_at ? new Date(m.scheduled_at).toLocaleString() : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={async () => {
                        await api.retryEmailMessage(m.id);
                        onNotify('ok', 'Email dispatched immediately!');
                        await loadSchedule();
                      }}
                      className="px-2 py-1 rounded-lg bg-indigo-600 text-white font-semibold"
                    >
                      Send Now
                    </button>
                    <button type="button" onClick={async () => { await api.deleteEmailMessage(m.id, true); await loadSchedule(); }} className="text-slate-400 hover:text-rose-600 p-1">
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
          <div className="font-bold text-slate-900 flex items-center gap-1.5"><Clock className="w-4 h-4 text-sky-600" /> Scheduled Campaigns ({campaigns.length})</div>
          {campaigns.length === 0 ? (
            <p className="text-slate-400 py-6 text-center">No scheduled campaigns.</p>
          ) : (
            <div className="divide-y divide-slate-100">
              {campaigns.map(c => (
                <div key={c.id} className="py-2.5 flex items-center justify-between gap-2">
                  <div>
                    <div className="font-bold text-slate-900">{c.name}</div>
                    <div className="text-[11px] text-slate-500">
                      Next Run: {c.scheduled_at ? new Date(c.scheduled_at).toLocaleString() : 'N/A'}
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
                    type="button"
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
// 2. REPORTS & ANALYTICS TAB (Real DB Data + Charts + Date Filters)
// ============================================================================
export const EmailAnalyticsTab: React.FC<{ selectedAccountId: string }> = ({ selectedAccountId }) => {
  const [dateRange, setDateRange] = useState<'7' | '30' | '90' | 'all'>('30');
  const [reportSubTab, setReportSubTab] = useState<'performance' | 'delivery' | 'audit'>('performance');
  const [data, setData] = useState<EmailAnalyticsData | null>(null);
  const [deliveryLogs, setDeliveryLogs] = useState<any[]>([]);
  const [auditLogs, setAuditLogs] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadReports = async () => {
    setLoading(true);
    setError(null);
    try {
      const [a, d, au] = await Promise.all([
        api.getEmailAnalytics(selectedAccountId, dateRange),
        api.getEmailDeliveryLogs(),
        api.getEmailAuditLogs()
      ]);
      setData(a);
      setDeliveryLogs(d);
      setAuditLogs(au);
    } catch (err: any) {
      setError(err.message || 'Could not load email reports.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadReports();
  }, [selectedAccountId, dateRange]);

  const ov = data?.overview;
  const dailySeries = data?.dailySeries || [];
  const maxDailySent = Math.max(1, ...dailySeries.map(d => Math.max(d.sent, d.opens, d.failed)));
  const topCampaigns = data?.topCampaigns || [];

  const metricCards = [
    {
      label: 'Emails Sent',
      value: ov?.totalSent ?? 0,
      help: 'Total emails handed off to your connected email provider.'
    },
    {
      label: 'Delivered',
      value: ov?.delivered ?? 0,
      help: 'Sent emails that did not bounce back.'
    },
    {
      label: 'Failed',
      value: ov?.failed ?? 0,
      help: 'Emails that failed to send due to an account or connection error.'
    },
    {
      label: 'Bounced',
      value: ov?.bounced ?? 0,
      help: 'Emails rejected because the recipient address could not receive mail.'
    },
    {
      label: 'Opens',
      value: ov?.opens ?? 0,
      help: 'Unique emails opened (recorded when open tracking is enabled).'
    },
    {
      label: 'Clicks',
      value: ov?.clicks ?? 0,
      help: 'Unique emails where a recipient clicked a tracked link.'
    },
    {
      label: 'Replies',
      value: ov?.replies ?? 0,
      help: 'Outbound emails that received a reply.'
    }
  ];

  return (
    <div className="space-y-5 text-xs">
      {/* Header + Date Filter */}
      <div className="bg-white border border-slate-200 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-slate-900">Email Performance Reports</h3>
          <p className="text-slate-500">Live counts recorded from your connected mailboxes, campaigns, and tracking links.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-xl">
            {[
              { id: '7', label: 'Last 7 days' },
              { id: '30', label: 'Last 30 days' },
              { id: '90', label: 'Last 90 days' },
              { id: 'all', label: 'All time' }
            ].map(opt => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setDateRange(opt.id as any)}
                className={`px-3 py-1.5 rounded-lg font-semibold transition ${
                  dateRange === opt.id ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={loadReports}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 font-semibold flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
          </button>
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {data?.trackingNotice && (
        <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-slate-600 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-indigo-600 shrink-0" />
          <span>{data.trackingNotice}</span>
        </div>
      )}

      {/* 7 Clear Metric Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3">
        {metricCards.map((k, idx) => (
          <div key={idx} className="bg-white border border-slate-200 rounded-2xl p-4 space-y-1">
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11px] font-semibold text-slate-500">{k.label}</span>
              <InfoHint text={k.help} />
            </div>
            <div className="text-xl font-bold text-slate-900">{loading ? '—' : k.value}</div>
            <p className="text-[10px] text-slate-400 leading-snug">{k.help}</p>
          </div>
        ))}
      </div>

      {/* Report Sub-tabs */}
      <div className="flex flex-wrap items-center gap-2">
        {[
          { id: 'performance', label: 'Charts & Campaign Performance' },
          { id: 'delivery', label: `Delivery Logs (${deliveryLogs.length})` },
          { id: 'audit', label: `Activity History (${auditLogs.length})` }
        ].map(tab => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setReportSubTab(tab.id as any)}
            className={`px-3.5 py-2 rounded-xl font-bold transition ${
              reportSubTab === tab.id ? 'bg-slate-900 text-white' : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Sub-tab 1: Daily Activity Chart + Campaign Performance */}
      {reportSubTab === 'performance' && (
        <div className="space-y-5">
          {/* Daily Activity Chart */}
          <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h4 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                  <BarChart3 className="w-4 h-4 text-indigo-600" /> Daily Email Activity
                </h4>
                <p className="text-[11px] text-slate-500">Shows real daily counts of sent, opened, and failed emails.</p>
              </div>
              <div className="flex items-center gap-3 text-[11px]">
                <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-xs bg-indigo-600 inline-block" /> Sent</span>
                <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-xs bg-emerald-500 inline-block" /> Opens</span>
                <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-xs bg-rose-500 inline-block" /> Failed</span>
              </div>
            </div>

            {dailySeries.length === 0 ? (
              <div className="py-10 text-center text-slate-400 border border-dashed border-slate-200 rounded-xl">
                No outbound emails recorded in this date range yet. Send a test email or campaign to see daily activity here.
              </div>
            ) : (
              <div className="flex items-end gap-2 h-44 pt-4 overflow-x-auto border-b border-slate-200 pb-2">
                {dailySeries.map(row => (
                  <div key={row.day} className="flex flex-col items-center justify-end gap-1 min-w-[36px] flex-1 h-full">
                    <div className="flex items-end gap-0.5 h-32 w-full justify-center">
                      <div
                        title={`${row.day}: ${row.sent} sent`}
                        className="w-2.5 rounded-t bg-indigo-600 transition-all"
                        style={{ height: `${Math.max(row.sent > 0 ? 6 : 0, Math.round((row.sent / maxDailySent) * 100))}%` }}
                      />
                      <div
                        title={`${row.day}: ${row.opens} opens`}
                        className="w-2.5 rounded-t bg-emerald-500 transition-all"
                        style={{ height: `${Math.max(row.opens > 0 ? 6 : 0, Math.round((row.opens / maxDailySent) * 100))}%` }}
                      />
                      {row.failed > 0 && (
                        <div
                          title={`${row.day}: ${row.failed} failed`}
                          className="w-2.5 rounded-t bg-rose-500 transition-all"
                          style={{ height: `${Math.max(6, Math.round((row.failed / maxDailySent) * 100))}%` }}
                        />
                      )}
                    </div>
                    <span className="text-[10px] text-slate-400 whitespace-nowrap">{row.day.slice(5)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Campaign Performance Table */}
          <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
            <div>
              <h4 className="text-sm font-bold text-slate-900">Campaign Performance</h4>
              <p className="text-[11px] text-slate-500">How each campaign performed with real delivery and engagement rates.</p>
            </div>

            {topCampaigns.length === 0 ? (
              <div className="py-8 text-center text-slate-400 border border-dashed border-slate-200 rounded-xl">
                No campaigns found for this date range yet.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead className="bg-slate-50 border-b border-slate-200 text-[11px] uppercase text-slate-500">
                    <tr>
                      <th className="py-2.5 px-3">Campaign</th>
                      <th className="py-2.5 px-3">Status</th>
                      <th className="py-2.5 px-3">Sent</th>
                      <th className="py-2.5 px-3">Delivered</th>
                      <th className="py-2.5 px-3">Opens</th>
                      <th className="py-2.5 px-3">Clicks</th>
                      <th className="py-2.5 px-3">Replies</th>
                      <th className="py-2.5 px-3">Failed / Bounced</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {topCampaigns.map(c => {
                      const sent = Number(c.sent_count || 0);
                      const openRate = sent > 0 ? Math.round((Number(c.open_count || 0) / sent) * 100) : 0;
                      const clickRate = sent > 0 ? Math.round((Number(c.click_count || 0) / sent) * 100) : 0;
                      return (
                        <tr key={c.id} className="hover:bg-slate-50">
                          <td className="py-2.5 px-3 font-bold text-slate-900">{c.name}</td>
                          <td className="py-2.5 px-3 capitalize text-slate-600">{c.status}</td>
                          <td className="py-2.5 px-3 font-semibold">{sent}</td>
                          <td className="py-2.5 px-3">{c.delivered_count || Math.max(0, sent - (c.bounce_count || 0))}</td>
                          <td className="py-2.5 px-3">{c.open_count || 0} ({openRate}%)</td>
                          <td className="py-2.5 px-3">{c.click_count || 0} ({clickRate}%)</td>
                          <td className="py-2.5 px-3">{c.reply_count || 0}</td>
                          <td className="py-2.5 px-3 text-rose-700">{c.failed_count || 0} / {c.bounce_count || 0}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Sub-tab 2: Delivery Logs */}
      {reportSubTab === 'delivery' && (
        <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-2.5">
          <div className="font-bold text-slate-900 flex items-center gap-1.5"><BarChart3 className="w-4 h-4 text-indigo-600" /> Recent Delivery Logs</div>
          <div className="divide-y divide-slate-100 max-h-96 overflow-y-auto">
            {deliveryLogs.length === 0 ? (
              <p className="text-slate-400 py-8 text-center">No email deliveries logged yet.</p>
            ) : (
              deliveryLogs.map(l => (
                <div key={l.id} className="py-2.5 flex items-center justify-between gap-2">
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
      )}

      {/* Sub-tab 3: Audit Logs */}
      {reportSubTab === 'audit' && (
        <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-2.5">
          <div className="font-bold text-slate-900 flex items-center gap-1.5"><ShieldCheck className="w-4 h-4 text-emerald-600" /> Email Activity History</div>
          <div className="divide-y divide-slate-100 max-h-96 overflow-y-auto">
            {auditLogs.length === 0 ? (
              <p className="text-slate-400 py-8 text-center">No activity events recorded yet.</p>
            ) : (
              auditLogs.map(a => (
                <div key={a.id} className="py-2.5 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-100 mr-2">{a.action}</span>
                    <span className="text-slate-700">{a.details}</span>
                  </div>
                  <span className="text-[10px] text-slate-400 shrink-0">{new Date(a.created_at).toLocaleString()}</span>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
};

// ============================================================================
// 3. GUIDED EMAIL CONNECTIONS & SETTINGS TAB
// ============================================================================
export const EmailSettingsTab: React.FC<{
  accounts: EmailAccount[];
  onRefresh: () => void;
  onNotify: (type: 'ok' | 'err', msg: string) => void;
  onOpenGuide: (id: IntegrationGuideId) => void;
  onOpenConnectAccount?: () => void;
  initialAction?: string | null;
  onClearInitialAction?: () => void;
}> = ({
  accounts,
  onRefresh,
  onNotify,
  onOpenGuide,
  onOpenConnectAccount,
  initialAction,
  onClearInitialAction
}) => {
  const [testingId, setTestingId] = useState<string | null>(null);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [showSmtpModal, setShowSmtpModal] = useState(false);

  // Gmail & Microsoft OAuth App Setup (Collapsed by default when already configured)
  const [gmailConfig, setGmailConfig] = useState<GmailOAuthConfig | null>(null);
  const [oauthAppSetupOpen, setOauthAppSetupOpen] = useState(false);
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

  const [confirmState, setConfirmState] = useState<{
    title: string;
    description: string;
    confirmLabel: string;
    onConfirm: () => Promise<void>;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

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
        if (gmCfg.status !== 'configured' && accounts.length === 0) {
          setOauthAppSetupOpen(true);
        }
      }
      setSettings(settRes.settings || {});
    } catch {}
  };

  useEffect(() => {
    loadConfigAndSettings();
  }, []);

  useEffect(() => {
    if (!initialAction) return;
    if (initialAction === 'open-gmail-oauth' || initialAction === 'open-outlook-oauth') {
      setOauthAppSetupOpen(true);
    } else if (initialAction === 'open-smtp') {
      setShowSmtpModal(true);
    }
    onClearInitialAction?.();
  }, [initialAction]);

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
      const okMsg = 'Gmail OAuth configuration saved securely on the server.';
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

  const requestClearGmailConfig = () => {
    setConfirmState({
      title: 'Remove Gmail OAuth app credentials?',
      description: 'Existing connected Gmail accounts will need new OAuth credentials before they can sync or send again.',
      confirmLabel: 'Clear Credentials',
      onConfirm: async () => {
        setClearingGmailCfg(true);
        try {
          const cfg = await api.clearGmailOAuthConfig();
          setGmailConfig(cfg);
          setGmailClientId('');
          setGmailClientSecret('');
          setGmailCustomRedirect('');
          onNotify('ok', 'Gmail OAuth credentials cleared.');
        } finally {
          setClearingGmailCfg(false);
        }
      }
    });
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
      onNotify('ok', 'Email preferences saved!');
      const refreshed = await api.getEmailSettings();
      setSettings(refreshed.settings || {});
    } catch (err: any) {
      onNotify('err', err.message);
    } finally {
      setSavingSettings(false);
    }
  };

  const getProviderMeta = (provider: string) => {
    if (provider === 'gmail_oauth') return { label: getProviderDisplayName(provider), badgeCls: 'bg-rose-50 text-rose-700 border-rose-200', icon: Mail };
    if (provider === 'microsoft_oauth') return { label: getProviderDisplayName(provider), badgeCls: 'bg-sky-50 text-sky-700 border-sky-200', icon: Mail };
    return { label: getProviderDisplayName(provider), badgeCls: 'bg-slate-100 text-slate-700 border-slate-200', icon: Server };
  };

  return (
    <div className="space-y-6 text-xs">
      {/* SECTION 1: GUIDED CONNECTION OPTIONS & CONNECTED ACCOUNTS */}
      <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-4">
          <div className="space-y-1">
            <h3 className="text-base font-bold text-slate-900">Connect &amp; Manage Email Accounts</h3>
            <p className="text-slate-500">
              Connect one or more Gmail, Outlook, or custom business email accounts. Each account works independently.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {onOpenConnectAccount && (
              <button
                type="button"
                onClick={onOpenConnectAccount}
                className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold flex items-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" /> Connect Email Account
              </button>
            )}
            <HowToConnectButton onClick={() => onOpenGuide('gmail_email')} label="Gmail Guide" />
            <HowToConnectButton onClick={() => onOpenGuide('outlook_email')} label="Outlook Guide" />
            <HowToConnectButton onClick={() => onOpenGuide('smtp_imap')} label="SMTP Guide" />
          </div>
        </div>

        {/* Guided Provider Cards */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
          {/* Gmail Card */}
          <div className="p-4 rounded-2xl border border-slate-200 bg-slate-50/60 flex flex-col justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <span className="font-bold text-sm text-slate-900">Gmail / Google Workspace</span>
                <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                  gmailConfigured ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'
                }`}>
                  {gmailConfigured ? 'Ready' : 'Setup Needed'}
                </span>
              </div>
              <p className="text-[11px] text-slate-500">
                Sign in securely with Google to sync your inbox and send emails directly from Gmail.
              </p>
            </div>
            {gmailConfigured ? (
              <a
                href={api.getGmailConnectHref()}
                className="w-full py-2 px-3 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold flex items-center justify-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{gmailAccounts.length > 0 ? 'Connect another Gmail account' : 'Connect Gmail'}</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setOauthAppSetupOpen(true);
                  onNotify('err', 'Complete the Google OAuth setup below first, then click Connect Gmail.');
                }}
                className="w-full py-2 px-3 rounded-xl bg-rose-100 text-rose-800 border border-rose-200 font-bold flex items-center justify-center gap-1.5"
              >
                <KeyRound className="w-3.5 h-3.5" /> Set up Google OAuth Below
              </button>
            )}
          </div>

          {/* Outlook Card */}
          <div className="p-4 rounded-2xl border border-slate-200 bg-slate-50/60 flex flex-col justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <span className="font-bold text-sm text-slate-900">Outlook / Microsoft 365</span>
                <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                  settings.MICROSOFT_CLIENT_ID && settings.hasMicrosoftSecret ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-700'
                }`}>
                  {settings.MICROSOFT_CLIENT_ID && settings.hasMicrosoftSecret ? 'Ready' : 'OAuth'}
                </span>
              </div>
              <p className="text-[11px] text-slate-500">
                Connect Outlook.com, Hotmail, or Microsoft 365 work email accounts via Microsoft sign-in.
              </p>
            </div>
            <a
              href={api.getOutlookConnectHref()}
              className="w-full py-2 px-3 rounded-xl bg-sky-600 hover:bg-sky-700 text-white font-bold flex items-center justify-center gap-1.5"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Connect Outlook</span>
              <ExternalLink className="w-3 h-3" />
            </a>
          </div>

          {/* SMTP/IMAP Card */}
          <div className="p-4 rounded-2xl border border-slate-200 bg-slate-50/60 flex flex-col justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <span className="font-bold text-sm text-slate-900">Custom Email (SMTP / IMAP)</span>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-200 text-slate-700">Universal</span>
              </div>
              <p className="text-[11px] text-slate-500">
                Connect any custom domain, Zoho, Fastmail, or hosting mailbox with your server details.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowSmtpModal(true)}
              className="w-full py-2 px-3 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold flex items-center justify-center gap-1.5"
            >
              <Plus className="w-3.5 h-3.5" /> Add SMTP/IMAP account
            </button>
          </div>
        </div>

        {/* Connected Accounts List */}
        <div className="space-y-3 pt-2">
          <div className="flex items-center justify-between">
            <h4 className="text-sm font-bold text-slate-900">Connected Accounts ({accounts.length})</h4>
            <span className="text-[11px] text-slate-500">Test connections, sync messages, or customize sender details</span>
          </div>

          {accounts.length === 0 ? (
            <div className="p-8 border border-dashed border-slate-300 rounded-xl text-center space-y-2 text-slate-500">
              <Mail className="w-7 h-7 text-slate-300 mx-auto" />
              <div className="font-semibold text-slate-700">No email accounts connected yet</div>
              <p className="text-[11px] max-w-md mx-auto">
                Use one of the options above to connect Gmail, Outlook, or an SMTP/IMAP mailbox.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              {accounts.map(a => {
                const statusInfo = getAccountStatusInfo(a.status);
                const prov = getProviderMeta(a.provider);
                const ProvIcon = prov.icon;
                const accountName = getAccountDisplayName(a);
                const quotaLimit = Number(a.daily_limit || 500);
                const quotaSent = Number(a.sent_today || 0);
                const quotaPct = Math.min(100, Math.round((quotaSent / Math.max(1, quotaLimit)) * 100));

                return (
                  <div key={a.id} className="p-4 rounded-2xl border border-slate-200 bg-white space-y-3 flex flex-col justify-between shadow-2xs">
                    <div className="space-y-2.5">
                      <div className="flex items-start justify-between gap-2.5">
                        <div className="flex items-start gap-2.5 min-w-0">
                          {a.avatar_url ? (
                            <img src={a.avatar_url} alt="" className="w-9 h-9 rounded-full object-cover border border-slate-200 shrink-0" />
                          ) : (
                            <div className="w-9 h-9 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-center shrink-0">
                              <ProvIcon className="w-4 h-4 text-slate-700" />
                            </div>
                          )}
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="font-bold text-slate-900 text-sm truncate">
                                {accountName}
                              </span>
                              {a.is_default === 1 && (
                                <span className="px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800 text-[10px] font-bold uppercase">Default</span>
                              )}
                            </div>
                            <div className="font-mono text-[11px] text-slate-600 truncate">{a.email_address}</div>
                          </div>
                        </div>

                        <div className="flex flex-col items-end gap-1 shrink-0">
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border ${statusInfo.badgeClass}`}>
                            {statusInfo.label}
                          </span>
                          <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${prov.badgeCls}`}>
                            {prov.label}
                          </span>
                        </div>
                      </div>

                      <div className="space-y-1.5 bg-slate-50 rounded-xl p-2.5 border border-slate-100 text-[11px] text-slate-600">
                        <div className="flex items-center justify-between">
                          <span>Last sync:</span>
                          <strong className="text-slate-800">
                            {a.last_synced_at ? new Date(a.last_synced_at).toLocaleString() : 'Not synced yet'}
                          </strong>
                        </div>
                        <div className="flex items-center justify-between">
                          <span>Daily sending quota:</span>
                          <strong className="text-slate-800">{quotaSent} / {quotaLimit} emails today</strong>
                        </div>
                        <div className="w-full h-1.5 rounded-full bg-slate-200 overflow-hidden">
                          <div className="h-full bg-indigo-600" style={{ width: `${quotaPct}%` }} />
                        </div>
                      </div>

                      {a.last_error && (
                        <div className="p-2 rounded-lg bg-rose-50 border border-rose-200 text-[11px] text-rose-700 flex items-start gap-1.5">
                          <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                          <span>{a.last_error}</span>
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 pt-2.5 border-t border-slate-100">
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
                        <Edit2 className="w-3 h-3" /> Edit
                      </button>

                      <button
                        type="button"
                        onClick={() => setConfirmState({
                          title: `Disconnect ${accountName}?`,
                          description: `Disconnecting ${a.email_address} stops syncing and sending from this mailbox. Other connected accounts will keep working.`,
                          confirmLabel: 'Disconnect Account',
                          onConfirm: async () => {
                            await api.deleteEmailAccount(a.id);
                            onNotify('ok', `Disconnected ${a.email_address}.`);
                            onRefresh();
                          }
                        })}
                        className="px-2.5 py-1.5 rounded-lg bg-white border border-rose-200 hover:bg-rose-50 text-rose-600 font-semibold ml-auto flex items-center gap-1"
                      >
                        <Trash2 className="w-3 h-3" /> Disconnect Account
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* SECTION 2: PROGRESSIVE DISCLOSURE OAUTH APP SETUP (No secrets ever displayed) */}
      <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
        <button
          type="button"
          onClick={() => setOauthAppSetupOpen(v => !v)}
          className="w-full px-5 py-4 flex items-center justify-between gap-3 text-left hover:bg-slate-50 transition"
        >
          <div className="flex items-center gap-2.5 flex-wrap">
            <KeyRound className="w-4 h-4 text-rose-600" />
            <span className="text-sm font-bold text-slate-900">Google &amp; Microsoft OAuth App Setup (Admin)</span>
            <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase border ${
              gmailConfig?.status === 'configured'
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                : 'bg-amber-50 text-amber-800 border-amber-200'
            }`}>
              {gmailConfig?.status === 'configured' ? 'Gmail Ready' : 'Gmail Not Configured'}
            </span>
          </div>
          {oauthAppSetupOpen ? <ChevronUp className="w-4 h-4 text-slate-400" /> : <ChevronDown className="w-4 h-4 text-slate-400" />}
        </button>

        {oauthAppSetupOpen && (
          <form onSubmit={handleSaveGmailConfig} className="px-5 pb-5 pt-2 border-t border-slate-100 space-y-4">
            <p className="text-slate-500">
              Follow the Setup Guide to create your Google OAuth 2.0 Web App credentials once. Client secrets and tokens are encrypted on the server and never shown back in the interface.
            </p>

            {/* Step 1: Copy Redirect URI */}
            <div className="p-3.5 bg-indigo-50/60 border border-indigo-200 rounded-xl space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-bold text-indigo-950">Step 1: Add this Redirect URI in Google Cloud Console</span>
                <button
                  type="button"
                  onClick={() => setShowAdvancedRedirect(v => !v)}
                  className="text-[11px] font-semibold text-indigo-700 hover:underline"
                >
                  {showAdvancedRedirect ? 'Hide Custom Override' : 'Custom Proxy Override'}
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
              {showAdvancedRedirect && (
                <div className="pt-2">
                  <label className="block font-semibold text-indigo-950 mb-1">Optional Custom Redirect URI Override</label>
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
                  <span>
                    Google OAuth Client Secret{' '}
                    {gmailConfig?.hasClientSecret ? '(Saved securely on server — leave blank to keep)' : ''}
                  </span>
                </label>
                <input
                  type="password"
                  value={gmailClientSecret}
                  onChange={e => setGmailClientSecret(e.target.value)}
                  placeholder={gmailConfig?.hasClientSecret ? 'Enter new secret only to replace' : 'Paste Google Client Secret'}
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
                {gmailConfig?.updatedAt ? `Last updated: ${new Date(gmailConfig.updatedAt).toLocaleString()}` : 'Encrypted with AES-256-GCM server-side.'}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                {(gmailConfig?.clientId || gmailConfig?.hasClientSecret) && (
                  <button
                    type="button"
                    onClick={requestClearGmailConfig}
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
                  Test OAuth Setup
                </button>
                <button
                  type="submit"
                  disabled={savingGmailCfg}
                  className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold flex items-center gap-1.5 disabled:opacity-50"
                >
                  {savingGmailCfg ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                  Save Google OAuth
                </button>
              </div>
            </div>
          </form>
        )}
      </div>

      {/* SECTION 3: GENERAL EMAIL, AI & TRACKING PREFERENCES */}
      <form onSubmit={handleSaveGlobalSettings} className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
        <div className="border-b border-slate-100 pb-2">
          <h3 className="text-sm font-bold text-slate-900">Email AI, Tracking &amp; Delivery Preferences</h3>
          <p className="text-[11px] text-slate-500">Control your default AI writing tone, tracking pixels, and working hours.</p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label className="font-semibold text-slate-700 block mb-1">Email AI Provider</label>
            <select value={settings.EMAIL_AI_PROVIDER || 'auto'} onChange={e => setSettings(s => ({ ...s, EMAIL_AI_PROVIDER: e.target.value }))} className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white">
              <option value="auto">Auto (Best Available)</option>
              <option value="gemini">Google Gemini</option>
              <option value="openai">OpenAI / Compatible</option>
            </select>
          </div>
          <div>
            <label className="font-semibold text-slate-700 block mb-1">Default AI Writing Tone</label>
            <select value={settings.EMAIL_AI_DEFAULT_TONE || 'professional'} onChange={e => setSettings(s => ({ ...s, EMAIL_AI_DEFAULT_TONE: e.target.value }))} className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white">
              <option value="professional">Professional</option>
              <option value="friendly">Friendly</option>
              <option value="casual">Casual</option>
              <option value="persuasive">Persuasive</option>
              <option value="formal">Formal</option>
            </select>
          </div>
          <div>
            <label className="font-semibold text-slate-700 block mb-1">Default Daily Send Limit</label>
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

        <details className="pt-2 border-t border-slate-100">
          <summary className="cursor-pointer font-semibold text-slate-700">Microsoft / Outlook App Credentials (Admin)</summary>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-3">
            <div>
              <label className="font-semibold text-slate-700 block mb-1">Microsoft Client ID</label>
              <input value={settings.MICROSOFT_CLIENT_ID || ''} onChange={e => setSettings(s => ({ ...s, MICROSOFT_CLIENT_ID: e.target.value }))} className="w-full px-3 py-2 rounded-xl border border-slate-200 font-mono" />
            </div>
            <div>
              <label className="font-semibold text-slate-700 block mb-1">
                Microsoft Client Secret {settings.hasMicrosoftSecret ? '(Saved securely)' : ''}
              </label>
              <input type="password" value={msSecretInput} onChange={e => setMsSecretInput(e.target.value)} placeholder="Leave blank to keep existing" className="w-full px-3 py-2 rounded-xl border border-slate-200 font-mono" />
            </div>
            <div>
              <label className="font-semibold text-slate-700 block mb-1">Microsoft Tenant ID</label>
              <input value={settings.MICROSOFT_TENANT_ID || 'common'} onChange={e => setSettings(s => ({ ...s, MICROSOFT_TENANT_ID: e.target.value }))} className="w-full px-3 py-2 rounded-xl border border-slate-200 font-mono" />
            </div>
          </div>
        </details>

        <div className="flex flex-wrap gap-4 pt-1">
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={settings.EMAIL_TRACK_OPENS !== '0'} onChange={e => setSettings(s => ({ ...s, EMAIL_TRACK_OPENS: e.target.checked ? '1' : '0' }))} />
            <span>Track Email Opens</span>
            <InfoHint text="Adds a tiny invisible image to measure when recipients open your emails." />
          </label>
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={settings.EMAIL_TRACK_CLICKS !== '0'} onChange={e => setSettings(s => ({ ...s, EMAIL_TRACK_CLICKS: e.target.checked ? '1' : '0' }))} />
            <span>Track Link Clicks</span>
            <InfoHint text="Measures when recipients click links in your emails." />
          </label>
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={settings.EMAIL_AUTO_CREATE_CONTACTS !== '0'} onChange={e => setSettings(s => ({ ...s, EMAIL_AUTO_CREATE_CONTACTS: e.target.checked ? '1' : '0' }))} />
            <span>Automatically save new email contacts</span>
          </label>
        </div>

        <div className="flex justify-end">
          <button type="submit" disabled={savingSettings} className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-bold flex items-center gap-1.5">
            {savingSettings ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            Save Preferences
          </button>
        </div>
      </form>

      {/* SMTP / IMAP Connect Modal */}
      {showSmtpModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <form onSubmit={handleConnectSmtp} className="bg-white rounded-2xl border border-slate-200 w-full max-w-lg p-5 space-y-3">
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <div>
                <span className="font-bold text-sm text-slate-900">Add SMTP / IMAP Email Account</span>
                <p className="text-[11px] text-slate-500">Enter your email provider's outgoing (SMTP) and incoming (IMAP) server details.</p>
              </div>
              <button type="button" onClick={() => setShowSmtpModal(false)}>✕</button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input required type="email" value={smtpForm.email_address} onChange={e => setSmtpForm(f => ({ ...f, email_address: e.target.value, smtp_user: f.smtp_user || e.target.value }))} placeholder="Email Address *" className="px-3 py-2 rounded-xl border border-slate-200" />
              <input value={smtpForm.custom_label} onChange={e => setSmtpForm(f => ({ ...f, custom_label: e.target.value }))} placeholder="Account Nickname (e.g. Sales)" className="px-3 py-2 rounded-xl border border-slate-200" />
            </div>
            <div className="grid grid-cols-3 gap-2">
              <input required value={smtpForm.smtp_host} onChange={e => setSmtpForm(f => ({ ...f, smtp_host: e.target.value }))} placeholder="SMTP Server (e.g. smtp.zoho.com) *" className="col-span-2 px-3 py-2 rounded-xl border border-slate-200" />
              <input required type="number" value={smtpForm.smtp_port} onChange={e => setSmtpForm(f => ({ ...f, smtp_port: Number(e.target.value) }))} placeholder="Port" className="px-3 py-2 rounded-xl border border-slate-200" />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input required value={smtpForm.smtp_user} onChange={e => setSmtpForm(f => ({ ...f, smtp_user: e.target.value }))} placeholder="Username *" className="px-3 py-2 rounded-xl border border-slate-200" />
              <input required type="password" value={smtpForm.smtp_pass} onChange={e => setSmtpForm(f => ({ ...f, smtp_pass: e.target.value }))} placeholder="Password / App Password *" className="px-3 py-2 rounded-xl border border-slate-200" />
            </div>
            <div className="grid grid-cols-3 gap-2">
              <input value={smtpForm.imap_host} onChange={e => setSmtpForm(f => ({ ...f, imap_host: e.target.value }))} placeholder="IMAP Server (for receiving)" className="col-span-2 px-3 py-2 rounded-xl border border-slate-200" />
              <input type="number" value={smtpForm.imap_port} onChange={e => setSmtpForm(f => ({ ...f, imap_port: Number(e.target.value) }))} placeholder="993" className="px-3 py-2 rounded-xl border border-slate-200" />
            </div>
            <button type="submit" disabled={connectingSmtp} className="w-full py-2.5 bg-slate-900 hover:bg-slate-800 text-white rounded-xl font-bold">
              {connectingSmtp ? 'Testing Connection...' : 'Test & Connect Account'}
            </button>
          </form>
        </div>
      )}

      {/* Edit Account Settings Modal */}
      {editingAccount && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="bg-white rounded-2xl border border-slate-200 w-full max-w-md p-5 space-y-3">
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <span className="font-bold text-sm">Edit Account — {editingAccount.email_address}</span>
              <button type="button" onClick={() => setEditingAccount(null)}>✕</button>
            </div>
            <div>
              <label className="font-semibold text-slate-700 block mb-1">Account Nickname</label>
              <input value={editingAccount.custom_label || ''} onChange={e => setEditingAccount({ ...editingAccount, custom_label: e.target.value })} placeholder="e.g. Support Inbox" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            </div>
            <div>
              <label className="font-semibold text-slate-700 block mb-1">Sender Display Name</label>
              <input value={editingAccount.sender_name || ''} onChange={e => setEditingAccount({ ...editingAccount, sender_name: e.target.value })} placeholder="Your Name or Team Name" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            </div>
            <div>
              <label className="font-semibold text-slate-700 block mb-1">Reply-To Address</label>
              <input value={editingAccount.reply_to || ''} onChange={e => setEditingAccount({ ...editingAccount, reply_to: e.target.value })} placeholder="Reply-To Email" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            </div>
            <div>
              <label className="font-semibold text-slate-700 block mb-1">Email Signature (HTML)</label>
              <textarea rows={3} value={editingAccount.signature_html || ''} onChange={e => setEditingAccount({ ...editingAccount, signature_html: e.target.value })} placeholder="<p>Best regards,<br/>Your Team</p>" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
            </div>
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={editingAccount.is_default === 1} onChange={e => setEditingAccount({ ...editingAccount, is_default: e.target.checked ? 1 : 0 })} />
              <span>Use as default sending account</span>
            </label>
            <button
              type="button"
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
              className="w-full py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-bold"
            >
              Save Account Changes
            </button>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(confirmState)}
        title={confirmState?.title || ''}
        description={confirmState?.description || ''}
        confirmLabel={confirmState?.confirmLabel || 'Confirm'}
        tone="danger"
        busy={confirmBusy}
        onCancel={() => setConfirmState(null)}
        onConfirm={async () => {
          if (!confirmState) return;
          setConfirmBusy(true);
          try {
            await confirmState.onConfirm();
            setConfirmState(null);
          } catch (err: any) {
            onNotify('err', err.message || 'Action failed');
          } finally {
            setConfirmBusy(false);
          }
        }}
      />
    </div>
  );
};
