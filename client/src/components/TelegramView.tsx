import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  Bot,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Edit2,
  ExternalLink,
  FileText,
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
import type { KnowledgeSource, KnowledgeSourceSummary } from '../knowledgeTypes';

export type TelegramSectionTab = 'overview' | 'conversations' | 'knowledge' | 'builder' | 'broadcasts' | 'settings';
type LegacyTelegramTab = 'inbox' | 'scheduled' | 'automation' | 'bots';

interface TelegramViewProps {
  initialTab?: TelegramSectionTab | LegacyTelegramTab;
}

function normalizeTelegramTab(tab?: TelegramSectionTab | LegacyTelegramTab): TelegramSectionTab {
  switch (tab) {
    case 'inbox':
    case 'conversations':
      return 'conversations';
    case 'knowledge':
      return 'knowledge';
    case 'builder':
      return 'builder';
    case 'scheduled':
    case 'broadcasts':
      return 'broadcasts';
    case 'bots':
    case 'automation':
    case 'settings':
      return 'settings';
    default:
      return 'overview';
  }
}

function classifyKnowledgeDocument(source: KnowledgeSource): 'course' | 'company' {
  const category = String(source.metadata?.category || '').toLowerCase();
  const name = String(source.source_name || '').toLowerCase();
  const combined = `${category} ${name}`;
  if (/(company|about|virajetech|overview|profile|faq|policy|contact|placement|general)/.test(combined) && !/(course|syllabus|brochure|curriculum|module|bootcamp|training)/.test(combined)) {
    return 'company';
  }
  return 'course';
}

// Per-bot form state from a bot row: only the bot's OWN overrides, never the
// effective (shared) values, so saving a bot never copies shared settings into it.
function botOverrideForm(bot: any): Record<string, any> {
  const o = (bot && bot.botOverrides) || {};
  return {
    autoReplyEnabled: bot ? bot.aiConfig?.autoReplyEnabled !== false : true,
    autoWelcomeMenu: bot ? bot.aiConfig?.autoWelcomeMenu !== false : true,
    welcomeMessage: o.welcomeMessage || '',
    brandName: o.brandName || '',
    handoffMessage: o.handoffMessage || '',
    notifyChatId: o.notifyChatId || '',
    humanHelp: {
      name: o.humanHelp?.name || '',
      phone: o.humanHelp?.phone || '',
      email: o.humanHelp?.email || '',
      handle: o.humanHelp?.handle || ''
    }
  };
}

