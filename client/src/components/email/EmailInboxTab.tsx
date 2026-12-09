import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CalendarClock,
  CheckSquare,
  ChevronDown,
  CornerUpLeft,
  CornerUpRight,
  Download,
  FileText,
  Flame,
  Inbox,
  Loader2,
  Mail,
  MailOpen,
  MoreHorizontal,
  Paperclip,
  PenSquare,
  RefreshCw,
  ReplyAll,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
  Sparkles,
  Star,
  Trash2,
  UserCheck,
  UserPlus
} from 'lucide-react';
import { api, getApiBase } from '../../api';
import type { EmailAccount, EmailContact, EmailMessage } from '../../types';
import { ConfirmDialog, InfoHint, cleanTextValue } from './emailUiUtils';

interface EmailInboxTabProps {
  accounts: EmailAccount[];
  selectedAccountId: string;
  contacts: EmailContact[];
  onOpenCompose: (draft?: any) => void;
  onRefreshGlobal: () => void;
  onNotify: (type: 'ok' | 'err', msg: string) => void;
}

type FolderId = 'inbox' | 'sent' | 'drafts' | 'scheduled' | 'archive' | 'spam' | 'trash';

const FOLDERS: Array<{ id: FolderId; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'inbox', label: 'Inbox', icon: Inbox },
  { id: 'sent', label: 'Sent', icon: Send },
  { id: 'drafts', label: 'Drafts', icon: FileText },
  { id: 'scheduled', label: 'Scheduled', icon: CalendarClock },
  { id: 'archive', label: 'Archive', icon: Archive },
  { id: 'spam', label: 'Spam', icon: ShieldAlert },
  { id: 'trash', label: 'Trash', icon: Trash2 }
];

