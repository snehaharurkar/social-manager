import { getApiBase, safeJson } from './api';

export type AssistantActionStatus = 'completed' | 'failed' | 'pending' | 'approved' | 'declined';

export interface AssistantAction {
  id: string;
  toolName: string;
  kind: 'read' | 'draft' | 'confirm';
  status: AssistantActionStatus;
  title: string;
  details: string | null;
  summary: string | null;
}

export interface AssistantMessage {
  id: number | string;
  role: 'user' | 'assistant';
  text: string;
  actions: AssistantAction[];
  createdAt?: string;
}

export interface AssistantConversationSummary {
  id: string;
  title: string;
  model: string;
  state: 'idle' | 'running' | 'awaiting_confirmation';
  updated_at: string;
}

export interface AssistantSettings {
  model: string;
  effort: 'low' | 'medium' | 'high';
  hasApiKey: boolean;
  modelOptions: string[];
  effortOptions: string[];
}

export type AssistantEvent =
  | { type: 'conversation'; id: string; title: string }
  | { type: 'text'; text: string }
  | { type: 'tool_start'; id: string; name: string }
  | { type: 'tool_result'; id: string; name: string; ok: boolean; summary: string }
  | { type: 'confirm'; action: AssistantAction }
  | { type: 'action_status'; id: string; status: AssistantActionStatus }
  | { type: 'awaiting_confirmation' }
  | { type: 'notice'; text: string }
  | { type: 'error'; code?: string; message: string }
  | { type: 'done'; conversationId: string };

async function json<T>(res: Response, fallback: string): Promise<T> {
  const data = await safeJson(res, fallback);
  if (!res.ok || !data.success) throw new Error(data.error || fallback);
  return data as T;
}

/** POSTs and reads the Server-Sent Events stream, calling onEvent for each event. */
async function postStream(url: string, body: unknown, onEvent: (e: AssistantEvent) => void): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(body)
  });
  const type = res.headers.get('content-type') || '';
  if (!res.ok || !type.includes('text/event-stream') || !res.body) {
    const data = await safeJson(res, 'Claude could not answer right now.').catch(() => ({}));
    throw new Error((data as any)?.error || `Request failed (HTTP ${res.status})`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const chunk = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      for (const line of chunk.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        try {
          onEvent(JSON.parse(line.slice(6)) as AssistantEvent);
        } catch {
          // ignore a malformed event
        }
      }
    }
  }
}

export const assistantApi = {
  async getSettings(): Promise<AssistantSettings> {
    const data = await json<{ settings: AssistantSettings }>(await fetch(`${getApiBase()}/assistant/settings`), 'Could not load Ask Claude settings');
    return data.settings;
  },
  async saveSettings(patch: Partial<Pick<AssistantSettings, 'model' | 'effort'>>): Promise<AssistantSettings> {
    const res = await fetch(`${getApiBase()}/assistant/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    });
    return (await json<{ settings: AssistantSettings }>(res, 'Could not save Ask Claude settings')).settings;
  },
  async listConversations(): Promise<AssistantConversationSummary[]> {
    const data = await json<{ conversations: AssistantConversationSummary[] }>(
      await fetch(`${getApiBase()}/assistant/conversations`),
      'Could not load chats'
    );
    return data.conversations;
  },
  async getConversation(id: string): Promise<{ conversation: AssistantConversationSummary; messages: AssistantMessage[] }> {
    return await json(await fetch(`${getApiBase()}/assistant/conversations/${encodeURIComponent(id)}`), 'Could not load this chat');
  },
  async sendMessage(conversationId: string | null, message: string, onEvent: (e: AssistantEvent) => void): Promise<void> {
    await postStream(`${getApiBase()}/assistant/chat`, { conversationId, message }, onEvent);
  },
  async decide(conversationId: string, actionId: string, decision: 'approve' | 'decline', onEvent: (e: AssistantEvent) => void): Promise<void> {
    await postStream(
      `${getApiBase()}/assistant/conversations/${encodeURIComponent(conversationId)}/actions/${encodeURIComponent(actionId)}`,
      { decision },
      onEvent
    );
  },
  async stop(conversationId: string): Promise<void> {
    await fetch(`${getApiBase()}/assistant/conversations/${encodeURIComponent(conversationId)}/stop`, { method: 'POST' });
  }
};
