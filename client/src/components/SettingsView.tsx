import React, { useState, useEffect } from 'react';
import { 
  Key,
  Sparkles, 
  CheckCircle2, 
  Copy, 
  ExternalLink,
  ShieldCheck,
  BookOpen,
  Plus,
  Trash2,
  Tag,
  Server,
  RefreshCw,
  AlertCircle,
  Mail,
  Save,
  Loader2,
  MessageCircle,
  ThumbsUp
} from 'lucide-react';
import { api, checkBackendHealth, getApiBase } from '../api';
import type { BrandKnowledgeItem, BrandVoiceSettings, GmailOAuthConfig, WhatsAppAccount } from '../types';
import { HowToConnectButton, SetupGuideDrawer } from './SetupGuideDrawer';
import type { IntegrationGuideId } from '../data/integrationGuides';
import { UplikaConnectRow } from './UplikaConnectRow';

interface SettingsViewProps {
  onAccountsChanged?: () => void | Promise<void>;
}

export const SettingsView: React.FC<SettingsViewProps> = ({ onAccountsChanged }) => {
  const [activeTab, setActiveTab] = useState<'keys' | 'voice' | 'knowledge'>('keys');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testingClaude, setTestingClaude] = useState(false);
  const [claudeTestResult, setClaudeTestResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const [savedSuccess, setSavedSuccess] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [activeGuideId, setActiveGuideId] = useState<IntegrationGuideId | null>(null);
  const [dynamicUrls, setDynamicUrls] = useState<{
    youtubeRedirectUri: string;
    instagramRedirectUri: string;
    gmailRedirectUri?: string;
    whatsappWebhookUrl?: string;
  } | null>(null);

  // Dedicated Gmail API OAuth State (kept completely separate from YouTube GOOGLE_CLIENT_*)
  const [gmailConfig, setGmailConfig] = useState<GmailOAuthConfig | null>(null);
  const [gmailClientId, setGmailClientId] = useState('');
  const [gmailClientSecret, setGmailClientSecret] = useState('');
  const [savingGmailCfg, setSavingGmailCfg] = useState(false);
  const [testingGmailCfg, setTestingGmailCfg] = useState(false);
  const [clearingGmailCfg, setClearingGmailCfg] = useState(false);
  const [gmailCfgResult, setGmailCfgResult] = useState<{ ok: boolean; msg: string } | null>(null);

  // Dedicated WhatsApp Business (Meta Cloud API) State
  const [waAccounts, setWaAccounts] = useState<WhatsAppAccount[]>([]);
  const [selectedWaAccountId, setSelectedWaAccountId] = useState<string>('new');
  const [waForm, setWaForm] = useState({
    account_name: '',
    business_name: '',
    phone_number: '',
    meta_app_id: '',
    app_secret: '',
    waba_id: '',
    phone_number_id: '',
    access_token: '',
    verify_token: 'social_manager_wa_token',
    embedded_signup_config_id: '',
    is_default: true
  });
  const [savingWaCfg, setSavingWaCfg] = useState(false);
  const [testingWaCfg, setTestingWaCfg] = useState(false);
  const [verifyingWaWebhook, setVerifyingWaWebhook] = useState(false);
  const [reconnectingWaCfg, setReconnectingWaCfg] = useState(false);
  const [disconnectingWaCfg, setDisconnectingWaCfg] = useState(false);
  const [waCfgResult, setWaCfgResult] = useState<{ ok: boolean; msg: string } | null>(null);

  // Settings State (API Keys)
  const [settings, setSettings] = useState<Record<string, string>>({
    GOOGLE_CLIENT_ID: '',
    GOOGLE_CLIENT_SECRET: '',
    META_APP_ID: '',
    META_APP_SECRET: '',
    GEMINI_API_KEY: '',
    OPENAI_API_KEY: '',
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_MODEL: 'claude-haiku-5-5',
    AI_PROVIDER: 'auto',
    UPLIKA_API_KEY: '',
    UPLIKA_MCP_URL: 'https://api.uplika.com/mcp'
  });

  // Custom Backend URL State
  const [customBackendUrl, setCustomBackendUrl] = useState('');
  const [backendStatus, setBackendStatus] = useState<'idle' | 'checking' | 'connected' | 'error'>('idle');
  const [backendStatusMsg, setBackendStatusMsg] = useState('');

  // Brand Voice State
  const [brandVoice, setBrandVoice] = useState<BrandVoiceSettings>({
    brandName: 'Sneharmony',
    brandDescription: 'Acoustic guitar learning academy, lifestyle covers, and creator music brand founded by Sneha.',
    brandTone: 'warm, encouraging, cheerful, patient, and artistic',
    restrictedTopics: 'politics, explicit content, unverified medical claims, financial guarantees',
    humanEscalationName: 'Sneha (Support Manager)',
    humanEscalationPhone: '+91 98765 43210',
    humanEscalationEmail: 'support@sneharmony.com'
  });
  const [savingVoice, setSavingVoice] = useState(false);
  const [voiceSavedSuccess, setVoiceSavedSuccess] = useState(false);

  // Knowledge Base State
  const [knowledgeItems, setKnowledgeItems] = useState<BrandKnowledgeItem[]>([]);
  const [knowledgeCategory, setKnowledgeCategory] = useState('all');
  const [addKnowledgeModalOpen, setAddKnowledgeModalOpen] = useState(false);
  const [newKnowledgeForm, setNewKnowledgeForm] = useState({
    title: '',
    category: 'faq',
    content: '',
    tags: ''
  });
  const [savingKnowledge, setSavingKnowledge] = useState(false);

  const syncWaFormFromAccount = (acct: WhatsAppAccount | null) => {
    if (!acct) {
      setWaForm({
        account_name: '',
        business_name: '',
        phone_number: '',
        meta_app_id: '',
        app_secret: '',
        waba_id: '',
        phone_number_id: '',
        access_token: '',
        verify_token: 'social_manager_wa_token',
        embedded_signup_config_id: '',
        is_default: waAccounts.length === 0
      });
      return;
    }
    setWaForm({
      account_name: acct.account_name || '',
      business_name: acct.business_name || '',
      phone_number: acct.phone_number || '',
      meta_app_id: acct.meta_app_id || '',
      app_secret: '',
      waba_id: acct.waba_id || '',
      phone_number_id: acct.phone_number_id || '',
      access_token: '',
      verify_token: acct.verify_token || 'social_manager_wa_token',
      embedded_signup_config_id: acct.embedded_signup_config_id || '',
      is_default: Boolean(acct.is_default)
    });
  };

  const loadAllSettings = async () => {
    try {
      setLoading(true);
      const [settingsData, knowledgeRes, urlsRes, gmailCfgRes, waRes] = await Promise.all([
        api.getSettings().catch(() => ({})),
        api.getBrandKnowledge().catch(() => ({ items: [], brandVoice: null })),
        api.getIntegrationUrls().catch(() => null),
        api.getGmailOAuthConfig().catch(() => null),
        api.getWhatsAppAccounts().catch(() => ({ accounts: [] }))
      ]);

      setSettings(prev => ({ ...prev, ...settingsData }));
      if (gmailCfgRes) {
        setGmailConfig(gmailCfgRes);
        setGmailClientId(gmailCfgRes.clientId || '');
      }
      // Partner-service numbers have their own form under WhatsApp > Settings.
      const fetchedWa = Array.isArray(waRes?.accounts) ? waRes.accounts.filter((a: WhatsAppAccount) => !a.bsp) : [];
      setWaAccounts(fetchedWa);
      if (fetchedWa.length > 0) {
        const target = fetchedWa.find((a: WhatsAppAccount) => a.id === selectedWaAccountId)
          || fetchedWa.find((a: WhatsAppAccount) => a.is_default)
          || fetchedWa[0];
        setSelectedWaAccountId(target.id);
        syncWaFormFromAccount(target);
      } else {
        setSelectedWaAccountId('new');
        syncWaFormFromAccount(null);
      }
      if (urlsRes?.youtubeRedirectUri) {
        setDynamicUrls({
          youtubeRedirectUri: urlsRes.youtubeRedirectUri,
          instagramRedirectUri: urlsRes.instagramRedirectUri,
          gmailRedirectUri: urlsRes.gmailRedirectUri,
          whatsappWebhookUrl: urlsRes.whatsappWebhookUrl
        });
      }
      if (knowledgeRes?.brandVoice) {
        setBrandVoice(knowledgeRes.brandVoice);
      }
      if (knowledgeRes?.items) {
        setKnowledgeItems(knowledgeRes.items);
      }

      if (typeof window !== 'undefined') {
        const stored = localStorage.getItem('custom_backend_url') || '';
        setCustomBackendUrl(stored);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAllSettings();
  }, []);

  const handleSaveKeys = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSavedSuccess(false);
    try {
      await api.updateSettings(settings);
      setSavedSuccess(true);
      setTimeout(() => setSavedSuccess(false), 3000);
      await loadAllSettings();
    } catch (err: any) {
      alert(`Error saving settings: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveGmailConfig = async () => {
    setSavingGmailCfg(true);
    setGmailCfgResult(null);
    try {
      const cfg = await api.saveGmailOAuthConfig({
        clientId: gmailClientId.trim(),
        clientSecret: gmailClientSecret.trim() || undefined
      });
      setGmailConfig(cfg);
      setGmailClientId(cfg?.clientId || '');
      setGmailClientSecret('');
      setGmailCfgResult({
        ok: true,
        msg: 'Gmail OAuth configuration saved securely on the server.'
      });
    } catch (err: any) {
      setGmailCfgResult({ ok: false, msg: err.message || 'Failed to save Gmail configuration.' });
    } finally {
      setSavingGmailCfg(false);
    }
  };

  const handleTestGmailConfig = async () => {
    setTestingGmailCfg(true);
    setGmailCfgResult(null);
    try {
      const res = await api.testGmailOAuthConfig();
      setGmailCfgResult({ ok: true, msg: res.message || 'Gmail OAuth configuration verified.' });
    } catch (err: any) {
      setGmailCfgResult({ ok: false, msg: err.message || 'Gmail OAuth configuration test failed.' });
    } finally {
      setTestingGmailCfg(false);
    }
  };

  const handleClearGmailConfig = async () => {
    if (!confirm('Clear Gmail OAuth Client ID and Secret? Existing connected Gmail mailboxes will need new credentials before syncing again. YouTube credentials will not be affected.')) {
      return;
    }
    setClearingGmailCfg(true);
    setGmailCfgResult(null);
    try {
      const cfg = await api.clearGmailOAuthConfig();
      setGmailConfig(cfg);
      setGmailClientId('');
      setGmailClientSecret('');
      setGmailCfgResult({ ok: true, msg: 'Gmail OAuth credentials cleared.' });
    } catch (err: any) {
      setGmailCfgResult({ ok: false, msg: err.message || 'Failed to clear Gmail configuration.' });
    } finally {
      setClearingGmailCfg(false);
    }
  };

  const activeWaAccount = waAccounts.find((a) => a.id === selectedWaAccountId) || null;

  const reloadWhatsAppAccounts = async (preferId?: string) => {
    const res = await api.getWhatsAppAccounts().catch(() => ({ accounts: [] }));
    const list = Array.isArray(res?.accounts) ? res.accounts.filter((a: WhatsAppAccount) => !a.bsp) : [];
    setWaAccounts(list);
    if (preferId) {
      const matched = list.find((a: WhatsAppAccount) => a.id === preferId) || null;
      if (matched) {
        setSelectedWaAccountId(matched.id);
        syncWaFormFromAccount(matched);
        return;
      }
    }
    if (list.length > 0) {
      const first = list.find((a: WhatsAppAccount) => a.is_default) || list[0];
      setSelectedWaAccountId(first.id);
      syncWaFormFromAccount(first);
    } else {
      setSelectedWaAccountId('new');
      syncWaFormFromAccount(null);
    }
  };

  const handleSaveWhatsAppConfig = async () => {
    setSavingWaCfg(true);
    setWaCfgResult(null);
    try {
      const payload: Record<string, any> = {
        ...waForm,
        connection_type: 'cloud_api',
        ...(activeWaAccount ? { id: activeWaAccount.id } : {})
      };
      if (!payload.access_token?.trim()) delete payload.access_token;
      if (!payload.app_secret?.trim()) delete payload.app_secret;
      const saved = await api.saveWhatsAppAccount(payload);
      await reloadWhatsAppAccounts(saved?.id);
      setWaCfgResult({
        ok: true,
        msg: `Saved WhatsApp Business configuration for "${saved?.account_name || 'Account'}". Run Test Credentials to verify live Meta connectivity.`
      });
    } catch (err: any) {
      setWaCfgResult({ ok: false, msg: err.message || 'Failed to save WhatsApp Business configuration.' });
    } finally {
      setSavingWaCfg(false);
    }
  };

  const handleTestWhatsAppConfig = async () => {
    if (!activeWaAccount) return;
    setTestingWaCfg(true);
    setWaCfgResult(null);
    try {
      const res = await api.testWhatsAppAccount(activeWaAccount.id);
      await reloadWhatsAppAccounts(activeWaAccount.id);
      setWaCfgResult({
        ok: true,
        msg: `Meta Cloud API verified for ${res.details?.verified_name || res.account?.business_name || res.account?.phone_number_id}!`
      });
    } catch (err: any) {
      await reloadWhatsAppAccounts(activeWaAccount.id);
      setWaCfgResult({ ok: false, msg: err.message || 'WhatsApp Cloud API credential check failed.' });
    } finally {
      setTestingWaCfg(false);
    }
  };

  const handleVerifyWhatsAppWebhook = async () => {
    if (!activeWaAccount) return;
    setVerifyingWaWebhook(true);
    setWaCfgResult(null);
    try {
      const res = await api.verifyWhatsAppWebhook(activeWaAccount.id, { subscribeOnMeta: false });
      await reloadWhatsAppAccounts(activeWaAccount.id);
      setWaCfgResult({ ok: true, msg: res.message || 'WhatsApp webhook verification ready.' });
    } catch (err: any) {
      setWaCfgResult({ ok: false, msg: err.message || 'Webhook verification failed.' });
    } finally {
      setVerifyingWaWebhook(false);
    }
  };

  const handleReconnectWhatsAppConfig = async () => {
    if (!activeWaAccount) return;
    setReconnectingWaCfg(true);
    setWaCfgResult(null);
    try {
      const payload: Record<string, any> = {
        ...waForm,
        connection_type: 'cloud_api'
      };
      if (!payload.access_token?.trim()) delete payload.access_token;
      if (!payload.app_secret?.trim()) delete payload.app_secret;
      const res = await api.reconnectWhatsAppAccount(activeWaAccount.id, payload);
      await reloadWhatsAppAccounts(activeWaAccount.id);
      setWaCfgResult({
        ok: true,
        msg: `Reconnected WhatsApp Business number ${res.account?.phone_number || res.account?.phone_number_id}.`
      });
    } catch (err: any) {
      await reloadWhatsAppAccounts(activeWaAccount.id);
      setWaCfgResult({ ok: false, msg: err.message || 'Reconnect failed.' });
    } finally {
      setReconnectingWaCfg(false);
    }
  };

  const handleDisconnectWhatsAppConfig = async () => {
    if (!activeWaAccount) return;
    if (!confirm(`Disconnect WhatsApp Business account "${activeWaAccount.account_name}"? YouTube, Gmail, and Telegram integrations will not be affected.`)) {
      return;
    }
    setDisconnectingWaCfg(true);
    setWaCfgResult(null);
    try {
      await api.deleteWhatsAppAccount(activeWaAccount.id);
      await reloadWhatsAppAccounts();
      setWaCfgResult({ ok: true, msg: `Disconnected "${activeWaAccount.account_name}".` });
    } catch (err: any) {
      setWaCfgResult({ ok: false, msg: err.message || 'Failed to disconnect WhatsApp account.' });
    } finally {
      setDisconnectingWaCfg(false);
    }
  };

  const handleSaveVoice = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingVoice(true);
    setVoiceSavedSuccess(false);
    try {
      await api.saveBrandVoice(brandVoice);
      setVoiceSavedSuccess(true);
      setTimeout(() => setVoiceSavedSuccess(false), 3000);
    } catch (err: any) {
      alert(`Error saving brand voice: ${err.message}`);
    } finally {
      setSavingVoice(false);
    }
  };

  const handleTestBackendConnection = async () => {
    setBackendStatus('checking');
    setBackendStatusMsg('Testing connection to backend...');
    try {
      const urlToTest = customBackendUrl.trim() || 'http://localhost:5000';
      const cleanUrl = urlToTest.replace(/\/+$/, '');
      const apiBase = customBackendUrl.trim() ? `${cleanUrl}/api` : getApiBase();
      const health = await checkBackendHealth(apiBase);
      if (health === 'connected') {
        setBackendStatus('connected');
        setBackendStatusMsg(`Backend Connected at ${cleanUrl}`);
      } else if (health === 'degraded') {
        setBackendStatus('error');
        setBackendStatusMsg(`Backend is reachable, but its health check is degraded at ${cleanUrl}`);
      } else {
        setBackendStatus('error');
        setBackendStatusMsg(`Backend health check failed at ${cleanUrl}`);
      }
    } catch (err: any) {
      setBackendStatus('error');
      setBackendStatusMsg(`Connection failed: ${err.message}. Make sure server is running.`);
    }
  };

  const handleSaveBackendUrl = () => {
    if (customBackendUrl.trim()) {
      localStorage.setItem('custom_backend_url', customBackendUrl.trim());
      alert('Custom backend URL saved! The page will now reload to apply the endpoint.');
      window.location.reload();
    } else {
      localStorage.removeItem('custom_backend_url');
      alert('Reset to default backend routing. Page will reload.');
      window.location.reload();
    }
  };

  const handleAddKnowledgeItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newKnowledgeForm.title.trim() || !newKnowledgeForm.content.trim()) {
      alert('Please enter both Title and Content');
      return;
    }
    setSavingKnowledge(true);
    try {
      await api.addBrandKnowledge({
        title: newKnowledgeForm.title.trim(),
        category: newKnowledgeForm.category,
        content: newKnowledgeForm.content.trim(),
        tags: newKnowledgeForm.tags.trim()
      });
      setAddKnowledgeModalOpen(false);
      setNewKnowledgeForm({ title: '', category: 'faq', content: '', tags: '' });
      const res = await api.getBrandKnowledge(knowledgeCategory);
      setKnowledgeItems(res.items || []);
    } catch (err: any) {
      alert(`Failed to add entry: ${err.message}`);
    } finally {
      setSavingKnowledge(false);
    }
  };

  const handleDeleteKnowledgeItem = async (id: number, title: string) => {
    if (!confirm(`Are you sure you want to remove "${title}"?`)) return;
    try {
      await api.deleteBrandKnowledge(id);
      setKnowledgeItems(prev => prev.filter(item => item.id !== id));
    } catch (err: any) {
      alert(`Error deleting item: ${err.message}`);
    }
  };

  const copyToClipboard = (text: string, label: string) => {
    navigator.clipboard.writeText(text);
    setCopiedKey(label);
    setTimeout(() => setCopiedKey(null), 2000);
  };

  const apiBase = getApiBase();
  const fallbackOrigin = apiBase.startsWith('http')
    ? apiBase.replace(/\/api\/?$/, '')
    : window.location.origin;
  const ytRedirectUri = dynamicUrls?.youtubeRedirectUri || `${fallbackOrigin}/api/auth/youtube/callback`;
  const gmailRedirectUri = gmailConfig?.redirectUri || dynamicUrls?.gmailRedirectUri || `${fallbackOrigin}/api/auth/gmail/callback`;
  const igRedirectUri = dynamicUrls?.instagramRedirectUri || `${fallbackOrigin}/api/auth/instagram/callback`;
  const whatsappWebhookUrl = dynamicUrls?.whatsappWebhookUrl || `${fallbackOrigin}/api/whatsapp/webhook`;
  const gmailConfigured = gmailConfig?.status === 'configured';

  const filteredKnowledge = knowledgeCategory === 'all' 
    ? knowledgeItems 
    : knowledgeItems.filter(item => item.category === knowledgeCategory);

  if (loading) {
    return <div className="p-8 text-center text-slate-400 text-xs">Loading settings & knowledge base...</div>;
  }

  return (
    <div className="p-4 md:p-8 space-y-6 max-w-5xl mx-auto">
      {/* Header & Section Title */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-4 border-b border-slate-200">
        <div>
          <h2 className="text-xl font-bold text-slate-900 tracking-tight">Settings & Brand Intelligence</h2>
          <p className="text-xs text-slate-500 mt-1">
            Manage your API credentials, define your AI persona and voice guidelines, and curate verified business FAQs.
          </p>
        </div>

        {/* Tab Switcher */}
        <div className="flex flex-wrap items-center gap-1 bg-slate-100 p-1 rounded-xl self-start sm:self-auto">
          <button
            type="button"
            onClick={() => setActiveTab('keys')}
            className={`flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg transition ${
              activeTab === 'keys'
                ? 'bg-white text-indigo-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Key className="w-3.5 h-3.5" />
            API Keys & Proxy
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('voice')}
            className={`flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg transition ${
              activeTab === 'voice'
                ? 'bg-white text-indigo-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Sparkles className="w-3.5 h-3.5" />
            Brand Voice & Persona
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('knowledge')}
            className={`flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg transition ${
              activeTab === 'knowledge'
                ? 'bg-white text-indigo-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <BookOpen className="w-3.5 h-3.5" />
            Business Knowledge Base
          </button>
        </div>
      </div>

      {/* TAB 1: API KEYS & PROXY CONFIGURATION */}
      {activeTab === 'keys' && (
        <form onSubmit={handleSaveKeys} className="space-y-6">
          {/* Section 0: Remote Backend Proxy URL */}
          <div className="bg-white border border-sky-200 rounded-2xl p-6 shadow-xs space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-sky-50 text-sky-600 flex items-center justify-center font-bold text-xs">
                  <Server className="w-4 h-4" />
                </div>
                <div>
                  <div className="flex items-center flex-wrap gap-2">
                    <h3 className="font-semibold text-slate-900 text-sm">Backend Server Connection</h3>
                    <HowToConnectButton onClick={() => setActiveGuideId('backend')} />
                  </div>
                  <p className="text-[11px] text-slate-400">
                    Connect Netlify frontend to your self-hosted backend or local instance.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleTestBackendConnection}
                className="text-xs font-semibold text-sky-700 bg-sky-50 hover:bg-sky-100 px-3 py-1.5 rounded-lg border border-sky-200 flex items-center gap-1.5 transition"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${backendStatus === 'checking' ? 'animate-spin' : ''}`} />
                Test Connection
              </button>
            </div>

            <div className="space-y-2">
              <label className="block text-xs font-semibold text-slate-700">
                Custom Backend Endpoint URL (e.g. Render / ngrok / Tunnel)
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="url"
                  value={customBackendUrl}
                  onChange={(e) => setCustomBackendUrl(e.target.value)}
                  placeholder="http://localhost:5000 or https://your-server.onrender.com"
                  className="flex-1 px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-sky-500 font-mono"
                />
                <button
                  type="button"
                  onClick={handleSaveBackendUrl}
                  className="px-4 py-2 bg-sky-600 hover:bg-sky-700 text-white font-semibold text-xs rounded-xl shadow-xs shrink-0"
                >
                  Save & Reload
                </button>
              </div>
              {backendStatusMsg && (
                <div className={`p-2.5 rounded-xl text-xs flex items-center gap-2 ${
                  backendStatus === 'connected' 
                    ? 'bg-emerald-50 text-emerald-800 border border-emerald-200' 
                    : backendStatus === 'checking'
                    ? 'bg-sky-50 text-sky-800 border border-sky-200'
                    : 'bg-rose-50 text-rose-800 border border-rose-200'
                }`}>
                  {backendStatus === 'connected' ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  ) : (
                    <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                  )}
                  <span>{backendStatusMsg}</span>
                </div>
              )}
            </div>
          </div>

          {/* Section 1: Google & YouTube */}
          <div className="bg-white border border-slate-200/90 rounded-2xl p-6 shadow-xs space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-rose-50 text-rose-600 flex items-center justify-center font-bold text-xs">
                  YT
                </div>
                <div>
                  <div className="flex items-center flex-wrap gap-2">
                    <h3 className="font-semibold text-slate-900 text-sm">Google Cloud & YouTube Data API</h3>
                    <HowToConnectButton onClick={() => setActiveGuideId('youtube')} />
                  </div>
                  <p className="text-[11px] text-slate-400">Enables connecting YouTube channels, polling comments, and replying. Uses YouTube-specific OAuth credentials (separate from Gmail API).</p>
                </div>
              </div>
              <a
                href="https://console.cloud.google.com/apis/credentials"
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 flex items-center gap-1"
              >
                Google Cloud Console <ExternalLink className="w-3 h-3" />
              </a>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">YouTube OAuth Client ID</label>
                <input
                  type="text"
                  value={settings.GOOGLE_CLIENT_ID || ''}
                  onChange={(e) => setSettings({ ...settings, GOOGLE_CLIENT_ID: e.target.value })}
                  placeholder="123456789-xxxx.apps.googleusercontent.com"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">YouTube OAuth Client Secret</label>
                <input
                  type="password"
                  value={settings.GOOGLE_CLIENT_SECRET || ''}
                  onChange={(e) => setSettings({ ...settings, GOOGLE_CLIENT_SECRET: e.target.value })}
                  placeholder="GOCSPX-xxxxxxxxxxxx"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 font-mono"
                />
              </div>
            </div>

            <div className="p-3 bg-slate-50 rounded-xl border border-slate-200/60 text-xs flex items-center justify-between gap-2">
              <div className="space-y-0.5">
                <span className="text-[11px] font-semibold text-slate-700 block">Authorized redirect URI for Google Console:</span>
                <code className="text-slate-600 font-mono text-[11px] select-all">{ytRedirectUri}</code>
              </div>
              <button
                type="button"
                onClick={() => copyToClipboard(ytRedirectUri, 'yt_uri')}
                className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg shrink-0 flex items-center gap-1"
              >
                <Copy className="w-3 h-3 text-slate-400" />
                {copiedKey === 'yt_uri' ? 'Copied!' : 'Copy URI'}
              </button>
            </div>
          </div>

          {/* Section 1B: Gmail / Google Workspace (Gmail API) */}
          <div
            data-testid="settings-gmail-card"
            className="bg-white border border-slate-200/90 rounded-2xl p-6 shadow-xs space-y-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-rose-50 text-rose-600 flex items-center justify-center font-bold text-xs">
                  <Mail className="w-4 h-4" />
                </div>
                <div>
                  <div className="flex items-center flex-wrap gap-2">
                    <h3 className="font-semibold text-slate-900 text-sm">Gmail / Google Workspace</h3>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border ${
                        gmailConfig?.status === 'configured'
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                          : gmailConfig?.status === 'partial'
                          ? 'bg-amber-50 text-amber-800 border-amber-200'
                          : 'bg-slate-100 text-slate-600 border-slate-200'
                      }`}
                    >
                      {gmailConfig?.status === 'configured'
                        ? 'Configured'
                        : gmailConfig?.status === 'partial'
                        ? 'Partial Setup'
                        : 'Not Configured'}
                    </span>
                    <HowToConnectButton label="Setup Guide & Video" onClick={() => setActiveGuideId('gmail_email')} />
                  </div>
                  <p className="text-[11px] text-slate-400">
                    Dedicated Gmail API OAuth 2.0 credentials for Email Automation &amp; Connected Accounts (separate from YouTube).
                  </p>
                </div>
              </div>
              <a
                href="https://console.cloud.google.com/apis/library/gmail.googleapis.com"
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 flex items-center gap-1"
              >
                Enable Gmail API <ExternalLink className="w-3 h-3" />
              </a>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label htmlFor="settings-gmail-client-id" className="block text-xs font-semibold text-slate-700 mb-1">
                  Google OAuth Client ID (Gmail API)
                </label>
                <input
                  id="settings-gmail-client-id"
                  type="text"
                  value={gmailClientId}
                  onChange={(e) => setGmailClientId(e.target.value)}
                  placeholder="123456789-xxxx.apps.googleusercontent.com"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 font-mono"
                />
              </div>
              <div>
                <label htmlFor="settings-gmail-client-secret" className="block text-xs font-semibold text-slate-700 mb-1">
                  Google OAuth Client Secret (Gmail API)
                </label>
                <input
                  id="settings-gmail-client-secret"
                  type="password"
                  value={gmailClientSecret}
                  onChange={(e) => setGmailClientSecret(e.target.value)}
                  placeholder={
                    gmailConfig?.hasClientSecret
                      ? 'Saved securely on server — leave blank to keep'
                      : 'GOCSPX-xxxxxxxxxxxx'
                  }
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 font-mono"
                />
              </div>
            </div>

            <div className="p-3 bg-slate-50 rounded-xl border border-slate-200/60 text-xs flex items-center justify-between gap-2">
              <div className="space-y-0.5 min-w-0">
                <span className="text-[11px] font-semibold text-slate-700 block">
                  Authorized redirect URI for Gmail API Console:
                </span>
                <code className="text-slate-600 font-mono text-[11px] select-all break-all">{gmailRedirectUri}</code>
              </div>
              <button
                type="button"
                onClick={() => copyToClipboard(gmailRedirectUri, 'gmail_uri')}
                className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg shrink-0 flex items-center gap-1"
              >
                <Copy className="w-3 h-3 text-slate-400" />
                {copiedKey === 'gmail_uri' ? 'Copied!' : 'Copy URI'}
              </button>
            </div>

            {gmailCfgResult && (
              <div
                className={`p-3 rounded-xl border text-xs flex items-center gap-2 ${
                  gmailCfgResult.ok
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : 'bg-rose-50 border-rose-200 text-rose-800'
                }`}
              >
                {gmailCfgResult.ok ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                ) : (
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                )}
                <span>{gmailCfgResult.msg}</span>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleSaveGmailConfig}
                  disabled={savingGmailCfg}
                  className="px-4 py-2 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl shadow-xs inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  {savingGmailCfg ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                  <span>{savingGmailCfg ? 'Saving...' : 'Save Configuration'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleTestGmailConfig}
                  disabled={testingGmailCfg || !gmailConfigured}
                  className="px-4 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-xl inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  {testingGmailCfg ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                  )}
                  <span>Test Gmail OAuth Configuration</span>
                </button>

                {gmailConfigured ? (
                  <a
                    href={api.getGmailConnectHref()}
                    className="px-4 py-2 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-xl shadow-xs inline-flex items-center gap-1.5"
                  >
                    <Mail className="w-3.5 h-3.5" />
                    <span>Connect Gmail / Authorize Account</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                ) : (
                  <button
                    type="button"
                    disabled
                    title="Save Gmail OAuth credentials before authorizing a Gmail account"
                    className="px-4 py-2 text-xs font-semibold text-slate-400 bg-slate-100 border border-slate-200 rounded-xl inline-flex items-center gap-1.5 cursor-not-allowed"
                  >
                    <Mail className="w-3.5 h-3.5" />
                    <span>Connect Gmail / Authorize Account</span>
                  </button>
                )}
              </div>

              {(gmailConfig?.clientId || gmailConfig?.hasClientSecret) && (
                <button
                  type="button"
                  onClick={handleClearGmailConfig}
                  disabled={clearingGmailCfg}
                  className="px-3 py-1.5 text-xs font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200 rounded-xl"
                >
                  {clearingGmailCfg ? 'Clearing...' : 'Clear Gmail Credentials'}
                </button>
              )}
            </div>
          </div>

          {/* Section 2: Meta & Instagram */}
          <div className="bg-white border border-slate-200/90 rounded-2xl p-6 shadow-xs space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-pink-50 text-pink-600 flex items-center justify-center font-bold text-xs">
                  IG
                </div>
                <div>
                  <div className="flex items-center flex-wrap gap-2">
                    <h3 className="font-semibold text-slate-900 text-sm">Meta App (Instagram Graph API)</h3>
                    <HowToConnectButton onClick={() => setActiveGuideId('instagram_meta')} />
                  </div>
                  <p className="text-[11px] text-slate-400">Enables connecting Instagram Professional/Creator accounts and photo publishing.</p>
                </div>
              </div>
              <a
                href="https://developers.facebook.com/apps"
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 flex items-center gap-1"
              >
                Meta App Dashboard <ExternalLink className="w-3 h-3" />
              </a>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Meta App ID</label>
                <input
                  type="text"
                  value={settings.META_APP_ID || ''}
                  onChange={(e) => setSettings({ ...settings, META_APP_ID: e.target.value })}
                  placeholder="e.g. 123456789012345"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Meta App Secret</label>
                <input
                  type="password"
                  value={settings.META_APP_SECRET || ''}
                  onChange={(e) => setSettings({ ...settings, META_APP_SECRET: e.target.value })}
                  placeholder="Paste App Secret"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 font-mono"
                />
              </div>
            </div>

            <div className="p-3 bg-slate-50 rounded-xl border border-slate-200/60 text-xs flex items-center justify-between gap-2">
              <div className="space-y-0.5">
                <span className="text-[11px] font-semibold text-slate-700 block">Valid OAuth Redirect URI for Meta App:</span>
                <code className="text-slate-600 font-mono text-[11px] select-all">{igRedirectUri}</code>
              </div>
              <button
                type="button"
                onClick={() => copyToClipboard(igRedirectUri, 'ig_uri')}
                className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg shrink-0 flex items-center gap-1"
              >
                <Copy className="w-3 h-3 text-slate-400" />
                {copiedKey === 'ig_uri' ? 'Copied!' : 'Copy URI'}
              </button>
            </div>
          </div>

          {/* Section 2.5: Uplika Instagram Connector */}
          <div className="bg-white border border-purple-200 rounded-2xl p-6 shadow-xs space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-purple-50 text-purple-600 flex items-center justify-center font-bold text-xs">
                  <Sparkles className="w-4 h-4" />
                </div>
                <div>
                  <div className="flex items-center flex-wrap gap-2">
                    <h3 className="font-semibold text-slate-900 text-sm">Instagram via Uplika / MCP</h3>
                    <span className="text-[10px] font-bold text-purple-700 bg-purple-50 px-2 py-0.5 rounded-full border border-purple-200">
                      Recommended
                    </span>
                    <HowToConnectButton onClick={() => setActiveGuideId('instagram_uplika')} />
                  </div>
                  <p className="text-[11px] text-slate-400">Direct Instagram connection without requiring Meta App review.</p>
                </div>
              </div>
              <a
                href="https://uplika.com"
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs font-semibold text-purple-600 hover:text-purple-800 flex items-center gap-1"
              >
                Uplika.com <ExternalLink className="w-3 h-3" />
              </a>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Uplika API Key / Token</label>
                <input
                  type="password"
                  value={settings.UPLIKA_API_KEY || ''}
                  onChange={(e) => setSettings({ ...settings, UPLIKA_API_KEY: e.target.value })}
                  placeholder="Paste your Uplika API key"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-purple-500/20 focus:border-purple-500 font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Uplika MCP URL</label>
                <input
                  type="text"
                  value={settings.UPLIKA_MCP_URL || 'https://api.uplika.com/mcp'}
                  onChange={(e) => setSettings({ ...settings, UPLIKA_MCP_URL: e.target.value })}
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white font-mono text-[11px]"
                />
              </div>
            </div>

            <UplikaConnectRow platform="instagram" apiKey={settings.UPLIKA_API_KEY || ''} onConnected={onAccountsChanged} />
          </div>

          {/* Section 2.55: Facebook Page (through the same Uplika key as Instagram) */}
          <div data-testid="settings-facebook-card" className="bg-white border border-blue-200 rounded-2xl p-6 shadow-xs space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center">
                  <ThumbsUp className="w-4 h-4" />
                </div>
                <div>
                  <div className="flex items-center flex-wrap gap-2">
                    <h3 className="font-semibold text-slate-900 text-sm">Facebook Page</h3>
                    <HowToConnectButton onClick={() => setActiveGuideId('facebook_uplika')} />
                  </div>
                  <p className="text-[11px] text-slate-400">Posting, scheduling and comments for your Page. Uses the same Uplika key as Instagram.</p>
                </div>
              </div>
              <a
                href="https://uplika.com/en/dashboard/connections"
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs font-semibold text-blue-600 hover:text-blue-800 flex items-center gap-1"
              >
                Uplika Connections <ExternalLink className="w-3 h-3" />
              </a>
            </div>

            <div>
              <label htmlFor="settings-facebook-uplika-key" className="block text-xs font-semibold text-slate-700 mb-1">Uplika API Key / Token</label>
              <input
                id="settings-facebook-uplika-key"
                type="password"
                autoComplete="off"
                value={settings.UPLIKA_API_KEY || ''}
                onChange={(e) => setSettings({ ...settings, UPLIKA_API_KEY: e.target.value })}
                placeholder="Paste your Uplika API key"
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 font-mono"
              />
            </div>

            <UplikaConnectRow platform="facebook" apiKey={settings.UPLIKA_API_KEY || ''} onConnected={onAccountsChanged} />
          </div>

          {/* Section 2.6: WhatsApp Business (Official Meta Cloud API) */}
          <div
            data-testid="settings-whatsapp-card"
            className="bg-white border border-slate-200/90 rounded-2xl p-6 shadow-xs space-y-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center font-bold text-xs">
                  <MessageCircle className="w-4 h-4" />
                </div>
                <div>
                  <div className="flex items-center flex-wrap gap-2">
                    <h3 className="font-semibold text-slate-900 text-sm">WhatsApp Business (Meta Cloud API)</h3>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase border ${
                        activeWaAccount?.status === 'active'
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                          : activeWaAccount?.status === 'configured'
                          ? 'bg-sky-50 text-sky-700 border-sky-200'
                          : activeWaAccount?.status === 'needs_reauth' || activeWaAccount?.status === 'error'
                          ? 'bg-rose-50 text-rose-700 border-rose-200'
                          : 'bg-slate-100 text-slate-600 border-slate-200'
                      }`}
                    >
                      {activeWaAccount?.status === 'active'
                        ? 'Active'
                        : activeWaAccount?.status === 'configured'
                        ? 'Configured'
                        : activeWaAccount?.status === 'needs_reauth'
                        ? 'Needs Reauth'
                        : activeWaAccount?.status === 'error'
                        ? 'Error'
                        : 'Not Configured'}
                    </span>
                    {activeWaAccount && (
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 text-slate-700 border border-slate-200">
                        Token: {activeWaAccount.token_status || 'unverified'} · Webhook: {activeWaAccount.webhook_status || 'unverified'}
                      </span>
                    )}
                    <HowToConnectButton label="Setup Guide" onClick={() => setActiveGuideId('whatsapp')} />
                  </div>
                  <p className="text-[11px] text-slate-400">
                    Centralized Official Meta Business Cloud API configuration for two-way WhatsApp messaging, AI support, CRM, and campaigns.
                    Using AiSensy, Interakt, WATI or Gupshup? Set it up under WhatsApp, in its Settings tab.
                  </p>
                </div>
              </div>
              <a
                href="https://developers.facebook.com/apps"
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs font-semibold text-emerald-700 hover:text-emerald-900 flex items-center gap-1"
              >
                Meta Developers <ExternalLink className="w-3 h-3" />
              </a>
            </div>

            {/* Multi-Number Account Switcher */}
            <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 border border-slate-200/70 rounded-xl px-3.5 py-2.5">
              <div className="flex items-center gap-2 flex-wrap">
                <label htmlFor="settings-wa-account-select" className="text-[11px] font-semibold text-slate-700">
                  Business Number ({waAccounts.length}):
                </label>
                <select
                  id="settings-wa-account-select"
                  value={selectedWaAccountId}
                  onChange={(e) => {
                    const val = e.target.value;
                    setSelectedWaAccountId(val);
                    setWaCfgResult(null);
                    const found = waAccounts.find((a) => a.id === val) || null;
                    syncWaFormFromAccount(found);
                  }}
                  className="px-2.5 py-1 text-xs bg-white border border-slate-200 rounded-lg font-medium text-slate-800"
                >
                  {waAccounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.account_name} {a.phone_number ? `(+${a.phone_number})` : a.phone_number_id ? `(${a.phone_number_id})` : ''} [{a.status}]
                    </option>
                  ))}
                  <option value="new">+ Add New WhatsApp Business Number</option>
                </select>
              </div>
              {activeWaAccount?.last_tested_at && (
                <span className="text-[11px] text-slate-500">
                  Last checked: {new Date(activeWaAccount.last_tested_at).toLocaleString()}
                </span>
              )}
            </div>

            {activeWaAccount?.last_error && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                <span>{activeWaAccount.last_error}</span>
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label htmlFor="settings-wa-account-name" className="block text-xs font-semibold text-slate-700 mb-1">
                  Business Name / Account Label
                </label>
                <input
                  id="settings-wa-account-name"
                  type="text"
                  value={waForm.account_name}
                  onChange={(e) => setWaForm({ ...waForm, account_name: e.target.value, business_name: e.target.value })}
                  placeholder="e.g. VirajeTech Admissions Desk"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500"
                />
              </div>
              <div>
                <label htmlFor="settings-wa-phone-number" className="block text-xs font-semibold text-slate-700 mb-1">
                  Connected Phone Number (with country code)
                </label>
                <input
                  id="settings-wa-phone-number"
                  type="text"
                  value={waForm.phone_number}
                  onChange={(e) => setWaForm({ ...waForm, phone_number: e.target.value })}
                  placeholder="e.g. +919876543210"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 font-mono"
                />
              </div>
              <div>
                <label htmlFor="settings-wa-meta-app-id" className="block text-xs font-semibold text-slate-700 mb-1">
                  Meta App ID
                </label>
                <input
                  id="settings-wa-meta-app-id"
                  type="text"
                  value={waForm.meta_app_id}
                  onChange={(e) => setWaForm({ ...waForm, meta_app_id: e.target.value })}
                  placeholder="e.g. 123456789012345"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 font-mono"
                />
              </div>
              <div>
                <label htmlFor="settings-wa-app-secret" className="block text-xs font-semibold text-slate-700 mb-1">
                  Meta App Secret (for Webhook HMAC verification)
                </label>
                <input
                  id="settings-wa-app-secret"
                  type="password"
                  value={waForm.app_secret}
                  onChange={(e) => setWaForm({ ...waForm, app_secret: e.target.value })}
                  placeholder={
                    activeWaAccount?.hasAppSecret
                      ? 'Saved securely on server — leave blank to keep'
                      : 'Paste Meta App Secret'
                  }
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 font-mono"
                />
              </div>
              <div>
                <label htmlFor="settings-wa-waba-id" className="block text-xs font-semibold text-slate-700 mb-1">
                  WhatsApp Business Account ID (WABA ID)
                </label>
                <input
                  id="settings-wa-waba-id"
                  type="text"
                  value={waForm.waba_id}
                  onChange={(e) => setWaForm({ ...waForm, waba_id: e.target.value })}
                  placeholder="e.g. 102938475610293"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 font-mono"
                />
              </div>
              <div>
                <label htmlFor="settings-wa-phone-id" className="block text-xs font-semibold text-slate-700 mb-1">
                  Phone Number ID *
                </label>
                <input
                  id="settings-wa-phone-id"
                  type="text"
                  value={waForm.phone_number_id}
                  onChange={(e) => setWaForm({ ...waForm, phone_number_id: e.target.value })}
                  placeholder="e.g. 109876543210987"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 font-mono"
                />
              </div>
              <div>
                <label htmlFor="settings-wa-access-token" className="block text-xs font-semibold text-slate-700 mb-1">
                  Permanent Access Token (System User) *
                </label>
                <input
                  id="settings-wa-access-token"
                  type="password"
                  value={waForm.access_token}
                  onChange={(e) => setWaForm({ ...waForm, access_token: e.target.value })}
                  placeholder={
                    activeWaAccount?.hasAccessToken
                      ? 'Saved securely on server — leave blank to keep'
                      : 'EAA...'
                  }
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 font-mono"
                />
              </div>
              <div>
                <label htmlFor="settings-wa-verify-token" className="block text-xs font-semibold text-slate-700 mb-1">
                  Webhook Verification Token
                </label>
                <input
                  id="settings-wa-verify-token"
                  type="text"
                  value={waForm.verify_token}
                  onChange={(e) => setWaForm({ ...waForm, verify_token: e.target.value })}
                  placeholder="social_manager_wa_token"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 font-mono"
                />
              </div>
            </div>

            <div className="p-3 bg-slate-50 rounded-xl border border-slate-200/60 text-xs flex items-center justify-between gap-2">
              <div className="space-y-0.5 min-w-0">
                <span className="text-[11px] font-semibold text-slate-700 block">
                  Meta Cloud API Webhook Callback URL:
                </span>
                <code className="text-slate-600 font-mono text-[11px] select-all break-all">{whatsappWebhookUrl}</code>
              </div>
              <button
                type="button"
                onClick={() => copyToClipboard(whatsappWebhookUrl, 'wa_webhook')}
                className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg shrink-0 flex items-center gap-1"
              >
                <Copy className="w-3 h-3 text-slate-400" />
                {copiedKey === 'wa_webhook' ? 'Copied!' : 'Copy URL'}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="font-semibold text-slate-600">Required Permissions:</span>
              {(activeWaAccount?.permissions?.length ? activeWaAccount.permissions : ['whatsapp_business_messaging', 'whatsapp_business_management', 'business_management']).map((perm) => (
                <code key={perm} className="px-2 py-0.5 bg-emerald-50/70 border border-emerald-200/70 text-emerald-800 rounded-md font-mono text-[10px]">
                  {perm}
                </code>
              ))}
            </div>

            {waCfgResult && (
              <div
                className={`p-3 rounded-xl border text-xs flex items-center gap-2 ${
                  waCfgResult.ok
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : 'bg-rose-50 border-rose-200 text-rose-800'
                }`}
              >
                {waCfgResult.ok ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                ) : (
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                )}
                <span>{waCfgResult.msg}</span>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleSaveWhatsAppConfig}
                  disabled={savingWaCfg}
                  className="px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl shadow-xs inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  {savingWaCfg ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                  <span>{savingWaCfg ? 'Saving...' : 'Save Configuration'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleTestWhatsAppConfig}
                  disabled={testingWaCfg || !activeWaAccount}
                  className="px-4 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-xl inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  {testingWaCfg ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />}
                  <span>Test Credentials</span>
                </button>

                <button
                  type="button"
                  onClick={handleVerifyWhatsAppWebhook}
                  disabled={verifyingWaWebhook || !activeWaAccount}
                  className="px-4 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-xl inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  {verifyingWaWebhook ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5 text-indigo-600" />}
                  <span>Verify Webhook</span>
                </button>

                {activeWaAccount && (
                  <button
                    type="button"
                    onClick={handleReconnectWhatsAppConfig}
                    disabled={reconnectingWaCfg}
                    className="px-4 py-2 text-xs font-semibold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 rounded-xl inline-flex items-center gap-1.5 disabled:opacity-50"
                  >
                    {reconnectingWaCfg ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                    <span>Reconnect</span>
                  </button>
                )}
              </div>

              {activeWaAccount && (
                <button
                  type="button"
                  onClick={handleDisconnectWhatsAppConfig}
                  disabled={disconnectingWaCfg}
                  className="px-3 py-1.5 text-xs font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200 rounded-xl"
                >
                  {disconnectingWaCfg ? 'Disconnecting...' : 'Disconnect'}
                </button>
              )}
            </div>
          </div>

          {/* Section 3: AI Rephrasing Keys (Gemini & OpenAI) */}
          <div className="bg-white border border-slate-200/90 rounded-2xl p-6 shadow-xs space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-purple-50 text-purple-600 flex items-center justify-center font-bold text-xs">
                  <Sparkles className="w-4 h-4 text-purple-600" />
                </div>
                <div>
                  <h3 className="font-semibold text-slate-900 text-sm">AI Rephrasing Engine (Free BYOK)</h3>
                  <p className="text-[11px] text-slate-400">Makes auto-replies sound natural and authentic instead of robotic.</p>
                </div>
              </div>
              <a
                href="https://aistudio.google.com/app/apikey"
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs font-semibold text-purple-600 hover:text-purple-800 flex items-center gap-1"
              >
                Get Free Gemini Key <ExternalLink className="w-3 h-3" />
              </a>
            </div>

            <div className="space-y-3">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <div className="flex items-center gap-2">
                    <label className="block text-xs font-semibold text-slate-700">Google Gemini API Key (Recommended - Free Tier)</label>
                    <HowToConnectButton onClick={() => setActiveGuideId('gemini')} />
                  </div>
                  <span className="text-[10px] text-emerald-600 font-semibold bg-emerald-50 px-2 py-0.5 rounded-full">Generous Free Tier</span>
                </div>
                <input
                  type="password"
                  value={settings.GEMINI_API_KEY || ''}
                  onChange={(e) => setSettings({ ...settings, GEMINI_API_KEY: e.target.value })}
                  placeholder="AIzaSy..."
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 font-mono"
                />
              </div>

              <div className="pt-2 border-t border-slate-100">
                <div className="flex items-center gap-2 mb-1">
                  <label className="block text-xs font-semibold text-slate-700">
                    Or OpenAI / Groq Compatible API Key (Optional)
                  </label>
                  <HowToConnectButton onClick={() => setActiveGuideId('openai')} />
                </div>
                <input
                  type="password"
                  value={settings.OPENAI_API_KEY || ''}
                  onChange={(e) => setSettings({ ...settings, OPENAI_API_KEY: e.target.value })}
                  placeholder="sk-..."
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 font-mono"
                />
              </div>

              <div className="pt-2 border-t border-slate-100 space-y-2" data-testid="claude-settings">
                <div className="flex items-center justify-between">
                  <label htmlFor="anthropic-api-key" className="block text-xs font-semibold text-slate-700">
                    Anthropic Claude API Key (Optional)
                  </label>
                  <a
                    href="https://console.anthropic.com/settings/keys"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-[11px] font-semibold text-purple-600 hover:text-purple-800 flex items-center gap-1"
                  >
                    Get Claude Key <ExternalLink className="w-3 h-3" />
                  </a>
                </div>
                <input
                  id="anthropic-api-key"
                  type="password"
                  autoComplete="off"
                  value={settings.ANTHROPIC_API_KEY || ''}
                  onChange={(e) => setSettings({ ...settings, ANTHROPIC_API_KEY: e.target.value })}
                  placeholder="sk-ant-..."
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 font-mono"
                />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label htmlFor="anthropic-model" className="block text-[11px] font-semibold text-slate-600 mb-1">Claude model</label>
                    <select
                      id="anthropic-model"
                      value={settings.ANTHROPIC_MODEL || 'claude-haiku-5-5'}
                      onChange={(e) => setSettings({ ...settings, ANTHROPIC_MODEL: e.target.value })}
                      className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-xl"
                    >
                      <option value="claude-haiku-5-5">Claude Haiku 5.5 (fast, lowest cost)</option>
                      <option value="claude-sonnet-5-5">Claude Sonnet 5.5 (balanced)</option>
                      <option value="claude-opus-5-5">Claude Opus 5.5 (most capable)</option>
                      {settings.ANTHROPIC_MODEL && !['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'].includes(settings.ANTHROPIC_MODEL) && (
                        <option value={settings.ANTHROPIC_MODEL}>{settings.ANTHROPIC_MODEL} (current)</option>
                      )}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="ai-provider" className="block text-[11px] font-semibold text-slate-600 mb-1">Default AI provider</label>
                    <select
                      id="ai-provider"
                      value={settings.AI_PROVIDER || 'auto'}
                      onChange={(e) => setSettings({ ...settings, AI_PROVIDER: e.target.value })}
                      className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-xl"
                    >
                      <option value="auto">Auto (first configured key)</option>
                      <option value="anthropic">Anthropic Claude</option>
                      <option value="gemini">Google Gemini</option>
                      <option value="openai">OpenAI / Groq compatible</option>
                    </select>
                  </div>
                </div>
                <p className="text-[11px] text-slate-400">
                  Used by the Comment Agent to understand comments and write replies grounded in your Knowledge Base.
                  If the default provider fails, the agent falls back to the other configured keys.
                </p>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={testingClaude}
                    onClick={async () => {
                      setTestingClaude(true);
                      setClaudeTestResult(null);
                      try {
                        const r = await api.testIntegration('anthropic');
                        setClaudeTestResult({ ok: Boolean(r.success), msg: r.message || r.error || '' });
                      } catch (err: any) {
                        setClaudeTestResult({ ok: false, msg: err?.message || 'Test failed' });
                      } finally {
                        setTestingClaude(false);
                      }
                    }}
                    className="px-3 py-1.5 text-xs font-semibold text-purple-700 bg-purple-50 hover:bg-purple-100 border border-purple-200 rounded-xl disabled:opacity-50"
                  >
                    {testingClaude ? 'Testing...' : 'Test saved Claude key'}
                  </button>
                  {claudeTestResult && (
                    <span className={`text-[11px] font-semibold ${claudeTestResult.ok ? 'text-emerald-700' : 'text-rose-700'}`}>
                      {claudeTestResult.msg}
                    </span>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Section 4: Messaging & Voice AI Integration Guides Quick Access */}
          <div className="bg-white border border-slate-200/90 rounded-2xl p-5 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="font-semibold text-slate-900 text-sm">Messaging & AI Voice Provider Guides</h3>
              <p className="text-[11px] text-slate-400">
                Step-by-step setup & live connection tests for messaging channels and voice calling providers.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <HowToConnectButton label="Telegram Bot" onClick={() => setActiveGuideId('telegram')} />
              <HowToConnectButton label="WhatsApp API" onClick={() => setActiveGuideId('whatsapp')} />
              <HowToConnectButton label="Gmail API" onClick={() => setActiveGuideId('gmail_email')} />
              <HowToConnectButton label="Vapi" onClick={() => setActiveGuideId('vapi')} />
              <HowToConnectButton label="Retell AI" onClick={() => setActiveGuideId('retell')} />
              <HowToConnectButton label="OmniDimension" onClick={() => setActiveGuideId('omnidimension')} />
            </div>
          </div>

          {/* Submit Actions */}
          <div className="flex items-center justify-between pt-2">
            <div className="flex items-center gap-1.5 text-xs text-slate-500">
              <ShieldCheck className="w-4 h-4 text-emerald-600" />
              <span>Encrypted & stored locally in SQLite</span>
            </div>

            <div className="flex items-center gap-3">
              {savedSuccess && (
                <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 animate-in fade-in">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600" /> Settings Saved!
                </span>
              )}
              <button
                type="submit"
                disabled={saving}
                className="px-6 py-2.5 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl transition-all shadow-xs shadow-indigo-200 disabled:opacity-50"
              >
                {saving ? 'Saving...' : 'Save Configuration'}
              </button>
            </div>
          </div>
        </form>
      )}

      {/* TAB 2: BRAND VOICE & PERSONA */}
      {activeTab === 'voice' && (
        <form onSubmit={handleSaveVoice} className="space-y-6">
          <div className="bg-white border border-slate-200 rounded-2xl p-6 shadow-xs space-y-4">
            <div className="flex items-center gap-2.5 pb-3 border-b border-slate-100">
              <div className="w-8 h-8 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center font-bold text-xs">
                <Sparkles className="w-4 h-4" />
              </div>
              <div>
                <h3 className="font-semibold text-slate-900 text-sm">Brand Voice, Tone & Persona Guidelines</h3>
                <p className="text-[11px] text-slate-500">
                  Defines the communication style used across AI auto-replies, Copilot responses, and Voice Agent scripts.
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Brand Name / Creator Identity</label>
                <input
                  type="text"
                  value={brandVoice.brandName}
                  onChange={(e) => setBrandVoice({ ...brandVoice, brandName: e.target.value })}
                  placeholder="e.g. Sneharmony"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Tone & Communication Style</label>
                <input
                  type="text"
                  value={brandVoice.brandTone}
                  onChange={(e) => setBrandVoice({ ...brandVoice, brandTone: e.target.value })}
                  placeholder="warm, encouraging, cheerful, patient, and artistic"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">Brand Description & Mission</label>
              <textarea
                value={brandVoice.brandDescription}
                onChange={(e) => setBrandVoice({ ...brandVoice, brandDescription: e.target.value })}
                rows={3}
                placeholder="Describe your academy, music brand, products, or creative mission..."
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500 leading-relaxed"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Restricted Topics & Prohibited Claims (Safety Guardrails)
              </label>
              <textarea
                value={brandVoice.restrictedTopics}
                onChange={(e) => setBrandVoice({ ...brandVoice, restrictedTopics: e.target.value })}
                rows={2}
                placeholder="Comma separated topics the AI must never mention (e.g. politics, medical claims, unauthorized discounts)"
                className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500 font-mono text-[11px]"
              />
            </div>

            {/* Human Escalation Contacts */}
            <div className="pt-4 border-t border-slate-100 space-y-3">
              <h4 className="text-xs font-bold text-slate-800">Human Escalation & Support Hand-off Contacts</h4>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">Contact Name</label>
                  <input
                    type="text"
                    value={brandVoice.humanEscalationName}
                    onChange={(e) => setBrandVoice({ ...brandVoice, humanEscalationName: e.target.value })}
                    placeholder="Sneha (Support Manager)"
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">Escalation WhatsApp/Phone</label>
                  <input
                    type="text"
                    value={brandVoice.humanEscalationPhone}
                    onChange={(e) => setBrandVoice({ ...brandVoice, humanEscalationPhone: e.target.value })}
                    placeholder="+91 98765 43210"
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">Escalation Email</label>
                  <input
                    type="email"
                    value={brandVoice.humanEscalationEmail}
                    onChange={(e) => setBrandVoice({ ...brandVoice, humanEscalationEmail: e.target.value })}
                    placeholder="support@sneharmony.com"
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white font-mono"
                  />
                </div>
              </div>
            </div>

            {/* Action Bar */}
            <div className="flex items-center justify-between pt-3 border-t border-slate-100">
              <span className="text-xs text-slate-500">
                Grounds AI prompt templates and eliminates robotic voice hallucination.
              </span>
              <div className="flex items-center gap-2">
                {voiceSavedSuccess && (
                  <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 animate-in fade-in">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600" /> Brand Voice Saved!
                  </span>
                )}
                <button
                  type="submit"
                  disabled={savingVoice}
                  className="px-6 py-2.5 text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl transition shadow-xs disabled:opacity-50"
                >
                  {savingVoice ? 'Saving Voice...' : 'Save Brand Persona'}
                </button>
              </div>
            </div>
          </div>
        </form>
      )}

      {/* TAB 3: BUSINESS KNOWLEDGE BASE */}
      {activeTab === 'knowledge' && (
        <div className="space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white p-4 rounded-2xl border border-slate-200 shadow-xs">
            {/* Category Filter Pills */}
            <div className="flex items-center gap-1 overflow-x-auto pb-1 sm:pb-0">
              {['all', 'faq', 'curriculum', 'policy', 'voice'].map((cat) => (
                <button
                  key={cat}
                  onClick={() => setKnowledgeCategory(cat)}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-lg capitalize whitespace-nowrap transition ${
                    knowledgeCategory === cat
                      ? 'bg-indigo-600 text-white shadow-xs'
                      : 'text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  {cat === 'all' ? 'All Knowledge' : cat}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => setAddKnowledgeModalOpen(true)}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl shadow-xs transition shrink-0"
            >
              <Plus className="w-4 h-4" />
              Add Knowledge Entry
            </button>
          </div>

          {/* Knowledge Cards Grid */}
          {filteredKnowledge.length === 0 ? (
            <div className="bg-white rounded-2xl border border-slate-200 p-12 text-center space-y-3">
              <BookOpen className="w-8 h-8 text-slate-300 mx-auto" />
              <h3 className="text-sm font-bold text-slate-700">No knowledge entries found</h3>
              <p className="text-xs text-slate-400 max-w-sm mx-auto">
                Add business FAQs, pricing tables, refund policies, and course curriculums so the AI never invents facts.
              </p>
              <button
                type="button"
                onClick={() => setAddKnowledgeModalOpen(true)}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 rounded-xl border border-indigo-200 transition"
              >
                <Plus className="w-3.5 h-3.5" />
                Add First Entry
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {filteredKnowledge.map((item) => (
                <div 
                  key={item.id} 
                  className="bg-white border border-slate-200/90 rounded-2xl p-5 shadow-xs hover:border-indigo-200 transition space-y-3 flex flex-col justify-between"
                >
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-slate-100 text-slate-700 border border-slate-200">
                        {item.category}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleDeleteKnowledgeItem(item.id, item.title)}
                        className="text-slate-400 hover:text-rose-600 p-1 transition"
                        title="Delete entry"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    <h4 className="text-sm font-bold text-slate-900">{item.title}</h4>
                    <p className="text-xs text-slate-600 leading-relaxed line-clamp-4 whitespace-pre-wrap">
                      {item.content}
                    </p>
                  </div>

                  {item.tags && (
                    <div className="flex items-center gap-1 text-[11px] text-slate-400 pt-2 border-t border-slate-100">
                      <Tag className="w-3 h-3 text-slate-400 shrink-0" />
                      <span className="truncate">{item.tags}</span>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* MODAL: ADD KNOWLEDGE BASE ENTRY */}
      {addKnowledgeModalOpen && (
        <div 
          onClick={(e) => { if (e.target === e.currentTarget) setAddKnowledgeModalOpen(false); }}
          className="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-xl border border-slate-200 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <BookOpen className="w-4 h-4 text-indigo-600" />
                Add Business Knowledge Entry
              </h3>
              <button
                onClick={() => setAddKnowledgeModalOpen(false)}
                className="text-slate-400 hover:text-slate-600 font-bold"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleAddKnowledgeItem} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Title / Topic *</label>
                <input
                  type="text"
                  required
                  value={newKnowledgeForm.title}
                  onChange={(e) => setNewKnowledgeForm({ ...newKnowledgeForm, title: e.target.value })}
                  placeholder="e.g. Acoustic Guitar Beginners Fee Structure"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500 font-medium"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Knowledge Category</label>
                <select
                  value={newKnowledgeForm.category}
                  onChange={(e) => setNewKnowledgeForm({ ...newKnowledgeForm, category: e.target.value })}
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white font-medium"
                >
                  <option value="faq">FAQ (Common Inquiries)</option>
                  <option value="curriculum">Curriculum / Syllabus</option>
                  <option value="policy">Policy (Refunds, Rescheduling, Equipment)</option>
                  <option value="voice">Brand Voice & Persona Example</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Verified Factual Content *</label>
                <textarea
                  required
                  rows={4}
                  value={newKnowledgeForm.content}
                  onChange={(e) => setNewKnowledgeForm({ ...newKnowledgeForm, content: e.target.value })}
                  placeholder="Enter exact pricing, dates, lesson topics, or answers. The AI will ground its replies on this exact text."
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500 leading-relaxed"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Search Keywords / Tags</label>
                <input
                  type="text"
                  value={newKnowledgeForm.tags}
                  onChange={(e) => setNewKnowledgeForm({ ...newKnowledgeForm, tags: e.target.value })}
                  placeholder="e.g. fees, guitar, monthly, beginners"
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white font-mono text-[11px]"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setAddKnowledgeModalOpen(false)}
                  className="px-4 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-100 rounded-lg"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingKnowledge}
                  className="px-5 py-2 text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg shadow-xs disabled:opacity-50"
                >
                  {savingKnowledge ? 'Saving...' : 'Save Knowledge Entry'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Integration Setup Guide Drawer */}
      <SetupGuideDrawer
        guideId={activeGuideId}
        onClose={() => setActiveGuideId(null)}
      />
    </div>
  );
};

export default SettingsView;
