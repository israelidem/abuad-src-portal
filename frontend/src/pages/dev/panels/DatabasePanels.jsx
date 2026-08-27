/**
 * Database panels.
 *
 * Tool 14 Database Diagnostics, 15 Record Viewer, 29 Orphan Detector.
 *
 * All three are reads. The Record Viewer's panel makes a point of showing the
 * per-table note explaining which columns are deliberately absent — without
 * that, a developer looking for `tickets.author_id` concludes the tool is
 * incomplete and goes hunting for another route to the same data, which is
 * exactly the outcome the omission exists to prevent.
 */

import { useState } from 'react';
import { CheckCircle2, Database, RefreshCw } from 'lucide-react';

import { devApi } from '../../../lib/api.js';
import {
  Button,
  DataTable,
  Empty,
  Field,
  FieldList,
  Id,
  JsonView,
  Note,
  Pager,
  Panel,
  Pill,
  Resource,
  SearchBox,
  Select,
  Stat,
  StatGrid,
  TableSkeleton,
  Time,
} from '../../../components/dev/DevUI.jsx';
import { useDevResource } from '../../../components/dev/useDevResource.js';
import { formatBytes } from '../../../components/dev/format.js';

// ------------------------------------------------------------
// Tool 14 — Database Diagnostics
// ------------------------------------------------------------

/** Pulls one probe out of the response by name. */
const probeOf = (data, name) => data.probes.find((probe) => probe.name === name);

