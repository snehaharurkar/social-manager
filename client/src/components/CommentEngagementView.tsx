import React, { useState, useEffect } from 'react';
import {
  MessageCircle,
  CheckCircle2,
  AlertTriangle,
  ShieldAlert,
  Sparkles,
  Send,
  RefreshCw,
  Sliders,
  BarChart3,
  PauseCircle,
  PlayCircle,
  UserCheck,
  Search,
  ExternalLink,
  BookOpen,
  XCircle
} from 'lucide-react';
import { api } from '../api';
import type {
  SocialCommentItem,
  CommentAgentChannelSettings,
  CommentEngagementAnalytics,
  CommentAutonomyMode
} from '../types';

interface CommentEngagementViewProps {
  onNavigate?: (tab: string) => void;
  initialSubTab?: 'inbox' | 'settings' | 'analytics';
  embedded?: boolean;
}

const MODE_LABELS: Record<CommentAutonomyMode, { title: string; desc: string; badge: string }> = {
  disabled: {
    title: 'Mode 1 — Disabled',
    desc: 'Agent ignores incoming comments on this account.',
    badge: 'bg-slate-100 text-slate-700'
  },
  suggestions_only: {
    title: 'Mode 2 — Suggestions Only',
    desc: 'Generates semantic analysis and suggested reply drafts without sending.',
    badge: 'bg-sky-100 text-sky-800'
  },
  approval_required: {
    title: 'Mode 3 — Draft + Human Approval',
    desc: 'Holds AI reply drafts for reviewer approval before Tool Gateway publish.',
    badge: 'bg-amber-100 text-amber-800'
  },
  autonomous: {
    title: 'Mode 4 — Bounded Autonomous',
    desc: 'Publishes eligible grounded replies automatically via the Tool Gateway. Ineligible comments are skipped or retried later with the reason recorded; unsafe ones are escalated. Never asks for approval.',
    badge: 'bg-emerald-100 text-emerald-800'
  }
};

const ALL_INTENTS = [
  'link_request',
  'pricing_enquiry',
  'product_enquiry',
  'course_enquiry',
  'curriculum_enquiry',
  'eligibility_enquiry',
  'enrolment_intent',
  'purchase_intent',
  'general_question',
  'positive_feedback',
  'refund_request',
  'complaint',
  'negative_feedback',
  'human_assistance_request',
  'spam',
  'irrelevant_content'
];

