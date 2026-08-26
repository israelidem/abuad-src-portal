/**
 * User panels.
 *
 * Tool 6 View As User, 7 Permission Inspector, 8 Account Inspector.
 *
 * Tools 6 and 8 both start from "which account", so they share a picker. The
 * picker searches by name, email or id — id because the console's own tables
 * hand you a uuid and pasting it is the workflow.
 */

import { useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, Eye, RefreshCw, Shield, X } from 'lucide-react';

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
  Time,
} from '../../../components/dev/DevUI.jsx';
import { useDevResource } from '../../../components/dev/useDevResource.js';

// ------------------------------------------------------------
// Shared picker
// ------------------------------------------------------------

/**
 * Account picker.
 *
 * Lifted out because tools 6 and 8 would otherwise contain the same list twice,
 * and the two would drift — one gaining a role filter the other lacks, which is
 * the sort of inconsistency that makes a console feel unfinished.
 */
function UserPicker({ onSelect, selectedId }) {
  const [search, setSearch] = useState('');
  const [role, setRole] = useState('');
  const [active, setActive] = useState('');
  const [page, setPage] = useState(1);

  const state = useDevResource(
    (options) =>
      devApi.users(
        {
          search: search || undefined,
          role: role || undefined,
          isActive: active || undefined,
          page,
          limit: 10,
        },
        options
      ),
    [search, role, active, page]
  );

  return (
    <Panel title="Choose an account" description="Search by name, email address or account id.">
      <div className="grid gap-3 sm:grid-cols-[1fr_9rem_9rem]">
        <SearchBox
          value={search}
          onChange={(value) => {
            setSearch(value);
            setPage(1);
          }}
          placeholder="Name, email or id…"
        />
        <Select
          label="Role"
          value={role}
          onChange={(event) => {
            setRole(event.target.value);
            setPage(1);
          }}
        >
          <option value="">Any role</option>
          {Object.entries(ROLE_LABELS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </Select>
        <Select
          label="Status"
          value={active}
          onChange={(event) => {
            setActive(event.target.value);
            setPage(1);
          }}
        >
          <option value="">Any status</option>
          <option value="true">Active</option>
          <option value="false">Deactivated</option>
        </Select>
      </div>

      <div className="mt-3">
        <Resource state={state} what="the account list" skeleton={<TableSkeleton rows={4} columns={4} />}>
          {(data) => (
            <>
              <DataTable
                dense
                rows={data.users}
                rowKey={(row) => row.id}
                empty={<Empty title="No account matches" detail="Try a different search term." />}
                columns={[
                  {
                    key: 'fullName',
                    header: 'Account',
                    render: (row) => (
                      <span>
                        <span className="block font-medium text-slate-900 dark:text-white">
                          {row.fullName ?? '(no name)'}
                        </span>
                        <span className="block text-[0.7rem] text-slate-500 dark:text-slate-400">
                          {row.email}
                        </span>
                      </span>
                    ),
                  },
                  {
                    key: 'role',
                    header: 'Role',
                    render: (row) => <Pill>{ROLE_LABELS[row.role] ?? row.role}</Pill>,
                  },
                  {
                    key: 'isActive',
                    header: 'Status',
                    render: (row) => (
                      <Pill tone={row.isActive ? 'good' : 'bad'}>
                        {row.isActive ? 'active' : 'deactivated'}
                      </Pill>
                    ),
                  },
                  { key: 'ticketCount', header: 'Reports', align: 'right' },
                  {
                    key: 'select',
                    header: '',
                    render: (row) => (
                      <Button
                        variant={selectedId === row.id ? 'primary' : 'secondary'}
                        onClick={() => onSelect(row.id)}
                      >
                        {selectedId === row.id ? 'Selected' : 'Select'}
                      </Button>
                    ),
                  },
                ]}
              />
              <Pager pagination={data.pagination} onPage={setPage} />
            </>
          )}
        </Resource>
      </div>
    </Panel>
  );
}

// ------------------------------------------------------------
// Tool 6 — View As User
// ------------------------------------------------------------

function ViewAsPanel() {
  const [userId, setUserId] = useState(null);

  const state = useDevResource(
    (options) => (userId ? devApi.viewAs(userId, options) : Promise.resolve(null)),
    [userId]
  );

  return (
    <div className="space-y-4">
      {/* The read-only guarantee, stated before anything is selected. It is the
          first thing somebody needs to know about this tool, and burying it in a
          tooltip would invite the assumption that this is a session switcher. */}
      <div className="flex items-start gap-2 rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900 dark:border-blue-900/60 dark:bg-blue-950/40 dark:text-blue-200">
        <Eye size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
        <div>
          <p className="font-semibold">Read-only inspection. No session is created.</p>
          <p className="mt-1 text-xs leading-relaxed">
            This computes what an account can see and do. It does not issue a token for them, so no
            privilege is transferred and nothing you do here is attributed to them. Every use is
            recorded in the audit log against your account.
          </p>
        </div>
      </div>

      <UserPicker onSelect={setUserId} selectedId={userId} />

      {!userId ? (
        <Panel>
          <Empty
            icon={Eye}
            title="No account selected"
            detail="Pick an account above to see the permissions, navigation and data it can reach."
          />
        </Panel>
      ) : (
        <Resource state={state} what="the view-as summary">
          {(data) =>
            !data ? null : (
              <div className="space-y-4">
                <Panel
                  title={data.target.fullName ?? data.target.email}
                  description={data.disclaimer}
                  actions={
                    <>
                      <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                        Refresh
                      </Button>
                      <Button icon={X} variant="ghost" onClick={() => setUserId(null)}>
                        Clear
                      </Button>
                    </>
                  }
                >
                  <FieldList>
                    <Field label="Account id">
                      <Id value={data.target.id} chars={16} />
                    </Field>
                    <Field label="Email">{data.target.email}</Field>
                    <Field label="Effective role" mono={false}>
                      <Pill>{ROLE_LABELS[data.effectiveRole] ?? data.effectiveRole}</Pill>
                      <span className="ml-2 font-mono text-[0.7rem] text-slate-400">
                        rank {data.rank}
                      </span>
                    </Field>
                    <Field label="Status" mono={false}>
                      <Pill tone={data.target.isActive ? 'good' : 'bad'}>
                        {data.target.isActive ? 'active' : 'deactivated'}
                      </Pill>
                    </Field>
                    {data.blockedBy && (
                      <Field label="Blocked by" mono={false}>
                        <span className="text-red-700 dark:text-red-300">{data.blockedBy}</span>
                      </Field>
                    )}
                    <Field label="Faculty / department">
                      {[data.target.faculty, data.target.department].filter(Boolean).join(' · ')}
                    </Field>
                    <Field label="Joined" mono={false}>
                      <Time value={data.target.createdAt} absolute />
                    </Field>
                  </FieldList>
                </Panel>

                <Panel title="What they can reach" description="Counted from live rows, not inferred.">
                  <StatGrid>
                    <Stat label="Own reports" value={data.reach.ownTickets} />
                    <Stat label="Assigned to them" value={data.reach.assignedTickets} />
                    <Stat
                      label="Visible on the board"
                      value={data.reach.visibleTicketsOnBoard}
                      hint="recomputed with the real visibility rule"
                    />
                    <Stat label="Unread notifications" value={data.reach.unreadNotifications} />
                    <Stat label="Comments" value={data.reach.comments} />
                    <Stat label="Votes" value={data.reach.votes} />
                    <Stat label="Registered devices" value={data.reach.registeredDevices} />
                  </StatGrid>
                </Panel>

                <Panel title="Navigation they would see">
                  <div className="flex flex-wrap gap-2">
                    {Object.entries(data.navigation).map(([key, allowed]) => (
                      <Pill key={key} tone={allowed ? 'good' : 'neutral'}>
                        {allowed ? '✓' : '✕'} {key}
                      </Pill>
                    ))}
                  </div>
                </Panel>

                <Panel title="Capabilities" description="Each row names the file that enforces it.">
                  <DataTable
                    dense
                    rows={data.capabilities}
                    rowKey={(row) => row.id}
                    columns={[
                      {
                        key: 'granted',
                        header: '',
                        width: '4rem',
                        render: (row) => (
                          <Pill tone={row.granted ? 'good' : 'neutral'}>
                            {row.granted ? 'yes' : 'no'}
                          </Pill>
                        ),
                      },
                      { key: 'label', header: 'Capability' },
                      { key: 'requires', header: 'Requires', mono: true },
                      { key: 'enforcedBy', header: 'Enforced by', mono: true },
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
// Tool 7 — Permission Inspector
// ------------------------------------------------------------

function PermissionsPanel() {
  const state = useDevResource((options) => devApi.permissions(options), []);

  return (
    <Resource state={state} what="the permission matrix">
      {(data) => (
        <div className="space-y-4">
          <Panel
            title="Role hierarchy"
            description="Ranks come from the same module the middleware imports, so this cannot disagree with the API."
          >
            <div className="flex flex-wrap gap-2">
              {data.roles.map((role) => (
                <Pill key={role.role} tone={role.role === 'DEV' ? 'info' : 'neutral'}>
                  {ROLE_LABELS[role.role] ?? role.role} · {role.rank}
                </Pill>
              ))}
            </div>
            <ul className="mt-3 list-disc space-y-1 pl-5 text-xs text-slate-500 dark:text-slate-400">
              {data.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          </Panel>

          <Panel
            title="Capability matrix"
            description="Roles are ordered lowest rank first, so a gap — a lower role holding something a higher one does not — is visible at a glance."
          >
            <DataTable
              dense
              sticky
              rows={data.capabilities}
              rowKey={(row) => row.id}
              columns={[
                {
                  key: 'label',
                  header: 'Capability',
                  render: (row) => (
                    <span>
                      <span className="block font-medium">{row.label}</span>
                      <span className="block font-mono text-[0.65rem] text-slate-400">{row.id}</span>
                    </span>
                  ),
                },
                { key: 'requires', header: 'Requires', mono: true },
                ...data.roles.map((role) => ({
                  key: role.role,
                  header: ROLE_LABELS[role.role] ?? role.role,
                  align: 'right',
                  render: (row) =>
                    row.grantedTo.includes(role.role) ? (
                      <CheckCircle2
                        size={14}
                        className="ml-auto text-green-600 dark:text-green-400"
                        aria-label="granted"
                      />
                    ) : (
                      <span className="text-slate-300 dark:text-slate-600" aria-label="not granted">
                        ·
                      </span>
                    ),
                })),
                { key: 'enforcedBy', header: 'Enforced by', mono: true },
              ]}
            />
            <Note>
              The only requirement a Super Admin does not satisfy is DEV. That is deliberate: the
              developer console is the software maintainer&apos;s surface, not a higher tier of
              portal administration.
            </Note>
            <JsonView value={data} />
          </Panel>
        </div>
      )}
    </Resource>
  );
}

// ------------------------------------------------------------
// Tool 8 — Account Inspector
// ------------------------------------------------------------

function AccountInspectorPanel() {
  const [userId, setUserId] = useState(null);

  const state = useDevResource(
    (options) => (userId ? devApi.user(userId, options) : Promise.resolve(null)),
    [userId]
  );

  return (
    <div className="space-y-4">
      <UserPicker onSelect={setUserId} selectedId={userId} />

      {!userId ? (
        <Panel>
          <Empty
            icon={Shield}
            title="No account selected"
            detail="Pick an account to see its profile, activity, devices and moderation history."
          />
        </Panel>
      ) : (
        <Resource state={state} what="the account">
          {(data) =>
            !data ? null : (
              <div className="space-y-4">
                <Panel
                  title={data.profile.fullName ?? data.profile.email}
                  actions={
                    <>
                      <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                        Refresh
                      </Button>
                      <Link
                        to={`/dev/view-as`}
                        className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-slate-300 px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        <Eye size={13} aria-hidden="true" />
                        View as
                      </Link>
                    </>
                  }
                >
                  <FieldList>
                    <Field label="Account id">
                      <Id value={data.profile.id} chars={16} />
                    </Field>
                    <Field label="Email">{data.profile.email}</Field>
                    <Field label="Matric number">{data.profile.matricNumber}</Field>
                    <Field label="Role" mono={false}>
                      <Pill>{ROLE_LABELS[data.profile.role] ?? data.profile.role}</Pill>
                    </Field>
                    <Field label="Status" mono={false}>
                      <Pill tone={data.profile.isActive ? 'good' : 'bad'}>
                        {data.profile.isActive ? 'active' : 'deactivated'}
                      </Pill>
                    </Field>
                    <Field label="Email domain verified" mono={false}>
                      <Pill tone={data.profile.emailVerifiedDomain ? 'good' : 'neutral'}>
                        {data.profile.emailVerifiedDomain ? 'yes' : 'no'}
                      </Pill>
                    </Field>
                    <Field label="Faculty">{data.profile.faculty}</Field>
                    <Field label="Academic department">{data.profile.department}</Field>
                    <Field label="SRC desk">
                      {data.profile.srcDepartment
                        ? `${data.profile.srcDepartment.name} (${data.profile.srcDepartment.isActive ? 'active' : 'retired'})`
                        : null}
                    </Field>
                    <Field label="Created" mono={false}>
                      <Time value={data.profile.createdAt} absolute />
                    </Field>
                    <Field label="Updated" mono={false}>
                      <Time value={data.profile.updatedAt} absolute />
                    </Field>
                  </FieldList>
                  <Note>{data.notes.join(' ')}</Note>
                </Panel>

                <Panel title="Activity">
                  <StatGrid>
                    {Object.entries(data.counts).map(([key, value]) => (
                      <Stat key={key} label={key.replace(/([A-Z])/g, ' $1')} value={value} />
                    ))}
                    <Stat
                      label="Moderated comments"
                      value={data.moderationActionsAgainstTheirComments}
                      tone={data.moderationActionsAgainstTheirComments > 0 ? 'warn' : 'good'}
                      hint="hidden or rejected"
                    />
                  </StatGrid>
                </Panel>

                <Panel
                  title="Registered devices"
                  description="Push endpoints are shown as fingerprints. Identical fingerprints are the same device; the URL is never returned."
                >
                  <DataTable
                    dense
                    rows={data.devices}
                    rowKey={(row) => row.id}
                    empty={
                      <Empty
                        title="No devices"
                        detail="This account has no Web Push subscription, so it only sees notifications by opening the portal."
                      />
                    }
                    columns={[
                      {
                        key: 'endpointFingerprint',
                        header: 'Fingerprint',
                        render: (row) => <Id value={row.endpointFingerprint} chars={12} />,
                      },
                      {
                        key: 'userAgent',
                        header: 'User agent',
                        render: (row) => (
                          <span className="block max-w-md truncate" title={row.userAgent ?? ''}>
                            {row.userAgent ?? '—'}
                          </span>
                        ),
                      },
                      { key: 'createdAt', header: 'Registered', render: (row) => <Time value={row.createdAt} /> },
                    ]}
                  />
                </Panel>

                <Panel title="Recent reports they filed">
                  <DataTable
                    dense
                    rows={data.recentTickets}
                    rowKey={(row) => row.id}
                    empty={<Empty title="No reports" />}
                    columns={[
                      {
                        key: 'ticketNumber',
                        header: 'Number',
                        render: (row) => (
                          <Link
                            to={`/dev/report-inspector?id=${encodeURIComponent(row.ticketNumber)}`}
                            className="font-mono text-xs text-[#006633] underline dark:text-green-400"
                          >
                            {row.ticketNumber}
                          </Link>
                        ),
                      },
                      { key: 'status', header: 'Status', render: (row) => <Pill>{row.status}</Pill> },
                      { key: 'category', header: 'Category', mono: true },
                      {
                        key: 'isAnonymous',
                        header: 'Anonymous',
                        render: (row) => (row.isAnonymous ? <Pill tone="info">yes</Pill> : 'no'),
                      },
                      { key: 'createdAt', header: 'Filed', render: (row) => <Time value={row.createdAt} /> },
                    ]}
                  />
                </Panel>

                <Panel title="Their recent administrative actions">
                  <DataTable
                    dense
                    rows={data.recentAudit}
                    rowKey={(row) => row.id}
                    empty={
                      <Empty
                        title="No audited actions"
                        detail="Expected for a student account — the audit trail records administrative actions."
                      />
                    }
                    columns={[
                      { key: 'createdAt', header: 'When', render: (row) => <Time value={row.createdAt} /> },
                      { key: 'action', header: 'Action', mono: true },
                      { key: 'entityType', header: 'Target type', mono: true },
                      {
                        key: 'entityId',
                        header: 'Target',
                        render: (row) => <Id value={row.entityId} />,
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
  'view-as': ViewAsPanel,
  permissions: PermissionsPanel,
  accounts: AccountInspectorPanel,
};

export default function UserPanels({ toolId }) {
  const Component = PANELS[toolId];
  return Component ? <Component /> : <Empty title="This tool is not available in this build." />;
}
