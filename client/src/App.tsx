import React, { useState, useEffect } from 'react';
import { Sidebar } from './components/Sidebar';
import { Header } from './components/Header';
import { OverviewView } from './components/OverviewView';
import { ChannelsView } from './components/ChannelsView';
import { ContentPublishingView } from './components/ContentPublishingView';
import { CalendarQueueView } from './components/CalendarQueueView';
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

  const navigateToTab = (tab: string) => {
    switch (tab) {
      case 'content-studio':
        setCurrentTab('content-publishing');
        break;
      case 'scheduler':
        setCurrentTab('calendar-queue');
        break;
      default:
        setCurrentTab(tab || 'overview');
        break;
    }
  };

  const getHeaderMeta = () => {
    switch (currentTab) {
      case 'overview':
        return { title: 'Overview', subtitle: 'Connected accounts, publishing queue, and live operations summary' };
      case 'content-publishing':
      case 'content-studio':
        return { title: 'Content & Publishing', subtitle: 'Upload finished media, customize captions, publish now, or schedule posts' };
      case 'calendar-queue':
      case 'scheduler':
        return { title: 'Calendar & Queue', subtitle: 'Scheduled calendar, published history, failed post retries, and queue actions' };
      case 'inbox':
        return { title: 'Unified Inbox', subtitle: 'Cross-platform social comments, sentiment inspection, and AI replies' };
      case 'comment-engagement':
        return { title: 'Comment Agent AI', subtitle: 'Semantic intent classification, KB grounding, Tool Gateway approvals, and replies' };
      case 'automations':
        return { title: 'Social Media Automation', subtitle: 'AI comment automation, link rules, publishing alerts, and rule workflows' };
      case 'analytics':
        return { title: 'Analytics', subtitle: 'Platform performance, combined metrics, post delivery, and engagement analytics' };
      case 'knowledge':
        return { title: 'Knowledge Hub', subtitle: 'Manage the verified documents and knowledge your AI agents use across platforms' };
      case 'telegram':
        return { title: 'Telegram Bot & Hub', subtitle: 'AI auto-replies, inbox, interactive message & poll builder, and scheduled queue' };
      case 'whatsapp':
        return { title: 'WhatsApp Automation', subtitle: 'Multi-account Cloud API & QR inbox, AI chatbot, workflows, and campaigns' };
      case 'email':
        return { title: 'Email Automation', subtitle: 'Multi-account Gmail, Outlook & SMTP/IMAP inbox, contacts, campaigns, and automations' };
      case 'calling':
        return { title: 'AI Calling Agent', subtitle: 'AI Voice Calling, automated campaigns, and call outcome tracking' };
      case 'crm':
        return { title: 'Leads & CRM', subtitle: 'Cross-platform captured leads, qualification scoring, pipeline stages, and export' };
      case 'missions':
        return { title: 'Mission Control', subtitle: 'Objective planning, tool-gated DAG execution, approvals, and verified reports' };
      case 'channels':
        return { title: 'Connected Accounts', subtitle: 'YouTube, Instagram, Telegram, and WhatsApp integrations' };
      case 'notifications':
        return { title: 'Notifications', subtitle: 'Real-time delivery status, call outcomes, and automated alert logs' };
      case 'activity':
        return { title: 'Activity Log', subtitle: 'Immutable chronological trace of automations, posts, and webhooks' };
      case 'settings':
        return { title: 'Settings', subtitle: 'API credentials, Brand Voice, and business FAQ configuration' };
      default:
        return { title: 'SocialManager', subtitle: 'Social media management & AI automation suite' };
    }
  };

  const headerMeta = getHeaderMeta();

  return (
    <div className="flex h-screen bg-[#f8fafc] text-slate-800 antialiased overflow-hidden select-none">
      {/* Navigation Sidebar */}
      <Sidebar
        currentTab={currentTab}
        onSelectTab={navigateToTab}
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
              navigateToTab('automations');
              setShowCreateRuleModal(true);
            }
          }}
          onOpenNewPost={() => {
            navigateToTab('content-publishing');
            setShowCreatePostModal(true);
          }}
          onOpenCopilot={() => setCopilotOpen(true)}
          onRefresh={refreshAllData}
          onToggleMobileMenu={() => setMobileMenuOpen(prev => !prev)}
          onNavigate={navigateToTab}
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
                  onNavigate={navigateToTab}
                  onOpenNewPost={() => {
                    navigateToTab('content-publishing');
                    setShowCreatePostModal(true);
                  }}
                  onRefresh={refreshAllData}
                />
              )}

              {(currentTab === 'content-publishing' || currentTab === 'content-studio') && (
                <ContentPublishingView
                  posts={posts}
                  channels={publishingTargets.length > 0 ? publishingTargets : channels}
                  onRefresh={refreshAllData}
                  showCreateModal={showCreatePostModal}
                  onCloseCreateModal={() => setShowCreatePostModal(false)}
                />
              )}

              {(currentTab === 'calendar-queue' || currentTab === 'scheduler') && (
                <CalendarQueueView
                  posts={posts}
                  channels={publishingTargets.length > 0 ? publishingTargets : channels}
                  onRefresh={refreshAllData}
                  onOpenNewPost={() => {
                    navigateToTab('content-publishing');
                    setShowCreatePostModal(true);
                  }}
                />
              )}

              {currentTab === 'inbox' && (
                <InboxView
                  comments={comments}
                  onRefresh={refreshAllData}
                  onNavigate={navigateToTab}
                />
              )}

              {currentTab === 'comment-engagement' && (
                <CommentEngagementView onNavigate={navigateToTab} />
              )}

              {currentTab === 'automations' && (
                <AutomationsView
                  rules={rules}
                  onRefresh={refreshAllData}
                  showCreateModal={showCreateRuleModal}
                  onCloseCreateModal={() => setShowCreateRuleModal(false)}
                />
              )}

              {currentTab === 'analytics' && (
                <AnalyticsView />
              )}

              {currentTab === 'knowledge' && (
                <KnowledgeHubView />
              )}

              {currentTab === 'telegram' && (
                <TelegramView />
              )}

              {currentTab === 'whatsapp' && (
                <WhatsAppView />
              )}

              {currentTab === 'email' && (
                <EmailView initialTab={emailSubTab} />
              )}

              {currentTab === 'calling' && (
                <CallingAgentView />
              )}

              {currentTab === 'crm' && (
                <CrmView onNavigate={navigateToTab} />
              )}

              {currentTab === 'missions' && (
                <MissionsView />
              )}

              {currentTab === 'channels' && (
                <ChannelsView
                  channels={channels}
                  onRefresh={refreshAllData}
                  onNavigate={navigateToTab}
                />
              )}

              {currentTab === 'notifications' && (
                <NotificationsView onNavigate={navigateToTab} />
              )}

              {currentTab === 'activity' && (
                <ActivityLogView
                  logs={logs}
                  onRefresh={refreshAllData}
                  onNavigate={navigateToTab}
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
          navigateToTab(tab);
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
