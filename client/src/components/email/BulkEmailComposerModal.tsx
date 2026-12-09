import React, { useEffect, useMemo, useState } from 'react';
import { AlertCircle, CalendarClock, CheckCircle2, Loader2, Mail, Send, X } from 'lucide-react';
import { api } from '../../api';
import type { EmailAccount, EmailContact } from '../../types';
import { isValidRecipientEmail, normalizeRecipientEmail } from './recipientSelection';
import { getAccountDisplayName } from './emailUiUtils';

type DispatchAction = 'send_now' | 'schedule';
type CampaignRecipientStatus = {
  email: string;
  status: string;
  error_message?: string | null;
};

interface BulkEmailComposerModalProps {
  open: boolean;
  accounts: EmailAccount[];
  recipients: EmailContact[];
  excludedCount: number;
  onClose: () => void;
  onNotify: (type: 'ok' | 'err', message: string) => void;
}

function localDateTimeInOneHour(): string {
  const date = new Date(Date.now() + 60 * 60 * 1000);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function escapeEmailHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[character] || character).replace(/\r?\n/g, '<br/>');
}

export const BulkEmailComposerModal: React.FC<BulkEmailComposerModalProps> = ({
  open,
  accounts,
  recipients,
  excludedCount,
  onClose,
  onNotify
}) => {
  const gmailAccounts = useMemo(
    () => accounts.filter((account) => account.provider === 'gmail_oauth' && account.status === 'active'),
    [accounts]
  );
  const normalizedRecipients = useMemo(() => {
    const seen = new Set<string>();
    return recipients.filter((contact) => {
      const email = normalizeRecipientEmail(contact.email);
      if (!isValidRecipientEmail(email) || contact.consent_status !== 'subscribed' || seen.has(email)) return false;
      seen.add(email);
      return true;
    });
  }, [recipients]);

  const [accountId, setAccountId] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [testEmail, setTestEmail] = useState('');
  const [scheduledAt, setScheduledAt] = useState(localDateTimeInOneHour);
  const [campaignId, setCampaignId] = useState<number | null>(null);
  const [confirmAction, setConfirmAction] = useState<{ action: DispatchAction; scheduledAt?: string } | null>(null);
  const [busyAction, setBusyAction] = useState<'test' | 'dispatch' | null>(null);
  const [progress, setProgress] = useState<{
    campaignId: number;
    action: DispatchAction;
    scheduledAt?: string;
    recipients: CampaignRecipientStatus[];
    error?: string;
  } | null>(null);

  useEffect(() => {
    if (!open) return;
    setAccountId((current) => gmailAccounts.some((account) => account.id === current)
      ? current
      : gmailAccounts.find((account) => account.is_default)?.id || gmailAccounts[0]?.id || '');
  }, [open, gmailAccounts]);

  useEffect(() => {
    if (!open || !progress) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;

    const poll = async () => {
      if (!active) return;
      const scheduledTime = progress.scheduledAt ? new Date(progress.scheduledAt).getTime() : 0;
      if (scheduledTime > Date.now()) {
        timer = setTimeout(poll, Math.min(15000, Math.max(1000, scheduledTime - Date.now())));
        return;
      }

      try {
        const allRecipients: CampaignRecipientStatus[] = [];
        let offset = 0;
        let total = 0;
        do {
          const page = await api.getCampaignRecipientsPage(progress.campaignId, 500, offset);
          if (!page.recipients.length) break;
          allRecipients.push(...page.recipients);
          total = page.total;
          offset += page.recipients.length;
        } while (offset < total);
        if (!active) return;
        setProgress((current) => current?.campaignId === progress.campaignId
          ? { ...current, recipients: allRecipients, error: undefined }
          : current);

        const terminal = new Set(['sent', 'failed', 'bounced', 'suppressed', 'skipped', 'unknown']);
        const hasInFlight = allRecipients.some((recipient) => !terminal.has(recipient.status));
        if (hasInFlight) timer = setTimeout(poll, 2000);
      } catch (error) {
        if (!active) return;
        setProgress((current) => current?.campaignId === progress.campaignId
          ? { ...current, error: error instanceof Error ? error.message : 'Could not load delivery progress.' }
          : current);
      }
    };

    poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [open, progress?.campaignId, progress?.scheduledAt]);

  if (!open) return null;

  const selectedRecipientPayload = normalizedRecipients.map(({ email, name, company }) => ({
    email: normalizeRecipientEmail(email),
    name,
    company
  }));
  const sendable = Boolean(
    gmailAccounts.some((account) => account.id === accountId)
    && normalizedRecipients.length > 0
    && subject.trim()
    && body.trim()
  );

  const saveDraftCampaign = async () => {
    if (!sendable) throw new Error('Choose an active Gmail account, eligible recipients, a subject, and an email body.');
    const campaign = await api.saveEmailCampaign({
      ...(campaignId ? { id: campaignId } : {}),
      name: `Bulk email: ${subject.trim().slice(0, 70)}`,
      campaign_type: 'newsletter',
      account_id: accountId,
      subject: subject.trim(),
      body_html: escapeEmailHtml(body),
      body_text: body.trim(),
      list_id: null,
      segment_id: null,
      exclude_unsubscribed: true,
      track_opens: true,
      track_clicks: true,
      repeat_interval: 'none',
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      scheduled_at: null,
      explicit_recipients: selectedRecipientPayload
    });
    setCampaignId(Number(campaign.id));
    return campaign;
  };

  const sendTest = async () => {
    if (!isValidRecipientEmail(testEmail)) {
      onNotify('err', 'Enter a valid test email address.');
      return;
    }
    try {
      setBusyAction('test');
      const campaign = await saveDraftCampaign();
      await api.sendTestEmailCampaign(Number(campaign.id), normalizeRecipientEmail(testEmail), accountId);
      onNotify('ok', `Test email sent to ${normalizeRecipientEmail(testEmail)}.`);
    } catch (error) {
      onNotify('err', error instanceof Error ? error.message : 'Test email failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const requestDispatch = (action: DispatchAction) => {
    if (!sendable) {
      onNotify('err', 'Choose an active Gmail account, eligible recipients, a subject, and an email body.');
      return;
    }
    if (action === 'schedule') {
      const scheduledTime = new Date(scheduledAt);
      if (!Number.isFinite(scheduledTime.getTime()) || scheduledTime.getTime() <= Date.now()) {
        onNotify('err', 'Choose a future date and time to schedule this email.');
        return;
      }
      setConfirmAction({ action, scheduledAt: scheduledTime.toISOString() });
      return;
    }
    setConfirmAction({ action });
  };

  const confirmDispatch = async () => {
    if (!confirmAction) return;
    try {
      setBusyAction('dispatch');
      const campaign = await saveDraftCampaign();
      await api.dispatchEmailCampaign(Number(campaign.id), {
        action: confirmAction.action,
        ...(confirmAction.scheduledAt ? { scheduled_at: confirmAction.scheduledAt } : {}),
        explicit_recipients: selectedRecipientPayload
      });
      setProgress({
        campaignId: Number(campaign.id),
        action: confirmAction.action,
        scheduledAt: confirmAction.scheduledAt,
        recipients: []
      });
      setConfirmAction(null);
      onNotify('ok', confirmAction.action === 'schedule'
        ? `Bulk email scheduled for ${new Date(confirmAction.scheduledAt!).toLocaleString()}.`
        : `Bulk email queued for ${normalizedRecipients.length} eligible recipient(s).`);
    } catch (error) {
      onNotify('err', error instanceof Error ? error.message : 'Bulk email could not be queued.');
    } finally {
      setBusyAction(null);
    }
  };

  const counts = progress?.recipients.reduce<Record<string, number>>((result, recipient) => {
    result[recipient.status] = (result[recipient.status] || 0) + 1;
    return result;
  }, {}) || {};
  const hasCompletedProgress = Boolean(progress
    && progress.recipients.length > 0
    && progress.recipients.every((recipient) => ['sent', 'failed', 'bounced', 'suppressed', 'skipped', 'unknown'].includes(recipient.status)));

  return (
    <div className="fixed inset-0 z-[70] bg-slate-950/60 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Bulk email composer">
      <div className="w-full max-w-3xl max-h-[92vh] overflow-y-auto rounded-2xl bg-white shadow-2xl">
        <div className="flex items-center justify-between bg-slate-950 px-5 py-4 text-white">
          <div className="flex items-center gap-2 font-bold">
            <Mail className="h-4 w-4 text-indigo-300" />
            {progress ? 'Bulk Email Delivery' : 'Compose Bulk Email'}
          </div>
          <button type="button" onClick={onClose} aria-label="Close bulk email composer" className="rounded-lg p-1 text-slate-300 hover:bg-white/10 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>

        {progress ? (
          <div className="space-y-4 p-5">
            {progress.action === 'schedule' && progress.scheduledAt && new Date(progress.scheduledAt).getTime() > Date.now() ? (
              <p className="rounded-xl border border-sky-200 bg-sky-50 p-3 text-sky-800">
                Scheduled for {new Date(progress.scheduledAt).toLocaleString()}. Delivery results will appear here after sending begins.
              </p>
            ) : (
              <>
                <p className="text-sm font-semibold text-slate-800">
                  {hasCompletedProgress ? 'Sending completed.' : 'Live campaign queue progress'}
                </p>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                  {['pending', 'sending', 'sent', 'failed', 'bounced', 'suppressed'].map((status) => (
                    <div key={status} className="rounded-lg border border-slate-200 bg-slate-50 p-2 text-center">
                      <div className="text-lg font-bold text-slate-900">{counts[status] || 0}</div>
                      <div className="text-[10px] uppercase text-slate-500">{status}</div>
                    </div>
                  ))}
                </div>
                {progress.error && (
                  <p role="alert" className="flex items-center gap-2 rounded-lg bg-rose-50 p-3 text-xs text-rose-800">
                    <AlertCircle className="h-4 w-4 shrink-0" /> {progress.error}
                  </p>
                )}
                <div className="max-h-64 overflow-auto rounded-xl border border-slate-200">
                  {progress.recipients.map((recipient) => (
                    <div key={recipient.email} className="flex items-center justify-between gap-3 border-b border-slate-100 px-3 py-2 text-xs last:border-0">
                      <span className="truncate font-mono text-slate-700">{recipient.email}</span>
                      <span className={`shrink-0 rounded-full px-2 py-0.5 font-semibold ${
                        recipient.status === 'sent' ? 'bg-emerald-100 text-emerald-800'
                          : ['failed', 'bounced', 'unknown'].includes(recipient.status) ? 'bg-rose-100 text-rose-800'
                            : recipient.status === 'suppressed' ? 'bg-amber-100 text-amber-800'
                              : 'bg-slate-100 text-slate-700'
                      }`}>
                        {recipient.status}
                        {recipient.error_message ? ` — ${recipient.error_message}` : ''}
                      </span>
                    </div>
                  ))}
                </div>
                <p className="text-[11px] text-slate-500">Results are read from the campaign recipient records. Closing this view does not stop the queued campaign.</p>
              </>
            )}
            <button type="button" onClick={onClose} className="w-full rounded-xl border border-slate-200 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50">Close</button>
          </div>
        ) : confirmAction ? (
          <div className="space-y-4 p-5">
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
              Confirm {confirmAction.action === 'schedule' ? 'scheduled delivery' : 'bulk send'} to exactly {normalizedRecipients.length} eligible recipient(s).
              {confirmAction.scheduledAt && <span className="block mt-1">Scheduled: {new Date(confirmAction.scheduledAt).toLocaleString()}</span>}
            </div>
            <div className="max-h-60 overflow-auto rounded-xl border border-slate-200">
              {normalizedRecipients.map((recipient) => (
                <div key={recipient.id} className="border-b border-slate-100 px-3 py-2 text-xs last:border-0">
                  <span className="font-semibold">{recipient.name || recipient.email}</span>
                  <span className="ml-2 font-mono text-slate-600">{recipient.email}</span>
                </div>
              ))}
            </div>
            <p className="text-xs text-slate-600">
              {excludedCount} contact(s) in the current filtered view are invalid, unsubscribed, or suppressed and will not be sent.
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setConfirmAction(null)} disabled={busyAction === 'dispatch'} className="rounded-xl border border-slate-200 px-4 py-2 font-semibold">Back</button>
              <button type="button" onClick={confirmDispatch} disabled={busyAction === 'dispatch'} className="flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 font-bold text-white disabled:opacity-50">
                {busyAction === 'dispatch' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                Confirm and {confirmAction.action === 'schedule' ? 'Schedule' : 'Queue'}
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-4 p-5">
            <label className="block space-y-1">
              <span className="text-xs font-bold text-slate-700">From account</span>
              <select value={accountId} onChange={(event) => setAccountId(event.target.value)} className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm">
                <option value="">Select connected Gmail account</option>
                {gmailAccounts.map((account) => <option key={account.id} value={account.id}>{getAccountDisplayName(account)} — {account.email_address}</option>)}
              </select>
              {gmailAccounts.length === 0 && <span className="block text-xs text-rose-700">Connect an active Gmail OAuth account before sending bulk email.</span>}
            </label>

            <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3">
              <div className="flex flex-wrap justify-between gap-2 text-xs">
                <span className="font-bold text-slate-700">Recipients</span>
                <span className="text-slate-600">{normalizedRecipients.length} eligible selected · {excludedCount} excluded in current view</span>
              </div>
              <div className="max-h-28 overflow-auto rounded-lg bg-white p-2 text-[11px] font-mono text-slate-700">
                {normalizedRecipients.map((recipient) => (
                  <div key={recipient.id}>{recipient.email}</div>
                ))}
              </div>
            </div>

            <label className="block space-y-1">
              <span className="text-xs font-bold text-slate-700">Subject</span>
              <input value={subject} onChange={(event) => setSubject(event.target.value)} maxLength={998} className="w-full rounded-xl border border-slate-200 px-3 py-2 text-sm" required />
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-bold text-slate-700">Email body</span>
              <textarea value={body} onChange={(event) => setBody(event.target.value)} rows={8} className="w-full rounded-xl border border-slate-200 px-3 py-2 text-sm" required />
            </label>

            <div className="flex flex-col gap-2 rounded-xl border border-slate-200 p-3 sm:flex-row sm:items-end">
              <label className="flex-1 space-y-1">
                <span className="text-xs font-bold text-slate-700">Send Test Email</span>
                <input type="email" value={testEmail} onChange={(event) => setTestEmail(event.target.value)} placeholder="your-address@example.com" className="w-full rounded-xl border border-slate-200 px-3 py-2 text-sm" />
              </label>
              <button type="button" onClick={sendTest} disabled={busyAction !== null || !sendable} className="flex items-center justify-center gap-2 rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-2 text-xs font-bold text-indigo-700 disabled:opacity-50">
                {busyAction === 'test' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mail className="h-4 w-4" />}
                Send Test Email
              </button>
            </div>

            <div className="flex flex-col gap-2 border-t border-slate-100 pt-4 sm:flex-row sm:items-end sm:justify-between">
              <label className="space-y-1">
                <span className="flex items-center gap-1 text-xs font-bold text-slate-700"><CalendarClock className="h-3.5 w-3.5" /> Schedule Send</span>
                <input type="datetime-local" value={scheduledAt} onChange={(event) => setScheduledAt(event.target.value)} className="rounded-xl border border-slate-200 px-3 py-2 text-sm" />
              </label>
              <div className="flex gap-2">
                <button type="button" onClick={() => requestDispatch('schedule')} disabled={busyAction !== null || !sendable} className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-bold text-slate-700 disabled:opacity-50">
                  Schedule Send
                </button>
                <button type="button" onClick={() => requestDispatch('send_now')} disabled={busyAction !== null || !sendable} className="flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-bold text-white disabled:opacity-50">
                  <Send className="h-4 w-4" /> Send Now
                </button>
              </div>
            </div>
            <p className="flex items-start gap-1.5 text-[11px] text-slate-500">
              <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600" />
              Sending rechecks recipient eligibility and uses the existing campaign queue. Every recipient address is shown again for confirmation.
            </p>
          </div>
        )}
      </div>
    </div>
  );
};
