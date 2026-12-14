const nodemailer = require('nodemailer');
const { logger } = require('./logger');
const { sanitizeForLogs } = require('./cryptoVault');

let transportOverride = null;

function setSystemEmailTransportOverride(customTransport) {
  transportOverride = customTransport || null;
}

function getSmtpConfig() {
  const host = (process.env.SMTP_HOST || '').trim();
  const port = Number(process.env.SMTP_PORT || 587);
  const secureEnv = String(process.env.SMTP_SECURE || '').trim().toLowerCase();
  const secure = secureEnv ? secureEnv === 'true' : port === 465;
  const user = (process.env.SMTP_USER || '').trim();
  const pass = process.env.SMTP_PASS ? String(process.env.SMTP_PASS) : '';
  const from = (process.env.SMTP_FROM || user || 'SocialManager <no-reply@localhost>').trim();

  return { host, port, secure, user, pass, from };
}

function isSystemEmailConfigured() {
  if (transportOverride) return true;
  const cfg = getSmtpConfig();
  if (!cfg.host) return false;
  if (cfg.user && !cfg.pass) return false;
  return true;
}

function getSystemEmailStatus() {
  const cfg = getSmtpConfig();
  return {
    configured: isSystemEmailConfigured(),
    host: cfg.host || null,
    port: cfg.host ? cfg.port : null,
    secure: cfg.host ? cfg.secure : null,
    from: cfg.from || null
  };
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function createTransporter() {
  if (transportOverride) return transportOverride;
  const cfg = getSmtpConfig();
  return nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000
  });
}

/**
 * Dispatches a transactional system email via configured SMTP.
 * Never pretends an email was sent if credentials are missing or delivery fails.
 */
async function sendSystemEmail({ to, subject, html, text, devActionUrl = null, devLabel = 'email' } = {}) {
  const cfg = getSmtpConfig();
  const recipient = String(to || '').trim();
  if (!recipient) {
    return { delivered: false, mode: 'failed', smtpConfigured: isSystemEmailConfigured(), error: 'Recipient email address is required.' };
  }

  if (!isSystemEmailConfigured()) {
    const isProduction = process.env.NODE_ENV === 'production';
    if (isProduction) {
      logger.warn('system_email_unconfigured', { label: devLabel });
      return {
        delivered: false,
        mode: 'unconfigured',
        smtpConfigured: false,
        error: 'Transactional SMTP is not configured (set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM).'
      };
    }

    if (process.env.NODE_ENV !== 'test') {
      const title = devLabel === 'password_reset' ? 'Password Reset' : 'Email Verification';
      console.log('\n============================================================');
      console.log(`[SocialManager Local ${title}] (SMTP not configured)`);
      if (devActionUrl) {
        console.log(`Click or copy URL: ${devActionUrl}`);
      }
      console.log('============================================================\n');
    }

    return {
      delivered: false,
      mode: 'dev_console',
      smtpConfigured: false,
      devLogged: Boolean(devActionUrl)
    };
  }

  try {
    const transporter = createTransporter();
    const info = await transporter.sendMail({
      from: cfg.from,
      to: recipient,
      subject,
      text,
      html
    });
    logger.info('system_email_sent', { label: devLabel, messageId: info?.messageId || null });
    return {
      delivered: true,
      mode: 'smtp',
      smtpConfigured: true,
      messageId: info?.messageId || null
    };
  } catch (err) {
    const cleanErr = sanitizeForLogs(err?.message || 'SMTP delivery failed');
    logger.error('system_email_failed', { label: devLabel, error: cleanErr });
    return {
      delivered: false,
      mode: 'failed',
      smtpConfigured: true,
      error: cleanErr
    };
  }
}

