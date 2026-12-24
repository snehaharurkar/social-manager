import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Tv2,
  MessageSquare,
  TrendingUp,
  ArrowRight,
  ArrowUpRight,
  ArrowDownRight,
  CheckCircle2,
  AlertCircle,
  Calendar,
  ExternalLink,
  Clock,
  RotateCw,
  Send,
  Video,
  Camera,
  ThumbsUp,
  Share2,
  Zap,
  Sparkles,
  Bot,
  Activity,
  Rocket,
  CalendarPlus,
  Database,
  AlertTriangle,
  BarChart3,
  PieChart,
  Layers
} from 'lucide-react';
import type {
  DashboardStats,
  ActivityLog,
  Channel,
  ScheduledPost,
  CommentItem,
  AnalyticsOverview,
  AnalyticsTimeseriesPoint,
  AutomationExecution,
  UnifiedAnalyticsData,
  CommentEngagementAnalytics,
  CommandCentreAnalytics
} from '../types';
import { api } from '../api';
import {
  InteractiveLineChart,
  InteractiveDonutChart,
  InteractiveBarChart
} from './charts/OverviewCharts';

interface OverviewNavigateOptions {
  publishingTab?: 'all' | 'scheduled' | 'published' | 'failed' | 'drafts';
  platform?: string;
}

interface OverviewViewProps {
  stats: DashboardStats;
  logs?: ActivityLog[];
  channels: Channel[];
  onNavigate: (tab: string, options?: OverviewNavigateOptions) => void;
  onOpenNewPost?: () => void;
  onOpenNewRule?: () => void;
  onRefresh?: () => void;
}

type DateRangeOption = '7d' | '30d' | '90d';
type GranularityOption = 'daily' | 'weekly' | 'monthly';
type PlatformOption = 'all' | 'youtube' | 'instagram' | 'facebook' | 'telegram';

