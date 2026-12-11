import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './api';

let responseStatus = 202;
let responseBody: Record<string, unknown> = {};

class KnowledgeUploadRequest {
  static lastRequest: KnowledgeUploadRequest | null = null;
  upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
  withCredentials = false;
  status = 0;
  responseText = '';
  method = '';
  url = '';
  body: FormData | null = null;
  headers = new Map<string, string>();
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  onload: (() => void) | null = null;

  constructor() {
    KnowledgeUploadRequest.lastRequest = this;
  }

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string) {
    this.headers.set(name, value);
  }

  send(body: FormData) {
    this.body = body;
    this.status = responseStatus;
    this.responseText = JSON.stringify(responseBody);
    this.upload.onprogress?.({
      lengthComputable: true,
      loaded: 25,
      total: 100
    } as ProgressEvent);
    this.onload?.();
  }
}

describe('Knowledge Hub API client', () => {
  beforeEach(() => {
    localStorage.clear();
    responseStatus = 202;
    responseBody = {
      success: true,
      batch: {
        batchId: 'batch-1',
        workspaceId: 'workspace-1',
        status: 'pending',
        sources: [{ id: 'source-1', sourceName: 'one.txt', generation: 1, status: 'pending' }]
      }
    };
    vi.stubGlobal('XMLHttpRequest', KnowledgeUploadRequest as unknown as typeof XMLHttpRequest);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('sends multipart documents with the existing auth token and reports browser upload progress', async () => {
    localStorage.setItem('sm_auth_token', 'workspace-session-token');
    const progress = vi.fn();
    const files = [
      new File(['first'], 'one.txt', { type: 'text/plain' }),
      new File(['second'], 'two.md', { type: 'text/markdown' })
    ];

    await expect(api.uploadKnowledgeDocuments(
      files,
      { integrationScope: ['telegram'] },
      progress
    )).resolves.toMatchObject({ batchId: 'batch-1', status: 'pending' });

    const request = KnowledgeUploadRequest.lastRequest;
    expect(request?.method).toBe('POST');
    expect(request?.url).toBe('/api/knowledge/documents');
    expect(request?.withCredentials).toBe(true);
    expect(request?.headers.get('Authorization')).toBe('Bearer workspace-session-token');
    expect(request?.body?.getAll('files')).toHaveLength(2);
    expect(request?.body?.get('integrationScope')).toBe('["telegram"]');
    expect(progress).toHaveBeenCalledWith(25);
  });

  it('surfaces backend upload errors from the actual response', async () => {
    responseStatus = 503;
    responseBody = { success: false, error: 'The ingestion queue is temporarily unavailable.' };

    await expect(api.uploadKnowledgeDocuments([
      new File(['document'], 'queue.txt', { type: 'text/plain' })
    ])).rejects.toThrow('The ingestion queue is temporarily unavailable.');
  });
});
