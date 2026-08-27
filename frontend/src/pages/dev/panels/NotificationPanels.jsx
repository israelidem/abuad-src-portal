/**
 * Notification panels.
 *
 * Tool 11 Notification Inspector, 12 Push Tester, 13 Delivery Manager.
 *
 * Two of the three write, and both write in a way somebody else notices: the
 * tester puts a notification on a real device, and the pruner deletes
 * subscriptions. So both state who is affected before the button, not after.
 */

import { useState } from 'react';
import { BellRing, RefreshCw, Send, Trash2 } from 'lucide-react';

import { devApi } from '../../../lib/api.js';
import { useAuth } from '../../../context/AuthContext.jsx';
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
  Pager,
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

const NOTIFICATION_TYPES = [
  'TICKET_CREATED',
  'STATUS_CHANGED',
  'NEW_COMMENT',
  'ASSIGNED',
  'TICKET_RESOLVED',
  'SLA_BREACH',
  'ANNOUNCEMENT',
  'POLL_OPENED',
];

// ------------------------------------------------------------
// Tool 11 — Notification Inspector
// ------------------------------------------------------------

function NotificationInspectorPanel() {
  const [userId, setUserId] = useState('');
  const [type, setType] = useState('');
  const [isRead, setIsRead] = useState('');
  const [page, setPage] = useState(1);

  const state = useDevResource(
    (options) =>
      devApi.notifications(
        {
          userId: userId || undefined,
          type: type || undefined,
          isRead: isRead || undefined,
          page,
          limit: 50,
        },
        options
      ),
    [userId, type, isRead, page]
  );

  return (
    <div className="space-y-4">
      <Panel
        title="Filters"
        actions={
          <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
            Refresh
          </Button>
        }
      >
        <div className="grid gap-3 sm:grid-cols-3">
          <TextInput
            label="User id"
            mono
            value={userId}
            onChange={(event) => {
              setUserId(event.target.value);
              setPage(1);
            }}
            placeholder="uuid — blank for everyone"
          />
          <Select
            label="Type"
            value={type}
            onChange={(event) => {
              setType(event.target.value);
              setPage(1);
            }}
          >
            <option value="">Any type</option>
            {NOTIFICATION_TYPES.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </Select>
          <Select
            label="Read state"
            value={isRead}
            onChange={(event) => {
              setIsRead(event.target.value);
              setPage(1);
            }}
          >
            <option value="">Any</option>
            <option value="false">Unread</option>
            <option value="true">Read</option>
          </Select>
        </div>
      </Panel>

      <Resource state={state} what="notifications">
        {(data) => (
          <>
            <Panel title="By type">
              <StatGrid>
                {Object.entries(data.byType).length === 0 ? (
                  <Stat label="Matching" value={0} />
                ) : (
                  Object.entries(data.byType).map(([key, value]) => (
                    <Stat key={key} label={key} value={value} />
                  ))
                )}
              </StatGrid>
            </Panel>

            <Panel title={`${data.pagination.total.toLocaleString()} notifications`}>
              <DataTable
                dense
                rows={data.notifications}
                rowKey={(row) => row.id}
                empty={<Empty title="No notifications match" />}
                columns={[
                  { key: 'createdAt', header: 'When', render: (row) => <Time value={row.createdAt} /> },
                  { key: 'type', header: 'Type', mono: true },
                  {
                    key: 'isRead',
                    header: 'State',
                    render: (row) => (
                      <Pill tone={row.isRead ? 'neutral' : 'warn'}>{row.isRead ? 'read' : 'unread'}</Pill>
                    ),
                  },
                  {
                    key: 'title',
                    header: 'Title',
                    render: (row) => (
                      <span className="block max-w-md truncate" title={row.title}>
                        {row.title}
                      </span>
                    ),
                  },
                  {
                    key: 'user',
                    header: 'Recipient',
                    render: (row) =>
                      row.user ? (
                        <span>
                          <span className="block">{row.user.fullName ?? '(no name)'}</span>
                          <Id value={row.user.id} />
                        </span>
                      ) : (
                        <Id value={row.userId} />
                      ),
                  },
                  { key: 'link', header: 'Link', mono: true },
                ]}
              />
              <Pager pagination={data.pagination} onPage={setPage} />
              <Note>{data.note}</Note>
              <JsonView value={data} />
            </Panel>
          </>
        )}
      </Resource>
    </div>
  );
}

// ------------------------------------------------------------
// Tool 12 — Push Tester
// ------------------------------------------------------------

function PushTesterPanel() {
  const { profile } = useAuth();
  const toast = useToast();

  const [targetId, setTargetId] = useState('');
  const [title, setTitle] = useState('DEV Command Center test');
  const [body, setBody] = useState('If you can read this, Web Push is working.');
  const [alsoCreateInApp, setAlsoCreateInApp] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);

  const state = useDevResource((options) => devApi.pushState(options), []);

  const targetingSomeoneElse = Boolean(targetId.trim()) && targetId.trim() !== profile?.id;

  const send = async (typedPhrase) => {
    setBusy(true);
    try {
      const response = await devApi.pushTest({
        ...(targetId.trim() ? { userId: targetId.trim() } : {}),
        title,
        body,
        alsoCreateInApp,
        ...(targetingSomeoneElse ? { confirm: typedPhrase } : {}),
      });
      setResult(response);
      toast.success(`Push accepted for ${response.sent} device(s).`);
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
      <div className="space-y-4">
        <Resource state={state} what="push state">
          {(data) => (
            <>
              <Panel
                title="Delivery configuration"
                tone={data.configured ? 'default' : 'warning'}
                actions={
                  <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                    Refresh
                  </Button>
                }
              >
                <StatGrid>
                  <Stat
                    label="Configured"
                    value={data.configured ? 'yes' : 'no'}
                    tone={data.configured ? 'good' : 'bad'}
                  />
                  <Stat label="Your devices" value={data.yourDevices.length} />
                  <Stat label="Subscriptions" value={data.totals.subscriptions} />
                  <Stat label="Users with devices" value={data.totals.usersWithSubscriptions} />
                </StatGrid>
                {!data.configured && <Note tone="warn">{data.reason}</Note>}
              </Panel>

              <Panel
                title="Your devices"
                description="Fingerprints, not endpoints — an endpoint is a live capability URL for that device."
              >
                <DataTable
                  dense
                  rows={data.yourDevices}
                  rowKey={(row) => row.id}
                  empty={
                    <Empty
                      icon={BellRing}
                      title="This browser has no subscription"
                      detail="Enable notifications from your profile page first, then a test will have somewhere to arrive."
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
            </>
          )}
        </Resource>

        <Panel
          title="Send a test"
          tone={targetingSomeoneElse ? 'warning' : 'default'}
          description="This sends a genuine notification. It defaults to your own account."
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <TextInput
              label="Target user id"
              mono
              value={targetId}
              onChange={(event) => setTargetId(event.target.value)}
              placeholder={`blank = you (${profile?.id?.slice(0, 8)}…)`}
              hint="Sending to anyone else needs a typed confirmation, enforced by the server."
            />
            <TextInput
              label="Title"
              value={title}
              maxLength={80}
              onChange={(event) => setTitle(event.target.value)}
            />
            <TextInput
              label="Body"
              value={body}
              maxLength={200}
              onChange={(event) => setBody(event.target.value)}
              className="sm:col-span-2"
            />
          </div>

          <label className="mt-3 flex items-start gap-2 text-sm text-slate-700 dark:text-slate-300">
            <input
              type="checkbox"
              checked={alsoCreateInApp}
              onChange={(event) => setAlsoCreateInApp(event.target.checked)}
              className="mt-0.5 rounded border-slate-300 dark:border-slate-700"
            />
            <span>
              Also create the in-app notification row
              <span className="mt-0.5 block text-xs text-slate-500 dark:text-slate-400">
                Off by default. The thing being tested is push, and leaving a row in somebody&apos;s
                bell on every check is noise.
              </span>
            </span>
          </label>

          {targetingSomeoneElse && (
            <Note tone="warn">
              This will make a notification appear on another person&apos;s device, possibly at an
              inconvenient time. The server requires the phrase “SEND TO USER” for that.
            </Note>
          )}

          <div className="mt-4">
            <Button
              variant="primary"
              icon={Send}
              busy={busy}
              onClick={() => (targetingSomeoneElse ? setConfirming(true) : send(''))}
            >
              Send test push
            </Button>
          </div>
        </Panel>

        {result && (
          <Panel title="Result" tone={result.failed > 0 ? 'warning' : 'default'}>
            <StatGrid>
              <Stat label="Accepted" value={result.sent} tone={result.sent > 0 ? 'good' : 'warn'} />
              <Stat label="Failed" value={result.failed} tone={result.failed > 0 ? 'bad' : 'good'} />
              <Stat label="Devices before" value={result.subscriptionsBefore} />
              <Stat label="Devices after" value={result.subscriptionsAfter} />
              <Stat
                label="Pruned"
                value={result.pruned}
                tone={result.pruned > 0 ? 'warn' : 'good'}
                hint="browser reported permanently gone"
              />
              <Stat label="Urgency" value={result.delivery?.urgency ?? '—'} />
            </StatGrid>

            <FieldList>
              <Field label="Target" mono={false}>
                {result.target.name} ({result.target.role})
              </Field>
              <Field label="In-app row">
                {result.inAppNotificationId ? <Id value={result.inAppNotificationId} /> : 'not created'}
              </Field>
            </FieldList>

            {/* Per-device outcome. A count alone cannot distinguish "the push
                service took it and the phone is asleep" from "the service
                rejected it", which is exactly the ambiguity that makes push
                bugs hard to chase. */}
            <div className="mt-3">
              <DataTable
                dense
                rows={result.results ?? []}
                rowKey={(row) => row.subscriptionId}
                empty={<Empty title="No devices were attempted" />}
                columns={[
                  {
                    key: 'ok',
                    header: '',
                    width: '6rem',
                    render: (row) => (
                      <Pill tone={row.ok ? 'good' : 'bad'}>{row.ok ? 'accepted' : 'failed'}</Pill>
                    ),
                  },
                  { key: 'statusCode', header: 'Status', align: 'right', mono: true },
                  { key: 'host', header: 'Push service', mono: true },
                  {
                    key: 'userAgent',
                    header: 'Registered by',
                    render: (row) => (
                      <span className="block max-w-md truncate" title={row.userAgent ?? ''}>
                        {row.userAgent ?? 'unknown'}
                      </span>
                    ),
                  },
                  {
                    key: 'reason',
                    header: 'Detail',
                    render: (row) => row.reason ?? (row.ok ? 'queued by the push service' : '—'),
                  },
                ]}
              />
            </div>

            {result.delivery?.note && <Note>{result.delivery.note}</Note>}

            {result.ifNothingArrives && (
              <details className="mt-3 rounded-lg border border-slate-200 dark:border-slate-800">
                <summary className="cursor-pointer px-3 py-2 text-xs font-semibold text-slate-600 dark:text-slate-300">
                  Accepted but nothing appeared on the device — what to check
                </summary>
                <ul className="list-disc space-y-1.5 px-3 pb-3 pl-8 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                  {result.ifNothingArrives.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </details>
            )}

            <Note>{result.note}</Note>
            <JsonView value={result} />
          </Panel>
        )}
      </div>

      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={send}
        title="Send a notification to another person"
        phrase="SEND TO USER"
        confirmLabel="Send it"
        busy={busy}
      >
        <p>
          A notification will appear on every device registered to{' '}
          <code className="font-mono text-xs">{targetId.trim()}</code>. That is a real interruption
          for a real person.
        </p>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          Recorded in the audit log against your account, with the target and device count.
        </p>
      </ConfirmDialog>
    </>
  );
}

// ------------------------------------------------------------
// Tool 13 — Delivery Manager
// ------------------------------------------------------------

function NotificationQueuePanel() {
  const toast = useToast();
  const [selected, setSelected] = useState(new Set());
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const state = useDevResource((options) => devApi.notificationQueue(options), []);

  const toggle = (key) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const prune = async (phrase) => {
    setBusy(true);
    try {
      const result = await devApi.pruneSubscriptions([...selected], phrase);
      toast.success(`Removed ${result.totalRemoved} subscription(s).`);
      setConfirming(false);
      setSelected(new Set());
      state.refresh();
    } catch (err) {
      toast.error(err.displayMessage);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Resource state={state} what="the delivery state">
        {(data) => (
          <div className="space-y-4">
            {/* The honest note about there being no broker goes first, because
                "queue manager" sets an expectation this portal does not meet. */}
            <Note>{data.model.detail}</Note>

            <Panel
              title="Unread backlog"
              actions={
                <Button icon={RefreshCw} onClick={state.refresh} busy={state.loading}>
                  Refresh
                </Button>
              }
            >
              <StatGrid>
                <Stat label="Unread" value={data.backlog.unread.toLocaleString()} />
                <Stat label="Total rows" value={data.backlog.total.toLocaleString()} />
                <Stat
                  label="Unread > 7 days"
                  value={data.backlog.unreadOlderThanSevenDays}
                  tone={data.backlog.unreadOlderThanSevenDays > 0 ? 'warn' : 'good'}
                />
                <Stat
                  label="Read > 30 days"
                  value={data.backlog.readOlderThanThirtyDays}
                  hint="removable by Safe Data Cleanup"
                />
                <Stat
                  label="Oldest unread"
                  value={
                    data.backlog.oldestUnreadAt
                      ? new Date(data.backlog.oldestUnreadAt).toISOString().slice(0, 10)
                      : '—'
                  }
                  hint={data.backlog.oldestUnreadType ?? undefined}
                />
                <Stat
                  label="Unread, no device"
                  value={data.backlog.recipientsWithUnreadAndNoDevice}
                  hint="they only see these by opening the portal"
                />
              </StatGrid>

              <div className="mt-4">
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  Unread by type
                </p>
                <div className="flex flex-wrap gap-2">
                  {Object.entries(data.backlog.byType).length === 0 ? (
                    <Pill tone="good">nothing unread</Pill>
                  ) : (
                    Object.entries(data.backlog.byType).map(([key, value]) => (
                      <Pill key={key}>
                        {key}: {value}
                      </Pill>
                    ))
                  )}
                </div>
              </div>
            </Panel>

            <Panel title="Delivery">
              <StatGrid>
                <Stat
                  label="Push configured"
                  value={data.delivery.pushConfigured ? 'yes' : 'no'}
                  tone={data.delivery.pushConfigured ? 'good' : 'warn'}
                />
                <Stat label="Subscriptions" value={data.delivery.subscriptions} />
                <Stat label="Users with devices" value={data.delivery.usersWithSubscriptions} />
                <Stat
                  label="Ownerless"
                  value={data.delivery.prunable.ownerless}
                  tone={data.delivery.prunable.ownerless > 0 ? 'bad' : 'good'}
                />
                <Stat
                  label="Deactivated owner"
                  value={data.delivery.prunable.inactiveOwner}
                  tone={data.delivery.prunable.inactiveOwner > 0 ? 'warn' : 'good'}
                />
              </StatGrid>
            </Panel>

            <Panel
              title="Prune undeliverable subscriptions"
              tone="warning"
              description="Each category states why the rows can never receive anything."
            >
              <div className="space-y-2">
                {data.prune.targets.map((target) => (
                  <label
                    key={target.key}
                    className="flex items-start gap-2 rounded-lg border border-slate-200 p-3 dark:border-slate-800"
                  >
                    <input
                      type="checkbox"
                      checked={selected.has(target.key)}
                      onChange={() => toggle(target.key)}
                      disabled={target.count === 0}
                      className="mt-0.5 rounded border-slate-300 dark:border-slate-700"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-slate-900 dark:text-white">
                          {target.label}
                        </span>
                        <Pill tone={target.count > 0 ? 'warn' : 'good'}>{target.count} rows</Pill>
                      </span>
                      <span className="mt-1 block text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                        {target.why}
                      </span>
                    </span>
                  </label>
                ))}
              </div>

              <Note>{data.prune.note}</Note>

              <div className="mt-4">
                <Button
                  variant="danger"
                  icon={Trash2}
                  disabled={selected.size === 0}
                  onClick={() => setConfirming(true)}
                >
                  Prune selected
                </Button>
              </div>
              <JsonView value={data} />
            </Panel>
          </div>
        )}
      </Resource>

      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={prune}
        title="Delete undeliverable subscriptions"
        phrase="PRUNE"
        confirmLabel="Prune"
        busy={busy}
      >
        <p>
          Deleting {[...selected].join(', ')}. These rows cannot receive a notification, so nothing
          stops working — a device whose owner signs in again re-subscribes automatically.
        </p>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          Recorded in the audit log with the per-category counts.
        </p>
      </ConfirmDialog>
    </>
  );
}

const PANELS = {
  'notification-inspector': NotificationInspectorPanel,
  'push-tester': PushTesterPanel,
  'notification-queue': NotificationQueuePanel,
};

export default function NotificationPanels({ toolId }) {
  const Component = PANELS[toolId];
  return Component ? <Component /> : <Empty title="This tool is not available in this build." />;
}