export const OverviewView: React.FC<OverviewViewProps> = ({
  stats,
  logs = [],
  channels,
  onNavigate,
  onOpenNewPost,
  onRefresh
}) => {
  const [dateRange, setDateRange] = useState<DateRangeOption>('30d');
  const [granularity, setGranularity] = useState<GranularityOption>('daily');
  const [platformFilter, setPlatformFilter] = useState<PlatformOption>('all');

  const [centreData, setCentreData] = useState<CommandCentreAnalytics | null>(null);
  const [posts, setPosts] = useState<ScheduledPost[]>([]);
  const [recentComments, setRecentComments] = useState<CommentItem[]>([]);
  const [analytics, setAnalytics] = useState<AnalyticsOverview | null>(null);
  const [timeseries, setTimeseries] = useState<AnalyticsTimeseriesPoint[]>([]);
  const [unifiedAnalytics, setUnifiedAnalytics] = useState<UnifiedAnalyticsData | null>(null);
  const [executions, setExecutions] = useState<AutomationExecution[]>([]);
  const [commentAgent, setCommentAgent] = useState<CommentEngagementAnalytics | null>(null);

  const [loading, setLoading] = useState(true);
  const [refreshingCharts, setRefreshingCharts] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryingId, setRetryingId] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const fetchOverviewData = useCallback(
    async (isFilterChange = false) => {
      if (isFilterChange) {
        setRefreshingCharts(true);
      }

      let primaryFailed = false;
      const safeCall = async <T,>(fn: (() => Promise<T>) | undefined, fallback: T): Promise<T> => {
        if (typeof fn !== 'function') return fallback;
        try {
          const res = await fn();
          return res === undefined ? fallback : res;
        } catch {
          return fallback;
        }
      };

      try {
        const [
          cmdData,
          postsData,
          commentsData,
          overviewData,
          tsData,
          unifiedData,
          execsData,
          commentAgentData
        ] = await Promise.all([
          safeCall(
            typeof api.getCommandCentreAnalytics === 'function'
              ? () =>
                  api.getCommandCentreAnalytics({
                    range: dateRange,
                    granularity,
                    platform: platformFilter
                  })
              : undefined,
            null as CommandCentreAnalytics | null
          ),
          (async () => {
            if (typeof api.getPosts !== 'function') return [] as ScheduledPost[];
            try {
              const res = await api.getPosts();
              return res === undefined ? ([] as ScheduledPost[]) : res;
            } catch {
              primaryFailed = true;
              return [] as ScheduledPost[];
            }
          })(),
          safeCall(() => api.getComments('all', platformFilter), [] as CommentItem[]),
          safeCall(() => api.getAnalyticsOverview(dateRange), null as AnalyticsOverview | null),
          safeCall(() => api.getAnalyticsTimeseries(dateRange), [] as AnalyticsTimeseriesPoint[]),
          safeCall(() => api.getUnifiedAnalytics(dateRange), null as UnifiedAnalyticsData | null),
          safeCall(() => api.getAutomationExecutions(), [] as AutomationExecution[]),
          safeCall(() => api.getCommentEngagementAnalytics(), null as CommentEngagementAnalytics | null)
        ]);

        setCentreData(cmdData && (cmdData as any).kpis ? cmdData : null);
        setPosts(Array.isArray(postsData) ? postsData : []);
        setRecentComments(Array.isArray(commentsData) ? commentsData.slice(0, 6) : []);
        setAnalytics(overviewData ?? null);
        setTimeseries(Array.isArray(tsData) ? tsData : []);
        setUnifiedAnalytics(unifiedData ?? null);
        setExecutions(Array.isArray(execsData) ? execsData.slice(0, 6) : []);
        setCommentAgent(commentAgentData ?? null);
        setNowMs(Date.now());
        setLoadError(
          primaryFailed && !cmdData
            ? 'Some workspace metrics could not be loaded. Showing available data.'
            : null
        );
      } finally {
        setLoading(false);
        setRefreshingCharts(false);
      }
    },
    [dateRange, granularity, platformFilter]
  );

  useEffect(() => {
    void fetchOverviewData(false);
  }, [fetchOverviewData]);

  const handleRetryPost = async (postId: number) => {
    setRetryingId(postId);
    setActionError(null);
    try {
      await api.publishPostNow(postId);
      await fetchOverviewData(true);
      if (onRefresh) onRefresh();
    } catch (err: any) {
      setActionError(err?.message || 'Failed to retry post');
    } finally {
      setRetryingId(null);
    }
  };

  // Filtered posts fallback when command-centre endpoint isn't mocked in tests
  const filteredPosts = useMemo(() => {
    return posts.filter(p => {
      if (p.is_draft === 1) return false;
      if (platformFilter !== 'all' && p.platform !== platformFilter) return false;
      return true;
    });
  }, [posts, platformFilter]);

  const scheduledPosts = useMemo(
    () =>
      filteredPosts
        .filter(p => p.status === 'pending')
        .sort((a, b) => new Date(a.scheduled_at).getTime() - new Date(b.scheduled_at).getTime()),
    [filteredPosts]
  );

  // Top KPI computations (prefer backend command-centre response, gracefully fall back to loaded state)
  const ytChannelsCount = centreData?.kpis.connectedAccounts.byPlatform?.youtube ?? channels.filter(c => c.platform === 'youtube').length;
  const igChannelsCount = centreData?.kpis.connectedAccounts.byPlatform?.instagram ?? channels.filter(c => c.platform === 'instagram').length;
  const fbChannelsCount = centreData?.kpis.connectedAccounts.byPlatform?.facebook ?? channels.filter(c => c.platform === 'facebook').length;
  const tgChannelsCount = centreData?.kpis.connectedAccounts.byPlatform?.telegram ?? channels.filter(c => c.platform === 'telegram').length;
  const connectedTotal = centreData?.kpis.connectedAccounts.total ?? channels.length;
  const needsReauthCount = centreData?.kpis.connectedAccounts.needsReauth ?? channels.filter(c => c.status === 'needs_reauth').length;

  const publishedCount =
    centreData?.kpis.postsPublished.value ??
    (filteredPosts.length > 0 ? filteredPosts.filter(p => p.status === 'published').length : analytics?.publishedPosts ?? 0);
  const publishedChangePct = centreData?.kpis.postsPublished.changePct ?? null;

  const scheduledCount =
    centreData?.kpis.postsScheduled.value ??
    (filteredPosts.length > 0 ? scheduledPosts.length : analytics?.pendingPosts ?? stats.pendingScheduled ?? 0);

  const failedCount =
    centreData?.kpis.failedTasks.value ??
    (filteredPosts.length > 0 ? filteredPosts.filter(p => p.status === 'failed').length : analytics?.failedPosts ?? 0);
  const failedChangePct = centreData?.kpis.failedTasks.changePct ?? null;

  const fallbackMessages = (analytics?.igMessages ?? 0) + (analytics?.tgMessages ?? 0) + (analytics?.waMessages ?? 0);
  const fallbackComments = analytics?.totalComments ?? stats.totalComments ?? 0;
  const totalEngagementAvailable = centreData
    ? centreData.kpis.engagement.available
    : fallbackComments + fallbackMessages > 0;
  const totalInteractions = centreData
    ? centreData.kpis.engagement.totalInteractions
    : fallbackComments + fallbackMessages;
  const engagementChangePct = centreData?.kpis.engagement.changePct ?? null;
  const youtubeViewsTotal = centreData?.kpis.engagement.youtubeChannelViews ?? null;

  // Publishing Performance chart series
  const publishingSeriesData = useMemo(() => {
    if (centreData?.publishingPerformance) return centreData.publishingPerformance;
    return timeseries.map(pt => ({
      bucket: pt.date,
      label: pt.label,
      total: pt.posts || 0,
      published: pt.posts || 0,
      failed: 0,
      pending: 0,
      youtube: 0,
      instagram: 0,
      facebook: 0,
      telegram: 0
    }));
  }, [centreData, timeseries]);

  const publishingLineSeries = useMemo(() => {
    if (platformFilter === 'all' && centreData) {
      return [
        { key: 'total', label: 'All Posts', color: '#4f46e5', fillColor: '#6366f1' },
        { key: 'youtube', label: 'YouTube', color: '#e11d48' },
        { key: 'instagram', label: 'Instagram', color: '#c026d3' },
        { key: 'facebook', label: 'Facebook', color: '#1e40af' },
        { key: 'telegram', label: 'Telegram', color: '#0284c7' }
      ];
    }
    return [
      { key: 'published', label: 'Published', color: '#4f46e5', fillColor: '#6366f1' },
      { key: 'failed', label: 'Failed', color: '#e11d48' },
      { key: 'pending', label: 'Scheduled', color: '#8b5cf6' }
    ];
  }, [platformFilter, centreData]);

  // Platform Distribution donut
  const platformDistributionSegments = useMemo(() => {
    const colorMap: Record<string, string> = {
      youtube: '#e11d48',
      instagram: '#c026d3',
      facebook: '#1e40af',
      telegram: '#0284c7'
    };
    if (centreData?.platformDistribution?.length) {
      return centreData.platformDistribution.map(item => ({
        id: item.platform,
        label: item.label,
        value: item.postsCount,
        color: colorMap[item.platform] || '#6366f1'
      }));
    }
    const yt = posts.filter(p => !p.is_draft && p.platform === 'youtube').length;
    const ig = posts.filter(p => !p.is_draft && p.platform === 'instagram').length;
    const fb = posts.filter(p => !p.is_draft && p.platform === 'facebook').length;
    const tg = posts.filter(p => !p.is_draft && p.platform === 'telegram').length;
    return [
      { id: 'youtube', label: 'YouTube', value: yt, color: colorMap.youtube },
      { id: 'instagram', label: 'Instagram', value: ig, color: colorMap.instagram },
      { id: 'facebook', label: 'Facebook', value: fb, color: colorMap.facebook },
      { id: 'telegram', label: 'Telegram', value: tg, color: colorMap.telegram }
    ];
  }, [centreData, posts]);

  // Engagement Overview chart series + honest metric availability
  const engagementSeriesData = useMemo(() => {
    if (centreData?.engagementOverview?.series) return centreData.engagementOverview.series;
    return timeseries.map(pt => ({
      bucket: pt.date,
      label: pt.label,
      comments: pt.comments || 0,
      replies: 0,
      messages: 0,
      views: null,
      likes: null,
      shares: null
    }));
  }, [centreData, timeseries]);

  const engagementAvailability = centreData?.engagementOverview?.availability ?? {
    views: { available: false, total: null, note: 'Data unavailable' },
    likes: { available: false, total: null, note: 'Data unavailable' },
    comments: { available: true, total: fallbackComments, note: 'Synced comments' },
    shares: { available: false, total: null, note: 'Data unavailable' },
    messages: { available: true, total: fallbackMessages, note: 'Direct & bot messages' }
  };

  // Publishing Health donut
  const publishingHealth = centreData?.publishingHealth ?? {
    published: publishedCount,
    failed: failedCount,
    pending: scheduledCount,
    total: publishedCount + failedCount + scheduledCount
  };
  const publishingSuccessRate =
    publishingHealth.published + publishingHealth.failed > 0
      ? Math.round((publishingHealth.published / (publishingHealth.published + publishingHealth.failed)) * 100)
      : null;

  // Weekly Publishing Activity bar chart
  const weeklyActivity = useMemo(() => {
    if (centreData?.weeklyActivity?.length) return centreData.weeklyActivity;
    const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const buckets = days.map((day, idx) => ({ dayIndex: idx + 1, day, published: 0, scheduled: 0, failed: 0, total: 0 }));
    for (const p of filteredPosts) {
      const d = new Date(p.published_at || p.scheduled_at || p.created_at);
      if (Number.isNaN(d.getTime())) continue;
      const idx = (d.getDay() + 6) % 7;
      if (p.status === 'published') buckets[idx].published += 1;
      else if (p.status === 'failed') buckets[idx].failed += 1;
      else if (p.status === 'pending') buckets[idx].scheduled += 1;
      buckets[idx].total += 1;
    }
    return buckets;
  }, [centreData, filteredPosts]);

  // Unified Recent Activity Timeline (with fallback to posts/executions/comments)
  const timelineItems = useMemo(() => {
    if (centreData?.recentTimeline?.length) return centreData.recentTimeline;
    const fromPosts = filteredPosts
      .filter(p => p.status === 'published' || p.status === 'failed' || p.status === 'pending')
      .map(p => ({
        id: `post-${p.id}`,
        kind: (p.status === 'failed' ? 'post_failed' : p.status === 'published' ? 'post_published' : 'post_scheduled') as
          | 'post_published'
          | 'post_failed'
          | 'post_scheduled',
        postId: p.id,
        platform: p.platform,
        accountName: p.channel_name || 'Connected Account',
        title: p.title || p.content || 'Scheduled Post',
        detail: p.status === 'failed' ? p.error_message || 'Publishing failed' : p.content,
        status: p.status,
        publishedUrl: p.published_url || null,
        timestamp: p.published_at || p.scheduled_at || p.created_at
      }));
    const fromExecs = executions.slice(0, 3).map(e => ({
      id: `auto-${e.id}`,
      kind: 'automation' as const,
      platform: e.platform,
      accountName: e.rule_name || 'Automation Rule',
      title: e.rule_name || 'Automation Execution',
      detail: e.status === 'failed' ? e.error_details || 'Execution failed' : e.action_taken || 'Executed',
      status: e.status,
      timestamp: e.created_at
    }));
    const fromLogs =
      fromExecs.length === 0
        ? logs.slice(0, 3).map(l => ({
            id: `log-${l.id}`,
            kind: 'automation' as const,
            platform: l.platform,
            accountName: l.event_type,
            title: l.event_type,
            detail: l.details,
            status: l.status,
            timestamp: l.created_at
          }))
        : [];
    return [...fromPosts, ...fromExecs, ...fromLogs]
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, 10);
  }, [centreData, filteredPosts, executions, logs]);

  // Platform comparison fallback
  const platformComparisonRows = useMemo(() => {
    if (centreData?.platformComparison?.length) return centreData.platformComparison;
    const base = ['youtube', 'instagram', 'facebook', 'telegram'] as const;
    return base.map(pk => {
      const label = pk === 'youtube' ? 'YouTube' : pk === 'instagram' ? 'Instagram' : pk === 'facebook' ? 'Facebook' : 'Telegram';
      const chs = channels.filter(c => c.platform === pk);
      const platPosts = posts.filter(p => !p.is_draft && p.platform === pk);
      const unifiedRow = unifiedAnalytics?.comparisonTable?.find(r => r.platform.toLowerCase() === pk);
      return {
        platform: pk,
        label,
        connectedAccounts: chs.length,
        accountNames: chs.map(c => c.custom_label || c.display_name),
        publishedPosts: unifiedRow?.publishedCount ?? platPosts.filter(p => p.status === 'published').length,
        failedPosts: unifiedRow?.failedCount ?? platPosts.filter(p => p.status === 'failed').length,
        pendingPosts: platPosts.filter(p => p.status === 'pending').length,
        engagementMetricLabel: unifiedRow?.interactionMetricName || 'Engagement',
        engagementValue: unifiedRow ? unifiedRow.interactionValue : null,
        commentsCount: 0,
        messagesCount: 0,
        leadsCount: unifiedRow?.leadsGenerated ?? 0,
        recentPost: null,
        availabilityNote: unifiedRow ? null : 'Data unavailable'
      };
    });
  }, [centreData, channels, posts, unifiedAnalytics]);

  // AI Command Centre fallbacks
  const aiAgents = centreData?.aiCommandCentre.activeAgents ?? [
    {
      id: 'comment_agent',
      name: 'Comment Engagement AI',
      status: commentAgent ? 'active' : 'unconfigured',
      activeCount: commentAgent ? 1 : 0,
      metricLabel: `${commentAgent?.publishedReplies ?? 0} replies · ${commentAgent?.pendingApprovals ?? 0} pending`,
      route: 'comment-engagement'
    },
    {
      id: 'telegram_ai',
      name: 'Telegram AI Bot',
      status: tgChannelsCount > 0 ? 'active' : 'unconfigured',
      activeCount: tgChannelsCount,
      metricLabel: `${analytics?.tgMessages ?? 0} bot messages`,
      route: 'telegram'
    },
    {
      id: 'whatsapp_ai',
      name: 'WhatsApp AI Desk',
      status: 'unconfigured',
      activeCount: 0,
      metricLabel: `${analytics?.waMessages ?? 0} messages (30d)`,
      route: 'whatsapp'
    },
    {
      id: 'missions_ai',
      name: 'Mission Control',
      status: 'idle',
      activeCount: 0,
      metricLabel: 'Autonomous workflows',
      route: 'missions'
    }
  ];

  const automationStats = centreData?.aiCommandCentre.automationStats ?? {
    total: analytics?.totalExecs ?? executions.length,
    success: analytics?.successExecs ?? executions.filter(e => e.status === 'success').length,
    failed: analytics?.failedExecs ?? executions.filter(e => e.status === 'failed').length,
    successRate: analytics?.totalExecs ? analytics.autoSuccessRate : null
  };

  const recentExecutions = centreData?.aiCommandCentre.recentExecutions ?? executions;
  const recentReplies = centreData?.aiCommandCentre.recentCommentReplies ?? recentComments.filter(c => c.replied === 1);
  const knowledgeSummary = centreData?.aiCommandCentre.knowledgeSummary ?? {
    total: 0,
    ready: 0,
    processing: 0,
    failed: 0,
    recentSources: []
  };
  const latestErrors = centreData?.aiCommandCentre.latestErrors ?? [];

  const formatTimestamp = (iso?: string | null) => {
    if (!iso) return '';
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '';
      return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  };

  const formatRelativeTime = (iso?: string | null) => {
    if (!iso) return '';
    try {
      const diffSec = Math.floor((nowMs - new Date(iso).getTime()) / 1000);
      if (Number.isNaN(diffSec)) return '';
      if (diffSec < 0) return formatTimestamp(iso);
      if (diffSec < 60) return 'Just now';
      if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
      if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
      return `${Math.floor(diffSec / 86400)}d ago`;
    } catch {
      return '';
    }
  };

  const getPlatformChip = (platform?: string) => {
    const key = String(platform || '').toLowerCase();
    switch (key) {
      case 'youtube':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-50 text-rose-700 ring-1 ring-inset ring-rose-200/70 text-[10px] font-semibold">
            <Video className="w-3 h-3" /> YouTube
          </span>
        );
      case 'instagram':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-fuchsia-50 text-fuchsia-700 ring-1 ring-inset ring-fuchsia-200/70 text-[10px] font-semibold">
            <Camera className="w-3 h-3" /> Instagram
          </span>
        );
      case 'facebook':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-50 text-blue-800 ring-1 ring-inset ring-blue-200/70 text-[10px] font-semibold">
            <ThumbsUp className="w-3 h-3" /> Facebook
          </span>
        );
      case 'telegram':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-sky-50 text-sky-700 ring-1 ring-inset ring-sky-200/70 text-[10px] font-semibold">
            <Send className="w-3 h-3" /> Telegram
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 ring-1 ring-inset ring-slate-200/70 text-[10px] font-semibold capitalize">
            {platform || 'Social'}
          </span>
        );
    }
  };

  const getPlatformIconCircle = (platform?: string) => {
    const key = String(platform || '').toLowerCase();
    switch (key) {
      case 'youtube':
        return (
          <div className="w-8 h-8 rounded-lg bg-rose-50 text-rose-600 ring-1 ring-inset ring-rose-200/70 flex items-center justify-center shrink-0">
            <Video className="w-4 h-4" />
          </div>
        );
      case 'instagram':
        return (
          <div className="w-8 h-8 rounded-lg bg-fuchsia-50 text-fuchsia-600 ring-1 ring-inset ring-fuchsia-200/70 flex items-center justify-center shrink-0">
            <Camera className="w-4 h-4" />
          </div>
        );
      case 'facebook':
        return (
          <div className="w-8 h-8 rounded-lg bg-blue-50 text-blue-700 ring-1 ring-inset ring-blue-200/70 flex items-center justify-center shrink-0">
            <ThumbsUp className="w-4 h-4" />
          </div>
        );
      case 'telegram':
        return (
          <div className="w-8 h-8 rounded-lg bg-sky-50 text-sky-600 ring-1 ring-inset ring-sky-200/70 flex items-center justify-center shrink-0">
            <Send className="w-4 h-4" />
          </div>
        );
      default:
        return (
          <div className="w-8 h-8 rounded-lg bg-indigo-50 text-indigo-600 ring-1 ring-inset ring-indigo-200/70 flex items-center justify-center shrink-0">
            <Sparkles className="w-4 h-4" />
          </div>
        );
    }
  };

  const renderTrendBadge = (pct: number | null, invertGood = false) => {
    if (pct === null) return null;
    const isPositive = pct > 0;
    const isGood = invertGood ? !isPositive : isPositive;
    if (pct === 0) {
      return (
        <span className="text-[11px] font-medium text-slate-500 bg-slate-100 px-2 py-0.5 rounded-full">
          0% vs prior
        </span>
      );
    }
    return (
      <span
        className={`inline-flex items-center gap-0.5 text-[11px] font-semibold px-2 py-0.5 rounded-full tabular-nums ${
          isGood ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'
        }`}
      >
        {isPositive ? <ArrowUpRight className="w-3 h-3" /> : <ArrowDownRight className="w-3 h-3" />}
        {isPositive ? `+${pct}%` : `${pct}%`}
      </span>
    );
  };

  return (
    <div className="p-4 sm:p-6 lg:p-8 space-y-6 max-w-[1440px] mx-auto">
      {/* Alerts */}
      {actionError && (
        <div className="px-4 py-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800 flex items-center justify-between gap-3">
          <span className="flex items-center gap-2 font-medium">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            {actionError}
          </span>
          <button onClick={() => setActionError(null)} className="font-semibold text-rose-700 hover:underline">
            Dismiss
          </button>
        </div>
      )}

      {loadError && (
        <div className="px-4 py-2.5 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-800 flex items-center justify-between gap-3">
          <span className="flex items-center gap-2 font-medium">
            <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
            {loadError}
          </span>
          <button onClick={() => void fetchOverviewData(true)} className="font-semibold underline">
            Reload
          </button>
        </div>
      )}

      {/* Command Bar: Global Date Range & Platform Filter */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 bg-white rounded-2xl border border-slate-200/85 px-4 py-3 shadow-2xs">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-indigo-600 to-violet-600 text-white flex items-center justify-center shadow-xs shrink-0">
            <Sparkles className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <h1 className="text-sm font-semibold text-slate-900 tracking-tight truncate">
              AI Social Media Command Centre
            </h1>
            <p className="text-[11px] text-slate-500 truncate">
              Live publishing telemetry, platform distribution, and autonomous agent operations
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Date Range Filter */}
          <div className="inline-flex items-center bg-slate-100/90 p-0.5 rounded-xl text-[11px] font-medium" role="group" aria-label="Date range filter">
            {(['7d', '30d', '90d'] as const).map(r => (
              <button
                key={r}
                type="button"
                onClick={() => setDateRange(r)}
                className={`px-2.5 py-1 rounded-lg transition ${
                  dateRange === r
                    ? 'bg-white text-slate-900 font-semibold shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {r.toUpperCase()}
              </button>
            ))}
          </div>

          {/* Platform Filter */}
          <div className="inline-flex items-center bg-slate-100/90 p-0.5 rounded-xl text-[11px] font-medium" role="group" aria-label="Platform filter">
            {(
              [
                { id: 'all', label: 'All Platforms' },
                { id: 'youtube', label: 'YouTube' },
                { id: 'instagram', label: 'Instagram' },
                { id: 'facebook', label: 'Facebook' },
                { id: 'telegram', label: 'Telegram' }
              ] as const
            ).map(p => (
              <button
                key={p.id}
                type="button"
                onClick={() => setPlatformFilter(p.id)}
                className={`px-2.5 py-1 rounded-lg transition ${
                  platformFilter === p.id
                    ? 'bg-white text-indigo-700 font-semibold shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>

          {refreshingCharts && (
            <span className="text-[11px] text-indigo-600 font-medium flex items-center gap-1 px-2">
              <RotateCw className="w-3 h-3 animate-spin" /> Updating
            </span>
          )}
        </div>
      </div>

      {/* Top KPI Cards (5 compact cards) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-4">
        {/* 1. Connected Accounts */}
        <button
          type="button"
          onClick={() => onNavigate('channels')}
          className="text-left bg-white rounded-2xl border border-slate-200/85 p-4 shadow-2xs hover:border-indigo-300 hover:shadow-xs transition-all group"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-500">Connected Accounts</span>
            <div className="w-8 h-8 rounded-xl bg-indigo-50 text-indigo-600 ring-1 ring-inset ring-indigo-100 flex items-center justify-center group-hover:bg-indigo-600 group-hover:text-white transition-colors">
              <Tv2 className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2.5 flex items-baseline justify-between gap-2">
            <p className="text-2xl font-semibold tracking-tight text-slate-900 tabular-nums">{connectedTotal}</p>
            {needsReauthCount > 0 ? (
              <span className="text-[11px] font-medium text-amber-700 bg-amber-50 px-2 py-0.5 rounded-full">
                {needsReauthCount} reauth
              </span>
            ) : connectedTotal > 0 ? (
              <span className="text-[11px] font-medium text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full">
                Active
              </span>
            ) : null}
          </div>
          <p className="text-[11px] text-slate-500 mt-1.5 truncate">
            {ytChannelsCount} YT · {igChannelsCount} IG · {fbChannelsCount} FB · {tgChannelsCount} TG
          </p>
        </button>

        {/* 2. Total Posts Published */}
        <button
          type="button"
          onClick={() => onNavigate('content-publishing', { publishingTab: 'published', platform: platformFilter })}
          className="text-left bg-white rounded-2xl border border-slate-200/85 p-4 shadow-2xs hover:border-indigo-300 hover:shadow-xs transition-all group"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-500">Total Posts Published</span>
            <div className="w-8 h-8 rounded-xl bg-emerald-50 text-emerald-600 ring-1 ring-inset ring-emerald-100 flex items-center justify-center group-hover:bg-emerald-600 group-hover:text-white transition-colors">
              <CheckCircle2 className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2.5 flex items-baseline justify-between gap-2">
            <p className="text-2xl font-semibold tracking-tight text-slate-900 tabular-nums">{publishedCount}</p>
            {renderTrendBadge(publishedChangePct)}
          </div>
          <p className="text-[11px] text-slate-500 mt-1.5 truncate">
            {publishingSuccessRate !== null ? `${publishingSuccessRate}% delivery rate` : `Last ${dateRange}`}
          </p>
        </button>

        {/* 3. Scheduled Posts */}
        <button
          type="button"
          onClick={() => onNavigate('calendar-queue')}
          className="text-left bg-white rounded-2xl border border-slate-200/85 p-4 shadow-2xs hover:border-violet-300 hover:shadow-xs transition-all group"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-500">Scheduled Posts</span>
            <div className="w-8 h-8 rounded-xl bg-violet-50 text-violet-600 ring-1 ring-inset ring-violet-100 flex items-center justify-center group-hover:bg-violet-600 group-hover:text-white transition-colors">
              <Calendar className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2.5 flex items-baseline justify-between gap-2">
            <p className="text-2xl font-semibold tracking-tight text-slate-900 tabular-nums">{scheduledCount}</p>
            {scheduledCount > 0 && (
              <span className="text-[11px] font-medium text-violet-700 bg-violet-50 px-2 py-0.5 rounded-full">
                Queued
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-500 mt-1.5 truncate">
            {scheduledPosts[0]
              ? `Next: ${formatTimestamp(scheduledPosts[0].scheduled_at)}`
              : 'Calendar & Queue'}
          </p>
        </button>

        {/* 4. Failed Publishing Tasks */}
        <button
          type="button"
          onClick={() => onNavigate('content-publishing', { publishingTab: 'failed', platform: platformFilter })}
          className={`text-left bg-white rounded-2xl border p-4 shadow-2xs hover:shadow-xs transition-all group ${
            failedCount > 0 ? 'border-rose-200 hover:border-rose-300' : 'border-slate-200/85 hover:border-slate-300'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-500">Failed Publishing Tasks</span>
            <div
              className={`w-8 h-8 rounded-xl ring-1 ring-inset flex items-center justify-center transition-colors ${
                failedCount > 0
                  ? 'bg-rose-50 text-rose-600 ring-rose-100 group-hover:bg-rose-600 group-hover:text-white'
                  : 'bg-slate-50 text-slate-500 ring-slate-200/70'
              }`}
            >
              <AlertCircle className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2.5 flex items-baseline justify-between gap-2">
            <p className={`text-2xl font-semibold tracking-tight tabular-nums ${failedCount > 0 ? 'text-rose-600' : 'text-slate-900'}`}>
              {failedCount}
            </p>
            {renderTrendBadge(failedChangePct, true)}
          </div>
          <p className="text-[11px] text-slate-500 mt-1.5 truncate">
            {failedCount > 0 ? 'Click to review & retry' : 'No publishing failures'}
          </p>
        </button>

        {/* 5. Total Engagement (Real Interactions / Channel Views) */}
        <button
          type="button"
          onClick={() => onNavigate('analytics')}
          className="text-left bg-gradient-to-br from-white via-white to-indigo-50/50 rounded-2xl border border-slate-200/85 p-4 shadow-2xs hover:border-indigo-300 hover:shadow-xs transition-all group sm:col-span-2 lg:col-span-1"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-500">Total Engagement</span>
            <div className="w-8 h-8 rounded-xl bg-sky-50 text-sky-600 ring-1 ring-inset ring-sky-100 flex items-center justify-center group-hover:bg-indigo-600 group-hover:text-white transition-colors">
              <TrendingUp className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2.5 flex items-baseline justify-between gap-2">
            <p className="text-2xl font-semibold tracking-tight text-slate-900 tabular-nums">
              {totalEngagementAvailable ? totalInteractions.toLocaleString() : 'Data unavailable'}
            </p>
            {renderTrendBadge(engagementChangePct)}
          </div>
          <p className="text-[11px] text-slate-500 mt-1.5 truncate">
            {youtubeViewsTotal !== null
              ? `${youtubeViewsTotal.toLocaleString()} YT views · ${totalInteractions} interactions`
              : totalEngagementAvailable
                ? 'Synced comments & messages'
                : 'Connect accounts to sync'}
          </p>
        </button>
      </div>

      {/* Interactive Analytics Section - Row 1: Publishing Performance (Line) + Platform Distribution (Donut) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* A. Publishing Performance */}
        <section className="lg:col-span-8 bg-white rounded-2xl border border-slate-200/85 p-5 shadow-2xs">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
            <div className="flex items-center gap-2.5">
              <div className="w-7 h-7 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0">
                <TrendingUp className="w-3.5 h-3.5" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-slate-900 tracking-tight">Publishing Performance</h2>
                <p className="text-[11px] text-slate-500">Posts published over time across connected platforms</p>
              </div>
            </div>

            <div className="inline-flex items-center bg-slate-100 p-0.5 rounded-xl text-[11px] font-medium self-start sm:self-auto" role="group" aria-label="Publishing granularity">
              {(['daily', 'weekly', 'monthly'] as const).map(g => (
                <button
                  key={g}
                  type="button"
                  onClick={() => setGranularity(g)}
                  className={`px-2.5 py-1 rounded-lg capitalize transition ${
                    granularity === g ? 'bg-white text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {g}
                </button>
              ))}
            </div>
          </div>

          {loading ? (
            <div className="h-56 rounded-xl bg-slate-50 animate-pulse" />
          ) : (
            <InteractiveLineChart
              data={publishingSeriesData}
              series={publishingLineSeries}
              emptyTitle="No publishing history in this timeframe"
              emptySubtitle="Schedule or publish content to view time-series trends."
            />
          )}
        </section>

        {/* B. Platform Distribution */}
        <section className="lg:col-span-4 bg-white rounded-2xl border border-slate-200/85 p-5 shadow-2xs flex flex-col justify-between">
          <div className="flex items-center justify-between gap-2 mb-4">
            <div className="flex items-center gap-2.5">
              <div className="w-7 h-7 rounded-lg bg-violet-50 text-violet-600 flex items-center justify-center shrink-0">
                <PieChart className="w-3.5 h-3.5" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-slate-900 tracking-tight">Platform Distribution</h2>
                <p className="text-[11px] text-slate-500">Click a slice to filter publishing</p>
              </div>
            </div>
          </div>

          {loading ? (
            <div className="h-44 rounded-xl bg-slate-50 animate-pulse" />
          ) : (
            <InteractiveDonutChart
              segments={platformDistributionSegments}
              centerValue={platformDistributionSegments.reduce((s, x) => s + x.value, 0)}
              centerLabel="Total Posts"
              onSegmentClick={platformId =>
                onNavigate('content-publishing', { publishingTab: 'all', platform: platformId })
              }
              emptyText="No posts created across platforms in this range."
            />
          )}
        </section>
      </div>

      {/* Interactive Analytics Section - Row 2: Engagement Overview + Publishing Health + Weekly Activity */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* C. Engagement Overview */}
        <section className="lg:col-span-5 bg-white rounded-2xl border border-slate-200/85 p-5 shadow-2xs flex flex-col justify-between gap-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="w-7 h-7 rounded-lg bg-sky-50 text-sky-600 flex items-center justify-center shrink-0">
                <MessageSquare className="w-3.5 h-3.5" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-slate-900 tracking-tight">Engagement Overview</h2>
                <p className="text-[11px] text-slate-500">Available platform engagement signals ({dateRange})</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('analytics')}
              className="text-xs font-medium text-indigo-600 hover:text-indigo-800 flex items-center gap-1 shrink-0"
            >
              Details <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Honest Platform Metric Availability Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <div className="p-2.5 rounded-xl bg-slate-50/80 border border-slate-200/60" title={engagementAvailability.views.note}>
              <p className="text-[10px] font-medium text-slate-500">Views</p>
              <p className="text-xs font-semibold text-slate-900 mt-0.5 tabular-nums">
                {engagementAvailability.views.available && engagementAvailability.views.total !== null
                  ? engagementAvailability.views.total.toLocaleString()
                  : 'Data unavailable'}
              </p>
            </div>
            <div className="p-2.5 rounded-xl bg-slate-50/80 border border-slate-200/60" title={engagementAvailability.likes.note}>
              <p className="text-[10px] font-medium text-slate-500">Likes</p>
              <p className="text-xs font-medium text-slate-400 mt-0.5">
                {engagementAvailability.likes.available && engagementAvailability.likes.total !== null
                  ? engagementAvailability.likes.total.toLocaleString()
                  : 'Data unavailable'}
              </p>
            </div>
            <div className="p-2.5 rounded-xl bg-indigo-50/50 border border-indigo-100" title={engagementAvailability.comments.note}>
              <p className="text-[10px] font-medium text-indigo-700">Comments</p>
              <p className="text-xs font-semibold text-slate-900 mt-0.5 tabular-nums">
                {(engagementAvailability.comments.total ?? 0).toLocaleString()}
              </p>
            </div>
            <div className="p-2.5 rounded-xl bg-slate-50/80 border border-slate-200/60" title={engagementAvailability.shares.note}>
              <p className="text-[10px] font-medium text-slate-500">Shares</p>
              <p className="text-xs font-medium text-slate-400 mt-0.5">
                {engagementAvailability.shares.available && engagementAvailability.shares.total !== null
                  ? engagementAvailability.shares.total.toLocaleString()
                  : 'Data unavailable'}
              </p>
            </div>
          </div>

          {loading ? (
            <div className="h-48 rounded-xl bg-slate-50 animate-pulse" />
          ) : (
            <InteractiveLineChart
              data={engagementSeriesData}
              height={190}
              series={[
                { key: 'comments', label: 'Comments', color: '#4f46e5', fillColor: '#6366f1' },
                { key: 'replies', label: 'AI/Manual Replies', color: '#10b981' },
                { key: 'messages', label: 'Messages / DMs', color: '#0284c7' }
              ]}
              emptyTitle="No engagement events recorded yet"
              emptySubtitle="Synced comments and messages appear here."
            />
          )}
        </section>

        {/* D. Publishing Health */}
        <section className="lg:col-span-3 bg-white rounded-2xl border border-slate-200/85 p-5 shadow-2xs flex flex-col justify-between">
          <div className="mb-3">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-emerald-50 text-emerald-600 flex items-center justify-center shrink-0">
                <CheckCircle2 className="w-3.5 h-3.5" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-slate-900 tracking-tight">Publishing Health</h2>
                <p className="text-[11px] text-slate-500">Click slice to open filtered list</p>
              </div>
            </div>
          </div>

          {loading ? (
            <div className="h-44 rounded-xl bg-slate-50 animate-pulse" />
          ) : (
            <InteractiveDonutChart
              segments={[
                { id: 'published', label: 'Successful', value: publishingHealth.published, color: '#10b981' },
                { id: 'pending', label: 'Pending', value: publishingHealth.pending, color: '#8b5cf6' },
                { id: 'failed', label: 'Failed', value: publishingHealth.failed, color: '#e11d48' }
              ]}
              centerValue={publishingSuccessRate !== null ? `${publishingSuccessRate}%` : '—'}
              centerLabel="Success Rate"
              onSegmentClick={statusId => {
                const tabMap: Record<string, 'published' | 'failed' | 'scheduled'> = {
                  published: 'published',
                  failed: 'failed',
                  pending: 'scheduled'
                };
                onNavigate('content-publishing', {
                  publishingTab: tabMap[statusId] || 'all',
                  platform: platformFilter
                });
              }}
              emptyText="No publishing tasks recorded yet."
            />
          )}
        </section>

        {/* E. Weekly Publishing Activity */}
        <section className="lg:col-span-4 bg-white rounded-2xl border border-slate-200/85 p-5 shadow-2xs flex flex-col justify-between">
          <div className="flex items-center justify-between gap-2 mb-3">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0">
                <BarChart3 className="w-3.5 h-3.5" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-slate-900 tracking-tight">Weekly Publishing Activity</h2>
                <p className="text-[11px] text-slate-500">Distribution by day of week</p>
              </div>
            </div>
          </div>

          {loading ? (
            <div className="h-40 rounded-xl bg-slate-50 animate-pulse" />
          ) : (
            <InteractiveBarChart data={weeklyActivity} />
          )}
        </section>
      </div>

      {/* AI Command Centre Section */}
      <section className="rounded-2xl border border-indigo-200/75 bg-gradient-to-br from-white via-indigo-50/25 to-violet-50/35 p-5 shadow-xs space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-indigo-600 to-violet-600 text-white flex items-center justify-center shadow-xs shrink-0">
              <Bot className="w-4 h-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-slate-900 tracking-tight">AI Command Centre</h2>
                <span className="text-[10px] font-semibold uppercase tracking-wider px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-700">
                  Live Agents
                </span>
              </div>
              <p className="text-xs text-slate-500">
                Active autonomous agents, automation runs, comment replies, Knowledge Hub, and diagnostics
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onNavigate('automations')}
              className="px-3 py-1.5 rounded-xl bg-white border border-slate-200 hover:border-indigo-300 text-xs font-medium text-slate-700 transition"
            >
              Automation Studio
            </button>
            <button
              type="button"
              onClick={() => onNavigate('missions')}
              className="px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium transition shadow-2xs"
            >
              Mission Control
            </button>
          </div>
        </div>

        {/* Active AI Agents Row */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {aiAgents.map(agent => {
            const isActive = agent.status === 'active';
            const isPaused = agent.status === 'paused';
            return (
              <button
                key={agent.id}
                type="button"
                onClick={() => onNavigate(agent.route)}
                className="text-left bg-white/95 rounded-xl border border-slate-200/80 p-3.5 hover:border-indigo-300 hover:shadow-2xs transition flex flex-col justify-between gap-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-900 truncate">{agent.name}</span>
                  <span
                    className={`inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full capitalize shrink-0 ${
                      isActive
                        ? 'bg-emerald-50 text-emerald-700'
                        : isPaused
                          ? 'bg-amber-50 text-amber-700'
                          : 'bg-slate-100 text-slate-500'
                    }`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        isActive ? 'bg-emerald-500' : isPaused ? 'bg-amber-500' : 'bg-slate-400'
                      }`}
                    />
                    {agent.status}
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 truncate">{agent.metricLabel}</p>
              </button>
            );
          })}
        </div>

        {/* 3-Column AI Operational Details */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          {/* Automation Executions */}
          <div className="bg-white/95 rounded-xl border border-slate-200/80 p-4 flex flex-col justify-between gap-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Zap className="w-4 h-4 text-violet-600" />
                <h3 className="text-xs font-semibold text-slate-900">Automation Executions</h3>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('automations')}
                className="text-[11px] font-medium text-indigo-600 hover:underline"
              >
                View all
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="p-2 rounded-lg bg-slate-50 border border-slate-100">
                <p className="text-[10px] text-slate-500">Total</p>
                <p className="text-sm font-semibold text-slate-900 tabular-nums">{automationStats.total}</p>
              </div>
              <div className="p-2 rounded-lg bg-emerald-50/70 border border-emerald-100">
                <p className="text-[10px] text-emerald-700">Success</p>
                <p className="text-sm font-semibold text-emerald-800 tabular-nums">{automationStats.success}</p>
              </div>
              <div className="p-2 rounded-lg bg-rose-50/70 border border-rose-100">
                <p className="text-[10px] text-rose-700">Failed</p>
                <p className="text-sm font-semibold text-rose-800 tabular-nums">{automationStats.failed}</p>
              </div>
            </div>

            <div className="divide-y divide-slate-100 flex-1">
              {recentExecutions.length === 0 ? (
                <p className="text-[11px] text-slate-400 py-3 text-center">No automation runs recorded yet.</p>
              ) : (
                recentExecutions.slice(0, 3).map(exec => (
                  <div key={exec.id} className="py-2 flex items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                          exec.status === 'success' ? 'bg-emerald-500' : exec.status === 'failed' ? 'bg-rose-500' : 'bg-slate-400'
                        }`}
                      />
                      <span className="truncate font-medium text-slate-800">{exec.rule_name || exec.action_taken || 'Rule run'}</span>
                    </div>
                    <span className="text-[10px] text-slate-400 shrink-0 tabular-nums">{formatRelativeTime(exec.created_at)}</span>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Knowledge Hub & Comment Replies */}
          <div className="bg-white/95 rounded-xl border border-slate-200/80 p-4 flex flex-col justify-between gap-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Database className="w-4 h-4 text-indigo-600" />
                <h3 className="text-xs font-semibold text-slate-900">Knowledge Hub &amp; Comment Replies</h3>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('knowledge')}
                className="text-[11px] font-medium text-indigo-600 hover:underline"
              >
                Knowledge Hub
              </button>
            </div>

            <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-50 border border-slate-100 text-[11px]">
              <span className="font-medium text-slate-700">Indexed Sources: <strong className="text-slate-900">{knowledgeSummary.ready}</strong> / {knowledgeSummary.total}</span>
              <span className="text-slate-500 tabular-nums">
                {knowledgeSummary.processing > 0 ? `${knowledgeSummary.processing} processing` : `${recentReplies.length} recent replies`}
              </span>
            </div>

            <div className="divide-y divide-slate-100 flex-1">
              {knowledgeSummary.recentSources.length > 0 ? (
                knowledgeSummary.recentSources.slice(0, 2).map(src => (
                  <div key={src.id} className="py-2 flex items-center justify-between gap-2 text-xs">
                    <span className="truncate font-medium text-slate-800">{src.source_name}</span>
                    <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 capitalize shrink-0">
                      {src.ingestion_status}
                    </span>
                  </div>
                ))
              ) : null}
              {recentReplies.slice(0, 2).map(rep => (
                <div key={rep.id} className="py-2 flex items-center justify-between gap-2 text-xs">
                  <span className="truncate text-slate-600">
                    <strong className="text-slate-800">{rep.author_name}:</strong> {rep.reply_text || rep.text}
                  </span>
                  <button
                    type="button"
                    onClick={() => onNavigate('comment-engagement')}
                    className="text-[10px] font-semibold text-indigo-600 hover:underline shrink-0"
                  >
                    Replies
                  </button>
                </div>
              ))}
              {knowledgeSummary.recentSources.length === 0 && recentReplies.length === 0 && (
                <p className="text-[11px] text-slate-400 py-3 text-center">
                  Upload documents in Knowledge Hub or sync comments to ground AI replies.
                </p>
              )}
            </div>
          </div>

          {/* Latest Agent Errors Requiring Attention */}
          <div className="bg-white/95 rounded-xl border border-slate-200/80 p-4 flex flex-col justify-between gap-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <AlertTriangle className={`w-4 h-4 ${latestErrors.length > 0 ? 'text-rose-600' : 'text-slate-400'}`} />
                <h3 className="text-xs font-semibold text-slate-900">Agent Alerts &amp; Errors</h3>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('activity')}
                className="text-[11px] font-medium text-indigo-600 hover:underline"
              >
                Activity Log
              </button>
            </div>

            {latestErrors.length === 0 ? (
              <div className="flex-1 rounded-lg bg-emerald-50/60 border border-emerald-100 p-4 flex flex-col items-center justify-center text-center">
                <CheckCircle2 className="w-5 h-5 text-emerald-600 mb-1" />
                <p className="text-xs font-semibold text-emerald-900">All AI agents healthy</p>
                <p className="text-[11px] text-emerald-700/80 mt-0.5">No recent automation or agent failures.</p>
              </div>
            ) : (
              <div className="divide-y divide-slate-100 flex-1">
                {latestErrors.slice(0, 3).map(err => (
                  <div key={err.id} className="py-2 flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-rose-800 truncate">{err.title}</p>
                      <p className="text-[10px] text-rose-600 line-clamp-1">{err.message}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => onNavigate(err.route)}
                      className="text-[10px] font-semibold text-indigo-600 hover:underline shrink-0"
                    >
                      Inspect
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Platform Performance Comparison Section */}
      <section className="bg-white rounded-2xl border border-slate-200/85 shadow-2xs overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-7 h-7 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0">
              <Layers className="w-3.5 h-3.5" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-900 tracking-tight">Platform Performance Comparison</h2>
              <p className="text-[11px] text-slate-500">Connected accounts, delivery volume, and available engagement per platform</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('channels')}
            className="text-xs font-medium text-indigo-600 hover:text-indigo-800 flex items-center gap-1 shrink-0"
          >
            Manage Accounts <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-slate-100">
          {platformComparisonRows.map(row => (
            <div key={row.platform} className="p-5 flex flex-col justify-between gap-3 hover:bg-slate-50/40 transition-colors">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  {getPlatformIconCircle(row.platform)}
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-slate-900">{row.label}</p>
                    <p className="text-[11px] text-slate-500 truncate">
                      {row.connectedAccounts > 0
                        ? row.accountNames.join(', ') || `${row.connectedAccounts} connected`
                        : 'No account connected'}
                    </p>
                  </div>
                </div>
                <span
                  className={`text-[10px] font-semibold px-2 py-0.5 rounded-full shrink-0 ${
                    row.connectedAccounts > 0 ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-500'
                  }`}
                >
                  {row.connectedAccounts} acct{row.connectedAccounts === 1 ? '' : 's'}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
                  <p className="text-[10px] text-slate-500">Published ({dateRange})</p>
                  <p className="text-base font-semibold text-slate-900 tabular-nums mt-0.5">{row.publishedPosts}</p>
                </div>
                <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
                  <p className="text-[10px] text-slate-500 truncate">{row.engagementMetricLabel}</p>
                  <p className="text-base font-semibold text-slate-900 tabular-nums mt-0.5">
                    {row.engagementValue !== null ? row.engagementValue.toLocaleString() : 'Data unavailable'}
                  </p>
                </div>
              </div>

              <div className="pt-2 border-t border-slate-100 flex items-center justify-between gap-2 text-[11px]">
                {row.recentPost ? (
                  <span className="text-slate-600 truncate">
                    Latest: <strong className="text-slate-800">{row.recentPost.title || row.recentPost.content}</strong>
                  </span>
                ) : (
                  <span className="text-slate-400 truncate">
                    {row.availabilityNote || 'No recent published posts'}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => onNavigate('content-publishing', { publishingTab: 'all', platform: row.platform })}
                  className="font-semibold text-indigo-600 hover:underline shrink-0"
                >
                  View
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Bottom Split: Unified Recent Activity Timeline + Upcoming Schedule */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Recent Activity Timeline */}
        <section className="lg:col-span-7 bg-white rounded-2xl border border-slate-200/85 shadow-2xs overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="w-7 h-7 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0">
                <Activity className="w-3.5 h-3.5" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-slate-900 tracking-tight">Recent Activity Timeline</h2>
                <p className="text-[11px] text-slate-500">Publishing, scheduled items, automation runs, and AI comment replies</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('activity')}
              className="text-xs font-medium text-indigo-600 hover:text-indigo-800 flex items-center gap-1 shrink-0"
            >
              Full Log <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="divide-y divide-slate-100">
            {loading ? (
              <div className="p-5 space-y-3">
                {[1, 2, 3].map(n => (
                  <div key={n} className="h-10 rounded-lg bg-slate-50 animate-pulse" />
                ))}
              </div>
            ) : timelineItems.length === 0 ? (
              <div className="p-6 text-center">
                <p className="text-xs font-medium text-slate-600">No recent workspace activity recorded yet.</p>
                {onOpenNewPost && (
                  <button
                    type="button"
                    onClick={onOpenNewPost}
                    className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700 transition"
                  >
                    <CalendarPlus className="w-3.5 h-3.5" />
                    Create Your First Post
                  </button>
                )}
              </div>
            ) : (
              timelineItems.map(item => {
                const isFailed = item.kind === 'post_failed' || item.status === 'failed';
                const isPublished = item.kind === 'post_published' || item.status === 'published' || item.status === 'success';
                return (
                  <div
                    key={item.id}
                    className="px-5 py-3 flex items-center justify-between gap-3 hover:bg-slate-50/70 transition-colors"
                  >
                    <div className="flex items-start gap-3 min-w-0 flex-1">
                      {getPlatformIconCircle(item.platform)}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xs font-semibold text-slate-900 truncate max-w-[160px]">
                            {item.accountName}
                          </span>
                          {getPlatformChip(item.platform)}
                          <span
                            className={`text-[10px] font-semibold px-2 py-0.5 rounded-full capitalize ${
                              isFailed
                                ? 'bg-rose-50 text-rose-700'
                                : isPublished
                                  ? 'bg-emerald-50 text-emerald-700'
                                  : 'bg-violet-50 text-violet-700'
                            }`}
                          >
                            {item.kind === 'ai_reply'
                              ? 'AI Reply'
                              : item.kind === 'automation'
                                ? `Auto · ${item.status}`
                                : item.status}
                          </span>
                        </div>
                        <p className="text-xs font-medium text-slate-800 truncate mt-1">{item.title}</p>
                        {item.detail && (
                          <p className={`text-[11px] line-clamp-1 ${isFailed ? 'text-rose-600' : 'text-slate-500'}`}>
                            {item.detail}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="shrink-0 flex items-center gap-2">
                      <span className="hidden sm:inline text-[10px] text-slate-400 tabular-nums whitespace-nowrap">
                        {formatRelativeTime(item.timestamp)}
                      </span>
                      {item.kind === 'post_published' && item.publishedUrl && (
                        <a
                          href={item.publishedUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="p-1.5 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 rounded-lg transition"
                          title="Open published post"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                        </a>
                      )}
                      {item.kind === 'post_failed' && item.postId && (
                        <button
                          type="button"
                          onClick={() => void handleRetryPost(item.postId!)}
                          disabled={retryingId === item.postId}
                          className="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 ring-1 ring-inset ring-rose-200/80 text-[11px] font-semibold flex items-center gap-1 disabled:opacity-50 transition"
                        >
                          <RotateCw className={`w-3 h-3 ${retryingId === item.postId ? 'animate-spin' : ''}`} />
                          Retry
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* Upcoming Schedule Preview */}
        <section className="lg:col-span-5 bg-white rounded-2xl border border-slate-200/85 shadow-2xs overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="w-7 h-7 rounded-lg bg-violet-50 text-violet-600 flex items-center justify-center shrink-0">
                <Clock className="w-3.5 h-3.5" />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-slate-900 tracking-tight">Upcoming Schedule</h2>
                <p className="text-[11px] text-slate-500">Next queued posts across platforms</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('calendar-queue')}
              className="text-xs font-medium text-indigo-600 hover:text-indigo-800 flex items-center gap-1 shrink-0"
            >
              Calendar <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="divide-y divide-slate-100">
            {loading ? (
              <div className="p-5 space-y-3">
                {[1, 2, 3].map(n => (
                  <div key={n} className="h-12 rounded-lg bg-slate-50 animate-pulse" />
                ))}
              </div>
            ) : scheduledPosts.length === 0 ? (
              <div className="p-5">
                <div className="rounded-xl border border-dashed border-slate-200 bg-gradient-to-b from-slate-50/80 to-white p-5 text-center">
                  <div className="w-9 h-9 rounded-xl bg-violet-50 text-violet-600 ring-1 ring-inset ring-violet-100 flex items-center justify-center mx-auto mb-2.5">
                    <Calendar className="w-4 h-4" />
                  </div>
                  <p className="text-xs font-semibold text-slate-800">No upcoming scheduled posts</p>
                  <p className="text-[11px] text-slate-500 mt-1 max-w-xs mx-auto">
                    Schedule posts across YouTube, Instagram, or Telegram to fill your calendar.
                  </p>
                  {onOpenNewPost && (
                    <button
                      type="button"
                      onClick={onOpenNewPost}
                      className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700 transition shadow-2xs"
                    >
                      <CalendarPlus className="w-3.5 h-3.5" />
                      Schedule Post
                    </button>
                  )}
                </div>
              </div>
            ) : (
              scheduledPosts.slice(0, 6).map(post => {
                const d = new Date(post.scheduled_at);
                const monthStr = Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { month: 'short' });
                const dayStr = Number.isNaN(d.getTime()) ? '' : String(d.getDate());
                const timeStr = Number.isNaN(d.getTime())
                  ? ''
                  : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                return (
                  <div
                    key={post.id}
                    className="px-5 py-3 flex items-center justify-between gap-3 hover:bg-slate-50/70 transition-colors"
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <div className="w-10 h-10 rounded-xl bg-violet-50/80 border border-violet-100 flex flex-col items-center justify-center shrink-0 leading-none">
                        <span className="text-[9px] font-semibold uppercase text-violet-600">{monthStr}</span>
                        <span className="text-sm font-bold text-slate-900 tabular-nums mt-0.5">{dayStr}</span>
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          {getPlatformChip(post.platform)}
                          <span className="text-[11px] text-slate-500 truncate">
                            {post.channel_name || 'Connected Account'}
                          </span>
                        </div>
                        <p className="text-xs font-semibold text-slate-800 truncate mt-1">
                          {post.title || post.content}
                        </p>
                      </div>
                    </div>

                    <span className="text-[11px] font-medium text-slate-600 tabular-nums shrink-0">{timeStr}</span>
                  </div>
                );
              })
            )}
          </div>
        </section>
      </div>
    </div>
  );
};
