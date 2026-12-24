import React, { useState, useEffect, lazy, Suspense } from 'react';
import { Sidebar } from './components/Sidebar';
import { Header } from './components/Header';
import type { LegacyOrCurrentEmailTab } from './components/email/EmailView';
import { CopilotDrawer } from './components/CopilotDrawer';
import { AskClaudePanel } from './components/AskClaudePanel';
import { AuthPages } from './components/auth/AuthPages';
import type { AccountSectionTab } from './components/auth/AccountSettingsView';

// Performance: each page is loaded on demand instead of shipping every page in one
// 1.6 MB bundle that the browser has to download and parse before anything shows.
const OverviewView = lazy(() => import('./components/OverviewView').then((m) => ({ default: m.OverviewView })));
const ChannelsView = lazy(() => import('./components/ChannelsView').then((m) => ({ default: m.ChannelsView })));
const ContentPublishingView = lazy(() => import('./components/ContentPublishingView').then((m) => ({ default: m.ContentPublishingView })));
const CalendarQueueView = lazy(() => import('./components/CalendarQueueView').then((m) => ({ default: m.CalendarQueueView })));
const InboxView = lazy(() => import('./components/InboxView').then((m) => ({ default: m.InboxView })));
const CommentEngagementView = lazy(() => import('./components/CommentEngagementView').then((m) => ({ default: m.CommentEngagementView })));
const CallingAgentView = lazy(() => import('./components/CallingAgentView').then((m) => ({ default: m.CallingAgentView })));
const SettingsView = lazy(() => import('./components/SettingsView').then((m) => ({ default: m.SettingsView })));
const CrmView = lazy(() => import('./components/CrmView').then((m) => ({ default: m.CrmView })));
const AutomationsView = lazy(() => import('./components/AutomationsView').then((m) => ({ default: m.AutomationsView })));
const MissionsView = lazy(() => import('./components/MissionsView').then((m) => ({ default: m.MissionsView })));
const TelegramView = lazy(() => import('./components/TelegramView').then((m) => ({ default: m.TelegramView })));
const EmailView = lazy(() => import('./components/email/EmailView').then((m) => ({ default: m.EmailView })));
const WhatsAppView = lazy(() => import('./components/WhatsAppView').then((m) => ({ default: m.WhatsAppView })));
const AnalyticsView = lazy(() => import('./components/AnalyticsView').then((m) => ({ default: m.AnalyticsView })));
const ActivityLogView = lazy(() => import('./components/ActivityLogView').then((m) => ({ default: m.ActivityLogView })));
const NotificationsView = lazy(() => import('./components/NotificationsView').then((m) => ({ default: m.NotificationsView })));
const DailyJobsView = lazy(() => import('./components/DailyJobsView').then((m) => ({ default: m.DailyJobsView })));
const KnowledgeHubView = lazy(() => import('./components/KnowledgeHubView').then((m) => ({ default: m.KnowledgeHubView })));
const AccountSettingsView = lazy(() => import('./components/auth/AccountSettingsView').then((m) => ({ default: m.AccountSettingsView })));

