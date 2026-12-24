import type {
  WhatsAppAccount,
  WhatsAppBspProvider,
  WhatsAppBspWebhook,
  Channel,
  Rule,
  ScheduledPost,
  CommentItem,
  DashboardStats,
  ActivityLog,
  CallingLead,
  CallingCampaign,
  CallingSettings,
  CallingDiagnostics,
  CallingProviderId,
  ProviderStatusCard,
  RemoteAssistant,
  RemotePhoneNumber,
  ParsedSheetPreview,
  FollowUpsResponse,
  CrmLead,
  CrmStats,
  BrandKnowledgeItem,
  BrandVoiceSettings,
  AnalyticsOverview,
  AnalyticsTimeseriesPoint,
  AutomationExecution,
  AutomationTemplate,
  AppNotification,
  MultiPublishRequest,
  MultiPublishResult,
  YouTubeAnalyticsData,
  InstagramAnalyticsData,
  TelegramAnalyticsData,
  UnifiedAnalyticsData,
  TelegramChannelVerification,
  UploadedMediaFile
} from './types';
import type {
  KnowledgeScope,
  KnowledgeBatch,
  KnowledgeSearchResult,
  KnowledgeSourceDetail,
  KnowledgeSourceList,
  KnowledgeDeleteResult,
  KnowledgeDuplicateReport
} from './knowledgeTypes';
import type {
  CatalogCourse,
  CatalogCourseInput,
  CourseCatalog,
  CourseCategory,
  KnowledgeLink,
  KnowledgeLinkInput
} from './courseCatalogTypes';

export const getApiBase = (): string => {
  if (typeof window !== 'undefined') {
    const custom = localStorage.getItem('custom_backend_url');
    if (custom && custom.trim()) {
      return custom.trim().replace(/\/+$/, '') + '/api';
    }
  }
  const envUrl = import.meta.env?.VITE_API_BASE_URL;
  if (envUrl && envUrl.trim()) {
    return `${envUrl.trim().replace(/\/+$/, '')}/api`;
  }
  return '/api';
};

export function getCsrfTokenFromCookie(): string | null {
  if (typeof document === 'undefined' || !document.cookie) return null;
  for (const part of document.cookie.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === 'sm_csrf') {
      const val = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(val);
      } catch {
        return val;
      }
    }
  }
  return null;
}

async function uploadFormDataWithXhr<T = any>(
  url: string,
  formData: FormData,
  onProgress?: (percent: number) => void,
  networkErrorMsg = 'Unable to reach upload service.'
): Promise<{ status: number; data: T }> {
  return await new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', url);
    request.withCredentials = true;
    const storedToken = typeof localStorage !== 'undefined'
      ? localStorage.getItem('sm_auth_token')
      : null;
    if (storedToken) request.setRequestHeader('Authorization', `Bearer ${storedToken}`);
    const csrfToken = getCsrfTokenFromCookie();
    if (csrfToken) request.setRequestHeader('X-CSRF-Token', csrfToken);
    request.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress?.(Math.min(100, Math.round((event.loaded / event.total) * 100)));
      }
    };
    request.onerror = () => reject(new Error(networkErrorMsg));
    request.onabort = () => reject(new Error('Upload cancelled.'));
    request.onload = () => {
      if (request.status === 401 && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('sm:auth-required'));
      }
      let data: any = null;
      try {
        data = JSON.parse(request.responseText);
      } catch {
        reject(new Error(`Server returned invalid response (HTTP ${request.status})`));
        return;
      }
      resolve({ status: request.status, data });
    };
    request.send(formData);
  });
}

export type BackendHealthState = 'connected' | 'degraded' | 'disconnected';

export async function checkBackendHealth(apiBase = getApiBase()): Promise<BackendHealthState> {
  let response: Response;
  try {
    response = await fetch(`${apiBase.replace(/\/+$/, '')}/health`, { cache: 'no-store' });
  } catch {
    return 'disconnected';
  }

  const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') return 'disconnected';

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return 'disconnected';
  }

  if (
    response.ok
    && typeof payload === 'object'
    && payload !== null
    && 'status' in payload
    && payload.status === 'ok'
  ) {
    return 'connected';
  }

  if (
    typeof payload === 'object'
    && payload !== null
    && 'status' in payload
    && (payload.status === 'degraded' || payload.status === 'error')
  ) {
    return 'degraded';
  }

  return 'disconnected';
}

export const resolveMediaUrl = (url?: string | null): string => {
  if (!url) return '';
  const clean = String(url).trim();
  if (!clean) return '';
  if (/^(https?:|blob:|data:)/i.test(clean)) return clean;
  if (clean.startsWith('/uploads/') || clean.startsWith('/api/')) {
    const apiBase = getApiBase();
    if (/^https?:\/\//i.test(apiBase)) {
      const origin = apiBase.replace(/\/api\/?$/, '');
      return `${origin}${clean}`;
    }
  }
  return clean;
};

type EmailMessageJsonFields = {
  to_json?: unknown;
  cc_json?: unknown;
  bcc_json?: unknown;
  attachments_json?: unknown;
  ai_extracted_json?: unknown;
};

function serializeJsonField(value: unknown, fallback: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value ?? fallback);
}

function normalizeEmailMessage<T extends EmailMessageJsonFields>(message: T) {
  return {
    ...message,
    to_json: serializeJsonField(message.to_json, []),
    cc_json: serializeJsonField(message.cc_json, []),
    bcc_json: serializeJsonField(message.bcc_json, []),
    attachments_json: serializeJsonField(message.attachments_json, []),
    ai_extracted_json: message.ai_extracted_json == null
      ? null
      : serializeJsonField(message.ai_extracted_json, {})
  };
}

export async function safeJson(res: Response, defaultErrMsg: string = 'Request failed') {
  const text = await res.text();
  if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(text)) {
    const health = await checkBackendHealth();
    if (health === 'disconnected') {
      throw new Error('Backend server is not connected. Check that the backend is running and accessible.');
    }
    throw new Error(defaultErrMsg);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(defaultErrMsg);
  }
}

let fetchInterceptorInstalled = false;
export function installAuthFetchInterceptor() {
  if (fetchInterceptorInstalled || typeof window === 'undefined' || typeof window.fetch !== 'function') return;
  fetchInterceptorInstalled = true;
  const origFetch = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    const apiBase = getApiBase();
    const isApiCall = urlStr.startsWith('/api/') || urlStr.startsWith(apiBase);

    if (!isApiCall) {
      return origFetch(input, init);
    }

    const nextInit: RequestInit = {
      ...init,
      credentials: init?.credentials || 'include'
    };

    const method = (nextInit.method || (input instanceof Request ? input.method : 'GET') || 'GET').toUpperCase();
    const isMutating = !['GET', 'HEAD', 'OPTIONS'].includes(method);
    const storedToken = typeof localStorage !== 'undefined' ? localStorage.getItem('sm_auth_token') : null;
    const csrfToken = isMutating ? getCsrfTokenFromCookie() : null;

    if (storedToken || csrfToken) {
      const headers = new Headers(nextInit.headers || (input instanceof Request ? input.headers : undefined));
      if (storedToken && !headers.has('Authorization')) {
        headers.set('Authorization', `Bearer ${storedToken}`);
      }
      if (csrfToken && !headers.has('X-CSRF-Token')) {
        headers.set('X-CSRF-Token', csrfToken);
      }
      nextInit.headers = headers;
    }

    const response = await origFetch(input, nextInit);
    if (
      response.status === 401 &&
      !urlStr.includes('/auth/login') &&
      !urlStr.includes('/auth/register') &&
      !urlStr.includes('/auth/verify-email') &&
      !urlStr.includes('/auth/resend-verification') &&
      !urlStr.includes('/auth/forgot-password') &&
      !urlStr.includes('/auth/reset-password') &&
      !urlStr.includes('/auth/setup') &&
      !urlStr.includes('/auth/session')
    ) {
      window.dispatchEvent(new CustomEvent('sm:auth-required'));
    }
    return response;
  };
}

if (typeof window !== 'undefined') {
  installAuthFetchInterceptor();
}

