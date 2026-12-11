import React, { useState, useEffect } from 'react';
import {
  Tv2,
  MessageSquare,
  TrendingUp,
  ArrowRight,
  CheckCircle2,
  AlertCircle,
  Calendar,
  ExternalLink,
  Clock,
  RotateCw,
  Send,
  Video,
  Camera,
  Share2,
  Zap
} from 'lucide-react';
import type { DashboardStats, ActivityLog, Channel, ScheduledPost, CommentItem, AnalyticsOverview } from '../types';
import { api } from '../api';

interface OverviewViewProps {
  stats: DashboardStats;
  logs?: ActivityLog[];
  channels: Channel[];
  onNavigate: (tab: string) => void;
  onOpenNewPost?: () => void;
  onOpenNewRule?: () => void;
  onRefresh?: () => void;
}

export const OverviewView: React.FC<OverviewViewProps> = ({
  stats,
  channels,
  onNavigate,
  onOpenNewPost,
  onRefresh
}) => {
  const [posts, setPosts] = useState<ScheduledPost[]>([]);
  const [recentComments, setRecentComments] = useState<CommentItem[]>([]);
  const [analytics, setAnalytics] = useState<AnalyticsOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [retryingId, setRetryingId] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const fetchOverviewData = async () => {
    try {
      const [postsData, commentsData, overviewData] = await Promise.all([
        api.getPosts().catch(() => []),
        api.getComments('all').catch(() => []),
        api.getAnalyticsOverview('30d').catch(() => null)
      ]);
      setPosts(Array.isArray(postsData) ? postsData : []);
      setRecentComments(Array.isArray(commentsData) ? commentsData.slice(0, 6) : []);
      setAnalytics(overviewData);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchOverviewData();
  }, []);

  const handleRetryPost = async (postId: number) => {
    setRetryingId(postId);
    setActionError(null);
    try {
      await api.publishPostNow(postId);
      await fetchOverviewData();
      if (onRefresh) onRefresh();
    } catch (err: any) {
      setActionError(err.message || 'Failed to retry post');
    } finally {
      setRetryingId(null);
    }
  };

  const ytCount = channels.filter(c => c.platform === 'youtube').length;
  const igCount = channels.filter(c => c.platform === 'instagram').length;
  const tgCount = channels.filter(c => c.platform === 'telegram').length;

  const publishedCount = posts.length > 0
    ? posts.filter(p => p.status === 'published').length
    : (analytics?.publishedPosts ?? 0);

  const scheduledPosts = posts
    .filter(p => p.status === 'pending' && !p.is_draft)
    .sort((a, b) => new Date(a.scheduled_at).getTime() - new Date(b.scheduled_at).getTime());

  const scheduledCount = posts.length > 0
    ? scheduledPosts.length
    : (analytics?.pendingPosts ?? stats.pendingScheduled ?? 0);

  const failedCount = posts.length > 0
    ? posts.filter(p => p.status === 'failed').length
    : (analytics?.failedPosts ?? 0);

  const recentActivity = posts
    .filter(p => p.status === 'published' || p.status === 'failed')
    .sort((a, b) => new Date(b.scheduled_at).getTime() - new Date(a.scheduled_at).getTime())
    .slice(0, 5);

  const totalComments = analytics?.totalComments ?? (stats.totalComments || 0);
  const repliedComments = analytics?.repliedComments ?? 0;
  const responseRate = analytics?.responseRate ?? 0;
  const socialMessagesCount = (analytics?.igMessages ?? 0) + (analytics?.tgMessages ?? 0) + (analytics?.waMessages ?? 0);

  const getPlatformBadge = (platform?: string) => {
    switch (platform) {
      case 'youtube':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-red-50 text-red-700 text-[10px] font-semibold">
            <Video className="w-3 h-3" /> YouTube
          </span>
        );
      case 'instagram':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-pink-50 text-pink-700 text-[10px] font-semibold">
            <Camera className="w-3 h-3" /> Instagram
          </span>
        );
      case 'telegram':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-sky-50 text-sky-700 text-[10px] font-semibold">
            <Send className="w-3 h-3" /> Telegram
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 text-[10px] font-semibold uppercase">
            {platform || 'Social'}
          </span>
        );
    }
  };

  return (
    <div className="p-6 md:p-8 space-y-6 max-w-7xl mx-auto">
      {actionError && (
        <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800 flex items-center justify-between gap-3">
          <span className="flex items-center gap-2 font-medium">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            {actionError}
          </span>
          <button
            onClick={() => setActionError(null)}
            className="text-rose-600 hover:text-rose-800 font-semibold"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Core Social Media KPI Row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <button
          onClick={() => onNavigate('channels')}
          className="text-left bg-white rounded-2xl border border-slate-200/90 p-5 shadow-xs hover:border-indigo-300 transition group"
        >
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-semibold text-slate-500">Connected Social Accounts</span>
            <div className="w-8 h-8 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center">
              <Tv2 className="w-4 h-4" />
            </div>
          </div>
          <p className="text-2xl font-bold text-slate-900">{channels.length}</p>
          <p className="text-[11px] text-slate-500 mt-1.5">
            {ytCount} YouTube · {igCount} Instagram · {tgCount} Telegram
          </p>
        </button>

        <button
          onClick={() => onNavigate('content-publishing')}
          className="text-left bg-white rounded-2xl border border-slate-200/90 p-5 shadow-xs hover:border-emerald-300 transition group"
        >
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-semibold text-slate-500">Posts Published</span>
            <div className="w-8 h-8 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center">
              <CheckCircle2 className="w-4 h-4" />
            </div>
          </div>
          <p className="text-2xl font-bold text-slate-900">{publishedCount}</p>
          <p className="text-[11px] text-slate-500 mt-1.5">Delivered across connected accounts</p>
        </button>

        <button
          onClick={() => onNavigate('calendar-queue')}
          className="text-left bg-white rounded-2xl border border-slate-200/90 p-5 shadow-xs hover:border-purple-300 transition group"
        >
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-semibold text-slate-500">Posts Scheduled</span>
            <div className="w-8 h-8 rounded-xl bg-purple-50 text-purple-600 flex items-center justify-center">
              <Calendar className="w-4 h-4" />
            </div>
          </div>
          <p className="text-2xl font-bold text-slate-900">{scheduledCount}</p>
          <p className="text-[11px] text-slate-500 mt-1.5">Queued in Calendar & Queue</p>
        </button>

        <button
          onClick={() => onNavigate('calendar-queue')}
          className="text-left bg-white rounded-2xl border border-slate-200/90 p-5 shadow-xs hover:border-rose-300 transition group"
        >
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-semibold text-slate-500">Failed Publishing Tasks</span>
            <div className={`w-8 h-8 rounded-xl flex items-center justify-center ${failedCount > 0 ? 'bg-rose-50 text-rose-600' : 'bg-slate-100 text-slate-500'}`}>
              <AlertCircle className="w-4 h-4" />
            </div>
          </div>
          <p className={`text-2xl font-bold ${failedCount > 0 ? 'text-rose-600' : 'text-slate-900'}`}>
            {failedCount}
          </p>
          <p className="text-[11px] text-slate-500 mt-1.5">
            {failedCount > 0 ? 'Click to review and retry' : 'No publishing failures'}
          </p>
        </button>
      </div>

      {/* Main Content Grid: Publishing Activity + Upcoming Queue */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Recent Publishing Activity */}
        <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs overflow-hidden flex flex-col">
          <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Share2 className="w-4 h-4 text-indigo-600" />
              <h2 className="text-sm font-bold text-slate-900">Recent Publishing Activity</h2>
            </div>
            <button
              onClick={() => onNavigate('content-publishing')}
              className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 flex items-center gap-1"
            >
              Manage <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="divide-y divide-slate-100 flex-1">
            {loading ? (
              <div className="p-6 text-xs text-slate-400 text-center">Loading publishing activity...</div>
            ) : recentActivity.length === 0 ? (
              <div className="p-8 text-center">
                <p className="text-xs font-medium text-slate-600">No published or failed posts recorded yet.</p>
                {onOpenNewPost && (
                  <button
                    onClick={onOpenNewPost}
                    className="mt-3 px-3 py-1.5 rounded-lg bg-indigo-50 text-indigo-700 text-xs font-semibold hover:bg-indigo-100 transition"
                  >
                    Create Your First Post
                  </button>
                )}
              </div>
            ) : (
              recentActivity.map(post => (
                <div key={post.id} className="px-5 py-3.5 flex items-start justify-between gap-3 hover:bg-slate-50/60 transition">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      {getPlatformBadge(post.platform)}
                      <span className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded-full ${
                        post.status === 'published'
                          ? 'bg-emerald-50 text-emerald-700'
                          : 'bg-rose-50 text-rose-700'
                      }`}>
                        {post.status}
                      </span>
                      <span className="text-[11px] text-slate-400">
                        {post.channel_name || 'Connected Account'}
                      </span>
                    </div>
                    <p className="text-xs font-semibold text-slate-800 truncate">
                      {post.title || post.content}
                    </p>
                    {post.status === 'failed' && post.error_message && (
                      <p className="text-[11px] text-rose-600 line-clamp-1">{post.error_message}</p>
                    )}
                  </div>

                  <div className="shrink-0 flex items-center gap-2">
                    {post.status === 'published' && post.published_url && (
                      <a
                        href={post.published_url}
                        target="_blank"
                        rel="noreferrer"
                        className="p-1.5 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 rounded-lg transition"
                        title="Open published post"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                      </a>
                    )}
                    {post.status === 'failed' && (
                      <button
                        onClick={() => handleRetryPost(post.id)}
                        disabled={retryingId === post.id}
                        className="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 text-[11px] font-semibold flex items-center gap-1 disabled:opacity-50"
                      >
                        <RotateCw className={`w-3 h-3 ${retryingId === post.id ? 'animate-spin' : ''}`} />
                        Retry
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Upcoming Scheduled Posts */}
        <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs overflow-hidden flex flex-col">
          <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Clock className="w-4 h-4 text-purple-600" />
              <h2 className="text-sm font-bold text-slate-900">Upcoming Scheduled Posts</h2>
            </div>
            <button
              onClick={() => onNavigate('calendar-queue')}
              className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 flex items-center gap-1"
            >
              View Queue <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="divide-y divide-slate-100 flex-1">
            {loading ? (
              <div className="p-6 text-xs text-slate-400 text-center">Loading scheduled queue...</div>
            ) : scheduledPosts.length === 0 ? (
              <div className="p-8 text-center">
                <p className="text-xs font-medium text-slate-600">No upcoming posts scheduled.</p>
                {onOpenNewPost && (
                  <button
                    onClick={onOpenNewPost}
                    className="mt-3 px-3 py-1.5 rounded-lg bg-slate-100 text-slate-700 text-xs font-semibold hover:bg-slate-200 transition"
                  >
                    Schedule a Post
                  </button>
                )}
              </div>
            ) : (
              scheduledPosts.slice(0, 5).map(post => (
                <div key={post.id} className="px-5 py-3.5 flex items-center justify-between gap-3 hover:bg-slate-50/60 transition">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2">
                      {getPlatformBadge(post.platform)}
                      <span className="text-[11px] text-slate-500 truncate">{post.channel_name}</span>
                    </div>
                    <p className="text-xs font-semibold text-slate-800 truncate">
                      {post.title || post.content}
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    <p className="text-[11px] font-semibold text-slate-700">
                      {new Date(post.scheduled_at).toLocaleDateString()}
                    </p>
                    <p className="text-[10px] text-slate-400">
                      {new Date(post.scheduled_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </p>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Bottom Row: Recent Comments & Messages + Social Media Performance Summary */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Recent Comments and Messages */}
        <div className="lg:col-span-7 bg-white rounded-2xl border border-slate-200/90 shadow-xs overflow-hidden flex flex-col">
          <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <MessageSquare className="w-4 h-4 text-indigo-600" />
              <h2 className="text-sm font-bold text-slate-900">Recent Comments &amp; Messages</h2>
            </div>
            <button
              onClick={() => onNavigate('inbox')}
              className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 flex items-center gap-1"
            >
              Open Unified Inbox <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="divide-y divide-slate-100 flex-1">
            {loading ? (
              <div className="p-6 text-xs text-slate-400 text-center">Loading inbox activity...</div>
            ) : recentComments.length === 0 ? (
              <div className="p-8 text-center">
                <p className="text-xs font-medium text-slate-600">No social comments synced yet.</p>
                <p className="text-[11px] text-slate-400 mt-1">
                  Social messages recorded (30d): {socialMessagesCount}
                </p>
              </div>
            ) : (
              recentComments.map(comment => (
                <div key={comment.id} className="px-5 py-3 flex items-start justify-between gap-3 hover:bg-slate-50/60 transition">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2">
                      {getPlatformBadge(comment.platform)}
                      <span className="text-xs font-semibold text-slate-800 truncate">
                        {comment.author_name || 'Audience Member'}
                      </span>
                    </div>
                    <p className="text-xs text-slate-600 line-clamp-1">{comment.text}</p>
                  </div>
                  <span className={`shrink-0 text-[10px] font-bold px-2 py-0.5 rounded-full ${
                    comment.replied
                      ? 'bg-emerald-50 text-emerald-700'
                      : 'bg-amber-50 text-amber-700'
                  }`}>
                    {comment.replied ? 'Replied' : 'Needs Reply'}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Social Media Performance Summary */}
        <div className="lg:col-span-5 bg-white rounded-2xl border border-slate-200/90 shadow-xs p-5 flex flex-col justify-between space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <TrendingUp className="w-4 h-4 text-emerald-600" />
              <h2 className="text-sm font-bold text-slate-900">Social Media Performance (30d)</h2>
            </div>
            <button
              onClick={() => onNavigate('analytics')}
              className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 flex items-center gap-1"
            >
              Analytics <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-100">
              <p className="text-[11px] font-medium text-slate-500">Comments Received</p>
              <p className="text-xl font-bold text-slate-900 mt-1">{totalComments}</p>
              <p className="text-[10px] text-slate-400 mt-0.5">{repliedComments} replied</p>
            </div>

            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-100">
              <p className="text-[11px] font-medium text-slate-500">Comment Response Rate</p>
              <p className="text-xl font-bold text-slate-900 mt-1">{responseRate}%</p>
              <p className="text-[10px] text-slate-400 mt-0.5">From synced comments</p>
            </div>

            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-100">
              <p className="text-[11px] font-medium text-slate-500">Direct &amp; Group Messages</p>
              <p className="text-xl font-bold text-slate-900 mt-1">{socialMessagesCount}</p>
              <p className="text-[10px] text-slate-400 mt-0.5">
                IG {analytics?.igMessages ?? 0} · TG {analytics?.tgMessages ?? 0} · WA {analytics?.waMessages ?? 0}
              </p>
            </div>

            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-100">
              <p className="text-[11px] font-medium text-slate-500">Automation Runs</p>
              <p className="text-xl font-bold text-slate-900 mt-1">{analytics?.totalExecs ?? 0}</p>
              <p className="text-[10px] text-slate-400 mt-0.5 flex items-center gap-1">
                <Zap className="w-3 h-3 text-indigo-500" />
                {analytics?.autoSuccessRate ?? 0}% success
              </p>
            </div>
          </div>

          <div className="pt-2 border-t border-slate-100 flex items-center justify-between text-[11px] text-slate-500">
            <span>{stats.activeRules || 0} active automation rules</span>
            <button
              onClick={() => onNavigate('automations')}
              className="font-semibold text-indigo-600 hover:underline"
            >
              Configure Automation
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
