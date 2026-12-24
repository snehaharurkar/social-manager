import React, { useEffect, useState } from 'react';
import {
  Activity,
  BarChart3,
  Bot,
  Check,
  CheckCircle2,
  Copy,
  FileCode2,
  Loader2,
  MessageSquare,
  Plus,
  Radio,
  RefreshCw,
  Save,
  ShieldCheck,
  Smartphone,
  Trash2,
  Users,
  Zap
} from 'lucide-react';
import { api, getApiBase } from '../../api';
import type { WhatsAppAccount } from '../../types';
import { WhatsAppPartnerPanel } from './WhatsAppPartnerPanel';

interface OverviewProps {
  accounts: WhatsAppAccount[];
  selectedAccountId: string;
  onNavigateTab: (tab: any) => void;
}

// ============================================================================
// 1. OVERVIEW TAB
// ============================================================================
export const WhatsAppOverviewTab: React.FC<OverviewProps> = ({
  accounts,
  selectedAccountId,
  onNavigateTab
}) => {
  const [analytics, setAnalytics] = useState<any>(null);

  useEffect(() => {
    api.getWhatsAppAnalytics(selectedAccountId, 30).then(setAnalytics).catch(() => {});
  }, [selectedAccountId]);

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <p className="text-[11px] font-semibold text-slate-500">Connected Numbers</p>
          <p className="text-2xl font-bold text-slate-900 mt-1">{accounts.length}</p>
          <p className="text-[11px] text-emerald-700 mt-1">{accounts.filter((a) => a.status === 'active').length} active</p>
        </div>
        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <p className="text-[11px] font-semibold text-slate-500">Messages (30d)</p>
          <p className="text-2xl font-bold text-slate-900 mt-1">{(analytics?.messages?.sent || 0) + (analytics?.messages?.received || 0)}</p>
          <p className="text-[11px] text-slate-500 mt-1">{analytics?.messages?.sent || 0} sent · {analytics?.messages?.received || 0} received</p>
        </div>
        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <p className="text-[11px] font-semibold text-slate-500">AI Handled Conversations</p>
          <p className="text-2xl font-bold text-indigo-700 mt-1">{analytics?.conversations?.aiHandled || 0}</p>
          <p className="text-[11px] text-slate-500 mt-1">{analytics?.messages?.aiReplies || 0} AI replies generated</p>
        </div>
        <div className="bg-white border border-slate-200 rounded-2xl p-4">
          <p className="text-[11px] font-semibold text-slate-500">Automation Runs (30d)</p>
          <p className="text-2xl font-bold text-emerald-700 mt-1">{analytics?.automations?.executions || 0}</p>
          <p className="text-[11px] text-rose-600 mt-1">{analytics?.automations?.failures || 0} failures</p>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="md:col-span-2 bg-white border border-slate-200 rounded-2xl p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-slate-900">Connected WhatsApp Business Accounts</h3>
            <button type="button" onClick={() => onNavigateTab('settings')} className="text-xs font-bold text-emerald-700 hover:underline">Manage Accounts</button>
          </div>
          {accounts.length === 0 ? (
            <div className="p-6 text-center bg-slate-50 rounded-xl text-xs text-slate-500 space-y-2">
              <p>No WhatsApp Business accounts connected yet.</p>
              <button type="button" onClick={() => onNavigateTab('settings')} className="px-4 py-2 bg-emerald-600 text-white rounded-xl font-bold">Connect WhatsApp Account</button>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {accounts.map((a) => (
                <div key={a.id} className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/70 space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-xs text-slate-900">{a.account_name}</span>
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${a.status === 'active' ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-800'}`}>
                      {a.status}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-600 font-mono">{a.phone_number ? `+${a.phone_number}` : a.phone_number_id || 'Pending Phone ID'}</p>
                  <p className="text-[10px] text-slate-400">Mode: {a.bsp ? `${a.bsp.label} (partner service)` : 'Official Meta Cloud API'}</p>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-2.5">
          <h3 className="text-sm font-bold text-slate-900">Quick Launch</h3>
          {[
            { tab: 'inbox', label: 'Open Unified 3-Column Inbox', icon: MessageSquare },
            { tab: 'ai', label: 'Configure AI Bot & Welcome Menu', icon: Bot },
            { tab: 'automations', label: 'Visual Drag-and-Drop Builder', icon: Zap },
            { tab: 'campaigns', label: 'Launch Broadcast Campaign', icon: Radio },
            { tab: 'contacts', label: 'Import Contacts (CSV / Excel)', icon: Users }
          ].map((btn) => {
            const Icon = btn.icon;
            return (
              <button key={btn.tab} type="button" onClick={() => onNavigateTab(btn.tab)} className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 hover:bg-emerald-50 hover:border-emerald-200 text-left text-xs font-semibold text-slate-800 flex items-center gap-2.5">
                <Icon className="w-4 h-4 text-emerald-600" /> {btn.label}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};

// ============================================================================
// 2. ANALYTICS TAB (STRICTLY REAL METRICS FROM DATABASE)
// ============================================================================
export const WhatsAppAnalyticsTab: React.FC<{ selectedAccountId: string }> = ({ selectedAccountId }) => {
  const [days, setDays] = useState(30);
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true);
    api.getWhatsAppAnalytics(selectedAccountId, days)
      .then(setData)
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [selectedAccountId, days]);

  return (
    <div className="space-y-5">
      <div className="bg-white border border-slate-200 rounded-2xl p-4 flex items-center justify-between">
        <div>
          <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2"><BarChart3 className="w-4 h-4 text-emerald-600" /> WhatsApp Performance Analytics</h3>
          <p className="text-xs text-slate-500">Live aggregated metrics computed directly from database message, webhook status, campaign, and workflow logs.</p>
        </div>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} className="px-3 py-1.5 text-xs border border-slate-200 rounded-xl font-semibold">
          <option value={7}>Last 7 Days</option>
          <option value={30}>Last 30 Days</option>
          <option value={90}>Last 90 Days</option>
        </select>
      </div>

      {loading ? (
        <div className="p-12 text-center text-xs text-slate-400">Loading analytics...</div>
      ) : data && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <div className="bg-white border border-slate-200 rounded-2xl p-4"><p className="text-[11px] text-slate-500">Messages Sent</p><p className="text-xl font-bold mt-1">{data.messages.sent}</p></div>
            <div className="bg-white border border-slate-200 rounded-2xl p-4"><p className="text-[11px] text-slate-500">Messages Received</p><p className="text-xl font-bold mt-1">{data.messages.received}</p></div>
            <div className="bg-white border border-slate-200 rounded-2xl p-4"><p className="text-[11px] text-slate-500">Delivered</p><p className="text-xl font-bold text-emerald-700 mt-1">{data.messages.delivered}</p></div>
            <div className="bg-white border border-slate-200 rounded-2xl p-4"><p className="text-[11px] text-slate-500">Read</p><p className="text-xl font-bold text-sky-700 mt-1">{data.messages.read}</p></div>
            <div className="bg-white border border-slate-200 rounded-2xl p-4"><p className="text-[11px] text-slate-500">Failed</p><p className="text-xl font-bold text-rose-600 mt-1">{data.messages.failed}</p></div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-2 text-xs">
              <h4 className="font-bold text-slate-900">Conversations &amp; Leads</h4>
              <div className="flex justify-between"><span>Total Contacts</span><strong>{data.conversations.total}</strong></div>
              <div className="flex justify-between"><span>Active Conversations</span><strong>{data.conversations.active}</strong></div>
              <div className="flex justify-between"><span>AI-Handled</span><strong>{data.conversations.aiHandled}</strong></div>
              <div className="flex justify-between"><span>Human-Handled</span><strong>{data.conversations.humanHandled}</strong></div>
              <div className="flex justify-between"><span>Converted Leads</span><strong>{data.conversations.convertedLeads}</strong></div>
              <div className="flex justify-between"><span>Response Rate</span><strong>{data.conversations.responseRate}%</strong></div>
            </div>

            <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-2 text-xs">
              <h4 className="font-bold text-slate-900">Campaigns &amp; Automations</h4>
              <div className="flex justify-between"><span>Total Campaigns</span><strong>{data.campaigns.total}</strong></div>
              <div className="flex justify-between"><span>Campaign Delivered</span><strong>{data.campaigns.delivered}</strong></div>
              <div className="flex justify-between"><span>Campaign Read</span><strong>{data.campaigns.read}</strong></div>
              <div className="flex justify-between"><span>Campaign Replies</span><strong>{data.campaigns.replies}</strong></div>
              <div className="flex justify-between"><span>Workflow Runs</span><strong>{data.automations.executions}</strong></div>
              <div className="flex justify-between text-rose-600"><span>Workflow Failures</span><strong>{data.automations.failures}</strong></div>
            </div>

            <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-2 text-xs">
              <h4 className="font-bold text-slate-900">Daily Activity ({days}d)</h4>
              <div className="space-y-1.5 max-h-40 overflow-y-auto">
                {data.dailySeries.length === 0 ? (
                  <p className="text-slate-400">No message activity recorded in this period.</p>
                ) : (
                  data.dailySeries.map((pt: any) => (
                    <div key={pt.day} className="flex justify-between text-[11px] border-b border-slate-100 pb-1">
                      <span className="font-mono">{pt.day}</span>
                      <span>Out: <strong>{pt.outbound}</strong> · In: <strong>{pt.inbound}</strong> · AI: <strong>{pt.ai}</strong></span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
};

// ============================================================================
// 3. SETTINGS, MULTI-ACCOUNT MANAGEMENT & TEMPLATE MANAGER
// ============================================================================
export const WhatsAppSettingsTab: React.FC<{
  accounts: WhatsAppAccount[];
  selectedAccountId: string;
  onReloadAccounts: () => Promise<void>;
  onNotify: (type: 'ok' | 'err', text: string) => void;
}> = ({ accounts, selectedAccountId, onReloadAccounts, onNotify }) => {
  const [subTab, setSubTab] = useState<'accounts' | 'templates' | 'policies' | 'ecommerce'>('accounts');
  const [templates, setTemplates] = useState<any[]>([]);
  const [copiedWebhook, setCopiedWebhook] = useState(false);

  const activeAcct = accounts.find((a) => a.id === selectedAccountId) || accounts[0] || null;
  const [msgPolicy, setMsgPolicy] = useState<Record<string, any>>(activeAcct?.messagingSettings || {});
  const [ecomCfg, setEcomCfg] = useState<Record<string, any>>(activeAcct?.ecommerceConfig || {});

  const [tplForm, setTplForm] = useState({
    account_id: activeAcct?.id || '',
    name: '',
    category: 'UTILITY',
    language: 'en_US',
    header_type: 'NONE',
    header_text: '',
    body_text: 'Hi {{1}}, your order {{2}} update is ready!',
    footer_text: ''
  });

  useEffect(() => {
    if (activeAcct) {
      setMsgPolicy(activeAcct.messagingSettings || {});
      setEcomCfg(activeAcct.ecommerceConfig || {});
      setTplForm((p) => ({ ...p, account_id: activeAcct.id }));
    }
  }, [activeAcct?.id]);

  const loadTemplates = async () => {
    try {
      const rows = await api.getWhatsAppTemplates(selectedAccountId);
      setTemplates(rows);
    } catch {}
  };

  useEffect(() => {
    loadTemplates();
  }, [selectedAccountId]);

  const apiBase = getApiBase();
  const origin = apiBase.startsWith('http') ? apiBase.replace(/\/api\/?$/, '') : window.location.origin;
  const webhookUrl = `${origin}/api/whatsapp/webhook`;

  const openCentralWhatsAppSettings = () => {
    window.dispatchEvent(new CustomEvent('sm:navigate-tab', { detail: { tab: 'settings' } }));
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap gap-2 bg-white border border-slate-200 rounded-2xl p-3">
        {[
          { id: 'accounts', label: `WhatsApp Accounts (${accounts.length})`, icon: Smartphone },
          { id: 'templates', label: `Template Manager (${templates.length})`, icon: FileCode2 },
          { id: 'policies', label: 'Messaging, Opt-In & Compliance', icon: ShieldCheck },
          { id: 'ecommerce', label: 'E-Commerce Notifications', icon: Activity }
        ].map((t) => {
          const Icon = t.icon;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id as any)}
              className={`px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 ${
                subTab === t.id ? 'bg-emerald-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              <Icon className="w-3.5 h-3.5" /> {t.label}
            </button>
          );
        })}
      </div>

      {/* SUBTAB 1: MULTI-ACCOUNT CONNECTIONS & WEBHOOK */}
      {subTab === 'accounts' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-7 space-y-4">
            {/* Webhook Info Card */}
            <div className="bg-slate-900 text-white rounded-2xl p-4 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-emerald-400">Meta Cloud API Callback Webhook URL</span>
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard.writeText(webhookUrl);
                    setCopiedWebhook(true);
                    setTimeout(() => setCopiedWebhook(false), 2000);
                  }}
                  className="px-2.5 py-1 bg-white/10 hover:bg-white/20 rounded-lg text-[11px] flex items-center gap-1"
                >
                  {copiedWebhook ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                  {copiedWebhook ? 'Copied' : 'Copy URL'}
                </button>
              </div>
              <code className="block text-[11px] font-mono text-slate-200 break-all">{webhookUrl}</code>
              <p className="text-[10px] text-slate-400">Supports automatic per-account routing by Phone Number ID and <code className="text-emerald-300">X-Hub-Signature-256</code> verification when App Secret is saved.</p>
            </div>

            {accounts.map((a) => (
              <div key={a.id} className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <h4 className="text-sm font-bold text-slate-900">{a.account_name}</h4>
                      {a.is_default && <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-50 text-indigo-700">Default</span>}
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                        a.status === 'active' ? 'bg-emerald-100 text-emerald-800' : a.status === 'needs_reauth' || a.status === 'error' ? 'bg-rose-100 text-rose-700' : 'bg-slate-100 text-slate-600'
                      }`}>{a.status}</span>
                    </div>
                    <p className="text-xs text-slate-500 mt-0.5">
                      {a.business_name ? `${a.business_name} · ` : ''}
                      {a.phone_number ? `+${a.phone_number}` : (a.phone_number_id || 'Unlinked')} · Mode: {a.bsp ? `${a.bsp.label} (partner service)` : 'Official Meta Cloud API'}
                    </p>
                  </div>

                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => api.testWhatsAppAccount(a.id).then((r) => { onNotify('ok', `Tested ${r?.details?.verified_name || a.account_name} successfully!`); return onReloadAccounts(); }).catch((e) => { onNotify('err', e.message); onReloadAccounts(); })}
                      className="px-2.5 py-1.5 border border-slate-200 rounded-lg text-[11px] font-semibold"
                    >
                      Test
                    </button>
                    <button
                      type="button"
                      onClick={() => api.verifyWhatsAppWebhook(a.id).then((r) => { onNotify('ok', r?.message || `Webhook verified for ${a.account_name}`); return onReloadAccounts(); }).catch((e) => { onNotify('err', e.message); onReloadAccounts(); })}
                      className="px-2.5 py-1.5 border border-slate-200 rounded-lg text-[11px] font-semibold"
                    >
                      Verify Webhook
                    </button>
                    {!a.is_default && (
                      <button
                        type="button"
                        onClick={() => api.updateWhatsAppAccount(a.id, { is_default: true }).then(onReloadAccounts)}
                        className="px-2.5 py-1.5 border border-slate-200 rounded-lg text-[11px]"
                      >
                        Set Default
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        if (confirm(`Disconnect ${a.account_name}? Other WhatsApp accounts are unaffected.`)) {
                          api.deleteWhatsAppAccount(a.id).then(onReloadAccounts);
                        }
                      }}
                      className="p-1.5 text-rose-600 hover:bg-rose-50 rounded-lg"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                {a.last_error && (
                  <p className="text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-1.5">{a.last_error}</p>
                )}
              </div>
            ))}
          </div>

          <div className="lg:col-span-5 space-y-4">
          <WhatsAppPartnerPanel accounts={accounts} onReloadAccounts={onReloadAccounts} onNotify={onNotify} />
          <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4 text-xs h-fit">
            <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 text-emerald-600" /> Centralized Meta Cloud API Settings
            </h3>
            <p className="text-xs text-slate-600 leading-relaxed">
              WhatsApp Business Meta App ID, App Secret, WABA ID, Phone Number ID, Permanent Access Token, and Webhook verification are managed centrally under{' '}
              <span className="font-semibold text-slate-800">Settings → Integrations → WhatsApp Business</span>.
            </p>
            <div className="p-3 bg-emerald-50/70 border border-emerald-200/80 rounded-xl space-y-1 text-[11px] text-emerald-900">
              <p className="font-semibold">Official Meta Business Cloud API Only</p>
              <p className="text-emerald-800">
                Supports multiple business numbers with workspace-isolated encrypted credentials and instant synchronization with Connected Accounts.
              </p>
            </div>
            <button
              type="button"
              onClick={openCentralWhatsAppSettings}
              className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold flex items-center justify-center gap-1.5"
            >
              <Plus className="w-4 h-4" /> Configure / Add Business Number in Main Settings
            </button>
          </div>
          </div>
        </div>
      )}

      {/* SUBTAB 2: TEMPLATE MANAGER */}
      {subTab === 'templates' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await api.saveWhatsAppTemplate(tplForm);
                setTplForm((p) => ({ ...p, name: '' }));
                onNotify('ok', 'Template saved! Submit to Meta when WABA Cloud API credentials are active.');
                await loadTemplates();
              } catch (err: any) {
                onNotify('err', err.message);
              }
            }}
            className="lg:col-span-5 bg-white border border-slate-200 rounded-2xl p-5 space-y-3 text-xs"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900">Create / Edit Template</h3>
              {activeAcct && (
                <button type="button" onClick={() => api.syncWhatsAppTemplates(activeAcct.id).then((r) => { onNotify('ok', `Synced ${r.syncedCount} ${activeAcct.bsp?.label || 'Meta'} templates.`); loadTemplates(); }).catch((e) => onNotify('err', e.message))} className="px-2.5 py-1 border border-slate-200 rounded-lg text-[11px] font-semibold flex items-center gap-1">
                  <RefreshCw className="w-3 h-3" /> Sync from {activeAcct.bsp?.label || 'Meta'}
                </button>
              )}
            </div>
            <input required value={tplForm.name} onChange={(e) => setTplForm({ ...tplForm, name: e.target.value })} placeholder="template_name (lowercase_underscore)" className="w-full px-3 py-2 border border-slate-200 rounded-xl font-mono" />
            <div className="grid grid-cols-2 gap-2">
              <select value={tplForm.category} onChange={(e) => setTplForm({ ...tplForm, category: e.target.value })} className="px-3 py-2 border border-slate-200 rounded-xl">
                <option value="UTILITY">UTILITY</option>
                <option value="MARKETING">MARKETING</option>
                <option value="AUTHENTICATION">AUTHENTICATION</option>
              </select>
              <input value={tplForm.language} onChange={(e) => setTplForm({ ...tplForm, language: e.target.value })} placeholder="en_US" className="px-3 py-2 border border-slate-200 rounded-xl" />
            </div>
            <textarea required rows={4} value={tplForm.body_text} onChange={(e) => setTplForm({ ...tplForm, body_text: e.target.value })} placeholder="Hello {{1}}, your request {{2}} is confirmed!" className="w-full px-3 py-2 border border-slate-200 rounded-xl" />
            <input value={tplForm.footer_text} onChange={(e) => setTplForm({ ...tplForm, footer_text: e.target.value })} placeholder="Optional footer (e.g. Reply STOP to opt out)" className="w-full px-3 py-2 border border-slate-200 rounded-xl" />
            <button type="submit" className="w-full py-2.5 bg-emerald-600 text-white rounded-xl font-bold">Save Template</button>
          </form>

          <div className="lg:col-span-7 space-y-3">
            {templates.map((t) => (
              <div key={t.id} className="bg-white border border-slate-200 rounded-2xl p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <div>
                    <span className="font-mono font-bold text-xs text-slate-900">{t.name}</span>
                    <span className="ml-2 text-[10px] text-slate-500">{t.category} · {t.language}</span>
                  </div>
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                    t.status === 'APPROVED' ? 'bg-emerald-100 text-emerald-800' : t.status === 'REJECTED' ? 'bg-rose-100 text-rose-700' : 'bg-amber-100 text-amber-800'
                  }`}>{t.status}</span>
                </div>
                <p className="text-xs text-slate-700 bg-slate-50 p-2.5 rounded-xl">{t.body_text}</p>
                <div className="flex justify-end gap-2">
                  {t.status === 'LOCAL_DRAFT' && !accounts.find((a) => a.id === t.account_id)?.bsp && (
                    <button type="button" onClick={() => api.submitWhatsAppTemplate(t.id).then(loadTemplates).catch((e) => onNotify('err', e.message))} className="px-2.5 py-1 bg-indigo-600 text-white rounded-lg text-[11px] font-semibold">
                      Submit to Meta
                    </button>
                  )}
                  <button type="button" onClick={() => api.deleteWhatsAppTemplate(t.id).then(loadTemplates)} className="px-2.5 py-1 text-rose-600 text-[11px]">Delete</button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* SUBTAB 3: POLICIES & OPT-IN */}
      {subTab === 'policies' && activeAcct && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            await api.updateWhatsAppAccount(activeAcct.id, { messagingSettings: msgPolicy });
            await onReloadAccounts();
            onNotify('ok', 'Compliance & policy settings saved.');
          }}
          className="bg-white border border-slate-200 rounded-2xl p-6 max-w-3xl space-y-4 text-xs"
        >
          <h3 className="text-sm font-bold text-slate-900">Messaging Compliance, Opt-In &amp; Rate Limits ({activeAcct.account_name})</h3>
          <label className="flex items-center gap-2"><input type="checkbox" checked={msgPolicy.requireOptInForCampaigns !== false} onChange={(e) => setMsgPolicy({ ...msgPolicy, requireOptInForCampaigns: e.target.checked })} /> Exclude opted-out recipients from broadcasts and follow-ups</label>
          <label className="flex items-center gap-2"><input type="checkbox" checked={msgPolicy.enforce24hWindowForFreeform !== false} onChange={(e) => setMsgPolicy({ ...msgPolicy, enforce24hWindowForFreeform: e.target.checked })} /> Require Approved Meta Templates outside WhatsApp 24-hour Customer Service Window</label>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div><label className="font-semibold text-slate-600">Opt-Out Keywords</label><input value={msgPolicy.optOutKeywords || ''} onChange={(e) => setMsgPolicy({ ...msgPolicy, optOutKeywords: e.target.value })} className="w-full mt-1 px-3 py-2 border border-slate-200 rounded-xl" /></div>
            <div><label className="font-semibold text-slate-600">Daily Outbound Rate Cap</label><input type="number" value={msgPolicy.dailyRateLimit || 1000} onChange={(e) => setMsgPolicy({ ...msgPolicy, dailyRateLimit: Number(e.target.value) })} className="w-full mt-1 px-3 py-2 border border-slate-200 rounded-xl" /></div>
          </div>
          <button type="submit" className="px-5 py-2 bg-emerald-600 text-white rounded-xl font-bold flex items-center gap-1.5"><Save className="w-4 h-4" /> Save Policy Settings</button>
        </form>
      )}

      {/* SUBTAB 4: E-COMMERCE TEMPLATES */}
      {subTab === 'ecommerce' && activeAcct && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            await api.updateWhatsAppAccount(activeAcct.id, { ecommerceConfig: ecomCfg });
            await onReloadAccounts();
            onNotify('ok', 'E-commerce automation templates saved.');
          }}
          className="bg-white border border-slate-200 rounded-2xl p-6 max-w-4xl space-y-4 text-xs"
        >
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-slate-900">E-Commerce Notification Templates ({activeAcct.account_name})</h3>
              <p className="text-slate-500">Activated only when enabled AND when real order/payment events arrive via API webhook (<code className="font-mono">/api/whatsapp/events/trigger</code>).</p>
            </div>
            <label className="flex items-center gap-2 font-bold"><input type="checkbox" checked={Boolean(ecomCfg.enabled)} onChange={(e) => setEcomCfg({ ...ecomCfg, enabled: e.target.checked })} /> Enable E-Commerce Events</label>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {[
              ['orderConfirmationTemplate', 'Order Confirmation'],
              ['paymentConfirmationTemplate', 'Payment Completed'],
              ['paymentPendingTemplate', 'Payment Pending Reminder'],
              ['shippingUpdateTemplate', 'Shipping Update'],
              ['deliveryNotificationTemplate', 'Delivery Notification'],
              ['abandonedCartTemplate', 'Abandoned Cart Recovery'],
              ['feedbackRequestTemplate', 'Post-Purchase Feedback']
            ].map(([field, label]) => (
              <div key={field}>
                <label className="font-semibold text-slate-600">{label}</label>
                <textarea rows={2} value={ecomCfg[field] || ''} onChange={(e) => setEcomCfg({ ...ecomCfg, [field]: e.target.value })} className="w-full mt-1 px-3 py-1.5 border border-slate-200 rounded-xl" />
              </div>
            ))}
          </div>
          <button type="submit" className="px-5 py-2 bg-emerald-600 text-white rounded-xl font-bold flex items-center gap-1.5"><Save className="w-4 h-4" /> Save E-Commerce Config</button>
        </form>
      )}
    </div>
  );
};
