import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Bot,
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  Edit2,
  ExternalLink,
  Hash,
  History,
  Loader2,
  MessageSquare,
  PauseCircle,
  Play,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Send,
  Settings as SettingsIcon,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  UserCheck,
  Users
} from 'lucide-react';
import { api } from '../api';
import { HowToConnectButton, SetupGuideDrawer } from './SetupGuideDrawer';
import type { IntegrationGuideId } from '../data/integrationGuides';
import { TelegramMessageBuilder } from './TelegramMessageBuilder';
import type { TelegramBotAccount, TelegramDestination } from '../types';

interface TelegramViewProps {
  initialTab?: 'overview' | 'inbox' | 'builder' | 'scheduled' | 'automation' | 'bots';
}

export const TelegramView: React.FC<TelegramViewProps> = ({ initialTab = 'overview' }) => {
  const [activeTab, setActiveTab] = useState<'overview' | 'inbox' | 'builder' | 'scheduled' | 'automation' | 'bots'>(initialTab);
  const [activeGuideId, setActiveGuideId] = useState<IntegrationGuideId | null>(null);
  const [toast, setToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Multi-Bot & Multi-Destination State
  const [bots, setBots] = useState<TelegramBotAccount[]>([]);
  const [destinations, setDestinations] = useState<TelegramDestination[]>([]);
  const [selectedBotId, setSelectedBotId] = useState<string>('all');
  const [testingBotId, setTestingBotId] = useState<string | null>(null);
  const [testingDestId, setTestingDestId] = useState<number | null>(null);
  const [editingDest, setEditingDest] = useState<TelegramDestination | null>(null);

  // Add Bot Form State
  const [newBotToken, setNewBotToken] = useState('');
  const [newBotLabel, setNewBotLabel] = useState('');
  const [newBotChannelId, setNewBotChannelId] = useState('');
  const [newBotDestLabel, setNewBotDestLabel] = useState('');
  const [addingBot, setAddingBot] = useState(false);

  // Add Destination Form State
  const [newDestLabel, setNewDestLabel] = useState('');
  const [newDestChatId, setNewDestChatId] = useState('');
  const [newDestType, setNewDestType] = useState<'channel' | 'group' | 'supergroup'>('channel');
  const [newDestBotId, setNewDestBotId] = useState('');
  const [addingDest, setAddingDest] = useState(false);

  // Live Status & Stats
  const [status, setStatus] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [testingConn, setTestingConn] = useState(false);

  // Conversations & Inbox
  const [conversations, setConversations] = useState<any[]>([]);
  const [chatSearch, setChatSearch] = useState('');
  const [selectedChatId, setSelectedChatId] = useState<string>('');
  const [selectedConvUserId, setSelectedConvUserId] = useState<string>('');
  const [selectedConvBotId, setSelectedConvBotId] = useState<string>('');
  const [chatMessages, setChatMessages] = useState<any[]>([]);
  const [replyText, setReplyText] = useState('');
  const [sendingReply, setSendingReply] = useState(false);

  // Sandbox Simulator
  const [simChatId, setSimChatId] = useState('sim_user_101');
  const [simName, setSimName] = useState('Alex');
  const [simMsg, setSimMsg] = useState('');
  const [simulating, setSimulating] = useState(false);

  // Scheduled & Broadcasts
  const [scheduledJobs, setScheduledJobs] = useState<any[]>([]);
  const [broadcasts, setBroadcasts] = useState<any[]>([]);
  const [runningJobId, setRunningJobId] = useState<number | null>(null);

  // Commands & AI Settings
  const [commands, setCommands] = useState<any[]>([]);
  const [newCmd, setNewCmd] = useState({ command: '', description: '', response_text: '' });
  const [syncingCommands, setSyncingCommands] = useState(false);
  const [settingsForm, setSettingsForm] = useState<Record<string, string>>({});
  const [botTokenInput, setBotTokenInput] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);

  // Per-Bot AI Configuration Form (when configuring a connected bot)
  const [configBotId, setConfigBotId] = useState<string>('');
  const [botCustomLabel, setBotCustomLabel] = useState('');
  const [botAiForm, setBotAiForm] = useState<Record<string, any>>({
    autoReplyEnabled: true,
    provider: 'auto',
    model: '',
    style: 'conversational',
    personality: '',
    knowledgeBase: '',
    fallbackMessage: '',
    handoffKeywords: ''
  });

  const showToast = (type: 'ok' | 'err', text: string) => {
    setToast({ type, text });
    setTimeout(() => setToast(null), 5000);
  };

  const loadAll = async (botFilter = selectedBotId) => {
    setLoading(true);
    try {
      const botParam = botFilter && botFilter !== 'all' ? botFilter : undefined;
      const [statusRes, botsRes, destsRes, convsRes, schedRes, bcastRes, cmdsRes, settRes] = await Promise.all([
        api.getTelegramStatus().catch(() => null),
        api.getTelegramBots().catch(() => ({ bots: [] })),
        api.getTelegramDestinations().catch(() => []),
        api.getTelegramConversations(botParam).catch(() => []),
        api.getScheduledTelegramMessages().catch(() => []),
        api.getTelegramBroadcasts().catch(() => []),
        api.getTelegramCommands(botParam || (configBotId || undefined)).catch(() => []),
        api.getTelegramSettings().catch(() => ({}))
      ]);
      if (statusRes) setStatus(statusRes);
      const botList: TelegramBotAccount[] = botsRes?.bots || [];
      setBots(botList);
      setDestinations(destsRes || []);
      setConversations(convsRes);
      setScheduledJobs(schedRes);
      setBroadcasts(bcastRes);
      setCommands(cmdsRes);
      setSettingsForm(settRes || {});

      if (!newDestBotId && botList.length > 0) {
        setNewDestBotId(botList[0].id);
      }

      const targetConfigBot =
        (botParam && botList.find(b => b.id === botParam)) ||
        (configBotId && botList.find(b => b.id === configBotId)) ||
        botList[0];

      if (targetConfigBot) {
        setConfigBotId(targetConfigBot.id);
        setBotCustomLabel(targetConfigBot.custom_label || targetConfigBot.display_name || '');
        setBotAiForm({
          autoReplyEnabled: targetConfigBot.aiConfig?.autoReplyEnabled !== false,
          provider: targetConfigBot.aiConfig?.provider || 'auto',
          model: targetConfigBot.aiConfig?.model || '',
          style: targetConfigBot.aiConfig?.style || 'conversational',
          personality: targetConfigBot.aiConfig?.personality || '',
          knowledgeBase: targetConfigBot.aiConfig?.knowledgeBase || '',
          fallbackMessage: targetConfigBot.aiConfig?.fallbackMessage || '',
          handoffKeywords: targetConfigBot.aiConfig?.handoffKeywords || ''
        });
      }

      if (!selectedChatId && convsRes.length > 0) {
        setSelectedChatId(convsRes[0].chat_id);
        setSelectedConvUserId(convsRes[0].telegram_user_id || '');
        setSelectedConvBotId(convsRes[0].bot_channel_id || '');
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll(selectedBotId);
  }, [selectedBotId]);

  // Keep per-bot AI form synced when user switches configBotId inside Settings tab
  useEffect(() => {
    if (!configBotId || bots.length === 0) return;
    const found = bots.find(b => b.id === configBotId);
    if (found) {
      setBotCustomLabel(found.custom_label || found.display_name || '');
      setBotAiForm({
        autoReplyEnabled: found.aiConfig?.autoReplyEnabled !== false,
        provider: found.aiConfig?.provider || 'auto',
        model: found.aiConfig?.model || '',
        style: found.aiConfig?.style || 'conversational',
        personality: found.aiConfig?.personality || '',
        knowledgeBase: found.aiConfig?.knowledgeBase || '',
        fallbackMessage: found.aiConfig?.fallbackMessage || '',
        handoffKeywords: found.aiConfig?.handoffKeywords || ''
      });
      api.getTelegramCommands(found.id).then(setCommands).catch(() => {});
    }
  }, [configBotId]);

  useEffect(() => {
    if (!selectedChatId) {
      setChatMessages([]);
      return;
    }
    const botKey = selectedConvBotId || (selectedChatId ? 'legacy' : selectedBotId !== 'all' ? selectedBotId : undefined);
    api.getTelegramMessages(selectedChatId, botKey, selectedConvUserId || undefined)
      .then(msgs => setChatMessages(msgs))
      .catch(() => setChatMessages([]));
  }, [selectedChatId, selectedConvUserId, selectedConvBotId, selectedBotId]);

  const effectiveBotId = useMemo(
    () => (selectedBotId && selectedBotId !== 'all' ? selectedBotId : configBotId || bots[0]?.id || ''),
    [selectedBotId, configBotId, bots]
  );

  const handleTestConnection = async () => {
    setTestingConn(true);
    try {
      if (effectiveBotId) {
        const res = await api.testChannelConnection(effectiveBotId);
        showToast('ok', res.message || 'Telegram bot verified successfully!');
      } else {
        const res = await api.testTelegramConnection();
        showToast('ok', res.message || 'Test message delivered to Telegram channel!');
      }
      await loadAll();
    } catch (err: any) {
      showToast('err', err.message || 'Connection test failed');
    } finally {
      setTestingConn(false);
    }
  };

  const handleTestBot = async (botId: string) => {
    setTestingBotId(botId);
    try {
      const res = await api.testChannelConnection(botId);
      showToast('ok', res.message || 'Bot token verified live!');
      await loadAll();
    } catch (err: any) {
      showToast('err', err.message || 'Bot verification failed');
      await loadAll();
    } finally {
      setTestingBotId(null);
    }
  };

  const handleAddBot = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newBotToken.trim()) {
      showToast('err', 'BotFather token is required');
      return;
    }
    setAddingBot(true);
    try {
      await api.connectTelegram(
        newBotToken.trim(),
        newBotChannelId.trim() || undefined,
        newBotLabel.trim() || undefined,
        newBotDestLabel.trim() || undefined
      );
      setNewBotToken('');
      setNewBotLabel('');
      setNewBotChannelId('');
      setNewBotDestLabel('');
      showToast('ok', 'Telegram Bot connected & polling activated!');
      await loadAll();
    } catch (err: any) {
      showToast('err', err.message || 'Failed to add Telegram bot');
    } finally {
      setAddingBot(false);
    }
  };

  const handleDisconnectBot = async (bot: TelegramBotAccount) => {
    if (!confirm(`Disconnect "${bot.custom_label || bot.display_name}"? Its linked channels/groups will also be removed, without affecting other bots.`)) {
      return;
    }
    try {
      await api.deleteChannel(bot.id);
      if (selectedBotId === bot.id) setSelectedBotId('all');
      if (configBotId === bot.id) setConfigBotId('');
      showToast('ok', 'Bot disconnected cleanly.');
      await loadAll('all');
    } catch (err: any) {
      showToast('err', err.message || 'Failed to disconnect bot');
    }
  };

  const handleAddDestination = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newDestChatId.trim()) {
      showToast('err', 'Channel or Group Chat ID / @username is required');
      return;
    }
    setAddingDest(true);
    try {
      await api.createTelegramDestination({
        label: newDestLabel.trim() || newDestChatId.trim(),
        chatId: newDestChatId.trim(),
        destType: newDestType,
        botChannelId: newDestBotId || effectiveBotId || undefined,
        verify: true
      });
      setNewDestLabel('');
      setNewDestChatId('');
      showToast('ok', 'Telegram channel/group registered!');
      await loadAll();
    } catch (err: any) {
      showToast('err', err.message || 'Failed to register destination');
    } finally {
      setAddingDest(false);
    }
  };

  const handleTestDestination = async (id: number) => {
    setTestingDestId(id);
    try {
      const res = await api.testTelegramDestination(id);
      showToast('ok', res.message || 'Test ping delivered!');
      await loadAll();
    } catch (err: any) {
      showToast('err', err.message || 'Destination ping failed');
      await loadAll();
    } finally {
      setTestingDestId(null);
    }
  };

  const handleSaveDestinationEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingDest) return;
    try {
      await api.updateTelegramDestination(editingDest.id, {
        label: editingDest.label,
        bot_channel_id: editingDest.bot_channel_id,
        dest_type: editingDest.dest_type
      });
      setEditingDest(null);
      showToast('ok', 'Destination updated!');
      await loadAll();
    } catch (err: any) {
      showToast('err', err.message || 'Failed to update destination');
    }
  };

  const handleDeleteDestination = async (dest: TelegramDestination) => {
    if (!confirm(`Remove "${dest.label}" (${dest.chat_id}) from registered destinations?`)) return;
    try {
      await api.deleteTelegramDestination(dest.id);
      showToast('ok', 'Destination removed.');
      await loadAll();
    } catch (err: any) {
      showToast('err', err.message || 'Failed to remove destination');
    }
  };

  const handleSendManualReply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedChatId || !replyText.trim()) return;
    setSendingReply(true);
    try {
      const botKey = selectedConvBotId || undefined;
      await api.sendTelegramMessage(selectedChatId, replyText.trim(), botKey, selectedConvUserId || undefined);
      setReplyText('');
      const msgs = await api.getTelegramMessages(selectedChatId, botKey || 'legacy', selectedConvUserId || undefined);
      setChatMessages(msgs);
      await loadAll();
    } catch (err: any) {
      showToast('err', err.message || 'Failed to send reply');
    } finally {
      setSendingReply(false);
    }
  };

  const handleToggleBotPause = async (conv: any) => {
    try {
      const nextPaused = conv.bot_paused !== 1;
      await api.toggleTelegramLeadBot(conv.chat_id, nextPaused, conv.bot_channel_id || '', conv.telegram_user_id || undefined);
      showToast('ok', nextPaused ? 'AI Bot paused for this user (Human Takeover active).' : 'AI Auto-Reply resumed for this chat.');
      await loadAll();
    } catch (err: any) {
      showToast('err', err.message || 'Failed to toggle bot state');
    }
  };

  const handleSimulateIncoming = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!simMsg.trim()) return;
    setSimulating(true);
    try {
      const targetBot = selectedBotId !== 'all' ? selectedBotId : effectiveBotId || undefined;
      const res = await api.simulateTelegram(
        simChatId.trim() || 'sim_user_101',
        simName.toLowerCase().replace(/\s+/g, '_'),
        simName.trim() || 'User',
        simMsg.trim(),
        targetBot
      );
      setSimMsg('');
      setSelectedChatId(simChatId.trim() || 'sim_user_101');
      setSelectedConvUserId('');
      setSelectedConvBotId(targetBot || '');
      await loadAll();
      const msgs = await api.getTelegramMessages(simChatId.trim() || 'sim_user_101', targetBot || 'legacy');
      setChatMessages(msgs);
      showToast('ok', `Bot processed message (${res.result?.type || res.result?.status || 'done'})`);
    } catch (err: any) {
      showToast('err', err.message || 'Simulation failed');
    } finally {
      setSimulating(false);
    }
  };

  const handleRunScheduledNow = async (id: number) => {
    setRunningJobId(id);
    try {
      await api.runScheduledTelegramMessageNow(id);
      showToast('ok', 'Scheduled Telegram item sent immediately!');
      await loadAll();
    } catch (err: any) {
      showToast('err', err.message || 'Dispatch failed');
      await loadAll();
    } finally {
      setRunningJobId(null);
    }
  };

  const handleSaveCommand = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCmd.command.trim() || !newCmd.response_text.trim()) return;
    try {
      const targetBot = configBotId || (selectedBotId !== 'all' ? selectedBotId : '');
      await api.saveTelegramCommand({ ...newCmd, bot_channel_id: targetBot });
      setNewCmd({ command: '', description: '', response_text: '' });
      showToast('ok', 'Command saved! Click "Sync to Telegram" to publish menu to Bot API.');
      await loadAll();
    } catch (err: any) {
      showToast('err', err.message || 'Failed to save command');
    }
  };

  const handleSyncCommands = async () => {
    setSyncingCommands(true);
    try {
      const targetBot = configBotId || (selectedBotId !== 'all' ? selectedBotId : undefined);
      const res = await api.syncTelegramCommands(targetBot);
      showToast('ok', `Synced ${res.count} command(s) to Telegram BotFather menu!`);
    } catch (err: any) {
      showToast('err', err.message || 'Sync failed');
    } finally {
      setSyncingCommands(false);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    try {
      if (configBotId && bots.some(b => b.id === configBotId)) {
        await api.saveTelegramBotSettings(configBotId, {
          custom_label: botCustomLabel.trim() || undefined,
          aiConfig: botAiForm
        });
        showToast('ok', `Saved AI configuration for "${botCustomLabel || configBotId}"!`);
      } else {
        const payload: Record<string, string> = { ...settingsForm };
        if (botTokenInput.trim()) {
          payload.TELEGRAM_BOT_TOKEN = botTokenInput.trim();
        } else {
          delete payload.TELEGRAM_BOT_TOKEN;
        }
        await api.saveTelegramSettings(payload);
        setBotTokenInput('');
        showToast('ok', 'Telegram Bot & AI settings saved!');
      }
      await loadAll();
    } catch (err: any) {
      showToast('err', err.message || 'Failed to save settings');
    } finally {
      setSavingSettings(false);
    }
  };

  const filteredConversations = conversations.filter(c => {
    const q = chatSearch.toLowerCase();
    if (!q) return true;
    return (
      String(c.first_name || '').toLowerCase().includes(q) ||
      String(c.username || '').toLowerCase().includes(q) ||
      String(c.chat_id || '').toLowerCase().includes(q) ||
      String(c.bot_name || '').toLowerCase().includes(q)
    );
  });

  const activeConversation = conversations.find(
    c =>
      String(c.chat_id) === String(selectedChatId) &&
      String(c.telegram_user_id || '') === String(selectedConvUserId || '') &&
      (!selectedConvBotId || String(c.bot_channel_id || '') === String(selectedConvBotId))
  );

  const visibleDestinations =
    selectedBotId && selectedBotId !== 'all'
      ? destinations.filter(d => d.bot_channel_id === selectedBotId)
      : destinations;

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5 flex-wrap">
            <h1 className="text-xl font-bold text-slate-900 tracking-tight">Telegram AI Bot & Hub</h1>
            <HowToConnectButton onClick={() => setActiveGuideId('telegram')} />
            {status?.botConnected ? (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-800">
                <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                {status.botUsername || 'Connected'}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-800">
                <AlertCircle className="w-3 h-3 text-amber-600" />
                Not Connected
              </span>
            )}
          </div>
          <p className="text-xs text-slate-500 mt-0.5">
            AI auto-replies, live conversations, interactive message & poll builder, scheduled queue, commands, and channel publishing.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => loadAll()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-xl transition"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            onClick={() => setActiveTab('bots')}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-sky-700 bg-sky-50 border border-sky-200 hover:bg-sky-100 rounded-xl transition"
          >
            <Plus className="w-3.5 h-3.5" />
            Manage Bots ({bots.length})
          </button>
          <button
            onClick={handleTestConnection}
            disabled={testingConn || (!status?.botConnected && bots.length === 0)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-xl transition shadow-xs disabled:opacity-50"
          >
            {testingConn ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
            Test Bot Ping
          </button>
        </div>
      </div>

      {/* Active Bot Switcher Bar */}
      {bots.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-2xl p-3 flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 mr-1">
            Active Bot Filter:
          </span>
          <button
            type="button"
            onClick={() => setSelectedBotId('all')}
            className={`px-3 py-1.5 rounded-xl text-xs font-semibold border transition ${
              selectedBotId === 'all'
                ? 'bg-slate-900 border-slate-900 text-white'
                : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-white'
            }`}
          >
            All Bots ({bots.length})
          </button>
          {bots.map(bot => {
            const active = selectedBotId === bot.id;
            return (
              <button
                key={bot.id}
                type="button"
                onClick={() => {
                  setSelectedBotId(bot.id);
                  setConfigBotId(bot.id);
                }}
                className={`px-3 py-1.5 rounded-xl text-xs font-semibold border flex items-center gap-1.5 transition ${
                  active
                    ? 'bg-sky-600 border-sky-600 text-white shadow-2xs'
                    : 'bg-white border-slate-200 text-slate-700 hover:border-sky-300'
                }`}
              >
                <span className={`w-2 h-2 rounded-full ${bot.status === 'active' ? 'bg-emerald-400' : 'bg-amber-400'}`} />
                <span>{bot.custom_label || bot.display_name}</span>
                {bot.username && (
                  <span className={`text-[10px] ${active ? 'text-sky-100' : 'text-slate-400'}`}>
                    @{bot.username.replace(/^@/, '')}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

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
          <button onClick={() => setToast(null)} className="text-slate-400 hover:text-slate-700 px-1">✕</button>
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <div className="text-[11px] font-semibold text-slate-500 flex items-center gap-1.5">
            <Bot className="w-3.5 h-3.5 text-sky-600" /> Connected Bots
          </div>
          <div className="text-sm font-bold text-slate-900 mt-1 truncate">
            {bots.length > 0 ? `${bots.filter(b => b.status === 'active').length}/${bots.length} Online` : status?.botConnected ? status.botUsername || 'Online' : 'Offline'}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5 truncate">
            {destinations.length} registered channel(s)/group(s)
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <div className="text-[11px] font-semibold text-slate-500 flex items-center gap-1.5">
            <Users className="w-3.5 h-3.5 text-emerald-600" /> Subscribers / Leads
          </div>
          <div className="text-lg font-bold text-slate-900 mt-1">{conversations.length || status?.stats?.subscribersCount || 0}</div>
          <div className="text-[11px] text-slate-400">
            {selectedBotId === 'all' ? 'Across all bots' : 'For selected bot'}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <div className="text-[11px] font-semibold text-slate-500 flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5 text-indigo-600" /> AI Replies
          </div>
          <div className="text-lg font-bold text-slate-900 mt-1">{status?.stats?.aiReplies || 0}</div>
          <div className="text-[11px] text-slate-400">{status?.stats?.escalatedMessages || 0} escalated to human</div>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <div className="text-[11px] font-semibold text-slate-500 flex items-center gap-1.5">
            <Clock className="w-3.5 h-3.5 text-amber-600" /> Scheduled Queue
          </div>
          <div className="text-lg font-bold text-slate-900 mt-1">{status?.stats?.scheduledPending || 0}</div>
          <div className="text-[11px] text-slate-400">{broadcasts.length} broadcasts sent</div>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <div className="text-[11px] font-semibold text-slate-500 flex items-center gap-1.5">
            <Terminal className="w-3.5 h-3.5 text-violet-600" /> Commands Active
          </div>
          <div className="text-lg font-bold text-slate-900 mt-1">{commands.filter(c => c.is_active).length}</div>
          <div className="text-[11px] text-slate-400">
            {bots.length > 0
              ? `Per-bot AI (${bots.filter(b => b.aiConfig?.autoReplyEnabled !== false).length} ON)`
              : `Auto-reply: ${settingsForm.TELEGRAM_AUTO_REPLY_ENABLED !== '0' ? 'ON' : 'OFF'}`}
          </div>
        </div>
      </div>

      {/* Sub-navigation Tabs */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-200 pb-2">
        {[
          { id: 'overview', label: 'Overview & Logs', icon: ShieldCheck },
          { id: 'bots', label: `Bots (${bots.length}) & Channels (${destinations.length})`, icon: Bot },
          { id: 'inbox', label: 'Inbox & Conversations', icon: MessageSquare },
          { id: 'builder', label: 'Message & Poll Builder', icon: Radio },
          { id: 'scheduled', label: `Scheduled (${scheduledJobs.filter(j => j.status === 'pending').length})`, icon: Calendar },
          { id: 'automation', label: 'AI Bot, Commands & Credentials', icon: SettingsIcon }
        ].map(tab => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id as any)}
              className={`px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition ${
                active ? 'bg-slate-900 text-white shadow-2xs' : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* TAB 1: OVERVIEW & LOGS */}
      {activeTab === 'overview' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <Send className="w-4 h-4 text-sky-600" /> Recent Telegram Posts
              </h3>
              <button
                onClick={() => setActiveTab('builder')}
                className="text-xs font-semibold text-sky-600 hover:underline"
              >
                Open Message Builder →
              </button>
            </div>
            {(status?.publishingHistory || []).length === 0 ? (
              <p className="text-xs text-slate-400 py-6 text-center">No Telegram channel posts yet.</p>
            ) : (
              <div className="divide-y divide-slate-100 max-h-80 overflow-y-auto">
                {status.publishingHistory.map((post: any) => (
                  <div key={post.id} className="py-2.5 flex items-center justify-between gap-3 text-xs">
                    <div className="min-w-0">
                      <div className="font-semibold text-slate-800 truncate">{post.title || post.content}</div>
                      <div className="text-[11px] text-slate-400">{new Date(post.published_at || post.scheduled_at).toLocaleString()}</div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                        post.status === 'published' ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'
                      }`}>
                        {post.status}
                      </span>
                      {post.published_url && (
                        <a href={post.published_url} target="_blank" rel="noreferrer" className="text-sky-600">
                          <ExternalLink className="w-3.5 h-3.5" />
                        </a>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
            <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
              <History className="w-4 h-4 text-indigo-600" /> Bot & API Activity Logs
            </h3>
            {(status?.logs || []).length === 0 ? (
              <p className="text-xs text-slate-400 py-6 text-center">No Telegram activity logs yet.</p>
            ) : (
              <div className="divide-y divide-slate-100 max-h-80 overflow-y-auto">
                {status.logs.map((log: any) => (
                  <div key={log.id} className="py-2 text-xs flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 mr-2">
                        {log.event_type}
                      </span>
                      <span className="text-slate-700">{log.details}</span>
                    </div>
                    <span className={`text-[10px] font-bold uppercase shrink-0 ${log.status === 'success' ? 'text-emerald-600' : 'text-rose-600'}`}>
                      {log.status}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB: BOTS & DESTINATIONS */}
      {activeTab === 'bots' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Left: Connected Bots + Add Bot */}
            <div className="lg:col-span-6 bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                    <Bot className="w-4 h-4 text-sky-600" /> Connected Telegram Bots ({bots.length})
                  </h3>
                  <p className="text-xs text-slate-500">Each bot runs its own poller, AI personality, and slash commands.</p>
                </div>
              </div>

              {bots.length === 0 ? (
                <div className="p-4 rounded-xl bg-slate-50 border border-dashed border-slate-300 text-xs text-slate-500 text-center">
                  No multi-bot records connected yet. Add your first BotFather token below.
                </div>
              ) : (
                <div className="space-y-2.5 max-h-80 overflow-y-auto pr-1">
                  {bots.map(bot => (
                    <div key={bot.id} className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/70 space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-xs font-bold text-slate-900 truncate">
                              {bot.custom_label || bot.display_name}
                            </span>
                            {bot.username && (
                              <span className="text-[11px] font-mono text-sky-700">
                                @{bot.username.replace(/^@/, '')}
                              </span>
                            )}
                            <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                              bot.status === 'active' ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'
                            }`}>
                              {bot.status}
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-500 mt-0.5 flex flex-wrap gap-2">
                            <span>{bot.destinationsCount || 0} destination(s)</span>
                            <span>•</span>
                            <span>{bot.subscribersCount || 0} subscriber(s)</span>
                            <span>•</span>
                            <span>AI: {bot.aiConfig?.autoReplyEnabled !== false ? 'ON' : 'OFF'}</span>
                          </div>
                          {bot.meta?.lastError && (
                            <div className="text-[11px] text-rose-600 mt-1">{bot.meta.lastError}</div>
                          )}
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => handleTestBot(bot.id)}
                            disabled={testingBotId === bot.id}
                            className="px-2.5 py-1 bg-white border border-slate-200 hover:bg-sky-50 text-sky-700 rounded-lg text-[11px] font-semibold flex items-center gap-1"
                          >
                            {testingBotId === bot.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                            Test
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setConfigBotId(bot.id);
                              setSelectedBotId(bot.id);
                              setActiveTab('automation');
                            }}
                            className="px-2.5 py-1 bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 rounded-lg text-[11px] font-semibold"
                          >
                            Configure
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDisconnectBot(bot)}
                            className="p-1.5 text-slate-400 hover:text-rose-600 rounded-lg"
                            title="Disconnect Bot"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <form onSubmit={handleAddBot} className="pt-3 border-t border-slate-100 space-y-2.5 text-xs">
                <div className="font-bold text-slate-800 flex items-center gap-1.5">
                  <Plus className="w-3.5 h-3.5 text-sky-600" /> Connect Another Telegram Bot
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={newBotLabel}
                    onChange={e => setNewBotLabel(e.target.value)}
                    placeholder="Custom Bot Name (e.g. Support Bot)"
                    className="px-3 py-2 rounded-xl border border-slate-200"
                  />
                  <input
                    type="password"
                    required
                    value={newBotToken}
                    onChange={e => setNewBotToken(e.target.value)}
                    placeholder="BotFather Token (123456:ABC...)"
                    className="px-3 py-2 rounded-xl border border-slate-200 font-mono"
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={newBotChannelId}
                    onChange={e => setNewBotChannelId(e.target.value)}
                    placeholder="Optional Initial Channel ID (-100... / @user)"
                    className="px-3 py-2 rounded-xl border border-slate-200 font-mono"
                  />
                  <input
                    type="text"
                    value={newBotDestLabel}
                    onChange={e => setNewBotDestLabel(e.target.value)}
                    placeholder="Channel Label (e.g. Tech Updates)"
                    className="px-3 py-2 rounded-xl border border-slate-200"
                  />
                </div>
                <button
                  type="submit"
                  disabled={addingBot || !newBotToken.trim()}
                  className="w-full py-2 bg-sky-600 hover:bg-sky-700 text-white rounded-xl font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50"
                >
                  {addingBot ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
                  Connect Telegram Bot
                </button>
              </form>
            </div>

            {/* Right: Registered Channels & Groups + Add Destination */}
            <div className="lg:col-span-6 bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                    <Hash className="w-4 h-4 text-indigo-600" /> Registered Channels &amp; Groups ({visibleDestinations.length})
                  </h3>
                  <p className="text-xs text-slate-500">Add as many Telegram channels or groups as needed and assign which bot sends to each.</p>
                </div>
              </div>

              {visibleDestinations.length === 0 ? (
                <div className="p-4 rounded-xl bg-slate-50 border border-dashed border-slate-300 text-xs text-slate-500 text-center">
                  No channels or groups registered{selectedBotId !== 'all' ? ' for this bot' : ''} yet.
                </div>
              ) : (
                <div className="space-y-2.5 max-h-80 overflow-y-auto pr-1">
                  {visibleDestinations.map(dest => (
                    <div key={dest.id} className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/70 space-y-2">
                      {editingDest?.id === dest.id ? (
                        <form onSubmit={handleSaveDestinationEdit} className="space-y-2 text-xs">
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            <input
                              type="text"
                              value={editingDest.label}
                              onChange={e => setEditingDest({ ...editingDest, label: e.target.value })}
                              className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white font-semibold"
                            />
                            <select
                              value={editingDest.bot_channel_id}
                              onChange={e => setEditingDest({ ...editingDest, bot_channel_id: e.target.value })}
                              className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white"
                            >
                              {bots.map(b => (
                                <option key={b.id} value={b.id}>
                                  {b.custom_label || b.display_name}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="flex justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => setEditingDest(null)}
                              className="px-2.5 py-1 rounded-lg bg-white border border-slate-200 text-slate-600 font-semibold"
                            >
                              Cancel
                            </button>
                            <button
                              type="submit"
                              className="px-2.5 py-1 rounded-lg bg-sky-600 text-white font-semibold"
                            >
                              Save
                            </button>
                          </div>
                        </form>
                      ) : (
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-xs font-bold text-slate-900 truncate">{dest.label}</span>
                              <span className="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 text-[10px] font-bold uppercase">
                                {dest.dest_type}
                              </span>
                              <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                                dest.status === 'active' ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'
                              }`}>
                                {dest.status}
                              </span>
                            </div>
                            <div className="text-[11px] text-slate-500 mt-0.5 flex flex-wrap gap-2">
                              <span className="font-mono">{dest.chat_id}</span>
                              <span>•</span>
                              <span>Bot: {dest.bot_name || dest.bot_channel_id}</span>
                            </div>
                            {dest.last_error && (
                              <div className="text-[11px] text-rose-600 mt-1">{dest.last_error}</div>
                            )}
                          </div>

                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() => handleTestDestination(dest.id)}
                              disabled={testingDestId === dest.id}
                              className="px-2 py-1 bg-white border border-slate-200 hover:bg-sky-50 text-sky-700 rounded-lg text-[11px] font-semibold flex items-center gap-1"
                            >
                              {testingDestId === dest.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                              Ping
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingDest(dest)}
                              className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
                              title="Edit Destination"
                            >
                              <Edit2 className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteDestination(dest)}
                              className="p-1.5 text-slate-400 hover:text-rose-600 rounded-lg"
                              title="Remove Destination"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              <form onSubmit={handleAddDestination} className="pt-3 border-t border-slate-100 space-y-2.5 text-xs">
                <div className="font-bold text-slate-800 flex items-center gap-1.5">
                  <Plus className="w-3.5 h-3.5 text-indigo-600" /> Add Telegram Channel or Group
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={newDestLabel}
                    onChange={e => setNewDestLabel(e.target.value)}
                    placeholder="Display Label (e.g. Announcements)"
                    className="px-3 py-2 rounded-xl border border-slate-200"
                  />
                  <input
                    type="text"
                    required
                    value={newDestChatId}
                    onChange={e => setNewDestChatId(e.target.value)}
                    placeholder="@channel_username or -100..."
                    className="px-3 py-2 rounded-xl border border-slate-200 font-mono"
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <select
                    value={newDestType}
                    onChange={e => setNewDestType(e.target.value as any)}
                    className="px-3 py-2 rounded-xl border border-slate-200 bg-white"
                  >
                    <option value="channel">Telegram Channel</option>
                    <option value="group">Telegram Group</option>
                    <option value="supergroup">Telegram Supergroup</option>
                  </select>
                  <select
                    value={newDestBotId || effectiveBotId}
                    onChange={e => setNewDestBotId(e.target.value)}
                    className="px-3 py-2 rounded-xl border border-slate-200 bg-white"
                  >
                    {bots.length === 0 ? (
                      <option value="">Default Global Bot</option>
                    ) : (
                      bots.map(b => (
                        <option key={b.id} value={b.id}>
                          Via {b.custom_label || b.display_name}
                        </option>
                      ))
                    )}
                  </select>
                </div>
                <button
                  type="submit"
                  disabled={addingDest || !newDestChatId.trim()}
                  className="w-full py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50"
                >
                  {addingDest ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
                  Verify &amp; Register Destination
                </button>
              </form>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: INBOX & CONVERSATIONS */}
      {activeTab === 'inbox' && (
        <div className="space-y-4">
          {/* AI Simulator Strip */}
          <form onSubmit={handleSimulateIncoming} className="bg-white border border-slate-200 rounded-2xl p-4 flex flex-wrap items-center gap-2">
            <span className="text-xs font-bold text-slate-700 flex items-center gap-1.5 mr-2">
              <Bot className="w-4 h-4 text-sky-600" /> Test Incoming User Message:
            </span>
            <input
              type="text"
              value={simChatId}
              onChange={e => setSimChatId(e.target.value)}
              placeholder="Chat ID"
              className="w-28 px-2.5 py-1.5 rounded-xl border border-slate-200 text-xs font-mono"
            />
            <input
              type="text"
              value={simName}
              onChange={e => setSimName(e.target.value)}
              placeholder="User Name"
              className="w-28 px-2.5 py-1.5 rounded-xl border border-slate-200 text-xs"
            />
            <input
              type="text"
              value={simMsg}
              onChange={e => setSimMsg(e.target.value)}
              placeholder="Ask a question, type /start, /help, or ask for human..."
              className="flex-1 min-w-[220px] px-3 py-1.5 rounded-xl border border-slate-200 text-xs"
            />
            <button
              type="submit"
              disabled={simulating || !simMsg.trim()}
              className="px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
            >
              {simulating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
              Test AI / Command
            </button>
          </form>

          {/* Two-Pane Inbox */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 bg-white border border-slate-200 rounded-2xl overflow-hidden min-h-[460px]">
            {/* Left Sidebar: Subscribers */}
            <div className="lg:col-span-4 border-r border-slate-200 flex flex-col">
              <div className="p-3 border-b border-slate-100">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
                  <input
                    type="text"
                    value={chatSearch}
                    onChange={e => setChatSearch(e.target.value)}
                    placeholder="Search subscribers..."
                    className="w-full pl-8 pr-3 py-1.5 bg-slate-50 border border-slate-200 rounded-xl text-xs outline-none"
                  />
                </div>
              </div>

              <div className="flex-1 overflow-y-auto divide-y divide-slate-100 max-h-[420px]">
                {filteredConversations.length === 0 ? (
                  <p className="text-xs text-slate-400 p-6 text-center">No Telegram subscribers yet.</p>
                ) : (
                  filteredConversations.map(c => (
                    <button
                      key={`${c.bot_channel_id || 'legacy'}_${c.chat_id}_${c.telegram_user_id || 'legacy_user'}`}
                      onClick={() => {
                        setSelectedChatId(c.chat_id);
                        setSelectedConvUserId(c.telegram_user_id || '');
                        setSelectedConvBotId(c.bot_channel_id || '');
                      }}
                      className={`w-full text-left p-3.5 hover:bg-slate-50 transition ${
                        String(selectedChatId) === String(c.chat_id) &&
                        String(selectedConvUserId || '') === String(c.telegram_user_id || '') &&
                        String(selectedConvBotId || '') === String(c.bot_channel_id || '')
                          ? 'bg-sky-50/70 border-l-4 border-sky-600'
                          : ''
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-slate-900 truncate">
                          {c.first_name || c.username || c.chat_id}
                        </span>
                        <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded uppercase ${
                          c.bot_paused === 1
                            ? 'bg-amber-100 text-amber-800'
                            : c.status === 'escalated'
                              ? 'bg-rose-100 text-rose-800'
                              : 'bg-slate-100 text-slate-600'
                        }`}>
                          {c.bot_paused === 1 ? 'Human' : c.status}
                        </span>
                      </div>
                      {c.bot_name && (
                        <div className="text-[10px] font-semibold text-sky-700 mt-0.5 truncate">
                          Bot: {c.bot_name}
                        </div>
                      )}
                      <p className="text-[11px] text-slate-500 truncate mt-1">
                        {c.last_message || 'No messages yet'}
                      </p>
                    </button>
                  ))
                )}
              </div>
            </div>

            {/* Right Pane: Conversation History & Reply */}
            <div className="lg:col-span-8 flex flex-col">
              {activeConversation ? (
                <>
                  <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="text-xs font-bold text-slate-900">
                        {activeConversation.first_name || 'Subscriber'} {activeConversation.username ? `(${activeConversation.username})` : ''}
                      </div>
                      <div className="text-[11px] text-slate-500 font-mono">Chat ID: {activeConversation.chat_id}</div>
                    </div>
                    <button
                      onClick={() => handleToggleBotPause(activeConversation)}
                      className={`px-3 py-1.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 border transition ${
                        activeConversation.bot_paused === 1
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-700 hover:bg-emerald-100'
                          : 'bg-amber-50 border-amber-200 text-amber-800 hover:bg-amber-100'
                      }`}
                    >
                      {activeConversation.bot_paused === 1 ? (
                        <>
                          <UserCheck className="w-3.5 h-3.5" /> Resume AI Bot
                        </>
                      ) : (
                        <>
                          <PauseCircle className="w-3.5 h-3.5" /> Pause AI (Human Takeover)
                        </>
                      )}
                    </button>
                  </div>

                  <div className="flex-1 p-4 space-y-3 overflow-y-auto max-h-[340px] bg-slate-50/40">
                    {chatMessages.map(msg => (
                      <div
                        key={msg.id}
                        className={`flex flex-col ${msg.direction === 'outbound' ? 'items-end' : 'items-start'}`}
                      >
                        <div
                          className={`max-w-[80%] rounded-2xl px-3.5 py-2.5 text-xs shadow-2xs ${
                            msg.direction === 'outbound'
                              ? 'bg-sky-600 text-white rounded-br-none'
                              : 'bg-white border border-slate-200 text-slate-800 rounded-bl-none'
                          }`}
                        >
                          <div className="text-[10px] opacity-75 font-semibold mb-0.5 flex items-center gap-1.5">
                            <span>{msg.sender_name || (msg.direction === 'outbound' ? 'Bot' : 'User')}</span>
                            {msg.ai_generated === 1 && <span className="px-1 rounded bg-white/20">AI</span>}
                            {msg.is_escalated === 1 && <span className="px-1 rounded bg-rose-500 text-white">Escalated</span>}
                          </div>
                          <p className="whitespace-pre-wrap break-words">{msg.message_text}</p>
                        </div>
                        <span className="text-[10px] text-slate-400 mt-0.5">
                          {new Date(msg.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                        </span>
                      </div>
                    ))}
                  </div>

                  <form onSubmit={handleSendManualReply} className="p-3 border-t border-slate-200 flex gap-2 bg-white">
                    <input
                      type="text"
                      value={replyText}
                      onChange={e => setReplyText(e.target.value)}
                      placeholder="Write a manual reply to this Telegram chat..."
                      className="flex-1 px-3.5 py-2 rounded-xl border border-slate-200 text-xs outline-none focus:border-sky-500"
                    />
                    <button
                      type="submit"
                      disabled={sendingReply || !replyText.trim()}
                      className="px-4 py-2 bg-sky-600 hover:bg-sky-700 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
                    >
                      {sendingReply ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                      Send
                    </button>
                  </form>
                </>
              ) : (
                <div className="flex-1 flex items-center justify-center text-xs text-slate-400 p-8">
                  Select a conversation or run a test simulation above to inspect Telegram chat threads.
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: INTERACTIVE MESSAGE, POLL & BROADCAST BUILDER */}
      {activeTab === 'builder' && (
        <div className="space-y-6">
          <TelegramMessageBuilder
            defaultChatId={status?.channelId || ''}
            bots={bots}
            destinations={destinations}
            selectedBotId={selectedBotId}
            onSuccess={() => loadAll()}
          />

          <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
            <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
              <Radio className="w-4 h-4 text-indigo-600" /> Recent Telegram Broadcasts
            </h3>
            {broadcasts.length === 0 ? (
              <p className="text-xs text-slate-400">No broadcasts dispatched yet.</p>
            ) : (
              <div className="divide-y divide-slate-100">
                {broadcasts.map(b => (
                  <div key={b.id} className="py-2.5 flex items-center justify-between text-xs">
                    <div>
                      <div className="font-semibold text-slate-800">{b.title}</div>
                      <div className="text-[11px] text-slate-500">
                        Type: {b.message_type} • Audience: {b.audience} • {new Date(b.created_at).toLocaleString()}
                      </div>
                    </div>
                    <span className="font-mono text-xs font-bold text-emerald-700">
                      {b.delivered_count}/{b.total_targets} delivered
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 4: SCHEDULED QUEUE */}
      {activeTab === 'scheduled' && (
        <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-slate-900">Scheduled Telegram Messages & Polls</h3>
              <p className="text-xs text-slate-500">Processed automatically every minute with duplicate-dispatch protection.</p>
            </div>
            <button
              onClick={() => setActiveTab('builder')}
              className="px-3 py-1.5 bg-sky-600 text-white rounded-xl text-xs font-semibold flex items-center gap-1"
            >
              <Plus className="w-3.5 h-3.5" /> New Scheduled Item
            </button>
          </div>

          {scheduledJobs.length === 0 ? (
            <p className="text-xs text-slate-400 py-8 text-center">No scheduled Telegram messages yet. Use the Message & Poll Builder with "Schedule" mode.</p>
          ) : (
            <div className="divide-y divide-slate-100">
              {scheduledJobs.map(job => (
                <div key={job.id} className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                  <div className="space-y-0.5 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="px-2 py-0.5 rounded bg-sky-50 text-sky-800 font-bold uppercase text-[10px]">
                        {job.message_type}
                      </span>
                      <span className="font-bold text-slate-900 truncate">{job.title}</span>
                      {job.repeat_interval !== 'none' && (
                        <span className="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 text-[10px] font-semibold">
                          Repeats {job.repeat_interval}
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-500">
                      Target: <span className="font-semibold text-slate-700">{job.destination_label || job.chat_id}</span>
                      {job.bot_name && <> • Bot: <span className="font-semibold">{job.bot_name}</span></>}
                      {' '}• Scheduled: {new Date(job.scheduled_at).toLocaleString()}
                    </div>
                    {job.last_error && (
                      <div className="text-[11px] text-rose-600 font-mono">Error: {job.last_error}</div>
                    )}
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                      job.status === 'sent'
                        ? 'bg-emerald-100 text-emerald-800'
                        : job.status === 'failed'
                          ? 'bg-rose-100 text-rose-800'
                          : 'bg-amber-100 text-amber-800'
                    }`}>
                      {job.status}
                    </span>

                    <button
                      onClick={() => handleRunScheduledNow(job.id)}
                      disabled={runningJobId === job.id}
                      className="px-2.5 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 rounded-lg font-semibold flex items-center gap-1"
                    >
                      {runningJobId === job.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <RotateCcw className="w-3 h-3" />}
                      {job.status === 'failed' ? 'Retry' : 'Run Now'}
                    </button>

                    <button
                      onClick={async () => {
                        await api.deleteScheduledTelegramMessage(job.id);
                        await loadAll();
                      }}
                      className="p-1.5 text-slate-400 hover:text-rose-600 rounded-lg"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* TAB 5: AI BOT SETTINGS, COMMANDS & CREDENTIALS */}
      {activeTab === 'automation' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* AI & Bot Configuration Form */}
          <form onSubmit={handleSaveSettings} className="lg:col-span-7 bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900">
                  {bots.length > 0 ? 'Per-Bot AI Personality & Label' : 'AI Auto-Reply Personality & Credentials'}
                </h3>
                <p className="text-xs text-slate-500">
                  {bots.length > 0
                    ? 'Configure independent AI auto-replies, prompts, and branding for each connected Telegram bot.'
                    : 'Natural-language Q&A powered by your configured AI provider and Knowledge Base.'}
                </p>
              </div>
              <HowToConnectButton onClick={() => setActiveGuideId('telegram')} />
            </div>

            {bots.length > 0 ? (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs p-3 bg-sky-50/60 border border-sky-200 rounded-xl">
                  <div>
                    <label className="font-bold text-sky-900 block mb-1">Configuring Telegram Bot</label>
                    <select
                      value={configBotId}
                      onChange={e => setConfigBotId(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-sky-200 bg-white font-semibold"
                    >
                      {bots.map(b => (
                        <option key={b.id} value={b.id}>
                          {b.custom_label || b.display_name} ({b.username ? `@${b.username.replace(/^@/, '')}` : b.id})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="font-bold text-sky-900 block mb-1">Custom Bot Label</label>
                    <input
                      type="text"
                      value={botCustomLabel}
                      onChange={e => setBotCustomLabel(e.target.value)}
                      placeholder="e.g. Support Bot or VIP Bot"
                      className="w-full px-3 py-2 rounded-xl border border-sky-200 bg-white"
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between p-3 bg-slate-50 border border-slate-200 rounded-xl">
                  <div>
                    <div className="text-xs font-bold text-slate-800">Enable AI Auto-Replies for This Bot</div>
                    <div className="text-[11px] text-slate-500">Each bot can enable/disable AI responses independently</div>
                  </div>
                  <input
                    type="checkbox"
                    checked={botAiForm.autoReplyEnabled !== false}
                    onChange={e => setBotAiForm(s => ({ ...s, autoReplyEnabled: e.target.checked }))}
                    className="w-4 h-4 text-sky-600"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">AI Provider</label>
                    <select
                      value={botAiForm.provider || 'auto'}
                      onChange={e => setBotAiForm(s => ({ ...s, provider: e.target.value }))}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                    >
                      <option value="auto">Auto (Configured Gemini / OpenAI)</option>
                      <option value="gemini">Google Gemini</option>
                      <option value="openai">OpenAI / Compatible Endpoint</option>
                    </select>
                  </div>
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Model Override (optional)</label>
                    <input
                      type="text"
                      value={botAiForm.model || ''}
                      onChange={e => setBotAiForm(s => ({ ...s, model: e.target.value }))}
                      placeholder="e.g. gemini-2.0-flash or gpt-4o-mini"
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Response Style</label>
                    <select
                      value={botAiForm.style || 'conversational'}
                      onChange={e => setBotAiForm(s => ({ ...s, style: e.target.value }))}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                    >
                      <option value="conversational">Warm & Conversational</option>
                      <option value="professional">Professional & Clear</option>
                      <option value="concise">Ultra Concise</option>
                      <option value="enthusiastic">Friendly & Energetic</option>
                    </select>
                  </div>
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Bot Personality / Custom Instructions</label>
                    <input
                      type="text"
                      value={botAiForm.personality || ''}
                      onChange={e => setBotAiForm(s => ({ ...s, personality: e.target.value }))}
                      placeholder="Helpful brand assistant..."
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                    />
                  </div>
                </div>

                <div className="text-xs">
                  <label className="font-semibold text-slate-700 block mb-1">Bot FAQs &amp; Business Knowledge Base</label>
                  <textarea
                    rows={4}
                    value={botAiForm.knowledgeBase || ''}
                    onChange={e => setBotAiForm(s => ({ ...s, knowledgeBase: e.target.value }))}
                    placeholder="Paste FAQs, pricing, hours, booking steps specific to this bot..."
                    className="w-full px-3 py-2 rounded-xl border border-slate-200"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Fallback Response</label>
                    <textarea
                      rows={2}
                      value={botAiForm.fallbackMessage || ''}
                      onChange={e => setBotAiForm(s => ({ ...s, fallbackMessage: e.target.value }))}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                    />
                  </div>
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Human Handoff Keywords</label>
                    <textarea
                      rows={2}
                      value={botAiForm.handoffKeywords || ''}
                      onChange={e => setBotAiForm(s => ({ ...s, handoffKeywords: e.target.value }))}
                      placeholder="human,agent,support,call me,refund"
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                    />
                  </div>
                </div>
              </>
            ) : (
              <>
                <div className="flex items-center justify-between p-3 bg-slate-50 border border-slate-200 rounded-xl">
                  <div>
                    <div className="text-xs font-bold text-slate-800">Enable Telegram AI Auto-Replies</div>
                    <div className="text-[11px] text-slate-500">Automatically answer natural-language questions &amp; follow-ups</div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settingsForm.TELEGRAM_AUTO_REPLY_ENABLED !== '0'}
                    onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_AUTO_REPLY_ENABLED: e.target.checked ? '1' : '0' }))}
                    className="w-4 h-4 text-sky-600"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">AI Provider</label>
                    <select
                      value={settingsForm.TELEGRAM_AI_PROVIDER || 'auto'}
                      onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_AI_PROVIDER: e.target.value }))}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                    >
                      <option value="auto">Auto (Configured Gemini / OpenAI)</option>
                      <option value="gemini">Google Gemini</option>
                      <option value="openai">OpenAI / Compatible Endpoint</option>
                    </select>
                  </div>
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Model Override (optional)</label>
                    <input
                      type="text"
                      value={settingsForm.TELEGRAM_AI_MODEL || ''}
                      onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_AI_MODEL: e.target.value }))}
                      placeholder="e.g. gemini-2.0-flash or gpt-4o-mini"
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Response Style</label>
                    <select
                      value={settingsForm.TELEGRAM_BOT_STYLE || 'conversational'}
                      onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_BOT_STYLE: e.target.value }))}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                    >
                      <option value="conversational">Warm & Conversational</option>
                      <option value="professional">Professional & Clear</option>
                      <option value="concise">Ultra Concise</option>
                      <option value="enthusiastic">Friendly & Energetic</option>
                    </select>
                  </div>
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Bot Personality / Custom Instructions</label>
                    <input
                      type="text"
                      value={settingsForm.TELEGRAM_BOT_PERSONALITY || ''}
                      onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_BOT_PERSONALITY: e.target.value }))}
                      placeholder="Helpful brand assistant..."
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                    />
                  </div>
                </div>

                <div className="text-xs">
                  <label className="font-semibold text-slate-700 block mb-1">Telegram FAQs &amp; Business Knowledge Base</label>
                  <textarea
                    rows={4}
                    value={settingsForm.TELEGRAM_KNOWLEDGE_BASE || ''}
                    onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_KNOWLEDGE_BASE: e.target.value }))}
                    placeholder="Paste FAQs, pricing, hours, booking steps... (Also automatically uses Settings -> Knowledge Base entries)"
                    className="w-full px-3 py-2 rounded-xl border border-slate-200"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Fallback Response</label>
                    <textarea
                      rows={2}
                      value={settingsForm.TELEGRAM_BOT_FALLBACK || ''}
                      onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_BOT_FALLBACK: e.target.value }))}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                    />
                  </div>
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Human Handoff Keywords</label>
                    <textarea
                      rows={2}
                      value={settingsForm.TELEGRAM_HUMAN_HANDOFF_KEYWORDS || ''}
                      onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_HUMAN_HANDOFF_KEYWORDS: e.target.value }))}
                      placeholder="human,agent,support,call me,refund"
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs pt-2 border-t border-slate-100">
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">BotFather Token (leave blank to keep)</label>
                    <input
                      type="password"
                      placeholder="••••••••••••••••"
                      value={botTokenInput}
                      onChange={e => setBotTokenInput(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 font-mono"
                    />
                  </div>
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Default Channel / Alert Chat ID</label>
                    <input
                      type="text"
                      value={settingsForm.TELEGRAM_CHANNEL_ID || ''}
                      onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_CHANNEL_ID: e.target.value }))}
                      placeholder="-1001234567890"
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 font-mono"
                    />
                  </div>
                </div>
              </>
            )}

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={savingSettings}
                className="px-4 py-2 bg-sky-600 hover:bg-sky-700 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5"
              >
                {savingSettings ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                Save Bot &amp; AI Configuration
              </button>
            </div>
          </form>

          {/* Commands Manager */}
          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900">Bot Slash Commands</h3>
                <p className="text-xs text-slate-500">
                  {bots.length > 0 && configBotId
                    ? `Commands for ${botCustomLabel || configBotId} + shared defaults.`
                    : 'Manage /start, /help, and custom commands.'}
                </p>
              </div>
              <button
                type="button"
                onClick={handleSyncCommands}
                disabled={syncingCommands || (!status?.botConnected && bots.length === 0)}
                className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-[11px] font-semibold flex items-center gap-1 disabled:opacity-50"
              >
                {syncingCommands ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
                Sync to Telegram
              </button>
            </div>

            <div className="space-y-2 max-h-64 overflow-y-auto">
              {commands.map(cmd => (
                <div key={cmd.id} className="p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono font-bold text-sky-700">/{cmd.command}</span>
                      <span className={`text-[9px] font-bold uppercase px-1.5 py-0.5 rounded ${
                        cmd.bot_channel_id ? 'bg-indigo-100 text-indigo-700' : 'bg-slate-200 text-slate-600'
                      }`}>
                        {cmd.bot_channel_id ? 'Bot' : 'Shared'}
                      </span>
                    </div>
                    <button
                      onClick={async () => {
                        await api.deleteTelegramCommand(cmd.id);
                        await loadAll();
                      }}
                      className="text-slate-400 hover:text-rose-600"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <div className="text-[11px] font-medium text-slate-600">{cmd.description}</div>
                  <div className="text-[11px] text-slate-500 line-clamp-2">{cmd.response_text}</div>
                </div>
              ))}
            </div>

            <form onSubmit={handleSaveCommand} className="space-y-2 pt-2 border-t border-slate-100 text-xs">
              <div className="font-bold text-slate-700">Add / Update Command</div>
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="text"
                  value={newCmd.command}
                  onChange={e => setNewCmd(c => ({ ...c, command: e.target.value }))}
                  placeholder="/pricing"
                  className="px-3 py-1.5 rounded-xl border border-slate-200 font-mono"
                />
                <input
                  type="text"
                  value={newCmd.description}
                  onChange={e => setNewCmd(c => ({ ...c, description: e.target.value }))}
                  placeholder="Short menu description"
                  className="px-3 py-1.5 rounded-xl border border-slate-200"
                />
              </div>
              <textarea
                rows={2}
                value={newCmd.response_text}
                onChange={e => setNewCmd(c => ({ ...c, response_text: e.target.value }))}
                placeholder="Automated response text when user runs this command..."
                className="w-full px-3 py-1.5 rounded-xl border border-slate-200"
              />
              <button
                type="submit"
                className="w-full py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-semibold flex items-center justify-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" /> Save Command
              </button>
            </form>
          </div>
        </div>
      )}

      <SetupGuideDrawer
        guideId={activeGuideId}
        onClose={() => setActiveGuideId(null)}
        onTestComplete={(_, res) => {
          if (res.success) loadAll();
        }}
      />
    </div>
  );
};
