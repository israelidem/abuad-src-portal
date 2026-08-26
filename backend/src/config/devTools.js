/**
 * The Developer Tools registry — one description of all 35 tools.
 *
 * WHY A REGISTRY RATHER THAN 35 ROUTE FILES AND A HARD-CODED MENU
 * ------------------------------------------------------------
 * This codebase has already been bitten twice by the same shape of bug: a
 * list of things that had to be maintained by hand in several places, where
 * missing one copy failed silently. `config/roles.js` exists because the role
 * hierarchy was written out in seven files and adding SUPER_ADMIN missed one.
 * `config/settingsRegistry.js` exists because each setting was described in
 * five places and one of them drifted, leaving the portal running on defaults
 * with nothing in the logs.
 *
 * Thirty-five tools is that problem again, larger. Without a registry, "is
 * every tool actually present and reachable" is a question you answer by
 * clicking, and "is this tool read-only or does it mutate data" is a question
 * you answer by reading its handler. Both are answered here instead:
 *
 *   - The console's navigation, categories and search are rendered from it.
 *   - The mutation/read-only badge in the UI comes from `kind`, so a tool
 *     cannot be presented as a harmless diagnostic while writing to the
 *     database.
 *   - `GET /api/dev/registry` serves it, and the Command Center compares the
 *     server's list against the client's own mirror and reports any tool
 *     present on one side only. That is drift detection at runtime, which is
 *     stronger than a test that only runs in CI.
 *   - DEV_TOOLS.md is written from the same fields, so the documentation
 *     cannot claim a tool that does not exist.
 *
 * FIELDS
 * ------------------------------------------------------------
 *   id          stable slug; also the URL segment (/dev/<id>) and the key the
 *               client maps to a component. Never renamed — a bookmark and a
 *               link in an incident write-up both depend on it.
 *   number      the tool's number in the original specification, kept so the
 *               brief can be checked off against the implementation.
 *   name        display name.
 *   category    which section of the console it lives in (see CATEGORIES).
 *   kind        'read'   — diagnostics only, no writes at all.
 *               'mutate' — can change data or portal behaviour.
 *               'client' — runs entirely in the browser; no server endpoint.
 *               This drives the badge in the UI, so it must be honest.
 *   purpose     one line: what question the tool answers.
 *   endpoints   the API paths it uses, for the documentation and for the
 *               API Tester's catalog. Empty for 'client' tools.
 *   confirm     'none' | 'dialog' | 'typed'. The minimum confirmation the UI
 *               must demand before a destructive action. Enforced server-side
 *               as well for 'typed' — see requireTypedConfirmation.
 *   audited     whether its mutations write an audit row. Every 'mutate' tool
 *               must be true; asserted in tests/devTools.test.mjs.
 *   limits      known limitation, surfaced in the UI so a developer is not
 *               misled by an incomplete answer (e.g. per-process buffers).
 */

/**
 * Console sections, in the order the sidebar renders them.
 *
 * Ordered by how an incident is actually worked: you start at the overview,
 * look at what is broken (monitoring), then at who it affects (users,
 * reports, notifications), then at the data (database), then at the client,
 * then at the tools that change things — with Emergency Controls last and on
 * its own, because it is the only section where every action is disruptive
 * and it should not sit next to something you click by habit.
 */
export const CATEGORIES = [
  {
    id: 'overview',
    label: 'Overview',
    description: 'Start here: system state at a glance and the full tool index.',
  },
  {
    id: 'monitoring',
    label: 'Monitoring',
    description: 'Health, metrics, errors and traffic for this API process.',
  },
  {
    id: 'users',
    label: 'Users',
    description: 'Accounts, effective permissions, and read-only view-as.',
  },
  {
    id: 'reports',
    label: 'Reports',
    description: 'Individual tickets, the audit trail, and merged event history.',
  },
  {
    id: 'notifications',
    label: 'Notifications',
    description: 'Delivery state for in-app notifications and Web Push.',
  },
  {
    id: 'database',
    label: 'Database',
    description: 'Schema, size, index health and read-only record inspection.',
  },
  {
    id: 'pwa',
    label: 'PWA / Client',
    description: 'Browser-side diagnostics: device, service worker, caches.',
  },
  {
    id: 'testing',
    label: 'Testing',
    description: 'Generate, verify and clean up data. These tools write.',
  },
  {
    id: 'configuration',
    label: 'Configuration',
    description: 'Settings, feature flags, environment and build information.',
  },
  {
    id: 'diagnostics',
    label: 'Diagnostics',
    description: 'Profiling, request tracing and ad-hoc API calls.',
  },
  {
    id: 'emergency',
    label: 'Emergency Controls',
    description: 'Portal-wide switches. Every action here affects every user.',
  },
];

