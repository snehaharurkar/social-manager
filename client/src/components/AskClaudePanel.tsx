import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Sparkles,
  X,
  Send,
  Square,
  Plus,
  History,
  Settings2,
  Loader2,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Search,
  ShieldCheck,
  FileText
} from 'lucide-react';
import {
  assistantApi,
  type AssistantAction,
  type AssistantConversationSummary,
  type AssistantEvent,
  type AssistantMessage,
  type AssistantSettings
} from '../assistantApi';

interface AskClaudePanelProps {
  open: boolean;
  onClose: () => void;
  onNavigate: (tab: string) => void;
  canManage?: boolean;
}

const TOOL_LABELS: Record<string, string> = {
  get_channel_status: 'Checked channel status',
  search_comments: 'Searched comments',
  get_comment: 'Opened a comment',
  search_knowledge: 'Searched the knowledge base',
  get_daily_jobs_status: 'Checked Daily Jobs',
  list_missions: 'Listed missions',
  get_mission: 'Opened a mission',
  list_scheduled_posts: 'Checked the publishing queue',
  save_post_draft: 'Saved a post draft',
  reply_to_comment: 'Reply to a comment',
  run_daily_jobs_now: 'Run Daily Jobs now',
  start_mission: 'Start a mission'
};

const SUGGESTIONS = [
  'Are all my channels connected and healthy?',
  'Show unanswered comments from this week',
  'How did today\'s Daily Jobs run go?',
  'Draft an Instagram post about our AWS course'
];

/* ---------- tiny, safe markdown (no HTML injection) ---------- */

function renderInline(text: string, keyBase: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s)]+)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const token = m[0];
    const key = `${keyBase}-${i++}`;
    if (token.startsWith('**')) {
      out.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('`')) {
      out.push(<code key={key} className="px-1 py-0.5 rounded bg-slate-200/70 text-[11px]">{token.slice(1, -1)}</code>);
    } else if (token.startsWith('[')) {
      const label = token.slice(1, token.indexOf(']'));
      out.push(<a key={key} href={m[2]} target="_blank" rel="noopener noreferrer" className="text-indigo-600 underline break-all">{label}</a>);
    } else {
      out.push(<a key={key} href={token} target="_blank" rel="noopener noreferrer" className="text-indigo-600 underline break-all">{token}</a>);
    }
    last = m.index + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const Markdown: React.FC<{ text: string }> = ({ text }) => {
  const lines = text.split('\n');
  const blocks: React.ReactNode[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  const flush = (k: number) => {
    if (!list) return;
    const items = list.items.map((it, j) => <li key={j}>{renderInline(it, `li${k}-${j}`)}</li>);
    blocks.push(list.ordered
      ? <ol key={`l${k}`} className="list-decimal pl-5 space-y-0.5">{items}</ol>
      : <ul key={`l${k}`} className="list-disc pl-5 space-y-0.5">{items}</ul>);
    list = null;
  };
  lines.forEach((line, k) => {
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
    const num = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || num) {
      const ordered = Boolean(num);
      if (!list || list.ordered !== ordered) { flush(k); list = { ordered, items: [] }; }
      list.items.push((bullet || num)![1]);
      return;
    }
    flush(k);
    const heading = /^#{1,4}\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push(<p key={k} className="font-bold text-slate-800 mt-1">{renderInline(heading[1], `h${k}`)}</p>);
    } else if (line.trim() === '') {
      blocks.push(<div key={k} className="h-1.5" />);
    } else {
      blocks.push(<p key={k}>{renderInline(line, `p${k}`)}</p>);
    }
  });
  flush(lines.length);
  return <div className="space-y-0.5 break-words">{blocks}</div>;
};

/* ---------- panel ---------- */

