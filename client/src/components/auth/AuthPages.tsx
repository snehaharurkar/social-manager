import React, { useEffect, useState } from 'react';
import {
  Sparkles,
  AlertCircle,
  CheckCircle2,
  Mail,
  ArrowRight,
  ArrowLeft,
  ShieldCheck,
  Loader2,
  RefreshCw,
  Building2,
  Copy,
  Check,
  ExternalLink,
  KeyRound
} from 'lucide-react';
import { api } from '../../api';
import { PasswordStrengthField, evaluatePasswordStrength } from './PasswordStrengthField';

export type AuthRouteView = 'login' | 'register' | 'forgot-password' | 'reset-password' | 'verify-email';

interface AuthPagesProps {
  initialView?: AuthRouteView;
  initialToken?: string;
  onAuthenticated: (user: any, workspaces?: any[]) => void;
}

function getInitialAuthState(initialView?: AuthRouteView, initialToken?: string): { view: AuthRouteView; token: string } {
  if (initialView) {
    return { view: initialView, token: initialToken || '' };
  }
  if (typeof window === 'undefined') {
    return { view: 'login', token: '' };
  }
  const pathname = window.location.pathname.toLowerCase();
  const params = new URLSearchParams(window.location.search);
  const token = params.get('token') || '';
  if (pathname.includes('/register')) return { view: 'register', token };
  if (pathname.includes('/forgot-password')) return { view: 'forgot-password', token };
  if (pathname.includes('/reset-password')) return { view: 'reset-password', token };
  if (pathname.includes('/verify-email')) return { view: 'verify-email', token };
  return { view: 'login', token };
}

