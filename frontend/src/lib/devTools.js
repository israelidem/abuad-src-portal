/**
 * The Developer Tools registry for the client — a deliberate mirror of
 * backend/src/config/devTools.js.
 *
 * WHY A MIRROR AND NOT A FETCH
 * ------------------------------------------------------------
 * The same pattern, for the same reason, as lib/roles.js mirroring
 * config/roles.js. Two things force a client-side list to exist regardless:
 *
 *   1. Every tool has to be mapped to a React component, and that mapping can
 *      only live here — the server cannot know which component renders a tool.
 *   2. The console's navigation has to render before any request resolves. A
 *      sidebar that waits on a fetch means the whole console is unusable when
 *      one endpoint is down, which is exactly when it is needed.
 *
 * Given that a client list must exist, the choice is between it being the only
 * list or being a mirror of an authoritative one. Mirroring is better here
 * because the *server* is what needs the registry for its own invariants — a
 * tool marked read-only must not write, a mutating tool must be audited — and
 * those checks belong where they are enforced.
 *
 * HOW DRIFT IS CAUGHT
 * ------------------------------------------------------------
 * Mirrors go stale. That is the honest weakness of this pattern and the reason
 * lib/roles.js documents a bug it caused. So drift is not left to discipline:
 *
 *   - `compareWithServer` below diffs this list against `GET /api/dev/registry`,
 *     and the Command Center renders the result. A tool present on one side only
 *     is reported in the console itself, by the person who introduced it, on the
 *     first page they open.
 *   - tests/devTools.test.mjs asserts this file has 35 entries with unique ids
 *     and numbers 1–35, matching the assertion on the server side.
 *
 * Runtime comparison plus a test on each side is stronger than either alone: the
 * test catches a miscount, the comparison catches a rename.
 */

import {
  Activity,
  AlertTriangle,
  BarChart3,
  Bell,
  BellRing,
  Bug,
  Database,
  Eye,
  FileSearch,
  FlaskConical,
  Gauge,
  History,
  KeyRound,
  Layers,
  ListChecks,
  Network,
  Package,
  RefreshCw,
  Rocket,
  Search,
  Server,
  Settings,
  Shield,
  Siren,
  Smartphone,
  Terminal,
  ToggleLeft,
  Trash2,
  User,
  Users,
  Wifi,
  Wrench,
  Zap,
} from 'lucide-react';

/**
 * Console sections, in the order the sidebar renders them.
 *
 * Must match CATEGORIES in backend/src/config/devTools.js. Ordered by how an
 * incident is actually worked — overview, what is broken, who it affects, the
 * data, the client, then the tools that change things — with Emergency Controls
 * last and visually separated, because it is the only section where every action
 * is disruptive and it must not sit next to something clicked by habit.
 */
export const DEV_CATEGORIES = [
  { id: 'overview', label: 'Overview', icon: Layers },
  { id: 'monitoring', label: 'Monitoring', icon: Activity },
  { id: 'users', label: 'Users', icon: Users },
  { id: 'reports', label: 'Reports', icon: FileSearch },
  { id: 'notifications', label: 'Notifications', icon: Bell },
  { id: 'database', label: 'Database', icon: Database },
  { id: 'pwa', label: 'PWA / Client', icon: Smartphone },
  { id: 'testing', label: 'Testing', icon: FlaskConical },
  { id: 'configuration', label: 'Configuration', icon: Settings },
  { id: 'diagnostics', label: 'Diagnostics', icon: Gauge },
  { id: 'emergency', label: 'Emergency Controls', icon: Siren },
];

/**
 * All 35 tools.
 *
 * `id` is the URL segment (/dev/<id>) and the key the panel map is keyed by. It
 * is never renamed: a bookmark and a link in an incident write-up both depend on
 * it.
 *
 * `kind` drives the badge. 'read' is a diagnostic, 'mutate' can change data or
 * portal behaviour, 'client' runs entirely in the browser. It must match the
 * server's registry, because the badge is a safety claim and a wrong one is
 * worse than none.
 */
