/**
 * Configuration panels.
 *
 * Tool 16 Cache Manager, 17 Feature Flags, 18 Environment, 19 Deployment,
 * 30 System Configuration.
 *
 * The Environment panel is the one to read carefully. It shows *presence*, never
 * values, for anything that carries authority — not a prefix, not a hash, not a
 * length. The reasoning is in the header of backend/src/services/devEnvironment.js
 * and is repeated in the UI, because a developer who expects to see the value and
 * does not will otherwise assume the panel is broken and go looking for the value
 * somewhere less careful.
 */

import { useState } from 'react';
import { KeyRound, Play, Plus, RefreshCw, Rocket, Trash2, Zap } from 'lucide-react';

import { devApi } from '../../../lib/api.js';
import { useToast } from '../../../context/ToastContext.jsx';
import {
  Button,
  ConfirmDialog,
  DataTable,
  Empty,
  Field,
  FieldList,
  JsonView,
  Note,
  Panel,
  Pill,
  Resource,
  Select,
  Stat,
  StatGrid,
  TextInput,
  Time,
} from '../../../components/dev/DevUI.jsx';
import { useDevResource } from '../../../components/dev/useDevResource.js';

// ------------------------------------------------------------
// Tool 16 — Cache Manager
// ------------------------------------------------------------

