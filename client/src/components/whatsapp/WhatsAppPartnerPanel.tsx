import React, { useEffect, useMemo, useState } from 'react';
import { Check, Copy, ExternalLink, Loader2, RefreshCw, Save } from 'lucide-react';
import { api } from '../../api';
import type { WhatsAppAccount, WhatsAppBspProvider, WhatsAppBspWebhook } from '../../types';

interface Props {
  accounts: WhatsAppAccount[];
  onReloadAccounts: () => Promise<void>;
  onNotify: (type: 'ok' | 'err', text: string) => void;
}

const NEW = 'new';
const inputClass = 'w-full mt-1 px-3 py-2 border border-slate-200 rounded-xl text-xs';
const emptyBasics = { account_name: '', business_name: '', phone_number: '', is_default: false };

/** Connects WhatsApp through one partner service. Meta Cloud API accounts are never edited here. */
export const WhatsAppPartnerPanel: React.FC<Props> = ({ accounts, onReloadAccounts, onNotify }) => {
  const partnerAccounts = useMemo(() => accounts.filter((a) => a.bsp), [accounts]);
  const [providers, setProviders] = useState<WhatsAppBspProvider[]>([]);
  const [loadError, setLoadError] = useState('');
  const [selectedId, setSelectedId] = useState(NEW);
  const [providerId, setProviderId] = useState('');
  const [basics, setBasics] = useState(emptyBasics);
  const [credentials, setCredentials] = useState<Record<string, string>>({});
  const [webhookSecret, setWebhookSecret] = useState('');
  const [webhook, setWebhook] = useState<WhatsAppBspWebhook | null>(null);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const editing = partnerAccounts.find((a) => a.id === selectedId) || null;
  const provider = providers.find((p) => p.id === providerId) || null;

  useEffect(() => {
    api.getWhatsAppBspProviders()
      .then((list) => {
        setProviders(list);
        setProviderId((current) => current || list[0]?.id || '');
      })
      .catch((err) => setLoadError(err.message));
  }, []);

  const openAccount = async (id: string) => {
    setSelectedId(id);
    setResult(null);
    setWebhook(null);
    setWebhookSecret('');
    const acct = partnerAccounts.find((a) => a.id === id);
    if (!acct?.bsp) {
      setBasics(emptyBasics);
      setCredentials({});
      return;
    }
    setProviderId(acct.bsp.provider);
    setBasics({
      account_name: acct.account_name || '',
      business_name: acct.business_name || '',
      phone_number: acct.phone_number || '',
      is_default: Boolean(acct.is_default)
    });
    setCredentials({ ...acct.bsp.config });
    try {
      setWebhook(await api.getWhatsAppBspWebhookAddress(id));
    } catch (err: any) {
      setResult({ ok: false, message: err.message });
    }
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!provider) return;
    setBusy(true);
    setResult(null);
    try {
      const saved = await api.saveWhatsAppBspAccount(
        { provider: provider.id, ...basics, credentials, webhook_secret: webhookSecret, verifyOnSave: true },
        editing?.id
      );
      setSelectedId(saved.account.id);
      setCredentials({ ...(saved.account.bsp?.config || {}) });
      setWebhookSecret('');
      setWebhook(saved.webhook);
      setResult(
        saved.check?.ok
          ? { ok: true, message: `Saved. ${saved.check.message}` }
          : { ok: false, message: `Saved, but the key check did not pass: ${saved.check?.message || 'no answer from the partner.'}` }
      );
      await onReloadAccounts();
    } catch (err: any) {
      setResult({ ok: false, message: err.message });
    } finally {
      setBusy(false);
    }
  };

  const regenerate = async () => {
    if (!editing) return;
    if (!window.confirm('Make a new webhook address? The current one stops working until you paste the new one at the partner.')) return;
    try {
      setWebhook(await api.getWhatsAppBspWebhookAddress(editing.id, true));
      onNotify('ok', 'New webhook address created. Paste it at the partner.');
    } catch (err: any) {
      onNotify('err', err.message);
    }
  };

  const copyWebhook = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      onNotify('err', 'Could not copy. Select the address and copy it by hand.');
    }
  };

  return (
    <section data-testid="whatsapp-partner-panel" className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4 text-xs">
      <div>
        <h3 className="text-sm font-bold text-slate-900">Connect through a partner service</h3>
        <p className="text-slate-600 mt-1">
          Use this if your number is with AiSensy, Interakt, WATI or Gupshup. You only need one of them.
          Numbers connected directly to Meta are not affected.
        </p>
      </div>

      {loadError && <p role="alert" className="text-rose-700">{loadError}</p>}

      {partnerAccounts.length > 0 && (
        <label className="block font-semibold text-slate-700">
          Partner number
          <select value={selectedId} onChange={(e) => openAccount(e.target.value)} className={inputClass}>
            <option value={NEW}>Add a new number</option>
            {partnerAccounts.map((a) => (
              <option key={a.id} value={a.id}>{a.account_name} ({a.bsp?.label})</option>
            ))}
          </select>
        </label>
      )}

      {provider && (
        <form onSubmit={save} className="space-y-3">
          <label className="block font-semibold text-slate-700">
            Partner
            <select
              value={providerId}
              onChange={(e) => { setProviderId(e.target.value); setCredentials({}); setWebhookSecret(''); setResult(null); }}
              disabled={Boolean(editing)}
              className={inputClass}
            >
              {providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </label>
          <a href={provider.docsUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-semibold text-emerald-700 hover:underline">
            {provider.label} developer docs <ExternalLink className="w-3 h-3" />
          </a>

          <label className="block font-semibold text-slate-700">
            Name for this number
            <input required value={basics.account_name} onChange={(e) => setBasics({ ...basics, account_name: e.target.value })} className={inputClass} />
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block font-semibold text-slate-700">
              WhatsApp number, with country code
              <input value={basics.phone_number} onChange={(e) => setBasics({ ...basics, phone_number: e.target.value })} placeholder="919876543210" className={inputClass} />
            </label>
            <label className="block font-semibold text-slate-700">
              Business name
              <input value={basics.business_name} onChange={(e) => setBasics({ ...basics, business_name: e.target.value })} className={inputClass} />
            </label>
          </div>

          {provider.fields.map((f) => {
            const isSaved = Boolean(editing?.bsp?.savedSecrets.includes(f.key));
            return (
              <div key={f.key}>
                <label className="block font-semibold text-slate-700">
                  {f.label}{f.required ? '' : ' (optional)'}
                  <input
                    type={f.secret ? 'password' : 'text'}
                    autoComplete={f.secret ? 'new-password' : 'off'}
                    required={Boolean(f.required) && !isSaved}
                    value={credentials[f.key] || ''}
                    onChange={(e) => setCredentials({ ...credentials, [f.key]: e.target.value })}
                    placeholder={isSaved ? 'Saved. Leave blank to keep it.' : f.placeholder || ''}
                    className={inputClass}
                  />
                </label>
                {f.help && <p className="text-[11px] text-slate-500 mt-1">{f.help}</p>}
              </div>
            );
          })}

          {provider.supportsWebhookSecret && (
            <label className="block font-semibold text-slate-700">
              Webhook secret (optional)
              <input
                type="password"
                autoComplete="new-password"
                value={webhookSecret}
                onChange={(e) => setWebhookSecret(e.target.value)}
                placeholder={editing?.bsp?.hasWebhookSecret ? 'Saved. Leave blank to keep it.' : ''}
                className={inputClass}
              />
            </label>
          )}

          <label className="flex items-center gap-2 text-slate-700">
            <input type="checkbox" checked={basics.is_default} onChange={(e) => setBasics({ ...basics, is_default: e.target.checked })} />
            Use this as the default WhatsApp number
          </label>

          <button type="submit" disabled={busy} className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white rounded-xl font-bold flex items-center justify-center gap-1.5">
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />} Save and check key
          </button>
        </form>
      )}

      {result && (
        <p role="status" className={`rounded-xl border px-3 py-2 ${result.ok ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-rose-50 border-rose-200 text-rose-800'}`}>
          {result.message}
        </p>
      )}

      {webhook && (
        <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 space-y-2">
          <p className="font-semibold text-slate-800">Webhook address for incoming messages</p>
          <code className="block font-mono text-[11px] text-slate-700 break-all">{webhook.url || webhook.path}</code>
          {webhook.publicAddressReady && webhook.url ? (
            <p className="text-slate-600">{webhook.hint}</p>
          ) : (
            <p className="text-amber-800">
              This app has no public https address yet, so the partner cannot deliver incoming messages.
              Set BACKEND_PUBLIC_URL to your public address, restart the app, then copy the full address from here.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {webhook.url && webhook.publicAddressReady && (
              <button type="button" onClick={() => copyWebhook(webhook.url as string)} className="px-2.5 py-1.5 border border-slate-200 bg-white rounded-lg font-semibold flex items-center gap-1">
                {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />} {copied ? 'Copied' : 'Copy address'}
              </button>
            )}
            {editing && (
              <button type="button" onClick={regenerate} className="px-2.5 py-1.5 border border-slate-200 bg-white rounded-lg flex items-center gap-1">
                <RefreshCw className="w-3 h-3" /> New address
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
};
