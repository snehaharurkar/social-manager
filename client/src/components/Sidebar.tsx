import React, { useState } from 'react';
import {
  Briefcase,
  LayoutDashboard,
  Share2,
  Calendar,
  MessageSquare,
  Sparkles,
  Users,
  Zap,
  PhoneCall,
  TrendingUp,
  Tv2,
  Bell,
  History,
  Settings,
  ChevronLeft,
  ChevronRight,
  X,
  Bot,
  Send,
  Mail,
  Rocket,
  Database
} from 'lucide-react';

interface SidebarProps {
  currentTab: string;
  onSelectTab: (tab: string) => void;
  pendingPostsCount?: number;
  unrepliedCount?: number;
  leadAlertsCount?: number;
  unreadNotificationsCount?: number;
  mobileMenuOpen?: boolean;
  onCloseMobileMenu?: () => void;
  onOpenCopilot?: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  currentTab,
  onSelectTab,
  pendingPostsCount = 0,
  unrepliedCount = 0,
  leadAlertsCount = 0,
  unreadNotificationsCount = 0,
  mobileMenuOpen = false,
  onCloseMobileMenu
}) => {
  const [collapsed, setCollapsed] = useState(false);

  // Full workspace navigation across all existing SocialManager modules
  const workspaceItems = [
    {
      id: 'overview',
      label: 'Overview',
      icon: LayoutDashboard
    },
    {
      id: 'content-publishing',
      label: 'Content & Publishing',
      icon: Share2
    },
    {
      id: 'calendar-queue',
      label: 'Calendar & Queue',
      icon: Calendar,
      badge: pendingPostsCount > 0 ? pendingPostsCount : undefined,
      badgeColor: 'bg-purple-100 text-purple-800'
    },
    {
      id: 'inbox',
      label: 'Unified Inbox',
      icon: MessageSquare,
      badge: unrepliedCount > 0 ? unrepliedCount : undefined,
      badgeColor: 'bg-indigo-100 text-indigo-800'
    },
    {
      id: 'comment-engagement',
      label: 'Comment Agent AI',
      icon: Sparkles,
      badge: 'AI',
      badgeColor: 'bg-indigo-100 text-indigo-800'
    },
    {
      id: 'automations',
      label: 'Social Media Automation',
      icon: Zap
    },
    {
      id: 'analytics',
      label: 'Analytics',
      icon: TrendingUp
    },
    {
      id: 'knowledge',
      label: 'Knowledge Hub',
      icon: Database
    },
    {
      id: 'daily-jobs',
      label: 'Daily Jobs',
      icon: Briefcase
    },
    {
      id: 'telegram',
      label: 'Telegram Bot & Hub',
      icon: Send
    },
    {
      id: 'whatsapp',
      label: 'WhatsApp Automation',
      icon: Bot,
      badge: 'AI',
      badgeColor: 'bg-emerald-100 text-emerald-800'
    },
    {
      id: 'email',
      label: 'Email Automation',
      icon: Mail
    },
    {
      id: 'calling',
      label: 'AI Calling Agent',
      icon: PhoneCall
    },
    {
      id: 'crm',
      label: 'Leads & CRM',
      icon: Users,
      badge: leadAlertsCount > 0 ? leadAlertsCount : undefined,
      badgeColor: 'bg-emerald-100 text-emerald-800'
    },
    {
      id: 'missions',
      label: 'Mission Control',
      icon: Rocket
    }
  ];

  // Management navigation
  const managementItems = [
    {
      id: 'channels',
      label: 'Connected Accounts',
      icon: Tv2
    },
    {
      id: 'notifications',
      label: 'Notifications',
      icon: Bell,
      badge: unreadNotificationsCount > 0 ? unreadNotificationsCount : undefined,
      badgeColor: 'bg-rose-100 text-rose-800'
    },
    {
      id: 'activity',
      label: 'Activity Log',
      icon: History
    },
    {
      id: 'settings',
      label: 'Settings',
      icon: Settings
    }
  ];

  const handleTabClick = (tabId: string) => {
    onSelectTab(tabId);
    if (onCloseMobileMenu) onCloseMobileMenu();
  };

  const renderNavList = (items: typeof workspaceItems, sectionTitle?: string) => (
    <div className="space-y-0.5">
      {sectionTitle && !collapsed && (
        <div className="px-2.5 pb-1.5 pt-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-slate-400">
          {sectionTitle}
        </div>
      )}
      {items.map((item) => {
        const Icon = item.icon;
        const isActive = currentTab === item.id ||
          (item.id === 'content-publishing' && currentTab === 'content-studio') ||
          (item.id === 'calendar-queue' && currentTab === 'scheduler');

        return (
          <button
            key={item.id}
            onClick={() => handleTabClick(item.id)}
            title={collapsed ? item.label : undefined}
            aria-current={isActive ? 'page' : undefined}
            className={`w-full flex items-center ${collapsed ? 'justify-center px-2' : 'justify-between px-2.5'} py-2 rounded-lg text-[12.5px] leading-tight transition-all duration-150 group relative ${
              isActive
                ? 'bg-indigo-50/90 text-indigo-700 font-semibold ring-1 ring-inset ring-indigo-200/70'
                : 'font-medium text-slate-600 hover:bg-slate-100/75 hover:text-slate-900'
            }`}
          >
            <div className="flex items-center gap-2.5 min-w-0">
              {!collapsed && isActive && (
                <span className="absolute left-0 top-1/2 -translate-y-1/2 w-[3px] h-4 rounded-r-full bg-indigo-600" />
              )}
              <Icon
                className={`w-4 h-4 shrink-0 transition-colors ${
                  isActive ? 'text-indigo-600' : 'text-slate-400 group-hover:text-slate-700'
                }`}
              />
              {!collapsed && <span className="truncate">{item.label}</span>}
            </div>

            {!collapsed && item.badge !== undefined && (
              <span
                className={`tabular-nums text-[10px] font-semibold px-1.5 py-0.5 rounded-md shrink-0 leading-none ${
                  item.badgeColor || 'bg-slate-100 text-slate-700'
                }`}
              >
                {item.badge}
              </span>
            )}

            {/* Collapsed Tooltip Pill */}
            {collapsed && (
              <div className="absolute left-full ml-2.5 px-2.5 py-1 bg-slate-900 text-white text-[11px] font-medium rounded-lg shadow-lg opacity-0 pointer-events-none group-hover:opacity-100 transition-opacity z-50 whitespace-nowrap">
                {item.label}
              </div>
            )}
          </button>
        );
      })}
    </div>
  );

  const sidebarContent = (
    <div className={`${collapsed ? 'w-[68px]' : 'w-64'} bg-white border-r border-slate-200/80 flex flex-col h-full select-none shrink-0 transition-all duration-200`}>
      {/* Brand Header */}
      <div className={`h-16 flex items-center ${collapsed ? 'justify-center px-2' : 'justify-between px-4'} border-b border-slate-100 gap-2 shrink-0`}>
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-indigo-600 to-violet-600 flex items-center justify-center text-white shadow-sm shadow-indigo-200/80 shrink-0">
            <Sparkles className="w-4 h-4" />
          </div>
          {!collapsed && (
            <div className="min-w-0">
              <h1 className="font-semibold text-slate-900 text-[14px] tracking-tight leading-tight truncate">SocialManager</h1>
              <p className="text-[10px] font-medium text-slate-500 flex items-center gap-1.5 mt-0.5">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                <span className="truncate">Automation Suite</span>
              </p>
            </div>
          )}
        </div>

        {/* Mobile Close Button */}
        {onCloseMobileMenu && (
          <button
            onClick={onCloseMobileMenu}
            className="md:hidden p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg transition"
            aria-label="Close Navigation"
          >
            <X className="w-4 h-4" />
          </button>
        )}

        {/* Desktop Collapse Toggle */}
        <button
          onClick={() => setCollapsed(!collapsed)}
          className="hidden md:flex p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg transition"
          title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        >
          {collapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronLeft className="w-3.5 h-3.5" />}
        </button>
      </div>

      {/* Nav List */}
      <nav className="flex-1 px-3 py-3.5 space-y-5 overflow-y-auto overscroll-contain sm-subtle-scroll">
        {renderNavList(workspaceItems, 'Workspace')}
        <div className="pt-3 border-t border-slate-100">
          {renderNavList(managementItems, 'Management')}
        </div>
      </nav>

      {/* Platform Status Footer */}
      {!collapsed && (
        <div className="p-3 border-t border-slate-100 shrink-0">
          <div className="px-3 py-2.5 bg-slate-50/80 border border-slate-200/60 rounded-xl">
            <div className="flex items-center justify-between text-[11px] text-slate-700 font-medium">
              <span className="flex items-center gap-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                Multi-Platform Engine
              </span>
              <span className="text-[10px] text-slate-400 font-mono">v1.3</span>
            </div>
            <p className="text-[10px] text-slate-400 mt-0.5 truncate">YouTube · Instagram · Facebook · Telegram · Email</p>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <>
      {/* Desktop Static Sidebar */}
      <aside className="hidden md:flex flex-col h-screen shrink-0">
        {sidebarContent}
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 md:hidden flex">
          <div
            onClick={onCloseMobileMenu}
            className="fixed inset-0 bg-slate-900/40 backdrop-blur-xs transition-opacity"
          />
          <div className="relative flex-1 flex flex-col max-w-xs w-full bg-white z-10 shadow-2xl">
            {sidebarContent}
          </div>
        </div>
      )}
    </>
  );
};
