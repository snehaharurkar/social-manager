import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  BarChart3,
  Calendar,
  CheckCircle2,
  GitBranch,
  Inbox,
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
import { EmailInboxTab } from './EmailInboxTab';
import { EmailCampaignsTab } from './EmailCampaignsTab';
import { EmailContactsTab } from './EmailContactsTab';
import { EmailAutomationsTab } from './EmailAutomationsTab';
import { EmailAnalyticsTab, EmailCalendarTab, EmailSettingsTab } from './EmailCalendarAnalyticsSettingsTabs';

export const EmailView: React.FC<{ initialTab?: 'inbox' | 'campaigns' | 'contacts' | 'automations' | 'calendar' | 'analytics' | 'settings' }> = ({
  initialTab = 'inbox'
}) => {
  const [activeTab, setActiveTab] = useState<'inbox' | 'campaigns' | 'contacts' | 'automations' | 'calendar' | 'analytics' | 'settings'>(initialTab);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);
  const [accounts, setAccounts] = useState<EmailAccount[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState<string>('all');
  const [contacts, setContacts] = useState<EmailContact[]>([]);
  const [lists, setLists] = useState<any[]>([]);
  const [segments, setSegments] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  const [composeOpen, setComposeOpen] = useState(false);
  const [composeDraft, setComposeDraft] = useState<any>(null);
  const [guideId, setGuideId] = useState<IntegrationGuideId | null>(null);
  const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const showNotify = (type: 'ok' | 'err', text: string) => {
    setToast({ type, text });
    setTimeout(() => setToast(null), 5000);
  };

  const loadWorkspace = async () => {
    setLoading(true);
    try {
      const [acctRows, contactRows, listRows, segRows] = await Promise.all([
        api.getEmailAccounts().catch(() => []),
        api.getEmailContacts().catch(() => []),
        api.getEmailLists().catch(() => []),
        api.getEmailSegments().catch(() => [])
      ]);
      setAccounts(acctRows);
      setContacts(contactRows);
      setLists(listRows);
      setSegments(segRows);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadWorkspace();
  }, []);

  const openCompose = (draft: any = null) => {
    setComposeDraft(draft);
    setComposeOpen(true);
  };

  const tabs = [
    { id: 'inbox', label: 'Unified Inbox', icon: Inbox },
    { id: 'campaigns', label: 'Campaigns & Templates', icon: Send },
    { id: 'contacts', label: `Contacts CRM (${contacts.length})`, icon: Users },
    { id: 'automations', label: 'Automations & Sequences', icon: GitBranch },
    { id: 'calendar', label: 'Calendar & Queue', icon: Calendar },
    { id: 'analytics', label: 'Analytics & Logs', icon: BarChart3 },
    { id: 'settings', label: `Accounts (${accounts.length}) & Settings`, icon: Settings }
  ] as const;

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-5">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 tracking-tight flex items-center gap-2">
            <Mail className="w-5 h-5 text-indigo-600" />
            Email Automation &amp; Marketing Hub
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Multi-account Gmail, Outlook &amp; SMTP/IMAP inbox, AI writing assistant, responsive templates, campaigns, sequences, and native workflow builder.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={loadWorkspace}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
          </button>
          <button
            onClick={() => setActiveTab('settings')}
            className="px-3 py-2 rounded-xl border border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-xs font-semibold"
          >
            Accounts ({accounts.length})
          </button>
          <button
            onClick={() => openCompose(null)}
            className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold flex items-center gap-1.5"
          >
            <Plus className="w-4 h-4" /> Compose Email
          </button>
        </div>
      </div>

      {/* Multi-Account Switcher Bar */}
      {accounts.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-2xl p-3 flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 mr-1">Mailbox Scope:</span>
          <button
            onClick={() => setSelectedAccountId('all')}
            className={`px-3 py-1.5 rounded-xl text-xs font-semibold border transition ${
              selectedAccountId === 'all' ? 'bg-slate-900 border-slate-900 text-white' : 'bg-slate-50 border-slate-200 text-slate-700'
            }`}
          >
            All Accounts ({accounts.length})
          </button>
          {accounts.map(a => {
            const active = selectedAccountId === a.id;
            return (
              <button
                key={a.id}
                onClick={() => setSelectedAccountId(a.id)}
                className={`px-3 py-1.5 rounded-xl text-xs font-semibold border flex items-center gap-1.5 transition ${
                  active ? 'bg-indigo-600 border-indigo-600 text-white' : 'bg-white border-slate-200 text-slate-700 hover:border-indigo-300'
                }`}
              >
                <span className={`w-2 h-2 rounded-full ${a.status === 'active' ? 'bg-emerald-400' : 'bg-rose-400'}`} />
                <span>{a.custom_label || a.display_name}</span>
                <span className={`text-[10px] ${active ? 'text-indigo-100' : 'text-slate-400'}`}>({a.email_address})</span>
              </button>
            );
          })}
        </div>
      )}

      {toast && (
        <div
          className={`p-3 rounded-xl text-xs font-medium flex items-center justify-between border ${
            toast.type === 'ok' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          <span className="flex items-center gap-2">
            {toast.type === 'ok' ? <CheckCircle2 className="w-4 h-4 text-emerald-600" /> : <AlertCircle className="w-4 h-4 text-rose-600" />}
            {toast.text}
          </span>
          <button onClick={() => setToast(null)} className="px-1 text-slate-400 hover:text-slate-700">✕</button>
        </div>
      )}

      {/* Navigation Tabs */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-200 pb-2">
        {tabs.map(t => {
          const Icon = t.icon;
          const active = activeTab === t.id;
          return (
            <button
              key={t.id}
              onClick={() => setActiveTab(t.id)}
              className={`px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition ${
                active ? 'bg-slate-900 text-white shadow-2xs' : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{t.label}</span>
            </button>
          );
        })}
      </div>

      {/* Tab Content */}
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

      {activeTab === 'campaigns' && (
        <EmailCampaignsTab
          accounts={accounts}
          lists={lists}
          segments={segments}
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
        />
      )}

      {activeTab === 'automations' && (
        <EmailAutomationsTab
          accounts={accounts}
          onNotify={showNotify}
        />
      )}

      {activeTab === 'calendar' && (
        <EmailCalendarTab
          selectedAccountId={selectedAccountId}
          onNotify={showNotify}
        />
      )}

      {activeTab === 'analytics' && (
        <EmailAnalyticsTab selectedAccountId={selectedAccountId} />
      )}

      {activeTab === 'settings' && (
        <EmailSettingsTab
          accounts={accounts}
          onRefresh={loadWorkspace}
          onNotify={showNotify}
          onOpenGuide={setGuideId}
        />
      )}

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
