/**
 * Tool 34 — Emergency Controls.
 *
 * The only screen in the console where every action affects every user, and the
 * design reflects that:
 *
 *   - **Consequences come from the server.** Each control's "who is affected"
 *     and "what happens" text is returned by GET /api/dev/emergency, not written
 *     here. If maintenance mode's effect on staff ever changes, the wording
 *     changes with the behaviour instead of drifting from it.
 *
 *   - **The phrase comes from the server too.** The UI does not invent it. That
 *     matters because the endpoint verifies it, and a client asking for the wrong
 *     word would leave somebody stuck on a refusal they cannot decode.
 *
 *   - **Nothing is one click.** Every action opens a typed confirmation, and the
 *     phrases are direction-specific: `ENABLE MAINTENANCE` and
 *     `DISABLE MAINTENANCE` are different, so a request body captured from one
 *     cannot trigger the other.
 *
 * The visual treatment is deliberately heavier than the rest of the console. This
 * is the section that should feel different to be on.
 */

import { useState } from 'react';
import { RefreshCw, Siren } from 'lucide-react';

import { devApi } from '../../../lib/api.js';
import { useToast } from '../../../context/ToastContext.jsx';
import {
  Button,
  ConfirmDialog,
  Empty,
  Field,
  FieldList,
  JsonView,
  Note,
  Panel,
  Pill,
  Resource,
  Stat,
  StatGrid,
  TextInput,
} from '../../../components/dev/DevUI.jsx';
import { useDevResource } from '../../../components/dev/useDevResource.js';

