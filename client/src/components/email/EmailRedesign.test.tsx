import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../api';
import { EmailView } from './EmailView';
import { getAccountDisplayName } from './emailUiUtils';

vi.mock('../../api', () => ({
  api: {
    getEmailAccounts: vi.fn(),
    getEmailContacts: vi.fn(),
    getEmailLists: vi.fn(),
    getEmailSegments: vi.fn(),
    getEmailSettings: vi.fn(),
    saveEmailSettings: vi.fn(),
    getEmailMessages: vi.fn(),
    getEmailThread: vi.fn(),
    patchEmailMessage: vi.fn(),
    deleteEmailMessage: vi.fn(),
    syncEmailAccount: vi.fn(),
    testEmailAccount: vi.fn(),
    deleteEmailAccount: vi.fn(),
    sendEmailMessage: vi.fn(),
    emailAiAnalyze: vi.fn(),
    convertEmailMessage: vi.fn(),
    getEmailSuppressions: vi.fn(),
    deleteEmailContact: vi.fn(),
    getEmailCampaigns: vi.fn(),
    getEmailTemplates: vi.fn(),
    saveEmailCampaign: vi.fn(),
    sendTestEmailCampaign: vi.fn(),
    dispatchEmailCampaign: vi.fn(),
    getCampaignRecipientsPage: vi.fn(),
    getEmailAutomations: vi.fn(),
    saveEmailAutomation: vi.fn(),
    toggleEmailAutomation: vi.fn(),
    triggerEmailAutomation: vi.fn(),
    getEmailSequences: vi.fn(),
    getEmailFollowups: vi.fn(),
    getEmailEventRules: vi.fn(),
    getEmailTasks: vi.fn(),
    getEmailAnalytics: vi.fn(),
    getEmailDeliveryLogs: vi.fn(),
    getEmailAuditLogs: vi.fn(),
    getGmailOAuthConfig: vi.fn(),
    getGmailConnectHref: vi.fn(() => '/api/auth/gmail'),
    getOutlookConnectHref: vi.fn(() => '/api/auth/outlook')
  },
  getApiBase: () => ''
}));

const sampleAccountWithNullName: any = {
  id: 'gmail-1',
  provider: 'gmail_oauth',
  email_address: 'hello@acme.com',
  display_name: 'null',
  custom_label: null,
  sender_name: '',
  is_default: 1,
  daily_limit: 500,
  sent_today: 4,
  last_synced_at: '2026-12-09T08:00:00.000Z',
  oauth_access_token_enc: 'SHOULD_NEVER_RENDER_TOKEN',
  oauth_refresh_token_enc: 'SHOULD_NEVER_RENDER_REFRESH',
  status: 'active',
  created_at: '2026-12-01T00:00:00.000Z'
};

const sampleContact: any = {
  id: 10,
  email: 'prospect@example.com',
  name: 'Alex Morgan',
  company: 'Acme Corp',
  lead_status: 'interested',
  lead_score: 40,
  tags: ['vip'],
  custom_fields: {},
  consent_status: 'subscribed',
  emails_sent_count: 1,
  emails_replied_count: 0,
  created_at: '2026-12-01T00:00:00.000Z'
};

const sampleMessage: any = {
  id: 101,
  account_id: 'gmail-1',
  account_email: 'hello@acme.com',
  account_label: 'hello@acme.com',
  folder: 'inbox',
  direction: 'inbound',
  from_name: 'Alex Morgan',
  from_email: 'prospect@example.com',
  to_json: '[{"email":"hello@acme.com"}]',
  cc_json: '[]',
  bcc_json: '[]',
  subject: 'Question about pricing',
  snippet: 'Can you share your enterprise pricing?',
  body_text: 'Hi team, can you share your enterprise pricing?',
  attachments_json: '[]',
  has_attachments: 0,
  is_read: 0,
  is_starred: 0,
  is_urgent: 0,
  status: 'received',
  received_at: '2026-12-09T09:00:00.000Z',
  created_at: '2026-12-09T09:00:00.000Z'
};

