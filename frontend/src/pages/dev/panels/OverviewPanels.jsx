/**
 * Tool 35 — DEV Command Center.
 *
 * The landing page. Its job is to answer "is anything wrong, and where do I go
 * next" in one screen, from one request.
 *
 * Two design points worth stating:
 *
 *   - **Alerts come from the server.** The rules that decide whether something
 *     is worth flagging — maintenance mode on, event-loop lag above a threshold,
 *     server errors since boot — live in routes/dev/overview.js. Deciding them
 *     here would mean the console could show a green header while the API
 *     believed something was wrong, and the wording would drift from the
 *     behaviour it describes.
 *
 *   - **The registry drift check is rendered, not hidden.** The client's tool
 *     list is a mirror of the server's (see lib/devTools.js for why a mirror is
 *     necessary), and mirrors go stale. Comparing them here means whoever
 *     introduced the drift sees it on the first page they open.
 */

import { Link } from 'react-router-dom';
import { AlertTriangle, ArrowRight, CheckCircle2, Info, RefreshCw } from 'lucide-react';

import { devApi } from '../../../lib/api.js';
import {
  DEV_TOOLS,
  compareWithServer,
  devToolsByCategory,
  KIND_LABELS,
} from '../../../lib/devTools.js';
import {
  Button,
  DataTable,
  Empty,
  Field,
  FieldList,
  Id,
  JsonView,
  Note,
  Panel,
  Pill,
  Resource,
  Stat,
  StatGrid,
  Time,
} from '../../../components/dev/DevUI.jsx';
import { useDevResource } from '../../../components/dev/useDevResource.js';
import { statusTone } from '../../../components/dev/format.js';

const ALERT_STYLES = {
  error: {
    icon: AlertTriangle,
    className:
      'border-red-300 bg-red-50 text-red-900 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200',
  },
  warning: {
    icon: AlertTriangle,
    className:
      'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200',
  },
  info: {
    icon: Info,
    className:
      'border-blue-200 bg-blue-50 text-blue-900 dark:border-blue-900/60 dark:bg-blue-950/40 dark:text-blue-200',
  },
};

