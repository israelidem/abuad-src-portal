/**
 * Diagnostics panels.
 *
 * Tool 5 API Tester, 21 Performance Profiler, 25 Connection Monitor,
 * 33 Request / Trace ID Search.
 *
 * THE API TESTER RUNS IN THE BROWSER, AND THAT IS THE SECURITY DECISION
 * ------------------------------------------------------------
 * The natural design is a server endpoint that takes a URL and fetches it. That
 * endpoint is a server-side request forger: it makes arbitrary requests from
 * inside the deployment's network, where the cloud metadata service, the
 * database and every internal host are reachable. "Restrict it to our own
 * paths" turns into a URL-parsing exercise, and URL parsing is a source of
 * bypasses rather than a defence.
 *
 * So requests are issued here, from the browser, with the developer's own
 * session token. Nothing is lost — the caller already holds a token with exactly
 * these privileges, so the tester can reach nothing their account cannot — and
 * the SSRF surface never exists. The server's only contribution is the catalog
 * of endpoints, which is static data.
 */

import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Play, RefreshCw, Search, Send } from 'lucide-react';

import { devApi } from '../../../lib/api.js';
import { getAccessToken } from '../../../lib/supabase.js';
import { useToast } from '../../../context/ToastContext.jsx';
import {
  Button,
  ConfirmDialog,
  CopyButton,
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
  Select,
  Stat,
  StatGrid,
  TextArea,
  TextInput,
  Time,
} from '../../../components/dev/DevUI.jsx';
import { useDevResource } from '../../../components/dev/useDevResource.js';
import { statusTone } from '../../../components/dev/format.js';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:5000';

// ------------------------------------------------------------
// Tool 5 — API Tester
// ------------------------------------------------------------