function EmergencyControls() {
  const toast = useToast();
  const [pending, setPending] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [result, setResult] = useState(null);

  const state = useDevResource((options) => devApi.emergency(options), []);

  const run = async (phrase) => {
    if (!pending) return;
    setBusy(true);

    try {
      let response;

      if (pending.key === 'maintenance') {
        response = await devApi.setMaintenance({
          enabled: !pending.currentlyOn,
          ...(message.trim() ? { message: message.trim() } : {}),
          confirm: phrase,
        });
      } else if (pending.key === 'signups') {
        response = await devApi.setSignups({
          enabled: !pending.currentlyOn,
          ...(message.trim() ? { message: message.trim() } : {}),
          confirm: phrase,
        });
      } else {
        response = await devApi.revokeSessions(phrase);
      }

      setResult({ control: pending.label, ...response });
      toast.success(`${pending.label} — done.`);
      setPending(null);
      setMessage('');
      state.refresh();
    } catch (err) {
      toast.error(err.displayMessage);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Resource state={state} what="the emergency controls">
        {(data) => (
          <div className="space-y-4">
            {/* The standing warning. Present before any state, so it is read
                before anything is clicked rather than after. */}
            <div className="flex items-start gap-3 rounded-xl border-2 border-red-300 bg-red-50 px-4 py-3 dark:border-red-900/70 dark:bg-red-950/40">
              <Siren size={18} className="mt-0.5 shrink-0 text-red-600 dark:text-red-400" aria-hidden="true" />
              <div>
                <p className="text-sm font-bold text-red-900 dark:text-red-200">
                  Every action on this page affects every user immediately.
                </p>
                <p className="mt-1 text-xs leading-relaxed text-red-800 dark:text-red-300">
                  {data.note}
                </p>
              </div>
            </div>

            <Panel
              title="Current state"
              actions={
                <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                  Refresh
                </Button>
              }
            >
              <StatGrid>
                <Stat
                  label="Maintenance mode"
                  value={data.state.maintenanceMode ? 'ON' : 'off'}
                  tone={data.state.maintenanceMode ? 'bad' : 'good'}
                />
                <Stat
                  label="Registration"
                  value={data.state.allowStudentSignups === false ? 'CLOSED' : 'open'}
                  tone={data.state.allowStudentSignups === false ? 'warn' : 'good'}
                />
                <Stat label="Cached sessions" value={data.state.cachedSessions.size} />
                <Stat label="Active accounts" value={data.population.activeAccounts} />
                  <Stat label="SRC rep accounts" value={data.population.staffAccounts} />
                <Stat
                  label="Can restore access"
                  value={data.population.accountsAbleToRestoreAccess}
                  tone={data.population.accountsAbleToRestoreAccess > 1 ? 'good' : 'warn'}
                  hint="active super admins and developers"
                />
              </StatGrid>

              {data.population.accountsAbleToRestoreAccess <= 1 && (
                <Note tone="warn">
                  Only one active account can restore access. The API already refuses to demote or
                  deactivate the last one, but it is worth knowing before changing anything else.
                </Note>
              )}

              <FieldList>
                <Field label="Maintenance message">{data.state.maintenanceMessage}</Field>
                <Field label="Registration closed message">{data.state.signupClosedMessage}</Field>
              </FieldList>
            </Panel>

            {data.controls.map((control) => (
              <Panel
                key={control.key}
                tone="danger"
                title={control.label}
                description={`Affects: ${control.affects}`}
                actions={
                  <Button
                    variant="danger"
                    icon={Siren}
                    onClick={() => {
                      setPending(control);
                      setMessage('');
                    }}
                  >
                    {control.label}
                  </Button>
                }
              >
                <FieldList>
                  <Field label="What happens" mono={false}>
                    {control.consequence}
                  </Field>
                  <Field label="Reversible" mono={false}>
                    {control.reversible}
                  </Field>
                  <Field label="Propagation" mono={false}>
                    {control.propagationNote}
                  </Field>
                  {control.limitation && (
                    <Field label="Limitation" mono={false}>
                      <span className="text-amber-700 dark:text-amber-300">{control.limitation}</span>
                    </Field>
                  )}
                  <Field label="Confirmation phrase">{control.phrase}</Field>
                  {control.currentlyOn !== null && (
                    <Field label="Currently" mono={false}>
                      <Pill tone={control.currentlyOn ? 'bad' : 'good'}>
                        {control.currentlyOn ? 'on' : 'off'}
                      </Pill>
                    </Field>
                  )}
                </FieldList>
              </Panel>
            ))}

            {result && (
              <Panel title={`Result — ${result.control}`}>
                <FieldList>
                  {Object.entries(result)
                    .filter(([key]) => key !== 'control')
                    .map(([key, value]) => (
                      <Field key={key} label={key} mono={typeof value !== 'string'}>
                        {typeof value === 'object' ? JSON.stringify(value) : String(value)}
                      </Field>
                    ))}
                </FieldList>
                <JsonView value={result} />
              </Panel>
            )}

            <Panel title="Raw state">
              <JsonView value={data} />
            </Panel>
          </div>
        )}
      </Resource>

      <ConfirmDialog
        open={Boolean(pending)}
        onClose={() => {
          setPending(null);
          setMessage('');
        }}
        onConfirm={run}
        title={pending?.label ?? ''}
        // Straight from the API. See this file's header for why the UI does not
        // choose it.
        phrase={pending?.phrase}
        confirmLabel={pending?.label ?? 'Confirm'}
        busy={busy}
      >
        <p className="font-semibold">{pending?.affects}</p>
        <p>{pending?.consequence}</p>
        <p className="text-xs text-slate-500 dark:text-slate-400">{pending?.reversible}</p>

        {(pending?.key === 'maintenance' || pending?.key === 'signups') && !pending?.currentlyOn && (
          <TextInput
            label="Message shown to students (optional)"
            value={message}
            maxLength={300}
            onChange={(event) => setMessage(event.target.value)}
            placeholder="Leave blank for the built-in wording"
            hint="Students read this on every page while the switch is on, so it is worth being specific about when service returns."
          />
        )}

        <p className="text-xs text-slate-500 dark:text-slate-400">
          An audit row is written before the change takes effect, naming your account and the previous
          value.
        </p>
      </ConfirmDialog>
    </>
  );
}

const PANELS = {
  emergency: EmergencyControls,
};

export default function EmergencyPanel({ toolId }) {
  const Component = PANELS[toolId];
  return Component ? <Component /> : <Empty title="This tool is not available in this build." />;
}
