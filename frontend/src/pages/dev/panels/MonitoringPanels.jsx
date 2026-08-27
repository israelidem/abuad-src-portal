/**
 * Monitoring panels.
 *
 * Tool 1 System Health, 2 System Metrics, 3 Global Error Log,
 * 4 API Request Inspector, 20 Dependency Health.
 *
 * One convention runs through all five: every panel that shows a number the
 * server qualified also shows the qualification. The request and error buffers
 * are per-process and lost on restart, the dependency probes are real network
 * calls, the metrics counters reset on boot. A console that presented those as
 * absolute truths would be confidently wrong on a multi-instance deployment,
 * which is the situation these tools are opened in.
 */

import { useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, RefreshCw, Trash2 } from 'lucide-react';

import { devApi } from '../../../lib/api.js';
import { useToast } from '../../../context/ToastContext.jsx';
import {
  Button,
  ConfirmDialog,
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
  SearchBox,
  Select,
  Stat,
  StatGrid,
  TextInput,
  Time,
} from '../../../components/dev/DevUI.jsx';
import { useDevResource } from '../../../components/dev/useDevResource.js';
import { statusTone } from '../../../components/dev/format.js';

// ------------------------------------------------------------
// Tool 1 — System Health
// ------------------------------------------------------------

function HealthPanel() {
  const state = useDevResource((options) => devApi.health(options), [], { pollMs: 20_000 });

  return (
    <Resource state={state} what="the health dashboard">
      {(data) => (
        <div className="space-y-4">
          <Panel
            title="Overall"
            description="One verdict, so nine cards do not have to be read to learn whether anything is wrong."
            tone={data.status === 'down' ? 'danger' : data.status === 'degraded' ? 'warning' : 'default'}
            actions={
              <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                Refresh
              </Button>
            }
          >
            <div className="flex flex-wrap items-center gap-3">
              <Pill tone={statusTone(data.status)}>{data.status}</Pill>
              {data.criticalFailures.length > 0 ? (
                <p className="text-sm text-red-700 dark:text-red-300">
                  Critical: {data.criticalFailures.join(', ')}
                </p>
              ) : (
                <p className="text-sm text-slate-600 dark:text-slate-300">
                  Every critical subsystem is answering.
                </p>
              )}
            </div>
            <Note>{data.note}</Note>
          </Panel>

          <Panel title="Subsystems">
            <DataTable
              rows={data.checks}
              rowKey={(row) => row.name}
              columns={[
                {
                  key: 'status',
                  header: '',
                  width: '6rem',
                  render: (row) => <Pill tone={statusTone(row.status)}>{row.status}</Pill>,
                },
                {
                  key: 'name',
                  header: 'Subsystem',
                  render: (row) => (
                    <span className="font-medium">
                      {row.name}
                      {row.critical && (
                        <span className="ml-1.5 text-[0.65rem] uppercase text-slate-400">
                          critical
                        </span>
                      )}
                    </span>
                  ),
                },
                {
                  key: 'detail',
                  header: 'Detail',
                  render: (row) => row.detail ?? row.reason ?? '—',
                },
                { key: 'ms', header: 'ms', align: 'right', mono: true },
              ]}
            />
          </Panel>

          <Panel title="Event loop" description="The number that explains “slow but the database is fine”.">
            <StatGrid>
              <Stat label="Current" value={data.eventLoop.currentMs === null ? '—' : `${data.eventLoop.currentMs} ms`} />
              <Stat label="p50" value={data.eventLoop.p50Ms === null ? '—' : `${data.eventLoop.p50Ms} ms`} />
              <Stat
                label="p95"
                value={data.eventLoop.p95Ms === null ? '—' : `${data.eventLoop.p95Ms} ms`}
                tone={data.eventLoop.p95Ms > 200 ? 'bad' : data.eventLoop.p95Ms > 50 ? 'warn' : 'good'}
              />
              <Stat label="Max" value={data.eventLoop.maxMs === null ? '—' : `${data.eventLoop.maxMs} ms`} />
              <Stat label="Samples" value={data.eventLoop.samples} hint={`every ${data.eventLoop.intervalMs}ms`} />
              <Stat
                label="Sampling"
                value={data.eventLoop.sampling ? 'yes' : 'no'}
                tone={data.eventLoop.sampling ? 'good' : 'warn'}
              />
            </StatGrid>
            {!data.eventLoop.sampling && (
              <Note tone="warn">
                The sampler is not running, so a lag of zero here means “unknown”, not “healthy”.
              </Note>
            )}
            <JsonView value={data} />
          </Panel>
        </div>
      )}
    </Resource>
  );
}

