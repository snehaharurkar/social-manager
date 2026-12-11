import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TelegramView } from './TelegramView';
import { MissionsView } from './MissionsView';

describe('TelegramView 6-section dashboard & MissionsView readable errors', () => {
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

  it('organizes Telegram Bot & Hub into 6 sections with real Knowledge Base docs, pending handoffs, and separated broadcasts', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url.includes('/telegram/status')) {
        return new Response(
          JSON.stringify({
            success: true,
            botConnected: true,
            botUsername: '@ratalyabot_bot',
            channelId: '-100111',
            stats: { subscribersCount: 2, aiReplies: 9, escalatedMessages: 1, scheduledPending: 1 },
            logs: [{ id: 1, event_type: 'ai_reply', details: 'Replied to Priya on Generative AI', status: 'success' }],
            publishingHistory: []
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/telegram/bots')) {
        return new Response(
          JSON.stringify({
            success: true,
            bots: [
              {
                id: 'bot-1',
                display_name: 'VirajeTech Bot',
                custom_label: 'VirajeTech Assistant',
                username: 'ratalyabot_bot',
                status: 'active',
                subscribersCount: 2,
                destinationsCount: 1,
                aiConfig: { autoReplyEnabled: true, autoWelcomeMenu: true, provider: 'gemini' }
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/telegram/destinations')) {
        return new Response(
          JSON.stringify({
            success: true,
            destinations: [
              {
                id: 11,
                bot_channel_id: 'bot-1',
                bot_name: 'VirajeTech Assistant',
                label: 'VirajeTech Announcements Channel',
                chat_id: '@virajetech_updates',
                dest_type: 'channel',
                status: 'active'
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/telegram/conversations')) {
        return new Response(
          JSON.stringify({
            success: true,
            conversations: [
              {
                chat_id: '88001',
                telegram_user_id: '88001',
                bot_channel_id: 'bot-1',
                bot_name: 'VirajeTech Assistant',
                first_name: 'Priya',
                username: 'priya_k',
                status: 'escalated',
                bot_paused: 1,
                last_message: 'Please connect me to admissions'
              },
              {
                chat_id: '88002',
                telegram_user_id: '88002',
                bot_channel_id: 'bot-1',
                bot_name: 'VirajeTech Assistant',
                first_name: 'Arjun',
                username: 'arjun_dev',
                status: 'active',
                bot_paused: 0,
                last_message: 'Tell me about Generative AI'
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/telegram/messages')) {
        return new Response(JSON.stringify({ success: true, messages: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }

      if (url.includes('/telegram/scheduled')) {
        return new Response(
          JSON.stringify({
            success: true,
            scheduled: [
              {
                id: 55,
                title: 'Weekend AI Cohort Notice',
                message_type: 'text',
                destination_label: 'VirajeTech Announcements Channel',
                chat_id: '@virajetech_updates',
                repeat_interval: 'none',
                scheduled_at: '2026-12-12T09:00:00.000Z',
                status: 'pending'
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('/telegram/broadcasts')) {
        return new Response(JSON.stringify({ success: true, broadcasts: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }

      if (url.includes('/telegram/commands')) {
        return new Response(JSON.stringify({ success: true, commands: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }

      if (url.includes('/telegram/settings')) {
        return new Response(JSON.stringify({ success: true, settings: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }

      if (url.includes('/telegram/drafts')) {
        return new Response(JSON.stringify({ success: true, drafts: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }

      if (url.includes('/knowledge/sources')) {
        return new Response(
          JSON.stringify({
            success: true,
            sources: [
              {
                id: 'src-1',
                batch_id: null,
                source_name: 'Generative_AI_Syllabus.pdf',
                source_type: 'pdf',
                source_uri: 'https://virajetechcontent.netlify.app/genai.pdf',
                metadata: {},
                account_scope_id: null,
                account_integration: null,
                external_account_id: null,
                channel_id: null,
                channel_name: null,
                channel_platform: null,
                integration_scope: null,
                ingestion_status: 'processed',
                display_status: 'ready',
                generation_status: 'completed',
                is_active: true,
                active_generation: 1,
                latest_generation: 1,
                latest_generation_status: 'completed',
                latest_expected_chunk_count: 10,
                latest_generation_metadata: null,
                expected_chunk_count: 10,
                actual_chunk_count: 10,
                generation_metadata: null,
                ingestion_error_code: null,
                source_checksum: null,
                created_at: '2026-12-01T00:00:00.000Z',
                updated_at: '2026-12-01T00:00:00.000Z'
              },
              {
                id: 'src-2',
                batch_id: null,
                source_name: 'VirajeTech_Company_Profile.pdf',
                source_type: 'pdf',
                source_uri: null,
                metadata: { category: 'company' },
                account_scope_id: null,
                account_integration: null,
                external_account_id: null,
                channel_id: null,
                channel_name: null,
                channel_platform: null,
                integration_scope: null,
                ingestion_status: 'processed',
                display_status: 'ready',
                generation_status: 'completed',
                is_active: true,
                active_generation: 1,
                latest_generation: 1,
                latest_generation_status: 'completed',
                latest_expected_chunk_count: 4,
                latest_generation_metadata: null,
                expected_chunk_count: 4,
                actual_chunk_count: 4,
                generation_metadata: null,
                ingestion_error_code: null,
                source_checksum: null,
                created_at: '2026-12-01T00:00:00.000Z',
                updated_at: '2026-12-01T00:00:00.000Z'
              }
            ],
            summary: { total: 2, processed: 2, processing: 0, failed: 0 },
            pagination: { limit: 50, offset: 0, hasMore: false }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    });

    render(<TelegramView />);

    // Verify all 6 clearly named sections exist in navigation
    const nav = screen.getByRole('navigation', { name: 'Telegram sections' });
    expect(nav.textContent).toContain('Overview');
    expect(nav.textContent).toContain('Conversations');
    expect(nav.textContent).toContain('Knowledge Base');
    expect(nav.textContent).toContain('Message Builder');
    expect(nav.textContent).toContain('Broadcasts');
    expect(nav.textContent).toContain('Bot Settings');

    // Overview shows real pending human handoff & connected bot
    await waitFor(() => {
      expect(screen.getByText('Priya')).toBeTruthy();
      expect(screen.getByText('Pending Human Handoffs (1)')).toBeTruthy();
    });

    // Switch to Knowledge Base -> renders actual PostgreSQL PDFs
    fireEvent.click(screen.getByRole('button', { name: /Knowledge Base \(2\)/i }));
    await waitFor(() => {
      expect(screen.getByText('Generative_AI_Syllabus.pdf')).toBeTruthy();
      expect(screen.getByText('VirajeTech_Company_Profile.pdf')).toBeTruthy();
    });

    // Switch to Conversations -> private enquiries separated from channels
    fireEvent.click(screen.getByRole('button', { name: /Conversations/i }));
    expect(screen.getByText('Private User Conversations')).toBeTruthy();
    expect(screen.queryByText('VirajeTech Announcements Channel')).toBeNull();

    // Switch to Broadcasts -> channels & scheduled announcements live here
    fireEvent.click(screen.getByRole('button', { name: /Broadcasts/i }));
    await waitFor(() => {
      expect(screen.getByText('Channel Announcements & Broadcasts')).toBeTruthy();
      expect(screen.getAllByText('VirajeTech Announcements Channel').length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText('Weekend AI Cohort Notice')).toBeTruthy();
    });

    // Switch to Bot Settings -> welcome message, inline menu overview, AI settings
    fireEvent.click(screen.getByRole('button', { name: 'Bot Settings' }));
    expect(screen.getByText('Bot Settings & Connection')).toBeTruthy();
    expect(screen.getByText(/Course Details • Fees • Online Classes • Class Timings/i)).toBeTruthy();
  });

  it('formats raw Zod summary validation errors into readable messages in MissionsView', async () => {
    const rawZodIssueJson = JSON.stringify([
      {
        expected: 'string',
        code: 'invalid_type',
        path: ['summary'],
        message: 'Invalid input: expected string, received undefined'
      }
    ]);

    fetchMock.mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/missions/mission-raw-1')) {
        return new Response(
          JSON.stringify({
            success: true,
            mission: {
              id: 'mission-raw-1',
              objective: 'analyze my connected channels and tell me the report',
              execution_mode: 'SEMI_AUTO',
              status: 'FAILED',
              error_message: rawZodIssueJson,
              created_at: '2026-12-09T10:00:00.000Z',
              updated_at: '2026-12-09T10:00:00.000Z'
            },
            tasks: [],
            artifacts: [],
            approvals: [],
            events: []
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/missions')) {
        return new Response(
          JSON.stringify({
            success: true,
            missions: [
              {
                id: 'mission-raw-1',
                objective: 'analyze my connected channels and tell me the report',
                execution_mode: 'SEMI_AUTO',
                status: 'FAILED',
                error_message: rawZodIssueJson,
                created_at: '2026-12-09T10:00:00.000Z',
                updated_at: '2026-12-09T10:00:00.000Z'
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    });

    render(<MissionsView />);

    await waitFor(() => {
      expect(screen.getByText(/missing required field "summary"/i)).toBeTruthy();
    });
    expect(screen.queryByText(/Invalid input: expected string, received undefined/i)).toBeNull();
  });
});
