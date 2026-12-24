import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Loader2, Play, Plus } from 'lucide-react';
import { api } from '../api';
import type { Channel } from '../types';

interface UplikaConnectRowProps {
  platform: 'instagram' | 'facebook';
  /** Content of the key field: empty, a new key, or the masked saved key. */
  apiKey: string;
  /** Called after a connection, so the rest of the app shows the account too. */
  onConnected?: () => void | Promise<void>;
}

const NAMES = {
  instagram: { button: 'Instagram', account: 'Instagram account' },
  facebook: { button: 'Facebook', account: 'Facebook Page' }
};

/** Shows what is connected for a platform and connects it with the Uplika key, straight from Settings. */
export function UplikaConnectRow({ platform, apiKey, onConnected }: UplikaConnectRowProps) {
  const [accounts, setAccounts] = useState<Channel[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const names = NAMES[platform];

  const load = useCallback(async () => {
    try {
      setAccounts((await api.getChannels()).filter(c => c.platform === platform));
    } catch {
      // The list is only informative here; connecting still reports its own errors.
    }
  }, [platform]);

  useEffect(() => { void load(); }, [load]);

  const run = async (id: string, action: () => Promise<string>) => {
    setBusy(id);
    setResult(null);
    try {
      setResult({ ok: true, msg: await action() });
    } catch (err) {
      setResult({ ok: false, msg: err instanceof Error ? err.message : 'Something went wrong.' });
    } finally {
      setBusy(null);
    }
  };

  const connect = () => run('connect', async () => {
    const data = { apiKey: apiKey.trim() || undefined, saveKey: true };
    const res = platform === 'facebook' ? await api.connectFacebook(data) : await api.connectUplika(data);
    await load();
    await onConnected?.();
    const what = res.count > 1 ? `${res.count} ${names.account}s` : `${names.account} "${res.displayName}"`;
    return `Connected ${what}. It is now in Connected Accounts too.`;
  });

  return (
    <div className="space-y-2" data-testid={`settings-connect-${platform}`}>
      <div className="p-3 bg-slate-50 rounded-xl border border-slate-200/60 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-1 text-xs text-slate-700">
          {accounts.length === 0 && <span className="text-slate-500">No {names.account} connected yet.</span>}
          {accounts.map(account => (
            <div key={account.id} className="flex flex-wrap items-center gap-2">
              <CheckCircle2 className={`w-3.5 h-3.5 ${account.status === 'active' ? 'text-emerald-600' : 'text-amber-500'}`} />
              <span className="font-semibold">{account.display_name}</span>
              <span className="text-slate-500">{account.status === 'active' ? 'Connected' : account.status}</span>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => run(account.id, async () => (await api.testChannelConnection(account.id)).message)}
                className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-100 disabled:opacity-50"
              >
                {busy === account.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />} Test
              </button>
            </div>
          ))}
        </div>
        <button
          type="button"
          onClick={connect}
          disabled={busy !== null}
          className={`inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold text-white shadow-xs disabled:opacity-60 ${
            platform === 'facebook' ? 'bg-blue-600 hover:bg-blue-700' : 'bg-pink-600 hover:bg-pink-700'
          }`}
        >
          {busy === 'connect' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
          {busy === 'connect' ? 'Connecting...' : `${accounts.length > 0 ? 'Reconnect' : 'Connect'} ${names.button}`}
        </button>
      </div>
      {result && (
        <p role={result.ok ? 'status' : 'alert'} className={`text-xs font-medium ${result.ok ? 'text-emerald-700' : 'text-rose-700'}`}>
          {result.msg}
        </p>
      )}
    </div>
  );
}