// ------------------------------------------------------------
// Tool 2 — System Metrics
// ------------------------------------------------------------

function MetricsPanel() {
  const state = useDevResource((options) => devApi.metrics(options), [], { pollMs: 10_000 });

  return (
    <Resource state={state} what="system metrics">
      {(data) => (
        <div className="space-y-4">
          <Panel
            title="Process"
            actions={
              <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                Refresh
              </Button>
            }
          >
            <StatGrid>
              <Stat
                label="RSS"
                value={`${data.process.memory.rssMb} MB`}
                hint="what the platform kills the process for"
              />
              <Stat label="Heap used" value={`${data.process.memory.heapUsedMb} MB`} />
              <Stat label="Heap total" value={`${data.process.memory.heapTotalMb} MB`} />
              <Stat label="External" value={`${data.process.memory.externalMb} MB`} />
              <Stat
                label="CPU load"
                value={data.process.cpu.averageLoad ?? '—'}
                hint="CPU-seconds per wall second since boot"
              />
              <Stat label="Uptime" value={`${Math.round(data.process.process.uptimeSeconds / 60)}m`} />
              <Stat
                label="Handles"
                value={data.process.process.activeHandles ?? '—'}
                hint="a number that only climbs is a leak"
              />
              <Stat label="Requests in flight" value={data.process.process.activeRequests ?? '—'} />
            </StatGrid>
          </Panel>

          <Panel title="Host">
            <StatGrid>
              <Stat label="CPUs" value={data.process.host.cpus} />
              <Stat label="Free memory" value={`${data.process.host.freeMemoryMb} MB`} />
              <Stat label="Total memory" value={`${data.process.host.totalMemoryMb} MB`} />
              <Stat label="Load (1m)" value={data.process.host.loadAverage[0]} />
              <Stat label="Load (5m)" value={data.process.host.loadAverage[1]} />
              <Stat label="Load (15m)" value={data.process.host.loadAverage[2]} />
              <Stat label="Platform" value={data.process.host.platform} />
              <Stat label="Node" value={data.process.process.node} />
            </StatGrid>
          </Panel>

          <Panel title="Traffic since boot">
            <StatGrid>
              <Stat label="Total" value={data.traffic.total.toLocaleString()} />
              <Stat label="2xx" value={data.traffic.byStatusClass['2xx']} tone="good" />
              <Stat label="3xx" value={data.traffic.byStatusClass['3xx']} />
              <Stat
                label="4xx"
                value={data.traffic.byStatusClass['4xx']}
                tone={data.traffic.byStatusClass['4xx'] > 0 ? 'warn' : 'good'}
              />
              <Stat
                label="5xx"
                value={data.traffic.byStatusClass['5xx']}
                tone={data.traffic.byStatusClass['5xx'] > 0 ? 'bad' : 'good'}
              />
              <Stat label="Error rate" value={`${data.traffic.errorRatePct}%`} />
              <Stat label="Slow (≥1s)" value={data.traffic.slowRequests} />
              <Stat
                label="Buffer dropped"
                value={data.traffic.buffers.requests.dropped}
                hint="requests aged out of the ring"
              />
            </StatGrid>
            <Note>{data.note}</Note>
          </Panel>

          <Panel title="Data volume" description="Exact counts, not planner estimates.">
            <StatGrid>
              <Stat label="Accounts" value={data.data.users.toLocaleString()} />
              <Stat label="Tickets" value={data.data.tickets.toLocaleString()} />
              <Stat label="Comments" value={data.data.comments.toLocaleString()} />
              <Stat label="Notifications" value={data.data.notifications.toLocaleString()} />
              <Stat label="Push devices" value={data.data.pushSubscriptions.toLocaleString()} />
              <Stat label="Audit rows" value={data.data.auditRows.toLocaleString()} />
            </StatGrid>
          </Panel>

          <Panel title="Caches">
            <FieldList>
              <Field label="Session cache entries">{data.caches.authSessions.size}</Field>
              <Field label="Session cache TTL">{data.caches.authSessions.ttlMs} ms</Field>
              <Field label="Moderation words cached">
                {data.caches.moderationWords.cached ? `yes (${data.caches.moderationWords.size} terms)` : 'no'}
              </Field>
            </FieldList>
            <JsonView value={data} />
          </Panel>
        </div>
      )}
    </Resource>
  );
}

