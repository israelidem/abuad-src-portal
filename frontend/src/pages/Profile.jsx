/**
 * Profile settings.
 *
 * Email and role are read-only here: email changes go through Supabase's
 * verification flow, and role is assigned by an administrator.
 */

import { useState } from 'react';
import { Check, Mail, Shield, Compass, Trash2 } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { useToast } from '../context/ToastContext.jsx';
import { Spinner } from '../components/Spinner.jsx';
import RoleBadge from '../components/RoleBadge.jsx';
import NotificationSettings from '../components/NotificationSettings.jsx';
import { replayTour } from '../lib/tour.js';
import { roleLabel } from '../lib/roles.js';


const FIELDS = [
  { name: 'fullName', label: 'Full name', required: true },
  { name: 'matricNumber', label: 'Matriculation number' },
  { name: 'faculty', label: 'Faculty' },
  { name: 'department', label: 'Department' },
];

/*
 * Deliberately more formal than the shared ROLE_LABELS in lib/roles.js:
 * this is the account holder reading their own profile, not a badge in a
 * dense list. `roleLabel` is the fallback, so a role added to the hierarchy
 * shows as "Super Admin" rather than the raw enum.
 */
const ROLE_LABELS = {
  STUDENT: 'Student',
  REP: 'SRC Rep',
  ADMIN: 'Administrator',
  SUPER_ADMIN: 'Super Administrator',
  DEV: 'Developer',
};


