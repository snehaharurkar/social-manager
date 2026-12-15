import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  Bell,
  Bot,
  Calendar,
  CheckCircle2,
  Clock,
  Loader2,
  Play,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  Share2,
  Trash2
} from 'lucide-react';
import { api } from '../api';

interface AutomationCenterPanelProps {
  mode: 'center' | 'notifications';
  onRefreshParent?: () => void;
}

const EVENT_TYPE_OPTIONS = [
  { value: 'new_lead', label: 'New Lead / Registration' },
  { value: 'post_published', label: 'Scheduled Post Published' },
  { value: 'post_failed', label: 'Post Publishing Failed' },
  { value: 'calling_outcome', label: 'AI Calling Outcome' },
  { value: 'integration_alert', label: 'Integration / Token Alert' },
  { value: 'form_submission', label: 'Form / Webhook Submission' },
  { value: 'custom_event', label: 'Custom Application Event' }
];

export const AutomationCenterPanel: React.FC<AutomationCenterPanelProps> = ({
  mode,
  onRefreshParent
}) => {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Notification Rule Modal/Form
  const [editingRuleId, setEditingRuleId] = useState<number | null>(null);
  const [ruleForm, setRuleForm] = useState({
    name: '',
    event_type: 'new_lead',
    description: '',
    chat_id: '',
    bot_channel_id: '',
    template: '🔔 <b>{event_name}</b>\nName: {name}\nDetails: {details}',
    is_enabled: true
  });
  // Connected Telegram bots, so each alert can choose which bot sends it.
  const [tgBots, setTgBots] = useState<{ id: string; label: string }[]>([]);
  const [defaultTgBotId, setDefaultTgBotId] = useState<string | null>(null);

  const showToast = (type: 'ok' | 'err', text: string) => {
    setToast({ type, text });
    setTimeout(() => setToast(null), 5000);
  };

  const loadCenter = async () => {
    setLoading(true);
    try {
      const res = await api.getAutomationCenter();
      setData(res);
      try {
        const botsRes = await api.getTelegramBots();
        setTgBots((botsRes.bots || []).map((b: any) => ({
          id: String(b.id),
          label: `${b.custom_label || b.display_name || b.id}${b.username ? ` (${String(b.username).startsWith('@') ? b.username : `@${b.username}`})` : ''}`
        })));
        setDefaultTgBotId((botsRes as any).defaultBotId || null);
      } catch {
        setTgBots([]);
      }
    } catch (err: any) {
      showToast('err', err.message || 'Failed to load Automation Center');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadCenter();
  }, [mode]);

  const handleToggleTelegramAi = async () => {
    setBusyId('tg_ai');
    try {
      const next = !data?.telegramAi?.enabled;
      await api.toggleTelegramAiAutomation(next);
      showToast('ok', `Telegram AI Auto-Replies ${next ? 'enabled' : 'paused'}.`);
      await loadCenter();
    } catch (err: any) {
      showToast('err', err.message || 'Failed to toggle Telegram AI');
    } finally {
      setBusyId(null);
    }
  };

  const handleRunTelegramScheduled = async (id: number) => {
    setBusyId(`tg_sched_${id}`);
    try {
      await api.runScheduledTelegramMessageNow(id);
      showToast('ok', 'Scheduled Telegram message executed!');
      await loadCenter();
    } catch (err: any) {
      showToast('err', err.message || 'Execution failed');
      await loadCenter();
    } finally {
      setBusyId(null);
    }
  };

  const handleRunSocialPostNow = async (id: number) => {
    setBusyId(`social_${id}`);
    try {
      await api.publishPostNow(id);
      showToast('ok', 'Social post published!');
      await loadCenter();
      onRefreshParent?.();
    } catch (err: any) {
      showToast('err', err.message || 'Social post failed');
      await loadCenter();
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleRule = async (rule: any) => {
    setBusyId(`notif_toggle_${rule.id}`);
    try {
      await api.toggleNotificationRule(rule.id, rule.is_enabled !== 1);
      await loadCenter();
    } catch (err: any) {
      showToast('err', err.message);
    } finally {
      setBusyId(null);
    }
  };

  const handleTestRule = async (rule: any) => {
    setBusyId(`notif_test_${rule.id}`);
    try {
      const res = await api.testNotificationRule(rule.id);
      const first = res.results?.[0];
      if (first?.status === 'sent') {
        showToast('ok', `Alert "${rule.name}" sent to Telegram!`);
      } else {
        showToast('err', first?.reason || first?.error || `Result: ${first?.status || 'skipped'}`);
      }
      await loadCenter();
    } catch (err: any) {
      showToast('err', err.message || 'Alert test failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleRetryNotifLog = async (logId: number) => {
    setBusyId(`notif_log_${logId}`);
    try {
      const res = await api.retryNotificationLog(logId);
      const first = res.results?.[0];
      if (first?.status === 'sent') {
        showToast('ok', 'Retried notification sent to Telegram!');
      } else {
        showToast('err', first?.reason || first?.error || 'Retry skipped/failed');
      }
      await loadCenter();
    } catch (err: any) {
      showToast('err', err.message || 'Retry failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveNotifRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ruleForm.name.trim() || !ruleForm.template.trim()) return;
    setBusyId('save_rule');
    try {
      await api.saveNotificationRule({
        ...(editingRuleId ? { id: editingRuleId } : {}),
        name: ruleForm.name.trim(),
        event_type: ruleForm.event_type,
        description: ruleForm.description.trim(),
        chat_id: ruleForm.chat_id.trim(),
        bot_channel_id: ruleForm.bot_channel_id,
        template: ruleForm.template,
        is_enabled: ruleForm.is_enabled ? 1 : 0
      });
      setEditingRuleId(null);
      setRuleForm({
        name: '',
        event_type: 'new_lead',
        description: '',
        chat_id: '',
        bot_channel_id: '',
        template: '🔔 <b>{event_name}</b>\nName: {name}\nDetails: {details}',
        is_enabled: true
      });
      showToast('ok', 'Telegram Notification Rule saved!');
      await loadCenter();
    } catch (err: any) {
      showToast('err', err.message || 'Failed to save rule');
    } finally {
      setBusyId(null);
    }
  };

  if (loading && !data) {
    return (
      <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
        <Loader2 className="w-4 h-4 animate-spin text-indigo-600" />
        Loading Automation Center...
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {toast && (
        <div
          className={`p-3 rounded-xl text-xs font-medium flex items-center justify-between border ${
            toast.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          <span className="flex items-center gap-2">
            {toast.type === 'ok' ? <CheckCircle2 className="w-4 h-4 text-emerald-600" /> : <AlertCircle className="w-4 h-4 text-rose-600" />}
            {toast.text}
          </span>
          <button onClick={() => setToast(null)} className="px-1 text-slate-400 hover:text-slate-700">✕</button>
        </div>
      )}

      {mode === 'center' && data && (
        <>
          {/* Summary Strip across all 5 Automation Pipelines */}
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
            <div className="bg-white border border-slate-200 rounded-2xl p-4">
              <div className="text-[11px] font-semibold text-slate-500 flex items-center gap-1.5">
                <Bot className="w-3.5 h-3.5 text-sky-600" /> Telegram AI Bot
              </div>
              <div className="text-sm font-bold text-slate-900 mt-1">
                {data.telegramAi?.enabled ? 'Active' : 'Paused'}
              </div>
              <div className="text-[11px] text-slate-400">{data.telegramAi?.aiRepliesCount || 0} AI replies</div>
            </div>

            <div className="bg-white border border-slate-200 rounded-2xl p-4">
              <div className="text-[11px] font-semibold text-slate-500 flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-amber-600" /> Scheduled Telegram
              </div>
              <div className="text-sm font-bold text-slate-900 mt-1">
                {data.summary?.pendingTelegramJobs || 0} Pending
              </div>
              <div className="text-[11px] text-slate-400">{data.summary?.failedTelegramJobs || 0} failed</div>
            </div>

            <div className="bg-white border border-slate-200 rounded-2xl p-4">
              <div className="text-[11px] font-semibold text-slate-500 flex items-center gap-1.5">
                <Radio className="w-3.5 h-3.5 text-indigo-600" /> Broadcasts
              </div>
              <div className="text-sm font-bold text-slate-900 mt-1">
                {data.telegramBroadcasts?.length || 0} Sent
              </div>
              <div className="text-[11px] text-slate-400">Rich & Poll campaigns</div>
            </div>

            <div className="bg-white border border-slate-200 rounded-2xl p-4">
              <div className="text-[11px] font-semibold text-slate-500 flex items-center gap-1.5">
                <Bell className="w-3.5 h-3.5 text-emerald-600" /> Event Notifications
              </div>
              <div className="text-sm font-bold text-slate-900 mt-1">
                {data.summary?.enabledNotificationRules || 0} Enabled
              </div>
              <div className="text-[11px] text-slate-400">Destination: {data.summary?.defaultTelegramDestination || 'Not set'}</div>
            </div>

            <div className="bg-white border border-slate-200 rounded-2xl p-4">
              <div className="text-[11px] font-semibold text-slate-500 flex items-center gap-1.5">
                <Share2 className="w-3.5 h-3.5 text-violet-600" /> Social Publishing
              </div>
              <div className="text-sm font-bold text-slate-900 mt-1">
                {data.summary?.pendingSocialPosts || 0} Scheduled
              </div>
              <div className="text-[11px] text-slate-400">{data.summary?.failedSocialPosts || 0} failed</div>
            </div>
          </div>

          {/* 1. Telegram AI Auto-Replies Card */}
          <div className="bg-white border border-slate-200 rounded-2xl p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Bot className="w-4 h-4 text-sky-600" />
                <h3 className="text-sm font-bold text-slate-900">{data.telegramAi?.name}</h3>
                <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                  data.telegramAi?.enabled ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-600'
                }`}>
                  {data.telegramAi?.enabled ? 'Enabled' : 'Paused'}
                </span>
              </div>
              <p className="text-xs text-slate-500">
                Trigger: {data.telegramAi?.trigger} • Destination: {data.telegramAi?.destination}
              </p>
              <p className="text-[11px] text-slate-400">
                Last execution: {data.telegramAi?.lastExecution ? new Date(data.telegramAi.lastExecution).toLocaleString() : 'Never'} • Next: {data.telegramAi?.nextExecution}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={handleToggleTelegramAi}
                disabled={busyId === 'tg_ai'}
                className={`px-3.5 py-2 rounded-xl text-xs font-semibold transition ${
                  data.telegramAi?.enabled
                    ? 'bg-amber-50 text-amber-800 border border-amber-200 hover:bg-amber-100'
                    : 'bg-emerald-600 text-white hover:bg-emerald-700'
                }`}
              >
                {data.telegramAi?.enabled ? 'Pause AI Auto-Replies' : 'Enable AI Auto-Replies'}
              </button>
              <button
                onClick={loadCenter}
                className="p-2 border border-slate-200 rounded-xl text-slate-600 hover:bg-slate-50"
                title="Refresh"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {/* 2. Scheduled Telegram Messages + 3. Scheduled Social Media Publishing */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <Send className="w-4 h-4 text-sky-600" /> Scheduled Telegram Messages & Polls
              </h3>
              {(data.scheduledTelegram || []).length === 0 ? (
                <p className="text-xs text-slate-400 py-4">No scheduled Telegram messages yet.</p>
              ) : (
                <div className="divide-y divide-slate-100 max-h-72 overflow-y-auto">
                  {data.scheduledTelegram.map((item: any) => (
                    <div key={item.id} className="py-2.5 flex items-center justify-between gap-2 text-xs">
                      <div className="min-w-0">
                        <div className="font-semibold text-slate-900 truncate">{item.title}</div>
                        <div className="text-[11px] text-slate-500">
                          {item.message_type.toUpperCase()} → <span className="font-mono">{item.chat_id}</span> • Next/Run: {new Date(item.scheduled_at).toLocaleString()}
                        </div>
                        {item.last_error && <div className="text-[11px] text-rose-600 truncate">{item.last_error}</div>}
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                          item.status === 'sent' ? 'bg-emerald-100 text-emerald-800' : item.status === 'failed' ? 'bg-rose-100 text-rose-800' : 'bg-amber-100 text-amber-800'
                        }`}>
                          {item.status}
                        </span>
                        <button
                          onClick={() => handleRunTelegramScheduled(item.id)}
                          disabled={busyId === `tg_sched_${item.id}`}
                          className="px-2 py-1 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 rounded-lg font-semibold text-[11px] flex items-center gap-1"
                        >
                          {busyId === `tg_sched_${item.id}` ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                          {item.status === 'failed' ? 'Retry' : 'Run Now'}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <Calendar className="w-4 h-4 text-violet-600" /> Scheduled Social Media Publishing
              </h3>
              {(data.scheduledSocialPosts || []).length === 0 ? (
                <p className="text-xs text-slate-400 py-4">No scheduled or published social posts found.</p>
              ) : (
                <div className="divide-y divide-slate-100 max-h-72 overflow-y-auto">
                  {data.scheduledSocialPosts.map((post: any) => (
                    <div key={post.id} className="py-2.5 flex items-center justify-between gap-2 text-xs">
                      <div className="min-w-0">
                        <div className="font-semibold text-slate-900 truncate">{post.title || post.content}</div>
                        <div className="text-[11px] text-slate-500 capitalize">
                          {post.platform} ({post.channel_name || post.channel_id}) • {new Date(post.published_at || post.scheduled_at).toLocaleString()}
                        </div>
                        {post.error_message && <div className="text-[11px] text-rose-600 truncate">{post.error_message}</div>}
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                          post.status === 'published' ? 'bg-emerald-100 text-emerald-800' : post.status === 'failed' ? 'bg-rose-100 text-rose-800' : 'bg-amber-100 text-amber-800'
                        }`}>
                          {post.status}
                        </span>
                        {post.status !== 'published' && (
                          <button
                            onClick={() => handleRunSocialPostNow(post.id)}
                            disabled={busyId === `social_${post.id}`}
                            className="px-2 py-1 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 rounded-lg font-semibold text-[11px] flex items-center gap-1"
                          >
                            {busyId === `social_${post.id}` ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                            {post.status === 'failed' ? 'Retry' : 'Run Now'}
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* 4. Broadcasts Summary + 5. Event Notifications Overview */}
          <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
            <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
              <Bell className="w-4 h-4 text-emerald-600" /> Event-Triggered Telegram Notification Rules
            </h3>
            <div className="divide-y divide-slate-100">
              {(data.notificationRules || []).map((rule: any) => (
                <div key={rule.id} className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-slate-900">{rule.name}</span>
                      <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-700 font-mono text-[10px]">{rule.event_type}</span>
                      {rule.last_status && (
                        <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                          rule.last_status === 'sent' ? 'bg-emerald-100 text-emerald-800' : rule.last_status === 'skipped' ? 'bg-amber-100 text-amber-800' : 'bg-rose-100 text-rose-800'
                        }`}>
                          Last: {rule.last_status}
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-500">
                      Bot: <span className="font-semibold">{
                        rule.bot_channel_id
                          ? (tgBots.find(b => b.id === rule.bot_channel_id)?.label || rule.bot_channel_id)
                          : (defaultTgBotId ? `Default (${tgBots.find(b => b.id === defaultTgBotId)?.label || defaultTgBotId})` : 'No default bot set')
                      }</span>
                      {' • '}Destination: <span className="font-mono">{rule.chat_id || data.summary?.defaultTelegramDestination || 'Bot alert chat'}</span>
                      {' • '}Triggered {rule.trigger_count || 0} time(s)
                      {rule.last_triggered_at ? ` • Last: ${new Date(rule.last_triggered_at).toLocaleString()}` : ''}
                    </div>
                    {rule.last_error && <div className="text-[11px] text-rose-600 font-mono">{rule.last_error}</div>}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      onClick={() => handleToggleRule(rule)}
                      className={`px-2.5 py-1 rounded-lg font-semibold text-[11px] border ${
                        rule.is_enabled === 1 ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-slate-50 border-slate-200 text-slate-500'
                      }`}
                    >
                      {rule.is_enabled === 1 ? 'Enabled' : 'Disabled'}
                    </button>
                    <button
                      onClick={() => handleTestRule(rule)}
                      disabled={busyId === `notif_test_${rule.id}`}
                      className="px-2.5 py-1 bg-sky-600 hover:bg-sky-700 text-white rounded-lg font-semibold text-[11px] flex items-center gap-1"
                    >
                      {busyId === `notif_test_${rule.id}` ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                      Run Now
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </>
      )}

      {mode === 'notifications' && data && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Left: Rule Creator / Editor */}
          <form onSubmit={handleSaveNotifRule} className="lg:col-span-5 bg-white border border-slate-200 rounded-2xl p-5 space-y-3 text-xs">
            <div className="border-b border-slate-100 pb-2">
              <h3 className="text-sm font-bold text-slate-900">
                {editingRuleId ? 'Edit Notification Rule' : 'New Telegram Event Notification'}
              </h3>
              <p className="text-[11px] text-slate-500">
                Send automatic alerts to Telegram when events happen in SocialManager or external apps.
              </p>
            </div>

            <div>
              <label className="font-semibold text-slate-700 block mb-1">Rule Name *</label>
              <input
                type="text"
                required
                value={ruleForm.name}
                onChange={e => setRuleForm(f => ({ ...f, name: e.target.value }))}
                placeholder="e.g. High-Priority Lead Alert"
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />
            </div>

            <div>
              <label className="font-semibold text-slate-700 block mb-1">Event Trigger *</label>
              <select
                value={ruleForm.event_type}
                onChange={e => setRuleForm(f => ({ ...f, event_type: e.target.value }))}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
              >
                {EVENT_TYPE_OPTIONS.map(o => (
                  <option key={o.value} value={o.value}>{o.label} ({o.value})</option>
                ))}
              </select>
            </div>

            <div>
              <label className="font-semibold text-slate-700 block mb-1">Send with Telegram bot</label>
              <select
                value={ruleForm.bot_channel_id}
                onChange={e => setRuleForm(f => ({ ...f, bot_channel_id: e.target.value }))}
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              >
                <option value="">
                  Default alert bot{defaultTgBotId ? ` — ${tgBots.find(b => b.id === defaultTgBotId)?.label || defaultTgBotId}` : ' (none set: alert will be skipped)'}
                </option>
                {tgBots.map(b => (
                  <option key={b.id} value={b.id}>{b.label}</option>
                ))}
              </select>
            </div>

            <div>
              <label className="font-semibold text-slate-700 block mb-1">
                Destination Chat / Channel ID (optional — defaults to the bot's alert chat)
              </label>
              <input
                type="text"
                value={ruleForm.chat_id}
                onChange={e => setRuleForm(f => ({ ...f, chat_id: e.target.value }))}
                placeholder={data.summary?.defaultTelegramDestination || '-100... or personal chat_id'}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 font-mono"
              />
            </div>

            <div>
              <label className="font-semibold text-slate-700 block mb-1">Message Template *</label>
              <textarea
                rows={4}
                required
                value={ruleForm.template}
                onChange={e => setRuleForm(f => ({ ...f, template: e.target.value }))}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 font-mono"
              />
              <p className="text-[10px] text-slate-400 mt-1">
                Variables: {'{name}'}, {'{source}'}, {'{contact}'}, {'{platform}'}, {'{channel}'}, {'{title}'}, {'{url}'}, {'{error}'}, {'{details}'}, {'{timestamp}'}
              </p>
            </div>

            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={ruleForm.is_enabled}
                onChange={e => setRuleForm(f => ({ ...f, is_enabled: e.target.checked }))}
              />
              <span className="font-semibold text-slate-700">Enable immediately</span>
            </label>

            <div className="flex gap-2 pt-2">
              {editingRuleId && (
                <button
                  type="button"
                  onClick={() => {
                    setEditingRuleId(null);
                    setRuleForm({
                      name: '',
                      event_type: 'new_lead',
                      description: '',
                      chat_id: '',
                      bot_channel_id: '',
                      template: '🔔 <b>{event_name}</b>\nName: {name}\nDetails: {details}',
                      is_enabled: true
                    });
                  }}
                  className="px-3 py-2 bg-slate-100 rounded-xl font-semibold text-slate-600"
                >
                  Cancel
                </button>
              )}
              <button
                type="submit"
                disabled={busyId === 'save_rule'}
                className="flex-1 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-semibold flex items-center justify-center gap-1.5"
              >
                {editingRuleId ? <Save className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
                {editingRuleId ? 'Update Rule' : 'Save Notification Rule'}
              </button>
            </div>
          </form>

          {/* Right: Existing Rules & Delivery Logs */}
          <div className="lg:col-span-7 space-y-5">
            <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
              <h3 className="text-sm font-bold text-slate-900">Configured Event Alert Rules</h3>
              <div className="divide-y divide-slate-100">
                {(data.notificationRules || []).map((rule: any) => (
                  <div key={rule.id} className="py-3 flex items-start justify-between gap-3 text-xs">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-bold text-slate-900">{rule.name}</span>
                        <span className="px-2 py-0.5 rounded bg-slate-100 font-mono text-[10px]">{rule.event_type}</span>
                      </div>
                      <pre className="text-[11px] text-slate-600 whitespace-pre-wrap bg-slate-50 p-2 rounded-lg border border-slate-100 font-sans">
                        {rule.template}
                      </pre>
                    </div>
                    <div className="flex flex-col gap-1.5 shrink-0">
                      <div className="flex items-center gap-1">
                        <button
                          onClick={() => handleToggleRule(rule)}
                          className={`px-2 py-1 rounded-lg font-semibold text-[11px] ${
                            rule.is_enabled === 1 ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-500'
                          }`}
                        >
                          {rule.is_enabled === 1 ? 'ON' : 'OFF'}
                        </button>
                        <button
                          onClick={() => handleTestRule(rule)}
                          className="px-2 py-1 bg-sky-600 text-white rounded-lg font-semibold text-[11px]"
                        >
                          Test
                        </button>
                        <button
                          onClick={() => {
                            setEditingRuleId(rule.id);
                            setRuleForm({
                              name: rule.name,
                              event_type: rule.event_type,
                              description: rule.description || '',
                              chat_id: rule.chat_id || '',
                              bot_channel_id: rule.bot_channel_id || '',
                              template: rule.template,
                              is_enabled: rule.is_enabled === 1
                            });
                          }}
                          className="px-2 py-1 bg-slate-100 hover:bg-slate-200 rounded-lg text-[11px] font-semibold"
                        >
                          Edit
                        </button>
                        <button
                          onClick={async () => {
                            await api.deleteNotificationRule(rule.id);
                            await loadCenter();
                          }}
                          className="p-1 text-slate-400 hover:text-rose-600"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
              <h3 className="text-sm font-bold text-slate-900">Telegram Notification Delivery Logs</h3>
              {(data.notificationLogs || []).length === 0 ? (
                <p className="text-xs text-slate-400">No notification deliveries logged yet.</p>
              ) : (
                <div className="divide-y divide-slate-100 max-h-64 overflow-y-auto">
                  {data.notificationLogs.map((log: any) => (
                    <div key={log.id} className="py-2 flex items-center justify-between gap-2 text-xs">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-100">{log.event_type}</span>
                          <span className={`font-bold text-[10px] uppercase ${
                            log.status === 'sent' ? 'text-emerald-600' : log.status === 'skipped' ? 'text-amber-600' : 'text-rose-600'
                          }`}>
                            {log.status}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-600 truncate mt-0.5">{log.error_message || log.message_text}</p>
                      </div>
                      {log.status !== 'sent' && (
                        <button
                          onClick={() => handleRetryNotifLog(log.id)}
                          disabled={busyId === `notif_log_${log.id}`}
                          className="px-2 py-1 bg-indigo-50 text-indigo-700 rounded-lg font-semibold text-[11px] flex items-center gap-1 shrink-0"
                        >
                          <RotateCcw className="w-3 h-3" /> Retry
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