function DbDiagnosticsPanel() {
  const state = useDevResource((options) => devApi.dbDiagnostics(options), []);

  return (
    <Resource state={state} what="database diagnostics">
      {(data) => {
        const connectivity = probeOf(data, 'connectivity');
        const tables = probeOf(data, 'tables');
        const indexes = probeOf(data, 'indexes');
        const connections = probeOf(data, 'connections');
        const statements = probeOf(data, 'statements');
        const sequences = probeOf(data, 'sequences');
        const enums = probeOf(data, 'enums');
        const rls = probeOf(data, 'rowSecurity');

        return (
          <div className="space-y-4">
            <Panel
              title="Connection"
              tone={data.ok ? 'default' : 'warning'}
              actions={
                <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                  Refresh
                </Button>
              }
            >
              {connectivity?.ok ? (
                <>
                  <StatGrid>
                    <Stat
                      label="Round trip"
                      value={`${connectivity.data.roundTripMs} ms`}
                      tone={connectivity.data.roundTripMs > 300 ? 'warn' : 'good'}
                    />
                    <Stat label="Database" value={connectivity.data.database} />
                    <Stat label="Connected as" value={connectivity.data.role} />
                    <Stat label="Version" value={connectivity.data.version} />
                  </StatGrid>
                  <FieldList>
                    <Field label="Server started" mono={false}>
                      <Time value={connectivity.data.serverStartedAt} absolute />
                    </Field>
                  </FieldList>
                </>
              ) : (
                <Note tone="warn">{connectivity?.reason ?? 'Connectivity probe unavailable.'}</Note>
              )}

              {data.failed.length > 0 && (
                <Note tone="warn">
                  Unavailable probes: {data.failed.join(', ')}. Each is independent, so the rest of
                  this page is still accurate.
                </Note>
              )}
            </Panel>

            <Panel
              title="Tables"
              description="Row counts are the statistics collector's estimates — an exact count of every table would be a full scan of the database on page load."
              tone={tables?.data?.missing?.length ? 'danger' : 'default'}
            >
              {tables?.data?.missing?.length > 0 && (
                <div
                  role="alert"
                  className="mb-3 rounded-lg border border-red-300 bg-red-50 p-3 text-xs text-red-900 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200"
                >
                  <p className="font-semibold">
                    {tables.data.missing.length} expected table(s) do not exist:{' '}
                    <code className="font-mono">{tables.data.missing.join(', ')}</code>
                  </p>
                  <p className="mt-1">
                    A migration in backend/prisma/sql has not been applied. This is the failure that
                    makes the portal quietly run on defaults.
                  </p>
                </div>
              )}

              <DataTable
                dense
                sticky
                rows={tables?.data?.tables ?? []}
                rowKey={(row) => row.table}
                empty={<Empty title="No table statistics available" />}
                columns={[
                  { key: 'table', header: 'Table', mono: true },
                  {
                    key: 'live_rows',
                    header: 'Rows (est.)',
                    align: 'right',
                    render: (row) => Number(row.live_rows).toLocaleString(),
                  },
                  {
                    key: 'dead_rows',
                    header: 'Dead',
                    align: 'right',
                    render: (row) => (
                      <span
                        className={
                          Number(row.dead_rows) > Number(row.live_rows) && Number(row.dead_rows) > 1000
                            ? 'text-amber-600 dark:text-amber-400'
                            : ''
                        }
                      >
                        {Number(row.dead_rows).toLocaleString()}
                      </span>
                    ),
                  },
                  {
                    key: 'total_bytes',
                    header: 'Total',
                    align: 'right',
                    render: (row) => formatBytes(row.total_bytes),
                  },
                  {
                    key: 'index_bytes',
                    header: 'Indexes',
                    align: 'right',
                    render: (row) => formatBytes(row.index_bytes),
                  },
                  {
                    key: 'last_autovacuum',
                    header: 'Autovacuum',
                    render: (row) => <Time value={row.last_autovacuum} />,
                  },
                ]}
              />
            </Panel>

            <Panel
              title="Index usage"
              description="Least-scanned first. A large index with zero scans is paying a write cost for nothing — though a freshly restored database legitimately shows zeros everywhere."
            >
              <DataTable
                dense
                rows={indexes?.data?.indexes ?? []}
                rowKey={(row) => row.index}
                empty={<Empty title="No index statistics available" />}
                columns={[
                  { key: 'table', header: 'Table', mono: true },
                  { key: 'index', header: 'Index', mono: true },
                  {
                    key: 'scans',
                    header: 'Scans',
                    align: 'right',
                    render: (row) => (
                      <span className={Number(row.scans) === 0 ? 'text-amber-600 dark:text-amber-400' : ''}>
                        {Number(row.scans).toLocaleString()}
                      </span>
                    ),
                  },
                  { key: 'bytes', header: 'Size', align: 'right', render: (row) => formatBytes(row.bytes) },
                ]}
              />
            </Panel>

            <Panel title="Connections">
              {connections?.ok ? (
                <>
                  <StatGrid>
                    <Stat label="Max" value={connections.data.maxConnections} />
                    <Stat label="In use" value={connections.data.total} />
                    <Stat label="Waiting" value={connections.data.waiting} />
                    <Stat
                      label="Longest active query"
                      value={`${connections.data.longestActiveQuerySeconds} s`}
                      tone={connections.data.longestActiveQuerySeconds > 10 ? 'warn' : 'good'}
                    />
                  </StatGrid>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {connections.data.byState.map((row) => (
                      <Pill key={row.state ?? 'unknown'}>
                        {row.state ?? 'unknown'}: {row.count}
                      </Pill>
                    ))}
                  </div>
                  <Note>{connections.data.note}</Note>
                </>
              ) : (
                <Note tone="warn">{connections?.reason}</Note>
              )}
            </Panel>

            <Panel title="Slowest statements">
              {statements?.data?.available === false ? (
                <Note>{statements.data.reason}</Note>
              ) : (
                <DataTable
                  dense
                  rows={statements?.data?.statements ?? []}
                  rowKey={(row, index) => index}
                  empty={<Empty title="No statement statistics" />}
                  columns={[
                    {
                      key: 'query',
                      header: 'Statement',
                      render: (row) => (
                        <span className="block max-w-xl truncate font-mono text-[0.7rem]" title={row.query}>
                          {row.query}
                        </span>
                      ),
                    },
                    { key: 'calls', header: 'Calls', align: 'right' },
                    { key: 'totalMs', header: 'Total ms', align: 'right' },
                    { key: 'meanMs', header: 'Mean ms', align: 'right' },
                    { key: 'rows', header: 'Rows', align: 'right' },
                  ]}
                />
              )}
            </Panel>

            <Panel
              title="Row-level security"
              description="Prisma connects as the table owner and bypasses RLS, so these policies are the safety net for a leaked anon key rather than the primary control — which is exactly why they are easy to get wrong unnoticed."
              tone={rls?.data?.withoutRls?.length ? 'warning' : 'default'}
            >
              {rls?.data?.withoutRls?.length > 0 && (
                <Note tone="warn">
                  RLS is not enabled on: <code className="font-mono">{rls.data.withoutRls.join(', ')}</code>
                </Note>
              )}
              <DataTable
                dense
                rows={rls?.data?.tables ?? []}
                rowKey={(row) => row.table}
                empty={<Empty title="No RLS information" />}
                columns={[
                  { key: 'table', header: 'Table', mono: true },
                  {
                    key: 'rls_enabled',
                    header: 'RLS',
                    render: (row) => (
                      <Pill tone={row.rls_enabled ? 'good' : 'bad'}>
                        {row.rls_enabled ? 'enabled' : 'off'}
                      </Pill>
                    ),
                  },
                  { key: 'policies', header: 'Policies', align: 'right' },
                ]}
              />
            </Panel>

            <Panel
              title="Enums"
              description="The database's own labels. A missing label makes a role or status unassignable while every JavaScript check believes it exists — the trap migrations 03, 07 and 12 all warn about."
            >
              <DataTable
                dense
                rows={enums?.data?.enums ?? []}
                rowKey={(row) => row.enum}
                empty={<Empty title="No enums" />}
                columns={[
                  { key: 'enum', header: 'Type', mono: true },
                  {
                    key: 'labels',
                    header: 'Labels',
                    render: (row) => (
                      <span className="flex flex-wrap gap-1">
                        {(row.labels ?? []).map((label) => (
                          <Pill key={label}>{label}</Pill>
                        ))}
                      </span>
                    ),
                  },
                ]}
              />
            </Panel>

            <Panel
              title="Sequences"
              description="A ticket-number sequence behind the table produces a unique-constraint violation on the next submission — which presents as “students cannot file reports”."
            >
              <DataTable
                dense
                rows={sequences?.data?.sequences ?? []}
                rowKey={(row) => row.sequence}
                empty={<Empty title="No sequences" />}
                columns={[
                  { key: 'sequence', header: 'Sequence', mono: true },
                  {
                    key: 'last_value',
                    header: 'Last value',
                    align: 'right',
                    mono: true,
                    render: (row) =>
                      row.last_value === null ? (
                        <span className="text-slate-400 dark:text-slate-500">unused</span>
                      ) : (
                        String(row.last_value)
                      ),
                  },
                  { key: 'start_value', header: 'Start', align: 'right', mono: true },
                  { key: 'increment_by', header: 'Step', align: 'right', mono: true },
                ]}
              />
              {sequences?.data?.note && <Note>{sequences.data.note}</Note>}
              <JsonView value={data} />
            </Panel>
          </div>
        );
      }}
    </Resource>
  );
}

