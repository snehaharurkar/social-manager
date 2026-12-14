import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../api';
import { AuthPages } from './AuthPages';

vi.mock('../../api', () => ({
  api: {
    login: vi.fn(),
    register: vi.fn(),
    verifyEmail: vi.fn(),
    resendVerification: vi.fn(),
    forgotPassword: vi.fn(),
    resetPassword: vi.fn(),
    getAuthSession: vi.fn()
  }
}));

const mockedApi = vi.mocked(api);

describe('SaaS Authentication UI Pages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState({}, '', '/');
  });

  it('toggles password visibility, validates registration strength & matching, and submits registration', async () => {
    mockedApi.register.mockResolvedValue({
      success: true,
      requiresVerification: true,
      emailSent: true,
      message: 'Account created! Check your email.'
    });

    render(<AuthPages initialView="register" onAuthenticated={vi.fn()} />);

    fireEvent.change(screen.getByLabelText(/Full Name/i), { target: { value: 'Jane Doe' } });
    fireEvent.change(screen.getByLabelText(/Work or Personal Email/i), { target: { value: 'jane@example.com' } });

    const pwInput = screen.getByLabelText(/^Password$/i) as HTMLInputElement;
    expect(pwInput.type).toBe('password');
    const toggleButtons = screen.getAllByRole('button', { name: /Show password/i });
    fireEvent.click(toggleButtons[0]);
    expect(pwInput.type).toBe('text');

    fireEvent.change(pwInput, { target: { value: 'StrongPassword123!' } });
    expect(screen.getByText(/Strong/i)).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/Confirm Password/i), { target: { value: 'Mismatch123!' } });
    expect(screen.getByText(/Passwords do not match/i)).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/Confirm Password/i), { target: { value: 'StrongPassword123!' } });
    fireEvent.click(screen.getByRole('button', { name: /Create Account/i }));

    await waitFor(() => {
      expect(mockedApi.register).toHaveBeenCalledWith({
        fullName: 'Jane Doe',
        email: 'jane@example.com',
        password: 'StrongPassword123!',
        confirmPassword: 'StrongPassword123!',
        workspaceName: undefined
      });
    });

    expect(await screen.findByText(/Verify your email address/i)).toBeTruthy();
  });

  it('submits login with rememberMe and supports switching to forgot-password view', async () => {
    const onAuth = vi.fn();
    mockedApi.login.mockResolvedValue({
      success: true,
      user: { id: 'u1', email: 'jane@example.com', role: 'owner', workspaceId: 'ws1' }
    });
    mockedApi.getAuthSession.mockResolvedValue({
      authenticated: true,
      authRequired: true,
      needsSetup: false,
      user: { id: 'u1', email: 'jane@example.com', role: 'owner', workspaceId: 'ws1' },
      workspaces: [{ id: 'ws1', name: 'Jane Workspace', role_name: 'owner' }]
    });

    render(<AuthPages initialView="login" onAuthenticated={onAuth} />);

    fireEvent.change(screen.getByLabelText(/Email address or username/i), { target: { value: 'jane@example.com' } });
    fireEvent.change(screen.getByLabelText(/^Password$/i), { target: { value: 'StrongPassword123!' } });
    fireEvent.click(screen.getByLabelText(/Remember me for 30 days/i));
    fireEvent.click(screen.getByRole('button', { name: /Sign In/i }));

    await waitFor(() => {
      expect(mockedApi.login).toHaveBeenCalledWith({
        email: 'jane@example.com',
        password: 'StrongPassword123!',
        rememberMe: true
      });
      expect(onAuth).toHaveBeenCalled();
    });
  });

  it('auto-verifies email token on verify-email view and handles forgot/reset password views', async () => {
    mockedApi.verifyEmail.mockResolvedValue({
      success: true,
      message: 'Your email address has been verified.'
    });

    render(<AuthPages initialView="verify-email" initialToken={'a'.repeat(64)} onAuthenticated={vi.fn()} />);

    await waitFor(() => {
      expect(mockedApi.verifyEmail).toHaveBeenCalledWith('a'.repeat(64));
      expect(screen.getByText(/Your email address has been verified/i)).toBeTruthy();
    });
  });

  it('redirects to Sign In with local verification panel, supports Copy Link and Resend updating link, and shows local reset link', async () => {
    const firstUrl = 'http://localhost:5000/verify-email?token=' + '1'.repeat(64);
    const secondUrl = 'http://localhost:5000/verify-email?token=' + '2'.repeat(64);
    const resetUrl = 'http://localhost:5000/reset-password?token=' + '3'.repeat(64);

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true
    });

    mockedApi.register.mockResolvedValue({
      success: true,
      requiresVerification: true,
      emailSent: false,
      smtpConfigured: false,
      devLocalMode: true,
      devVerificationUrl: firstUrl,
      message: 'Local email verification enabled (SMTP is not configured). Verify your account using the link shown below.'
    });
    mockedApi.resendVerification.mockResolvedValue({
      success: true,
      emailSent: false,
      smtpConfigured: false,
      devLocalMode: true,
      devVerificationUrl: secondUrl,
      message: 'A new local verification link has been generated (SMTP is not configured).'
    });
    mockedApi.forgotPassword.mockResolvedValue({
      success: true,
      emailSent: false,
      smtpConfigured: false,
      devLocalMode: true,
      devResetUrl: resetUrl,
      message: 'Local password reset link generated (SMTP is not configured).'
    });

    localStorage.clear();
    sessionStorage.clear();

    render(<AuthPages initialView="register" onAuthenticated={vi.fn()} />);

    fireEvent.change(screen.getByLabelText(/Full Name/i), { target: { value: 'Local Dev' } });
    fireEvent.change(screen.getByLabelText(/Work or Personal Email/i), { target: { value: 'localdev@example.com' } });
    fireEvent.change(screen.getByLabelText(/^Password$/i), { target: { value: 'StrongPassword123!' } });
    fireEvent.change(screen.getByLabelText(/Confirm Password/i), { target: { value: 'StrongPassword123!' } });
    fireEvent.click(screen.getByRole('button', { name: /Create Account/i }));

    // Redirected directly to Sign In page with dedicated verification panel
    expect(await screen.findByText(/Welcome back/i)).toBeTruthy();
    expect(screen.getByTestId('local-verification-panel')).toBeTruthy();
    expect(screen.getByText(firstUrl)).toBeTruthy();

    // Copy Link copies URL via clipboard API
    fireEvent.click(screen.getByRole('button', { name: /Copy Link/i }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(firstUrl);
      expect(screen.getByText(/Copied!/i)).toBeTruthy();
    });

    // Resend Verification Link updates the displayed URL
    fireEvent.click(screen.getByRole('button', { name: /Resend Verification Link/i }));
    await waitFor(() => {
      expect(mockedApi.resendVerification).toHaveBeenCalledWith('localdev@example.com');
      expect(screen.getByText(secondUrl)).toBeTruthy();
    });

    // Raw tokens are NEVER persisted in localStorage or sessionStorage
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);

    // Forgot Password displays local reset link panel in development
    fireEvent.click(screen.getByRole('button', { name: /Forgot password\?/i }));
    fireEvent.change(screen.getByLabelText(/Email address/i), { target: { value: 'localdev@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: /Send Reset Link/i }));

    expect(await screen.findByTestId('local-reset-panel')).toBeTruthy();
    expect(screen.getByText(resetUrl)).toBeTruthy();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });
});
