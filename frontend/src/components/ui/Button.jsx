/**
 * The one button.
 *
 * Every page used to re-declare its buttons inline, which is how the portal
 * ended up with a forest-green primary on most pages, a `bg-blue-600` primary
 * on Announcements and UserManagement, and a `bg-slate-800` primary on the user
 * search — three different "main action" colours for the same job. This
 * centralises the variants so a primary action is brand green everywhere, and
 * so hover, disabled, focus and the busy spinner behave identically.
 *
 * Variants:
 *   primary    brand green, white text — the main action on a view
 *   secondary  bordered, neutral — the "cancel"/"back" partner
 *   danger     red — destructive actions (delete, deactivate)
 *   ghost      no chrome until hover — dense toolbars and inline actions
 *
 * `loading` shows a spinner and disables the button, so a caller never has to
 * wire both by hand (and can't forget the `disabled`).
 */

import { Spinner } from '../Spinner.jsx';

const BASE =
  'inline-flex select-none items-center justify-center gap-2 rounded-lg font-semibold transition-[transform,background-color,box-shadow,border-color,color] duration-150 ease-out focus-ring active:translate-y-px disabled:cursor-not-allowed disabled:opacity-60 disabled:active:translate-y-0';

const VARIANTS = {
  primary:
    'bg-brand text-white shadow-e1 hover:bg-brand-hover hover:shadow-e2 disabled:shadow-none',
  secondary:
    'border border-slate-300 bg-white text-slate-700 shadow-e1 hover:bg-slate-50 hover:shadow-e2 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800',
  danger:
    'border border-red-300 bg-white text-red-700 shadow-e1 hover:bg-red-50 hover:shadow-e2 dark:border-red-800 dark:bg-red-950/40 dark:text-red-300 dark:hover:bg-red-950/70',
  ghost:
    'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white',
};

const SIZES = {
  sm: 'min-h-9 px-3 py-1.5 text-xs',
  md: 'min-h-11 px-4 py-2 text-sm',
  lg: 'min-h-11 w-full px-4 py-2.5 text-sm',
};

export default function Button({
  variant = 'primary',
  size = 'md',
  loading = false,
  disabled = false,
  type = 'button',
  className = '',
  children,
  ...props
}) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      className={`${BASE} ${VARIANTS[variant]} ${SIZES[size]} ${className}`}
      {...props}
    >
      {loading && <Spinner size="sm" />}
      {children}
    </button>
  );
}
