import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Briefcase,
  CheckCircle2,
  ExternalLink,
  FileText,
  LoaderCircle,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  X
} from 'lucide-react';
import { api, resolveMediaUrl } from '../api';

type Platform = 'telegram' | 'instagram';

interface DailyJobsConfig {
  maxAgeDays: number;
  folder: { sendFrom: string; sendUntil: string };
  whatsapp: { enabled: boolean; monthlyLimit: number };
  telegramLeads: { enabled: boolean; maxPerRun: number };
  brand: { name: string; tagline: string; website: string; email: string; whatsapp: string; disclaimer: string };
  targets: Record<Platform, string[]>;
  email: { enabled: boolean; accountId: string; listId: number | null; maxPerRun: number; maxPerDay: number };
}

interface DailyJobsSettings {
  enabled: boolean;
  timezone: string;
  config: DailyJobsConfig;
}

interface SettingsResponse {
  settings: DailyJobsSettings;
  now: { date: string; minutes: number };
  checks: { jobsFolder?: string; publicUrl: boolean };
  options: {
    targets: { id: string; platform: string; name: string; status: string }[];
    emailLists: { id: number; name: string; member_count: number }[];
    emailAccounts: { id: string; email_address: string; provider: string; status: string }[];
  };
}

interface RunRow {
  id: number;
  run_date: string;
  trigger: 'schedule' | 'manual' | 'file';
  status: string;
  step: string | null;
  ai_cost_usd: string | number;
  error: string | null;
  job_count: number;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
}

interface AssetFile { assetId: string; url: string; name: string; sizeBytes?: number }

interface RunDetail {
  id: number;
  runDate: string;
  trigger: string;
  status: string;
  step: string | null;
  error: string | null;
  aiCostUsd: number;
  jobs: Record<string, string>[];
  dropped: { title: string; reason: string }[];
  content: Record<string, string>;
  assets: { files?: Record<string, AssetFile>; errors?: Record<string, string> };
  deliveries: { channel: string; target_id: string; status: string; external_url: string | null; detail: string | null }[];
}

const STATUS_STYLES: Record<string, string> = {
  completed: 'bg-emerald-100 text-emerald-800',
  partial: 'bg-amber-100 text-amber-800',
  failed: 'bg-rose-100 text-rose-800',
  running: 'bg-blue-100 text-blue-800',
  queued: 'bg-slate-100 text-slate-700',
  no_jobs: 'bg-slate-100 text-slate-700',
  sent: 'bg-emerald-100 text-emerald-800',
  skipped: 'bg-slate-100 text-slate-700',
  pending: 'bg-slate-100 text-slate-700'
};

const STEP_LABELS: Record<string, string> = {
  reading_file: 'Reading the job file from the folder',
  building_pack: 'Making the image, GIF, PDF and video',
  publishing: 'Posting',
  done: 'Done'
};

const PLATFORM_LABELS: Record<Platform, string> = { telegram: 'Telegram channels', instagram: 'Instagram' };