export const DEV_TOOLS = [
  { id: 'command-center', number: 35, name: 'Command Center', category: 'overview', kind: 'read', icon: Layers, blurb: 'System state, recent failures, and the full tool index.' },

  { id: 'health', number: 1, name: 'System Health', category: 'monitoring', kind: 'read', icon: Activity, blurb: 'Is every subsystem answering right now.' },
  { id: 'metrics', number: 2, name: 'System Metrics', category: 'monitoring', kind: 'read', icon: BarChart3, blurb: 'Memory, CPU, event-loop lag and traffic counters.' },
  { id: 'errors', number: 3, name: 'Global Error Log', category: 'monitoring', kind: 'mutate', icon: Bug, blurb: 'Every server error with its real message and stack.' },
  { id: 'requests', number: 4, name: 'Request Inspector', category: 'monitoring', kind: 'read', icon: ListChecks, blurb: 'Recent requests with id, status and duration.' },
  { id: 'dependencies', number: 20, name: 'Dependency Health', category: 'monitoring', kind: 'read', icon: Package, blurb: 'Live reachability for Postgres, Supabase, Cloudinary, push.' },

  { id: 'view-as', number: 6, name: 'View As User', category: 'users', kind: 'read', icon: Eye, blurb: 'What an account can see and do, computed without becoming it.' },
  { id: 'permissions', number: 7, name: 'Permission Inspector', category: 'users', kind: 'read', icon: Shield, blurb: 'The full role-to-capability matrix.' },
  { id: 'accounts', number: 8, name: 'Account Inspector', category: 'users', kind: 'read', icon: User, blurb: 'One account in full: activity, devices, moderation history.' },

  { id: 'report-inspector', number: 9, name: 'Report Inspector', category: 'reports', kind: 'read', icon: FileSearch, blurb: 'One ticket in full: events, comments, attachments, SLA.' },
  { id: 'audit', number: 10, name: 'Audit Log Explorer', category: 'reports', kind: 'read', icon: History, blurb: 'The administrative trail, with date and text filters.' },
  { id: 'timeline', number: 32, name: 'Event Timeline', category: 'reports', kind: 'read', icon: History, blurb: 'Ticket events, audit rows, moderation and notifications on one clock.' },

  { id: 'notification-inspector', number: 11, name: 'Notification Inspector', category: 'notifications', kind: 'read', icon: Bell, blurb: 'Which notifications exist, for whom, read or unread.' },
  { id: 'push-tester', number: 12, name: 'Push Tester', category: 'notifications', kind: 'mutate', icon: BellRing, blurb: 'Send a real Web Push and see per-device results.' },
  { id: 'notification-queue', number: 13, name: 'Delivery Manager', category: 'notifications', kind: 'mutate', icon: Wifi, blurb: 'Unread backlog and undeliverable subscriptions.' },

  { id: 'db-diagnostics', number: 14, name: 'Database Diagnostics', category: 'database', kind: 'read', icon: Database, blurb: 'Sizes, indexes, connections and schema drift.' },
  { id: 'db-records', number: 15, name: 'Record Viewer', category: 'database', kind: 'read', icon: Layers, blurb: 'Browse tables through a server-side column allow-list.' },
  { id: 'orphans', number: 29, name: 'Orphan Detector', category: 'database', kind: 'read', icon: AlertTriangle, blurb: 'Rows whose owner is gone, or was never there.' },

  { id: 'device', number: 22, name: 'Device & Browser', category: 'pwa', kind: 'client', icon: Smartphone, blurb: 'The browser, viewport and capabilities you are using.' },
  { id: 'service-worker', number: 23, name: 'Service Worker', category: 'pwa', kind: 'client', icon: RefreshCw, blurb: 'Registration state, waiting updates, unregister.' },
  { id: 'client-cache', number: 24, name: 'Client Caches', category: 'pwa', kind: 'client', icon: Trash2, blurb: 'Cache Storage, localStorage, IndexedDB and quota.' },

  { id: 'test-data', number: 26, name: 'Test Data Generator', category: 'testing', kind: 'mutate', icon: FlaskConical, blurb: 'Create clearly-marked, registered test rows.' },
  { id: 'cleanup', number: 27, name: 'Safe Data Cleanup', category: 'testing', kind: 'mutate', icon: Trash2, blurb: 'Remove only rows provably disposable. Preview first.' },
  { id: 'reconcile', number: 28, name: 'Reconciliation', category: 'testing', kind: 'mutate', icon: RefreshCw, blurb: 'Find and repair drift in denormalised counters.' },
  { id: 'simulator', number: 31, name: 'Workflow Simulator', category: 'testing', kind: 'read', icon: Wrench, blurb: 'Dry-run signup, moderation, SLA and visibility rules.' },

  { id: 'cache', number: 16, name: 'Cache Manager', category: 'configuration', kind: 'mutate', icon: Zap, blurb: 'Inspect and clear the session, settings and word caches.' },
  { id: 'flags', number: 17, name: 'Feature Flags', category: 'configuration', kind: 'mutate', icon: ToggleLeft, blurb: 'Create, roll out and retire runtime flags.' },
  { id: 'environment', number: 18, name: 'Environment', category: 'configuration', kind: 'read', icon: KeyRound, blurb: 'Which configuration is present. Values are never shown.' },
  { id: 'deployment', number: 19, name: 'Deployment', category: 'configuration', kind: 'read', icon: Rocket, blurb: 'Version, commit, Node, region and boot time.' },
  { id: 'system-config', number: 30, name: 'System Configuration', category: 'configuration', kind: 'read', icon: Settings, blurb: 'Every setting, what enforces it, and registry drift.' },

  { id: 'api-tester', number: 5, name: 'API Tester', category: 'diagnostics', kind: 'client', icon: Terminal, blurb: 'Call any endpoint with your own session and read the raw response.' },
  { id: 'performance', number: 21, name: 'Performance Profiler', category: 'diagnostics', kind: 'read', icon: Gauge, blurb: 'Per-route p50/p95/p99 and event-loop lag.' },
  { id: 'connections', number: 25, name: 'Connection Monitor', category: 'diagnostics', kind: 'read', icon: Network, blurb: 'Database pool state and your own link latency.' },
  { id: 'trace', number: 33, name: 'Trace ID Search', category: 'diagnostics', kind: 'read', icon: Search, blurb: 'Everything recorded under one request id.' },

  { id: 'emergency', number: 34, name: 'Emergency Controls', category: 'emergency', kind: 'mutate', icon: Siren, blurb: 'Maintenance mode, registration, session revocation.' },
];

