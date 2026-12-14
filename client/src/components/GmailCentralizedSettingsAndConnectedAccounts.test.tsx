import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsView } from './SettingsView';
import { ChannelsView } from './ChannelsView';
import { EmailView } from './email/EmailView';
import { api } from '../api';

vi.mock('../api', () => ({
  getApiBase: () => 'http://localhost:5000/api',
  checkBackendHealth: vi.fn().mockResolvedValue('connected'),
  api: {
    getSettings: vi.fn(),
    updateSettings: vi.fn(),
    getBrandKnowledge: vi.fn(),
    getIntegrationUrls: vi.fn(),
    getGmailOAuthConfig: vi.fn(),
    saveGmailOAuthConfig: vi.fn(),
    testGmailOAuthConfig: vi.fn(),
    clearGmailOAuthConfig: vi.fn(),
    getGmailConnectHref: vi.fn((opts?: { reconnectEmail?: string; accountId?: string }) => {
      const qs = new URLSearchParams();
      if (opts?.reconnectEmail) qs.set('reconnectEmail', opts.reconnectEmail);
      if (opts?.accountId) qs.set('accountId', opts.accountId);
      const q = qs.toString();
      return `http://localhost:5000/api/auth/gmail${q ? `?${q}` : ''}`;
    }),
    getYouTubeConnectHref: vi.fn(() => 'http://localhost:5000/api/auth/youtube'),
    getInstagramConnectHref: vi.fn(() => 'http://localhost:5000/api/auth/instagram'),
    getOutlookConnectHref: vi.fn(() => 'http://localhost:5000/api/auth/outlook'),
    getWhatsAppWebStatus: vi.fn().mockResolvedValue({ connected: false, status: 'disconnected' }),
    getWhatsAppAccounts: vi.fn().mockResolvedValue({ accounts: [] }),
    getWhatsAppSettings: vi.fn().mockResolvedValue({ settings: {} }),
    getTelegramDestinations: vi.fn().mockResolvedValue([]),
    getEmailAccounts: vi.fn(),
    getEmailMessages: vi.fn().mockResolvedValue([]),
    getEmailContacts: vi.fn().mockResolvedValue([]),
    getEmailLists: vi.fn().mockResolvedValue([]),
    getEmailSegments: vi.fn().mockResolvedValue([]),
    getEmailCampaigns: vi.fn().mockResolvedValue([]),
    getEmailTemplates: vi.fn().mockResolvedValue([]),
    getEmailAutomations: vi.fn().mockResolvedValue({ automations: [], runs: [] }),
    getEmailSequences: vi.fn().mockResolvedValue([]),
    getEmailFollowups: vi.fn().mockResolvedValue([]),
    getEmailEventRules: vi.fn().mockResolvedValue([]),
    getEmailTasks: vi.fn().mockResolvedValue([]),
    getEmailAnalytics: vi.fn().mockResolvedValue({
      overview: {
        totalSent: 0,
        delivered: 0,
        failed: 0,
        bounced: 0,
        opens: 0,
        clicks: 0,
        replies: 0,
        unsubscribes: 0,
        totalContacts: 0,
        convertedContacts: 0,
        conversionRate: 0
      },
      trackingNotice: 'Exact DB counts.',
      topCampaigns: [],
      sequenceStats: [],
      automationStats: [],
      dailySeries: []
    }),
    getEmailDeliveryLogs: vi.fn().mockResolvedValue([]),
    getEmailAuditLogs: vi.fn().mockResolvedValue([]),
    getEmailSettings: vi.fn().mockResolvedValue({ settings: {} }),
    saveEmailSettings: vi.fn().mockResolvedValue({ success: true }),
    testEmailAccount: vi.fn(),
    deleteEmailAccount: vi.fn(),
    deleteChannel: vi.fn()
  }
}));

const mockedApi = vi.mocked(api);

