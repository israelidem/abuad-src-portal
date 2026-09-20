/**
 * The DEV Command Center shell.
 *
 * Layout decisions worth explaining, because a console with thirty-five tools
 * lives or dies on navigation:
 *
 *   - **A persistent sidebar on desktop, a drawer on mobile.** Thirty-five
 *     destinations cannot go in the portal's top-bar dropdown pattern — that
 *     works for the seven admin pages and would be an unusable column here. The
 *     sidebar is grouped by category and searchable.
 *
 *   - **Search is not a nicety.** Past roughly a dozen items a list stops being
 *     scannable, and the name is often not what somebody knows: they know the
 *     symptom. So the search matches the blurb as well as the name, and "slow"
 *     finds the Performance Profiler.
 *
 *   - **The read-only / changes-data badge is in the header of every tool.** It
 *     comes from the shared registry rather than per-panel markup, so a tool
 *     cannot forget to declare itself — the badge is a safety claim and a wrong
 *     one is worse than none.
 *
 *   - **Access is verified once, up front.** `GET /api/dev/whoami` is the
 *     cheapest possible proof that the server admits this account. Without it,
 *     an account that reaches this route with a stale client-side role would see
 *     thirty-five panels each failing with its own 403, which reads as "the
 *     console is broken" rather than "you do not have access".
 *
 * The client-side guard around this route (RequireDev) is a courtesy. Every
 * endpoint behind it is protected by `requireDev` on the server, applied once at
 * the router in routes/dev/index.js.
 */

import { useEffect, useMemo, useState } from 'react';
import { Link, NavLink, Outlet } from 'react-router-dom';
import { Menu, Search, Terminal, X } from 'lucide-react';

import { useAuth } from '../../context/AuthContext.jsx';
import { devApi } from '../../lib/api.js';
import {
  DEV_TOOLS,
  devToolsByCategory,
  searchDevTools,
} from '../../lib/devTools.js';
import { FullPageSpinner } from '../../components/Spinner.jsx';
import { ErrorState, Pill } from '../../components/dev/DevUI.jsx';

// ------------------------------------------------------------
// Sidebar
// ------------------------------------------------------------

function ToolLink({ tool, onNavigate, needsAttention }) {
  const Icon = tool.icon;

  return (
    <NavLink
      to={`/dev/${tool.id}`}
      onClick={onNavigate}
      className={({ isActive }) =>
        `flex min-h-11 items-start gap-2 rounded-lg px-2.5 py-2 text-sm transition-colors sm:min-h-9 ${
          isActive
            ? 'bg-[#006633]/10 font-semibold text-[#006633] dark:bg-[#006633]/25 dark:text-green-300'
            : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
        }`
      }
    >
      <Icon size={15} className="mt-0.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0">
        <span className="block truncate">{tool.name}</span>
      </span>
      {/*
        The attention dot. Shown only when the server's overview reports an
        active alert routed to this tool — a real unresolved condition, not the
        old "this tool changes data" marker that lit up by default and never
        cleared. When the underlying issue is resolved the alert disappears from
        the next poll and the dot goes with it. The "changes data" safety signal
        still lives in each tool's header badge, where it belongs.
      */}
      {needsAttention && (
        <span
          aria-label="Needs attention"
          title="This tool has an unresolved issue"
          className="mt-1.5 ml-auto h-2 w-2 shrink-0 animate-pulse rounded-full bg-amber-500"
        />
      )}
    </NavLink>
  );
}

function Sidebar({ query, setQuery, onNavigate, attentionTools }) {
  const grouped = useMemo(() => devToolsByCategory(), []);

  const matches = useMemo(() => searchDevTools(query), [query]);
  const matchIds = useMemo(() => new Set(matches.map((tool) => tool.id)), [matches]);
  const searching = query.trim().length > 0;

  return (
    <div className="flex h-full flex-col">
      <div className="p-3">
        <div className="relative">
          <Search
            size={14}
            aria-hidden="true"
            className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400"
          />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search 35 tools…"
            aria-label="Search developer tools"
            className="min-h-9 w-full rounded-lg border border-slate-300 bg-white pl-8 pr-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#006633] focus:outline-none focus:ring-1 focus:ring-[#006633] dark:border-slate-700 dark:bg-slate-950 dark:text-white"
          />
        </div>
        {searching && (
          <p className="mt-2 text-[0.7rem] text-slate-500 dark:text-slate-400">
            {matches.length} of {DEV_TOOLS.length} tools
          </p>
        )}
      </div>

      <nav aria-label="Developer tools" className="flex-1 overflow-y-auto px-2 pb-4">
        {grouped.map((category) => {
          const tools = searching
            ? category.tools.filter((tool) => matchIds.has(tool.id))
            : category.tools;

          if (tools.length === 0) return null;

          const CategoryIcon = category.icon;

          return (
            <div
              key={category.id}
              className={
                // Emergency Controls is separated by a rule rather than by
                // spacing alone. It is the one section where every action is
                // disruptive, and it should not read as the next item in a list.
                category.id === 'emergency'
                  ? 'mt-4 border-t border-slate-200 pt-3 dark:border-slate-800'
                  : 'mt-3 first:mt-0'
              }
            >
              <p
                className={`flex items-center gap-1.5 px-2.5 pb-1 text-[0.7rem] font-semibold uppercase tracking-wide ${
                  category.id === 'emergency'
                    ? 'text-red-600 dark:text-red-400'
                    : 'text-slate-400 dark:text-slate-500'
                }`}
              >
                <CategoryIcon size={12} aria-hidden="true" />
                {category.label}
              </p>
              {tools.map((tool) => (
                <ToolLink
                  key={tool.id}
                  tool={tool}
                  onNavigate={onNavigate}
                  needsAttention={attentionTools.has(tool.id)}
                />
              ))}
            </div>
          );
        })}

        {searching && matches.length === 0 && (
          <p className="px-2.5 py-6 text-center text-xs text-slate-500 dark:text-slate-400">
            No tool matches “{query}”.
          </p>
        )}
      </nav>
    </div>
  );
}