// ------------------------------------------------------------
// Tool 3 — Global Error Log
// ------------------------------------------------------------

function ErrorLogPanel() {
  const toast = useToast();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [source, setSource] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const state = useDevResource(
    (options) =>
      devApi.errors(
        {
          search: search || undefined,
          status: status || undefined,
          source: source || undefined,
          limit: 200,
        },
        options
      ),
    [search, status, source],
    { pollMs: 20_000 }
  );

  const clear = async () => {
    setBusy(true);
    try {
      const result = await devApi.clearTelemetry('errors', 'CLEAR');
      toast.success(`Cleared ${result.cleared} buffered error(s).`);
      setConfirming(false);
      state.refresh();
    } catch (err) {
      toast.error(err.displayMessage);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Resource state={state} what="the error log">
        {(data) => (
          <div className="space-y-4">
            <Panel
              title="Filters"
              actions={
                <>
                  <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                    Refresh
                  </Button>
                  <Button variant="danger" icon={Trash2} onClick={() => setConfirming(true)}>
                    Clear
                  </Button>
                </>
              }
            >
              <div className="grid gap-3 sm:grid-cols-[1fr_10rem_10rem]">
                <SearchBox
                  value={search}
                  onChange={setSearch}
                  placeholder="Search message, error name or code…"
                />
                <Select
                  label="Origin"
                  value={source}
                  onChange={(event) => setSource(event.target.value)}
                >
                  <option value="">Server and browser</option>
                  <option value="server">Server only</option>
                  <option value="client">Browser only</option>
                </Select>
                <Select label="Status" value={status} onChange={(event) => setStatus(event.target.value)}>
                  <option value="">Any</option>
                  <option value="500">500</option>
                  <option value="503">503</option>
                </Select>
              </div>

              {/* Counted over the whole buffer, so these totals do not move as
                  the filters change — which is what makes them useful. */}
              <div className="mt-3 flex flex-wrap gap-2">
                <Pill tone={(data.bySource?.server ?? 0) > 0 ? 'bad' : 'good'}>
                  server: {data.bySource?.server ?? 0}
                </Pill>
                <Pill tone={(data.bySource?.client ?? 0) > 0 ? 'warn' : 'good'}>
                  browser: {data.bySource?.client ?? 0}
                </Pill>
              </div>

              <Note>
                {data.buffered} of {data.capacity} slots used
                {data.dropped > 0 ? `, ${data.dropped} older error(s) already aged out` : ''}. {data.note}
              </Note>
              <Note>
                Browser entries come from the error boundary via POST /api/client-errors. They are
                user-supplied, so read them as a report rather than as evidence.
              </Note>
            </Panel>

            <Panel title={`${data.matched} error(s)`}>
              <DataTable
                dense
                rows={data.entries}
                rowKey={(row) => row.id}
                empty={
                  <Empty
                    icon={CheckCircle2}
                    title="No errors recorded"
                    detail="Nothing has produced a server error or a browser crash on this instance since it started. That is the expected state."
                  />
                }
                columns={[
                  { key: 'at', header: 'When', render: (row) => <Time value={row.at} /> },
                  {
                    key: 'source',
                    header: 'Origin',
                    render: (row) => (
                      <Pill tone={row.source === 'client' ? 'warn' : 'neutral'}>
                        {row.source === 'client' ? 'browser' : 'server'}
                      </Pill>
                    ),
                  },
                  {
                    key: 'status',
                    header: 'Status',
                    render: (row) =>
                      row.status ? (
                        <Pill tone={statusTone(row.status)}>{row.status}</Pill>
                      ) : (
                        <span className="text-slate-400">—</span>
                      ),
                  },
                  { key: 'method', header: 'Method', mono: true },
                  { key: 'path', header: 'Path', mono: true },
                  {
                    key: 'message',
                    header: 'Error',
                    render: (row) => (
                      <details>
                        <summary className="cursor-pointer">
                          <span className="font-medium">{row.name}</span>
                          {row.code && (
                            <span className="ml-1.5 font-mono text-[0.7rem] text-slate-400">
                              {row.code}
                            </span>
                          )}
                          <span className="mt-0.5 block max-w-xl truncate text-xs text-slate-500 dark:text-slate-400">
                            {row.message}
                          </span>
                        </summary>
                        <pre className="mt-2 max-h-64 max-w-2xl overflow-auto rounded bg-slate-950 p-2 font-mono text-[0.65rem] leading-relaxed text-slate-200">
                          {row.stack ?? row.message}
                        </pre>
                        {row.context && (
                          <pre className="mt-2 max-h-64 max-w-2xl overflow-auto rounded bg-slate-900 p-2 font-mono text-[0.65rem] leading-relaxed text-slate-300">
                            {Object.entries(row.context)
                              .map(([key, value]) => `${key}: ${value}`)
                              .join('\n')}
                          </pre>
                        )}
                      </details>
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
                  {
                    key: 'userId',
                    header: 'User',
                    render: (row) => (row.userId ? <Id value={row.userId} /> : '—'),
                  },
                ]}
              />
              <JsonView value={data} />
            </Panel>
          </div>
        )}
      </Resource>

      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={clear}
        title="Clear the error buffer"
        phrase="CLEAR"
        confirmLabel="Clear errors"
        busy={busy}
      >
        <p>
          This deletes no portal data. What it does delete is the only record of failures somebody
          may be halfway through diagnosing — the buffer is in memory and there is no undo.
        </p>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          The action is recorded in the audit log with the buffer sizes at the time.
        </p>
      </ConfirmDialog>
    </>
  );
}

// ------------------------------------------------------------
// Tool 4 — API Request Inspector
// ------------------------------------------------------------

function RequestInspectorPanel() {
  const [path, setPath] = useState('');
  const [method, setMethod] = useState('');
  const [statusClass, setStatusClass] = useState('');
  const [minDurationMs, setMinDurationMs] = useState('');

  const state = useDevResource(
    (options) =>
      devApi.requests(
        {
          path: path || undefined,
          method: method || undefined,
          statusClass: statusClass || undefined,
          minDurationMs: minDurationMs || undefined,
          limit: 200,
        },
        options
      ),
    [path, method, statusClass, minDurationMs],
    { pollMs: 10_000 }
  );

  return (
    <Resource state={state} what="the request inspector">
      {(data) => (
        <div className="space-y-4">
          <Panel
            title="Filters"
            actions={
              <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                Refresh
              </Button>
            }
          >
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <SearchBox value={path} onChange={setPath} placeholder="Path contains…" />
              <Select label="Method" value={method} onChange={(event) => setMethod(event.target.value)}>
                <option value="">Any</option>
                {['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].map((verb) => (
                  <option key={verb} value={verb}>
                    {verb}
                  </option>
                ))}
              </Select>
              <Select
                label="Status class"
                value={statusClass}
                onChange={(event) => setStatusClass(event.target.value)}
              >
                <option value="">Any</option>
                {['2xx', '3xx', '4xx', '5xx'].map((klass) => (
                  <option key={klass} value={klass}>
                    {klass}
                  </option>
                ))}
              </Select>
              <TextInput
                label="Slower than (ms)"
                type="number"
                min="0"
                value={minDurationMs}
                onChange={(event) => setMinDurationMs(event.target.value)}
              />
            </div>
            <Note>
              {data.matched} matching, {data.buffered} of {data.capacity} buffered
              {data.dropped > 0 ? `, ${data.dropped} aged out` : ''}. {data.note}
            </Note>
          </Panel>

          <Panel title="Requests">
            <DataTable
              dense
              sticky
              rows={data.entries}
              rowKey={(row) => `${row.requestId}-${row.at}`}
              empty={<Empty title="No requests match" detail="Widen the filters, or wait for traffic." />}
              columns={[
                { key: 'at', header: 'When', render: (row) => <Time value={row.at} /> },
                {
                  key: 'status',
                  header: 'Status',
                  render: (row) => <Pill tone={statusTone(row.status)}>{row.status}</Pill>,
                },
                { key: 'method', header: 'Method', mono: true },
                { key: 'path', header: 'Path', mono: true },
                {
                  key: 'durationMs',
                  header: 'ms',
                  align: 'right',
                  render: (row) => (
                    <span
                      className={
                        row.durationMs >= 1000
                          ? 'font-semibold text-red-600 dark:text-red-400'
                          : row.durationMs >= 500
                            ? 'text-amber-600 dark:text-amber-400'
                            : ''
                      }
                    >
                      {row.durationMs}
                    </span>
                  ),
                },
                { key: 'role', header: 'Role', render: (row) => row.role ?? 'anon' },
                {
                  key: 'userId',
                  header: 'User',
                  render: (row) => (row.userId ? <Id value={row.userId} /> : '—'),
                },
                {
                  key: 'requestId',
                  header: 'Trace',
                  render: (row) => (
                    <Link
                      to={`/dev/trace?id=${encodeURIComponent(row.requestId)}`}
                      className="font-mono text-[0.7rem] text-[#006633] underline dark:text-green-400"
                    >
                      {row.requestId.slice(0, 8)}…
                    </Link>
                  ),
                },
              ]}
            />
          </Panel>
        </div>
      )}
    </Resource>
  );
}

// ------------------------------------------------------------
// Tool 20 — Dependency Health
// ------------------------------------------------------------

function DependenciesPanel() {
  const state = useDevResource((options) => devApi.dependencies(options), []);

  return (
    <Resource state={state} what="dependency health">
      {(data) => (
        <div className="space-y-4">
          <Panel
            title="External dependencies"
            description="Each row is a real network call made when this page loaded."
            tone={data.status === 'ok' ? 'default' : 'warning'}
            actions={
              <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                Re-probe
              </Button>
            }
          >
            <DataTable
              rows={data.checks}
              rowKey={(row) => row.name}
              columns={[
                {
                  key: 'status',
                  header: '',
                  width: '8rem',
                  render: (row) => <Pill tone={statusTone(row.status)}>{row.status}</Pill>,
                },
                {
                  key: 'name',
                  header: 'Dependency',
                  render: (row) => (
                    <span className="font-medium">
                      {row.name}
                      {row.critical && (
                        <span className="ml-1.5 text-[0.65rem] uppercase text-slate-400">critical</span>
                      )}
                    </span>
                  ),
                },
                { key: 'detail', header: 'Detail', render: (row) => row.detail ?? row.reason ?? '—' },
                { key: 'ms', header: 'ms', align: 'right', mono: true },
              ]}
            />
            <Note>{data.note}</Note>
          </Panel>

          <Panel title="Installed versions" description="From the API's own package.json.">
            <DataTable
              dense
              rows={Object.entries(data.installed?.runtime ?? {}).map(([name, version]) => ({
                name,
                version,
              }))}
              rowKey={(row) => row.name}
              empty={<Empty title="No dependency list available" />}
              columns={[
                { key: 'name', header: 'Package', mono: true },
                { key: 'version', header: 'Declared', mono: true },
              ]}
            />
            <JsonView value={data} />
          </Panel>
        </div>
      )}
    </Resource>
  );
}

const PANELS = {
  health: HealthPanel,
  metrics: MetricsPanel,
  errors: ErrorLogPanel,
  requests: RequestInspectorPanel,
  dependencies: DependenciesPanel,
};

export default function MonitoringPanels({ toolId }) {
  const Component = PANELS[toolId];
  return Component ? <Component /> : <Empty title="This tool is not available in this build." />;
}