function Badge({ status }: { status: string }) {
  return (
    <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ${STATUS_STYLES[status] || 'bg-slate-100 text-slate-700'}`}>
      {status.replace('_', ' ')}
    </span>
  );
}

function Section({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
      <h3 className="text-base font-semibold text-slate-900">{title}</h3>
      {subtitle && <p className="mt-0.5 text-sm text-slate-500">{subtitle}</p>}
      <div className="mt-4">{children}</div>
    </section>
  );
}

const inputCls = 'w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500';

export const DailyJobsView: React.FC = () => {
  const [data, setData] = useState<SettingsResponse | null>(null);
  const [draft, setDraft] = useState<DailyJobsSettings | null>(null);
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [starting, setStarting] = useState(false);
  const [folderBusy, setFolderBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const [s, r] = await Promise.all([api.getDailyJobsSettings(), api.getDailyJobsRuns()]);
      setData(s);
      setDraft((prev) => prev ?? s.settings);
      setRuns(r);
    } catch (err: any) {
      setMessage({ kind: 'error', text: err.message || 'Could not load Daily Jobs' });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const active = runs.some((r) => r.status === 'queued' || r.status === 'running');
  useEffect(() => {
    if (!active) return undefined;
    const t = window.setInterval(async () => {
      try {
        setRuns(await api.getDailyJobsRuns());
        if (detail) setDetail(await api.getDailyJobsRun(detail.id));
      } catch {
        // keep polling quietly
      }
    }, 5000);
    return () => window.clearInterval(t);
  }, [active, detail]);

  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(data?.settings), [draft, data]);

  const update = (patch: Partial<DailyJobsSettings>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const updateConfig = (patch: Partial<DailyJobsConfig>) => setDraft((d) => (d ? { ...d, config: { ...d.config, ...patch } } : d));
  const updateBrand = (key: keyof DailyJobsConfig['brand'], value: string) =>
    setDraft((d) => (d ? { ...d, config: { ...d.config, brand: { ...d.config.brand, [key]: value } } } : d));
  const updateEmail = (patch: Partial<DailyJobsConfig['email']>) =>
    setDraft((d) => (d ? { ...d, config: { ...d.config, email: { ...d.config.email, ...patch } } } : d));
  const toggleTarget = (platform: Platform, id: string) =>
    setDraft((d) => {
      if (!d) return d;
      const list = d.config.targets[platform] || [];
      const next = list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
      return { ...d, config: { ...d.config, targets: { ...d.config.targets, [platform]: next } } };
    });

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    setMessage(null);
    try {
      const saved = await api.saveDailyJobsSettings(draft);
      setDraft(saved);
      setData((d) => (d ? { ...d, settings: saved } : d));
      setMessage({ kind: 'ok', text: 'Saved.' });
    } catch (err: any) {
      setMessage({ kind: 'error', text: err.message || 'Could not save' });
    } finally {
      setSaving(false);
    }
  };

  const testFolder = async () => {
    setFolderBusy(true);
    setMessage(null);
    try {
      const r = await api.testDailyJobsFolder();
      setMessage({ kind: 'ok', text: r.file ? `The newest file, ${r.file}, has ${r.jobCount} jobs and ${r.sent ? 'was already used by a run' : 'is waiting to be sent'}.` : 'There is no job file from the last 24 hours in the folder.' });
    } catch (err: any) {
      setMessage({ kind: 'error', text: err.message || 'Could not check the folder' });
    } finally {
      setFolderBusy(false);
    }
  };

  const runNow = async () => {
    setStarting(true);
    setMessage(null);
    try {
      const { runId } = await api.runDailyJobsNow();
      setMessage({ kind: 'ok', text: `Run #${runId} started. It takes about 3 to 8 minutes.` });
      setRuns(await api.getDailyJobsRuns());
    } catch (err: any) {
      setMessage({ kind: 'error', text: err.message || 'Could not start a run' });
    } finally {
      setStarting(false);
    }
  };

  const retry = async (id: number) => {
    try {
      await api.retryDailyJobsRun(id);
      setRuns(await api.getDailyJobsRuns());
      setMessage({ kind: 'ok', text: `Run #${id} is retrying from the step that failed.` });
    } catch (err: any) {
      setMessage({ kind: 'error', text: err.message || 'Could not retry' });
    }
  };

  const openRun = async (id: number) => {
    try {
      setDetail(await api.getDailyJobsRun(id));
    } catch (err: any) {
      setMessage({ kind: 'error', text: err.message || 'Could not open the run' });
    }
  };

  if (loading || !draft || !data) {
    return (
      <div className="flex items-center gap-2 p-8 text-slate-500">
        <LoaderCircle className="h-5 w-5 animate-spin" /> Loading Daily Jobs…
      </div>
    );
  }

  const targetsFor = (platform: Platform) => data.options.targets.filter((t) => t.platform === platform);
  const cfg = draft.config;

  return (
    <div className="mx-auto max-w-6xl space-y-5 p-4 md:p-6">
      <div className="flex flex-col gap-4 rounded-xl bg-gradient-to-r from-[#0B1F3A] to-[#16335C] p-5 text-white md:flex-row md:items-center md:justify-between">
        <div className="flex items-start gap-3">
          <Briefcase className="mt-1 h-6 w-6 text-[#F2B705]" />
          <div>
            <h2 className="text-lg font-semibold">Daily job updates</h2>
            <p className="text-sm text-slate-200">
              When a new job file arrives in the folder, the app writes the post, draws the cover image, GIF, brochure and video by itself, and sends
              them to the places you tick below, between {cfg.folder.sendFrom} and {cfg.folder.sendUntil}. No approval step and no AI key.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
            <input type="checkbox" className="h-4 w-4" checked={draft.enabled} onChange={(e) => update({ enabled: e.target.checked })} />
            Send new files automatically
          </label>
          <button
            onClick={runNow}
            disabled={starting || active || dirty}
            title={dirty ? 'Save your changes first' : active ? 'A run is already in progress' : 'Read the newest file and send it now'}
            className="inline-flex items-center gap-2 rounded-lg bg-[#F2B705] px-4 py-2 text-sm font-semibold text-[#0B1F3A] disabled:opacity-50"
          >
            {starting ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />} Run now
          </button>
        </div>
      </div>

      {!data.checks.publicUrl && (
        <p className="flex gap-2 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          <AlertCircle className="h-4 w-4 shrink-0" />
          This app has no public https address yet. Instagram accounts connected with Meta login get the video as a Reel instead of the image, WhatsApp partner numbers get text without the image, and people unsubscribe from the email by sending a reply. Everything else works as usual.
        </p>
      )}

      {message && (
        <div className={`flex items-center justify-between rounded-lg px-4 py-2 text-sm ${message.kind === 'ok' ? 'bg-emerald-50 text-emerald-800' : 'bg-rose-50 text-rose-800'}`}>
          <span>{message.text}</span>
          <button onClick={() => setMessage(null)} aria-label="Close"><X className="h-4 w-4" /></button>
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-2">
        <Section title="Job files and timing" subtitle="A new file arrives every few hours. Jobs already posted in the last 30 days are left out.">
          <p className="break-all text-sm text-slate-700">Folder on this computer: <strong>{data.checks.jobsFolder}</strong></p>
          <div className="mt-3 grid grid-cols-2 gap-3">
            <label className="text-sm text-slate-700">Send from
              <input type="time" className={inputCls} value={cfg.folder.sendFrom} onChange={(e) => updateConfig({ folder: { ...cfg.folder, sendFrom: e.target.value } })} />
            </label>
            <label className="text-sm text-slate-700">Send until
              <input type="time" className={inputCls} value={cfg.folder.sendUntil} onChange={(e) => updateConfig({ folder: { ...cfg.folder, sendUntil: e.target.value } })} />
            </label>
            <label className="text-sm text-slate-700">Time zone
              <input className={inputCls} value={draft.timezone} onChange={(e) => update({ timezone: e.target.value })} />
            </label>
            <label className="text-sm text-slate-700">Skip jobs older than (days)
              <input type="number" min={1} max={30} className={inputCls} value={cfg.maxAgeDays} onChange={(e) => updateConfig({ maxAgeDays: Number(e.target.value) })} />
            </label>
          </div>
          <p className="mt-2 text-xs text-slate-500">Files that arrive outside these hours go out together at the start time, so nobody is messaged at night.</p>
          <button onClick={testFolder} disabled={folderBusy} title="Reads the folder, sends nothing" className="mt-3 rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-medium disabled:opacity-50">Check folder</button>
        </Section>

        <Section title="Where to post" subtitle="Pick the accounts. Connect new ones under Connected Accounts.">
          {(['telegram', 'instagram'] as Platform[]).map((platform) => (
            <div key={platform} className="mb-4">
              <p className="text-sm font-semibold text-slate-800">{PLATFORM_LABELS[platform]}</p>
              {targetsFor(platform).length === 0 ? (
                <p className="text-sm text-slate-500">
                  {platform === 'instagram' ? 'Not connected yet. It is skipped until you connect it.' : 'No connected accounts.'}
                </p>
              ) : (
                <div className="mt-1 flex flex-wrap gap-2">
                  {targetsFor(platform).map((t) => (
                    <label key={t.id} className="flex items-center gap-2 rounded-lg border border-slate-200 px-3 py-1.5 text-sm">
                      <input type="checkbox" checked={(cfg.targets[platform] || []).includes(t.id)} onChange={() => toggleTarget(platform, t.id)} />
                      {t.name}
                      {t.status && t.status !== 'active' && <span className="text-xs text-amber-700">({t.status})</span>}
                    </label>
                  ))}
                </div>
              )}
              {platform === 'telegram' && (
                <label className="mt-2 flex items-center gap-2 text-sm text-slate-800">
                  <input type="checkbox" checked={cfg.telegramLeads.enabled} onChange={(e) => updateConfig({ telegramLeads: { ...cfg.telegramLeads, enabled: e.target.checked } })} />
                  Also message each lead who has chatted with your bots. They can send /stopjobs to stop.
                </label>
              )}
            </div>
          ))}
          <p className="text-sm font-semibold text-slate-800">WhatsApp</p>
          <label className="mt-1 flex items-center gap-2 text-sm text-slate-800">
            <input type="checkbox" checked={cfg.whatsapp.enabled} onChange={(e) => updateConfig({ whatsapp: { ...cfg.whatsapp, enabled: e.target.checked } })} />
            Message people who wrote to your WhatsApp number in the last 24 hours. They can reply STOP to stop.
          </label>
          <label className="mt-2 block text-sm text-slate-700">Most WhatsApp replies per month, per number
            <input type="number" min={1} max={100000} className={inputCls} value={cfg.whatsapp.monthlyLimit} onChange={(e) => updateConfig({ whatsapp: { ...cfg.whatsapp, monthlyLimit: Number(e.target.value) } })} />
          </label>
          <p className="mt-1 text-xs text-slate-500">Meta gives each number 1,000 free replies a month. Anyone who has not written in the last 24 hours needs a paid template, so the app leaves them out.</p>
        </Section>

        <Section title="Email to your contacts" subtitle="Upload contact sheets in Email > Contacts (Excel or CSV) into a list, then pick that list here.">
          <label className="flex items-center gap-2 text-sm font-medium text-slate-800">
            <input type="checkbox" checked={cfg.email.enabled} onChange={(e) => updateEmail({ enabled: e.target.checked })} /> Email each new batch of jobs
          </label>
          <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
            <label className="text-sm text-slate-700">Send from
              <select className={inputCls} value={cfg.email.accountId} onChange={(e) => updateEmail({ accountId: e.target.value })}>
                <option value="">Default email account</option>
                {data.options.emailAccounts.map((a) => (
                  <option key={a.id} value={a.id}>{a.email_address} ({a.provider})</option>
                ))}
              </select>
            </label>
            <label className="text-sm text-slate-700">Contact list
              <select className={inputCls} value={cfg.email.listId ?? ''} onChange={(e) => updateEmail({ listId: e.target.value ? Number(e.target.value) : null })}>
                <option value="">Choose a list</option>
                {data.options.emailLists.map((l) => (
                  <option key={l.id} value={l.id}>{l.name} ({l.member_count})</option>
                ))}
              </select>
            </label>
            <label className="text-sm text-slate-700">Most emails per run
              <input type="number" min={1} max={2000} className={inputCls} value={cfg.email.maxPerRun} onChange={(e) => updateEmail({ maxPerRun: Number(e.target.value) })} />
            </label>
            <label className="text-sm text-slate-700">Most emails in 24 hours
              <input type="number" min={1} max={2000} className={inputCls} value={cfg.email.maxPerDay} onChange={(e) => updateEmail({ maxPerDay: Number(e.target.value) })} />
            </label>
          </div>
          <p className="mt-2 text-xs text-slate-500">
            A personal Gmail account can send about 500 emails a day, Google Workspace about 2,000. Unsubscribed and bounced contacts are skipped automatically, and every email has an unsubscribe option.
          </p>
          <button
            className="mt-2 text-sm font-medium text-indigo-700 hover:underline"
            onClick={() => window.dispatchEvent(new CustomEvent('sm:navigate-tab', { detail: { tab: 'email' } }))}
          >
            Open Email to upload contact sheets
          </button>
        </Section>

        <Section title="Brand on the posts" subtitle="Shown on the image, video, brochure and email.">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {(['name', 'tagline', 'website', 'whatsapp', 'email'] as const).map((key) => (
              <label key={key} className="text-sm capitalize text-slate-700">{key}
                <input className={inputCls} value={cfg.brand[key]} onChange={(e) => updateBrand(key, e.target.value)} />
              </label>
            ))}
          </div>
          <label className="mt-3 block text-sm text-slate-700">Note at the bottom (no job or placement promises)
            <textarea rows={2} className={inputCls} value={cfg.brand.disclaimer} onChange={(e) => updateBrand('disclaimer', e.target.value)} />
          </label>
        </Section>
      </div>

      <div className="flex justify-end">
        <button onClick={save} disabled={!dirty || saving} className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
          {saving ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Save settings
        </button>
      </div>

      <Section title="Run history">
        <div className="mb-2 flex justify-end">
          <button onClick={load} className="inline-flex items-center gap-1 text-sm text-slate-600 hover:text-slate-900"><RefreshCw className="h-4 w-4" /> Refresh</button>
        </div>
        {runs.length === 0 ? (
          <p className="text-sm text-slate-500">No runs yet. Press Run now to try it.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead className="text-left text-xs uppercase text-slate-500">
                <tr><th className="py-2 pr-3">Run</th><th className="pr-3">Date</th><th className="pr-3">Type</th><th className="pr-3">Status</th><th className="pr-3">Jobs</th><th /></tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {runs.map((r) => (
                  <tr key={r.id} className="align-top">
                    <td className="py-2 pr-3 font-medium">#{r.id}</td>
                    <td className="pr-3">{r.run_date}</td>
                    <td className="pr-3">{r.trigger === 'manual' ? 'Run now' : r.trigger === 'file' ? 'New file' : 'Daily'}</td>
                    <td className="pr-3">
                      <Badge status={r.status} />
                      {r.status === 'running' && r.step && r.step !== 'done' && <div className="mt-1 text-xs text-slate-500">{STEP_LABELS[r.step] || r.step}</div>}
                      {r.error && <div className="mt-1 max-w-md text-xs text-rose-700">{r.error}</div>}
                    </td>
                    <td className="pr-3">{r.job_count}</td>
                    <td className="space-x-3 whitespace-nowrap">
                      <button className="text-indigo-700 hover:underline" onClick={() => openRun(r.id)}>Open</button>
                      {(r.status === 'failed' || r.status === 'partial') && (
                        <button className="inline-flex items-center gap-1 text-slate-700 hover:underline" onClick={() => retry(r.id)}><RotateCcw className="h-3 w-3" /> Retry</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      {detail && <RunDetailPanel run={detail} onClose={() => setDetail(null)} />}
    </div>
  );
};

const RunDetailPanel: React.FC<{ run: RunDetail; onClose: () => void }> = ({ run, onClose }) => {
  const files = run.assets.files || {};
  const errors = run.assets.errors || {};
  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/30" onClick={onClose}>
      <div className="h-full w-full max-w-3xl overflow-y-auto bg-white p-6 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between">
          <div>
            <h3 className="text-lg font-semibold">Run #{run.id} · {run.runDate}</h3>
            <div className="mt-1 flex items-center gap-2 text-sm text-slate-500"><Badge status={run.status} /></div>
          </div>
          <button onClick={onClose} aria-label="Close"><X className="h-5 w-5" /></button>
        </div>
        {run.error && <p className="mt-3 rounded-lg bg-rose-50 p-3 text-sm text-rose-800">{run.error}</p>}

        <h4 className="mt-6 font-semibold">Posted to</h4>
        {run.deliveries.length === 0 ? <p className="text-sm text-slate-500">Nothing posted yet.</p> : (
          <ul className="mt-2 space-y-1 text-sm">
            {run.deliveries.map((d) => (
              <li key={`${d.channel}-${d.target_id}`} className="flex flex-wrap items-center gap-2">
                <span className="w-20 font-medium capitalize">{d.channel}</span>
                <Badge status={d.status} />
                {d.external_url && /^https?:/.test(d.external_url) && (
                  <a className="inline-flex items-center gap-1 text-indigo-700 hover:underline" href={d.external_url} target="_blank" rel="noreferrer">Open <ExternalLink className="h-3 w-3" /></a>
                )}
                {d.detail && <span className="text-xs text-slate-500">{d.detail}</span>}
              </li>
            ))}
          </ul>
        )}

        <h4 className="mt-6 font-semibold">Files</h4>
        <div className="mt-2 grid grid-cols-2 gap-3">
          {files.image && <img src={resolveMediaUrl(files.image.url)} alt="Template image" className="w-full rounded-lg border" />}
          {files.gif && <img src={resolveMediaUrl(files.gif.url)} alt="Animated GIF" className="w-full rounded-lg border" />}
          {files.video && <video src={resolveMediaUrl(files.video.url)} controls className="w-full rounded-lg border" />}
          {files.brochure && (
            <a href={resolveMediaUrl(files.brochure.url)} target="_blank" rel="noreferrer" className="flex items-center justify-center gap-2 rounded-lg border p-6 text-sm text-indigo-700 hover:bg-slate-50">
              <FileText className="h-5 w-5" /> Open brochure PDF
            </a>
          )}
        </div>
        {Object.entries(errors).map(([k, v]) => (
          <p key={k} className="mt-2 text-xs text-rose-700">{k}: {v}</p>
        ))}

        <h4 className="mt-6 font-semibold">Jobs ({run.jobs.length})</h4>
        <ol className="mt-2 list-decimal space-y-2 pl-5 text-sm">
          {run.jobs.map((j, i) => (
            <li key={i}>
              <span className="font-medium">{j.title}</span> · {j.company}
              <div className="text-xs text-slate-500">{[j.location, j.experience, j.lastDate && `Last date ${j.lastDate}`].filter(Boolean).join(' · ')}</div>
              <a className="text-xs text-indigo-700 hover:underline" href={j.applyUrl} target="_blank" rel="noreferrer">{j.applyUrl}</a>
            </li>
          ))}
        </ol>
        {run.dropped.length > 0 && (
          <details className="mt-3 text-sm">
            <summary className="cursor-pointer text-slate-600">{run.dropped.length} jobs left out, and why</summary>
            <ul className="mt-2 list-disc pl-5 text-xs text-slate-500">
              {run.dropped.map((d, i) => <li key={i}>{d.title}: {d.reason}</li>)}
            </ul>
          </details>
        )}

        <h4 className="mt-6 font-semibold">Text</h4>
        {[
          ['Telegram caption', run.content.telegramCaption],
          ['WhatsApp message', run.content.whatsappText],
          ['Instagram caption', run.content.instagramCaption],
          ['Email subject', run.content.emailSubject]
        ].filter(([, v]) => v).map(([label, value]) => (
          <div key={label} className="mt-2">
            <p className="text-xs font-semibold uppercase text-slate-500">{label}</p>
            <pre className="whitespace-pre-wrap rounded-lg bg-slate-50 p-3 text-xs text-slate-800">{value}</pre>
          </div>
        ))}
        {run.status === 'completed' && (
          <p className="mt-4 flex items-center gap-2 text-sm text-emerald-700"><CheckCircle2 className="h-4 w-4" /> Everything for this run is done.</p>
        )}
      </div>
    </div>
  );
};