// ------------------------------------------------------------
// Shell
// ------------------------------------------------------------

export default function DevConsole() {
  const { profile } = useAuth();
  const [query, setQuery] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);

  /**
   * Access check.
   *
   * `null` while unknown, `true` when the server confirmed, an error object when
   * it refused. Rendering the console before this resolves would show a wall of
   * per-panel 403s, which misattributes an authorisation problem to the tools.
   */
  const [access, setAccess] = useState({ state: 'checking', error: null });

  /**
   * Tool ids that currently have an unresolved condition, from the server's
   * overview alerts. This is the single source of truth for the sidebar's
   * attention dots: the same alerts the Command Center renders decide the dots,
   * so the two can never disagree, and a resolved issue clears on the next poll.
   * Only actionable alerts (warning/error) raise a dot; purely informational
   * ones do not, since they are not something to fix.
   */
  const [attentionTools, setAttentionTools] = useState(() => new Set());

  useEffect(() => {
    const controller = new AbortController();

    devApi
      .whoami({ signal: controller.signal })
      .then(() => setAccess({ state: 'granted', error: null }))
      .catch((err) => {
        if (err.name === 'AbortError') return;
        setAccess({ state: 'denied', error: err });
      });

    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (access.state !== 'granted') return undefined;

    let active = true;

    const poll = async () => {
      try {
        const data = await devApi.overview();
        if (!active) return;
        const next = new Set(
          (data.alerts ?? [])
            .filter((alert) => alert.tool && (alert.level === 'warning' || alert.level === 'error'))
            .map((alert) => alert.tool)
        );
        setAttentionTools(next);
      } catch {
        // A failed poll leaves the last known set in place rather than
        // clearing dots — a dropped request is not "everything resolved".
      }
    };

    poll();
    const id = setInterval(poll, 30_000);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, [access.state]);

  // The drawer closes from each link's own onClick — see `onNavigate` on the
  // Sidebar below. An effect watching the route param would be a second
  // mechanism doing the same job, and it would also fire for navigations that
  // did not come from the drawer.

  if (access.state === 'checking') {
    return <FullPageSpinner label="Verifying developer access…" />;
  }

  if (access.state === 'denied') {
    return (
      <div className="mx-auto max-w-xl py-12">
        <ErrorState
          error={access.error}
          what="the developer console"
          onRetry={() => setAccess({ state: 'checking', error: null })}
        />
        <p className="mt-4 text-center text-sm text-slate-500 dark:text-slate-400">
          <Link to="/dashboard" className="text-[#006633] underline">
            Back to the portal
          </Link>
        </p>
      </div>
    );
  }

  return (
    <div className="lg:grid lg:grid-cols-[16rem_1fr] lg:gap-6">
      {/* Console header. Distinct from the portal header above it — this is the
          "you are in the engineering console" signal, and it carries the
          identity the whole surface is gated on. */}
      <header className="mb-4 lg:col-span-2">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900 px-4 py-3 text-white dark:border-slate-700">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#006633]">
              <Terminal size={16} aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h1 className="truncate text-sm font-semibold">DEV Command Center</h1>
              <p className="truncate text-[0.7rem] text-slate-400">
                {DEV_TOOLS.length} tools · signed in as {profile?.fullName ?? profile?.email} ·{' '}
                {profile?.role}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Pill tone="good">Developer</Pill>
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              aria-label="Open tool list"
              aria-expanded={drawerOpen}
              className="flex h-9 min-w-9 items-center gap-1.5 rounded-lg border border-slate-700 px-2 text-xs font-semibold text-slate-200 hover:bg-slate-800 lg:hidden"
            >
              <Menu size={16} aria-hidden="true" />
              Tools
            </button>
          </div>
        </div>
      </header>

      {/* Desktop sidebar */}
      <aside className="hidden lg:block">
        <div className="sticky top-24 max-h-[calc(100vh-8rem)] overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <Sidebar query={query} setQuery={setQuery} attentionTools={attentionTools} />
        </div>
      </aside>

      {/* Mobile drawer. A full-height sheet rather than a dropdown: thirty-five
          entries in a dropdown is a scrolling trap on a phone. */}
      {drawerOpen && (
        <div className="fixed inset-0 z-[65] lg:hidden">
          <button
            type="button"
            aria-label="Close tool list"
            onClick={() => setDrawerOpen(false)}
            className="absolute inset-0 h-full w-full cursor-default bg-slate-900/50 backdrop-blur-sm"
          />
          <div className="absolute inset-y-0 left-0 flex w-[85vw] max-w-xs flex-col border-r border-slate-200 bg-white pt-safe dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between border-b border-slate-200 px-3 py-2 dark:border-slate-800">
              <p className="text-sm font-semibold text-slate-900 dark:text-white">Tools</p>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="Close"
                className="flex h-11 w-11 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X size={18} />
              </button>
            </div>
            <Sidebar
              query={query}
              setQuery={setQuery}
              onNavigate={() => setDrawerOpen(false)}
              attentionTools={attentionTools}
            />
          </div>
        </div>
      )}

      <main className="min-w-0">
        <Outlet />
      </main>
    </div>
  );
}