// ------------------------------------------------------------
// Tool 15 — Record Viewer
// ------------------------------------------------------------

function RecordViewerPanel() {
  const [model, setModel] = useState('tickets');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);

  const catalog = useDevResource((options) => devApi.dbModels(options), []);

  const state = useDevResource(
    (options) => devApi.dbRecords({ model, search: search || undefined, page, limit: 25 }, options),
    [model, search, page]
  );

  return (
    <div className="space-y-4">
      <Panel
        title="Table"
        description="Tables and columns come from a server-side allow-list. No SQL is accepted from this page."
      >
        <div className="grid gap-3 sm:grid-cols-[14rem_1fr]">
          <Select
            label="Table"
            value={model}
            onChange={(event) => {
              setModel(event.target.value);
              setSearch('');
              setPage(1);
            }}
          >
            {(catalog.data?.models ?? []).map((entry) => (
              <option key={entry.key} value={entry.key}>
                {entry.label}
              </option>
            ))}
          </Select>
          <div>
            <span className="block text-xs font-medium text-slate-600 dark:text-slate-300">
              Search
            </span>
            <div className="mt-1">
              <SearchBox
                value={search}
                onChange={(value) => {
                  setSearch(value);
                  setPage(1);
                }}
                placeholder={
                  state.data?.searchable?.length
                    ? `Searches: ${state.data.searchable.join(', ')}`
                    : 'This table has no searchable columns'
                }
              />
            </div>
          </div>
        </div>

        {catalog.data?.policy && (
          <ul className="mt-3 list-disc space-y-1 pl-5 text-xs text-slate-500 dark:text-slate-400">
            {catalog.data.policy.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
      </Panel>

      <Resource state={state} what="the records" skeleton={<TableSkeleton rows={8} columns={6} />}>
        {(data) => (
          <Panel
            title={`${data.label} — ${data.pagination.total.toLocaleString()} rows`}
            actions={
              <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                Refresh
              </Button>
            }
          >
            {/* The omission note. See this file's header for why it is
                prominent rather than a footnote. */}
            {data.note && <Note>{data.note}</Note>}

            <div className="mt-3">
              <DataTable
                dense
                sticky
                rows={data.rows}
                rowKey={(row, index) => row.id ?? row.key ?? index}
                empty={
                  <Empty
                    icon={Database}
                    title="No rows"
                    detail={search ? 'No row matches that search.' : 'This table is empty.'}
                  />
                }
                columns={data.columns.map((column) => ({
                  key: column,
                  header: column,
                  mono: true,
                  render: (row) => {
                    const value = row[column];
                    if (value === null || value === undefined) {
                      return <span className="text-slate-400 dark:text-slate-500">null</span>;
                    }
                    if (typeof value === 'boolean') {
                      return <Pill tone={value ? 'good' : 'neutral'}>{String(value)}</Pill>;
                    }
                    if (Array.isArray(value)) {
                      return value.length ? value.join(', ') : <span className="text-slate-400">[]</span>;
                    }
                    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
                      return <Time value={value} />;
                    }
                    if (typeof value === 'string' && value.length === 36 && value.includes('-')) {
                      return <Id value={value} />;
                    }
                    if (typeof value === 'string' && value.length > 60) {
                      return (
                        <span className="block max-w-md truncate" title={value}>
                          {value}
                        </span>
                      );
                    }
                    return String(value);
                  },
                }))}
              />
            </div>

            <Pager pagination={data.pagination} onPage={setPage} />
            <JsonView value={data} />
          </Panel>
        )}
      </Resource>
    </div>
  );
}

// ------------------------------------------------------------
// Tool 29 — Orphan Detector
// ------------------------------------------------------------

function OrphansPanel() {
  const state = useDevResource((options) => devApi.orphans(options), []);

  return (
    <Resource state={state} what="the orphan report">
      {(data) => (
        <div className="space-y-4">
          <Panel
            title="Summary"
            tone={data.totalFindings > 0 ? 'warning' : 'default'}
            actions={
              <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                Re-scan
              </Button>
            }
          >
            <StatGrid>
              <Stat
                label="Findings"
                value={data.totalFindings}
                tone={data.totalFindings > 0 ? 'warn' : 'good'}
              />
              <Stat label="Checks run" value={data.checks.length} />
              <Stat
                label="Unavailable"
                value={data.unavailable.length}
                tone={data.unavailable.length > 0 ? 'warn' : 'good'}
              />
            </StatGrid>
            <Note>{data.policy}</Note>
          </Panel>

          {data.checks.map((check) => (
            <Panel
              key={check.name}
              title={check.name.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase())}
              tone={check.ok && check.data?.count > 0 ? 'warning' : 'default'}
            >
              {!check.ok ? (
                <Note tone="warn">
                  This check could not run: {check.reason}. That is not the same as a clean result.
                </Note>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <Pill tone={check.data.count > 0 ? 'warn' : 'good'}>
                      {check.data.count} finding{check.data.count === 1 ? '' : 's'}
                    </Pill>
                    <span className="font-mono text-[0.7rem] text-slate-400">{check.ms} ms</span>
                  </div>

                  <FieldList>
                    <Field label="Impact" mono={false}>
                      {check.data.impact}
                    </Field>
                    <Field label="Remedy" mono={false}>
                      {check.data.remedy}
                    </Field>
                  </FieldList>

                  {check.data.count > 0 && check.data.sample?.length > 0 && (
                    <div className="mt-3">
                      <DataTable
                        dense
                        rows={check.data.sample}
                        rowKey={(row, index) => row.id ?? index}
                        columns={Object.keys(check.data.sample[0]).map((key) => ({
                          key,
                          header: key,
                          mono: true,
                          render: (row) => {
                            const value = row[key];
                            if (value === null || value === undefined) return 'null';
                            if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
                              return <Time value={value} />;
                            }
                            if (typeof value === 'string' && value.length === 36) {
                              return <Id value={value} />;
                            }
                            return String(value);
                          },
                        }))}
                      />
                    </div>
                  )}

                  {check.data.count === 0 && (
                    <div className="mt-2 flex items-center gap-1.5 text-xs text-green-700 dark:text-green-400">
                      <CheckCircle2 size={13} aria-hidden="true" />
                      Nothing found.
                    </div>
                  )}
                </>
              )}
            </Panel>
          ))}

          <Panel title="Raw">
            <JsonView value={data} open />
          </Panel>
        </div>
      )}
    </Resource>
  );
}

const PANELS = {
  'db-diagnostics': DbDiagnosticsPanel,
  'db-records': RecordViewerPanel,
  orphans: OrphansPanel,
};

export default function DatabasePanels({ toolId }) {
  const Component = PANELS[toolId];
  return Component ? <Component /> : <Empty title="This tool is not available in this build." />;
}
