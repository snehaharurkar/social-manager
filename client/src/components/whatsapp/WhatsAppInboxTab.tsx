import React, { useEffect, useRef, useState } from 'react';
import {
  Bot,
  Check,
  CheckCheck,
  Clock,
  FileText,
  Image as ImageIcon,
  Loader2,
  MessageSquare,
  Paperclip,
  PauseCircle,
  PlayCircle,
  Search,
  Send,
  Sparkles,
  Star,
  StickyNote,
  UserCheck,
  Video,
  XCircle
} from 'lucide-react';
import { api, resolveMediaUrl } from '../../api';
import type { WhatsAppAccount, WhatsAppContact, WhatsAppMessage } from '../../types';

interface WhatsAppInboxTabProps {
  accounts: WhatsAppAccount[];
  selectedAccountId: string;
  onNotify: (type: 'ok' | 'err', text: string) => void;
}

export const WhatsAppInboxTab: React.FC<WhatsAppInboxTabProps> = ({
  accounts,
  selectedAccountId,
  onNotify
}) => {
  const [conversations, setConversations] = useState<WhatsAppContact[]>([]);
  const [filter, setFilter] = useState<'all' | 'unread' | 'pending' | 'resolved' | 'assigned' | 'important'>('all');
  const [search, setSearch] = useState('');
  const [loadingList, setLoadingList] = useState(true);

  const [selectedContactId, setSelectedContactId] = useState<number | null>(null);
  const [activeContact, setActiveContact] = useState<WhatsAppContact | null>(null);
  const [messages, setMessages] = useState<WhatsAppMessage[]>([]);
  const [notes, setNotes] = useState<any[]>([]);
  const [loadingChat, setLoadingChat] = useState(false);

  const [replyText, setReplyText] = useState('');
  const [pauseAiOnSend, setPauseAiOnSend] = useState(false);
  const [sending, setSending] = useState(false);
  const [attachment, setAttachment] = useState<{ url: string; type: 'image' | 'video' | 'document'; filename: string } | null>(null);
  const [uploading, setUploading] = useState(false);

  const [suggestions, setSuggestions] = useState<Array<{ label: string; text: string }>>([]);
  const [suggesting, setSuggesting] = useState(false);
  const [qualifying, setQualifying] = useState(false);

  const [noteInput, setNoteInput] = useState('');
  const [tagsInput, setTagsInput] = useState('');
  const [ownerInput, setOwnerInput] = useState('');

  const endRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const loadConversations = async (silent = false) => {
    if (!silent) setLoadingList(true);
    try {
      const list = await api.getWhatsAppConversations({
        accountId: selectedAccountId,
        filter,
        search
      });
      setConversations(list);
      if (list.length > 0 && !selectedContactId) {
        setSelectedContactId(list[0].id);
      }
    } catch (err: any) {
      if (!silent) onNotify('err', err.message);
    } finally {
      if (!silent) setLoadingList(false);
    }
  };

  const loadDetail = async (id: number) => {
    setLoadingChat(true);
    try {
      const res = await api.getWhatsAppConversationDetail(id);
      setActiveContact(res.contact);
      setMessages(res.messages || []);
      setNotes(res.notes || []);
      setTagsInput(res.contact?.tags || '');
      setOwnerInput(res.contact?.assigned_to || '');
      setSuggestions([]);
    } catch (err: any) {
      onNotify('err', err.message);
    } finally {
      setLoadingChat(false);
    }
  };

  useEffect(() => {
    loadConversations();
  }, [selectedAccountId, filter, search]);

  useEffect(() => {
    if (selectedContactId) {
      loadDetail(selectedContactId);
    } else {
      setActiveContact(null);
      setMessages([]);
      setNotes([]);
    }
  }, [selectedContactId]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    try {
      const up = await api.uploadMedia(file);
      const mime = up.mimeType || file.type || '';
      const msgType = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : 'document';
      setAttachment({ url: up.url, type: msgType, filename: file.name });
    } catch (err: any) {
      onNotify('err', `Attachment upload failed: ${err.message}`);
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeContact || (!replyText.trim() && !attachment)) return;
    setSending(true);
    try {
      await api.sendRichWhatsAppMessage({
        accountId: activeContact.account_id,
        phone_number: activeContact.phone_number,
        message: replyText.trim(),
        message_type: attachment ? attachment.type : 'text',
        media_url: attachment?.url || null,
        media_filename: attachment?.filename || null,
        pause_ai: pauseAiOnSend
      });
      setReplyText('');
      setAttachment(null);
      await loadDetail(activeContact.id);
      await loadConversations(true);
    } catch (err: any) {
      onNotify('err', err.message);
    } finally {
      setSending(false);
    }
  };

  const handlePatchState = async (patch: Record<string, any>) => {
    if (!activeContact) return;
    try {
      const updated = await api.patchWhatsAppConversationState(activeContact.id, patch);
      setActiveContact(updated);
      await loadConversations(true);
    } catch (err: any) {
      onNotify('err', err.message);
    }
  };

  const handleAddNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeContact || !noteInput.trim()) return;
    try {
      const note = await api.addWhatsAppNote(activeContact.id, noteInput.trim());
      setNotes((prev) => [note, ...prev]);
      setNoteInput('');
    } catch (err: any) {
      onNotify('err', err.message);
    }
  };

  const handleSuggestReply = async () => {
    if (!activeContact) return;
    setSuggesting(true);
    try {
      const res = await api.suggestWhatsAppReply(activeContact.id);
      setSuggestions(res.suggestions || []);
    } catch (err: any) {
      onNotify('err', err.message);
    } finally {
      setSuggesting(false);
    }
  };

  const handleQualifyLead = async () => {
    if (!activeContact) return;
    setQualifying(true);
    try {
      const res = await api.qualifyWhatsAppLead(activeContact.id);
      setActiveContact(res.contact);
      setTagsInput(res.contact?.tags || '');
      onNotify('ok', `Lead qualified as ${res.qualification.lead_quality.toUpperCase()} (${res.qualification.lead_score}/100)`);
      await loadConversations(true);
    } catch (err: any) {
      onNotify('err', err.message);
    } finally {
      setQualifying(false);
    }
  };

  const renderDeliveryIcon = (m: WhatsAppMessage) => {
    if (m.direction !== 'outbound') return null;
    if (m.status === 'read') return <CheckCheck className="w-3.5 h-3.5 text-sky-400" />;
    if (m.status === 'delivered') return <CheckCheck className="w-3.5 h-3.5 text-emerald-200" />;
    if (m.status === 'failed') return <XCircle className="w-3.5 h-3.5 text-rose-300" />;
    return <Check className="w-3.5 h-3.5 text-emerald-200" />;
  };

  return (
    <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-xs grid grid-cols-1 lg:grid-cols-12 min-h-[650px]">
      {/* LEFT COLUMN: Conversation List */}
      <div className="lg:col-span-3 border-r border-slate-200 flex flex-col bg-slate-50/40">
        <div className="p-3 border-b border-slate-200 space-y-2.5 bg-white">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name, phone, message..."
              className="w-full pl-8 pr-3 py-1.5 text-xs border border-slate-200 rounded-xl focus:outline-none focus:border-emerald-500"
            />
          </div>
          <div className="flex flex-wrap gap-1">
            {(['all', 'unread', 'pending', 'resolved', 'assigned', 'important'] as const).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setFilter(f)}
                className={`px-2 py-1 rounded-lg text-[10px] font-semibold capitalize transition-all ${
                  filter === f
                    ? 'bg-emerald-600 text-white'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                {f}
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
          {loadingList ? (
            <div className="p-8 text-center text-xs text-slate-400 flex items-center justify-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" /> Loading conversations...
            </div>
          ) : conversations.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-400 space-y-2">
              <MessageSquare className="w-6 h-6 mx-auto text-slate-300" />
              <p>No conversations match your filter.</p>
            </div>
          ) : (
            conversations.map((c) => {
              const selected = c.id === selectedContactId;
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setSelectedContactId(c.id)}
                  className={`w-full text-left p-3 transition-all hover:bg-emerald-50/40 ${
                    selected ? 'bg-emerald-50/90 border-l-4 border-emerald-600' : ''
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="font-bold text-xs text-slate-900 truncate">{c.name || c.phone_number}</span>
                        {c.is_important === 1 && <Star className="w-3 h-3 text-amber-500 fill-amber-400 shrink-0" />}
                      </div>
                      <p className="text-[10px] text-slate-500 font-mono">+{c.phone_number}</p>
                    </div>
                    <div className="flex flex-col items-end gap-1 shrink-0">
                      {(c.unread_count || 0) > 0 && (
                        <span className="px-1.5 py-0.5 rounded-full text-[9px] font-bold bg-emerald-600 text-white">
                          {c.unread_count}
                        </span>
                      )}
                      <span className={`px-1.5 py-0.5 rounded-full text-[9px] font-semibold ${
                        c.conversation_status === 'resolved'
                          ? 'bg-slate-200 text-slate-600'
                          : c.status === 'escalated'
                            ? 'bg-amber-100 text-amber-800'
                            : 'bg-emerald-100 text-emerald-800'
                      }`}>
                        {c.conversation_status === 'resolved' ? 'Resolved' : c.status}
                      </span>
                    </div>
                  </div>
                  <p className="text-[11px] text-slate-600 truncate mt-1.5">{c.last_message || 'No messages yet'}</p>
                  {c.account_name && (
                    <p className="text-[9px] text-slate-400 mt-1 truncate">via {c.account_name}</p>
                  )}
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* MIDDLE COLUMN: Active Chat */}
      <div className="lg:col-span-6 border-r border-slate-200 flex flex-col bg-[#efeae2]/35">
        {activeContact ? (
          <>
            {/* Chat Topbar */}
            <div className="px-4 py-3 bg-white border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-bold text-slate-900 truncate">{activeContact.name || activeContact.phone_number}</h3>
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                    activeContact.within_24h_window
                      ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                      : 'bg-amber-50 text-amber-700 border border-amber-200'
                  }`}>
                    {activeContact.within_24h_window ? '24h Window Open' : 'Template Required (>24h)'}
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 font-mono">
                  +{activeContact.phone_number}
                  {accounts.find((a) => a.id === activeContact.account_id) && (
                    <span className="font-sans text-slate-400"> · Account: {accounts.find((a) => a.id === activeContact.account_id)?.account_name}</span>
                  )}
                </p>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => handlePatchState({ is_important: activeContact.is_important ? 0 : 1 })}
                  title="Mark Important"
                  className={`p-1.5 rounded-lg border text-xs ${activeContact.is_important ? 'bg-amber-50 border-amber-200 text-amber-600' : 'bg-white border-slate-200 text-slate-400'}`}
                >
                  <Star className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => handlePatchState({ ai_paused: !activeContact.ai_paused })}
                  className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-semibold flex items-center gap-1 ${
                    activeContact.ai_paused
                      ? 'bg-amber-50 border-amber-200 text-amber-800'
                      : 'bg-emerald-50 border-emerald-200 text-emerald-700'
                  }`}
                >
                  {activeContact.ai_paused ? <PlayCircle className="w-3.5 h-3.5" /> : <PauseCircle className="w-3.5 h-3.5" />}
                  {activeContact.ai_paused ? 'Resume AI' : 'AI Active'}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    handlePatchState({
                      conversation_status: activeContact.conversation_status === 'resolved' ? 'open' : 'resolved'
                    })
                  }
                  className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold border ${
                    activeContact.conversation_status === 'resolved'
                      ? 'bg-slate-100 border-slate-300 text-slate-700'
                      : 'bg-indigo-50 border-indigo-200 text-indigo-700'
                  }`}
                >
                  {activeContact.conversation_status === 'resolved' ? 'Reopen' : 'Resolve'}
                </button>
              </div>
            </div>

            {/* Message Thread */}
            <div className="flex-1 overflow-y-auto p-4 space-y-3 max-h-[460px]">
              {loadingChat ? (
                <div className="p-8 text-center text-xs text-slate-400">Loading thread...</div>
              ) : messages.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-400">No messages in this conversation yet.</div>
              ) : (
                messages.map((m) => {
                  const isOut = m.direction === 'outbound';
                  return (
                    <div key={m.id} className={`flex ${isOut ? 'justify-end' : 'justify-start'}`}>
                      <div
                        className={`max-w-[78%] rounded-2xl px-3.5 py-2.5 text-xs shadow-2xs space-y-1.5 ${
                          isOut ? 'bg-emerald-700 text-white rounded-br-xs' : 'bg-white text-slate-800 border border-slate-200 rounded-bl-xs'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 text-[10px] opacity-80">
                          <span className="font-semibold flex items-center gap-1">
                            {m.ai_generated ? <Bot className="w-3 h-3" /> : null}
                            {m.sender_name || (isOut ? 'Business' : activeContact.name || 'Customer')}
                          </span>
                          {m.template_name && <span className="px-1.5 py-0.2 rounded bg-black/15 text-[9px]">Tpl: {m.template_name}</span>}
                        </div>

                        {m.media_url && m.message_type === 'image' && (
                          <img src={resolveMediaUrl(m.media_url)} alt="attachment" className="max-h-48 rounded-xl border border-black/10" />
                        )}
                        {m.media_url && m.message_type === 'video' && (
                          <video src={resolveMediaUrl(m.media_url)} controls className="max-h-48 rounded-xl" />
                        )}
                        {m.media_url && m.message_type === 'document' && (
                          <a href={resolveMediaUrl(m.media_url)} target="_blank" rel="noreferrer" className="flex items-center gap-1.5 underline text-[11px]">
                            <FileText className="w-3.5 h-3.5" /> {m.media_filename || 'Document Attachment'}
                          </a>
                        )}

                        <p className="whitespace-pre-wrap leading-relaxed">{m.message_text}</p>

                        {m.delivery_error && (
                          <p className="text-[10px] bg-rose-500/20 text-rose-100 px-2 py-0.5 rounded">Error: {m.delivery_error}</p>
                        )}

                        <div className="flex items-center justify-end gap-1.5 text-[9px] opacity-75">
                          <Clock className="w-2.5 h-2.5" />
                          <span>{new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                          {renderDeliveryIcon(m)}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
              <div ref={endRef} />
            </div>

            {/* AI Reply Suggestions Bar */}
            {suggestions.length > 0 && (
              <div className="px-4 py-2 bg-indigo-50/70 border-t border-indigo-100 flex flex-wrap gap-1.5">
                {suggestions.map((s, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => setReplyText(s.text)}
                    className="px-2.5 py-1 rounded-lg bg-white border border-indigo-200 hover:bg-indigo-100 text-[11px] text-indigo-800 font-medium text-left"
                  >
                    <span className="font-bold mr-1">{s.label}:</span> {s.text.slice(0, 65)}{s.text.length > 65 ? '...' : ''}
                  </button>
                ))}
              </div>
            )}

            {/* Composer */}
            <form onSubmit={handleSend} className="p-3 bg-white border-t border-slate-200 space-y-2">
              {attachment && (
                <div className="flex items-center justify-between px-3 py-1.5 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-800">
                  <span className="flex items-center gap-1.5 truncate">
                    {attachment.type === 'image' ? <ImageIcon className="w-3.5 h-3.5" /> : attachment.type === 'video' ? <Video className="w-3.5 h-3.5" /> : <FileText className="w-3.5 h-3.5" />}
                    {attachment.filename}
                  </span>
                  <button type="button" onClick={() => setAttachment(null)} className="text-rose-600 font-bold text-xs">Remove</button>
                </div>
              )}

              <div className="flex items-center gap-2">
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/*,video/*,.pdf,.doc,.docx,.xlsx,.csv"
                  onChange={handleFileUpload}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileRef.current?.click()}
                  disabled={uploading}
                  title="Attach image, video or document"
                  className="p-2 rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50"
                >
                  {uploading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Paperclip className="w-4 h-4" />}
                </button>
                <button
                  type="button"
                  onClick={handleSuggestReply}
                  disabled={suggesting}
                  className="px-2.5 py-2 rounded-xl border border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 text-[11px] font-semibold flex items-center gap-1 shrink-0"
                >
                  {suggesting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                  AI Suggest
                </button>
                <input
                  type="text"
                  value={replyText}
                  onChange={(e) => setReplyText(e.target.value)}
                  placeholder="Write a WhatsApp reply..."
                  className="flex-1 px-3 py-2 text-xs border border-slate-200 rounded-xl focus:outline-none focus:border-emerald-500"
                />
                <button
                  type="submit"
                  disabled={sending || (!replyText.trim() && !attachment)}
                  className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center gap-1.5 disabled:opacity-50"
                >
                  {sending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                  Send
                </button>
              </div>
              <label className="flex items-center gap-2 text-[11px] text-slate-500 cursor-pointer">
                <input
                  type="checkbox"
                  checked={pauseAiOnSend}
                  onChange={(e) => setPauseAiOnSend(e.target.checked)}
                />
                Pause AI auto-replies on this conversation when I send a manual human reply
              </label>
            </form>
          </>
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center p-10 text-center text-slate-400 space-y-2">
            <MessageSquare className="w-10 h-10 text-slate-300" />
            <p className="text-sm font-semibold text-slate-600">Select a conversation</p>
            <p className="text-xs max-w-xs">View incoming/outgoing chats across all WhatsApp accounts, suggest AI replies, and manage lead CRM details.</p>
          </div>
        )}
      </div>

      {/* RIGHT COLUMN: Customer CRM, AI Lead Qualification, Tags & Team Notes */}
      <div className="lg:col-span-3 p-4 space-y-4 overflow-y-auto max-h-[650px] bg-white">
        {activeContact ? (
          <>
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500">Contact &amp; Lead CRM</h4>
              <button
                type="button"
                onClick={handleQualifyLead}
                disabled={qualifying}
                className="px-2 py-1 rounded-lg bg-violet-50 border border-violet-200 text-violet-700 text-[10px] font-bold flex items-center gap-1 hover:bg-violet-100"
              >
                {qualifying ? <Loader2 className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />}
                AI Qualify
              </button>
            </div>

            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200/80 space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-slate-500">Lead Quality</span>
                <select
                  value={activeContact.lead_quality || 'warm'}
                  onChange={(e) => handlePatchState({ lead_quality: e.target.value })}
                  className={`px-2 py-0.5 rounded-lg text-[11px] font-bold border ${
                    activeContact.lead_quality === 'hot'
                      ? 'bg-rose-50 text-rose-700 border-rose-200'
                      : activeContact.lead_quality === 'cold'
                        ? 'bg-sky-50 text-sky-700 border-sky-200'
                        : 'bg-amber-50 text-amber-700 border-amber-200'
                  }`}
                >
                  <option value="hot">Hot</option>
                  <option value="warm">Warm</option>
                  <option value="cold">Cold</option>
                </select>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500">Lead Status</span>
                <select
                  value={activeContact.status || 'new'}
                  onChange={(e) => handlePatchState({ status: e.target.value })}
                  className="px-2 py-0.5 rounded-lg text-[11px] border border-slate-200 bg-white"
                >
                  <option value="new">New</option>
                  <option value="contacted">Contacted</option>
                  <option value="engaged">Engaged</option>
                  <option value="escalated">Escalated</option>
                  <option value="converted">Converted</option>
                  <option value="closed">Closed</option>
                </select>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500">Opt-in Status</span>
                <span className={`font-semibold text-[11px] ${activeContact.opt_in_status === 'opted_out' ? 'text-rose-600' : 'text-emerald-700'}`}>
                  {activeContact.opt_in_status || 'opted_in'}
                </span>
              </div>
              {activeContact.intent && <p><span className="text-slate-500">Intent:</span> <strong>{activeContact.intent}</strong></p>}
              {activeContact.budget && <p><span className="text-slate-500">Budget:</span> <strong>{activeContact.budget}</strong></p>}
              {activeContact.urgency && <p><span className="text-slate-500">Urgency:</span> <strong>{activeContact.urgency}</strong></p>}
              {activeContact.requirements && <p className="text-[11px] text-slate-600"><span className="text-slate-500">Needs:</span> {activeContact.requirements}</p>}
              {activeContact.ai_last_summary && (
                <p className="text-[11px] text-slate-600 bg-white p-2 rounded-lg border border-slate-200">{activeContact.ai_last_summary}</p>
              )}
            </div>

            <div className="space-y-1.5">
              <label className="text-[11px] font-semibold text-slate-600 flex items-center gap-1">
                <UserCheck className="w-3.5 h-3.5" /> Assigned Team Member
              </label>
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={ownerInput}
                  onChange={(e) => setOwnerInput(e.target.value)}
                  placeholder="Agent / Owner name"
                  className="flex-1 px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg"
                />
                <button
                  type="button"
                  onClick={() => handlePatchState({ assigned_to: ownerInput, owner: ownerInput })}
                  className="px-2.5 py-1.5 text-[11px] font-semibold bg-slate-900 text-white rounded-lg"
                >
                  Assign
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-[11px] font-semibold text-slate-600">Tags (comma separated)</label>
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={tagsInput}
                  onChange={(e) => setTagsInput(e.target.value)}
                  placeholder="vip, pricing, demo"
                  className="flex-1 px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg"
                />
                <button
                  type="button"
                  onClick={() => handlePatchState({ tags: tagsInput })}
                  className="px-2.5 py-1.5 text-[11px] font-semibold bg-emerald-600 text-white rounded-lg"
                >
                  Save
                </button>
              </div>
            </div>

            <div className="space-y-2 pt-2 border-t border-slate-100">
              <label className="text-[11px] font-semibold text-slate-600 flex items-center gap-1">
                <StickyNote className="w-3.5 h-3.5" /> Internal Notes
              </label>
              <form onSubmit={handleAddNote} className="flex gap-1.5">
                <input
                  type="text"
                  value={noteInput}
                  onChange={(e) => setNoteInput(e.target.value)}
                  placeholder="Add internal team note..."
                  className="flex-1 px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg"
                />
                <button type="submit" className="px-2.5 py-1.5 text-[11px] font-semibold bg-indigo-600 text-white rounded-lg">
                  Add
                </button>
              </form>
              <div className="space-y-1.5 max-h-40 overflow-y-auto">
                {notes.map((n) => (
                  <div key={n.id} className="p-2 rounded-lg bg-amber-50/70 border border-amber-200/70 text-[11px] text-slate-700">
                    <p>{n.note_text}</p>
                    <p className="text-[9px] text-slate-400 mt-0.5">{n.author} · {new Date(n.created_at).toLocaleString()}</p>
                  </div>
                ))}
              </div>
            </div>
          </>
        ) : (
          <div className="text-xs text-slate-400 py-8 text-center">Select a chat to inspect CRM lead details and notes.</div>
        )}
      </div>
    </div>
  );
};
