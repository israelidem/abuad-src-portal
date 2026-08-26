/**
 * Report panels.
 *
 * Tool 9 Report Inspector, 10 Audit Log Explorer, 32 Event Timeline.
 *
 * The Report Inspector accepts `?id=` in the URL so other panels can link
 * straight to a ticket — the account inspector and the timeline both do. That is
 * what makes the console navigable rather than a set of thirty-five dead ends.
 *
 * The anonymity rule is surfaced rather than silently applied: when a report is
 * anonymous the panel says the author is withheld and why, and points at the
 * audited reveal action. A blank field would read as missing data and send
 * somebody looking for another way to get it.
 */

import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { EyeOff, RefreshCw, Search } from 'lucide-react';

import { devApi } from '../../../lib/api.js';
import { ROLE_LABELS } from '../../../lib/roles.js';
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
  TextInput,
  Time,
} from '../../../components/dev/DevUI.jsx';
import { useDevResource } from '../../../components/dev/useDevResource.js';
import { statusTone } from '../../../components/dev/format.js';

// ------------------------------------------------------------
// Tool 9 — Report Inspector
// ------------------------------------------------------------

function ReportInspectorPanel() {
  const [params, setParams] = useSearchParams();
  const linked = params.get('id');

  const [reference, setReference] = useState(linked ?? '');
  const [selected, setSelected] = useState(linked ?? null);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);

  // Keep the URL in step so the panel can be linked to and bookmarked.
  useEffect(() => {
    if (selected) setParams({ id: selected }, { replace: true });
  }, [selected, setParams]);

  const list = useDevResource(
    (options) =>
      devApi.tickets({ search: search || undefined, status: status || undefined, page, limit: 10 }, options),
    [search, status, page]
  );

  const detail = useDevResource(
    (options) => (selected ? devApi.ticket(selected, options) : Promise.resolve(null)),
    [selected]
  );

  return (
    <div className="space-y-4">
      <Panel title="Find a report" description="By ticket number (SRC-000142) or by id.">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            setSelected(reference.trim() || null);
          }}
          className="flex flex-wrap items-end gap-2"
        >
          <TextInput
            label="Ticket number or id"
            mono
            value={reference}
            onChange={(event) => setReference(event.target.value)}
            placeholder="SRC-000142"
            className="min-w-[14rem] flex-1"
          />
          <Button type="submit" variant="primary" icon={Search}>
            Inspect
          </Button>
        </form>

        <div className="mt-4 grid gap-3 sm:grid-cols-[1fr_11rem]">
          <SearchBox
            value={search}
            onChange={(value) => {
              setSearch(value);
              setPage(1);
            }}
            placeholder="Browse: number or id contains…"
          />
          <Select
            label="Status"
            value={status}
            onChange={(event) => {
              setStatus(event.target.value);
              setPage(1);
            }}
          >
            <option value="">Any status</option>
            {['PENDING', 'IN_PROGRESS', 'RESOLVED', 'CLOSED', 'REOPENED'].map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </Select>
        </div>

        <div className="mt-3">
          <Resource state={list} what="the report list" skeleton={<TableSkeleton rows={4} columns={5} />}>
            {(data) => (
              <>
                <DataTable
                  dense
                  rows={data.tickets}
                  rowKey={(row) => row.id}
                  empty={<Empty title="No reports match" />}
                  columns={[
                    {
                      key: 'ticketNumber',
                      header: 'Number',
                      render: (row) => (
                        <button
                          type="button"
                          onClick={() => {
                            setReference(row.ticketNumber);
                            setSelected(row.ticketNumber);
                          }}
                          className="font-mono text-xs text-[#006633] underline dark:text-green-400"
                        >
                          {row.ticketNumber}
                        </button>
                      ),
                    },
                    { key: 'status', header: 'Status', render: (row) => <Pill>{row.status}</Pill> },
                    { key: 'category', header: 'Category', mono: true },
                    { key: 'urgency', header: 'Urgency', mono: true },
                    {
                      key: 'flags',
                      header: 'Flags',
                      render: (row) => (
                        <span className="flex flex-wrap gap-1">
                          {row.isAnonymous && <Pill tone="info">anon</Pill>}
                          {row.isFlagged && <Pill tone="bad">flagged</Pill>}
                          {!row.isPublic && <Pill tone="neutral">private</Pill>}
                        </span>
                      ),
                    },
                    { key: 'commentCount', header: 'Comments', align: 'right' },
                    { key: 'upvoteCount', header: 'Votes', align: 'right' },
                    { key: 'createdAt', header: 'Filed', render: (row) => <Time value={row.createdAt} /> },
                  ]}
                />
                <Pager pagination={data.pagination} onPage={setPage} />
              </>
            )}
          </Resource>
        </div>
      </Panel>

      {!selected ? (
        <Panel>
          <Empty title="No report selected" detail="Enter a ticket number above, or pick one from the list." />
        </Panel>
      ) : (
        <Resource state={detail} what="the report">
          {(data) =>
            !data ? null : (
              <div className="space-y-4">
                <Panel
                  title={data.ticket.ticketNumber}
                  description={`${data.ticket.category} · ${data.ticket.urgency} urgency · ${data.ticket.status}`}
                  actions={
                    <Button icon={RefreshCw} onClick={detail.refresh} busy={detail.loading}>
                      Refresh
                    </Button>
                  }
                >
                  {data.anonymity.anonymous && (
                    <div className="mb-4 flex items-start gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900 dark:border-blue-900/60 dark:bg-blue-950/40 dark:text-blue-200">
                      <EyeOff size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                      <p>{data.anonymity.note}</p>
                    </div>
                  )}

                  <FieldList>
                    <Field label="Id">
                      <Id value={data.ticket.id} chars={16} />
                    </Field>
                    <Field label="Author" mono={false}>
                      {data.author ? (
                        <span>
                          {data.author.fullName}{' '}
                          <Pill>{ROLE_LABELS[data.author.role] ?? data.author.role}</Pill>{' '}
                          <span className="font-mono text-[0.7rem] text-slate-400">
                            {data.author.email}
                          </span>
                        </span>
                      ) : (
                        <span className="text-slate-500 dark:text-slate-400">
                          withheld (anonymous report)
                        </span>
                      )}
                    </Field>
                    <Field label="Assigned to" mono={false}>
                      {data.ticket.assignedTo
                        ? `${data.ticket.assignedTo.fullName} (${data.ticket.assignedTo.role})`
                        : null}
                    </Field>
                    <Field label="Department" mono={false}>
                      {data.ticket.departmentRef
                        ? `${data.ticket.departmentRef.name}${data.ticket.departmentRef.isActive ? '' : ' (retired)'}`
                        : 'none — this report is in no desk\u2019s queue'}
                    </Field>
                    <Field label="Faculty">{data.ticket.faculty}</Field>
                    <Field label="Location">{data.ticket.locationText}</Field>
                    <Field label="Description" mono={false}>
                      <span className="whitespace-pre-wrap">{data.ticket.description}</span>
                    </Field>
                    <Field label="Filed" mono={false}>
                      <Time value={data.ticket.createdAt} absolute />
                    </Field>
                    <Field label="Last updated" mono={false}>
                      <Time value={data.ticket.updatedAt} absolute />
                    </Field>
                  </FieldList>
                </Panel>

                <Panel title="SLA" tone={data.sla.breached ? 'warning' : 'default'}>
                  <StatGrid>
                    <Stat
                      label="Due"
                      value={data.sla.dueAt ? new Date(data.sla.dueAt).toISOString().slice(0, 16).replace('T', ' ') : '—'}
                    />
                    <Stat
                      label="Resolved"
                      value={
                        data.sla.resolvedAt
                          ? new Date(data.sla.resolvedAt).toISOString().slice(0, 16).replace('T', ' ')
                          : '—'
                      }
                    />
                    <Stat
                      label="Resolution"
                      value={data.sla.resolutionHours === null ? '—' : `${data.sla.resolutionHours} h`}
                    />
                    <Stat
                      label="Breached"
                      value={data.sla.breached === null ? 'n/a' : data.sla.breached ? 'yes' : 'no'}
                      tone={data.sla.breached ? 'bad' : 'good'}
                    />
                  </StatGrid>
                  {data.sla.note && <Note tone="warn">{data.sla.note}</Note>}
                </Panel>

                <Panel title={`Timeline (${data.events.length})`}>
                  <DataTable
                    dense
                    rows={data.events}
                    rowKey={(row) => row.id}
                    empty={<Empty title="No events" />}
                    columns={[
                      { key: 'createdAt', header: 'When', render: (row) => <Time value={row.createdAt} /> },
                      { key: 'type', header: 'Event', mono: true },
                      {
                        key: 'change',
                        header: 'Change',
                        render: (row) =>
                          row.fromValue || row.toValue ? `${row.fromValue ?? '—'} → ${row.toValue ?? '—'}` : '—',
                      },
                      {
                        key: 'actor',
                        header: 'By',
                        render: (row) => (row.actor ? `${row.actor.fullName} (${row.actor.role})` : 'system'),
                      },
                    ]}
                  />
                </Panel>

                <Panel
                  title={`Comments (${data.comments.length})`}
                  description="Includes internal notes, hidden comments and soft-deleted rows — the whole thread as stored."
                >
                  <DataTable
                    dense
                    rows={data.comments}
                    rowKey={(row) => row.id}
                    empty={<Empty title="No comments" />}
                    columns={[
                      { key: 'createdAt', header: 'When', render: (row) => <Time value={row.createdAt} /> },
                      {
                        key: 'author',
                        header: 'Author',
                        render: (row) =>
                          row.author ? `${row.author.fullName} (${row.author.role})` : 'withheld',
                      },
                      {
                        key: 'body',
                        header: 'Comment',
                        render: (row) => (
                          <span className="block max-w-xl whitespace-pre-wrap">{row.body}</span>
                        ),
                      },
                      {
                        key: 'state',
                        header: 'State',
                        render: (row) => (
                          <span className="flex flex-wrap gap-1">
                            <Pill tone={row.moderationStatus === 'APPROVED' ? 'good' : 'warn'}>
                              {row.moderationStatus}
                            </Pill>
                            {row.isInternal && <Pill tone="neutral">internal</Pill>}
                            {row.isHidden && <Pill tone="bad">hidden</Pill>}
                            {row.deletedAt && <Pill tone="bad">deleted</Pill>}
                          </span>
                        ),
                      },
                      {
                        key: 'moderationReason',
                        header: 'Filter',
                        render: (row) =>
                          row.moderationReason ? (
                            <span className="block max-w-xs text-xs">{row.moderationReason}</span>
                          ) : (
                            '—'
                          ),
                      },
                    ]}
                  />
                </Panel>

                <Panel title="Attachments">
                  <DataTable
                    dense
                    rows={data.ticket.attachments}
                    rowKey={(row) => row.id}
                    empty={<Empty title="No attachments" />}
                    columns={[
                      { key: 'storagePath', header: 'Path', mono: true },
                      { key: 'mimeType', header: 'Type', mono: true },
                      {
                        key: 'sizeBytes',
                        header: 'Size',
                        align: 'right',
                        render: (row) => `${Math.round(row.sizeBytes / 1024)} KB`,
                      },
                      { key: 'createdAt', header: 'Added', render: (row) => <Time value={row.createdAt} /> },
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

// ------------------------------------------------------------
// Tool 10 — Audit Log Explorer
// ------------------------------------------------------------

function AuditPanel() {
  const [action, setAction] = useState('');
  const [entityType, setEntityType] = useState('');
  const [actorId, setActorId] = useState('');
  const [search, setSearch] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(1);

  const facets = useDevResource((options) => devApi.auditFacets(options), []);

  const state = useDevResource(
    (options) =>
      devApi.audit(
        {
          action: action || undefined,
          entityType: entityType || undefined,
          actorId: actorId || undefined,
          search: search || undefined,
          from: from || undefined,
          to: to || undefined,
          page,
          limit: 50,
        },
        options
      ),
    [action, entityType, actorId, search, from, to, page]
  );

  const reset = () => {
    setAction('');
    setEntityType('');
    setActorId('');
    setSearch('');
    setFrom('');
    setTo('');
    setPage(1);
  };

  return (
    <div className="space-y-4">
      <Panel
        title="Filters"
        description="The date range and text search are what this adds over the super-admin audit view."
        actions={
          <>
            <Button onClick={reset}>Reset</Button>
            <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
              Refresh
            </Button>
          </>
        }
      >
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <Select
            label="Action"
            value={action}
            onChange={(event) => {
              setAction(event.target.value);
              setPage(1);
            }}
          >
            <option value="">Any action</option>
            {(facets.data?.actions ?? []).map((row) => (
              <option key={row.action} value={row.action}>
                {row.action} ({row.count})
              </option>
            ))}
          </Select>

          <Select
            label="Entity type"
            value={entityType}
            onChange={(event) => {
              setEntityType(event.target.value);
              setPage(1);
            }}
          >
            <option value="">Any type</option>
            {(facets.data?.entityTypes ?? []).map((row) => (
              <option key={row.entityType} value={row.entityType}>
                {row.entityType} ({row.count})
              </option>
            ))}
          </Select>

          <Select
            label="Actor"
            value={actorId}
            onChange={(event) => {
              setActorId(event.target.value);
              setPage(1);
            }}
          >
            <option value="">Anyone</option>
            {(facets.data?.topActors ?? []).map((row) => (
              <option key={row.actorId ?? 'system'} value={row.actorId ?? ''}>
                {row.name ?? 'system'} ({row.count})
              </option>
            ))}
          </Select>

          <TextInput
            label="From"
            type="datetime-local"
            value={from}
            onChange={(event) => {
              setFrom(event.target.value);
              setPage(1);
            }}
          />
          <TextInput
            label="To"
            type="datetime-local"
            value={to}
            onChange={(event) => {
              setTo(event.target.value);
              setPage(1);
            }}
          />
          <div>
            <span className="block text-xs font-medium text-slate-600 dark:text-slate-300">Search</span>
            <div className="mt-1">
              <SearchBox
                value={search}
                onChange={(value) => {
                  setSearch(value);
                  setPage(1);
                }}
                placeholder="action, type or target id…"
              />
            </div>
          </div>
        </div>

        {facets.data && (
          <Note>
            {facets.data.total.toLocaleString()} audit rows,
            {facets.data.oldestEntry
              ? ` oldest ${new Date(facets.data.oldestEntry).toISOString().slice(0, 10)}`
              : ' none yet'}
            . This view reads the same table as the super-admin audit page and changes nothing.
          </Note>
        )}
      </Panel>

      <Resource state={state} what="the audit trail">
        {(data) => (
          <Panel title={`${data.pagination.total.toLocaleString()} matching rows`}>
            <DataTable
              dense
              rows={data.entries}
              rowKey={(row) => row.id}
              empty={<Empty title="No audit rows match" detail="Widen the date range or clear the filters." />}
              columns={[
                { key: 'timestamp', header: 'When', render: (row) => <Time value={row.timestamp} /> },
                { key: 'action', header: 'Action', mono: true },
                {
                  key: 'actor',
                  header: 'By',
                  render: (row) =>
                    row.actor ? (
                      <span>
                        {row.actor.name}{' '}
                        <Pill>{ROLE_LABELS[row.actor.role] ?? row.actor.role}</Pill>
                      </span>
                    ) : (
                      'system'
                    ),
                },
                {
                  key: 'target',
                  header: 'Target',
                  render: (row) => (
                    <span>
                      <span className="block font-mono text-[0.7rem] text-slate-500">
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
                      <ul className="space-y-0.5">
                        {Object.entries(row.changes).map(([field, value]) => (
                          <li key={field} className="font-mono text-[0.7rem]">
                            {field}:{' '}
                            {value && typeof value === 'object' && 'from' in value
                              ? `${JSON.stringify(value.from)} → ${JSON.stringify(value.to)}`
                              : JSON.stringify(value)}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      '—'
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
                { key: 'ipAddress', header: 'IP', mono: true },
              ]}
            />
            <Pager pagination={data.pagination} onPage={setPage} />
            <JsonView value={data} />
          </Panel>
        )}
      </Resource>
    </div>
  );
}

// ------------------------------------------------------------
// Tool 32 — Event Timeline
// ------------------------------------------------------------

const SOURCE_TONE = {
  'ticket-event': 'neutral',
  audit: 'info',
  moderation: 'warn',
  notification: 'good',
};

function TimelinePanel() {
  const [hours, setHours] = useState('24');
  const [ticketId, setTicketId] = useState('');
  const [userId, setUserId] = useState('');
  const [sources, setSources] = useState(new Set(Object.keys(SOURCE_TONE)));

  const state = useDevResource(
    (options) =>
      devApi.timeline(
        {
          hours,
          ticketId: ticketId || undefined,
          userId: userId || undefined,
          limit: 100,
        },
        options
      ),
    [hours, ticketId, userId]
  );

  const toggleSource = (source) => {
    setSources((current) => {
      const next = new Set(current);
      if (next.has(source)) next.delete(source);
      else next.add(source);
      return next;
    });
  };

  return (
    <div className="space-y-4">
      <Panel
        title="Window"
        description="Four separate histories on one clock: ticket events, audit rows, moderation decisions and notifications."
        actions={
          <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
            Refresh
          </Button>
        }
      >
        <div className="grid gap-3 sm:grid-cols-3">
          <Select label="Last" value={hours} onChange={(event) => setHours(event.target.value)}>
            {[
              ['1', '1 hour'],
              ['6', '6 hours'],
              ['24', '24 hours'],
              ['72', '3 days'],
              ['168', '7 days'],
              ['720', '30 days'],
            ].map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
          <TextInput
            label="Ticket id (optional)"
            mono
            value={ticketId}
            onChange={(event) => setTicketId(event.target.value)}
            placeholder="uuid"
          />
          <TextInput
            label="User id (optional)"
            mono
            value={userId}
            onChange={(event) => setUserId(event.target.value)}
            placeholder="uuid"
          />
        </div>

        {/* Source filtering is client-side deliberately: the server already
            capped each source, and re-fetching to hide a column would throw
            away rows already paid for. */}
        <div className="mt-3 flex flex-wrap gap-2">
          {Object.keys(SOURCE_TONE).map((source) => (
            <button key={source} type="button" onClick={() => toggleSource(source)}>
              <Pill tone={sources.has(source) ? SOURCE_TONE[source] : 'neutral'}>
                {sources.has(source) ? '✓' : '✕'} {source}
              </Pill>
            </button>
          ))}
        </div>
      </Panel>

      <Resource state={state} what="the timeline">
        {(data) => {
          const visible = data.entries.filter((entry) => sources.has(entry.source));

          return (
            <Panel
              title={`${visible.length} of ${data.entries.length} entries`}
              description={`Since ${new Date(data.window.since).toISOString().replace('T', ' ').slice(0, 16)} UTC`}
              tone={data.truncated ? 'warning' : 'default'}
            >
              {data.truncated && <Note tone="warn">{data.note}</Note>}

              <DataTable
                dense
                rows={visible}
                rowKey={(row) => `${row.source}-${row.id}`}
                empty={
                  <Empty
                    title="Nothing in this window"
                    detail="Widen the window, or clear the ticket and user filters."
                  />
                }
                columns={[
                  { key: 'at', header: 'When', render: (row) => <Time value={row.at} /> },
                  {
                    key: 'source',
                    header: 'Source',
                    render: (row) => <Pill tone={SOURCE_TONE[row.source]}>{row.source}</Pill>,
                  },
                  { key: 'label', header: 'Event', mono: true },
                  {
                    key: 'detail',
                    header: 'Detail',
                    render: (row) => (
                      <span className="block max-w-xl truncate" title={row.detail ?? ''}>
                        {row.detail ?? '—'}
                      </span>
                    ),
                  },
                  {
                    key: 'actor',
                    header: 'By',
                    render: (row) =>
                      row.actor ? `${row.actor.fullName ?? 'unknown'} (${row.actor.role ?? '—'})` : 'system',
                  },
                  {
                    key: 'subject',
                    header: 'Subject',
                    render: (row) =>
                      row.subject ? (
                        <span>
                          <span className="block font-mono text-[0.65rem] text-slate-500">
                            {row.subject.type}
                          </span>
                          <Id value={row.subject.label ?? row.subject.id} />
                        </span>
                      ) : (
                        '—'
                      ),
                  },
                ]}
              />

              <div className="mt-3 flex flex-wrap gap-2">
                {Object.entries(data.sources).map(([source, count]) => (
                  <Pill key={source} tone={statusTone('neutral')}>
                    {source}: {count}
                  </Pill>
                ))}
              </div>

              <JsonView value={data} />
            </Panel>
          );
        }}
      </Resource>
    </div>
  );
}

const PANELS = {
  'report-inspector': ReportInspectorPanel,
  audit: AuditPanel,
  timeline: TimelinePanel,
};

export default function ReportPanels({ toolId }) {
  const Component = PANELS[toolId];
  return Component ? <Component /> : <Empty title="This tool is not available in this build." />;
}
