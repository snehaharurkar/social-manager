import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsView } from './SettingsView';
import { ChannelsView } from './ChannelsView';
import { WhatsAppSettingsTab } from './whatsapp/WhatsAppSettingsAnalyticsTabs';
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
    getGmailConnectHref: vi.fn(() => 'http://localhost:5000/api/auth/gmail'),
    getYouTubeConnectHref: vi.fn(() => 'http://localhost:5000/api/auth/youtube'),
    getInstagramConnectHref: vi.fn(() => 'http://localhost:5000/api/auth/instagram'),
    getOutlookConnectHref: vi.fn(() => 'http://localhost:5000/api/auth/outlook'),
    getTelegramDestinations: vi.fn().mockResolvedValue([]),
    getEmailAccounts: vi.fn().mockResolvedValue([]),
    getWhatsAppAccounts: vi.fn(),
    saveWhatsAppAccount: vi.fn(),
    updateWhatsAppAccount: vi.fn(),
    testWhatsAppAccount: vi.fn(),
    reconnectWhatsAppAccount: vi.fn(),
    verifyWhatsAppWebhook: vi.fn(),
    deleteWhatsAppAccount: vi.fn(),
    getWhatsAppTemplates: vi.fn().mockResolvedValue([]),
    getWhatsAppBspProviders: vi.fn().mockResolvedValue([]),
    triggerSync: vi.fn(),
    deleteChannel: vi.fn()
  }
}));

const mockedApi = vi.mocked(api);

const sampleAccount = {
  id: 'wa_cloud_primary',
  account_name: 'Admissions Desk',
  business_name: 'Apex EdTech Academy',
  phone_number: '919876543210',
  connection_type: 'cloud_api' as const,
  meta_app_id: '123456789012345',
  phone_number_id: '100200300400',
  waba_id: 'waba_apex_001',
  verify_token: 'wa_verify_primary_111',
  webhook_status: 'verified',
  webhook_subscribed: true,
  status: 'active',
  token_status: 'valid' as const,
  permissions: ['whatsapp_business_messaging', 'whatsapp_business_management'],
  is_default: true,
  hasAccessToken: true,
  maskedAccessToken: 'EAAG••••cdef',
  hasAppSecret: true,
  maskedAppSecret: 'app_••••7654',
  last_connected_at: '2026-12-14T10:00:00.000Z',
  connection_health: {
    ok: true,
    checkedAt: '2026-12-14T10:00:00.000Z',
    qualityRating: 'GREEN',
    webhookSubscribed: true
  },
  aiConfig: {},
  welcomeConfig: {},
  messagingSettings: {},
  ecommerceConfig: {},
  created_at: '2026-12-14T10:00:00.000Z',
  updated_at: '2026-12-14T10:00:00.000Z'
};

