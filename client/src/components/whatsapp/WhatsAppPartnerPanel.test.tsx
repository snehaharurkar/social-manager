import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WhatsAppPartnerPanel } from './WhatsAppPartnerPanel';
import { api } from '../../api';

vi.mock('../../api', () => ({
  api: {
    getWhatsAppBspProviders: vi.fn(),
    saveWhatsAppBspAccount: vi.fn(),
    getWhatsAppBspWebhookAddress: vi.fn()
  }
}));

const mocked = vi.mocked(api);
const apiKey = { key: 'apiKey', label: 'API key', secret: true, required: true, help: '' };
const providers = [
  { id: 'aisensy', label: 'AiSensy', docsUrl: 'https://example.com/a', webhookHint: '', supportsWebhookSecret: false, fields: [apiKey] },
  {
    id: 'wati', label: 'WATI', docsUrl: 'https://example.com/w', webhookHint: '', supportsWebhookSecret: true,
    fields: [{ key: 'endpoint', label: 'API endpoint', secret: false, required: true, help: '' }, apiKey]
  }
];
const watiAccount: any = {
  id: 'wa_1', account_name: 'Admissions', business_name: '', phone_number: '919876543210', connection_type: 'bsp_wati', is_default: false,
  bsp: { provider: 'wati', label: 'WATI', config: { endpoint: 'https://live.example.com' }, savedSecrets: ['apiKey'], hasWebhookSecret: false, webhookHint: '' }
};
const webhook = { path: '/api/whatsapp/webhook/bsp/wa_1/t', url: 'https://app.example.com/hook', publicAddressReady: true, hint: 'Paste it at WATI.' };

const setup = (accounts: any[] = []) => {
  const onReloadAccounts = vi.fn().mockResolvedValue(undefined);
  render(<WhatsAppPartnerPanel accounts={accounts} onReloadAccounts={onReloadAccounts} onNotify={vi.fn()} />);
  return { onReloadAccounts };
};

describe('WhatsAppPartnerPanel (API mocked)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocked.getWhatsAppBspProviders.mockResolvedValue(providers);
    mocked.getWhatsAppBspWebhookAddress.mockResolvedValue(webhook);
  });

  it('shows the chosen partner\'s fields and saves only that partner', async () => {
    mocked.saveWhatsAppBspAccount.mockResolvedValue({ account: watiAccount, webhook, check: { ok: true, message: 'WATI accepted the key.' } });
    const { onReloadAccounts } = setup();
    fireEvent.change(await screen.findByLabelText('Partner'), { target: { value: 'wati' } });
    fireEvent.change(screen.getByLabelText('Name for this number'), { target: { value: 'Admissions' } });
    fireEvent.change(screen.getByLabelText('API endpoint'), { target: { value: 'https://live.example.com' } });
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'k1' } });
    fireEvent.click(screen.getByRole('button', { name: /Save and check key/ }));

    expect(await screen.findByText('Saved. WATI accepted the key.')).toBeTruthy();
    const [payload, id] = mocked.saveWhatsAppBspAccount.mock.calls[0];
    expect(id).toBeUndefined();
    expect(payload).toMatchObject({ provider: 'wati', credentials: { endpoint: 'https://live.example.com', apiKey: 'k1' }, verifyOnSave: true });
    expect(screen.getByText('https://app.example.com/hook')).toBeTruthy();
    expect(onReloadAccounts).toHaveBeenCalled();
  });

  it('keeps a saved key without showing it when editing', async () => {
    mocked.saveWhatsAppBspAccount.mockResolvedValue({ account: watiAccount, webhook, check: { ok: false, message: 'Key refused.' } });
    setup([watiAccount, { id: 'meta', account_name: 'Meta number', connection_type: 'cloud_api' }]);
    const select = await screen.findByLabelText('Partner number');
    expect(screen.queryByText(/Meta number/)).toBeNull();
    fireEvent.change(select, { target: { value: 'wa_1' } });
    const key = await screen.findByLabelText('API key') as HTMLInputElement;
    expect(key.value).toBe('');
    expect(key.required).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /Save and check key/ }));
    expect(await screen.findByText(/Saved, but the key check did not pass: Key refused/)).toBeTruthy();
    expect(mocked.saveWhatsAppBspAccount.mock.calls[0][1]).toBe('wa_1');
  });

  it('says incoming messages need a public address when there is none', async () => {
    mocked.getWhatsAppBspWebhookAddress.mockResolvedValue({ ...webhook, url: null, publicAddressReady: false });
    setup([watiAccount]);
    fireEvent.change(await screen.findByLabelText('Partner number'), { target: { value: 'wa_1' } });
    expect(await screen.findByText(/no public https address yet/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('button', { name: /Copy address/ })).toBeNull());
  });
});
