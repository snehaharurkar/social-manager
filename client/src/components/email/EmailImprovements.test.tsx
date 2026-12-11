import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../api';
import { EmailView } from './EmailView';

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
    bulkDeleteEmailContacts: vi.fn(),
    bulkUpdateEmailContactsStatus: vi.fn(),
    bulkUpdateEmailContactsList: vi.fn(),
    saveEmailContact: vi.fn(),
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

const sampleContacts: any[] = [
  {
    id: 1,
    email: 'alice@acme.com',
    name: 'Alice Vance',
    company: 'Acme',
    lead_status: 'new',
    lead_score: 20,
    tags: [],
    custom_fields: {},
    consent_status: 'subscribed',
    emails_sent_count: 0,
    emails_replied_count: 0,
    created_at: '2026-12-01T00:00:00.000Z'
  },
  {
    id: 2,
    email: 'bob@beta.io',
    name: 'Bob Lee',
    company: 'Beta Inc',
    lead_status: 'qualified',
    lead_score: 60,
    tags: [],
    custom_fields: {},
    consent_status: 'subscribed',
    emails_sent_count: 2,
    emails_replied_count: 1,
    created_at: '2026-12-01T00:00:00.000Z'
  },
  {
    id: 3,
    email: 'carol@acme.com',
    name: 'Carol Wu',
    company: 'Acme',
    lead_status: 'new',
    lead_score: 10,
    tags: [],
    custom_fields: {},
    consent_status: 'subscribed',
    emails_sent_count: 0,
    emails_replied_count: 0,
    created_at: '2026-12-01T00:00:00.000Z'
  }
];

