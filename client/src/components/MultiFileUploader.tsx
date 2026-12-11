import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  File as FileIcon,
  FileSpreadsheet,
  FileText,
  Film,
  Image as ImageIcon,
  Loader2,
  Plus,
  RotateCcw,
  Trash2,
  Upload,
  X
} from 'lucide-react';

export type MultiFileStatus = 'pending' | 'uploading' | 'success' | 'error';

export interface MultiFileQueueItem<T = any> {
  id: string;
  file: File;
  name: string;
  size: number;
  mimeType: string;
  extension: string;
  kind: 'image' | 'video' | 'document' | 'spreadsheet' | 'other';
  previewUrl?: string;
  status: MultiFileStatus;
  progress: number;
  error?: string;
  result?: T;
}

export interface MultiFileValidationIssue {
  fileName: string;
  reason: string;
}

export interface MultiFileUploaderProps<T = any> {
  id?: string;
  ariaLabel?: string;
  label?: string;
  hint?: string;
  accept?: string;
  allowedExtensions?: string[];
  allowedMimeTypes?: string[];
  maxFiles?: number;
  maxFileSizeBytes?: number;
  maxTotalSizeBytes?: number;
  multiple?: boolean;
  disabled?: boolean;
  compact?: boolean;
  autoUpload?: boolean;
  uploadHandler?: (file: File, onProgress: (percent: number) => void) => Promise<T>;
  onFilesChange?: (validFiles: File[], queueItems: MultiFileQueueItem<T>[]) => void;
  onUploaded?: (results: T[], items: MultiFileQueueItem<T>[]) => void;
  onValidationErrors?: (issues: MultiFileValidationIssue[]) => void;
  externalBusy?: boolean;
  externalProgress?: number;
  platformWarnings?: string[];
  uploadButtonLabel?: string;
  hideClearAll?: boolean;
  initialSummary?: string;
  unsupportedTypeLabel?: string;
  testId?: string;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function getFileExtension(fileName: string): string {
  const idx = fileName.lastIndexOf('.');
  return idx >= 0 ? fileName.slice(idx).toLowerCase() : '';
}

function classifyFileKind(file: File, ext: string): MultiFileQueueItem['kind'] {
  if (file.type.startsWith('image/') || ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) {
    return 'image';
  }
  if (file.type.startsWith('video/') || ['.mp4', '.mov', '.avi', '.mkv', '.webm', '.m4v'].includes(ext)) {
    return 'video';
  }
  if (['.csv', '.xlsx', '.xls'].includes(ext)) {
    return 'spreadsheet';
  }
  if (['.pdf', '.doc', '.docx', '.txt', '.md', '.markdown', '.ppt', '.pptx', '.json', '.ics', '.zip'].includes(ext)) {
    return 'document';
  }
  return 'other';
}

function makeFileId(file: File): string {
  return `${file.name}::${file.size}::${file.lastModified}`;
}

export function validateSingleCandidateFile(
  file: File,
  options: {
    allowedExtensions?: string[];
    allowedMimeTypes?: string[];
    maxFileSizeBytes?: number;
    unsupportedTypeLabel?: string;
  }
): string | null {
  const ext = getFileExtension(file.name);
  if (file.size <= 0) {
    return `${file.name} is empty (0 bytes).`;
  }
  if (options.allowedExtensions && options.allowedExtensions.length > 0) {
    const normalizedAllowed = options.allowedExtensions.map((e) => e.toLowerCase());
    if (!ext || !normalizedAllowed.includes(ext)) {
      return `${options.unsupportedTypeLabel || 'Unsupported file type'}: ${file.name} (${ext || 'unknown'}). Allowed: ${normalizedAllowed.join(', ')}`;
    }
  }
  if (options.allowedMimeTypes && options.allowedMimeTypes.length > 0 && file.type) {
    const mime = file.type.toLowerCase();
    const matchesMime = options.allowedMimeTypes.some((pattern) => {
      const clean = pattern.toLowerCase();
      if (clean.endsWith('/*')) return mime.startsWith(clean.slice(0, -1));
      return mime === clean;
    });
    if (!matchesMime && mime !== 'application/octet-stream') {
      return `${file.name}: Invalid MIME type (${file.type}).`;
    }
  }
  if (options.maxFileSizeBytes && file.size > options.maxFileSizeBytes) {
    const readableLimit = formatFileSize(options.maxFileSizeBytes).replace('.0 ', ' ');
    return `${file.name} must be ${readableLimit} or smaller (received ${formatFileSize(file.size)}).`;
  }
  return null;
}

export function MultiFileUploader<T = any>({
  id,
  ariaLabel = 'Upload files',
  label,
  hint,
  accept,
  allowedExtensions,
  allowedMimeTypes,
  maxFiles = 10,
  maxFileSizeBytes,
  maxTotalSizeBytes,
  multiple = true,
  disabled = false,
  compact = false,
  autoUpload = true,
  uploadHandler,
  onFilesChange,
  onUploaded,
  onValidationErrors,
  externalBusy = false,
  externalProgress = 0,
  platformWarnings = [],
  uploadButtonLabel = 'Upload selected',
  hideClearAll = false,
  initialSummary,
  unsupportedTypeLabel,
  testId
}: MultiFileUploaderProps<T>) {
  const generatedId = useId();
  const inputId = id || `multi-upload-${generatedId}`;
  const inputRef = useRef<HTMLInputElement>(null);

  const [items, setItems] = useState<MultiFileQueueItem<T>[]>([]);
  const [validationIssues, setValidationIssues] = useState<MultiFileValidationIssue[]>([]);
  const [isDragging, setIsDragging] = useState(false);

  const itemsRef = useRef<MultiFileQueueItem<T>[]>([]);
  itemsRef.current = items;

  useEffect(() => {
    return () => {
      for (const item of itemsRef.current) {
        if (item.previewUrl) {
          URL.revokeObjectURL(item.previewUrl);
        }
      }
    };
  }, []);

  const notifyParents = (nextItems: MultiFileQueueItem<T>[]) => {
    itemsRef.current = nextItems;
    const validFiles = nextItems.filter((i) => i.status !== 'error' || !i.error?.includes('limit')).map((i) => i.file);
    onFilesChange?.(validFiles, nextItems);
    const results = nextItems
      .filter((i) => i.status === 'success' && i.result !== undefined)
      .map((i) => i.result as T);
    if (results.length > 0 || nextItems.every((i) => i.status !== 'success')) {
      onUploaded?.(results, nextItems);
    }
  };

  const runUploadForItems = async (targetIds: string[]) => {
    if (!uploadHandler || targetIds.length === 0) return;

    setItems((prev) =>
      prev.map((item) =>
        targetIds.includes(item.id)
          ? { ...item, status: 'uploading', progress: 5, error: undefined }
          : item
      )
    );

    const updatedMap = new Map<string, MultiFileQueueItem<T>>();
    for (const current of itemsRef.current) {
      updatedMap.set(current.id, current);
    }

    for (const itemId of targetIds) {
      const target = itemsRef.current.find((i) => i.id === itemId);
      if (!target) continue;

      try {
        const result = await uploadHandler(target.file, (pct) => {
          setItems((prev) =>
            prev.map((it) => (it.id === itemId ? { ...it, progress: Math.max(5, Math.min(99, pct)) } : it))
          );
        });
        setItems((prev) => {
          const next = prev.map((it) =>
            it.id === itemId ? { ...it, status: 'success' as const, progress: 100, error: undefined, result } : it
          );
          notifyParents(next);
          return next;
        });
      } catch (err: any) {
        const message = err?.message || `Failed to upload ${target.name}`;
        setItems((prev) => {
          const next = prev.map((it) =>
            it.id === itemId ? { ...it, status: 'error' as const, progress: 0, error: message } : it
          );
          notifyParents(next);
          return next;
        });
      }
    }
  };

  const processCandidateFiles = (incoming: FileList | File[]) => {
    const fileArray = Array.from(incoming || []);
    if (fileArray.length === 0) return;

    const currentItems = multiple ? [...itemsRef.current] : [];
    const seenIds = new Set(currentItems.map((i) => i.id));
    let runningCount = currentItems.length;
    let runningBytes = currentItems.reduce((sum, i) => sum + i.size, 0);

    const issues: MultiFileValidationIssue[] = [];
    const added: MultiFileQueueItem<T>[] = [];

    for (const file of fileArray) {
      const candidateId = makeFileId(file);
      if (seenIds.has(candidateId)) {
        issues.push({ fileName: file.name, reason: `${file.name} is already selected.` });
        continue;
      }

      if (maxFiles && runningCount >= maxFiles) {
        issues.push({
          fileName: file.name,
          reason: `${file.name}: Exceeds maximum of ${maxFiles} file${maxFiles === 1 ? '' : 's'}.`
        });
        continue;
      }

      const fileError = validateSingleCandidateFile(file, {
        allowedExtensions,
        allowedMimeTypes,
        maxFileSizeBytes,
        unsupportedTypeLabel
      });
      if (fileError) {
        issues.push({ fileName: file.name, reason: fileError });
        continue;
      }

      if (maxTotalSizeBytes && runningBytes + file.size > maxTotalSizeBytes) {
        issues.push({
          fileName: file.name,
          reason: `${file.name}: Adding this file exceeds total upload limit of ${formatFileSize(maxTotalSizeBytes)}.`
        });
        continue;
      }

      const ext = getFileExtension(file.name);
      const kind = classifyFileKind(file, ext);
      let previewUrl: string | undefined;
      if ((kind === 'image' || kind === 'video') && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        try {
          previewUrl = URL.createObjectURL(file);
        } catch {
          previewUrl = undefined;
        }
      }

      const queueItem: MultiFileQueueItem<T> = {
        id: candidateId,
        file,
        name: file.name,
        size: file.size,
        mimeType: file.type || 'application/octet-stream',
        extension: ext,
        kind,
        previewUrl,
        status: 'pending',
        progress: 0
      };
      added.push(queueItem);
      seenIds.add(candidateId);
      runningCount += 1;
      runningBytes += file.size;
    }

    if (!multiple) {
      for (const old of itemsRef.current) {
        if (old.previewUrl) URL.revokeObjectURL(old.previewUrl);
      }
    }

    setValidationIssues(issues);
    if (issues.length > 0) {
      onValidationErrors?.(issues);
    }

    if (added.length > 0) {
      const next = [...currentItems, ...added];
      setItems(next);
      notifyParents(next);
      if (uploadHandler && autoUpload) {
        void runUploadForItems(added.map((a) => a.id));
      }
    }
  };

  const handleRemoveItem = (targetId: string) => {
    const removed = items.find((i) => i.id === targetId);
    if (removed?.previewUrl) {
      URL.revokeObjectURL(removed.previewUrl);
    }
    const next = items.filter((i) => i.id !== targetId);
    setItems(next);
    setValidationIssues([]);
    notifyParents(next);
  };

  const handleClearAll = () => {
    for (const it of items) {
      if (it.previewUrl) URL.revokeObjectURL(it.previewUrl);
    }
    setItems([]);
    setValidationIssues([]);
    notifyParents([]);
  };

  const handleRetryFailed = () => {
    const failedIds = items.filter((i) => i.status === 'error').map((i) => i.id);
    if (failedIds.length > 0) {
      void runUploadForItems(failedIds);
    }
  };

  const handleUploadPending = () => {
    const pendingIds = items.filter((i) => i.status === 'pending' || i.status === 'error').map((i) => i.id);
    if (pendingIds.length > 0) {
      void runUploadForItems(pendingIds);
    }
  };

  const stats = useMemo(() => {
    const total = items.length;
    const totalBytes = items.reduce((s, i) => s + i.size, 0);
    const uploading = items.filter((i) => i.status === 'uploading').length;
    const succeeded = items.filter((i) => i.status === 'success').length;
    const failed = items.filter((i) => i.status === 'error').length;
    const pending = items.filter((i) => i.status === 'pending').length;
    const overallProgress = total === 0
      ? 0
      : Math.round(items.reduce((s, i) => s + (i.status === 'success' ? 100 : i.progress), 0) / total);
    return { total, totalBytes, uploading, succeeded, failed, pending, overallProgress };
  }, [items]);

  const isBusy = disabled || externalBusy || stats.uploading > 0;

  return (
    <div className="space-y-2.5" data-testid={testId || 'multi-file-uploader'}>
      {label && (
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={inputId} className="text-xs font-semibold text-slate-700">
            {label}
          </label>
          {items.length > 0 && !hideClearAll && (
            <button
              type="button"
              onClick={handleClearAll}
              disabled={isBusy}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 hover:text-rose-600 disabled:opacity-40"
            >
              <Trash2 size={11} /> Clear all
            </button>
          )}
        </div>
      )}

      <div
        role="region"
        aria-label={`${label || ariaLabel} dropzone`}
        onDragOver={(e) => {
          e.preventDefault();
          if (!disabled) setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragging(false);
          if (!disabled && e.dataTransfer?.files?.length) {
            processCandidateFiles(e.dataTransfer.files);
          }
        }}
        className={`relative rounded-xl border-2 border-dashed transition-colors ${
          isDragging
            ? 'border-indigo-500 bg-indigo-50'
            : 'border-slate-300 bg-slate-50/80 hover:border-indigo-400 hover:bg-indigo-50/40'
        } ${compact ? 'px-3 py-2.5' : 'px-4 py-4'}`}
      >
        <input
          ref={inputRef}
          id={inputId}
          type="file"
          aria-label={ariaLabel}
          multiple={multiple}
          accept={accept}
          disabled={disabled}
          onChange={(e) => {
            if (e.target.files?.length) {
              processCandidateFiles(e.target.files);
            }
            e.target.value = '';
          }}
          className="sr-only"
        />

        <div className={`flex ${compact ? 'flex-row items-center justify-between gap-3' : 'flex-col items-center text-center gap-2'}`}>
          <div className={`flex items-center ${compact ? 'gap-2.5' : 'flex-col gap-1.5'}`}>
            <div className="w-8 h-8 rounded-lg bg-indigo-100 text-indigo-600 flex items-center justify-center shrink-0">
              {stats.uploading > 0 || externalBusy ? (
                <Loader2 size={16} className="animate-spin" />
              ) : (
                <Upload size={16} />
              )}
            </div>
            <div className={compact ? 'text-left' : 'text-center'}>
              <p className="text-xs font-semibold text-slate-800">
                {items.length > 0 && multiple
                  ? 'Add more files or drag & drop here'
                  : multiple
                    ? 'Select or drag & drop multiple files'
                    : 'Select or drag & drop a file'}
              </p>
              <p className="text-[11px] text-slate-500">
                {hint || (multiple
                  ? `Hold Ctrl/Shift to select multiple files${maxFiles ? ` (up to ${maxFiles})` : ''}${maxFileSizeBytes ? ` · Max ${formatFileSize(maxFileSizeBytes)}/file` : ''}`
                  : initialSummary || 'Single file upload')}
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={disabled}
            onClick={() => inputRef.current?.click()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-xs font-semibold text-slate-700 shadow-sm disabled:opacity-50 shrink-0"
          >
            {items.length > 0 && multiple ? <Plus size={13} /> : <Upload size={13} />}
            {items.length > 0 && multiple ? 'Add More Files' : 'Choose Files'}
          </button>
        </div>
      </div>

      {validationIssues.length > 0 && (
        <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-2.5 space-y-1">
          {validationIssues.map((issue, idx) => (
            <div key={`${issue.fileName}-${idx}`} className="flex items-start gap-1.5 text-xs text-rose-700">
              <AlertCircle size={13} className="shrink-0 mt-0.5 text-rose-600" />
              <span>{issue.reason}</span>
            </div>
          ))}
        </div>
      )}

      {platformWarnings.length > 0 && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-2.5 space-y-1">
          {platformWarnings.map((warn, idx) => (
            <div key={idx} className="flex items-start gap-1.5 text-xs text-amber-800">
              <AlertCircle size={13} className="shrink-0 mt-0.5 text-amber-600" />
              <span>{warn}</span>
            </div>
          ))}
        </div>
      )}

      {items.length > 0 && (
        <div className="rounded-xl border border-slate-200 bg-white p-2.5 space-y-2 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
            <span>
              <strong className="text-slate-800">{stats.total}</strong> file{stats.total === 1 ? '' : 's'} ·{' '}
              {formatFileSize(stats.totalBytes)}
              {maxTotalSizeBytes ? ` / ${formatFileSize(maxTotalSizeBytes)}` : ''}
              {stats.succeeded > 0 && <span className="text-emerald-600 font-medium ml-2">{stats.succeeded} uploaded</span>}
              {stats.failed > 0 && <span className="text-rose-600 font-medium ml-2">{stats.failed} failed</span>}
            </span>

            <div className="flex items-center gap-2">
              {uploadHandler && !autoUpload && stats.pending > 0 && (
                <button
                  type="button"
                  onClick={handleUploadPending}
                  disabled={isBusy}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-medium disabled:opacity-50"
                >
                  <Upload size={11} /> {uploadButtonLabel}
                </button>
              )}
              {uploadHandler && stats.failed > 0 && (
                <button
                  type="button"
                  onClick={handleRetryFailed}
                  disabled={isBusy}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-amber-50 hover:bg-amber-100 border border-amber-300 text-amber-800 text-[11px] font-medium disabled:opacity-50"
                >
                  <RotateCcw size={11} /> Retry failed ({stats.failed})
                </button>
              )}
              {!label && !hideClearAll && (
                <button
                  type="button"
                  onClick={handleClearAll}
                  disabled={isBusy}
                  className="inline-flex items-center gap-1 text-[11px] text-slate-500 hover:text-rose-600 disabled:opacity-40"
                >
                  <Trash2 size={11} /> Clear all
                </button>
              )}
            </div>
          </div>

          {(stats.uploading > 0 || externalBusy) && (
            <div className="space-y-1">
              <div className="h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
                <div
                  className="h-full bg-indigo-600 transition-all duration-200"
                  style={{ width: `${externalBusy ? externalProgress : stats.overallProgress}%` }}
                />
              </div>
            </div>
          )}

          <ul className="space-y-1.5 max-h-56 overflow-y-auto pr-0.5">
            {items.map((item) => {
              const IconComp =
                item.kind === 'image'
                  ? ImageIcon
                  : item.kind === 'video'
                    ? Film
                    : item.kind === 'spreadsheet'
                      ? FileSpreadsheet
                      : item.kind === 'document'
                        ? FileText
                        : FileIcon;

              return (
                <li
                  key={item.id}
                  className={`flex items-center gap-2.5 rounded-lg border px-2.5 py-1.5 text-xs ${
                    item.status === 'error'
                      ? 'border-rose-200 bg-rose-50/70'
                      : item.status === 'success'
                        ? 'border-emerald-200 bg-emerald-50/60'
                        : 'border-slate-200 bg-slate-50/60'
                  }`}
                >
                  {item.previewUrl && item.kind === 'image' ? (
                    <img
                      src={item.previewUrl}
                      alt={item.name}
                      className="w-8 h-8 rounded object-cover border border-slate-200 shrink-0"
                    />
                  ) : item.previewUrl && item.kind === 'video' ? (
                    <video
                      src={item.previewUrl}
                      muted
                      className="w-8 h-8 rounded object-cover border border-slate-200 shrink-0"
                    />
                  ) : (
                    <div className="w-8 h-8 rounded bg-white border border-slate-200 text-slate-600 flex items-center justify-center shrink-0">
                      <IconComp size={15} />
                    </div>
                  )}

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium text-slate-800" title={item.name}>
                        {item.name}
                      </span>
                      <span className="text-[11px] text-slate-500 shrink-0">
                        {formatFileSize(item.size)}
                      </span>
                    </div>

                    {item.status === 'uploading' && (
                      <div className="mt-1 flex items-center gap-2">
                        <div className="h-1 flex-1 rounded-full bg-slate-200 overflow-hidden">
                          <div
                            className="h-full bg-indigo-600 transition-all duration-150"
                            style={{ width: `${item.progress}%` }}
                          />
                        </div>
                        <span className="text-[10px] text-indigo-600 font-medium w-7 text-right">{item.progress}%</span>
                      </div>
                    )}

                    {item.status === 'error' && item.error && (
                      <p className="text-[11px] text-rose-600 mt-0.5 truncate" title={item.error}>
                        {item.error}
                      </p>
                    )}
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    {item.status === 'uploading' && <Loader2 size={14} className="animate-spin text-indigo-600" />}
                    {item.status === 'success' && (
                      <CheckCircle2 size={14} className="text-emerald-600" aria-label="Uploaded" />
                    )}
                    {item.status === 'error' && uploadHandler && (
                      <button
                        type="button"
                        onClick={() => void runUploadForItems([item.id])}
                        disabled={isBusy}
                        title={`Retry ${item.name}`}
                        aria-label={`Retry ${item.name}`}
                        className="p-1 rounded hover:bg-amber-100 text-amber-600 disabled:opacity-40"
                      >
                        <RotateCcw size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleRemoveItem(item.id)}
                      disabled={item.status === 'uploading' || externalBusy}
                      title={`Remove ${item.name}`}
                      aria-label={`Remove ${item.name}`}
                      className="p-1 rounded hover:bg-rose-100 text-slate-400 hover:text-rose-600 disabled:opacity-40"
                    >
                      <X size={13} />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

export default MultiFileUploader;
