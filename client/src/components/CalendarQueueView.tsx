import React, { useState, useMemo } from 'react';
import {
  Calendar,
  Clock,
  CheckCircle2,
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  RotateCw,
  Edit3,
  Trash2,
  ExternalLink,
  Plus,
  Send
} from 'lucide-react';
import type { ScheduledPost, Channel } from '../types';
import { api } from '../api';
import { MultiPlatformComposerModal } from './MultiPlatformComposerModal';

interface CalendarQueueViewProps {
  posts: ScheduledPost[];
  channels: Channel[];
  onRefresh: () => void;
  onOpenNewPost?: () => void;
}

export const CalendarQueueView: React.FC<CalendarQueueViewProps> = ({
  posts,
  channels,
  onRefresh,
  onOpenNewPost
}) => {
  const [queueFilter, setQueueFilter] = useState<'all' | 'scheduled' | 'published' | 'failed'>('scheduled');
  const [platformFilter, setPlatformFilter] = useState('all');
  const [currentMonth, setCurrentMonth] = useState(() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1);
  });
  const [selectedDayKey, setSelectedDayKey] = useState<string | null>(null);
  const [editingPost, setEditingPost] = useState<ScheduledPost | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [busyPostId, setBusyPostId] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const nonDraftPosts = useMemo(
    () => posts.filter(p => !p.is_draft || p.is_draft === 0),
    [posts]
  );

  const scheduledPosts = useMemo(
    () => nonDraftPosts.filter(p => p.status === 'pending'),
    [nonDraftPosts]
  );
  const publishedPosts = useMemo(
    () => nonDraftPosts.filter(p => p.status === 'published'),
    [nonDraftPosts]
  );
  const failedPosts = useMemo(
    () => nonDraftPosts.filter(p => p.status === 'failed' || p.status === 'unknown'),
    [nonDraftPosts]
  );

  const toDateKey = (iso?: string | null) => {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  const postsByDay = useMemo(() => {
    const map = new Map<string, ScheduledPost[]>();
    for (const p of nonDraftPosts) {
      const targetDate = p.status === 'published' && p.published_at ? p.published_at : p.scheduled_at;
      const key = toDateKey(targetDate);
      if (!key) continue;
      if (platformFilter !== 'all' && p.platform !== platformFilter) continue;
      const existing = map.get(key) || [];
      existing.push(p);
      map.set(key, existing);
    }
    return map;
  }, [nonDraftPosts, platformFilter]);

  const calendarDays = useMemo(() => {
    const year = currentMonth.getFullYear();
    const month = currentMonth.getMonth();
    const firstDay = new Date(year, month, 1);
    const startWeekday = firstDay.getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const cells: Array<{ date: Date | null; key: string }> = [];

    for (let i = 0; i < startWeekday; i++) {
      cells.push({ date: null, key: `empty-${i}` });
    }
    for (let day = 1; day <= daysInMonth; day++) {
      const date = new Date(year, month, day);
      const key = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      cells.push({ date, key });
    }
    return cells;
  }, [currentMonth]);

  const displayedQueue = useMemo(() => {
    let list: ScheduledPost[];
    if (queueFilter === 'scheduled') list = scheduledPosts;
    else if (queueFilter === 'published') list = publishedPosts;
    else if (queueFilter === 'failed') list = failedPosts;
    else list = nonDraftPosts;

    if (platformFilter !== 'all') {
      list = list.filter(p => p.platform === platformFilter);
    }
    if (selectedDayKey) {
      list = list.filter(p => {
        const targetDate = p.status === 'published' && p.published_at ? p.published_at : p.scheduled_at;
        return toDateKey(targetDate) === selectedDayKey;
      });
    }

    return [...list].sort((a, b) => {
      const aDate = new Date(a.scheduled_at).getTime();
      const bDate = new Date(b.scheduled_at).getTime();
      return queueFilter === 'scheduled' ? aDate - bDate : bDate - aDate;
    });
  }, [queueFilter, scheduledPosts, publishedPosts, failedPosts, nonDraftPosts, platformFilter, selectedDayKey]);

  const handlePublishOrRetry = async (postId: number) => {
    setBusyPostId(postId);
    setActionError(null);
    try {
      await api.publishPostNow(postId);
      onRefresh();
    } catch (err: any) {
      setActionError(err.message || 'Publishing action failed');
    } finally {
      setBusyPostId(null);
    }
  };

  const handleCancelScheduled = async (post: ScheduledPost) => {
    const label = post.status === 'pending' ? 'Cancel this scheduled post?' : 'Remove this post from queue?';
    if (!confirm(label)) return;
    setBusyPostId(post.id);
    setActionError(null);
    try {
      await api.deletePost(post.id);
      onRefresh();
    } catch (err: any) {
      setActionError(err.message || 'Failed to remove post');
    } finally {
      setBusyPostId(null);
    }
  };

  const renderPlatformBadge = (platform: string) => {
    const styles: Record<string, string> = {
      youtube: 'text-rose-700 bg-rose-50 border-rose-200',
      instagram: 'text-pink-700 bg-pink-50 border-pink-200',
      facebook: 'text-blue-700 bg-blue-50 border-blue-200',
      telegram: 'text-sky-700 bg-sky-50 border-sky-200'
    };
    const label: Record<string, string> = {
      youtube: 'YouTube',
      instagram: 'Instagram',
      facebook: 'Facebook',
      telegram: 'Telegram'
    };
    return (
      <span className={`inline-flex items-center px-2 py-0.5 rounded-md border text-[11px] font-semibold ${styles[platform] || 'text-slate-700 bg-slate-100 border-slate-200'}`}>
        {label[platform] || platform}
      </span>
    );
  };

  const monthLabel = currentMonth.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const todayKey = toDateKey(new Date().toISOString());

  return (
    <div className="p-6 md:p-8 max-w-7xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-slate-200/80 pb-5">
        <div>
          <h1 className="text-xl font-bold text-slate-900 tracking-tight">Calendar &amp; Queue</h1>
          <p className="text-xs text-slate-500 mt-1">
            Review scheduled releases, track published history, and edit, cancel, or retry queued posts.
          </p>
        </div>

        <button
          onClick={() => {
            if (onOpenNewPost) {
              onOpenNewPost();
            } else {
              setEditingPost(null);
              setModalOpen(true);
            }
          }}
          className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl transition shadow-xs self-start sm:self-auto"
        >
          <Plus className="w-4 h-4" />
          <span>Schedule Post</span>
        </button>
      </div>

      {actionError && (
        <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800 flex items-center justify-between gap-2">
          <span className="flex items-center gap-2 font-medium">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            {actionError}
          </span>
          <button onClick={() => setActionError(null)} className="font-semibold text-rose-600 hover:underline">
            Dismiss
          </button>
        </div>
      )}

      {/* Summary Counts */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="bg-white rounded-xl border border-slate-200 p-4">
          <p className="text-[11px] font-medium text-slate-500">Scheduled</p>
          <p className="text-xl font-bold text-slate-900 mt-1">{scheduledPosts.length}</p>
        </div>
        <div className="bg-white rounded-xl border border-slate-200 p-4">
          <p className="text-[11px] font-medium text-slate-500">Published</p>
          <p className="text-xl font-bold text-emerald-700 mt-1">{publishedPosts.length}</p>
        </div>
        <div className="bg-white rounded-xl border border-slate-200 p-4">
          <p className="text-[11px] font-medium text-slate-500">Failed</p>
          <p className={`text-xl font-bold mt-1 ${failedPosts.length > 0 ? 'text-rose-600' : 'text-slate-900'}`}>
            {failedPosts.length}
          </p>
        </div>
        <div className="bg-white rounded-xl border border-slate-200 p-4">
          <p className="text-[11px] font-medium text-slate-500">Connected Targets</p>
          <p className="text-xl font-bold text-slate-900 mt-1">{channels.length}</p>
        </div>
      </div>

      {/* Monthly Publishing Calendar */}
      <div className="bg-white border border-slate-200/90 rounded-2xl p-5 shadow-xs space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Calendar className="w-4 h-4 text-indigo-600" />
            <h2 className="text-sm font-bold text-slate-900">{monthLabel}</h2>
            {selectedDayKey && (
              <button
                onClick={() => setSelectedDayKey(null)}
                className="ml-2 px-2 py-0.5 rounded-md bg-indigo-50 text-indigo-700 text-[11px] font-semibold hover:bg-indigo-100"
              >
                Day filter: {selectedDayKey} (Clear)
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <select
              aria-label="Filter platform"
              value={platformFilter}
              onChange={(e) => setPlatformFilter(e.target.value)}
              className="text-xs bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-700"
            >
              <option value="all">All Platforms</option>
              <option value="youtube">YouTube</option>
              <option value="instagram">Instagram</option>
              <option value="facebook">Facebook</option>
              <option value="telegram">Telegram</option>
            </select>
            <button
              onClick={() => setCurrentMonth(new Date(currentMonth.getFullYear(), currentMonth.getMonth() - 1, 1))}
              className="p-1.5 border border-slate-200 rounded-lg hover:bg-slate-50 text-slate-600"
              aria-label="Previous month"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <button
              onClick={() => {
                const now = new Date();
                setCurrentMonth(new Date(now.getFullYear(), now.getMonth(), 1));
                setSelectedDayKey(null);
              }}
              className="px-2.5 py-1 border border-slate-200 rounded-lg hover:bg-slate-50 text-xs font-semibold text-slate-700"
            >
              Today
            </button>
            <button
              onClick={() => setCurrentMonth(new Date(currentMonth.getFullYear(), currentMonth.getMonth() + 1, 1))}
              className="p-1.5 border border-slate-200 rounded-lg hover:bg-slate-50 text-slate-600"
              aria-label="Next month"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="grid grid-cols-7 gap-1 text-center text-[11px] font-bold text-slate-400 uppercase tracking-wider">
          {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(d => (
            <div key={d} className="py-1">{d}</div>
          ))}
        </div>

        <div className="grid grid-cols-7 gap-1.5">
          {calendarDays.map(cell => {
            if (!cell.date) {
              return <div key={cell.key} className="min-h-20 rounded-xl bg-slate-50/50" />;
            }
            const dayPosts = postsByDay.get(cell.key) || [];
            const isSelected = selectedDayKey === cell.key;
            const isToday = cell.key === todayKey;

            return (
              <button
                key={cell.key}
                type="button"
                onClick={() => setSelectedDayKey(isSelected ? null : cell.key)}
                className={`min-h-20 p-2 rounded-xl border text-left transition flex flex-col justify-between ${
                  isSelected
                    ? 'border-indigo-500 bg-indigo-50/40 ring-1 ring-indigo-500'
                    : isToday
                      ? 'border-indigo-200 bg-slate-50/70'
                      : 'border-slate-100 hover:border-slate-300 bg-white'
                }`}
              >
                <span className={`text-[11px] font-semibold ${isToday ? 'text-indigo-700' : 'text-slate-700'}`}>
                  {cell.date.getDate()}
                </span>
                <div className="space-y-1 w-full mt-1">
                  {dayPosts.slice(0, 2).map(item => (
                    <div
                      key={item.id}
                      className={`text-[10px] px-1.5 py-0.5 rounded truncate font-medium ${
                        item.status === 'published'
                          ? 'bg-emerald-50 text-emerald-700'
                          : item.status === 'failed'
                            ? 'bg-rose-50 text-rose-700'
                            : 'bg-indigo-50 text-indigo-700'
                      }`}
                    >
                      {item.title || item.content}
                    </div>
                  ))}
                  {dayPosts.length > 2 && (
                    <div className="text-[10px] text-slate-400 font-medium px-1">
                      +{dayPosts.length - 2} more
                    </div>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Queue List */}
      <div className="bg-white border border-slate-200/90 rounded-2xl shadow-xs overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1">
            {[
              { id: 'scheduled', label: 'Scheduled', count: scheduledPosts.length },
              { id: 'published', label: 'Published', count: publishedPosts.length },
              { id: 'failed', label: 'Failed', count: failedPosts.length },
              { id: 'all', label: 'All Queue', count: nonDraftPosts.length }
            ].map(tab => (
              <button
                key={tab.id}
                onClick={() => setQueueFilter(tab.id as any)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition flex items-center gap-1.5 ${
                  queueFilter === tab.id
                    ? 'bg-indigo-50 text-indigo-700'
                    : 'text-slate-500 hover:text-slate-800 hover:bg-slate-50'
                }`}
              >
                <span>{tab.label}</span>
                <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono ${
                  tab.id === 'failed' && tab.count > 0
                    ? 'bg-rose-100 text-rose-700'
                    : 'bg-slate-100 text-slate-600'
                }`}>
                  {tab.count}
                </span>
              </button>
            ))}
          </div>
        </div>

        {displayedQueue.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-xs font-medium text-slate-600">No posts match the selected queue filter.</p>
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {displayedQueue.map(post => (
              <div key={post.id} className="px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 hover:bg-slate-50/50 transition">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    {renderPlatformBadge(post.platform)}
                    <span className="text-[11px] font-medium text-slate-500">{post.channel_name || 'Account'}</span>
                    {post.status === 'published' ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-700">
                        <CheckCircle2 className="w-3 h-3" /> Published
                      </span>
                    ) : post.status === 'failed' || post.status === 'unknown' ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-50 text-rose-700">
                        <AlertCircle className="w-3 h-3" /> {post.status === 'unknown' ? 'Needs Verification' : 'Failed'}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 text-amber-700">
                        <Clock className="w-3 h-3" /> Scheduled
                      </span>
                    )}
                    <span className="text-[11px] text-slate-400">
                      {new Date(post.status === 'published' && post.published_at ? post.published_at : post.scheduled_at).toLocaleString()}
                    </span>
                  </div>

                  <p className="text-xs font-semibold text-slate-900 truncate">
                    {post.title || post.content || 'Untitled Post'}
                  </p>
                  {post.title && post.content && (
                    <p className="text-[11px] text-slate-500 truncate">{post.content}</p>
                  )}
                  {post.error_message && (
                    <p className="text-[11px] text-rose-600">{post.error_message}</p>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {post.status === 'pending' && (
                    <>
                      <button
                        onClick={() => {
                          setEditingPost(post);
                          setModalOpen(true);
                        }}
                        className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-[11px] font-semibold flex items-center gap-1"
                      >
                        <Edit3 className="w-3 h-3" /> Edit
                      </button>
                      <button
                        onClick={() => handlePublishOrRetry(post.id)}
                        disabled={busyPostId === post.id}
                        className="px-2.5 py-1.5 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-[11px] font-semibold flex items-center gap-1 disabled:opacity-50"
                      >
                        <Send className="w-3 h-3" /> Publish Now
                      </button>
                      <button
                        onClick={() => handleCancelScheduled(post)}
                        disabled={busyPostId === post.id}
                        className="px-2.5 py-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 text-[11px] font-semibold flex items-center gap-1 disabled:opacity-50"
                      >
                        <Trash2 className="w-3 h-3" /> Cancel
                      </button>
                    </>
                  )}

                  {(post.status === 'failed' || post.status === 'unknown') && (
                    <>
                      <button
                        onClick={() => {
                          setEditingPost(post);
                          setModalOpen(true);
                        }}
                        className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-[11px] font-semibold flex items-center gap-1"
                      >
                        <Edit3 className="w-3 h-3" /> Edit
                      </button>
                      <button
                        onClick={() => handlePublishOrRetry(post.id)}
                        disabled={busyPostId === post.id}
                        className="px-2.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-semibold flex items-center gap-1 disabled:opacity-50"
                      >
                        <RotateCw className={`w-3 h-3 ${busyPostId === post.id ? 'animate-spin' : ''}`} /> Retry
                      </button>
                      <button
                        onClick={() => handleCancelScheduled(post)}
                        disabled={busyPostId === post.id}
                        className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50"
                        title="Remove failed post"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </>
                  )}

                  {post.status === 'published' && post.published_url && (
                    <a
                      href={post.published_url}
                      target="_blank"
                      rel="noreferrer"
                      className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-[11px] font-semibold flex items-center gap-1"
                    >
                      <ExternalLink className="w-3 h-3" /> View Live
                    </a>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <MultiPlatformComposerModal
        open={modalOpen}
        onClose={() => {
          setModalOpen(false);
          setEditingPost(null);
        }}
        channels={channels}
        onRefresh={onRefresh}
        editingPost={editingPost}
      />
    </div>
  );
};