export const AskClaudePanel: React.FC<AskClaudePanelProps> = ({ open, onClose, onNavigate, canManage = true }) => {
  const [settings, setSettings] = useState<AssistantSettings | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<AssistantMessage[]>([]);
  const [history, setHistory] = useState<AssistantConversationSummary[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [activity, setActivity] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const convRef = useRef<string | null>(null);

  useEffect(() => { convRef.current = conversationId; }, [conversationId]);

  const loadConversation = useCallback(async (id: string) => {
    try {
      setError(null);
      const data = await assistantApi.getConversation(id);
      setConversationId(data.conversation.id);
      setMessages(data.messages);
      setShowHistory(false);
    } catch (e: any) {
      setError(e.message);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    assistantApi.getSettings().then(setSettings).catch((e) => setError(e.message));
    assistantApi.listConversations().then((list) => {
      setHistory(list);
      if (!convRef.current && list[0]) void loadConversation(list[0].id);
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [messages, activity]);


  const refreshHistory = () => assistantApi.listConversations().then(setHistory).catch(() => {});

  /** Applies one streamed event to the last assistant message. */
  const handleEvent = useCallback((event: AssistantEvent) => {
    const patchLast = (fn: (m: AssistantMessage) => AssistantMessage) =>
      setMessages((prev) => {
        const copy = [...prev];
        let idx = copy.length - 1;
        if (idx < 0 || copy[idx].role !== 'assistant') {
          copy.push({ id: `a-${Date.now()}`, role: 'assistant', text: '', actions: [] });
          idx = copy.length - 1;
        }
        copy[idx] = fn(copy[idx]);
        return copy;
      });

    switch (event.type) {
      case 'conversation':
        setConversationId(event.id);
        break;
      case 'text':
        setActivity(null);
        patchLast((m) => ({ ...m, text: m.text + event.text }));
        break;
      case 'tool_start':
        setActivity(`${TOOL_LABELS[event.name] || event.name}…`);
        break;
      case 'tool_result':
        setActivity(null);
        patchLast((m) => {
          const existing = m.actions.find((a) => a.id === event.id);
          if (existing) {
            return { ...m, actions: m.actions.map((a) => (a.id === event.id ? { ...a, status: event.ok ? 'completed' : 'failed', summary: event.summary } : a)) };
          }
          return {
            ...m,
            actions: [...m.actions, { id: event.id, toolName: event.name, kind: 'read', status: event.ok ? 'completed' : 'failed', title: event.name, details: null, summary: event.summary }]
          };
        });
        break;
      case 'confirm':
        setActivity(null);
        patchLast((m) => ({ ...m, actions: [...m.actions, event.action] }));
        break;
      case 'action_status':
        setMessages((prev) => prev.map((m) => ({
          ...m,
          actions: m.actions.map((a) => (a.id === event.id ? { ...a, status: event.status } : a))
        })));
        break;
      case 'notice':
        patchLast((m) => ({ ...m, text: `${m.text}${m.text ? '\n\n' : ''}(${event.text})` }));
        break;
      case 'error':
        setError(event.message);
        break;
      default:
        break;
    }
  }, []);

  const send = async (raw?: string) => {
    const text = (raw ?? input).trim();
    if (!text || busy) return;
    setInput('');
    setError(null);
    setBusy(true);
    setActivity('Thinking…');
    // Any card still waiting is answered as "declined" by the server when a new message is sent.
    setMessages((prev) => [
      ...prev.map((m) => ({ ...m, actions: m.actions.map((a) => (a.status === 'pending' ? { ...a, status: 'declined' as const } : a)) })),
      { id: `u-${Date.now()}`, role: 'user', text, actions: [] },
      { id: `a-${Date.now()}`, role: 'assistant', text: '', actions: [] }
    ]);
    try {
      await assistantApi.sendMessage(conversationId, text, handleEvent);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
      setActivity(null);
      void refreshHistory();
    }
  };

  const decide = async (action: AssistantAction, decision: 'approve' | 'decline') => {
    if (!conversationId || busy) return;
    setBusy(true);
    setError(null);
    setActivity(decision === 'approve' ? `${action.title}…` : 'Telling Claude…');
    setMessages((prev) => prev.map((m) => ({
      ...m,
      actions: m.actions.map((a) => (a.id === action.id ? { ...a, status: decision === 'approve' ? 'approved' : 'declined' } : a))
    })));
    let continued = false;
    const cardIds = new Set(messages.flatMap((m) => m.actions.filter((a) => a.kind === 'confirm').map((a) => a.id)));
    try {
      await assistantApi.decide(conversationId, action.id, decision, (event) => {
        if (event.type === 'tool_start' && cardIds.has(event.id)) {
          setActivity(`${TOOL_LABELS[event.name] || event.name}…`);
          return;
        }
        if ((event.type === 'text' || event.type === 'tool_start') && !continued) {
          continued = true;
          setMessages((prev) => [...prev, { id: `a-${Date.now()}`, role: 'assistant', text: '', actions: [] }]);
        }
        if (event.type === 'tool_result' && !continued) {
          // result of the approved action itself: update its card in place
          setMessages((prev) => prev.map((m) => ({
            ...m,
            actions: m.actions.map((a) => (a.id === event.id ? { ...a, status: event.ok ? 'completed' : 'failed', summary: event.summary } : a))
          })));
          return;
        }
        handleEvent(event);
      });
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
      setActivity(null);
    }
  };

  const stop = async () => {
    if (conversationId) await assistantApi.stop(conversationId).catch(() => {});
  };

  const newChat = () => {
    if (busy) return;
    setConversationId(null);
    setMessages([]);
    setError(null);
    setShowHistory(false);
  };

  const saveSetting = async (patch: Partial<Pick<AssistantSettings, 'model' | 'effort'>>) => {
    try {
      setSettings(await assistantApi.saveSettings(patch));
    } catch (e: any) {
      setError(e.message);
    }
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div onClick={onClose} className="fixed inset-0 bg-slate-900/30 backdrop-blur-xs" />
      <div className="relative w-full max-w-xl bg-white h-full shadow-2xl flex flex-col z-10 border-l border-slate-200">
        {/* Header */}
        <div className="h-16 border-b border-slate-100 px-4 flex items-center justify-between bg-slate-50/60 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-gradient-to-tr from-orange-500 to-amber-500 flex items-center justify-center text-white shadow-xs shrink-0">
              <Sparkles className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-slate-800">Ask Claude</h3>
              <p className="text-[10px] text-slate-500 font-medium truncate">
                {settings ? `${settings.model} · reads your app data · asks before posting` : 'Loading…'}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1">
            <button onClick={newChat} title="New chat" className="p-1.5 text-slate-500 hover:text-slate-700 rounded-lg hover:bg-slate-100"><Plus className="w-4 h-4" /></button>
            <button onClick={() => { setShowHistory((v) => !v); setShowSettings(false); void refreshHistory(); }} title="Chat history" className={`p-1.5 rounded-lg hover:bg-slate-100 ${showHistory ? 'text-orange-600' : 'text-slate-500'}`}><History className="w-4 h-4" /></button>
            {canManage && (
              <button onClick={() => { setShowSettings((v) => !v); setShowHistory(false); }} title="Settings" className={`p-1.5 rounded-lg hover:bg-slate-100 ${showSettings ? 'text-orange-600' : 'text-slate-500'}`}><Settings2 className="w-4 h-4" /></button>
            )}
            <button onClick={onClose} title="Close" className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-100"><X className="w-4 h-4" /></button>
          </div>
        </div>

        {showHistory && (
          <div className="border-b border-slate-100 max-h-64 overflow-y-auto bg-white">
            {history.length === 0 && <p className="text-xs text-slate-400 p-4">No chats yet.</p>}
            {history.map((c) => (
              <button
                key={c.id}
                onClick={() => loadConversation(c.id)}
                className={`w-full text-left px-4 py-2 text-xs hover:bg-slate-50 flex items-center justify-between gap-2 ${c.id === conversationId ? 'bg-orange-50' : ''}`}
              >
                <span className="truncate text-slate-700">{c.title}</span>
                <span className="text-[10px] text-slate-400 shrink-0">
                  {c.state === 'awaiting_confirmation' ? 'needs approval · ' : ''}{new Date(c.updated_at).toLocaleDateString()}
                </span>
              </button>
            ))}
          </div>
        )}

        {showSettings && settings && (
          <div className="border-b border-slate-100 p-4 space-y-3 bg-white text-xs">
            <label className="block">
              <span className="font-semibold text-slate-600">Model</span>
              <select
                value={settings.model}
                onChange={(e) => saveSetting({ model: e.target.value })}
                className="mt-1 w-full border border-slate-200 rounded-lg px-2 py-1.5 bg-slate-50"
              >
                {Array.from(new Set([settings.model, ...settings.modelOptions])).map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
            </label>
            <label className="block">
              <span className="font-semibold text-slate-600">Effort</span>
              <select
                value={settings.effort}
                onChange={(e) => saveSetting({ effort: e.target.value as AssistantSettings['effort'] })}
                className="mt-1 w-full border border-slate-200 rounded-lg px-2 py-1.5 bg-slate-50"
              >
                {settings.effortOptions.map((o) => <option key={o} value={o}>{o}</option>)}
              </select>
              <span className="text-[10px] text-slate-400">Higher effort is more thorough but slower and costs more.</span>
            </label>
          </div>
        )}

        {settings && !settings.hasApiKey && (
          <div className="m-3 p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <div>
              Add your Anthropic API key in Settings &gt; AI to use Ask Claude.{' '}
              <button onClick={() => onNavigate('settings')} className="underline font-semibold">Open Settings</button>
            </div>
          </div>
        )}

        {/* Messages */}
        <div ref={scrollRef} className="flex-1 overflow-y-auto p-4 space-y-3.5">
          {messages.length === 0 && (
            <div className="text-center pt-10 space-y-4">
              <p className="text-sm text-slate-600">Ask about your channels, comments, knowledge base, Daily Jobs or missions.</p>
              <div className="flex flex-wrap justify-center gap-1.5">
                {SUGGESTIONS.map((s) => (
                  <button key={s} onClick={() => send(s)} className="text-[11px] px-2.5 py-1 bg-white hover:bg-orange-50 hover:text-orange-700 border border-slate-200 rounded-lg text-slate-600">{s}</button>
                ))}
              </div>
            </div>
          )}

          {messages.map((m) => (
            <div key={m.id} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
              <div className={`max-w-[90%] space-y-2 ${m.role === 'user' ? '' : 'w-full'}`}>
                {m.actions.filter((a) => a.kind !== 'confirm').length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {m.actions.filter((a) => a.kind !== 'confirm').map((a) => (
                      <span key={a.id} className={`inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full border ${a.status === 'failed' ? 'border-red-200 bg-red-50 text-red-700' : 'border-slate-200 bg-slate-50 text-slate-500'}`}>
                        {a.kind === 'draft' ? <FileText className="w-3 h-3" /> : <Search className="w-3 h-3" />}
                        {TOOL_LABELS[a.toolName] || a.toolName}{a.summary ? ` · ${a.summary}` : ''}
                      </span>
                    ))}
                  </div>
                )}
                {m.text && (
                  <div className={`rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed ${m.role === 'user' ? 'bg-orange-600 text-white whitespace-pre-wrap' : 'bg-slate-50 border border-slate-200 text-slate-700'}`}>
                    {m.role === 'user' ? m.text : <Markdown text={m.text} />}
                  </div>
                )}
                {m.actions.filter((a) => a.kind === 'confirm').map((a) => (
                  <ConfirmCard key={a.id} action={a} disabled={busy || !canManage} onDecide={(d) => decide(a, d)} />
                ))}
              </div>
            </div>
          ))}

          {activity && (
            <div className="flex items-center gap-2 text-slate-400 text-xs py-1">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-orange-600" />
              <span>{activity}</span>
            </div>
          )}
          {error && (
            <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700">{error}</div>
          )}
        </div>

        {/* Input */}
        <div className="p-3 border-t border-slate-200 bg-white shrink-0">
          <form onSubmit={(e) => { e.preventDefault(); void send(); }} className="flex items-end gap-2">
            <textarea
              rows={2}
              placeholder="Ask Claude… (Enter to send, Shift+Enter for a new line)"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); }
              }}
              className="flex-1 px-3 py-2 text-xs border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-orange-500 bg-slate-50 focus:bg-white resize-none"
            />
            {busy ? (
              <button type="button" onClick={stop} title="Stop" className="p-2.5 bg-slate-700 hover:bg-slate-800 text-white rounded-xl">
                <Square className="w-3.5 h-3.5" />
              </button>
            ) : (
              <button type="submit" disabled={!input.trim()} title="Send" className="p-2.5 bg-orange-600 hover:bg-orange-700 disabled:opacity-50 text-white rounded-xl">
                <Send className="w-3.5 h-3.5" />
              </button>
            )}
          </form>
        </div>
      </div>
    </div>
  );
};

const ConfirmCard: React.FC<{ action: AssistantAction; disabled: boolean; onDecide: (d: 'approve' | 'decline') => void }> = ({ action, disabled, onDecide }) => {
  const statusLine: Record<string, React.ReactNode> = {
    approved: <span className="inline-flex items-center gap-1 text-indigo-700"><Loader2 className="w-3 h-3 animate-spin" />Approved, running…</span>,
    completed: <span className="inline-flex items-center gap-1 text-emerald-700"><CheckCircle2 className="w-3.5 h-3.5" />Done{action.summary ? `: ${action.summary}` : ''}</span>,
    failed: <span className="inline-flex items-center gap-1 text-red-700"><XCircle className="w-3.5 h-3.5" />Failed{action.summary ? `: ${action.summary}` : ''}</span>,
    declined: <span className="inline-flex items-center gap-1 text-slate-500"><XCircle className="w-3.5 h-3.5" />Not done (declined)</span>
  };
  return (
    <div className={`rounded-xl border p-3 text-xs ${action.status === 'pending' ? 'border-amber-300 bg-amber-50' : 'border-slate-200 bg-white'}`}>
      <div className="flex items-center gap-1.5 font-semibold text-slate-800">
        <ShieldCheck className="w-4 h-4 text-amber-600" />
        {action.title}
      </div>
      {action.details && <div className="mt-1.5 p-2 rounded-lg bg-white border border-slate-200 text-slate-700 whitespace-pre-wrap break-words">{action.details}</div>}
      <div className="mt-2">
        {action.status === 'pending' ? (
          <div className="flex items-center gap-2">
            <span className="text-amber-800 mr-auto">Claude wants to do this. Nothing happens until you approve.</span>
            <button disabled={disabled} onClick={() => onDecide('decline')} className="px-3 py-1 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-50">Decline</button>
            <button disabled={disabled} onClick={() => onDecide('approve')} className="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-semibold disabled:opacity-50">Approve</button>
          </div>
        ) : statusLine[action.status] || null}
      </div>
    </div>
  );
};
