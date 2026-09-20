/**
 * Inline alert.
 *
 * Only Moderation had a proper inline `role="alert"` error block; other pages
 * either failed silently (AdminDashboard's stats) or relied on a transient
 * toast a user could miss. This is the shared block for page-level state that
 * should stay on screen.
 */

import { AlertCircle, CheckCircle2, Info, AlertTriangle } from 'lucide-react';

const TONES = {
  error: {
    Icon: AlertCircle,
    className:
      'border-red-200 bg-red-50 text-red-800 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-300',
    role: 'alert',
  },
  success: {
    Icon: CheckCircle2,
    className:
      'border-green-200 bg-green-50 text-green-800 dark:border-green-900/50 dark:bg-green-950/40 dark:text-green-300',
    role: 'status',
  },
  warning: {
    Icon: AlertTriangle,
    className:
      'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200',
    role: 'status',
  },
  info: {
    Icon: Info,
    className:
      'border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-300',
    role: 'status',
  },
};

export default function Alert({ tone = 'error', children, className = '' }) {
  const { Icon, className: toneClass, role } = TONES[tone] ?? TONES.error;
  return (
    <div
      role={role}
      className={`flex items-start gap-2 rounded-lg border p-3 text-sm ${toneClass} ${className}`}
    >
      <Icon size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0">{children}</span>
    </div>
  );
}