export const TelegramView: React.FC<TelegramViewProps> = ({ initialTab = 'overview' }) => {
  const [activeTab, setActiveTab] = useState<TelegramSectionTab>(() => normalizeTelegramTab(initialTab));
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

  // Conversations & Private Enquiries
  const [conversations, setConversations] = useState<any[]>([]);
  const [chatSearch, setChatSearch] = useState('');
  const [convFilter, setConvFilter] = useState<'all' | 'handoff' | 'ai'>('all');
  const [selectedChatId, setSelectedChatId] = useState<string>('');
  const [selectedConvUserId, setSelectedConvUserId] = useState<string>('');
  const [selectedConvBotId, setSelectedConvBotId] = useState<string>('');
  const [chatMessages, setChatMessages] = useState<any[]>([]);
  const [replyText, setReplyText] = useState('');
  const [sendingReply, setSendingReply] = useState(false);
  const [showSimulator, setShowSimulator] = useState(false);

  // Knowledge Base State (read from PostgreSQL Knowledge Hub)
  const [knowledgeSources, setKnowledgeSources] = useState<KnowledgeSource[]>([]);
  const [knowledgeSummary, setKnowledgeSummary] = useState<KnowledgeSourceSummary>({
    total: 0,
    processed: 0,
    processing: 0,
    failed: 0
  });
  const [knowledgeLoading, setKnowledgeLoading] = useState(false);
  const [knowledgeError, setKnowledgeError] = useState<string | null>(null);
  const [knowledgeFilter, setKnowledgeFilter] = useState<'all' | 'courses' | 'company'>('all');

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
  const [newCmdScope, setNewCmdScope] = useState<'shared' | 'bot'>('shared');
  const [syncingCommands, setSyncingCommands] = useState(false);
  const [settingsForm, setSettingsForm] = useState<Record<string, string>>({});
  const [showAdvancedSettings, setShowAdvancedSettings] = useState(false);
  const [botTokenInput, setBotTokenInput] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);

  // Per-Bot AI Configuration Form (when configuring a connected bot)
  const [configBotId, setConfigBotId] = useState<string>('');
  const [botCustomLabel, setBotCustomLabel] = useState('');
  // Holds ONLY this bot's own overrides (blank = use the shared value).
  const [botAiForm, setBotAiForm] = useState<Record<string, any>>(botOverrideForm(null));

  const showToast = (type: 'ok' | 'err', text: string) => {
    setToast({ type, text });
    setTimeout(() => setToast(null), 5000);
  };

  const loadKnowledgeSources = async () => {
    setKnowledgeLoading(true);
    setKnowledgeError(null);
    try {
      const res = await api.getKnowledgeSources({ limit: 50 });
      setKnowledgeSources(res.sources || []);
      setKnowledgeSummary(res.summary || { total: 0, processed: 0, processing: 0, failed: 0 });
    } catch (err: any) {
      setKnowledgeError(err?.message || 'Unable to load Knowledge Base documents.');
    } finally {
      setKnowledgeLoading(false);
    }
  };

  const loadAll = async (botFilter = selectedBotId) => {
    setLoading(true);
    setKnowledgeLoading(true);
    try {
      const botParam = botFilter && botFilter !== 'all' ? botFilter : undefined;
      const [statusRes, botsRes, destsRes, convsRes, schedRes, bcastRes, cmdsRes, settRes, kbRes] = await Promise.all([
        api.getTelegramStatus().catch(() => null),
        api.getTelegramBots().catch(() => ({ bots: [] })),
        api.getTelegramDestinations().catch(() => []),
        api.getTelegramConversations(botParam).catch(() => []),
        api.getScheduledTelegramMessages().catch(() => []),
        api.getTelegramBroadcasts().catch(() => []),
        api.getTelegramCommands(botParam || (configBotId || undefined)).catch(() => []),
        api.getTelegramSettings().catch(() => ({})),
        api.getKnowledgeSources({ limit: 50 }).catch(err => ({ __error: err?.message || 'Unable to load Knowledge Base documents.' }))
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

      if (kbRes && '__error' in kbRes) {
        setKnowledgeError(kbRes.__error);
      } else if (kbRes) {
        setKnowledgeSources(kbRes.sources || []);
        setKnowledgeSummary(kbRes.summary || { total: 0, processed: 0, processing: 0, failed: 0 });
        setKnowledgeError(null);
      }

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
        setBotAiForm(botOverrideForm(targetConfigBot));
      }

      if (!selectedChatId && convsRes.length > 0) {
        setSelectedChatId(convsRes[0].chat_id);
        setSelectedConvUserId(convsRes[0].telegram_user_id || '');
        setSelectedConvBotId(convsRes[0].bot_channel_id || '');
      }
    } finally {
      setLoading(false);
      setKnowledgeLoading(false);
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
      setBotAiForm(botOverrideForm(found));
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
      // Commands are shared by all bots unless "this bot only" is chosen.
      const targetBot = newCmdScope === 'bot' ? (configBotId || (selectedBotId !== 'all' ? selectedBotId : '')) : '';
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
      // 1) Shared settings: apply to every bot.
      const payload: Record<string, string> = { ...settingsForm };
      if (botTokenInput.trim()) {
        payload.TELEGRAM_BOT_TOKEN = botTokenInput.trim();
      } else {
        delete payload.TELEGRAM_BOT_TOKEN;
      }
      await api.saveTelegramSettings(payload);
      setBotTokenInput('');

      // 2) This bot's own overrides (blank fields inherit the shared value).
      if (configBotId && bots.some(b => b.id === configBotId)) {
        await api.saveTelegramBotSettings(configBotId, {
          custom_label: botCustomLabel.trim() || undefined,
          aiConfig: botAiForm
        });
        showToast('ok', `Saved shared settings and "${botCustomLabel || configBotId}" settings!`);
      } else {
        showToast('ok', 'Shared Telegram settings saved!');
      }
      await loadAll();
    } catch (err: any) {
      showToast('err', err.message || 'Failed to save settings');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleUseSharedSettings = async (promote: boolean) => {
    if (!configBotId) return;
    setSavingSettings(true);
    try {
      const res = await api.useSharedTelegramSettings(configBotId, promote);
      showToast('ok', promote
        ? `Moved ${res.promoted?.length || 0} setting(s) into the shared settings for all bots.`
        : 'This bot now uses the shared settings.');
      await loadAll();
    } catch (err: any) {
      showToast('err', err.message || 'Failed to update bot settings');
    } finally {
      setSavingSettings(false);
    }
  };

  const configBot = bots.find(b => b.id === configBotId) as any;

  const pendingHandoffs = useMemo(
    () => conversations.filter(c => c.bot_paused === 1 || c.status === 'escalated'),
    [conversations]
  );

  const filteredConversations = conversations.filter(c => {
    const isHandoff = c.bot_paused === 1 || c.status === 'escalated';
    if (convFilter === 'handoff' && !isHandoff) return false;
    if (convFilter === 'ai' && isHandoff) return false;

    const q = chatSearch.toLowerCase();
    if (!q) return true;
    return (
      String(c.first_name || '').toLowerCase().includes(q) ||
      String(c.username || '').toLowerCase().includes(q) ||
      String(c.chat_id || '').toLowerCase().includes(q) ||
      String(c.bot_name || '').toLowerCase().includes(q) ||
      String(c.last_message || '').toLowerCase().includes(q)
    );
  });

  const filteredKnowledgeSources = useMemo(() => {
    return knowledgeSources.filter(source => {
      if (knowledgeFilter === 'all') return true;
      const category = classifyKnowledgeDocument(source);
      return knowledgeFilter === 'courses' ? category === 'course' : category === 'company';
    });
  }, [knowledgeSources, knowledgeFilter]);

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

  const openConversation = (conv: any) => {
    setSelectedChatId(conv.chat_id);
    setSelectedConvUserId(conv.telegram_user_id || '');
    setSelectedConvBotId(conv.bot_channel_id || '');
    setActiveTab('conversations');
  };

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5 flex-wrap">
            <h1 className="text-xl font-bold text-slate-900 tracking-tight">Telegram Bot &amp; Hub</h1>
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
            Manage customer enquiries, human handoffs, Knowledge Base PDFs, saved drafts, channel announcements, and bot settings.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            onClick={() => loadAll()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-xl transition"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            onClick={() => setActiveTab('settings')}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-sky-700 bg-sky-50 border border-sky-200 hover:bg-sky-100 rounded-xl transition"
          >
            <SettingsIcon className="w-3.5 h-3.5" />
            Bot Settings ({bots.length})
          </button>
          <button
            onClick={handleTestConnection}
            disabled={testingConn || (!status?.botConnected && bots.length === 0)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-xl transition shadow-xs disabled:opacity-50"
          >
            {testingConn ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
            Test Connection
          </button>
        </div>
      </div>

      {/* Active Bot Switcher Bar */}
      {bots.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-2xl p-3 flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500 mr-1">
            Viewing Bot:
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

      {/* 6-Section Navigation */}
      <nav aria-label="Telegram sections" className="flex flex-wrap items-center gap-1.5 border-b border-slate-200 pb-2.5">
        {[
          { id: 'overview', label: 'Overview', icon: ShieldCheck },
          {
            id: 'conversations',
            label: pendingHandoffs.length > 0 ? `Conversations (${pendingHandoffs.length} Handoff)` : `Conversations (${conversations.length})`,
            icon: MessageSquare
          },
          { id: 'knowledge', label: `Knowledge Base (${knowledgeSummary.total})`, icon: BookOpen },
          { id: 'builder', label: 'Message Builder', icon: Edit2 },
          { id: 'broadcasts', label: `Broadcasts (${destinations.length})`, icon: Radio },
          { id: 'settings', label: 'Bot Settings', icon: SettingsIcon }
        ].map(tab => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id as TelegramSectionTab)}
              className={`px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition ${
                active ? 'bg-slate-900 text-white shadow-2xs' : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </nav>

      {/* SECTION 1: OVERVIEW */}
      {activeTab === 'overview' && (
        <div className="space-y-5">
          <div className="bg-sky-50/70 border border-sky-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-slate-900">Telegram Overview</h2>
              <p className="text-xs text-slate-600 mt-0.5">
                Monitor your connected bots, private user enquiries, pending human handoffs, and recent message activity.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setActiveTab('conversations')}
                className="px-3 py-1.5 bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 rounded-xl text-xs font-semibold"
              >
                Open Conversations
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('knowledge')}
                className="px-3 py-1.5 bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 rounded-xl text-xs font-semibold"
              >
                Knowledge Base
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('builder')}
                className="px-3 py-1.5 bg-sky-600 hover:bg-sky-700 text-white rounded-xl text-xs font-semibold"
              >
                Build Message Draft
              </button>
            </div>
          </div>

          {/* Overview Metrics (real PostgreSQL counts) */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="bg-white border border-slate-200 rounded-2xl p-4">
              <div className="text-[11px] font-semibold text-slate-500 flex items-center gap-1.5">
                <Bot className="w-3.5 h-3.5 text-sky-600" /> Connected Bots
              </div>
              <div className="text-lg font-bold text-slate-900 mt-1 truncate">
                {bots.length > 0
                  ? `${bots.filter(b => b.status === 'active').length} of ${bots.length} Online`
                  : status?.botConnected
                    ? status.botUsername || 'Connected'
                    : 'Not Connected'}
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                {status?.botConnected ? 'Bot webhook/polling ready' : 'Add a BotFather token in Bot Settings'}
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-2xl p-4">
              <div className="text-[11px] font-semibold text-slate-500 flex items-center gap-1.5">
                <Users className="w-3.5 h-3.5 text-emerald-600" /> Private Enquiries
              </div>
              <div className="text-lg font-bold text-slate-900 mt-1">
                {conversations.length || status?.stats?.subscribersCount || 0}
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                {status?.stats?.aiReplies || 0} automated AI replies sent
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-2xl p-4">
              <div className="text-[11px] font-semibold text-slate-500 flex items-center gap-1.5">
                <ShieldAlert className="w-3.5 h-3.5 text-rose-600" /> Pending Human Handoffs
              </div>
              <div className="text-lg font-bold text-slate-900 mt-1">
                {pendingHandoffs.length || status?.stats?.escalatedMessages || 0}
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                {pendingHandoffs.length > 0 ? 'Waiting for a team reply' : 'No unanswered handoffs'}
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-2xl p-4">
              <div className="text-[11px] font-semibold text-slate-500 flex items-center gap-1.5">
                <Radio className="w-3.5 h-3.5 text-indigo-600" /> Channels &amp; Broadcasts
              </div>
              <div className="text-lg font-bold text-slate-900 mt-1">{broadcasts.length}</div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                {destinations.length} channel(s) • {status?.stats?.scheduledPending || 0} scheduled
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Connected Bots Status */}
            <div className="lg:col-span-5 bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                    <Bot className="w-4 h-4 text-sky-600" /> Connected Bots
                  </h3>
                  <p className="text-xs text-slate-500">Live connection status for your Telegram bots.</p>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveTab('settings')}
                  className="text-xs font-semibold text-sky-600 hover:underline"
                >
                  Manage →
                </button>
              </div>

              {bots.length === 0 ? (
                <div className="p-4 rounded-xl bg-slate-50 border border-dashed border-slate-300 text-center space-y-2">
                  <p className="text-xs text-slate-600 font-medium">No Telegram bot connected yet.</p>
                  <p className="text-[11px] text-slate-500">
                    Connect your @BotFather token in Bot Settings to start receiving student enquiries.
                  </p>
                  <button
                    type="button"
                    onClick={() => setActiveTab('settings')}
                    className="px-3 py-1.5 bg-sky-600 text-white rounded-xl text-xs font-semibold"
                  >
                    Connect Telegram Bot
                  </button>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {bots.map(bot => (
                    <div key={bot.id} className="p-3 rounded-xl border border-slate-200 bg-slate-50/70 flex items-center justify-between gap-2">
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
                        <div className="text-[11px] text-slate-500 mt-0.5">
                          {bot.subscribersCount || 0} enquiries • AI Auto-Reply: {bot.aiConfig?.autoReplyEnabled !== false ? 'On' : 'Off'}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleTestBot(bot.id)}
                          disabled={testingBotId === bot.id}
                          className="px-2.5 py-1 bg-white border border-slate-200 hover:bg-sky-50 text-sky-700 rounded-lg text-[11px] font-semibold"
                        >
                          {testingBotId === bot.id ? 'Testing...' : 'Test'}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setConfigBotId(bot.id);
                            setActiveTab('settings');
                          }}
                          className="px-2.5 py-1 bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 rounded-lg text-[11px] font-semibold"
                        >
                          Settings
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Pending Human Handoffs */}
            <div className="lg:col-span-7 bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                    <ShieldAlert className="w-4 h-4 text-rose-600" /> Pending Human Handoffs ({pendingHandoffs.length})
                  </h3>
                  <p className="text-xs text-slate-500">
                    Users who clicked "Talk to Human" or asked to speak with admissions.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setConvFilter('handoff');
                    setActiveTab('conversations');
                  }}
                  className="text-xs font-semibold text-sky-600 hover:underline"
                >
                  Review All →
                </button>
              </div>

              {pendingHandoffs.length === 0 ? (
                <div className="p-6 rounded-xl bg-slate-50 border border-dashed border-slate-200 text-center space-y-1.5">
                  <p className="text-xs font-semibold text-slate-700">No pending human handoffs</p>
                  <p className="text-[11px] text-slate-500">
                    When someone clicks "Talk to Human" in Telegram, their enquiry appears here for team follow-up.
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-slate-100 max-h-72 overflow-y-auto">
                  {pendingHandoffs.map(conv => (
                    <div key={`${conv.bot_channel_id || 'legacy'}_${conv.chat_id}_${conv.telegram_user_id || 'u'}`} className="py-2.5 flex items-center justify-between gap-3 text-xs">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-bold text-slate-900 truncate">
                            {conv.first_name || conv.username || conv.chat_id}
                          </span>
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-rose-100 text-rose-800">
                            {conv.status === 'escalated' ? 'Needs Admissions Reply' : 'Paused for Human'}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-500 truncate mt-0.5">
                          {conv.last_message || 'Requested human support'}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => openConversation(conv)}
                        className="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-[11px] font-semibold shrink-0"
                      >
                        Reply Now
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Recent Message & Bot Activity */}
          <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <History className="w-4 h-4 text-indigo-600" /> Recent Message &amp; Bot Activity
                </h3>
                <p className="text-xs text-slate-500">Latest real-time events recorded in PostgreSQL.</p>
              </div>
              <button
                type="button"
                onClick={() => setActiveTab('broadcasts')}
                className="text-xs font-semibold text-sky-600 hover:underline"
              >
                View Broadcasts →
              </button>
            </div>
            {(status?.logs || []).length === 0 ? (
              <p className="text-xs text-slate-400 py-6 text-center">No Telegram activity logs recorded yet.</p>
            ) : (
              <div className="divide-y divide-slate-100 max-h-64 overflow-y-auto">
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

      {/* SECTION 2: CONVERSATIONS (Private 1-to-1 User Enquiries) */}
      {activeTab === 'conversations' && (
        <div className="space-y-4">
          <div className="bg-slate-50 border border-slate-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-slate-900">Private User Conversations</h2>
              <p className="text-xs text-slate-600 mt-0.5">
                Search and reply to private 1-to-1 student and lead enquiries. Public channels are managed separately under Broadcasts.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowSimulator(s => !s)}
              className="px-3 py-1.5 bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 rounded-xl text-xs font-semibold flex items-center gap-1.5 shrink-0"
            >
              <Bot className="w-3.5 h-3.5 text-indigo-600" />
              {showSimulator ? 'Hide Test Simulator' : 'Test Bot Reply (Simulator)'}
              {showSimulator ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
          </div>

          {showSimulator && (
            <form onSubmit={handleSimulateIncoming} className="bg-white border border-indigo-200 rounded-2xl p-4 flex flex-wrap items-center gap-2">
              <span className="text-xs font-bold text-slate-700 flex items-center gap-1.5 mr-2">
                <Bot className="w-4 h-4 text-sky-600" /> Simulate Incoming Message:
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
                placeholder="Try /start, ask about a course, or ask for a human..."
                className="flex-1 min-w-[220px] px-3 py-1.5 rounded-xl border border-slate-200 text-xs"
              />
              <button
                type="submit"
                disabled={simulating || !simMsg.trim()}
                className="px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
              >
                {simulating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
                Run Test Message
              </button>
            </form>
          )}

          {/* Two-Pane Private Inbox */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 bg-white border border-slate-200 rounded-2xl overflow-hidden min-h-[460px]">
            {/* Left Sidebar: Users */}
            <div className="lg:col-span-4 border-r border-slate-200 flex flex-col">
              <div className="p-3 border-b border-slate-100 space-y-2.5">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
                  <input
                    type="text"
                    value={chatSearch}
                    onChange={e => setChatSearch(e.target.value)}
                    placeholder="Search user name, @handle, or chat ID..."
                    className="w-full pl-8 pr-3 py-1.5 bg-slate-50 border border-slate-200 rounded-xl text-xs outline-none"
                  />
                </div>
                <div className="flex items-center gap-1 text-[11px]">
                  {[
                    { id: 'all', label: `All (${conversations.length})` },
                    { id: 'handoff', label: `Human Handoff (${pendingHandoffs.length})` },
                    { id: 'ai', label: `AI Active (${Math.max(0, conversations.length - pendingHandoffs.length)})` }
                  ].map(pill => (
                    <button
                      key={pill.id}
                      type="button"
                      onClick={() => setConvFilter(pill.id as 'all' | 'handoff' | 'ai')}
                      className={`px-2 py-1 rounded-lg font-semibold transition ${
                        convFilter === pill.id
                          ? 'bg-slate-900 text-white'
                          : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                    >
                      {pill.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex-1 overflow-y-auto divide-y divide-slate-100 max-h-[420px]">
                {filteredConversations.length === 0 ? (
                  <div className="p-6 text-center space-y-1.5">
                    <p className="text-xs font-semibold text-slate-600">
                      {conversations.length === 0 ? 'No private conversations yet' : 'No matching conversations'}
                    </p>
                    <p className="text-[11px] text-slate-400">
                      {conversations.length === 0
                        ? 'When someone messages your Telegram bot directly, their enquiry appears here.'
                        : 'Try clearing your search or switching the filter above.'}
                    </p>
                  </div>
                ) : (
                  filteredConversations.map(c => (
                    <button
                      key={`${c.bot_channel_id || 'legacy'}_${c.chat_id}_${c.telegram_user_id || 'legacy_user'}`}
                      onClick={() => openConversation(c)}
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
                              : 'bg-emerald-50 text-emerald-700'
                        }`}>
                          {c.bot_paused === 1 ? 'Human Takeover' : c.status === 'escalated' ? 'Handoff' : 'AI Active'}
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
                        {activeConversation.first_name || 'User'} {activeConversation.username ? `(@${activeConversation.username.replace(/^@/, '')})` : ''}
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
                          <UserCheck className="w-3.5 h-3.5" /> Resume AI Replies
                        </>
                      ) : (
                        <>
                          <PauseCircle className="w-3.5 h-3.5" /> Take Over Manually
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
                            {msg.is_escalated === 1 && <span className="px-1 rounded bg-rose-500 text-white">Handoff</span>}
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
                      placeholder="Write a personal reply to this Telegram user..."
                      className="flex-1 px-3.5 py-2 rounded-xl border border-slate-200 text-xs outline-none focus:border-sky-500"
                    />
                    <button
                      type="submit"
                      disabled={sendingReply || !replyText.trim()}
                      className="px-4 py-2 bg-sky-600 hover:bg-sky-700 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
                    >
                      {sendingReply ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                      Send Reply
                    </button>
                  </form>
                </>
              ) : (
                <div className="flex-1 flex items-center justify-center text-xs text-slate-400 p-8 text-center">
                  Select a private conversation on the left to read the thread or send a manual reply.
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* SECTION 3: KNOWLEDGE BASE */}
      {activeTab === 'knowledge' && (
        <div className="space-y-5">
          <div className="bg-emerald-50/70 border border-emerald-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-slate-900">Knowledge Base Documents</h2>
              <p className="text-xs text-slate-600 mt-0.5">
                View uploaded course PDFs and verified company documents stored in PostgreSQL. Your bot uses these automatically to answer menu clicks and questions.
              </p>
            </div>
            <button
              type="button"
              onClick={loadKnowledgeSources}
              disabled={knowledgeLoading}
              className="px-3 py-1.5 bg-white border border-emerald-200 hover:bg-emerald-50 text-emerald-800 rounded-xl text-xs font-semibold flex items-center gap-1.5 shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${knowledgeLoading ? 'animate-spin' : ''}`} />
              Refresh Documents
            </button>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="bg-white border border-slate-200 rounded-2xl p-4">
              <div className="text-[11px] font-semibold text-slate-500">Total Documents</div>
              <div className="text-lg font-bold text-slate-900 mt-1">{knowledgeSummary.total}</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-2xl p-4">
              <div className="text-[11px] font-semibold text-slate-500">Ready for Bot</div>
              <div className="text-lg font-bold text-emerald-700 mt-1">{knowledgeSummary.processed}</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-2xl p-4">
              <div className="text-[11px] font-semibold text-slate-500">Course PDFs</div>
              <div className="text-lg font-bold text-sky-700 mt-1">
                {knowledgeSources.filter(s => classifyKnowledgeDocument(s) === 'course').length}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-2xl p-4">
              <div className="text-[11px] font-semibold text-slate-500">Company Docs</div>
              <div className="text-lg font-bold text-indigo-700 mt-1">
                {knowledgeSources.filter(s => classifyKnowledgeDocument(s) === 'company').length}
              </div>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
              <div className="flex items-center gap-1.5">
                {[
                  { id: 'all', label: `All (${knowledgeSources.length})` },
                  { id: 'courses', label: 'Course Materials & PDFs' },
                  { id: 'company', label: 'Company Information' }
                ].map(f => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setKnowledgeFilter(f.id as 'all' | 'courses' | 'company')}
                    className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition ${
                      knowledgeFilter === f.id
                        ? 'bg-slate-900 text-white'
                        : 'bg-slate-50 border border-slate-200 text-slate-600 hover:bg-white'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
              <span className="text-[11px] text-slate-500">
                Upload or remove PDFs from the main Knowledge Hub navigation tab.
              </span>
            </div>

            {knowledgeError && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700 flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{knowledgeError}</span>
              </div>
            )}

            {knowledgeLoading && knowledgeSources.length === 0 ? (
              <div className="py-10 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin text-sky-600" />
                Loading PostgreSQL Knowledge Base documents...
              </div>
            ) : filteredKnowledgeSources.length === 0 ? (
              <div className="p-6 rounded-xl bg-slate-50 border border-dashed border-slate-300 text-center space-y-1.5">
                <p className="text-xs font-semibold text-slate-700">No documents found in this filter</p>
                <p className="text-[11px] text-slate-500">
                  Upload course brochures (PDF) or company facts in Knowledge Hub so your Telegram bot can quote accurate details and share PDF download links.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {filteredKnowledgeSources.map(doc => {
                  const kind = classifyKnowledgeDocument(doc);
                  const statusLabel = doc.display_status || doc.ingestion_status || 'unknown';
                  const ready = /ready|processed|completed|active/i.test(statusLabel) || doc.is_active;
                  return (
                    <div key={doc.id} className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <FileText className="w-4 h-4 text-sky-600 shrink-0" />
                          <span className="font-bold text-slate-900 truncate">{doc.source_name}</span>
                          <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-700 text-[10px] font-bold uppercase">
                            {doc.source_type}
                          </span>
                          <span className={`px-2 py-0.5 rounded text-[10px] font-semibold ${
                            kind === 'course' ? 'bg-sky-50 text-sky-700' : 'bg-indigo-50 text-indigo-700'
                          }`}>
                            {kind === 'course' ? 'Course PDF / Guide' : 'Company Info'}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-500 flex flex-wrap gap-2">
                          <span>{doc.actual_chunk_count || 0} indexed section(s)</span>
                          <span>•</span>
                          <span>Updated {new Date(doc.updated_at || doc.created_at).toLocaleDateString()}</span>
                          {doc.source_uri && (
                            <>
                              <span>•</span>
                              <span className="font-mono truncate max-w-xs">{doc.source_uri}</span>
                            </>
                          )}
                        </div>
                      </div>
                      <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase shrink-0 ${
                        ready ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'
                      }`}>
                        {statusLabel}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* SECTION 4: MESSAGE BUILDER (Drafts & Interactive Cards) */}
      {activeTab === 'builder' && (
        <div className="space-y-4">
          <div className="bg-slate-50 border border-slate-200 rounded-2xl p-4">
            <h2 className="text-sm font-bold text-slate-900">Message Builder &amp; Saved Drafts</h2>
            <p className="text-xs text-slate-600 mt-0.5">
              Compose Telegram announcements, polls, and messages with inline buttons. Save reusable drafts without sending immediately.
            </p>
          </div>
          <TelegramMessageBuilder
            defaultChatId={status?.channelId || ''}
            bots={bots}
            destinations={destinations}
            conversations={conversations}
            selectedBotId={selectedBotId}
            onSuccess={() => loadAll()}
          />
        </div>
      )}

      {/* SECTION 5: BROADCASTS (Channels, Announcements & Scheduled Queue) */}
      {activeTab === 'broadcasts' && (
        <div className="space-y-6">
          <div className="bg-indigo-50/70 border border-indigo-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-slate-900">Channel Announcements &amp; Broadcasts</h2>
              <p className="text-xs text-slate-600 mt-0.5">
                Manage public Telegram channels and groups, view announcement delivery history, and schedule broadcasts separately from private user chats.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setActiveTab('builder')}
              className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 shrink-0"
            >
              <Plus className="w-3.5 h-3.5" /> Create Announcement
            </button>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Left: Channels & Groups */}
            <div className="lg:col-span-6 bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
              <div className="border-b border-slate-100 pb-3">
                <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <Hash className="w-4 h-4 text-indigo-600" /> Connected Channels &amp; Groups ({visibleDestinations.length})
                </h3>
                <p className="text-xs text-slate-500">Add announcement channels or community groups and choose which bot posts to each.</p>
              </div>

              {visibleDestinations.length === 0 ? (
                <div className="p-4 rounded-xl bg-slate-50 border border-dashed border-slate-300 text-xs text-slate-500 text-center">
                  No broadcast channels or groups registered{selectedBotId !== 'all' ? ' for this bot' : ''} yet.
                </div>
              ) : (
                <div className="space-y-2.5 max-h-72 overflow-y-auto pr-1">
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
                              Test
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingDest(dest)}
                              className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg"
                              title="Edit Channel"
                            >
                              <Edit2 className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteDestination(dest)}
                              className="p-1.5 text-slate-400 hover:text-rose-600 rounded-lg"
                              title="Remove Channel"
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
                  <Plus className="w-3.5 h-3.5 text-indigo-600" /> Add Channel or Group
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={newDestLabel}
                    onChange={e => setNewDestLabel(e.target.value)}
                    placeholder="Display Name (e.g. Course Updates)"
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
                  Verify &amp; Add Channel
                </button>
              </form>
            </div>

            {/* Right: Scheduled Announcements Queue */}
            <div className="lg:col-span-6 bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                    <Calendar className="w-4 h-4 text-amber-600" /> Scheduled Announcements ({scheduledJobs.length})
                  </h3>
                  <p className="text-xs text-slate-500">Queued posts and polls sent automatically at their scheduled time.</p>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveTab('builder')}
                  className="px-3 py-1.5 bg-sky-600 text-white rounded-xl text-xs font-semibold flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" /> Schedule Post
                </button>
              </div>

              {scheduledJobs.length === 0 ? (
                <div className="p-6 rounded-xl bg-slate-50 border border-dashed border-slate-300 text-center space-y-1.5">
                  <p className="text-xs font-semibold text-slate-600">No scheduled announcements yet</p>
                  <p className="text-[11px] text-slate-400">
                    Use the Message Builder tab and choose "Schedule" to queue announcements here.
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-slate-100 max-h-96 overflow-y-auto">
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
                          {' '}• {new Date(job.scheduled_at).toLocaleString()}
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
                          {job.status === 'failed' ? 'Retry' : 'Send Now'}
                        </button>
                        <button
                          onClick={async () => {
                            await api.deleteScheduledTelegramMessage(job.id);
                            await loadAll();
                          }}
                          className="p-1.5 text-slate-400 hover:text-rose-600 rounded-lg"
                          title="Delete scheduled item"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Broadcast & Post History */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <Radio className="w-4 h-4 text-indigo-600" /> Broadcast Delivery History ({broadcasts.length})
              </h3>
              {broadcasts.length === 0 ? (
                <p className="text-xs text-slate-400 py-4 text-center">No announcements broadcast yet.</p>
              ) : (
                <div className="divide-y divide-slate-100 max-h-72 overflow-y-auto">
                  {broadcasts.map(b => (
                    <div key={b.id} className="py-2.5 flex items-center justify-between text-xs gap-3">
                      <div className="min-w-0">
                        <div className="font-semibold text-slate-800 truncate">{b.title}</div>
                        <div className="text-[11px] text-slate-500">
                          {b.message_type} • Audience: {b.audience} • {new Date(b.created_at).toLocaleString()}
                        </div>
                      </div>
                      <span className="font-mono text-xs font-bold text-emerald-700 shrink-0">
                        {b.delivered_count}/{b.total_targets} delivered
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <Send className="w-4 h-4 text-sky-600" /> Published Channel Posts
              </h3>
              {(status?.publishingHistory || []).length === 0 ? (
                <p className="text-xs text-slate-400 py-4 text-center">No published channel posts yet.</p>
              ) : (
                <div className="divide-y divide-slate-100 max-h-72 overflow-y-auto">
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
          </div>
        </div>
      )}

      {/* SECTION 6: BOT SETTINGS (Connection Status, Welcome & Inline Menu, AI, and Advanced Settings) */}
      {activeTab === 'settings' && (
        <div className="space-y-6">
          <div className="bg-slate-50 border border-slate-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-slate-900">Bot Settings &amp; Connection</h2>
              <p className="text-xs text-slate-600 mt-0.5">
                Connect your Telegram bot, customize the welcome message and inline menu, and tune AI replies.
              </p>
            </div>
            <HowToConnectButton onClick={() => setActiveGuideId('telegram')} />
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Left: Connected Bots + Setup Instructions + Connect Form */}
            <div className="lg:col-span-5 bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
              <div className="border-b border-slate-100 pb-3">
                <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <Bot className="w-4 h-4 text-sky-600" /> Connected Bots &amp; Status ({bots.length})
                </h3>
                <p className="text-xs text-slate-500">Test connections or add another Telegram bot token from @BotFather.</p>
              </div>

              {bots.length === 0 ? (
                <div className="p-4 rounded-xl bg-slate-50 border border-dashed border-slate-300 text-xs text-slate-500 text-center space-y-1">
                  <p className="font-semibold text-slate-700">No bots connected yet</p>
                  <p>Open Telegram, message @BotFather to get a bot token, then paste it below.</p>
                </div>
              ) : (
                <div className="space-y-2.5 max-h-72 overflow-y-auto pr-1">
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
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            {bot.subscribersCount || 0} user(s) • AI: {bot.aiConfig?.autoReplyEnabled !== false ? 'On' : 'Off'}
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
                            }}
                            className="px-2.5 py-1 bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 rounded-lg text-[11px] font-semibold"
                          >
                            Edit AI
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
                <input
                  type="text"
                  value={newBotLabel}
                  onChange={e => setNewBotLabel(e.target.value)}
                  placeholder="Bot Name (e.g. Admissions Assistant)"
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
                <input
                  type="password"
                  required
                  value={newBotToken}
                  onChange={e => setNewBotToken(e.target.value)}
                  placeholder="BotFather Token (123456:ABC...)"
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 font-mono"
                />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={newBotChannelId}
                    onChange={e => setNewBotChannelId(e.target.value)}
                    placeholder="Optional Channel ID (-100...)"
                    className="px-3 py-2 rounded-xl border border-slate-200 font-mono"
                  />
                  <input
                    type="text"
                    value={newBotDestLabel}
                    onChange={e => setNewBotDestLabel(e.target.value)}
                    placeholder="Channel Label (Optional)"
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

            {/* Right: shared settings (all bots) + this bot's own settings */}
            <form onSubmit={handleSaveSettings} className="lg:col-span-7 bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
              <div className="border-b border-slate-100 pb-3">
                <h3 className="text-sm font-bold text-slate-900">Course-Enquiry Flow &amp; AI Settings</h3>
                <p className="text-xs text-slate-500">
                  Every connected bot uses the same Knowledge Base, menu and enquiry flow. Each bot keeps its own token,
                  chats, leads and (optionally) its own welcome text, branding, support contact and alert chat.
                </p>
              </div>

              <div className="p-3 bg-sky-50/70 border border-sky-200 rounded-xl text-[11px] text-sky-900 space-y-1">
                <div className="font-bold">Shared Inline Main Menu (same for every bot)</div>
                <p className="text-sky-800">
                  Course Details • Fees • Online Classes • Class Timings • About Company • Talk to Human • Explore All Courses • Main Menu
                </p>
              </div>

              {/* ---------------- Shared settings (all bots) ---------------- */}
              <div className="p-3 border border-emerald-200 bg-emerald-50/40 rounded-xl space-y-3 text-xs">
                <div>
                  <div className="font-bold text-emerald-900">Shared by all bots</div>
                  <div className="text-[11px] text-emerald-800">Changes here apply to every connected bot (current and future).</div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={settingsForm.TELEGRAM_AUTO_REPLY_ENABLED !== '0'}
                      onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_AUTO_REPLY_ENABLED: e.target.checked ? '1' : '0' }))}
                    />
                    <span className="font-semibold text-slate-700">AI auto-replies on by default</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={settingsForm.TELEGRAM_AUTO_WELCOME_MENU !== '0'}
                      onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_AUTO_WELCOME_MENU: e.target.checked ? '1' : '0' }))}
                    />
                    <span className="font-semibold text-slate-700">Show welcome menu by default</span>
                  </label>
                </div>
                <div>
                  <label className="font-semibold text-slate-700 block mb-1">Default Welcome Message</label>
                  <textarea
                    rows={3}
                    value={settingsForm.TELEGRAM_BOT_WELCOME || ''}
                    onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_BOT_WELCOME: e.target.value }))}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200"
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">AI Provider</label>
                    <select
                      value={settingsForm.TELEGRAM_AI_PROVIDER || 'auto'}
                      onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_AI_PROVIDER: e.target.value }))}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                    >
                      <option value="auto">Auto (Configured Gemini / OpenAI / Groq)</option>
                      <option value="gemini">Google Gemini</option>
                      <option value="openai">OpenAI / Compatible Endpoint</option>
                      <option value="groq">Groq</option>
                      <option value="anthropic">Anthropic Claude</option>
                    </select>
                  </div>
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Tone &amp; Style</label>
                    <select
                      value={settingsForm.TELEGRAM_BOT_STYLE || 'conversational'}
                      onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_BOT_STYLE: e.target.value }))}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                    >
                      <option value="conversational">Warm &amp; Conversational</option>
                      <option value="professional">Professional &amp; Clear</option>
                      <option value="concise">Ultra Concise</option>
                      <option value="enthusiastic">Friendly &amp; Energetic</option>
                    </select>
                  </div>
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Model Override (optional)</label>
                    <input
                      type="text"
                      value={settingsForm.TELEGRAM_AI_MODEL || ''}
                      onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_AI_MODEL: e.target.value }))}
                      placeholder="e.g. gemini-2.5-flash"
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                    />
                  </div>
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Personality</label>
                    <input
                      type="text"
                      value={settingsForm.TELEGRAM_BOT_PERSONALITY || ''}
                      onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_BOT_PERSONALITY: e.target.value }))}
                      placeholder="Helpful course advisor..."
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                    />
                  </div>
                </div>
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
                  <label className="font-semibold text-slate-700 block mb-1">Supplemental Notes (Knowledge Base documents are used automatically)</label>
                  <textarea
                    rows={3}
                    value={settingsForm.TELEGRAM_KNOWLEDGE_BASE || ''}
                    onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_KNOWLEDGE_BASE: e.target.value }))}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200"
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Human Handoff Keywords</label>
                    <input
                      type="text"
                      value={settingsForm.TELEGRAM_HUMAN_HANDOFF_KEYWORDS || ''}
                      onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_HUMAN_HANDOFF_KEYWORDS: e.target.value }))}
                      placeholder="human, agent, support"
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                    />
                  </div>
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Human Handoff Message</label>
                    <input
                      type="text"
                      value={settingsForm.TELEGRAM_HUMAN_HANDOFF_MESSAGE || ''}
                      onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_HUMAN_HANDOFF_MESSAGE: e.target.value }))}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                    />
                  </div>
                </div>
                <div className="font-semibold text-slate-800 pt-1">Default human-support contact</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {([
                    ['TELEGRAM_HUMAN_HELP_NAME', 'Contact name', 'Admissions & Support Team'],
                    ['TELEGRAM_HUMAN_HELP_PHONE', 'Phone', '+91 ...'],
                    ['TELEGRAM_HUMAN_HELP_EMAIL', 'Email', 'support@...'],
                    ['TELEGRAM_HUMAN_HELP_HANDLE', 'Telegram handle', '@support']
                  ] as const).map(([key, label, ph]) => (
                    <div key={key}>
                      <label className="font-semibold text-slate-700 block mb-1">{label}</label>
                      <input
                        type="text"
                        value={settingsForm[key] || ''}
                        onChange={e => setSettingsForm(s => ({ ...s, [key]: e.target.value }))}
                        placeholder={ph}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200"
                      />
                    </div>
                  ))}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Default bot for alerts</label>
                    <select
                      value={settingsForm.TELEGRAM_DEFAULT_BOT_ID || ''}
                      onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_DEFAULT_BOT_ID: e.target.value }))}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                    >
                      <option value="">{bots.length === 1 ? 'The only connected bot' : 'None (alerts without a bot are skipped)'}</option>
                      {bots.map(b => (
                        <option key={b.id} value={b.id}>{b.custom_label || b.display_name}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Default alert chat ID</label>
                    <input
                      type="text"
                      value={settingsForm.TELEGRAM_DEFAULT_NOTIFY_CHAT_ID || ''}
                      onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_DEFAULT_NOTIFY_CHAT_ID: e.target.value }))}
                      placeholder="-1001234567890"
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 font-mono"
                    />
                  </div>
                </div>
              </div>

              {/* ---------------- This bot only ---------------- */}
              {bots.length > 0 && (
                <div className="p-3 border border-slate-200 bg-slate-50 rounded-xl space-y-3 text-xs">
                  <div>
                    <div className="font-bold text-slate-900">This bot only</div>
                    <div className="text-[11px] text-slate-500">Leave a field blank to use the shared value shown in grey.</div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="font-bold text-slate-700 block mb-1">Bot Being Configured</label>
                      <select
                        value={configBotId}
                        onChange={e => setConfigBotId(e.target.value)}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                      >
                        {bots.map(b => (
                          <option key={b.id} value={b.id}>
                            {b.custom_label || b.display_name} ({b.username ? `@${b.username.replace(/^@/, '')}` : b.id})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="font-bold text-slate-700 block mb-1">Display Name</label>
                      <input
                        type="text"
                        value={botCustomLabel}
                        onChange={e => setBotCustomLabel(e.target.value)}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                      />
                    </div>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={botAiForm.autoReplyEnabled !== false}
                        onChange={e => setBotAiForm(s => ({ ...s, autoReplyEnabled: e.target.checked }))}
                      />
                      <span className="font-semibold text-slate-700">AI auto-replies for this bot</span>
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={botAiForm.autoWelcomeMenu !== false}
                        onChange={e => setBotAiForm(s => ({ ...s, autoWelcomeMenu: e.target.checked }))}
                      />
                      <span className="font-semibold text-slate-700">Welcome menu for this bot</span>
                    </label>
                  </div>

                  {(configBot?.aiConfig?.legacyOverrides?.length || 0) > 0 && (
                    <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-[11px] text-amber-900 space-y-2">
                      <div>
                        This bot still has its own older AI settings ({configBot?.aiConfig?.legacyOverrides?.join(', ')}), so its
                        answers can differ from other bots.
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => handleUseSharedSettings(true)}
                          className="px-2.5 py-1 bg-amber-600 hover:bg-amber-700 text-white rounded-lg font-semibold"
                        >
                          Make these the shared settings for all bots
                        </button>
                        <button
                          type="button"
                          onClick={() => handleUseSharedSettings(false)}
                          className="px-2.5 py-1 bg-white border border-amber-300 rounded-lg font-semibold"
                        >
                          Discard them and use the shared settings
                        </button>
                      </div>
                    </div>
                  )}

                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Welcome Message (optional)</label>
                    <textarea
                      rows={3}
                      value={botAiForm.welcomeMessage || ''}
                      onChange={e => setBotAiForm(s => ({ ...s, welcomeMessage: e.target.value }))}
                      placeholder={settingsForm.TELEGRAM_BOT_WELCOME || 'Uses the shared welcome message'}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                    />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">Brand Name (optional)</label>
                      <input
                        type="text"
                        value={botAiForm.brandName || ''}
                        onChange={e => setBotAiForm(s => ({ ...s, brandName: e.target.value }))}
                        placeholder="Uses the workspace brand"
                        className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                      />
                    </div>
                    <div>
                      <label className="font-semibold text-slate-700 block mb-1">Alert chat ID for this bot (optional)</label>
                      <input
                        type="text"
                        value={botAiForm.notifyChatId || ''}
                        onChange={e => setBotAiForm(s => ({ ...s, notifyChatId: e.target.value }))}
                        placeholder={settingsForm.TELEGRAM_DEFAULT_NOTIFY_CHAT_ID || '-1001234567890'}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white font-mono"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="font-semibold text-slate-700 block mb-1">Human Handoff Message (optional)</label>
                    <input
                      type="text"
                      value={botAiForm.handoffMessage || ''}
                      onChange={e => setBotAiForm(s => ({ ...s, handoffMessage: e.target.value }))}
                      placeholder={settingsForm.TELEGRAM_HUMAN_HANDOFF_MESSAGE || 'Uses the shared handoff message'}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                    />
                  </div>
                  <div className="font-semibold text-slate-800 pt-1">Human-support contact for this bot (optional)</div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {([
                      ['name', 'Contact name', 'TELEGRAM_HUMAN_HELP_NAME'],
                      ['phone', 'Phone', 'TELEGRAM_HUMAN_HELP_PHONE'],
                      ['email', 'Email', 'TELEGRAM_HUMAN_HELP_EMAIL'],
                      ['handle', 'Telegram handle', 'TELEGRAM_HUMAN_HELP_HANDLE']
                    ] as const).map(([field, label, sharedKey]) => (
                      <div key={field}>
                        <label className="font-semibold text-slate-700 block mb-1">{label}</label>
                        <input
                          type="text"
                          value={botAiForm.humanHelp?.[field] || ''}
                          onChange={e => setBotAiForm(s => ({ ...s, humanHelp: { ...(s.humanHelp || {}), [field]: e.target.value } }))}
                          placeholder={settingsForm[sharedKey] || 'Uses the shared contact'}
                          className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                        />
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex justify-end pt-1">
                <button
                  type="submit"
                  disabled={savingSettings}
                  className="px-4 py-2 bg-sky-600 hover:bg-sky-700 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5"
                >
                  {savingSettings ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                  Save Settings
                </button>
              </div>
            </form>
          </div>

          {/* Progressive Disclosure: Advanced Settings (Slash Commands, Model Override, Fallback Credentials) */}
          <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
            <button
              type="button"
              onClick={() => setShowAdvancedSettings(s => !s)}
              className="w-full px-5 py-3.5 flex items-center justify-between text-left hover:bg-slate-50 transition"
            >
              <div>
                <div className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                  <Terminal className="w-3.5 h-3.5 text-violet-600" />
                  Advanced Options (Slash Commands, AI Overrides &amp; Global Token)
                </div>
                <div className="text-[11px] text-slate-500">
                  Optional developer settings for BotFather slash commands, model overrides, and supplemental prompts.
                </div>
              </div>
              {showAdvancedSettings ? <ChevronUp className="w-4 h-4 text-slate-500" /> : <ChevronDown className="w-4 h-4 text-slate-500" />}
            </button>

            {showAdvancedSettings && (
              <div className="p-5 border-t border-slate-200 grid grid-cols-1 lg:grid-cols-12 gap-5">
                {/* Legacy single-bot token (only used while no bot is connected) */}
                <form onSubmit={handleSaveSettings} className="lg:col-span-6 space-y-3 text-xs">
                  {bots.length > 0 ? (
                    <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl text-[11px] text-slate-600">
                      AI settings now live in the shared section above. Each connected bot keeps its own token; the old
                      single-bot token below is ignored while any bot is connected.
                    </div>
                  ) : (
                    <>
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
                        <label className="font-semibold text-slate-700 block mb-1">Default Channel ID</label>
                        <input
                          type="text"
                          value={settingsForm.TELEGRAM_CHANNEL_ID || ''}
                          onChange={e => setSettingsForm(s => ({ ...s, TELEGRAM_CHANNEL_ID: e.target.value }))}
                          placeholder="-1001234567890"
                          className="w-full px-3 py-2 rounded-xl border border-slate-200 font-mono"
                        />
                      </div>
                      <button
                        type="submit"
                        disabled={savingSettings}
                        className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5"
                      >
                        <Save className="w-3.5 h-3.5" /> Save Advanced Settings
                      </button>
                    </>
                  )}
                </form>

                {/* BotFather Slash Commands */}
                <div className="lg:col-span-6 space-y-3 text-xs">
                  <div className="flex items-center justify-between">
                    <div>
                      <div className="font-bold text-slate-900">Slash Commands ({commands.length})</div>
                      <div className="text-[11px] text-slate-500">Manage /start, /menu, and custom commands.</div>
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

                  <div className="space-y-2 max-h-48 overflow-y-auto">
                    {commands.map(cmd => (
                      <div key={cmd.id} className="p-2.5 bg-slate-50 border border-slate-200 rounded-xl space-y-0.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-bold text-sky-700">/{cmd.command}</span>
                          <button
                            type="button"
                            onClick={async () => {
                              await api.deleteTelegramCommand(cmd.id);
                              await loadAll();
                            }}
                            className="text-slate-400 hover:text-rose-600"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        <div className="text-[11px] text-slate-600">{cmd.description}</div>
                        <div className="text-[10px] text-slate-400">{cmd.bot_channel_id ? 'This bot only' : 'Shared by all bots'}</div>
                      </div>
                    ))}
                  </div>

                  <form onSubmit={handleSaveCommand} className="space-y-2 pt-2 border-t border-slate-100">
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="text"
                        value={newCmd.command}
                        onChange={e => setNewCmd(c => ({ ...c, command: e.target.value }))}
                        placeholder="/courses"
                        className="px-3 py-1.5 rounded-xl border border-slate-200 font-mono"
                      />
                      <input
                        type="text"
                        value={newCmd.description}
                        onChange={e => setNewCmd(c => ({ ...c, description: e.target.value }))}
                        placeholder="Short description"
                        className="px-3 py-1.5 rounded-xl border border-slate-200"
                      />
                    </div>
                    <textarea
                      rows={2}
                      value={newCmd.response_text}
                      onChange={e => setNewCmd(c => ({ ...c, response_text: e.target.value }))}
                      placeholder="Response text..."
                      className="w-full px-3 py-1.5 rounded-xl border border-slate-200"
                    />
                    <select
                      value={newCmdScope}
                      onChange={e => setNewCmdScope(e.target.value as 'shared' | 'bot')}
                      className="w-full px-3 py-1.5 rounded-xl border border-slate-200"
                    >
                      <option value="shared">All bots (shared)</option>
                      <option value="bot" disabled={!configBotId}>Only {configBot ? (configBot.custom_label || configBot.display_name) : 'the selected bot'}</option>
                    </select>
                    <button
                      type="submit"
                      className="w-full py-1.5 bg-slate-800 hover:bg-slate-900 text-white rounded-xl font-semibold flex items-center justify-center gap-1"
                    >
                      <Plus className="w-3.5 h-3.5" /> Save Command
                    </button>
                  </form>
                </div>
              </div>
            )}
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