export const AuthPages: React.FC<AuthPagesProps> = ({ initialView, initialToken, onAuthenticated }) => {
  const initial = getInitialAuthState(initialView, initialToken);
  const [view, setView] = useState<AuthRouteView>(initial.view);
  const [token, setToken] = useState<string>(initial.token);

  // Shared feedback states
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [infoNotice, setInfoNotice] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Single-admin mode: when the server says sign-up is off, hide "Create your workspace".
  // null = not known yet (the link stays hidden until the server answers).
  const [singleAdminMode, setSingleAdminMode] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true;
    Promise.resolve(api.getAuthSession?.())
      .then((s: any) => { if (alive && s) setSingleAdminMode(Boolean(s.singleAdminMode)); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  // Login state
  const [loginIdentifier, setLoginIdentifier] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [rememberMe, setRememberMe] = useState(false);
  const [showResendPrompt, setShowResendPrompt] = useState(false);
  const [resendEmail, setResendEmail] = useState('');
  const [devVerificationLink, setDevVerificationLink] = useState<{ email: string; url: string } | null>(null);
  const [copiedType, setCopiedType] = useState<'verify' | 'reset' | null>(null);

  // Register state
  const [fullName, setFullName] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [workspaceName, setWorkspaceName] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [regConfirmPassword, setRegConfirmPassword] = useState('');
  const [registeredPendingEmail, setRegisteredPendingEmail] = useState('');

  // Forgot / Reset password state
  const [forgotEmail, setForgotEmail] = useState('');
  const [devResetLink, setDevResetLink] = useState<string | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  const [resetConfirmPassword, setResetConfirmPassword] = useState('');
  const [resetComplete, setResetComplete] = useState(false);

  // Email verification state
  const [verifyingToken, setVerifyingToken] = useState(false);
  const [verifiedOk, setVerifiedOk] = useState(false);

  const extractTokenFromUrl = (rawUrl: string): string => {
    try {
      const parsed = new URL(rawUrl, typeof window !== 'undefined' ? window.location.origin : 'http://localhost:5000');
      return parsed.searchParams.get('token') || '';
    } catch {
      const m = rawUrl.match(/token=([^&]+)/);
      return m ? decodeURIComponent(m[1]) : '';
    }
  };

  const handleCopyUrl = async (urlToCopy: string, kind: 'verify' | 'reset') => {
    setError('');
    try {
      if (!navigator?.clipboard?.writeText) {
        throw new Error('Clipboard API is unavailable in this browser context.');
      }
      await navigator.clipboard.writeText(urlToCopy);
      setCopiedType(kind);
      setTimeout(() => setCopiedType((cur) => (cur === kind ? null : cur)), 2500);
    } catch (err: any) {
      setError(err?.message || 'Unable to copy link to clipboard. Please copy the link manually.');
    }
  };

  const navigateView = (nextView: AuthRouteView, nextToken = '', options?: { keepDevVerification?: boolean }) => {
    setError('');
    setSuccessMsg('');
    setInfoNotice('');
    setShowResendPrompt(false);
    setCopiedType(null);
    if (!options?.keepDevVerification) {
      setDevVerificationLink(null);
    }
    if (nextView !== 'forgot-password') {
      setDevResetLink(null);
    }
    if (nextView === 'verify-email') {
      setVerifiedOk(false);
    }
    if (nextView === 'reset-password') {
      setResetComplete(false);
    }
    setView(nextView);
    if (nextToken) setToken(nextToken);

    if (typeof window !== 'undefined') {
      const pathMap: Record<AuthRouteView, string> = {
        login: '/login',
        register: '/register',
        'forgot-password': '/forgot-password',
        'reset-password': '/reset-password',
        'verify-email': '/verify-email'
      };
      const nextUrl = nextToken ? `${pathMap[nextView]}?token=${encodeURIComponent(nextToken)}` : pathMap[nextView];
      try {
        window.history.pushState({}, '', nextUrl);
      } catch {}
    }
  };

  // Auto-verify email when visiting /verify-email?token=...
  useEffect(() => {
    if (view !== 'verify-email' || !token || verifiedOk) return;
    let cancelled = false;
    (async () => {
      setVerifyingToken(true);
      setError('');
      try {
        const res = await api.verifyEmail(token);
        if (cancelled) return;
        if (res.success) {
          setVerifiedOk(true);
          setSuccessMsg(res.message || 'Your email has been verified. You can now sign in.');
        } else {
          setError(res.error || 'Verification link is invalid or expired.');
        }
      } catch (err: any) {
        if (!cancelled) setError(err?.message || 'Unable to verify email.');
      } finally {
        if (!cancelled) setVerifyingToken(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [view, token, verifiedOk]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSuccessMsg('');
    setShowResendPrompt(false);

    if (!loginIdentifier.trim() || !loginPassword) {
      setError('Please enter your email (or username) and password.');
      return;
    }

    setSubmitting(true);
    try {
      const isEmail = loginIdentifier.includes('@');
      const res = await api.login({
        ...(isEmail ? { email: loginIdentifier.trim() } : { username: loginIdentifier.trim() }),
        password: loginPassword,
        rememberMe
      });

      if (!res?.success || !res?.user) {
        if (res?.code === 'EMAIL_NOT_VERIFIED') {
          setShowResendPrompt(true);
          if (isEmail) setResendEmail(loginIdentifier.trim());
        }
        setError(res?.error || 'Invalid credentials.');
        return;
      }

      const session = await api.getAuthSession().catch(() => null);
      if (typeof window !== 'undefined' && window.location.pathname !== '/') {
        try { window.history.replaceState({}, '', '/'); } catch {}
      }
      onAuthenticated(session?.user || res.user, session?.workspaces || []);
    } catch (err: any) {
      setError(err?.message || 'Unable to sign in right now.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSuccessMsg('');
    setInfoNotice('');

    const cleanName = fullName.trim();
    const cleanEmail = regEmail.trim().toLowerCase();
    if (cleanName.length < 2) {
      setError('Please enter your full name (at least 2 characters).');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cleanEmail)) {
      setError('Please enter a valid email address.');
      return;
    }
    const strength = evaluatePasswordStrength(regPassword);
    if (!strength.isValid) {
      setError('Password must be 10+ characters and include uppercase, lowercase, a number, and a special character.');
      return;
    }
    if (regPassword !== regConfirmPassword) {
      setError('Password and confirm password do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await api.register({
        fullName: cleanName,
        email: cleanEmail,
        password: regPassword,
        confirmPassword: regConfirmPassword,
        workspaceName: workspaceName.trim() || undefined
      });

      if (!res?.success) {
        setError(res?.error || 'Could not create account.');
        return;
      }

      if (res.devVerificationUrl) {
        setDevVerificationLink({ email: cleanEmail, url: res.devVerificationUrl });
        setLoginIdentifier(cleanEmail);
        setResendEmail(cleanEmail);
        setRegisteredPendingEmail('');
        navigateView('login', '', { keepDevVerification: true });
        setSuccessMsg(
          res.message ||
          'Local email verification enabled (SMTP is not configured). Verify your account using the link shown below.'
        );
      } else {
        setRegisteredPendingEmail(cleanEmail);
        setResendEmail(cleanEmail);
        if (res.emailSent || res.devTerminalNotice) {
          setSuccessMsg(res.message || 'Verification link generated. Check your development server terminal.');
        } else {
          setInfoNotice(
            res.message ||
            'Account created, but verification email could not be sent (SMTP is not configured or delivery failed).'
          );
        }
      }
    } catch (err: any) {
      setError(err?.message || 'Registration failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResendVerification = async (targetEmail: string) => {
    const clean = targetEmail.trim().toLowerCase();
    if (!clean || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean)) {
      setError('Enter a valid email address to resend verification.');
      return;
    }
    setSubmitting(true);
    setError('');
    setSuccessMsg('');
    try {
      const res = await api.resendVerification(clean);
      if (!res?.success) {
        setError(res?.error || 'Could not send verification email.');
        return;
      }
      if (res.devVerificationUrl) {
        setDevVerificationLink({ email: clean, url: res.devVerificationUrl });
        setCopiedType(null);
      }
      setSuccessMsg(res.message || 'If an unverified account exists for that email, a new verification link was sent.');
    } catch (err: any) {
      setError(err?.message || 'Failed to resend verification email.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSuccessMsg('');
    const clean = forgotEmail.trim().toLowerCase();
    if (!clean || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean)) {
      setError('Please enter a valid email address.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await api.forgotPassword(clean);
      if (!res?.success) {
        setError(res?.error || 'Unable to process password reset request.');
        return;
      }
      if (res.devResetUrl) {
        setDevResetLink(res.devResetUrl);
        setCopiedType(null);
      } else {
        setDevResetLink(null);
      }
      setSuccessMsg(res.message || 'If an account with that email exists, a password reset link has been sent.');
    } catch (err: any) {
      setError(err?.message || 'Request failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSuccessMsg('');
    if (!token.trim()) {
      setError('Missing password reset token. Please open the link from your email.');
      return;
    }
    const strength = evaluatePasswordStrength(resetPassword);
    if (!strength.isValid) {
      setError('Password must be 10+ characters and include uppercase, lowercase, a number, and a special character.');
      return;
    }
    if (resetPassword !== resetConfirmPassword) {
      setError('Passwords do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await api.resetPassword({
        token: token.trim(),
        password: resetPassword,
        confirmPassword: resetConfirmPassword
      });
      if (!res?.success) {
        setError(res?.error || 'Could not reset password.');
        return;
      }
      setResetComplete(true);
      setSuccessMsg(res.message || 'Password reset successfully. Please sign in with your new password.');
    } catch (err: any) {
      setError(err?.message || 'Failed to reset password.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#f8fafc] flex flex-col justify-between px-4 py-8 sm:px-6 lg:px-8">
      {/* Top Brand Bar */}
      <div className="max-w-md w-full mx-auto flex items-center justify-center gap-3 mb-6">
        <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-indigo-600 to-violet-600 flex items-center justify-center text-white shadow-md shadow-indigo-200">
          <Sparkles className="w-5 h-5" />
        </div>
        <div>
          <h1 className="text-lg font-bold text-slate-900 tracking-tight leading-none">SocialManager</h1>
          <p className="text-xs text-slate-500 mt-1">Multi-Tenant Social & AI Automation Suite</p>
        </div>
      </div>

      {/* Main Card */}
      <div className="max-w-md w-full mx-auto bg-white border border-slate-200/90 rounded-2xl shadow-xl shadow-slate-200/60 p-6 sm:p-8">
        {error && (
          <div role="alert" className="mb-5 flex items-start gap-2.5 text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3.5 py-3">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
            <span className="leading-relaxed">{error}</span>
          </div>
        )}

        {successMsg && (
          <div role="status" className="mb-5 flex items-start gap-2.5 text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-xl px-3.5 py-3">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
            <span className="leading-relaxed">{successMsg}</span>
          </div>
        )}

        {infoNotice && (
          <div role="status" className="mb-5 flex items-start gap-2.5 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3.5 py-3">
            <Mail className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <span className="leading-relaxed">{infoNotice}</span>
          </div>
        )}

        {/* LOGIN VIEW */}
        {view === 'login' && (
          <div>
            <div className="mb-6">
              <h2 className="text-xl font-bold text-slate-900 tracking-tight">Welcome back</h2>
              <p className="text-xs text-slate-500 mt-1">Sign in to access your private workspace and channels.</p>
            </div>

            {devVerificationLink && (
              <div
                data-testid="local-verification-panel"
                className="mb-5 rounded-2xl border border-indigo-200 bg-gradient-to-br from-indigo-50/90 to-slate-50 p-4 space-y-3"
              >
                <div className="flex items-start gap-2.5">
                  <div className="w-8 h-8 rounded-lg bg-indigo-600 text-white flex items-center justify-center shrink-0">
                    <ShieldCheck className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <h3 className="text-xs font-bold text-slate-900">
                      Local Email Verification (SMTP Not Configured)
                    </h3>
                    <p className="text-[11px] text-slate-600 mt-0.5 leading-relaxed">
                      Because SMTP is not configured in development mode, your single-use verification link for{' '}
                      <span className="font-semibold text-slate-800">{devVerificationLink.email}</span> is displayed below.
                    </p>
                  </div>
                </div>

                <div className="rounded-xl bg-white border border-indigo-200/80 px-3 py-2">
                  <a
                    href={devVerificationLink.url}
                    onClick={(e) => {
                      e.preventDefault();
                      const tok = extractTokenFromUrl(devVerificationLink.url);
                      navigateView('verify-email', tok);
                    }}
                    className="block text-[11px] font-mono text-indigo-700 hover:text-indigo-800 underline break-all"
                  >
                    {devVerificationLink.url}
                  </a>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleCopyUrl(devVerificationLink.url, 'verify')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 transition cursor-pointer"
                  >
                    {copiedType === 'verify' ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-600" />
                        <span className="text-emerald-700">Copied!</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5 text-slate-500" />
                        <span>Copy Link</span>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      const tok = extractTokenFromUrl(devVerificationLink.url);
                      navigateView('verify-email', tok);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold transition cursor-pointer"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Verify Email</span>
                  </button>

                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => handleResendVerification(devVerificationLink.email)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-xs font-semibold disabled:opacity-50 transition cursor-pointer"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${submitting ? 'animate-spin' : ''}`} />
                    <span>Resend Verification Link</span>
                  </button>
                </div>
              </div>
            )}

            <form onSubmit={handleLogin} className="space-y-4">
              <div>
                <label htmlFor="login-identifier" className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Email address or username
                </label>
                <input
                  id="login-identifier"
                  type="text"
                  required
                  value={loginIdentifier}
                  onChange={(e) => setLoginIdentifier(e.target.value)}
                  placeholder="you@company.com"
                  autoComplete="username"
                  className="w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition"
                />
              </div>

              <PasswordStrengthField
                id="login-password"
                label="Password"
                value={loginPassword}
                onChange={setLoginPassword}
                autoComplete="current-password"
              />

              <div className="flex items-center justify-between pt-0.5">
                <label className="inline-flex items-center gap-2 text-xs text-slate-600 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={rememberMe}
                    onChange={(e) => setRememberMe(e.target.checked)}
                    className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                  />
                  <span>Remember me for 30 days</span>
                </label>

                <button
                  type="button"
                  onClick={() => navigateView('forgot-password')}
                  className="text-xs font-semibold text-indigo-600 hover:text-indigo-700 hover:underline"
                >
                  Forgot password?
                </button>
              </div>

              <button
                type="submit"
                disabled={submitting}
                className="w-full flex items-center justify-center gap-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white font-semibold text-sm py-2.5 px-4 shadow-sm shadow-indigo-200 transition cursor-pointer"
              >
                {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <ArrowRight className="w-4 h-4" />}
                <span>{submitting ? 'Signing in...' : 'Sign In'}</span>
              </button>
            </form>

            {showResendPrompt && (
              <div className="mt-4 rounded-xl bg-slate-50 border border-slate-200 p-3.5 space-y-2.5">
                <p className="text-xs font-semibold text-slate-700">Need a new verification email?</p>
                <div className="flex gap-2">
                  <input
                    type="email"
                    value={resendEmail}
                    onChange={(e) => setResendEmail(e.target.value)}
                    placeholder="you@company.com"
                    className="flex-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                  />
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => handleResendVerification(resendEmail)}
                    className="px-3 py-1.5 rounded-lg bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 disabled:opacity-50"
                  >
                    Resend
                  </button>
                </div>
              </div>
            )}

            {singleAdminMode === true && (
              <div className="mt-6 pt-5 border-t border-slate-100 text-center">
                <p className="text-xs text-slate-500">
                  This app has a single admin login. Ask the admin for the sign-in details.
                </p>
              </div>
            )}
            {singleAdminMode === false && (
            <div className="mt-6 pt-5 border-t border-slate-100 text-center">
              <p className="text-xs text-slate-600">
                Don&apos;t have an account?{' '}
                <button
                  type="button"
                  onClick={() => navigateView('register')}
                  className="font-semibold text-indigo-600 hover:text-indigo-700 hover:underline"
                >
                  Create your workspace
                </button>
              </p>
            </div>
            )}
          </div>
        )}

        {/* REGISTER VIEW (turned off in single-admin mode) */}
        {view === 'register' && singleAdminMode === true && (
          <div className="text-center space-y-4">
            <h2 className="text-xl font-bold text-slate-900 tracking-tight">Sign-up is turned off</h2>
            <p className="text-xs text-slate-500">
              This app has a single admin login. Ask the admin for the sign-in details.
            </p>
            <button
              type="button"
              onClick={() => navigateView('login')}
              className="font-semibold text-xs text-indigo-600 hover:text-indigo-700 hover:underline"
            >
              Back to sign in
            </button>
          </div>
        )}
        {view === 'register' && singleAdminMode !== true && (
          <div>
            <div className="mb-6">
              <h2 className="text-xl font-bold text-slate-900 tracking-tight">Create your account</h2>
              <p className="text-xs text-slate-500 mt-1">
                Get your own isolated workspace with full admin control.
              </p>
            </div>

            {registeredPendingEmail ? (
              <div className="space-y-4">
                <div className="rounded-xl bg-indigo-50/70 border border-indigo-200/80 p-4 text-center space-y-2">
                  <Mail className="w-8 h-8 text-indigo-600 mx-auto" />
                  <h3 className="text-sm font-bold text-slate-900">Verify your email address</h3>
                  <p className="text-xs text-slate-600 leading-relaxed">
                    Account created for <span className="font-semibold text-slate-900">{registeredPendingEmail}</span>.
                    Verify your email before signing in to your workspace.
                  </p>
                </div>

                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => handleResendVerification(registeredPendingEmail)}
                  className="w-full flex items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 font-semibold text-xs py-2.5 px-4 transition"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${submitting ? 'animate-spin' : ''}`} />
                  <span>Resend verification email</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setRegisteredPendingEmail('');
                    navigateView('login');
                  }}
                  className="w-full rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-sm py-2.5 px-4 transition"
                >
                  Go to Sign In
                </button>
              </div>
            ) : (
              <form onSubmit={handleRegister} className="space-y-4">
                <div>
                  <label htmlFor="reg-fullname" className="block text-xs font-semibold text-slate-700 mb-1.5">
                    Full Name
                  </label>
                  <input
                    id="reg-fullname"
                    type="text"
                    required
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder="Alex Morgan"
                    autoComplete="name"
                    className="w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition"
                  />
                </div>

                <div>
                  <label htmlFor="reg-email" className="block text-xs font-semibold text-slate-700 mb-1.5">
                    Work or Personal Email
                  </label>
                  <input
                    id="reg-email"
                    type="email"
                    required
                    value={regEmail}
                    onChange={(e) => setRegEmail(e.target.value)}
                    placeholder="alex@company.com"
                    autoComplete="email"
                    className="w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition"
                  />
                </div>

                <div>
                  <label htmlFor="reg-workspace" className="block text-xs font-semibold text-slate-700 mb-1.5">
                    Workspace Name <span className="text-slate-400 font-normal">(optional)</span>
                  </label>
                  <div className="relative">
                    <Building2 className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                    <input
                      id="reg-workspace"
                      type="text"
                      value={workspaceName}
                      onChange={(e) => setWorkspaceName(e.target.value)}
                      placeholder="Acme Media Studio"
                      className="w-full rounded-xl border border-slate-200 bg-white pl-10 pr-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition"
                    />
                  </div>
                </div>

                <PasswordStrengthField
                  id="reg-password"
                  label="Password"
                  value={regPassword}
                  onChange={setRegPassword}
                  autoComplete="new-password"
                  showStrength
                />

                <PasswordStrengthField
                  id="reg-confirm-password"
                  label="Confirm Password"
                  value={regConfirmPassword}
                  onChange={setRegConfirmPassword}
                  autoComplete="new-password"
                  error={regConfirmPassword && regPassword !== regConfirmPassword ? 'Passwords do not match' : undefined}
                />

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full flex items-center justify-center gap-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white font-semibold text-sm py-2.5 px-4 shadow-sm shadow-indigo-200 transition cursor-pointer"
                >
                  {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShieldCheck className="w-4 h-4" />}
                  <span>{submitting ? 'Creating workspace...' : 'Create Account'}</span>
                </button>
              </form>
            )}

            <div className="mt-6 pt-5 border-t border-slate-100 text-center">
              <p className="text-xs text-slate-600">
                Already have an account?{' '}
                <button
                  type="button"
                  onClick={() => {
                    setRegisteredPendingEmail('');
                    navigateView('login');
                  }}
                  className="font-semibold text-indigo-600 hover:text-indigo-700 hover:underline"
                >
                  Sign in
                </button>
              </p>
            </div>
          </div>
        )}

        {/* FORGOT PASSWORD VIEW */}
        {view === 'forgot-password' && (
          <div>
            <div className="mb-6">
              <h2 className="text-xl font-bold text-slate-900 tracking-tight">Reset your password</h2>
              <p className="text-xs text-slate-500 mt-1">
                Enter your registered email address and we&apos;ll send a single-use recovery link.
              </p>
            </div>

            <form onSubmit={handleForgotPassword} className="space-y-4">
              <div>
                <label htmlFor="forgot-email" className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Email address
                </label>
                <input
                  id="forgot-email"
                  type="email"
                  required
                  value={forgotEmail}
                  onChange={(e) => setForgotEmail(e.target.value)}
                  placeholder="you@company.com"
                  autoComplete="email"
                  className="w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition"
                />
              </div>

              <button
                type="submit"
                disabled={submitting}
                className="w-full flex items-center justify-center gap-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white font-semibold text-sm py-2.5 px-4 shadow-sm shadow-indigo-200 transition cursor-pointer"
              >
                {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Mail className="w-4 h-4" />}
                <span>{submitting ? 'Sending reset link...' : 'Send Reset Link'}</span>
              </button>
            </form>

            {devResetLink && (
              <div
                data-testid="local-reset-panel"
                className="mt-5 rounded-2xl border border-indigo-200 bg-gradient-to-br from-indigo-50/90 to-slate-50 p-4 space-y-3"
              >
                <div className="flex items-start gap-2.5">
                  <div className="w-8 h-8 rounded-lg bg-indigo-600 text-white flex items-center justify-center shrink-0">
                    <KeyRound className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-xs font-bold text-slate-900">
                      Local Password Reset (SMTP Not Configured)
                    </h3>
                    <p className="text-[11px] text-slate-600 mt-0.5 leading-relaxed">
                      Because SMTP is not configured in development mode, your single-use password reset link is shown below.
                    </p>
                  </div>
                </div>

                <div className="rounded-xl bg-white border border-indigo-200/80 px-3 py-2">
                  <a
                    href={devResetLink}
                    onClick={(e) => {
                      e.preventDefault();
                      const tok = extractTokenFromUrl(devResetLink);
                      navigateView('reset-password', tok);
                    }}
                    className="block text-[11px] font-mono text-indigo-700 hover:text-indigo-800 underline break-all"
                  >
                    {devResetLink}
                  </a>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleCopyUrl(devResetLink, 'reset')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 transition cursor-pointer"
                  >
                    {copiedType === 'reset' ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-600" />
                        <span className="text-emerald-700">Copied!</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5 text-slate-500" />
                        <span>Copy Link</span>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      const tok = extractTokenFromUrl(devResetLink);
                      navigateView('reset-password', tok);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold transition cursor-pointer"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Open Reset Page</span>
                  </button>
                </div>
              </div>
            )}

            <div className="mt-6 pt-5 border-t border-slate-100 text-center">
              <button
                type="button"
                onClick={() => navigateView('login')}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600 hover:text-slate-900"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Back to Sign In</span>
              </button>
            </div>
          </div>
        )}

        {/* RESET PASSWORD VIEW */}
        {view === 'reset-password' && (
          <div>
            <div className="mb-6">
              <h2 className="text-xl font-bold text-slate-900 tracking-tight">Choose a new password</h2>
              <p className="text-xs text-slate-500 mt-1">
                Setting a new password will sign out all existing active sessions.
              </p>
            </div>

            {resetComplete ? (
              <button
                type="button"
                onClick={() => navigateView('login')}
                className="w-full rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-sm py-2.5 px-4 transition"
              >
                Sign In with New Password
              </button>
            ) : (
              <form onSubmit={handleResetPassword} className="space-y-4">
                {!token && (
                  <div>
                    <label htmlFor="reset-token" className="block text-xs font-semibold text-slate-700 mb-1.5">
                      Reset Token
                    </label>
                    <input
                      id="reset-token"
                      type="text"
                      required
                      value={token}
                      onChange={(e) => setToken(e.target.value)}
                      placeholder="Paste token from reset email"
                      className="w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-xs font-mono text-slate-900"
                    />
                  </div>
                )}

                <PasswordStrengthField
                  id="reset-password"
                  label="New Password"
                  value={resetPassword}
                  onChange={setResetPassword}
                  autoComplete="new-password"
                  showStrength
                />

                <PasswordStrengthField
                  id="reset-confirm-password"
                  label="Confirm New Password"
                  value={resetConfirmPassword}
                  onChange={setResetConfirmPassword}
                  autoComplete="new-password"
                  error={resetConfirmPassword && resetPassword !== resetConfirmPassword ? 'Passwords do not match' : undefined}
                />

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full flex items-center justify-center gap-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white font-semibold text-sm py-2.5 px-4 shadow-sm shadow-indigo-200 transition cursor-pointer"
                >
                  {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShieldCheck className="w-4 h-4" />}
                  <span>{submitting ? 'Updating password...' : 'Update Password'}</span>
                </button>
              </form>
            )}

            <div className="mt-6 pt-5 border-t border-slate-100 text-center">
              <button
                type="button"
                onClick={() => navigateView('login')}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600 hover:text-slate-900"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Back to Sign In</span>
              </button>
            </div>
          </div>
        )}

        {/* EMAIL VERIFICATION VIEW */}
        {view === 'verify-email' && (
          <div className="space-y-4">
            <div>
              <h2 className="text-xl font-bold text-slate-900 tracking-tight">Email Verification</h2>
              <p className="text-xs text-slate-500 mt-1">
                Confirming your email activates your private SocialManager workspace.
              </p>
            </div>

            {verifyingToken && (
              <div className="flex items-center justify-center gap-2 py-6 text-xs font-medium text-slate-600">
                <Loader2 className="w-4 h-4 animate-spin text-indigo-600" />
                <span>Verifying your email address...</span>
              </div>
            )}

            {verifiedOk ? (
              <button
                type="button"
                onClick={() => navigateView('login')}
                className="w-full rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-sm py-2.5 px-4 transition"
              >
                Continue to Sign In
              </button>
            ) : !verifyingToken && (
              <div className="space-y-3 pt-2">
                <p className="text-xs font-semibold text-slate-700">Request a fresh verification link</p>
                <div className="flex gap-2">
                  <input
                    type="email"
                    value={resendEmail}
                    onChange={(e) => setResendEmail(e.target.value)}
                    placeholder="you@company.com"
                    className="flex-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900"
                  />
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => handleResendVerification(resendEmail)}
                    className="px-4 py-2 rounded-xl bg-indigo-600 text-white text-xs font-semibold hover:bg-indigo-700 disabled:opacity-50"
                  >
                    Send Link
                  </button>
                </div>
              </div>
            )}

            <div className="pt-4 border-t border-slate-100 text-center">
              <button
                type="button"
                onClick={() => navigateView('login')}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600 hover:text-slate-900"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Back to Sign In</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Footer */}
      <p className="text-center text-[11px] text-slate-400 mt-8">
        Protected by Argon2id hashing, HttpOnly SameSite cookies, CSRF verification & workspace isolation.
      </p>
    </div>
  );
};
