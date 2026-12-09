import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  KeyRound,
  Mail,
  Plus,
  Server,
  ShieldCheck,
  X
} from 'lucide-react';
import { api } from '../../api';
import type { EmailAccount } from '../../types';
import { getAccountDisplayName, getAccountStatusInfo, getProviderDisplayName } from './emailUiUtils';

interface ConnectEmailAccountModalProps {
  open: boolean;
  accounts: EmailAccount[];
  onClose: () => void;
  onOpenGmailOAuthSetup: () => void;
  onOpenOutlookSetup: () => void;
  onOpenSmtpModal: () => void;
}

export const ConnectEmailAccountModal: React.FC<ConnectEmailAccountModalProps> = ({
  open,
  accounts,
  onClose,
  onOpenGmailOAuthSetup,
  onOpenOutlookSetup,
  onOpenSmtpModal
}) => {
  const [gmailCfg, setGmailCfg] = useState<{
    status: string;
    clientId: string;
    hasClientSecret: boolean;
    redirectUri: string;
  } | null>(null);
  const [outlookConfigured, setOutlookConfigured] = useState<boolean>(true);
  const [loadingCfg, setLoadingCfg] = useState(false);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoadingCfg(true);
    Promise.all([
      api.getGmailOAuthConfig().catch(() => null),
      api.getEmailSettings().catch(() => ({ settings: {} }))
    ])
      .then(([g, s]) => {
        if (!active) return;
        if (g) {
          setGmailCfg({
            status: g.status,
            clientId: g.clientId,
            hasClientSecret: Boolean(g.hasClientSecret),
            redirectUri: g.redirectUri
          });
        } else {
          setGmailCfg(null);
        }
        const st = s?.settings || {};
        setOutlookConfigured(Boolean(st.MICROSOFT_CLIENT_ID && st.hasMicrosoftSecret));
      })
      .finally(() => {
        if (active) setLoadingCfg(false);
      });
    return () => {
      active = false;
    };
  }, [open]);

  if (!open) return null;

  const gmailAccounts = accounts.filter(a => a.provider === 'gmail_oauth');
  const gmailReady = Boolean(gmailCfg?.status === 'configured' || (gmailCfg?.clientId && gmailCfg?.hasClientSecret));
  const missingGmailReason = gmailCfg
    ? !gmailCfg.clientId && !gmailCfg.hasClientSecret
      ? 'Google Client ID and Client Secret are not configured yet.'
      : !gmailCfg.clientId
        ? 'Google Client ID is missing.'
        : 'Google Client Secret is missing.'
    : 'Google OAuth credentials are not configured yet.';

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Connect Email Account">
      <div className="bg-white rounded-2xl border border-slate-200 w-full max-w-2xl max-h-[90vh] overflow-y-auto p-6 space-y-5 text-xs shadow-xl">
        <div className="flex items-start justify-between gap-3 border-b border-slate-100 pb-4">
          <div>
            <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <Mail className="w-4 h-4 text-indigo-600" />
              Connect Email Account
            </h2>
            <p className="text-slate-500 mt-1">
              Add a Gmail, Outlook, or custom SMTP/IMAP mailbox. Existing connected accounts stay active and sync independently.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close connect email modal"
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Already Connected Accounts Snapshot */}
        {accounts.length > 0 && (
          <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 space-y-2">
            <div className="flex items-center justify-between text-[11px] font-bold text-slate-700">
              <span>Currently Connected ({accounts.length})</span>
              <span className="font-normal text-slate-500">Adding another account will not overwrite these</span>
            </div>
            <div className="flex flex-wrap gap-2">
              {accounts.map(acc => {
                const st = getAccountStatusInfo(acc.status);
                return (
                  <div key={acc.id} className="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 flex items-center gap-2">
                    <span className="font-semibold text-slate-900">{getAccountDisplayName(acc)}</span>
                    <span className="text-[10px] text-slate-500">({getProviderDisplayName(acc.provider)})</span>
                    <span className={`px-1.5 py-0.5 rounded-full text-[9px] font-bold uppercase border ${st.badgeClass}`}>
                      {st.label}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Provider Options */}
        <div className="space-y-3">
          {/* Option 1: Gmail */}
          <div className="p-4 rounded-2xl border border-slate-200 bg-white space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-bold text-slate-900">Gmail / Google Workspace</span>
                  {!loadingCfg && (
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                      gmailReady ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'
                    }`}>
                      {gmailReady ? 'OAuth Ready' : 'OAuth Setup Required'}
                    </span>
                  )}
                </div>
                <p className="text-slate-500">
                  Connect securely with Google OAuth to sync messages and send directly from your Gmail or Google Workspace inbox.
                </p>
              </div>
            </div>

            {!loadingCfg && !gmailReady && (
              <div role="alert" className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 space-y-1.5">
                <div className="font-bold flex items-center gap-1.5">
                  <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
                  <span>Google OAuth configuration needed</span>
                </div>
                <p className="text-[11px] leading-relaxed">
                  {missingGmailReason} Add your <strong>Google OAuth Client ID</strong>, <strong>Client Secret</strong>, and add this authorized Redirect URI in Google Cloud Console before connecting:
                </p>
                {gmailCfg?.redirectUri && (
                  <div className="font-mono text-[10px] bg-white border border-amber-200 rounded px-2 py-1 text-slate-700 break-all">
                    {gmailCfg.redirectUri}
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              {gmailReady ? (
                <>
                  {gmailAccounts.length === 0 ? (
                    <a
                      href={api.getGmailConnectHref()}
                      className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold flex items-center gap-1.5"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Connect Gmail</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  ) : (
                    <>
                      <a
                        href={api.getGmailConnectHref()}
                        className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold flex items-center gap-1.5"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Connect another Gmail account</span>
                        <ExternalLink className="w-3 h-3" />
                      </a>
                      <span className="text-[11px] text-emerald-700 flex items-center gap-1 font-medium">
                        <CheckCircle2 className="w-3.5 h-3.5" /> {gmailAccounts.length} Gmail account(s) connected
                      </span>
                    </>
                  )}
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenGmailOAuthSetup();
                  }}
                  className="px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-bold flex items-center gap-1.5"
                >
                  <KeyRound className="w-3.5 h-3.5" /> Configure Google OAuth
                </button>
              )}
            </div>
          </div>

          {/* Option 2: Outlook */}
          <div className="p-4 rounded-2xl border border-slate-200 bg-white space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-bold text-slate-900">Outlook / Microsoft 365</span>
                  {!loadingCfg && (
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                      outlookConfigured ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'
                    }`}>
                      {outlookConfigured ? 'OAuth Ready' : 'OAuth Setup Required'}
                    </span>
                  )}
                </div>
                <p className="text-slate-500">
                  Connect Outlook.com, Hotmail, or Microsoft 365 accounts via Microsoft sign-in.
                </p>
              </div>
            </div>

            {!loadingCfg && !outlookConfigured && (
              <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200 text-slate-600 text-[11px]">
                Microsoft Client ID and Client Secret are not configured yet. Configure them in Settings before signing in with Outlook.
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              {outlookConfigured ? (
                <a
                  href={api.getOutlookConnectHref()}
                  className="px-4 py-2 rounded-xl bg-sky-600 hover:bg-sky-700 text-white font-bold flex items-center gap-1.5"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Connect Outlook</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenOutlookSetup();
                  }}
                  className="px-4 py-2 rounded-xl bg-sky-600 hover:bg-sky-700 text-white font-bold flex items-center gap-1.5"
                >
                  <KeyRound className="w-3.5 h-3.5" /> Configure Outlook OAuth
                </button>
              )}
            </div>
          </div>

          {/* Option 3: Custom SMTP/IMAP */}
          <div className="p-4 rounded-2xl border border-slate-200 bg-white flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <div className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <Server className="w-4 h-4 text-slate-700" />
                <span>Custom Email (SMTP / IMAP)</span>
              </div>
              <p className="text-slate-500">
                Connect any business domain, Zoho, Fastmail, or hosting email using SMTP &amp; IMAP credentials.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenSmtpModal();
              }}
              className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold flex items-center gap-1.5"
            >
              <Plus className="w-3.5 h-3.5" /> Add SMTP/IMAP account
            </button>
          </div>
        </div>

        <div className="flex items-center justify-between pt-2 border-t border-slate-100 text-[11px] text-slate-500">
          <span className="flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
            OAuth tokens and secrets are stored encrypted on the server and never exposed in your browser.
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-xl border border-slate-200 hover:bg-slate-50 font-semibold text-slate-700"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