export default function Profile() {
  const { profile, user, updateProfile, deleteAccount } = useAuth();
  const toast = useToast();

  const [form, setForm] = useState({
    fullName: profile?.fullName ?? '',
    matricNumber: profile?.matricNumber ?? '',
    faculty: profile?.faculty ?? '',
    department: profile?.department ?? '',
  });
  const [fieldErrors, setFieldErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const update = (field) => (event) => {
    setForm((prev) => ({ ...prev, [field]: event.target.value }));
    setFieldErrors((prev) => (prev[field] ? { ...prev, [field]: undefined } : prev));
  };

  const handleDeleteAccount = async () => {
    const first = window.confirm(
      'Delete your account permanently? Your profile and sign-in will be removed. Historical reports and moderation/audit records will be retained in anonymised form.'
    );
    if (!first) return;

    const phrase = window.prompt('Type DELETE MY ACCOUNT to confirm.');
    if (phrase !== 'DELETE MY ACCOUNT') {
      toast.info('Account deletion cancelled.');
      return;
    }

    setDeleting(true);
    try {
      await deleteAccount();
      window.location.assign('/');
    } catch (err) {
      toast.error(err.displayMessage ?? err.message);
      setDeleting(false);
    }
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setFieldErrors({});
    setSaving(true);

    try {
      await updateProfile(form);
      toast.success('Profile updated.');
    } catch (err) {
      toast.error(err.message);
      setFieldErrors(err.fieldErrors ?? {});
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mx-auto max-w-xl py-4">
      <h1 className="mb-1 text-2xl font-semibold text-slate-900 dark:text-white">Your profile</h1>
      <p className="mb-6 text-sm text-slate-600 dark:text-slate-400">
        Keeping this current helps the SRC route your reports correctly.
      </p>

      <div className="mb-4 space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm dark:border-slate-800 dark:bg-slate-900">
        <p className="flex items-center gap-2 text-slate-600 dark:text-slate-400">
          <Mail size={15} className="text-slate-400 dark:text-slate-500" />
          {user?.email}
          <span className="text-xs text-slate-400 dark:text-slate-500">(cannot be changed here)</span>
        </p>
        <p className="flex items-center gap-2 text-slate-600 dark:text-slate-400">
          <Shield size={15} className="text-slate-400 dark:text-slate-500" />
          {ROLE_LABELS[profile?.role] ?? roleLabel(profile?.role)}
          {/* The badge on the owner's own profile, so an admin can see the
              mark other users see beside their name. Nothing renders for a
              student, keeping the row unchanged for most accounts. */}
          <RoleBadge role={profile?.role} size={15} />
        </p>

      </div>

      <form
        onSubmit={handleSubmit}
        className="space-y-4 rounded-xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900"
        noValidate
      >
        {FIELDS.map(({ name, label, required }) => (
          <div key={name}>
            <label htmlFor={name} className="mb-1 block text-sm font-medium text-slate-700 dark:text-slate-300">
              {label}
              {required && <span className="text-red-500"> *</span>}
            </label>
            <input
              id={name}
              type="text"
              value={form[name]}
              onChange={update(name)}
              required={required}
              aria-invalid={Boolean(fieldErrors[name])}
              className={`w-full rounded-lg border px-3 py-2 text-sm focus:outline-none focus:ring-1 ${
                fieldErrors[name]
                  ? 'border-red-300 focus:border-red-500 focus:ring-red-500'
                  : 'border-slate-300 focus:border-[#006633] focus:ring-[#006633]'
              }`}
            />
            {fieldErrors[name] && (
              <p className="mt-1 text-xs text-red-600 dark:text-red-400">{fieldErrors[name]}</p>
            )}
          </div>
        ))}

        <div className="flex justify-end border-t border-slate-100 pt-4 dark:border-slate-800">
          <button
            type="submit"
            disabled={saving}
            className="flex items-center gap-2 rounded-lg bg-[#006633] px-5 py-2 text-sm font-semibold text-white hover:brightness-110 disabled:opacity-60"
          >
            {saving ? <Spinner size="sm" /> : <Check size={15} />}
            Save changes
          </button>
        </div>
      </form>

      {/* Outside the form — this toggle saves itself, and nesting it
          would make "Save changes" look responsible for it. */}
      <div className="mt-6">
        <NotificationSettings />
      </div>

      {profile?.role === 'STUDENT' && (
        <section className="mt-6 rounded-xl border border-red-200 bg-red-50 p-5 dark:border-red-900/60 dark:bg-red-950/20">
          <div className="flex items-start gap-3">
            <Trash2 size={18} className="mt-0.5 shrink-0 text-red-700 dark:text-red-400" />
            <div className="min-w-0 flex-1">
              <h2 className="font-semibold text-red-900 dark:text-red-200">Delete account</h2>
              <p className="mt-1 text-sm leading-relaxed text-red-800 dark:text-red-300">
                Permanently remove your personal profile and sign-in. Reports, comments, and audit records required for portal traceability remain anonymised.
              </p>
              <button
                type="button"
                onClick={handleDeleteAccount}
                disabled={deleting}
                className="mt-4 flex min-h-11 items-center gap-2 rounded-lg border border-red-300 bg-white px-4 text-sm font-semibold text-red-700 hover:bg-red-100 disabled:opacity-50 dark:border-red-800 dark:bg-red-950/40 dark:text-red-300 dark:hover:bg-red-950/70"
              >
                {deleting ? <Spinner size="sm" /> : <Trash2 size={15} />}
                Permanently delete my account
              </button>
            </div>
          </div>
        </section>
      )}

      {/*
        Replay the walkthrough.

        Here rather than in the header because it is a once-in-a-while action, and
        this is where a user already comes to change how the portal behaves for
        them. Reloads rather than triggering the tour in place: the tour measures
        the elements it points at as they are on mount, so restarting it from a
        settings page would highlight navigation the user is not looking at.
      */}
      <div className="mt-6 rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <h2 className="font-semibold text-slate-900 dark:text-white">Getting started</h2>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Replay the short tour that points out where things are.
        </p>
        <button
          type="button"
          onClick={() => {
            replayTour();
            window.location.assign('/dashboard');
          }}
          className="mt-3 flex min-h-11 items-center gap-2 rounded-lg border border-slate-300 px-4 text-sm font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
        >
          <Compass size={15} />
          Show me around again
        </button>
      </div>
    </div>
  );
}
