/**
 * Testing panels.
 *
 * Tool 26 Test Data Generator, 27 Safe Data Cleanup, 28 Reconciliation,
 * 31 Workflow Simulator.
 *
 * Three of these write, and the cleanup tool is the most dangerous screen in the
 * console. Its UI is built around one rule: you cannot reach the delete button
 * without a preview, and the phrase you must type contains the number the
 * preview reported. The server recomputes that number immediately before
 * deleting and refuses a mismatch, so a preview left open for twenty minutes
 * cannot be acted on — which is the realistic accident, not a malicious one.
 */

import { useState } from 'react';
import { FlaskConical, Play, RefreshCw, Trash2, Wrench } from 'lucide-react';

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
  Select,
  Stat,
  StatGrid,
  TextArea,
  TextInput,
  Time,
} from '../../../components/dev/DevUI.jsx';
import { useDevResource } from '../../../components/dev/useDevResource.js';

// ------------------------------------------------------------
// Tool 26 — Test Data Generator
// ------------------------------------------------------------

function TestDataPanel() {
  const toast = useToast();
  const [kind, setKind] = useState('tickets');
  const [count, setCount] = useState(3);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);

  const state = useDevResource((options) => devApi.testData(options), []);

  const isProduction = state.data?.environment === 'production';

  const generate = async (phrase) => {
    setBusy(true);
    try {
      const response = await devApi.generateTestData({
        kind,
        count: Number(count),
        ...(isProduction ? { confirm: phrase } : {}),
      });
      setResult(response);
      toast.success(`Created ${response.created.length} row(s) in batch ${response.batch}.`);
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
      <Resource state={state} what="the test data inventory">
        {(data) => (
          <div className="space-y-4">
            {!data.available && <Note tone="warn">{data.reason}</Note>}

            <Panel
              title="Rules"
              tone={isProduction ? 'warning' : 'default'}
              description={`Environment: ${data.environment}`}
            >
              <ul className="list-disc space-y-1 pl-5 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                {data.rules.map((rule) => (
                  <li key={rule}>{rule}</li>
                ))}
              </ul>
            </Panel>

            <Panel
              title="Generate"
              actions={
                <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                  Refresh
                </Button>
              }
            >
              <div className="grid gap-3 sm:grid-cols-[1fr_8rem_auto] sm:items-end">
                <Select label="What" value={kind} onChange={(event) => setKind(event.target.value)}>
                  {Object.entries(data.generators).map(([key, spec]) => (
                    <option key={key} value={key}>
                      {spec.label} (max {spec.max})
                    </option>
                  ))}
                </Select>
                <TextInput
                  label="How many"
                  type="number"
                  min="1"
                  max={data.generators[kind]?.max ?? 25}
                  value={count}
                  onChange={(event) => setCount(event.target.value)}
                />
                <Button
                  variant="primary"
                  icon={FlaskConical}
                  busy={busy}
                  disabled={!data.available}
                  onClick={() => setConfirming(true)}
                >
                  Generate
                </Button>
              </div>

              <Note>{data.generators[kind]?.description}</Note>
            </Panel>

            {result && (
              <Panel title={`Batch ${result.batch}`}>
                <DataTable
                  dense
                  rows={result.created}
                  rowKey={(row) => row.id}
                  columns={[
                    { key: 'type', header: 'Type', mono: true },
                    { key: 'id', header: 'Id', render: (row) => <Id value={row.id} chars={12} /> },
                    { key: 'label', header: 'Label', mono: true },
                  ]}
                />
                <Note>{result.note}</Note>
              </Panel>
            )}

            <Panel
              title="Existing test data"
              description="Grouped by batch, so cleanup can remove one run rather than everything."
            >
              <StatGrid>
                <Stat label="Registered rows" value={data.total} />
                <Stat label="Batches" value={data.batches.length} />
                <Stat label="Prefix" value={data.prefix} />
              </StatGrid>

              <div className="mt-3">
                <DataTable
                  dense
                  rows={data.batches}
                  rowKey={(row) => row.batch}
                  empty={
                    <Empty
                      title="No test data registered"
                      detail="Nothing has been generated, so Safe Data Cleanup has nothing in this category to remove."
                    />
                  }
                  columns={[
                    { key: 'batch', header: 'Batch', mono: true },
                    { key: 'total', header: 'Rows', align: 'right' },
                    {
                      key: 'types',
                      header: 'Breakdown',
                      render: (row) => (
                        <span className="flex flex-wrap gap-1">
                          {Object.entries(row.types).map(([type, n]) => (
                            <Pill key={type}>
                              {type}: {n}
                            </Pill>
                          ))}
                        </span>
                      ),
                    },
                  ]}
                />
              </div>
              <JsonView value={data} />
            </Panel>
          </div>
        )}
      </Resource>

      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={generate}
        title={`Generate ${count} ${kind}`}
        phrase={isProduction ? 'production' : null}
        confirmLabel="Generate"
        danger={isProduction}
        busy={busy}
      >
        {isProduction ? (
          <>
            <p>
              <strong>This is the production database.</strong> Generated rows are non-public and
              never routed to a real desk, but they are real rows in the live portal.
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Every row is registered, so Safe Data Cleanup can remove this batch exactly. Type the
              environment name to continue.
            </p>
          </>
        ) : (
          <p>
            Creates {count} {kind} authored by you, registered for cleanup, and marked with{' '}
            <code className="font-mono text-xs">[DEV TEST]</code> so they are obvious on any screen
            they appear on.
          </p>
        )}
      </ConfirmDialog>
    </>
  );
}

