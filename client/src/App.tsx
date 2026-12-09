import React, { useState, useEffect } from 'react';
import { Sidebar } from './components/Sidebar';
import { Header } from './components/Header';
import { OverviewView } from './components/OverviewView';
import { ChannelsView } from './components/ChannelsView';
import { RulesView } from './components/RulesView';
import { ContentPublishingView } from './components/ContentPublishingView';
import { InboxView } from './components/InboxView';
import { CommentEngagementView } from './components/CommentEngagementView';
import { CallingAgentView } from './components/CallingAgentView';
import { SettingsView } from './components/SettingsView';
import { CrmView } from './components/CrmView';
import { AutomationsView } from './components/AutomationsView';
import { MissionsView } from './components/MissionsView';
import { TelegramView } from './components/TelegramView';
import { EmailView, type LegacyOrCurrentEmailTab } from './components/email/EmailView';
import { WhatsAppView } from './components/WhatsAppView';
import { AnalyticsView } from './components/AnalyticsView';
import { ActivityLogView } from './components/ActivityLogView';
import { NotificationsView } from './components/NotificationsView';
import { KnowledgeHubView } from './components/KnowledgeHubView';
import { CopilotDrawer } from './components/CopilotDrawer';
import { AuthGateModal } from './components/AuthGateModal';
import { api, checkBackendHealth } from './api';
import type { BackendHealthState } from './api';
import type { DashboardStats, ActivityLog, Channel, Rule, ScheduledPost, CommentItem } from './types';
import { CheckCircle2, AlertCircle } from 'lucide-react';

