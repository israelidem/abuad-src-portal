/**
 * Client-side panels.
 *
 * Tool 22 Device & Browser Diagnostics, 23 Service Worker Manager,
 * 24 Client Cache Diagnostics.
 *
 * WHY THESE HAVE NO SERVER ENDPOINT
 * ------------------------------------------------------------
 * They describe the machine you are reading them on. A server cannot report your
 * viewport, your storage quota, or which service worker your browser has
 * installed — it can only report what a client chose to tell it, which is a
 * different and much less trustworthy thing.
 *
 * That has a consequence worth stating plainly in the UI, and each panel does:
 * these tools answer questions about *your* browser, not about a student's. When
 * a student reports "the page went blank on my iPhone", the useful record is the
 * user agent captured with their bug report (portal_feedback already stores it),
 * not this screen.
 *
 * The clearing actions here are the only mutations in the console that the
 * server knows nothing about — and cannot audit, for the same reason. They are
 * still confirmed, because clearing site data can sign you out of this browser.
 */

import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Smartphone, Trash2 } from 'lucide-react';

import { useToast } from '../../../context/ToastContext.jsx';
import { formatBytes } from '../../../components/dev/format.js';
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
  Stat,
  StatGrid,
  Time,
} from '../../../components/dev/DevUI.jsx';

const yesNo = (value) => (value ? 'yes' : 'no');

// ------------------------------------------------------------
// Tool 22 — Device & Browser Diagnostics
// ------------------------------------------------------------