export const api = {
  // Stats & Dashboard
  async getStats(): Promise<{ stats: DashboardStats; recentLogs: ActivityLog[] }> {
    const res = await fetch(`${getApiBase()}/settings/stats`);
    const data = await safeJson(res, 'Failed to fetch stats');
    return data;
  },

  // Channels & Publishing Targets
  async getChannels(): Promise<Channel[]> {
    const res = await fetch(`${getApiBase()}/channels`);
    const data = await safeJson(res, 'Failed to fetch channels');
    return data.channels || [];
  },

  async getPublishingTargets(): Promise<Channel[]> {
    const res = await fetch(`${getApiBase()}/channels/targets`);
    const data = await safeJson(res, 'Failed to fetch publishing targets');
    return data.targets || [];
  },

  async testChannelConnection(id: string): Promise<{ success: boolean; message: string; error?: string }> {
    const res = await fetch(`${getApiBase()}/channels/${encodeURIComponent(id)}/test`, { method: 'POST' });
    const data = await safeJson(res, 'Failed to test account connection');
    if (!res.ok || !data.success) throw new Error(data.error || 'Connection test failed');
    return data;
  },

  async deleteChannel(id: string): Promise<void> {
    await fetch(`${getApiBase()}/channels/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async updateChannel(id: string, data: any): Promise<Channel> {
    const res = await fetch(`${getApiBase()}/channels/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
    const json = await safeJson(res, 'Failed to update channel');
    if (!json.success) throw new Error(json.error || 'Failed to update channel');
    return json.channel;
  },

  async triggerSync(): Promise<void> {
    await fetch(`${getApiBase()}/channels/sync`, { method: 'POST' });
  },

  async connectUplika(data: { apiKey?: string; saveKey?: boolean; mcpUrl?: string; customUsername?: string; customLabel?: string; connectionId?: string }): Promise<any> {
    const res = await fetch(`${getApiBase()}/channels/connect-uplika`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
    const json = await safeJson(res, 'Failed to connect Uplika');
    if (!json.success) throw new Error(json.error);
    return json;
  },

  /** Connects the Facebook Page(s) linked in Uplika; without a key the one saved in Settings is used. */
  async connectFacebook(data: { apiKey?: string; saveKey?: boolean; customLabel?: string; connectionId?: string } = {}): Promise<{ success: boolean; count: number; displayName: string }> {
    const res = await fetch(`${getApiBase()}/channels/connect-facebook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
    const json = await safeJson(res, 'Failed to connect Facebook');
    if (!json.success) throw new Error(json.error);
    return json;
  },

  // Rules
  async getRules(): Promise<Rule[]> {
    const res = await fetch(`${getApiBase()}/rules`);
    const data = await res.json();
    return data.rules || [];
  },

  async createRule(rule: Partial<Rule>): Promise<void> {
    const res = await fetch(`${getApiBase()}/rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rule)
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
  },

  async updateRule(id: number, rule: Partial<Rule>): Promise<void> {
    const res = await fetch(`${getApiBase()}/rules/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rule)
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
  },

  async deleteRule(id: number): Promise<void> {
    await fetch(`${getApiBase()}/rules/${id}`, { method: 'DELETE' });
  },

  async testRule(text: string, platform = 'all'): Promise<any> {
    const res = await fetch(`${getApiBase()}/rules/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, platform })
    });
    return res.json();
  },

  // Scheduled Posts
  async getPosts(): Promise<ScheduledPost[]> {
    const res = await fetch(`${getApiBase()}/posts`);
    const data = await res.json();
    return data.posts || [];
  },

  async createPost(post: Partial<ScheduledPost>): Promise<void> {
    const res = await fetch(`${getApiBase()}/posts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(post)
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
  },

  async updatePost(id: number, post: Partial<ScheduledPost> & { platform_meta?: Record<string, any> }): Promise<ScheduledPost> {
    const res = await fetch(`${getApiBase()}/posts/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(post)
    });
    const data = await safeJson(res, 'Failed to update post');
    if (!data.success) throw new Error(data.error || 'Failed to update post');
    return data.post;
  },

  async deletePost(id: number): Promise<void> {
    await fetch(`${getApiBase()}/posts/${id}`, { method: 'DELETE' });
  },

  async publishPostNow(id: number): Promise<void> {
    const res = await fetch(`${getApiBase()}/posts/${id}/publish-now`, { method: 'POST' });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
  },

  // Media Upload (single + multi-file batch + XHR progress)
  async uploadMedia(file: File): Promise<UploadedMediaFile> {
    const formData = new FormData();
    formData.append('media', file);

    const res = await fetch(`${getApiBase()}/upload`, {
      method: 'POST',
      body: formData
    });

    const data = await safeJson(res, `Upload failed (HTTP ${res.status})`);
    if (!res.ok || !data.success || !data.file?.url) {
      throw new Error(data.error || `Failed to upload media (HTTP ${res.status})`);
    }
    return data.file;
  },

  async uploadMediaWithProgress(file: File, onProgress?: (percent: number) => void): Promise<UploadedMediaFile> {
    const formData = new FormData();
    formData.append('media', file);
    const { status, data } = await uploadFormDataWithXhr<any>(`${getApiBase()}/upload`, formData, onProgress);
    if (status >= 400 || !data?.success || !data?.file?.url) {
      throw new Error(data?.error || `Failed to upload media (HTTP ${status})`);
    }
    onProgress?.(100);
    return data.file;
  },

  async uploadMediaBatch(
    files: File[],
    onProgress?: (percent: number) => void
  ): Promise<{
    success: boolean;
    files: UploadedMediaFile[];
    errors: Array<{ originalName: string; size?: number; error: string }>;
    summary: { total: number; succeeded: number; failed: number };
  }> {
    const formData = new FormData();
    for (const file of files) formData.append('files', file);
    const { status, data } = await uploadFormDataWithXhr<any>(`${getApiBase()}/upload/batch`, formData, onProgress);
    if (status >= 400 && status !== 207) {
      throw new Error(data?.error || `Batch media upload failed (HTTP ${status})`);
    }
    onProgress?.(100);
    return {
      success: Boolean(data?.success),
      files: data?.files || [],
      errors: data?.errors || [],
      summary: data?.summary || { total: files.length, succeeded: data?.files?.length || 0, failed: data?.errors?.length || 0 }
    };
  },

  // Centralized Knowledge Hub
  async getKnowledgeSources(params: { limit?: number; offset?: number } = {}): Promise<KnowledgeSourceList> {
    const query = new URLSearchParams();
    if (params.limit !== undefined) query.set('limit', String(params.limit));
    if (params.offset !== undefined) query.set('offset', String(params.offset));
    const suffix = query.size ? `?${query.toString()}` : '';
    const res = await fetch(`${getApiBase()}/knowledge/sources${suffix}`);
    const data = await safeJson(res, 'Failed to load Knowledge Hub sources');
    if (!res.ok || !data.success) {
      throw new Error(data.error || `Failed to load Knowledge Hub sources (HTTP ${res.status})`);
    }
    return data;
  },

  async uploadKnowledgeDocuments(
    files: File[],
    scope: KnowledgeScope = {},
    onProgress?: (percent: number) => void
  ): Promise<KnowledgeBatch> {
    const formData = new FormData();
    for (const file of files) formData.append('files', file);
    if (scope.integration) formData.append('integration', scope.integration);
    if (scope.accountId) formData.append('accountId', scope.accountId);
    if (scope.channelId) formData.append('channelId', scope.channelId);
    if (scope.categoryId) formData.append('categoryId', scope.categoryId);
    if (scope.integrationScope) {
      formData.append('integrationScope', JSON.stringify(scope.integrationScope));
    }
    return await new Promise((resolve, reject) => {
      const request = new XMLHttpRequest();
      request.open('POST', `${getApiBase()}/knowledge/documents`);
      request.withCredentials = true;
      const storedToken = typeof localStorage !== 'undefined'
        ? localStorage.getItem('sm_auth_token')
        : null;
      if (storedToken) request.setRequestHeader('Authorization', `Bearer ${storedToken}`);
      const csrfToken = getCsrfTokenFromCookie();
      if (csrfToken) request.setRequestHeader('X-CSRF-Token', csrfToken);
      request.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) {
          onProgress?.(Math.round((event.loaded / event.total) * 100));
        }
      };
      request.onerror = () => reject(new Error('Unable to reach the Knowledge Hub service.'));
      request.onabort = () => reject(new Error('The knowledge upload was cancelled.'));
      request.onload = () => {
        if (request.status === 401 && typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('sm:auth-required'));
        }
        let data: { success?: boolean; batch?: KnowledgeBatch; error?: string };
        try {
          data = JSON.parse(request.responseText) as {
            success?: boolean;
            batch?: KnowledgeBatch;
            error?: string;
          };
        } catch {
          reject(new Error('The Knowledge Hub service returned an invalid response.'));
          return;
        }
        if (
          request.status < 200
          || request.status >= 300
          || data.success !== true
          || !data.batch
          || !Array.isArray(data.batch.sources)
        ) {
          reject(new Error(data.error || `Knowledge upload failed (HTTP ${request.status})`));
          return;
        }
        resolve(data.batch);
      };
      request.send(formData);
    });
  },

  async getKnowledgeSource(id: string): Promise<KnowledgeSourceDetail> {
    const res = await fetch(`${getApiBase()}/knowledge/sources/${encodeURIComponent(id)}`);
    const data = await safeJson(res, 'Failed to load Knowledge source details');
    if (!res.ok || !data.success || !data.source) {
      throw new Error(data.error || `Failed to load Knowledge source (HTTP ${res.status})`);
    }
    return data.source;
  },

  async retryKnowledgeSource(id: string): Promise<{ sourceId: string; generation: number; status: string }> {
    const res = await fetch(`${getApiBase()}/knowledge/sources/${encodeURIComponent(id)}/retry`, {
      method: 'POST'
    });
    const data = await safeJson(res, 'Failed to retry Knowledge source');
    if (!res.ok || !data.success || !data.source) {
      throw new Error(data.error || `Failed to retry Knowledge source (HTTP ${res.status})`);
    }
    return data.source;
  },

  async deleteKnowledgeSource(id: string): Promise<KnowledgeDeleteResult> {
    const res = await fetch(`${getApiBase()}/knowledge/sources/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    });
    const data = await safeJson(res, 'Failed to delete Knowledge document');
    if (!res.ok || !data.success) {
      throw new Error(data.error || `Failed to delete Knowledge document (HTTP ${res.status})`);
    }
    return data as KnowledgeDeleteResult;
  },

  async deleteKnowledgeSources(ids: string[]): Promise<KnowledgeDeleteResult> {
    const res = await fetch(`${getApiBase()}/knowledge/sources/bulk-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceIds: ids })
    });
    const data = await safeJson(res, 'Failed to delete Knowledge documents');
    if (!res.ok || !data.success) {
      throw new Error(data.error || `Failed to delete Knowledge documents (HTTP ${res.status})`);
    }
    return data as KnowledgeDeleteResult;
  },

  // Course catalog (main course categories, courses, category-tagged documents) and links
  async catalogRequest<T = Record<string, unknown>>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const res = await fetch(`${getApiBase()}/knowledge-catalog${path}`, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const data = await safeJson(res, 'Course catalog request failed');
    if (!res.ok || !data.success) {
      throw new Error(data.error || `Course catalog request failed (HTTP ${res.status})`);
    }
    return data as T;
  },
  async getCourseCatalog(): Promise<CourseCatalog> {
    return await api.catalogRequest<CourseCatalog>('/');
  },
  async addDefaultCourseCategories(): Promise<{ created: number }> {
    return await api.catalogRequest('/categories/defaults', 'POST', {});
  },
  async createCourseCategory(input: { name: string; emoji?: string | null; description?: string | null }) {
    return await api.catalogRequest<{ category: CourseCategory }>('/categories', 'POST', input);
  },
  async updateCourseCategory(id: string, input: { name?: string; emoji?: string | null; description?: string | null; isActive?: boolean; sortOrder?: number }) {
    return await api.catalogRequest<{ category: CourseCategory }>(`/categories/${encodeURIComponent(id)}`, 'PATCH', input);
  },
  async deleteCourseCategory(id: string) {
    return await api.catalogRequest(`/categories/${encodeURIComponent(id)}`, 'DELETE');
  },
  async createCatalogCourse(input: CatalogCourseInput) {
    return await api.catalogRequest<{ course: CatalogCourse }>('/courses', 'POST', input);
  },
  async updateCatalogCourse(id: string, input: CatalogCourseInput) {
    return await api.catalogRequest<{ course: CatalogCourse }>(`/courses/${encodeURIComponent(id)}`, 'PATCH', input);
  },
  async deleteCatalogCourse(id: string) {
    return await api.catalogRequest(`/courses/${encodeURIComponent(id)}`, 'DELETE');
  },
  async importSiteCourses(): Promise<{ created: number; skipped: number; linkedBrochures: number }> {
    return await api.catalogRequest('/import-site-courses', 'POST', {});
  },
  async setDocumentCategory(sourceIds: string[], categoryId: string | null): Promise<{ updated: number }> {
    return await api.catalogRequest('/document-categories', 'POST', { sourceIds, categoryId });
  },
  async autoFileDocuments(): Promise<{ tagged: number; untouched: number }> {
    return await api.catalogRequest('/document-categories/auto', 'POST', {});
  },
  async createKnowledgeLink(input: KnowledgeLinkInput) {
    return await api.catalogRequest<{ link: KnowledgeLink }>('/links', 'POST', input);
  },
  async updateKnowledgeLink(id: string, input: KnowledgeLinkInput) {
    return await api.catalogRequest<{ link: KnowledgeLink }>(`/links/${encodeURIComponent(id)}`, 'PATCH', input);
  },
  async deleteKnowledgeLink(id: string) {
    return await api.catalogRequest(`/links/${encodeURIComponent(id)}`, 'DELETE');
  },
  async previewKnowledgeLinks(text: string, platform: 'comments' | 'telegram'): Promise<{ links: Array<KnowledgeLink & { score: number }> }> {
    return await api.catalogRequest('/links/preview', 'POST', { text, platform });
  },

  async getKnowledgeDuplicates(): Promise<KnowledgeDuplicateReport> {
    const res = await fetch(`${getApiBase()}/knowledge/duplicates`);
    const data = await safeJson(res, 'Failed to find duplicate Knowledge documents');
    if (!res.ok || !data.success) {
      throw new Error(data.error || `Failed to find duplicate documents (HTTP ${res.status})`);
    }
    return data as KnowledgeDuplicateReport;
  },

  async searchKnowledge(input: {
    query: string;
    integration: string;
    accountId?: string;
    channelId?: string;
    limit?: number;
  }): Promise<KnowledgeSearchResult> {
    const res = await fetch(`${getApiBase()}/knowledge/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input)
    });
    const data = await safeJson(res, 'Knowledge search failed');
    if (!res.ok || !data.success) {
      throw new Error(data.error || `Knowledge search failed (HTTP ${res.status})`);
    }
    return data;
  },

  // Comments / Inbox
  async getComments(filter = 'all', platform = 'all'): Promise<CommentItem[]> {
    const res = await fetch(`${getApiBase()}/comments?filter=${filter}&platform=${platform}`);
    const data = await res.json();
    return data.comments || [];
  },

  async replyToComment(id: string, text: string): Promise<void> {
    const res = await fetch(`${getApiBase()}/comments/${id}/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
  },

  // Settings
  async getSettings(): Promise<Record<string, string>> {
    const res = await fetch(`${getApiBase()}/settings`);
    const data = await res.json();
    return data.settings || {};
  },

  async updateSettings(settings: Record<string, string>): Promise<void> {
    const res = await fetch(`${getApiBase()}/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settings)
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
  },

  // WhatsApp Automation & Leads
  async getWhatsAppContacts(status = 'all', search = ''): Promise<any[]> {
    const params = new URLSearchParams();
    if (status !== 'all') params.append('status', status);
    if (search) params.append('search', search);

    const res = await fetch(`${getApiBase()}/whatsapp/contacts?${params.toString()}`);
    const data = await res.json();
    return data.contacts || [];
  },

  async saveWhatsAppContact(contact: any): Promise<void> {
    const res = await fetch(`${getApiBase()}/whatsapp/contacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(contact)
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
  },

  async deleteWhatsAppContact(id: number): Promise<void> {
    await fetch(`${getApiBase()}/whatsapp/contacts/${id}`, { method: 'DELETE' });
  },

  async getWhatsAppMessages(phone: string): Promise<{ contact: any; messages: any[] }> {
    const res = await fetch(`${getApiBase()}/whatsapp/messages/${encodeURIComponent(phone)}`);
    const data = await res.json();
    return { contact: data.contact, messages: data.messages || [] };
  },

  async sendWhatsAppMessage(phone: string, message: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone_number: phone, message })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
    return data;
  },

  async broadcastWhatsApp(template: string, status = 'all', tag = ''): Promise<{ sentCount: number }> {
    const res = await fetch(`${getApiBase()}/whatsapp/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message_template: template, filter_status: status, filter_tag: tag })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
    return data;
  },

  async simulateWhatsApp(phone: string, senderName: string, message: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone_number: phone, sender_name: senderName, message })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
    return data;
  },

  async getWhatsAppSettings(): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/settings`);
    const data = await res.json();
    return data.settings || {};
  },

  async saveWhatsAppSettings(settings: any): Promise<void> {
    const res = await fetch(`${getApiBase()}/whatsapp/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settings)
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
  },

  // WhatsApp Web QR Code Link
  async getWhatsAppWebStatus(): Promise<{ status: string; qrCode: string | null; user: any }> {
    const res = await fetch(`${getApiBase()}/whatsapp/web/status`);
    const data = await res.json();
    return data;
  },

  async connectWhatsAppWeb(): Promise<{ status: string; qrCode: string | null; user: any }> {
    const res = await fetch(`${getApiBase()}/whatsapp/web/connect`, { method: 'POST' });
    const data = await res.json();
    return data;
  },

  async disconnectWhatsAppWeb(): Promise<void> {
    await fetch(`${getApiBase()}/whatsapp/web/disconnect`, { method: 'POST' });
  },

  // Instagram Leads & DM Automation
  async getInstagramLeads(status = 'all', search = ''): Promise<any[]> {
    const params = new URLSearchParams();
    if (status && status !== 'all') params.append('status', status);
    if (search) params.append('search', search);
    const res = await fetch(`${getApiBase()}/instagram/leads?${params.toString()}`);
    const data = await res.json();
    return data.leads || [];
  },

  async createInstagramLead(lead: any): Promise<any> {
    const res = await fetch(`${getApiBase()}/instagram/leads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(lead)
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
    return data.lead;
  },

  async updateInstagramLead(id: number, lead: any): Promise<void> {
    const res = await fetch(`${getApiBase()}/instagram/leads/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(lead)
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
  },

  async deleteInstagramLead(id: number): Promise<void> {
    await fetch(`${getApiBase()}/instagram/leads/${id}`, { method: 'DELETE' });
  },

  async getInstagramMessages(username: string): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/instagram/messages/${encodeURIComponent(username)}`);
    const data = await res.json();
    return data.messages || [];
  },

  async sendInstagramMessage(username: string, text: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/instagram/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, text })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
    return data.result;
  },

  async simulateInstagram(username: string, fullName: string, messageText: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/instagram/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, fullName, messageText })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
    return data;
  },

  async broadcastInstagram(template: string, targetStatus = 'all', targetTag = ''): Promise<{ count: number }> {
    const res = await fetch(`${getApiBase()}/instagram/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ template, targetStatus, targetTag })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
    return data;
  },

  async getInstagramSettings(): Promise<any> {
    const res = await fetch(`${getApiBase()}/instagram/settings`);
    const data = await res.json();
    return data.settings || {};
  },

  async saveInstagramSettings(settings: any): Promise<void> {
    const res = await fetch(`${getApiBase()}/instagram/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settings)
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
  },

  // Telegram Integration, Multi-Bot & Multi-Destination
  async connectTelegram(botToken: string, channelId = '', customLabel = '', destLabel = ''): Promise<any> {
    const res = await fetch(`${getApiBase()}/channels/connect-telegram`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ botToken, channelId, customLabel, destLabel })
    });
    const data = await safeJson(res, 'Failed to connect Telegram bot');
    if (!data.success) throw new Error(data.error);
    return data;
  },

  async getTelegramBots(): Promise<{ bots: any[]; aiProviders?: any; defaultBotId?: string | null }> {
    const res = await fetch(`${getApiBase()}/telegram/bots`);
    const data = await safeJson(res, 'Failed to fetch Telegram bots');
    return { bots: data.bots || [], aiProviders: data.aiProviders, defaultBotId: data.defaultBotId ?? null };
  },

  // Clears a bot's old per-bot AI overrides so it uses the shared settings.
  // promote=true first copies them into the shared settings (affects every bot).
  async useSharedTelegramSettings(botId: string, promote: boolean): Promise<any> {
    const res = await fetch(`${getApiBase()}/telegram/bots/${encodeURIComponent(botId)}/use-shared-settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ promote })
    });
    const data = await safeJson(res, 'Failed to update bot settings');
    if (!data.success) throw new Error(data.error || 'Failed to update bot settings');
    return data;
  },

  async saveTelegramBotSettings(botId: string, payload: { custom_label?: string; status?: string; aiConfig?: Record<string, any> }): Promise<any> {
    const res = await fetch(`${getApiBase()}/telegram/bots/${encodeURIComponent(botId)}/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to save bot settings');
    if (!data.success) throw new Error(data.error || 'Failed to save bot settings');
    return data;
  },

  async getTelegramDestinations(botChannelId?: string): Promise<any[]> {
    const qs = botChannelId ? `?botChannelId=${encodeURIComponent(botChannelId)}` : '';
    const res = await fetch(`${getApiBase()}/telegram/destinations${qs}`);
    const data = await safeJson(res, 'Failed to fetch Telegram destinations');
    return data.destinations || [];
  },

  async createTelegramDestination(payload: { label?: string; chatId: string; destType?: string; botChannelId?: string; verify?: boolean }): Promise<any> {
    const res = await fetch(`${getApiBase()}/telegram/destinations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to register destination');
    if (!data.success) throw new Error(data.error || 'Failed to register destination');
    return data.destination;
  },

  async updateTelegramDestination(id: number, payload: any): Promise<any> {
    const res = await fetch(`${getApiBase()}/telegram/destinations/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to update destination');
    if (!data.success) throw new Error(data.error || 'Failed to update destination');
    return data.destination;
  },

  async testTelegramDestination(id: number): Promise<{ success: boolean; message: string }> {
    const res = await fetch(`${getApiBase()}/telegram/destinations/${id}/test`, { method: 'POST' });
    const data = await safeJson(res, 'Destination test failed');
    if (!data.success) throw new Error(data.error || 'Destination test failed');
    return data;
  },

  async deleteTelegramDestination(id: number): Promise<void> {
    await fetch(`${getApiBase()}/telegram/destinations/${id}`, { method: 'DELETE' });
  },

  async verifyTelegramBot(botToken: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/telegram/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ botToken })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
    return data.bot;
  },

  async verifyTelegramChannel(channelId: string, botToken?: string, saveIfValid: boolean = false): Promise<TelegramChannelVerification> {
    const res = await fetch(`${getApiBase()}/telegram/verify-channel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channelId, botToken, saveIfValid })
    });
    const data = await safeJson(res, 'Failed to verify Telegram channel');
    if (!data.success) throw new Error(data.error || 'Failed to verify Telegram channel');
    return data.verification;
  },

  async getTelegramLeads(status = 'all', search = ''): Promise<any[]> {
    const params = new URLSearchParams();
    if (status && status !== 'all') params.append('status', status);
    if (search) params.append('search', search);
    const res = await fetch(`${getApiBase()}/telegram/leads?${params.toString()}`);
    const data = await res.json();
    return data.leads || [];
  },

  async createTelegramLead(lead: any): Promise<any> {
    const res = await fetch(`${getApiBase()}/telegram/leads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(lead)
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
    return data.lead;
  },

  async updateTelegramLead(id: number, lead: any): Promise<void> {
    const res = await fetch(`${getApiBase()}/telegram/leads/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(lead)
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
  },

  async deleteTelegramLead(id: number): Promise<void> {
    await fetch(`${getApiBase()}/telegram/leads/${id}`, { method: 'DELETE' });
  },

  async getTelegramMessages(chatId: string, botChannelId?: string, telegramUserId?: string): Promise<any[]> {
    const params = new URLSearchParams();
    if (botChannelId && botChannelId !== 'all') params.set('botChannelId', botChannelId);
    if (telegramUserId) params.set('telegramUserId', telegramUserId);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await fetch(`${getApiBase()}/telegram/messages/${encodeURIComponent(chatId)}${qs}`);
    const data = await res.json();
    return data.messages || [];
  },

  async sendTelegramMessage(chatId: string, text: string, botChannelId?: string, telegramUserId?: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/telegram/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId, text, botChannelId, telegramUserId })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
    return data.result;
  },

  async simulateTelegram(chatId: string, username: string, firstName: string, messageText: string, botChannelId?: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/telegram/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId, username, firstName, messageText, botChannelId })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
    return data;
  },

  async broadcastTelegram(template: string, targetStatus = 'all', targetTag = ''): Promise<{ count: number }> {
    const res = await fetch(`${getApiBase()}/telegram/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ template, targetStatus, targetTag })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
    return data;
  },

  async sendInteractiveTelegram(payload: any): Promise<any> {
    const res = await fetch(`${getApiBase()}/telegram/send-interactive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to send Telegram message');
    if (!data.success && !Array.isArray(data.results)) throw new Error(data.error || 'Failed to send Telegram message');
    return data;
  },

  async broadcastTelegramRich(payload: any): Promise<any> {
    const res = await fetch(`${getApiBase()}/telegram/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to broadcast Telegram message');
    if (!data.success) throw new Error(data.error || 'Failed to broadcast');
    return data;
  },

  async getTelegramBroadcasts(): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/telegram/broadcasts`);
    const data = await safeJson(res, 'Failed to fetch broadcasts');
    return data.broadcasts || [];
  },

  async getTelegramConversations(botChannelId?: string): Promise<any[]> {
    const qs = botChannelId ? `?botChannelId=${encodeURIComponent(botChannelId)}` : '';
    const res = await fetch(`${getApiBase()}/telegram/conversations${qs}`);
    const data = await safeJson(res, 'Failed to fetch conversations');
    return data.conversations || [];
  },

  async toggleTelegramLeadBot(chatId: string, botPaused: boolean, botChannelId?: string, telegramUserId?: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/telegram/leads/${encodeURIComponent(chatId)}/toggle-bot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bot_paused: botPaused, botChannelId, telegramUserId })
    });
    return await safeJson(res, 'Failed to toggle bot status');
  },

  async getTelegramCommands(botChannelId?: string): Promise<any[]> {
    const qs = botChannelId ? `?botChannelId=${encodeURIComponent(botChannelId)}` : '';
    const res = await fetch(`${getApiBase()}/telegram/commands${qs}`);
    const data = await safeJson(res, 'Failed to fetch commands');
    return data.commands || [];
  },

  async saveTelegramCommand(cmd: any): Promise<any> {
    const url = cmd.id ? `${getApiBase()}/telegram/commands/${cmd.id}` : `${getApiBase()}/telegram/commands`;
    const res = await fetch(url, {
      method: cmd.id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cmd)
    });
    const data = await safeJson(res, 'Failed to save command');
    if (!data.success) throw new Error(data.error || 'Failed to save command');
    return data;
  },

  async deleteTelegramCommand(id: number): Promise<void> {
    await fetch(`${getApiBase()}/telegram/commands/${id}`, { method: 'DELETE' });
  },

  async syncTelegramCommands(botChannelId?: string): Promise<{ success: boolean; count: number }> {
    const res = await fetch(`${getApiBase()}/telegram/commands/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ botChannelId })
    });
    const data = await safeJson(res, 'Failed to sync commands to Telegram');
    if (!data.success) throw new Error(data.error || 'Sync failed');
    return data;
  },

  async getScheduledTelegramMessages(): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/telegram/scheduled`);
    const data = await safeJson(res, 'Failed to fetch scheduled Telegram messages');
    return data.scheduled || [];
  },

  async createScheduledTelegramMessage(payload: any): Promise<any> {
    const res = await fetch(`${getApiBase()}/telegram/scheduled`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to schedule Telegram message');
    if (!data.success) throw new Error(data.error || 'Failed to schedule Telegram message');
    return data.item;
  },

  async deleteScheduledTelegramMessage(id: number): Promise<void> {
    await fetch(`${getApiBase()}/telegram/scheduled/${id}`, { method: 'DELETE' });
  },

  async runScheduledTelegramMessageNow(id: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/telegram/scheduled/${id}/run-now`, { method: 'POST' });
    const data = await safeJson(res, 'Failed to send scheduled Telegram message');
    if (!data.success) throw new Error(data.error || 'Failed to run scheduled job');
    return data;
  },

  async getTelegramDrafts(botChannelId?: string): Promise<any[]> {
    const qs = botChannelId ? `?botChannelId=${encodeURIComponent(botChannelId)}` : '';
    const res = await fetch(`${getApiBase()}/telegram/drafts${qs}`);
    const data = await safeJson(res, 'Failed to fetch Telegram message drafts');
    return data.drafts || [];
  },

  async saveTelegramDraft(payload: any): Promise<any> {
    const isUpdate = Boolean(payload?.id);
    const url = isUpdate
      ? `${getApiBase()}/telegram/drafts/${payload.id}`
      : `${getApiBase()}/telegram/drafts`;
    const res = await fetch(url, {
      method: isUpdate ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to save Telegram draft');
    if (!data.success) throw new Error(data.error || 'Failed to save Telegram draft');
    return data.draft;
  },

  async deleteTelegramDraft(id: number): Promise<void> {
    const res = await fetch(`${getApiBase()}/telegram/drafts/${id}`, { method: 'DELETE' });
    const data = await safeJson(res, 'Failed to delete Telegram draft');
    if (!data.success) throw new Error(data.error || 'Failed to delete Telegram draft');
  },

  async getTelegramStatus(): Promise<{
    success: boolean;
    botConnected: boolean;
    bot: any;
    botUsername: string | null;
    channelId: string | null;
    channelTitle: string | null;
    channelVerified: boolean;
    permissionStatus: string;
    errorMessage?: string;
    publishingHistory: any[];
    logs: any[];
  }> {
    const res = await fetch(`${getApiBase()}/telegram/status`);
    const data = await safeJson(res, 'Failed to fetch Telegram status');
    return data;
  },

  async testTelegramConnection(): Promise<{ success: boolean; message: string; result: any }> {
    const res = await fetch(`${getApiBase()}/telegram/test-connection`, {
      method: 'POST'
    });
    const data = await safeJson(res, 'Failed to test Telegram connection');
    if (!data.success) throw new Error(data.error || 'Failed to deliver test message');
    return data;
  },

  async getTelegramSettings(): Promise<any> {
    const res = await fetch(`${getApiBase()}/telegram/settings`);
    const data = await safeJson(res, 'Failed to fetch settings');
    return data.settings || {};
  },

  async saveTelegramSettings(settings: any): Promise<void> {
    const res = await fetch(`${getApiBase()}/telegram/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settings)
    });
    const data = await safeJson(res, 'Failed to save settings');
    if (!data.success) throw new Error(data.error);
  },

  // Calling Agent & Outbound Dialer
  async uploadCallingSheet(file: File): Promise<ParsedSheetPreview> {
    const formData = new FormData();
    formData.append('sheet', file);
    const res = await fetch(`${getApiBase()}/calling/upload-sheet`, {
      method: 'POST',
      body: formData
    });
    const data = await safeJson(res, 'Failed to upload sheet');
    if (!data.success) throw new Error(data.error || 'Failed to upload sheet');
    return data;
  },

  async uploadCallingSheets(
    files: File[],
    onProgress?: (percent: number) => void
  ): Promise<{
    success: boolean;
    sheets: Array<ParsedSheetPreview & { fileName: string; size?: number; headers?: string[]; autoMapping?: Record<string, string> }>;
    errors: Array<{ fileName: string; error: string }>;
    summary: { total: number; succeeded: number; failed: number };
  }> {
    const formData = new FormData();
    for (const file of files) formData.append('sheets', file);
    const { status, data } = await uploadFormDataWithXhr<any>(`${getApiBase()}/calling/upload-sheets`, formData, onProgress);
    if (status >= 400 && status !== 207) {
      throw new Error(data?.error || 'Failed to upload calling spreadsheets');
    }
    onProgress?.(100);
    return data;
  },

  async uploadSheet(file: File): Promise<ParsedSheetPreview> {
    return this.uploadCallingSheet(file);
  },

  async createCallingCampaign(data: {
    title: string;
    fileName: string;
    leads: any[];
    customScript?: string;
    delaySeconds?: number;
  }): Promise<{ success: boolean; campaignId: number; totalLeads: number; callableLeads?: number; message: string }> {
    const res = await fetch(`${getApiBase()}/calling/campaigns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
    const json = await safeJson(res, 'Failed to create campaign');
    if (!json.success) throw new Error(json.error || 'Failed to create campaign');
    return json;
  },

  async getCallingStats(): Promise<{
    totalLeads: number;
    eligibleLeads?: number;
    pendingCalls: number;
    inProgressCalls?: number;
    completedCalls: number;
    interestedLeads: number;
    failedCalls?: number;
    followUpsDue?: number;
    totalCampaigns: number;
    totalCallLogs: number;
  }> {
    const res = await fetch(`${getApiBase()}/calling/stats`);
    const data = await safeJson(res, 'Failed to fetch calling stats');
    return data.stats || {
      totalLeads: 0,
      eligibleLeads: 0,
      pendingCalls: 0,
      inProgressCalls: 0,
      completedCalls: 0,
      interestedLeads: 0,
      failedCalls: 0,
      followUpsDue: 0,
      totalCampaigns: 0,
      totalCallLogs: 0
    };
  },

  async getCallingProviders(): Promise<{ activeProvider: CallingProviderId; providers: ProviderStatusCard[] }> {
    const res = await fetch(`${getApiBase()}/calling/providers`);
    const data = await safeJson(res, 'Failed to fetch calling providers');
    return {
      activeProvider: data.activeProvider || 'vapi',
      providers: data.providers || []
    };
  },

  async setActiveCallingProvider(providerId: CallingProviderId): Promise<{ success: boolean; activeProvider: string; name: string }> {
    const res = await fetch(`${getApiBase()}/calling/providers/active`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId })
    });
    return await safeJson(res, 'Failed to set active provider');
  },

  async testCallingProvider(providerId: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/calling/providers/${providerId}/test`, {
      method: 'POST'
    });
    return await safeJson(res, 'Provider test failed');
  },

  async getProviderAssistants(providerId: string): Promise<RemoteAssistant[]> {
    const res = await fetch(`${getApiBase()}/calling/providers/${providerId}/assistants`);
    const data = await safeJson(res, 'Failed to fetch assistants');
    return data.assistants || [];
  },

  async getProviderPhoneNumbers(providerId: string): Promise<RemotePhoneNumber[]> {
    const res = await fetch(`${getApiBase()}/calling/providers/${providerId}/phone-numbers`);
    const data = await safeJson(res, 'Failed to fetch phone numbers');
    return data.phoneNumbers || [];
  },

  async saveProviderConfig(providerId: string, config: any): Promise<any> {
    const res = await fetch(`${getApiBase()}/calling/providers/${providerId}/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config)
    });
    return await safeJson(res, 'Failed to save provider config');
  },

  async getCallingDiagnostics(): Promise<CallingDiagnostics> {
    const res = await fetch(`${getApiBase()}/calling/diagnostics`);
    const data = await safeJson(res, 'Failed to run calling diagnostics');
    return data.diagnostics;
  },

  async autoConfigureCalling(): Promise<any> {
    const res = await fetch(`${getApiBase()}/calling/diagnostics/auto-configure`, {
      method: 'POST'
    });
    return await safeJson(res, 'Failed to auto-configure Vapi');
  },

  async syncCallStatus(callId: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/calling/calls/${callId}/sync`);
    const data = await safeJson(res, 'Failed to sync call details');
    return data.call;
  },

  async endActiveCall(callId: string): Promise<boolean> {
    const res = await fetch(`${getApiBase()}/calling/calls/${callId}/end`, {
      method: 'POST'
    });
    const data = await safeJson(res, 'Failed to end call');
    return data.success;
  },

  async startCallingCampaign(campaignId: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/calling/campaigns/${campaignId}/start`, {
      method: 'POST'
    });
    return await safeJson(res, 'Failed to start campaign');
  },

  async pauseCallingCampaign(campaignId: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/calling/campaigns/${campaignId}/pause`, {
      method: 'POST'
    });
    return await safeJson(res, 'Failed to pause campaign');
  },

  async stopCallingCampaign(campaignId: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/calling/campaigns/${campaignId}/stop`, {
      method: 'POST'
    });
    return await safeJson(res, 'Failed to stop campaign');
  },

  async retryCallingLead(leadId: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/calling/leads/${leadId}/retry`, {
      method: 'POST'
    });
    return await safeJson(res, 'Failed to retry lead call');
  },

  async markLeadDnc(leadId: number, reason?: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/calling/leads/${leadId}/dnc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason })
    });
    return await safeJson(res, 'Failed to mark DNC');
  },

  async confirmSpreadsheetImport(payload: {
    campaignTitle: string;
    fileName: string;
    leads: any[];
    customScript?: string;
    delaySeconds?: number;
    assistantId?: string;
    provider?: string;
  }): Promise<any> {
    const res = await fetch(`${getApiBase()}/calling/import-confirmed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Failed to import leads');
  },

  async getDncList(): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/calling/dnc`);
    const data = await safeJson(res, 'Failed to fetch DNC list');
    return data.list || [];
  },

  async addToDnc(phoneNumber: string, reason?: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/calling/dnc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone_number: phoneNumber, reason })
    });
    return await safeJson(res, 'Failed to add to DNC');
  },

  async removeFromDnc(id: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/calling/dnc/${id}`, {
      method: 'DELETE'
    });
    return await safeJson(res, 'Failed to remove from DNC');
  },

  async completeFollowUp(leadId: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/calling/follow-ups/${leadId}/complete`, {
      method: 'POST'
    });
    return await safeJson(res, 'Failed to complete follow up');
  },

  async cancelFollowUp(leadId: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/calling/follow-ups/${leadId}/cancel`, {
      method: 'POST'
    });
    return await safeJson(res, 'Failed to cancel follow up');
  },

  async getCallingHistory(filter?: { status?: string; search?: string; limit?: number; provider?: string }): Promise<any[]> {
    const params = new URLSearchParams();
    if (filter?.status) params.append('status', filter.status);
    if (filter?.search) params.append('search', filter.search);
    if (filter?.provider && filter.provider !== 'all') params.append('provider', filter.provider);
    if (filter?.limit) params.append('limit', String(filter.limit));

    const res = await fetch(`${getApiBase()}/calling/history?${params.toString()}`);
    const data = await safeJson(res, 'Failed to fetch calling history');
    return data.history || [];
  },

  async addCallingLead(lead: {
    name: string;
    phone_number: string;
    email?: string;
    company?: string;
    interest?: string;
    notes?: string;
    campaign_id?: number;
  }): Promise<CallingLead> {
    const res = await fetch(`${getApiBase()}/calling/leads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(lead)
    });
    const data = await safeJson(res, 'Failed to add lead');
    if (!data.success) throw new Error(data.error || 'Failed to add lead');
    return data.lead;
  },

  async callDirect(lead: {
    name?: string;
    phone_number: string;
    email?: string;
    interest?: string;
    notes?: string;
    campaign_id?: number;
  }): Promise<any> {
    const res = await fetch(`${getApiBase()}/calling/call-direct`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(lead)
    });
    const data = await safeJson(res, 'Failed to place direct call');
    if (!data.success) throw new Error(data.error || 'Failed to place direct call');
    return data;
  },

  async cleanupUpload(filePath: string): Promise<void> {
    await fetch(`${getApiBase()}/calling/cleanup-upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath })
    });
  },

  async getCallingCampaigns(): Promise<CallingCampaign[]> {
    const res = await fetch(`${getApiBase()}/calling/campaigns`);
    const data = await safeJson(res, 'Failed to fetch campaigns');
    return data.campaigns || [];
  },

  async getCallingCampaign(id: number): Promise<CallingCampaign> {
    const res = await fetch(`${getApiBase()}/calling/campaigns/${id}`);
    const data = await safeJson(res, 'Campaign not found');
    if (!data.success) throw new Error(data.error || 'Campaign not found');
    return data.campaign;
  },

  async getAllCallingLeads(filter?: { status?: string; search?: string }): Promise<CallingLead[]> {
    const params = new URLSearchParams();
    if (filter?.status) params.append('status', filter.status);
    if (filter?.search) params.append('search', filter.search);

    const res = await fetch(`${getApiBase()}/calling/leads?${params.toString()}`);
    const data = await safeJson(res, 'Failed to fetch calling leads');
    return data.leads || [];
  },

  async getCampaignLeads(campaignId: number, filter?: { status?: string; search?: string }): Promise<CallingLead[]> {
    const params = new URLSearchParams();
    if (filter?.status) params.append('status', filter.status);
    if (filter?.search) params.append('search', filter.search);

    const res = await fetch(`${getApiBase()}/calling/campaigns/${campaignId}/leads?${params.toString()}`);
    const data = await safeJson(res, 'Failed to fetch campaign leads');
    return data.leads || [];
  },

  async callLead(leadId: number, options?: { provider?: string; customOpeningMessage?: string; assistantId?: string; fromNumber?: string }): Promise<any> {
    const res = await fetch(`${getApiBase()}/calling/leads/${leadId}/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options || {})
    });
    const data = await safeJson(res, 'Call failed');
    if (!data.success) throw new Error(data.error || 'Call failed');
    return data.call;
  },

  async updateCallingLead(leadId: number, update: Partial<CallingLead>): Promise<CallingLead> {
    const res = await fetch(`${getApiBase()}/calling/leads/${leadId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(update)
    });
    const data = await safeJson(res, 'Failed to update lead');
    if (!data.success) throw new Error(data.error || 'Failed to update lead');
    return data.lead;
  },

  async deleteCallingLead(leadId: number): Promise<void> {
    const res = await fetch(`${getApiBase()}/calling/leads/${leadId}`, {
      method: 'DELETE'
    });
    const data = await safeJson(res, 'Failed to delete lead');
    if (!data.success) throw new Error(data.error || 'Failed to delete lead');
  },

  async scheduleCallingFollowUp(leadId: number, followUpDate: string, notes?: string): Promise<CallingLead> {
    const res = await fetch(`${getApiBase()}/calling/leads/${leadId}/follow-up`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ followUpDate, notes })
    });
    const data = await safeJson(res, 'Failed to schedule follow-up');
    if (!data.success) throw new Error(data.error || 'Failed to schedule follow-up');
    return data.lead;
  },

  async getCallingFollowUps(filter?: { campaignId?: string; status?: string }): Promise<FollowUpsResponse> {
    const params = new URLSearchParams();
    if (filter?.campaignId) params.append('campaignId', filter.campaignId);
    if (filter?.status) params.append('status', filter.status);

    const res = await fetch(`${getApiBase()}/calling/follow-ups?${params.toString()}`);
    const data = await safeJson(res, 'Failed to fetch follow-ups');
    return data;
  },

  async deleteCallingCampaign(campaignId: number): Promise<void> {
    const res = await fetch(`${getApiBase()}/calling/campaigns/${campaignId}`, {
      method: 'DELETE'
    });
    const data = await safeJson(res, 'Failed to delete campaign');
    if (!data.success) throw new Error(data.error || 'Failed to delete campaign');
  },

  getCallingExportUrl(campaignId: number): string {
    return `${getApiBase()}/calling/campaigns/${campaignId}/export`;
  },

  async getCallingSettings(): Promise<CallingSettings> {
    const res = await fetch(`${getApiBase()}/calling/settings`);
    const data = await safeJson(res, 'Failed to fetch calling settings');
    return data.settings;
  },

  async saveCallingSettings(settings: Partial<CallingSettings>): Promise<void> {
    const res = await fetch(`${getApiBase()}/calling/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settings)
    });
    const data = await safeJson(res, 'Failed to save calling settings');
    if (!data.success) throw new Error(data.error || 'Failed to save calling settings');
  },

  async createIndividualLead(leadData: {
    campaign_id?: number | null;
    name: string;
    phone_number: string;
    email?: string;
    company?: string;
    interest?: string;
    notes?: string;
    follow_up_date?: string | null;
    follow_up_notes?: string;
    provider?: string;
  }): Promise<{ success: boolean; lead: CallingLead; message: string }> {
    const res = await fetch(`${getApiBase()}/calling/leads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(leadData)
    });
    const data = await safeJson(res, 'Failed to add lead');
    if (!data.success) throw new Error(data.error || 'Failed to add lead');
    return data;
  },

  async callDirectIndividual(data: {
    name?: string;
    phone_number: string;
    email?: string;
    interest?: string;
    notes?: string;
    campaign_id?: number | null;
  }): Promise<{ success: boolean; lead: CallingLead; callResult: any; message: string }> {
    const res = await fetch(`${getApiBase()}/calling/call-direct`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
    const json = await safeJson(res, 'Failed to place direct call');
    if (!json.success) throw new Error(json.error || 'Failed to place direct call');
    return json;
  },

  // CRM Unified Leads
  async getCrmLeads(filter?: { platform?: string; stage?: string; search?: string }): Promise<{ total: number; leads: CrmLead[] }> {
    const params = new URLSearchParams();
    if (filter?.platform) params.append('platform', filter.platform);
    if (filter?.stage) params.append('stage', filter.stage);
    if (filter?.search) params.append('search', filter.search);
    const res = await fetch(`${getApiBase()}/crm/leads?${params.toString()}`);
    return await safeJson(res, 'Failed to fetch CRM leads');
  },

  async getCrmStats(): Promise<CrmStats> {
    const res = await fetch(`${getApiBase()}/crm/stats`);
    return await safeJson(res, 'Failed to fetch CRM stats');
  },

  async updateCrmLead(platform: string, id: string, data: { stage?: string; status?: string; notes?: string; tags?: string; follow_up_date?: string | null }): Promise<void> {
    const res = await fetch(`${getApiBase()}/crm/leads/${platform}/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
    const json = await safeJson(res, 'Failed to update CRM lead');
    if (!json.success) throw new Error(json.error || 'Failed to update lead');
  },

  async deleteCrmLead(platform: string, id: string): Promise<void> {
    const res = await fetch(`${getApiBase()}/crm/leads/${platform}/${id}`, {
      method: 'DELETE'
    });
    const json = await safeJson(res, 'Failed to delete CRM lead');
    if (!json.success) throw new Error(json.error || 'Failed to delete lead');
  },

  getCrmExportUrl(): string {
    return `${getApiBase()}/crm/export`;
  },

  // Brand Voice & Knowledge Base
  async getBrandKnowledge(category?: string): Promise<{ items: BrandKnowledgeItem[]; brandVoice: BrandVoiceSettings }> {
    const url = category && category !== 'all' ? `${getApiBase()}/brand/knowledge?category=${category}` : `${getApiBase()}/brand/knowledge`;
    const res = await fetch(url);
    return await safeJson(res, 'Failed to fetch brand knowledge');
  },

  async addBrandKnowledge(data: { title: string; category: string; content: string; tags?: string }): Promise<BrandKnowledgeItem> {
    const res = await fetch(`${getApiBase()}/brand/knowledge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
    const json = await safeJson(res, 'Failed to add knowledge item');
    if (!json.success) throw new Error(json.error || 'Failed to add knowledge item');
    return json.item;
  },

  async updateBrandKnowledge(id: number, data: Partial<BrandKnowledgeItem>): Promise<BrandKnowledgeItem> {
    const res = await fetch(`${getApiBase()}/brand/knowledge/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
    const json = await safeJson(res, 'Failed to update knowledge item');
    if (!json.success) throw new Error(json.error || 'Failed to update knowledge item');
    return json.item;
  },

  async deleteBrandKnowledge(id: number): Promise<void> {
    const res = await fetch(`${getApiBase()}/brand/knowledge/${id}`, {
      method: 'DELETE'
    });
    const json = await safeJson(res, 'Failed to delete knowledge item');
    if (!json.success) throw new Error(json.error || 'Failed to delete knowledge item');
  },

  async saveBrandVoice(settings: Partial<BrandVoiceSettings>): Promise<void> {
    const res = await fetch(`${getApiBase()}/brand/voice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settings)
    });
    const json = await safeJson(res, 'Failed to save brand voice');
    if (!json.success) throw new Error(json.error || 'Failed to save brand voice');
  },

  // Analytics Engine
  async getAnalyticsOverview(range: string = '30d', start?: string, end?: string): Promise<AnalyticsOverview> {
    const q = new URLSearchParams({ range });
    if (start && end) { q.set('start', start); q.set('end', end); }
    const res = await fetch(`${getApiBase()}/analytics/overview?${q.toString()}`);
    const json = await safeJson(res, 'Failed to fetch analytics overview');
    return json.summary;
  },

  async getAnalyticsTimeseries(range: string = '7d'): Promise<AnalyticsTimeseriesPoint[]> {
    const q = new URLSearchParams({ range });
    const res = await fetch(`${getApiBase()}/analytics/timeseries?${q.toString()}`);
    const json = await safeJson(res, 'Failed to fetch timeseries');
    return json.timeseries || [];
  },

  async getAnalyticsPlatforms(): Promise<{ channels: any[]; unsupportedMetricsNotice: string }> {
    const res = await fetch(`${getApiBase()}/analytics/platforms`);
    return await safeJson(res, 'Failed to fetch platform metrics');
  },

  async getCommandCentreAnalytics(params?: {
    range?: '7d' | '30d' | '90d';
    granularity?: 'daily' | 'weekly' | 'monthly';
    platform?: 'all' | 'youtube' | 'instagram' | 'facebook' | 'telegram';
  }): Promise<import('./types').CommandCentreAnalytics> {
    const q = new URLSearchParams();
    if (params?.range) q.set('range', params.range);
    if (params?.granularity) q.set('granularity', params.granularity);
    if (params?.platform) q.set('platform', params.platform);
    const qs = q.toString();
    const res = await fetch(`${getApiBase()}/analytics/command-centre${qs ? `?${qs}` : ''}`);
    return await safeJson(res, 'Failed to fetch command centre analytics');
  },

  // Automations & Simulation Sandbox
  async getAutomationExecutions(status?: string): Promise<AutomationExecution[]> {
    const url = status && status !== 'all' ? `${getApiBase()}/automations/executions?status=${status}` : `${getApiBase()}/automations/executions`;
    const res = await fetch(url);
    const json = await safeJson(res, 'Failed to fetch automation executions');
    return json.executions || [];
  },

  async getAutomationTemplates(): Promise<AutomationTemplate[]> {
    const res = await fetch(`${getApiBase()}/automations/templates`);
    const json = await safeJson(res, 'Failed to fetch automation templates');
    return json.templates || [];
  },

  async testAutomation(data: { message: string; platform?: string; authorName?: string }): Promise<{ matched: boolean; rule?: any; usedAi?: boolean; finalReply?: string; actions: string[]; executionTimeMs: number }> {
    const res = await fetch(`${getApiBase()}/automations/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
    return await safeJson(res, 'Failed to run automation simulation');
  },

  async clearAutomationExecutions(): Promise<void> {
    const res = await fetch(`${getApiBase()}/automations/clear-executions`, {
      method: 'POST'
    });
    await safeJson(res, 'Failed to clear executions');
  },

  async getAutomationCenter(): Promise<any> {
    const res = await fetch(`${getApiBase()}/automations/center`);
    return await safeJson(res, 'Failed to fetch automation center data');
  },

  async toggleTelegramAiAutomation(enabled: boolean): Promise<{ success: boolean; enabled: boolean }> {
    const res = await fetch(`${getApiBase()}/automations/telegram-ai/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled })
    });
    return await safeJson(res, 'Failed to toggle Telegram AI');
  },

  async saveNotificationRule(rule: any): Promise<any> {
    const url = rule.id ? `${getApiBase()}/automations/notifications/${rule.id}` : `${getApiBase()}/automations/notifications`;
    const res = await fetch(url, {
      method: rule.id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rule)
    });
    const json = await safeJson(res, 'Failed to save notification rule');
    if (!json.success) throw new Error(json.error || 'Failed to save notification rule');
    return json.rule;
  },

  async toggleNotificationRule(id: number, is_enabled: boolean): Promise<any> {
    const res = await fetch(`${getApiBase()}/automations/notifications/${id}/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_enabled })
    });
    return await safeJson(res, 'Failed to toggle notification rule');
  },

  async testNotificationRule(id: number, payload?: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/automations/notifications/${id}/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload })
    });
    return await safeJson(res, 'Failed to test notification rule');
  },

  async retryNotificationLog(logId: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/automations/notifications/logs/${logId}/retry`, {
      method: 'POST'
    });
    return await safeJson(res, 'Failed to retry notification');
  },

  async deleteNotificationRule(id: number): Promise<void> {
    await fetch(`${getApiBase()}/automations/notifications/${id}`, { method: 'DELETE' });
  },

  async triggerAutomationEvent(event_type: string, payload: Record<string, any>, dedup_key?: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/automations/events/trigger`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event_type, payload, dedup_key })
    });
    return await safeJson(res, 'Failed to trigger event');
  },

  // AI Copilot
  async askCopilot(prompt: string): Promise<{ reply: string; groundedData: any }> {
    const res = await fetch(`${getApiBase()}/copilot/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt })
    });
    return await safeJson(res, 'Copilot failed to respond');
  },

  // ----------------------------------------------------
  // In-App Notifications
  // ----------------------------------------------------
  async getNotifications(params?: { category?: string; is_read?: string; limit?: number; offset?: number }): Promise<{ notifications: AppNotification[]; unreadCount: number; totalCount: number }> {
    const query = new URLSearchParams();
    if (params?.category && params.category !== 'all') query.set('category', params.category);
    if (params?.is_read !== undefined && params.is_read !== '') query.set('is_read', params.is_read);
    if (params?.limit) query.set('limit', String(params.limit));
    if (params?.offset) query.set('offset', String(params.offset));

    const qs = query.toString();
    const url = qs ? `${getApiBase()}/notifications?${qs}` : `${getApiBase()}/notifications`;
    const res = await fetch(url);
    const json = await safeJson(res, 'Failed to fetch notifications');
    return {
      notifications: json.notifications || [],
      unreadCount: json.unreadCount || 0,
      totalCount: json.totalCount || 0
    };
  },

  async markNotificationRead(id: number, is_read: number = 1): Promise<void> {
    const res = await fetch(`${getApiBase()}/notifications/${id}/read`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_read })
    });
    await safeJson(res, 'Failed to update notification');
  },

  async markAllNotificationsRead(): Promise<void> {
    const res = await fetch(`${getApiBase()}/notifications/mark-all-read`, {
      method: 'POST'
    });
    await safeJson(res, 'Failed to mark all as read');
  },

  async deleteNotification(id: number): Promise<void> {
    const res = await fetch(`${getApiBase()}/notifications/${id}`, {
      method: 'DELETE'
    });
    await safeJson(res, 'Failed to delete notification');
  },

  async clearNotifications(onlyRead: boolean = false): Promise<void> {
    const url = onlyRead ? `${getApiBase()}/notifications?only_read=true` : `${getApiBase()}/notifications`;
    const res = await fetch(url, { method: 'DELETE' });
    await safeJson(res, 'Failed to clear notifications');
  },

  // ----------------------------------------------------
  // Multi-Platform Publishing
  // ----------------------------------------------------
  async multiPublishPosts(data: MultiPublishRequest): Promise<MultiPublishResult> {
    const res = await fetch(`${getApiBase()}/posts/multi`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
    const json = await safeJson(res, 'Failed to execute multi-platform publishing');
    if (!json.success && !json.batchId) throw new Error(json.error || 'Publishing failed');
    return json;
  },

  async retryFailedBatch(batchId: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/posts/retry-batch/${batchId}`, {
      method: 'POST'
    });
    return await safeJson(res, 'Failed to retry batch');
  },

  // ----------------------------------------------------
  // Calling Agent: Column Mapping & Sheet Cleanup
  // ----------------------------------------------------
  async applyCallingColumnMapping(data: { filePath: string; mapping: any; headerRowIndex?: number }): Promise<ParsedSheetPreview> {
    const res = await fetch(`${getApiBase()}/calling/apply-mapping`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
    const json = await safeJson(res, 'Failed to apply column mapping');
    if (!json.success) throw new Error(json.error || 'Failed to apply column mapping');
    return json;
  },

  async cleanupUploadedSheet(filePath: string): Promise<void> {
    try {
      await fetch(`${getApiBase()}/calling/cleanup-upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath })
      });
    } catch {}
  },

  // ----------------------------------------------------
  // Platform & Unified Analytics
  // ----------------------------------------------------
  async getYouTubeAnalytics(range: string = '30d', start?: string, end?: string): Promise<YouTubeAnalyticsData> {
    const q = new URLSearchParams({ range });
    if (start && end) { q.set('start', start); q.set('end', end); }
    const res = await fetch(`${getApiBase()}/analytics/youtube?${q.toString()}`);
    return await safeJson(res, 'Failed to fetch YouTube analytics');
  },

  async getInstagramAnalytics(range: string = '30d', start?: string, end?: string): Promise<InstagramAnalyticsData> {
    const q = new URLSearchParams({ range });
    if (start && end) { q.set('start', start); q.set('end', end); }
    const res = await fetch(`${getApiBase()}/analytics/instagram?${q.toString()}`);
    return await safeJson(res, 'Failed to fetch Instagram analytics');
  },

  async getTelegramAnalytics(range: string = '30d', start?: string, end?: string): Promise<TelegramAnalyticsData> {
    const q = new URLSearchParams({ range });
    if (start && end) { q.set('start', start); q.set('end', end); }
    const res = await fetch(`${getApiBase()}/analytics/telegram?${q.toString()}`);
    return await safeJson(res, 'Failed to fetch Telegram analytics');
  },

  async getUnifiedAnalytics(range: string = '30d', start?: string, end?: string): Promise<UnifiedAnalyticsData> {
    const q = new URLSearchParams({ range });
    if (start && end) { q.set('start', start); q.set('end', end); }
    const res = await fetch(`${getApiBase()}/analytics/unified?${q.toString()}`);
    return await safeJson(res, 'Failed to fetch unified analytics');
  },

  // ----------------------------------------------------
  // Integration Guides & Live Connection Testing
  // ----------------------------------------------------
  async getIntegrationUrls(): Promise<{
    baseOrigin: string;
    youtubeRedirectUri: string;
    instagramRedirectUri: string;
    facebookRedirectUri?: string;
    gmailRedirectUri?: string;
    outlookRedirectUri?: string;
    instagramWebhookUrl: string;
    whatsappWebhookUrl: string;
    vapiWebhookUrl: string;
    retellWebhookUrl: string;
    omnidimensionWebhookUrl: string;
  }> {
    const res = await fetch(`${getApiBase()}/settings/integration-urls`);
    return await safeJson(res, 'Failed to resolve integration URLs');
  },

  async testIntegration(integration: string): Promise<{ success: boolean; message: string; error?: string }> {
    const res = await fetch(`${getApiBase()}/settings/test-integration`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ integration })
    });
    return await safeJson(res, 'Failed to test integration connection');
  },

  // ----------------------------------------------------
  // Complete Email Automation & Marketing API
  // ----------------------------------------------------
  async getEmailAccounts(): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/email/accounts`);
    const data = await safeJson(res, 'Failed to fetch email accounts');
    return data.accounts || [];
  },
  async getEmailOAuthUrls(): Promise<{ gmailRedirectUri: string; outlookRedirectUri: string; gmailAuthEntry: string; outlookAuthEntry: string }> {
    const res = await fetch(`${getApiBase()}/email/accounts/oauth-urls`);
    return await safeJson(res, 'Failed to resolve email OAuth URLs');
  },
  async getGmailOAuthConfig(): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/gmail/config`);
    const data = await safeJson(res, 'Failed to load Gmail OAuth configuration');
    return data.config;
  },
  async saveGmailOAuthConfig(payload: { clientId?: string; clientSecret?: string; customRedirectUri?: string }): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/gmail/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to save Gmail OAuth configuration');
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to save configuration');
    return data.config;
  },
  async testGmailOAuthConfig(): Promise<{ success: boolean; message: string; redirectUri?: string }> {
    const res = await fetch(`${getApiBase()}/email/gmail/config/test`, { method: 'POST' });
    const data = await safeJson(res, 'Gmail OAuth configuration check failed');
    if (!res.ok || !data.success) throw new Error(data.error || 'Gmail OAuth check failed');
    return data;
  },
  async clearGmailOAuthConfig(): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/gmail/config`, { method: 'DELETE' });
    const data = await safeJson(res, 'Failed to clear Gmail OAuth configuration');
    return data.config;
  },
  getYouTubeConnectHref(): string {
    const base = getApiBase();
    const qs = new URLSearchParams();
    if (typeof window !== 'undefined' && window.location.origin) {
      qs.set('returnOrigin', window.location.origin);
    }
    const query = qs.toString();
    return `${base}/auth/youtube${query ? `?${query}` : ''}`;
  },
  getFacebookConnectHref(): string {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    return `${getApiBase()}/auth/facebook${origin ? `?${new URLSearchParams({ returnOrigin: origin })}` : ''}`;
  },
  getInstagramConnectHref(): string {
    const base = getApiBase();
    const qs = new URLSearchParams();
    if (typeof window !== 'undefined' && window.location.origin) {
      qs.set('returnOrigin', window.location.origin);
    }
    const query = qs.toString();
    return `${base}/auth/instagram${query ? `?${query}` : ''}`;
  },
  getGmailConnectHref(opts?: { reconnectEmail?: string; accountId?: string }): string {
    const base = getApiBase();
    const qs = new URLSearchParams();
    if (typeof window !== 'undefined' && window.location.origin) {
      qs.set('returnOrigin', window.location.origin);
    }
    if (opts?.reconnectEmail) qs.set('reconnectEmail', opts.reconnectEmail);
    if (opts?.accountId) qs.set('accountId', opts.accountId);
    const query = qs.toString();
    return `${base}/auth/gmail${query ? `?${query}` : ''}`;
  },
  getOutlookConnectHref(opts?: { accountId?: string }): string {
    const base = getApiBase();
    const qs = new URLSearchParams();
    if (typeof window !== 'undefined' && window.location.origin) {
      qs.set('returnOrigin', window.location.origin);
    }
    if (opts?.accountId) qs.set('accountId', opts.accountId);
    const query = qs.toString();
    return `${base}/auth/outlook${query ? `?${query}` : ''}`;
  },
  async connectSmtpEmailAccount(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/accounts/smtp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to connect SMTP/IMAP account');
    if (!data.success) throw new Error(data.error || 'SMTP/IMAP connection failed');
    return data.account;
  },
  async updateEmailAccount(id: string, payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/accounts/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to update email account');
    if (!data.success) throw new Error(data.error);
    return data.account;
  },
  async testEmailAccount(id: string): Promise<{ success: boolean; message: string }> {
    const res = await fetch(`${getApiBase()}/email/accounts/${encodeURIComponent(id)}/test`, { method: 'POST' });
    const data = await safeJson(res, 'Account connection test failed');
    if (!res.ok || !data.success) throw new Error(data.error || 'Account test failed');
    return data;
  },
  async syncEmailAccount(id: string): Promise<{ synced: number; totalScanned: number }> {
    const res = await fetch(`${getApiBase()}/email/accounts/${encodeURIComponent(id)}/sync`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const data = await safeJson(res, 'Failed to sync mailbox');
    if (!res.ok || !data.success) throw new Error(data.error || 'Sync failed');
    return data;
  },
  async deleteEmailAccount(id: string): Promise<void> {
    const res = await fetch(`${getApiBase()}/email/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await safeJson(res, 'Failed to delete email account');
  },

  async getEmailMessages(params: Record<string, string> = {}): Promise<any[]> {
    const qs = new URLSearchParams(params).toString();
    const res = await fetch(`${getApiBase()}/email/messages${qs ? `?${qs}` : ''}`);
    const data = await safeJson(res, 'Failed to fetch emails');
    return (data.messages || []).map(normalizeEmailMessage);
  },
  async getEmailThread(threadId: string): Promise<{ messages: any[]; contact: any }> {
    const res = await fetch(`${getApiBase()}/email/threads/${encodeURIComponent(threadId)}`);
    const data = await safeJson(res, 'Failed to fetch email thread');
    return {
      ...data,
      messages: (data.messages || []).map(normalizeEmailMessage)
    };
  },
  async uploadEmailAttachment(file: File): Promise<any> {
    const form = new FormData();
    form.append('file', file);
    const res = await fetch(`${getApiBase()}/email/upload-attachment`, { method: 'POST', body: form });
    const data = await safeJson(res, 'Failed to upload attachment');
    if (!data.success) throw new Error(data.error || 'Upload failed');
    return data.attachment;
  },
  async uploadEmailAttachmentWithProgress(file: File, onProgress?: (percent: number) => void): Promise<any> {
    const form = new FormData();
    form.append('file', file);
    const { status, data } = await uploadFormDataWithXhr<any>(`${getApiBase()}/email/upload-attachment`, form, onProgress);
    if (status >= 400 || !data?.success) throw new Error(data?.error || 'Upload failed');
    onProgress?.(100);
    return data.attachment;
  },
  async uploadEmailAttachments(files: File[], onProgress?: (percent: number) => void): Promise<any> {
    const form = new FormData();
    for (const f of files) form.append('files', f);
    const { status, data } = await uploadFormDataWithXhr<any>(`${getApiBase()}/email/upload-attachments`, form, onProgress);
    if (status >= 400 && status !== 207) throw new Error(data?.error || 'Batch attachment upload failed');
    onProgress?.(100);
    return data;
  },
  async sendEmailMessage(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to send email');
    if (!res.ok || !data.success) throw new Error(data.error || 'Email send failed');
    return data;
  },
  async patchEmailMessage(id: number, payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/messages/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Failed to update email');
  },
  async retryEmailMessage(id: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/messages/${id}/retry`, { method: 'POST' });
    const data = await safeJson(res, 'Retry failed');
    if (!res.ok || !data.success) throw new Error(data.error || 'Retry failed');
    return data;
  },
  async convertEmailMessage(id: number, payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/messages/${id}/convert`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Conversion failed');
  },
  async deleteEmailMessage(id: number, permanent = false): Promise<void> {
    await fetch(`${getApiBase()}/email/messages/${id}${permanent ? '?permanent=true' : ''}`, { method: 'DELETE' });
  },

  async emailAiAssist(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/ai/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'AI assistant failed');
    if (!res.ok || !data.success) throw new Error(data.error || 'AI generation failed');
    return data;
  },
  async emailAiAnalyze(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/ai/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'AI analysis failed');
    if (!res.ok || !data.success) throw new Error(data.error || 'AI analysis failed');
    return data.analysis;
  },
  async emailAiGenerateTemplate(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/ai/template`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'AI template generation failed');
    if (!res.ok || !data.success) throw new Error(data.error || 'AI template generation failed');
    return data.template;
  },

  async getEmailContacts(params: Record<string, string> = {}): Promise<any[]> {
    const qs = new URLSearchParams(params).toString();
    const res = await fetch(`${getApiBase()}/email/contacts${qs ? `?${qs}` : ''}`);
    const data = await safeJson(res, 'Failed to fetch contacts');
    return data.contacts || [];
  },
  async saveEmailContact(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/contacts${payload.id ? `/${payload.id}` : ''}`, {
      method: payload.id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to save contact');
    if (!res.ok || !data.success) throw new Error(data.error || 'Save contact failed');
    return data.contact;
  },
  async deleteEmailContact(id: number): Promise<void> {
    const res = await fetch(`${getApiBase()}/email/contacts/${id}`, { method: 'DELETE' });
    const data = await safeJson(res, 'Failed to delete contact');
    if (!res.ok || data.success === false) throw new Error(data.error || 'Failed to delete contact');
  },
  async bulkDeleteEmailContacts(ids: number[]): Promise<{ deletedIds: number[]; failed: Array<{ id: number; error: string }>; deletedCount: number; failedCount: number }> {
    const res = await fetch(`${getApiBase()}/email/contacts/bulk-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids })
    });
    const data = await safeJson(res, 'Bulk delete failed');
    if (!res.ok) throw new Error(data.error || 'Bulk delete failed');
    return data;
  },
  async bulkUpdateEmailContactsStatus(ids: number[], leadStatus: string): Promise<{ updatedIds: number[]; failed: Array<{ id: number; error: string }>; updatedCount: number }> {
    const res = await fetch(`${getApiBase()}/email/contacts/bulk-status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids, lead_status: leadStatus })
    });
    const data = await safeJson(res, 'Bulk status update failed');
    if (!res.ok || !data.success) throw new Error(data.error || 'Bulk status update failed');
    return data;
  },
  async bulkUpdateEmailContactsList(ids: number[], listId: number, action: 'add' | 'remove'): Promise<{ affectedCount: number; listName?: string }> {
    const res = await fetch(`${getApiBase()}/email/contacts/bulk-list`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids, listId, action })
    });
    const data = await safeJson(res, 'Bulk list update failed');
    if (!res.ok || !data.success) throw new Error(data.error || 'Bulk list update failed');
    return data;
  },
  async syncEmailCrmLeads(): Promise<{ synced: number }> {
    const res = await fetch(`${getApiBase()}/email/contacts/sync-crm`, { method: 'POST' });
    return await safeJson(res, 'CRM sync failed');
  },
  async inspectEmailContactsSheet(file: File): Promise<any> {
    const form = new FormData();
    form.append('file', file);
    const res = await fetch(`${getApiBase()}/email/contacts/import/inspect`, { method: 'POST', body: form });
    const data = await safeJson(res, 'Failed to read spreadsheet');
    if (!res.ok || !data.success) throw new Error(data.error || 'Inspect failed');
    return data;
  },
  async importEmailContactsSheet(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/contacts/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Import failed');
    if (!res.ok || !data.success) throw new Error(data.error || 'Import failed');
    return data;
  },
  async batchImportEmailContacts(
    files: File[],
    options: { accountId?: string; listIds?: number[]; tags?: string[]; onProgress?: (percent: number) => void } = {}
  ): Promise<any> {
    const form = new FormData();
    for (const file of files) form.append('files', file);
    if (options.accountId) form.append('accountId', options.accountId);
    if (options.listIds?.length) form.append('listIds', JSON.stringify(options.listIds));
    if (options.tags?.length) form.append('tags', JSON.stringify(options.tags));
    const { status, data } = await uploadFormDataWithXhr<any>(
      `${getApiBase()}/email/contacts/import/batch`,
      form,
      options.onProgress
    );
    if (status >= 400 && status !== 207) throw new Error(data?.error || 'Batch contact import failed');
    options.onProgress?.(100);
    return data;
  },
  // ----------------------------------------------------
  // Daily jobs pipeline
  // ----------------------------------------------------
  async getDailyJobsSettings(): Promise<any> {
    const res = await fetch(`${getApiBase()}/daily-jobs/settings`);
    const data = await safeJson(res, 'Failed to load Daily Jobs settings');
    if (!res.ok || data.success === false) throw new Error(data.error || 'Failed to load Daily Jobs settings');
    return data;
  },
  async saveDailyJobsSettings(payload: { enabled: boolean; timezone: string; config: any }): Promise<any> {
    const res = await fetch(`${getApiBase()}/daily-jobs/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to save Daily Jobs settings');
    if (!res.ok || data.success === false) throw new Error(data.error || 'Failed to save Daily Jobs settings');
    return data.settings;
  },
  async testDailyJobsFolder(): Promise<{ file: string | null; jobCount: number; sent: boolean }> {
    const res = await fetch(`${getApiBase()}/daily-jobs/folder-test`, { method: 'POST' });
    const data = await safeJson(res, 'Failed to check the jobs folder');
    if (!res.ok || data.success === false) throw new Error(data.error || 'Failed to check the jobs folder');
    return data;
  },
  async getDailyJobsRuns(limit = 20): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/daily-jobs/runs?limit=${limit}`);
    const data = await safeJson(res, 'Failed to load Daily Jobs runs');
    if (!res.ok || data.success === false) throw new Error(data.error || 'Failed to load Daily Jobs runs');
    return data.runs || [];
  },
  async getDailyJobsRun(id: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/daily-jobs/runs/${id}`);
    const data = await safeJson(res, 'Failed to load the run');
    if (!res.ok || data.success === false) throw new Error(data.error || 'Failed to load the run');
    return data.run;
  },
  async runDailyJobsNow(): Promise<{ runId: number }> {
    const res = await fetch(`${getApiBase()}/daily-jobs/run-now`, { method: 'POST' });
    const data = await safeJson(res, 'Failed to start a run');
    if (!res.ok || data.success === false) throw new Error(data.error || 'Failed to start a run');
    return { runId: data.runId };
  },
  async retryDailyJobsRun(id: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/daily-jobs/runs/${id}/retry`, { method: 'POST' });
    const data = await safeJson(res, 'Failed to retry the run');
    if (!res.ok || data.success === false) throw new Error(data.error || 'Failed to retry the run');
    return data;
  },
  async getEmailLists(): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/email/lists`);
    const data = await safeJson(res, 'Failed to fetch lists');
    return data.lists || [];
  },
  async createEmailList(name: string, description = ''): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/lists`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, description })
    });
    return await safeJson(res, 'Failed to create list');
  },
  async deleteEmailList(id: number): Promise<void> {
    await fetch(`${getApiBase()}/email/lists/${id}`, { method: 'DELETE' });
  },
  async getEmailSegments(): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/email/segments`);
    const data = await safeJson(res, 'Failed to fetch segments');
    return data.segments || [];
  },
  async createEmailSegment(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/segments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Failed to create segment');
  },
  async deleteEmailSegment(id: number): Promise<void> {
    await fetch(`${getApiBase()}/email/segments/${id}`, { method: 'DELETE' });
  },
  async getEmailSuppressions(): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/email/suppressions`);
    const data = await safeJson(res, 'Failed to fetch suppressions');
    return data.suppressions || [];
  },
  async addEmailSuppression(email: string, reason = 'manual'): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/suppressions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, reason })
    });
    return await safeJson(res, 'Failed to suppress email');
  },
  async removeEmailSuppression(email: string): Promise<void> {
    await fetch(`${getApiBase()}/email/suppressions/${encodeURIComponent(email)}`, { method: 'DELETE' });
  },

  async getEmailTemplates(): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/email/templates`);
    const data = await safeJson(res, 'Failed to fetch templates');
    return data.templates || [];
  },
  async saveEmailTemplate(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/templates${payload.id ? `/${payload.id}` : ''}`, {
      method: payload.id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to save template');
    if (!res.ok || !data.success) throw new Error(data.error || 'Template save failed');
    return data.template;
  },
  async deleteEmailTemplate(id: number): Promise<void> {
    await fetch(`${getApiBase()}/email/templates/${id}`, { method: 'DELETE' });
  },

  async getEmailCampaigns(): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/email/campaigns`);
    const data = await safeJson(res, 'Failed to fetch campaigns');
    return data.campaigns || [];
  },
  async saveEmailCampaign(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/campaigns${payload.id ? `/${payload.id}` : ''}`, {
      method: payload.id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to save campaign');
    if (!res.ok || !data.success) throw new Error(data.error || 'Save campaign failed');
    return data.campaign;
  },
  async duplicateEmailCampaign(id: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/campaigns/${id}/duplicate`, { method: 'POST' });
    return await safeJson(res, 'Duplicate failed');
  },
  async sendTestEmailCampaign(id: number, testEmail: string, accountId?: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/campaigns/${id}/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ testEmail, accountId })
    });
    const data = await safeJson(res, 'Test send failed');
    if (!res.ok || !data.success) throw new Error(data.error || 'Test send failed');
    return data;
  },
  async dispatchEmailCampaign(id: number, payload: Record<string, any> = {}): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/campaigns/${id}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Dispatch failed');
    if (!res.ok || !data.success) throw new Error(data.error || 'Dispatch failed');
    return data;
  },
  async pauseEmailCampaign(id: number): Promise<void> {
    await fetch(`${getApiBase()}/email/campaigns/${id}/pause`, { method: 'POST' });
  },
  async resumeEmailCampaign(id: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/campaigns/${id}/resume`, { method: 'POST' });
    return await safeJson(res, 'Resume failed');
  },
  async retryFailedCampaign(id: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/campaigns/${id}/retry-failed`, { method: 'POST' });
    return await safeJson(res, 'Retry failed');
  },
  async getCampaignRecipients(id: number): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/email/campaigns/${id}/recipients`);
    const data = await safeJson(res, 'Failed to fetch recipients');
    return data.recipients || [];
  },
  async getCampaignRecipientsPage(id: number, limit = 500, offset = 0): Promise<{ recipients: any[]; total: number }> {
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    const res = await fetch(`${getApiBase()}/email/campaigns/${id}/recipients?${params.toString()}`);
    const data = await safeJson(res, 'Failed to fetch recipients');
    return { recipients: data.recipients || [], total: Number(data.total || 0) };
  },
  async deleteEmailCampaign(id: number): Promise<void> {
    await fetch(`${getApiBase()}/email/campaigns/${id}`, { method: 'DELETE' });
  },

  async getEmailAutomations(): Promise<{ automations: any[]; runs: any[] }> {
    const res = await fetch(`${getApiBase()}/email/automations`);
    return await safeJson(res, 'Failed to fetch automations');
  },
  async saveEmailAutomation(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/automations${payload.id ? `/${payload.id}` : ''}`, {
      method: payload.id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to save automation');
    if (!res.ok || !data.success) throw new Error(data.error || 'Save failed');
    return data;
  },
  async toggleEmailAutomation(id: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/automations/${id}/toggle`, { method: 'POST' });
    return await safeJson(res, 'Toggle failed');
  },
  async triggerEmailAutomation(id: number, payload: Record<string, any> = {}): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/automations/${id}/trigger`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Trigger failed');
  },
  async deleteEmailAutomation(id: number): Promise<void> {
    await fetch(`${getApiBase()}/email/automations/${id}`, { method: 'DELETE' });
  },

  async getEmailSequences(): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/email/sequences`);
    const data = await safeJson(res, 'Failed to fetch sequences');
    return data.sequences || [];
  },
  async createEmailSequence(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/sequences`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to create sequence');
    if (!res.ok || !data.success) throw new Error(data.error || 'Create sequence failed');
    return data.sequence;
  },
  async enrollInEmailSequence(id: number, payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/sequences/${id}/enroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Enroll failed');
    if (!res.ok || !data.success) throw new Error(data.error || 'Enroll failed');
    return data;
  },
  async toggleEmailSequence(id: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/sequences/${id}/toggle`, { method: 'POST' });
    return await safeJson(res, 'Toggle failed');
  },
  async deleteEmailSequence(id: number): Promise<void> {
    await fetch(`${getApiBase()}/email/sequences/${id}`, { method: 'DELETE' });
  },

  async getEmailFollowups(): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/email/followups`);
    const data = await safeJson(res, 'Failed to fetch follow-ups');
    return data.rules || [];
  },
  async createEmailFollowup(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/followups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to save follow-up');
    if (!res.ok || !data.success) throw new Error(data.error || 'Save follow-up failed');
    return data.rule;
  },
  async runEmailFollowupsNow(): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/followups/run`, { method: 'POST' });
    return await safeJson(res, 'Follow-up run failed');
  },
  async deleteEmailFollowup(id: number): Promise<void> {
    await fetch(`${getApiBase()}/email/followups/${id}`, { method: 'DELETE' });
  },

  async getEmailEventRules(): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/email/event-rules`);
    const data = await safeJson(res, 'Failed to fetch event rules');
    return data.rules || [];
  },
  async saveEmailEventRule(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/event-rules${payload.id ? `/${payload.id}` : ''}`, {
      method: payload.id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Failed to save event rule');
  },
  async triggerEmailEventRule(eventType: string, payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/event-rules/trigger`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventType, payload })
    });
    return await safeJson(res, 'Event trigger failed');
  },
  async deleteEmailEventRule(id: number): Promise<void> {
    await fetch(`${getApiBase()}/email/event-rules/${id}`, { method: 'DELETE' });
  },

  async getEmailTasks(): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/email/tasks`);
    const data = await safeJson(res, 'Failed to fetch email tasks');
    return data.tasks || [];
  },
  async createEmailTask(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Failed to create task');
  },
  async updateEmailTask(id: number, payload: Record<string, any>): Promise<void> {
    await fetch(`${getApiBase()}/email/tasks/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  },
  async deleteEmailTask(id: number): Promise<void> {
    await fetch(`${getApiBase()}/email/tasks/${id}`, { method: 'DELETE' });
  },

  async getEmailDeliveryLogs(): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/email/delivery-logs`);
    const data = await safeJson(res, 'Failed to fetch delivery logs');
    return data.logs || [];
  },
  async getEmailAuditLogs(): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/email/audit-logs`);
    const data = await safeJson(res, 'Failed to fetch audit logs');
    return data.logs || [];
  },
  async getEmailAnalytics(accountId = 'all', days = 'all'): Promise<any> {
    const qs = new URLSearchParams({ accountId });
    if (days && days !== 'all') qs.set('days', days);
    const res = await fetch(`${getApiBase()}/email/analytics?${qs.toString()}`);
    return await safeJson(res, 'Failed to fetch email analytics');
  },
  async getEmailSettings(): Promise<any> {
    const res = await fetch(`${getApiBase()}/email/settings`);
    return await safeJson(res, 'Failed to fetch email settings');
  },
  async saveEmailSettings(payload: Record<string, any>): Promise<void> {
    const res = await fetch(`${getApiBase()}/email/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    await safeJson(res, 'Failed to save email settings');
  },

  // ============================================================================
  // WHATSAPP AUTOMATION & AI BUSINESS PLATFORM API
  // ============================================================================
  async getWhatsAppAccounts(): Promise<{ accounts: any[]; aiProviders: any; requiredPermissions?: string[] }> {
    const res = await fetch(`${getApiBase()}/whatsapp/accounts`);
    const data = await safeJson(res, 'Failed to fetch WhatsApp accounts');
    return {
      accounts: data.accounts || [],
      aiProviders: data.aiProviders || {},
      requiredPermissions: data.requiredPermissions || []
    };
  },
  async saveWhatsAppAccount(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to save WhatsApp account');
    return data.account;
  },
  async updateWhatsAppAccount(id: string, payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/accounts/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to update WhatsApp account');
    return data.account;
  },
  async getWhatsAppBspProviders(): Promise<WhatsAppBspProvider[]> {
    const res = await fetch(`${getApiBase()}/whatsapp/bsp/providers`);
    const data = await safeJson(res, 'Failed to load WhatsApp partner services');
    return data.providers || [];
  },
  async saveWhatsAppBspAccount(
    payload: Record<string, any>,
    id?: string
  ): Promise<{ account: WhatsAppAccount; webhook: WhatsAppBspWebhook; check: { ok: boolean; message: string } | null }> {
    const path = id ? `/whatsapp/accounts/${encodeURIComponent(id)}/bsp` : '/whatsapp/accounts/bsp';
    const res = await fetch(`${getApiBase()}${path}`, {
      method: id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Failed to save the WhatsApp partner connection');
  },
  async getWhatsAppBspWebhookAddress(id: string, regenerate = false): Promise<WhatsAppBspWebhook> {
    const res = await fetch(`${getApiBase()}/whatsapp/accounts/${encodeURIComponent(id)}/bsp/webhook-address`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ regenerate })
    });
    const data = await safeJson(res, 'Failed to load the webhook address');
    return data.webhook;
  },
  async testWhatsAppAccount(id: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/accounts/${encodeURIComponent(id)}/test`, { method: 'POST' });
    return await safeJson(res, 'WhatsApp account connection test failed');
  },
  async reconnectWhatsAppAccount(id: string, payload: Record<string, any> = {}): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/accounts/${encodeURIComponent(id)}/reconnect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Failed to reconnect WhatsApp Business account');
  },
  async verifyWhatsAppWebhook(id: string, payload: { subscribeOnMeta?: boolean } = {}): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/accounts/${encodeURIComponent(id)}/verify-webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Failed to verify WhatsApp webhook');
  },
  async deleteWhatsAppAccount(id: string): Promise<void> {
    const res = await fetch(`${getApiBase()}/whatsapp/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await safeJson(res, 'Failed to disconnect WhatsApp account');
  },
  async startWhatsAppAccountQr(id: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/accounts/${encodeURIComponent(id)}/web/connect`, { method: 'POST' });
    return await safeJson(res, 'Failed to start QR pairing');
  },
  async getWhatsAppAccountQrStatus(id: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/accounts/${encodeURIComponent(id)}/web/status`);
    return await safeJson(res, 'Failed to check QR status');
  },
  async disconnectWhatsAppAccountQr(id: string): Promise<void> {
    const res = await fetch(`${getApiBase()}/whatsapp/accounts/${encodeURIComponent(id)}/web/disconnect`, { method: 'POST' });
    await safeJson(res, 'Failed to disconnect QR session');
  },
  async updateWhatsAppBusinessProfile(id: string, profile: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/accounts/${encodeURIComponent(id)}/profile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(profile)
    });
    const data = await safeJson(res, 'Failed to update Meta Business Profile');
    return data.account;
  },

  async getWhatsAppConversations(params: Record<string, string> = {}): Promise<any[]> {
    const qs = new URLSearchParams(params).toString();
    const res = await fetch(`${getApiBase()}/whatsapp/conversations${qs ? `?${qs}` : ''}`);
    const data = await safeJson(res, 'Failed to fetch conversations');
    return data.conversations || [];
  },
  async getWhatsAppConversationDetail(idOrPhone: string | number, accountId?: string): Promise<any> {
    const qs = accountId ? `?accountId=${encodeURIComponent(accountId)}` : '';
    const res = await fetch(`${getApiBase()}/whatsapp/conversations/${encodeURIComponent(String(idOrPhone))}${qs}`);
    return await safeJson(res, 'Failed to load conversation');
  },
  async patchWhatsAppConversationState(id: number, payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/conversations/${id}/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to update conversation state');
    return data.contact;
  },
  async addWhatsAppNote(id: number, note_text: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/conversations/${id}/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note_text })
    });
    const data = await safeJson(res, 'Failed to add note');
    return data.note;
  },
  async suggestWhatsAppReply(id: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/conversations/${id}/suggest-reply`, { method: 'POST' });
    return await safeJson(res, 'Failed to generate AI reply suggestion');
  },
  async qualifyWhatsAppLead(id: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/conversations/${id}/qualify`, { method: 'POST' });
    return await safeJson(res, 'Failed to qualify lead');
  },
  async sendRichWhatsAppMessage(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Failed to send WhatsApp message');
  },

  async getWhatsAppKnowledge(accountId = 'all'): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/whatsapp/knowledge?accountId=${encodeURIComponent(accountId)}`);
    const data = await safeJson(res, 'Failed to fetch knowledge base');
    return data.sources || [];
  },
  async saveWhatsAppKnowledge(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/knowledge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to save knowledge source');
    return data.source;
  },
  async deleteWhatsAppKnowledge(id: number): Promise<void> {
    const res = await fetch(`${getApiBase()}/whatsapp/knowledge/${id}`, { method: 'DELETE' });
    await safeJson(res, 'Failed to delete knowledge source');
  },

  async getWhatsAppTemplates(accountId = 'all'): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/whatsapp/templates?accountId=${encodeURIComponent(accountId)}`);
    const data = await safeJson(res, 'Failed to fetch templates');
    return data.templates || [];
  },
  async saveWhatsAppTemplate(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to save template');
    return data.template;
  },
  async syncWhatsAppTemplates(accountId: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/templates/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId })
    });
    return await safeJson(res, 'Failed to sync Meta templates');
  },
  async submitWhatsAppTemplate(id: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/templates/${id}/submit`, { method: 'POST' });
    const data = await safeJson(res, 'Failed to submit template to Meta');
    return data.template;
  },
  async deleteWhatsAppTemplate(id: number): Promise<void> {
    const res = await fetch(`${getApiBase()}/whatsapp/templates/${id}`, { method: 'DELETE' });
    await safeJson(res, 'Failed to delete template');
  },

  async importWhatsAppContactsFile(file: File, accountId = '', listId = ''): Promise<any> {
    const form = new FormData();
    form.append('file', file);
    if (accountId) form.append('accountId', accountId);
    if (listId) form.append('listId', listId);
    const res = await fetch(`${getApiBase()}/whatsapp/contacts/import`, { method: 'POST', body: form });
    return await safeJson(res, 'Failed to import contacts');
  },
  async importWhatsAppContactsFiles(files: File[], accountId = '', listId = '', onProgress?: (percent: number) => void): Promise<any> {
    const form = new FormData();
    for (const file of files) form.append('files', file);
    if (accountId) form.append('accountId', accountId);
    if (listId) form.append('listId', listId);
    const { status, data } = await uploadFormDataWithXhr<any>(`${getApiBase()}/whatsapp/contacts/import`, form, onProgress);
    if (status >= 400 && status !== 207) throw new Error(data?.error || 'Failed to import contacts');
    onProgress?.(100);
    return data;
  },
  async getWhatsAppLists(accountId = 'all'): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/whatsapp/lists?accountId=${encodeURIComponent(accountId)}`);
    const data = await safeJson(res, 'Failed to load lists');
    return data.lists || [];
  },
  async saveWhatsAppList(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/lists`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to create list');
    return data.list;
  },
  async getWhatsAppSegments(accountId = 'all'): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/whatsapp/segments?accountId=${encodeURIComponent(accountId)}`);
    const data = await safeJson(res, 'Failed to load segments');
    return data.segments || [];
  },
  async saveWhatsAppSegment(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/segments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to save segment');
    return data.segment;
  },
  async previewWhatsAppAudience(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/audience/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Failed to preview audience');
  },

  async getWhatsAppCampaigns(accountId = 'all'): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/whatsapp/campaigns?accountId=${encodeURIComponent(accountId)}`);
    const data = await safeJson(res, 'Failed to fetch campaigns');
    return data.campaigns || [];
  },
  async saveWhatsAppCampaign(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/campaigns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to create campaign');
    return data.campaign;
  },
  async sendWhatsAppCampaign(id: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/campaigns/${id}/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const data = await safeJson(res, 'Failed to launch campaign');
    return data.campaign;
  },
  async retryWhatsAppCampaignFailed(id: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/campaigns/${id}/retry-failed`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const data = await safeJson(res, 'Failed to retry campaign');
    return data.campaign;
  },
  async deleteWhatsAppCampaign(id: number): Promise<void> {
    const res = await fetch(`${getApiBase()}/whatsapp/campaigns/${id}`, { method: 'DELETE' });
    await safeJson(res, 'Failed to delete campaign');
  },

  async getWhatsAppScheduled(accountId = 'all'): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/whatsapp/scheduled?accountId=${encodeURIComponent(accountId)}`);
    const data = await safeJson(res, 'Failed to load scheduled messages');
    return data.scheduled || [];
  },
  async saveWhatsAppScheduled(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/scheduled`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to save scheduled message');
    return data.scheduled;
  },
  async cancelWhatsAppScheduled(id: number): Promise<void> {
    const res = await fetch(`${getApiBase()}/whatsapp/scheduled/${id}/cancel`, { method: 'POST' });
    await safeJson(res, 'Failed to cancel scheduled message');
  },
  async retryWhatsAppScheduled(id: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/scheduled/${id}/retry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const data = await safeJson(res, 'Failed to retry scheduled message');
    return data.scheduled;
  },

  async getWhatsAppFollowups(accountId = 'all'): Promise<{ sequences: any[]; enrollments: any[] }> {
    const res = await fetch(`${getApiBase()}/whatsapp/followups?accountId=${encodeURIComponent(accountId)}`);
    const data = await safeJson(res, 'Failed to load follow-ups');
    return { sequences: data.sequences || [], enrollments: data.enrollments || [] };
  },
  async saveWhatsAppFollowup(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/followups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to save follow-up sequence');
    return data.sequence;
  },
  async deleteWhatsAppFollowup(id: number): Promise<void> {
    const res = await fetch(`${getApiBase()}/whatsapp/followups/${id}`, { method: 'DELETE' });
    await safeJson(res, 'Failed to delete follow-up sequence');
  },

  async getWhatsAppWorkflows(accountId = 'all'): Promise<{ workflows: any[]; runs: any[]; logs: any[] }> {
    const res = await fetch(`${getApiBase()}/whatsapp/workflows?accountId=${encodeURIComponent(accountId)}`);
    const data = await safeJson(res, 'Failed to fetch workflows');
    return { workflows: data.workflows || [], runs: data.runs || [], logs: data.logs || [] };
  },
  async saveWhatsAppWorkflow(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/workflows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to save workflow');
    return data.workflow;
  },
  async toggleWhatsAppWorkflow(id: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/workflows/${id}/toggle`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    return await safeJson(res, 'Failed to toggle workflow');
  },
  async runWhatsAppWorkflow(id: number, payload: Record<string, any> = {}): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/workflows/${id}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Failed to run workflow');
  },
  async retryWhatsAppWorkflowRun(runId: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/workflows/runs/${runId}/retry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    return await safeJson(res, 'Failed to retry workflow run');
  },
  async deleteWhatsAppWorkflow(id: number): Promise<void> {
    const res = await fetch(`${getApiBase()}/whatsapp/workflows/${id}`, { method: 'DELETE' });
    await safeJson(res, 'Failed to delete workflow');
  },

  async getWhatsAppFlows(accountId = 'all'): Promise<{ flows: any[]; submissions: any[] }> {
    const res = await fetch(`${getApiBase()}/whatsapp/flows?accountId=${encodeURIComponent(accountId)}`);
    const data = await safeJson(res, 'Failed to load WhatsApp Flows');
    return { flows: data.flows || [], submissions: data.submissions || [] };
  },
  async saveWhatsAppFlow(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/flows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to save WhatsApp Flow');
    return data.flow;
  },
  async syncWhatsAppFlows(accountId: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/flows/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId })
    });
    return await safeJson(res, 'Failed to sync Meta Flows');
  },
  async publishWhatsAppFlow(id: number): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/flows/${id}/publish`, { method: 'POST' });
    const data = await safeJson(res, 'Failed to publish Meta Flow');
    return data.flow;
  },

  async triggerWhatsAppEvent(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/events/trigger`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Failed to trigger WhatsApp event');
  },
  async getWhatsAppEcommerceEvents(accountId = 'all'): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/whatsapp/ecommerce/events?accountId=${encodeURIComponent(accountId)}`);
    const data = await safeJson(res, 'Failed to fetch e-commerce events');
    return data.events || [];
  },
  async getWhatsAppAnalytics(accountId = 'all', days = 30): Promise<any> {
    const res = await fetch(`${getApiBase()}/whatsapp/analytics?accountId=${encodeURIComponent(accountId)}&days=${days}`);
    const data = await safeJson(res, 'Failed to fetch WhatsApp analytics');
    return data.analytics;
  },

  // SaaS Authentication, Registration, Recovery, Sessions & Multi-Tenant Workspaces
  async getAuthSession(): Promise<{
    authenticated: boolean;
    authRequired: boolean;
    needsSetup: boolean;
    emailDeliveryConfigured?: boolean;
    user: any;
    workspaces?: any[];
  }> {
    const res = await fetch(`${getApiBase()}/auth/session`);
    return await safeJson(res, 'Failed to verify session');
  },
  async setupAdmin(payload: { username: string; password: string; displayName?: string; email?: string }): Promise<{ success: boolean; token?: string; user?: any; error?: string }> {
    const res = await fetch(`${getApiBase()}/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to initialize admin');
    if (data?.success && typeof localStorage !== 'undefined') localStorage.removeItem('sm_auth_token');
    return data;
  },
  async register(payload: {
    fullName: string;
    email: string;
    password: string;
    confirmPassword: string;
    workspaceName?: string;
  }): Promise<{
    success: boolean;
    requiresVerification?: boolean;
    emailSent?: boolean;
    smtpConfigured?: boolean;
    devLocalMode?: boolean;
    devVerificationUrl?: string;
    devTerminalNotice?: boolean;
    deliveryError?: string | null;
    message?: string;
    user?: any;
    workspace?: any;
    error?: string;
  }> {
    const res = await fetch(`${getApiBase()}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Registration failed');
  },
  async verifyEmail(token: string): Promise<{ success: boolean; message?: string; error?: string }> {
    const res = await fetch(`${getApiBase()}/auth/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token })
    });
    return await safeJson(res, 'Email verification failed');
  },
  async resendVerification(email: string): Promise<{
    success: boolean;
    emailSent?: boolean;
    smtpConfigured?: boolean;
    devLocalMode?: boolean;
    devVerificationUrl?: string;
    devTerminalNotice?: boolean;
    code?: string;
    message?: string;
    error?: string;
  }> {
    const res = await fetch(`${getApiBase()}/auth/resend-verification`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email })
    });
    return await safeJson(res, 'Could not resend verification email');
  },
  async login(payload: {
    email?: string;
    username?: string;
    password: string;
    rememberMe?: boolean;
  }): Promise<{ success: boolean; token?: string; user?: any; code?: string; error?: string }> {
    const res = await fetch(`${getApiBase()}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Sign in failed');
    if (data?.success && typeof localStorage !== 'undefined') localStorage.removeItem('sm_auth_token');
    return data;
  },
  async logout(): Promise<void> {
    if (typeof localStorage !== 'undefined') localStorage.removeItem('sm_auth_token');
    await fetch(`${getApiBase()}/auth/logout`, { method: 'POST' }).catch(() => {});
  },
  async logoutAllSessions(): Promise<{ success: boolean; message?: string; error?: string }> {
    const res = await fetch(`${getApiBase()}/auth/logout-all`, { method: 'POST' });
    if (typeof localStorage !== 'undefined') localStorage.removeItem('sm_auth_token');
    return await safeJson(res, 'Failed to sign out all sessions');
  },
  async forgotPassword(email: string): Promise<{
    success: boolean;
    emailSent?: boolean;
    smtpConfigured?: boolean;
    devLocalMode?: boolean;
    devResetUrl?: string;
    devTerminalNotice?: boolean;
    code?: string;
    message?: string;
    error?: string;
  }> {
    const res = await fetch(`${getApiBase()}/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email })
    });
    return await safeJson(res, 'Password reset request failed');
  },
  async resetPassword(payload: {
    token: string;
    password: string;
    confirmPassword: string;
  }): Promise<{ success: boolean; message?: string; error?: string }> {
    const res = await fetch(`${getApiBase()}/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Password reset failed');
  },
  async getMe(): Promise<{ success: boolean; user?: any; workspaces?: any[]; emailDelivery?: any; error?: string }> {
    const res = await fetch(`${getApiBase()}/auth/me`);
    return await safeJson(res, 'Failed to load account profile');
  },
  async updateProfile(payload: { displayName?: string; timezone?: string }): Promise<{ success: boolean; user?: any; error?: string }> {
    const res = await fetch(`${getApiBase()}/auth/profile`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Failed to update profile');
  },
  async changePassword(payload: {
    currentPassword: string;
    newPassword: string;
    confirmPassword: string;
  }): Promise<{ success: boolean; message?: string; error?: string }> {
    const res = await fetch(`${getApiBase()}/auth/change-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Failed to update password');
  },
  async changeUsername(payload: {
    currentPassword: string;
    newUsername: string;
  }): Promise<{ success: boolean; message?: string; error?: string; user?: any }> {
    const res = await fetch(`${getApiBase()}/auth/change-username`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Failed to update username');
  },
  async getSessions(): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/auth/sessions`);
    const data = await safeJson(res, 'Failed to fetch active sessions');
    return data.sessions || [];
  },
  async revokeSession(sessionId: string): Promise<{ success: boolean; error?: string }> {
    const res = await fetch(`${getApiBase()}/auth/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
    return await safeJson(res, 'Failed to revoke session');
  },
  async getWorkspaces(): Promise<{ activeWorkspaceId?: string; workspaces: any[] }> {
    const res = await fetch(`${getApiBase()}/auth/workspaces`);
    const data = await safeJson(res, 'Failed to load workspaces');
    return { activeWorkspaceId: data.activeWorkspaceId, workspaces: data.workspaces || [] };
  },
  async createWorkspace(payload: { name: string; slug?: string }): Promise<{ success: boolean; workspace?: any; error?: string }> {
    const res = await fetch(`${getApiBase()}/auth/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Failed to create workspace');
  },
  async switchWorkspace(workspaceId: string): Promise<{ success: boolean; user?: any; error?: string }> {
    const res = await fetch(`${getApiBase()}/auth/workspaces/${encodeURIComponent(workspaceId)}/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    return await safeJson(res, 'Failed to switch workspace');
  },
  async getWorkspaceMembers(workspaceId: string): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/auth/workspaces/${encodeURIComponent(workspaceId)}/members`);
    const data = await safeJson(res, 'Failed to load workspace members');
    return data.members || [];
  },
  async addWorkspaceMember(workspaceId: string, payload: { email?: string; username?: string; role: string }): Promise<{ success: boolean; member?: any; error?: string }> {
    const res = await fetch(`${getApiBase()}/auth/workspaces/${encodeURIComponent(workspaceId)}/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Failed to add workspace member');
  },
  async updateWorkspaceMember(workspaceId: string, memberId: string, payload: { role?: string; status?: string }): Promise<{ success: boolean; member?: any; error?: string }> {
    const res = await fetch(`${getApiBase()}/auth/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(memberId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Failed to update member');
  },
  async removeWorkspaceMember(workspaceId: string, memberId: string): Promise<{ success: boolean; error?: string }> {
    const res = await fetch(`${getApiBase()}/auth/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(memberId)}`, {
      method: 'DELETE'
    });
    return await safeJson(res, 'Failed to remove member');
  },
  async getAuthAuditLogs(limit = 50): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/auth/audit-logs?limit=${limit}`);
    const data = await safeJson(res, 'Failed to load security audit logs');
    return data.logs || [];
  },

  // Phase 2.3 Autonomous Mission Execution Engine
  async getMissions(status?: string): Promise<any[]> {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    const res = await fetch(`${getApiBase()}/missions${qs}`);
    const data = await safeJson(res, 'Failed to load missions');
    return data.missions || [];
  },
  async createMission(payload: {
    objective: string;
    title?: string;
    executionMode?: 'AUTONOMOUS' | 'APPROVAL_REQUIRED' | 'DRY_RUN' | 'MANUAL';
    priority?: number;
  }): Promise<any> {
    const res = await fetch(`${getApiBase()}/missions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Failed to create mission');
  },
  async getMissionDetails(missionId: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/missions/${encodeURIComponent(missionId)}`);
    return await safeJson(res, 'Failed to load mission details');
  },
  async approveMissionPlan(missionId: string, payload?: { taskIds?: string[] }): Promise<any> {
    const res = await fetch(`${getApiBase()}/missions/${encodeURIComponent(missionId)}/approve-plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {})
    });
    return await safeJson(res, 'Failed to approve mission plan');
  },
  async pauseMission(missionId: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/missions/${encodeURIComponent(missionId)}/pause`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    return await safeJson(res, 'Failed to pause mission');
  },
  async resumeMission(missionId: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/missions/${encodeURIComponent(missionId)}/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    return await safeJson(res, 'Failed to resume mission');
  },
  async cancelMission(missionId: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/missions/${encodeURIComponent(missionId)}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    return await safeJson(res, 'Failed to cancel mission');
  },
  async replanMission(missionId: string, instructions?: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/missions/${encodeURIComponent(missionId)}/replan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instructions: instructions || '' })
    });
    return await safeJson(res, 'Failed to replan mission');
  },
  async submitMissionInput(missionId: string, answers: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/missions/${encodeURIComponent(missionId)}/input`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ answers })
    });
    return await safeJson(res, 'Failed to submit mission answers');
  },
  async getMissionMemories(): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/missions/memories`);
    const data = await safeJson(res, 'Failed to load mission memories');
    return data.memories || [];
  },

  // Comment Engagement Agent
  async getCommentEngagementComments(filters: {
    platform?: string;
    channelId?: string;
    intent?: string;
    sentiment?: string;
    status?: string;
    search?: string;
    limit?: number;
  } = {}): Promise<any[]> {
    const params = new URLSearchParams();
    if (filters.platform && filters.platform !== 'all') params.set('platform', filters.platform);
    if (filters.channelId) params.set('channelId', filters.channelId);
    if (filters.intent && filters.intent !== 'all') params.set('intent', filters.intent);
    if (filters.sentiment && filters.sentiment !== 'all') params.set('sentiment', filters.sentiment);
    if (filters.status && filters.status !== 'all') params.set('status', filters.status);
    if (filters.search) params.set('search', filters.search);
    if (filters.limit) params.set('limit', String(filters.limit));
    const q = params.toString();
    const res = await fetch(`${getApiBase()}/comment-engagement/comments${q ? `?${q}` : ''}`);
    const data = await safeJson(res, 'Failed to load comments');
    return data.comments || [];
  },
  async getCommentEngagementDetail(commentId: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/comment-engagement/comments/${encodeURIComponent(commentId)}`);
    return await safeJson(res, 'Failed to load comment details');
  },
  async ingestCommentEngagementComment(channelId: string, comment: {
    authorName?: string;
    authorUsername?: string;
    postTitle?: string;
    postCaption?: string;
    commentText: string;
  }): Promise<any> {
    const res = await fetch(`${getApiBase()}/comment-engagement/comments/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channelId, comment, autoExecute: false })
    });
    const data = await safeJson(res, 'Failed to analyze comment');
    if (!data.success) throw new Error(data.error || 'Failed to analyze comment');
    return data;
  },
  async retryCommentAnalysis(commentId: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/comment-engagement/comments/${encodeURIComponent(commentId)}/retry-analysis`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    const data = await safeJson(res, 'Failed to retry comment analysis');
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to retry comment analysis');
    return data;
  },
  async approveCommentDraft(draftId: string, editedText?: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/comment-engagement/drafts/${encodeURIComponent(draftId)}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(editedText ? { editedText } : {})
    });
    return await safeJson(res, 'Failed to approve & publish comment reply');
  },
  async editCommentDraft(draftId: string, text: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/comment-engagement/drafts/${encodeURIComponent(draftId)}/edit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text })
    });
    return await safeJson(res, 'Failed to save draft edit');
  },
  async rejectCommentDraft(draftId: string, reason?: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/comment-engagement/drafts/${encodeURIComponent(draftId)}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: reason || 'Rejected by reviewer' })
    });
    return await safeJson(res, 'Failed to reject draft');
  },
  async escalateCommentDraft(draftId: string, reason?: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/comment-engagement/drafts/${encodeURIComponent(draftId)}/escalate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: reason || 'Escalated for human handling' })
    });
    return await safeJson(res, 'Failed to escalate comment');
  },
  async getCommentAgentSettings(): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/comment-engagement/settings`);
    const data = await safeJson(res, 'Failed to load comment agent settings');
    return data.channels || [];
  },
  async updateCommentAgentSettings(channelId: string, payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/comment-engagement/settings/${encodeURIComponent(channelId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await safeJson(res, 'Failed to update comment agent settings');
  },
  async getCommentEngagementAnalytics(): Promise<any> {
    const res = await fetch(`${getApiBase()}/comment-engagement/analytics`);
    const data = await safeJson(res, 'Failed to load comment engagement analytics');
    return data.analytics || null;
  },
  async syncCommentChannel(channelId: string): Promise<any> {
    const res = await fetch(`${getApiBase()}/comment-engagement/sync/${encodeURIComponent(channelId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    return await safeJson(res, 'Failed to sync channel comments');
  },
  async getCommentAutomationCapabilities(): Promise<{ channels: any[]; posts: any[] }> {
    const res = await fetch(`${getApiBase()}/comment-engagement/capabilities`);
    const data = await safeJson(res, 'Failed to load comment automation capabilities');
    return { channels: data.channels || [], posts: data.posts || [] };
  },
  async getCommentAutomationRules(): Promise<any[]> {
    const res = await fetch(`${getApiBase()}/comment-engagement/rules`);
    const data = await safeJson(res, 'Failed to load comment automation rules');
    return data.rules || [];
  },
  async createCommentAutomationRule(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/comment-engagement/rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to create comment automation rule');
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to create rule');
    return data.rule;
  },
  async updateCommentAutomationRule(ruleId: string, payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/comment-engagement/rules/${encodeURIComponent(ruleId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to update comment automation rule');
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to update rule');
    return data.rule;
  },
  async deleteCommentAutomationRule(ruleId: string): Promise<void> {
    const res = await fetch(`${getApiBase()}/comment-engagement/rules/${encodeURIComponent(ruleId)}`, {
      method: 'DELETE'
    });
    const data = await safeJson(res, 'Failed to delete comment automation rule');
    if (!res.ok || !data.success) throw new Error(data.error || 'Failed to delete rule');
  },
  async testCommentAutomationRule(payload: Record<string, any>): Promise<any> {
    const res = await fetch(`${getApiBase()}/comment-engagement/rules/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await safeJson(res, 'Failed to test comment automation rule');
    if (!res.ok || !data.success) throw new Error(data.error || 'Rule test failed');
    return data;
  }
};
