import { useState } from 'react';
import { UserPlus, ShieldCheck, Ban, CheckCircle2, AlertCircle } from 'lucide-react';
import type { StaffInvite, WorkspaceMember } from '../types';

interface StaffPanelProps {
  isOwner: boolean;
  currentUid: string;
  members: WorkspaceMember[];
  invites: StaffInvite[];
  onInviteStaff: (email: string, name: string) => Promise<void>;
  onRevokeInvite: (inviteId: string) => Promise<void>;
  onToggleMemberActive: (memberId: string, active: boolean) => Promise<void>;
}

export function StaffPanel({
  isOwner,
  currentUid,
  members,
  invites,
  onInviteStaff,
  onRevokeInvite,
  onToggleMemberActive,
}: StaffPanelProps) {
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [inviting, setInviting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [successMsg, setSuccessMsg] = useState('');

  const handleInvite = async () => {
    setErrorMsg('');
    setSuccessMsg('');
    if (!email.trim() || !email.includes('@') || !name.trim()) {
      setErrorMsg('Enter both the staff member’s Google email address and full name.');
      return;
    }
    setInviting(true);
    try {
      await onInviteStaff(email.trim().toLowerCase(), name.trim());
      setSuccessMsg(`Invite created for ${email.trim().toLowerCase()}. When they sign in with Google, they join automatically.`);
      setEmail('');
      setName('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to invite staff member.');
    } finally {
      setInviting(false);
    }
  };

  return (
    <div className="space-y-6">
      {isOwner && (
        <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">Invite Staff Member</h2>
            <p className="text-sm text-slate-500">
              Add staff by their Google email so they can log in, answer shared SMS, and place calls using your cloned voice.
            </p>
          </div>

          {errorMsg && (
            <div className="flex items-center gap-2 text-sm text-red-700">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}
          {successMsg && (
            <div className="flex items-center gap-2 text-sm text-emerald-700">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{successMsg}</span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Staff name (e.g. Jordan Lee)"
              className="h-10 px-3 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
            />
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="staff@yourcompany.com"
              className="h-10 px-3 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
            />
            <button
              type="button"
              onClick={handleInvite}
              disabled={inviting}
              className="h-10 px-4 inline-flex items-center justify-center gap-2 text-sm font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
            >
              <UserPlus className="w-4 h-4" />
              {inviting ? 'Inviting...' : 'Authorize Staff Email'}
            </button>
          </div>
        </section>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="p-4 sm:px-6 border-b border-slate-200">
            <h3 className="text-base font-semibold text-slate-900">Active Team Seats ({members.length})</h3>
          </div>
          <div className="divide-y divide-slate-100">
            {members.map((m) => (
              <div key={m.id} className="p-4 sm:px-6 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-slate-900 truncate">{m.displayName}</span>
                    <span className="text-xs text-slate-500">· {m.role}</span>
                  </div>
                  <p className="text-xs text-slate-500 truncate">{m.email}</p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span
                    className={`inline-flex items-center gap-1 text-xs font-medium ${
                      m.active ? 'text-emerald-700' : 'text-slate-400'
                    }`}
                  >
                    <ShieldCheck className="w-3.5 h-3.5" />
                    {m.active ? 'Active' : 'Suspended'}
                  </span>
                  {isOwner && m.uid !== currentUid && (
                    <button
                      type="button"
                      onClick={() => onToggleMemberActive(m.id, !m.active)}
                      className="h-8 px-2.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md whitespace-nowrap"
                    >
                      {m.active ? 'Suspend' : 'Restore'}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>

        {isOwner && (
          <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="p-4 sm:px-6 border-b border-slate-200">
              <h3 className="text-base font-semibold text-slate-900">Pending & Past Invites ({invites.length})</h3>
            </div>
            {invites.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500">
                No staff invitations yet. Add an email above to grant staff access.
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {invites.map((inv) => (
                  <div key={inv.id} className="p-4 sm:px-6 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-slate-900 truncate">{inv.name}</p>
                      <p className="text-xs text-slate-500 truncate">
                        {inv.email} · {inv.status}
                      </p>
                    </div>
                    {inv.status === 'pending' && (
                      <button
                        type="button"
                        onClick={() => onRevokeInvite(inv.id)}
                        className="h-8 px-2.5 inline-flex items-center gap-1 text-xs font-medium text-red-700 bg-red-50 hover:bg-red-100 rounded-md whitespace-nowrap shrink-0"
                      >
                        <Ban className="w-3 h-3" />
                        Revoke
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
