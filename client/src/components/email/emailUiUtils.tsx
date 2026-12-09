import React from 'react';
import { AlertTriangle, HelpCircle, Info, Loader2, X } from 'lucide-react';
import type { EmailAccount } from '../../types';

export type EmailSectionId =
  | 'overview'
  | 'inbox'
  | 'contacts'
  | 'campaigns'
  | 'automations'
  | 'reports'
  | 'settings';

export function cleanTextValue(value?: string | null): string {
  if (value === null || value === undefined) return '';
  const trimmed = String(value).trim();
  if (!trimmed || trimmed.toLowerCase() === 'null' || trimmed.toLowerCase() === 'undefined') return '';
  return trimmed;
}

/**
 * Resolves a human-friendly display name for an email account, never returning "null".
 */
export function getAccountDisplayName(account?: Partial<EmailAccount> | null): string {
  if (!account) return 'Default Account';
  return (
    cleanTextValue(account.custom_label) ||
    cleanTextValue(account.display_name) ||
    cleanTextValue(account.sender_name) ||
    cleanTextValue(account.email_address) ||
    'Email Account'
  );
}

export function getProviderDisplayName(provider?: string | null): string {
  if (provider === 'gmail_oauth') return 'Gmail';
  if (provider === 'microsoft_oauth') return 'Outlook / Microsoft 365';
  if (provider === 'smtp_imap') return 'SMTP / IMAP';
  return 'Email';
}

export function getAccountStatusInfo(status?: string | null): {
  label: string;
  badgeClass: string;
  dotClass: string;
  helpText: string;
} {
  switch (status) {
    case 'active':
      return {
        label: 'Connected',
        badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
        dotClass: 'bg-emerald-500',
        helpText: 'Ready to send and sync emails.'
      };
    case 'needs_reauth':
      return {
        label: 'Needs Reconnect',
        badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
        dotClass: 'bg-amber-500',
        helpText: 'Authorization expired. Click Reconnect to restore access.'
      };
    case 'error':
      return {
        label: 'Connection Issue',
        badgeClass: 'bg-rose-50 text-rose-700 border-rose-200',
        dotClass: 'bg-rose-500',
        helpText: 'Check account settings or test the connection.'
      };
    case 'paused':
      return {
        label: 'Paused',
        badgeClass: 'bg-slate-100 text-slate-700 border-slate-200',
        dotClass: 'bg-slate-400',
        helpText: 'Sending is temporarily paused for this account.'
      };
    default:
      return {
        label: 'Disconnected',
        badgeClass: 'bg-slate-100 text-slate-600 border-slate-200',
        dotClass: 'bg-slate-400',
        helpText: 'Account is not currently active.'
      };
  }
}

export const InfoHint: React.FC<{ text: string; className?: string }> = ({ text, className = '' }) => (
  <span
    title={text}
    aria-label={text}
    className={`inline-flex items-center text-slate-400 hover:text-indigo-600 cursor-help ${className}`}
  >
    <HelpCircle className="w-3.5 h-3.5" />
  </span>
);

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'warning' | 'primary';
  busy?: boolean;
  details?: React.ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
}

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  open,
  title,
  description,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  tone = 'primary',
  busy = false,
  details,
  onConfirm,
  onCancel
}) => {
  if (!open) return null;

  const confirmBtnCls =
    tone === 'danger'
      ? 'bg-rose-600 hover:bg-rose-700 text-white'
      : tone === 'warning'
        ? 'bg-amber-600 hover:bg-amber-700 text-white'
        : 'bg-indigo-600 hover:bg-indigo-700 text-white';

  const iconBgCls =
    tone === 'danger'
      ? 'bg-rose-50 text-rose-600 border-rose-200'
      : tone === 'warning'
        ? 'bg-amber-50 text-amber-600 border-amber-200'
        : 'bg-indigo-50 text-indigo-600 border-indigo-200';

  return (
    <div
      className="fixed inset-0 z-[80] bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="email-confirm-title"
    >
      <div className="bg-white border border-slate-200 rounded-2xl w-full max-w-md shadow-xl overflow-hidden">
        <div className="p-5 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className={`w-9 h-9 rounded-xl border flex items-center justify-center shrink-0 ${iconBgCls}`}>
                {tone === 'primary' ? <Info className="w-4 h-4" /> : <AlertTriangle className="w-4 h-4" />}
              </div>
              <div>
                <h3 id="email-confirm-title" className="text-sm font-bold text-slate-900">
                  {title}
                </h3>
                <p className="text-xs text-slate-600 mt-1 leading-relaxed">{description}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={onCancel}
              disabled={busy}
              aria-label="Close confirmation"
              className="text-slate-400 hover:text-slate-700 p-1 rounded-lg"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {details && <div className="text-xs">{details}</div>}

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
            <button
              type="button"
              onClick={onCancel}
              disabled={busy}
              className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 disabled:opacity-50"
            >
              {cancelLabel}
            </button>
            <button
              type="button"
              onClick={onConfirm}
              disabled={busy}
              className={`px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 disabled:opacity-50 ${confirmBtnCls}`}
            >
              {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {confirmLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