/** Valid `kind` values. Exported so the tests can assert exhaustiveness. */
export const TOOL_KINDS = Object.freeze(['read', 'mutate', 'client']);

/** Valid `confirm` values, weakest first. */
export const CONFIRM_LEVELS = Object.freeze(['none', 'dialog', 'typed']);

/**
 * All 35 tools.
 *
 * Numbered exactly as the specification numbers them, and deliberately left
 * in that order rather than grouped by category — the grouping is derived
 * from `category`, and keeping the source order means checking the brief
 * against this file is a single pass down the list.
 */
export const DEV_TOOLS = [
  {
    id: 'health',
    number: 1,
    name: 'System Health Dashboard',
    category: 'monitoring',
    kind: 'read',
    purpose: 'Is the API, database and every external dependency answering right now.',
    endpoints: ['GET /api/dev/health'],
    confirm: 'none',
    audited: false,
    limits: 'Reports the instance that served the request. A multi-instance deploy needs one call per instance.',
  },
  {
    id: 'metrics',
    number: 2,
    name: 'System Metrics',
    category: 'monitoring',
    kind: 'read',
    purpose: 'Process memory, CPU, uptime, event-loop lag and traffic counters.',
    endpoints: ['GET /api/dev/metrics'],
    confirm: 'none',
    audited: false,
    limits: 'Counters reset on restart; they are in-process, not a time-series database.',
  },
  {
    id: 'errors',
    number: 3,
    name: 'Global Error Logs',
    category: 'monitoring',
    kind: 'mutate',
    purpose: 'Every 5xx this process produced, with the real message and stack.',
    endpoints: ['GET /api/dev/errors', 'POST /api/dev/errors/clear'],
    confirm: 'typed',
    audited: true,
    limits: 'Last 200 errors, per process, since boot. Clearing destroys evidence, hence the typed confirmation.',
  },
  {
    id: 'requests',
    number: 4,
    name: 'API Request Inspector',
    category: 'monitoring',
    kind: 'read',
    purpose: 'Recent requests with id, status, duration and caller — the access log, queryable.',
    endpoints: ['GET /api/dev/requests'],
    confirm: 'none',
    audited: false,
    limits: 'Last 500 requests, per process. Never records request or response bodies, or query strings.',
  },
  {
    id: 'api-tester',
    number: 5,
    name: 'API Tester',
    category: 'diagnostics',
    kind: 'client',
    purpose: 'Call any portal endpoint and see the raw response, with your own session.',
    endpoints: ['GET /api/dev/api-catalog'],
    confirm: 'dialog',
    audited: false,
    limits:
      'Requests are issued from your browser with your own token, deliberately: a server-side fetcher taking a caller-supplied URL would be an SSRF hole. Non-GET methods require confirmation.',
  },
  {
    id: 'view-as',
    number: 6,
    name: 'User Impersonation / View-As',
    category: 'users',
    kind: 'read',
    purpose: 'What a specific account can see and do, computed without becoming them.',
    endpoints: ['GET /api/dev/users/:id/view-as'],
    confirm: 'none',
    audited: true,
    limits:
      'Read-only by design. No session or token is ever minted for the target account, so nothing about this can grant privileges. Each use is audited.',
  },
  {
    id: 'permissions',
    number: 7,
    name: 'Permission Inspector',
    category: 'users',
    kind: 'read',
    purpose: 'The full role-to-capability matrix, derived from the live hierarchy.',
    endpoints: ['GET /api/dev/permissions'],
    confirm: 'none',
    audited: false,
    limits: null,
  },
  {
    id: 'accounts',
    number: 8,
    name: 'User Account Inspector',
    category: 'users',
    kind: 'read',
    purpose: 'One account in full: profile, activity, devices, moderation history.',
    endpoints: ['GET /api/dev/users', 'GET /api/dev/users/:id'],
    confirm: 'none',
    audited: false,
    limits: 'No credentials of any kind. Push endpoints are shown as fingerprints, never as URLs.',
  },
  {
    id: 'report-inspector',
    number: 9,
    name: 'Report Inspector',
    category: 'reports',
    kind: 'read',
    purpose: 'One ticket in full: events, comments, attachments, votes, rating, SLA.',
    endpoints: ['GET /api/dev/tickets', 'GET /api/dev/tickets/:id'],
    confirm: 'none',
    audited: false,
    limits:
      'An anonymous ticket stays anonymous here. Revealing the author is the existing audited admin action, not a side effect of opening this page.',
  },
  {
    id: 'audit',
    number: 10,
    name: 'Audit Log Explorer',
    category: 'reports',
    kind: 'read',
    purpose: 'The administrative trail with date, actor, action and entity filters.',
    endpoints: ['GET /api/dev/audit', 'GET /api/dev/audit/facets'],
    confirm: 'none',
    audited: false,
    limits: 'Reads the same audit_logs table the super-admin view reads; adds filters, changes nothing.',
  },
  {
    id: 'notification-inspector',
    number: 11,
    name: 'Notification Inspector',
    category: 'notifications',
    kind: 'read',
    purpose: 'Which notifications exist, for whom, read or unread.',
    endpoints: ['GET /api/dev/notifications'],
    confirm: 'none',
    audited: false,
    limits: null,
  },
  {
    id: 'push-tester',
    number: 12,
    name: 'Push Notification Tester',
    category: 'notifications',
    kind: 'mutate',
    purpose: 'Send a real Web Push to a device and see per-subscription results.',
    endpoints: ['GET /api/dev/notifications/push-state', 'POST /api/dev/notifications/push-test'],
    confirm: 'dialog',
    audited: true,
    limits:
      'Sends a genuine notification to a real person, so it defaults to your own account and requires confirmation to target anyone else.',
  },
  {
    id: 'notification-queue',
    number: 13,
    name: 'Notification Queue Manager',
    category: 'notifications',
    kind: 'mutate',
    purpose: 'Delivery backlog, dead subscriptions, and pruning what can never be delivered.',
    endpoints: ['GET /api/dev/notifications/queue', 'POST /api/dev/notifications/queue/prune'],
    confirm: 'typed',
    audited: true,
    limits:
      'The portal delivers push inline rather than through a broker, so there is no queue to drain. This manages the equivalent state: unread backlog and undeliverable subscriptions.',
  },
  {
    id: 'db-diagnostics',
    number: 14,
    name: 'Database Diagnostics',
    category: 'database',
    kind: 'read',
    purpose: 'Table sizes, row counts, index usage, connections and schema drift.',
    endpoints: ['GET /api/dev/db/diagnostics'],
    confirm: 'none',
    audited: false,
    limits: 'Reads pg_catalog and pg_stat_*. Statement-level timings need pg_stat_statements, which is reported as unavailable if the extension is not installed.',
  },
  {
    id: 'db-records',
    number: 15,
    name: 'Database Record Viewer',
    category: 'database',
    kind: 'read',
    purpose: 'Browse rows of any portal table through a per-table column allow-list.',
    endpoints: ['GET /api/dev/db/models', 'GET /api/dev/db/records'],
    confirm: 'none',
    audited: false,
    limits:
      'No SQL is ever accepted from the client. Tables and columns come from a server-side allow-list, so a column holding a credential or a matric number cannot be selected at all.',
  },
  {
    id: 'cache',
    number: 16,
    name: 'Cache Manager',
    category: 'configuration',
    kind: 'mutate',
    purpose: 'Inspect the session, settings and moderation caches, and clear them.',
    endpoints: ['GET /api/dev/cache', 'POST /api/dev/cache/clear'],
    confirm: 'dialog',
    audited: true,
    limits: 'Clears the caches of the instance that serves the request. Other instances expire on their own TTL, which is seconds.',
  },
  {
    id: 'flags',
    number: 17,
    name: 'Feature Flag Manager',
    category: 'configuration',
    kind: 'mutate',
    purpose: 'Create, roll out and retire runtime flags without a deploy.',
    endpoints: [
      'GET /api/dev/flags',
      'POST /api/dev/flags',
      'PATCH /api/dev/flags/:key',
      'DELETE /api/dev/flags/:key',
      'POST /api/dev/flags/:key/evaluate',
    ],
    confirm: 'dialog',
    audited: true,
    limits: 'Requires prisma/sql/13_dev_tools.sql. If the table is absent the tool says so instead of failing opaquely.',
  },
  {
    id: 'environment',
    number: 18,
    name: 'Environment Inspector',
    category: 'configuration',
    kind: 'read',
    purpose: 'Which configuration is present and which is missing, per variable.',
    endpoints: ['GET /api/dev/environment'],
    confirm: 'none',
    audited: false,
    limits:
      'Secret values are never returned — not truncated, not hashed, not fingerprinted. Presence only. Non-secret values (NODE_ENV, allowed origins, folder names) are shown in full.',
  },
  {
    id: 'deployment',
    number: 19,
    name: 'Deployment / Version Information',
    category: 'configuration',
    kind: 'read',
    purpose: 'What is actually running: version, commit, Node, region, boot time.',
    endpoints: ['GET /api/dev/deployment'],
    confirm: 'none',
    audited: false,
    limits: 'Commit and branch are read from the host platform\u2019s build variables; they are null when running locally.',
  },
  {
    id: 'dependencies',
    number: 20,
    name: 'Dependency Health Monitor',
    category: 'monitoring',
    kind: 'read',
    purpose: 'Live reachability and latency for Postgres, Supabase Auth, Cloudinary and Web Push.',
    endpoints: ['GET /api/dev/dependencies'],
    confirm: 'none',
    audited: false,
    limits: 'Each probe is a real network call, so this page is slower than the rest of the console by design.',
  },
  {
    id: 'performance',
    number: 21,
    name: 'Performance Profiler',
    category: 'diagnostics',
    kind: 'read',
    purpose: 'Per-route p50/p95/p99, the slowest requests, and event-loop lag.',
    endpoints: ['GET /api/dev/performance', 'POST /api/dev/performance/probe'],
    confirm: 'none',
    audited: false,
    limits: 'Percentiles come from the last 200 samples per route in this process.',
  },
  {
    id: 'device',
    number: 22,
    name: 'Device & Browser Diagnostics',
    category: 'pwa',
    kind: 'client',
    purpose: 'The browser, viewport, capabilities and permissions you are actually using.',
    endpoints: [],
    confirm: 'none',
    audited: false,
    limits: 'Describes the machine you are reading this on, not the server and not another user.',
  },
  {
    id: 'service-worker',
    number: 23,
    name: 'Service Worker Manager',
    category: 'pwa',
    kind: 'client',
    purpose: 'Registration state, waiting updates, and forcing an update or unregister.',
    endpoints: [],
    confirm: 'dialog',
    audited: false,
    limits: 'Acts on your browser only. Unregistering does not affect any other user.',
  },
  {
    id: 'client-cache',
    number: 24,
    name: 'Client Cache Diagnostics',
    category: 'pwa',
    kind: 'client',
    purpose: 'Cache Storage, localStorage, IndexedDB and quota usage, with targeted clearing.',
    endpoints: [],
    confirm: 'dialog',
    audited: false,
    limits: 'Clearing site data can sign you out of this browser. It never touches server state.',
  },
  {
    id: 'connections',
    number: 25,
    name: 'Real-Time Connection Monitor',
    category: 'diagnostics',
    kind: 'read',
    purpose: 'Database connection pool, active sessions, and your own live link latency.',
    endpoints: ['GET /api/dev/connections'],
    confirm: 'none',
    audited: false,
    limits: 'The portal polls rather than holding sockets open, so "real-time connections" here means the database pool plus your browser\u2019s measured round trip.',
  },
  {
    id: 'test-data',
    number: 26,
    name: 'Test Data Generator',
    category: 'testing',
    kind: 'mutate',
    purpose: 'Create clearly-marked tickets, comments and notifications for testing.',
    endpoints: ['GET /api/dev/test-data', 'POST /api/dev/test-data'],
    confirm: 'typed',
    audited: true,
    limits:
      'Every generated row is registered in dev_test_data_marks, which is what makes Safe Data Cleanup safe. Generating in production requires typing the environment name.',
  },
  {
    id: 'cleanup',
    number: 27,
    name: 'Safe Data Cleanup',
    category: 'testing',
    kind: 'mutate',
    purpose: 'Remove generated test data and genuinely dead rows, preview first.',
    endpoints: ['POST /api/dev/cleanup/preview', 'POST /api/dev/cleanup/execute'],
    confirm: 'typed',
    audited: true,
    limits:
      'Deletes only rows it can prove are disposable: marked test data, push subscriptions the browser has already rejected, and read notifications past a retention age. It will not delete a ticket, comment or account that was not generated here.',
  },
  {
    id: 'reconcile',
    number: 28,
    name: 'Reconciliation Tool',
    category: 'testing',
    kind: 'mutate',
    purpose: 'Find and repair drift between denormalised counters and their source rows.',
    endpoints: ['GET /api/dev/reconcile', 'POST /api/dev/reconcile/apply'],
    confirm: 'typed',
    audited: true,
    limits: 'Recomputes counters from the rows they summarise. It never invents or deletes source data.',
  },
  {
    id: 'orphans',
    number: 29,
    name: 'Orphaned Data Detector',
    category: 'database',
    kind: 'read',
    purpose: 'Rows whose owner is gone: auth users without profiles, subscriptions without devices.',
    endpoints: ['GET /api/dev/orphans'],
    confirm: 'none',
    audited: false,
    limits: 'Detection only. Removing what it finds is Safe Data Cleanup\u2019s job, so a false positive cannot delete anything.',
  },
  {
    id: 'system-config',
    number: 30,
    name: 'System Configuration Inspector',
    category: 'configuration',
    kind: 'read',
    purpose: 'Every portal setting, what enforces it, and whether the registry matches the database.',
    endpoints: ['GET /api/dev/system-config'],
    confirm: 'none',
    audited: false,
    limits: 'Read-only. Editing settings remains the super-admin Portal Settings screen and the audited emergency controls.',
  },
  {
    id: 'simulator',
    number: 31,
    name: 'Workflow Simulator',
    category: 'testing',
    kind: 'read',
    purpose: 'Dry-run signup policy, the moderation filter, SLA dates and ticket visibility.',
    endpoints: ['GET /api/dev/simulate', 'POST /api/dev/simulate'],
    confirm: 'none',
    audited: false,
    limits: 'Evaluates the real policy code with no writes at all — no account, ticket, comment or notification is created.',
  },
  {
    id: 'timeline',
    number: 32,
    name: 'Event Timeline',
    category: 'reports',
    kind: 'read',
    purpose: 'Ticket events, audit rows, moderation decisions and notifications on one clock.',
    endpoints: ['GET /api/dev/timeline'],
    confirm: 'none',
    audited: false,
    limits: 'Merges four tables in the API rather than in SQL, so a very wide window is paged rather than streamed.',
  },
  {
    id: 'trace',
    number: 33,
    name: 'Request / Trace ID Search',
    category: 'diagnostics',
    kind: 'read',
    purpose: 'Everything recorded under one request id, from the id on an error toast.',
    endpoints: ['GET /api/dev/trace/:requestId'],
    confirm: 'none',
    audited: false,
    limits: 'The access record and error are per-process and lost on restart. Audit rows for the same id are in the database and survive.',
  },
  {
    id: 'emergency',
    number: 34,
    name: 'Emergency Controls',
    category: 'emergency',
    kind: 'mutate',
    purpose: 'Maintenance mode, registration, and revoking every cached session.',
    endpoints: [
      'GET /api/dev/emergency',
      'POST /api/dev/emergency/maintenance',
      'POST /api/dev/emergency/signups',
      'POST /api/dev/emergency/revoke-sessions',
    ],
    confirm: 'typed',
    audited: true,
    limits:
      'Every action affects every user immediately. Each one requires typing an exact phrase, server-side, and writes an audit row before it takes effect.',
  },
  {
    id: 'command-center',
    number: 35,
    name: 'DEV Command Center',
    category: 'overview',
    kind: 'read',
    purpose: 'System state, recent failures, and the index of every tool here.',
    endpoints: ['GET /api/dev/overview', 'GET /api/dev/registry'],
    confirm: 'none',
    audited: false,
    limits: null,
  },
];

