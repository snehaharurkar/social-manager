import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  BarChart3,
  Bot,
  Calendar,
  CheckCircle2,
  GitBranch,
  Inbox,
  LayoutDashboard,
  MessageSquare,
  Radio,
  RefreshCw,
  Settings,
  Users
} from 'lucide-react';
import { api } from '../api';
import type { WhatsAppAccount } from '../types';
import { HowToConnectButton, SetupGuideDrawer } from './SetupGuideDrawer';
import type { IntegrationGuideId } from '../data/integrationGuides';
import { WhatsAppInboxTab } from './whatsapp/WhatsAppInboxTab';
import {
  WhatsAppContactsTab,
  WhatsAppCampaignsTab,
  WhatsAppScheduledTab
} from './whatsapp/WhatsAppContactsCampaignsTabs';
import { WhatsAppAiAndMenuTab } from './whatsapp/WhatsAppAiAndMenuTab';
import { WhatsAppVisualBuilderTab } from './whatsapp/WhatsAppVisualBuilderTab';
import {
  WhatsAppOverviewTab,
  WhatsAppAnalyticsTab,
  WhatsAppSettingsTab
} from './whatsapp/WhatsAppSettingsAnalyticsTabs';

type WhatsAppSubTab =
  | 'overview'
  | 'inbox'
  | 'contacts'
  | 'campaigns'
  | 'ai'
  | 'automations'
  | 'scheduled'
  | 'analytics'
  | 'settings';

export const WhatsAppView: React.FC<{ initialTab?: WhatsAppSubTab }> = ({ initialTab = 'overview' }) => {
  const [activeTab, setActiveTab] = useState<WhatsAppSubTab>(initialTab);
  const [accounts, setAccounts] = useState<WhatsAppAccount[]>([]);
  const [aiProviders, setAiProviders] = useState<Record<string, any>>({});
  const [selectedAccountId, setSelectedAccountId] = useState<string>('all');
  const [loading, setLoading] = useState(true);
  const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [guideId, setGuideId] = useState<IntegrationGuideId | null>(null);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  const showNotify = (type: 'ok' | 'err', text: string) => {
    setToast({ type, text });
    setTimeout(() => setToast(null), 5000);
  };

  const loadAccounts = async () => {
    setLoading(true);
    try {
      const res = await api.getWhatsAppAccounts();
      setAccounts(res.accounts || []);
      setAiProviders(res.aiProviders || {});
    } catch (err: any) {
      showNotify('err', err.message || 'Failed to load WhatsApp Business accounts');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAccounts();
  }, []);

  const navItems: Array<{ id: WhatsAppSubTab; label: string; icon: any }> = [
    { id: 'overview', label: 'Overview', icon: LayoutDashboard },
    { id: 'inbox', label: 'Inbox', icon: Inbox },
    { id: 'contacts', label: 'Contacts', icon: Users },
    { id: 'campaigns', label: 'Campaigns', icon: Radio },
    { id: 'ai', label: 'AI Assistant', icon: Bot },
    { id: 'automations', label: 'Automations', icon: GitBranch },
    { id: 'scheduled', label: 'Scheduled Messages', icon: Calendar },
    { id: 'analytics', label: 'Analytics', icon: BarChart3 },
    { id: 'settings', label: 'Settings', icon: Settings }
  ];

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-5">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-4 border-b border-slate-200/80">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-emerald-50 text-emerald-600 flex items-center justify-center shadow-xs">
            <MessageSquare className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-xl font-bold text-slate-900 tracking-tight">WhatsApp Automation &amp; AI Hub</h1>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                {accounts.length} Account{accounts.length === 1 ? '' : 's'}
              </span>
              <HowToConnectButton onClick={() => setGuideId('whatsapp')} />
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Native multi-account WhatsApp Business Cloud API &amp; QR messenger, 3-column inbox, AI chatbot, workflows, follow-ups, campaigns, and Flows.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={selectedAccountId}
            onChange={(e) => setSelectedAccountId(e.target.value)}
            className="px-3 py-2 text-xs font-semibold border border-slate-200 bg-white rounded-xl"
          >
            <option value="all">All Connected Accounts ({accounts.length})</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.account_name} {a.phone_number ? `(+${a.phone_number})` : ''}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={loadAccounts}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
          </button>
        </div>
      </div>

      {/* Toast Notification */}
      {toast && (
        <div className={`px-4 py-2.5 rounded-xl border text-xs font-semibold flex items-center justify-between ${
          toast.type === 'ok' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-rose-50 border-rose-200 text-rose-800'
        }`}>
          <span className="flex items-center gap-2">
            {toast.type === 'ok' ? <CheckCircle2 className="w-4 h-4" /> : <AlertCircle className="w-4 h-4" />}
            {toast.text}
          </span>
          <button type="button" onClick={() => setToast(null)} className="font-bold px-1">✕</button>
        </div>
      )}

      {/* Navigation Pills (Section 16 exact 9 tabs) */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-200/80 pb-3">
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              className={`px-3.5 py-2 rounded-xl text-xs font-medium flex items-center gap-1.5 transition-all ${
                active
                  ? 'bg-emerald-600 text-white font-semibold shadow-xs'
                  : 'text-slate-600 bg-white border border-slate-200/70 hover:bg-slate-50'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>

      {/* Tab Body */}
      {activeTab === 'overview' && (
        <WhatsAppOverviewTab
          accounts={accounts}
          selectedAccountId={selectedAccountId}
          onNavigateTab={setActiveTab}
        />
      )}

      {activeTab === 'inbox' && (
        <WhatsAppInboxTab
          accounts={accounts}
          selectedAccountId={selectedAccountId}
          onNotify={showNotify}
        />
      )}

      {activeTab === 'contacts' && (
        <WhatsAppContactsTab
          accounts={accounts}
          selectedAccountId={selectedAccountId}
          onNotify={showNotify}
        />
      )}

      {activeTab === 'campaigns' && (
        <WhatsAppCampaignsTab
          accounts={accounts}
          selectedAccountId={selectedAccountId}
          onNotify={showNotify}
        />
      )}

      {activeTab === 'ai' && (
        <WhatsAppAiAndMenuTab
          accounts={accounts}
          selectedAccountId={selectedAccountId}
          aiProviders={aiProviders}
          onReloadAccounts={loadAccounts}
          onNotify={showNotify}
        />
      )}

      {activeTab === 'automations' && (
        <WhatsAppVisualBuilderTab
          accounts={accounts}
          selectedAccountId={selectedAccountId}
          onNotify={showNotify}
        />
      )}

      {activeTab === 'scheduled' && (
        <WhatsAppScheduledTab
          accounts={accounts}
          selectedAccountId={selectedAccountId}
          onNotify={showNotify}
        />
      )}

      {activeTab === 'analytics' && (
        <WhatsAppAnalyticsTab selectedAccountId={selectedAccountId} />
      )}

      {activeTab === 'settings' && (
        <WhatsAppSettingsTab
          accounts={accounts}
          selectedAccountId={selectedAccountId}
          onReloadAccounts={loadAccounts}
          onNotify={showNotify}
        />
      )}

      <SetupGuideDrawer
        guideId={guideId}
        onClose={() => setGuideId(null)}
      />
    </div>
  );
};
