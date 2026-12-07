import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { EmailInboxTab } from './EmailInboxTab';

describe('EmailInboxTab', () => {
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

  it('renders PostgreSQL JSONB email fields without crashing', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      success: true,
      messages: [{
        id: 1,
        account_id: 'gmail-account',
        account_email: 'sender@example.com',
        folder: 'inbox',
        direction: 'outbound',
        from_name: 'Sender',
        from_email: 'sender@example.com',
        to_json: [{ email: 'learner@example.com' }],
        cc_json: [],
        bcc_json: [],
        subject: 'Course details',
        body_text: 'Here are the course details.',
        attachments_json: [{ attachmentId: 'attachment-1', filename: 'syllabus.pdf' }],
        has_attachments: 1,
        is_read: 1,
        is_starred: 0,
        is_urgent: 0,
        ai_category: 'course-enquiry',
        ai_summary: 'Asked about course details.',
        ai_extracted_json: { course: 'Guitar' },
        status: 'sent',
        received_at: '2026-12-07T10:00:00.000Z'
      }]
    }), {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' }
    }));

    render(
      <EmailInboxTab
        accounts={[]}
        selectedAccountId="all"
        contacts={[]}
        onOpenCompose={vi.fn()}
        onRefreshGlobal={vi.fn()}
        onNotify={vi.fn()}
      />
    );

    expect(await screen.findByText('To: learner@example.com')).toBeTruthy();
    expect(screen.getByText('Here are the course details.')).toBeTruthy();
    expect(screen.getByText('syllabus.pdf')).toBeTruthy();
  });
});
