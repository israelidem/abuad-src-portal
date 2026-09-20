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
import RoleBadge from '../components/RoleBadge.jsx';
import NotificationSettings from '../components/NotificationSettings.jsx';
import { Button, Card, ConfirmDialog, Field, inputClasses } from '../components/ui';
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
  const [confirmOpen, setConfirmOpen] = useState(false);

  const update = (field) => (event) => {
    setForm((prev) => ({ ...prev, [field]: event.target.value }));
    setFieldErrors((prev) => (prev[field] ? { ...prev, [field]: undefined } : prev));
  };

  const handleDeleteAccount = async () => {
    try {
      await deleteAccount();
      window.location.assign('/');
    } catch (err) {
      toast.error(err.displayMessage ?? err.message);
      throw err; // keep the dialog open so the user can retry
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
          <Mail size={15} className="text-slate-400 dark:text-slate-500" aria-hidden="true" />
          {user?.email}
          <span className="text-xs text-slate-400 dark:text-slate-500">(cannot be changed here)</span>
        </p>
        <p className="flex items-center gap-2 text-slate-600 dark:text-slate-400">
          <Shield size={15} className="text-slate-400 dark:text-slate-500" aria-hidden="true" />
          {ROLE_LABELS[profile?.role] ?? roleLabel(profile?.role)}
          {/* The badge on the owner's own profile, so an admin can see the
              mark other users see beside their name. Nothing renders for a
              student, keeping the row unchanged for most accounts. */}
          <RoleBadge role={profile?.role} size={15} />
        </p>

      </div>

      <Card as="form" onSubmit={handleSubmit} className="space-y-4 shadow-sm" noValidate>
        {FIELDS.map(({ name, label, required }) => (
          <Field key={name} label={label} htmlFor={name} required={required} error={fieldErrors[name]}>
            <input
              id={name}
              type="text"
              value={form[name]}
              onChange={update(name)}
              required={required}
              aria-invalid={Boolean(fieldErrors[name])}
              aria-describedby={fieldErrors[name] ? `${name}-error` : undefined}
              className={inputClasses({ invalid: Boolean(fieldErrors[name]) })}
            />
          </Field>
        ))}

        <div className="flex justify-end border-t border-slate-100 pt-4 dark:border-slate-800">
          <Button type="submit" loading={saving}>
            {!saving && <Check size={15} />}
            Save changes
          </Button>
        </div>
      </Card>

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
              <Button
                type="button"
                variant="danger"
                onClick={() => setConfirmOpen(true)}
                className="mt-4"
              >
                <Trash2 size={15} />
                Permanently delete my account
              </Button>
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
      <Card padding="md" className="mt-6">
        <h2 className="font-semibold text-slate-900 dark:text-white">Getting started</h2>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Replay the short tour that points out where things are.
        </p>
        <Button
          type="button"
          variant="secondary"
          onClick={() => {
            replayTour();
            window.location.assign('/dashboard');
          }}
          className="mt-3"
        >
          <Compass size={15} />
          Show me around again
        </Button>
      </Card>

      <ConfirmDialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={handleDeleteAccount}
        title="Delete your account?"
        description="Your profile and sign-in will be removed. Historical reports and moderation/audit records are retained in anonymised form. This cannot be undone."
        confirmLabel="Delete my account"
        confirmPhrase="DELETE MY ACCOUNT"
      />
    </div>
  );
}
