/**
 * Card surface.
 *
 * The card chrome — `rounded-xl border border-slate-200 bg-white dark:...` —
 * was pasted onto every panel in the app, which is why padding drifted
 * between `p-4`, `p-5` and `p-6` for cards doing the same job. This fixes the
 * chrome in one place and defaults the padding to `p-6`, with `padding`
 * available for the genuinely different cases (a dense tile, a table wrapper
 * that pads its own cells).
 */

const PADDING = {
  none: '',
  sm: 'p-4',
  md: 'p-5',
  lg: 'p-6',
};

export default function Card({ as: Tag = 'div', padding = 'lg', className = '', children, ...props }) {
  return (
    <Tag
      className={`rounded-xl border border-slate-200/80 bg-white shadow-e1 dark:border-slate-800 dark:bg-slate-900 ${PADDING[padding]} ${className}`}
      {...props}
    >
      {children}
    </Tag>
  );
}