// ------------------------------------------------------------
// Tool 27 — Safe Data Cleanup
// ------------------------------------------------------------

const CLEANUP_KEYS = ['testData', 'staleMarks', 'readNotifications', 'deadPushSubscriptions'];

function CleanupPanel() {
  const toast = useToast();
  const [selected, setSelected] = useState(new Set(['testData']));
  const [batch, setBatch] = useState('');
  const [preview, setPreview] = useState(null);
  const [previewing, setPreviewing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);

  const toggle = (key) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      // Any change invalidates the preview: acting on a preview that describes a
      // different selection is the whole failure this tool guards against.
      setPreview(null);
      return next;
    });

  const runPreview = async () => {
    setPreviewing(true);
    setResult(null);
    try {
      const response = await devApi.cleanupPreview({
        categories: [...selected],
        ...(batch.trim() ? { batch: batch.trim() } : {}),
      });
      setPreview(response);
    } catch (err) {
      toast.error(err.displayMessage);
    } finally {
      setPreviewing(false);
    }
  };

  const execute = async (phrase) => {
    setBusy(true);
    try {
      const response = await devApi.cleanupExecute({
        categories: [...selected],
        ...(batch.trim() ? { batch: batch.trim() } : {}),
        confirm: phrase,
      });
      setResult(response);
      toast.success(`Removed ${response.totalRemoved} row(s).`);
      setConfirming(false);
      setPreview(null);
    } catch (err) {
      // The count-mismatch refusal arrives here, and its message explains
      // exactly what to do — so it is shown as-is rather than summarised.
      toast.error(err.displayMessage);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="space-y-4">
        <Note tone="warn">
          This is the only tool in the console that deletes portal rows. It deletes nothing it cannot
          prove is disposable: generated test data is identified by its registration, never by its
          content, and unread notifications are never removed at any age.
        </Note>

        <Panel title="What to remove">
          <div className="space-y-2">
            {CLEANUP_KEYS.map((key) => {
              const previewed = preview?.categories?.find((category) => category.key === key);

              return (
                <label
                  key={key}
                  className="flex items-start gap-2 rounded-lg border border-slate-200 p-3 dark:border-slate-800"
                >
                  <input
                    type="checkbox"
                    checked={selected.has(key)}
                    onChange={() => toggle(key)}
                    className="mt-0.5 rounded border-slate-300 dark:border-slate-700"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-slate-900 dark:text-white">
                        {previewed?.label ?? key}
                      </span>
                      {previewed && (
                        <Pill tone={previewed.total > 0 ? 'warn' : 'good'}>
                          {previewed.total} rows
                        </Pill>
                      )}
                      {previewed?.available === false && <Pill tone="bad">unavailable</Pill>}
                    </span>
                    {previewed?.why && (
                      <span className="mt-1 block text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                        {previewed.why}
                      </span>
                    )}
                  </span>
                </label>
              );
            })}
          </div>

          <div className="mt-3">
            <TextInput
              label="Limit to one batch (optional)"
              mono
              value={batch}
              onChange={(event) => {
                setBatch(event.target.value);
                setPreview(null);
              }}
              placeholder="dev-20260826T140000-abcd1234"
              hint="Applies to the generated test data category. Blank means every batch."
            />
          </div>

          <div className="mt-4 flex flex-wrap gap-2">
            <Button
              variant="primary"
              icon={Play}
              busy={previewing}
              disabled={selected.size === 0}
              onClick={runPreview}
            >
              Preview
            </Button>
            <Button
              variant="danger"
              icon={Trash2}
              disabled={!preview || preview.totalRows === 0}
              onClick={() => setConfirming(true)}
            >
              {preview ? `Delete ${preview.totalRows} row(s)` : 'Preview first'}
            </Button>
          </div>

          {!preview && (
            <Note>
              The delete button stays disabled until a preview has run. The confirmation phrase
              contains the previewed row count, and the server recomputes that count before deleting
              — so a stale preview is refused rather than acted on.
            </Note>
          )}
        </Panel>

        {preview && (
          <Panel
            title={`Preview: ${preview.totalRows} row(s)`}
            tone={preview.totalRows > 0 ? 'warning' : 'default'}
          >
            <DataTable
              dense
              rows={preview.categories}
              rowKey={(row) => row.key}
              columns={[
                { key: 'label', header: 'Category' },
                {
                  key: 'total',
                  header: 'Rows',
                  align: 'right',
                  render: (row) => (
                    <span className={row.total > 0 ? 'font-semibold' : 'text-slate-400'}>
                      {row.total}
                    </span>
                  ),
                },
                {
                  key: 'breakdown',
                  header: 'Breakdown',
                  render: (row) =>
                    Object.keys(row.breakdown ?? {}).length ? (
                      <span className="flex flex-wrap gap-1">
                        {Object.entries(row.breakdown).map(([type, n]) => (
                          <Pill key={type}>
                            {type}: {n}
                          </Pill>
                        ))}
                      </span>
                    ) : (
                      '—'
                    ),
                },
                {
                  key: 'destructive',
                  header: 'Destructive',
                  render: (row) => (
                    <Pill tone={row.destructive ? 'warn' : 'good'}>
                      {row.destructive ? 'yes' : 'no'}
                    </Pill>
                  ),
                },
              ]}
            />

            <FieldList>
              <Field label="Confirmation phrase">{preview.confirmationPhrase}</Field>
              <Field label="Previewed" mono={false}>
                <Time value={preview.generatedAt} absolute />
              </Field>
            </FieldList>

            <ul className="mt-3 list-disc space-y-1 pl-5 text-xs text-slate-500 dark:text-slate-400">
              {preview.policy.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
            <JsonView value={preview} />
          </Panel>
        )}

        {result && (
          <Panel title={`Removed ${result.totalRemoved} row(s)`}>
            <DataTable
              dense
              rows={result.results}
              rowKey={(row) => row.key}
              columns={[
                { key: 'label', header: 'Category' },
                {
                  key: 'removed',
                  header: 'Removed',
                  render: (row) =>
                    row.removed ? (
                      <span className="flex flex-wrap gap-1">
                        {Object.entries(row.removed).map(([type, n]) => (
                          <Pill key={type}>
                            {type}: {n}
                          </Pill>
                        ))}
                      </span>
                    ) : (
                      (row.reason ?? '—')
                    ),
                },
                {
                  key: 'ok',
                  header: '',
                  render: (row) => <Pill tone={row.ok ? 'good' : 'bad'}>{row.ok ? 'ok' : 'skipped'}</Pill>,
                },
              ]}
            />
            <Note>{result.note}</Note>
          </Panel>
        )}
      </div>

      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={execute}
        title={`Delete ${preview?.totalRows ?? 0} row(s)`}
        phrase={preview?.confirmationPhrase}
        confirmLabel="Delete permanently"
        busy={busy}
      >
        <p>
          This cannot be undone. The phrase includes the row count so it cannot be confirmed against
          numbers you saw earlier — the server recomputes the count and refuses a mismatch.
        </p>
        <ul className="list-disc space-y-0.5 pl-5 text-xs text-slate-500 dark:text-slate-400">
          {preview?.categories
            ?.filter((category) => category.total > 0)
            .map((category) => (
              <li key={category.key}>
                {category.label}: {category.total}
              </li>
            ))}
        </ul>
      </ConfirmDialog>
    </>
  );
}

// ------------------------------------------------------------
// Tool 28 — Reconciliation
// ------------------------------------------------------------

function ReconcilePanel() {
  const toast = useToast();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);

  const state = useDevResource((options) => devApi.reconcile(options), []);

  const apply = async () => {
    setBusy(true);
    try {
      const response = await devApi.applyReconciliation('RECONCILE');
      setResult(response);
      toast.success(`Updated ${response.totalRowsUpdated} row(s).`);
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
      <Resource state={state} what="the drift report">
        {(data) => (
          <div className="space-y-4">
            <Panel
              title="Summary"
              tone={data.totalDrifted > 0 ? 'warning' : 'default'}
              actions={
                <>
                  <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                    Re-check
                  </Button>
                  <Button
                    variant="danger"
                    icon={Wrench}
                    disabled={data.repairable.length === 0}
                    onClick={() => setConfirming(true)}
                  >
                    Repair
                  </Button>
                </>
              }
            >
              <StatGrid>
                <Stat
                  label="Drifted rows"
                  value={data.totalDrifted}
                  tone={data.totalDrifted > 0 ? 'warn' : 'good'}
                />
                <Stat label="Repairable checks" value={data.repairable.length} />
                <Stat label="Checks run" value={data.checks.length} />
              </StatGrid>

              <ul className="mt-3 list-disc space-y-1 pl-5 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                {data.explanation.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </Panel>

            {data.checks.map((check) => (
              <Panel
                key={check.name}
                title={check.data?.column ?? check.name}
                tone={check.ok && check.data?.count > 0 ? 'warning' : 'default'}
              >
                {!check.ok ? (
                  <Note tone="warn">This check could not run: {check.reason}</Note>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <Pill tone={check.data.count > 0 ? 'warn' : 'good'}>
                        {check.data.count} drifted
                      </Pill>
                      {check.data.repairable === false && <Pill tone="neutral">not repaired</Pill>}
                      <span className="font-mono text-[0.7rem] text-slate-400">{check.ms} ms</span>
                    </div>

                    <Note>{check.data.impact}</Note>

                    {check.data.count > 0 && (
                      <div className="mt-3">
                        <DataTable
                          dense
                          rows={check.data.rows}
                          rowKey={(row, index) => row.id ?? index}
                          columns={Object.keys(check.data.rows[0] ?? {}).map((key) => ({
                            key,
                            header: key,
                            mono: true,
                            align: key === 'stored' || key === 'actual' ? 'right' : undefined,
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
                  </>
                )}
              </Panel>
            ))}

            {result && (
              <Panel title="Repair result">
                <DataTable
                  dense
                  rows={result.results}
                  rowKey={(row) => row.column}
                  columns={[
                    { key: 'column', header: 'Column', mono: true },
                    { key: 'rowsUpdated', header: 'Rows updated', align: 'right' },
                  ]}
                />
                <StatGrid>
                  <Stat label="Drifted before" value={result.driftedBefore} />
                  <Stat
                    label="Drifted after"
                    value={result.driftedAfter}
                    tone={result.driftedAfter > 0 ? 'warn' : 'good'}
                  />
                </StatGrid>
                {result.skipped?.map((skip) => (
                  <Note key={skip.column} tone="warn">
                    <strong>{skip.column}</strong> — {skip.reason}
                  </Note>
                ))}
                <Note>{result.note}</Note>
              </Panel>
            )}

            <Panel title="Raw">
              <JsonView value={data} />
            </Panel>
          </div>
        )}
      </Resource>

      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={apply}
        title="Recompute the denormalised counters"
        phrase="RECONCILE"
        confirmLabel="Repair counters"
        busy={busy}
      >
        <p>
          Each counter is set to the count of the rows it summarises. There is no value to get wrong
          — the worst outcome of a bug here is that a counter is set to the correct number twice.
        </p>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          `tickets.resolved_at` is deliberately not repaired: filling it from `updated_at` would
          invent a resolution time and then present every SLA figure derived from it as measured
          data.
        </p>
      </ConfirmDialog>
    </>
  );
}

// ------------------------------------------------------------
// Tool 31 — Workflow Simulator
// ------------------------------------------------------------

function SimulatorPanel() {
  const toast = useToast();
  const [workflow, setWorkflow] = useState('signup');
  const [input, setInput] = useState({});
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);

  const state = useDevResource((options) => devApi.simulations(options), []);

  const definition = state.data?.workflows?.find((entry) => entry.key === workflow);

  const run = async () => {
    setBusy(true);
    try {
      const response = await devApi.simulate(workflow, input);
      setResult(response);
    } catch (err) {
      toast.error(err.displayMessage);
      setResult(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Resource state={state} what="the simulator">
      {(data) => (
        <div className="space-y-4">
          <Note>{data.note}</Note>

          <Panel title="Live settings" description="What the policies below will be evaluated against.">
            <div className="flex flex-wrap gap-2">
              {Object.entries(data.liveSettings).map(([key, value]) => (
                <Pill key={key} tone={value === true ? 'good' : value === false ? 'neutral' : 'info'}>
                  {key}: {String(value)}
                </Pill>
              ))}
            </div>
          </Panel>

          <Panel title="Workflow">
            <Select
              label="What to simulate"
              value={workflow}
              onChange={(event) => {
                setWorkflow(event.target.value);
                setInput({});
                setResult(null);
              }}
            >
              {data.workflows.map((entry) => (
                <option key={entry.key} value={entry.key}>
                  {entry.label}
                </option>
              ))}
            </Select>

            {definition && (
              <>
                <Note>{definition.description}</Note>

                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  {definition.inputs.map((field) =>
                    field.type === 'textarea' ? (
                      <TextArea
                        key={field.key}
                        label={field.label}
                        value={input[field.key] ?? ''}
                        onChange={(event) =>
                          setInput((current) => ({ ...current, [field.key]: event.target.value }))
                        }
                        className="sm:col-span-2"
                      />
                    ) : (
                      <TextInput
                        key={field.key}
                        label={field.label}
                        mono
                        value={input[field.key] ?? ''}
                        onChange={(event) =>
                          setInput((current) => ({ ...current, [field.key]: event.target.value }))
                        }
                        hint={field.required ? 'Required' : 'Optional'}
                      />
                    )
                  )}
                </div>

                <div className="mt-4">
                  <Button variant="primary" icon={Play} busy={busy} onClick={run}>
                    Run simulation
                  </Button>
                </div>
              </>
            )}
          </Panel>

          {result && (
            <Panel
              title="Result"
              tone={result.wouldSucceed === false || result.allowed === false ? 'warning' : 'default'}
            >
              {/* Each workflow has a different result shape, so the panel renders
                  the parts it recognises and always offers the raw payload —
                  which is more honest than a lowest-common-denominator view. */}
              {result.steps && (
                <DataTable
                  dense
                  rows={result.steps}
                  rowKey={(row) => row.step}
                  columns={[
                    {
                      key: 'passed',
                      header: '',
                      width: '5rem',
                      render: (row) => (
                        <Pill tone={row.passed ? 'good' : 'bad'}>{row.passed ? 'pass' : 'fail'}</Pill>
                      ),
                    },
                    { key: 'step', header: 'Step' },
                    { key: 'detail', header: 'Detail' },
                    { key: 'enforcedBy', header: 'Enforced by', mono: true },
                  ]}
                />
              )}

              {result.wouldSucceed !== undefined && (
                <StatGrid>
                  <Stat
                    label="Would succeed"
                    value={result.wouldSucceed ? 'yes' : 'no'}
                    tone={result.wouldSucceed ? 'good' : 'bad'}
                  />
                  {result.uniqueness && (
                    <>
                      <Stat
                        label="Email taken"
                        value={result.uniqueness.emailTaken ? 'yes' : 'no'}
                        tone={result.uniqueness.emailTaken ? 'bad' : 'good'}
                      />
                      <Stat
                        label="Matric taken"
                        value={result.uniqueness.matricTaken ? 'yes' : 'no'}
                        tone={result.uniqueness.matricTaken ? 'bad' : 'good'}
                      />
                    </>
                  )}
                </StatGrid>
              )}

              {result.verdict && (
                <FieldList>
                  {Object.entries(result.verdict).map(([key, value]) => (
                    <Field key={key} label={key}>
                      {typeof value === 'object' ? JSON.stringify(value) : String(value)}
                    </Field>
                  ))}
                </FieldList>
              )}

              {result.dueDates && (
                <DataTable
                  dense
                  rows={result.dueDates}
                  rowKey={(row) => row.urgency}
                  columns={[
                    { key: 'urgency', header: 'Urgency', mono: true },
                    { key: 'hoursAllowed', header: 'Hours allowed', align: 'right' },
                    { key: 'dueAt', header: 'Due', render: (row) => <Time value={row.dueAt} absolute /> },
                  ]}
                />
              )}

              {result.result && (
                <FieldList>
                  <Field label="Can view" mono={false}>
                    <Pill tone={result.result.canView ? 'good' : 'bad'}>
                      {String(result.result.canView)}
                    </Pill>
                  </Field>
                  <Field label="Can comment" mono={false}>
                    <Pill tone={result.result.canComment?.allowed ? 'good' : 'bad'}>
                      {String(result.result.canComment?.allowed)}
                    </Pill>
                    {result.result.canComment?.reason && (
                      <span className="ml-2 text-xs text-slate-500 dark:text-slate-400">
                        {result.result.canComment.reason}
                      </span>
                    )}
                  </Field>
                  <Field label="Comments locked" mono={false}>
                    <Pill tone={result.result.commentsLocked ? 'warn' : 'good'}>
                      {String(result.result.commentsLocked)}
                    </Pill>
                  </Field>
                  <Field label="Closure reason" mono={false}>
                    {result.result.commentClosureReason}
                  </Field>
                </FieldList>
              )}

              {result.allowed !== undefined && (
                <FieldList>
                  <Field label="Transition" mono={false}>
                    <Pill tone={result.allowed ? 'good' : 'bad'}>
                      {result.from} → {result.to}
                    </Pill>
                  </Field>
                  {result.reason && <Field label="Refusal">{result.reason}</Field>}
                </FieldList>
              )}

              <Note>{result.note}</Note>
              <JsonView value={result} open />
            </Panel>
          )}
        </div>
      )}
    </Resource>
  );
}

const PANELS = {
  'test-data': TestDataPanel,
  cleanup: CleanupPanel,
  reconcile: ReconcilePanel,
  simulator: SimulatorPanel,
};

export default function TestingPanels({ toolId }) {
  const Component = PANELS[toolId];
  return Component ? <Component /> : <Empty title="This tool is not available in this build." />;
}