function DevicePanel() {
  const [snapshot, setSnapshot] = useState(null);

  /**
   * Collects everything in one pass and *returns* it.
   *
   * Returning rather than setting state directly is deliberate: the effect below
   * sets state in the promise callback, which lets it drop a late result after
   * unmount. A collector that assigned state itself would have no way to know it
   * had been abandoned.
   *
   * Each group is wrapped individually rather than the whole function, because
   * several of these APIs are absent or throw on some browsers
   * (`navigator.connection` on Safari, `storage.estimate` on older WebKit) and
   * one missing API must not blank the whole panel — which is the failure a
   * diagnostics screen can least afford.
   */
  const collect = useCallback(async () => {
    const safe = (fn, fallback = null) => {
      try {
        return fn();
      } catch {
        return fallback;
      }
    };

    const permissions = {};
    if (navigator.permissions?.query) {
      // Only the ones the portal actually uses. Querying everything would list
      // permissions no part of this app touches, which is noise.
      for (const name of ['notifications', 'geolocation', 'camera']) {
        try {
          // Three sequential reads. Parallelising them would add a Promise.all
          // for no measurable gain.
          const status = await navigator.permissions.query({ name });
          permissions[name] = status.state;
        } catch {
          permissions[name] = 'unsupported';
        }
      }
    }

    let storage;
    try {
      storage = (await navigator.storage?.estimate?.()) ?? null;
    } catch {
      storage = null;
    }

    return {
      browser: {
        userAgent: navigator.userAgent,
        platform: safe(() => navigator.userAgentData?.platform ?? navigator.platform),
        language: navigator.language,
        languages: safe(() => navigator.languages?.join(', ')),
        cookiesEnabled: navigator.cookieEnabled,
        online: navigator.onLine,
        doNotTrack: navigator.doNotTrack ?? null,
        hardwareConcurrency: navigator.hardwareConcurrency ?? null,
        deviceMemoryGb: safe(() => navigator.deviceMemory ?? null),
        maxTouchPoints: navigator.maxTouchPoints ?? 0,
      },
      viewport: {
        // Both, because they answer different questions: the layout viewport is
        // what CSS sees, the screen is the hardware. A mismatch is usually a
        // zoom level or a notch inset, both of which cause layout reports.
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        outerWidth: window.outerWidth,
        outerHeight: window.outerHeight,
        screenWidth: window.screen?.width ?? null,
        screenHeight: window.screen?.height ?? null,
        devicePixelRatio: window.devicePixelRatio,
        orientation: safe(() => window.screen?.orientation?.type ?? 'unknown'),
        colourScheme: window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
        reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
        // The safe-area insets index.html's viewport-fit=cover introduces. The
        // portal's layout depends on these, and a reported "the header is under
        // the clock" is answered here.
        safeAreaTop: safe(() =>
          getComputedStyle(document.documentElement).getPropertyValue('--sat')?.trim() || null
        ),
      },
      capabilities: {
        serviceWorker: 'serviceWorker' in navigator,
        pushManager: 'PushManager' in window,
        notifications: 'Notification' in window,
        notificationPermission: safe(() => Notification?.permission ?? 'unsupported'),
        cacheStorage: 'caches' in window,
        indexedDb: 'indexedDB' in window,
        localStorage: safe(() => {
          window.localStorage.setItem('__dev_probe', '1');
          window.localStorage.removeItem('__dev_probe');
          return true;
        }, false),
        clipboard: Boolean(navigator.clipboard?.writeText),
        geolocation: 'geolocation' in navigator,
        webShare: Boolean(navigator.share),
        standalone:
          window.matchMedia('(display-mode: standalone)').matches ||
          safe(() => window.navigator.standalone === true, false),
      },
      network: safe(
        () =>
          navigator.connection
            ? {
                effectiveType: navigator.connection.effectiveType ?? null,
                downlinkMbps: navigator.connection.downlink ?? null,
                rttMs: navigator.connection.rtt ?? null,
                saveData: navigator.connection.saveData ?? null,
              }
            : null,
        null
      ),
      permissions,
      storage: storage
        ? {
            usage: storage.usage ?? 0,
            quota: storage.quota ?? 0,
            usagePct: storage.quota ? Math.round((storage.usage / storage.quota) * 1000) / 10 : null,
          }
        : null,
      collectedAt: new Date().toISOString(),
    };
  }, []);

  // Bumped by the "Re-collect" button. Kept as state rather than calling
  // `collect` directly from the handler so there is exactly one place that
  // writes `snapshot`, and it is the place that can tell whether the component
  // is still mounted.
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    collect().then((result) => {
      if (!cancelled) setSnapshot(result);
    });
    return () => {
      cancelled = true;
    };
  }, [collect, nonce]);

  if (!snapshot) return <Empty title="Collecting…" />;

  return (
    <div className="space-y-4">
      <Note>
        Everything on this page describes the browser you are reading it in. It says nothing about
        any other user&apos;s device — a student&apos;s user agent is captured with their bug report
        instead, on the Feedback &amp; ratings screen.
      </Note>

      <Panel
        title="Viewport"
        actions={
          <Button icon={RefreshCw} onClick={() => setNonce((value) => value + 1)}>
            Re-collect
          </Button>
        }
      >
        <StatGrid>
          <Stat
            label="Layout viewport"
            value={`${snapshot.viewport.innerWidth}×${snapshot.viewport.innerHeight}`}
            hint="what CSS sees"
          />
          <Stat
            label="Screen"
            value={`${snapshot.viewport.screenWidth}×${snapshot.viewport.screenHeight}`}
            hint="the hardware"
          />
          <Stat label="Pixel ratio" value={snapshot.viewport.devicePixelRatio} />
          <Stat label="Orientation" value={snapshot.viewport.orientation} />
          <Stat label="Colour scheme" value={snapshot.viewport.colourScheme} />
          <Stat label="Reduced motion" value={yesNo(snapshot.viewport.reducedMotion)} />
          <Stat
            label="Standalone"
            value={yesNo(snapshot.capabilities.standalone)}
            hint="installed as a PWA"
          />
          <Stat label="Touch points" value={snapshot.browser.maxTouchPoints} />
        </StatGrid>
      </Panel>

      <Panel title="Browser">
        <FieldList>
          <Field label="User agent">{snapshot.browser.userAgent}</Field>
          <Field label="Platform">{snapshot.browser.platform}</Field>
          <Field label="Language">{snapshot.browser.language}</Field>
          <Field label="All languages">{snapshot.browser.languages}</Field>
          <Field label="CPU cores">{snapshot.browser.hardwareConcurrency}</Field>
          <Field label="Device memory">
            {snapshot.browser.deviceMemoryGb ? `${snapshot.browser.deviceMemoryGb} GB` : null}
          </Field>
          <Field label="Cookies enabled" mono={false}>
            <Pill tone={snapshot.browser.cookiesEnabled ? 'good' : 'bad'}>
              {yesNo(snapshot.browser.cookiesEnabled)}
            </Pill>
          </Field>
          <Field label="Online" mono={false}>
            <Pill tone={snapshot.browser.online ? 'good' : 'bad'}>
              {yesNo(snapshot.browser.online)}
            </Pill>
          </Field>
          <Field label="Collected" mono={false}>
            <Time value={snapshot.collectedAt} absolute />
          </Field>
        </FieldList>
      </Panel>

      <Panel
        title="Capabilities"
        description="What this browser supports. A missing capability here explains a feature that “does not work” on one device."
      >
        <div className="flex flex-wrap gap-2">
          {Object.entries(snapshot.capabilities).map(([key, value]) => (
            <Pill
              key={key}
              tone={value === true ? 'good' : value === false ? 'bad' : 'neutral'}
            >
              {key}: {typeof value === 'boolean' ? yesNo(value) : String(value)}
            </Pill>
          ))}
        </div>
      </Panel>

      <Panel title="Permissions">
        {Object.keys(snapshot.permissions).length === 0 ? (
          <Note>This browser does not support the Permissions API, so states cannot be read.</Note>
        ) : (
          <div className="flex flex-wrap gap-2">
            {Object.entries(snapshot.permissions).map(([name, state]) => (
              <Pill
                key={name}
                tone={state === 'granted' ? 'good' : state === 'denied' ? 'bad' : 'warn'}
              >
                {name}: {state}
              </Pill>
            ))}
          </div>
        )}
      </Panel>

      <Panel title="Network and storage">
        {snapshot.network ? (
          <StatGrid>
            <Stat label="Effective type" value={snapshot.network.effectiveType} />
            <Stat label="Downlink" value={`${snapshot.network.downlinkMbps} Mbps`} />
            <Stat label="RTT" value={`${snapshot.network.rttMs} ms`} />
            <Stat label="Data saver" value={yesNo(snapshot.network.saveData)} />
          </StatGrid>
        ) : (
          <Note>
            The Network Information API is unavailable in this browser (Safari and Firefox do not
            implement it), so connection quality cannot be read here.
          </Note>
        )}

        {snapshot.storage && (
          <div className="mt-3">
            <StatGrid>
              <Stat label="Storage used" value={formatBytes(snapshot.storage.usage)} />
              <Stat label="Quota" value={formatBytes(snapshot.storage.quota)} />
              <Stat
                label="Used"
                value={snapshot.storage.usagePct === null ? '—' : `${snapshot.storage.usagePct}%`}
                tone={snapshot.storage.usagePct > 80 ? 'warn' : 'good'}
              />
            </StatGrid>
          </div>
        )}
        <JsonView value={snapshot} />
      </Panel>
    </div>
  );
}