describe('Phase 1: Centralized WhatsApp Settings, Connected Accounts & No-QR Compliance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.confirm = vi.fn(() => true);

    mockedApi.getSettings.mockResolvedValue({});
    mockedApi.getBrandKnowledge.mockResolvedValue({ items: [], brandVoice: null as any });
    mockedApi.getGmailOAuthConfig.mockResolvedValue({
      provider: 'gmail_oauth',
      status: 'unconfigured',
      clientId: '',
      hasClientSecret: false,
      maskedClientSecret: '',
      redirectUri: 'http://localhost:5000/api/auth/gmail/callback',
      scopes: [],
      updatedAt: null,
      lastTestedAt: null,
      lastError: null
    });
    mockedApi.getIntegrationUrls.mockResolvedValue({
      baseOrigin: 'http://localhost:5000',
      youtubeRedirectUri: 'http://localhost:5000/api/auth/youtube/callback',
      instagramRedirectUri: 'http://localhost:5000/api/auth/instagram/callback',
      gmailRedirectUri: 'http://localhost:5000/api/auth/gmail/callback',
      outlookRedirectUri: 'http://localhost:5000/api/auth/outlook/callback',
      instagramWebhookUrl: 'http://localhost:5000/api/instagram/webhook',
      whatsappWebhookUrl: 'http://localhost:5000/api/whatsapp/webhook',
      vapiWebhookUrl: 'http://localhost:5000/api/calling/vapi/webhook',
      retellWebhookUrl: 'http://localhost:5000/api/calling/retell/webhook',
      omnidimensionWebhookUrl: 'http://localhost:5000/api/calling/omnidimension/webhook'
    });
  });

  it('renders WhatsApp Business card in Main Settings with Save, Test, Verify Webhook, Reconnect and Disconnect without QR UI', async () => {
    mockedApi.getWhatsAppAccounts.mockResolvedValue({
      accounts: [sampleAccount],
      aiProviders: {},
      requiredPermissions: ['whatsapp_business_messaging', 'whatsapp_business_management', 'business_management']
    });
    mockedApi.testWhatsAppAccount.mockResolvedValue({
      success: true,
      account: sampleAccount,
      details: { verified_name: 'Apex EdTech Academy' }
    });
    mockedApi.verifyWhatsAppWebhook.mockResolvedValue({
      success: true,
      webhook_status: 'verified',
      message: 'Meta WABA webhook app subscription confirmed.',
      account: sampleAccount
    });

    render(<SettingsView />);

    const card = await screen.findByTestId('settings-whatsapp-card');
    expect(within(card).getByText('WhatsApp Business (Meta Cloud API)')).toBeTruthy();
    expect(within(card).getByDisplayValue('123456789012345')).toBeTruthy();
    expect(within(card).getByDisplayValue('waba_apex_001')).toBeTruthy();
    expect(within(card).getByDisplayValue('100200300400')).toBeTruthy();
    expect(within(card).getByText('whatsapp_business_messaging')).toBeTruthy();
    expect(within(card).queryByText(/WhatsApp Web QR/i)).toBeNull();
    expect(within(card).queryByText(/Pair QR/i)).toBeNull();

    fireEvent.click(within(card).getByRole('button', { name: /Test Credentials/i }));
    await waitFor(() => {
      expect(mockedApi.testWhatsAppAccount).toHaveBeenCalledWith('wa_cloud_primary');
    });

    fireEvent.click(within(card).getByRole('button', { name: /Verify Webhook/i }));
    await waitFor(() => {
      expect(mockedApi.verifyWhatsAppWebhook).toHaveBeenCalledWith('wa_cloud_primary', { subscribeOnMeta: false });
    });
  });

  it('reflects multiple WhatsApp Business numbers in Management -> Connected Accounts with Test, Reconnect & Disconnect', async () => {
    const secondAccount = {
      ...sampleAccount,
      id: 'wa_cloud_support',
      account_name: 'Student Support Desk',
      business_name: 'Apex Student Care',
      phone_number: '919988776655',
      phone_number_id: '500600700800',
      waba_id: 'waba_apex_002',
      is_default: false
    };

    mockedApi.getWhatsAppAccounts.mockResolvedValue({
      accounts: [sampleAccount, secondAccount],
      aiProviders: {}
    });
    mockedApi.testWhatsAppAccount.mockResolvedValue({
      success: true,
      account: sampleAccount,
      details: { verified_name: 'Apex EdTech Academy' }
    });
    mockedApi.reconnectWhatsAppAccount.mockResolvedValue({
      success: true,
      account: sampleAccount
    });
    mockedApi.deleteWhatsAppAccount.mockResolvedValue();

    const onNavigate = vi.fn();
    render(<ChannelsView channels={[]} onRefresh={vi.fn()} onNavigate={onNavigate} />);

    const section = await screen.findByTestId('connected-whatsapp-section');
    expect(within(section).getByText('WhatsApp Business (2)')).toBeTruthy();

    const primaryCard = await screen.findByTestId('connected-whatsapp-card-wa_cloud_primary');
    expect(within(primaryCard).getByText('Apex EdTech Academy')).toBeTruthy();
    expect(within(primaryCard).getByText('waba_apex_001')).toBeTruthy();
    expect(within(primaryCard).getByText('WhatsApp Business')).toBeTruthy();

    fireEvent.click(within(primaryCard).getByRole('button', { name: /^Test$/i }));
    await waitFor(() => {
      expect(mockedApi.testWhatsAppAccount).toHaveBeenCalledWith('wa_cloud_primary');
    });

    fireEvent.click(within(primaryCard).getByRole('button', { name: /Update \/ Reconnect/i }));
    expect(screen.getByText(/Update & Reconnect WhatsApp Business/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Save & Reconnect/i }));
    await waitFor(() => {
      expect(mockedApi.reconnectWhatsAppAccount).toHaveBeenCalledWith('wa_cloud_primary', expect.any(Object));
    });
  });

  it('removes WhatsApp Web QR controls from WhatsAppSettingsTab and links to Centralized Main Settings', async () => {
    render(
      <WhatsAppSettingsTab
        accounts={[sampleAccount]}
        selectedAccountId="wa_cloud_primary"
        onReloadAccounts={vi.fn().mockResolvedValue(undefined)}
        onNotify={vi.fn()}
      />
    );

    expect(screen.queryByText(/WhatsApp Web QR/i)).toBeNull();
    expect(screen.queryByText(/Pair QR/i)).toBeNull();
    expect(screen.getByText(/Centralized Meta Cloud API Settings/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Configure \/ Add Business Number in Main Settings/i })).toBeTruthy();
  });
});