function CachePanel() {
  const toast = useToast();
  const [target, setTarget] = useState(null);
  const [userId, setUserId] = useState('');
  const [busy, setBusy] = useState(false);

  const state = useDevResource((options) => devApi.cache(options), [], { pollMs: 15_000 });

  // Only a full session flush needs the typed phrase — a per-user invalidation
  // affects one person's next request. The server enforces the same distinction.
  const needsPhrase = (key) => (key === 'authSessions' || key === 'all') && !userId.trim();

  const clear = async (phrase) => {
    setBusy(true);
    try {
      const result = await devApi.clearCache({
        target,
        ...(userId.trim() && (target === 'authSessions' || target === 'all')
          ? { userId: userId.trim() }
          : {}),
        ...(needsPhrase(target) ? { confirm: phrase } : {}),
      });
      toast.success(`Cleared: ${result.cleared.join(', ')}.`);
      setTarget(null);
      state.refresh();
    } catch (err) {
      toast.error(err.displayMessage);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Resource state={state} what="the cache state">
        {(data) => (
          <div className="space-y-4">
            <Panel
              title="Caches"
              description="Every one of these is safe only because something invalidates it at the right moment. The invalidation rule is listed with each."
              actions={
                <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                  Refresh
                </Button>
              }
            >
              <div className="space-y-3">
                {data.caches.map((cache) => (
                  <div
                    key={cache.key}
                    className="rounded-lg border border-slate-200 p-3 dark:border-slate-800"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-sm font-semibold text-slate-900 dark:text-white">
                        {cache.label}
                      </p>
                      <div className="flex flex-wrap items-center gap-2">
                        {cache.size !== undefined && <Pill>{cache.size} entries</Pill>}
                        {cache.cached !== undefined && (
                          <Pill tone={cache.cached ? 'good' : 'neutral'}>
                            {cache.cached ? 'warm' : 'cold'}
                          </Pill>
                        )}
                        {cache.ttlMs && <Pill tone="info">{cache.ttlMs} ms TTL</Pill>}
                        <Button
                          variant="secondary"
                          icon={Zap}
                          onClick={() => setTarget(cache.key)}
                        >
                          Clear
                        </Button>
                      </div>
                    </div>

                    <FieldList>
                      <Field label="Why it exists" mono={false}>
                        {cache.purpose}
                      </Field>
                      <Field label="Invalidated by" mono={false}>
                        {cache.invalidatedBy}
                      </Field>
                      <Field label="Cost of clearing" mono={false}>
                        {cache.risk}
                      </Field>
                    </FieldList>
                  </div>
                ))}
              </div>

              <div className="mt-4 grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
                <TextInput
                  label="Invalidate one user instead (optional)"
                  mono
                  value={userId}
                  onChange={(event) => setUserId(event.target.value)}
                  placeholder="uuid"
                  hint="Applies to the session cache. A targeted invalidation needs no typed confirmation."
                />
                <Button variant="danger" icon={Trash2} onClick={() => setTarget('all')}>
                  Clear everything
                </Button>
              </div>

              <Note>{data.note}</Note>
              <JsonView value={data} />
            </Panel>
          </div>
        )}
      </Resource>

      <ConfirmDialog
        open={Boolean(target)}
        onClose={() => setTarget(null)}
        onConfirm={clear}
        title={`Clear ${target ?? ''}`}
        phrase={needsPhrase(target) ? 'CLEAR SESSIONS' : null}
        confirmLabel="Clear"
        danger={needsPhrase(target)}
        busy={busy}
      >
        {needsPhrase(target) ? (
          <>
            <p>
              Every signed-in user&apos;s next request will re-verify its token and re-read its
              profile. <strong>Nobody is signed out</strong> — a valid token stays valid — but every
              active user pays one extra round trip.
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              To affect one account only, put its id in the field on the panel behind this dialog.
            </p>
          </>
        ) : (
          <p>
            Clearing a cache changes no data. The next request re-reads from the source, which is what
            it would do anyway once the TTL lapsed.
          </p>
        )}
      </ConfirmDialog>
    </>
  );
}

// ------------------------------------------------------------
// Tool 17 — Feature Flags
// ------------------------------------------------------------

function FlagsPanel() {
  const toast = useToast();
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState({ key: '', description: '', rolloutPercentage: 0 });
  const [deleting, setDeleting] = useState(null);
  const [busy, setBusy] = useState(false);
  const [evaluation, setEvaluation] = useState(null);
  const [subject, setSubject] = useState('');

  const state = useDevResource((options) => devApi.flags(options), []);

  const create = async () => {
    setBusy(true);
    try {
      await devApi.createFlag({
        key: draft.key.trim(),
        description: draft.description.trim() || null,
        isEnabled: false,
        rolloutPercentage: Number(draft.rolloutPercentage) || 0,
      });
      toast.success(`Created "${draft.key.trim()}", disabled.`);
      setCreating(false);
      setDraft({ key: '', description: '', rolloutPercentage: 0 });
      state.refresh();
    } catch (err) {
      toast.error(err.displayMessage);
    } finally {
      setBusy(false);
    }
  };

  const patch = async (key, changes) => {
    try {
      await devApi.updateFlag(key, changes);
      toast.success(`Updated "${key}".`);
      state.refresh();
    } catch (err) {
      toast.error(err.displayMessage);
    }
  };

  const remove = async (phrase) => {
    setBusy(true);
    try {
      await devApi.deleteFlag(deleting, phrase);
      toast.success(`Deleted "${deleting}".`);
      setDeleting(null);
      state.refresh();
    } catch (err) {
      toast.error(err.displayMessage);
    } finally {
      setBusy(false);
    }
  };

  const evaluate = async (key) => {
    try {
      setEvaluation(await devApi.evaluateFlag(key, subject.trim() || undefined));
    } catch (err) {
      toast.error(err.displayMessage);
    }
  };

  return (
    <>
      <Resource state={state} what="feature flags">
        {(data) => (
          <div className="space-y-4">
            {!data.available && <Note tone="warn">{data.reason}</Note>}

            <Panel
              title="Rules"
              description="Deliberately a narrow feature set — no targeting rules, no segments, no expression language. A kill switch has to be reasoned about at 2am."
            >
              <ul className="list-disc space-y-1 pl-5 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                {data.rules.map((rule) => (
                  <li key={rule}>{rule}</li>
                ))}
              </ul>
            </Panel>

            <Panel
              title={`${data.flags.length} flag(s)`}
              actions={
                <>
                  <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                    Refresh
                  </Button>
                  <Button
                    variant="primary"
                    icon={Plus}
                    disabled={!data.available}
                    onClick={() => setCreating(true)}
                  >
                    New flag
                  </Button>
                </>
              }
            >
              {data.summary && (
                <StatGrid>
                  <Stat label="Total" value={data.summary.total} />
                  <Stat label="Enabled" value={data.summary.enabled} tone="good" />
                  <Stat
                    label="Mid-rollout"
                    value={data.summary.partial}
                    tone={data.summary.partial > 0 ? 'warn' : 'good'}
                    hint="on at less than 100%"
                  />
                </StatGrid>
              )}

              <div className="mt-3">
                <DataTable
                  dense
                  rows={data.flags}
                  rowKey={(row) => row.key}
                  empty={
                    <Empty
                      title="No flags"
                      detail={
                        data.available
                          ? 'Create one to gate a feature without a deploy.'
                          : 'The table does not exist yet.'
                      }
                    />
                  }
                  columns={[
                    { key: 'key', header: 'Key', mono: true },
                    {
                      key: 'isEnabled',
                      header: 'State',
                      render: (row) => (
                        <button type="button" onClick={() => patch(row.key, { isEnabled: !row.isEnabled })}>
                          <Pill tone={row.isEnabled ? 'good' : 'neutral'}>
                            {row.isEnabled ? 'enabled' : 'disabled'}
                          </Pill>
                        </button>
                      ),
                    },
                    {
                      key: 'rolloutPercentage',
                      header: 'Rollout',
                      align: 'right',
                      render: (row) => (
                        <span className="inline-flex items-center gap-1">
                          <input
                            type="number"
                            min="0"
                            max="100"
                            defaultValue={row.rolloutPercentage}
                            onBlur={(event) => {
                              const value = Number(event.target.value);
                              if (value !== row.rolloutPercentage) {
                                patch(row.key, { rolloutPercentage: value });
                              }
                            }}
                            aria-label={`Rollout percentage for ${row.key}`}
                            className="w-16 rounded border border-slate-300 bg-white px-1.5 py-0.5 text-right font-mono text-xs dark:border-slate-700 dark:bg-slate-950 dark:text-white"
                          />
                          %
                        </span>
                      ),
                    },
                    {
                      key: 'description',
                      header: 'Description',
                      render: (row) => (
                        <span className="block max-w-md truncate" title={row.description ?? ''}>
                          {row.description ?? '—'}
                        </span>
                      ),
                    },
                    {
                      key: 'updatedAt',
                      header: 'Updated',
                      render: (row) => <Time value={row.updatedAt} />,
                    },
                    {
                      key: 'updatedBy',
                      header: 'By',
                      render: (row) => row.updatedBy?.fullName ?? '—',
                    },
                    {
                      key: 'actions',
                      header: '',
                      render: (row) => (
                        <span className="flex gap-1">
                          <Button icon={Play} onClick={() => evaluate(row.key)}>
                            Test
                          </Button>
                          <Button variant="danger" icon={Trash2} onClick={() => setDeleting(row.key)}>
                            Delete
                          </Button>
                        </span>
                      ),
                    },
                  ]}
                />
              </div>

              <div className="mt-3">
                <TextInput
                  label="Subject id for testing a rollout"
                  mono
                  value={subject}
                  onChange={(event) => setSubject(event.target.value)}
                  placeholder="user uuid — blank means no subject"
                  hint="A partial rollout buckets by hashing the flag key with this id, so the answer is identical on every request."
                />
              </div>

              {evaluation && (
                <div className="mt-3 rounded-lg border border-slate-200 p-3 dark:border-slate-800">
                  <FieldList>
                    <Field label="Flag">{evaluation.key}</Field>
                    <Field label="Enabled for this subject" mono={false}>
                      <Pill tone={evaluation.enabled ? 'good' : 'neutral'}>
                        {String(evaluation.enabled)}
                      </Pill>
                    </Field>
                    <Field label="Why" mono={false}>
                      {evaluation.reason}
                    </Field>
                    {evaluation.bucket !== undefined && (
                      <Field label="Bucket">
                        {evaluation.bucket} of 100
                      </Field>
                    )}
                    {evaluation.note && (
                      <Field label="Note" mono={false}>
                        {evaluation.note}
                      </Field>
                    )}
                  </FieldList>
                </div>
              )}

              <JsonView value={data} />
            </Panel>
          </div>
        )}
      </Resource>

      <ConfirmDialog
        open={creating}
        onClose={() => setCreating(false)}
        onConfirm={create}
        title="Create a feature flag"
        confirmLabel="Create (disabled)"
        danger={false}
        busy={busy}
      >
        <TextInput
          label="Key"
          mono
          value={draft.key}
          onChange={(event) => setDraft({ ...draft, key: event.target.value })}
          placeholder="comments.new-editor"
          hint="Lowercase letters, digits, dots, dashes and underscores. This is what source code checks against, so it is never renamed."
        />
        <TextInput
          label="Description"
          value={draft.description}
          onChange={(event) => setDraft({ ...draft, description: event.target.value })}
          placeholder="What this gates, and who owns it"
        />
        <TextInput
          label="Initial rollout %"
          type="number"
          min="0"
          max="100"
          value={draft.rolloutPercentage}
          onChange={(event) => setDraft({ ...draft, rolloutPercentage: event.target.value })}
        />
        <p className="text-xs text-slate-500 dark:text-slate-400">
          Created disabled, whatever the percentage. A flag that switched itself on at creation would
          release a feature the moment somebody wrote its name down.
        </p>
      </ConfirmDialog>

      <ConfirmDialog
        open={Boolean(deleting)}
        onClose={() => setDeleting(null)}
        onConfirm={remove}
        title={`Delete "${deleting}"`}
        phrase={deleting ?? undefined}
        confirmLabel="Delete flag"
        busy={busy}
      >
        <p>
          Deleting is not the same as disabling: code still checking this key will evaluate it as
          off, which may be the old behaviour or may be a feature vanishing.
        </p>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          The confirmation phrase is the flag&apos;s own key, so this cannot be confirmed without
          reading which flag it is.
        </p>
      </ConfirmDialog>
    </>
  );
}

