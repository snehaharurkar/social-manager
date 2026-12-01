import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckSquare,
  CornerUpLeft,
  CornerUpRight,
  Download,
  FileText,
  Flame,
  Inbox,
  Loader2,
  Mail,
  MailOpen,
  Paperclip,
  Plus,
  RefreshCw,
  ReplyAll,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
  Sparkles,
  Star,
  Trash2,
  UserPlus
} from 'lucide-react';
import { api, getApiBase } from '../../api';
import type { EmailAccount, EmailContact, EmailMessage } from '../../types';

interface EmailInboxTabProps {
  accounts: EmailAccount[];
  selectedAccountId: string;
  contacts: EmailContact[];
  onOpenCompose: (draft?: any) => void;
  onRefreshGlobal: () => void;
  onNotify: (type: 'ok' | 'err', msg: string) => void;
}

export const EmailInboxTab: React.FC<EmailInboxTabProps> = ({
  accounts,
  selectedAccountId,
  onOpenCompose,
  onRefreshGlobal,
  onNotify
}) => {
  const [folder, setFolder] = useState<'inbox' | 'sent' | 'drafts' | 'scheduled' | 'archive' | 'spam' | 'trash'>('inbox');
  const [search, setSearch] = useState('');
  const [onlyUnread, setOnlyUnread] = useState(false);
  const [onlyStarred, setOnlyStarred] = useState(false);
  const [onlyUrgent, setOnlyUrgent] = useState(false);

  const [messages, setMessages] = useState<EmailMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);

  const [selectedMessage, setSelectedMessage] = useState<EmailMessage | null>(null);
  const [threadMessages, setThreadMessages] = useState<EmailMessage[]>([]);
  const [loadingThread, setLoadingThread] = useState(false);

  const [analyzingAi, setAnalyzingAi] = useState(false);
  const [aiAnalysis, setAiAnalysis] = useState<any>(null);
  const [assignedTo, setAssignedTo] = useState('');
  const [internalNotes, setInternalNotes] = useState('');
  const [savingNotes, setSavingNotes] = useState(false);

  const loadMessages = async () => {
    setLoading(true);
    try {
      const params: Record<string, string> = { folder, accountId: selectedAccountId };
      if (search.trim()) params.search = search.trim();
      if (onlyUnread) params.unread = '1';
      if (onlyStarred) params.starred = '1';
      if (onlyUrgent) params.urgent = '1';
      const rows = await api.getEmailMessages(params);
      setMessages(rows);
      if (rows.length > 0 && (!selectedMessage || !rows.some(r => r.id === selectedMessage.id))) {
        selectMessage(rows[0]);
      } else if (rows.length === 0) {
        setSelectedMessage(null);
        setThreadMessages([]);
      }
    } catch (err: any) {
      onNotify('err', err.message || 'Failed to load messages');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadMessages();
  }, [folder, selectedAccountId, onlyUnread, onlyStarred, onlyUrgent]);

  const selectMessage = async (msg: EmailMessage) => {
    setSelectedMessage(msg);
    setAssignedTo(msg.assigned_to || '');
    setInternalNotes(msg.internal_notes || '');
    setAiAnalysis(
      msg.ai_summary || msg.ai_category
        ? {
            category: msg.ai_category,
            intent: msg.ai_intent,
            sentiment: msg.ai_sentiment,
            urgencyScore: msg.ai_urgency_score,
            summary: msg.ai_summary,
            ...(msg.ai_extracted_json ? JSON.parse(msg.ai_extracted_json) : {})
          }
        : null
    );

    if (msg.is_read === 0) {
      api.patchEmailMessage(msg.id, { is_read: 1 }).catch(() => {});
      setMessages(prev => prev.map(m => (m.id === msg.id ? { ...m, is_read: 1 } : m)));
    }

    if (msg.thread_id) {
      setLoadingThread(true);
      try {
        const res = await api.getEmailThread(msg.thread_id);
        setThreadMessages(res.messages || [msg]);
      } catch {
        setThreadMessages([msg]);
      } finally {
        setLoadingThread(false);
      }
    } else {
      setThreadMessages([msg]);
    }
  };

  const handleSyncAccounts = async () => {
    setSyncing(true);
    try {
      const targetIds = selectedAccountId !== 'all' ? [selectedAccountId] : accounts.map(a => a.id);
      if (targetIds.length === 0) throw new Error('No email account connected to sync.');
      let totalNew = 0;
      for (const id of targetIds) {
        const res = await api.syncEmailAccount(id);
        totalNew += res.synced || 0;
      }
      onNotify('ok', `Synced mailboxes (${totalNew} new message${totalNew === 1 ? '' : 's'})`);
      await loadMessages();
      onRefreshGlobal();
    } catch (err: any) {
      onNotify('err', err.message || 'Sync failed');
    } finally {
      setSyncing(false);
    }
  };

  const handleAiAnalyze = async (createTasks = false) => {
    if (!selectedMessage) return;
    setAnalyzingAi(true);
    try {
      const analysis = await api.emailAiAnalyze({
        messageId: selectedMessage.id,
        threadId: selectedMessage.thread_id,
        createTasks
      });
      setAiAnalysis(analysis);
      onNotify('ok', createTasks ? 'Analyzed thread & created follow-up tasks!' : 'AI thread analysis complete!');
      await loadMessages();
    } catch (err: any) {
      onNotify('err', err.message || 'AI analysis failed');
    } finally {
      setAnalyzingAi(false);
    }
  };

  const handleSaveNotes = async () => {
    if (!selectedMessage) return;
    setSavingNotes(true);
    try {
      await api.patchEmailMessage(selectedMessage.id, { assigned_to: assignedTo, internal_notes: internalNotes });
      onNotify('ok', 'Assignment and internal notes saved!');
      await loadMessages();
    } catch (err: any) {
      onNotify('err', err.message);
    } finally {
      setSavingNotes(false);
    }
  };

  const handleConvert = async (target: 'contact' | 'lead' | 'task') => {
    if (!selectedMessage) return;
    try {
      await api.convertEmailMessage(selectedMessage.id, { target });
      onNotify('ok', `Converted email to ${target} successfully!`);
      onRefreshGlobal();
    } catch (err: any) {
      onNotify('err', err.message || 'Conversion failed');
    }
  };

  const openReply = (mode: 'reply' | 'replyAll' | 'forward') => {
    if (!selectedMessage) return;
    const toArr = JSON.parse(selectedMessage.to_json || '[]').map((x: any) => x.email);
    const ccArr = JSON.parse(selectedMessage.cc_json || '[]').map((x: any) => x.email);
    const subjPrefix = mode === 'forward' ? 'Fwd: ' : 'Re: ';
    const cleanSubj = selectedMessage.subject?.replace(/^(Re|Fwd):\s*/i, '') || '';

    onOpenCompose({
      accountId: selectedMessage.account_id,
      to: mode === 'forward' ? '' : (selectedMessage.direction === 'inbound' ? selectedMessage.from_email : toArr.join(', ')),
      cc: mode === 'replyAll' ? ccArr.join(', ') : '',
      subject: `${subjPrefix}${cleanSubj}`,
      bodyText: `\n\n--- On ${selectedMessage.received_at || selectedMessage.created_at}, ${selectedMessage.from_email || ''} wrote ---\n${selectedMessage.body_text || selectedMessage.snippet || ''}`,
      inReplyTo: mode === 'forward' ? null : selectedMessage.message_id_header,
      referencesHeader: mode === 'forward' ? null : selectedMessage.references_header,
      threadId: mode === 'forward' ? null : selectedMessage.thread_id,
      contactId: selectedMessage.contact_id,
      modeLabel: mode === 'forward' ? 'Forward Email' : mode === 'replyAll' ? 'Reply All' : 'Reply'
    });
  };

  const folderButtons = [
    { id: 'inbox', label: 'Inbox', icon: Inbox },
    { id: 'sent', label: 'Sent', icon: Send },
    { id: 'drafts', label: 'Drafts', icon: FileText },
    { id: 'scheduled', label: 'Scheduled', icon: RotateCcw },
    { id: 'archive', label: 'Archive', icon: Archive },
    { id: 'spam', label: 'Spam', icon: ShieldAlert },
    { id: 'trash', label: 'Trash', icon: Trash2 }
  ] as const;

  return (
    <div className="space-y-4">
      {/* Top Toolbar */}
      <div className="bg-white border border-slate-200 rounded-2xl p-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {folderButtons.map(f => {
            const Icon = f.icon;
            const active = folder === f.id;
            return (
              <button
                key={f.id}
                onClick={() => setFolder(f.id)}
                className={`px-3 py-1.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition ${
                  active ? 'bg-slate-900 text-white' : 'bg-slate-50 text-slate-600 hover:bg-slate-100 border border-slate-200'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{f.label}</span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2" />
            <input
              type="text"
              value={search}
              onChange={e => setSearch(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && loadMessages()}
              placeholder="Search sender, subject, body..."
              className="pl-8 pr-3 py-1.5 rounded-xl border border-slate-200 outline-none w-52"
            />
          </div>
          <button
            onClick={() => setOnlyUnread(v => !v)}
            className={`px-2.5 py-1.5 rounded-xl border font-semibold ${onlyUnread ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-slate-600 border-slate-200'}`}
          >
            Unread
          </button>
          <button
            onClick={() => setOnlyStarred(v => !v)}
            className={`px-2.5 py-1.5 rounded-xl border font-semibold ${onlyStarred ? 'bg-amber-500 text-white border-amber-500' : 'bg-white text-slate-600 border-slate-200'}`}
          >
            Starred
          </button>
          <button
            onClick={() => setOnlyUrgent(v => !v)}
            className={`px-2.5 py-1.5 rounded-xl border font-semibold ${onlyUrgent ? 'bg-rose-600 text-white border-rose-600' : 'bg-white text-slate-600 border-slate-200'}`}
          >
            Urgent
          </button>
          <button
            onClick={handleSyncAccounts}
            disabled={syncing || accounts.length === 0}
            className="px-3 py-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 font-semibold flex items-center gap-1.5 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
            Sync Mail
          </button>
          <button
            onClick={() => onOpenCompose(null)}
            className="px-3.5 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold flex items-center gap-1.5"
          >
            <Plus className="w-3.5 h-3.5" />
            Compose
          </button>
        </div>
      </div>

      {/* Main Split View */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 bg-white border border-slate-200 rounded-2xl overflow-hidden min-h-[560px]">
        {/* Left List */}
        <div className="lg:col-span-4 border-r border-slate-200 divide-y divide-slate-100 max-h-[680px] overflow-y-auto">
          {loading ? (
            <div className="p-8 text-center text-xs text-slate-400">Loading emails...</div>
          ) : messages.length === 0 ? (
            <div className="p-10 text-center space-y-2">
              <Mail className="w-8 h-8 text-slate-300 mx-auto" />
              <p className="text-xs text-slate-500 font-medium">No emails in {folder}.</p>
              <p className="text-[11px] text-slate-400">Connect an email account and click Sync Mail or Compose a message.</p>
            </div>
          ) : (
            messages.map(m => {
              const active = selectedMessage?.id === m.id;
              return (
                <div
                  key={m.id}
                  onClick={() => selectMessage(m)}
                  className={`p-3.5 cursor-pointer transition hover:bg-slate-50 ${
                    active ? 'bg-indigo-50/70 border-l-4 border-indigo-600' : m.is_read === 0 ? 'bg-sky-50/30' : ''
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className={`text-xs truncate ${m.is_read === 0 ? 'font-bold text-slate-900' : 'font-semibold text-slate-700'}`}>
                      {m.direction === 'outbound' ? `To: ${JSON.parse(m.to_json || '[]')[0]?.email || 'Draft'}` : (m.from_name || m.from_email)}
                    </span>
                    <div className="flex items-center gap-1 shrink-0">
                      {m.is_urgent === 1 && <Flame className="w-3.5 h-3.5 text-rose-500" />}
                      {m.is_starred === 1 && <Star className="w-3.5 h-3.5 text-amber-500 fill-amber-400" />}
                      {m.has_attachments === 1 && <Paperclip className="w-3 h-3 text-slate-400" />}
                    </div>
                  </div>
                  <div className={`text-xs truncate mt-0.5 ${m.is_read === 0 ? 'font-bold text-slate-900' : 'font-medium text-slate-800'}`}>
                    {m.subject || '(No Subject)'}
                  </div>
                  <p className="text-[11px] text-slate-500 line-clamp-2 mt-0.5">{m.snippet}</p>
                  <div className="flex items-center justify-between mt-1.5 text-[10px] text-slate-400">
                    <span className="truncate">{m.account_email}</span>
                    <div className="flex items-center gap-1.5">
                      {m.ai_category && (
                        <span className="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 font-semibold">{m.ai_category}</span>
                      )}
                      {m.status === 'failed' && (
                        <span className="px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 font-bold">Failed</span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Right Thread & AI Workbench */}
        <div className="lg:col-span-8 flex flex-col max-h-[680px]">
          {!selectedMessage ? (
            <div className="flex-1 flex items-center justify-center text-xs text-slate-400 p-8">
              Select an email to inspect its full thread, attachments, and AI analysis.
            </div>
          ) : (
            <>
              {/* Thread Action Header */}
              <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-slate-900 truncate">{selectedMessage.subject || '(No Subject)'}</h3>
                  <div className="text-[11px] text-slate-500 flex flex-wrap items-center gap-2">
                    <span>Mailbox: {selectedMessage.account_email}</span>
                    {selectedMessage.status === 'failed' && (
                      <span className="text-rose-600 font-semibold">Error: {selectedMessage.error_message}</span>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <button
                    onClick={() => openReply('reply')}
                    className="px-2.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-semibold flex items-center gap-1"
                  >
                    <CornerUpLeft className="w-3.5 h-3.5" /> Reply
                  </button>
                  <button
                    onClick={() => openReply('replyAll')}
                    className="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 font-semibold flex items-center gap-1"
                  >
                    <ReplyAll className="w-3.5 h-3.5" /> Reply All
                  </button>
                  <button
                    onClick={() => openReply('forward')}
                    className="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 font-semibold flex items-center gap-1"
                  >
                    <CornerUpRight className="w-3.5 h-3.5" /> Forward
                  </button>
                  {selectedMessage.folder === 'drafts' && (
                    <button
                      onClick={() => onOpenCompose({
                        draftId: selectedMessage.id,
                        accountId: selectedMessage.account_id,
                        to: JSON.parse(selectedMessage.to_json || '[]').map((x: any) => x.email).join(', '),
                        subject: selectedMessage.subject,
                        bodyHtml: selectedMessage.body_html,
                        bodyText: selectedMessage.body_text,
                        modeLabel: 'Edit Draft'
                      })}
                      className="px-2.5 py-1.5 rounded-lg bg-sky-600 text-white font-semibold"
                    >
                      Edit Draft
                    </button>
                  )}
                  {selectedMessage.status === 'failed' && (
                    <button
                      onClick={async () => {
                        try {
                          await api.retryEmailMessage(selectedMessage.id);
                          onNotify('ok', 'Email retried and sent!');
                          await loadMessages();
                        } catch (err: any) {
                          onNotify('err', err.message);
                        }
                      }}
                      className="px-2.5 py-1.5 rounded-lg bg-amber-500 text-white font-semibold flex items-center gap-1"
                    >
                      <RotateCcw className="w-3.5 h-3.5" /> Retry
                    </button>
                  )}
                  <button
                    onClick={async () => {
                      const next = selectedMessage.is_starred ? 0 : 1;
                      await api.patchEmailMessage(selectedMessage.id, { is_starred: next });
                      await loadMessages();
                    }}
                    className="p-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-100"
                    title="Star / Unstar"
                  >
                    <Star className={`w-3.5 h-3.5 ${selectedMessage.is_starred ? 'text-amber-500 fill-amber-400' : 'text-slate-500'}`} />
                  </button>
                  <button
                    onClick={async () => {
                      const next = selectedMessage.is_urgent ? 0 : 1;
                      await api.patchEmailMessage(selectedMessage.id, { is_urgent: next });
                      await loadMessages();
                    }}
                    className="p-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-100"
                    title="Toggle Urgent"
                  >
                    <AlertTriangle className={`w-3.5 h-3.5 ${selectedMessage.is_urgent ? 'text-rose-600' : 'text-slate-500'}`} />
                  </button>
                  <button
                    onClick={async () => {
                      const next = selectedMessage.is_read ? 0 : 1;
                      await api.patchEmailMessage(selectedMessage.id, { is_read: next });
                      await loadMessages();
                    }}
                    className="p-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-100"
                    title="Toggle Read/Unread"
                  >
                    {selectedMessage.is_read ? <MailOpen className="w-3.5 h-3.5 text-slate-500" /> : <Mail className="w-3.5 h-3.5 text-indigo-600" />}
                  </button>
                  <button
                    onClick={async () => {
                      await api.patchEmailMessage(selectedMessage.id, { folder: 'archive' });
                      await loadMessages();
                    }}
                    className="p-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-100"
                    title="Archive"
                  >
                    <Archive className="w-3.5 h-3.5 text-slate-500" />
                  </button>
                  <button
                    onClick={async () => {
                      await api.deleteEmailMessage(selectedMessage.id);
                      await loadMessages();
                    }}
                    className="p-1.5 rounded-lg border border-slate-200 bg-white hover:text-rose-600"
                    title="Delete"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-4 space-y-4">
                {/* AI Analysis + Thread Actions Strip */}
                <div className="p-3 bg-indigo-50/60 border border-indigo-200 rounded-xl space-y-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-bold text-indigo-950 flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-indigo-600" /> AI Thread Intelligence &amp; Workflow Actions
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        onClick={() => handleAiAnalyze(false)}
                        disabled={analyzingAi}
                        className="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-semibold flex items-center gap-1 disabled:opacity-50"
                      >
                        {analyzingAi ? <Loader2 className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />}
                        Analyze &amp; Summarize
                      </button>
                      <button
                        onClick={() => handleAiAnalyze(true)}
                        disabled={analyzingAi}
                        className="px-2.5 py-1 rounded-lg bg-white border border-indigo-200 hover:bg-indigo-100 text-indigo-800 font-semibold"
                      >
                        Extract Tasks
                      </button>
                      <button
                        onClick={() => handleConvert('lead')}
                        className="px-2.5 py-1 rounded-lg bg-white border border-emerald-200 hover:bg-emerald-50 text-emerald-700 font-semibold flex items-center gap-1"
                      >
                        <UserPlus className="w-3 h-3" /> Save Lead
                      </button>
                      <button
                        onClick={() => handleConvert('task')}
                        className="px-2.5 py-1 rounded-lg bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 font-semibold flex items-center gap-1"
                      >
                        <CheckSquare className="w-3 h-3" /> Create Task
                      </button>
                    </div>
                  </div>

                  {aiAnalysis && (
                    <div className="bg-white rounded-xl p-3 border border-indigo-100 space-y-2">
                      <div className="flex flex-wrap items-center gap-2 text-[11px]">
                        <span className="px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800 font-bold">
                          Category: {aiAnalysis.category}
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-sky-100 text-sky-800 font-bold">
                          Intent: {aiAnalysis.intent}
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 font-bold">
                          Sentiment: {aiAnalysis.sentiment} (Urgency {aiAnalysis.urgencyScore}/10)
                        </span>
                      </div>
                      {aiAnalysis.summary && <p className="text-slate-700">{aiAnalysis.summary}</p>}
                      {aiAnalysis.unansweredQuestions?.length > 0 && (
                        <div className="text-[11px] text-rose-700">
                          <strong>Unanswered Questions:</strong> {aiAnalysis.unansweredQuestions.join(' | ')}
                        </div>
                      )}
                      {aiAnalysis.suggestedNextSteps?.length > 0 && (
                        <div className="text-[11px] text-emerald-800">
                          <strong>Suggested Next Steps:</strong> {aiAnalysis.suggestedNextSteps.join(' • ')}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Threaded Conversation Messages */}
                {loadingThread ? (
                  <div className="text-xs text-slate-400 py-4 text-center">Loading conversation thread...</div>
                ) : (
                  <div className="space-y-3">
                    {threadMessages.map(tm => {
                      const atts = JSON.parse(tm.attachments_json || '[]');
                      return (
                        <div key={tm.id} className="border border-slate-200 rounded-xl p-4 space-y-2.5 bg-white">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs border-b border-slate-100 pb-2">
                            <div>
                              <span className="font-bold text-slate-900">{tm.from_name || tm.from_email}</span>
                              <span className="text-slate-400 ml-1">&lt;{tm.from_email}&gt;</span>
                            </div>
                            <span className="text-[11px] text-slate-400">
                              {new Date(tm.received_at || tm.sent_at || tm.created_at).toLocaleString()}
                            </span>
                          </div>
                          {tm.body_html ? (
                            <div
                              className="text-xs text-slate-800 leading-relaxed prose prose-sm max-w-none overflow-x-auto"
                              dangerouslySetInnerHTML={{ __html: tm.body_html }}
                            />
                          ) : (
                            <pre className="text-xs text-slate-800 whitespace-pre-wrap font-sans">{tm.body_text || tm.snippet}</pre>
                          )}
                          {atts.length > 0 && (
                            <div className="pt-2 border-t border-slate-100 flex flex-wrap gap-2">
                              {atts.map((a: any, i: number) => (
                                <a
                                  key={i}
                                  href={`${getApiBase()}/email/messages/${tm.id}/attachments/${encodeURIComponent(a.attachmentId)}`}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-50 border border-slate-200 hover:bg-indigo-50 text-[11px] text-indigo-700 font-medium"
                                >
                                  <Download className="w-3 h-3" />
                                  {a.filename}
                                </a>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Team Assignment & Internal Notes */}
                <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl space-y-2 text-xs">
                  <div className="font-bold text-slate-800">Internal Team Assignment &amp; Notes</div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <input
                      type="text"
                      value={assignedTo}
                      onChange={e => setAssignedTo(e.target.value)}
                      placeholder="Assign to team member..."
                      className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white"
                    />
                    <input
                      type="text"
                      value={internalNotes}
                      onChange={e => setInternalNotes(e.target.value)}
                      placeholder="Add internal note (not visible to recipient)..."
                      className="sm:col-span-2 px-3 py-1.5 rounded-lg border border-slate-200 bg-white"
                    />
                  </div>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={savingNotes}
                      onClick={handleSaveNotes}
                      className="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-lg font-semibold"
                    >
                      {savingNotes ? 'Saving...' : 'Save Note & Assignee'}
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
