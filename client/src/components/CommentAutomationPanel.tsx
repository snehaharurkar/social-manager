import React, { useEffect, useState } from 'react';
import {
  Sparkles,
  Link2,
  Bot,
  RefreshCw,
  Plus,
  Trash2,
  Edit3,
  CheckCircle2,
  AlertTriangle,
  Play,
  ShieldCheck,
  Database,
  Send,
  MessageSquare,
  PauseCircle,
  Loader2,
  RotateCw
} from 'lucide-react';
import { api } from '../api';
import type {
  CommentAgentChannelSettings,
  CommentAutomationRule,
  CommentAutomationTestResult,
  CommentAutonomyMode,
  PlatformCommentCapability,
  SocialCommentItem
} from '../types';
import type { KnowledgeSource } from '../knowledgeTypes';

interface ChannelCapabilityItem {
  id: string;
  platform: string;
  display_name: string;
  username?: string | null;
  status: string;
  capabilities: PlatformCommentCapability;
  settings?: CommentAgentChannelSettings;
}

interface PostOption {
  id: string;
  channel_id: string;
  platform: string;
  title?: string | null;
  content?: string | null;
  published_url?: string | null;
  status: string;
}

const RULE_INTENTS = [
  { id: 'link_request', label: 'Link / URL Request' },
  { id: 'purchase_intent', label: 'Purchase / Buy Intent' },
  { id: 'enrolment_intent', label: 'Enrolment / Signup Intent' },
  { id: 'pricing_enquiry', label: 'Pricing Question' },
  { id: 'product_enquiry', label: 'Product Question' },
  { id: 'course_enquiry', label: 'Course / Offer Question' },
  { id: 'curriculum_enquiry', label: 'Details / Breakdown' },
  { id: 'general_question', label: 'General Question' }
];

