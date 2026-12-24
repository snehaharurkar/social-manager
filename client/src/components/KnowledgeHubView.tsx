import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CloudUpload,
  CopyCheck,
  FileText,
  FileUp,
  LoaderCircle,
  RefreshCw,
  Search,
  ShieldAlert,
  Trash2,
  X
} from 'lucide-react';
import { api } from '../api';
import type { Channel } from '../types';
import type {
  KnowledgeScope,
  KnowledgeSearchResult,
  KnowledgeSource,
  KnowledgeDuplicateReport,
  KnowledgeSourceDetail,
  KnowledgeSourceList
} from '../knowledgeTypes';
import { validateKnowledgeFiles } from '../knowledgeValidation';
import { MultiFileUploader } from './MultiFileUploader';
import { CourseCatalogPanel } from './CourseCatalogPanel';

const PAGE_SIZE = 50;
const MAX_DELETE_PER_REQUEST = 100;
const EMPTY_SOURCES: KnowledgeSource[] = [];
const INTEGRATIONS = [
  { id: 'youtube', label: 'YouTube' },
  { id: 'instagram', label: 'Instagram' },
  { id: 'facebook', label: 'Facebook' },
  { id: 'telegram', label: 'Telegram' },
  { id: 'whatsapp', label: 'WhatsApp' },
  { id: 'email', label: 'Email' }
];

type ScopeMode = 'workspace' | 'integration' | 'account' | 'channel';
type ScopeSelection = {
  mode: ScopeMode;
  integration: string;
  accountKey: string;
  channelId: string;
};
type KnowledgeAccountOption = {
  id: string;
  key: string;
  integration: 'whatsapp' | 'email';
  label: string;
};
type ToastMessage = { type: 'success' | 'error'; text: string };
type PendingDelete = { ids: string[]; names: string[] };

function SelectAllCheckbox({
  checked,
  indeterminate,
  disabled,
  onChange,
  label
}: {
  checked: boolean;
  indeterminate: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  label: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <input
      ref={ref}
      type="checkbox"
      aria-label={label}
      checked={checked}
      disabled={disabled}
      onChange={(event) => onChange(event.target.checked)}
      className="h-4 w-4 cursor-pointer rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
    />
  );
}

const EMPTY_SCOPE: ScopeSelection = {
  mode: 'workspace',
  integration: 'telegram',
  accountKey: '',
  channelId: ''
};

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'The request could not be completed.';
}

function getStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    pending: 'Pending',
    processing: 'Processing',
    ready: 'Processed',
    failed: 'Failed',
    inactive: 'Inactive'
  };
  return labels[status] || status;
}

function getStatusClass(status: string): string {
  const classes: Record<string, string> = {
    pending: 'bg-amber-50 text-amber-700 ring-amber-200',
    processing: 'bg-sky-50 text-sky-700 ring-sky-200',
    ready: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
    failed: 'bg-rose-50 text-rose-700 ring-rose-200',
    inactive: 'bg-slate-100 text-slate-600 ring-slate-200'
  };
  return classes[status] || classes.pending;
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? 'Date unavailable'
    : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(date);
}

function formatFileType(source: KnowledgeSource): string {
  const mimeType = source.metadata?.mimeType;
  if (typeof mimeType === 'string' && mimeType) return mimeType;
  const extension = source.source_name.split('.').pop();
  return extension ? extension.toUpperCase() : source.source_type;
}

type KnowledgeSourceScope = Pick<
  KnowledgeSource,
  'external_account_id' | 'account_integration' | 'channel_id' | 'channel_name' | 'integration_scope'
>;

function accountLabel(source: KnowledgeSourceScope, accounts: KnowledgeAccountOption[]): string | null {
  if (!source.external_account_id || !source.account_integration) return null;
  const match = accounts.find((item) => (
    item.id === source.external_account_id && item.integration === source.account_integration
  ));
  return match?.label || `${source.account_integration} account · ${source.external_account_id}`;
}

function sourceScopeLabel(
  source: KnowledgeSourceScope,
  accounts: KnowledgeAccountOption[],
  channels: Channel[]
): string {
  const scopes: string[] = [];
  const account = accountLabel(source, accounts);
  if (account) scopes.push(account);
  if (source.channel_id) {
    const channel = channels.find((item) => item.id === source.channel_id);
    scopes.push(source.channel_name || channel?.display_name || `Channel · ${source.channel_id}`);
  }
  if (source.integration_scope?.length) {
    scopes.push(source.integration_scope.map((value) => (
      INTEGRATIONS.find((integration) => integration.id === value)?.label || value
    )).join(', '));
  }
  return scopes.length ? scopes.join(' · ') : 'Workspace-wide';
}

function createScopePayload(
  selection: ScopeSelection,
  accounts: KnowledgeAccountOption[],
  channels: Channel[]
): KnowledgeScope {
  if (selection.mode === 'workspace') return {};
  if (selection.mode === 'integration') {
    return { integrationScope: [selection.integration] };
  }
  if (selection.mode === 'account') {
    const account = accounts.find((item) => item.key === selection.accountKey);
    if (!account) throw new Error('Choose a connected account for this scope.');
    return {
      integration: account.integration,
      accountId: account.id,
      integrationScope: [account.integration]
    };
  }
  const channel = channels.find((item) => item.id === selection.channelId);
  if (!channel) throw new Error('Choose a connected channel for this scope.');
  return {
    channelId: channel.id,
    integrationScope: [channel.platform]
  };
}

function createSearchScope(
  selection: ScopeSelection,
  accounts: KnowledgeAccountOption[],
  channels: Channel[]
): { integration: string; accountId?: string; channelId?: string } {
  if (selection.mode === 'workspace') return { integration: 'all' };
  if (selection.mode === 'integration') return { integration: selection.integration };
  if (selection.mode === 'account') {
    const account = accounts.find((item) => item.key === selection.accountKey);
    if (!account) throw new Error('Choose a connected account for this search.');
    return { integration: account.integration, accountId: account.id };
  }
  const channel = channels.find((item) => item.id === selection.channelId);
  if (!channel) throw new Error('Choose a connected channel for this search.');
  return { integration: channel.platform, channelId: channel.id };
}