export const CommentEngagementView: React.FC<CommentEngagementViewProps> = ({
  onNavigate,
  initialSubTab = 'inbox',
  embedded = false
}) => {
  const [subTab, setSubTab] = useState<'inbox' | 'settings' | 'analytics'>(initialSubTab);
  const [comments, setComments] = useState<SocialCommentItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<any>(null);
  const [channelConfigs, setChannelConfigs] = useState<Array<{ channel: any; settings: CommentAgentChannelSettings }>>([]);
  const [analytics, setAnalytics] = useState<CommentEngagementAnalytics | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Filters
  const [platformFilter, setPlatformFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [sentimentFilter, setSentimentFilter] = useState('all');
  const [intentFilter, setIntentFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Draft Editor
  const [draftEditorText, setDraftEditorText] = useState('');

  // Settings form state
  const [activeSettingsChannelId, setActiveSettingsChannelId] = useState<string>('');
  const [settingsForm, setSettingsForm] = useState<CommentAgentChannelSettings | null>(null);

  // Test comment modal/panel
  const [showSimulate, setShowSimulate] = useState(false);
  const [simChannelId, setSimChannelId] = useState('');
  const [simAuthor, setSimAuthor] = useState('maya_learner');
  const [simPostCaption, setSimPostCaption] = useState('');
  const [simCommentText, setSimCommentText] = useState('');

  const loadAll = async () => {
    try {
      setLoading(true);
      const [commentList, cfgList, analyticsData] = await Promise.all([
        api.getCommentEngagementComments({
          platform: platformFilter,
          status: statusFilter,
          sentiment: sentimentFilter,
          intent: intentFilter,
          search: searchQuery
        }),
        api.getCommentAgentSettings(),
        api.getCommentEngagementAnalytics()
      ]);
      setComments(commentList);
      setChannelConfigs(cfgList);
      setAnalytics(analyticsData);

      if (cfgList.length > 0 && !activeSettingsChannelId) {
        setActiveSettingsChannelId(cfgList[0].channel.id);
        setSettingsForm(cfgList[0].settings);
        setSimChannelId(cfgList[0].channel.id);
      } else if (activeSettingsChannelId) {
        const found = cfgList.find((x: any) => x.channel.id === activeSettingsChannelId);
        if (found) setSettingsForm(found.settings);
      }

      if (commentList.length > 0 && (!selectedId || !commentList.some((c: any) => c.id === selectedId))) {
        setSelectedId(commentList[0].id);
      } else if (commentList.length === 0) {
        setSelectedId(null);
        setDetail(null);
      }
    } catch (err: any) {
      setBanner({ type: 'err', text: err.message || 'Failed to load Comment Agent workspace.' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
  }, [platformFilter, statusFilter, sentimentFilter, intentFilter]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    let mounted = true;
    api
      .getCommentEngagementDetail(selectedId)
      .then((res) => {
        if (!mounted) return;
        setDetail(res);
        setDraftEditorText(res?.draft?.edited_text || res?.draft?.final_text || res?.draft?.draft_text || '');
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, [selectedId]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    loadAll();
  };

  const handleApproveAndPublish = async () => {
    if (!detail?.draft?.id) return;
    try {
      setBusyAction('approve');
      const res = await api.approveCommentDraft(detail.draft.id, draftEditorText);
      setBanner({
        type: 'ok',
        text: `Reply published via Tool Gateway! Reply ID: ${res.providerReplyId || 'verified'}`
      });
      await loadAll();
      const updated = await api.getCommentEngagementDetail(detail.comment.id);
      setDetail(updated);
    } catch (err: any) {
      setBanner({ type: 'err', text: err.message });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveEdit = async () => {
    if (!detail?.draft?.id) return;
    try {
      setBusyAction('edit');
      await api.editCommentDraft(detail.draft.id, draftEditorText);
      setBanner({ type: 'ok', text: 'Draft reply edit saved.' });
      await loadAll();
    } catch (err: any) {
      setBanner({ type: 'err', text: err.message });
    } finally {
      setBusyAction(null);
    }
  };

  const handleRejectDraft = async () => {
    if (!detail?.draft?.id) return;
    try {
      setBusyAction('reject');
      await api.rejectCommentDraft(detail.draft.id, 'Rejected from dashboard');
      setBanner({ type: 'ok', text: 'Draft rejected and closed.' });
      await loadAll();
    } catch (err: any) {
      setBanner({ type: 'err', text: err.message });
    } finally {
      setBusyAction(null);
    }
  };

  const handleEscalateDraft = async () => {
    if (!detail?.draft?.id) return;
    try {
      setBusyAction('escalate');
      await api.escalateCommentDraft(detail.draft.id, 'Escalated manually by operator');
      setBanner({ type: 'ok', text: 'Comment escalated to human review queue.' });
      await loadAll();
    } catch (err: any) {
      setBanner({ type: 'err', text: err.message });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncAll = async () => {
    try {
      setBusyAction('sync');
      let totalSynced = 0;
      const failures: string[] = [];
      for (const item of channelConfigs) {
        try {
          const r = await api.syncCommentChannel(item.channel.id);
          totalSynced += r.synced || 0;
        } catch (err: any) {
          failures.push(`${item.channel.display_name || item.channel.platform}: ${err.message || 'sync failed'}`);
        }
      }
      setBanner(failures.length > 0
        ? { type: 'err', text: `Synchronized ${totalSynced} comments; ${failures.length} channel sync(s) failed. ${failures.join('; ')}` }
        : { type: 'ok', text: `Synchronized ${totalSynced} comments across connected channels.` });
      await loadAll();
    } catch (err: any) {
      setBanner({ type: 'err', text: err.message || 'Failed to synchronize comments.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleRetryAnalysis = async () => {
    if (!detail?.comment?.id) return;
    try {
      setBusyAction('retry_analysis');
      const result = await api.retryCommentAnalysis(detail.comment.id);
      setBanner({
        type: 'ok',
        text: `Analysis retry completed (intent=${result.analysis?.intent || 'unknown'}). The retry will not publish automatically.`
      });
      await loadAll();
      setDetail(await api.getCommentEngagementDetail(detail.comment.id));
    } catch (err: any) {
      setBanner({ type: 'err', text: err.message || 'Comment analysis retry failed.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveSettings = async () => {
    if (!activeSettingsChannelId || !settingsForm) return;
    try {
      setBusyAction('save_settings');
      await api.updateCommentAgentSettings(activeSettingsChannelId, settingsForm);
      setBanner({ type: 'ok', text: 'Channel autonomy & safety settings saved.' });
      await loadAll();
    } catch (err: any) {
      setBanner({ type: 'err', text: err.message });
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleEmergencyPause = async (chId: string, paused: boolean) => {
    try {
      setBusyAction('pause');
      await api.updateCommentAgentSettings(chId, { emergency_paused: paused });
      setBanner({
        type: 'ok',
        text: paused ? 'Emergency pause activated — autonomous replies halted.' : 'Emergency pause lifted.'
      });
      await loadAll();
    } catch (err: any) {
      setBanner({ type: 'err', text: err.message });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSimulateComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!simChannelId || !simCommentText.trim()) return;
    try {
      setBusyAction('simulate');
      const res = await api.ingestCommentEngagementComment(simChannelId, {
        authorName: simAuthor,
        authorUsername: simAuthor,
        postCaption: simPostCaption,
        commentText: simCommentText.trim()
      });
      if (res.aiError || !res.analysis) {
        throw new Error('AI analysis did not complete. Check the Comment Agent event details and retry.');
      }
      setShowSimulate(false);
      setSimCommentText('');
      setBanner({
        type: 'ok',
        text: `Analyzed via AI Runtime (intent=${res.analysis.intent || 'unknown'}, sentiment=${res.analysis.sentiment || 'unknown'}, confidence=${Math.round(Number(res.analysis.confidence || 0) * 100)}%, policy=${res.policy?.decision || 'reviewed'}).`
      });
      await loadAll();
      if (res.socialComment?.id) setSelectedId(res.socialComment.id);
    } catch (err: any) {
      setBanner({ type: 'err', text: err.message });
    } finally {
      setBusyAction(null);
    }
  };

  const platformBadge = (platform: string) => {
    if (platform === 'instagram') return 'bg-pink-100 text-pink-800 border-pink-200';
    if (platform === 'facebook') return 'bg-blue-100 text-blue-800 border-blue-200';
    return 'bg-red-100 text-red-800 border-red-200';
  };

  const statusBadge = (status: string) => {
    switch (status) {
      case 'published':
        return 'bg-emerald-100 text-emerald-800';
      case 'pending_approval':
        return 'bg-amber-100 text-amber-800';
      case 'escalated':
      case 'failed':
        return 'bg-rose-100 text-rose-800';
      case 'rejected':
      case 'skipped':
        return 'bg-slate-200 text-slate-700';
      case 'deferred':
        return 'bg-sky-100 text-sky-800';
      default:
        return 'bg-indigo-100 text-indigo-800';
    }
  };

  return (
    <div className={embedded ? 'space-y-6' : 'p-6 max-w-7xl mx-auto space-y-6'}>
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4 bg-white border border-slate-200 rounded-xl p-5 shadow-sm">
        <div>
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-indigo-600 text-white flex items-center justify-center">
              <Sparkles className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-lg font-bold text-slate-900">AI Comment Engagement Agent</h1>
              <p className="text-xs text-slate-500">
                Semantic intent understanding, grounded KB replies, Tool Gateway approvals &amp; CRM lead capture across Instagram, Facebook &amp; YouTube
              </p>
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => setShowSimulate((v) => !v)}
            className="px-3 py-2 text-xs font-semibold rounded-lg border border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 flex items-center gap-1.5"
          >
            <MessageCircle className="w-3.5 h-3.5" />
            Analyze Comment
          </button>
          <button
            onClick={handleSyncAll}
            disabled={busyAction === 'sync'}
            className="px-3 py-2 text-xs font-semibold rounded-lg bg-slate-900 text-white hover:bg-slate-800 flex items-center gap-1.5 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${busyAction === 'sync' ? 'animate-spin' : ''}`} />
            Sync Channels
          </button>
        </div>
      </div>

      {banner && (
        <div
          className={`px-4 py-3 rounded-lg border text-xs font-semibold flex items-center justify-between ${
            banner.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          <span>{banner.text}</span>
          <button onClick={() => setBanner(null)} className="font-bold opacity-60 hover:opacity-100">✕</button>
        </div>
      )}

      {/* Quick Test / Ingest Modal Panel */}
      {showSimulate && (
        <form onSubmit={handleSimulateComment} className="bg-white border border-indigo-200 rounded-xl p-4 shadow-sm space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold uppercase tracking-wider text-indigo-700">Analyze & Process Comment Through Agent Pipeline</h3>
            <button type="button" onClick={() => setShowSimulate(false)} className="text-xs text-slate-400 hover:text-slate-700">Close</button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <select
              value={simChannelId}
              onChange={(e) => setSimChannelId(e.target.value)}
              className="px-3 py-2 text-xs border border-slate-200 rounded-lg"
            >
              {channelConfigs.length === 0 && <option value="">No connected channels</option>}
              {channelConfigs.map((c) => (
                <option key={c.channel.id} value={c.channel.id}>
                  [{c.channel.platform.toUpperCase()}] {c.channel.display_name || c.channel.username}
                </option>
              ))}
            </select>
            <input
              type="text"
              value={simAuthor}
              onChange={(e) => setSimAuthor(e.target.value)}
              placeholder="Author handle"
              className="px-3 py-2 text-xs border border-slate-200 rounded-lg"
            />
            <input
              type="text"
              value={simPostCaption}
              onChange={(e) => setSimPostCaption(e.target.value)}
              placeholder="Post caption / video title (optional)"
              className="px-3 py-2 text-xs border border-slate-200 rounded-lg"
            />
          </div>
          <textarea
            rows={2}
            value={simCommentText}
            onChange={(e) => setSimCommentText(e.target.value)}
            placeholder="Paste customer comment (e.g., How much does the bootcamp cost and can beginners join?)"
            className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg"
          />
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={busyAction === 'simulate' || !simChannelId}
              className="px-4 py-2 text-xs font-semibold bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50"
            >
              {busyAction === 'simulate' ? 'Running AI Pipeline...' : 'Run Semantic Analysis'}
            </button>
          </div>
        </form>
      )}

      {/* Sub-navigation Tabs */}
      <div className="flex items-center gap-2 border-b border-slate-200">
        <button
          onClick={() => setSubTab('inbox')}
          className={`px-4 py-2.5 text-xs font-semibold border-b-2 transition-colors flex items-center gap-1.5 ${
            subTab === 'inbox' ? 'border-indigo-600 text-indigo-700' : 'border-transparent text-slate-500 hover:text-slate-800'
          }`}
        >
          <MessageCircle className="w-3.5 h-3.5" />
          Comment Inbox & Approvals ({analytics?.pendingApprovals || 0})
        </button>
        <button
          onClick={() => setSubTab('settings')}
          className={`px-4 py-2.5 text-xs font-semibold border-b-2 transition-colors flex items-center gap-1.5 ${
            subTab === 'settings' ? 'border-indigo-600 text-indigo-700' : 'border-transparent text-slate-500 hover:text-slate-800'
          }`}
        >
          <Sliders className="w-3.5 h-3.5" />
          Account Autonomy & Safety
        </button>
        <button
          onClick={() => setSubTab('analytics')}
          className={`px-4 py-2.5 text-xs font-semibold border-b-2 transition-colors flex items-center gap-1.5 ${
            subTab === 'analytics' ? 'border-indigo-600 text-indigo-700' : 'border-transparent text-slate-500 hover:text-slate-800'
          }`}
        >
          <BarChart3 className="w-3.5 h-3.5" />
          Engagement Analytics
        </button>
      </div>

      {/* TAB 1: INBOX & AI RESPONSE PANEL */}
      {subTab === 'inbox' && (
        <div className="space-y-4">
          {/* Filter Bar */}
          <form onSubmit={handleSearchSubmit} className="bg-white border border-slate-200 rounded-xl p-3 flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search comment text, author, post..."
                className="w-full pl-8 pr-3 py-1.5 text-xs border border-slate-200 rounded-lg"
              />
            </div>
            <select value={platformFilter} onChange={(e) => setPlatformFilter(e.target.value)} className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg">
              <option value="all">All Platforms</option>
              <option value="instagram">Instagram</option>
              <option value="facebook">Facebook</option>
              <option value="youtube">YouTube</option>
            </select>
            <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg">
              <option value="all">All Statuses</option>
              <option value="pending_approval">Pending Approval</option>
              <option value="escalated">Escalated</option>
              <option value="published">Published</option>
              <option value="analyzed">Suggested Draft</option>
              <option value="ignored">Ignored</option>
              <option value="skipped">Skipped (Mode 4)</option>
              <option value="deferred">Deferred (retry scheduled)</option>
              <option value="failed">Failed</option>
            </select>
            <select value={sentimentFilter} onChange={(e) => setSentimentFilter(e.target.value)} className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg">
              <option value="all">All Sentiments</option>
              <option value="positive">Positive</option>
              <option value="neutral">Neutral</option>
              <option value="negative">Negative</option>
            </select>
            <select value={intentFilter} onChange={(e) => setIntentFilter(e.target.value)} className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg">
              <option value="all">All Intents</option>
              {ALL_INTENTS.map((it) => (
                <option key={it} value={it}>{it}</option>
              ))}
            </select>
          </form>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Left Comment Queue */}
            <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl overflow-hidden shadow-sm">
              <div className="px-4 py-3 border-b border-slate-100 bg-slate-50 flex items-center justify-between">
                <span className="text-xs font-bold text-slate-700">Comments ({comments.length})</span>
                {loading && <span className="text-[11px] text-slate-400">Refreshing...</span>}
              </div>
              <div className="divide-y divide-slate-100 max-h-[620px] overflow-y-auto">
                {comments.length === 0 ? (
                  <div className="p-8 text-center text-xs text-slate-400">
                    No comments match current filters. Connect an account or click "Analyze Comment" to test.
                  </div>
                ) : (
                  comments.map((item) => (
                    <button
                      key={item.id}
                      onClick={() => setSelectedId(item.id)}
                      className={`w-full text-left p-4 hover:bg-slate-50 transition-colors ${
                        selectedId === item.id ? 'bg-indigo-50/70 border-l-4 border-indigo-600' : ''
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 mb-1.5">
                        <div className="flex items-center gap-1.5">
                          <span className={`text-[10px] font-bold uppercase px-1.5 py-0.5 rounded border ${platformBadge(item.platform)}`}>
                            {item.platform}
                          </span>
                          <span className="text-xs font-semibold text-slate-900 truncate max-w-[140px]">
                            {item.author_name}
                          </span>
                        </div>
                        <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${statusBadge(item.status)}`}>
                          {item.status}
                        </span>
                      </div>
                      <p className="text-xs text-slate-700 line-clamp-2 mb-2">{item.comment_text}</p>
                      <div className="flex flex-wrap items-center gap-2 text-[10px] text-slate-500">
                        {item.intent && (
                          <span className="bg-slate-100 text-slate-700 px-1.5 py-0.5 rounded font-medium">
                            {item.intent}
                          </span>
                        )}
                        {item.confidence !== null && item.confidence !== undefined && (
                          <span>Conf: {Math.round(Number(item.confidence) * 100)}%</span>
                        )}
                        {item.lead_link_id && (
                          <span className="text-emerald-700 font-semibold flex items-center gap-0.5">
                            <UserCheck className="w-3 h-3" /> Lead ({item.lead_score})
                          </span>
                        )}
                      </div>
                    </button>
                  ))
                )}
              </div>
            </div>

            {/* Right Detail & AI Response Panel */}
            <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-5 shadow-sm space-y-4">
              {!detail?.comment ? (
                <div className="h-64 flex items-center justify-center text-xs text-slate-400">
                  Select a comment from the queue to inspect AI reasoning, grounded knowledge, and reply controls.
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-slate-100">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded border ${platformBadge(detail.comment.platform)}`}>
                          {detail.comment.platform}
                        </span>
                        <h3 className="text-sm font-bold text-slate-900">{detail.comment.author_name}</h3>
                        {detail.comment.author_username && (
                          <span className="text-xs text-slate-500">@{detail.comment.author_username}</span>
                        )}
                      </div>
                      <p className="text-[11px] text-slate-500 mt-1">
                        Post: {detail.comment.post_title || detail.comment.post_id || 'Post'}{' '}
                        {detail.comment.post_caption ? `— "${detail.comment.post_caption.slice(0, 120)}"` : ''}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      {detail.comment.status === 'failed' &&
                        detail.events?.filter((event: any) => ['analysis_failed', 'analysis_completed'].includes(event.event_type)).slice(-1)[0]?.event_type === 'analysis_failed' && (
                        <button
                          onClick={handleRetryAnalysis}
                          disabled={busyAction === 'retry_analysis'}
                          className="px-2.5 py-1 text-[11px] font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200 rounded-lg hover:bg-indigo-100 disabled:opacity-50"
                        >
                          {busyAction === 'retry_analysis' ? 'Retrying analysis...' : 'Retry Analysis'}
                        </button>
                      )}
                      {detail.leadLink && (
                        <button
                          onClick={() => onNavigate && onNavigate('crm')}
                          className="px-2.5 py-1 text-[11px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-lg flex items-center gap-1 hover:bg-emerald-100"
                        >
                          <UserCheck className="w-3.5 h-3.5" />
                          CRM Lead (Score {detail.leadLink.lead_score})
                          <ExternalLink className="w-3 h-3" />
                        </button>
                      )}
                      <span className={`text-[11px] font-bold px-2.5 py-1 rounded-full ${statusBadge(detail.comment.status)}`}>
                        {detail.comment.status}
                      </span>
                    </div>
                  </div>

                  {/* Customer Comment Bubble */}
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-3.5">
                    <p className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1">Incoming Comment</p>
                    <p className="text-sm text-slate-900">{detail.comment.comment_text}</p>
                  </div>

                  {/* Agent decision: why a comment was published, skipped, deferred or escalated */}
                  {detail.comment.agent_decision && (
                    <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-700 space-y-1">
                      <div>
                        <span className="font-bold">Agent decision:</span> {detail.comment.agent_decision}
                        {detail.comment.next_attempt_at && detail.comment.status === 'deferred' && (
                          <span> · next attempt {new Date(detail.comment.next_attempt_at).toLocaleString()}</span>
                        )}
                      </div>
                      {(detail.comment.agent_reasons || []).length > 0 && (
                        <div>
                          <span className="font-bold">Reasons:</span> {(detail.comment.agent_reasons || []).join(', ')}
                        </div>
                      )}
                      {detail.comment.last_error && (
                        <div className="text-rose-700">
                          <span className="font-bold">Last error:</span> {detail.comment.last_error}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Semantic Analysis & Grounding Grid */}
                  {detail.analysis && (
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                      <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-100">
                        <div className="text-[10px] text-slate-500 uppercase">Intent</div>
                        <div className="text-xs font-bold text-slate-900">{detail.analysis.intent}</div>
                      </div>
                      <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-100">
                        <div className="text-[10px] text-slate-500 uppercase">Sentiment</div>
                        <div className="text-xs font-bold text-slate-900 capitalize">{detail.analysis.sentiment} ({detail.analysis.language})</div>
                      </div>
                      <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-100">
                        <div className="text-[10px] text-slate-500 uppercase">Confidence</div>
                        <div className="text-xs font-bold text-slate-900">{Math.round(detail.analysis.confidence * 100)}%</div>
                      </div>
                      <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-100">
                        <div className="text-[10px] text-slate-500 uppercase">Risk Level</div>
                        <div className={`text-xs font-bold ${detail.analysis.risk_level === 'HIGH' ? 'text-rose-600' : 'text-slate-900'}`}>
                          {detail.analysis.risk_level}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Escalation / Knowledge Gaps / Grounding Sources */}
                  {detail.analysis?.escalation_reason && (
                    <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-start gap-2">
                      <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
                      <div>
                        <span className="font-bold">Escalation Required:</span> {detail.analysis.escalation_reason}
                      </div>
                    </div>
                  )}

                  {detail.analysis?.knowledge_gaps?.length > 0 && (
                    <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-800 flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                      <div>
                        <span className="font-bold">Missing Knowledge Detected:</span>{' '}
                        {detail.analysis.knowledge_gaps.join(', ')}
                      </div>
                    </div>
                  )}

                  {detail.analysis?.knowledge_sources?.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-600">
                      <BookOpen className="w-3.5 h-3.5 text-indigo-600" />
                      <span className="font-semibold">Grounded Sources:</span>
                      {detail.analysis.knowledge_sources.map((src: string, idx: number) => (
                        <span key={idx} className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-100">
                          {src}
                        </span>
                      ))}
                    </div>
                  )}

                  {/* Draft Editor & Tool Gateway Actions */}
                  {detail.draft && (
                    <div className="space-y-3 pt-2 border-t border-slate-100">
                      <div className="flex items-center justify-between">
                        <label className="text-xs font-bold text-slate-700">AI Reply Draft ({detail.draft.status})</label>
                        {detail.draft.provider_reply_id && (
                          <span className="text-[11px] font-mono text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded">
                            Verified Reply ID: {detail.draft.provider_reply_id}
                          </span>
                        )}
                      </div>
                      <textarea
                        rows={3}
                        disabled={detail.draft.status === 'published'}
                        value={draftEditorText}
                        onChange={(e) => setDraftEditorText(e.target.value)}
                        className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:ring-2 focus:ring-indigo-500 disabled:bg-slate-50"
                      />
                      {detail.draft.status !== 'published' && (
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            onClick={handleApproveAndPublish}
                            disabled={busyAction !== null}
                            className="px-3.5 py-2 text-xs font-semibold bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 flex items-center gap-1.5 disabled:opacity-50"
                          >
                            <Send className="w-3.5 h-3.5" />
                            Approve & Publish Reply
                          </button>
                          <button
                            onClick={handleSaveEdit}
                            disabled={busyAction !== null}
                            className="px-3 py-2 text-xs font-semibold bg-white border border-slate-200 text-slate-700 rounded-lg hover:bg-slate-50"
                          >
                            Save Draft Edit
                          </button>
                          <button
                            onClick={handleEscalateDraft}
                            disabled={busyAction !== null}
                            className="px-3 py-2 text-xs font-semibold bg-amber-50 border border-amber-200 text-amber-800 rounded-lg hover:bg-amber-100 flex items-center gap-1"
                          >
                            <ShieldAlert className="w-3.5 h-3.5" />
                            Escalate
                          </button>
                          <button
                            onClick={handleRejectDraft}
                            disabled={busyAction !== null}
                            className="px-3 py-2 text-xs font-semibold bg-rose-50 border border-rose-200 text-rose-700 rounded-lg hover:bg-rose-100 flex items-center gap-1"
                          >
                            <XCircle className="w-3.5 h-3.5" />
                            Reject
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Audit Timeline */}
                  {detail.events?.length > 0 && (
                    <div className="pt-3 border-t border-slate-100">
                      <h4 className="text-[11px] font-bold uppercase text-slate-500 mb-2">Audit & Execution Timeline</h4>
                      <div className="space-y-1.5 max-h-36 overflow-y-auto">
                        {detail.events.map((ev: any) => (
                          <div key={ev.id} className="text-[11px] text-slate-600 flex items-center justify-between">
                            <span>
                              <span className="font-mono font-semibold text-slate-800">{ev.event_type}</span> — {ev.message}
                            </span>
                            <span className="text-slate-400 text-[10px]">
                              {new Date(ev.created_at).toLocaleTimeString()}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: ACCOUNT SETTINGS & AUTONOMY */}
      {subTab === 'settings' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-4 space-y-2">
            {channelConfigs.length === 0 ? (
              <div className="bg-white border border-slate-200 rounded-xl p-5 text-xs text-slate-500">
                No Instagram, Facebook, or YouTube channels connected yet.
              </div>
            ) : (
              channelConfigs.map(({ channel, settings }) => (
                <div
                  key={channel.id}
                  onClick={() => {
                    setActiveSettingsChannelId(channel.id);
                    setSettingsForm(settings);
                  }}
                  className={`cursor-pointer bg-white border rounded-xl p-4 transition-all ${
                    activeSettingsChannelId === channel.id ? 'border-indigo-500 ring-1 ring-indigo-500' : 'border-slate-200 hover:border-slate-300'
                  }`}
                >
                  <div className="flex items-center justify-between mb-1.5">
                    <span className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded border ${platformBadge(channel.platform)}`}>
                      {channel.platform}
                    </span>
                    <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${MODE_LABELS[settings.autonomy_mode].badge}`}>
                      {settings.autonomy_mode}
                    </span>
                  </div>
                  <div className="text-sm font-bold text-slate-900">{channel.display_name || channel.username || channel.id}</div>
                  <div className="mt-2 flex items-center justify-between">
                    <span className="text-[11px] text-slate-500">
                      Threshold: {Math.round(settings.confidence_threshold * 100)}% • Cap: {settings.max_daily_replies}/day
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleToggleEmergencyPause(channel.id, !settings.emergency_paused);
                      }}
                      className={`text-[10px] font-bold px-2 py-1 rounded flex items-center gap-1 ${
                        settings.emergency_paused
                          ? 'bg-emerald-100 text-emerald-800'
                          : 'bg-rose-100 text-rose-700'
                      }`}
                    >
                      {settings.emergency_paused ? <PlayCircle className="w-3 h-3" /> : <PauseCircle className="w-3 h-3" />}
                      {settings.emergency_paused ? 'Resume' : 'Pause'}
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="lg:col-span-8 bg-white border border-slate-200 rounded-xl p-5 space-y-5">
            {!settingsForm ? (
              <div className="text-xs text-slate-400">Select an account on the left to configure agent autonomy and safety controls.</div>
            ) : (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {(['disabled', 'suggestions_only', 'approval_required', 'autonomous'] as CommentAutonomyMode[]).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setSettingsForm({ ...settingsForm, autonomy_mode: mode })}
                      className={`text-left p-3.5 rounded-xl border transition-all ${
                        settingsForm.autonomy_mode === mode
                          ? 'border-indigo-600 bg-indigo-50/70'
                          : 'border-slate-200 hover:border-slate-300'
                      }`}
                    >
                      <div className="text-xs font-bold text-slate-900">{MODE_LABELS[mode].title}</div>
                      <div className="text-[11px] text-slate-600 mt-1">{MODE_LABELS[mode].desc}</div>
                    </button>
                  ))}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  <div>
                    <label className="block text-[11px] font-bold text-slate-600 mb-1">
                      Confidence Threshold ({Math.round(settingsForm.confidence_threshold * 100)}%)
                    </label>
                    <input
                      type="range"
                      min={0.5}
                      max={0.99}
                      step={0.01}
                      value={settingsForm.confidence_threshold}
                      onChange={(e) => setSettingsForm({ ...settingsForm, confidence_threshold: Number(e.target.value) })}
                      className="w-full"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-slate-600 mb-1">Max Daily Replies</label>
                    <input
                      type="number"
                      min={0}
                      max={500}
                      value={settingsForm.max_daily_replies}
                      onChange={(e) => setSettingsForm({ ...settingsForm, max_daily_replies: Number(e.target.value) })}
                      className="w-full px-3 py-1.5 text-xs border border-slate-200 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-slate-600 mb-1">Cooldown / User (sec)</label>
                    <input
                      type="number"
                      min={0}
                      max={86400}
                      value={settingsForm.reply_cooldown_seconds}
                      onChange={(e) => setSettingsForm({ ...settingsForm, reply_cooldown_seconds: Number(e.target.value) })}
                      className="w-full px-3 py-1.5 text-xs border border-slate-200 rounded-lg"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-[11px] font-bold text-slate-600 mb-1">
                      Mode 4: only reply to comments newer than (hours)
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={720}
                      value={settingsForm.max_comment_age_hours ?? 72}
                      onChange={(e) => setSettingsForm({ ...settingsForm, max_comment_age_hours: Number(e.target.value) })}
                      className="w-full px-3 py-1.5 text-xs border border-slate-200 rounded-lg"
                    />
                  </div>
                  <label className="flex items-start gap-2 text-[11px] text-slate-700 pt-5">
                    <input
                      type="checkbox"
                      checked={settingsForm.escalation_rules?.alwaysEscalateMissingKnowledge !== false}
                      onChange={(e) =>
                        setSettingsForm({
                          ...settingsForm,
                          escalation_rules: { ...settingsForm.escalation_rules, alwaysEscalateMissingKnowledge: e.target.checked }
                        })
                      }
                    />
                    <span>
                      <span className="font-bold">Escalate when the Knowledge Hub lacks an answer.</span> Turn off to let
                      Mode 4 reply to low-risk comments without the missing fact (invented prices, links and promises are
                      still blocked).
                    </span>
                  </label>
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-slate-600 mb-1">Channel Brand Voice & Tone</label>
                  <input
                    type="text"
                    value={settingsForm.brand_voice || ''}
                    onChange={(e) => setSettingsForm({ ...settingsForm, brand_voice: e.target.value })}
                    placeholder="e.g., Warm, practical coding mentor; concise and helpful"
                    className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-slate-600 mb-1.5">Allowed Intents for Autonomous Reply</label>
                  <div className="flex flex-wrap gap-1.5">
                    {ALL_INTENTS.filter((i) => !['refund_request', 'complaint', 'spam', 'irrelevant_content'].includes(i)).map((intent) => {
                      const active = settingsForm.allowed_intents.includes(intent);
                      return (
                        <button
                          key={intent}
                          type="button"
                          onClick={() => {
                            const next = active
                              ? settingsForm.allowed_intents.filter((x) => x !== intent)
                              : [...settingsForm.allowed_intents, intent];
                            setSettingsForm({ ...settingsForm, allowed_intents: next });
                          }}
                          className={`px-2.5 py-1 text-[11px] rounded-lg border font-medium ${
                            active ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-slate-600 border-slate-200'
                          }`}
                        >
                          {intent}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex justify-end pt-2 border-t border-slate-100">
                  <button
                    type="button"
                    onClick={handleSaveSettings}
                    disabled={busyAction === 'save_settings'}
                    className="px-4 py-2 text-xs font-semibold bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50"
                  >
                    {busyAction === 'save_settings' ? 'Saving...' : 'Save Account Settings'}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: ANALYTICS */}
      {subTab === 'analytics' && analytics && (
        <div className="space-y-5">
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            {[
              { label: 'Total Comments', value: analytics.totalComments },
              { label: 'Verified Published Replies', value: analytics.publishedReplies },
              { label: 'Pending Approvals', value: analytics.pendingApprovals },
              { label: 'Escalated', value: analytics.escalated },
              { label: 'Qualified CRM Leads', value: analytics.qualifiedLeads },
              { label: 'Auto-Published (Mode 4)', value: analytics.autonomousPublished ?? 0 },
              { label: 'Skipped (Mode 4)', value: analytics.skipped ?? 0 },
              { label: 'Deferred (retry scheduled)', value: analytics.deferred ?? 0 },
              { label: 'Failed', value: analytics.failed }
            ].map((kpi) => (
              <div key={kpi.label} className="bg-white border border-slate-200 rounded-xl p-4 shadow-sm">
                <div className="text-[11px] font-semibold text-slate-500">{kpi.label}</div>
                <div className="text-2xl font-bold text-slate-900 mt-1">{kpi.value}</div>
              </div>
            ))}
          </div>

          {(analytics.channelHealth || []).length > 0 && (
            <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2">
              <h4 className="text-xs font-bold uppercase text-slate-600">Automatic Comment Sync (worker)</h4>
              {(analytics.channelHealth || []).map((h) => (
                <div key={h.channel_id} className="flex flex-wrap items-center justify-between gap-2 text-xs py-1.5 border-b border-slate-50">
                  <span className="font-medium">
                    <span className="capitalize">{h.platform}</span> · {h.display_name || h.channel_id} · {h.autonomy_mode}
                    {h.emergency_paused ? ' · paused' : ''}
                  </span>
                  <span className={h.last_sync_status === 'error' ? 'text-rose-700' : 'text-slate-600'}>
                    {h.last_synced_at
                      ? `Last sync ${new Date(h.last_synced_at).toLocaleString()} (${h.last_sync_status}${
                          h.last_sync_stats?.fetched !== undefined ? `, ${h.last_sync_stats.fetched} fetched, ${h.last_sync_stats.published || 0} published` : ''
                        })`
                      : 'Never synced: is the worker running (npm run worker)?'}
                    {h.last_sync_error ? ` · ${h.last_sync_error}` : ''}
                  </span>
                </div>
              ))}
            </div>
          )}

          {(analytics.topSkipReasons || []).length > 0 && (
            <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2">
              <h4 className="text-xs font-bold uppercase text-slate-600">Why comments were not auto-published</h4>
              {(analytics.topSkipReasons || []).map((r) => (
                <div key={r.reason} className="flex items-center justify-between text-xs py-1 border-b border-slate-50">
                  <span className="font-medium">{r.reason}</span>
                  <span className="font-bold">{r.count}</span>
                </div>
              ))}
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2">
              <h4 className="text-xs font-bold uppercase text-slate-600">By Platform</h4>
              {analytics.byPlatform.length === 0 ? (
                <div className="text-xs text-slate-400">No comment volume yet.</div>
              ) : (
                analytics.byPlatform.map((p) => (
                  <div key={p.platform} className="flex items-center justify-between text-xs py-1 border-b border-slate-50">
                    <span className="capitalize font-medium">{p.platform}</span>
                    <span className="font-bold">{p.count}</span>
                  </div>
                ))
              )}
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2">
              <h4 className="text-xs font-bold uppercase text-slate-600">Top Intents</h4>
              {analytics.byIntent.length === 0 ? (
                <div className="text-xs text-slate-400">No analyzed intents yet.</div>
              ) : (
                analytics.byIntent.slice(0, 6).map((i) => (
                  <div key={i.intent} className="flex items-center justify-between text-xs py-1 border-b border-slate-50">
                    <span className="font-medium">{i.intent}</span>
                    <span className="font-bold">{i.count}</span>
                  </div>
                ))
              )}
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2">
              <h4 className="text-xs font-bold uppercase text-slate-600">Detected Knowledge Gaps</h4>
              {analytics.topKnowledgeGaps.length === 0 ? (
                <div className="text-xs text-slate-400 flex items-center gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" /> No recurring KB gaps detected.
                </div>
              ) : (
                analytics.topKnowledgeGaps.map((g) => (
                  <div key={g.gap} className="flex items-center justify-between text-xs py-1 border-b border-slate-50">
                    <span className="text-amber-800 font-medium">{g.gap}</span>
                    <span className="font-bold">{g.count}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