export const CommentAutomationPanel: React.FC<{ onRefreshParent?: () => void }> = ({
  onRefreshParent
}) => {
  const [subSection, setSubSection] = useState<'rules' | 'accounts' | 'tester' | 'history'>('rules');
  const [loading, setLoading] = useState(true);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [channels, setChannels] = useState<ChannelCapabilityItem[]>([]);
  const [posts, setPosts] = useState<PostOption[]>([]);
  const [rules, setRules] = useState<CommentAutomationRule[]>([]);
  const [knowledgeSources, setKnowledgeSources] = useState<KnowledgeSource[]>([]);
  const [comments, setComments] = useState<SocialCommentItem[]>([]);

  // Per-account settings draft map
  const [settingsByChannel, setSettingsByChannel] = useState<Record<string, CommentAgentChannelSettings>>({});
  const [savingChannelId, setSavingChannelId] = useState<string | null>(null);
  const [syncingChannelId, setSyncingChannelId] = useState<string | null>(null);

  // Rule Builder Form State
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [ruleName, setRuleName] = useState('');
  const [ruleType, setRuleType] = useState<'link_automation' | 'ai_reply'>('link_automation');
  const [ruleEnabled, setRuleEnabled] = useState(true);
  const [selectedChannelIds, setSelectedChannelIds] = useState<string[]>([]);
  const [postScope, setPostScope] = useState<'all' | 'specific'>('all');
  const [selectedPostIds, setSelectedPostIds] = useState<string[]>([]);
  const [triggerPhrasesText, setTriggerPhrasesText] = useState('send me the link, i want this, where can i buy, link please');
  const [triggerIntents, setTriggerIntents] = useState<string[]>(['link_request', 'purchase_intent']);
  const [destinationUrl, setDestinationUrl] = useState('');
  const [replyTemplate, setReplyTemplate] = useState('Hi {name}! Here is the link you asked for: {url}');
  const [deliveryMode, setDeliveryMode] = useState<'public_reply' | 'private_dm' | 'dm_with_public_fallback'>('public_reply');
  const [autonomyMode, setAutonomyMode] = useState<'approval_required' | 'autonomous'>('autonomous');
  const [selectedSourceIds, setSelectedSourceIds] = useState<string[]>([]);
  const [savingRule, setSavingRule] = useState(false);

  // Tester State
  const [testComment, setTestComment] = useState('Send me the link please!');
  const [testChannelId, setTestChannelId] = useState('');
  const [testPostContext, setTestPostContext] = useState('');
  const [testingRule, setTestingRule] = useState(false);
  const [testResult, setTestResult] = useState<CommentAutomationTestResult | null>(null);

  // History Actions
  const [busyCommentId, setBusyCommentId] = useState<string | null>(null);

  const loadData = async () => {
    setLoading(true);
    try {
      const [capData, settingsItems, ruleList, kbList, commentList] = await Promise.all([
        api.getCommentAutomationCapabilities().catch(() => ({ channels: [], posts: [] })),
        api.getCommentAgentSettings().catch(() => []),
        api.getCommentAutomationRules().catch(() => []),
        api.getKnowledgeSources({ limit: 50 }).catch(() => ({ sources: [] })),
        api.getCommentEngagementComments({ limit: 40 }).catch(() => [])
      ]);

      const mergedChannels: ChannelCapabilityItem[] = (capData.channels || []).map((ch: any) => {
        const match = settingsItems.find((item: any) => item.channel?.id === ch.id);
        return {
          ...ch,
          settings: match?.settings
        };
      });

      const nextSettingsMap: Record<string, CommentAgentChannelSettings> = {};
      for (const ch of mergedChannels) {
        if (ch.settings) nextSettingsMap[ch.id] = ch.settings;
      }

      setChannels(mergedChannels);
      setSettingsByChannel(nextSettingsMap);
      setPosts(capData.posts || []);
      setRules(ruleList || []);
      setKnowledgeSources((kbList?.sources || []).filter((s: KnowledgeSource) => s.ingestion_status === 'ready'));
      setComments(commentList || []);

      if (!testChannelId && mergedChannels.length > 0) {
        setTestChannelId(mergedChannels[0].id);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  const resetForm = () => {
    setEditingRuleId(null);
    setRuleName('');
    setRuleType('link_automation');
    setRuleEnabled(true);
    setSelectedChannelIds([]);
    setPostScope('all');
    setSelectedPostIds([]);
    setTriggerPhrasesText('send me the link, i want this, where can i buy, link please');
    setTriggerIntents(['link_request', 'purchase_intent']);
    setDestinationUrl('');
    setReplyTemplate('Hi {name}! Here is the link you asked for: {url}');
    setDeliveryMode('public_reply');
    setAutonomyMode('autonomous');
    setSelectedSourceIds([]);
  };

  const handleEditRule = (rule: CommentAutomationRule) => {
    setEditingRuleId(rule.id);
    setRuleName(rule.name);
    setRuleType(rule.rule_type);
    setRuleEnabled(rule.enabled);
    setSelectedChannelIds(rule.channel_ids || []);
    setPostScope(rule.post_scope || 'all');
    setSelectedPostIds(rule.post_ids || []);
    setTriggerPhrasesText((rule.trigger_phrases || []).join(', '));
    setTriggerIntents(rule.trigger_intents || []);
    setDestinationUrl(rule.destination_url || '');
    setReplyTemplate(
      rule.reply_template ||
      (rule.rule_type === 'link_automation'
        ? 'Hi {name}! Here is the link you asked for: {url}'
        : '')
    );
    setDeliveryMode(rule.delivery_mode || 'public_reply');
    setAutonomyMode(rule.autonomy_mode || 'approval_required');
    setSelectedSourceIds(rule.knowledge_source_ids || []);
    setSubSection('rules');
  };

  const handleSaveRule = async (e: React.FormEvent) => {
    e.preventDefault();
    setBanner(null);
    setSavingRule(true);

    try {
      const payload = {
        name: ruleName.trim(),
        enabled: ruleEnabled,
        rule_type: ruleType,
        channel_ids: selectedChannelIds,
        post_scope: postScope,
        post_ids: postScope === 'specific' ? selectedPostIds : [],
        trigger_phrases: triggerPhrasesText
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        trigger_intents: triggerIntents,
        destination_url: ruleType === 'link_automation' ? destinationUrl.trim() : null,
        reply_template: replyTemplate.trim() || null,
        delivery_mode: deliveryMode,
        autonomy_mode: autonomyMode,
        knowledge_source_ids: selectedSourceIds
      };

      if (editingRuleId) {
        await api.updateCommentAutomationRule(editingRuleId, payload);
        setBanner({ type: 'ok', text: `Updated rule "${payload.name}".` });
      } else {
        await api.createCommentAutomationRule(payload);
        setBanner({ type: 'ok', text: `Created comment automation rule "${payload.name}".` });
      }
      resetForm();
      await loadData();
      if (onRefreshParent) onRefreshParent();
    } catch (err: any) {
      setBanner({ type: 'err', text: err.message || 'Failed to save comment automation rule.' });
    } finally {
      setSavingRule(false);
    }
  };

  const handleToggleRule = async (rule: CommentAutomationRule) => {
    setBanner(null);
    try {
      await api.updateCommentAutomationRule(rule.id, { enabled: !rule.enabled });
      await loadData();
    } catch (err: any) {
      setBanner({ type: 'err', text: err.message || 'Failed to toggle rule.' });
    }
  };

  const handleDeleteRule = async (rule: CommentAutomationRule) => {
    if (!confirm(`Delete comment automation rule "${rule.name}"?`)) return;
    try {
      await api.deleteCommentAutomationRule(rule.id);
      if (editingRuleId === rule.id) resetForm();
      await loadData();
    } catch (err: any) {
      setBanner({ type: 'err', text: err.message || 'Failed to delete rule.' });
    }
  };

  const handleTestDraftOrWorkspace = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!testComment.trim()) return;
    setTestingRule(true);
    setBanner(null);
    try {
      const candidateRule = ruleName.trim() || destinationUrl.trim() || ruleType === 'ai_reply'
        ? {
            id: editingRuleId || 'draft-preview',
            name: ruleName.trim() || 'Unsaved Rule Preview',
            enabled: true,
            rule_type: ruleType,
            channel_ids: selectedChannelIds,
            post_scope: postScope,
            post_ids: postScope === 'specific' ? selectedPostIds : [],
            trigger_phrases: triggerPhrasesText.split(',').map((s) => s.trim()).filter(Boolean),
            trigger_intents: triggerIntents,
            destination_url: ruleType === 'link_automation' ? destinationUrl.trim() || null : null,
            reply_template: replyTemplate.trim() || null,
            delivery_mode: deliveryMode,
            autonomy_mode: autonomyMode,
            knowledge_source_ids: selectedSourceIds
          }
        : undefined;

      const res = await api.testCommentAutomationRule({
        comment_text: testComment.trim(),
        channel_id: testChannelId || undefined,
        post_caption: testPostContext.trim() || undefined,
        rule: candidateRule
      });
      setTestResult(res);
    } catch (err: any) {
      setBanner({ type: 'err', text: err.message || 'Failed to test comment automation rule.' });
    } finally {
      setTestingRule(false);
    }
  };

  const handleUpdateAccountSettings = async (channelId: string, patch?: Partial<CommentAgentChannelSettings>) => {
    const current = settingsByChannel[channelId];
    if (!current) return;
    const merged = { ...current, ...patch };
    setSavingChannelId(channelId);
    setBanner(null);
    try {
      await api.updateCommentAgentSettings(channelId, merged);
      setSettingsByChannel((prev) => ({ ...prev, [channelId]: merged }));
      setBanner({ type: 'ok', text: 'Updated account monitoring & reply policy.' });
      await loadData();
    } catch (err: any) {
      setBanner({ type: 'err', text: err.message || 'Failed to update account settings.' });
    } finally {
      setSavingChannelId(null);
    }
  };

  const handleSyncChannelNow = async (channelId: string) => {
    setSyncingChannelId(channelId);
    setBanner(null);
    try {
      const res = await api.syncCommentChannel(channelId);
      setBanner({
        type: 'ok',
        text: `Synced ${res?.synced || 0} comment(s); processed ${res?.processed || 0}.`
      });
      await loadData();
      if (onRefreshParent) onRefreshParent();
    } catch (err: any) {
      setBanner({ type: 'err', text: err.message || 'Comment sync failed.' });
    } finally {
      setSyncingChannelId(null);
    }
  };

  const handleApproveDraft = async (draftId: string) => {
    setBusyCommentId(draftId);
    setBanner(null);
    try {
      const res = await api.approveCommentDraft(draftId);
      setBanner({
        type: res?.success ? 'ok' : 'err',
        text: res?.success ? 'Published verified comment reply.' : (res?.error || 'Publish failed.')
      });
      await loadData();
    } catch (err: any) {
      setBanner({ type: 'err', text: err.message || 'Failed to publish draft.' });
    } finally {
      setBusyCommentId(null);
    }
  };

  const selectedChannelsForWarning = selectedChannelIds.length > 0
    ? channels.filter((c) => selectedChannelIds.includes(c.id))
    : channels;

  const dmWarnings = deliveryMode !== 'public_reply'
    ? selectedChannelsForWarning.filter((c) => !c.capabilities?.privateDm)
    : [];

  return (
    <div className="space-y-5">
      {/* Sub-navigation inside Comment Automation */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-white border border-slate-200/90 rounded-2xl p-4 shadow-xs">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center">
            <Sparkles className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-slate-900">AI Comment Monitoring, Link Delivery &amp; Autonomous Replies</h3>
            <p className="text-[11px] text-slate-500">
              Detect intent semantically, deliver configured links automatically, and answer questions from Knowledge Hub.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1 bg-slate-100 p-1 rounded-xl text-xs font-semibold">
          {[
            { id: 'rules', label: `Rules & Link Triggers (${rules.length})` },
            { id: 'accounts', label: `Account Monitoring (${channels.length})` },
            { id: 'tester', label: 'Test Before Activating' },
            { id: 'history', label: `History & Status (${comments.length})` }
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSubSection(tab.id as any)}
              className={`px-3 py-1.5 rounded-lg transition ${
                subSection === tab.id
                  ? 'bg-white text-indigo-700 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {banner && (
        <div className={`p-3 rounded-xl text-xs font-medium flex items-center justify-between border ${
          banner.type === 'ok'
            ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
            : 'bg-rose-50 border-rose-200 text-rose-800'
        }`}>
          <span className="flex items-center gap-2">
            {banner.type === 'ok' ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />}
            {banner.text}
          </span>
          <button onClick={() => setBanner(null)} className="text-xs font-bold opacity-70 hover:opacity-100">Dismiss</button>
        </div>
      )}

      {loading ? (
        <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center text-xs text-slate-400">
          Loading comment automation configuration...
        </div>
      ) : (
        <>
          {/* SECTION 1: RULES & LINK TRIGGERS */}
          {subSection === 'rules' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              {/* Rule Form */}
              <form
                onSubmit={handleSaveRule}
                className="lg:col-span-6 bg-white border border-slate-200/90 rounded-2xl p-5 shadow-xs space-y-4"
              >
                <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                  <h4 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                    {ruleType === 'link_automation' ? (
                      <Link2 className="w-4 h-4 text-indigo-600" />
                    ) : (
                      <Bot className="w-4 h-4 text-indigo-600" />
                    )}
                    {editingRuleId ? 'Edit Comment Automation Rule' : 'New Comment Automation Rule'}
                  </h4>
                  {editingRuleId && (
                    <button
                      type="button"
                      onClick={resetForm}
                      className="text-xs text-slate-500 hover:text-slate-800 font-semibold"
                    >
                      Cancel Edit
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">Rule Name *</label>
                    <input
                      type="text"
                      required
                      value={ruleName}
                      onChange={(e) => setRuleName(e.target.value)}
                      placeholder="e.g. Send Course Link on Comment"
                      className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">Automation Type</label>
                    <select
                      aria-label="Automation Type"
                      value={ruleType}
                      onChange={(e) => {
                        const next = e.target.value as 'link_automation' | 'ai_reply';
                        setRuleType(next);
                        if (next === 'ai_reply') {
                          setTriggerIntents(['pricing_enquiry', 'product_enquiry', 'course_enquiry', 'general_question']);
                        } else {
                          setTriggerIntents(['link_request', 'purchase_intent']);
                        }
                      }}
                      className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl"
                    >
                      <option value="link_automation">Link Automation (URL + Template)</option>
                      <option value="ai_reply">Autonomous LLM Reply (Knowledge Hub)</option>
                    </select>
                  </div>
                </div>

                {/* Connected Accounts Selector */}
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                    Connected Social Accounts ({selectedChannelIds.length === 0 ? 'All Eligible Accounts' : `${selectedChannelIds.length} selected`})
                  </label>
                  {channels.length === 0 ? (
                    <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-xl p-2.5">
                      No YouTube, Instagram, or Facebook accounts connected yet. Connect one in Connected Accounts.
                    </p>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {channels.map((ch) => {
                        const active = selectedChannelIds.includes(ch.id);
                        return (
                          <button
                            key={ch.id}
                            type="button"
                            onClick={() =>
                              setSelectedChannelIds((prev) =>
                                prev.includes(ch.id) ? prev.filter((id) => id !== ch.id) : [...prev, ch.id]
                              )
                            }
                            className={`px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition ${
                              active
                                ? 'bg-indigo-50 border-indigo-400 text-indigo-800'
                                : 'bg-white border-slate-200 text-slate-600 hover:border-slate-300'
                            }`}
                          >
                            {ch.display_name} ({ch.platform})
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Post Scope Selector */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-semibold text-slate-700">Target Posts</label>
                    <div className="flex items-center gap-2 text-xs">
                      <button
                        type="button"
                        onClick={() => setPostScope('all')}
                        className={`px-2.5 py-1 rounded-lg font-semibold ${
                          postScope === 'all' ? 'bg-indigo-100 text-indigo-800' : 'bg-slate-100 text-slate-600'
                        }`}
                      >
                        All Eligible Posts
                      </button>
                      <button
                        type="button"
                        onClick={() => setPostScope('specific')}
                        className={`px-2.5 py-1 rounded-lg font-semibold ${
                          postScope === 'specific' ? 'bg-indigo-100 text-indigo-800' : 'bg-slate-100 text-slate-600'
                        }`}
                      >
                        Specific Posts
                      </button>
                    </div>
                  </div>
                  {postScope === 'specific' && (
                    <div className="max-h-28 overflow-y-auto border border-slate-200 rounded-xl p-2 space-y-1 bg-slate-50">
                      {posts.length === 0 ? (
                        <p className="text-[11px] text-slate-400">No published or scheduled posts found.</p>
                      ) : (
                        posts.map((p) => {
                          const checked = selectedPostIds.includes(p.id);
                          return (
                            <label key={p.id} className="flex items-center gap-2 text-[11px] text-slate-700 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() =>
                                  setSelectedPostIds((prev) =>
                                    prev.includes(p.id) ? prev.filter((id) => id !== p.id) : [...prev, p.id]
                                  )
                                }
                              />
                              <span className="uppercase font-bold text-[10px] text-slate-400">{p.platform}</span>
                              <span className="truncate">{p.title || p.content || `Post #${p.id}`}</span>
                            </label>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>

                {/* Trigger Intents & Phrases */}
                <div className="space-y-2">
                  <label className="block text-xs font-semibold text-slate-700">LLM Detected Intents</label>
                  <div className="flex flex-wrap gap-1.5">
                    {RULE_INTENTS.map((item) => {
                      const active = triggerIntents.includes(item.id);
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() =>
                            setTriggerIntents((prev) =>
                              prev.includes(item.id) ? prev.filter((id) => id !== item.id) : [...prev, item.id]
                            )
                          }
                          className={`px-2 py-1 rounded-md border text-[11px] font-medium transition ${
                            active
                              ? 'bg-indigo-600 text-white border-indigo-600'
                              : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                          }`}
                        >
                          {item.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {ruleType === 'link_automation' ? (
                  <>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Trigger Phrases (comma-separated, paired with semantic intent detection)
                      </label>
                      <input
                        type="text"
                        value={triggerPhrasesText}
                        onChange={(e) => setTriggerPhrasesText(e.target.value)}
                        placeholder="send me the link, i want this, where can i buy, price?"
                        className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">Destination URL *</label>
                      <input
                        type="url"
                        required
                        value={destinationUrl}
                        onChange={(e) => setDestinationUrl(e.target.value)}
                        placeholder="https://yourdomain.com/offer"
                        className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Response Message Template (supports {'{name}'} and {'{url}'})
                      </label>
                      <textarea
                        rows={2}
                        value={replyTemplate}
                        onChange={(e) => setReplyTemplate(e.target.value)}
                        className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl"
                      />
                    </div>
                  </>
                ) : (
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1.5 flex items-center gap-1.5">
                      <Database className="w-3.5 h-3.5 text-indigo-600" />
                      Knowledge Hub Sources ({selectedSourceIds.length === 0 ? 'All Active Sources' : `${selectedSourceIds.length} scoped`})
                    </label>
                    {knowledgeSources.length === 0 ? (
                      <p className="text-[11px] text-slate-500 bg-slate-50 border border-slate-200 rounded-xl p-2.5">
                        No ready Knowledge Hub documents uploaded yet — the LLM will use Business Knowledge Base entries and post context, and respond honestly when facts are missing.
                      </p>
                    ) : (
                      <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                        {knowledgeSources.map((src) => {
                          const selected = selectedSourceIds.includes(src.id);
                          return (
                            <button
                              key={src.id}
                              type="button"
                              onClick={() =>
                                setSelectedSourceIds((prev) =>
                                  prev.includes(src.id) ? prev.filter((id) => id !== src.id) : [...prev, src.id]
                                )
                              }
                              className={`px-2.5 py-1 rounded-lg border text-[11px] font-medium ${
                                selected
                                  ? 'bg-emerald-50 border-emerald-400 text-emerald-800'
                                  : 'bg-white border-slate-200 text-slate-600'
                              }`}
                            >
                              {src.source_name}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {/* Delivery Channel & Autonomy Mode */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">Reply Delivery Channel</label>
                    <select
                      aria-label="Reply Delivery Channel"
                      value={deliveryMode}
                      onChange={(e) => setDeliveryMode(e.target.value as any)}
                      className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl"
                    >
                      <option value="public_reply">Public Comment Reply</option>
                      <option value="dm_with_public_fallback">Private DM (Fallback to Public Reply)</option>
                      <option value="private_dm">Private DM Only (Strict)</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">Execution Mode</label>
                    <select
                      aria-label="Execution Mode"
                      value={autonomyMode}
                      onChange={(e) => setAutonomyMode(e.target.value as any)}
                      className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl"
                    >
                      <option value="autonomous">Autonomous (Auto-Send Safely)</option>
                      <option value="approval_required">Require Human Approval</option>
                    </select>
                  </div>
                </div>

                {dmWarnings.length > 0 && (
                  <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-xl text-[11px] text-amber-800 space-y-1">
                    <div className="font-bold flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      Platform Private DM Capability Notice
                    </div>
                    {dmWarnings.map((w) => (
                      <p key={w.id}>
                        <strong>{w.display_name}</strong>: {w.capabilities.privateDmReason}
                      </p>
                    ))}
                  </div>
                )}

                <div className="flex items-center justify-between pt-2 border-t border-slate-100">
                  <button
                    type="button"
                    onClick={() => {
                      setSubSection('tester');
                      handleTestDraftOrWorkspace();
                    }}
                    className="px-3 py-2 rounded-xl border border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 text-xs font-semibold flex items-center gap-1.5"
                  >
                    <Play className="w-3.5 h-3.5" /> Test Rule
                  </button>
                  <button
                    type="submit"
                    disabled={savingRule}
                    className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
                  >
                    {savingRule ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
                    {editingRuleId ? 'Update Rule' : 'Save Rule'}
                  </button>
                </div>
              </form>

              {/* Saved Rules List */}
              <div className="lg:col-span-6 space-y-3">
                <div className="bg-white border border-slate-200/90 rounded-2xl p-5 shadow-xs space-y-3">
                  <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                    <h4 className="text-sm font-bold text-slate-900">Active &amp; Saved Comment Rules</h4>
                    <span className="text-[11px] text-slate-500 font-mono">{rules.length} rules</span>
                  </div>

                  {rules.length === 0 ? (
                    <div className="py-10 text-center text-xs text-slate-400">
                      No comment automation rules configured yet. Create a Link Automation or Autonomous AI Reply rule on the left.
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {rules.map((rule) => (
                        <div key={rule.id} className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/70 space-y-2">
                          <div className="flex items-start justify-between gap-2">
                            <div>
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="text-xs font-bold text-slate-900">{rule.name}</span>
                                <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                  rule.rule_type === 'link_automation'
                                    ? 'bg-indigo-100 text-indigo-800'
                                    : 'bg-emerald-100 text-emerald-800'
                                }`}>
                                  {rule.rule_type === 'link_automation' ? 'Link Rule' : 'AI Reply'}
                                </span>
                                <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                  rule.autonomy_mode === 'autonomous'
                                    ? 'bg-violet-100 text-violet-800'
                                    : 'bg-amber-100 text-amber-800'
                                }`}>
                                  {rule.autonomy_mode === 'autonomous' ? 'Autonomous' : 'Approval Required'}
                                </span>
                              </div>
                              {rule.destination_url && (
                                <p className="text-[11px] font-mono text-indigo-700 mt-1 truncate">
                                  URL: {rule.destination_url}
                                </p>
                              )}
                              <p className="text-[11px] text-slate-500 mt-0.5">
                                Delivery: {rule.delivery_mode.replace(/_/g, ' ')} · Scope: {rule.post_scope === 'all' ? 'All posts' : `${rule.post_ids.length} post(s)`} · Matches: {rule.match_count}
                              </p>
                            </div>

                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                onClick={() => handleToggleRule(rule)}
                                className={`px-2 py-1 rounded-lg text-[10px] font-bold ${
                                  rule.enabled
                                    ? 'bg-emerald-100 text-emerald-800'
                                    : 'bg-slate-200 text-slate-600'
                                }`}
                              >
                                {rule.enabled ? 'Enabled' : 'Paused'}
                              </button>
                              <button
                                type="button"
                                onClick={() => handleEditRule(rule)}
                                className="p-1.5 text-slate-500 hover:text-indigo-600 rounded-lg hover:bg-indigo-50"
                                title="Edit rule"
                              >
                                <Edit3 className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteRule(rule)}
                                className="p-1.5 text-slate-400 hover:text-rose-600 rounded-lg hover:bg-rose-50"
                                title="Delete rule"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* SECTION 2: CONNECTED ACCOUNT MONITORING & CAPABILITIES */}
          {subSection === 'accounts' && (
            <div className="space-y-4">
              {channels.length === 0 ? (
                <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center text-xs text-slate-500">
                  No YouTube, Instagram, or Facebook channels connected. Link an account in Connected Accounts to enable automatic comment monitoring.
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {channels.map((ch) => {
                    const setting = settingsByChannel[ch.id];
                    const caps = ch.capabilities;
                    return (
                      <div key={ch.id} className="bg-white border border-slate-200 rounded-2xl p-5 shadow-xs space-y-4">
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <h4 className="text-sm font-bold text-slate-900">{ch.display_name}</h4>
                            <p className="text-[11px] text-slate-500 capitalize">
                              {ch.platform} ({caps.provider}) {ch.username ? `· @${ch.username.replace(/^@/, '')}` : ''}
                            </p>
                          </div>
                          <button
                            type="button"
                            disabled={!caps.monitoring || syncingChannelId === ch.id}
                            onClick={() => handleSyncChannelNow(ch.id)}
                            className="px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-semibold flex items-center gap-1 disabled:opacity-40"
                          >
                            <RefreshCw className={`w-3 h-3 ${syncingChannelId === ch.id ? 'animate-spin' : ''}`} />
                            Sync Comments
                          </button>
                        </div>

                        {/* Honest Capability Badges */}
                        <div className="flex flex-wrap gap-2 text-[10px] font-semibold">
                          <span className={`px-2 py-0.5 rounded-full ${caps.monitoring ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
                            Monitoring: {caps.monitoring ? 'Supported' : 'Unavailable'}
                          </span>
                          <span className={`px-2 py-0.5 rounded-full ${caps.publicReply ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
                            Public Reply: {caps.publicReply ? 'Supported' : 'Unavailable'}
                          </span>
                          <span className={`px-2 py-0.5 rounded-full ${caps.privateDm ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-800'}`}>
                            Private DM: {caps.privateDm ? 'Supported' : 'Unavailable'}
                          </span>
                        </div>
                        {(!caps.monitoring || !caps.privateDm) && (
                          <p className="text-[11px] text-slate-500">
                            {caps.monitoringReason || caps.privateDmReason}
                          </p>
                        )}

                        {setting && (
                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-2 border-t border-slate-100">
                            <div>
                              <label className="block text-[10px] font-semibold text-slate-500 mb-1">Autonomy Mode</label>
                              <select
                                value={setting.autonomy_mode}
                                onChange={(e) =>
                                  handleUpdateAccountSettings(ch.id, {
                                    autonomy_mode: e.target.value as CommentAutonomyMode
                                  })
                                }
                                disabled={savingChannelId === ch.id}
                                className="w-full px-2 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg"
                              >
                                <option value="disabled">Disabled</option>
                                <option value="suggestions_only">Suggestions Only</option>
                                <option value="approval_required">Draft + Approval</option>
                                <option value="autonomous">Autonomous Auto-Reply</option>
                              </select>
                            </div>
                            <div>
                              <label className="block text-[10px] font-semibold text-slate-500 mb-1">Max Daily Replies</label>
                              <input
                                type="number"
                                min={1}
                                max={500}
                                value={setting.max_daily_replies}
                                onChange={(e) =>
                                  setSettingsByChannel((prev) => ({
                                    ...prev,
                                    [ch.id]: { ...setting, max_daily_replies: Number(e.target.value) }
                                  }))
                                }
                                onBlur={() => handleUpdateAccountSettings(ch.id)}
                                className="w-full px-2 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg"
                              />
                            </div>
                            <div>
                              <label className="block text-[10px] font-semibold text-slate-500 mb-1">Cooldown (sec)</label>
                              <input
                                type="number"
                                min={0}
                                max={86400}
                                value={setting.reply_cooldown_seconds}
                                onChange={(e) =>
                                  setSettingsByChannel((prev) => ({
                                    ...prev,
                                    [ch.id]: { ...setting, reply_cooldown_seconds: Number(e.target.value) }
                                  }))
                                }
                                onBlur={() => handleUpdateAccountSettings(ch.id)}
                                className="w-full px-2 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg"
                              />
                            </div>
                          </div>
                        )}

                        {setting && (
                          <div className="flex items-center justify-between pt-2">
                            <span className="text-[11px] text-slate-500 flex items-center gap-1">
                              <ShieldCheck className="w-3.5 h-3.5 text-indigo-600" />
                              Confidence threshold: {Math.round(Number(setting.confidence_threshold) * 100)}%
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                handleUpdateAccountSettings(ch.id, { emergency_paused: !setting.emergency_paused })
                              }
                              className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold flex items-center gap-1 ${
                                setting.emergency_paused
                                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                  : 'bg-rose-50 text-rose-700 border border-rose-200'
                              }`}
                            >
                              <PauseCircle className="w-3 h-3" />
                              {setting.emergency_paused ? 'Resume Account' : 'Emergency Pause'}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* SECTION 3: LIVE RULE & LLM TESTER */}
          {subSection === 'tester' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              <form
                onSubmit={handleTestDraftOrWorkspace}
                className="lg:col-span-5 bg-white border border-slate-200 rounded-2xl p-5 shadow-xs space-y-4"
              >
                <h4 className="text-sm font-bold text-slate-900">Test Rule Before Activating</h4>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Simulated Comment *</label>
                  <textarea
                    rows={3}
                    value={testComment}
                    onChange={(e) => setTestComment(e.target.value)}
                    placeholder="e.g. Send me the link, I want this!"
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl"
                  />
                  <div className="flex flex-wrap gap-1.5 mt-1.5">
                    {[
                      'Send me the link please',
                      'Where can I buy this?',
                      'How much does this cost?',
                      'How does this work?'
                    ].map((sample) => (
                      <button
                        key={sample}
                        type="button"
                        onClick={() => setTestComment(sample)}
                        className="text-[10px] px-2 py-0.5 rounded-full bg-slate-100 hover:bg-indigo-50 text-slate-600 hover:text-indigo-700"
                      >
                        {sample}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Target Connected Account</label>
                  <select
                    value={testChannelId}
                    onChange={(e) => setTestChannelId(e.target.value)}
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl"
                  >
                    {channels.length === 0 ? (
                      <option value="">Default Simulated Account</option>
                    ) : (
                      channels.map((ch) => (
                        <option key={ch.id} value={ch.id}>
                          {ch.display_name} ({ch.platform})
                        </option>
                      ))
                    )}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Optional Post Caption / Context</label>
                  <input
                    type="text"
                    value={testPostContext}
                    onChange={(e) => setTestPostContext(e.target.value)}
                    placeholder="e.g. Beginner guitar masterclass reel"
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl"
                  />
                </div>

                <button
                  type="submit"
                  disabled={testingRule}
                  className="w-full py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 disabled:opacity-50"
                >
                  {testingRule ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
                  Run Rule &amp; LLM Dry-Run
                </button>
              </form>

              <div className="lg:col-span-7 bg-white border border-slate-200 rounded-2xl p-5 shadow-xs space-y-4">
                <h4 className="text-sm font-bold text-slate-900">Dry-Run Output</h4>
                {!testResult ? (
                  <p className="text-xs text-slate-400 py-8 text-center">
                    Run a dry-run test to preview LLM intent classification, matched link/AI rule, Knowledge Hub sources, and platform capability checks.
                  </p>
                ) : (
                  <div className="space-y-3 text-xs">
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                      <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
                        <span className="text-[10px] text-slate-400 block">Detected Intent</span>
                        <span className="font-bold text-slate-900">{testResult.analysis.intent}</span>
                      </div>
                      <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
                        <span className="text-[10px] text-slate-400 block">Confidence</span>
                        <span className="font-bold text-slate-900">{Math.round(testResult.analysis.confidence * 100)}%</span>
                      </div>
                      <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
                        <span className="text-[10px] text-slate-400 block">Decision</span>
                        <span className="font-bold text-indigo-700">{testResult.policy.decision}</span>
                      </div>
                      <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
                        <span className="text-[10px] text-slate-400 block">Delivery Channel</span>
                        <span className="font-bold text-slate-900">{testResult.delivery.deliveryChannel}</span>
                      </div>
                    </div>

                    {testResult.matchedRule && (
                      <div className="p-3 rounded-xl bg-indigo-50 border border-indigo-200 text-indigo-900">
                        Matched rule: <strong>{testResult.matchedRule.name}</strong> ({testResult.matchedRule.matchReason})
                      </div>
                    )}

                    {!testResult.delivery.supported && (
                      <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800">
                        Delivery Blocked: {testResult.delivery.unsupportedReason}
                      </div>
                    )}

                    {testResult.delivery.fallbackUsed && (
                      <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-800">
                        DM Unavailable — fell back to Public Reply ({testResult.delivery.unsupportedReason})
                      </div>
                    )}

                    <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1">
                      <span className="text-[10px] font-bold uppercase text-slate-400 block">Generated Reply</span>
                      <p className="text-slate-800 whitespace-pre-wrap">{testResult.replyText || 'No reply generated (escalated / blocked)'}</p>
                    </div>

                    {testResult.knowledgeSources.length > 0 && (
                      <div>
                        <span className="text-[10px] font-bold uppercase text-slate-400 block mb-1">Knowledge Sources Grounded</span>
                        <div className="flex flex-wrap gap-1.5">
                          {testResult.knowledgeSources.map((src) => (
                            <span key={src.id} className="px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-700 border border-emerald-200 text-[11px]">
                              {src.title}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* SECTION 4: EXECUTION HISTORY & REPLY STATUS */}
          {subSection === 'history' && (
            <div className="bg-white border border-slate-200/90 rounded-2xl overflow-hidden shadow-xs">
              <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between">
                <h4 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <MessageSquare className="w-4 h-4 text-indigo-600" />
                  Processed Comments &amp; Delivery History
                </h4>
                <button
                  type="button"
                  onClick={loadData}
                  className="text-xs font-semibold text-indigo-600 hover:underline flex items-center gap-1"
                >
                  <RotateCw className="w-3 h-3" /> Refresh
                </button>
              </div>

              {comments.length === 0 ? (
                <div className="p-10 text-center text-xs text-slate-400">
                  No processed comments logged yet. Sync a connected account to monitor comments.
                </div>
              ) : (
                <div className="divide-y divide-slate-100">
                  {comments.map((c) => (
                    <div key={c.id} className="p-4 flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-slate-100 text-slate-700">
                            {c.platform}
                          </span>
                          <span className="text-xs font-bold text-slate-900">{c.author_name}</span>
                          {c.intent && (
                            <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700">
                              {c.intent}
                            </span>
                          )}
                          <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                            c.status === 'published'
                              ? 'bg-emerald-100 text-emerald-800'
                              : c.status === 'failed' || c.status === 'escalated'
                                ? 'bg-rose-100 text-rose-800'
                                : 'bg-amber-100 text-amber-800'
                          }`}>
                            {c.status}
                          </span>
                        </div>
                        <p className="text-xs text-slate-700">{c.comment_text}</p>
                        {(c.final_text || c.draft_text) && (
                          <p className="text-[11px] text-slate-500 bg-slate-50 px-2.5 py-1.5 rounded-lg border border-slate-100">
                            Reply: {c.final_text || c.draft_text}
                          </p>
                        )}
                        {c.failure_reason && (
                          <p className="text-[11px] text-rose-600">{c.failure_reason}</p>
                        )}
                      </div>

                      {c.draft_id && (c.status === 'pending_approval' || c.status === 'failed') && (
                        <button
                          type="button"
                          disabled={busyCommentId === c.draft_id}
                          onClick={() => handleApproveDraft(c.draft_id!)}
                          className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-semibold flex items-center gap-1 shrink-0 disabled:opacity-50"
                        >
                          <Send className="w-3 h-3" />
                          {c.status === 'failed' ? 'Retry Reply' : 'Approve & Send'}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
};