describe('Centralized Gmail Settings, Email Automation Reuse & Connected Accounts Sync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.confirm = vi.fn(() => true);

    mockedApi.getSettings.mockResolvedValue({
      GOOGLE_CLIENT_ID: 'youtube-client-keep-intact.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: '••••••••••••••••'
    });
    mockedApi.getBrandKnowledge.mockResolvedValue({ items: [], brandVoice: null as any });
    mockedApi.getIntegrationUrls.mockResolvedValue({
      baseOrigin: 'http://localhost:5000',
      youtubeRedirectUri: 'http://localhost:5000/api/auth/youtube/callback',
      instagramRedirectUri: 'http://localhost:5000/api/auth/instagram/callback',
      gmailRedirectUri: 'http://localhost:5000/api/auth/gmail/callback',
      outlookRedirectUri: 'http://localhost:5000/api/auth/outlook/callback',
      instagramWebhookUrl: 'http://localhost:5000/api/instagram/webhook',
      whatsappWebhookUrl: 'http://localhost:5000/api/whatsapp/webhook',
      vapiWebhookUrl: 'http://localhost:5000/api/calling/webhook/vapi',
      retellWebhookUrl: 'http://localhost:5000/api/calling/webhook/retell',
      omnidimensionWebhookUrl: 'http://localhost:5000/api/calling/webhook/omnidimension'
    });
  });

  it('configures, saves, and tests Gmail OAuth inside Main Settings independently of YouTube and opens setup guide', async () => {
    mockedApi.getGmailOAuthConfig.mockResolvedValue({
      clientId: '',
      hasClientSecret: false,
      maskedSecret: '',
      redirectUri: 'http://localhost:5000/api/auth/gmail/callback',
      customRedirectUri: '',
      status: 'not_configured'
    });
    mockedApi.saveGmailOAuthConfig.mockResolvedValue({
      clientId: 'gmail-main-settings-123.apps.googleusercontent.com',
      hasClientSecret: true,
      maskedSecret: '••••••••••••••••',
      redirectUri: 'http://localhost:5000/api/auth/gmail/callback',
      customRedirectUri: '',
      status: 'configured'
    });
    mockedApi.testGmailOAuthConfig.mockResolvedValue({
      success: true,
      message: 'Google OAuth Client ID & Client Secret verified!'
    });

    render(<SettingsView />);

    const gmailCard = await screen.findByTestId('settings-gmail-card');
    expect(within(gmailCard).getByText('Not Configured')).toBeTruthy();

    // YouTube Client ID remains untouched and separate
    expect(
      (screen.getByDisplayValue('youtube-client-keep-intact.apps.googleusercontent.com') as HTMLInputElement).value
    ).toBe('youtube-client-keep-intact.apps.googleusercontent.com');

    fireEvent.change(within(gmailCard).getByLabelText(/Google OAuth Client ID/i), {
      target: { value: 'gmail-main-settings-123.apps.googleusercontent.com' }
    });
    fireEvent.change(within(gmailCard).getByLabelText(/Google OAuth Client Secret/i), {
      target: { value: 'GOCSPX-gmail-secret-123' }
    });

    fireEvent.click(within(gmailCard).getByRole('button', { name: /Save Configuration/i }));

    await waitFor(() => {
      expect(mockedApi.saveGmailOAuthConfig).toHaveBeenCalledWith({
        clientId: 'gmail-main-settings-123.apps.googleusercontent.com',
        clientSecret: 'GOCSPX-gmail-secret-123'
      });
    });
    expect(mockedApi.updateSettings).not.toHaveBeenCalled();

    expect(within(gmailCard).getByText('Configured')).toBeTruthy();

    const authorizeLink = within(gmailCard).getByRole('link', {
      name: /Connect Gmail \/ Authorize Account/i
    }) as HTMLAnchorElement;
    expect(authorizeLink.getAttribute('href')).toBe('http://localhost:5000/api/auth/gmail');

    fireEvent.click(
      within(gmailCard).getByRole('button', { name: /Test Gmail OAuth Configuration/i })
    );
    await waitFor(() => {
      expect(mockedApi.testGmailOAuthConfig).toHaveBeenCalledTimes(1);
    });
    expect(await within(gmailCard).findByText(/Client ID & Client Secret verified/i)).toBeTruthy();

    // Setup Guide & Video button opens Gmail API guide with video card
    fireEvent.click(within(gmailCard).getByRole('button', { name: /Setup Guide & Video/i }));
    expect(await screen.findByText('Need help? Watch the Gmail API setup video.')).toBeTruthy();
  });

  it('uses centralized Gmail OAuth in Email Automation without duplicate credential inputs and allows multi-account connect', async () => {
    const onNavigateMainSettings = vi.fn();
    mockedApi.getGmailOAuthConfig.mockResolvedValue({
      clientId: 'gmail-main-settings-123.apps.googleusercontent.com',
      hasClientSecret: true,
      maskedSecret: '••••••••••••••••',
      redirectUri: 'http://localhost:5000/api/auth/gmail/callback',
      customRedirectUri: '',
      status: 'configured'
    });
    mockedApi.getEmailAccounts.mockResolvedValue([
      {
        id: 'em_gmail_1',
        provider: 'gmail_oauth',
        email_address: 'first@gmail.com',
        display_name: 'First Mailbox',
        is_default: 1,
        daily_limit: 500,
        sent_today: 4,
        status: 'active',
        created_at: '2026-12-10T10:00:00.000Z'
      } as any
    ]);

    render(<EmailView initialTab="settings" onNavigateMainSettings={onNavigateMainSettings} />);

    expect(await screen.findByText('Centralized Gmail API OAuth Configuration')).toBeTruthy();
    expect(screen.getByText('gmail-main-settings-123.apps.googleusercontent.com')).toBeTruthy();

    // No duplicate Gmail Client ID / Secret form inside Email Automation Settings
    expect(screen.queryByLabelText(/Gmail OAuth Client ID/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /Save Gmail OAuth/i })).toBeNull();

    // Can still connect another Gmail account individually
    const connectAnotherLink = (await screen.findByRole('link', {
      name: /Connect another Gmail account/i
    })) as HTMLAnchorElement;
    expect(connectAnotherLink.getAttribute('href')).toBe('http://localhost:5000/api/auth/gmail');

    // Navigation button routes cleanly to Main Settings
    fireEvent.click(screen.getByRole('button', { name: /Manage in Main Settings/i }));
    expect(onNavigateMainSettings).toHaveBeenCalledTimes(1);
  });

  it('shows connected Gmail accounts in Management -> Connected Accounts with Test, Reconnect, and Disconnect without affecting YouTube', async () => {
    let currentAccounts = [
      {
        id: 'em_gmail_1',
        provider: 'gmail_oauth',
        email_address: 'team@gmail.com',
        display_name: 'Team Gmail',
        is_default: 1,
        daily_limit: 500,
        sent_today: 12,
        status: 'active',
        created_at: '2026-12-10T10:00:00.000Z'
      } as any
    ];

    mockedApi.getGmailOAuthConfig.mockResolvedValue({
      clientId: 'gmail-main-settings-123.apps.googleusercontent.com',
      hasClientSecret: true,
      maskedSecret: '••••••••••••••••',
      redirectUri: 'http://localhost:5000/api/auth/gmail/callback',
      customRedirectUri: '',
      status: 'configured'
    });
    mockedApi.getEmailAccounts.mockImplementation(async () => currentAccounts);
    mockedApi.testEmailAccount.mockResolvedValue({
      success: true,
      message: 'Verified Gmail mailbox team@gmail.com'
    });
    mockedApi.deleteEmailAccount.mockImplementation(async (id: string) => {
      currentAccounts = currentAccounts.filter((a) => a.id !== id);
    });

    const ytChannel = {
      id: 'yt_UC123',
      platform: 'youtube',
      platform_id: 'UC123',
      display_name: 'Music Channel',
      username: '@music',
      status: 'active',
      created_at: '2026-12-01T00:00:00.000Z',
      meta: { subscriberCount: '100', videoCount: '10', viewCount: '500' }
    } as any;

    render(
      <ChannelsView
        channels={[ytChannel]}
        onRefresh={vi.fn()}
        onNavigate={vi.fn()}
      />
    );

    const gmailCard = await screen.findByTestId('connected-gmail-card-em_gmail_1');
    expect(within(gmailCard).getByText('Team Gmail')).toBeTruthy();
    expect(within(gmailCard).getAllByText('team@gmail.com').length).toBeGreaterThan(0);
    expect(within(gmailCard).getByText('Gmail')).toBeTruthy();
    expect(within(gmailCard).getByText('Connected')).toBeTruthy();

    const reconnectLink = within(gmailCard).getByRole('link', {
      name: /Reconnect/i
    }) as HTMLAnchorElement;
    expect(reconnectLink.getAttribute('href')).toContain('reconnectEmail=team%40gmail.com');
    expect(reconnectLink.getAttribute('href')).toContain('accountId=em_gmail_1');

    // Test Gmail connection
    fireEvent.click(within(gmailCard).getByRole('button', { name: /Test/i }));
    await waitFor(() => {
      expect(mockedApi.testEmailAccount).toHaveBeenCalledWith('em_gmail_1');
    });
    expect(await screen.findByText('Verified Gmail mailbox team@gmail.com')).toBeTruthy();

    // Disconnect Gmail without calling deleteChannel (YouTube untouched)
    fireEvent.click(within(gmailCard).getByRole('button', { name: /Disconnect/i }));
    await waitFor(() => {
      expect(mockedApi.deleteEmailAccount).toHaveBeenCalledWith('em_gmail_1');
    });
    expect(mockedApi.deleteChannel).not.toHaveBeenCalled();
    expect(screen.getByText('Music Channel')).toBeTruthy();
    expect(await screen.findByText('No Gmail accounts connected yet')).toBeTruthy();
  });
});