function ApiTesterPanel() {
  const toast = useToast();
  const [method, setMethod] = useState('GET');
  const [path, setPath] = useState('/api/auth/me');
  const [body, setBody] = useState('');
  const [sendAuth, setSendAuth] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [filter, setFilter] = useState('');

  const catalog = useDevResource((options) => devApi.apiCatalog(options), []);

  const execute = async () => {
    setBusy(true);
    setResult(null);

    const startedAt = performance.now();

    try {
      const headers = {};
      if (sendAuth) {
        const token = await getAccessToken();
        if (token) headers.Authorization = `Bearer ${token}`;
      }

      let parsedBody;
      if (method !== 'GET' && body.trim()) {
        try {
          parsedBody = JSON.stringify(JSON.parse(body));
          headers['Content-Type'] = 'application/json';
        } catch {
          toast.error('The request body is not valid JSON.');
          setBusy(false);
          return;
        }
      }

      const response = await fetch(`${API_BASE}${path}`, {
        method,
        headers,
        body: parsedBody,
      });

      const text = await response.text();
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }

      setResult({
        status: response.status,
        statusText: response.statusText,
        durationMs: Math.round(performance.now() - startedAt),
        // The request id the API returns in a header. Copyable straight into the
        // trace tool, which is the whole point of requestContext setting it.
        requestId: response.headers.get('X-Request-Id'),
        headers: Object.fromEntries([...response.headers.entries()]),
        body: parsed,
        raw: parsed ? null : text.slice(0, 4000),
      });
      setConfirming(false);
    } catch (err) {
      setResult({
        status: 0,
        statusText: 'Network error',
        durationMs: Math.round(performance.now() - startedAt),
        error: err.message,
      });
    } finally {
      setBusy(false);
    }
  };

  const endpoints = (catalog.data?.endpoints ?? []).filter((endpoint) =>
    `${endpoint.method} ${endpoint.path} ${endpoint.label} ${endpoint.group}`
      .toLowerCase()
      .includes(filter.toLowerCase())
  );

  return (
    <>
      <div className="space-y-4">
        {catalog.data?.execution && (
          <Note>
            {catalog.data.execution.why}{' '}
            {catalog.data.execution.rules.join(' ')}
          </Note>
        )}

        <Panel title="Request">
          <div className="grid gap-3 sm:grid-cols-[8rem_1fr_auto] sm:items-end">
            <Select label="Method" value={method} onChange={(event) => setMethod(event.target.value)}>
              {['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].map((verb) => (
                <option key={verb} value={verb}>
                  {verb}
                </option>
              ))}
            </Select>
            <TextInput
              label="Path"
              mono
              value={path}
              onChange={(event) => setPath(event.target.value)}
              placeholder="/api/tickets?status=PENDING"
              hint={`Sent to ${API_BASE}`}
            />
            <Button
              variant="primary"
              icon={Send}
              busy={busy}
              onClick={() => (method === 'GET' ? execute() : setConfirming(true))}
            >
              Send
            </Button>
          </div>

          {method !== 'GET' && (
            <div className="mt-3">
              <TextArea
                label="Body (JSON)"
                value={body}
                onChange={(event) => setBody(event.target.value)}
                rows={6}
                placeholder='{ "status": "IN_PROGRESS" }'
              />
            </div>
          )}

          <label className="mt-3 flex items-start gap-2 text-sm text-slate-700 dark:text-slate-300">
            <input
              type="checkbox"
              checked={sendAuth}
              onChange={(event) => setSendAuth(event.target.checked)}
              className="mt-0.5 rounded border-slate-300 dark:border-slate-700"
            />
            <span>
              Send my access token
              <span className="mt-0.5 block text-xs text-slate-500 dark:text-slate-400">
                Uncheck to see what an anonymous caller gets — the quickest way to verify a route is
                actually protected.
              </span>
            </span>
          </label>
        </Panel>

        {result && (
          <Panel
            title={`${result.status} ${result.statusText}`}
            tone={result.status >= 400 || result.status === 0 ? 'warning' : 'default'}
          >
            <StatGrid>
              <Stat
                label="Status"
                value={result.status}
                tone={result.status === 0 ? 'bad' : statusTone(result.status) === 'good' ? 'good' : 'warn'}
              />
              <Stat label="Duration" value={`${result.durationMs} ms`} />
              <Stat label="Request id" value={result.requestId ? `${result.requestId.slice(0, 8)}…` : '—'} />
            </StatGrid>

            {result.requestId && (
              <FieldList>
                <Field label="Trace this request">
                  <span className="inline-flex items-center gap-1">
                    {result.requestId}
                    <CopyButton value={result.requestId} />
                  </span>
                </Field>
              </FieldList>
            )}

            {result.error && <Note tone="warn">{result.error}</Note>}

            {result.body !== undefined && result.body !== null && (
              <JsonView value={result.body} label="Response body" open />
            )}
            {result.raw && (
              <details className="mt-3 rounded-lg border border-slate-200 dark:border-slate-800">
                <summary className="cursor-pointer px-3 py-2 text-xs font-semibold">
                  Non-JSON response
                </summary>
                <pre className="max-h-64 overflow-auto border-t border-slate-200 px-3 py-2 font-mono text-[0.7rem] dark:border-slate-800">
                  {result.raw}
                </pre>
              </details>
            )}
            {result.headers && <JsonView value={result.headers} label="Response headers" />}
          </Panel>
        )}

        <Panel title="Endpoint catalog" description="Click one to load it into the form above.">
          <TextInput
            label="Filter"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="tickets, admin, dev…"
          />
          <div className="mt-3">
            <DataTable
              dense
              rows={endpoints}
              rowKey={(row, index) => `${row.method}-${row.path}-${index}`}
              empty={<Empty title="No endpoint matches" />}
              columns={[
                {
                  key: 'method',
                  header: 'Method',
                  render: (row) => (
                    <Pill tone={row.method === 'GET' ? 'good' : 'warn'}>{row.method}</Pill>
                  ),
                },
                {
                  key: 'path',
                  header: 'Path',
                  render: (row) => (
                    <button
                      type="button"
                      onClick={() => {
                        setMethod(row.method);
                        setPath(row.path);
                        setResult(null);
                      }}
                      className="font-mono text-xs text-[#006633] underline dark:text-green-400"
                    >
                      {row.path}
                    </button>
                  ),
                },
                { key: 'label', header: 'What it is' },
                { key: 'group', header: 'Group' },
              ]}
            />
          </div>
        </Panel>
      </div>

      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={execute}
        title={`${method} ${path}`}
        confirmLabel="Send it"
        busy={busy}
      >
        <p>
          This is not a GET, so it will really change data — with your own permissions, against the{' '}
          <code className="font-mono text-xs">{API_BASE}</code> deployment.
        </p>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          The endpoint&apos;s own guards still apply: rate limits, validation, role checks, and any
          typed confirmation it requires.
        </p>
      </ConfirmDialog>
    </>
  );
}

