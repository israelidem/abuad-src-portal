/**
 * The DEV Command Center's design primitives.
 *
 * WHY THESE ARE NOT THE PORTAL'S EXISTING COMPONENTS
 * ------------------------------------------------------------
 * The console is consistent with the portal — same Tailwind tokens, same slate
 * palette, same forest-green accent, same dark-mode conventions, same
 * `min-h-11` touch targets — but it is not built from the same components,
 * because it is showing a different kind of thing.
 *
 * The portal renders prose written by people: a report, a comment, an
 * announcement. Its components are tuned for that, and they are right to be.
 * The console renders machine output: uuids, ISO timestamps, byte counts, JSON,
 * stack traces. Those need a monospace column that does not wrap mid-identifier,
 * a table that scrolls horizontally rather than reflowing, and numbers aligned
 * so two rows can be compared by eye. Forcing that through `TicketCard` would
 * mean either a worse ticket card or a worse console.
 *
 * So: shared tokens, separate primitives. The visual result reads as the same
 * application in a technical mode, which is the intent — an engineering console
 * that is obviously part of the ABUAD portal rather than a bolted-on admin theme.
 *
 * ACCESSIBILITY NOTES THAT ARE LOAD-BEARING
 * ------------------------------------------------------------
 *   - Every loading state has a label, following the convention set by
 *     components/Spinner.jsx: a loading state that is silent to a screen reader
 *     is an unexplained pause.
 *   - The typed-confirmation dialog moves focus to its input on open and traps
 *     Escape, because it is the last thing between a keyboard user and an
 *     irreversible action.
 *   - Tables use real `<th scope="col">`. A div grid pretending to be a table
 *     is unreadable with assistive technology, and this console is full of
 *     tables.
 */

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
  Info,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';

import { Spinner, Skeleton } from '../Spinner.jsx';
import { KIND_LABELS } from '../../lib/devTools.js';

// ------------------------------------------------------------
// Layout primitives
// ------------------------------------------------------------

/**
 * A console panel: heading, optional description, optional toolbar, body.
 *
 * `tone` shifts the border for panels that warn rather than inform. Used
 * sparingly — a console where everything is amber teaches people to ignore
 * amber.
 */
export function Panel({ title, description, actions, tone = 'default', children, className = '' }) {
  const tones = {
    default: 'border-slate-200 dark:border-slate-800',
    warning: 'border-amber-300 dark:border-amber-800/70',
    danger: 'border-red-300 dark:border-red-900/70',
  };

  return (
    <section
      className={`rounded-xl border bg-white dark:bg-slate-900 ${tones[tone]} ${className}`}
    >
      {(title || actions) && (
        <header className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          <div className="min-w-0">
            {title && (
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">{title}</h2>
            )}
            {description && (
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">{description}</p>
            )}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className="p-4">{children}</div>
    </section>
  );
}

/**
 * A grid of single numbers.
 *
 * `auto-fit` with a minimum rather than fixed breakpoints: the console has stat
 * rows of three, four, six and eight, and picking a column count per row is how
 * one of them ends up with a single orphaned card on a tablet.
 */
export function StatGrid({ children }) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-[repeat(auto-fit,minmax(9rem,1fr))]">
      {children}
    </div>
  );
}

export function Stat({ label, value, hint, tone = 'default' }) {
  const tones = {
    default: 'text-slate-900 dark:text-white',
    good: 'text-green-700 dark:text-green-400',
    warn: 'text-amber-700 dark:text-amber-400',
    bad: 'text-red-700 dark:text-red-400',
    muted: 'text-slate-400 dark:text-slate-500',
  };

  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-slate-950/40">
      <p className="text-[0.7rem] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">
        {label}
      </p>
      {/* Tabular numerals so two stacked figures line up digit for digit —
          the whole point of putting numbers side by side. */}
      <p className={`mt-1 break-words font-mono text-lg font-semibold tabular-nums ${tones[tone]}`}>
        {value === null || value === undefined || value === '' ? '—' : String(value)}
      </p>
      {hint && <p className="mt-0.5 text-[0.7rem] leading-snug text-slate-500 dark:text-slate-400">{hint}</p>}
    </div>
  );
}