describe('Email Automation UX/UI Redesign', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();

    vi.mocked(api.getEmailAccounts).mockResolvedValue([sampleAccountWithNullName]);
    vi.mocked(api.getEmailContacts).mockResolvedValue([sampleContact]);
    vi.mocked(api.getEmailLists).mockResolvedValue([]);
    vi.mocked(api.getEmailSegments).mockResolvedValue([]);
    vi.mocked(api.getEmailSettings).mockResolvedValue({
      settings: {
        EMAIL_ONBOARDING_DISMISSED: '0',
        EMAIL_ONBOARDING_TEST_SENT: '0',
        EMAIL_AI_PROVIDER: 'auto',
        EMAIL_AI_DEFAULT_TONE: 'professional'
      }
    });
    vi.mocked(api.saveEmailSettings).mockResolvedValue(undefined);
    vi.mocked(api.getEmailMessages).mockResolvedValue([sampleMessage]);
    vi.mocked(api.getEmailThread).mockResolvedValue({ messages: [sampleMessage], contact: sampleContact });
    vi.mocked(api.patchEmailMessage).mockResolvedValue({ success: true });
    vi.mocked(api.deleteEmailMessage).mockResolvedValue(undefined);
    vi.mocked(api.getEmailSuppressions).mockResolvedValue([]);
    vi.mocked(api.deleteEmailContact).mockResolvedValue(undefined);
    vi.mocked(api.getEmailCampaigns).mockResolvedValue([
      {
        id: 1,
        name: 'Winter Update',
        campaign_type: 'newsletter',
        subject: 'Winter news',
        body_html: '<p>Hello</p>',
        exclude_unsubscribed: 1,
        track_opens: 1,
        track_clicks: 1,
        status: 'draft',
        total_recipients: 1,
        sent_count: 0,
        delivered_count: 0,
        failed_count: 0,
        open_count: 0,
        click_count: 0,
        reply_count: 0,
        bounce_count: 0,
        created_at: '2026-12-08T00:00:00.000Z'
      }
    ]);
    vi.mocked(api.getEmailTemplates).mockResolvedValue([]);
    vi.mocked(api.saveEmailCampaign).mockResolvedValue({ id: 55, name: 'Spring Promo', status: 'draft', total_recipients: 1 });
    vi.mocked(api.sendTestEmailCampaign).mockResolvedValue({ success: true });
    vi.mocked(api.dispatchEmailCampaign).mockResolvedValue({ success: true, queued: true });
    vi.mocked(api.getCampaignRecipientsPage).mockResolvedValue({ total: 1, recipients: [{ id: 1, email: 'prospect@example.com', status: 'pending' }] });
    vi.mocked(api.getEmailAutomations).mockResolvedValue({ automations: [], runs: [] });
    vi.mocked(api.saveEmailAutomation).mockResolvedValue({ success: true, automation: { id: 9 } });
    vi.mocked(api.getEmailSequences).mockResolvedValue([]);
    vi.mocked(api.getEmailFollowups).mockResolvedValue([]);
    vi.mocked(api.getEmailEventRules).mockResolvedValue([]);
    vi.mocked(api.getEmailTasks).mockResolvedValue([]);
    vi.mocked(api.getEmailAnalytics).mockResolvedValue({
      overview: {
        totalSent: 0,
        delivered: 0,
        failed: 0,
        bounced: 0,
        opens: 0,
        clicks: 0,
        replies: 0,
        unsubscribes: 0,
        totalContacts: 1,
        convertedContacts: 0,
        conversionRate: 0
      },
      trackingNotice: 'Exact DB counts.',
      topCampaigns: [],
      sequenceStats: [],
      automationStats: [],
      dailySeries: []
    });
    vi.mocked(api.getEmailDeliveryLogs).mockResolvedValue([]);
    vi.mocked(api.getEmailAuditLogs).mockResolvedValue([]);
    vi.mocked(api.getGmailOAuthConfig).mockResolvedValue({
      clientId: '12345.apps.googleusercontent.com',
      hasClientSecret: true,
      maskedSecret: 'SECRET_MASK_SHOULD_NOT_SHOW',
      redirectUri: 'http://localhost:5000/api/auth/gmail/callback',
      customRedirectUri: '',
      status: 'configured'
    });
  });

  it('fixes null account display names safely', () => {
    expect(getAccountDisplayName(sampleAccountWithNullName)).toBe('hello@acme.com');
    expect(getAccountDisplayName({ display_name: 'null', custom_label: 'undefined', email_address: 'team@acme.com' })).toBe('team@acme.com');
  });

  it('renders the 7 main navigation sections, compact header without Refresh/Quick Actions, auto-hides completed onboarding, and shows compact incomplete checklist', async () => {
    // Case A: All 5 onboarding steps completed -> Getting Started guide automatically hidden
    render(<EmailView />);

    for (const label of ['Overview', 'Inbox', 'Contacts', 'Campaigns', 'Automations', 'Reports', 'Settings']) {
      expect(screen.getByRole('button', { name: label })).toBeTruthy();
    }

    expect(screen.getAllByRole('button', { name: /Compose Email/i })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /Connect Email Account/i })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /^Refresh$/i })).toBeNull();
    expect(screen.queryByText(/Quick Actions/i)).toBeNull();

    await waitFor(() => {
      expect(screen.getByText('Performance Metrics (Last 30 Days)')).toBeTruthy();
    });
    expect(screen.queryByLabelText('Getting started checklist')).toBeNull();

    // Verify Overview metrics & sections render real DB values
    expect(screen.getByText('Inbox & Unread')).toBeTruthy();
    expect(screen.getByText('Total Contacts')).toBeTruthy();
    expect(screen.getByText('Campaign Performance')).toBeTruthy();
    expect(screen.getByText('Active Automations')).toBeTruthy();
    expect(screen.getByText('Recent Email Activity')).toBeTruthy();
  });

  it('shows compact checklist only for incomplete steps when onboarding is unfinished and preserves setup instructions in Settings', async () => {
    // 2 steps complete (account connected + inbox synced), 3 incomplete (test email, contact, campaign)
    vi.mocked(api.getEmailContacts).mockResolvedValue([]);
    vi.mocked(api.getEmailCampaigns).mockResolvedValue([]);
    vi.mocked(api.getEmailMessages).mockImplementation(async (params?: Record<string, string>) => {
      if (params?.folder === 'sent') return [];
      return [sampleMessage];
    });

    render(<EmailView />);

    expect(await screen.findByText('2 of 5 steps completed')).toBeTruthy();
    // Completed steps are NOT repeated in the checklist
    expect(screen.queryByText('Connect an email account')).toBeNull();
    expect(screen.queryByText('Sync your inbox')).toBeNull();
    // Incomplete steps appear in compact checklist
    expect(screen.getByText('Send a test email')).toBeTruthy();
    expect(screen.getByText('Add your first contact')).toBeTruthy();
    expect(screen.getByText('Create your first campaign')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Dismiss guide/i }));
    await waitFor(() => expect(screen.queryByLabelText('Getting started checklist')).toBeNull());
    expect(api.saveEmailSettings).toHaveBeenCalledWith({ EMAIL_ONBOARDING_DISMISSED: '1' });

    // Setup instructions remain accessible in Settings
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(await screen.findByRole('button', { name: /Gmail Guide/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Outlook Guide/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /SMTP Guide/i })).toBeTruthy();
  });

  it('shows renamed plain-language AI actions in a separated Inbox assistant panel', async () => {
    vi.mocked(api.emailAiAnalyze).mockResolvedValue({
      category: 'sales_inquiry',
      intent: 'pricing_request',
      sentiment: 'positive',
      urgencyScore: 6,
      summary: 'Alex is asking for enterprise pricing details.'
    });

    render(<EmailView initialTab="inbox" />);
    expect((await screen.findAllByText('Question about pricing')).length).toBeGreaterThan(0);

    expect(screen.getByText('Summarize Email')).toBeTruthy();
    expect(screen.getByText('Find Action Items')).toBeTruthy();
    expect(screen.getByText('Add Sender to Contacts')).toBeTruthy();
    expect(screen.getByText('Create Follow-up Task')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Summarize Email/i }));
    await waitFor(() => expect(api.emailAiAnalyze).toHaveBeenCalledWith({
      messageId: 101,
      threadId: undefined,
      createTasks: false
    }));
    expect(await screen.findByText('Alex is asking for enterprise pricing details.')).toBeTruthy();
  });

  it('requires confirmation before deleting a contact', async () => {
    render(<EmailView initialTab="contacts" />);
    expect(await screen.findByText('prospect@example.com')).toBeTruthy();

    fireEvent.click(screen.getByTitle('Delete Contact'));
    expect(api.deleteEmailContact).not.toHaveBeenCalled();
    expect(screen.getByText(/Delete Alex Morgan\?/)).toBeTruthy();

    const dialog = screen.getByRole('dialog');
    const confirmBtn = Array.from(dialog.querySelectorAll('button')).find(b => b.textContent?.includes('Delete Contact'))!;
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(api.deleteEmailContact).toHaveBeenCalledWith(10));
  });

  it('walks through the 7-step campaign builder with separate test send and explicit confirmation', async () => {
    render(<EmailView initialTab="campaigns" />);
    await screen.findByText('Winter Update');
    expect(screen.getByText('Ready')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Create Campaign/i }));
    expect(screen.getByText('Step 1: Name your campaign')).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText(/Monthly Product Newsletter/i), { target: { value: 'Spring Promo' } });
    fireEvent.click(screen.getByRole('button', { name: /Next Step/i }));
    expect(screen.getByText(/Step 2: Choose which email account/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Next Step/i }));
    expect(screen.getByText('Step 3: Choose your recipients')).toBeTruthy();
    await screen.findByText(/prospect@example\.com/);
    fireEvent.click(screen.getByRole('button', { name: 'Select all eligible' }));

    fireEvent.click(screen.getByRole('button', { name: /Next Step/i }));
    fireEvent.change(screen.getByPlaceholderText(/Big news for/i), { target: { value: 'Spring Deals' } });

    fireEvent.click(screen.getByRole('button', { name: /Next Step/i }));
    expect(screen.getByText(/Step 5: Preview/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Next Step/i }));
    expect(screen.getByText(/Step 6: Send a test email/i)).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText('hello@acme.com'), { target: { value: 'qa@acme.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send Test Email' }));
    await waitFor(() => expect(api.sendTestEmailCampaign).toHaveBeenCalledWith(55, 'qa@acme.com', 'gmail-1'));
    expect(api.dispatchEmailCampaign).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Next Step/i }));
    expect(screen.getByText(/1 recipient/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Review & Send Campaign/i }));
    expect(await screen.findByText('Confirm Campaign Send')).toBeTruthy();
    expect(api.dispatchEmailCampaign).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Confirm & Send Campaign/i }));
    await waitFor(() => expect(api.dispatchEmailCampaign).toHaveBeenCalledTimes(1));
  });

  it('requires explicit confirmation before activating an automation and supports preview mode', async () => {
    render(<EmailView initialTab="automations" />);
    fireEvent.click(screen.getByRole('button', { name: /Create Automation/i }));
    expect(screen.getByText(/Step 1: Choose what starts this automation/i)).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText(/Welcome New Leads/i), { target: { value: 'Welcome Flow' } });
    fireEvent.click(screen.getByRole('button', { name: '5. Review & Test' }));
    fireEvent.click(screen.getByRole('button', { name: /Run Preview Simulation/i }));
    expect(screen.getByText(/Safe Preview Output/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '6. Activate' }));
    fireEvent.click(screen.getByRole('button', { name: /Activate Workflow/i }));
    expect(api.saveEmailAutomation).not.toHaveBeenCalled();
    expect(screen.getByText('Activate this automation?')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Confirm & Activate' }));
    await waitFor(() => expect(api.saveEmailAutomation).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Welcome Flow',
      is_active: 1
    })));
  });

  it('filters real analytics by date range without showing mock data', async () => {
    render(<EmailView initialTab="reports" />);
    await waitFor(() => expect(api.getEmailAnalytics).toHaveBeenCalledWith('all', '30'));
    expect(screen.getByText('Emails Sent')).toBeTruthy();
    expect(screen.getByText(/No outbound emails recorded in this date range yet/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Last 7 days' }));
    await waitFor(() => expect(api.getEmailAnalytics).toHaveBeenCalledWith('all', '7'));
  });

  it('displays accounts cleanly without null names or exposed secrets/tokens in Settings', async () => {
    render(<EmailView initialTab="settings" />);
    expect(await screen.findByText('Connect another Gmail account')).toBeTruthy();
    expect(screen.getByText('Connect Outlook')).toBeTruthy();
    expect(screen.getByText('Add SMTP/IMAP account')).toBeTruthy();
    expect(screen.getByText('4 / 500 emails today')).toBeTruthy();

    const bodyText = document.body.textContent || '';
    expect(bodyText).not.toContain('SHOULD_NEVER_RENDER_TOKEN');
    expect(bodyText).not.toContain('SHOULD_NEVER_RENDER_REFRESH');
    expect(bodyText).not.toContain('SECRET_MASK_SHOULD_NOT_SHOW');
    // Ensure the account name never literally displays "null"
    expect(screen.queryByText(/^null$/i)).toBeNull();
  });
});