export const EmailInboxTab: React.FC<EmailInboxTabProps> = ({
  accounts,
  selectedAccountId,
  onOpenCompose,
  onRefreshGlobal,
  onNotify
}) => {
  const [folder, setFolder] = useState<FolderId>('inbox');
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
  const [aiPanelOpen, setAiPanelOpen] = useState(true);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);

  const [assignedTo, setAssignedTo] = useState('');
  const [internalNotes, setInternalNotes] = useState('');
  const [savingNotes, setSavingNotes] = useState(false);

  const [rescheduleOpen, setRescheduleOpen] = useState(false);
  const [rescheduleValue, setRescheduleValue] = useState('');
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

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
    setMoreMenuOpen(false);
    setAssignedTo(msg.assigned_to || '');
    setInternalNotes(msg.internal_notes || '');
    setNotesOpen(Boolean(msg.assigned_to || msg.internal_notes));

    let parsedExtracted: Record<string, any> = {};
    if (msg.ai_extracted_json) {
      try {
        parsedExtracted = typeof msg.ai_extracted_json === 'string'
          ? JSON.parse(msg.ai_extracted_json)
          : (msg.ai_extracted_json as any);
      } catch {}
    }
    setAiAnalysis(
      msg.ai_summary || msg.ai_category
        ? {
            category: msg.ai_category,
            intent: msg.ai_intent,
            sentiment: msg.ai_sentiment,
            urgencyScore: msg.ai_urgency_score,
            summary: msg.ai_summary,
            ...parsedExtracted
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
      if (targetIds.length === 0) throw new Error('Connect an email account in Settings before syncing.');
      let totalNew = 0;
      for (const id of targetIds) {
        const res = await api.syncEmailAccount(id);
        totalNew += res.synced || 0;
      }
      onNotify('ok', `Synced mailboxes (${totalNew} new message${totalNew === 1 ? '' : 's'}).`);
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
    setAiPanelOpen(true);
    try {
      const analysis = await api.emailAiAnalyze({
        messageId: selectedMessage.id,
        threadId: selectedMessage.thread_id,
        createTasks
      });
      setAiAnalysis(analysis);
      onNotify(
        'ok',
        createTasks
          ? 'Found action items and saved follow-up tasks!'
          : 'Email summary ready!'
      );
      await loadMessages();
    } catch (err: any) {
      onNotify('err', err.message || 'AI assistant could not analyze this email.');
    } finally {
      setAnalyzingAi(false);
    }
  };

  const handleSaveNotes = async () => {
    if (!selectedMessage) return;
    setSavingNotes(true);
    try {
      await api.patchEmailMessage(selectedMessage.id, { assigned_to: assignedTo, internal_notes: internalNotes });
      onNotify('ok', 'Team assignment and internal notes saved.');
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
      onNotify(
        'ok',
        target === 'task'
          ? 'Follow-up task created and linked to this email.'
          : 'Sender added to your Contacts!'
      );
      onRefreshGlobal();
    } catch (err: any) {
      onNotify('err', err.message || 'Action failed');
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

  const handleDeleteSelected = async () => {
    if (!selectedMessage) return;
    const isPermanent = folder === 'trash' || folder === 'drafts' || folder === 'scheduled';
    await api.deleteEmailMessage(selectedMessage.id, isPermanent);
    setConfirmDeleteOpen(false);
    onNotify('ok', isPermanent ? 'Email permanently deleted.' : 'Moved email to Trash.');
    await loadMessages();
  };

  const currentFolderMeta = FOLDERS.find(f => f.id === folder) || FOLDERS[0];

  return (
    <div className="space-y-4">
      {/* Top Essential Action Bar */}
      <div className="bg-white border border-slate-200 rounded-2xl p-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[220px]">
          {/* Mobile Folder Dropdown */}
          <div className="lg:hidden relative">
            <select
              aria-label="Select folder"
              value={folder}
              onChange={e => setFolder(e.target.value as FolderId)}
              className="pl-3 pr-7 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold text-slate-800"
            >
              {FOLDERS.map(f => (
                <option key={f.id} value={f.id}>{f.label}</option>
              ))}
            </select>
          </div>

          <div className="relative flex-1 max-w-sm">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
            <input
              type="text"
              value={search}
              onChange={e => setSearch(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && loadMessages()}
              placeholder="Search sender, subject, or message..."
              aria-label="Search emails"
              className="w-full pl-8 pr-3 py-2 rounded-xl border border-slate-200 text-xs outline-none focus:border-indigo-500"
            />
          </div>

          <div className="flex items-center gap-1.5 text-xs">
            <button
              type="button"
              onClick={() => setOnlyUnread(v => !v)}
              className={`px-2.5 py-1.5 rounded-xl border font-semibold transition ${
                onlyUnread ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
              }`}
            >
              Unread
            </button>
            <button
              type="button"
              onClick={() => setOnlyStarred(v => !v)}
              className={`px-2.5 py-1.5 rounded-xl border font-semibold transition ${
                onlyStarred ? 'bg-amber-500 text-white border-amber-500' : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
              }`}
            >
              Starred
            </button>
            <button
              type="button"
              onClick={() => setOnlyUrgent(v => !v)}
              className={`px-2.5 py-1.5 rounded-xl border font-semibold transition ${
                onlyUrgent ? 'bg-rose-600 text-white border-rose-600' : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
              }`}
            >
              Urgent
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <button
            type="button"
            onClick={loadMessages}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 font-semibold text-slate-700 flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            type="button"
            onClick={handleSyncAccounts}
            disabled={syncing || accounts.length === 0}
            title={accounts.length === 0 ? 'Connect an email account in Settings first' : 'Check connected accounts for new emails'}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 font-semibold text-slate-700 flex items-center gap-1.5 disabled:opacity-50"
          >
            <RotateCcw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
            Sync
          </button>
          <button
            type="button"
            onClick={() => onOpenCompose(null)}
            className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold flex items-center gap-1.5"
          >
            <PenSquare className="w-3.5 h-3.5" />
            Compose
          </button>
        </div>
      </div>

      {/* Main Mailbox Layout: Folder Sidebar + Email List + Reading Panel + Separated AI Assistant */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Folder Sidebar (Desktop) */}
        <aside
          aria-label="Mailbox folders"
          className="hidden lg:flex lg:col-span-2 bg-white border border-slate-200 rounded-2xl p-2.5 flex-col gap-1 self-start"
        >
          <div className="px-2.5 py-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-400">
            Folders
          </div>
          {FOLDERS.map(f => {
            const Icon = f.icon;
            const active = folder === f.id;
            return (
              <button
                key={f.id}
                type="button"
                onClick={() => setFolder(f.id)}
                className={`w-full px-3 py-2 rounded-xl text-xs font-semibold flex items-center gap-2.5 transition ${
                  active
                    ? 'bg-indigo-50 text-indigo-700'
                    : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                }`}
              >
                <Icon className={`w-4 h-4 ${active ? 'text-indigo-600' : 'text-slate-400'}`} />
                <span>{f.label}</span>
              </button>
            );
          })}
        </aside>

        {/* Message List */}
        <div className="lg:col-span-4 bg-white border border-slate-200 rounded-2xl overflow-hidden flex flex-col max-h-[700px]">
          <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between bg-slate-50/70">
            <span className="text-xs font-bold text-slate-800">{currentFolderMeta.label}</span>
            <span className="text-[11px] text-slate-500">{messages.length} email{messages.length === 1 ? '' : 's'}</span>
          </div>

          <div className="divide-y divide-slate-100 overflow-y-auto flex-1">
            {loading ? (
              <div className="p-8 text-center text-xs text-slate-400">Loading emails...</div>
            ) : messages.length === 0 ? (
              <div className="p-8 text-center space-y-2.5">
                <Mail className="w-8 h-8 text-slate-300 mx-auto" />
                <p className="text-xs font-semibold text-slate-700">No emails in {currentFolderMeta.label}</p>
                <p className="text-[11px] text-slate-500 leading-relaxed">
                  {folder === 'inbox'
                    ? 'Click Sync to check for new messages, or click Compose to write a new email.'
                    : `Emails in your ${currentFolderMeta.label.toLowerCase()} folder will appear here.`}
                </p>
              </div>
            ) : (
              messages.map(m => {
                const active = selectedMessage?.id === m.id;
                const toList = (() => {
                  try {
                    return JSON.parse(m.to_json || '[]');
                  } catch {
                    return [];
                  }
                })();
                const senderOrRecipient =
                  m.direction === 'outbound'
                    ? `To: ${toList[0]?.email || 'Draft'}`
                    : (cleanTextValue(m.from_name) || m.from_email || 'Unknown Sender');

                return (
                  <div
                    key={m.id}
                    onClick={() => selectMessage(m)}
                    className={`p-3.5 cursor-pointer transition hover:bg-slate-50 ${
                      active
                        ? 'bg-indigo-50/60 border-l-4 border-indigo-600'
                        : m.is_read === 0
                          ? 'bg-sky-50/30'
                          : ''
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className={`text-xs truncate ${m.is_read === 0 ? 'font-bold text-slate-900' : 'font-semibold text-slate-700'}`}>
                        {senderOrRecipient}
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
                      <span className="truncate">{cleanTextValue(m.account_label) || m.account_email}</span>
                      <div className="flex items-center gap-1.5">
                        {m.scheduled_at && folder === 'scheduled' && (
                          <span className="px-1.5 py-0.5 rounded bg-sky-50 text-sky-700 font-semibold">
                            {new Date(m.scheduled_at).toLocaleDateString()}
                          </span>
                        )}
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
        </div>

        {/* Clean Reading Panel + Separated AI Assistant Panel */}
        <div className="lg:col-span-6 space-y-4">
          {/* Reading Panel */}
          <div className="bg-white border border-slate-200 rounded-2xl flex flex-col max-h-[700px] overflow-hidden">
            {!selectedMessage ? (
              <div className="p-12 text-center space-y-2">
                <MailOpen className="w-9 h-9 text-slate-300 mx-auto" />
                <div className="text-sm font-semibold text-slate-700">Select an email to read</div>
                <p className="text-xs text-slate-500">
                  Choose a conversation on the left to read messages, reply, download attachments, or use AI assistance.
                </p>
              </div>
            ) : (
              <>
                {/* Clean Reading Header */}
                <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <h3 className="text-sm font-bold text-slate-900 break-words">
                      {selectedMessage.subject || '(No Subject)'}
                    </h3>
                    <div className="text-[11px] text-slate-500 flex flex-wrap items-center gap-2 mt-0.5">
                      <span>Account: {cleanTextValue(selectedMessage.account_label) || selectedMessage.account_email || 'Default'}</span>
                      {selectedMessage.scheduled_at && selectedMessage.folder === 'scheduled' && (
                        <span className="px-2 py-0.5 rounded-full bg-sky-100 text-sky-800 font-semibold">
                          Scheduled: {new Date(selectedMessage.scheduled_at).toLocaleString()}
                        </span>
                      )}
                      {selectedMessage.status === 'failed' && (
                        <span className="text-rose-600 font-semibold">Error: {selectedMessage.error_message}</span>
                      )}
                    </div>
                  </div>

                  {/* Primary Reading Actions */}
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <button
                      type="button"
                      onClick={() => openReply('reply')}
                      className="px-2.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-semibold flex items-center gap-1"
                    >
                      <CornerUpLeft className="w-3.5 h-3.5" /> Reply
                    </button>
                    <button
                      type="button"
                      onClick={() => openReply('replyAll')}
                      className="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 font-semibold flex items-center gap-1"
                    >
                      <ReplyAll className="w-3.5 h-3.5" /> Reply All
                    </button>
                    <button
                      type="button"
                      onClick={() => openReply('forward')}
                      className="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 font-semibold flex items-center gap-1"
                    >
                      <CornerUpRight className="w-3.5 h-3.5" /> Forward
                    </button>

                    {selectedMessage.folder === 'drafts' && (
                      <button
                        type="button"
                        onClick={() => onOpenCompose({
                          draftId: selectedMessage.id,
                          accountId: selectedMessage.account_id,
                          to: JSON.parse(selectedMessage.to_json || '[]').map((x: any) => x.email).join(', '),
                          subject: selectedMessage.subject,
                          bodyHtml: selectedMessage.body_html,
                          bodyText: selectedMessage.body_text,
                          modeLabel: 'Edit Draft'
                        })}
                        className="px-2.5 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white font-semibold"
                      >
                        Edit Draft
                      </button>
                    )}

                    {selectedMessage.folder === 'scheduled' && (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            const dt = selectedMessage.scheduled_at ? new Date(selectedMessage.scheduled_at) : new Date(Date.now() + 3600000);
                            setRescheduleValue(new Date(dt.getTime() - dt.getTimezoneOffset() * 60000).toISOString().slice(0, 16));
                            setRescheduleOpen(true);
                          }}
                          className="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 font-semibold"
                        >
                          Reschedule
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            await api.retryEmailMessage(selectedMessage.id);
                            onNotify('ok', 'Scheduled email sent now.');
                            await loadMessages();
                          }}
                          className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-semibold"
                        >
                          Send Now
                        </button>
                      </>
                    )}

                    {selectedMessage.status === 'failed' && (
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await api.retryEmailMessage(selectedMessage.id);
                            onNotify('ok', 'Email retried and sent!');
                            await loadMessages();
                          } catch (err: any) {
                            onNotify('err', err.message);
                          }
                        }}
                        className="px-2.5 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-white font-semibold flex items-center gap-1"
                      >
                        <RotateCcw className="w-3.5 h-3.5" /> Retry Send
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => setAiPanelOpen(v => !v)}
                      className={`px-2.5 py-1.5 rounded-lg border font-semibold flex items-center gap-1 ${
                        aiPanelOpen
                          ? 'bg-indigo-50 border-indigo-200 text-indigo-700'
                          : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-100'
                      }`}
                      title="Show or hide AI Assistant panel"
                    >
                      <Sparkles className="w-3.5 h-3.5" /> AI
                    </button>

                    {/* Secondary More Actions Menu */}
                    <div className="relative">
                      <button
                        type="button"
                        onClick={() => setMoreMenuOpen(v => !v)}
                        aria-label="More email actions"
                        className="px-2 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-slate-600 flex items-center gap-1"
                      >
                        <MoreHorizontal className="w-3.5 h-3.5" />
                        <ChevronDown className="w-3 h-3" />
                      </button>
                      {moreMenuOpen && (
                        <div className="absolute right-0 mt-1 w-48 bg-white border border-slate-200 rounded-xl shadow-lg py-1 z-30 text-xs">
                          <button
                            type="button"
                            onClick={async () => {
                              setMoreMenuOpen(false);
                              await api.patchEmailMessage(selectedMessage.id, { is_starred: selectedMessage.is_starred ? 0 : 1 });
                              await loadMessages();
                            }}
                            className="w-full px-3 py-2 text-left hover:bg-slate-50 flex items-center gap-2 text-slate-700"
                          >
                            <Star className="w-3.5 h-3.5 text-amber-500" />
                            {selectedMessage.is_starred ? 'Remove Star' : 'Star Email'}
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              setMoreMenuOpen(false);
                              await api.patchEmailMessage(selectedMessage.id, { is_read: selectedMessage.is_read ? 0 : 1 });
                              await loadMessages();
                            }}
                            className="w-full px-3 py-2 text-left hover:bg-slate-50 flex items-center gap-2 text-slate-700"
                          >
                            {selectedMessage.is_read ? <Mail className="w-3.5 h-3.5" /> : <MailOpen className="w-3.5 h-3.5" />}
                            {selectedMessage.is_read ? 'Mark as Unread' : 'Mark as Read'}
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              setMoreMenuOpen(false);
                              await api.patchEmailMessage(selectedMessage.id, { is_urgent: selectedMessage.is_urgent ? 0 : 1 });
                              await loadMessages();
                            }}
                            className="w-full px-3 py-2 text-left hover:bg-slate-50 flex items-center gap-2 text-slate-700"
                          >
                            <AlertTriangle className="w-3.5 h-3.5 text-rose-500" />
                            {selectedMessage.is_urgent ? 'Remove Urgent Flag' : 'Mark as Urgent'}
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              setMoreMenuOpen(false);
                              await api.patchEmailMessage(selectedMessage.id, { folder: 'archive' });
                              onNotify('ok', 'Email archived.');
                              await loadMessages();
                            }}
                            className="w-full px-3 py-2 text-left hover:bg-slate-50 flex items-center gap-2 text-slate-700"
                          >
                            <Archive className="w-3.5 h-3.5" /> Archive Email
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              setMoreMenuOpen(false);
                              await api.patchEmailMessage(selectedMessage.id, { folder: 'spam' });
                              onNotify('ok', 'Moved to Spam.');
                              await loadMessages();
                            }}
                            className="w-full px-3 py-2 text-left hover:bg-slate-50 flex items-center gap-2 text-slate-700"
                          >
                            <ShieldAlert className="w-3.5 h-3.5" /> Mark as Spam
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setMoreMenuOpen(false);
                              setNotesOpen(v => !v);
                            }}
                            className="w-full px-3 py-2 text-left hover:bg-slate-50 flex items-center gap-2 text-slate-700"
                          >
                            <UserCheck className="w-3.5 h-3.5" /> Team Notes &amp; Assignee
                          </button>
                          <div className="my-1 border-t border-slate-100" />
                          <button
                            type="button"
                            onClick={() => {
                              setMoreMenuOpen(false);
                              if (folder === 'trash' || folder === 'drafts' || folder === 'scheduled') {
                                setConfirmDeleteOpen(true);
                              } else {
                                handleDeleteSelected();
                              }
                            }}
                            className="w-full px-3 py-2 text-left hover:bg-rose-50 flex items-center gap-2 text-rose-600 font-semibold"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            {folder === 'trash' ? 'Delete Forever' : 'Move to Trash'}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                {/* Thread Body */}
                <div className="flex-1 overflow-y-auto p-4 space-y-3">
                  {loadingThread ? (
                    <div className="text-xs text-slate-400 py-6 text-center">Loading conversation thread...</div>
                  ) : (
                    threadMessages.map(tm => {
                      const atts = JSON.parse(tm.attachments_json || '[]');
                      return (
                        <div key={tm.id} className="border border-slate-200 rounded-xl p-4 space-y-2.5 bg-white">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs border-b border-slate-100 pb-2">
                            <div>
                              <span className="font-bold text-slate-900">{cleanTextValue(tm.from_name) || tm.from_email}</span>
                              {tm.from_email && <span className="text-slate-400 ml-1">&lt;{tm.from_email}&gt;</span>}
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
                    })
                  )}

                  {/* Collapsible Team Assignment & Internal Notes */}
                  {notesOpen && (
                    <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl space-y-2.5 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-slate-800">Internal Team Assignment &amp; Notes</span>
                        <span className="text-[10px] text-slate-400">Private — never sent to recipient</span>
                      </div>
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
                          placeholder="Add an internal note..."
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
                  )}
                </div>
              </>
            )}
          </div>

          {/* Clearly Separated AI Assistant Panel */}
          {selectedMessage && aiPanelOpen && (
            <section
              aria-label="AI Email Assistant"
              className="bg-indigo-50/50 border border-indigo-200 rounded-2xl p-4 space-y-3 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h4 className="font-bold text-indigo-950 flex items-center gap-1.5 text-sm">
                    <Sparkles className="w-4 h-4 text-indigo-600" /> AI Email Assistant
                  </h4>
                  <p className="text-[11px] text-indigo-800/80">
                    Get quick help understanding this email thread and turning it into contacts or tasks.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => openReply('reply')}
                  className="px-3 py-1.5 rounded-xl bg-white border border-indigo-200 hover:bg-indigo-100 text-indigo-800 font-semibold"
                >
                  Draft Reply
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => handleAiAnalyze(false)}
                  disabled={analyzingAi}
                  className="p-3 rounded-xl bg-white border border-indigo-200 hover:border-indigo-400 text-left transition disabled:opacity-50 space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-indigo-950 flex items-center gap-1.5">
                      {analyzingAi ? <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-600" /> : <Sparkles className="w-3.5 h-3.5 text-indigo-600" />}
                      Summarize Email
                    </span>
                    <InfoHint text="Creates a short plain-language summary, detects intent and urgency, and spots unanswered questions." />
                  </div>
                  <p className="text-[11px] text-slate-500">Get a quick summary and key points from this thread.</p>
                </button>

                <button
                  type="button"
                  onClick={() => handleAiAnalyze(true)}
                  disabled={analyzingAi}
                  className="p-3 rounded-xl bg-white border border-indigo-200 hover:border-indigo-400 text-left transition disabled:opacity-50 space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-indigo-950 flex items-center gap-1.5">
                      <CheckSquare className="w-3.5 h-3.5 text-indigo-600" />
                      Find Action Items
                    </span>
                    <InfoHint text="Scans the email conversation for commitments and saves follow-up tasks automatically." />
                  </div>
                  <p className="text-[11px] text-slate-500">Identify next steps and save them as follow-up tasks.</p>
                </button>

                <button
                  type="button"
                  onClick={() => handleConvert('lead')}
                  className="p-3 rounded-xl bg-white border border-slate-200 hover:border-emerald-300 text-left transition space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-slate-900 flex items-center gap-1.5">
                      <UserPlus className="w-3.5 h-3.5 text-emerald-600" />
                      Add Sender to Contacts
                    </span>
                    <InfoHint text="Saves the sender's email and name into your Contacts list as an interested lead." />
                  </div>
                  <p className="text-[11px] text-slate-500">Save this sender into your Contacts CRM.</p>
                </button>

                <button
                  type="button"
                  onClick={() => handleConvert('task')}
                  className="p-3 rounded-xl bg-white border border-slate-200 hover:border-sky-300 text-left transition space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-slate-900 flex items-center gap-1.5">
                      <CheckSquare className="w-3.5 h-3.5 text-sky-600" />
                      Create Follow-up Task
                    </span>
                    <InfoHint text="Creates a reminder task linked to this email thread inside Automations -> Follow-up Tasks." />
                  </div>
                  <p className="text-[11px] text-slate-500">Add a reminder to follow up on this email later.</p>
                </button>
              </div>

              {aiAnalysis && (
                <div className="bg-white rounded-xl p-3.5 border border-indigo-200 space-y-2">
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    {aiAnalysis.category && (
                      <span className="px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800 font-bold">
                        Topic: {aiAnalysis.category}
                      </span>
                    )}
                    {aiAnalysis.intent && (
                      <span className="px-2 py-0.5 rounded-full bg-sky-100 text-sky-800 font-bold">
                        Intent: {aiAnalysis.intent}
                      </span>
                    )}
                    {aiAnalysis.sentiment && (
                      <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 font-bold">
                        Tone: {aiAnalysis.sentiment} (Urgency {aiAnalysis.urgencyScore ?? 5}/10)
                      </span>
                    )}
                  </div>
                  {aiAnalysis.summary && <p className="text-slate-700 leading-relaxed">{aiAnalysis.summary}</p>}
                  {aiAnalysis.unansweredQuestions?.length > 0 && (
                    <div className="text-[11px] text-rose-700 bg-rose-50 rounded-lg p-2">
                      <strong>Questions to answer:</strong> {aiAnalysis.unansweredQuestions.join(' | ')}
                    </div>
                  )}
                  {aiAnalysis.suggestedNextSteps?.length > 0 && (
                    <div className="text-[11px] text-emerald-800 bg-emerald-50 rounded-lg p-2">
                      <strong>Suggested next steps:</strong> {aiAnalysis.suggestedNextSteps.join(' • ')}
                    </div>
                  )}
                </div>
              )}
            </section>
          )}
        </div>
      </div>

      {/* Reschedule Scheduled Email Modal */}
      {rescheduleOpen && selectedMessage && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="bg-white border border-slate-200 rounded-2xl w-full max-w-sm p-5 space-y-4 text-xs">
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <span className="font-bold text-sm text-slate-900">Reschedule Email</span>
              <button type="button" onClick={() => setRescheduleOpen(false)}>✕</button>
            </div>
            <div>
              <label className="font-semibold text-slate-700 block mb-1">New send date &amp; time</label>
              <input
                type="datetime-local"
                value={rescheduleValue}
                onChange={e => setRescheduleValue(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setRescheduleOpen(false)} className="px-3 py-1.5 rounded-xl border border-slate-200 font-semibold">
                Cancel
              </button>
              <button
                type="button"
                onClick={async () => {
                  if (!rescheduleValue) return;
                  await api.patchEmailMessage(selectedMessage.id, { scheduled_at: new Date(rescheduleValue).toISOString() });
                  setRescheduleOpen(false);
                  onNotify('ok', 'Email rescheduled.');
                  await loadMessages();
                }}
                className="px-3.5 py-1.5 rounded-xl bg-indigo-600 text-white font-bold"
              >
                Save New Time
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation Dialog for Permanent Delete */}
      <ConfirmDialog
        open={confirmDeleteOpen}
        title="Delete this email permanently?"
        description="This email will be removed permanently and cannot be recovered."
        confirmLabel="Delete Forever"
        tone="danger"
        onConfirm={handleDeleteSelected}
        onCancel={() => setConfirmDeleteOpen(false)}
      />
    </div>
  );
};
