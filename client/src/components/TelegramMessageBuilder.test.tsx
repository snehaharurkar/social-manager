import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TelegramMessageBuilder } from './TelegramMessageBuilder';

describe('TelegramMessageBuilder', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    localStorage.clear();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('saves draft configurations without sending, reloads saved buttons, reflects keyboard preview, and sends saved message', async () => {
    let savedDrafts: any[] = [];

    fetchMock.mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method || 'GET';

      if (url.includes('/telegram/drafts') && method === 'GET') {
        return new Response(JSON.stringify({ success: true, drafts: savedDrafts }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }

      if (url.includes('/telegram/drafts') && (method === 'POST' || method === 'PUT')) {
        const body = JSON.parse(String(init?.body || '{}'));
        const created = {
          id: 101,
          ...body,
          updatedAt: '2026-12-08T10:00:00.000Z'
        };
        savedDrafts = [created];
        return new Response(JSON.stringify({ success: true, draft: created }), {
          status: 201,
          headers: { 'content-type': 'application/json' }
        });
      }

      if (url.includes('/telegram/send-interactive') && method === 'POST') {
        return new Response(
          JSON.stringify({
            success: true,
            sentCount: 1,
            total: 1,
            failedCount: 0,
            results: [{ chatId: '10001', label: '10001', status: 'sent', messageId: 77 }]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    });

    const { unmount } = render(
      <TelegramMessageBuilder
        defaultChatId="-100123"
        bots={[{ id: 'tg_bot_1', platform: 'telegram', platform_id: '1', display_name: 'Course Bot', username: '@course_bot', status: 'active', isTokenValid: true, created_at: '' }]}
        conversations={[{ id: 1, chat_id: '10001', bot_channel_id: 'tg_bot_1', first_name: 'Sneha' }]}
        destinations={[{ id: 9, label: 'Announcements', chat_id: '-100123', dest_type: 'channel', bot_channel_id: 'tg_bot_1', can_post: 1, status: 'active', is_active: 1, created_at: '' }]}
      />
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/telegram/drafts')));

    fireEvent.change(screen.getByPlaceholderText('Optional title rendered bold at the top...'), {
      target: { value: 'Welcome Enquiry' }
    });
    fireEvent.change(screen.getByPlaceholderText(/Write your Telegram message/i), {
      target: { value: 'Choose an option below:' }
    });
    fireEvent.click(screen.getByRole('button', { name: /Load Enquiry Menu/i }));

    // Preview accurately reflects inline 8-button keyboard (not below message bar)
    const previewKeyboard = screen.getByTestId('preview-inline-keyboard');
    expect(previewKeyboard.textContent).toContain('Course Details');
    expect(previewKeyboard.textContent).toContain('Fees');
    expect(previewKeyboard.textContent).toContain('Online Classes');
    expect(previewKeyboard.textContent).toContain('Class Timings');
    expect(previewKeyboard.textContent).toContain('About Company');
    expect(previewKeyboard.textContent).toContain('🌐 Explore All Courses');
    expect(previewKeyboard.textContent).toContain('Talk to Human');
    expect(previewKeyboard.textContent).toContain('Main Menu');

    // Click Save Draft (must persist WITHOUT calling send-interactive or broadcast)
    fireEvent.click(screen.getByRole('button', { name: /Save Draft/i }));

    await waitFor(() => {
      expect(screen.getByText(/Saved configuration/i)).toBeTruthy();
    });

    const sentCalls = fetchMock.mock.calls.filter(([u]) => String(u).includes('/send-interactive') || String(u).includes('/broadcast'));
    expect(sentCalls).toHaveLength(0);

    // Reopen builder (unmount & re-render) -> reloads saved config, private bot target, and buttons
    unmount();
    render(
      <TelegramMessageBuilder
        defaultChatId="-100123"
        bots={[{ id: 'tg_bot_1', platform: 'telegram', platform_id: '1', display_name: 'Course Bot', username: '@course_bot', status: 'active', isTokenValid: true, created_at: '' }]}
        conversations={[{ id: 1, chat_id: '10001', bot_channel_id: 'tg_bot_1', first_name: 'Sneha' }]}
        destinations={[{ id: 9, label: 'Announcements', chat_id: '-100123', dest_type: 'channel', bot_channel_id: 'tg_bot_1', can_post: 1, status: 'active', is_active: 1, created_at: '' }]}
      />
    );

    await waitFor(() => {
      expect((screen.getByPlaceholderText('Optional title rendered bold at the top...') as HTMLInputElement).value).toBe('Welcome Enquiry');
    });
    expect(screen.getByTestId('preview-inline-keyboard').textContent).toContain('Main Menu');

    // Click Send Message Now -> targets Private Bot Chat 10001 (not channel -100123) and sends saved Inline Keyboard payload
    fireEvent.click(screen.getByRole('button', { name: /Send Message Now/i }));

    await waitFor(() => {
      const sendCall = fetchMock.mock.calls.find(([u]) => String(u).includes('/telegram/send-interactive'));
      expect(sendCall).toBeTruthy();
      const sentBody = JSON.parse(String(sendCall?.[1]?.body || '{}'));
      expect(sentBody.chatId).toBe('10001');
      expect(sentBody.destinationIds).toBeUndefined();
      expect(sentBody.title).toBe('Welcome Enquiry');
      expect(sentBody.replyMarkup.type).toBe('inline');
      expect(sentBody.replyMarkup.rows.flat().map((b: any) => b.text)).toEqual([
        'Course Details',
        'Fees',
        'Online Classes',
        'Class Timings',
        'About Company',
        '🌐 Explore All Courses',
        'Talk to Human',
        'Main Menu'
      ]);
    });
  });
});
