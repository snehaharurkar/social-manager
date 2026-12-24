import React, { useState, useEffect, useRef } from 'react';
import { 
  RefreshCw, 
  CalendarPlus, 
  Menu, 
  Bot, 
  Bell, 
  CheckCircle2, 
  AlertCircle,
  AlertTriangle,
  Info,
  Trash2,
  Check,
  ExternalLink,
  X,
  Radio,
  User,
  KeyRound,
  Monitor,
  Users,
  LogOut,
  ChevronDown,
  Building2,
  CheckCircle,
  Sparkles
} from 'lucide-react';
import { api } from '../api';
import type { AppNotification } from '../types';
import type { BackendHealthState } from '../api';

interface HeaderProps {
  title: string;
  subtitle: string;
  backendHealth?: BackendHealthState | 'checking';
  onOpenNewRule?: () => void;
  onOpenNewPost?: () => void;
  onOpenAddLead?: () => void;
  onOpenCopilot?: () => void;
  onOpenAskClaude?: () => void;
  onRefresh?: () => void;
  onToggleMobileMenu?: () => void;
  onNavigate?: (tab: string) => void;
  currentUser?: any;
  workspaces?: any[];
  onOpenAccount?: (section?: 'profile' | 'password' | 'sessions' | 'workspace') => void;
  onSwitchWorkspace?: (workspaceId: string) => void;
  onLogout?: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  title,
  subtitle,
  backendHealth,
  onOpenNewRule,
  onOpenNewPost,
  onOpenAddLead,
  onOpenCopilot,
  onOpenAskClaude,
  onRefresh,
  onToggleMobileMenu,
  onNavigate,
  currentUser,
  workspaces = [],
  onOpenAccount,
  onSwitchWorkspace,
  onLogout
}) => {
  const [syncing, setSyncing] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [activeCategory, setActiveCategory] = useState<'all' | 'unread' | 'publishing' | 'calling' | 'system'>('all');
  const [loadingNotifications, setLoadingNotifications] = useState(false);

  const dropdownRef = useRef<HTMLDivElement>(null);
  const userMenuRef = useRef<HTMLDivElement>(null);

  const fetchNotifications = async () => {
    try {
      const res = await api.getNotifications({ limit: 40 });
      setNotifications(res.notifications || []);
      setUnreadCount(res.unreadCount || 0);
    } catch {
      // Keep silent for background polling
    }
  };

  useEffect(() => {
    fetchNotifications();
    // Skip background polling while the browser tab is hidden.
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void fetchNotifications();
    }, 20000);
    return () => clearInterval(interval);
  }, []);

  // Close dropdown on outside click
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setNotificationsOpen(false);
      }
      if (userMenuRef.current && !userMenuRef.current.contains(e.target as Node)) {
        setUserMenuOpen(false);
      }
    };
    if (notificationsOpen || userMenuOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [notificationsOpen, userMenuOpen]);

  const handleSync = async () => {
    setSyncing(true);
    try {
      await api.triggerSync();
      if (onRefresh) onRefresh();
      fetchNotifications();
    } finally {
      setTimeout(() => setSyncing(false), 800);
    }
  };

  const handleMarkAllRead = async () => {
    try {
      await api.markAllNotificationsRead();
      setNotifications(prev => prev.map(n => ({ ...n, is_read: 1 })));
      setUnreadCount(0);
    } catch (e) {
      console.error('Failed to mark all as read', e);
    }
  };

  const handleMarkOneRead = async (id: number, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    try {
      await api.markNotificationRead(id, 1);
      setNotifications(prev => prev.map(n => n.id === id ? { ...n, is_read: 1 } : n));
      setUnreadCount(prev => Math.max(0, prev - 1));
    } catch (err) {
      console.error(err);
    }
  };

  const handleDeleteOne = async (id: number, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await api.deleteNotification(id);
      setNotifications(prev => prev.filter(n => n.id !== id));
      setUnreadCount(prev => {
        const item = notifications.find(n => n.id === id);
        return item && !item.is_read ? Math.max(0, prev - 1) : prev;
      });
    } catch (err) {
      console.error(err);
    }
  };

  const handleClearAll = async () => {
    try {
      await api.clearNotifications(false);
      setNotifications([]);
      setUnreadCount(0);
    } catch (err) {
      console.error(err);
    }
  };

  const handleNotificationClick = async (notif: AppNotification) => {
    if (!notif.is_read) {
      handleMarkOneRead(notif.id);
    }
    if (notif.link_tab && onNavigate) {
      onNavigate(notif.link_tab);
      setNotificationsOpen(false);
    }
  };

  const filteredNotifications = notifications.filter(n => {
    if (activeCategory === 'unread') return n.is_read === 0;
    if (activeCategory === 'publishing') return n.category === 'publishing' || n.category === 'scheduler';
    if (activeCategory === 'calling') return n.category === 'calling' || n.category === 'lead';
    if (activeCategory === 'system') return n.category === 'system' || n.category === 'account' || n.category === 'sync' || n.category === 'automation';
    return true;
  });

  const getLevelBadge = (level: string) => {
    switch (level) {
      case 'success':
        return <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />;
      case 'error':
        return <AlertCircle className="w-4 h-4 text-rose-500 shrink-0" />;
      case 'warning':
        return <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />;
      default:
        return <Info className="w-4 h-4 text-indigo-500 shrink-0" />;
    }
  };

  const formatRelativeTime = (iso: string) => {
    try {
      const diffSec = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
      if (diffSec < 60) return 'Just now';
      if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
      if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
      return `${Math.floor(diffSec / 86400)}d ago`;
    } catch {
      return '';
    }
  };

  const renderConnectionPill = () => {
    if (!backendHealth) return null;

    const config =
      backendHealth === 'connected'
        ? {
            role: 'status' as const,
            label: 'Connected',
            title: 'Backend Connected',
            pillClass: 'bg-emerald-50/90 text-emerald-700 border-emerald-200/80',
            dotClass: 'bg-emerald-500'
          }
        : backendHealth === 'degraded'
          ? {
              role: 'status' as const,
              label: 'Degraded',
              title: 'Backend is connected, but its health check is degraded.',
              pillClass: 'bg-amber-50 text-amber-800 border-amber-200',
              dotClass: 'bg-amber-500'
            }
          : backendHealth === 'disconnected'
            ? {
                role: 'alert' as const,
                label: 'Offline',
                title: 'Backend server is not connected.',
                pillClass: 'bg-rose-50 text-rose-700 border-rose-200',
                dotClass: 'bg-rose-500'
              }
            : {
                role: 'status' as const,
                label: 'Checking',
                title: 'Checking backend connection…',
                pillClass: 'bg-slate-100 text-slate-600 border-slate-200',
                dotClass: 'bg-slate-400 animate-pulse'
              };

    return (
      <span
        role={config.role}
        aria-live="polite"
        title={config.title}
        className={`hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium border shrink-0 transition-colors ${config.pillClass}`}
      >
        <span className={`w-1.5 h-1.5 rounded-full ${config.dotClass}`} />
        <span>{config.label}</span>
      </span>
    );
  };

  return (
    <header className="h-16 bg-white/95 backdrop-blur-sm border-b border-slate-200/80 px-4 md:px-8 flex items-center justify-between gap-3 shrink-0 relative z-30">
      <div className="flex items-center gap-3 min-w-0">
        {onToggleMobileMenu && (
          <button
            onClick={onToggleMobileMenu}
            className="md:hidden p-2 text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-lg transition"
            aria-label="Open Navigation Menu"
          >
            <Menu className="w-5 h-5" />
          </button>
        )}
        <div className="min-w-0">
          <div className="flex items-center gap-2.5">
            <h2 className="text-base md:text-[17px] font-semibold text-slate-900 tracking-tight truncate">{title}</h2>
            {renderConnectionPill()}
          </div>
          <p className="text-xs text-slate-500 truncate hidden sm:block mt-0.5">{subtitle}</p>
        </div>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {/* Sync Now */}
        <button
          onClick={handleSync}
          disabled={syncing}
          className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200/90 hover:border-slate-300 hover:bg-slate-50 rounded-xl transition shadow-2xs disabled:opacity-50"
          title="Sync all connected accounts and comments"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin text-indigo-600' : 'text-slate-400'}`} />
          <span className="hidden md:inline">{syncing ? 'Syncing...' : 'Sync'}</span>
        </button>

        {/* In-App Notification Bell */}
        <div className="relative" ref={dropdownRef}>
          <button
            onClick={() => {
              setNotificationsOpen(prev => !prev);
              if (!notificationsOpen) fetchNotifications();
            }}
            className={`relative p-2 rounded-xl border transition ${
              notificationsOpen 
                ? 'bg-indigo-50 border-indigo-200 text-indigo-600' 
                : 'bg-white border-slate-200 hover:bg-slate-50 text-slate-600 hover:text-slate-900'
            }`}
            title="In-App Notification Center"
          >
            <Bell className="w-4 h-4" />
            {unreadCount > 0 && (
              <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] bg-rose-600 text-white text-[10px] font-bold rounded-full flex items-center justify-center px-1 shadow-xs border-2 border-white animate-pulse">
                {unreadCount > 99 ? '99+' : unreadCount}
              </span>
            )}
          </button>

          {/* Notifications Dropdown Panel */}
          {notificationsOpen && (
            <div className="absolute right-0 mt-2 w-80 sm:w-96 bg-white border border-slate-200 rounded-2xl shadow-xl z-50 flex flex-col overflow-hidden animate-in fade-in zoom-in-95 duration-100">
              {/* Dropdown Header */}
              <div className="p-3.5 border-b border-slate-100 flex items-center justify-between bg-slate-50/70">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-bold text-slate-800">Notifications</span>
                  {unreadCount > 0 && (
                    <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-700">
                      {unreadCount} unread
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  {unreadCount > 0 && (
                    <button
                      onClick={handleMarkAllRead}
                      className="text-[11px] font-medium text-indigo-600 hover:text-indigo-800 hover:underline"
                    >
                      Mark all read
                    </button>
                  )}
                  {notifications.length > 0 && (
                    <button
                      onClick={handleClearAll}
                      className="text-[11px] text-slate-400 hover:text-rose-600 transition"
                      title="Clear all notifications"
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>

              {/* Filter Tabs */}
              <div className="flex items-center gap-1 px-3 py-2 border-b border-slate-100 bg-white text-[11px] font-medium overflow-x-auto">
                {(['all', 'unread', 'publishing', 'calling', 'system'] as const).map(cat => (
                  <button
                    key={cat}
                    onClick={() => setActiveCategory(cat)}
                    className={`px-2 py-1 rounded-lg capitalize whitespace-nowrap transition ${
                      activeCategory === cat
                        ? 'bg-slate-900 text-white font-semibold'
                        : 'text-slate-500 hover:text-slate-800 hover:bg-slate-100'
                    }`}
                  >
                    {cat}
                  </button>
                ))}
              </div>

              {/* Notification List */}
              <div className="max-h-80 overflow-y-auto divide-y divide-slate-100">
                {filteredNotifications.length === 0 ? (
                  <div className="p-8 text-center text-slate-400">
                    <Bell className="w-8 h-8 text-slate-300 mx-auto mb-2" />
                    <p className="text-xs font-medium text-slate-500">No notifications in this view</p>
                    <p className="text-[10px] text-slate-400 mt-0.5">Events like post publishing and comment automation will appear here</p>
                  </div>
                ) : (
                  filteredNotifications.map(notif => (
                    <div
                      key={notif.id}
                      onClick={() => handleNotificationClick(notif)}
                      className={`p-3.5 flex items-start gap-3 transition cursor-pointer hover:bg-slate-50/80 ${
                        !notif.is_read ? 'bg-indigo-50/30' : 'bg-white'
                      }`}
                    >
                      <div className="pt-0.5">
                        {getLevelBadge(notif.level)}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between gap-2 mb-0.5">
                          <span className="text-xs font-semibold text-slate-800 truncate">{notif.title}</span>
                          <span className="text-[10px] text-slate-400 shrink-0">{formatRelativeTime(notif.created_at)}</span>
                        </div>
                        <p className="text-[11px] text-slate-600 leading-snug line-clamp-2">{notif.message}</p>
                        <div className="flex items-center gap-2 mt-1.5">
                          <span className="text-[9px] font-semibold uppercase px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                            {notif.category}
                          </span>
                          {notif.link_tab && (
                            <span className="text-[10px] text-indigo-600 flex items-center gap-0.5 hover:underline font-medium">
                              Open {notif.link_tab} <ExternalLink className="w-2.5 h-2.5" />
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="flex flex-col items-center gap-1 opacity-60 hover:opacity-100">
                        {!notif.is_read && (
                          <button
                            onClick={(e) => handleMarkOneRead(notif.id, e)}
                            className="p-1 text-indigo-600 hover:bg-indigo-100 rounded"
                            title="Mark as read"
                          >
                            <Check className="w-3 h-3" />
                          </button>
                        )}
                        <button
                          onClick={(e) => handleDeleteOne(notif.id, e)}
                          className="p-1 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded"
                          title="Delete notification"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>

              {/* Dropdown Footer */}
              <div className="p-2 border-t border-slate-100 bg-slate-50/50 text-center">
                <p className="text-[10px] text-slate-400">Notifications are stored in your secure local database</p>
              </div>
            </div>
          )}
        </div>

        {/* Ask Claude chat panel */}
        {onOpenAskClaude && (
          <button
            onClick={onOpenAskClaude}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-orange-700 bg-orange-50/80 hover:bg-orange-100/80 border border-orange-200/70 rounded-xl transition shadow-xs"
            title="Chat with Claude about your channels, comments, knowledge base, Daily Jobs and missions"
          >
            <Sparkles className="w-3.5 h-3.5 text-orange-600" />
            <span className="hidden sm:inline">Ask Claude</span>
          </button>
        )}

        {/* AI Copilot Button */}
        {onOpenCopilot && (
          <button
            onClick={onOpenCopilot}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-indigo-700 bg-indigo-50/80 hover:bg-indigo-100/80 border border-indigo-200/70 rounded-xl transition shadow-xs"
            title="Ask AI Copilot for recommendations, post status, or draft replies"
          >
            <Bot className="w-3.5 h-3.5 text-indigo-600" />
            <span className="hidden sm:inline">Ask Copilot</span>
          </button>
        )}

        {/* Schedule Post Shortcut */}
        {onOpenNewPost && (
          <button
            onClick={onOpenNewPost}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl transition shadow-xs shadow-indigo-200"
          >
            <CalendarPlus className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Schedule Post</span>
            <span className="sm:hidden">Post</span>
          </button>
        )}

        {/* Authenticated User & Workspace Menu */}
        {currentUser && (
          <div className="relative" ref={userMenuRef}>
            <button
              type="button"
              onClick={() => setUserMenuOpen((prev) => !prev)}
              aria-label="Account and Workspace Menu"
              className="flex items-center gap-2 pl-1.5 pr-2.5 py-1 rounded-xl border border-slate-200/90 bg-white hover:bg-slate-50 transition"
            >
              <span className="w-7 h-7 rounded-lg bg-indigo-600 text-white text-xs font-bold flex items-center justify-center shrink-0">
                {String(currentUser.displayName || currentUser.email || currentUser.username || 'U').trim().charAt(0).toUpperCase()}
              </span>
              <div className="hidden lg:block text-left leading-tight max-w-[130px]">
                <p className="text-xs font-semibold text-slate-800 truncate">{currentUser.displayName || currentUser.username}</p>
                <p className="text-[10px] text-slate-500 truncate capitalize">{currentUser.workspaceName || currentUser.role}</p>
              </div>
              <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
            </button>

            {userMenuOpen && (
              <div className="absolute right-0 mt-2 w-64 bg-white border border-slate-200 rounded-2xl shadow-xl z-50 overflow-hidden py-1.5">
                <div className="px-3.5 py-2.5 border-b border-slate-100">
                  <p className="text-xs font-bold text-slate-900 truncate">{currentUser.displayName || currentUser.username}</p>
                  <p className="text-[11px] text-slate-500 truncate">{currentUser.email || `@${currentUser.username}`}</p>
                  <span className="mt-1.5 inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200 capitalize">
                    {currentUser.role}
                  </span>
                </div>

                {workspaces.length > 1 && onSwitchWorkspace && (
                  <div className="py-1.5 border-b border-slate-100">
                    <p className="px-3.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">Switch Workspace</p>
                    {workspaces.map((ws) => (
                      <button
                        key={ws.id}
                        type="button"
                        onClick={() => {
                          setUserMenuOpen(false);
                          if (ws.id !== currentUser.workspaceId) onSwitchWorkspace(ws.id);
                        }}
                        className="w-full px-3.5 py-1.5 text-left text-xs flex items-center justify-between hover:bg-slate-50 text-slate-700"
                      >
                        <span className="flex items-center gap-2 truncate">
                          <Building2 className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          <span className="truncate">{ws.name}</span>
                        </span>
                        {ws.id === currentUser.workspaceId && <CheckCircle className="w-3.5 h-3.5 text-indigo-600 shrink-0" />}
                      </button>
                    ))}
                  </div>
                )}

                <div className="py-1">
                  {onOpenAccount && (
                    <>
                      <button
                        type="button"
                        onClick={() => { setUserMenuOpen(false); onOpenAccount('profile'); }}
                        className="w-full px-3.5 py-2 text-left text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-2.5"
                      >
                        <User className="w-3.5 h-3.5 text-slate-400" />
                        <span>Account Settings</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => { setUserMenuOpen(false); onOpenAccount('password'); }}
                        className="w-full px-3.5 py-2 text-left text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-2.5"
                      >
                        <KeyRound className="w-3.5 h-3.5 text-slate-400" />
                        <span>Change Password</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => { setUserMenuOpen(false); onOpenAccount('sessions'); }}
                        className="w-full px-3.5 py-2 text-left text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-2.5"
                      >
                        <Monitor className="w-3.5 h-3.5 text-slate-400" />
                        <span>Active Sessions</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => { setUserMenuOpen(false); onOpenAccount('workspace'); }}
                        className="w-full px-3.5 py-2 text-left text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-2.5"
                      >
                        <Users className="w-3.5 h-3.5 text-slate-400" />
                        <span>Workspace & Team</span>
                      </button>
                    </>
                  )}
                </div>

                {onLogout && (
                  <div className="pt-1 border-t border-slate-100">
                    <button
                      type="button"
                      onClick={() => { setUserMenuOpen(false); onLogout(); }}
                      className="w-full px-3.5 py-2 text-left text-xs font-semibold text-rose-600 hover:bg-rose-50 flex items-center gap-2.5"
                    >
                      <LogOut className="w-3.5 h-3.5" />
                      <span>Sign Out</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </header>
  );
};