async function sendVerificationEmail({ to, fullName, verifyUrl, expiresMinutes = 60 }) {
  const safeName = escapeHtml(fullName || 'there');
  const safeUrl = escapeHtml(verifyUrl);
  const subject = 'Verify your SocialManager email address';
  const text = [
    `Hi ${fullName || 'there'},`,
    '',
    'Welcome to SocialManager! Please verify your email address to activate full access to your workspace:',
    verifyUrl,
    '',
    `This link expires in ${expiresMinutes} minutes and can only be used once.`,
    '',
    'If you did not create a SocialManager account, you can safely ignore this email.'
  ].join('\n');

  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#0f172a;background:#ffffff;">
      <div style="border:1px solid #e2e8f0;border-radius:16px;padding:28px;">
        <h2 style="margin:0 0 12px;font-size:20px;color:#0f172a;">Verify your email address</h2>
        <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#475569;">
          Hi ${safeName}, thanks for signing up for <strong>SocialManager</strong>. Confirm your email address below to activate your private workspace.
        </p>
        <p style="margin:24px 0;">
          <a href="${safeUrl}" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 22px;border-radius:10px;">
            Verify Email Address
          </a>
        </p>
        <p style="margin:0 0 8px;font-size:12px;color:#64748b;">
          Or copy and paste this URL into your browser:
        </p>
        <p style="margin:0 0 16px;font-size:12px;word-break:break-all;color:#4f46e5;">${safeUrl}</p>
        <p style="margin:0;font-size:12px;color:#94a3b8;">
          This verification link expires in ${expiresMinutes} minutes and can only be used once. If you did not create this account, you can ignore this message.
        </p>
      </div>
    </div>
  `;

  return sendSystemEmail({
    to,
    subject,
    html,
    text,
    devActionUrl: verifyUrl,
    devLabel: 'email_verification'
  });
}

async function sendPasswordResetEmail({ to, fullName, resetUrl, expiresMinutes = 20 }) {
  const safeName = escapeHtml(fullName || 'there');
  const safeUrl = escapeHtml(resetUrl);
  const subject = 'Reset your SocialManager password';
  const text = [
    `Hi ${fullName || 'there'},`,
    '',
    'We received a request to reset your SocialManager password. Open the single-use link below to choose a new password:',
    resetUrl,
    '',
    `This link expires in ${expiresMinutes} minutes and can only be used once.`,
    '',
    'If you did not request a password reset, you can safely ignore this email and your password will remain unchanged.'
  ].join('\n');

  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#0f172a;background:#ffffff;">
      <div style="border:1px solid #e2e8f0;border-radius:16px;padding:28px;">
        <h2 style="margin:0 0 12px;font-size:20px;color:#0f172a;">Reset your password</h2>
        <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#475569;">
          Hi ${safeName}, we received a request to reset the password for your <strong>SocialManager</strong> account.
        </p>
        <p style="margin:24px 0;">
          <a href="${safeUrl}" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 22px;border-radius:10px;">
            Reset Password
          </a>
        </p>
        <p style="margin:0 0 8px;font-size:12px;color:#64748b;">
          Or copy and paste this URL into your browser:
        </p>
        <p style="margin:0 0 16px;font-size:12px;word-break:break-all;color:#4f46e5;">${safeUrl}</p>
        <p style="margin:0;font-size:12px;color:#94a3b8;">
          This link expires in ${expiresMinutes} minutes and can only be used once. If you did not request a reset, ignore this email.
        </p>
      </div>
    </div>
  `;

  return sendSystemEmail({
    to,
    subject,
    html,
    text,
    devActionUrl: resetUrl,
    devLabel: 'password_reset'
  });
}

async function sendPasswordChangedNotice({ to, fullName }) {
  if (!isSystemEmailConfigured()) return { delivered: false, mode: 'unconfigured', smtpConfigured: false };
  const safeName = escapeHtml(fullName || 'there');
  const subject = 'Your SocialManager password was changed';
  const text = `Hi ${fullName || 'there'},\n\nYour SocialManager password was recently updated. All active sessions have been signed out. If you did not make this change, please reset your password immediately.`;
  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#0f172a;background:#ffffff;">
      <div style="border:1px solid #e2e8f0;border-radius:16px;padding:28px;">
        <h2 style="margin:0 0 12px;font-size:20px;color:#0f172a;">Security Notice: Password Changed</h2>
        <p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:#475569;">
          Hi ${safeName}, the password for your SocialManager account was just changed and existing sessions were signed out.
        </p>
        <p style="margin:0;font-size:12px;color:#64748b;">
          If you did not perform this action, reset your password immediately or contact your workspace administrator.
        </p>
      </div>
    </div>
  `;
  return sendSystemEmail({ to, subject, html, text, devLabel: 'password_changed_notice' });
}

module.exports = {
  setSystemEmailTransportOverride,
  isSystemEmailConfigured,
  getSystemEmailStatus,
  sendSystemEmail,
  sendVerificationEmail,
  sendPasswordResetEmail,
  sendPasswordChangedNotice
};
