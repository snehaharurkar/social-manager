import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../api';
import type { EmailAccount, EmailContact } from '../../types';
import { EmailContactsTab } from './EmailContactsTab';

vi.mock('../../api', () => ({
  api: {
    getEmailContacts: vi.fn(),
    getEmailSuppressions: vi.fn(),
    saveEmailCampaign: vi.fn(),
    sendTestEmailCampaign: vi.fn(),
    dispatchEmailCampaign: vi.fn(),
    getCampaignRecipientsPage: vi.fn()
  },
  getApiBase: () => ''
}));

const contacts: EmailContact[] = [
  {
    id: 1, email: 'ada@example.com', name: 'Ada Lovelace', consent_status: 'subscribed',
    lead_status: 'new', lead_score: 10, tags: [], custom_fields: {}, emails_sent_count: 0, emails_replied_count: 0, created_at: ''
  },
  {
    id: 2, email: 'grace@example.com', name: 'Grace Hopper', consent_status: 'subscribed',
    lead_status: 'new', lead_score: 10, tags: [], custom_fields: {}, emails_sent_count: 0, emails_replied_count: 0, created_at: ''
  },
  {
    id: 3, email: 'opted-out@example.com', name: 'Opted Out', consent_status: 'unsubscribed',
    lead_status: 'new', lead_score: 0, tags: [], custom_fields: {}, emails_sent_count: 0, emails_replied_count: 0, created_at: ''
  }
];

const account: EmailAccount = {
  id: 'gmail-1',
  provider: 'gmail_oauth',
  email_address: 'sender@example.com',
  display_name: 'Sender Gmail',
  is_default: 1,
  daily_limit: 500,
  sent_today: 0,
  status: 'active',
  created_at: ''
};

const notify = vi.fn();

function renderContactsTab() {
  return render(
    <EmailContactsTab
      accounts={[account]}
      contacts={contacts}
      lists={[]}
      segments={[]}
      onRefresh={vi.fn()}
      onNotify={notify}
      onQuickEmail={vi.fn()}
    />
  );
}

describe('Email Contacts bulk selection and sending', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getEmailContacts).mockImplementation(async (params: Record<string, string> = {}) => (
      params.search
        ? contacts.filter((contact) => `${contact.name} ${contact.email}`.toLowerCase().includes(params.search.toLowerCase()))
        : contacts
    ));
    vi.mocked(api.getEmailSuppressions).mockResolvedValue([{ id: 1, email: 'suppressed@example.com', reason: 'unsubscribed' }]);
    vi.mocked(api.saveEmailCampaign).mockResolvedValue({ id: 33 });
    vi.mocked(api.sendTestEmailCampaign).mockResolvedValue({ success: true });
    vi.mocked(api.dispatchEmailCampaign).mockResolvedValue({ success: true, queued: true });
    vi.mocked(api.getCampaignRecipientsPage).mockResolvedValue({
      total: 2,
      recipients: [
        { email: 'ada@example.com', status: 'sent' },
        { email: 'grace@example.com', status: 'failed', error_message: 'Provider rejected send' }
      ]
    });
  });

  it('selects eligible contacts, keeps hidden selection through filtering, and deselects all globally', async () => {
    renderContactsTab();
    await screen.findByText('ada@example.com');

    expect(screen.getByText('2 eligible')).toBeTruthy();
    expect(screen.getByText('1 excluded')).toBeTruthy();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all eligible contacts in current view' }));
    expect(screen.getByRole('toolbar', { name: 'Bulk contact actions' })).toBeTruthy();
    expect(screen.getByText(/2 eligible contact\(s\) selected/)).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: 'Select contact opted-out@example.com' }) as HTMLInputElement).disabled).toBe(true);

    fireEvent.change(screen.getByRole('textbox', { name: 'Search contacts' }), { target: { value: 'Grace' } });
    await waitFor(() => expect(screen.queryByText('ada@example.com')).toBeNull());
    expect(screen.getByText(/2 eligible contact\(s\) selected/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Deselect All' }));
    expect(screen.queryByRole('toolbar', { name: 'Bulk contact actions' })).toBeNull();

    fireEvent.change(screen.getByRole('textbox', { name: 'Search contacts' }), { target: { value: '' } });
    await screen.findByText('ada@example.com');
    expect((screen.getByRole('checkbox', { name: 'Select contact ada@example.com' }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole('checkbox', { name: 'Select contact grace@example.com' }) as HTMLInputElement).checked).toBe(false);
  });

  it('confirms exact selected addresses and queues using the existing campaign APIs', async () => {
    renderContactsTab();
    await screen.findByText('ada@example.com');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all eligible contacts in current view' }));
    fireEvent.click(screen.getByRole('button', { name: /Send Bulk Email/ }));

    fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'A course update' } });
    fireEvent.change(screen.getByLabelText('Email body'), { target: { value: 'Hello from the team.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send Now' }));
    expect(screen.getByText(/Confirm bulk send to exactly 2 eligible recipient/)).toBeTruthy();
    expect(screen.getAllByText('ada@example.com').length).toBeGreaterThan(0);
    expect(screen.getAllByText('grace@example.com').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'Confirm and Queue' }));
    await waitFor(() => expect(api.dispatchEmailCampaign).toHaveBeenCalledTimes(1));
    const [campaignId, payload] = vi.mocked(api.dispatchEmailCampaign).mock.calls[0];
    expect(campaignId).toBe(33);
    expect(payload).toMatchObject({
      action: 'send_now',
      explicit_recipients: [{ email: 'ada@example.com', name: 'Ada Lovelace', company: undefined }, { email: 'grace@example.com', name: 'Grace Hopper', company: undefined }]
    });
    expect(await screen.findByText('Sending completed.')).toBeTruthy();
    expect(screen.getAllByText('sent').length).toBeGreaterThan(0);
    expect(screen.getByText(/Provider rejected send/)).toBeTruthy();
    expect(within(screen.getByRole('dialog')).getByText(/Sending completed/)).toBeTruthy();
  });

  it('uses the campaign test-send and scheduling endpoints instead of direct bulk sends', async () => {
    renderContactsTab();
    await screen.findByText('ada@example.com');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all eligible contacts in current view' }));
    fireEvent.click(screen.getByRole('button', { name: /Send Bulk Email/ }));
    fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'Scheduled update' } });
    fireEvent.change(screen.getByLabelText('Email body'), { target: { value: 'Hello.' } });
    fireEvent.change(screen.getByLabelText('Send Test Email'), { target: { value: 'test@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send Test Email' }));
    await waitFor(() => expect(api.sendTestEmailCampaign).toHaveBeenCalledWith(33, 'test@example.com', 'gmail-1'));

    fireEvent.click(screen.getByRole('button', { name: 'Schedule Send' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and Schedule' }));
    await waitFor(() => expect(api.dispatchEmailCampaign).toHaveBeenCalledWith(33, expect.objectContaining({
      action: 'schedule',
      scheduled_at: expect.any(String),
      explicit_recipients: expect.arrayContaining([{ email: 'ada@example.com', name: 'Ada Lovelace', company: undefined }])
    })));
  });
});