export const App: React.FC = () => {
  const [currentTab, setCurrentTab] = useState('overview');
  const [emailSubTab, setEmailSubTab] = useState<LegacyOrCurrentEmailTab>('overview');
  const [loading, setLoading] = useState(true);
  const [backendHealth, setBackendHealth] = useState<BackendHealthState | 'checking'>('checking');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [copilotOpen, setCopilotOpen] = useState(false);

  // Global State
  const [stats, setStats] = useState<DashboardStats>({
    activeChannels: 0,
    activeRules: 0,
    totalReplies: 0,
    pendingScheduled: 0,
    totalComments: 0
  });
  const [logs, setLogs] = useState<ActivityLog[]>([]);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [publishingTargets, setPublishingTargets] = useState<Channel[]>([]);
  const [rules, setRules] = useState<Rule[]>([]);
  const [posts, setPosts] = useState<ScheduledPost[]>([]);
  const [comments, setComments] = useState<CommentItem[]>([]);
  const [unreadNotificationsCount, setUnreadNotificationsCount] = useState(0);

  // Modals
  const [showCreateRuleModal, setShowCreateRuleModal] = useState(false);
  const [showCreatePostModal, setShowCreatePostModal] = useState(false);

  // Toast / Notification banner from OAuth redirect
  const [notification, setNotification] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [needsAdminSetup, setNeedsAdminSetup] = useState(false);

  // Load initial data
  const refreshAllData = async () => {
    try {
      const [statsData, channelsData, targetsData, rulesData, postsData, commentsData, notifsData] = await Promise.all([
        api.getStats().catch(() => ({ stats: { activeChannels: 0, activeRules: 0, totalReplies: 0, pendingScheduled: 0, totalComments: 0 }, recentLogs: [] })),
        api.getChannels().catch(() => []),
        api.getPublishingTargets().catch(() => []),
        api.getRules().catch(() => []),
        api.getPosts().catch(() => []),
        api.getComments('all').catch(() => []),
        api.getNotifications({ limit: 1 }).catch(() => ({ unreadCount: 0 }))
      ]);

      if (statsData) {
        setStats(statsData.stats);
        setLogs(statsData.recentLogs);
      }
      setChannels(channelsData);
      setPublishingTargets(targetsData.length > 0 ? targetsData : channelsData);
      setRules(rulesData);
      setPosts(postsData);
      setComments(commentsData);
      if (notifsData) {
        setUnreadNotificationsCount(notifsData.unreadCount || 0);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let active = true;
    let sessionReady = false;
    const checkBackendConnection = async () => {
      try {
        const health = await checkBackendHealth();
        if (active) setBackendHealth(health);
      } catch {
        if (active) setBackendHealth('disconnected');
      }
    };

    const checkSessionAndBoot = async () => {
      try {
        const session = await api.getAuthSession();
        if (!active) return;
        if (session.authRequired && !session.authenticated) {
          setNeedsAdminSetup(Boolean(session.needsSetup));
          setAuthModalOpen(true);
          setLoading(false);
          return;
        }
        sessionReady = true;
        setAuthModalOpen(false);
        await refreshAllData();
      } catch {
        sessionReady = true;
        await refreshAllData();
      }
    };

    void checkBackendConnection();
    checkSessionAndBoot();

    const onAuthRequired = () => {
      sessionReady = false;
      setAuthModalOpen(true);
    };
    window.addEventListener('sm:auth-required', onAuthRequired);

    // Check URL params for OAuth results
    const params = new URLSearchParams(window.location.search);
    const requestedEmailTab = params.get('emailTab');
    if (requestedEmailTab && ['overview', 'inbox', 'campaigns', 'contacts', 'automations', 'reports', 'calendar', 'analytics', 'settings'].includes(requestedEmailTab)) {
      setEmailSubTab(requestedEmailTab as LegacyOrCurrentEmailTab);
    }
    if (params.get('connected')) {
      const platform = params.get('connected') || 'channel';
      const name = params.get('name') || '';
      setNotification({
        type: 'ok',
        text: `Successfully connected ${platform.toUpperCase()} ${name ? `(${name})` : ''}!`
      });
      if (platform === 'gmail' || platform === 'outlook') {
        setEmailSubTab('settings');
        setCurrentTab('email');
      } else {
        setCurrentTab('channels');
      }
      window.history.replaceState({}, document.title, window.location.pathname);
    } else if (params.get('error')) {
      setNotification({
        type: 'err',
        text: `Connection failed: ${params.get('error')}`
      });
      if (params.get('tab') === 'email') {
        setEmailSubTab((requestedEmailTab as any) || 'settings');
        setCurrentTab('email');
      } else {
        setCurrentTab('channels');
      }
      window.history.replaceState({}, document.title, window.location.pathname);
    } else if (params.get('tab') === 'email') {
      setCurrentTab('email');
      window.history.replaceState({}, document.title, window.location.pathname);
    }

    // Auto-refresh stats every 30 seconds when authenticated
    const interval = setInterval(() => {
      void checkBackendConnection();
      if (sessionReady) {
        refreshAllData();
      }
    }, 30000);
    return () => {
      active = false;
      window.removeEventListener('sm:auth-required', onAuthRequired);
      clearInterval(interval);
    };
  }, []);

  const unrepliedCount = comments.filter(c => c.replied === 0).length;

  const getHeaderMeta = () => {
    switch (currentTab) {
      case 'overview':
        return { title: 'Overview', subtitle: 'Live automation metrics and real-time operations health' };
      case 'content-publishing':
      case 'scheduler':
      case 'content-studio':
        return { title: 'Content & Publishing', subtitle: 'Unified multi-platform publishing, scheduled posts, drafts, and calendar' };
      case 'knowledge':
        return { title: 'Knowledge Hub', subtitle: 'Manage the information your AI agents use across connected platforms.' };
      case 'inbox':
        return { title: 'Unified Inbox', subtitle: 'Cross-platform conversation stream, sentiment analysis, and AI replies' };
      case 'crm':
        return { title: 'Leads & CRM Pipeline', subtitle: 'Cross-platform captured leads, scoring, stages, and export' };
      case 'automations':
        return { title: 'AI Automations & Center', subtitle: 'Centralized automations, Telegram alerts, schedules, and rule builder' };
      case 'missions':
        return { title: 'Autonomous Mission Control', subtitle: 'Objective planning, tool-gated DAG execution, approvals, and verified reports' };
      case 'telegram':
        return { title: 'Telegram AI Bot & Hub', subtitle: 'AI auto-replies, inbox, interactive message & poll builder, and scheduled queue' };
      case 'email':
        return { title: 'Email Automation & Marketing', subtitle: 'Multi-account Gmail, Outlook & SMTP/IMAP inbox, AI assistant, campaigns, sequences, and workflows' };
      case 'whatsapp':
        return { title: 'WhatsApp Automation & AI Hub', subtitle: 'Multi-account Cloud API & QR messenger, 3-column inbox, AI chatbot, workflows, follow-ups, campaigns, and Flows' };
      case 'calling':
        return { title: 'AI Calling Agent', subtitle: 'AI Voice Calling, automated campaigns, and verified lead management' };
      case 'analytics':
        return { title: 'Performance Analytics', subtitle: 'Real platform metrics, engagement timeseries, and conversion rates' };
      case 'channels':
        return { title: 'Connected Accounts', subtitle: 'YouTube, Instagram (Uplika), WhatsApp, and Telegram integrations' };
      case 'notifications':
        return { title: 'Notifications', subtitle: 'Real-time delivery status, call outcomes, and automated alert logs' };
      case 'activity':
        return { title: 'Activity Audit Log', subtitle: 'Immutable chronological trace of all automations, posts, and webhooks' };
      case 'settings':
        return { title: 'Settings & Knowledge Base', subtitle: 'Brand voice, business FAQ memory, and API credentials' };
      default:
        return { title: 'SocialManager', subtitle: 'Self-hosted AI social automation platform' };
    }
  };

  const headerMeta = getHeaderMeta();

  return (
    <div className="flex h-screen bg-[#f8fafc] text-slate-800 antialiased overflow-hidden select-none">
      {/* Navigation Sidebar */}
      <Sidebar
        currentTab={currentTab}
        onSelectTab={setCurrentTab}
        pendingPostsCount={stats.pendingScheduled}
        unrepliedCount={unrepliedCount}
        unreadNotificationsCount={unreadNotificationsCount}
        mobileMenuOpen={mobileMenuOpen}
        onCloseMobileMenu={() => setMobileMenuOpen(false)}
        onOpenCopilot={() => setCopilotOpen(true)}
      />

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        {/* Top Header */}
        <Header
          title={headerMeta.title}
          subtitle={headerMeta.subtitle}
          onOpenNewRule={() => {
            if (currentTab === 'automations') {
              setShowCreateRuleModal(true);
            } else {
              setCurrentTab('automations');
              setShowCreateRuleModal(true);
            }
          }}
          onOpenNewPost={() => {
            setCurrentTab('content-publishing');
            setShowCreatePostModal(true);
          }}
          onOpenAddLead={() => {
            setCurrentTab('crm');
          }}
          onOpenCopilot={() => setCopilotOpen(true)}
          onRefresh={refreshAllData}
          onToggleMobileMenu={() => setMobileMenuOpen(prev => !prev)}
          onNavigate={setCurrentTab}
        />

        <div
          role={backendHealth === 'disconnected' ? 'alert' : 'status'}
          aria-live="polite"
          className={`px-6 py-2 text-xs font-semibold flex items-center gap-2 border-b ${
            backendHealth === 'connected'
              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
              : backendHealth === 'degraded'
                ? 'bg-amber-50 text-amber-800 border-amber-200'
                : backendHealth === 'disconnected'
                  ? 'bg-rose-50 text-rose-800 border-rose-200'
                  : 'bg-slate-50 text-slate-600 border-slate-200'
          }`}
        >
          {backendHealth === 'connected' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-600" />
          ) : backendHealth === 'disconnected' ? (
            <AlertCircle className="w-4 h-4 text-rose-600" />
          ) : null}
          <span>
            {backendHealth === 'connected'
              ? 'Backend Connected'
              : backendHealth === 'degraded'
                ? 'Backend is connected, but its health check is degraded.'
                : backendHealth === 'disconnected'
                  ? 'Backend server is not connected.'
                  : 'Checking backend connection…'}
          </span>
        </div>

        {/* Global Notification Banner */}
        {notification && (
          <div className={`px-6 py-2.5 text-xs font-semibold flex items-center justify-between border-b ${
            notification.type === 'ok' 
              ? 'bg-emerald-50 text-emerald-800 border-emerald-200' 
              : 'bg-rose-50 text-rose-800 border-rose-200'
          }`}>
            <div className="flex items-center gap-2">
              {notification.type === 'ok' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              ) : (
                <AlertCircle className="w-4 h-4 text-rose-600" />
              )}
              <span>{notification.text}</span>
            </div>
            <button
              onClick={() => setNotification(null)}
              className="text-slate-400 hover:text-slate-700 font-bold px-1"
            >
              ✕
            </button>
          </div>
        )}

        {/* Active Tab View Body */}
        <main className="flex-1 overflow-y-auto">
          {loading ? (
            <div className="h-full flex items-center justify-center text-slate-400 text-xs">
              Loading workspace...
            </div>
          ) : (
            <>
              {currentTab === 'overview' && (
                <OverviewView
                  stats={stats}
                  logs={logs}
                  channels={channels}
                  onNavigate={setCurrentTab}
                />
              )}

              {(currentTab === 'content-publishing' || currentTab === 'scheduler' || currentTab === 'content-studio') && (
                <ContentPublishingView
                  posts={posts}
                  channels={publishingTargets.length > 0 ? publishingTargets : channels}
                  onRefresh={refreshAllData}
                  showCreateModal={showCreatePostModal}
                  onCloseCreateModal={() => setShowCreatePostModal(false)}
                />
              )}

              {currentTab === 'knowledge' && <KnowledgeHubView />}

              {currentTab === 'inbox' && (
                <InboxView
                  comments={comments}
                  onRefresh={refreshAllData}
                  onNavigate={setCurrentTab}
                />
              )}

              {currentTab === 'comment-engagement' && (
                <CommentEngagementView onNavigate={setCurrentTab} />
              )}

              {currentTab === 'crm' && (
                <CrmView
                  onNavigate={setCurrentTab}
                />
              )}

              {currentTab === 'automations' && (
                <AutomationsView
                  rules={rules}
                  onRefresh={refreshAllData}
                  showCreateModal={showCreateRuleModal}
                  onCloseCreateModal={() => setShowCreateRuleModal(false)}
                />
              )}
              {currentTab === 'missions' && (
                <MissionsView />
              )}

              {currentTab === 'telegram' && (
                <TelegramView />
              )}

              {currentTab === 'email' && (
                <EmailView initialTab={emailSubTab} />
              )}

              {currentTab === 'whatsapp' && (
                <WhatsAppView />
              )}

              {currentTab === 'calling' && (
                <CallingAgentView />
              )}

              {currentTab === 'analytics' && (
                <AnalyticsView />
              )}

              {currentTab === 'channels' && (
                <ChannelsView
                  channels={channels}
                  onRefresh={refreshAllData}
                  onNavigate={setCurrentTab}
                />
              )}

              {currentTab === 'notifications' && (
                <NotificationsView
                  onNavigate={setCurrentTab}
                />
              )}

              {currentTab === 'activity' && (
                <ActivityLogView
                  logs={logs}
                  onRefresh={refreshAllData}
                  onNavigate={setCurrentTab}
                />
              )}

              {currentTab === 'settings' && (
                <SettingsView />
              )}
            </>
          )}
        </main>
      </div>

      {/* Grounded AI Copilot Slide-Over Drawer */}
      <CopilotDrawer
        open={copilotOpen}
        onClose={() => setCopilotOpen(false)}
        onNavigate={(tab) => {
          setCurrentTab(tab);
          setCopilotOpen(false);
        }}
      />

      {/* Minimal Phase 0 Session Auth Gate (shown only when authentication is required) */}
      <AuthGateModal
        open={authModalOpen}
        needsSetup={needsAdminSetup}
        onAuthenticated={() => {
          setAuthModalOpen(false);
          setNeedsAdminSetup(false);
          refreshAllData();
        }}
      />
    </div>
  );
};

export default App;
