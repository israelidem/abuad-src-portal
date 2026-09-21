/**
 * Form field primitives.
 *
 * `Field` owns the label, the required asterisk, the error message and the
 * wiring between them (`htmlFor`, `aria-describedby`, `aria-invalid`), because
 * that wiring was applied inconsistently — Signup and Profile set
 * `aria-invalid`, NewTicket did not; some error messages were tied to their
 * input, most were not.
 *
 * `inputClasses` is the shared class string for `<input>`, `<select>` and
 * `<textarea>`, and it is the fix for the two forms (Signup, Profile) whose
 * inputs had no dark-mode variants at all — light text on a light field in
 * dark mode. Every field now gets the same brand-green focus ring and the
 * same dark surface.
 */

export function inputClasses({ invalid = false } = {}) {
  return [
    'w-full min-h-11 rounded-lg border bg-white px-3 py-2.5 text-sm transition-colors',
    'placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-offset-0',
    'dark:bg-slate-950 dark:text-slate-100 dark:placeholder-slate-500',
    invalid
      ? 'border-red-300 focus:border-red-500 focus:ring-red-500/40 dark:border-red-800'
      : 'border-slate-300 hover:border-slate-400 focus:border-brand focus:ring-brand/30 dark:border-slate-700 dark:hover:border-slate-600',
  ].join(' ');
}

/**
 * Label + control wrapper.
 *
 * Pass the control as children; it must carry `id={htmlFor}` so the label
 * points at it. When `error` is set the wrapper renders the message with the
 * id the control should reference via `aria-describedby={`${htmlFor}-error`}`.
 */
export function Field({ label, htmlFor, required = false, error, hint, children, className = '' }) {
  return (
    <div className={className}>
      <label htmlFor={htmlFor} className="mb-1 block text-sm font-medium text-slate-700 dark:text-slate-300">
        {label}
        {required && <span className="text-red-500"> *</span>}
      </label>
      {children}
      {hint && !error && (
        <p id={`${htmlFor}-hint`} className="mt-1 text-xs text-slate-500 dark:text-slate-400">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${htmlFor}-error`} className="mt-1 text-xs text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
    </div>
  );
}
