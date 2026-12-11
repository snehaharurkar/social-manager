import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  Calendar,
  CheckCircle2,
  Loader2,
  Paperclip,
  Send,
  Sparkles,
  Trash2,
  Wand2,
  X
} from 'lucide-react';
import { api, getApiBase } from '../../api';
import type { EmailAccount, EmailContact } from '../../types';
import { getAccountDisplayName } from './emailUiUtils';
import { MultiFileUploader } from '../MultiFileUploader';

interface EmailComposerModalProps {
  open: boolean;
  onClose: () => void;
  accounts: EmailAccount[];
  contacts: EmailContact[];
  defaultAccountId?: string;
  initialDraft?: {
    draftId?: number;
    accountId?: string;
    to?: string;
    cc?: string;
    subject?: string;
    bodyHtml?: string;
    bodyText?: string;
    inReplyTo?: string | null;
    referencesHeader?: string | null;
    threadId?: string | null;
    contactId?: number | null;
    modeLabel?: string;
  } | null;
  onSent: (msg: string) => void;
}

export const EmailComposerModal: React.FC<EmailComposerModalProps> = ({
  open,
  onClose,
  accounts,
  contacts,
  defaultAccountId = '',
  initialDraft = null,
  onSent
}) => {
  const [accountId, setAccountId] = useState(defaultAccountId || accounts[0]?.id || '');
  const [to, setTo] = useState('');
  const [cc, setCc] = useState('');
  const [bcc, setBcc] = useState('');
  const [showCcBcc, setShowCcBcc] = useState(false);
  const [subject, setSubject] = useState('');
  const [bodyHtml, setBodyHtml] = useState('');
  const [bodyText, setBodyText] = useState('');
  const [attachments, setAttachments] = useState<any[]>([]);
  const [uploading, setUploading] = useState(false);

  const [sendMode, setSendMode] = useState<'now' | 'schedule' | 'draft'>('now');
  const [scheduledAt, setScheduledAt] = useState(() => {
    const dt = new Date(Date.now() + 3600000);
    return new Date(dt.getTime() - dt.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  });
  const [timezone, setTimezone] = useState(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const [selectedContactId, setSelectedContactId] = useState<string>('');

  // AI Assistant State
  const [aiOpen, setAiOpen] = useState(false);
  const [aiPrompt, setAiPrompt] = useState('');
  const [aiTone, setAiTone] = useState('professional');
  const [aiLoading, setAiLoading] = useState(false);
  const [subjectSuggestions, setSubjectSuggestions] = useState<string[]>([]);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setAccountId(
      initialDraft?.accountId ||
        defaultAccountId ||
        accounts.find(a => a.is_default)?.id ||
        accounts[0]?.id ||
        ''
    );
    setTo(initialDraft?.to || '');
    setCc(initialDraft?.cc || '');
    setBcc('');
    setShowCcBcc(Boolean(initialDraft?.cc));
    setSubject(initialDraft?.subject || '');
    setBodyHtml(initialDraft?.bodyHtml || '');
    setBodyText(initialDraft?.bodyText || '');
    setSelectedContactId(initialDraft?.contactId ? String(initialDraft.contactId) : '');
    setAttachments([]);
    setSubjectSuggestions([]);
  }, [open, initialDraft, defaultAccountId]);

  if (!open) return null;

  const handleAttachFile = async (file: File) => {
    setUploading(true);
    setError(null);
    try {
      const att = await api.uploadEmailAttachment(file);
      setAttachments(prev => [...prev, att]);
    } catch (err: any) {
      setError(err.message || 'Attachment upload failed');
    } finally {
      setUploading(false);
    }
  };

  const runAiAssist = async (mode: string) => {
    setAiLoading(true);
    setError(null);
    try {
      const res = await api.emailAiAssist({
        mode,
        prompt: aiPrompt,
        subject,
        body: bodyText || bodyHtml.replace(/<[^>]+>/g, ' ').trim(),
        tone: aiTone,
        contactId: selectedContactId ? Number(selectedContactId) : undefined,
        threadId: initialDraft?.threadId || undefined
      });
      if (res.subject) setSubject(res.subject);
      if (Array.isArray(res.subjectSuggestions) && res.subjectSuggestions.length > 0) {
        setSubjectSuggestions(res.subjectSuggestions);
      }
      if (mode !== 'subjects') {
        if (res.bodyHtml) setBodyHtml(res.bodyHtml);
        if (res.bodyText) setBodyText(res.bodyText);
      }
    } catch (err: any) {
      setError(err.message || 'AI Assistant failed');
    } finally {
      setAiLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (sendMode !== 'draft' && !to.trim()) {
      setError('Recipient email address (To) is required.');
      return;
    }
    setSubmitting(true);
    try {
      const htmlOut = bodyHtml.trim() || `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6;">${bodyText.replace(/\n/g, '<br/>')}</div>`;
      await api.sendEmailMessage({
        accountId: accountId || undefined,
        to,
        cc: cc ? cc.split(',').map(x => x.trim()).filter(Boolean) : [],
        bcc: bcc ? bcc.split(',').map(x => x.trim()).filter(Boolean) : [],
        subject: subject.trim() || '(No Subject)',
        bodyHtml: htmlOut,
        bodyText: bodyText.trim(),
        attachments,
        inReplyTo: initialDraft?.inReplyTo || undefined,
        referencesHeader: initialDraft?.referencesHeader || undefined,
        threadId: initialDraft?.threadId || undefined,
        contactId: selectedContactId ? Number(selectedContactId) : undefined,
        scheduledAt: sendMode === 'schedule' ? new Date(scheduledAt).toISOString() : undefined,
        timezone,
        isDraft: sendMode === 'draft',
        draftId: initialDraft?.draftId
      });
      onSent(
        sendMode === 'draft'
          ? 'Draft saved to database!'
          : sendMode === 'schedule'
            ? 'Email scheduled in backend queue!'
            : `Email sent via ${accounts.find(a => a.id === accountId)?.email_address || 'account'}!`
      );
      onClose();
    } catch (err: any) {
      setError(err.message || 'Failed to send email');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
      <div className="bg-white border border-slate-200 rounded-2xl w-full max-w-4xl shadow-2xl overflow-hidden my-6">
        <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Send className="w-4 h-4 text-indigo-400" />
            <span className="text-sm font-bold">{initialDraft?.modeLabel || 'Compose Email'}</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setAiOpen(o => !o)}
              className={`px-3 py-1 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition ${
                aiOpen ? 'bg-indigo-500 text-white' : 'bg-white/10 text-indigo-200 hover:bg-white/20'
              }`}
            >
              <Sparkles className="w-3.5 h-3.5" />
              AI Email Assistant
            </button>
            <button onClick={onClose} className="text-slate-400 hover:text-white p-1">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4 max-h-[82vh] overflow-y-auto">
          {error && (
            <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800 flex items-center gap-2">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* Account + Contact Personalization Row */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            <div>
              <label className="font-semibold text-slate-700 block mb-1">Send From Account</label>
              <select
                value={accountId}
                onChange={e => setAccountId(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white font-medium"
              >
                {accounts.length === 0 ? (
                  <option value="">No connected email accounts</option>
                ) : (
                  accounts.map(a => (
                    <option key={a.id} value={a.id}>
                      {getAccountDisplayName(a)} &lt;{a.email_address}&gt; ({a.provider.replace('_oauth', '')})
                    </option>
                  ))
                )}
              </select>
            </div>
            <div>
              <label className="font-semibold text-slate-700 block mb-1">Personalize from Contact CRM (Optional)</label>
              <select
                value={selectedContactId}
                onChange={e => {
                  setSelectedContactId(e.target.value);
                  const found = contacts.find(c => String(c.id) === e.target.value);
                  if (found && !to.trim()) setTo(found.email);
                }}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
              >
                <option value="">-- Select Contact for {'{{name}}'} / {'{{company}}'} --</option>
                {contacts.map(c => (
                  <option key={c.id} value={c.id}>
                    {c.name || c.email} ({c.email}) {c.company ? `- ${c.company}` : ''}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* To / CC / BCC / Subject */}
          <div className="space-y-2.5 text-xs">
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={to}
                onChange={e => setTo(e.target.value)}
                placeholder="To: recipient@company.com (comma separated for multiple)"
                className="flex-1 px-3.5 py-2 rounded-xl border border-slate-200 outline-none focus:border-indigo-500"
              />
              <button
                type="button"
                onClick={() => setShowCcBcc(s => !s)}
                className="px-3 py-2 rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50 font-semibold"
              >
                CC / BCC
              </button>
            </div>

            {showCcBcc && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <input
                  type="text"
                  value={cc}
                  onChange={e => setCc(e.target.value)}
                  placeholder="CC: comma-separated emails"
                  className="px-3.5 py-2 rounded-xl border border-slate-200 outline-none focus:border-indigo-500"
                />
                <input
                  type="text"
                  value={bcc}
                  onChange={e => setBcc(e.target.value)}
                  placeholder="BCC: comma-separated emails"
                  className="px-3.5 py-2 rounded-xl border border-slate-200 outline-none focus:border-indigo-500"
                />
              </div>
            )}

            <input
              type="text"
              value={subject}
              onChange={e => setSubject(e.target.value)}
              placeholder="Subject line (supports {{name}}, {{company}} variables)"
              className="w-full px-3.5 py-2 rounded-xl border border-slate-200 font-semibold outline-none focus:border-indigo-500"
            />

            {subjectSuggestions.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                <span className="text-[11px] font-semibold text-indigo-700">AI Subject Picks:</span>
                {subjectSuggestions.map((s, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => setSubject(s)}
                    className="px-2.5 py-1 rounded-full bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-[11px] text-indigo-800"
                  >
                    {s}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Inline AI Email Assistant Panel */}
          {aiOpen && (
            <div className="p-4 bg-indigo-50/70 border border-indigo-200 rounded-2xl space-y-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-bold text-indigo-950 flex items-center gap-1.5">
                  <Wand2 className="w-3.5 h-3.5 text-indigo-600" /> AI Writing & Editing Studio
                </span>
                <select
                  value={aiTone}
                  onChange={e => setAiTone(e.target.value)}
                  className="px-2.5 py-1 rounded-lg border border-indigo-200 bg-white font-medium text-indigo-900"
                >
                  <option value="professional">Tone: Professional</option>
                  <option value="friendly">Tone: Friendly</option>
                  <option value="casual">Tone: Casual</option>
                  <option value="persuasive">Tone: Persuasive</option>
                  <option value="formal">Tone: Formal</option>
                </select>
              </div>
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  value={aiPrompt}
                  onChange={e => setAiPrompt(e.target.value)}
                  placeholder="Describe the email or reply you want AI to write (e.g. Pitch our annual plan with 15% discount)..."
                  className="flex-1 px-3 py-2 rounded-xl border border-indigo-200 bg-white outline-none"
                />
                <button
                  type="button"
                  disabled={aiLoading}
                  onClick={() => runAiAssist(initialDraft?.threadId ? 'reply_draft' : 'generate')}
                  className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50"
                >
                  {aiLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                  {initialDraft?.threadId ? 'Draft Contextual Reply' : 'Generate Email'}
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {[
                  { id: 'rewrite', label: 'Rewrite' },
                  { id: 'improve', label: 'Improve Clarity' },
                  { id: 'shorten', label: 'Shorten' },
                  { id: 'expand', label: 'Expand' },
                  { id: 'correct', label: 'Fix Grammar' },
                  { id: 'tone', label: `Apply ${aiTone} Tone` },
                  { id: 'subjects', label: 'Suggest Subjects' }
                ].map(action => (
                  <button
                    key={action.id}
                    type="button"
                    disabled={aiLoading}
                    onClick={() => runAiAssist(action.id)}
                    className="px-2.5 py-1 rounded-lg bg-white border border-indigo-200 hover:bg-indigo-100 text-indigo-800 font-semibold"
                  >
                    {action.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Message Body Editor */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            <div>
              <label className="font-semibold text-slate-700 block mb-1">Email Content (Plain / Quick Write)</label>
              <textarea
                rows={8}
                value={bodyText}
                onChange={e => {
                  setBodyText(e.target.value);
                  setBodyHtml(`<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6;">${e.target.value.replace(/\n/g, '<br/>')}</div>`);
                }}
                placeholder="Write your message here... Supports {{name}}, {{first_name}}, {{company}} merge variables."
                className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 outline-none focus:border-indigo-500"
              />
            </div>
            <div>
              <label className="font-semibold text-slate-700 block mb-1">HTML Source / Rich Formatting Preview</label>
              <textarea
                rows={8}
                value={bodyHtml}
                onChange={e => setBodyHtml(e.target.value)}
                placeholder="<p>Optional HTML email markup...</p>"
                className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 font-mono text-[11px] bg-slate-50 outline-none focus:border-indigo-500"
              />
            </div>
          </div>

          {/* Attachments (Multi-file upload + individual progress & retry) */}
          <div className="space-y-2 text-xs">
            <MultiFileUploader
              compact
              label="Attachments"
              ariaLabel="Upload email attachments"
              multiple
              maxFiles={10}
              maxFileSizeBytes={20 * 1024 * 1024}
              maxTotalSizeBytes={50 * 1024 * 1024}
              hint="Select multiple attachments (up to 10 files · 20 MB/file · 50 MB total)"
              uploadHandler={async (file, onProgress) => {
                setUploading(true);
                setError(null);
                try {
                  return typeof api.uploadEmailAttachmentWithProgress === 'function'
                    ? await api.uploadEmailAttachmentWithProgress(file, onProgress)
                    : await api.uploadEmailAttachment(file);
                } catch (err: any) {
                  setError(err.message || 'Attachment upload failed');
                  throw err;
                } finally {
                  setUploading(false);
                }
              }}
              onUploaded={(uploadedList) => {
                setAttachments(uploadedList);
              }}
            />

            {attachments.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                {attachments.map((att, idx) => (
                  <span key={`${att.url || att.filename}-${idx}`} className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 border border-slate-200 text-[11px]">
                    <a
                      href={`${getApiBase().replace(/\/api$/, '')}${att.url}`}
                      target="_blank"
                      rel="noreferrer"
                      className="text-indigo-700 hover:underline font-medium"
                    >
                      {att.filename}
                    </a>
                    <button
                      type="button"
                      onClick={() => setAttachments(prev => prev.filter((_, i) => i !== idx))}
                      aria-label={`Remove attachment ${att.filename}`}
                      className="text-slate-400 hover:text-rose-600"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Delivery Mode & Submit Bar */}
          <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              {(['now', 'schedule', 'draft'] as const).map(m => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setSendMode(m)}
                  className={`px-3 py-1.5 rounded-xl border font-semibold capitalize ${
                    sendMode === m
                      ? 'bg-slate-900 border-slate-900 text-white'
                      : 'bg-white border-slate-200 text-slate-600'
                  }`}
                >
                  {m === 'now' ? 'Send Now' : m === 'schedule' ? 'Schedule' : 'Save Draft'}
                </button>
              ))}
              {sendMode === 'schedule' && (
                <>
                  <input
                    type="datetime-local"
                    value={scheduledAt}
                    onChange={e => setScheduledAt(e.target.value)}
                    className="px-2.5 py-1.5 rounded-xl border border-slate-200"
                  />
                  <input
                    type="text"
                    value={timezone}
                    onChange={e => setTimezone(e.target.value)}
                    placeholder="Timezone"
                    className="w-32 px-2.5 py-1.5 rounded-xl border border-slate-200"
                  />
                </>
              )}
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-bold flex items-center gap-2 disabled:opacity-50"
            >
              {submitting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : sendMode === 'schedule' ? (
                <Calendar className="w-4 h-4" />
              ) : sendMode === 'draft' ? (
                <CheckCircle2 className="w-4 h-4" />
              ) : (
                <Send className="w-4 h-4" />
              )}
              <span>
                {sendMode === 'now' ? 'Send Email' : sendMode === 'schedule' ? 'Schedule Email' : 'Save Draft'}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