function CommandCenter() {
  // Polled, because this is the screen left open during an incident. Fifteen
  // seconds is frequent enough to notice a change and slow enough that the
  // payload's cost is irrelevant.
  const state = useDevResource((options) => devApi.overview(options), [], { pollMs: 15_000 });

  return (
    <div className="space-y-4">
      <Resource state={state} what="the command centre">
        {(data) => {
          const drift = compareWithServer(data.registry?.categories);

          return (
            <div className="space-y-4">
              {/* Alerts first. If nothing is wrong, say so explicitly rather
                  than showing an empty space — "no alerts" is information. */}
              {data.alerts.length === 0 ? (
                <div className="flex items-center gap-2 rounded-xl border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-900 dark:border-green-900/60 dark:bg-green-950/40 dark:text-green-200">
                  <CheckCircle2 size={16} aria-hidden="true" />
                  Nothing needs attention. Maintenance mode is off, registration is open, and this
                  instance has recorded no server errors since it started.
                </div>
              ) : (
                <div className="space-y-2">
                  {data.alerts.map((alert, index) => {
                    const style = ALERT_STYLES[alert.level] ?? ALERT_STYLES.info;
                    const Icon = style.icon;

                    return (
                      <div
                        key={`${alert.title}-${index}`}
                        role={alert.level === 'error' ? 'alert' : 'status'}
                        className={`flex flex-wrap items-start gap-2 rounded-xl border px-4 py-3 ${style.className}`}
                      >
                        <Icon size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-semibold">{alert.title}</p>
                          <p className="mt-0.5 text-xs leading-relaxed">{alert.detail}</p>
                        </div>
                        {alert.tool && (
                          <Link
                            to={`/dev/${alert.tool}`}
                            className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-lg border border-current px-2.5 text-xs font-semibold"
                          >
                            Open
                            <ArrowRight size={12} aria-hidden="true" />
                          </Link>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              <Panel
                title="Runtime"
                description={`Instance started ${new Date(data.runtime.startedAt).toISOString().replace('T', ' ').slice(0, 19)} UTC`}
                actions={
                  <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                    Refresh
                  </Button>
                }
              >
                <StatGrid>
                  <Stat
                    label="Uptime"
                    value={`${Math.round(data.runtime.uptimeSeconds / 60)}m`}
                    hint={`${data.runtime.uptimeSeconds}s`}
                  />
                  <Stat label="Memory (RSS)" value={`${data.runtime.rssMb} MB`} />
                  <Stat
                    label="Loop lag p95"
                    value={data.runtime.eventLoopLagP95Ms === null ? '—' : `${data.runtime.eventLoopLagP95Ms} ms`}
                    tone={
                      data.runtime.eventLoopLagP95Ms === null
                        ? 'muted'
                        : data.runtime.eventLoopLagP95Ms > 200
                          ? 'bad'
                          : data.runtime.eventLoopLagP95Ms > 50
                            ? 'warn'
                            : 'good'
                    }
                  />
                  <Stat label="Node" value={data.runtime.node} />
                  <Stat label="Requests" value={data.traffic.total.toLocaleString()} />
                  <Stat
                    label="Server errors"
                    value={data.traffic.byStatusClass['5xx']}
                    tone={data.traffic.byStatusClass['5xx'] > 0 ? 'bad' : 'good'}
                  />
                  <Stat
                    label="4xx"
                    value={data.traffic.byStatusClass['4xx']}
                    tone={data.traffic.byStatusClass['4xx'] > 0 ? 'warn' : 'good'}
                  />
                  <Stat
                    label="Cached sessions"
                    value={data.caches.authSessions.size}
                    hint={`${data.caches.authSessions.ttlMs}ms TTL`}
                  />
                </StatGrid>
                <Note>
                  Counters are per-process and reset on restart. On a multi-instance deployment this
                  is the instance that answered — refresh to sample another.
                </Note>
              </Panel>

              <Panel title="Portal workload" description="What the council is actually dealing with.">
                <StatGrid>
                  <Stat label="Open reports" value={data.workload.openTickets} />
                  <Stat
                    label="Overdue"
                    value={data.workload.overdueTickets}
                    tone={data.workload.overdueTickets > 0 ? 'warn' : 'good'}
                  />
                  <Stat
                    label="Flagged"
                    value={data.workload.flaggedTickets}
                    tone={data.workload.flaggedTickets > 0 ? 'warn' : 'good'}
                  />
                  <Stat
                    label="Comments queued"
                    value={data.workload.pendingComments}
                    tone={data.workload.pendingComments > 0 ? 'warn' : 'good'}
                  />
                  <Stat label="New bug reports" value={data.workload.newFeedback} />
                  <Stat label="Unread notifications" value={data.workload.unreadNotifications} />
                  <Stat label="Active SRC reps" value={data.workload.activeStaff} />
                  <Stat label="Accounts" value={data.workload.totalUsers} />
                </StatGrid>
              </Panel>

              <Panel
                title="Recent server errors"
                description="The five most recent 5xx responses from this instance."
                actions={
                  <Link
                    to="/dev/errors"
                    className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-slate-300 px-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    Full log
                    <ArrowRight size={12} aria-hidden="true" />
                  </Link>
                }
              >
                <DataTable
                  dense
                  rows={data.recentErrors}
                  rowKey={(row) => row.id}
                  empty={
                    <Empty
                      icon={CheckCircle2}
                      title="No server errors"
                      detail="Nothing has produced a 5xx since this instance started."
                    />
                  }
                  columns={[
                    { key: 'at', header: 'When', render: (row) => <Time value={row.at} /> },
                    {
                      key: 'status',
                      header: 'Status',
                      render: (row) => <Pill tone={statusTone(row.status)}>{row.status}</Pill>,
                    },
                    { key: 'path', header: 'Path', mono: true },
                    {
                      key: 'message',
                      header: 'Error',
                      render: (row) => (
                        <span className="block max-w-md truncate" title={row.message}>
                          {row.name}: {row.message}
                        </span>
                      ),
                    },
                    {
                      key: 'requestId',
                      header: 'Trace',
                      render: (row) =>
                        row.requestId ? (
                          <Link
                            to={`/dev/trace?id=${encodeURIComponent(row.requestId)}`}
                            className="font-mono text-[0.7rem] text-[#006633] underline dark:text-green-400"
                          >
                            {row.requestId.slice(0, 8)}…
                          </Link>
                        ) : (
                          '—'
                        ),
                    },
                  ]}
                />
              </Panel>

              <Panel
                title="Tool index"
                description={`All ${DEV_TOOLS.length} developer tools, by category.`}
              >
                {/* Registry drift. Rendered prominently when present, because a
                    mismatch means the console and the API disagree about what
                    exists — and the kind mismatch case means a safety badge is
                    lying. */}
                {drift && !drift.inSync && (
                  <div
                    role="alert"
                    className="mb-4 rounded-lg border border-red-300 bg-red-50 p-3 text-xs text-red-900 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200"
                  >
                    <p className="font-semibold">
                      The console and the API disagree about the tool registry.
                    </p>
                    <ul className="mt-1.5 list-disc space-y-0.5 pl-4">
                      {drift.missingInClient.length > 0 && (
                        <li>
                          On the server but not in this build:{' '}
                          <code className="font-mono">{drift.missingInClient.join(', ')}</code>
                        </li>
                      )}
                      {drift.missingOnServer.length > 0 && (
                        <li>
                          In this build but not on the server:{' '}
                          <code className="font-mono">{drift.missingOnServer.join(', ')}</code>
                        </li>
                      )}
                      {drift.kindMismatches.map((mismatch) => (
                        <li key={mismatch.id}>
                          <code className="font-mono">{mismatch.id}</code> is “{mismatch.client}”
                          here and “{mismatch.server}” on the server — the safety badge on that
                          panel is wrong.
                        </li>
                      ))}
                    </ul>
                    <p className="mt-1.5">
                      Reconcile frontend/src/lib/devTools.js with backend/src/config/devTools.js.
                    </p>
                  </div>
                )}

                {data.registry?.validation && !data.registry.validation.ok && (
                  <div
                    role="alert"
                    className="mb-4 rounded-lg border border-red-300 bg-red-50 p-3 text-xs text-red-900 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200"
                  >
                    <p className="font-semibold">The server registry failed its own self-check.</p>
                    <ul className="mt-1.5 list-disc space-y-0.5 pl-4">
                      {data.registry.validation.problems.map((problem) => (
                        <li key={problem}>{problem}</li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="space-y-5">
                  {devToolsByCategory().map((category) => (
                    <div key={category.id}>
                      <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                        <category.icon size={12} aria-hidden="true" />
                        {category.label}
                      </h3>
                      <div className="mt-2 grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
                        {category.tools.map((tool) => (
                          <Link
                            key={tool.id}
                            to={`/dev/${tool.id}`}
                            className="group flex items-start gap-2 rounded-lg border border-slate-200 bg-white p-3 transition-colors hover:border-[#006633] dark:border-slate-800 dark:bg-slate-950/40 dark:hover:border-[#006633]"
                          >
                            <tool.icon
                              size={15}
                              className="mt-0.5 shrink-0 text-slate-400 group-hover:text-[#006633]"
                              aria-hidden="true"
                            />
                            <span className="min-w-0">
                              <span className="flex items-center gap-1.5">
                                <span className="truncate text-sm font-medium text-slate-900 dark:text-white">
                                  {tool.name}
                                </span>
                                <span className="font-mono text-[0.65rem] text-slate-400">
                                  #{tool.number}
                                </span>
                              </span>
                              <span className="mt-0.5 block text-[0.7rem] leading-snug text-slate-500 dark:text-slate-400">
                                {tool.blurb}
                              </span>
                              <span className="mt-1 block">
                                <Pill
                                  tone={
                                    tool.kind === 'mutate'
                                      ? 'warn'
                                      : tool.kind === 'client'
                                        ? 'info'
                                        : 'good'
                                  }
                                >
                                  {KIND_LABELS[tool.kind].label}
                                </Pill>
                              </span>
                            </span>
                          </Link>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </Panel>

              <Panel title="This session" description="Who the server believes you are.">
                <FieldList>
                  <Field label="Account">
                    <Id value={data.viewer.id} chars={12} />
                  </Field>
                  <Field label="Role" mono={false}>
                    <Pill tone={statusTone('ok')}>{data.viewer.role}</Pill>
                  </Field>
                  <Field label="Portal name" mono={false}>
                    {data.portal.name}
                  </Field>
                  <Field label="Generated" mono={false}>
                    <Time value={data.generatedAt} absolute />
                  </Field>
                </FieldList>
                <Note>
                  Every endpoint in this console requires the Developer permission. A super admin is
                  refused with 403 by design — the check is `requireDev`, applied once at the router
                  so a new endpoint cannot miss it.
                </Note>
                <JsonView value={data} />
              </Panel>
            </div>
          );
        }}
      </Resource>
    </div>
  );
}

const PANELS = {
  'command-center': CommandCenter,
};

export default function OverviewPanels({ toolId }) {
  const Panel_ = PANELS[toolId];
  return Panel_ ? <Panel_ /> : <Empty title="This tool is not available in this build." />;
}
