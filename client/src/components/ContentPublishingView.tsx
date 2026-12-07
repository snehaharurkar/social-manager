import React, { useState, useEffect } from 'react';
import { 
  Share2, 
  Plus, 
  Trash2, 
  Send, 
  CheckCircle2, 
  Clock, 
  AlertCircle, 
  Image as ImageIcon,
  Tv2,
  ExternalLink,
  X,
  Calendar,
  RotateCw,
  FileText,
  Check,
  Layers,
  Search,
  Filter,
  Edit3
} from 'lucide-react';
import type { ScheduledPost, Channel, MultiPublishResult } from '../types';
import { api } from '../api';
import { MultiPlatformComposerModal } from './MultiPlatformComposerModal';

interface ContentPublishingViewProps {
  posts: ScheduledPost[];
  channels: Channel[];
  onRefresh: () => void;
  showCreateModal?: boolean;
  onCloseCreateModal?: () => void;
}

export const ContentPublishingView: React.FC<ContentPublishingViewProps> = ({
  posts,
  channels,
  onRefresh,
  showCreateModal = false,
  onCloseCreateModal
}) => {
  // Navigation Tabs: all | scheduled | published | failed | drafts | calendar
  const [activeTab, setActiveTab] = useState<'all' | 'scheduled' | 'published' | 'failed' | 'drafts' | 'calendar'>('all');
  const [platformFilter, setPlatformFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Post Creator / Editor Modal State
  const [createModalOpen, setCreateModalOpen] = useState(showCreateModal);
  const [editingPost, setEditingPost] = useState<ScheduledPost | null>(null);

  useEffect(() => {
    if (showCreateModal) {
      setEditingPost(null);
      setCreateModalOpen(true);
    }
  }, [showCreateModal]);

  // Multi-Publish Results Modal State
  const [publishResult, setPublishResult] = useState<MultiPublishResult | null>(null);
  const [retryingPostId, setRetryingPostId] = useState<number | null>(null);

  const handleCloseModal = () => {
    setCreateModalOpen(false);
    setEditingPost(null);
    if (onCloseCreateModal) onCloseCreateModal();
  };

  const handleDeletePost = async (id: number) => {
    if (confirm('Delete this post?')) {
      await api.deletePost(id);
      onRefresh();
    }
  };

  const handleRetryPost = async (post: ScheduledPost) => {
    setRetryingPostId(post.id);
    try {
      const result = await api.multiPublishPosts({
        channel_ids: [String(post.channel_id)],
        title: post.title,
        content: post.content,
        media_url: post.media_url,
        media_type: (post.media_type as any) || (post.media_url ? 'video' : 'text'),
        scheduled_at: new Date().toISOString(),
        action: 'publish_now',
        is_draft: false
      });
      setPublishResult(result);
      onRefresh();
    } catch (err: any) {
      alert(`Retry failed: ${err.message}`);
    } finally {
      setRetryingPostId(null);
    }
  };

  // Tab Filtering Logic
  const drafts = posts.filter(p => p.is_draft === 1);
  const scheduled = posts.filter(p => p.status === 'pending' && (!p.is_draft || p.is_draft === 0));
  const published = posts.filter(p => p.status === 'published');
  const failed = posts.filter(p => p.status === 'failed' || p.status === 'unknown');

  const getFilteredList = () => {
    let list: ScheduledPost[] = [];
    switch (activeTab) {
      case 'scheduled':
        list = scheduled;
        break;
      case 'published':
        list = published;
        break;
      case 'failed':
        list = failed;
        break;
      case 'drafts':
        list = drafts;
        break;
      case 'all':
      default:
        list = posts;
        break;
    }

    if (platformFilter !== 'all') {
      list = list.filter(p => p.platform === platformFilter);
    }

    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      list = list.filter(p => 
        (p.title && p.title.toLowerCase().includes(q)) || 
        (p.content && p.content.toLowerCase().includes(q))
      );
    }

    return list;
  };

  const displayedPosts = getFilteredList();

  const getPlatformIcon = (platform: string) => {
    switch (platform) {
      case 'youtube':
        return <span className="inline-flex items-center gap-1 text-[11px] font-bold text-rose-700 bg-rose-50 px-2 py-0.5 rounded-md border border-rose-200">YouTube</span>;
      case 'instagram':
        return <span className="inline-flex items-center gap-1 text-[11px] font-bold text-pink-700 bg-pink-50 px-2 py-0.5 rounded-md border border-pink-200">Instagram</span>;
      case 'telegram':
        return <span className="inline-flex items-center gap-1 text-[11px] font-bold text-blue-700 bg-blue-50 px-2 py-0.5 rounded-md border border-blue-200">Telegram</span>;
      default:
        return <span className="inline-flex items-center gap-1 text-[11px] font-bold text-slate-700 bg-slate-100 px-2 py-0.5 rounded-md">{platform}</span>;
    }
  };

  return (
    <div className="p-4 md:p-8 max-w-7xl mx-auto space-y-6">
      {/* Header and Primary "Create Post" action */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-slate-200/80 pb-5">
        <div>
          <div className="flex items-center gap-2.5">
            <h1 className="text-xl font-bold text-slate-900 tracking-tight">Content & Publishing</h1>
            <span className="text-[11px] font-semibold text-purple-700 bg-purple-50 border border-purple-200 px-2.5 py-0.5 rounded-full">
              Multi-Platform Studio
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-1 max-w-2xl">
            Compose, preview, schedule, and publish posts to YouTube, Instagram, and Telegram simultaneously with real delivery tracking.
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto">
          <button
            onClick={onRefresh}
            className="p-2 text-slate-600 bg-white border border-slate-200 rounded-xl hover:bg-slate-50 transition shadow-2xs"
            title="Refresh posts"
          >
            <RotateCw className="w-3.5 h-3.5" />
          </button>

          <button
            onClick={() => setCreateModalOpen(true)}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl transition shadow-xs"
          >
            <Plus className="w-4 h-4" />
            <span>Create Post</span>
          </button>
        </div>
      </div>

      {/* Tabs Bar: All | Scheduled | Published | Failed | Drafts | Calendar */}
      <div className="flex items-center justify-between border-b border-slate-200 text-xs overflow-x-auto">
        <div className="flex items-center gap-1">
          {[
            { id: 'all', label: 'All Posts', count: posts.length },
            { id: 'scheduled', label: 'Scheduled', count: scheduled.length },
            { id: 'published', label: 'Published', count: published.length },
            { id: 'failed', label: 'Failed', count: failed.length },
            { id: 'drafts', label: 'Drafts', count: drafts.length },
            { id: 'calendar', label: 'Calendar View' }
          ].map(tab => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id as any)}
              className={`px-3.5 py-2.5 font-semibold border-b-2 transition flex items-center gap-1.5 whitespace-nowrap ${
                activeTab === tab.id
                  ? 'border-indigo-600 text-indigo-700'
                  : 'border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              <span>{tab.label}</span>
              {tab.count !== undefined && (
                <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono font-bold ${
                  tab.id === 'failed' && tab.count > 0 
                    ? 'bg-rose-100 text-rose-700' 
                    : (activeTab === tab.id ? 'bg-indigo-100 text-indigo-800' : 'bg-slate-100 text-slate-600')
                }`}>
                  {tab.count}
                </span>
              )}
            </button>
          ))}
        </div>

        {/* Search & Platform Filter Toolbar */}
        {activeTab !== 'calendar' && (
          <div className="flex items-center gap-2 pb-2 self-end">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                placeholder="Search posts..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-8 pr-2.5 py-1 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-indigo-500"
              />
            </div>

            <select
              value={platformFilter}
              onChange={(e) => setPlatformFilter(e.target.value)}
              className="text-xs bg-white border border-slate-200 rounded-lg px-2 py-1 text-slate-700 focus:outline-none"
            >
              <option value="all">All Platforms</option>
              <option value="youtube">YouTube</option>
              <option value="instagram">Instagram</option>
              <option value="telegram">Telegram</option>
            </select>
          </div>
        )}
      </div>

      {/* VIEW: CALENDAR */}
      {activeTab === 'calendar' ? (
        <div className="bg-white border border-slate-200/90 rounded-2xl p-6 shadow-2xs">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-sm font-bold text-slate-800 flex items-center gap-2">
              <Calendar className="w-4 h-4 text-indigo-600" />
              Upcoming Scheduled Timeline
            </h3>
            <span className="text-xs text-slate-500 font-mono">{scheduled.length} scheduled posts</span>
          </div>

          {scheduled.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-400">
              No posts scheduled for this period. Click "Create Post" to schedule your next release.
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {scheduled.map(post => (
                <div key={post.id} className="p-3.5 border border-slate-200 rounded-xl bg-slate-50/60 hover:bg-white transition space-y-2">
                  <div className="flex items-center justify-between">
                    {getPlatformIcon(post.platform)}
                    <span className="text-[11px] font-mono text-indigo-700 font-semibold flex items-center gap-1">
                      <Clock className="w-3 h-3" />
                      {new Date(post.scheduled_at).toLocaleDateString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                    </span>
                  </div>
                  <h4 className="text-xs font-semibold text-slate-800 truncate">{post.title || post.content}</h4>
                  <p className="text-[11px] text-slate-500 line-clamp-2">{post.content}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        /* VIEW: LIST (All, Scheduled, Published, Failed, Drafts) */
        displayedPosts.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-2xl p-12 text-center shadow-2xs">
            <div className="w-12 h-12 bg-slate-100 rounded-2xl flex items-center justify-center mx-auto mb-3 text-slate-400">
              <Share2 className="w-6 h-6" />
            </div>
            <h3 className="text-sm font-semibold text-slate-800">No posts in this view</h3>
            <p className="text-xs text-slate-500 mt-1 max-w-sm mx-auto">
              {activeTab === 'failed' 
                ? 'Great! There are zero failed posts.' 
                : activeTab === 'drafts' 
                  ? 'No saved drafts. Click "Create Post" to start drafting.' 
                  : 'Start composing content across your connected channels.'}
            </p>
            <div className="mt-4">
              <button
                onClick={() => setCreateModalOpen(true)}
                className="px-3 py-1.5 text-xs font-semibold text-white bg-indigo-600 rounded-xl hover:bg-indigo-700 shadow-xs"
              >
                Create a Post
              </button>
            </div>
          </div>
        ) : (
          <div className="bg-white border border-slate-200/90 rounded-2xl overflow-hidden shadow-2xs">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50/75 border-b border-slate-200/80 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                  <tr>
                    <th className="px-4 py-3">Post Title & Caption</th>
                    <th className="px-4 py-3">Platform</th>
                    <th className="px-4 py-3">Media</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3">Date</th>
                    <th className="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {displayedPosts.map((post) => (
                    <tr key={post.id} className="hover:bg-slate-50/70 transition">
                      <td className="px-4 py-3 max-w-sm">
                        <div className="font-semibold text-slate-900 truncate">
                          {post.title || post.content || 'Untitled Post'}
                        </div>
                        {post.title && post.content && (
                          <div className="text-[11px] text-slate-500 truncate max-w-xs">{post.content}</div>
                        )}
                        {post.error_message && (
                          <div className="text-[11px] text-rose-600 font-mono mt-0.5 truncate max-w-xs">
                            Error: {post.error_message}
                          </div>
                        )}
                      </td>

                      <td className="px-4 py-3">
                        {getPlatformIcon(post.platform)}
                      </td>

                      <td className="px-4 py-3 text-[11px] text-slate-600 capitalize font-mono">
                        {post.media_type || (post.media_url ? 'media' : 'text')}
                      </td>

                      <td className="px-4 py-3">
                        {post.is_draft === 1 ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-slate-100 text-slate-700">
                            Draft
                          </span>
                        ) : post.status === 'published' ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-100 text-emerald-800">
                            <CheckCircle2 className="w-3 h-3 text-emerald-600" /> Published
                          </span>
                        ) : post.status === 'failed' ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-rose-100 text-rose-800">
                            <AlertCircle className="w-3 h-3 text-rose-600" /> Failed
                          </span>
                        ) : post.status === 'unknown' ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-100 text-amber-800">
                            <AlertCircle className="w-3 h-3 text-amber-600" /> Verify outcome
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-100 text-amber-800">
                            <Clock className="w-3 h-3 text-amber-600" /> Scheduled
                          </span>
                        )}
                      </td>

                      <td className="px-4 py-3 text-slate-500 text-[11px]">
                        {post.status === 'published' && post.published_at ? (
                          <span>{new Date(post.published_at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                        ) : (
                          <span>{new Date(post.scheduled_at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                        )}
                      </td>

                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          {post.status !== 'published' && post.status !== 'unknown' && post.status !== 'publishing' && (
                            <button
                              onClick={() => {
                                setEditingPost(post);
                                setCreateModalOpen(true);
                              }}
                              className="p-1.5 text-slate-500 hover:text-indigo-600 hover:bg-indigo-50 rounded-lg transition"
                              title="Edit post"
                            >
                              <Edit3 className="w-3.5 h-3.5" />
                            </button>
                          )}

                          {(post.is_draft === 1 || post.status === 'pending') && (
                            <button
                              onClick={() => handleRetryPost(post)}
                              disabled={retryingPostId === post.id}
                              className="px-2 py-1 text-[11px] font-semibold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 rounded-lg transition"
                            >
                              {retryingPostId === post.id ? 'Publishing...' : 'Publish'}
                            </button>
                          )}

                          {post.status === 'failed' && (
                            <button
                              onClick={() => handleRetryPost(post)}
                              disabled={retryingPostId === post.id}
                              className="px-2 py-1 text-[11px] font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 rounded-lg transition"
                            >
                              {retryingPostId === post.id ? 'Retrying...' : 'Retry'}
                            </button>
                          )}

                          {post.published_url && (
                            <a
                              href={post.published_url}
                              target="_blank"
                              rel="noreferrer"
                              className="p-1.5 text-slate-500 hover:text-indigo-600 rounded-lg transition"
                              title="View post on platform"
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                            </a>
                          )}

                          <button
                            onClick={() => handleDeletePost(post.id)}
                            className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition"
                            title="Delete post"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )
      )}

      {/* PLATFORM-SPECIFIC MULTI-PLATFORM COMPOSER MODAL */}
      <MultiPlatformComposerModal
        open={createModalOpen}
        onClose={handleCloseModal}
        channels={channels}
        editingPost={editingPost}
        onRefresh={onRefresh}
      />

      {/* MULTI-PUBLISH RESULTS CONFIRMATION MODAL */}
      {publishResult && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-xs">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-200 space-y-4 text-xs">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-5 h-5 text-emerald-600" />
                <h3 className="text-sm font-bold text-slate-900">Publishing Report</h3>
              </div>
              <button onClick={() => setPublishResult(null)} className="p-1 text-slate-400 hover:text-slate-700">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 bg-slate-50 rounded-xl space-y-1.5">
              <div className="font-semibold text-slate-800">
                {publishResult.summary?.successful || 0} of {publishResult.summary?.total || 0} accounts published successfully.
              </div>
            </div>

            <div className="divide-y divide-slate-100 max-h-48 overflow-y-auto">
              {publishResult.results?.map((res: any, idx: number) => (
                <div key={idx} className="py-2 flex items-center justify-between">
                  <div>
                    <span className="font-semibold text-slate-800 capitalize">{res.platform}: </span>
                    <span className="text-slate-500">{res.channel_name || res.displayName}</span>
                  </div>
                  {res.status === 'published' || res.status === 'success' ? (
                    <span className="text-emerald-700 font-semibold flex items-center gap-1">
                      <Check className="w-3 h-3" /> Delivered
                    </span>
                  ) : (
                    <span className="text-rose-600 font-semibold truncate max-w-[150px]" title={res.error}>
                      Failed: {res.error}
                    </span>
                  )}
                </div>
              ))}
            </div>

            <div className="flex justify-end pt-2">
              <button
                onClick={() => {
                  setPublishResult(null);
                  handleCloseModal();
                }}
                className="px-4 py-1.5 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

// Also export as SchedulerView for backwards compatibility
export { ContentPublishingView as SchedulerView };