// ------------------------------------------------------------
// Tool 18 — Environment Inspector
// ------------------------------------------------------------

function EnvironmentPanel() {
  const state = useDevResource((options) => devApi.environment(options), []);
  const [group, setGroup] = useState('');

  return (
    <Resource state={state} what="the environment">
      {(data) => {
        const visible = group
          ? data.variables.filter((variable) => variable.group === group)
          : data.variables;

        return (
          <div className="space-y-4">
            <Panel title="Disclosure policy" tone="default">
              <div className="flex items-start gap-2">
                <KeyRound size={16} className="mt-0.5 shrink-0 text-[#006633]" aria-hidden="true" />
                <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                  {data.policy}
                </p>
              </div>
            </Panel>

            {data.missingRequired.length > 0 && (
              <Panel tone="danger" title="Missing required configuration">
                <Note tone="warn">
                  <code className="font-mono">{data.missingRequired.join(', ')}</code> — the server
                  refuses to boot without these, so seeing them here means something is very wrong.
                </Note>
              </Panel>
            )}

            <Panel
              title="Variables"
              actions={
                <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                  Refresh
                </Button>
              }
            >
              <Select
                label="Group"
                value={group}
                onChange={(event) => setGroup(event.target.value)}
                className="max-w-xs"
              >
                <option value="">All groups</option>
                {data.groups.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </Select>

              <div className="mt-3">
                <DataTable
                  dense
                  sticky
                  rows={visible}
                  rowKey={(row) => row.key}
                  columns={[
                    { key: 'key', header: 'Variable', mono: true },
                    {
                      key: 'status',
                      header: 'State',
                      render: (row) => (
                        <Pill
                          tone={
                            row.status === 'set'
                              ? 'good'
                              : row.status === 'missing-required'
                                ? 'bad'
                                : 'neutral'
                          }
                        >
                          {row.status}
                        </Pill>
                      ),
                    },
                    {
                      key: 'value',
                      header: 'Value',
                      mono: true,
                      render: (row) =>
                        row.valueShown ? (
                          <span className="block max-w-md break-all">{row.value}</span>
                        ) : row.configured ? (
                          <span className="text-slate-400 dark:text-slate-500">
                            withheld — configured
                          </span>
                        ) : (
                          <span className="text-slate-400 dark:text-slate-500">—</span>
                        ),
                    },
                    { key: 'group', header: 'Group' },
                    {
                      key: 'feature',
                      header: 'What it affects',
                      render: (row) => (
                        <span className="block max-w-lg text-xs leading-relaxed">{row.feature}</span>
                      ),
                    },
                  ]}
                />
              </div>
            </Panel>

            <Panel title="Derived">
              <StatGrid>
                <Stat
                  label="Attachments"
                  value={data.derived.cloudinaryConfigured ? 'configured' : 'off'}
                  tone={data.derived.cloudinaryConfigured ? 'good' : 'warn'}
                />
                <Stat
                  label="Web Push"
                  value={data.derived.pushConfigured ? 'configured' : 'off'}
                  tone={data.derived.pushConfigured ? 'good' : 'warn'}
                />
                <Stat
                  label="Production"
                  value={data.derived.isProduction ? 'yes' : 'no'}
                  tone={data.derived.isProduction ? 'warn' : 'good'}
                />
                <Stat label="CORS origins" value={data.derived.corsOrigins.length} />
              </StatGrid>
              <FieldList>
                <Field label="Allowed origins">{data.derived.corsOrigins.join(', ')}</Field>
              </FieldList>
            </Panel>

            <Panel
              title={`Undeclared variables (${data.undeclared.names.length})`}
              description="Names only. This panel is why the inspector uses an allow-list: a name-pattern filter would have shown the values of variables this codebase does not describe."
            >
              {data.undeclared.names.length === 0 ? (
                <Empty title="Nothing undeclared" detail="Every variable in the process is described by the manifest." />
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {data.undeclared.names.map((name) => (
                    <code
                      key={name}
                      className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[0.7rem] text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                    >
                      {name}
                    </code>
                  ))}
                </div>
              )}
              <Note>{data.undeclared.note}</Note>
              <JsonView value={data} />
            </Panel>
          </div>
        );
      }}
    </Resource>
  );
}

// ------------------------------------------------------------
// Tool 19 — Deployment
// ------------------------------------------------------------

function DeploymentPanel() {
  const state = useDevResource((options) => devApi.deployment(options), []);

  return (
    <Resource state={state} what="deployment information">
      {(data) => (
        <div className="space-y-4">
          <Panel
            title="Build"
            description="The panel that ends the “is the fix deployed?” conversation."
            actions={
              <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                Refresh
              </Button>
            }
          >
            <StatGrid>
              <Stat label="Version" value={data.api.version} />
              <Stat
                label="Environment"
                value={data.api.environment}
                tone={data.api.environment === 'production' ? 'warn' : 'good'}
              />
              <Stat label="Commit" value={data.build.shortCommit ?? '—'} />
              <Stat label="Branch" value={data.build.branch ?? '—'} />
            </StatGrid>

            {data.build.note && <Note>{data.build.note}</Note>}

            <FieldList>
              <Field label="Full commit">{data.build.commit}</Field>
              <Field label="API name">{data.api.name}</Field>
            </FieldList>
          </Panel>

          <Panel title="Runtime">
            <StatGrid>
              <Stat label="Node" value={data.runtime.node} />
              <Stat label="Platform" value={data.runtime.platform} />
              <Stat label="PID" value={data.runtime.pid} />
              <Stat label="Hostname" value={data.runtime.hostname} />
              <Stat label="CPUs" value={data.runtime.cpus} />
              <Stat label="Total memory" value={`${data.runtime.totalMemoryMb} MB`} />
              <Stat label="Uptime" value={`${Math.round(data.runtime.uptimeSeconds / 60)} min`} />
            </StatGrid>
            <FieldList>
              <Field label="Booted" mono={false}>
                <Time value={data.runtime.startedAt} absolute />
              </Field>
              <Field label="Prisma client">{data.prisma.clientVersion}</Field>
            </FieldList>
          </Panel>

          <Panel
            title="Platform variables"
            description="Whatever the host injected. Absent locally, which is expected rather than a fault."
          >
            {Object.keys(data.build.platformVariables).length === 0 ? (
              <Empty
                icon={Rocket}
                title="No platform build variables"
                detail="Running outside Render, Vercel or Fly — so there is no commit or region to report."
              />
            ) : (
              <FieldList>
                {Object.entries(data.build.platformVariables).map(([key, value]) => (
                  <Field key={key} label={key}>
                    {value}
                  </Field>
                ))}
              </FieldList>
            )}
          </Panel>

          <Panel title="Declared dependencies">
            <DataTable
              dense
              rows={Object.entries(data.dependencies.runtime).map(([name, version]) => ({
                name,
                version,
              }))}
              rowKey={(row) => row.name}
              empty={<Empty title="No dependency list" />}
              columns={[
                { key: 'name', header: 'Package', mono: true },
                { key: 'version', header: 'Range', mono: true },
              ]}
            />
            <JsonView value={data} />
          </Panel>
        </div>
      )}
    </Resource>
  );
}

// ------------------------------------------------------------
// Tool 30 — System Configuration
// ------------------------------------------------------------

function SystemConfigPanel() {
  const state = useDevResource((options) => devApi.systemConfig(options), []);
  const [onlyChanged, setOnlyChanged] = useState(false);

  return (
    <Resource state={state} what="the system configuration">
      {(data) => {
        const visible = onlyChanged ? data.settings.filter((row) => !row.isDefault) : data.settings;
        const hasDrift =
          data.drift.declaredButMissing.length > 0 || data.drift.presentButUndeclared.length > 0;

        return (
          <div className="space-y-4">
            <Panel
              title="Registry drift"
              tone={hasDrift ? 'danger' : 'default'}
              actions={
                <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                  Refresh
                </Button>
              }
            >
              {hasDrift ? (
                <div className="space-y-2 text-xs">
                  {data.drift.declaredButMissing.length > 0 && (
                    <p className="text-red-800 dark:text-red-300">
                      Declared in the registry but absent from the database:{' '}
                      <code className="font-mono">{data.drift.declaredButMissing.join(', ')}</code>. A
                      migration in backend/prisma/sql has not been applied, and the portal is running
                      on the registry defaults for these.
                    </p>
                  )}
                  {data.drift.presentButUndeclared.length > 0 && (
                    <p className="text-amber-800 dark:text-amber-300">
                      Present in the database but not described by the registry:{' '}
                      <code className="font-mono">{data.drift.presentButUndeclared.join(', ')}</code>.
                      These are invisible in the admin UI and unvalidated.
                    </p>
                  )}
                </div>
              ) : (
                <p className="text-sm text-green-700 dark:text-green-400">
                  The settings registry and the database agree on every column.
                </p>
              )}
            </Panel>

            <Panel
              title="Settings"
              description="Every setting, its live value, and the file that actually enforces it."
            >
              <label className="mb-3 flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={onlyChanged}
                  onChange={(event) => setOnlyChanged(event.target.checked)}
                  className="rounded border-slate-300 dark:border-slate-700"
                />
                Show only settings changed from their default
              </label>

              <DataTable
                dense
                sticky
                rows={visible}
                rowKey={(row) => row.key}
                empty={<Empty title="Nothing to show" detail="Every setting is at its default." />}
                columns={[
                  { key: 'key', header: 'Setting', mono: true },
                  {
                    key: 'value',
                    header: 'Value',
                    mono: true,
                    render: (row) => (
                      <span className={row.isDefault ? 'text-slate-500' : 'font-semibold'}>
                        {JSON.stringify(row.value)}
                      </span>
                    ),
                  },
                  {
                    key: 'default',
                    header: 'Default',
                    mono: true,
                    render: (row) => JSON.stringify(row.default),
                  },
                  {
                    key: 'public',
                    header: 'Public',
                    render: (row) => (
                      <Pill tone={row.public ? 'info' : 'neutral'}>{row.public ? 'yes' : 'no'}</Pill>
                    ),
                  },
                  { key: 'group', header: 'Group' },
                  {
                    key: 'enforcedBy',
                    header: 'Enforced by',
                    mono: true,
                    render: (row) => (
                      <span className="block max-w-md break-all">{row.enforcedBy}</span>
                    ),
                  },
                ]}
              />
              <Note>{data.note}</Note>
            </Panel>

            <Panel
              title="Role hierarchy"
              description="From the same module the middleware imports, so a rank inversion would be visible here."
            >
              <FieldList>
                <Field label="Ranks">{JSON.stringify(data.roles.ranks)}</Field>
                  <Field label="SRC Reps">{data.roles.staff.join(', ')}</Field>
                <Field label="Admin">{data.roles.admin.join(', ')}</Field>
                <Field label="Super admin">{data.roles.superAdmin.join(', ')}</Field>
                <Field label="Developer">{data.roles.dev.join(', ')}</Field>
              </FieldList>
              <Note>{data.roles.note}</Note>
            </Panel>

            <Panel title="Moderation">
              <FieldList>
                <Field label="Admin word cache" mono={false}>
                  <Pill tone={data.moderation.adminWordCache.cached ? 'good' : 'neutral'}>
                    {data.moderation.adminWordCache.cached
                      ? `warm (${data.moderation.adminWordCache.size} terms)`
                      : 'cold'}
                  </Pill>
                </Field>
              </FieldList>
              <Note>{data.moderation.note}</Note>
              <JsonView value={data} />
            </Panel>
          </div>
        );
      }}
    </Resource>
  );
}

const PANELS = {
  cache: CachePanel,
  flags: FlagsPanel,
  environment: EnvironmentPanel,
  deployment: DeploymentPanel,
  'system-config': SystemConfigPanel,
};

export default function ConfigPanels({ toolId }) {
  const Component = PANELS[toolId];
  return Component ? <Component /> : <Empty title="This tool is not available in this build." />;
}
