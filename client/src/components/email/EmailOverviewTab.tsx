import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Circle,
  GitBranch,
  Inbox,
  Loader2,
  Mail,
  PenSquare,
  Plus,
  RefreshCw,
  Send,
  Settings,
  Sparkles,
  UserPlus,
  Users,
  X
} from 'lucide-react';
import { api } from '../../api';
import type { EmailAccount, EmailAutomation, EmailCampaign, EmailContact, EmailMessage } from '../../types';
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
  onOpenCompose: (draft?: any) => void;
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
  onOpenCompose,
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
  const [syncingAll, setSyncingAll] = useState(false);

  // Quick Test Email modal state for checklist step 3
  const [testModalOpen, setTestModalOpen] = useState(false);
  const [testRecipient, setTestRecipient] = useState('');
  const [testAccountId, setTestAccountId] = useState('');
  const [sendingTest, setSendingTest] = useState(false);

  const loadOverviewData = async () => {
    setLoading(true);
    try {
      const [inboxRows, unreadRows, sentRows, campRows, autoRes, seqRows, logs] = await Promise.all([
        api.getEmailMessages({ folder: 'inbox', accountId: selectedAccountId, limit: '20' }).catch(() => []),
        api.getEmailMessages({ folder: 'inbox', unread: '1', accountId: selectedAccountId, limit: '80' }).catch(() => []),
        api.getEmailMessages({ folder: 'sent', accountId: selectedAccountId, limit: '80' }).catch(() => []),
        api.getEmailCampaigns().catch(() => []),
        api.getEmailAutomations().catch(() => ({ automations: [], runs: [] })),
        api.getEmailSequences().catch(() => []),
        api.getEmailAuditLogs().catch(() => [])
      ]);
      setInboxMessages(inboxRows);
      setUnreadMessages(unreadRows);
      setSentMessagesCount(sentRows.length);
      setCampaigns(campRows);
      setAutomations(autoRes.automations || []);
      setSequencesCount(seqRows.length);
      setAuditLogs(logs.slice(0, 8));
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
      title: '1. Connect an email account',
      description: 'Link your Gmail, Outlook, or business email so you can receive and send messages.',
      done: hasAccount,
      actionLabel: hasAccount ? 'Manage Accounts' : 'Connect Account',
      onAction: () => onNavigate('settings')
    },
    {
      id: 'sync',
      title: '2. Sync your inbox',
      description: 'Pull your recent emails into the Inbox so you can read, reply, and organize.',
      done: hasSyncedInbox,
      actionLabel: syncingAll ? 'Syncing...' : 'Sync Inbox',
      onAction: async () => {
        if (!hasAccount) {
          onNavigate('settings');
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
      title: '3. Send a test email',
      description: 'Send a quick message to yourself to verify delivery works smoothly.',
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
      title: '4. Add your first contact',
      description: 'Add a customer or import a spreadsheet to build your mailing list.',
      done: hasContact,
      actionLabel: 'Add Contact',
      onAction: () => onNavigate('contacts', 'add-contact')
    },
    {
      id: 'campaign',
      title: '5. Create your first campaign',
      description: 'Draft a newsletter or announcement with our step-by-step campaign builder.',
      done: hasCampaign,
      actionLabel: 'Create Campaign',
      onAction: () => onNavigate('campaigns', 'new-campaign')
    }
  ];

  const completedStepsCount = checklistSteps.filter(s => s.done).length;
  const subscribedContactsCount = contacts.filter(c => c.consent_status === 'subscribed').length;
  const activeCampaignsCount = campaigns.filter(c => ['running', 'queued', 'scheduled'].includes(c.status)).length;
  const activeAutomationsCount = automations.filter(a => a.is_active === 1).length;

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
    <div className="space-y-6">
      {/* Guided First-Time Setup Checklist */}
      {!guideDismissed && (
        <section
          aria-label="Getting started checklist"
          className="bg-white border border-indigo-200 rounded-2xl p-5 space-y-4 shadow-2xs"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-[11px] font-bold">
                  <Sparkles className="w-3 h-3" /> Getting Started
                </span>
                <span className="text-xs font-semibold text-slate-500">
                  {completedStepsCount} of {checklistSteps.length} steps completed
                </span>
              </div>
              <h2 className="text-base font-bold text-slate-900">
                Welcome to Email Automation — follow these 5 simple steps
              </h2>
              <p className="text-xs text-slate-500">
                Start by connecting an email account, then test sending and launch your first campaign at your own pace.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onToggleGuideDismissed(true)}
              className="px-3 py-1.5 rounded-xl border border-slate-200 hover:bg-slate-50 text-xs font-semibold text-slate-600 flex items-center gap-1"
            >
              <X className="w-3.5 h-3.5" /> Dismiss guide
            </button>
          </div>

          <div className="w-full h-2 rounded-full bg-slate-100 overflow-hidden">
            <div
              className="h-full bg-indigo-600 transition-all duration-300"
              style={{ width: `${(completedStepsCount / checklistSteps.length) * 100}%` }}
            />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-5 gap-3">
            {checklistSteps.map(step => (
              <div
                key={step.id}
                className={`rounded-xl border p-3.5 flex flex-col justify-between gap-3 transition ${
                  step.done ? 'bg-emerald-50/50 border-emerald-200' : 'bg-slate-50/60 border-slate-200'
                }`}
              >
                <div className="space-y-1.5">
                  <div className="flex items-start gap-2">
                    {step.done ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                    ) : (
                      <Circle className="w-4 h-4 text-slate-300 shrink-0 mt-0.5" />
                    )}
                    <div className="text-xs font-bold text-slate-900 leading-snug">{step.title}</div>
                  </div>
                  <p className="text-[11px] text-slate-500 leading-relaxed pl-6">{step.description}</p>
                </div>
                <button
                  type="button"
                  onClick={step.onAction}
                  className={`w-full py-1.5 px-2.5 rounded-lg text-[11px] font-semibold flex items-center justify-center gap-1 transition ${
                    step.done
                      ? 'bg-white border border-emerald-200 text-emerald-700 hover:bg-emerald-50'
                      : 'bg-indigo-600 hover:bg-indigo-700 text-white'
                  }`}
                >
                  <span>{step.done ? 'Done · View' : step.actionLabel}</span>
                  <ArrowRight className="w-3 h-3" />
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Quick Actions Bar */}
      <section aria-label="Quick actions" className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-bold text-slate-900">Quick Actions</h2>
          <span className="text-xs text-slate-500">Common tasks you can start right away</span>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          <button
            type="button"
            onClick={() => onOpenCompose(null)}
            className="p-3.5 rounded-2xl bg-indigo-600 hover:bg-indigo-700 text-white text-left transition flex flex-col justify-between gap-2 shadow-2xs"
          >
            <PenSquare className="w-5 h-5 text-indigo-100" />
            <div>
              <div className="text-xs font-bold">Compose Email</div>
              <div className="text-[11px] text-indigo-100">Write &amp; send a message</div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('contacts', 'add-contact')}
            className="p-3.5 rounded-2xl bg-white border border-slate-200 hover:border-indigo-300 hover:bg-slate-50 text-left transition flex flex-col justify-between gap-2"
          >
            <UserPlus className="w-5 h-5 text-indigo-600" />
            <div>
              <div className="text-xs font-bold text-slate-900">Add Contact</div>
              <div className="text-[11px] text-slate-500">Save or import people</div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('campaigns', 'new-campaign')}
            className="p-3.5 rounded-2xl bg-white border border-slate-200 hover:border-indigo-300 hover:bg-slate-50 text-left transition flex flex-col justify-between gap-2"
          >
            <Send className="w-5 h-5 text-sky-600" />
            <div>
              <div className="text-xs font-bold text-slate-900">Create Campaign</div>
              <div className="text-[11px] text-slate-500">Send to a contact list</div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('automations', 'new-automation')}
            className="p-3.5 rounded-2xl bg-white border border-slate-200 hover:border-indigo-300 hover:bg-slate-50 text-left transition flex flex-col justify-between gap-2"
          >
            <GitBranch className="w-5 h-5 text-emerald-600" />
            <div>
              <div className="text-xs font-bold text-slate-900">Create Automation</div>
              <div className="text-[11px] text-slate-500">Auto-reply &amp; follow up</div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => (onOpenConnectAccount ? onOpenConnectAccount() : onNavigate('settings'))}
            className="p-3.5 rounded-2xl bg-white border border-slate-200 hover:border-indigo-300 hover:bg-slate-50 text-left transition flex flex-col justify-between gap-2 col-span-2 sm:col-span-1"
          >
            <Settings className="w-5 h-5 text-slate-700" />
            <div>
              <div className="text-xs font-bold text-slate-900">Connect Email Account</div>
              <div className="text-[11px] text-slate-500">Gmail, Outlook or SMTP</div>
            </div>
          </button>
        </div>
      </section>

      {/* Key Summary Metrics */}
      <section aria-label="Email summary metrics" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <button
          type="button"
          onClick={() => onNavigate('inbox')}
          className="bg-white border border-slate-200 hover:border-indigo-300 rounded-2xl p-4 text-left transition space-y-2"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500">Inbox &amp; Unread</span>
            <Inbox className="w-4 h-4 text-indigo-600" />
          </div>
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-bold text-slate-900">{unreadMessages.length}</span>
            <span className="text-xs text-slate-500">unread</span>
          </div>
          <div className="text-[11px] text-slate-500">
            {inboxMessages.length} recent inbox email{inboxMessages.length === 1 ? '' : 's'}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('contacts')}
          className="bg-white border border-slate-200 hover:border-indigo-300 rounded-2xl p-4 text-left transition space-y-2"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500">Contacts</span>
            <Users className="w-4 h-4 text-emerald-600" />
          </div>
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-bold text-slate-900">{contacts.length}</span>
            <span className="text-xs text-slate-500">total</span>
          </div>
          <div className="text-[11px] text-slate-500">
            {subscribedContactsCount} subscribed to emails
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('campaigns')}
          className="bg-white border border-slate-200 hover:border-indigo-300 rounded-2xl p-4 text-left transition space-y-2"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500">Campaigns</span>
            <Send className="w-4 h-4 text-sky-600" />
          </div>
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-bold text-slate-900">{campaigns.length}</span>
            <span className="text-xs text-slate-500">total</span>
          </div>
          <div className="text-[11px] text-slate-500">
            {activeCampaignsCount} active or scheduled
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('automations')}
          className="bg-white border border-slate-200 hover:border-indigo-300 rounded-2xl p-4 text-left transition space-y-2"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500">Automations</span>
            <GitBranch className="w-4 h-4 text-amber-600" />
          </div>
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-bold text-slate-900">{activeAutomationsCount}</span>
            <span className="text-xs text-slate-500">active workflows</span>
          </div>
          <div className="text-[11px] text-slate-500">
            {automations.length} workflow{automations.length === 1 ? '' : 's'} · {sequencesCount} sequence{sequencesCount === 1 ? '' : 's'}
          </div>
        </button>
      </section>

      {/* Connected Accounts + Inbox Summary & Recent Activity */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Connected Accounts */}
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-slate-900">Connected Email Accounts</h3>
              <p className="text-xs text-slate-500">Mailboxes ready to send and receive</p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('settings')}
              className="text-xs font-semibold text-indigo-600 hover:text-indigo-700 flex items-center gap-1"
            >
              <Plus className="w-3.5 h-3.5" /> Add Account
            </button>
          </div>

          {accounts.length === 0 ? (
            <div className="p-6 border border-dashed border-slate-200 rounded-xl text-center space-y-2.5">
              <Mail className="w-7 h-7 text-slate-300 mx-auto" />
              <div className="text-xs font-semibold text-slate-700">No email accounts connected yet</div>
              <p className="text-[11px] text-slate-500">
                Connect Gmail, Outlook, or a custom business email to unlock your inbox and campaigns.
              </p>
              <button
                type="button"
                onClick={() => onNavigate('settings')}
                className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold inline-flex items-center gap-1.5"
              >
                Connect Email Account <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : (
            <div className="space-y-2.5">
              {accounts.map(acct => {
                const statusInfo = getAccountStatusInfo(acct.status);
                return (
                  <div
                    key={acct.id}
                    className="p-3 rounded-xl border border-slate-200 bg-slate-50/70 flex items-center justify-between gap-3"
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
                    <div className="text-right shrink-0 space-y-1">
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

        {/* Recent Inbox & Activity */}
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-slate-900">Recent Inbox &amp; Activity</h3>
              <p className="text-xs text-slate-500">Latest emails and system events</p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={loadOverviewData}
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs font-semibold text-slate-600 flex items-center gap-1"
              >
                <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} /> Refresh
              </button>
              <button
                type="button"
                onClick={() => onNavigate('inbox')}
                className="text-xs font-semibold text-indigo-600 hover:text-indigo-700"
              >
                Open Inbox →
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Latest Inbox Messages */}
            <div className="space-y-2">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Latest Emails</div>
              {inboxMessages.length === 0 ? (
                <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-500 text-center">
                  No inbox messages yet. Sync your mailbox to see incoming emails here.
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
            <div className="space-y-2">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Recent Activity</div>
              {auditLogs.length === 0 ? (
                <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-500 text-center">
                  Activity will appear here as you connect accounts, import contacts, or send campaigns.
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