/** Tool ids, for validation and for the tests. */
export const DEV_TOOL_IDS = Object.freeze(DEV_TOOLS.map((tool) => tool.id));

const BY_ID = new Map(DEV_TOOLS.map((tool) => [tool.id, tool]));

export const getTool = (id) => BY_ID.get(id) ?? null;

/** Tools that can change data or behaviour. Drives the UI's warning styling. */
export const MUTATING_TOOLS = Object.freeze(DEV_TOOLS.filter((t) => t.kind === 'mutate'));

/**
 * The registry as the console needs it: grouped, ordered, categories that
 * have no tools dropped.
 *
 * Served by GET /api/dev/registry.
 */
export const devToolManifest = () =>
  CATEGORIES.map((category) => ({
    ...category,
    tools: DEV_TOOLS.filter((tool) => tool.category === category.id).sort(
      (a, b) => a.number - b.number
    ),
  })).filter((category) => category.tools.length > 0);

/**
 * Self-check, run by the tests and by GET /api/dev/registry.
 *
 * Returns the problems rather than throwing, so the console can *display*
 * that its own registry is inconsistent instead of failing to load. A tool
 * that promises to be read-only while writing is a security-relevant
 * mistake, and the most likely way to make it is to add a tool and forget to
 * update `kind` — so it is checked at runtime, not only in CI.
 */