// ------------------------------------------------------------
// Tool 21 — Performance Profiler
// ------------------------------------------------------------

function PerformancePanel() {
  const toast = useToast();
  const [probe, setProbe] = useState(null);
  const [busy, setBusy] = useState(false);

  const state = useDevResource((options) => devApi.performance({ limit: 60 }, options), [], {
    pollMs: 15_000,
  });

  const runProbe = async () => {
    setBusy(true);
    try {
      setProbe(await devApi.performanceProbe(5));
    } catch (err) {
      toast.error(err.displayMessage);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Resource state={state} what="the profiler">
      {(data) => (
        <div className="space-y-4">
          <Panel
            title="Event loop"
            description="Lag is the number that explains “slow, but the database is fine”. It means the loop was blocked."
            actions={
              <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                Refresh
              </Button>
            }
          >
            <StatGrid>
              <Stat label="Current" value={data.eventLoop.currentMs === null ? '—' : `${data.eventLoop.currentMs} ms`} />
              <Stat label="p50" value={data.eventLoop.p50Ms === null ? '—' : `${data.eventLoop.p50Ms} ms`} />
              <Stat
                label="p95"
                value={data.eventLoop.p95Ms === null ? '—' : `${data.eventLoop.p95Ms} ms`}
                tone={data.eventLoop.p95Ms > 200 ? 'bad' : data.eventLoop.p95Ms > 50 ? 'warn' : 'good'}
              />
              <Stat label="Max" value={data.eventLoop.maxMs === null ? '—' : `${data.eventLoop.maxMs} ms`} />
              <Stat label="Samples" value={data.eventLoop.samples} />
            </StatGrid>
          </Panel>

          <Panel
            title="Routes by p95"
            description="Sorted by p95 rather than mean: an endpoint that is usually fast and occasionally terrible is the one users complain about, and a mean hides it."
          >
            <DataTable
              dense
              sticky
              rows={data.routes}
              rowKey={(row) => row.route}
              empty={<Empty title="No traffic recorded yet" detail="Use the portal for a moment, then refresh." />}
              columns={[
                { key: 'route', header: 'Route', mono: true },
                { key: 'count', header: 'Calls', align: 'right' },
                { key: 'p50', header: 'p50', align: 'right' },
                {
                  key: 'p95',
                  header: 'p95',
                  align: 'right',
                  render: (row) => (
                    <span
                      className={
                        row.p95 >= 1000
                          ? 'font-semibold text-red-600 dark:text-red-400'
                          : row.p95 >= 500
                            ? 'text-amber-600 dark:text-amber-400'
                            : ''
                      }
                    >
                      {row.p95}
                    </span>
                  ),
                },
                { key: 'p99', header: 'p99', align: 'right' },
                { key: 'max', header: 'max', align: 'right' },
                {
                  key: 'errorRatePct',
                  header: 'Errors',
                  align: 'right',
                  render: (row) => (
                    <span className={row.errors > 0 ? 'text-red-600 dark:text-red-400' : ''}>
                      {row.errorRatePct}%
                    </span>
                  ),
                },
              ]}
            />
            <Note>{data.note}</Note>
          </Panel>

          <Panel title="Slowest requests" description={data.thresholds.note}>
            <DataTable
              dense
              rows={data.slowestRequests}
              rowKey={(row) => `${row.requestId}-${row.at}`}
              empty={<Empty title="Nothing slower than 500ms" detail="That is the desired state." />}
              columns={[
                { key: 'at', header: 'When', render: (row) => <Time value={row.at} /> },
                { key: 'method', header: 'Method', mono: true },
                { key: 'path', header: 'Path', mono: true },
                {
                  key: 'durationMs',
                  header: 'ms',
                  align: 'right',
                  render: (row) => (
                    <span className={row.durationMs >= 1000 ? 'font-semibold text-red-600 dark:text-red-400' : ''}>
                      {row.durationMs}
                    </span>
                  ),
                },
                {
                  key: 'status',
                  header: 'Status',
                  render: (row) => <Pill tone={statusTone(row.status)}>{row.status}</Pill>,
                },
                { key: 'role', header: 'Role', render: (row) => row.role ?? 'anon' },
              ]}
            />
          </Panel>

          <Panel
            title="Latency probe"
            description="Times the round trips that dominate every request, measured from this instance rather than from a laptop."
            actions={
              <Button variant="primary" icon={Play} busy={busy} onClick={runProbe}>
                Run probe
              </Button>
            }
          >
            {!probe ? (
              <Empty
                title="Not run yet"
                detail="Performs a handful of real queries and reports min/median/max. Safe: it reads, five times."
              />
            ) : (
              <>
                <DataTable
                  dense
                  rows={Object.entries(probe.probes).map(([name, values]) => ({ name, ...values }))}
                  rowKey={(row) => row.name}
                  columns={[
                    { key: 'name', header: 'Probe', mono: true },
                    { key: 'detail', header: 'What it measures' },
                    { key: 'minMs', header: 'min', align: 'right' },
                    { key: 'medianMs', header: 'median', align: 'right' },
                    { key: 'maxMs', header: 'max', align: 'right' },
                  ]}
                />
                <Note>{probe.note}</Note>
              </>
            )}
            <JsonView value={data} />
          </Panel>
        </div>
      )}
    </Resource>
  );
}

// ------------------------------------------------------------
// Tool 25 — Connection Monitor
// ------------------------------------------------------------

function ConnectionsPanel() {
  const state = useDevResource((options) => devApi.connections(options), [], { pollMs: 10_000 });

  /**
   * The client half.
   *
   * Only the browser can measure its own link, so this samples the health
   * endpoint and keeps a short history. It is the number a developer actually
   * wants when a user says "it is slow" — round trip from a real client,
   * including whatever the network in between is doing.
   */
  const [samples, setSamples] = useState([]);
  const [online, setOnline] = useState(navigator.onLine);

  useEffect(() => {
    let cancelled = false;

    const ping = async () => {
      const startedAt = performance.now();
      try {
        await fetch(`${API_BASE}/health`, { cache: 'no-store' });
        if (cancelled) return;
        setSamples((current) => [...current.slice(-29), Math.round(performance.now() - startedAt)]);
      } catch {
        if (cancelled) return;
        setSamples((current) => [...current.slice(-29), null]);
      }
    };

    ping();
    const timer = setInterval(ping, 5_000);

    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  const valid = samples.filter((value) => value !== null);
  const failures = samples.filter((value) => value === null).length;

  return (
    <Resource state={state} what="connection state">
      {(data) => (
        <div className="space-y-4">
          <Note>{data.transport.detail}</Note>

          <Panel
            title="Your link to the API"
            description="Measured in this browser every five seconds against /health."
            tone={online ? 'default' : 'danger'}
          >
            <StatGrid>
              <Stat
                label="Browser online"
                value={online ? 'yes' : 'no'}
                tone={online ? 'good' : 'bad'}
              />
              <Stat label="Samples" value={samples.length} />
              <Stat
                label="Latest"
                value={valid.length ? `${valid.at(-1)} ms` : '—'}
                tone={valid.at(-1) > 1000 ? 'bad' : valid.at(-1) > 400 ? 'warn' : 'good'}
              />
              <Stat
                label="Median"
                value={
                  valid.length
                    ? `${[...valid].sort((a, b) => a - b)[Math.floor(valid.length / 2)]} ms`
                    : '—'
                }
              />
              <Stat
                label="Failed pings"
                value={failures}
                tone={failures > 0 ? 'bad' : 'good'}
              />
            </StatGrid>

            {/* A sparkline as bars. Recharts is already a dependency but it is
                heavy for thirty integers, and the admin analytics page is where
                it earns its size. */}
            <div className="mt-4 flex h-16 items-end gap-0.5" aria-hidden="true">
              {samples.map((value, index) => (
                <span
                  key={index}
                  title={value === null ? 'failed' : `${value} ms`}
                  style={{
                    height: value === null ? '100%' : `${Math.min(100, (value / 1000) * 100)}%`,
                  }}
                  className={`flex-1 rounded-t ${
                    value === null
                      ? 'bg-red-500'
                      : value > 1000
                        ? 'bg-red-400'
                        : value > 400
                          ? 'bg-amber-400'
                          : 'bg-[#006633]'
                  }`}
                />
              ))}
            </div>
            <p className="mt-1 text-[0.7rem] text-slate-500 dark:text-slate-400">
              Bars are capped at 1000ms. A full-height red bar is a failed request.
            </p>
          </Panel>

          <Panel title="Database connections">
            <StatGrid>
              <Stat label="In use" value={data.database.total} />
              <Stat
                label="Waiting"
                value={data.database.waiting}
                tone={data.database.waiting > 0 ? 'warn' : 'good'}
              />
              <Stat
                label="Longest idle-in-transaction"
                value={`${data.database.longestIdleInTransactionSeconds} s`}
                tone={data.database.longestIdleInTransactionSeconds > 30 ? 'bad' : 'good'}
                hint="holds locks and blocks vacuum"
              />
              <Stat label="Push devices" value={data.pushSubscriptions} />
              <Stat label="Cached sessions" value={data.sessionCache.size} />
            </StatGrid>

            <div className="mt-3 flex flex-wrap gap-2">
              {data.database.byState.map((row) => (
                <Pill key={row.state ?? 'unknown'}>
                  {row.state ?? 'unknown'}: {row.count}
                </Pill>
              ))}
            </div>

            {data.database.longestIdleInTransactionSeconds > 30 && (
              <Note tone="warn">
                A connection has been idle inside a transaction for over 30 seconds. That is what a
                leaked Prisma transaction looks like from the database side — invisible from the API,
                and it blocks vacuum while it lasts.
              </Note>
            )}

            <FieldList>
              <Field label="Transport model" mono={false}>
                {data.transport.model}
              </Field>
              <Field label="Maintenance mode" mono={false}>
                <Pill tone={data.maintenanceMode ? 'warn' : 'good'}>
                  {String(data.maintenanceMode)}
                </Pill>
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
// Tool 33 — Trace ID Search
// ------------------------------------------------------------

function TracePanel() {
  const [params, setParams] = useSearchParams();
  const linked = params.get('id') ?? '';

  const [input, setInput] = useState(linked);
  const [requestId, setRequestId] = useState(linked);

  useEffect(() => {
    if (requestId) setParams({ id: requestId }, { replace: true });
  }, [requestId, setParams]);

  const state = useDevResource(
    (options) => (requestId ? devApi.trace(requestId, options) : Promise.resolve(null)),
    [requestId]
  );

  return (
    <div className="space-y-4">
      <Panel
        title="Find a request"
        description="Paste the id from an error toast, an X-Request-Id header, or a link elsewhere in this console."
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            setRequestId(input.trim());
          }}
          className="flex flex-wrap items-end gap-2"
        >
          <TextInput
            label="Request id"
            mono
            value={input}
            onChange={(event) => setInput(event.target.value)}
            placeholder="0f8c1e5a-…"
            className="min-w-[18rem] flex-1"
          />
          <Button type="submit" variant="primary" icon={Search}>
            Search
          </Button>
        </form>
      </Panel>

      {!requestId ? (
        <Panel>
          <Empty
            icon={Search}
            title="No request id"
            detail="Every API response carries one in the X-Request-Id header, and every error response includes it in the body — which is what makes “it failed” a findable event."
          />
        </Panel>
      ) : (
        <Resource state={state} what="the trace">
          {(data) =>
            !data ? null : (
              <div className="space-y-4">
                <Panel
                  title={data.found ? 'Found' : 'Nothing recorded under this id'}
                  tone={data.found ? 'default' : 'warning'}
                >
                  <StatGrid>
                    <Stat label="Access records" value={data.access.length} />
                    <Stat
                      label="Errors"
                      value={data.errors.length}
                      tone={data.errors.length > 0 ? 'bad' : 'good'}
                    />
                    <Stat label="Audit rows" value={data.audit.length} />
                  </StatGrid>

                  {!data.found && (
                    <Note tone="warn">
                      Either the id is from a different instance, or this process has restarted since
                      — the access record and error live in memory. If the request performed an
                      administrative action, its audit row would still be here, so an empty result
                      also means it changed nothing.
                    </Note>
                  )}

                  <FieldList>
                    <Field label="Access retention" mono={false}>
                      {data.retention.access}
                    </Field>
                    <Field label="Audit retention" mono={false}>
                      {data.retention.audit}
                    </Field>
                  </FieldList>
                </Panel>

                <Panel title="Access record">
                  <DataTable
                    dense
                    rows={data.access}
                    rowKey={(row) => `${row.requestId}-${row.at}`}
                    empty={<Empty title="No access record" />}
                    columns={[
                      { key: 'at', header: 'When', render: (row) => <Time value={row.at} absolute /> },
                      { key: 'method', header: 'Method', mono: true },
                      { key: 'path', header: 'Path', mono: true },
                      {
                        key: 'status',
                        header: 'Status',
                        render: (row) => <Pill tone={statusTone(row.status)}>{row.status}</Pill>,
                      },
                      { key: 'durationMs', header: 'ms', align: 'right' },
                      { key: 'role', header: 'Role', render: (row) => row.role ?? 'anon' },
                      {
                        key: 'userId',
                        header: 'User',
                        render: (row) => (row.userId ? <Id value={row.userId} /> : '—'),
                      },
                    ]}
                  />
                </Panel>

                <Panel title="Errors" tone={data.errors.length > 0 ? 'danger' : 'default'}>
                  {data.errors.length === 0 ? (
                    <Empty title="No error" detail="This request did not produce a server error." />
                  ) : (
                    data.errors.map((error) => (
                      <div
                        key={error.id}
                        className="rounded-lg border border-red-200 p-3 dark:border-red-900/60"
                      >
                        <p className="text-sm font-semibold text-red-900 dark:text-red-200">
                          {error.name}: {error.message}
                        </p>
                        {error.code && (
                          <p className="mt-1 font-mono text-[0.7rem] text-red-700 dark:text-red-400">
                            code {error.code}
                          </p>
                        )}
                        {error.stack && (
                          <pre className="mt-2 max-h-64 overflow-auto rounded bg-slate-950 p-2 font-mono text-[0.65rem] leading-relaxed text-slate-200">
                            {error.stack}
                          </pre>
                        )}
                      </div>
                    ))
                  )}
                </Panel>

                <Panel title="Audit rows written during this request">
                  <DataTable
                    dense
                    rows={data.audit}
                    rowKey={(row) => row.id}
                    empty={
                      <Empty
                        title="No audit rows"
                        detail="This request performed no administrative action, or it failed before doing so."
                      />
                    }
                    columns={[
                      { key: 'at', header: 'When', render: (row) => <Time value={row.at} absolute /> },
                      { key: 'action', header: 'Action', mono: true },
                      {
                        key: 'actor',
                        header: 'By',
                        render: (row) => (row.actor ? `${row.actor.fullName} (${row.actor.role})` : 'system'),
                      },
                      {
                        key: 'target',
                        header: 'Target',
                        render: (row) => (
                          <span>
                            <span className="block font-mono text-[0.65rem] text-slate-500">
                              {row.target.type}
                            </span>
                            <Id value={row.target.id} />
                          </span>
                        ),
                      },
                      {
                        key: 'changes',
                        header: 'Change',
                        render: (row) =>
                          row.changes ? (
                            <code className="block max-w-md truncate font-mono text-[0.65rem]">
                              {JSON.stringify(row.changes)}
                            </code>
                          ) : (
                            '—'
                          ),
                      },
                    ]}
                  />
                  <JsonView value={data} />
                </Panel>
              </div>
            )
          }
        </Resource>
      )}
    </div>
  );
}

const PANELS = {
  'api-tester': ApiTesterPanel,
  performance: PerformancePanel,
  connections: ConnectionsPanel,
  trace: TracePanel,
};

export default function DiagnosticsPanels({ toolId }) {
  const Component = PANELS[toolId];
  return Component ? <Component /> : <Empty title="This tool is not available in this build." />;
}