// Keep the previous state object when a background refresh returns identical data,
// so React does not re-render the whole app every poll when nothing changed.
const sameJson = (a: unknown, b: unknown) => {
  try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
};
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
  const [askClaudeOpen, setAskClaudeOpen] = useState(false);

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
  const [publishingFilterIntent, setPublishingFilterIntent] = useState<{
    tab?: 'all' | 'scheduled' | 'published' | 'failed' | 'drafts';
    platform?: string;
    nonce: number;
  } | null>(null);

  // Toast / Notification banner from OAuth redirect
  const [notification, setNotification] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [authStatus, setAuthStatus] = useState<'checking' | 'authenticated' | 'unauthenticated'>('checking');
  const [currentUser, setCurrentUser] = useState<any>(null);
  const [workspaces, setWorkspaces] = useState<any[]>([]);
  const [accountSection, setAccountSection] = useState<AccountSectionTab>('profile');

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
        setStats((prev) => (sameJson(prev, statsData.stats) ? prev : statsData.stats));
        setLogs((prev) => (sameJson(prev, statsData.recentLogs) ? prev : statsData.recentLogs));
      }
      const nextTargets = targetsData.length > 0 ? targetsData : channelsData;
      setChannels((prev) => (sameJson(prev, channelsData) ? prev : channelsData));
      setPublishingTargets((prev) => (sameJson(prev, nextTargets) ? prev : nextTargets));
      setRules((prev) => (sameJson(prev, rulesData) ? prev : rulesData));
      setPosts((prev) => (sameJson(prev, postsData) ? prev : postsData));
      setComments((prev) => (sameJson(prev, commentsData) ? prev : commentsData));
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
      const pathLower = typeof window !== 'undefined' ? window.location.pathname.toLowerCase() : '/';
      if (pathLower.startsWith('/verify-email') || pathLower.startsWith('/reset-password')) {
        if (!active) return;
        setAuthStatus('unauthenticated');
        setLoading(false);
        return;
      }

      try {
        const session = await api.getAuthSession();
        if (!active) return;
        if (session.authRequired && !session.authenticated) {
          setCurrentUser(null);
          setWorkspaces([]);
          setAuthStatus('unauthenticated');
          setLoading(false);
          return;
        }
        sessionReady = true;
        setCurrentUser(session.user || null);
        setWorkspaces(session.workspaces || []);
        setAuthStatus('authenticated');
        await refreshAllData();
      } catch {
        sessionReady = true;
        setAuthStatus('authenticated');
        await refreshAllData();
      }
    };

    void checkBackendConnection();
    checkSessionAndBoot();

    const onAuthRequired = () => {
      sessionReady = false;
      setCurrentUser(null);
      setAuthStatus('unauthenticated');
    };
    window.addEventListener('sm:auth-required', onAuthRequired);

    const onNavigateTab = (ev: Event) => {
      const targetTab = (ev as CustomEvent)?.detail?.tab;
      if (typeof targetTab === 'string' && targetTab) {
        setCurrentTab(targetTab);
      }
    };
    window.addEventListener('sm:navigate-tab', onNavigateTab as EventListener);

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

    // Auto-refresh stats every 30 seconds when authenticated.
    // Skipped while the browser tab is hidden; refreshed once when it becomes visible again.
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void checkBackendConnection();
      if (sessionReady) {
        refreshAllData();
      }
    }, 30000);
    const onVisibilityChange = () => {
      if (document.hidden || !sessionReady) return;
      void checkBackendConnection();
      refreshAllData();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      active = false;
      window.removeEventListener('sm:auth-required', onAuthRequired);
      window.removeEventListener('sm:navigate-tab', onNavigateTab as EventListener);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      clearInterval(interval);
    };
  }, []);

  const unrepliedCount = comments.filter(c => c.replied === 0).length;

  const navigateToTab = (
    tab: string,
    options?: { publishingTab?: 'all' | 'scheduled' | 'published' | 'failed' | 'drafts'; platform?: string }
  ) => {
    if (options?.publishingTab || options?.platform) {
      setPublishingFilterIntent({
        tab: options.publishingTab || 'all',
        platform: options.platform || 'all',
        nonce: Date.now()
      });
    }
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
        return { title: 'Overview', subtitle: 'Publishing queue, platform performance, and AI operations summary' };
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
      case 'daily-jobs':
        return { title: 'Daily Jobs', subtitle: 'New openings arrive in a folder every few hours and the app posts them for you' };
      case 'knowledge':
        return { title: 'Knowledge Hub', subtitle: 'Manage the verified documents and knowledge your AI agents use across platforms' };
      case 'telegram':
        return { title: 'Telegram Bot & Hub', subtitle: 'AI auto-replies, inbox, interactive message & poll builder, and scheduled queue' };
      case 'whatsapp':
        return { title: 'WhatsApp Automation', subtitle: 'Multi-number Meta Cloud API inbox, AI support agent, workflows, and campaigns' };
      case 'email':
        return { title: 'Email Automation', subtitle: 'Multi-account Gmail, Outlook & SMTP/IMAP inbox, contacts, campaigns, and automations' };
      case 'calling':
        return { title: 'AI Calling Agent', subtitle: 'AI Voice Calling, automated campaigns, and call outcome tracking' };
      case 'crm':
        return { title: 'Leads & CRM', subtitle: 'Cross-platform captured leads, qualification scoring, pipeline stages, and export' };
      case 'missions':
        return { title: 'Mission Control', subtitle: 'Objective planning, tool-gated DAG execution, approvals, and verified reports' };
      case 'channels':
        return { title: 'Connected Accounts', subtitle: 'YouTube, Instagram, Facebook, Telegram, Gmail, and WhatsApp integrations' };
      case 'notifications':
        return { title: 'Notifications', subtitle: 'Real-time delivery status, call outcomes, and automated alert logs' };
      case 'activity':
        return { title: 'Activity Log', subtitle: 'Immutable chronological trace of automations, posts, and webhooks' };
      case 'settings':
        return { title: 'Settings', subtitle: 'API credentials, Brand Voice, and business FAQ configuration' };
      case 'account':
        return { title: 'Account & Security', subtitle: 'Manage your profile, password, active sessions, and workspace team' };
      default:
        return { title: 'SocialManager', subtitle: 'Social media management & AI automation suite' };
    }
  };

  const headerMeta = getHeaderMeta();

  const handleSwitchWorkspace = async (workspaceId: string) => {
    try {
      const res = await api.switchWorkspace(workspaceId);
      if (res?.success) {
        const session = await api.getAuthSession();
        setCurrentUser(session.user || res.user);
        setWorkspaces(session.workspaces || []);
        await refreshAllData();
      }
    } catch {}
  };

  const handleLogout = async () => {
    await api.logout();
    setCurrentUser(null);
    setWorkspaces([]);
    setAuthStatus('unauthenticated');
    if (typeof window !== 'undefined') {
      try { window.history.replaceState({}, '', '/login'); } catch {}
    }
  };

  if (authStatus === 'checking') {
    return (
      <div className="min-h-screen bg-[#f8fafc] flex items-center justify-center text-xs text-slate-500">
        Verifying session...
      </div>
    );
  }

  if (authStatus === 'unauthenticated') {
    return (
      <AuthPages
        onAuthenticated={(user, wsList) => {
          setCurrentUser(user);
          if (wsList) setWorkspaces(wsList);
          setAuthStatus('authenticated');
          setLoading(true);
          void refreshAllData();
        }}
      />
    );
  }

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
          backendHealth={backendHealth}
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
          onOpenAskClaude={() => setAskClaudeOpen(true)}
          onRefresh={refreshAllData}
          onToggleMobileMenu={() => setMobileMenuOpen(prev => !prev)}
          onNavigate={navigateToTab}
          currentUser={currentUser}
          workspaces={workspaces}
          onOpenAccount={(sec = 'profile') => {
            setAccountSection(sec);
            navigateToTab('account');
          }}
          onSwitchWorkspace={handleSwitchWorkspace}
          onLogout={handleLogout}
        />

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
            <Suspense
              fallback={
                <div className="h-full flex items-center justify-center text-slate-400 text-xs">
                  Loading...
                </div>
              }
            >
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
                  initialFilter={publishingFilterIntent}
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

              {currentTab === 'daily-jobs' && (
                <DailyJobsView />
              )}

              {currentTab === 'telegram' && (
                <TelegramView />
              )}

              {currentTab === 'whatsapp' && (
                <WhatsAppView />
              )}

              {currentTab === 'email' && (
                <EmailView
                  initialTab={emailSubTab}
                  onNavigateMainSettings={() => navigateToTab('settings')}
                />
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
                <SettingsView onAccountsChanged={refreshAllData} />
              )}

              {currentTab === 'account' && (
                <AccountSettingsView
                  initialSection={accountSection}
                  onUserUpdated={(updatedUser) => {
                    setCurrentUser((prev: any) => (prev ? { ...prev, ...updatedUser } : updatedUser));
                  }}
                  onWorkspaceSwitched={async () => {
                    const session = await api.getAuthSession();
                    setCurrentUser(session.user || null);
                    setWorkspaces(session.workspaces || []);
                    await refreshAllData();
                  }}
                  onSignedOut={handleLogout}
                />
              )}
            </Suspense>
          )}
        </main>
      </div>

      {/* Ask Claude chat panel (Claude API with app tools; asks before posting) */}
      <AskClaudePanel
        open={askClaudeOpen}
        onClose={() => setAskClaudeOpen(false)}
        canManage={Boolean(currentUser?.isSuperAdmin) || ['owner', 'admin'].includes(String(currentUser?.role || '').toLowerCase())}
        onNavigate={(tab) => {
          navigateToTab(tab);
          setAskClaudeOpen(false);
        }}
      />

      {/* Grounded AI Copilot Slide-Over Drawer */}
      <CopilotDrawer
        open={copilotOpen}
        onClose={() => setCopilotOpen(false)}
        onNavigate={(tab) => {
          navigateToTab(tab);
          setCopilotOpen(false);
        }}
      />
    </div>
  );
};

export default App;
