import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  BarChart3,
  BookOpen,
  CheckCircle2,
  GitBranch,
  Inbox,
  LayoutDashboard,
  Mail,
  Plus,
  RefreshCw,
  Send,
  Settings,
  Users
} from 'lucide-react';
import { api } from '../../api';
import type { EmailAccount, EmailContact } from '../../types';
import { SetupGuideDrawer } from '../SetupGuideDrawer';
import type { IntegrationGuideId } from '../../data/integrationGuides';
import { EmailComposerModal } from './EmailComposerModal';
import { ConnectEmailAccountModal } from './ConnectEmailAccountModal';
import { EmailOverviewTab } from './EmailOverviewTab';
import { EmailInboxTab } from './EmailInboxTab';
import { EmailCampaignsTab } from './EmailCampaignsTab';
import { EmailContactsTab } from './EmailContactsTab';
import { EmailAutomationsTab } from './EmailAutomationsTab';
import { EmailAnalyticsTab, EmailSettingsTab } from './EmailCalendarAnalyticsSettingsTabs';
import { type EmailSectionId, getAccountDisplayName } from './emailUiUtils';

export type LegacyOrCurrentEmailTab = EmailSectionId | 'calendar' | 'analytics';

function normalizeEmailSection(tab?: LegacyOrCurrentEmailTab): EmailSectionId {
  if (!tab) return 'overview';
  if (tab === 'analytics') return 'reports';
  if (tab === 'calendar') return 'inbox';
  return tab;
}

const DISMISSED_STORAGE_KEY = 'sm_email_onboarding_dismissed';
const TEST_SENT_STORAGE_KEY = 'sm_email_onboarding_test_sent';

