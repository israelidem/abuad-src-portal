/**
 * Resolves a tool id to its panel.
 *
 * WHY THIS INDIRECTION EXISTS
 * ------------------------------------------------------------
 * The routing table is two lines — `/dev` and `/dev/:toolId` — rather than
 * thirty-five. The registry says which category a tool belongs to, the category
 * says which module holds its panel, and the module exports a dispatcher keyed by
 * tool id. Adding a tool is one registry entry and one entry in one panel module;
 * App.jsx never changes.
 *
 * It also means an unknown id produces an explanation rather than a blank page,
 * which matters because these ids appear in bookmarks and in incident write-ups.
 *
 * PANELS ARE CHUNKED BY CATEGORY, NOT PER TOOL
 * ------------------------------------------------------------
 * Somebody who opens the health dashboard almost always opens metrics and the
 * error log next, so those belong in one chunk. Thirty-five separate chunks would
 * mean thirty-five round trips and thirty-five spinners over one console session.
 */

import { lazy, Suspense } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ShieldAlert } from 'lucide-react';

import { getDevTool } from '../../lib/devTools.js';
import { FullPageSpinner } from '../../components/Spinner.jsx';
import { KindBadge } from '../../components/dev/DevUI.jsx';

const PANEL_MODULES = {
  overview: lazy(() => import('./panels/OverviewPanels.jsx')),
  monitoring: lazy(() => import('./panels/MonitoringPanels.jsx')),
  users: lazy(() => import('./panels/UserPanels.jsx')),
  reports: lazy(() => import('./panels/ReportPanels.jsx')),
  notifications: lazy(() => import('./panels/NotificationPanels.jsx')),
  database: lazy(() => import('./panels/DatabasePanels.jsx')),
  pwa: lazy(() => import('./panels/ClientPanels.jsx')),
  testing: lazy(() => import('./panels/TestingPanels.jsx')),
  configuration: lazy(() => import('./panels/ConfigPanels.jsx')),
  diagnostics: lazy(() => import('./panels/DiagnosticsPanels.jsx')),
  emergency: lazy(() => import('./panels/EmergencyPanel.jsx')),
};

export default function DevToolView() {
  const params = useParams();
  // `/dev` with no segment is the Command Center. Defaulting here rather than
  // redirecting keeps the console's own home a real, linkable URL.
  const id = params.toolId ?? 'command-center';
  const tool = getDevTool(id);

  if (!tool) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-8 text-center dark:border-slate-800 dark:bg-slate-900">
        <ShieldAlert
          size={24}
          className="mx-auto text-slate-300 dark:text-slate-600"
          aria-hidden="true"
        />
        <p className="mt-3 text-sm font-semibold text-slate-900 dark:text-white">
          No developer tool called “{id}”
        </p>
        <p className="mx-auto mt-1 max-w-md text-xs leading-relaxed text-slate-500 dark:text-slate-400">
          Tool ids are stable and never renamed, so this is more likely a typo than a moved page.
          Pick one from the list, or open the Command Center for the full index.
        </p>
        <Link
          to="/dev"
          className="mt-4 inline-block rounded-lg bg-[#006633] px-4 py-2 text-sm font-semibold text-white"
        >
          Command Center
        </Link>
      </div>
    );
  }

  const Module = PANEL_MODULES[tool.category];

  return (
    <article>
      <header className="mb-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-lg font-bold text-slate-900 dark:text-white">
              <tool.icon size={18} className="shrink-0 text-[#006633]" aria-hidden="true" />
              {tool.name}
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">{tool.blurb}</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {/* From the shared registry, not from this panel. A tool cannot
                forget to declare whether it writes. */}
            <KindBadge kind={tool.kind} />
            <span className="font-mono text-[0.7rem] text-slate-400 dark:text-slate-500">
              #{tool.number}
            </span>
          </div>
        </div>
      </header>

      <Suspense fallback={<FullPageSpinner label={`Loading ${tool.name}…`} />}>
        {Module ? (
          <Module toolId={tool.id} tool={tool} />
        ) : (
          <p className="text-sm text-slate-500 dark:text-slate-400">
            No panel module is registered for the “{tool.category}” category.
          </p>
        )}
      </Suspense>
    </article>
  );
}
