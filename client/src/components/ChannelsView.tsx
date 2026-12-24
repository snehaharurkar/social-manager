import React, { useState, useEffect } from 'react';
import { 
  Tv2, 
  Trash2, 
  ExternalLink, 
  AlertCircle, 
  Plus, 
  RefreshCw, 
  Eye, 
  EyeOff,
  Video, 
  Users, 
  Sparkles, 
  Loader2,
  Bot,
  MessageCircle,
  Edit3,
  CheckCircle2,
  X,
  Sliders,
  ShieldCheck,
  Send,
  Play,
  Radio,
  Mail,
  RotateCcw,
  ThumbsUp
} from 'lucide-react';
import type { Channel, TelegramDestination, EmailAccount, GmailOAuthConfig, WhatsAppAccount } from '../types';
import { api, getApiBase } from '../api';
import { HowToConnectButton, SetupGuideDrawer } from './SetupGuideDrawer';
import type { IntegrationGuideId } from '../data/integrationGuides';
import { getAccountDisplayName, getAccountStatusInfo, getProviderDisplayName } from './email/emailUiUtils';

interface ChannelsViewProps {
  channels: Channel[];
  onRefresh: () => void;
  onNavigate: (tab: string) => void;
}

export const ChannelsView: React.FC<ChannelsViewProps> = ({
  channels,
  onRefresh,
  onNavigate
}) => {
  // Connection Modals State
  const [connectingPlatform, setConnectingPlatform] = useState<'youtube' | 'gmail' | null>(null);
  const [emailAccounts, setEmailAccounts] = useState<EmailAccount[]>([]);
  const [gmailConfig, setGmailConfig] = useState<GmailOAuthConfig | null>(null);
  const [uplikaModalOpen, setUplikaModalOpen] = useState(false);
  const [uplikaKey, setUplikaKey] = useState('');
  const [uplikaUsername, setUplikaUsername] = useState('');
  const [uplikaLabel, setUplikaLabel] = useState('');
  const [connectingUplika, setConnectingUplika] = useState(false);

  const [facebookModalOpen, setFacebookModalOpen] = useState(false);
  const [facebookKey, setFacebookKey] = useState('');
  const [facebookLabel, setFacebookLabel] = useState('');
  const [facebookError, setFacebookError] = useState<string | null>(null);
  const [connectingFacebook, setConnectingFacebook] = useState(false);

  const [telegramModalOpen, setTelegramModalOpen] = useState(false);
  const [telegramToken, setTelegramToken] = useState('');
  const [telegramBotLabel, setTelegramBotLabel] = useState('');
  const [telegramChannel, setTelegramChannel] = useState('');
  const [telegramDestLabel, setTelegramDestLabel] = useState('');
  const [connectingTelegram, setConnectingTelegram] = useState(false);

  // Telegram Destinations State
  const [tgDestinations, setTgDestinations] = useState<TelegramDestination[]>([]);
  const [destModalOpen, setDestModalOpen] = useState(false);
  const [editingDest, setEditingDest] = useState<TelegramDestination | null>(null);
  const [destForm, setDestForm] = useState({ label: '', chatId: '', destType: 'channel', botChannelId: '' });
  const [savingDest, setSavingDest] = useState(false);

  // Account Testing Feedback
  const [testingAccountId, setTestingAccountId] = useState<string | null>(null);
  const [accountToast, setAccountToast] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // WhatsApp Business State (Official Meta Cloud API)
  const [waAccounts, setWaAccounts] = useState<WhatsAppAccount[]>([]);
  const [editingWaAccount, setEditingWaAccount] = useState<WhatsAppAccount | null>(null);
  const [waCredForm, setWaCredForm] = useState({
    business_name: '',
    account_name: '',
    phone_number: '',
    phone_number_id: '',
    waba_id: '',
    meta_app_id: '',
    app_secret: '',
    access_token: '',
    webhook_verify_token: '',
  });
  const [testingWaId, setTestingWaId] = useState<string | null>(null);
  const [savingWa, setSavingWa] = useState(false);

  // Syncing
  const [syncing, setSyncing] = useState(false);
  const [activeGuideId, setActiveGuideId] = useState<IntegrationGuideId | null>(null);

  // Universal Channel Edit Modal State
  const [editingChannel, setEditingChannel] = useState<Channel | null>(null);
  const [editDisplayName, setEditDisplayName] = useState('');
  const [editUsername, setEditUsername] = useState('');
  const [editPlatformId, setEditPlatformId] = useState('');
  const [editToken, setEditToken] = useState('');
  const [showSecretToken, setShowSecretToken] = useState(false);
  const [editTargetChatId, setEditTargetChatId] = useState('');
  const [editAutoReply, setEditAutoReply] = useState(true);
  const [editPublishing, setEditPublishing] = useState(true);
  const [editPrivacyStatus, setEditPrivacyStatus] = useState('public');
  const [savingEdit, setSavingEdit] = useState(false);
  const [editSuccessMessage, setEditSuccessMessage] = useState<string | null>(null);
  const [editErrorMessage, setEditErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    fetchWhatsAppInfo();
    fetchTelegramDestinations();
    fetchEmailAccountsInfo();
  }, [channels]);

  const fetchEmailAccountsInfo = async () => {
    try {
      const [accountsList, gmailCfg] = await Promise.all([
        api.getEmailAccounts().catch(() => []),
        api.getGmailOAuthConfig().catch(() => null)
      ]);
      setEmailAccounts(Array.isArray(accountsList) ? accountsList : []);
      setGmailConfig(gmailCfg);
    } catch {}
  };

  const showAccountToast = (type: 'ok' | 'err', text: string) => {
    setAccountToast({ type, text });
    setTimeout(() => setAccountToast(null), 5000);
  };

  const fetchTelegramDestinations = async () => {
    try {
      const list = await api.getTelegramDestinations();
      setTgDestinations(list);
    } catch {}
  };

  const fetchWhatsAppInfo = async () => {
    try {
      const res = await api.getWhatsAppAccounts();
      setWaAccounts(Array.isArray(res?.accounts) ? res.accounts : []);
    } catch {
      setWaAccounts([]);
    }
  };

  const handleOpenEdit = (ch: Channel) => {
    setEditingChannel(ch);
    setEditDisplayName(ch.display_name || '');
    setEditUsername(ch.username || '');
    setEditPlatformId(ch.platform_id || '');
    setEditToken(''); // Do not expose token in plain text; placeholder indicates unchanged
    setShowSecretToken(false);
    
    const meta = ch.meta || {};
    setEditTargetChatId(meta.targetChatId || ch.platform_id || '');
    setEditAutoReply(meta.autoReplyEnabled !== false && meta.auto_reply_enabled !== false);
    setEditPublishing(meta.publishingEnabled !== false && meta.publishing_enabled !== false);
    setEditPrivacyStatus(meta.privacyStatus || 'public');
    setEditSuccessMessage(null);
    setEditErrorMessage(null);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingChannel) return;

    if (!editDisplayName.trim()) {
      setEditErrorMessage('Display name cannot be empty.');
      return;
    }

    setSavingEdit(true);
    setEditErrorMessage(null);
    setEditSuccessMessage(null);

    try {
      const payload: any = {
        display_name: editDisplayName.trim(),
        custom_label: editDisplayName.trim(),
        username: editUsername.trim() || undefined,
        platform_id: editPlatformId.trim() || undefined,
        auto_reply_enabled: editAutoReply,
        publishing_enabled: editPublishing,
        target_chat_id: editTargetChatId.trim() || undefined,
        metadata: {
          ...(editingChannel.meta || {}),
          targetChatId: editTargetChatId.trim(),
          autoReplyEnabled: editAutoReply,
          publishingEnabled: editPublishing,
          privacyStatus: editPrivacyStatus
        }
      };

      if (editToken.trim()) {
        payload.access_token = editToken.trim();
      }

      await api.updateChannel(editingChannel.id, payload);
      setEditSuccessMessage('Integration configuration updated successfully!');
      setTimeout(() => {
        setEditingChannel(null);
        onRefresh();
      }, 1000);
    } catch (err: any) {
      setEditErrorMessage(err.message || 'Failed to update account configuration');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleOpenEditWaAccount = (acc: WhatsAppAccount) => {
    setEditingWaAccount(acc);
    setWaCredForm({
      business_name: acc.business_name || '',
      account_name: acc.account_name || '',
      phone_number: acc.phone_number || '',
      phone_number_id: acc.phone_number_id || '',
      waba_id: acc.waba_id || '',
      meta_app_id: acc.meta_app_id || '',
      app_secret: '',
      access_token: '',
      webhook_verify_token: '',
    });
  };

  const handleSaveWaReconnect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingWaAccount) return;
    setSavingWa(true);
    try {
      const payload: Record<string, any> = {
        business_name: waCredForm.business_name,
        account_name: waCredForm.account_name,
        phone_number: waCredForm.phone_number,
        phone_number_id: waCredForm.phone_number_id,
        waba_id: waCredForm.waba_id,
        meta_app_id: waCredForm.meta_app_id,
      };
      if (waCredForm.app_secret.trim()) payload.app_secret = waCredForm.app_secret.trim();
      if (waCredForm.access_token.trim()) payload.access_token = waCredForm.access_token.trim();
      if (waCredForm.webhook_verify_token.trim()) payload.webhook_verify_token = waCredForm.webhook_verify_token.trim();

      const res = await api.reconnectWhatsAppAccount(editingWaAccount.id, payload);
      setEditingWaAccount(null);
      await fetchWhatsAppInfo();
      onRefresh();
      showAccountToast(
        res?.success ? 'ok' : 'err',
        res?.success
          ? `Reconnected ${res.account?.phone_number || res.account?.phone_number_id || 'WhatsApp number'} cleanly.`
          : `Credentials updated; connection check reported: ${res?.error || 'verify credentials'}`
      );
    } catch (err: any) {
      showAccountToast('err', err.message || 'Failed to update WhatsApp credentials');
    } finally {
      setSavingWa(false);
    }
  };

  const handleTestWaAccount = async (acc: WhatsAppAccount) => {
    setTestingWaId(acc.id);
    try {
      const res = await api.testWhatsAppAccount(acc.id);
      await fetchWhatsAppInfo();
      showAccountToast(
        'ok',
        `WhatsApp check passed (${res?.details?.verified_name || res?.account?.business_name || acc.phone_number || 'Active'}).`
      );
    } catch (err: any) {
      await fetchWhatsAppInfo();
      showAccountToast('err', err.message || 'Failed to test WhatsApp account');
    } finally {
      setTestingWaId(null);
    }
  };

  const handleDisconnectWaAccount = async (acc: WhatsAppAccount) => {
    if (!confirm(`Disconnect WhatsApp Business number "${acc.business_name || acc.phone_number || acc.account_name}"?`)) return;
    try {
      await api.deleteWhatsAppAccount(acc.id);
      await fetchWhatsAppInfo();
      onRefresh();
      showAccountToast('ok', `Disconnected ${acc.phone_number || acc.account_name}.`);
    } catch (err: any) {
      showAccountToast('err', err.message || 'Failed to disconnect WhatsApp number');
    }
  };

  const handleDelete = async (id: string, name: string) => {
    if (confirm(`Are you sure you want to disconnect "${name}"?`)) {
      try {
        await api.deleteChannel(id);
        onRefresh();
      } catch (err: any) {
        alert(`Error: ${err.message}`);
      }
    }
  };

  const handleManualSync = async () => {
    setSyncing(true);
    try {
      await api.triggerSync();
      setTimeout(onRefresh, 1000);
    } finally {
      setTimeout(() => setSyncing(false), 800);
    }
  };

  const handleTestAccount = async (ch: Channel) => {
    setTestingAccountId(ch.id);
    try {
      const res = await api.testChannelConnection(ch.id);
      showAccountToast('ok', res.message);
      onRefresh();
    } catch (err: any) {
      showAccountToast('err', `${ch.display_name}: ${err.message}`);
      onRefresh();
    } finally {
      setTestingAccountId(null);
    }
  };

  const handleSaveDestination = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingDest(true);
    try {
      if (editingDest) {
        await api.updateTelegramDestination(editingDest.id, {
          label: destForm.label.trim(),
          bot_channel_id: destForm.botChannelId,
          dest_type: destForm.destType
        });
        showAccountToast('ok', `Updated Telegram destination "${destForm.label}"`);
      } else {
        await api.createTelegramDestination({
          label: destForm.label.trim() || undefined,
          chatId: destForm.chatId.trim(),
          destType: destForm.destType,
          botChannelId: destForm.botChannelId || tgChannels[0]?.id,
          verify: true
        });
        showAccountToast('ok', `Verified and added Telegram destination!`);
      }
      setDestModalOpen(false);
      setEditingDest(null);
      await fetchTelegramDestinations();
      onRefresh();
    } catch (err: any) {
      showAccountToast('err', err.message || 'Destination setup failed');
    } finally {
      setSavingDest(false);
    }
  };

  const handleTestDestination = async (dest: TelegramDestination) => {
    setTestingAccountId(`dest_${dest.id}`);
    try {
      const res = await api.testTelegramDestination(dest.id);
      showAccountToast('ok', res.message);
      await fetchTelegramDestinations();
    } catch (err: any) {
      showAccountToast('err', err.message);
      await fetchTelegramDestinations();
    } finally {
      setTestingAccountId(null);
    }
  };

  const handleDeleteDestination = async (dest: TelegramDestination) => {
    if (!confirm(`Remove Telegram destination "${dest.label}"? Sibling bots and destinations will remain untouched.`)) return;
    await api.deleteTelegramDestination(dest.id);
    await fetchTelegramDestinations();
    onRefresh();
  };

  const handleConnectUplika = async (e: React.FormEvent) => {
    e.preventDefault();
    setConnectingUplika(true);
    try {
      const res = await api.connectUplika({
        apiKey: uplikaKey.trim() || undefined,
        customUsername: uplikaUsername.trim() || undefined,
        customLabel: uplikaLabel.trim() || undefined
      });
      setUplikaModalOpen(false);
      setUplikaKey('');
      setUplikaUsername('');
      setUplikaLabel('');
      showAccountToast('ok', `Connected ${res.count || 1} Instagram account(s)!`);
      onRefresh();
    } catch (err: any) {
      alert(`Uplika connection error: ${err.message}`);
    } finally {
      setConnectingUplika(false);
    }
  };

  const handleConnectFacebook = async (e: React.FormEvent) => {
    e.preventDefault();
    setConnectingFacebook(true);
    setFacebookError(null);
    try {
      const res = await api.connectFacebook({
        apiKey: facebookKey.trim() || undefined,
        customLabel: facebookLabel.trim() || undefined
      });
      setFacebookModalOpen(false);
      setFacebookKey('');
      setFacebookLabel('');
      showAccountToast('ok', res.count > 1 ? `Connected ${res.count} Facebook Pages.` : `Connected Facebook Page "${res.displayName}".`);
      onRefresh();
    } catch (err: any) {
      setFacebookError(err.message);
    } finally {
      setConnectingFacebook(false);
    }
  };

  const handleConnectTelegram = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!telegramToken.trim()) {
      alert('Please enter your Telegram Bot Token from @BotFather.');
      return;
    }

    setConnectingTelegram(true);
    try {
      const res = await api.connectTelegram(
        telegramToken.trim(),
        telegramChannel.trim(),
        telegramBotLabel.trim(),
        telegramDestLabel.trim()
      );
      setTelegramModalOpen(false);
      setTelegramToken('');
      setTelegramBotLabel('');
      setTelegramChannel('');
      setTelegramDestLabel('');
      showAccountToast('ok', `Connected Telegram Bot ${res.displayName}!`);
      await fetchTelegramDestinations();
      onRefresh();
    } catch (err: any) {
      alert(`Telegram connection error: ${err.message}`);
    } finally {
      setConnectingTelegram(false);
    }
  };

  const handleTestGmailAccount = async (acc: EmailAccount) => {
    setTestingAccountId(acc.id);
    try {
      const res = await api.testEmailAccount(acc.id);
      showAccountToast('ok', res.message || `Verified ${acc.email_address}`);
      await fetchEmailAccountsInfo();
    } catch (err: any) {
      showAccountToast('err', `${acc.email_address}: ${err.message}`);
      await fetchEmailAccountsInfo();
    } finally {
      setTestingAccountId(null);
    }
  };

  const handleDisconnectGmailAccount = async (acc: EmailAccount) => {
    if (!confirm(`Are you sure you want to disconnect Gmail account "${acc.email_address}"? YouTube and other accounts will remain unaffected.`)) {
      return;
    }
    try {
      await api.deleteEmailAccount(acc.id);
      showAccountToast('ok', `Disconnected ${acc.email_address}.`);
      await fetchEmailAccountsInfo();
    } catch (err: any) {
      showAccountToast('err', `Error disconnecting ${acc.email_address}: ${err.message}`);
    }
  };

  const ytChannels = channels.filter(c => c.platform === 'youtube');
  const igChannels = channels.filter(c => c.platform === 'instagram');
  const fbChannels = channels.filter(c => c.platform === 'facebook');
  const tgChannels = channels.filter(c => c.platform === 'telegram');
  const gmailAccounts = emailAccounts.filter(a => a.provider === 'gmail_oauth');
  const gmailOAuthConfigured = gmailConfig?.status === 'configured';

  const isWhatsAppConnected = waAccounts.length > 0;

  return (
    <div className="p-6 md:p-8 space-y-8 max-w-7xl mx-auto">
      {/* Top Banner & Actions */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-4 border-b border-slate-200/80">
        <div>
          <h2 className="text-xl font-bold text-slate-800 tracking-tight">Connected Accounts</h2>
          <p className="text-xs text-slate-500 mt-1">
            Manage your connected YouTube channels, Instagram profiles, Facebook Pages, Telegram bots, Gmail mailboxes, and WhatsApp accounts.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={handleManualSync}
            disabled={syncing}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-xl transition-all shadow-xs"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin text-indigo-600' : 'text-slate-400'}`} />
            <span>{syncing ? 'Syncing...' : 'Sync All'}</span>
          </button>

          <button
            onClick={() => setConnectingPlatform('youtube')}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-xl transition-all shadow-xs"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add YouTube</span>
          </button>

          <button
            onClick={() => setUplikaModalOpen(true)}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-pink-600 hover:bg-pink-700 rounded-xl transition-all shadow-xs"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Instagram</span>
          </button>

          <button
            onClick={() => setFacebookModalOpen(true)}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-xl transition-all shadow-xs"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Facebook</span>
          </button>

          <button
            onClick={() => setTelegramModalOpen(true)}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-xl transition-all shadow-xs"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Telegram Bot</span>
          </button>

          <button
            onClick={() => setConnectingPlatform('gmail')}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl transition-all shadow-xs"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Gmail</span>
          </button>

          <button
            onClick={() => onNavigate('settings')}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl transition-all shadow-xs"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add WhatsApp</span>
          </button>
        </div>
      </div>

      {accountToast && (
        <div
          className={`p-3 rounded-xl text-xs font-medium flex items-center justify-between border ${
            accountToast.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          <span className="flex items-center gap-2">
            {accountToast.type === 'ok' ? <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" /> : <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />}
            {accountToast.text}
          </span>
          <button onClick={() => setAccountToast(null)} className="px-1 text-slate-400 hover:text-slate-700">✕</button>
        </div>
      )}

      {/* Empty State */}
      {channels.length === 0 && !isWhatsAppConnected && gmailAccounts.length === 0 && (
        <div className="bg-white border border-dashed border-slate-300 rounded-2xl p-12 text-center max-w-2xl mx-auto space-y-4">
          <div className="w-12 h-12 rounded-2xl bg-indigo-50 text-indigo-600 flex items-center justify-center mx-auto">
            <Tv2 className="w-6 h-6" />
          </div>
          <div>
            <h3 className="text-base font-semibold text-slate-800">No channels connected yet</h3>
            <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
              Connect your YouTube channel, Instagram account, Facebook Page, or Telegram bot to start auto-replying to viewer comments and scheduling updates.
            </p>
          </div>
          <div className="flex flex-wrap justify-center gap-3 pt-2">
            <button
              onClick={() => setConnectingPlatform('youtube')}
              className="px-4 py-2 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-xl shadow-xs"
            >
              Connect YouTube
            </button>
            <button
              onClick={() => setUplikaModalOpen(true)}
              className="px-4 py-2 text-xs font-semibold text-white bg-pink-600 hover:bg-pink-700 rounded-xl shadow-xs flex items-center gap-1.5"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Connect Instagram</span>
            </button>
            <button
              onClick={() => setFacebookModalOpen(true)}
              className="px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-xl shadow-xs flex items-center gap-1.5"
            >
              <ThumbsUp className="w-3.5 h-3.5" />
              <span>Connect Facebook</span>
            </button>
            <button
              onClick={() => setTelegramModalOpen(true)}
              className="px-4 py-2 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-xl shadow-xs flex items-center gap-1.5"
            >
              <Bot className="w-3.5 h-3.5" />
              <span>Connect Telegram</span>
            </button>
            <button
              onClick={() => setConnectingPlatform('gmail')}
              className="px-4 py-2 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl shadow-xs flex items-center gap-1.5"
            >
              <Mail className="w-3.5 h-3.5" />
              <span>Connect Gmail</span>
            </button>
          </div>
        </div>
      )}

      {/* Section 1: YouTube Channels */}
      {ytChannels.length > 0 && (
        <div className="space-y-4">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-rose-600"></span>
              <h3 className="font-bold text-slate-800 text-sm tracking-tight">YouTube Channels ({ytChannels.length})</h3>
              <HowToConnectButton onClick={() => setActiveGuideId('youtube')} />
            </div>
            <button
              onClick={() => setConnectingPlatform('youtube')}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200 rounded-lg transition"
            >
              <Plus className="w-3 h-3" /> Add YouTube Account
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {ytChannels.map((ch) => (
              <div 
                key={ch.id} 
                className="bg-white border border-slate-200/90 rounded-2xl p-5 shadow-xs flex flex-col justify-between hover:border-slate-300 transition-all"
              >
                <div>
                  <div className="flex items-start justify-between gap-3 mb-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <img 
                        src={ch.avatar_url || 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=120&auto=format&fit=crop&q=80'} 
                        alt={ch.display_name} 
                        className="w-10 h-10 rounded-xl object-cover border border-slate-100 shadow-2xs shrink-0"
                      />
                      <div className="min-w-0">
                        <h4 className="font-bold text-slate-900 text-sm truncate">{ch.display_name}</h4>
                        <p className="text-xs text-slate-400 font-mono truncate">{ch.username || 'Channel'}</p>
                      </div>
                    </div>
                    <span className={`inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-full border shrink-0 ${
                      ch.status === 'active'
                        ? 'text-emerald-700 bg-emerald-50 border-emerald-200/60'
                        : 'text-amber-700 bg-amber-50 border-amber-200'
                    }`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${ch.status === 'active' ? 'bg-emerald-500' : 'bg-amber-500'}`}></span>
                      {ch.status === 'active' ? 'Active' : ch.status}
                    </span>
                  </div>

                  {ch.meta?.lastError && (
                    <div className="mb-2.5 p-2 bg-rose-50 border border-rose-200 rounded-lg text-[11px] text-rose-700 break-words">
                      {ch.meta.lastError}
                    </div>
                  )}

                  {/* Channel Metrics */}
                  <div className="grid grid-cols-3 gap-2 py-2 px-2.5 bg-slate-50/80 rounded-xl mb-3 border border-slate-100 text-center">
                    <div>
                      <div className="text-[10px] text-slate-400 font-medium flex items-center justify-center gap-1">
                        <Users className="w-3 h-3" /> Subs
                      </div>
                      <div className="text-xs font-bold text-slate-800 mt-0.5 font-mono">
                        {ch.meta?.subscriberCount || '0'}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-400 font-medium flex items-center justify-center gap-1">
                        <Video className="w-3 h-3" /> Videos
                      </div>
                      <div className="text-xs font-bold text-slate-800 mt-0.5 font-mono">
                        {ch.meta?.videoCount || '0'}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-400 font-medium flex items-center justify-center gap-1">
                        <Eye className="w-3 h-3" /> Views
                      </div>
                      <div className="text-xs font-bold text-slate-800 mt-0.5 font-mono">
                        {ch.meta?.viewCount || '0'}
                      </div>
                    </div>
                  </div>

                  {/* Capabilities */}
                  <div className="p-2.5 bg-slate-50/70 rounded-xl text-[11px] text-slate-600 mb-3 space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-slate-500">Channel ID:</span>
                      <span className="font-mono text-slate-700 truncate max-w-[150px]">{ch.platform_id}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-slate-500">Capabilities:</span>
                      <span className="text-emerald-700 font-medium">Comments Auto-Reply, Video Upload</span>
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between pt-3 border-t border-slate-100 text-xs">
                  <span className="text-[11px] text-slate-400">
                    Connected {new Date(ch.created_at).toLocaleDateString()}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => handleTestAccount(ch)}
                      disabled={testingAccountId === ch.id}
                      className="flex items-center gap-1 text-emerald-700 bg-emerald-50 hover:bg-emerald-100 px-2 py-1 rounded-lg border border-emerald-200 transition-colors disabled:opacity-50"
                      title="Test YouTube connection"
                    >
                      {testingAccountId === ch.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                      <span className="text-[11px] font-semibold">Test</span>
                    </button>
                    <button
                      onClick={() => handleOpenEdit(ch)}
                      className="flex items-center gap-1 text-slate-600 hover:text-indigo-600 px-2 py-1 rounded-lg border border-slate-200 hover:border-indigo-200 hover:bg-indigo-50/50 transition-colors"
                      title="Edit YouTube Configuration"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                      <span className="text-[11px] font-semibold">Edit</span>
                    </button>
                    <button
                      onClick={() => handleDelete(ch.id, ch.display_name)}
                      className="flex items-center gap-1 text-slate-400 hover:text-rose-600 px-2 py-1 rounded-lg hover:bg-rose-50 transition-colors"
                      title="Disconnect channel"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Section 2: Instagram Profiles */}
      {igChannels.length > 0 && (
        <div className="space-y-4">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-pink-500"></span>
              <h3 className="font-bold text-slate-800 text-sm tracking-tight">Instagram Accounts ({igChannels.length})</h3>
              <HowToConnectButton label="How to Connect (Uplika)?" onClick={() => setActiveGuideId('instagram_uplika')} />
              <HowToConnectButton label="Meta Graph API" onClick={() => setActiveGuideId('instagram_meta')} />
            </div>
            <button
              onClick={() => setUplikaModalOpen(true)}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-pink-700 bg-pink-50 hover:bg-pink-100 border border-pink-200 rounded-lg transition"
            >
              <Plus className="w-3 h-3" /> Add Instagram Account
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {igChannels.map((ch) => (
              <div 
                key={ch.id} 
                className="bg-white border border-slate-200/90 rounded-2xl p-5 shadow-xs flex flex-col justify-between hover:border-slate-300 transition-all"
              >
                <div>
                  <div className="flex items-start justify-between gap-3 mb-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <img 
                        src={ch.avatar_url || 'https://images.unsplash.com/photo-1611262588024-d12430b98920?w=120&auto=format&fit=crop&q=80'} 
                        alt={ch.display_name} 
                        className="w-10 h-10 rounded-xl object-cover border border-slate-100 shadow-2xs shrink-0"
                      />
                      <div className="min-w-0">
                        <h4 className="font-bold text-slate-900 text-sm truncate">{ch.display_name}</h4>
                        <p className="text-xs text-slate-400 font-mono truncate">{ch.username || 'Instagram'}</p>
                      </div>
                    </div>
                    
                    <span className={`inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-full border shrink-0 ${
                      ch.status === 'active'
                        ? 'text-emerald-700 bg-emerald-50 border-emerald-200/60'
                        : 'text-amber-700 bg-amber-50 border-amber-200'
                    }`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${ch.status === 'active' ? 'bg-emerald-500' : 'bg-amber-500'}`}></span>
                      {ch.status === 'active' ? 'Active' : ch.status}
                    </span>
                  </div>

                  {ch.meta?.lastError && (
                    <div className="mb-2.5 p-2 bg-rose-50 border border-rose-200 rounded-lg text-[11px] text-rose-700 break-words">
                      {ch.meta.lastError}
                    </div>
                  )}

                  <div className="p-2.5 bg-slate-50/70 rounded-xl text-[11px] text-slate-600 mb-3 space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-slate-500">Provider:</span>
                      <span className="font-semibold text-slate-800">{ch.meta?.provider === 'uplika' ? 'Uplika MCP' : 'Meta Graph API'}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-slate-500">Account ID:</span>
                      <span className="font-mono text-slate-700 truncate max-w-[150px]">{ch.platform_id}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-slate-500">Capabilities:</span>
                      <span className="text-emerald-700 font-medium">Post Scheduling, DM & Comment Auto-Reply</span>
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between pt-3 border-t border-slate-100 text-xs">
                  <span className="text-[11px] text-slate-400">
                    Connected {new Date(ch.created_at).toLocaleDateString()}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => handleTestAccount(ch)}
                      disabled={testingAccountId === ch.id}
                      className="flex items-center gap-1 text-emerald-700 bg-emerald-50 hover:bg-emerald-100 px-2 py-1 rounded-lg border border-emerald-200 transition-colors disabled:opacity-50"
                      title="Test Instagram connection"
                    >
                      {testingAccountId === ch.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                      <span className="text-[11px] font-semibold">Test</span>
                    </button>
                    <button
                      onClick={() => handleOpenEdit(ch)}
                      className="flex items-center gap-1 text-slate-600 hover:text-indigo-600 px-2 py-1 rounded-lg border border-slate-200 hover:border-indigo-200 hover:bg-indigo-50/50 transition-colors"
                      title="Edit Instagram Configuration"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                      <span className="text-[11px] font-semibold">Edit</span>
                    </button>
                    <button
                      onClick={() => handleDelete(ch.id, ch.display_name)}
                      className="flex items-center gap-1 text-slate-400 hover:text-rose-600 px-2 py-1 rounded-lg hover:bg-rose-50 transition-colors"
                      title="Disconnect account"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Section 2b: Facebook Pages */}
      {fbChannels.length > 0 && (
        <div className="space-y-4">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-blue-600"></span>
              <h3 className="font-bold text-slate-800 text-sm tracking-tight">Facebook Pages ({fbChannels.length})</h3>
              <HowToConnectButton onClick={() => setActiveGuideId('facebook_uplika')} />
            </div>
            <button
              onClick={() => setFacebookModalOpen(true)}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg transition"
            >
              <Plus className="w-3 h-3" /> Add Facebook Page
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {fbChannels.map((ch) => (
              <div 
                key={ch.id} 
                className="bg-white border border-slate-200/90 rounded-2xl p-5 shadow-xs flex flex-col justify-between hover:border-slate-300 transition-all"
              >
                <div>
                  <div className="flex items-start justify-between gap-3 mb-3">
                    <div className="flex items-center gap-3 min-w-0">
                      {ch.avatar_url ? (
                        <img src={ch.avatar_url} alt={ch.display_name} className="w-10 h-10 rounded-xl object-cover border border-slate-100 shadow-2xs shrink-0" />
                      ) : (
                        <div className="w-10 h-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
                          <ThumbsUp className="w-5 h-5" />
                        </div>
                      )}
                      <div className="min-w-0">
                        <h4 className="font-bold text-slate-900 text-sm truncate">{ch.display_name}</h4>
                        <p className="text-xs text-slate-400 font-mono truncate">{ch.username || 'Facebook'}</p>
                      </div>
                    </div>
                    
                    <span className={`inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-full border shrink-0 ${
                      ch.status === 'active'
                        ? 'text-emerald-700 bg-emerald-50 border-emerald-200/60'
                        : 'text-amber-700 bg-amber-50 border-amber-200'
                    }`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${ch.status === 'active' ? 'bg-emerald-500' : 'bg-amber-500'}`}></span>
                      {ch.status === 'active' ? 'Active' : ch.status}
                    </span>
                  </div>

                  {ch.meta?.lastError && (
                    <div className="mb-2.5 p-2 bg-rose-50 border border-rose-200 rounded-lg text-[11px] text-rose-700 break-words">
                      {ch.meta.lastError}
                    </div>
                  )}

                  <div className="p-2.5 bg-slate-50/70 rounded-xl text-[11px] text-slate-600 mb-3 space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-slate-500">Provider:</span>
                      <span className="font-semibold text-slate-800">{ch.meta?.provider === 'uplika' ? 'Uplika' : 'Meta Graph API'}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-slate-500">Page ID:</span>
                      <span className="font-mono text-slate-700 truncate max-w-[150px]">{ch.platform_id}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-slate-500">Capabilities:</span>
                      <span className="text-emerald-700 font-medium">Posts, Scheduling & Comment Replies</span>
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between pt-3 border-t border-slate-100 text-xs">
                  <span className="text-[11px] text-slate-400">
                    Connected {new Date(ch.created_at).toLocaleDateString()}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => handleTestAccount(ch)}
                      disabled={testingAccountId === ch.id}
                      className="flex items-center gap-1 text-emerald-700 bg-emerald-50 hover:bg-emerald-100 px-2 py-1 rounded-lg border border-emerald-200 transition-colors disabled:opacity-50"
                      title="Test Facebook connection"
                    >
                      {testingAccountId === ch.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                      <span className="text-[11px] font-semibold">Test</span>
                    </button>
                    <button
                      onClick={() => handleOpenEdit(ch)}
                      className="flex items-center gap-1 text-slate-600 hover:text-indigo-600 px-2 py-1 rounded-lg border border-slate-200 hover:border-indigo-200 hover:bg-indigo-50/50 transition-colors"
                      title="Edit Facebook Configuration"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                      <span className="text-[11px] font-semibold">Edit</span>
                    </button>
                    <button
                      onClick={() => handleDelete(ch.id, ch.display_name)}
                      className="flex items-center gap-1 text-slate-400 hover:text-rose-600 px-2 py-1 rounded-lg hover:bg-rose-50 transition-colors"
                      title="Disconnect account"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Section 3: Telegram Bots & Multi-Destinations (Channels / Groups) */}
      {(tgChannels.length > 0 || tgDestinations.length > 0) && (
        <div className="space-y-5">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-sky-500"></span>
              <h3 className="font-bold text-slate-800 text-sm tracking-tight">
                Telegram Bots ({tgChannels.length}) & Destinations ({tgDestinations.length})
              </h3>
              <HowToConnectButton onClick={() => setActiveGuideId('telegram')} />
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={() => setTelegramModalOpen(true)}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-sky-700 bg-sky-50 hover:bg-sky-100 border border-sky-200 rounded-lg transition"
              >
                <Plus className="w-3 h-3" /> Add Telegram Bot
              </button>
              {tgChannels.length > 0 && (
                <button
                  onClick={() => {
                    setEditingDest(null);
                    setDestForm({ label: '', chatId: '', destType: 'channel', botChannelId: tgChannels[0]?.id || '' });
                    setDestModalOpen(true);
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 rounded-lg transition"
                >
                  <Plus className="w-3 h-3" /> Add Channel / Group
                </button>
              )}
            </div>
          </div>

          {/* Connected Telegram Bots */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {tgChannels.map((ch) => {
              const botDestsCount = tgDestinations.filter(d => d.bot_channel_id === ch.id).length;
              return (
                <div 
                  key={ch.id} 
                  className="bg-white border border-slate-200/90 rounded-2xl p-5 shadow-xs flex flex-col justify-between hover:border-slate-300 transition-all"
                >
                  <div>
                    <div className="flex items-start justify-between gap-3 mb-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-10 h-10 rounded-xl bg-sky-50 text-sky-600 flex items-center justify-center border border-sky-100 shadow-2xs shrink-0">
                          <Bot className="w-5 h-5" />
                        </div>
                        <div className="min-w-0">
                          <h4 className="font-bold text-slate-900 text-sm truncate">{ch.display_name}</h4>
                          <p className="text-xs text-sky-600 font-mono font-medium truncate">{ch.username || '@bot'}</p>
                        </div>
                      </div>
                      
                      <span className={`inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-full border shrink-0 ${
                        ch.status === 'active'
                          ? 'text-emerald-700 bg-emerald-50 border-emerald-200/60'
                          : 'text-amber-700 bg-amber-50 border-amber-200'
                      }`}>
                        <span className={`w-1.5 h-1.5 rounded-full ${ch.status === 'active' ? 'bg-emerald-500' : 'bg-amber-500'}`}></span>
                        {ch.status === 'active' ? 'Polling Active' : ch.status}
                      </span>
                    </div>

                    {ch.meta?.lastError && (
                      <div className="mb-2.5 p-2 bg-rose-50 border border-rose-200 rounded-lg text-[11px] text-rose-700 break-words">
                        {ch.meta.lastError}
                      </div>
                    )}

                    <div className="p-2.5 bg-slate-50/70 rounded-xl text-[11px] text-slate-600 mb-3 space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="font-medium text-slate-500">Assigned Destinations:</span>
                        <span className="font-bold text-slate-800">{botDestsCount} channel/group(s)</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="font-medium text-slate-500">AI Auto-Reply:</span>
                        <span className={`font-semibold ${ch.meta?.aiConfig?.autoReplyEnabled !== false && ch.meta?.autoReplyEnabled !== false ? 'text-emerald-700' : 'text-slate-400'}`}>
                          {ch.meta?.aiConfig?.autoReplyEnabled !== false && ch.meta?.autoReplyEnabled !== false ? 'Enabled' : 'Disabled'}
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="font-medium text-slate-500">Bot ID:</span>
                        <span className="font-mono text-slate-700">{ch.meta?.botId || ch.platform_id}</span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center justify-between pt-3 border-t border-slate-100 text-xs">
                    <span className="text-[11px] text-slate-400">
                      Connected {new Date(ch.created_at).toLocaleDateString()}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={() => handleTestAccount(ch)}
                        disabled={testingAccountId === ch.id}
                        className="flex items-center gap-1 text-emerald-700 bg-emerald-50 hover:bg-emerald-100 px-2 py-1 rounded-lg border border-emerald-200 transition-colors disabled:opacity-50"
                        title="Test Telegram Bot token"
                      >
                        {testingAccountId === ch.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                        <span className="text-[11px] font-semibold">Test</span>
                      </button>
                      <button
                        onClick={() => handleOpenEdit(ch)}
                        className="flex items-center gap-1 text-slate-600 hover:text-indigo-600 px-2 py-1 rounded-lg border border-slate-200 hover:border-indigo-200 hover:bg-indigo-50/50 transition-colors"
                        title="Edit Telegram Bot Label & Settings"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        <span className="text-[11px] font-semibold">Edit</span>
                      </button>
                      <button
                        onClick={() => handleDelete(ch.id, ch.display_name)}
                        className="flex items-center gap-1 text-slate-400 hover:text-rose-600 px-2 py-1 rounded-lg hover:bg-rose-50 transition-colors"
                        title="Disconnect bot"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Registered Telegram Channels & Groups */}
          {tgDestinations.length > 0 && (
            <div className="space-y-2.5">
              <div className="text-xs font-bold text-slate-600 uppercase tracking-wider flex items-center gap-1.5">
                <Radio className="w-3.5 h-3.5 text-sky-600" /> Registered Channels & Groups
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                {tgDestinations.map(dest => (
                  <div key={dest.id} className="bg-white border border-slate-200 rounded-2xl p-4 flex flex-col justify-between gap-3">
                    <div className="space-y-1.5">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <h5 className="font-bold text-slate-900 text-xs truncate">{dest.label}</h5>
                          <div className="text-[11px] font-mono text-slate-500 truncate">{dest.chat_id}</div>
                        </div>
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                          dest.status === 'active' ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'
                        }`}>
                          {dest.dest_type}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500">
                        Sent by: <span className="font-semibold text-sky-700">{dest.bot_name || dest.bot_username || dest.bot_channel_id}</span>
                      </div>
                      {dest.last_error && (
                        <div className="p-1.5 bg-rose-50 border border-rose-200 rounded text-[10px] text-rose-700 break-words">
                          {dest.last_error}
                        </div>
                      )}
                    </div>

                    <div className="flex items-center justify-end gap-1.5 pt-2 border-t border-slate-100">
                      <button
                        onClick={() => handleTestDestination(dest)}
                        disabled={testingAccountId === `dest_${dest.id}`}
                        className="px-2 py-1 text-[11px] font-semibold bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200 rounded-lg flex items-center gap-1"
                      >
                        {testingAccountId === `dest_${dest.id}` ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                        Test Ping
                      </button>
                      <button
                        onClick={() => {
                          setEditingDest(dest);
                          setDestForm({
                            label: dest.label,
                            chatId: dest.chat_id,
                            destType: dest.dest_type || 'channel',
                            botChannelId: dest.bot_channel_id
                          });
                          setDestModalOpen(true);
                        }}
                        className="px-2 py-1 text-[11px] font-semibold bg-slate-50 text-slate-700 hover:bg-slate-100 border border-slate-200 rounded-lg"
                      >
                        Edit
                      </button>
                      <button
                        onClick={() => handleDeleteDestination(dest)}
                        className="p-1 text-slate-400 hover:text-rose-600 rounded-lg"
                        title="Remove destination"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Section 4: WhatsApp Business Accounts (Official Meta Cloud API) */}
      <div className="space-y-4" data-testid="connected-whatsapp-section">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2">
            <span className="w-2.5 h-2.5 rounded-full bg-emerald-500"></span>
            <h3 className="font-bold text-slate-800 text-sm tracking-tight">
              WhatsApp Business ({waAccounts.length})
            </h3>
            <HowToConnectButton onClick={() => setActiveGuideId('whatsapp')} />
          </div>
          <button
            type="button"
            onClick={() => onNavigate('settings')}
            className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded-lg transition"
          >
            <Plus className="w-3 h-3" />
            <span>{waAccounts.length > 0 ? 'Add Another Number in Settings' : 'Configure WhatsApp in Settings'}</span>
          </button>
        </div>

        {waAccounts.length === 0 ? (
          <div className="bg-white border border-dashed border-slate-200 rounded-2xl p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center border border-emerald-100 shrink-0">
                <MessageCircle className="w-5 h-5" />
              </div>
              <div>
                <h4 className="font-bold text-slate-900 text-sm">No WhatsApp Business numbers connected yet</h4>
                <p className="text-xs text-slate-500 mt-0.5">
                  Configure Meta Cloud API credentials in Settings → Integrations → WhatsApp Business to connect one or more numbers.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('settings')}
              className="px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl shadow-xs shrink-0"
            >
              Open Settings
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {waAccounts.map((acc) => {
              const isActive = acc.status === 'active';
              const isError = acc.status === 'error';
              const badgeClass = isActive
                ? 'text-emerald-700 bg-emerald-50 border-emerald-200/60'
                : isError
                  ? 'text-rose-700 bg-rose-50 border-rose-200'
                  : 'text-amber-700 bg-amber-50 border-amber-200';
              const lastCheck = acc.connection_health?.checkedAt || acc.last_connected_at || acc.updated_at;
              return (
                <div
                  key={acc.id}
                  data-testid={`connected-whatsapp-card-${acc.id}`}
                  className="bg-white border border-slate-200/90 rounded-2xl p-5 shadow-xs flex flex-col justify-between hover:border-slate-300 transition-all"
                >
                  <div>
                    <div className="flex items-start justify-between gap-3 mb-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center border border-emerald-100 shadow-2xs shrink-0">
                          <MessageCircle className="w-5 h-5" />
                        </div>
                        <div className="min-w-0">
                          <h4 className="font-bold text-slate-900 text-sm truncate">
                            {acc.business_name || acc.account_name || 'WhatsApp Business'}
                          </h4>
                          <p className="text-xs text-emerald-700 font-mono font-medium truncate">
                            {acc.phone_number || acc.phone_number_id || 'Pending Phone Number'}
                          </p>
                        </div>
                      </div>

                      <span className={`inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full border shrink-0 capitalize ${badgeClass}`}>
                        <span className={`w-1.5 h-1.5 rounded-full ${isActive ? 'bg-emerald-500' : isError ? 'bg-rose-500' : 'bg-amber-500'}`}></span>
                        {acc.status || 'disconnected'}
                      </span>
                    </div>

                    {acc.connection_health?.error && (
                      <div className="mb-2.5 p-2 bg-rose-50 border border-rose-200 rounded-lg text-[11px] text-rose-700 break-words">
                        {acc.connection_health.error}
                      </div>
                    )}

                    <div className="p-2.5 bg-slate-50/70 rounded-xl text-[11px] text-slate-600 mb-3 space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-slate-500">Platform:</span>
                        <span className="font-semibold text-slate-800">WhatsApp Business</span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-slate-500">WABA ID:</span>
                        <span className="font-mono text-slate-800 truncate">{acc.waba_id || 'Not set'}</span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-slate-500">Account Label:</span>
                        <span className="font-medium text-slate-800 truncate">{acc.account_name || 'Default'}</span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-slate-500">Last Check:</span>
                        <span className="text-slate-700">
                          {lastCheck ? new Date(lastCheck).toLocaleDateString() : 'Never tested'}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-100 text-xs">
                    <button
                      type="button"
                      onClick={() => handleTestWaAccount(acc)}
                      disabled={testingWaId === acc.id}
                      className="flex items-center gap-1 text-slate-700 hover:text-emerald-700 px-2 py-1 rounded-lg border border-slate-200 hover:border-emerald-200 hover:bg-emerald-50/50 transition-colors text-[11px] font-semibold"
                    >
                      {testingWaId === acc.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
                      <span>{testingWaId === acc.id ? 'Testing...' : 'Test'}</span>
                    </button>

                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => handleOpenEditWaAccount(acc)}
                        className="flex items-center gap-1 text-slate-600 hover:text-indigo-600 px-2 py-1 rounded-lg border border-slate-200 hover:border-indigo-200 hover:bg-indigo-50/50 transition-colors text-[11px] font-semibold"
                        title="Update credentials & reconnect"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>{isActive ? 'Update / Reconnect' : 'Reconnect'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDisconnectWaAccount(acc)}
                        className="flex items-center gap-1 text-slate-400 hover:text-rose-600 px-2 py-1 rounded-lg hover:bg-rose-50 transition-colors text-[11px] font-medium"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Disconnect</span>
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Section 5: Gmail Accounts (Email Integration) */}
      <div className="space-y-4" data-testid="connected-gmail-section">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2">
            <span className="w-2.5 h-2.5 rounded-full bg-rose-500"></span>
            <h3 className="font-bold text-slate-800 text-sm tracking-tight">
              Gmail Accounts ({gmailAccounts.length})
            </h3>
            <HowToConnectButton onClick={() => setActiveGuideId('gmail_email')} label="Gmail Setup Guide" />
          </div>
          <div className="flex items-center gap-2">
            {gmailOAuthConfigured ? (
              <a
                href={api.getGmailConnectHref()}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200 rounded-lg transition"
              >
                <Plus className="w-3 h-3" />
                <span>{gmailAccounts.length > 0 ? 'Connect another Gmail account' : 'Connect Gmail'}</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            ) : (
              <button
                type="button"
                onClick={() => setConnectingPlatform('gmail')}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 rounded-lg transition"
              >
                <Plus className="w-3 h-3" /> Configure Gmail in Settings
              </button>
            )}
          </div>
        </div>

        {gmailAccounts.length === 0 ? (
          <div className="bg-white border border-dashed border-slate-200 rounded-2xl p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-rose-50 text-rose-600 flex items-center justify-center border border-rose-100 shrink-0">
                <Mail className="w-5 h-5" />
              </div>
              <div>
                <h4 className="font-bold text-slate-900 text-sm">No Gmail accounts connected yet</h4>
                <p className="text-xs text-slate-500 mt-0.5">
                  {gmailOAuthConfigured
                    ? 'Gmail API OAuth is configured in Settings. Authorize one or more Gmail mailboxes to sync and send.'
                    : 'Configure Gmail API credentials in Settings → Gmail / Google Workspace first, then authorize your Gmail accounts.'}
                </p>
              </div>
            </div>
            {gmailOAuthConfigured ? (
              <a
                href={api.getGmailConnectHref()}
                className="px-4 py-2 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-xl shadow-xs inline-flex items-center gap-1.5 shrink-0"
              >
                <Mail className="w-3.5 h-3.5" />
                <span>Connect Gmail</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            ) : (
              <button
                type="button"
                onClick={() => onNavigate('settings')}
                className="px-4 py-2 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200 rounded-xl shrink-0"
              >
                Open Settings
              </button>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {gmailAccounts.map((acc) => {
              const statusInfo = getAccountStatusInfo(acc.status);
              const displayName = getAccountDisplayName(acc);
              return (
                <div
                  key={acc.id}
                  data-testid={`connected-gmail-card-${acc.id}`}
                  className="bg-white border border-slate-200/90 rounded-2xl p-5 shadow-xs flex flex-col justify-between hover:border-slate-300 transition-all"
                >
                  <div>
                    <div className="flex items-start justify-between gap-3 mb-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-10 h-10 rounded-xl bg-rose-50 text-rose-600 flex items-center justify-center border border-rose-100 shadow-2xs shrink-0">
                          <Mail className="w-5 h-5" />
                        </div>
                        <div className="min-w-0">
                          <h4 className="font-bold text-slate-900 text-sm truncate">{displayName}</h4>
                          <p className="text-xs text-slate-500 font-mono truncate">{acc.email_address}</p>
                        </div>
                      </div>
                      <span className={`inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full border shrink-0 ${statusInfo.badgeClass}`}>
                        {statusInfo.label}
                      </span>
                    </div>

                    {acc.last_error && (
                      <div className="mb-2.5 p-2 bg-rose-50 border border-rose-200 rounded-lg text-[11px] text-rose-700 break-words">
                        {acc.last_error}
                      </div>
                    )}

                    <div className="p-2.5 bg-slate-50/70 rounded-xl text-[11px] text-slate-600 mb-3 space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="font-medium text-slate-500">Provider:</span>
                        <span className="font-semibold text-slate-800">{getProviderDisplayName(acc.provider)}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="font-medium text-slate-500">Email Address:</span>
                        <span className="font-mono text-slate-700 truncate max-w-[165px]">{acc.email_address}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="font-medium text-slate-500">Daily Quota:</span>
                        <span className="font-semibold text-slate-800">{acc.sent_today || 0} / {acc.daily_limit || 500}</span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center justify-between pt-3 border-t border-slate-100 text-xs gap-1.5 flex-wrap">
                    <button
                      type="button"
                      onClick={() => handleTestGmailAccount(acc)}
                      disabled={testingAccountId === acc.id}
                      className="flex items-center gap-1 text-emerald-700 bg-emerald-50 hover:bg-emerald-100 px-2 py-1 rounded-lg border border-emerald-200 transition-colors disabled:opacity-50"
                      title="Test Gmail connection"
                    >
                      {testingAccountId === acc.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                      <span className="text-[11px] font-semibold">Test</span>
                    </button>

                    <div className="flex items-center gap-1.5">
                      <a
                        href={api.getGmailConnectHref({ reconnectEmail: acc.email_address, accountId: acc.id })}
                        className="flex items-center gap-1 text-slate-700 hover:text-indigo-700 px-2 py-1 rounded-lg border border-slate-200 hover:border-indigo-200 hover:bg-indigo-50/50 transition-colors"
                        title="Reconnect Gmail OAuth"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span className="text-[11px] font-semibold">Reconnect</span>
                      </a>
                      <button
                        type="button"
                        onClick={() => handleDisconnectGmailAccount(acc)}
                        className="flex items-center gap-1 text-slate-400 hover:text-rose-600 px-2 py-1 rounded-lg hover:bg-rose-50 transition-colors"
                        title="Disconnect Gmail account"
                        aria-label={`Disconnect ${acc.email_address}`}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span className="text-[11px] font-semibold">Disconnect</span>
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* UNIVERSAL EDIT ACCOUNT MODAL (FOR ALL CONNECTED ACCOUNTS) */}
      {editingChannel && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-2xl border border-slate-200 space-y-5 animate-in fade-in duration-150 max-h-[90vh] overflow-y-auto">
            {/* Modal Header */}
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className={`w-9 h-9 rounded-xl flex items-center justify-center text-white font-bold text-xs ${
                  editingChannel.platform === 'youtube' ? 'bg-rose-600' :
                  editingChannel.platform === 'instagram' ? 'bg-pink-600' :
                  editingChannel.platform === 'facebook' ? 'bg-blue-600' : 'bg-sky-600'
                }`}>
                  {editingChannel.platform === 'youtube' && <Tv2 className="w-5 h-5" />}
                  {editingChannel.platform === 'instagram' && <Sparkles className="w-5 h-5" />}
                  {editingChannel.platform === 'facebook' && <ThumbsUp className="w-5 h-5" />}
                  {editingChannel.platform === 'telegram' && <Bot className="w-5 h-5" />}
                </div>
                <div>
                  <h3 className="font-bold text-slate-800 text-base capitalize">
                    Edit {editingChannel.platform} Integration
                  </h3>
                  <p className="text-[11px] text-slate-400">
                    Configure integration credentials, channel IDs, and automation toggles safely.
                  </p>
                </div>
              </div>
              <button
                onClick={() => setEditingChannel(null)}
                className="text-slate-400 hover:text-slate-600 p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Notifications inside modal */}
            {editSuccessMessage && (
              <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                <span>{editSuccessMessage}</span>
              </div>
            )}

            {editErrorMessage && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                <span>{editErrorMessage}</span>
              </div>
            )}

            <form onSubmit={handleSaveEdit} className="space-y-4">
              {/* Display Name */}
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Display / Account Name <span className="text-rose-500">*</span>
                </label>
                <input
                  type="text"
                  required
                  value={editDisplayName}
                  onChange={(e) => setEditDisplayName(e.target.value)}
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              {/* Username / Handle */}
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Username / Handle
                </label>
                <input
                  type="text"
                  value={editUsername}
                  onChange={(e) => setEditUsername(e.target.value)}
                  placeholder={editingChannel.platform === 'telegram' ? '@botusername' : '@username'}
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500 font-mono"
                />
              </div>

              {/* Telegram-specific: Target Channel / Chat ID */}
              {editingChannel.platform === 'telegram' && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Target Channel / Chat ID
                  </label>
                  <input
                    type="text"
                    value={editTargetChatId}
                    onChange={(e) => setEditTargetChatId(e.target.value)}
                    placeholder="e.g. -1005938203566 or @channelname"
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500 font-mono"
                  />
                  <p className="text-[10px] text-slate-400 mt-1">
                    Channel ID where automated and scheduled posts will be delivered.
                  </p>
                </div>
              )}

              {/* Secret Token / API Key (Masked by default) */}
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-semibold text-slate-700">
                    {editingChannel.platform === 'telegram' ? 'Bot API Token' : 
                     editingChannel.platform === 'instagram' ? 'Uplika API Key / MCP Token' :
                     editingChannel.platform === 'facebook' && editingChannel.meta?.provider === 'uplika' ? 'Uplika API Key' : 'OAuth Access Token'}
                  </label>
                  <button
                    type="button"
                    onClick={() => setShowSecretToken(!showSecretToken)}
                    className="text-[11px] text-indigo-600 hover:text-indigo-800 flex items-center gap-1"
                  >
                    {showSecretToken ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                    <span>{showSecretToken ? 'Hide' : 'Reveal'}</span>
                  </button>
                </div>
                <input
                  type={showSecretToken ? 'text' : 'password'}
                  value={editToken}
                  onChange={(e) => setEditToken(e.target.value)}
                  placeholder="•••••••••••••••• (Leave blank to keep existing)"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500 font-mono"
                />
                <p className="text-[10px] text-slate-400 mt-1">
                  Your token is securely stored. Leave this field blank to preserve your current credentials without modification.
                </p>
              </div>

              {/* YouTube-specific: Default Privacy */}
              {editingChannel.platform === 'youtube' && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Default Video Privacy Status
                  </label>
                  <select
                    value={editPrivacyStatus}
                    onChange={(e) => setEditPrivacyStatus(e.target.value)}
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none"
                  >
                    <option value="public">Public</option>
                    <option value="unlisted">Unlisted</option>
                    <option value="private">Private</option>
                  </select>
                </div>
              )}

              {/* Feature Toggles */}
              <div className="pt-2 border-t border-slate-100 space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <h5 className="text-xs font-semibold text-slate-800">Auto-Reply Automation</h5>
                    <p className="text-[10px] text-slate-400">Allow AI rules to auto-respond to comments or messages.</p>
                  </div>
                  <input
                    type="checkbox"
                    checked={editAutoReply}
                    onChange={(e) => setEditAutoReply(e.target.checked)}
                    className="w-4 h-4 rounded text-indigo-600 focus:ring-indigo-500"
                  />
                </div>

                <div className="flex items-center justify-between">
                  <div>
                    <h5 className="text-xs font-semibold text-slate-800">Publishing & Scheduling</h5>
                    <p className="text-[10px] text-slate-400">Enable this account as a publishing target in Content & Publishing.</p>
                  </div>
                  <input
                    type="checkbox"
                    checked={editPublishing}
                    onChange={(e) => setEditPublishing(e.target.checked)}
                    className="w-4 h-4 rounded text-indigo-600 focus:ring-indigo-500"
                  />
                </div>
              </div>

              <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setEditingChannel(null)}
                  className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-900 border border-slate-200 rounded-xl"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingEdit}
                  className="px-5 py-2 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl shadow-xs flex items-center gap-1.5 disabled:opacity-50"
                >
                  {savingEdit && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{savingEdit ? 'Saving...' : 'Save Configuration'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* WHATSAPP CREDENTIALS & RECONNECT MODAL */}
      {editingWaAccount && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center font-bold">
                  <MessageCircle className="w-4 h-4" />
                </div>
                <h3 className="font-bold text-slate-800 text-base">Update &amp; Reconnect WhatsApp Business</h3>
              </div>
              <button onClick={() => setEditingWaAccount(null)} className="text-slate-400 hover:text-slate-600 p-1">
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveWaReconnect} className="space-y-3 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Business Name</label>
                  <input
                    type="text"
                    value={waCredForm.business_name}
                    onChange={(e) => setWaCredForm({ ...waCredForm, business_name: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Phone Number</label>
                  <input
                    type="text"
                    value={waCredForm.phone_number}
                    onChange={(e) => setWaCredForm({ ...waCredForm, phone_number: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">WABA ID</label>
                  <input
                    type="text"
                    value={waCredForm.waba_id}
                    onChange={(e) => setWaCredForm({ ...waCredForm, waba_id: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Phone Number ID</label>
                  <input
                    type="text"
                    value={waCredForm.phone_number_id}
                    onChange={(e) => setWaCredForm({ ...waCredForm, phone_number_id: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Meta App ID</label>
                  <input
                    type="text"
                    value={waCredForm.meta_app_id}
                    onChange={(e) => setWaCredForm({ ...waCredForm, meta_app_id: e.target.value })}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Meta App Secret</label>
                  <input
                    type="password"
                    value={waCredForm.app_secret}
                    onChange={(e) => setWaCredForm({ ...waCredForm, app_secret: e.target.value })}
                    placeholder={editingWaAccount.maskedAppSecret || 'Leave blank to keep stored secret'}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">Permanent Access Token</label>
                <input
                  type="password"
                  value={waCredForm.access_token}
                  onChange={(e) => setWaCredForm({ ...waCredForm, access_token: e.target.value })}
                  placeholder={editingWaAccount.maskedAccessToken || 'Leave blank to keep stored token'}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl font-mono"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setEditingWaAccount(null)}
                  className="px-4 py-2 font-semibold text-slate-600 border border-slate-200 rounded-xl"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingWa}
                  className="px-4 py-2 font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl"
                >
                  {savingWa ? 'Reconnecting...' : 'Save & Reconnect'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 1: CONNECT INSTAGRAM VIA UPLIKA / MCP */}
      {uplikaModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/30 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-xl border border-slate-100 space-y-5 animate-in fade-in duration-150">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-pink-50 text-pink-600 flex items-center justify-center font-bold">
                  <Sparkles className="w-5 h-5" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="font-bold text-slate-800 text-base">Connect Instagram via Uplika / MCP</h3>
                    <HowToConnectButton onClick={() => setActiveGuideId('instagram_uplika')} />
                  </div>
                  <p className="text-[11px] text-slate-400">No Meta Developer account or Facebook verification required.</p>
                </div>
              </div>
              <button
                onClick={() => setUplikaModalOpen(false)}
                className="text-slate-400 hover:text-slate-600 font-semibold p-1"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleConnectUplika} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Uplika API Key <span className="font-normal text-slate-400">(leave empty to use the key saved in Settings)</span>
                </label>
                <input
                  type="password"
                  autoComplete="off"
                  value={uplikaKey}
                  onChange={(e) => setUplikaKey(e.target.value)}
                  placeholder="sk_..."
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none font-mono"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Custom Account Label <span className="font-normal text-slate-400">(Optional)</span>
                  </label>
                  <input
                    type="text"
                    value={uplikaLabel}
                    onChange={(e) => setUplikaLabel(e.target.value)}
                    placeholder="e.g. Instagram Main"
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Handle / Username <span className="font-normal text-slate-400">(Optional)</span>
                  </label>
                  <input
                    type="text"
                    value={uplikaUsername}
                    onChange={(e) => setUplikaUsername(e.target.value)}
                    placeholder="e.g. @sneharmony"
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none font-mono"
                  />
                </div>
              </div>

              <div className="p-3 bg-indigo-50/60 border border-indigo-100 rounded-xl flex items-center justify-between gap-2">
                <div className="text-[11px] text-indigo-900">
                  <strong>Using Meta Graph API?</strong> Connect multiple IG Business/Creator Pages via Facebook OAuth instead.
                </div>
                <a
                  href={api.getInstagramConnectHref()}
                  className="px-3 py-1.5 bg-white border border-indigo-200 text-indigo-700 rounded-lg text-[11px] font-semibold hover:bg-indigo-50 shrink-0 flex items-center gap-1"
                >
                  Meta OAuth <ExternalLink className="w-3 h-3" />
                </a>
              </div>

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setUplikaModalOpen(false)}
                  className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-900 border border-slate-200 rounded-xl"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={connectingUplika}
                  className="px-5 py-2 text-xs font-semibold text-white bg-pink-600 hover:bg-pink-700 rounded-xl shadow-xs flex items-center gap-1.5"
                >
                  {connectingUplika && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{connectingUplika ? 'Connecting...' : 'Connect Instagram'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 1B: CONNECT FACEBOOK PAGE */}
      {facebookModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/30 backdrop-blur-xs flex items-center justify-center p-4">
          <div role="dialog" aria-label="Connect Facebook Page" className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-xl border border-slate-100 space-y-5 animate-in fade-in duration-150">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center font-bold">
                  <ThumbsUp className="w-5 h-5" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="font-bold text-slate-800 text-base">Connect Facebook Page</h3>
                    <HowToConnectButton onClick={() => setActiveGuideId('facebook_uplika')} />
                  </div>
                  <p className="text-[11px] text-slate-400">Uses the Page you linked in Uplika. No Meta Developer app needed.</p>
                </div>
              </div>
              <button
                onClick={() => setFacebookModalOpen(false)}
                aria-label="Close"
                className="text-slate-400 hover:text-slate-600 font-semibold p-1"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleConnectFacebook} className="space-y-4">
              <div>
                <label htmlFor="facebook-uplika-key" className="block text-xs font-semibold text-slate-700 mb-1">
                  Uplika API Key <span className="font-normal text-slate-400">(leave empty to use the key saved in Settings)</span>
                </label>
                <input
                  id="facebook-uplika-key"
                  type="password"
                  autoComplete="off"
                  value={facebookKey}
                  onChange={(e) => setFacebookKey(e.target.value)}
                  placeholder="sk_..."
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none font-mono"
                />
              </div>

              <div>
                <label htmlFor="facebook-label" className="block text-xs font-semibold text-slate-700 mb-1">
                  Custom Page Label <span className="font-normal text-slate-400">(Optional)</span>
                </label>
                <input
                  id="facebook-label"
                  type="text"
                  value={facebookLabel}
                  onChange={(e) => setFacebookLabel(e.target.value)}
                  placeholder="e.g. Main Facebook Page"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none"
                />
              </div>

              {facebookError && (
                <div role="alert" className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                  <span>{facebookError}</span>
                </div>
              )}

              <details className="text-[11px] text-slate-500">
                <summary className="cursor-pointer">Advanced: use my own Meta developer app instead of Uplika</summary>
                <p className="mt-1.5">
                  Save the Meta App ID and Secret in Settings first, then{' '}
                  <a href={api.getFacebookConnectHref()} className="font-semibold text-indigo-700 underline">log in with Facebook</a>.
                </p>
              </details>

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setFacebookModalOpen(false)}
                  className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-900 border border-slate-200 rounded-xl"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={connectingFacebook}
                  className="px-5 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-xl shadow-xs flex items-center gap-1.5 disabled:opacity-60"
                >
                  {connectingFacebook && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{connectingFacebook ? 'Connecting...' : 'Connect Facebook'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 2: CONNECT TELEGRAM BOT */}
      {telegramModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/30 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-xl border border-slate-100 space-y-5 animate-in fade-in duration-150">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-sky-50 text-sky-600 flex items-center justify-center font-bold">
                  <Bot className="w-5 h-5" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="font-bold text-slate-800 text-base">Connect Telegram Bot</h3>
                    <HowToConnectButton onClick={() => setActiveGuideId('telegram')} />
                  </div>
                  <p className="text-[11px] text-slate-400">Connect multiple independent bots via @BotFather.</p>
                </div>
              </div>
              <button
                onClick={() => setTelegramModalOpen(false)}
                className="text-slate-400 hover:text-slate-600 font-semibold p-1"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleConnectTelegram} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Custom Bot Label <span className="font-normal text-slate-400">(Optional)</span>
                </label>
                <input
                  type="text"
                  value={telegramBotLabel}
                  onChange={(e) => setTelegramBotLabel(e.target.value)}
                  placeholder="e.g. Support Bot or Announcements Bot"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Telegram Bot API Token <span className="text-rose-500">*</span>
                </label>
                <input
                  type="text"
                  required
                  value={telegramToken}
                  onChange={(e) => setTelegramToken(e.target.value)}
                  placeholder="1234567890:ABCdefGhIJKlmNoPQRsTUVwxyZ"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none font-mono"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Initial Channel/Group Name <span className="font-normal text-slate-400">(Optional)</span>
                  </label>
                  <input
                    type="text"
                    value={telegramDestLabel}
                    onChange={(e) => setTelegramDestLabel(e.target.value)}
                    placeholder="e.g. Tech Updates"
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Channel/Group ID or @username <span className="font-normal text-slate-400">(Optional)</span>
                  </label>
                  <input
                    type="text"
                    value={telegramChannel}
                    onChange={(e) => setTelegramChannel(e.target.value)}
                    placeholder="e.g. -1001234567890"
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none font-mono"
                  />
                </div>
              </div>

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setTelegramModalOpen(false)}
                  className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-900 border border-slate-200 rounded-xl"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={connectingTelegram}
                  className="px-5 py-2 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-xl shadow-xs flex items-center gap-1.5"
                >
                  {connectingTelegram && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{connectingTelegram ? 'Verifying...' : 'Connect Bot'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 2B: ADD / EDIT TELEGRAM CHANNEL OR GROUP DESTINATION */}
      {destModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/30 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-xl border border-slate-100 space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <h3 className="font-bold text-slate-800 text-base">
                {editingDest ? 'Edit Telegram Destination' : 'Add Telegram Channel or Group'}
              </h3>
              <button onClick={() => setDestModalOpen(false)} className="text-slate-400 hover:text-slate-600 p-1">✕</button>
            </div>

            <form onSubmit={handleSaveDestination} className="space-y-3 text-xs">
              <div>
                <label className="font-semibold text-slate-700 block mb-1">Custom Name / Label *</label>
                <input
                  type="text"
                  required
                  value={destForm.label}
                  onChange={e => setDestForm(f => ({ ...f, label: e.target.value }))}
                  placeholder="e.g. Tech Updates, Announcements, Community Group"
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>

              {!editingDest && (
                <div>
                  <label className="font-semibold text-slate-700 block mb-1">Channel/Group Chat ID or @username *</label>
                  <input
                    type="text"
                    required
                    value={destForm.chatId}
                    onChange={e => setDestForm(f => ({ ...f, chatId: e.target.value }))}
                    placeholder="-1001234567890 or @channelname"
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 font-mono"
                  />
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-semibold text-slate-700 block mb-1">Destination Type</label>
                  <select
                    value={destForm.destType}
                    onChange={e => setDestForm(f => ({ ...f, destType: e.target.value }))}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                  >
                    <option value="channel">Channel</option>
                    <option value="group">Group</option>
                    <option value="supergroup">Supergroup</option>
                  </select>
                </div>
                <div>
                  <label className="font-semibold text-slate-700 block mb-1">Sending Bot *</label>
                  <select
                    value={destForm.botChannelId}
                    onChange={e => setDestForm(f => ({ ...f, botChannelId: e.target.value }))}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                  >
                    {tgChannels.map(b => (
                      <option key={b.id} value={b.id}>
                        {b.display_name} ({b.username})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setDestModalOpen(false)}
                  className="px-4 py-2 border border-slate-200 rounded-xl font-semibold text-slate-600"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingDest}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-semibold flex items-center gap-1.5"
                >
                  {savingDest && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  {editingDest ? 'Save Changes' : 'Verify & Register'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 3: CONNECT YOUTUBE */}
      {connectingPlatform === 'youtube' && (
        <div className="fixed inset-0 z-50 bg-slate-900/30 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-xl border border-slate-100 space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl flex items-center justify-center text-white font-bold text-xs bg-rose-600">
                  YT
                </div>
                <h3 className="font-bold text-slate-800 text-base">Connect YouTube Channel</h3>
                <HowToConnectButton onClick={() => setActiveGuideId('youtube')} />
              </div>
              <button
                onClick={() => setConnectingPlatform(null)}
                className="text-slate-400 hover:text-slate-600 text-sm font-semibold p-1"
              >
                ✕
              </button>
            </div>

            <div className="space-y-3 text-xs text-slate-600 leading-relaxed">
              <p>
                Connecting will allow SocialManager to fetch your recent videos, poll incoming comments, and send automated responses on your behalf.
              </p>

              <div className="p-3.5 rounded-xl bg-indigo-50/70 border border-indigo-100 text-indigo-900 text-xs space-y-1.5">
                <div className="font-semibold flex items-center gap-1.5">
                  <AlertCircle className="w-4 h-4 text-indigo-600 shrink-0" />
                  Prerequisite: API Keys in Settings
                </div>
                <p className="text-[11px] text-indigo-800/90">
                  Make sure you have saved your Google Client ID & Secret in API Keys & Settings.
                </p>
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => {
                  setConnectingPlatform(null);
                  onNavigate('settings');
                }}
                className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-900 border border-slate-200 rounded-xl"
              >
                Check Settings First
              </button>
              <a
                href={api.getYouTubeConnectHref()}
                className="px-5 py-2 text-xs font-semibold text-white rounded-xl shadow-xs flex items-center gap-1.5 bg-rose-600 hover:bg-rose-700"
              >
                <span>Authorize & Connect</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 4: CONNECT GMAIL */}
      {connectingPlatform === 'gmail' && (
        <div className="fixed inset-0 z-50 bg-slate-900/30 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-xl border border-slate-100 space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl flex items-center justify-center text-white font-bold text-xs bg-rose-600">
                  <Mail className="w-4 h-4" />
                </div>
                <h3 className="font-bold text-slate-800 text-base">Connect Gmail Account</h3>
                <HowToConnectButton onClick={() => setActiveGuideId('gmail_email')} />
              </div>
              <button
                onClick={() => setConnectingPlatform(null)}
                className="text-slate-400 hover:text-slate-600 text-sm font-semibold p-1"
              >
                ✕
              </button>
            </div>

            <div className="space-y-3 text-xs text-slate-600 leading-relaxed">
              <p>
                Connect one or more Gmail / Google Workspace mailboxes using the Gmail API OAuth configuration saved in Settings.
              </p>

              <div className={`p-3.5 rounded-xl border text-xs space-y-1.5 ${
                gmailOAuthConfigured
                  ? 'bg-emerald-50/70 border-emerald-200 text-emerald-900'
                  : 'bg-amber-50/70 border-amber-200 text-amber-900'
              }`}>
                <div className="font-semibold flex items-center gap-1.5">
                  {gmailOAuthConfigured ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  ) : (
                    <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
                  )}
                  <span>{gmailOAuthConfigured ? 'Gmail API OAuth Ready' : 'Gmail API Credentials Needed in Settings'}</span>
                </div>
                <p className="text-[11px]">
                  {gmailOAuthConfigured
                    ? 'Click Authorize & Connect below to add a Gmail mailbox to both Connected Accounts and Email Automation.'
                    : 'Configure your dedicated Gmail OAuth Client ID and Secret under Settings → Gmail / Google Workspace first.'}
                </p>
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => {
                  setConnectingPlatform(null);
                  onNavigate('settings');
                }}
                className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-900 border border-slate-200 rounded-xl"
              >
                {gmailOAuthConfigured ? 'Manage in Settings' : 'Configure in Settings'}
              </button>
              {gmailOAuthConfigured && (
                <a
                  href={api.getGmailConnectHref()}
                  className="px-5 py-2 text-xs font-semibold text-white rounded-xl shadow-xs flex items-center gap-1.5 bg-rose-600 hover:bg-rose-700"
                >
                  <span>Authorize & Connect Gmail</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Integration Setup Guide Drawer */}
      <SetupGuideDrawer
        guideId={activeGuideId}
        onClose={() => setActiveGuideId(null)}
        onTestComplete={(gId, res) => {
          if (res.success && gId) onRefresh();
        }}
      />
    </div>
  );
};