// ------------------------------------------------------------
// Tool 23 — Service Worker Manager
// ------------------------------------------------------------

function ServiceWorkerPanel() {
  const toast = useToast();
  const [registrations, setRegistrations] = useState(null);
  const [supported, setSupported] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [nonce, setNonce] = useState(0);

  const reload = useCallback(() => setNonce((value) => value + 1), []);

  /**
   * Reads the registrations and returns them.
   *
   * Same shape as the device collector above, and for the same reason: the effect
   * owns the state write, so a result arriving after unmount is dropped rather
   * than warned about.
   */
  const read = useCallback(async () => {
    if (!('serviceWorker' in navigator)) return null;

    const list = await navigator.serviceWorker.getRegistrations();
    return list.map((registration) => ({
      scope: registration.scope,
      updateViaCache: registration.updateViaCache,
      // The three worker slots. `waiting` being non-null is the interesting
      // one: it means an update has downloaded and is being held back until
      // every tab closes, which is exactly the state UpdatePrompt exists to
      // surface to ordinary users.
      installing: registration.installing?.state ?? null,
      waiting: registration.waiting?.state ?? null,
      active: registration.active?.state ?? null,
      scriptUrl: registration.active?.scriptURL ?? registration.installing?.scriptURL ?? null,
      registration,
    }));
  }, []);

  useEffect(() => {
    let cancelled = false;

    read().then((result) => {
      if (cancelled) return;
      if (result === null) {
        setSupported(false);
        setRegistrations([]);
        return;
      }
      setRegistrations(result);
    });

    return () => {
      cancelled = true;
    };
  }, [read, nonce]);

  const update = async (registration) => {
    setBusy(true);
    try {
      await registration.update();
      toast.success('Checked for an update. Any new worker is now installing or waiting.');
      reload();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  const skipWaiting = (entry) => {
    if (!entry.registration.waiting) return;
    // The standard handshake the portal's own UpdatePrompt uses.
    entry.registration.waiting.postMessage({ type: 'SKIP_WAITING' });
    toast.info('Asked the waiting worker to activate. Reload to pick it up.');
    reload();
  };

  const unregisterAll = async () => {
    setBusy(true);
    try {
      const list = await navigator.serviceWorker.getRegistrations();
      await Promise.all(list.map((registration) => registration.unregister()));
      toast.success(`Unregistered ${list.length} service worker(s). Reload to start clean.`);
      setConfirming(false);
      reload();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  if (registrations === null) return <Empty title="Reading registrations…" />;

  return (
    <>
      <div className="space-y-4">
        <Note>
          Acts on this browser only. Unregistering here does not affect any other user, and does not
          remove the service worker from the deployment — the next page load re-registers it.
        </Note>

        {!supported && (
          <Panel tone="warning">
            <Note tone="warn">
              This browser does not support service workers, so the portal runs without offline
              support or update prompts here.
            </Note>
          </Panel>
        )}

        <Panel
          title={`${registrations.length} registration(s)`}
          actions={
            <>
              <Button icon={RefreshCw} onClick={reload} busy={busy}>
                Reload
              </Button>
              <Button
                variant="danger"
                icon={Trash2}
                disabled={registrations.length === 0}
                onClick={() => setConfirming(true)}
              >
                Unregister all
              </Button>
            </>
          }
        >
          {registrations.length === 0 ? (
            <Empty
              icon={Smartphone}
              title="No service worker registered"
              detail="Expected on the dev server, which does not register one. In production this being empty means offline support and update prompts are not active."
            />
          ) : (
            <div className="space-y-3">
              {registrations.map((entry) => (
                <div
                  key={entry.scope}
                  className="rounded-lg border border-slate-200 p-3 dark:border-slate-800"
                >
                  <FieldList>
                    <Field label="Scope">{entry.scope}</Field>
                    <Field label="Script">{entry.scriptUrl}</Field>
                    <Field label="Active" mono={false}>
                      <Pill tone={entry.active === 'activated' ? 'good' : 'warn'}>
                        {entry.active ?? 'none'}
                      </Pill>
                    </Field>
                    <Field label="Installing" mono={false}>
                      {entry.installing ? <Pill tone="warn">{entry.installing}</Pill> : 'none'}
                    </Field>
                    <Field label="Waiting" mono={false}>
                      {entry.waiting ? (
                        <span className="flex flex-wrap items-center gap-2">
                          <Pill tone="warn">{entry.waiting}</Pill>
                          <span className="text-xs text-slate-500 dark:text-slate-400">
                            An update has downloaded and is being held until every tab closes.
                          </span>
                        </span>
                      ) : (
                        'none'
                      )}
                    </Field>
                    <Field label="Update via cache">{String(entry.updateViaCache)}</Field>
                  </FieldList>

                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button icon={RefreshCw} busy={busy} onClick={() => update(entry.registration)}>
                      Check for update
                    </Button>
                    {entry.waiting && (
                      <Button variant="primary" onClick={() => skipWaiting(entry)}>
                        Activate waiting worker
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </Panel>
      </div>

      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={unregisterAll}
        title="Unregister every service worker"
        confirmLabel="Unregister"
        busy={busy}
      >
        <p>
          This browser will lose offline support and update prompts until the next page load
          re-registers the worker. No other user is affected, and no server state changes.
        </p>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          Useful when a stale worker is serving old assets. Pair it with clearing the caches on the
          next tool.
        </p>
      </ConfirmDialog>
    </>
  );
}

// ------------------------------------------------------------
// Tool 24 — Client Cache Diagnostics
// ------------------------------------------------------------

function ClientCachePanel() {
  const toast = useToast();
  const [state, setState] = useState(null);
  const [confirming, setConfirming] = useState(null);
  const [busy, setBusy] = useState(false);
  const [nonce, setNonce] = useState(0);

  const reload = useCallback(() => setNonce((value) => value + 1), []);

  /** Reads client storage and returns it. See DevicePanel for why it returns. */
  const read = useCallback(async () => {
    const caches = [];
    if ('caches' in window) {
      const names = await window.caches.keys();
      for (const name of names) {
        // Sequential on purpose: opening every cache at once on a phone with a
        // large asset cache is a burst of I/O for a diagnostics read, and the
        // list is short.
        const cache = await window.caches.open(name);
        const keys = await cache.keys();
        caches.push({ name, entries: keys.length, sample: keys.slice(0, 5).map((r) => r.url) });
      }
    }

    let local;
    try {
      local = Object.keys(window.localStorage).map((key) => ({
        key,
        // Length rather than the value: localStorage on this origin holds the
        // Supabase session, and a diagnostics screen must not print a token.
        // The key name is what answers "is the session stored".
        bytes: (window.localStorage.getItem(key) ?? '').length,
      }));
    } catch {
      local = [];
    }

    let session;
    try {
      session = Object.keys(window.sessionStorage).map((key) => ({
        key,
        bytes: (window.sessionStorage.getItem(key) ?? '').length,
      }));
    } catch {
      session = [];
    }

    let databases;
    try {
      databases = (await window.indexedDB?.databases?.()) ?? [];
    } catch {
      // Firefox does not implement indexedDB.databases(), so an empty list here
      // means "cannot enumerate", not "none exist". Stated in the panel.
      databases = [];
    }

    let storage;
    try {
      storage = (await navigator.storage?.estimate?.()) ?? null;
    } catch {
      storage = null;
    }

    return { caches, local, session, databases, storage, collectedAt: new Date().toISOString() };
  }, []);

  useEffect(() => {
    let cancelled = false;
    read().then((result) => {
      if (!cancelled) setState(result);
    });
    return () => {
      cancelled = true;
    };
  }, [read, nonce]);

  const clearCaches = async () => {
    setBusy(true);
    try {
      const names = await window.caches.keys();
      await Promise.all(names.map((name) => window.caches.delete(name)));
      toast.success(`Deleted ${names.length} cache(s).`);
      setConfirming(null);
      reload();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  const clearStorage = async () => {
    setBusy(true);
    try {
      window.localStorage.clear();
      window.sessionStorage.clear();
      toast.success('Cleared localStorage and sessionStorage. You are probably signed out now.');
      setConfirming(null);
      reload();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  if (!state) return <Empty title="Reading client storage…" />;

  return (
    <>
      <div className="space-y-4">
        <Note>
          Values are never displayed on this page, only key names and sizes. The Supabase session
          lives in localStorage on this origin, and a diagnostics screen printing it would put a live
          token on your screen and in any screenshot of it.
        </Note>

        <Panel
          title="Quota"
          actions={
            <Button icon={RefreshCw} onClick={reload} busy={busy}>
              Re-read
            </Button>
          }
        >
          {state.storage ? (
            <StatGrid>
              <Stat label="Used" value={formatBytes(state.storage.usage)} />
              <Stat label="Quota" value={formatBytes(state.storage.quota)} />
              <Stat
                label="Used"
                value={
                  state.storage.quota
                    ? `${Math.round((state.storage.usage / state.storage.quota) * 1000) / 10}%`
                    : '—'
                }
              />
              <Stat label="Cache buckets" value={state.caches.length} />
            </StatGrid>
          ) : (
            <Note>This browser does not expose a storage estimate.</Note>
          )}
        </Panel>

        <Panel
          title="Cache Storage"
          description="The service worker's asset caches. A stale bucket here is the usual cause of “I cleared my cache and it is still the old version”."
          actions={
            <Button
              variant="danger"
              icon={Trash2}
              disabled={state.caches.length === 0}
              onClick={() => setConfirming('caches')}
            >
              Delete all caches
            </Button>
          }
        >
          <DataTable
            dense
            rows={state.caches}
            rowKey={(row) => row.name}
            empty={<Empty title="No Cache Storage buckets" detail="Expected when no service worker is active." />}
            columns={[
              { key: 'name', header: 'Bucket', mono: true },
              { key: 'entries', header: 'Entries', align: 'right' },
              {
                key: 'sample',
                header: 'Sample URLs',
                render: (row) => (
                  <ul className="space-y-0.5">
                    {row.sample.map((url) => (
                      <li key={url} className="max-w-md truncate font-mono text-[0.65rem]" title={url}>
                        {url}
                      </li>
                    ))}
                  </ul>
                ),
              },
            ]}
          />
        </Panel>

        <Panel
          title="localStorage and sessionStorage"
          actions={
            <Button variant="danger" icon={Trash2} onClick={() => setConfirming('storage')}>
              Clear both
            </Button>
          }
        >
          <DataTable
            dense
            rows={[
              ...state.local.map((row) => ({ ...row, store: 'localStorage' })),
              ...state.session.map((row) => ({ ...row, store: 'sessionStorage' })),
            ]}
            rowKey={(row) => `${row.store}:${row.key}`}
            empty={<Empty title="Both stores are empty" />}
            columns={[
              { key: 'store', header: 'Store', mono: true },
              { key: 'key', header: 'Key', mono: true },
              {
                key: 'bytes',
                header: 'Size',
                align: 'right',
                render: (row) => `${row.bytes} chars`,
              },
            ]}
          />
        </Panel>

        <Panel title="IndexedDB">
          <DataTable
            dense
            rows={state.databases}
            rowKey={(row) => row.name ?? 'unnamed'}
            empty={
              <Empty
                title="No IndexedDB databases"
                detail="The portal does not use IndexedDB directly; anything here would come from a browser extension or a library."
              />
            }
            columns={[
              { key: 'name', header: 'Database', mono: true },
              { key: 'version', header: 'Version', align: 'right' },
            ]}
          />
          <JsonView value={state} />
        </Panel>
      </div>

      <ConfirmDialog
        open={confirming === 'caches'}
        onClose={() => setConfirming(null)}
        onConfirm={clearCaches}
        title="Delete every Cache Storage bucket"
        confirmLabel="Delete caches"
        busy={busy}
      >
        <p>
          Assets will be re-downloaded on the next load, and this browser loses offline support until
          the service worker repopulates. No server state changes and no other user is affected.
        </p>
      </ConfirmDialog>

      <ConfirmDialog
        open={confirming === 'storage'}
        onClose={() => setConfirming(null)}
        onConfirm={clearStorage}
        title="Clear localStorage and sessionStorage"
        phrase="CLEAR STORAGE"
        confirmLabel="Clear storage"
        busy={busy}
      >
        <p>
          <strong>This will sign you out of this browser.</strong> The Supabase session is stored in
          localStorage, along with your theme preference.
        </p>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          Nothing on the server changes — your account, session tokens on other devices and all data
          are untouched. You will simply need to sign in again here.
        </p>
      </ConfirmDialog>
    </>
  );
}

const PANELS = {
  device: DevicePanel,
  'service-worker': ServiceWorkerPanel,
  'client-cache': ClientCachePanel,
};

export default function ClientPanels({ toolId }) {
  const Component = PANELS[toolId];
  return Component ? <Component /> : <Empty title="This tool is not available in this build." />;
}