/** A label/value row, for detail panels where a table would be overkill. */
export function Field({ label, children, mono = true }) {
  return (
    <div className="flex flex-col gap-0.5 border-b border-slate-100 py-2 last:border-0 sm:flex-row sm:gap-4 dark:border-slate-800">
      <dt className="w-full shrink-0 text-xs font-medium text-slate-500 sm:w-56 dark:text-slate-400">
        {label}
      </dt>
      <dd
        className={`min-w-0 flex-1 break-words text-sm text-slate-900 dark:text-slate-100 ${
          mono ? 'font-mono text-xs' : ''
        }`}
      >
        {children === null || children === undefined || children === '' ? (
          <span className="text-slate-400 dark:text-slate-500">—</span>
        ) : (
          children
        )}
      </dd>
    </div>
  );
}

export function FieldList({ children }) {
  return <dl className="divide-y divide-slate-100 dark:divide-slate-800">{children}</dl>;
}

// ------------------------------------------------------------
// State primitives
// ------------------------------------------------------------

export function Pill({ tone = 'neutral', children, title }) {
  const tones = {
    neutral: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
    good: 'bg-green-100 text-green-800 dark:bg-green-950/60 dark:text-green-300',
    warn: 'bg-amber-100 text-amber-900 dark:bg-amber-950/60 dark:text-amber-300',
    bad: 'bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-300',
    info: 'bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300',
  };

  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[0.7rem] font-semibold uppercase tracking-wide ${tones[tone]}`}
    >
      {children}
    </span>
  );
}

/**
 * The read-only / changes-data badge.
 *
 * Rendered on every panel header from the registry's `kind`. The requirement
 * this satisfies is "clearly distinguish read-only diagnostics from mutation
 * tools", and doing it from shared data rather than per-panel markup is what
 * makes the distinction reliable — a panel cannot forget to declare itself.
 */
export function KindBadge({ kind }) {
  const meta = KIND_LABELS[kind];
  if (!meta) return null;

  const tone = kind === 'mutate' ? 'warn' : kind === 'client' ? 'info' : 'good';
  return (
    <Pill tone={tone} title={meta.hint}>
      {meta.label}
    </Pill>
  );
}

export function Empty({ title = 'Nothing to show', detail, icon: Icon = Info }) {
  return (
    <div className="flex flex-col items-center gap-2 py-10 text-center">
      <Icon size={22} className="text-slate-300 dark:text-slate-600" aria-hidden="true" />
      <p className="text-sm font-medium text-slate-600 dark:text-slate-300">{title}</p>
      {detail && (
        <p className="max-w-md text-xs leading-relaxed text-slate-500 dark:text-slate-400">
          {detail}
        </p>
      )}
    </div>
  );
}

/**
 * A failed request.
 *
 * Shows the request id when the API supplied one. That is the whole reason
 * requestContext attaches it, and it is what makes the Trace ID Search tool
 * usable — the id shown here is pasteable into it.
 */
export function ErrorState({ error, onRetry, what = 'this panel' }) {
  const status = error?.status;

  return (
    <div
      role="alert"
      className="rounded-lg border border-red-200 bg-red-50 p-4 dark:border-red-900/60 dark:bg-red-950/30"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle size={16} className="mt-0.5 shrink-0 text-red-600 dark:text-red-400" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-red-900 dark:text-red-200">
            Could not load {what}
            {status ? ` (${status})` : ''}
          </p>
          <p className="mt-1 break-words text-xs text-red-800 dark:text-red-300">
            {error?.displayMessage ?? error?.message ?? 'Unknown error.'}
          </p>

          {status === 403 && (
            <p className="mt-2 text-xs text-red-800 dark:text-red-300">
              The server refused this request. The developer console requires the Developer
              permission, and a super admin does not have it by design.
            </p>
          )}

          {error?.details?.requestId && (
            <p className="mt-2 font-mono text-[0.7rem] text-red-700 dark:text-red-400">
              request id {error.details.requestId}
            </p>
          )}

          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="mt-3 inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-red-300 bg-white px-3 py-1.5 text-xs font-semibold text-red-800 hover:bg-red-50 dark:border-red-800 dark:bg-transparent dark:text-red-200"
            >
              <RefreshCw size={13} aria-hidden="true" />
              Try again
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** Skeleton rows sized for a table, so a loading panel holds its height. */
export function TableSkeleton({ rows = 5, columns = 4 }) {
  return (
    <div role="status" aria-label="Loading data" className="space-y-2">
      {Array.from({ length: rows }).map((_, rowIndex) => (
        <div key={rowIndex} className="flex gap-2">
          {Array.from({ length: columns }).map((__, columnIndex) => (
            <Skeleton key={columnIndex} className="h-6 flex-1" />
          ))}
        </div>
      ))}
    </div>
  );
}

/**
 * Wraps the loading / error / empty / loaded decision.
 *
 * Every panel goes through this, so the four states are handled identically
 * everywhere and no panel can accidentally render `undefined`.
 */
export function Resource({ state, what, children, empty, skeleton }) {
  const { data, error, loading, refresh } = state;

  if (error && !data) return <ErrorState error={error} onRetry={refresh} what={what} />;
  if (loading && !data) return skeleton ?? <TableSkeleton />;
  if (!data) return empty ?? <Empty />;

  return (
    <>
      {/* A refresh that failed while data is on screen must not be silent, or
          the panel quietly shows stale numbers. */}
      {error && (
        <div className="mb-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          Showing the last successful result — the most recent refresh failed:{' '}
          {error.displayMessage ?? error.message}
        </div>
      )}
      {children(data)}
    </>
  );
}

// ------------------------------------------------------------
// Controls
// ------------------------------------------------------------

export function Button({
  children,
  onClick,
  variant = 'secondary',
  type = 'button',
  disabled,
  busy,
  icon: Icon,
  className = '',
  ...rest
}) {
  const variants = {
    primary: 'bg-[#006633] text-white hover:bg-[#00552b] disabled:opacity-50',
    secondary:
      'border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800',
    danger: 'bg-red-600 text-white hover:bg-red-700 disabled:opacity-50',
    ghost:
      'text-slate-600 hover:bg-slate-100 disabled:opacity-50 dark:text-slate-300 dark:hover:bg-slate-800',
  };

  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled || busy}
      // min-h-9 rather than the portal's min-h-11: these sit in dense toolbars
      // rather than in a student's tap path. Still above the 32px that makes a
      // control hard to hit, and the mobile action buttons below use min-h-11.
      className={`inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${variants[variant]} ${className}`}
      {...rest}
    >
      {busy ? <Spinner size="sm" /> : Icon ? <Icon size={14} aria-hidden="true" /> : null}
      {children}
    </button>
  );
}

export function TextInput({ label, hint, className = '', mono = false, ...rest }) {
  const id = rest.id ?? `dev-${rest.name ?? label}`.replace(/\s+/g, '-').toLowerCase();

  return (
    <div className={className}>
      {label && (
        <label htmlFor={id} className="block text-xs font-medium text-slate-600 dark:text-slate-300">
          {label}
        </label>
      )}
      <input
        id={id}
        className={`mt-1 min-h-9 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#006633] focus:outline-none focus:ring-1 focus:ring-[#006633] dark:border-slate-700 dark:bg-slate-950 dark:text-white ${
          mono ? 'font-mono text-xs' : ''
        }`}
        {...rest}
      />
      {hint && <p className="mt-1 text-[0.7rem] text-slate-500 dark:text-slate-400">{hint}</p>}
    </div>
  );
}

export function Select({ label, children, className = '', ...rest }) {
  const id = rest.id ?? `dev-${rest.name ?? label}`.replace(/\s+/g, '-').toLowerCase();

  return (
    <div className={className}>
      {label && (
        <label htmlFor={id} className="block text-xs font-medium text-slate-600 dark:text-slate-300">
          {label}
        </label>
      )}
      <div className="relative mt-1">
        <select
          id={id}
          className="min-h-9 w-full appearance-none rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 pr-8 text-sm text-slate-900 focus:border-[#006633] focus:outline-none focus:ring-1 focus:ring-[#006633] dark:border-slate-700 dark:bg-slate-950 dark:text-white"
          {...rest}
        >
          {children}
        </select>
        <ChevronDown
          size={14}
          aria-hidden="true"
          className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400"
        />
      </div>
    </div>
  );
}

export function TextArea({ label, hint, className = '', ...rest }) {
  const id = rest.id ?? `dev-${rest.name ?? label}`.replace(/\s+/g, '-').toLowerCase();

  return (
    <div className={className}>
      {label && (
        <label htmlFor={id} className="block text-xs font-medium text-slate-600 dark:text-slate-300">
          {label}
        </label>
      )}
      <textarea
        id={id}
        rows={rest.rows ?? 4}
        className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 focus:border-[#006633] focus:outline-none focus:ring-1 focus:ring-[#006633] dark:border-slate-700 dark:bg-slate-950 dark:text-white"
        {...rest}
      />
      {hint && <p className="mt-1 text-[0.7rem] text-slate-500 dark:text-slate-400">{hint}</p>}
    </div>
  );
}

/** A debounced search box. Every list panel in the console has one. */
export function SearchBox({ value, onChange, placeholder = 'Search…', className = '' }) {
  return (
    <div className={`relative ${className}`}>
      <Search
        size={14}
        aria-hidden="true"
        className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400"
      />
      <input
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        className="min-h-9 w-full rounded-lg border border-slate-300 bg-white pl-8 pr-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#006633] focus:outline-none focus:ring-1 focus:ring-[#006633] dark:border-slate-700 dark:bg-slate-950 dark:text-white"
      />
    </div>
  );
}

/**
 * Copies a value to the clipboard.
 *
 * Present on every identifier in the console, because the workflow is always
 * "read a uuid here, paste it into a filter there" and hand-transcribing a uuid
 * is both slow and a source of wrong answers.
 *
 * Falls back silently when the Clipboard API is unavailable (an insecure origin,
 * an old browser) rather than throwing — the identifier is still selectable.
 */
export function CopyButton({ value, label = 'Copy' }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(String(value));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Nothing useful to say: the value is on screen and selectable.
    }
  };

  if (!value) return null;

  return (
    <button
      type="button"
      onClick={copy}
      aria-label={`${label} ${value}`}
      className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
    >
      {copied ? (
        <Check size={12} className="text-green-600 dark:text-green-400" aria-hidden="true" />
      ) : (
        <Copy size={12} aria-hidden="true" />
      )}
    </button>
  );
}

/** A uuid or other long identifier: truncated, monospace, copyable. */
export function Id({ value, chars = 8 }) {
  if (!value) return <span className="text-slate-400 dark:text-slate-500">—</span>;

  const text = String(value);
  const short = text.length > chars + 3 ? `${text.slice(0, chars)}…` : text;

  return (
    <span className="inline-flex items-center gap-0.5">
      <code title={text} className="font-mono text-[0.7rem] text-slate-600 dark:text-slate-300">
        {short}
      </code>
      <CopyButton value={text} label="Copy id" />
    </span>
  );
}

/**
 * A shared, coarse clock for relative timestamps.
 *
 * WHY NOT JUST CALL Date.now() WHILE RENDERING
 * ------------------------------------------------------------
 * Two reasons, one correctness and one practical.
 *
 * Reading the clock during render makes the component impure: the same props
 * produce different output, so React is free to render it at a moment of its
 * choosing and the result is whatever the clock happened to say. In practice the
 * visible symptom is worse than the theory — a table of thirty rows would show
 * "2m ago" against one row and "3m ago" against another written in the same
 * second, purely because they rendered at different times.
 *
 * And nothing updated. A relative timestamp that is computed once and never
 * again says "5s ago" an hour later, which is actively misleading in a console
 * where the question is usually "is this recent".
 *
 * So all `Time` components subscribe to one store that ticks every thirty
 * seconds. They re-render together, they agree with each other, and there is one
 * timer for the whole console rather than one per cell — with the timer removed
 * as soon as the last subscriber unmounts.
 *
 * The snapshot is a *bucket index*, not a timestamp, because
 * `useSyncExternalStore` requires `getSnapshot` to return the same value until
 * the store actually changes. Returning `Date.now()` would differ on every call
 * and React would re-render forever.
 */
const CLOCK_BUCKET_MS = 30_000;

const clockListeners = new Set();
let clockTimer = null;

const subscribeClock = (listener) => {
  clockListeners.add(listener);

  if (!clockTimer) {
    clockTimer = setInterval(() => {
      for (const notify of clockListeners) notify();
    }, CLOCK_BUCKET_MS);
  }

  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0 && clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  };
};

const clockSnapshot = () => Math.floor(Date.now() / CLOCK_BUCKET_MS);

/**
 * A timestamp: relative in the cell, exact on hover.
 *
 * The `title` and `dateTime` attributes always carry the full ISO value, so the
 * coarseness of the relative form never costs precision — it is one hover away.
 */
export function Time({ value, absolute = false }) {
  // Ticks every 30s. The third argument is the server snapshot, which matters
  // only if this ever renders during hydration.
  const bucket = useSyncExternalStore(subscribeClock, clockSnapshot, clockSnapshot);

  if (!value) return <span className="text-slate-400 dark:text-slate-500">—</span>;

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return <span className="font-mono text-[0.7rem]">{String(value)}</span>;
  }

  const iso = date.toISOString();
  if (absolute) {
    return (
      <time dateTime={iso} title={iso} className="font-mono text-[0.7rem]">
        {iso.replace('T', ' ').slice(0, 19)}
      </time>
    );
  }

  // The bucketed clock trails the real one by up to 30s, so a just-written row
  // can compute a negative age. Clamped rather than shown, since "-12s ago" reads
  // as a bug in the data rather than in the clock.
  const seconds = Math.max(0, Math.round((bucket * CLOCK_BUCKET_MS - date.getTime()) / 1000));
  const future = date.getTime() - bucket * CLOCK_BUCKET_MS > CLOCK_BUCKET_MS;

  const relative =
    seconds < 60
      ? 'just now'
      : seconds < 3600
        ? `${Math.round(seconds / 60)}m ago`
        : seconds < 86_400
          ? `${Math.round(seconds / 3600)}h ago`
          : `${Math.round(seconds / 86_400)}d ago`;

  return (
    <time dateTime={iso} title={iso} className="whitespace-nowrap text-[0.7rem]">
      {/* A genuinely future timestamp — an SLA due date, say — is shown
          absolutely. "in 3h" would be fine, but these columns are mixed and a
          reader should not have to notice the direction. */}
      {future ? iso.replace('T', ' ').slice(0, 16) : relative}
    </time>
  );
}

// ------------------------------------------------------------
// Table
// ------------------------------------------------------------

/**
 * Makes any value safe to place in JSX.
 *
 * The console renders arbitrary API shapes, and a cell without an explicit
 * `render` gets whatever the endpoint sent. React throws "Objects are not valid
 * as a React child" on an object or array, which unmounts the whole tree and
 * hands the page to the error boundary — so one unexpected column type takes
 * down an entire diagnostics screen.
 *
 * That is not hypothetical: a Postgres `numeric` column arrived as a Prisma
 * Decimal (`{ s, e, d }`) and did exactly that to Database Diagnostics. The
 * underlying cause is fixed at the source, but a diagnostics tool should
 * degrade to showing something odd rather than showing nothing, so this is the
 * backstop.
 */
const renderable = (value) => {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return value;
};

/**
 * A data table.
 *
 * RESPONSIVENESS: SCROLL, DO NOT REFLOW
 * ------------------------------------------------------------
 * The common mobile pattern is to collapse each row into a stacked card. That is
 * right for a list of tickets and wrong here. These tables exist to be *compared*
 * down a column — three latencies, four row counts, a run of status codes — and
 * stacking destroys exactly that. So the table keeps its shape and scrolls
 * horizontally inside its own container, with the first column pinned where a
 * table has a natural identifier.
 *
 * `columns` entries: `{ key, header, render?, align?, mono?, width? }`.
 */
export function DataTable({ columns, rows, rowKey, empty, dense = false, sticky = false }) {
  if (!rows?.length) return empty ?? <Empty />;

  const pad = dense ? 'px-2 py-1.5' : 'px-3 py-2';

  return (
    <div
      // tabIndex so a keyboard user can scroll the container; without it a wide
      // table is unreachable without a pointer.
      tabIndex={0}
      role="region"
      aria-label="Data table"
      className="-mx-4 overflow-x-auto px-4 focus:outline-none focus-visible:ring-1 focus-visible:ring-[#006633]"
    >
      <table className="w-full min-w-max border-collapse text-left">
        <thead>
          <tr className="border-b border-slate-200 dark:border-slate-800">
            {columns.map((column) => (
              <th
                key={column.key}
                scope="col"
                style={column.width ? { width: column.width } : undefined}
                className={`${pad} text-[0.7rem] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400 ${
                  column.align === 'right' ? 'text-right' : ''
                } ${sticky && column === columns[0] ? 'sticky left-0 bg-white dark:bg-slate-900' : ''}`}
              >
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr
              key={rowKey ? rowKey(row, index) : index}
              className="border-b border-slate-100 last:border-0 hover:bg-slate-50 dark:border-slate-800/60 dark:hover:bg-slate-800/40"
            >
              {columns.map((column) => (
                <td
                  key={column.key}
                  className={`${pad} align-top text-sm text-slate-700 dark:text-slate-200 ${
                    column.mono ? 'font-mono text-xs' : ''
                  } ${column.align === 'right' ? 'text-right tabular-nums' : ''} ${
                    sticky && column === columns[0] ? 'sticky left-0 bg-white dark:bg-slate-900' : ''
                  }`}
                >
                  {column.render ? column.render(row, index) : renderable(row[column.key])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Page controls for the paginated endpoints. */
export function Pager({ pagination, onPage }) {
  if (!pagination) return null;
  const { page, pages, total, limit } = pagination;

  return (
    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
      <p>
        {total === 0
          ? 'No rows'
          : `${(page - 1) * limit + 1}–${Math.min(page * limit, total)} of ${total}`}
      </p>
      <div className="flex items-center gap-1">
        <Button variant="ghost" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          Previous
        </Button>
        <span className="px-1 font-mono">
          {page} / {pages}
        </span>
        <Button variant="ghost" disabled={page >= pages} onClick={() => onPage(page + 1)}>
          Next
        </Button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------
// JSON
// ------------------------------------------------------------

/**
 * Raw JSON, collapsed by default.
 *
 * Every panel presents its data properly *and* offers the raw payload. The
 * formatted view is what you read; the raw view is what you need when the
 * formatted one has dropped the field you are looking for, and having it one
 * click away is the difference between using the console and reaching for curl.
 */
export function JsonView({ value, label = 'Raw response', open = false, maxHeight = '24rem' }) {
  const text = useMemo(() => {
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }, [value]);

  return (
    <details open={open} className="mt-3 rounded-lg border border-slate-200 dark:border-slate-800">
      <summary className="flex cursor-pointer items-center justify-between gap-2 px-3 py-2 text-xs font-semibold text-slate-600 dark:text-slate-300">
        <span>{label}</span>
        <span className="flex items-center gap-1 font-normal text-slate-400">
          {(text?.length ?? 0).toLocaleString()} chars
          <CopyButton value={text} label="Copy JSON" />
        </span>
      </summary>
      <pre
        style={{ maxHeight }}
        className="overflow-auto border-t border-slate-200 bg-slate-50 px-3 py-2 font-mono text-[0.7rem] leading-relaxed text-slate-700 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-300"
      >
        {text}
      </pre>
    </details>
  );
}

/** An explanatory note from the API. Rendered wherever a response carries one. */
export function Note({ children, tone = 'info' }) {
  if (!children) return null;

  const tones = {
    info: 'border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-800 dark:bg-slate-950/40 dark:text-slate-400',
    warn: 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200',
  };

  return (
    <p className={`mt-3 rounded-lg border px-3 py-2 text-xs leading-relaxed ${tones[tone]}`}>
      {children}
    </p>
  );
}

// ------------------------------------------------------------
// Confirmation
// ------------------------------------------------------------

/**
 * A modal confirmation.
 *
 * `phrase` turns it into a typed confirmation: the action stays disabled until
 * the input matches exactly. That mirrors what the server demands, and the two
 * are deliberately not independent — the phrase shown here comes from the API
 * response wherever the API supplies one, so the UI cannot ask for the wrong
 * word and leave the user stuck on a refusal they cannot decode.
 *
 * The dialog is the *courtesy*. The server check is the control. Every phrase
 * this component collects is verified again by the endpoint, so a request built
 * outside the console is refused identically.
 */
export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  children,
  phrase = null,
  confirmLabel = 'Confirm',
  danger = true,
  busy = false,
}) {
  /*
   * The body is a separate component, mounted only while `open`.
   *
   * That is what makes the typed phrase reset between uses: the input's state
   * lives in the child, so closing the dialog unmounts it and the next open
   * starts empty. The obvious alternative — clearing it from an effect on
   * `open` — sets state during a render pass, and more importantly it means the
   * previous phrase is still in state at the moment the dialog reappears. For a
   * dialog whose entire purpose is to make somebody type a word before a
   * destructive action, a pre-filled field would defeat it.
   */
  if (!open) return null;

  return (
    <ConfirmDialogBody
      onClose={onClose}
      onConfirm={onConfirm}
      title={title}
      phrase={phrase}
      confirmLabel={confirmLabel}
      danger={danger}
      busy={busy}
    >
      {children}
    </ConfirmDialogBody>
  );
}

function ConfirmDialogBody({
  onClose,
  onConfirm,
  title,
  children,
  phrase,
  confirmLabel,
  danger,
  busy,
}) {
  const [typed, setTyped] = useState('');
  const inputRef = useRef(null);
  const closeRef = useRef(null);

  useEffect(() => {
    // Focus the thing the user must interact with. For a typed confirmation
    // that is the input; otherwise the cancel button, so Enter does not
    // immediately confirm a destructive action.
    const target = phrase ? inputRef.current : closeRef.current;
    target?.focus();

    const onKeyDown = (event) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [phrase, onClose]);

  const satisfied = !phrase || typed.trim() === phrase;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="dev-confirm-title"
      className="fixed inset-0 z-[70] flex items-end justify-center bg-slate-900/50 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] backdrop-blur-sm sm:items-center"
    >
      <div className="w-full max-w-lg rounded-xl border border-slate-200 bg-white shadow-xl dark:border-slate-700 dark:bg-slate-900">
        <header className="flex items-start justify-between gap-3 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          <h2
            id="dev-confirm-title"
            className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-white"
          >
            {danger && (
              <AlertTriangle size={16} className="text-amber-500" aria-hidden="true" />
            )}
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X size={16} />
          </button>
        </header>

        <div className="space-y-3 px-4 py-4 text-sm text-slate-700 dark:text-slate-300">
          {children}

          {phrase && (
            <div>
              <label
                htmlFor="dev-confirm-phrase"
                className="block text-xs font-medium text-slate-600 dark:text-slate-300"
              >
                Type{' '}
                <code className="rounded bg-slate-100 px-1 font-mono text-[0.75rem] font-bold text-slate-900 dark:bg-slate-800 dark:text-white">
                  {phrase}
                </code>{' '}
                to continue
              </label>
              <input
                ref={inputRef}
                id="dev-confirm-phrase"
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                autoComplete="off"
                spellCheck={false}
                className="mt-1 min-h-11 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-sm text-slate-900 focus:border-red-500 focus:outline-none focus:ring-1 focus:ring-red-500 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              />
              <p className="mt-1 text-[0.7rem] text-slate-500 dark:text-slate-400">
                The server checks this phrase too, so the same rule applies to requests made
                outside this console.
              </p>
            </div>
          )}
        </div>

        <footer className="flex flex-col-reverse gap-2 border-t border-slate-200 px-4 py-3 sm:flex-row sm:justify-end dark:border-slate-800">
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            className="min-h-11 rounded-lg border border-slate-300 px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => onConfirm(typed.trim())}
            disabled={!satisfied || busy}
            className={`inline-flex min-h-11 items-center justify-center gap-2 rounded-lg px-4 text-sm font-semibold text-white disabled:opacity-40 ${
              danger ? 'bg-red-600 hover:bg-red-700' : 'bg-[#006633] hover:bg-[#00552b]'
            }`}
          >
            {busy && <Spinner size="sm" />}
            {confirmLabel}
          </button>
        </footer>
      </div>
    </div>
  );
}