/** Icon for a category, used by the mobile section headers. */
export const categoryIcon = (id) =>
  DEV_CATEGORIES.find((category) => category.id === id)?.icon ?? Server;

const BY_ID = new Map(DEV_TOOLS.map((tool) => [tool.id, tool]));

export const getDevTool = (id) => BY_ID.get(id) ?? null;

/** Tools grouped by category, empty categories dropped. */
export const devToolsByCategory = () =>
  DEV_CATEGORIES.map((category) => ({
    ...category,
    tools: DEV_TOOLS.filter((tool) => tool.category === category.id).sort(
      (a, b) => a.number - b.number
    ),
  })).filter((category) => category.tools.length > 0);

/**
 * Case-insensitive search across name, id, blurb and category.
 *
 * Thirty-five tools is past the point where a sidebar can be scanned, and the
 * name alone is not enough to find one: somebody looking for "why is this slow"
 * types "slow", not "Performance Profiler". So the blurb is searched too.
 */
export const searchDevTools = (query) => {
  const needle = String(query ?? '').trim().toLowerCase();
  if (!needle) return DEV_TOOLS;

  return DEV_TOOLS.filter((tool) =>
    `${tool.name} ${tool.id} ${tool.blurb} ${tool.category} ${tool.number}`
      .toLowerCase()
      .includes(needle)
  );
};

/**
 * Diffs this list against the server's registry.
 *
 * The runtime half of the drift protection described in this file's header.
 * Returns the ids each side has and the other does not, plus any tool whose
 * `kind` disagrees — that last one matters most, because `kind` is what the UI
 * renders a safety badge from, and a tool shown as read-only while the server
 * treats it as a mutation is a misleading claim rather than a cosmetic bug.
 *
 * @param serverCategories the `categories` array from GET /api/dev/registry
 */
export const compareWithServer = (serverCategories) => {
  if (!Array.isArray(serverCategories)) return null;

  const serverTools = serverCategories.flatMap((category) => category.tools ?? []);
  const serverById = new Map(serverTools.map((tool) => [tool.id, tool]));

  const missingInClient = serverTools
    .filter((tool) => !BY_ID.has(tool.id))
    .map((tool) => tool.id);

  const missingOnServer = DEV_TOOLS.filter((tool) => !serverById.has(tool.id)).map(
    (tool) => tool.id
  );

  const kindMismatches = DEV_TOOLS.filter((tool) => {
    const remote = serverById.get(tool.id);
    return remote && remote.kind !== tool.kind;
  }).map((tool) => ({
    id: tool.id,
    client: tool.kind,
    server: serverById.get(tool.id).kind,
  }));

  return {
    inSync:
      missingInClient.length === 0 &&
      missingOnServer.length === 0 &&
      kindMismatches.length === 0,
    missingInClient,
    missingOnServer,
    kindMismatches,
    clientCount: DEV_TOOLS.length,
    serverCount: serverTools.length,
  };
};

/** Badge copy for `kind`. Kept here so every panel labels itself identically. */
export const KIND_LABELS = Object.freeze({
  read: { label: 'Read-only', hint: 'This tool only reads. It cannot change anything.' },
  mutate: {
    label: 'Changes data',
    hint: 'This tool can change data or portal behaviour. Every action is confirmed and audited.',
  },
  client: {
    label: 'This browser',
    hint: 'Runs entirely in your browser. It cannot affect the server or another user.',
  },
});