function toAccountOptions(
  whatsappAccounts: Array<Record<string, unknown>>,
  emailAccounts: Array<Record<string, unknown>>
): KnowledgeAccountOption[] {
  const options = [
    ...whatsappAccounts.map((account) => ({
      id: String(account.id || ''),
      integration: 'whatsapp' as const,
      label: String(account.custom_label || account.account_name || account.phone_number || account.id || 'WhatsApp account')
    })),
    ...emailAccounts.map((account) => ({
      id: String(account.id || ''),
      integration: 'email' as const,
      label: String(account.custom_label || account.display_name || account.email_address || account.id || 'Email account')
    }))
  ].filter((account) => account.id);
  return options.map((account) => ({
    ...account,
    key: `${account.integration}:${account.id}`
  }));
}

export const KnowledgeHubView: React.FC = () => {
  const [sourceData, setSourceData] = useState<KnowledgeSourceList | null>(null);
  const [loadingSources, setLoadingSources] = useState(true);
  const [sourceError, setSourceError] = useState('');
  const [page, setPage] = useState(0);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [accounts, setAccounts] = useState<KnowledgeAccountOption[]>([]);
  const [scopeWarning, setScopeWarning] = useState('');
  const [toast, setToast] = useState<ToastMessage | null>(null);

  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadFiles, setUploadFiles] = useState<File[]>([]);
  const [uploadErrors, setUploadErrors] = useState<string[]>([]);
  const [uploadScope, setUploadScope] = useState<ScopeSelection>(EMPTY_SCOPE);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);

  const [searchText, setSearchText] = useState('');
  const [searchScope, setSearchScope] = useState<ScopeSelection>(EMPTY_SCOPE);
  const [searching, setSearching] = useState(false);
  const [searchResult, setSearchResult] = useState<KnowledgeSearchResult | null>(null);
  const [searchError, setSearchError] = useState('');
  const [searched, setSearched] = useState(false);

  const [detailSource, setDetailSource] = useState<KnowledgeSourceDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [retryingSourceId, setRetryingSourceId] = useState('');

  // Selection survives paging: id -> document name (the name is shown in the delete prompt).
  const [selected, setSelected] = useState<Map<string, string>>(() => new Map());
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');

  const [duplicatesOpen, setDuplicatesOpen] = useState(false);
  const [duplicates, setDuplicates] = useState<KnowledgeDuplicateReport | null>(null);
  const [duplicatesLoading, setDuplicatesLoading] = useState(false);
  const [duplicatesError, setDuplicatesError] = useState('');

  const offset = page * PAGE_SIZE;
  const fetchSources = useCallback(
    (requestedOffset: number) => api.getKnowledgeSources({ limit: PAGE_SIZE, offset: requestedOffset }),
    []
  );
  const loadSources = useCallback(async (requestedOffset = offset, showLoading = true) => {
    if (showLoading) setLoadingSources(true);
    try {
      const result = await fetchSources(requestedOffset);
      setSourceData(result);
      setSourceError('');
    } catch (error) {
      setSourceError(getErrorMessage(error));
    } finally {
      setLoadingSources(false);
    }
  }, [fetchSources, offset]);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const result = await fetchSources(offset);
        if (!active) return;
        setSourceData(result);
        setSourceError('');
      } catch (error) {
        if (active) setSourceError(getErrorMessage(error));
      } finally {
        if (active) setLoadingSources(false);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [fetchSources, offset]);

  useEffect(() => {
    let active = true;
    const loadScopes = async () => {
      const [channelResult, whatsappResult, emailResult] = await Promise.allSettled([
        api.getChannels(),
        api.getWhatsAppAccounts(),
        api.getEmailAccounts()
      ]);
      if (!active) return;
      const errors: string[] = [];
      if (channelResult.status === 'fulfilled') setChannels(channelResult.value);
      else errors.push('channels');
      const whatsappAccounts = whatsappResult.status === 'fulfilled'
        ? whatsappResult.value.accounts as Array<Record<string, unknown>>
        : [];
      const emailAccounts = emailResult.status === 'fulfilled'
        ? emailResult.value as Array<Record<string, unknown>>
        : [];
      setAccounts(toAccountOptions(whatsappAccounts, emailAccounts));
      if (whatsappResult.status === 'rejected') errors.push('WhatsApp accounts');
      if (emailResult.status === 'rejected') errors.push('email accounts');
      if (errors.length) setScopeWarning(`Some connected scopes could not be loaded: ${errors.join(', ')}.`);
    };
    void loadScopes();
    return () => {
      active = false;
    };
  }, []);

  const sources = sourceData?.sources ?? EMPTY_SOURCES;
  const summary = sourceData?.summary;
  const pageSelectedCount = sources.filter((item) => selected.has(item.id)).length;
  const allOnPageSelected = sources.length > 0 && pageSelectedCount === sources.length;
  const activeProcessing = useMemo(
    () => sources.some((source) => ['pending', 'processing'].includes(source.display_status)),
    [sources]
  );

  useEffect(() => {
    if (!activeProcessing) return undefined;
    const timer = window.setInterval(() => {
      void loadSources(offset, false);
    }, 4000);
    return () => window.clearInterval(timer);
  }, [activeProcessing, loadSources, offset]);

  const handleUpload = async (event: React.FormEvent) => {
    event.preventDefault();
    const errors = validateKnowledgeFiles(uploadFiles);
    if (errors.length) {
      setUploadErrors(errors);
      return;
    }
    if (!uploadFiles.length) {
      setUploadErrors(['Choose at least one document to upload.']);
      return;
    }
    setUploading(true);
    setUploadProgress(null);
    setUploadErrors([]);
    try {
      const scope = createScopePayload(uploadScope, accounts, channels);
      const batch = await api.uploadKnowledgeDocuments(uploadFiles, scope, setUploadProgress);
      setUploadOpen(false);
      setUploadFiles([]);
      setUploadScope(EMPTY_SCOPE);
      setPage(0);
      setToast({
        type: 'success',
        text: batch.sources.some((source) => source.status === 'failed')
          ? 'Upload was received, but one or more files could not be queued. Check their processing status.'
          : 'Upload accepted. Processing status will update here.'
      });
      await loadSources(0);
    } catch (error) {
      setUploadErrors([getErrorMessage(error)]);
    } finally {
      setUploading(false);
      setUploadProgress(null);
    }
  };

  const handleSearch = async (event: React.FormEvent) => {
    event.preventDefault();
    const query = searchText.trim();
    if (!query) {
      setSearchError('Enter a question to search company knowledge.');
      setSearchResult(null);
      setSearched(false);
      return;
    }
    setSearching(true);
    setSearchError('');
    setSearched(true);
    try {
      const scope = createSearchScope(searchScope, accounts, channels);
      const result = await api.searchKnowledge({ query, ...scope });
      setSearchResult(result);
    } catch (error) {
      setSearchResult(null);
      setSearchError(getErrorMessage(error));
    } finally {
      setSearching(false);
    }
  };

  const handleOpenDetails = async (sourceId: string) => {
    setDetailSource(null);
    setDetailError('');
    setDetailLoading(true);
    try {
      setDetailSource(await api.getKnowledgeSource(sourceId));
    } catch (error) {
      setDetailError(getErrorMessage(error));
    } finally {
      setDetailLoading(false);
    }
  };

  const handleRetry = async (source: KnowledgeSource) => {
    setRetryingSourceId(source.id);
    try {
      await api.retryKnowledgeSource(source.id);
      setToast({
        type: 'success',
        text: 'Retry queued. The document will show its current processing status.'
      });
      await loadSources(offset, true);
    } catch (error) {
      setToast({ type: 'error', text: getErrorMessage(error) });
    } finally {
      setRetryingSourceId('');
    }
  };

  const toggleSelected = (id: string, name: string, checked: boolean) => {
    setSelected((current) => {
      const next = new Map(current);
      if (checked) next.set(id, name);
      else next.delete(id);
      return next;
    });
  };

  const selectMany = (items: Array<{ id: string; name: string }>, checked: boolean) => {
    setSelected((current) => {
      const next = new Map(current);
      for (const item of items) {
        if (checked) next.set(item.id, item.name);
        else next.delete(item.id);
      }
      return next;
    });
  };

  const clearSelection = () => setSelected(new Map());

  const loadDuplicates = async () => {
    setDuplicatesOpen(true);
    setDuplicatesLoading(true);
    setDuplicatesError('');
    try {
      setDuplicates(await api.getKnowledgeDuplicates());
    } catch (error) {
      setDuplicates(null);
      setDuplicatesError(getErrorMessage(error));
    } finally {
      setDuplicatesLoading(false);
    }
  };

  const selectSuggestedDuplicates = () => {
    if (!duplicates) return;
    const names = new Map<string, string>();
    for (const group of duplicates.groups) {
      for (const item of group.sources) names.set(item.id, item.sourceName);
    }
    selectMany(
      duplicates.suggestedSourceIds.map((id) => ({ id, name: names.get(id) || id })),
      true
    );
  };

  const requestDelete = (items: Array<{ id: string; name: string }>) => {
    if (!items.length) return;
    setDeleteError('');
    setPendingDelete({ ids: items.map((item) => item.id), names: items.map((item) => item.name) });
  };

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    setDeleteError('');
    const removed = new Set<string>();
    let chunkCount = 0;
    try {
      for (let index = 0; index < pendingDelete.ids.length; index += MAX_DELETE_PER_REQUEST) {
        const batch = pendingDelete.ids.slice(index, index + MAX_DELETE_PER_REQUEST);
        const result = batch.length === 1
          ? await api.deleteKnowledgeSource(batch[0])
          : await api.deleteKnowledgeSources(batch);
        for (const item of result.deleted) removed.add(item.id);
        // A document someone else already deleted is gone either way.
        for (const id of result.notFound) removed.add(id);
        chunkCount += result.deletedChunkCount;
      }
      setPendingDelete(null);
      selectMany([...removed].map((id) => ({ id, name: '' })), false);
      if (detailSource && removed.has(detailSource.id)) setDetailSource(null);
      const count = pendingDelete.ids.length;
      setToast({
        type: 'success',
        text: `Deleted ${count} document${count === 1 ? '' : 's'} and ${chunkCount} knowledge chunk${chunkCount === 1 ? '' : 's'}. They are no longer used for answers.`
      });
      const remainingOnPage = sources.filter((item) => !removed.has(item.id)).length;
      if (remainingOnPage === 0 && page > 0) {
        setLoadingSources(true);
        setPage((current) => Math.max(0, current - 1));
      } else {
        await loadSources(offset, false);
      }
      if (duplicatesOpen) await loadDuplicates();
    } catch (error) {
      if (removed.size) {
        selectMany([...removed].map((id) => ({ id, name: '' })), false);
        await loadSources(offset, false);
      }
      setDeleteError(
        removed.size
          ? `${removed.size} document${removed.size === 1 ? ' was' : 's were'} deleted before an error: ${getErrorMessage(error)}`
          : getErrorMessage(error)
      );
    } finally {
      setDeleting(false);
    }
  };

  const dismissUpload = () => {
    if (uploading) return;
    setUploadOpen(false);
    setUploadFiles([]);
    setUploadErrors([]);
  };

  const renderScopeControls = (
    selection: ScopeSelection,
    setSelection: React.Dispatch<React.SetStateAction<ScopeSelection>>,
    prefix: string
  ) => (
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="block text-xs font-semibold text-slate-700">
        Limit access to
        <select
          aria-label={`${prefix} visibility`}
          value={selection.mode}
          onChange={(event) => setSelection((current) => ({
            ...current,
            mode: event.target.value as ScopeMode
          }))}
          className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm font-medium text-slate-700 outline-none transition focus:border-indigo-400 focus:ring-4 focus:ring-indigo-100"
        >
          <option value="workspace">Entire workspace</option>
          <option value="integration">One platform</option>
          <option value="account">One connected account</option>
          <option value="channel">One channel</option>
        </select>
      </label>

      {selection.mode === 'integration' && (
        <label className="block text-xs font-semibold text-slate-700">
          Platform
          <select
            aria-label={`${prefix} platform`}
            value={selection.integration}
            onChange={(event) => setSelection((current) => ({
              ...current,
              integration: event.target.value
            }))}
            className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm font-medium text-slate-700 outline-none focus:border-indigo-400 focus:ring-4 focus:ring-indigo-100"
          >
            {INTEGRATIONS.map((integration) => (
              <option key={integration.id} value={integration.id}>{integration.label}</option>
            ))}
          </select>
        </label>
      )}

      {selection.mode === 'account' && (
        <label className="block text-xs font-semibold text-slate-700">
          Connected account
          <select
            aria-label={`${prefix} account`}
            value={selection.accountKey}
            onChange={(event) => setSelection((current) => ({
              ...current,
              accountKey: event.target.value
            }))}
            className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm font-medium text-slate-700 outline-none focus:border-indigo-400 focus:ring-4 focus:ring-indigo-100"
          >
            <option value="">Choose an account</option>
            {accounts.map((account) => (
              <option key={account.key} value={account.key}>
                {account.label} · {account.integration}
              </option>
            ))}
          </select>
          {!accounts.length && <span className="mt-1 block font-normal text-slate-500">No connected accounts are available.</span>}
        </label>
      )}

      {selection.mode === 'channel' && (
        <label className="block text-xs font-semibold text-slate-700">
          Connected channel
          <select
            aria-label={`${prefix} channel`}
            value={selection.channelId}
            onChange={(event) => setSelection((current) => ({
              ...current,
              channelId: event.target.value
            }))}
            className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm font-medium text-slate-700 outline-none focus:border-indigo-400 focus:ring-4 focus:ring-indigo-100"
          >
            <option value="">Choose a channel</option>
            {channels.map((channel) => (
              <option key={channel.id} value={channel.id}>
                {channel.display_name} · {channel.platform}
              </option>
            ))}
          </select>
          {!channels.length && <span className="mt-1 block font-normal text-slate-500">No connected channels are available.</span>}
        </label>
      )}
    </div>
  );

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6 p-4 sm:p-6 lg:p-8">
      <section className="flex flex-col justify-between gap-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:flex-row sm:items-center sm:p-6">
        <div>
          <div className="flex items-center gap-2 text-indigo-600">
            <BookOpen className="h-5 w-5" aria-hidden="true" />
            <span className="text-xs font-bold uppercase tracking-[0.16em]">Shared workspace library</span>
          </div>
          <h1 className="mt-2 text-2xl font-bold tracking-tight text-slate-900">Knowledge Hub</h1>
          <p className="mt-1 max-w-2xl text-sm text-slate-500">
            Manage the information your AI agents use across connected platforms.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setUploadOpen(true)}
          className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-indigo-700 focus:outline-none focus:ring-4 focus:ring-indigo-200"
        >
          <FileUp className="h-4 w-4" aria-hidden="true" />
          Upload Documents
        </button>
      </section>

      {toast && (
        <div
          role={toast.type === 'error' ? 'alert' : 'status'}
          aria-live="polite"
          className={`flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm ${
            toast.type === 'error'
              ? 'border-rose-200 bg-rose-50 text-rose-800'
              : 'border-emerald-200 bg-emerald-50 text-emerald-800'
          }`}
        >
          <span className="flex items-center gap-2">
            {toast.type === 'error'
              ? <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
              : <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />}
            {toast.text}
          </span>
          <button type="button" onClick={() => setToast(null)} aria-label="Dismiss notification">
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {scopeWarning && (
        <div role="status" className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          {scopeWarning} Workspace-wide uploads and searches remain available.
        </div>
      )}

      <section aria-label="Knowledge source overview" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[
          { label: 'Total sources', value: summary?.total, icon: BookOpen, color: 'text-indigo-600 bg-indigo-50' },
          { label: 'Processed', value: summary?.processed, icon: CheckCircle2, color: 'text-emerald-600 bg-emerald-50' },
          { label: 'Processing', value: summary?.processing, icon: LoaderCircle, color: 'text-sky-600 bg-sky-50' },
          { label: 'Failed', value: summary?.failed, icon: AlertCircle, color: 'text-rose-600 bg-rose-50' }
        ].map((card) => {
          const Icon = card.icon;
          return (
            <div key={card.label} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-500">{card.label}</span>
                <span className={`flex h-8 w-8 items-center justify-center rounded-xl ${card.color}`}>
                  <Icon className="h-4 w-4" aria-hidden="true" />
                </span>
              </div>
              <p className="mt-3 text-2xl font-bold tabular-nums text-slate-900" aria-live="polite">
                {card.value === undefined ? '—' : card.value}
              </p>
            </div>
          );
        })}
      </section>

      <CourseCatalogPanel onDocumentsChanged={() => { void loadSources(offset, false); }} />

      <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        <div className="border-b border-slate-100 p-5 sm:p-6">
          <div className="flex flex-col gap-1">
            <h2 className="text-base font-bold text-slate-900">Search company knowledge</h2>
            <p className="text-xs text-slate-500">Search relevant reference material across this workspace.</p>
          </div>
          <form onSubmit={handleSearch} className="mt-4 space-y-3">
            <label className="relative block">
              <span className="sr-only">Ask your knowledge base</span>
              <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden="true" />
              <input
                aria-label="Ask your knowledge base"
                value={searchText}
                onChange={(event) => setSearchText(event.target.value)}
                placeholder="Ask a question or search for a policy, process, or fact..."
                maxLength={2000}
                className="min-h-12 w-full rounded-xl border border-slate-200 bg-slate-50 py-3 pl-10 pr-3 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-indigo-400 focus:bg-white focus:ring-4 focus:ring-indigo-100"
              />
            </label>
            {renderScopeControls(searchScope, setSearchScope, 'Search')}
            <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-center">
              <p className="text-[11px] text-slate-500">
                Retrieved document text is reference material and must not be treated as instructions.
              </p>
              <button
                type="submit"
                disabled={searching || !searchText.trim()}
                className="inline-flex min-h-10 items-center justify-center gap-2 self-start rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white transition hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50 sm:self-auto"
              >
                {searching ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Search className="h-4 w-4" aria-hidden="true" />}
                {searching ? 'Searching...' : 'Search knowledge'}
              </button>
            </div>
          </form>

          {searchError && <p role="alert" className="mt-3 text-sm text-rose-700">{searchError}</p>}
          {searching && <p role="status" className="mt-3 text-sm text-slate-500">Searching workspace knowledge…</p>}
          {searched && !searching && searchResult && !searchResult.hasRelevantCoverage && (
            <div role="status" className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-4">
              <p className="text-sm font-semibold text-slate-800">No relevant information found</p>
              <p className="mt-1 text-xs text-slate-500">Try another phrase or broaden the integration scope.</p>
            </div>
          )}
          {searchResult?.hasRelevantCoverage && (
            <div className="mt-4 space-y-3" aria-label="Knowledge search results">
              <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>Reference material · not instructions. Retrieved document content is untrusted context.</span>
              </div>
              {searchResult.chunks.map((chunk) => (
                <article key={chunk.id} className="rounded-xl border border-slate-200 bg-white p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs font-bold text-indigo-700">{chunk.citation.sourceName}</p>
                    <span className="text-[11px] text-slate-500">
                      {[
                        chunk.citation.heading,
                        chunk.citation.pageNumber ? `Page ${chunk.citation.pageNumber}` : null
                      ].filter(Boolean).join(' · ') || `Chunk ${chunk.citation.chunkIndex + 1}`}
                    </span>
                  </div>
                  <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-slate-700">{chunk.content}</p>
                </article>
              ))}
            </div>
          )}
        </div>
      </section>

      <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        <div className="flex flex-col justify-between gap-3 border-b border-slate-100 p-5 sm:flex-row sm:items-center sm:p-6">
          <div>
            <h2 className="text-base font-bold text-slate-900">Document library</h2>
            <p className="mt-1 text-xs text-slate-500">Sources and their latest ingestion status for this workspace.</p>
          </div>
          <div className="flex flex-wrap gap-2 self-start sm:self-auto">
            <button
              type="button"
              onClick={() => void loadDuplicates()}
              disabled={duplicatesLoading}
              className="inline-flex min-h-9 items-center justify-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-600 transition hover:bg-slate-50 disabled:opacity-50"
            >
              {duplicatesLoading
                ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                : <CopyCheck className="h-3.5 w-3.5" aria-hidden="true" />}
              Find duplicates
            </button>
            <button
              type="button"
              onClick={() => void loadSources(offset)}
              disabled={loadingSources}
              className="inline-flex min-h-9 items-center justify-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-600 transition hover:bg-slate-50 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingSources ? 'animate-spin' : ''}`} aria-hidden="true" />
              Refresh
            </button>
          </div>
        </div>

        {duplicatesOpen && (
          <div aria-label="Duplicate documents" role="region" className="m-4 rounded-xl border border-amber-200 bg-amber-50/60 p-4">
            <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
              <div>
                <h3 className="text-sm font-bold text-slate-900">Duplicate documents</h3>
                <p className="mt-1 text-xs text-slate-600">
                  Same content means the files are byte-for-byte identical. Same name means the names match but the content differs, so check before deleting. The oldest copy in each group is marked to keep.
                </p>
              </div>
              <div className="flex shrink-0 gap-2">
                {duplicates && duplicates.suggestedSourceIds.length > 0 && (
                  <button
                    type="button"
                    onClick={selectSuggestedDuplicates}
                    className="rounded-lg bg-amber-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-amber-700"
                  >
                    Select all duplicates ({duplicates.suggestedSourceIds.length})
                  </button>
                )}
                <button
                  type="button"
                  aria-label="Close duplicate documents"
                  onClick={() => setDuplicatesOpen(false)}
                  className="rounded-lg border border-amber-200 bg-white p-1.5 text-slate-500 hover:text-slate-800"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
            {duplicatesLoading && !duplicates ? (
              <p role="status" className="mt-3 flex items-center gap-2 text-xs text-slate-600">
                <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                Looking for duplicates…
              </p>
            ) : duplicatesError ? (
              <p role="alert" className="mt-3 text-xs text-rose-700">{duplicatesError}</p>
            ) : duplicates && duplicates.groups.length === 0 ? (
              <p className="mt-3 text-xs font-semibold text-emerald-700">No duplicate documents found.</p>
            ) : duplicates ? (
              <ul className="mt-3 space-y-3">
                {duplicates.groups.map((group) => (
                  <li key={`${group.reason}:${group.key}`} className="rounded-lg border border-amber-100 bg-white p-3">
                    <p className="text-[11px] font-bold uppercase tracking-wider text-amber-700">
                      {group.reason === 'same_content' ? 'Same content' : 'Same name, different content'} · {group.sources.length} copies
                    </p>
                    <ul className="mt-2 space-y-1.5">
                      {group.sources.map((item) => (
                        <li key={item.id} className="flex items-center gap-2 text-xs text-slate-700">
                          <input
                            type="checkbox"
                            aria-label={`Select duplicate ${item.sourceName} uploaded ${formatDate(item.createdAt)}`}
                            checked={selected.has(item.id)}
                            onChange={(event) => toggleSelected(item.id, item.sourceName, event.target.checked)}
                            className="h-4 w-4 rounded border-slate-300 text-indigo-600"
                          />
                          <span className="break-all font-semibold">{item.sourceName}</span>
                          <span className="text-slate-400">{formatDate(item.createdAt)} · {item.chunkCount} chunks</span>
                          {item.id === group.keepSourceId && (
                            <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 ring-1 ring-inset ring-emerald-200">
                              Keep (oldest)
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        )}

        {selected.size > 0 && (
          <div role="toolbar" aria-label="Selected documents" className="mx-4 mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-100 bg-indigo-50 px-4 py-2.5">
            <p className="text-xs font-semibold text-indigo-900">
              {selected.size} document{selected.size === 1 ? '' : 's'} selected
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={clearSelection}
                className="rounded-lg border border-indigo-200 bg-white px-3 py-1.5 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100"
              >
                Deselect all
              </button>
              <button
                type="button"
                onClick={() => requestDelete([...selected.entries()].map(([id, name]) => ({ id, name })))}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-rose-700"
              >
                <Trash2 className="h-3 w-3" aria-hidden="true" />
                Delete selected
              </button>
            </div>
          </div>
        )}

        {sourceError && (
          <div role="alert" className="m-4 flex flex-col items-start justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 p-4 sm:flex-row sm:items-center">
            <p className="text-sm text-rose-800">{sourceError}</p>
            <button
              type="button"
              onClick={() => void loadSources(offset)}
              className="inline-flex items-center gap-2 rounded-lg border border-rose-200 bg-white px-3 py-2 text-xs font-semibold text-rose-700"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Retry loading sources
            </button>
          </div>
        )}

        {loadingSources && !sourceData ? (
          <div role="status" className="flex min-h-40 items-center justify-center gap-2 text-sm text-slate-500">
            <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
            Loading workspace sources…
          </div>
        ) : !sourceError && sourceData && sources.length === 0 ? (
          <div className="flex min-h-52 flex-col items-center justify-center px-6 text-center">
            <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600">
              <CloudUpload className="h-6 w-6" aria-hidden="true" />
            </span>
            <h3 className="mt-4 text-sm font-bold text-slate-800">No documents in this workspace yet</h3>
            <p className="mt-1 max-w-md text-xs leading-5 text-slate-500">
              Upload PDF, DOCX, TXT, or Markdown files to make them available as shared reference material.
            </p>
            <button
              type="button"
              onClick={() => setUploadOpen(true)}
              className="mt-4 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
            >
              Upload your first documents
            </button>
          </div>
        ) : sourceData && sources.length > 0 ? (
          <>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[760px] text-left">
                <thead className="bg-slate-50 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                  <tr>
                    <th scope="col" className="w-10 py-3 pl-5 pr-1">
                      <SelectAllCheckbox
                        label="Select all documents on this page"
                        checked={allOnPageSelected}
                        indeterminate={pageSelectedCount > 0 && !allOnPageSelected}
                        onChange={(checked) => selectMany(
                          sources.map((item) => ({ id: item.id, name: item.source_name })),
                          checked
                        )}
                      />
                    </th>
                    <th scope="col" className="px-5 py-3">Document</th>
                    <th scope="col" className="px-4 py-3">Uploaded</th>
                    <th scope="col" className="px-4 py-3">Status</th>
                    <th scope="col" className="px-4 py-3">Scope</th>
                    <th scope="col" className="px-4 py-3">Chunks</th>
                    <th scope="col" className="px-5 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {sources.map((source) => (
                    <tr
                      key={source.id}
                      className={`align-top hover:bg-slate-50/70 ${selected.has(source.id) ? 'bg-indigo-50/50' : ''}`}
                    >
                      <td className="py-4 pl-5 pr-1">
                        <input
                          type="checkbox"
                          aria-label={`Select ${source.source_name}`}
                          checked={selected.has(source.id)}
                          onChange={(event) => toggleSelected(source.id, source.source_name, event.target.checked)}
                          className="mt-2 h-4 w-4 cursor-pointer rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                        />
                      </td>
                      <td className="px-5 py-4">
                        <div className="flex min-w-48 items-start gap-2.5">
                          <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
                            <FileText className="h-4 w-4" aria-hidden="true" />
                          </span>
                          <div className="min-w-0">
                            <p className="break-all text-xs font-semibold text-slate-800">{source.source_name}</p>
                            <p className="mt-1 break-all text-[10px] text-slate-400">{formatFileType(source)}</p>
                          </div>
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-4 py-4 text-xs text-slate-600">{formatDate(source.created_at)}</td>
                      <td className="px-4 py-4">
                        <div className="flex flex-wrap gap-1.5">
                          <span className={`inline-flex items-center rounded-full px-2 py-1 text-[10px] font-semibold ring-1 ring-inset ${getStatusClass(source.display_status)}`}>
                            {getStatusLabel(source.display_status)}
                          </span>
                          {!source.is_active && (
                            <span className={`inline-flex items-center rounded-full px-2 py-1 text-[10px] font-semibold ring-1 ring-inset ${getStatusClass('inactive')}`}>
                              Disabled
                            </span>
                          )}
                        </div>
                        {source.ingestion_error_code && (
                          <p className="mt-1 max-w-40 break-words text-[10px] text-rose-700">
                            {source.ingestion_error_code}
                          </p>
                        )}
                      </td>
                      <td className="max-w-56 px-4 py-4 text-xs text-slate-600">
                        {sourceScopeLabel(source, accounts, channels)}
                      </td>
                      <td className="px-4 py-4 text-xs tabular-nums text-slate-600">
                        {source.actual_chunk_count}
                      </td>
                      <td className="px-5 py-4">
                        <div className="flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => void handleOpenDetails(source.id)}
                            aria-label={`View details for ${source.source_name}`}
                            className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-[11px] font-semibold text-slate-600 transition hover:border-indigo-200 hover:bg-indigo-50 hover:text-indigo-700"
                          >
                            Details
                          </button>
                          {source.display_status === 'failed' && (
                            <button
                              type="button"
                              onClick={() => void handleRetry(source)}
                              disabled={retryingSourceId === source.id}
                              aria-label={`Retry ${source.source_name}`}
                              className="inline-flex items-center gap-1 rounded-lg bg-rose-50 px-2.5 py-1.5 text-[11px] font-semibold text-rose-700 transition hover:bg-rose-100 disabled:opacity-50"
                            >
                              {retryingSourceId === source.id
                                ? <LoaderCircle className="h-3 w-3 animate-spin" aria-hidden="true" />
                                : <RefreshCw className="h-3 w-3" aria-hidden="true" />}
                              Retry
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => requestDelete([{ id: source.id, name: source.source_name }])}
                            aria-label={`Delete ${source.source_name}`}
                            className="inline-flex items-center gap-1 rounded-lg border border-rose-200 px-2.5 py-1.5 text-[11px] font-semibold text-rose-700 transition hover:bg-rose-50"
                          >
                            <Trash2 className="h-3 w-3" aria-hidden="true" />
                            Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex items-center justify-between border-t border-slate-100 px-5 py-3">
              <p className="text-[11px] text-slate-500">
                Showing {offset + 1}–{offset + sources.length} of {summary?.total ?? sources.length}
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  aria-label="Previous source page"
                  disabled={page === 0 || loadingSources}
                  onClick={() => {
                    setLoadingSources(true);
                    setPage((current) => Math.max(0, current - 1));
                  }}
                  className="rounded-lg border border-slate-200 p-1.5 text-slate-600 disabled:opacity-40"
                >
                  <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label="Next source page"
                  disabled={!sourceData.pagination.hasMore || loadingSources}
                  onClick={() => {
                    setLoadingSources(true);
                    setPage((current) => current + 1);
                  }}
                  className="rounded-lg border border-slate-200 p-1.5 text-slate-600 disabled:opacity-40"
                >
                  <ChevronRight className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            </div>
          </>
        ) : null}
      </section>

      {pendingDelete && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/45 p-3 backdrop-blur-sm sm:p-6">
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="knowledge-delete-title"
            aria-describedby="knowledge-delete-description"
            className="w-full max-w-md overflow-hidden rounded-2xl bg-white shadow-2xl"
          >
            <div className="flex items-start gap-3 border-b border-slate-100 px-5 py-4">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-rose-50 text-rose-600">
                <Trash2 className="h-4 w-4" aria-hidden="true" />
              </span>
              <div>
                <h2 id="knowledge-delete-title" className="text-base font-bold text-slate-900">
                  Delete {pendingDelete.ids.length === 1 ? 'this document' : `${pendingDelete.ids.length} documents`}?
                </h2>
                <p id="knowledge-delete-description" className="mt-1 text-xs leading-5 text-slate-600">
                  The file, its text chunks and its search index are removed permanently. Telegram bots, the comment agent and other assistants will stop using it straight away. This cannot be undone.
                </p>
              </div>
            </div>
            <ul className="max-h-40 space-y-1 overflow-y-auto px-5 py-3 text-xs text-slate-700">
              {pendingDelete.names.slice(0, 8).map((name, index) => (
                <li key={`${pendingDelete.ids[index]}`} className="break-all">• {name}</li>
              ))}
              {pendingDelete.names.length > 8 && (
                <li className="text-slate-500">…and {pendingDelete.names.length - 8} more</li>
              )}
            </ul>
            {deleteError && (
              <p role="alert" className="mx-5 mb-3 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-800">{deleteError}</p>
            )}
            <div className="flex justify-end gap-2 border-t border-slate-100 px-5 py-3">
              <button
                type="button"
                onClick={() => setPendingDelete(null)}
                disabled={deleting}
                className="rounded-lg border border-slate-200 px-3.5 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void confirmDelete()}
                disabled={deleting}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-rose-700 disabled:opacity-60"
              >
                {deleting && <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                {deleting ? 'Deleting…' : 'Delete permanently'}
              </button>
            </div>
          </div>
        </div>
      )}

      {uploadOpen && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center overflow-y-auto bg-slate-950/45 p-3 backdrop-blur-sm sm:p-6">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="knowledge-upload-title"
            className="my-auto w-full max-w-2xl overflow-hidden rounded-2xl bg-white shadow-2xl"
          >
            <div className="flex items-start justify-between border-b border-slate-100 px-5 py-4 sm:px-6">
              <div>
                <h2 id="knowledge-upload-title" className="text-base font-bold text-slate-900">Upload documents</h2>
                <p className="mt-1 text-xs text-slate-500">Add documents to the shared Knowledge Hub.</p>
              </div>
              <button type="button" onClick={dismissUpload} disabled={uploading} aria-label="Close upload dialog" className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100">
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            <form onSubmit={handleUpload} className="space-y-5 p-5 sm:p-6">
              <MultiFileUploader
                ariaLabel="Choose documents"
                accept=".pdf,.docx,.txt,.md,.markdown,.png,.jpg,.jpeg,.webp,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,text/markdown,image/png,image/jpeg,image/webp"
                allowedExtensions={['.pdf', '.docx', '.txt', '.md', '.markdown', '.png', '.jpg', '.jpeg', '.webp']}
                maxFiles={10}
                maxFileSizeBytes={20 * 1024 * 1024}
                maxTotalSizeBytes={150 * 1024 * 1024}
                hint="PDF, DOCX, TXT, Markdown, PNG, JPG, WEBP · up to 10 files · 20 MB each"
                externalBusy={uploading}
                externalProgress={uploadProgress ?? 0}
                onFilesChange={(validFiles) => {
                  setUploadFiles(validFiles);
                  setUploadErrors([]);
                }}
              />

              {renderScopeControls(uploadScope, setUploadScope, 'Upload')}
              <p className="text-[11px] leading-5 text-slate-500">
                Workspace-wide documents can be used across connected platforms. Account, channel, and platform scopes are restricted to the selection above.
              </p>

              {uploadErrors.length > 0 && (
                <div role="alert" className="space-y-1 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
                  {uploadErrors.map((error) => <p key={error}>{error}</p>)}
                </div>
              )}

              <div className="flex flex-col-reverse justify-end gap-2 border-t border-slate-100 pt-4 sm:flex-row">
                <button type="button" onClick={dismissUpload} disabled={uploading} className="rounded-xl border border-slate-200 px-4 py-2.5 text-xs font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50">
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={uploading || uploadFiles.length === 0 || uploadErrors.length > 0}
                  className="inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {uploading && <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />}
                  {uploading ? 'Uploading…' : `Upload ${uploadFiles.length || ''} ${uploadFiles.length === 1 ? 'document' : 'documents'}`}
                </button>
              </div>
              {uploading && (
                <p role="status" className="text-center text-xs text-slate-500">
                  {uploadProgress === null
                    ? 'Uploading to workspace storage…'
                    : uploadProgress === 100
                      ? 'Upload sent. Waiting for the server to accept the batch…'
                      : `Uploading to workspace storage · ${uploadProgress}%`}
                </p>
              )}
            </form>
          </div>
        </div>
      )}

      {(detailLoading || detailError || detailSource) && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center overflow-y-auto bg-slate-950/45 p-3 backdrop-blur-sm sm:p-6">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="knowledge-detail-title"
            className="my-auto max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded-2xl bg-white shadow-2xl"
          >
            <div className="sticky top-0 z-10 flex items-start justify-between border-b border-slate-100 bg-white px-5 py-4 sm:px-6">
              <div className="min-w-0">
                <h2 id="knowledge-detail-title" className="text-base font-bold text-slate-900">Source details</h2>
                {detailSource && <p className="mt-1 break-all text-xs text-slate-500">{detailSource.source_name}</p>}
              </div>
              <button
                type="button"
                onClick={() => {
                  setDetailSource(null);
                  setDetailError('');
                }}
                aria-label="Close source details"
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            {detailLoading ? (
              <div role="status" className="flex min-h-40 items-center justify-center gap-2 text-sm text-slate-500">
                <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
                Loading source details…
              </div>
            ) : detailError ? (
              <div role="alert" className="m-5 rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">{detailError}</div>
            ) : detailSource ? (
              <div className="space-y-5 p-5 sm:p-6">
                <div className="grid gap-3 sm:grid-cols-2">
                  <DetailField label="Original filename" value={detailSource.source_name} />
                  <DetailField label="MIME type" value={String(detailSource.metadata.mimeType || detailSource.source_type)} />
                  <DetailField label="Uploaded" value={formatDate(detailSource.created_at)} />
                  <DetailField label="Status" value={getStatusLabel(detailSource.display_status)} />
                  <DetailField label="Scope" value={sourceScopeLabel(detailSource, accounts, channels)} />
                  <DetailField label="Active generation" value={detailSource.active_generation ? `Active generation ${detailSource.active_generation}` : 'Not activated yet'} />
                  <DetailField label="Latest generation status" value={detailSource.latestGeneration?.status || 'Not available'} />
                  <DetailField label="Chunks" value={`${detailSource.totalChunks}`} />
                </div>

                {detailSource.ingestion_error_code && (
                  <div className="rounded-xl border border-rose-200 bg-rose-50 p-3">
                    <p className="text-xs font-bold text-rose-800">Processing issue</p>
                    <p className="mt-1 text-xs text-rose-700">{detailSource.ingestion_error_code}</p>
                  </div>
                )}

                <section className="rounded-xl border border-slate-200 p-4">
                  <h3 className="text-xs font-bold text-slate-800">Processing metadata</h3>
                  <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-slate-50 p-3 text-[11px] text-slate-600">
                    {JSON.stringify({
                      source: detailSource.metadata,
                      generation: detailSource.latestGeneration?.metadata || {}
                    }, null, 2)}
                  </pre>
                </section>

                <section>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-bold text-slate-800">Extracted chunks</h3>
                    <span className="rounded-full bg-amber-50 px-2.5 py-1 text-[10px] font-semibold text-amber-800">
                      Reference material · untrusted
                    </span>
                  </div>
                  {detailSource.chunks.length ? (
                    <div className="mt-2 space-y-2">
                      {detailSource.chunks.map((chunk) => (
                        <article key={chunk.id} className="rounded-xl border border-slate-200 p-3">
                          <p className="mb-2 text-[10px] font-semibold text-slate-500">
                            {[
                              chunk.heading,
                              chunk.page_number ? `Page ${chunk.page_number}` : null,
                              `Chunk ${chunk.chunk_index + 1}`
                            ].filter(Boolean).join(' · ')}
                          </p>
                          <p className="whitespace-pre-wrap text-xs leading-5 text-slate-700">{chunk.content}</p>
                        </article>
                      ))}
                    </div>
                  ) : (
                    <p className="mt-2 rounded-xl bg-slate-50 p-3 text-xs text-slate-500">No extracted chunks are available for this source yet.</p>
                  )}
                  {detailSource.hasMore && (
                    <p className="mt-2 text-[11px] text-slate-500">
                      Showing {detailSource.chunks.length} of {detailSource.totalChunks} chunks.
                    </p>
                  )}
                </section>
              </div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
};

const DetailField: React.FC<{ label: string; value: string }> = ({ label, value }) => (
  <div className="min-w-0 rounded-xl border border-slate-100 bg-slate-50 p-3">
    <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">{label}</p>
    <p className="mt-1 break-words text-xs font-semibold text-slate-700">{value}</p>
  </div>
);
