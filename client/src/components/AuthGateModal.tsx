import React, { useState } from 'react';
import { Lock, AlertCircle, ShieldCheck } from 'lucide-react';
import { api } from '../api';

interface AuthGateModalProps {
  open: boolean;
  needsSetup: boolean;
  onAuthenticated: (user: any) => void;
}

export const AuthGateModal: React.FC<AuthGateModalProps> = ({ open, needsSetup, onAuthenticated }) => {
  const [username, setUsername] = useState('admin');
  const [displayName, setDisplayName] = useState('Workspace Admin');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      const res = needsSetup
        ? await api.setupAdmin({ username, password, displayName })
        : await api.login({ username, password });

      if (!res?.success || !res?.user) {
        setError(res?.error || 'Authentication failed');
        return;
      }
      onAuthenticated(res.user);
    } catch (err: any) {
      setError(err?.message || 'Unable to authenticate');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[100] bg-slate-950/70 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-700/80 shadow-2xl p-6 text-slate-100">
        <div className="flex items-center gap-3 mb-4">
          <div className="w-10 h-10 rounded-xl bg-indigo-500/20 border border-indigo-400/30 flex items-center justify-center text-indigo-400">
            {needsSetup ? <ShieldCheck className="w-5 h-5" /> : <Lock className="w-5 h-5" />}
          </div>
          <div>
            <h2 className="text-lg font-semibold text-white">
              {needsSetup ? 'Initialize Workspace Admin' : 'Sign in to SocialManager'}
            </h2>
            <p className="text-xs text-slate-400">
              {needsSetup
                ? 'Create the initial administrator credentials to secure your workspace.'
                : 'Session authentication is required to access workspace operations.'}
            </p>
          </div>
        </div>

        {error && (
          <div className="mb-4 flex items-center gap-2 text-xs text-rose-300 bg-rose-500/15 border border-rose-500/30 rounded-lg px-3 py-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">Username</label>
            <input
              type="text"
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="w-full rounded-lg bg-slate-800 border border-slate-700 px-3 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
              placeholder="admin"
              autoComplete="username"
            />
          </div>

          {needsSetup && (
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">Display Name</label>
              <input
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                className="w-full rounded-lg bg-slate-800 border border-slate-700 px-3 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                placeholder="Workspace Admin"
              />
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">
              Password {needsSetup && <span className="text-slate-400">(min 10 chars)</span>}
            </label>
            <input
              type="password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full rounded-lg bg-slate-800 border border-slate-700 px-3 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
              placeholder="••••••••••••"
              autoComplete={needsSetup ? 'new-password' : 'current-password'}
            />
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full mt-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-medium text-sm py-2.5 transition"
          >
            {submitting ? 'Verifying...' : needsSetup ? 'Create Admin & Enter' : 'Sign In'}
          </button>
        </form>
      </div>
    </div>
  );
};
