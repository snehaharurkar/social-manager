import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  BarChart3,
  CheckCircle2,
  Circle,
  GitBranch,
  Inbox,
  Loader2,
  Mail,
  Send,
  Sparkles,
  Users,
  X
} from 'lucide-react';
import { api } from '../../api';
import type {
  EmailAccount,
  EmailAnalyticsData,
  EmailAutomation,
  EmailCampaign,
  EmailContact,
  EmailMessage
} from '../../types';
import {
  type EmailSectionId,
  getAccountDisplayName,
  getAccountStatusInfo,
  getProviderDisplayName
} from './emailUiUtils';

interface EmailOverviewTabProps {
  accounts: EmailAccount[];
  selectedAccountId: string;
  contacts: EmailContact[];
  onNavigate: (section: EmailSectionId, action?: string) => void;
  onRefreshWorkspace: () => void;
  onNotify: (type: 'ok' | 'err', msg: string) => void;
  guideDismissed: boolean;
  onToggleGuideDismissed: (dismissed: boolean) => void;
  testEmailSentRecorded: boolean;
  onMarkTestEmailSent: () => void;
  onOpenConnectAccount?: () => void;
}

export const EmailOverviewTab: React.FC<EmailOverviewTabProps> = ({
  accounts,
  selectedAccountId,
  contacts,
  onNavigate,
  onRefreshWorkspace,
  onNotify,
  guideDismissed,
  onToggleGuideDismissed,
  testEmailSentRecorded,
  onMarkTestEmailSent,
  onOpenConnectAccount
}) => {
  const [loading, setLoading] = useState(true);
  const [inboxMessages, setInboxMessages] = useState<EmailMessage[]>([]);
  const [unreadMessages, setUnreadMessages] = useState<EmailMessage[]>([]);
  const [sentMessagesCount, setSentMessagesCount] = useState(0);
  const [campaigns, setCampaigns] = useState<EmailCampaign[]>([]);
  const [automations, setAutomations] = useState<EmailAutomation[]>([]);
  const [sequencesCount, setSequencesCount] = useState(0);
  const [auditLogs, setAuditLogs] = useState<any[]>([]);
  const [analytics, setAnalytics] = useState<EmailAnalyticsData | null>(null);
  const [syncingAll, setSyncingAll] = useState(false);

  // Quick Test Email modal state for checklist step 3
  const [testModalOpen, setTestModalOpen] = useState(false);
  const [testRecipient, setTestRecipient] = useState('');
  const [testAccountId, setTestAccountId] = useState('');
  const [sendingTest, setSendingTest] = useState(false);

  const loadOverviewData = async () => {
    setLoading(true);
    try {
      const [inboxRows, unreadRows, sentRows, campRows, autoRes, seqRows, logs, analyticsRes] = await Promise.all([
        api.getEmailMessages({ folder: 'inbox', accountId: selectedAccountId, limit: '20' }).catch(() => []),
        api.getEmailMessages({ folder: 'inbox', unread: '1', accountId: selectedAccountId, limit: '80' }).catch(() => []),
        api.getEmailMessages({ folder: 'sent', accountId: selectedAccountId, limit: '80' }).catch(() => []),
        api.getEmailCampaigns().catch(() => []),
        api.getEmailAutomations().catch(() => ({ automations: [], runs: [] })),
        api.getEmailSequences().catch(() => []),
        api.getEmailAuditLogs().catch(() => []),
        api.getEmailAnalytics(selectedAccountId, '30').catch(() => null)
      ]);
      setInboxMessages(inboxRows);
      setUnreadMessages(unreadRows);
      setSentMessagesCount(sentRows.length);
      setCampaigns(campRows);
      setAutomations(autoRes.automations || []);
      setSequencesCount(seqRows.length);
      setAuditLogs(logs.slice(0, 8));
      setAnalytics(analyticsRes);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadOverviewData();
  }, [selectedAccountId, accounts.length]);

  useEffect(() => {
    if (!testAccountId && accounts.length > 0) {
      setTestAccountId(accounts.find(a => a.is_default === 1)?.id || accounts[0].id);
    }
    if (!testRecipient && accounts.length > 0) {
      setTestRecipient(accounts[0].email_address || '');
    }
  }, [accounts]);

  const hasAccount = accounts.length > 0;
  const hasSyncedInbox = accounts.some(a => Boolean(a.last_synced_at)) || inboxMessages.length > 0;
  const hasSentTest = testEmailSentRecorded || sentMessagesCount > 0;
  const hasContact = contacts.length > 0;
  const hasCampaign = campaigns.length > 0;

  const checklistSteps = [
    {
      id: 'connect',
      title: 'Connect an email account',
      hint: 'Link Gmail, Outlook, or an SMTP/IMAP mailbox.',
      done: hasAccount,
      actionLabel: 'Connect Account',
      onAction: () => (onOpenConnectAccount ? onOpenConnectAccount() : onNavigate('settings'))
    },
    {
      id: 'sync',
      title: 'Sync your inbox',
      hint: 'Pull recent emails into your unified inbox.',
      done: hasSyncedInbox,
      actionLabel: syncingAll ? 'Syncing...' : 'Sync Inbox',
      onAction: async () => {
        if (!hasAccount) {
          if (onOpenConnectAccount) onOpenConnectAccount();
          else onNavigate('settings');
          return;
        }
        setSyncingAll(true);
        try {
          let syncedTotal = 0;
          for (const acct of accounts) {
            const res = await api.syncEmailAccount(acct.id);
            syncedTotal += res.synced || 0;
          }
          onNotify('ok', `Inbox synced (${syncedTotal} new message${syncedTotal === 1 ? '' : 's'}).`);
          await Promise.all([loadOverviewData(), onRefreshWorkspace()]);
        } catch (err: any) {
          onNotify('err', err.message || 'Could not sync inbox yet.');
        } finally {
          setSyncingAll(false);
        }
      }
    },
    {
      id: 'test',
      title: 'Send a test email',
      hint: 'Verify outbound delivery with a quick message.',
      done: hasSentTest,
      actionLabel: 'Send Test Email',
      onAction: () => {
        if (!hasAccount) {
          onNotify('err', 'Connect an email account first before sending a test email.');
          onNavigate('settings');
          return;
        }
        setTestModalOpen(true);
      }
    },
    {
      id: 'contact',
      title: 'Add your first contact',
      hint: 'Add a recipient or import a CSV/Excel list.',
      done: hasContact,
      actionLabel: 'Add Contact',
      onAction: () => onNavigate('contacts', 'add-contact')
    },
    {
      id: 'campaign',
      title: 'Create your first campaign',
      hint: 'Draft a newsletter or announcement.',
      done: hasCampaign,
      actionLabel: 'Create Campaign',
      onAction: () => onNavigate('campaigns', 'new-campaign')
    }
  ];

  const completedStepsCount = checklistSteps.filter(s => s.done).length;
  const allOnboardingCompleted = completedStepsCount === checklistSteps.length;
  const pendingSteps = checklistSteps.filter(s => !s.done);

  const subscribedContactsCount = contacts.filter(c => c.consent_status === 'subscribed').length;
  const activeCampaignsCount = campaigns.filter(c => ['running', 'queued', 'scheduled'].includes(c.status)).length;
  const completedCampaignsCount = campaigns.filter(c => c.status === 'completed' || c.status === 'sent').length;
  const activeAutomationsCount = automations.filter(a => a.is_active === 1).length;

  const ov = analytics?.overview;
  const totalSent = Number(ov?.totalSent ?? 0);
  const delivered = Number(ov?.delivered ?? 0);
  const opens = Number(ov?.opens ?? 0);
  const clicks = Number(ov?.clicks ?? 0);
  const replies = Number(ov?.replies ?? 0);
  const failedOrBounced = Number(ov?.failed ?? 0) + Number(ov?.bounced ?? 0);

  const deliveryRate = totalSent > 0 ? Math.round((delivered / totalSent) * 100) : 0;
  const openRate = totalSent > 0 ? Math.round((opens / totalSent) * 100) : 0;
  const clickRate = totalSent > 0 ? Math.round((clicks / totalSent) * 100) : 0;

  const handleSendQuickTestEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!testRecipient.trim()) return;
    setSendingTest(true);
    try {
      await api.sendEmailMessage({
        accountId: testAccountId || undefined,
        to: testRecipient.trim(),
        subject: 'Test Email from SocialManager',
        bodyText: 'Hi! Your email account is connected and sending properly from SocialManager.',
        bodyHtml: '<p>Hi!</p><p>Your email account is connected and sending properly from <strong>SocialManager</strong>.</p>'
      });
      onMarkTestEmailSent();
      setTestModalOpen(false);
      onNotify('ok', `Test email sent to ${testRecipient.trim()}!`);
      await loadOverviewData();
    } catch (err: any) {
      onNotify('err', err.message || 'Test email failed.');
    } finally {
      setSendingTest(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Compact Getting Started Checklist — automatically hidden once all 5 steps are complete */}
      {!guideDismissed && !allOnboardingCompleted && (
        <section
          aria-label="Getting started checklist"
          className="bg-white border border-indigo-200 rounded-2xl p-4 space-y-3 shadow-2xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 flex-wrap">
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-[11px] font-bold">
                <Sparkles className="w-3 h-3" /> Getting Started
              </span>
              <span className="text-xs font-semibold text-slate-700">
                {completedStepsCount} of {checklistSteps.length} steps completed
              </span>
              <div className="w-24 h-1.5 rounded-full bg-slate-100 overflow-hidden">
                <div
                  className="h-full bg-indigo-600 transition-all duration-300"
                  style={{ width: `${(completedStepsCount / checklistSteps.length) * 100}%` }}
                />
              </div>
            </div>
            <button
              type="button"
              onClick={() => onToggleGuideDismissed(true)}
              className="px-2.5 py-1 rounded-lg border border-slate-200 hover:bg-slate-50 text-[11px] font-semibold text-slate-600 inline-flex items-center gap-1"
            >
              <X className="w-3 h-3" /> Dismiss guide
            </button>
          </div>

          <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl bg-slate-50/50">
            {pendingSteps.map(step => (
              <div
                key={step.id}
                className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <Circle className="w-4 h-4 text-slate-300 shrink-0" />
                  <div className="min-w-0">
                    <span className="text-xs font-semibold text-slate-900">{step.title}</span>
                    <span className="text-[11px] text-slate-500 ml-2 hidden sm:inline">{step.hint}</span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={step.onAction}
                  className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-semibold inline-flex items-center gap-1 shrink-0 transition"
                >
                  <span>{step.actionLabel}</span>
                  <ArrowRight className="w-3 h-3" />
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Key Summary Metrics */}
      <section aria-label="Email summary metrics" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
        <button
          type="button"
          onClick={() => onNavigate('inbox')}
          className="bg-white border border-slate-200 hover:border-indigo-300 rounded-2xl p-4 text-left transition space-y-1.5"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500">Inbox &amp; Unread</span>
            <Inbox className="w-4 h-4 text-indigo-600" />
          </div>
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-bold text-slate-900">{loading ? '—' : unreadMessages.length}</span>
            <span className="text-xs text-slate-500">unread</span>
          </div>
          <div className="text-[11px] text-slate-500">
            {inboxMessages.length} recent inbox message{inboxMessages.length === 1 ? '' : 's'}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('contacts')}
          className="bg-white border border-slate-200 hover:border-indigo-300 rounded-2xl p-4 text-left transition space-y-1.5"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500">Total Contacts</span>
            <Users className="w-4 h-4 text-emerald-600" />
          </div>
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-bold text-slate-900">{contacts.length}</span>
            <span className="text-xs text-slate-500">contacts</span>
          </div>
          <div className="text-[11px] text-slate-500">
            {subscribedContactsCount} subscribed to emails
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('campaigns')}
          className="bg-white border border-slate-200 hover:border-indigo-300 rounded-2xl p-4 text-left transition space-y-1.5"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500">Campaign Performance</span>
            <Send className="w-4 h-4 text-sky-600" />
          </div>
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-bold text-slate-900">{loading ? '—' : campaigns.length}</span>
            <span className="text-xs text-slate-500">campaigns</span>
          </div>
          <div className="text-[11px] text-slate-500">
            {activeCampaignsCount} active · {completedCampaignsCount} completed · {openRate}% open rate
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('automations')}
          className="bg-white border border-slate-200 hover:border-indigo-300 rounded-2xl p-4 text-left transition space-y-1.5"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500">Active Automations</span>
            <GitBranch className="w-4 h-4 text-amber-600" />
          </div>
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-bold text-slate-900">{loading ? '—' : activeAutomationsCount}</span>
            <span className="text-xs text-slate-500">active</span>
          </div>
          <div className="text-[11px] text-slate-500">
            {automations.length} workflow{automations.length === 1 ? '' : 's'} · {sequencesCount} sequence{sequencesCount === 1 ? '' : 's'}
          </div>
        </button>
      </section>

      {/* Important Performance Metrics (Real 30-Day Database Counts) */}
      <section aria-label="Performance metrics" className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <BarChart3 className="w-4 h-4 text-indigo-600" />
            <h2 className="text-sm font-bold text-slate-900">Performance Metrics (Last 30 Days)</h2>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('reports')}
            className="text-xs font-semibold text-indigo-600 hover:text-indigo-700"
          >
            View Reports →
          </button>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div className="rounded-xl bg-slate-50/80 border border-slate-200/80 px-3.5 py-2.5">
            <div className="text-[11px] font-semibold text-slate-500">Emails Sent</div>
            <div className="text-lg font-bold text-slate-900 mt-0.5">{loading ? '—' : totalSent}</div>
            <div className="text-[11px] text-slate-500">{delivered} delivered</div>
          </div>

          <div className="rounded-xl bg-slate-50/80 border border-slate-200/80 px-3.5 py-2.5">
            <div className="text-[11px] font-semibold text-slate-500">Delivery Rate</div>
            <div className="text-lg font-bold text-slate-900 mt-0.5">{loading ? '—' : `${deliveryRate}%`}</div>
            <div className="text-[11px] text-slate-500">{failedOrBounced} failed or bounced</div>
          </div>

          <div className="rounded-xl bg-slate-50/80 border border-slate-200/80 px-3.5 py-2.5">
            <div className="text-[11px] font-semibold text-slate-500">Open Rate</div>
            <div className="text-lg font-bold text-slate-900 mt-0.5">{loading ? '—' : `${openRate}%`}</div>
            <div className="text-[11px] text-slate-500">{opens} unique open{opens === 1 ? '' : 's'}</div>
          </div>

          <div className="rounded-xl bg-slate-50/80 border border-slate-200/80 px-3.5 py-2.5">
            <div className="text-[11px] font-semibold text-slate-500">Click &amp; Reply Rate</div>
            <div className="text-lg font-bold text-slate-900 mt-0.5">{loading ? '—' : `${clickRate}%`}</div>
            <div className="text-[11px] text-slate-500">{clicks} click{clicks === 1 ? '' : 's'} · {replies} repl{replies === 1 ? 'y' : 'ies'}</div>
          </div>
        </div>
      </section>

      {/* Connected Accounts + Recent Email Activity */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Connected Accounts */}
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-slate-900">Connected Email Accounts</h3>
              <p className="text-[11px] text-slate-500">Mailboxes configured for sending and syncing</p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('settings')}
              className="text-xs font-semibold text-indigo-600 hover:text-indigo-700"
            >
              Manage →
            </button>
          </div>

          {accounts.length === 0 ? (
            <div className="p-5 border border-dashed border-slate-200 rounded-xl text-center space-y-1.5">
              <Mail className="w-6 h-6 text-slate-300 mx-auto" />
              <div className="text-xs font-semibold text-slate-700">No email accounts connected yet</div>
              <p className="text-[11px] text-slate-500">
                Use <strong>Connect Email Account</strong> in the navigation bar above to add Gmail, Outlook, or SMTP/IMAP.
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              {accounts.map(acct => {
                const statusInfo = getAccountStatusInfo(acct.status);
                return (
                  <div
                    key={acct.id}
                    className="p-2.5 rounded-xl border border-slate-200 bg-slate-50/70 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className={`w-2 h-2 rounded-full shrink-0 ${statusInfo.dotClass}`} />
                        <span className="text-xs font-bold text-slate-900 truncate">
                          {getAccountDisplayName(acct)}
                        </span>
                        {acct.is_default === 1 && (
                          <span className="px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-700 text-[10px] font-bold">
                            Default
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-500 truncate mt-0.5">
                        {acct.email_address} · {getProviderDisplayName(acct.provider)}
                      </div>
                    </div>
                    <div className="text-right shrink-0 space-y-0.5">
                      <span className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold border ${statusInfo.badgeClass}`}>
                        {statusInfo.label}
                      </span>
                      <div className="text-[10px] text-slate-400">
                        {acct.sent_today}/{acct.daily_limit} sent today
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Recent Email Activity */}
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-slate-900">Recent Email Activity</h3>
              <p className="text-[11px] text-slate-500">Latest inbox emails and account activity</p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('inbox')}
              className="text-xs font-semibold text-indigo-600 hover:text-indigo-700"
            >
              Open Inbox →
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            {/* Latest Inbox Messages */}
            <div className="space-y-1.5">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Latest Emails</div>
              {inboxMessages.length === 0 ? (
                <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-500 text-center">
                  No inbox messages yet.
                </div>
              ) : (
                <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden">
                  {inboxMessages.slice(0, 4).map(m => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => onNavigate('inbox')}
                      className="w-full p-2.5 text-left hover:bg-slate-50 transition flex items-start justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <div className={`text-xs truncate ${m.is_read === 0 ? 'font-bold text-slate-900' : 'font-medium text-slate-700'}`}>
                          {m.from_name || m.from_email || 'Unknown sender'}
                        </div>
                        <div className="text-[11px] text-slate-500 truncate">{m.subject || '(No Subject)'}</div>
                      </div>
                      {m.is_read === 0 && (
                        <span className="w-2 h-2 rounded-full bg-indigo-600 shrink-0 mt-1.5" title="Unread" />
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Recent Activity */}
            <div className="space-y-1.5">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Activity Log</div>
              {auditLogs.length === 0 ? (
                <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-500 text-center">
                  No recent email activity recorded yet.
                </div>
              ) : (
                <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden">
                  {auditLogs.slice(0, 4).map(log => (
                    <div key={log.id} className="p-2.5 text-xs flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-slate-800 font-medium truncate">{log.details || log.action}</div>
                        <div className="text-[10px] text-slate-400">
                          {new Date(log.created_at).toLocaleString()}
                        </div>
                      </div>
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase shrink-0 ${
                          log.status === 'failed'
                            ? 'bg-rose-50 text-rose-700'
                            : 'bg-emerald-50 text-emerald-700'
                        }`}
                      >
                        {log.status || 'ok'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Quick Test Email Modal */}
      {testModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <form onSubmit={handleSendQuickTestEmail} className="bg-white border border-slate-200 rounded-2xl w-full max-w-md p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900">Send a Quick Test Email</h3>
                <p className="text-xs text-slate-500">Verify your connected account sends messages properly.</p>
              </div>
              <button type="button" onClick={() => setTestModalOpen(false)} className="text-slate-400 hover:text-slate-700">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div>
                <label className="font-semibold text-slate-700 block mb-1">Send From</label>
                <select
                  value={testAccountId}
                  onChange={e => setTestAccountId(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                >
                  {accounts.map(a => (
                    <option key={a.id} value={a.id}>
                      {getAccountDisplayName(a)} ({a.email_address})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="font-semibold text-slate-700 block mb-1">Send To (your email address)</label>
                <input
                  type="email"
                  required
                  value={testRecipient}
                  onChange={e => setTestRecipient(e.target.value)}
                  placeholder="you@example.com"
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setTestModalOpen(false)}
                className="px-3.5 py-2 rounded-xl border border-slate-200 text-xs font-semibold text-slate-700"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={sendingTest}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold flex items-center gap-1.5 disabled:opacity-50"
              >
                {sendingTest ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                {sendingTest ? 'Sending...' : 'Send Test Email'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
