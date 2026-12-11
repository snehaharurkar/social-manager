const { sanitizeAccount } = require('../server/services/emailService');

describe('email account sanitization', () => {
  it('replaces null or string "null" display names and never exposes tokens or passwords', () => {
    const sanitized = sanitizeAccount({
      id: 'em_gmail_1',
      workspace_id: '00000000-0000-4000-8000-000000000001',
      provider: 'gmail_oauth',
      email_address: 'owner@company.com',
      display_name: 'null',
      custom_label: null,
      sender_name: 'undefined',
      oauth_access_token_enc: 'enc_access_token',
      oauth_refresh_token_enc: 'enc_refresh_token',
      smtp_pass_enc: 'enc_smtp_pass',
      imap_pass_enc: 'enc_imap_pass',
      status: 'active',
      daily_limit: 500,
      sent_today: 10
    });

    expect(sanitized.display_name).toBe('owner@company.com');
    expect(sanitized.custom_label).toBeNull();
    expect(sanitized.sender_name).toBe('');
    expect(sanitized.oauth_access_token_enc).toBeUndefined();
    expect(sanitized.oauth_refresh_token_enc).toBeUndefined();
    expect(sanitized.smtp_pass_enc).toBeUndefined();
    expect(sanitized.imap_pass_enc).toBeUndefined();
    expect(sanitized.hasOAuthToken).toBe(true);
  });

  it('prefers custom_label over display_name when valid', () => {
    const sanitized = sanitizeAccount({
      id: 'em_gmail_2',
      provider: 'gmail_oauth',
      email_address: 'support@company.com',
      display_name: 'Support Team',
      custom_label: 'Customer Support',
      status: 'active'
    });

    expect(sanitized.display_name).toBe('Customer Support');
    expect(sanitized.custom_label).toBe('Customer Support');
  });
});
