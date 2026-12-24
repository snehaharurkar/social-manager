import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api';
import type { Channel } from '../types';
import { ChannelsView } from './ChannelsView';
import { MultiPlatformComposerModal } from './MultiPlatformComposerModal';
import { SettingsView } from './SettingsView';

vi.mock('../api', () => ({
  getApiBase: () => '/api',
  resolveMediaUrl: (url: string) => url,
  // Any call not set up below answers with an empty result.
  api: new Proxy({} as Record<string, unknown>, {
    get(target, key: string) {
      target[key] ??= key.endsWith('Href') ? () => `/api/${key}` : vi.fn().mockResolvedValue([]);
      return target[key];
    }
  })
}));

const page = {
  id: 'fb_1', platform: 'facebook', platform_id: 'conn_1', display_name: 'Test Page', username: '@Test Page',
  status: 'active', created_at: '2026-12-20T10:00:00.000Z', meta: { provider: 'uplika' }
} as unknown as Channel;

describe('Facebook in Connected Accounts', () => {
  beforeEach(() => vi.clearAllMocks());

  it('connects a Page without asking for a key and shows a failure in the dialog', async () => {
    const onRefresh = vi.fn();
    vi.mocked(api.connectFacebook)
      .mockRejectedValueOnce(new Error('No Facebook Page is connected in your Uplika workspace.'))
      .mockResolvedValueOnce({ success: true, count: 1, displayName: 'Test Page' });
    render(<ChannelsView channels={[]} onRefresh={onRefresh} onNavigate={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Add Facebook' }));
    const dialog = screen.getByRole('dialog', { name: 'Connect Facebook Page' });
    const submit = dialog.querySelector('button[type="submit"]') as HTMLButtonElement;
    fireEvent.click(submit);
    expect((await screen.findByRole('alert')).textContent).toContain('No Facebook Page is connected');

    fireEvent.click(submit);
    expect(await screen.findByText('Connected Facebook Page "Test Page".')).toBeTruthy();
    expect(api.connectFacebook).toHaveBeenLastCalledWith({ apiKey: undefined, customLabel: undefined });
    expect(onRefresh).toHaveBeenCalled();
  });

  it('lists connected Pages in their own section', () => {
    render(<ChannelsView channels={[page]} onRefresh={vi.fn()} onNavigate={vi.fn()} />);
    expect(screen.getByText('Facebook Pages (1)')).toBeTruthy();
    expect(screen.getByText('Test Page')).toBeTruthy();
  });
});

describe('Facebook in Settings', () => {
  it('connects with the saved key, updates the rest of the app and shows the Page', async () => {
    const onAccountsChanged = vi.fn();
    vi.mocked(api.getSettings).mockResolvedValue({ UPLIKA_API_KEY: '••••••••••••••••' } as never);
    vi.mocked(api.getChannels).mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValue([page]);
    vi.mocked(api.connectFacebook).mockResolvedValue({ success: true, count: 1, displayName: 'Test Page' });
    render(<SettingsView onAccountsChanged={onAccountsChanged} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Connect Facebook' }));
    expect(await screen.findByText(/Connected Facebook Page "Test Page"/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reconnect Facebook' })).toBeTruthy();
    expect(vi.mocked(api.connectFacebook).mock.lastCall?.[0]).toMatchObject({ saveKey: true });
    expect(onAccountsChanged).toHaveBeenCalled();
  });
});

describe('Facebook in the post composer', () => {
  it('offers the Page as a target and accepts a text-only post', async () => {
    vi.mocked(api.multiPublishPosts).mockResolvedValue({ success: true, results: [], posts: [] } as never);
    render(<MultiPlatformComposerModal open onClose={vi.fn()} channels={[page]} onRefresh={vi.fn()} />);

    expect(screen.getByText(/Facebook Pages \(\d\/1\)/)).toBeTruthy();
    if (screen.queryByText('Facebook Pages (0/1)')) fireEvent.click(screen.getByRole('button', { name: /Test Page/ }));
    fireEvent.change(screen.getByPlaceholderText(/Write your message/), { target: { value: 'Hello Facebook' } });
    expect(screen.queryByText(/Facebook needs text/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Publish All Now' }));
    await waitFor(() => expect(api.multiPublishPosts).toHaveBeenCalled());
    expect(vi.mocked(api.multiPublishPosts).mock.calls[0][0]).toMatchObject({ channel_ids: ['fb_1'] });
  });
});