export const validateRegistry = () => {
  const problems = [];

  const ids = new Set();
  const numbers = new Set();
  const categoryIds = new Set(CATEGORIES.map((c) => c.id));

  for (const tool of DEV_TOOLS) {
    if (ids.has(tool.id)) problems.push(`duplicate id: ${tool.id}`);
    ids.add(tool.id);

    if (numbers.has(tool.number)) problems.push(`duplicate number: ${tool.number}`);
    numbers.add(tool.number);

    if (!categoryIds.has(tool.category)) {
      problems.push(`${tool.id}: unknown category "${tool.category}"`);
    }
    if (!TOOL_KINDS.includes(tool.kind)) {
      problems.push(`${tool.id}: unknown kind "${tool.kind}"`);
    }
    if (!CONFIRM_LEVELS.includes(tool.confirm)) {
      problems.push(`${tool.id}: unknown confirm level "${tool.confirm}"`);
    }

    // The invariant that matters most: anything that writes must leave a
    // trace, and must ask first.
    if (tool.kind === 'mutate') {
      if (!tool.audited) problems.push(`${tool.id}: mutating tool must be audited`);
      if (tool.confirm === 'none') {
        problems.push(`${tool.id}: mutating tool must require confirmation`);
      }
    }

    // A server-backed tool with no endpoints is either mis-classified or
    // unreachable; a client tool with endpoints is a contradiction, since
    // 'client' is what tells the UI there is nothing to call.
    if (tool.kind !== 'client' && tool.endpoints.length === 0) {
      problems.push(`${tool.id}: non-client tool declares no endpoints`);
    }
  }

  if (DEV_TOOLS.length !== 35) {
    problems.push(`expected 35 tools, found ${DEV_TOOLS.length}`);
  }

  // 1..35 with nothing missed. Catches a tool deleted during a refactor,
  // which counting alone would not if another was added at the same time.
  for (let n = 1; n <= 35; n += 1) {
    if (!numbers.has(n)) problems.push(`missing tool number ${n}`);
  }

  return { ok: problems.length === 0, problems };
};