describe('Email Module UX Improvements & Missing Features', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();

    vi.mocked(api.getEmailAccounts).mockResolvedValue([
      {
        id: 'gmail-1',
        provider: 'gmail_oauth',
        email_address: 'primary@gmail.com',
        display_name: 'Primary Gmail',
        is_default: 1,
        daily_limit: 500,
        sent_today: 5,
        last_synced_at: '2026-12-09T09:00:00.000Z',
        status: 'active',
        created_at: '2026-12-01T00:00:00.000Z'
      } as any
    ]);
    vi.mocked(api.getEmailContacts).mockImplementation(async (params?: Record<string, string>) => {
      let rows = [...sampleContacts];
      if (params?.search) {
        const q = params.search.toLowerCase();
        rows = rows.filter(c =>
          String(c.email).toLowerCase().includes(q)
          || String(c.name || '').toLowerCase().includes(q)
          || String(c.company || '').toLowerCase().includes(q)
        );
      }
      if (params?.lead_status && params.lead_status !== 'all') {
        rows = rows.filter(c => c.lead_status === params.lead_status);
      }
      return rows;
    });
    vi.mocked(api.getEmailLists).mockResolvedValue([{ id: 7, name: 'Warm Leads', member_count: 0 }]);
    vi.mocked(api.getEmailSegments).mockResolvedValue([]);
    vi.mocked(api.getEmailSettings).mockResolvedValue({ settings: { EMAIL_ONBOARDING_DISMISSED: '1' } });
    vi.mocked(api.saveEmailSettings).mockResolvedValue(undefined);
    vi.mocked(api.getEmailMessages).mockResolvedValue([]);
    vi.mocked(api.getEmailSuppressions).mockResolvedValue([]);
    vi.mocked(api.getEmailCampaigns).mockResolvedValue([]);
    vi.mocked(api.getEmailTemplates).mockResolvedValue([]);
    vi.mocked(api.getEmailAutomations).mockResolvedValue({ automations: [], runs: [] });
    vi.mocked(api.saveEmailAutomation).mockResolvedValue({ success: true, automation: { id: 12 } });
    vi.mocked(api.toggleEmailAutomation).mockResolvedValue({ id: 12, is_active: 1 } as any);
    vi.mocked(api.triggerEmailAutomation).mockResolvedValue({ success: true, dryRun: true, preview: { steps: [{ step: 1, label: 'Send Email' }] } } as any);
    vi.mocked(api.getEmailSequences).mockResolvedValue([]);
    vi.mocked(api.getEmailFollowups).mockResolvedValue([]);
    vi.mocked(api.getEmailEventRules).mockResolvedValue([]);
    vi.mocked(api.getEmailTasks).mockResolvedValue([]);
    vi.mocked(api.getEmailAnalytics).mockResolvedValue({
      overview: { totalSent: 0, delivered: 0, failed: 0, bounced: 0, opens: 0, clicks: 0, replies: 0, unsubscribes: 0, totalContacts: 3, convertedContacts: 0, conversionRate: 0 },
      topCampaigns: [],
      sequenceStats: [],
      automationStats: [],
      dailySeries: []
    });
    vi.mocked(api.getEmailDeliveryLogs).mockResolvedValue([]);
    vi.mocked(api.getEmailAuditLogs).mockResolvedValue([]);
    vi.mocked(api.getGmailOAuthConfig).mockResolvedValue({
      clientId: 'client-123',
      hasClientSecret: true,
      maskedSecret: '****',
      redirectUri: 'http://localhost:5000/api/auth/gmail/callback',
      customRedirectUri: '',
      status: 'configured'
    });
  });

  it('supports visible Bulk Actions, filtered Select All, Cancel, single/multi delete, partial failure reporting, bulk status & lists', async () => {
    vi.mocked(api.bulkDeleteEmailContacts).mockResolvedValue({
      deletedIds: [1],
      failed: [{ id: 3, error: 'Database constraint blocked delete' }],
      deletedCount: 1,
      failedCount: 1
    });
    vi.mocked(api.bulkUpdateEmailContactsStatus).mockResolvedValue({
      updatedIds: [1, 3],
      failed: [],
      updatedCount: 2
    });
    vi.mocked(api.bulkUpdateEmailContactsList).mockResolvedValue({
      affectedCount: 2,
      listName: 'Warm Leads'
    });

    render(<EmailView initialTab="contacts" />);
    await screen.findByText('alice@acme.com');

    // Visible Bulk Actions button exists before selection
    expect(screen.getByRole('button', { name: /Bulk Actions/i })).toBeTruthy();

    // Filter down to only Acme contacts (Alice & Carol) -> Bob is outside filter
    fireEvent.change(screen.getByLabelText('Search contacts'), { target: { value: 'acme.com' } });
    await waitFor(() => expect(screen.queryByText('bob@beta.io')).toBeNull());

    // Select All only selects filtered contacts (2), never Bob (id 2)
    fireEvent.click(screen.getByLabelText('Select all eligible contacts in current view'));
    expect(screen.getByText(/2 eligible contact\(s\) selected/)).toBeTruthy();

    // Open Bulk Actions -> Bulk Delete -> Cancel keeps contacts intact
    fireEvent.click(screen.getByRole('button', { name: /Bulk Actions/i }));
    fireEvent.click(screen.getByRole('button', { name: /Bulk Delete/i }));
    expect(screen.getByText(/Delete 2 selected contact\(s\)\?/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(api.bulkDeleteEmailContacts).not.toHaveBeenCalled();

    // Bulk status update works
    fireEvent.click(screen.getByRole('button', { name: /Bulk Actions/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Change Lead Status' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply Status' }));
    await waitFor(() => expect(api.bulkUpdateEmailContactsStatus).toHaveBeenCalledWith([1, 3], 'qualified'));

    // Re-select filtered contacts & perform Bulk Add to List
    fireEvent.click(screen.getByLabelText('Select all eligible contacts in current view'));
    fireEvent.click(screen.getByRole('button', { name: /Bulk Actions/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Add to List' }));
    const dialog = screen.getByRole('dialog');
    const confirmAddBtn = Array.from(dialog.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Add to List')!;
    fireEvent.click(confirmAddBtn);
    await waitFor(() => expect(api.bulkUpdateEmailContactsList).toHaveBeenCalledWith([1, 3], 7, 'add'));

    // Re-select and confirm Bulk Delete with partial failure
    fireEvent.click(screen.getByLabelText('Select all eligible contacts in current view'));
    fireEvent.click(screen.getByRole('button', { name: /Delete Selected \(2\)/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete 2 Contact(s)' }));

    await waitFor(() => expect(api.bulkDeleteEmailContacts).toHaveBeenCalledWith([1, 3]));
    expect(await screen.findByText(/Bulk Delete: 1 succeeded, 1 could not be processed/i)).toBeTruthy();
    expect(screen.getByText(/Database constraint blocked delete/i)).toBeTruthy();
  });

  it('displays beginner Automations guide, 5 configurable templates, full card metadata, and preview-before-activate', async () => {
    vi.mocked(api.getEmailAutomations).mockResolvedValue({
      automations: [
        {
          id: 42,
          name: 'Saved Lead Flow',
          trigger_type: 'new_lead',
          account_id: 'gmail-1',
          nodes: [
            { id: 'c1', type: 'condition', label: 'Check', config: { field: 'lead_status', operator: 'not_equals', value: 'customer' } },
            { id: 'a1', type: 'send_email', label: 'Send Email', config: { subject: 'Welcome!' } }
          ],
          edges: [],
          is_active: 0,
          run_count: 3,
          last_run_at: '2026-12-08T10:30:00.000Z',
          created_at: '2026-12-01T00:00:00.000Z'
        } as any
      ],
      runs: []
    });

    render(<EmailView initialTab="automations" />);

    expect(await screen.findByText('Automations help you perform repetitive email tasks automatically when a particular event occurs.')).toBeTruthy();

    // Open How this works guide
    fireEvent.click(screen.getByRole('button', { name: /How this works/i }));
    expect(screen.getByText('1. Trigger (When)')).toBeTruthy();
    expect(screen.getByText('4. Preview & Activate')).toBeTruthy();

    // All 5 templates rendered
    for (const tplName of [
      'New Lead Welcome Email',
      'Follow-up Reminder',
      'New Contact Notification',
      'Event Reminder',
      'Lead Assignment'
    ]) {
      expect(screen.getByText(tplName)).toBeTruthy();
    }

    // Existing workflow card displays Trigger, Condition, Actions, Account, Last Ran, Runs, Status
    expect(screen.getByText('Saved Lead Flow')).toBeTruthy();
    expect(screen.getByText('Paused')).toBeTruthy();
    expect(screen.getByText('Sending Account:')).toBeTruthy();
    expect(screen.getAllByText(/Primary Gmail/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/Runs:/)).toBeTruthy();

    // Selecting "Follow-up Reminder" opens customizable builder with No response received trigger & actions
    const templateButtons = screen.getAllByRole('button', { name: 'Use Template' });
    fireEvent.click(templateButtons[1]); // Follow-up Reminder
    expect(screen.getByDisplayValue('Follow-up Reminder')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '6. Activate' }));
    const activateBtn = screen.getByRole('button', { name: 'Activate Workflow' }) as HTMLButtonElement;
    // Disabled until preview simulation is run
    expect(activateBtn.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Save as Draft' }));
    await waitFor(() => expect(api.saveEmailAutomation).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Follow-up Reminder',
      trigger_type: 'no_response',
      is_active: 0
    })));
  });

  it('renders single Connect Email Account control alongside multi-account selector and explains missing Gmail OAuth config', async () => {
    vi.mocked(api.getEmailAccounts).mockResolvedValue([
      {
        id: 'gmail-1',
        provider: 'gmail_oauth',
        email_address: 'primary@gmail.com',
        display_name: 'Primary Gmail',
        is_default: 1,
        daily_limit: 500,
        sent_today: 5,
        last_synced_at: '2026-12-09T09:00:00.000Z',
        status: 'active',
        created_at: '2026-12-01T00:00:00.000Z'
      } as any,
      {
        id: 'outlook-1',
        provider: 'microsoft_oauth',
        email_address: 'sales@outlook.com',
        display_name: 'Sales Outlook',
        is_default: 0,
        daily_limit: 500,
        sent_today: 2,
        last_synced_at: '2026-12-09T09:00:00.000Z',
        status: 'active',
        created_at: '2026-12-02T00:00:00.000Z'
      } as any
    ]);
    vi.mocked(api.getGmailOAuthConfig).mockResolvedValue({
      clientId: '',
      hasClientSecret: false,
      maskedSecret: '',
      redirectUri: 'http://localhost:5000/api/auth/gmail/callback',
      customRedirectUri: '',
      status: 'unconfigured'
    });

    render(<EmailView initialTab="overview" />);
    await screen.findByText('Connected Email Accounts');

    // Quick Actions section is removed and only one Connect Email Account button is rendered
    expect(screen.queryByText(/Quick Actions/i)).toBeNull();
    const connectBtns = screen.getAllByRole('button', { name: /Connect Email Account/i });
    expect(connectBtns).toHaveLength(1);

    // Multi-account dropdown works with multiple providers
    const selector = screen.getByLabelText(/Account:/i) as HTMLSelectElement;
    expect(selector.options.length).toBe(3);

    fireEvent.click(connectBtns[0]);
    expect(await screen.findByRole('dialog', { name: /Connect Email Account/i })).toBeTruthy();
    expect(await screen.findByText(/Google OAuth configuration needed/i)).toBeTruthy();
    expect(screen.getByText(/http:\/\/localhost:5000\/api\/auth\/gmail\/callback/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Add SMTP\/IMAP account/i })).toBeTruthy();
  });
});
