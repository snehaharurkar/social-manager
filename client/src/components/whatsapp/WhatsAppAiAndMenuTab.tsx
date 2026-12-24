import React, { useEffect, useState } from 'react';
import {
  BookOpen,
  Bot,
  LifeBuoy,
  ListChecks,
  Loader2,
  Plus,
  Save,
  Send,
  Smartphone,
  Sparkles,
  Trash2
} from 'lucide-react';
import { api } from '../../api';
import type { WhatsAppAccount } from '../../types';
import { MultiFileUploader } from '../MultiFileUploader';

interface WhatsAppAiAndMenuTabProps {
  accounts: WhatsAppAccount[];
  selectedAccountId: string;
  aiProviders: Record<string, any>;
  onReloadAccounts: () => Promise<void>;
  onNotify: (type: 'ok' | 'err', text: string) => void;
}

export const WhatsAppAiAndMenuTab: React.FC<WhatsAppAiAndMenuTabProps> = ({
  accounts,
  selectedAccountId,
  aiProviders,
  onReloadAccounts,
  onNotify
}) => {
  const targetAcct =
    accounts.find((a) => a.id === selectedAccountId) || accounts[0] || null;

  const [subTab, setSubTab] = useState<'chatbot' | 'welcome' | 'knowledge' | 'simulator'>('chatbot');
  const [aiCfg, setAiCfg] = useState<Record<string, any>>(targetAcct?.aiConfig || {});
  const [welcomeCfg, setWelcomeCfg] = useState<Record<string, any>>(targetAcct?.welcomeConfig || {});
  const [saving, setSaving] = useState(false);

  const [knowledge, setKnowledge] = useState<any[]>([]);
  const [kbForm, setKbForm] = useState({ title: '', source_type: 'faq', content: '', tags: '' });
  const [kbBatchFiles, setKbBatchFiles] = useState<File[]>([]);
  const [ingestingBatch, setIngestingBatch] = useState(false);

  const [simPhone, setSimPhone] = useState('919876543210');
  const [simName, setSimName] = useState('Riya Sharma');
  const [simInput, setSimInput] = useState('');
  const [simHistory, setSimHistory] = useState<Array<{ sender: 'lead' | 'bot'; text: string; type?: string }>>([]);
  const [simRunning, setSimRunning] = useState(false);

  useEffect(() => {
    if (targetAcct) {
      setAiCfg(targetAcct.aiConfig || {});
      setWelcomeCfg(targetAcct.welcomeConfig || {});
    }
  }, [targetAcct?.id]);

  const loadKnowledge = async () => {
    try {
      const list = await api.getWhatsAppKnowledge(targetAcct?.id || 'all');
      setKnowledge(list);
    } catch {}
  };

  useEffect(() => {
    loadKnowledge();
  }, [targetAcct?.id]);

  const handleSaveAi = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetAcct) return onNotify('err', 'Add a WhatsApp Business account first.');
    setSaving(true);
    try {
      await api.updateWhatsAppAccount(targetAcct.id, { aiConfig: aiCfg });
      await onReloadAccounts();
      onNotify('ok', `Saved AI Chatbot configuration for ${targetAcct.account_name}.`);
    } catch (err: any) {
      onNotify('err', err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveWelcome = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetAcct) return onNotify('err', 'Add a WhatsApp Business account first.');
    setSaving(true);
    try {
      await api.updateWhatsAppAccount(targetAcct.id, { welcomeConfig: welcomeCfg });
      await onReloadAccounts();
      onNotify('ok', `Saved Welcome & Interactive Menu settings for ${targetAcct.account_name}.`);
    } catch (err: any) {
      onNotify('err', err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleAddKnowledge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!kbForm.title.trim() || !kbForm.content.trim()) return;
    try {
      await api.saveWhatsAppKnowledge({
        ...kbForm,
        account_id: targetAcct?.id || ''
      });
      setKbForm({ title: '', source_type: 'faq', content: '', tags: '' });
      onNotify('ok', 'Knowledge source added to WhatsApp AI memory.');
      await loadKnowledge();
    } catch (err: any) {
      onNotify('err', err.message);
    }
  };

  const handleKbFilesSelected = async (files: File[]) => {
    setKbBatchFiles(files);
    if (files.length === 1) {
      const file = files[0];
      const text = await file.text();
      setKbForm((prev) => ({
        ...prev,
        title: prev.title || file.name.replace(/\.[^.]+$/, ''),
        source_type: 'document',
        content: text.slice(0, 15000)
      }));
    }
  };

  const handleBulkSaveKnowledgeFiles = async () => {
    if (kbBatchFiles.length === 0) return;
    setIngestingBatch(true);
    let saved = 0;
    const failed: string[] = [];
    for (const file of kbBatchFiles) {
      try {
        const text = await file.text();
        if (!text.trim()) throw new Error('File is empty');
        await api.saveWhatsAppKnowledge({
          title: file.name.replace(/\.[^.]+$/, ''),
          source_type: 'document',
          content: text.slice(0, 15000),
          tags: kbForm.tags || '',
          account_id: targetAcct?.id || ''
        });
        saved += 1;
      } catch (err: any) {
        failed.push(`${file.name}: ${err.message || 'failed'}`);
      }
    }
    setIngestingBatch(false);
    if (saved > 0) {
      await loadKnowledge();
      onNotify('ok', `Added ${saved} document(s) to WhatsApp AI knowledge.${failed.length ? ` Failed: ${failed.join('; ')}` : ''}`);
    } else if (failed.length > 0) {
      onNotify('err', `Failed to save knowledge files: ${failed.join('; ')}`);
    }
  };

  const handleAddMenuOption = () => {
    const opts = [...(welcomeCfg.options || [])];
    opts.push({
      id: `opt_${Date.now().toString(36)}`,
      title: 'New Option',
      description: 'Option details',
      actionType: 'reply',
      responseText: 'Thanks! Here is the information you requested.',
      tag: '',
      assignTo: ''
    });
    setWelcomeCfg({ ...welcomeCfg, options: opts });
  };

  const handleSimulate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!simInput.trim()) return;
    const msg = simInput.trim();
    setSimHistory((p) => [...p, { sender: 'lead', text: msg }]);
    setSimInput('');
    setSimRunning(true);
    try {
      const res = await fetch('/api/whatsapp/simulate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountId: targetAcct?.id,
          phone_number: simPhone,
          sender_name: simName,
          message: msg
        })
      }).then((r) => r.json());
      if (!res.success) throw new Error(res.error);
      setSimHistory((p) => [
        ...p,
        {
          sender: 'bot',
          text: res.result?.reply || `(Action: ${res.result?.type})`,
          type: res.result?.type
        }
      ]);
    } catch (err: any) {
      setSimHistory((p) => [...p, { sender: 'bot', text: `Error: ${err.message}`, type: 'error' }]);
    } finally {
      setSimRunning(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3 bg-white border border-slate-200 rounded-2xl p-3">
        <div className="flex flex-wrap gap-1.5">
          {[
            { id: 'chatbot', label: 'AI Chatbot Config', icon: Bot },
            { id: 'welcome', label: 'Welcome & Interactive Menus', icon: ListChecks },
            { id: 'knowledge', label: `Knowledge Base (${knowledge.length})`, icon: BookOpen },
            { id: 'simulator', label: 'Live Chatbot Simulator', icon: Smartphone }
          ].map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setSubTab(t.id as any)}
                className={`px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-all ${
                  subTab === t.id ? 'bg-emerald-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                <Icon className="w-3.5 h-3.5" /> {t.label}
              </button>
            );
          })}
        </div>

        <div className="text-[11px] text-slate-500 flex items-center gap-2">
          <span>AI Providers:</span>
          <span className={`px-2 py-0.5 rounded-full font-semibold ${aiProviders?.geminiConfigured ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-400'}`}>
            Gemini {aiProviders?.geminiConfigured ? 'Ready' : 'Unset'}
          </span>
          <span className={`px-2 py-0.5 rounded-full font-semibold ${aiProviders?.openAiConfigured ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-400'}`}>
            OpenAI/Groq {aiProviders?.openAiConfigured ? 'Ready' : 'Unset'}
          </span>
        </div>
      </div>

      {/* SUBTAB 1: AI CHATBOT CONFIG */}
      {subTab === 'chatbot' && (
        <form onSubmit={handleSaveAi} className="bg-white border border-slate-200 rounded-2xl p-6 space-y-5">
          <div className="flex items-center justify-between border-b border-slate-100 pb-4">
            <div>
              <h3 className="text-sm font-bold text-slate-900">AI Assistant Configuration {targetAcct ? `— ${targetAcct.account_name}` : ''}</h3>
              <p className="text-xs text-slate-500">Natural language responses grounded strictly in your business Knowledge Base.</p>
            </div>
            <label className="flex items-center gap-2 text-xs font-bold text-slate-800 cursor-pointer">
              <input
                type="checkbox"
                checked={aiCfg.enabled !== false && aiCfg.autoReplyEnabled !== false}
                onChange={(e) => setAiCfg({ ...aiCfg, enabled: e.target.checked, autoReplyEnabled: e.target.checked })}
              />
              Enable AI Auto-Replies
            </label>
          </div>

          <label className="flex items-start gap-2 text-xs text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={typeof aiCfg.courseMenuEnabled === 'boolean' ? aiCfg.courseMenuEnabled : Boolean(targetAcct?.bsp)}
              onChange={(e) => setAiCfg({ ...aiCfg, courseMenuEnabled: e.target.checked })}
            />
            <span>
              <span className="font-bold text-slate-800">Course menu</span>
              <span className="block text-slate-500">Shows the same course categories, buttons, links and PDFs as the Telegram bot.</span>
            </span>
          </label>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="text-[11px] font-semibold text-slate-600">Bot Name</label>
              <input value={aiCfg.botName || ''} onChange={(e) => setAiCfg({ ...aiCfg, botName: e.target.value })} className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl" />
            </div>
            <div>
              <label className="text-[11px] font-semibold text-slate-600">AI Provider</label>
              <select value={aiCfg.provider || 'auto'} onChange={(e) => setAiCfg({ ...aiCfg, provider: e.target.value })} className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl">
                <option value="auto">Auto (Configured SocialManager Provider)</option>
                <option value="gemini">Google Gemini</option>
                <option value="openai">OpenAI / Groq Compatible</option>
              </select>
            </div>
            <div>
              <label className="text-[11px] font-semibold text-slate-600">Model Override (optional)</label>
              <input value={aiCfg.model || ''} onChange={(e) => setAiCfg({ ...aiCfg, model: e.target.value })} placeholder="gemini-2.0-flash or gpt-4o-mini" className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl" />
            </div>
            <div>
              <label className="text-[11px] font-semibold text-slate-600">Personality</label>
              <input value={aiCfg.personality || ''} onChange={(e) => setAiCfg({ ...aiCfg, personality: e.target.value })} className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl" />
            </div>
            <div>
              <label className="text-[11px] font-semibold text-slate-600">Tone</label>
              <select value={aiCfg.tone || 'professional_friendly'} onChange={(e) => setAiCfg({ ...aiCfg, tone: e.target.value })} className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl">
                <option value="professional_friendly">Professional &amp; Friendly</option>
                <option value="casual">Casual &amp; Conversational</option>
                <option value="formal">Formal</option>
                <option value="concise">Ultra-Concise</option>
              </select>
            </div>
            <div>
              <label className="text-[11px] font-semibold text-slate-600">Language</label>
              <select value={aiCfg.language || 'auto'} onChange={(e) => setAiCfg({ ...aiCfg, language: e.target.value })} className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl">
                <option value="auto">Auto-Detect Customer Language</option>
                <option value="en">English</option>
                <option value="hi">Hindi</option>
                <option value="es">Spanish</option>
                <option value="fr">French</option>
                <option value="ar">Arabic</option>
              </select>
            </div>
            <div>
              <label className="text-[11px] font-semibold text-slate-600">Response Length</label>
              <select value={aiCfg.responseLength || 'concise'} onChange={(e) => setAiCfg({ ...aiCfg, responseLength: e.target.value })} className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl">
                <option value="short">Short (1-2 sentences)</option>
                <option value="concise">Concise (2-4 sentences)</option>
                <option value="detailed">Detailed</option>
              </select>
            </div>
            <div>
              <label className="text-[11px] font-semibold text-slate-600">Context Window (messages)</label>
              <input type="number" min={2} max={30} value={aiCfg.contextWindowMessages || 12} onChange={(e) => setAiCfg({ ...aiCfg, contextWindowMessages: Number(e.target.value) })} className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl" />
            </div>
            <div>
              <label className="text-[11px] font-semibold text-slate-600">Resume AI After Takeover (mins)</label>
              <input type="number" min={0} value={aiCfg.resumeAfterMinutes || 120} onChange={(e) => setAiCfg({ ...aiCfg, resumeAfterMinutes: Number(e.target.value) })} className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl" />
            </div>
          </div>

          <div>
            <label className="text-[11px] font-semibold text-slate-600">System Instructions</label>
            <textarea rows={3} value={aiCfg.systemInstructions || ''} onChange={(e) => setAiCfg({ ...aiCfg, systemInstructions: e.target.value })} className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl" />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="text-[11px] font-semibold text-slate-600">Fallback Message (when info unavailable)</label>
              <textarea rows={2} value={aiCfg.fallbackMessage || ''} onChange={(e) => setAiCfg({ ...aiCfg, fallbackMessage: e.target.value })} className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl" />
            </div>
            <div>
              <label className="text-[11px] font-semibold text-slate-600">Human Handoff Keywords (comma separated)</label>
              <textarea rows={2} value={aiCfg.handoffKeywords || ''} onChange={(e) => setAiCfg({ ...aiCfg, handoffKeywords: e.target.value })} className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl" />
            </div>
          </div>

          <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200/80 grid grid-cols-1 md:grid-cols-4 gap-3">
            <div className="md:col-span-4 flex items-center justify-between">
              <span className="text-xs font-bold text-slate-800 flex items-center gap-1.5"><LifeBuoy className="w-4 h-4 text-amber-600" /> Human Escalation &amp; Business Hours</span>
              <label className="text-xs flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={Boolean(aiCfg.businessHours?.enabled)}
                  onChange={(e) => setAiCfg({ ...aiCfg, businessHours: { ...(aiCfg.businessHours || {}), enabled: e.target.checked } })}
                />
                Enforce Business Hours
              </label>
            </div>
            <input value={aiCfg.handoffName || ''} onChange={(e) => setAiCfg({ ...aiCfg, handoffName: e.target.value })} placeholder="Support Specialist Name" className="px-3 py-2 text-xs border border-slate-200 rounded-xl bg-white" />
            <input value={aiCfg.handoffPhone || ''} onChange={(e) => setAiCfg({ ...aiCfg, handoffPhone: e.target.value })} placeholder="Support Phone" className="px-3 py-2 text-xs border border-slate-200 rounded-xl bg-white" />
            <input value={aiCfg.handoffEmail || ''} onChange={(e) => setAiCfg({ ...aiCfg, handoffEmail: e.target.value })} placeholder="Support Email" className="px-3 py-2 text-xs border border-slate-200 rounded-xl bg-white" />
            <div className="flex gap-2">
              <input type="time" value={aiCfg.businessHours?.start || '09:00'} onChange={(e) => setAiCfg({ ...aiCfg, businessHours: { ...(aiCfg.businessHours || {}), start: e.target.value } })} className="w-full px-2 py-2 text-xs border border-slate-200 rounded-xl bg-white" />
              <input type="time" value={aiCfg.businessHours?.end || '18:00'} onChange={(e) => setAiCfg({ ...aiCfg, businessHours: { ...(aiCfg.businessHours || {}), end: e.target.value } })} className="w-full px-2 py-2 text-xs border border-slate-200 rounded-xl bg-white" />
            </div>
          </div>

          <button type="submit" disabled={saving} className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold flex items-center gap-2">
            <Save className="w-4 h-4" /> {saving ? 'Saving...' : 'Save AI Configuration'}
          </button>
        </form>
      )}

      {/* SUBTAB 2: WELCOME MESSAGE & INTERACTIVE MENUS */}
      {subTab === 'welcome' && (
        <form onSubmit={handleSaveWelcome} className="bg-white border border-slate-200 rounded-2xl p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-4">
            <div>
              <h3 className="text-sm font-bold text-slate-900">Automated Welcome Message &amp; Interactive Menus</h3>
              <p className="text-xs text-slate-500">Quick-reply buttons (up to 3 Cloud API buttons) or Interactive List Menus (Products, Services, Pricing, Support, Book Appointment, Talk to Human).</p>
            </div>
            <label className="text-xs font-bold flex items-center gap-2">
              <input type="checkbox" checked={welcomeCfg.enabled !== false} onChange={(e) => setWelcomeCfg({ ...welcomeCfg, enabled: e.target.checked })} />
              Send on First Inbound Message
            </label>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="text-[11px] font-semibold text-slate-600">Interactive Format</label>
              <select value={welcomeCfg.interactiveType || 'buttons'} onChange={(e) => setWelcomeCfg({ ...welcomeCfg, interactiveType: e.target.value })} className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl">
                <option value="list">Interactive List Menu (up to 10 options)</option>
                <option value="buttons">Quick Reply Buttons (up to 3 buttons)</option>
                <option value="none">Plain Welcome Text Only</option>
              </select>
            </div>
            <div>
              <label className="text-[11px] font-semibold text-slate-600">Menu Button Text (List)</label>
              <input value={welcomeCfg.buttonText || 'View Menu'} onChange={(e) => setWelcomeCfg({ ...welcomeCfg, buttonText: e.target.value })} className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl" />
            </div>
            <div>
              <label className="text-[11px] font-semibold text-slate-600">Footer Text</label>
              <input value={welcomeCfg.footerText || ''} onChange={(e) => setWelcomeCfg({ ...welcomeCfg, footerText: e.target.value })} className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl" />
            </div>
          </div>

          <div>
            <label className="text-[11px] font-semibold text-slate-600">Welcome Message Text (supports {'{{name}}'})</label>
            <textarea rows={2} value={welcomeCfg.message || ''} onChange={(e) => setWelcomeCfg({ ...welcomeCfg, message: e.target.value })} className="w-full mt-1 px-3 py-2 text-xs border border-slate-200 rounded-xl" />
          </div>

          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-bold text-slate-800">Interactive Menu Options &amp; Actions</h4>
              <button type="button" onClick={handleAddMenuOption} className="px-3 py-1.5 bg-slate-900 text-white rounded-xl text-[11px] font-semibold flex items-center gap-1">
                <Plus className="w-3.5 h-3.5" /> Add Option
              </button>
            </div>
            {(welcomeCfg.options || []).map((opt: any, idx: number) => (
              <div key={opt.id || idx} className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl grid grid-cols-1 md:grid-cols-6 gap-2.5 items-center">
                <input
                  value={opt.title || ''}
                  onChange={(e) => {
                    const next = [...welcomeCfg.options];
                    next[idx] = { ...opt, title: e.target.value };
                    setWelcomeCfg({ ...welcomeCfg, options: next });
                  }}
                  placeholder="Option Title"
                  className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white font-semibold"
                />
                <input
                  value={opt.description || ''}
                  onChange={(e) => {
                    const next = [...welcomeCfg.options];
                    next[idx] = { ...opt, description: e.target.value };
                    setWelcomeCfg({ ...welcomeCfg, options: next });
                  }}
                  placeholder="Short description"
                  className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
                />
                <select
                  value={opt.actionType || 'reply'}
                  onChange={(e) => {
                    const next = [...welcomeCfg.options];
                    next[idx] = { ...opt, actionType: e.target.value };
                    setWelcomeCfg({ ...welcomeCfg, options: next });
                  }}
                  className="px-2 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
                >
                  <option value="reply">Auto Reply Text</option>
                  <option value="handoff">Transfer to Human</option>
                </select>
                <input
                  value={opt.responseText || ''}
                  onChange={(e) => {
                    const next = [...welcomeCfg.options];
                    next[idx] = { ...opt, responseText: e.target.value };
                    setWelcomeCfg({ ...welcomeCfg, options: next });
                  }}
                  placeholder="Response when clicked..."
                  className="md:col-span-2 px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
                />
                <div className="flex items-center gap-1.5">
                  <input
                    value={opt.tag || ''}
                    onChange={(e) => {
                      const next = [...welcomeCfg.options];
                      next[idx] = { ...opt, tag: e.target.value };
                      setWelcomeCfg({ ...welcomeCfg, options: next });
                    }}
                    placeholder="CRM tag"
                    className="w-full px-2 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
                  />
                  <button
                    type="button"
                    onClick={() => setWelcomeCfg({ ...welcomeCfg, options: welcomeCfg.options.filter((_: any, i: number) => i !== idx) })}
                    className="p-1.5 text-rose-600 hover:bg-rose-50 rounded-lg"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>

          <button type="submit" disabled={saving} className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold flex items-center gap-2">
            <Save className="w-4 h-4" /> Save Welcome &amp; Menu Experience
          </button>
        </form>
      )}

      {/* SUBTAB 3: KNOWLEDGE BASE MANAGEMENT */}
      {subTab === 'knowledge' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <form onSubmit={handleAddKnowledge} className="lg:col-span-5 bg-white border border-slate-200 rounded-2xl p-5 space-y-3.5">
            <h3 className="text-sm font-bold text-slate-900">Add Knowledge Source (FAQs / Docs / Catalog)</h3>
            <input required value={kbForm.title} onChange={(e) => setKbForm({ ...kbForm, title: e.target.value })} placeholder="Source Title (e.g. Pricing FAQ)" className="w-full px-3 py-2 text-xs border border-slate-200 rounded-xl" />
            <select value={kbForm.source_type} onChange={(e) => setKbForm({ ...kbForm, source_type: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-200 rounded-xl">
              <option value="faq">Business FAQ</option>
              <option value="product">Product Details</option>
              <option value="document">Uploaded Document</option>
              <option value="policy">Store / Booking Policy</option>
            </select>
            <MultiFileUploader
              compact
              ariaLabel="Upload WhatsApp knowledge documents"
              multiple
              maxFiles={10}
              maxFileSizeBytes={5 * 1024 * 1024}
              accept=".txt,.md,.markdown,.csv,.json"
              allowedExtensions={['.txt', '.md', '.markdown', '.csv', '.json']}
              hint="Select 1 file to edit in form, or multiple .txt/.md/.csv/.json docs for bulk save"
              externalBusy={ingestingBatch}
              onFilesChange={(valid) => void handleKbFilesSelected(valid)}
            />
            {kbBatchFiles.length > 1 && (
              <button
                type="button"
                disabled={ingestingBatch}
                onClick={handleBulkSaveKnowledgeFiles}
                className="w-full py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold disabled:opacity-50"
              >
                {ingestingBatch ? 'Saving Multiple Documents...' : `Save ${kbBatchFiles.length} Documents Separately`}
              </button>
            )}
            <textarea required rows={7} value={kbForm.content} onChange={(e) => setKbForm({ ...kbForm, content: e.target.value })} placeholder="Paste FAQs, prices, refund policy, or product specs..." className="w-full px-3 py-2 text-xs border border-slate-200 rounded-xl" />
            <button type="submit" className="w-full py-2.5 bg-emerald-600 text-white rounded-xl text-xs font-bold">Add to Knowledge Base</button>
          </form>

          <div className="lg:col-span-7 space-y-3">
            {knowledge.map((k) => (
              <div key={k.id} className="bg-white border border-slate-200 rounded-2xl p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-indigo-50 text-indigo-700">{k.source_type}</span>
                    <h4 className="text-xs font-bold text-slate-900">{k.title}</h4>
                  </div>
                  <button type="button" onClick={() => api.deleteWhatsAppKnowledge(k.id).then(loadKnowledge)} className="text-rose-600 hover:bg-rose-50 p-1 rounded-lg">
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
                <p className="text-xs text-slate-600 whitespace-pre-wrap line-clamp-4">{k.content}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* SUBTAB 4: LIVE SIMULATOR */}
      {subTab === 'simulator' && (
        <div className="bg-white border border-slate-200 rounded-2xl p-6 max-w-3xl space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5"><Sparkles className="w-4 h-4 text-emerald-600" /> Interactive AI Chatbot &amp; Menu Simulator</h3>
              <p className="text-xs text-slate-500">Test welcome menus, knowledge base answers, workflows, and escalation locally without external messaging cost.</p>
            </div>
            <div className="flex gap-2">
              <input value={simName} onChange={(e) => setSimName(e.target.value)} placeholder="Lead Name" className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg w-32" />
              <input value={simPhone} onChange={(e) => setSimPhone(e.target.value)} placeholder="Phone" className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg font-mono w-32" />
            </div>
          </div>

          <div className="h-80 overflow-y-auto bg-[#efeae2]/45 border border-slate-200 rounded-2xl p-4 space-y-2.5">
            {simHistory.length === 0 ? (
              <p className="text-center text-xs text-slate-400 py-12">Send a simulated customer message below (e.g. "Hi", "Pricing", or "Talk to human").</p>
            ) : (
              simHistory.map((m, idx) => (
                <div key={idx} className={`flex ${m.sender === 'lead' ? 'justify-start' : 'justify-end'}`}>
                  <div className={`max-w-[78%] px-3.5 py-2 rounded-2xl text-xs whitespace-pre-wrap ${
                    m.sender === 'lead' ? 'bg-white border border-slate-200 text-slate-800' : 'bg-emerald-700 text-white'
                  }`}>
                    {m.text}
                    {m.type && <p className="text-[9px] opacity-70 mt-1">Outcome: {m.type}</p>}
                  </div>
                </div>
              ))
            )}
          </div>

          <form onSubmit={handleSimulate} className="flex gap-2">
            <input
              value={simInput}
              onChange={(e) => setSimInput(e.target.value)}
              placeholder="Type a simulated customer message..."
              className="flex-1 px-3 py-2 text-xs border border-slate-200 rounded-xl"
            />
            <button type="submit" disabled={simRunning} className="px-4 py-2 bg-emerald-600 text-white rounded-xl text-xs font-bold flex items-center gap-1.5">
              {simRunning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
              Simulate
            </button>
          </form>
        </div>
      )}
    </div>
  );
};
