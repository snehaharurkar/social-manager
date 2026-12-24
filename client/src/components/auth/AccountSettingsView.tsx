import React, { useEffect, useState } from 'react';
import {
  User,
  KeyRound,
  Monitor,
  Users,
  ShieldAlert,
  CheckCircle2,
  AlertCircle,
  LogOut,
  Plus,
  Trash2,
  Building2,
  Loader2,
  ArrowRightLeft
} from 'lucide-react';
import { api } from '../../api';
import { PasswordStrengthField, evaluatePasswordStrength } from './PasswordStrengthField';

export type AccountSectionTab = 'profile' | 'password' | 'sessions' | 'workspace';

interface AccountSettingsViewProps {
  initialSection?: AccountSectionTab;
  onUserUpdated?: (user: any) => void;
  onWorkspaceSwitched?: () => void;
  onSignedOut?: () => void;
}

export const AccountSettingsView: React.FC<AccountSettingsViewProps> = ({
  initialSection = 'profile',
  onUserUpdated,
  onWorkspaceSwitched,
  onSignedOut
}) => {
  const [section, setSection] = useState<AccountSectionTab>(initialSection);
  const [loading, setLoading] = useState(true);
  const [user, setUser] = useState<any>(null);
  const [workspaces, setWorkspaces] = useState<any[]>([]);
  const [sessions, setSessions] = useState<any[]>([]);
  const [members, setMembers] = useState<any[]>([]);
  const [auditLogs, setAuditLogs] = useState<any[]>([]);

  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  // Profile form
  const [displayName, setDisplayName] = useState('');
  const [timezone, setTimezone] = useState('UTC');

  // Password form
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  // Username form (admin login name)
  const [newUsername, setNewUsername] = useState('');
  const [usernamePassword, setUsernamePassword] = useState('');

  const handleChangeUsername = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    const clean = newUsername.trim().toLowerCase();
    if (!clean || !usernamePassword) {
      setNotice({ type: 'err', text: 'Enter the new username and your current password.' });
      return;
    }
    if (!/^[a-z0-9_.-]{3,40}$/.test(clean)) {
      setNotice({ type: 'err', text: 'Username must be 3-40 characters: letters, numbers, dot, dash or underscore.' });
      return;
    }
    setSaving(true);
    try {
      const res = await api.changeUsername({ currentPassword: usernamePassword, newUsername: clean });
      if (!res.success) {
        setNotice({ type: 'err', text: res.error || 'Failed to change username.' });
        return;
      }
      setNewUsername('');
      setUsernamePassword('');
      setNotice({ type: 'ok', text: res.message || 'Username updated.' });
      if (res.user) onUserUpdated?.(res.user);
      await loadAccountData();
    } catch (err: any) {
      setNotice({ type: 'err', text: err?.message || 'Failed to change username.' });
    } finally {
      setSaving(false);
    }
  };

  // Workspace & invite form
  const [newWsName, setNewWsName] = useState('');
  const [inviteIdentifier, setInviteIdentifier] = useState('');
  const [inviteRole, setInviteRole] = useState<'admin' | 'member' | 'viewer'>('member');

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  const loadAccountData = async () => {
    setLoading(true);
    try {
      const me = await api.getMe();
      if (me?.user) {
        setUser(me.user);
        setDisplayName(me.user.displayName || '');
        setTimezone(me.user.timezone || 'UTC');
        setWorkspaces(me.workspaces || []);

        const [sessList, memList, logsList] = await Promise.all([
          api.getSessions().catch(() => []),
          api.getWorkspaceMembers(me.user.workspaceId).catch(() => []),
          ['owner', 'admin'].includes(me.user.role)
            ? api.getAuthAuditLogs(30).catch(() => [])
            : Promise.resolve([])
        ]);
        setSessions(sessList);
        setMembers(memList);
        setAuditLogs(logsList);
      }
    } catch (err: any) {
      setNotice({ type: 'err', text: err?.message || 'Unable to load account settings.' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAccountData();
  }, []);

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    if (displayName.trim().length < 2) {
      setNotice({ type: 'err', text: 'Full name must be at least 2 characters.' });
      return;
    }
    setSaving(true);
    try {
      const res = await api.updateProfile({ displayName: displayName.trim(), timezone: timezone.trim() || 'UTC' });
      if (!res.success) {
        setNotice({ type: 'err', text: res.error || 'Could not update profile.' });
        return;
      }
      setNotice({ type: 'ok', text: 'Profile updated successfully.' });
      await loadAccountData();
      if (onUserUpdated && res.user) onUserUpdated(res.user);
    } catch (err: any) {
      setNotice({ type: 'err', text: err?.message || 'Profile update failed.' });
    } finally {
      setSaving(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    if (!currentPassword || !newPassword) {
      setNotice({ type: 'err', text: 'Enter your current and new password.' });
      return;
    }
    const strength = evaluatePasswordStrength(newPassword);
    if (!strength.isValid) {
      setNotice({ type: 'err', text: 'New password must be 10+ chars with uppercase, lowercase, number, and symbol.' });
      return;
    }
    if (newPassword !== confirmPassword) {
      setNotice({ type: 'err', text: 'New password and confirmation do not match.' });
      return;
    }

    setSaving(true);
    try {
      const res = await api.changePassword({ currentPassword, newPassword, confirmPassword });
      if (!res.success) {
        setNotice({ type: 'err', text: res.error || 'Failed to change password.' });
        return;
      }
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setNotice({ type: 'ok', text: res.message || 'Password updated and previous sessions signed out.' });
      await loadAccountData();
    } catch (err: any) {
      setNotice({ type: 'err', text: err?.message || 'Failed to update password.' });
    } finally {
      setSaving(false);
    }
  };

  const handleRevokeSession = async (sessionId: string, isCurrent: boolean) => {
    setNotice(null);
    try {
      const res = await api.revokeSession(sessionId);
      if (!res.success) {
        setNotice({ type: 'err', text: res.error || 'Failed to revoke session.' });
        return;
      }
      if (isCurrent) {
        onSignedOut?.();
        return;
      }
      setSessions((prev) => prev.filter((s) => s.id !== sessionId));
      setNotice({ type: 'ok', text: 'Session signed out.' });
    } catch (err: any) {
      setNotice({ type: 'err', text: err?.message || 'Unable to revoke session.' });
    }
  };

  const handleLogoutAll = async () => {
    if (!window.confirm('Sign out all devices including this session?')) return;
    await api.logoutAllSessions();
    onSignedOut?.();
  };

  const handleCreateWorkspace = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newWsName.trim()) return;
    setNotice(null);
    setSaving(true);
    try {
      const res = await api.createWorkspace({ name: newWsName.trim() });
      if (!res.success) {
        setNotice({ type: 'err', text: res.error || 'Failed to create workspace.' });
        return;
      }
      setNewWsName('');
      setNotice({ type: 'ok', text: `Created workspace "${res.workspace?.name}".` });
      await loadAccountData();
    } catch (err: any) {
      setNotice({ type: 'err', text: err?.message || 'Failed to create workspace.' });
    } finally {
      setSaving(false);
    }
  };

  const handleSwitchWorkspace = async (wsId: string) => {
    setNotice(null);
    setSaving(true);
    try {
      const res = await api.switchWorkspace(wsId);
      if (!res.success) {
        setNotice({ type: 'err', text: res.error || 'Failed to switch workspace.' });
        return;
      }
      setNotice({ type: 'ok', text: `Switched active workspace to ${res.user?.workspaceName || wsId}.` });
      await loadAccountData();
      onWorkspaceSwitched?.();
    } catch (err: any) {
      setNotice({ type: 'err', text: err?.message || 'Failed to switch workspace.' });
    } finally {
      setSaving(false);
    }
  };

  const handleAddMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user?.workspaceId || !inviteIdentifier.trim()) return;
    setNotice(null);
    setSaving(true);
    try {
      const clean = inviteIdentifier.trim().toLowerCase();
      const res = await api.addWorkspaceMember(user.workspaceId, {
        ...(clean.includes('@') ? { email: clean } : { username: clean }),
        role: inviteRole
      });
      if (!res.success) {
        setNotice({ type: 'err', text: res.error || 'Failed to add member.' });
        return;
      }
      setInviteIdentifier('');
      setNotice({ type: 'ok', text: 'Workspace member added.' });
      await loadAccountData();
    } catch (err: any) {
      setNotice({ type: 'err', text: err?.message || 'Failed to add member.' });
    } finally {
      setSaving(false);
    }
  };

  const handleRoleChange = async (memberId: string, role: string) => {
    if (!user?.workspaceId) return;
    setNotice(null);
    try {
      const res = await api.updateWorkspaceMember(user.workspaceId, memberId, { role });
      if (!res.success) {
        setNotice({ type: 'err', text: res.error || 'Could not update role.' });
        return;
      }
      setNotice({ type: 'ok', text: 'Member role updated.' });
      await loadAccountData();
    } catch (err: any) {
      setNotice({ type: 'err', text: err?.message || 'Could not update role.' });
    }
  };

  const handleRemoveMember = async (memberId: string) => {
    if (!user?.workspaceId) return;
    if (!window.confirm('Remove this member from the workspace?')) return;
    setNotice(null);
    try {
      const res = await api.removeWorkspaceMember(user.workspaceId, memberId);
      if (!res.success) {
        setNotice({ type: 'err', text: res.error || 'Could not remove member.' });
        return;
      }
      setNotice({ type: 'ok', text: 'Member removed from workspace.' });
      await loadAccountData();
    } catch (err: any) {
      setNotice({ type: 'err', text: err?.message || 'Could not remove member.' });
    }
  };

  if (loading) {
    return (
      <div className="p-8 flex items-center justify-center text-xs text-slate-500 gap-2">
        <Loader2 className="w-4 h-4 animate-spin text-indigo-600" />
        <span>Loading account settings...</span>
      </div>
    );
  }

  const canManageTeam = ['owner', 'admin'].includes(user?.role);

  return (
    <div className="p-4 md:p-8 max-w-5xl mx-auto space-y-6">
      {/* Top Tabs */}
      <div className="flex flex-wrap items-center gap-2 bg-white border border-slate-200/80 rounded-2xl p-1.5 shadow-2xs">
        {[
          { id: 'profile', label: 'Profile', icon: User },
          { id: 'password', label: 'Change Password', icon: KeyRound },
          { id: 'sessions', label: 'Active Sessions', icon: Monitor },
          { id: 'workspace', label: 'Workspace & Team', icon: Users }
        ].map((tab) => {
          const Icon = tab.icon;
          const active = section === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setNotice(null);
                setSection(tab.id as AccountSectionTab);
              }}
              className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-semibold transition ${
                active
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {notice && (
        <div
          role={notice.type === 'err' ? 'alert' : 'status'}
          className={`flex items-center gap-2.5 px-4 py-3 rounded-xl text-xs font-medium border ${
            notice.type === 'ok'
              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
              : 'bg-rose-50 text-rose-700 border-rose-200'
          }`}
        >
          {notice.type === 'ok' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
          )}
          <span>{notice.text}</span>
        </div>
      )}

      {/* PROFILE */}
      {section === 'profile' && user && (
        <div className="bg-white border border-slate-200/80 rounded-2xl p-6 shadow-2xs space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4 pb-5 border-b border-slate-100">
            <div>
              <h3 className="text-base font-bold text-slate-900">Account Profile</h3>
              <p className="text-xs text-slate-500 mt-0.5">Manage your personal details and active workspace role.</p>
            </div>
            <div className="flex items-center gap-2">
              <span className="px-2.5 py-1 rounded-full text-[11px] font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200 capitalize">
                Role: {user.role}
              </span>
              {user.isSuperAdmin && (
                <span className="px-2.5 py-1 rounded-full text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-200">
                  Global Admin
                </span>
              )}
              {user.emailVerified && (
                <span className="px-2.5 py-1 rounded-full text-[11px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                  Verified Email
                </span>
              )}
            </div>
          </div>

          <form onSubmit={handleSaveProfile} className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">Full Name</label>
              <input
                type="text"
                required
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                className="w-full rounded-xl border border-slate-200 px-3.5 py-2.5 text-sm text-slate-900 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">Email Address</label>
              <input
                type="email"
                disabled
                value={user.email || user.username || ''}
                className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-500"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">Timezone</label>
              <input
                type="text"
                value={timezone}
                onChange={(e) => setTimezone(e.target.value)}
                placeholder="UTC"
                className="w-full rounded-xl border border-slate-200 px-3.5 py-2.5 text-sm text-slate-900 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">Active Workspace</label>
              <input
                type="text"
                disabled
                value={user.workspaceName || user.workspaceId}
                className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-500"
              />
            </div>

            <div className="sm:col-span-2 pt-2 flex justify-end">
              <button
                type="submit"
                disabled={saving}
                className="px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-semibold transition"
              >
                {saving ? 'Saving...' : 'Save Profile'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* CHANGE USERNAME (admin login name) */}
      {section === 'password' && (
        <div className="bg-white border border-slate-200/80 rounded-2xl p-6 shadow-2xs max-w-xl mb-5">
          <div className="mb-5 pb-4 border-b border-slate-100">
            <h3 className="text-base font-bold text-slate-900">Change Username</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Current username: <span className="font-semibold text-slate-700">{user?.username || '-'}</span>. After changing it, sign in with the new username.
            </p>
          </div>
          <form onSubmit={handleChangeUsername} className="space-y-4">
            <div>
              <label htmlFor="acc-new-username" className="block text-xs font-semibold text-slate-700 mb-1.5">New Username</label>
              <input
                id="acc-new-username"
                type="text"
                value={newUsername}
                onChange={(e) => setNewUsername(e.target.value)}
                autoComplete="username"
                className="w-full rounded-xl border border-slate-200 px-3.5 py-2.5 text-xs text-slate-900"
              />
            </div>
            <PasswordStrengthField
              id="acc-username-current-pw"
              label="Current Password"
              value={usernamePassword}
              onChange={setUsernamePassword}
              autoComplete="current-password"
            />
            <button
              type="submit"
              disabled={saving}
              className="px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-semibold transition"
            >
              {saving ? 'Updating...' : 'Update Username'}
            </button>
          </form>
        </div>
      )}

      {/* CHANGE PASSWORD */}
      {section === 'password' && (
        <div className="bg-white border border-slate-200/80 rounded-2xl p-6 shadow-2xs max-w-xl">
          <div className="mb-5 pb-4 border-b border-slate-100">
            <h3 className="text-base font-bold text-slate-900">Change Password</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Updating your password rotates your active session and invalidates all other logged-in sessions.
            </p>
          </div>

          <form onSubmit={handleChangePassword} className="space-y-4">
            <PasswordStrengthField
              id="acc-current-pw"
              label="Current Password"
              value={currentPassword}
              onChange={setCurrentPassword}
              autoComplete="current-password"
            />
            <PasswordStrengthField
              id="acc-new-pw"
              label="New Password"
              value={newPassword}
              onChange={setNewPassword}
              autoComplete="new-password"
              showStrength
            />
            <PasswordStrengthField
              id="acc-confirm-pw"
              label="Confirm New Password"
              value={confirmPassword}
              onChange={setConfirmPassword}
              autoComplete="new-password"
              error={confirmPassword && newPassword !== confirmPassword ? 'Passwords do not match' : undefined}
            />

            <button
              type="submit"
              disabled={saving}
              className="px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-semibold transition"
            >
              {saving ? 'Updating...' : 'Update Password'}
            </button>
          </form>
        </div>
      )}

      {/* ACTIVE SESSIONS */}
      {section === 'sessions' && (
        <div className="bg-white border border-slate-200/80 rounded-2xl p-6 shadow-2xs space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-100">
            <div>
              <h3 className="text-base font-bold text-slate-900">Active Sessions</h3>
              <p className="text-xs text-slate-500 mt-0.5">Review and revoke signed-in browsers or devices.</p>
            </div>
            <button
              type="button"
              onClick={handleLogoutAll}
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-100 text-xs font-semibold transition"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Sign Out All Devices</span>
            </button>
          </div>

          <div className="divide-y divide-slate-100">
            {sessions.length === 0 ? (
              <p className="py-6 text-center text-xs text-slate-400">No active sessions found.</p>
            ) : (
              sessions.map((s) => (
                <div key={s.id} className="py-3.5 flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-semibold text-slate-900">{s.workspace_name || 'Workspace Session'}</span>
                      {s.isCurrent && (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                          Current Session
                        </span>
                      )}
                      {s.remember_me && (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200">
                          Persistent (Remember Me)
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-slate-500 truncate max-w-xl">
                      IP: {s.ip_address || 'unknown'} · {s.user_agent || 'Browser session'}
                    </p>
                    <p className="text-[10px] text-slate-400">
                      Last active: {new Date(s.last_seen_at || s.created_at).toLocaleString()} · Expires: {new Date(s.expires_at).toLocaleDateString()}
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={() => handleRevokeSession(s.id, s.isCurrent)}
                    className="px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-medium text-slate-600 hover:text-rose-600 hover:border-rose-200 hover:bg-rose-50 transition"
                  >
                    {s.isCurrent ? 'Sign Out' : 'Revoke'}
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* WORKSPACE & TEAM */}
      {section === 'workspace' && user && (
        <div className="space-y-6">
          {/* Switch / Create Workspace */}
          <div className="bg-white border border-slate-200/80 rounded-2xl p-6 shadow-2xs space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-100">
              <div>
                <h3 className="text-base font-bold text-slate-900">Your Workspaces</h3>
                <p className="text-xs text-slate-500 mt-0.5">Each workspace isolates channels, posts, analytics, CRM leads, and credentials.</p>
              </div>
              <form onSubmit={handleCreateWorkspace} className="flex gap-2">
                <input
                  type="text"
                  value={newWsName}
                  onChange={(e) => setNewWsName(e.target.value)}
                  placeholder="New workspace name"
                  className="rounded-xl border border-slate-200 px-3 py-1.5 text-xs text-slate-900"
                />
                <button
                  type="submit"
                  disabled={saving || !newWsName.trim()}
                  className="flex items-center gap-1 px-3 py-1.5 rounded-xl bg-indigo-600 text-white text-xs font-semibold hover:bg-indigo-700 disabled:opacity-50"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Create</span>
                </button>
              </form>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {workspaces.map((ws) => {
                const active = ws.id === user.workspaceId;
                return (
                  <div
                    key={ws.id}
                    className={`p-3.5 rounded-xl border flex items-center justify-between gap-3 ${
                      active ? 'border-indigo-300 bg-indigo-50/40' : 'border-slate-200 bg-white'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <Building2 className={`w-4 h-4 shrink-0 ${active ? 'text-indigo-600' : 'text-slate-400'}`} />
                      <div className="min-w-0">
                        <p className="text-xs font-bold text-slate-900 truncate">{ws.name}</p>
                        <p className="text-[11px] text-slate-500 capitalize">Role: {ws.role_name}</p>
                      </div>
                    </div>
                    {active ? (
                      <span className="px-2.5 py-1 rounded-full text-[10px] font-semibold bg-indigo-100 text-indigo-700">
                        Active
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => handleSwitchWorkspace(ws.id)}
                        className="flex items-center gap-1 px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                      >
                        <ArrowRightLeft className="w-3 h-3" />
                        <span>Switch</span>
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Team Members */}
          <div className="bg-white border border-slate-200/80 rounded-2xl p-6 shadow-2xs space-y-4">
            <div className="pb-3 border-b border-slate-100">
              <h3 className="text-base font-bold text-slate-900">Workspace Members & Roles</h3>
              <p className="text-xs text-slate-500 mt-0.5">Manage Owner, Admin, and Member access inside this workspace.</p>
            </div>

            {canManageTeam && (
              <form onSubmit={handleAddMember} className="flex flex-wrap gap-2">
                <input
                  type="text"
                  value={inviteIdentifier}
                  onChange={(e) => setInviteIdentifier(e.target.value)}
                  placeholder="Registered user email or username"
                  className="flex-1 min-w-[220px] rounded-xl border border-slate-200 px-3.5 py-2 text-xs text-slate-900"
                />
                <select
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value as any)}
                  className="rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-700 bg-white"
                >
                  <option value="member">Workspace Member</option>
                  <option value="admin">Workspace Admin</option>
                  <option value="viewer">Viewer (Read-only)</option>
                </select>
                <button
                  type="submit"
                  disabled={saving || !inviteIdentifier.trim()}
                  className="px-4 py-2 rounded-xl bg-indigo-600 text-white text-xs font-semibold hover:bg-indigo-700 disabled:opacity-50"
                >
                  Add Member
                </button>
              </form>
            )}

            <div className="divide-y divide-slate-100">
              {members.map((m) => (
                <div key={m.id} className="py-3 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="text-xs font-semibold text-slate-900">
                      {m.display_name} <span className="text-slate-400 font-normal">({m.email || m.username})</span>
                    </p>
                    <p className="text-[11px] text-slate-500 capitalize">Status: {m.status}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    {canManageTeam ? (
                      <>
                        <select
                          value={m.role_name}
                          onChange={(e) => handleRoleChange(m.id, e.target.value)}
                          className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs text-slate-700 bg-white capitalize"
                        >
                          {user.role === 'owner' && <option value="owner">Owner</option>}
                          <option value="admin">Admin</option>
                          <option value="member">Member</option>
                          <option value="operator">Operator</option>
                          <option value="viewer">Viewer</option>
                        </select>
                        <button
                          type="button"
                          onClick={() => handleRemoveMember(m.id)}
                          className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition"
                          title="Remove member"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </>
                    ) : (
                      <span className="px-2.5 py-1 rounded-full text-[11px] font-semibold bg-slate-100 text-slate-700 capitalize">
                        {m.role_name}
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Security Audit Logs (Admin/Owner only) */}
          {canManageTeam && auditLogs.length > 0 && (
            <div className="bg-white border border-slate-200/80 rounded-2xl p-6 shadow-2xs space-y-3">
              <div className="flex items-center gap-2 pb-3 border-b border-slate-100">
                <ShieldAlert className="w-4 h-4 text-indigo-600" />
                <h3 className="text-sm font-bold text-slate-900">Recent Authentication Audit Log</h3>
              </div>
              <div className="max-h-60 overflow-y-auto divide-y divide-slate-100 text-xs">
                {auditLogs.map((log) => (
                  <div key={log.id} className="py-2 flex items-center justify-between gap-2">
                    <div>
                      <span className="font-semibold text-slate-800">{log.event_type}</span>
                      {log.email_masked && <span className="text-slate-500 ml-2">({log.email_masked})</span>}
                      <span className="text-slate-400 ml-2">{log.ip_address}</span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className={`px-2 py-0.5 rounded text-[10px] font-semibold ${
                        log.status === 'success' ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'
                      }`}>
                        {log.status}
                      </span>
                      <span className="text-[10px] text-slate-400">{new Date(log.created_at).toLocaleString()}</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