export const EmailView: React.FC<{ initialTab?: LegacyOrCurrentEmailTab }> = ({
  initialTab = 'overview'
}) => {
  const [activeTab, setActiveTab] = useState<EmailSectionId>(() => normalizeEmailSection(initialTab));
  const [pendingAction, setPendingAction] = useState<string | null>(null);

  useEffect(() => {
    setActiveTab(normalizeEmailSection(initialTab));
  }, [initialTab]);

  const [accounts, setAccounts] = useState<EmailAccount[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState<string>('all');
  const [contacts, setContacts] = useState<EmailContact[]>([]);
  const [lists, setLists] = useState<any[]>([]);
  const [segments, setSegments] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  const [guideDismissed, setGuideDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(DISMISSED_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [testEmailSentRecorded, setTestEmailSentRecorded] = useState<boolean>(() => {
    try {
      return localStorage.getItem(TEST_SENT_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });

  const [composeOpen, setComposeOpen] = useState(false);
  const [composeDraft, setComposeDraft] = useState<any>(null);
  const [connectAccountOpen, setConnectAccountOpen] = useState(false);
  const [guideId, setGuideId] = useState<IntegrationGuideId | null>(null);
  const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const showNotify = (type: 'ok' | 'err', text: string) => {
    setToast({ type, text });
    setTimeout(() => setToast(null), 5000);
  };

  const loadWorkspace = async () => {
    setLoading(true);
    try {
      const [acctRows, contactRows, listRows, segRows, settingsRes] = await Promise.all([
        api.getEmailAccounts().catch(() => []),
        api.getEmailContacts().catch(() => []),
        api.getEmailLists().catch(() => []),
        api.getEmailSegments().catch(() => []),
        api.getEmailSettings().catch(() => null)
      ]);
      setAccounts(acctRows);
      setContacts(contactRows);
      setLists(listRows);
      setSegments(segRows);
      if (settingsRes?.settings) {
        const dismissedFromDb = settingsRes.settings.EMAIL_ONBOARDING_DISMISSED === '1';
        const testSentFromDb = settingsRes.settings.EMAIL_ONBOARDING_TEST_SENT === '1';
        setGuideDismissed(dismissedFromDb);
        setTestEmailSentRecorded(testSentFromDb);
        try {
          localStorage.setItem(DISMISSED_STORAGE_KEY, dismissedFromDb ? '1' : '0');
          localStorage.setItem(TEST_SENT_STORAGE_KEY, testSentFromDb ? '1' : '0');
        } catch {}
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadWorkspace();
  }, []);

  const handleToggleGuideDismissed = async (dismissed: boolean) => {
    setGuideDismissed(dismissed);
    try {
      localStorage.setItem(DISMISSED_STORAGE_KEY, dismissed ? '1' : '0');
    } catch {}
    await api.saveEmailSettings({ EMAIL_ONBOARDING_DISMISSED: dismissed ? '1' : '0' }).catch(() => {});
    if (!dismissed) {
      setActiveTab('overview');
    }
  };

  const handleMarkTestEmailSent = async () => {
    setTestEmailSentRecorded(true);
    try {
      localStorage.setItem(TEST_SENT_STORAGE_KEY, '1');
    } catch {}
    await api.saveEmailSettings({ EMAIL_ONBOARDING_TEST_SENT: '1' }).catch(() => {});
  };

  const openCompose = (draft: any = null) => {
    setComposeDraft(draft);
    setComposeOpen(true);
  };

  const navigateToSection = (section: EmailSectionId, action?: string) => {
    setPendingAction(action || null);
    setActiveTab(section);
  };

  const navItems: Array<{ id: EmailSectionId; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'overview', label: 'Overview', icon: LayoutDashboard },
    { id: 'inbox', label: 'Inbox', icon: Inbox },
    { id: 'contacts', label: 'Contacts', icon: Users },
    { id: 'campaigns', label: 'Campaigns', icon: Send },
    { id: 'automations', label: 'Automations', icon: GitBranch },
    { id: 'reports', label: 'Reports', icon: BarChart3 },
    { id: 'settings', label: 'Settings', icon: Settings }
  ];

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-5">
      {/* Clean Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 tracking-tight flex items-center gap-2">
            <Mail className="w-5 h-5 text-indigo-600" />
            Email Automation &amp; Marketing
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Manage your inbox, organize contacts, send email campaigns, and automate follow-ups in one place.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {guideDismissed && (
            <button
              type="button"
              onClick={() => handleToggleGuideDismissed(false)}
              className="px-3 py-2 rounded-xl border border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-xs font-semibold flex items-center gap-1.5"
            >
              <BookOpen className="w-3.5 h-3.5" /> Setup Guide
            </button>
          )}
          <button
            type="button"
            onClick={loadWorkspace}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
          </button>
          <button
            type="button"
            onClick={() => openCompose(null)}
            className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold flex items-center gap-1.5"
          >
            <Plus className="w-4 h-4" /> Compose Email
          </button>
        </div>
      </div>

      {/* Primary 7-Section Navigation */}
      <nav aria-label="Email Automation sections" className="flex flex-wrap items-center gap-1.5 border-b border-slate-200 pb-3">
        {navItems.map(item => {
          const Icon = item.icon;
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setPendingAction(null);
                setActiveTab(item.id);
              }}
              className={`px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition ${
                active
                  ? 'bg-slate-900 text-white shadow-2xs'
                  : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50 hover:text-slate-900'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{item.label}</span>
            </button>
          );
        })}

        {/* Account Management & Scope Switcher */}
        <div className="ml-auto flex flex-wrap items-center gap-2 text-xs">
          {accounts.length > 0 && (
            <>
              <label htmlFor="email-account-scope" className="text-[11px] font-semibold text-slate-500 hidden sm:inline">
                Account:
              </label>
              <select
                id="email-account-scope"
                value={selectedAccountId}
                onChange={e => setSelectedAccountId(e.target.value)}
                className="px-3 py-1.5 rounded-xl border border-slate-200 bg-white text-xs font-semibold text-slate-700"
              >
                <option value="all">All Connected Accounts ({accounts.length})</option>
                {accounts.map(a => (
                  <option key={a.id} value={a.id}>
                    {getAccountDisplayName(a)} ({a.email_address})
                  </option>
                ))}
              </select>
            </>
          )}
          <button
            type="button"
            onClick={() => setConnectAccountOpen(true)}
            className="px-3 py-1.5 rounded-xl border border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-semibold flex items-center gap-1.5"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Connect Email Account</span>
          </button>
        </div>
      </nav>

      {toast && (
        <div
          role={toast.type === 'err' ? 'alert' : 'status'}
          className={`p-3 rounded-xl text-xs font-medium flex items-center justify-between border ${
            toast.type === 'ok' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          <span className="flex items-center gap-2">
            {toast.type === 'ok' ? <CheckCircle2 className="w-4 h-4 text-emerald-600" /> : <AlertCircle className="w-4 h-4 text-rose-600" />}
            {toast.text}
          </span>
          <button type="button" onClick={() => setToast(null)} className="px-1 text-slate-400 hover:text-slate-700">✕</button>
        </div>
      )}

      {/* Section Content */}
      {activeTab === 'overview' && (
        <EmailOverviewTab
          accounts={accounts}
          selectedAccountId={selectedAccountId}
          contacts={contacts}
          onNavigate={navigateToSection}
          onOpenCompose={openCompose}
          onRefreshWorkspace={loadWorkspace}
          onNotify={showNotify}
          guideDismissed={guideDismissed}
          onToggleGuideDismissed={handleToggleGuideDismissed}
          testEmailSentRecorded={testEmailSentRecorded}
          onMarkTestEmailSent={handleMarkTestEmailSent}
          onOpenConnectAccount={() => setConnectAccountOpen(true)}
        />
      )}

      {activeTab === 'inbox' && (
        <EmailInboxTab
          accounts={accounts}
          selectedAccountId={selectedAccountId}
          contacts={contacts}
          onOpenCompose={openCompose}
          onRefreshGlobal={loadWorkspace}
          onNotify={showNotify}
        />
      )}

      {activeTab === 'contacts' && (
        <EmailContactsTab
          accounts={accounts}
          contacts={contacts}
          lists={lists}
          segments={segments}
          onRefresh={loadWorkspace}
          onNotify={showNotify}
          onQuickEmail={(email, contactId) => openCompose({ to: email, contactId })}
          initialAction={pendingAction}
          onClearInitialAction={() => setPendingAction(null)}
        />
      )}

      {activeTab === 'campaigns' && (
        <EmailCampaignsTab
          accounts={accounts}
          lists={lists}
          segments={segments}
          onNotify={showNotify}
          initialAction={pendingAction}
          onClearInitialAction={() => setPendingAction(null)}
          onTestEmailSent={handleMarkTestEmailSent}
        />
      )}

      {activeTab === 'automations' && (
        <EmailAutomationsTab
          accounts={accounts}
          onNotify={showNotify}
          initialAction={pendingAction}
          onClearInitialAction={() => setPendingAction(null)}
        />
      )}

      {activeTab === 'reports' && (
        <EmailAnalyticsTab selectedAccountId={selectedAccountId} />
      )}

      {activeTab === 'settings' && (
        <EmailSettingsTab
          accounts={accounts}
          onRefresh={loadWorkspace}
          onNotify={showNotify}
          onOpenGuide={setGuideId}
          onOpenConnectAccount={() => setConnectAccountOpen(true)}
          initialAction={pendingAction}
          onClearInitialAction={() => setPendingAction(null)}
        />
      )}

      <ConnectEmailAccountModal
        open={connectAccountOpen}
        accounts={accounts}
        onClose={() => setConnectAccountOpen(false)}
        onOpenGmailOAuthSetup={() => navigateToSection('settings', 'open-gmail-oauth')}
        onOpenOutlookSetup={() => navigateToSection('settings', 'open-outlook-oauth')}
        onOpenSmtpModal={() => navigateToSection('settings', 'open-smtp')}
      />

      <EmailComposerModal
        open={composeOpen}
        onClose={() => setComposeOpen(false)}
        accounts={accounts}
        contacts={contacts}
        defaultAccountId={selectedAccountId !== 'all' ? selectedAccountId : undefined}
        initialDraft={composeDraft}
        onSent={msg => {
          showNotify('ok', msg);
          loadWorkspace();
        }}
      />

      <SetupGuideDrawer
        guideId={guideId}
        onClose={() => setGuideId(null)}
        onTestComplete={() => loadWorkspace()}
      />
    </div>
  );
};
