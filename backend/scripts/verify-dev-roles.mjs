/**
 * Proves the DEV boundary end-to-end, for every role, without creating an
 * account or writing a single row.
 *
 * THE PROBLEM THIS SOLVES
 * ------------------------------------------------------------
 * `scripts/verify-dev-access.mjs` proves the surface is closed to anonymous and
 * forged callers over real HTTP, which is most of the risk. What it cannot do
 * without credentials is the assertion that actually distinguishes this feature
 * from ordinary admin gating: that a *signed-in Super Admin* — an account the API
 * trusts with settings, user management and the audit trail — is refused.
 *
 * Obtaining a real session token for that account means either knowing its
 * password or setting one, and minting or altering a privileged account on a live
 * database to test a guard is a worse risk than the one being tested.
 *
 * HOW THIS GETS THERE ANYWAY
 * ------------------------------------------------------------
 * `requireAuth` resolves a bearer token through `services/authCache.js` and only
 * calls Supabase on a miss. This script runs the API *in its own process*, so it
 * shares that module instance, and can therefore pre-seed the cache with a
 * synthetic token mapped to a real profile row it read from the database.
 *
 * The request that follows is a genuine HTTP request through the genuine
 * middleware stack: Express routing, `requireAuth`, `requireDev`, the route
 * handler, the database. The only thing shortcut is Supabase's signature check,
 * which is not what is being tested — and which the sibling script already covers
 * by feeding it a forged JWT and confirming a 401.
 *
 * WHAT IT WILL NOT DO
 * ------------------------------------------------------------
 *   - No writes. Only GET endpoints, and specifically not `/view-as`, which
 *     legitimately records an audit row.
 *   - No account creation, no role changes, no password changes.
 *   - No mutation of the auth cache beyond entries that expire in seconds, and
 *     it clears them at the end regardless.
 *
 * USAGE
 *   node scripts/verify-dev-roles.mjs
 *
 * Runs its own server on port 5099 by default so it cannot collide with a
 * development server already running on 5000.
 */

// Must be set before server.js is imported, since env.js reads it at module
// evaluation time and dotenv does not override an existing variable.
process.env.PORT = process.env.VERIFY_PORT ?? '5099';
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'silent';

const PORT = process.env.PORT;
const BASE_URL = `http://127.0.0.1:${PORT}`;

// Importing the real server, so the wiring under test is the deployed wiring.
await import('../server.js');

const { prisma } = await import('../src/lib/prisma.js');
const { cacheSession, invalidateAllSessions } = await import('../src/services/authCache.js');
const { ROLES } = await import('../src/config/roles.js');

let failures = 0;
let checks = 0;

const check = (ok, description, detail = '') => {
  checks += 1;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${description}${!ok && detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
};

const heading = (text) => console.log(`\n${text}\n${'-'.repeat(text.length)}`);

/**
 * Read-only DEV endpoints, one per category.
 *
 * Deliberately not the full sixty: the guard is a single middleware mounted once,
 * so if it holds for a sample across every sub-router it holds for all of them —
 * and the anonymous sweep in the sibling script already visited every path. This
 * list exists to prove each *sub-router* inherits the boundary, which is the part
 * a mounting mistake would break.
 */
const PROBES = [
  '/api/dev/whoami',
  '/api/dev/overview',
  '/api/dev/registry',
  '/api/dev/health',
  '/api/dev/metrics',
  '/api/dev/errors',
  '/api/dev/requests',
  '/api/dev/permissions',
  '/api/dev/users',
  '/api/dev/tickets',
  '/api/dev/audit',
  '/api/dev/timeline',
  '/api/dev/notifications',
  '/api/dev/notifications/queue',
  '/api/dev/db/models',
  '/api/dev/db/records?model=departments',
  '/api/dev/orphans',
  '/api/dev/environment',
  '/api/dev/deployment',
  '/api/dev/system-config',
  '/api/dev/cache',
  '/api/dev/flags',
  '/api/dev/simulate',
  '/api/dev/test-data',
  '/api/dev/reconcile',
  '/api/dev/performance',
  '/api/dev/connections',
  '/api/dev/emergency',
];

/** A synthetic bearer token. Opaque, so it can never be a real one by accident. */
const tokenFor = (role) => `verify-dev-roles.${role}.${Date.now()}.${Math.random().toString(36).slice(2)}`;

const get = async (path, token) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(`${BASE_URL}${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: controller.signal,
    });
    const text = await response.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: response.status, body };
  } catch (error) {
    return { status: 0, body: { error: String(error?.message ?? error) } };
  } finally {
    clearTimeout(timer);
  }
};

const main = async () => {
  console.log(`DEV role matrix verification against ${BASE_URL}`);

  // Give the server a moment to bind. `app.listen` resolves asynchronously and
  // there is no exported handle to await.
  await new Promise((resolve) => setTimeout(resolve, 1_500));

  const up = await get('/health');
  if (up.status !== 200) {
    console.error(`\nThe in-process server did not start (got ${up.status}). Aborting.`);
    process.exit(1);
  }

  // ------------------------------------------------------------
  heading('Real accounts found for each role');
  // ------------------------------------------------------------

  /*
   * Real profile rows, read-only.
   *
   * Using a real row rather than a fabricated one matters: `requireAuth` puts
   * whatever it resolves on `req.user`, and the handlers read `req.user.role`,
   * `req.user.id` and `req.user.fullName`. A fabricated row could pass a guard
   * that a real one fails (or the reverse) because of a column nobody thought
   * about — `isActive`, most obviously.
   */
  const accounts = {};
  for (const role of ROLES) {
    // eslint-disable-next-line no-await-in-loop -- six sequential indexed reads
    const profile = await prisma.profile.findFirst({
      where: { role, isActive: true },
      select: { id: true, role: true, fullName: true, email: true, isActive: true },
      orderBy: { createdAt: 'asc' },
    });

    if (profile) {
      accounts[role] = profile;
      console.log(`  ${role.padEnd(12)} ${profile.id}`);
    } else {
      console.log(`  ${role.padEnd(12)} (no active account — that role will be skipped)`);
    }
  }

  if (!accounts.DEV) {
    console.log(
      '\n  NOTE: no active DEV account exists, so the positive path cannot be\n' +
        '  verified here. The refusals below are still meaningful.'
    );
  }

  // ------------------------------------------------------------
  heading('Every non-DEV role is refused with 403');
  // ------------------------------------------------------------

  for (const role of ROLES.filter((r) => r !== 'DEV')) {
    const account = accounts[role];
    if (!account) continue;

    console.log(`\n  as ${role}:`);

    for (const path of PROBES) {
      const token = tokenFor(role);
      // Re-seeded per request: the cache TTL is a few seconds by design.
      cacheSession(token, account, { id: account.id });

      // eslint-disable-next-line no-await-in-loop -- sequential on purpose, so a
      // failure is attributable to one path
      const response = await get(path, token);

      check(
        response.status === 403,
        `GET ${path} → 403`,
        response.status === 200
          ? 'RETURNED DATA TO A NON-DEV ACCOUNT'
          : `got ${response.status}${response.body?.error ? ` (${response.body.error})` : ''}`
      );
    }

    // The refusal must not describe the surface it is protecting.
    const token = tokenFor(role);
    cacheSession(token, account, { id: account.id });
    const refusal = await get('/api/dev/overview', token);
    check(
      !/dev|developer/i.test(refusal.body?.error ?? ''),
      `the 403 shown to ${role} does not mention a developer surface`,
      `message: ${refusal.body?.error}`
    );
  }

  // ------------------------------------------------------------
  heading('The same accounts still have the access they should');
  // ------------------------------------------------------------

  /*
   * A guard that broke ordinary admin access would be a regression, not a fix.
   * This is the control group.
   */
  const controlPaths = {
    SUPER_ADMIN: ['/api/auth/me', '/api/admin/settings', '/api/admin/audit', '/api/admin/users'],
    ADMIN: ['/api/auth/me', '/api/admin/users', '/api/admin/moderation'],
    REP: ['/api/auth/me', '/api/admin/analytics'],
    STUDENT: ['/api/auth/me', '/api/tickets'],
  };

  for (const [role, paths] of Object.entries(controlPaths)) {
    const account = accounts[role];
    if (!account) continue;

    for (const path of paths) {
      const token = tokenFor(role);
      cacheSession(token, account, { id: account.id });

      // eslint-disable-next-line no-await-in-loop -- see above
      const response = await get(path, token);
      check(response.status === 200, `${role} can still GET ${path}`, `got ${response.status}`);
    }
  }

  // ------------------------------------------------------------
  heading('A DEV account is admitted everywhere');
  // ------------------------------------------------------------

  if (!accounts.DEV) {
    console.log('  skipped — no active DEV account.');
  } else {
    for (const path of PROBES) {
      const token = tokenFor('DEV');
      cacheSession(token, accounts.DEV, { id: accounts.DEV.id });

      // eslint-disable-next-line no-await-in-loop -- see above
      const response = await get(path, token);
      check(response.status === 200, `GET ${path} → 200`, `got ${response.status}`);
    }

    const token = tokenFor('DEV');
    cacheSession(token, accounts.DEV, { id: accounts.DEV.id });

    const registry = await get('/api/dev/registry', token);
    check(
      registry.body?.counts?.total === 35,
      'the registry reports all 35 tools',
      `got ${registry.body?.counts?.total}`
    );
    check(
      registry.body?.validation?.ok === true,
      'the registry passes its own self-check',
      (registry.body?.validation?.problems ?? []).join('; ')
    );

    const environment = await get('/api/dev/environment', token);
    const serialised = JSON.stringify(environment.body ?? {});
    for (const name of [
      'SUPABASE_SERVICE_ROLE_KEY',
      'SUPABASE_ANON_KEY',
      'DATABASE_URL',
      'VAPID_PRIVATE_KEY',
      'CLOUDINARY_API_SECRET',
    ]) {
      const value = process.env[name];
      if (!value) continue;
      check(
        !serialised.includes(value),
        `the environment inspector withholds ${name}`,
        'THE VALUE WAS RETURNED OVER HTTP'
      );
    }

    const records = await get('/api/dev/db/records?model=profiles', token);
    const columns = records.body?.columns ?? [];
    check(
      !columns.includes('matricNumber'),
      'the record viewer does not list matric numbers in bulk',
      `columns: ${columns.join(', ')}`
    );

    const tickets = await get('/api/dev/db/records?model=tickets', token);
    const ticketColumns = tickets.body?.columns ?? [];
    check(
      !ticketColumns.includes('authorId'),
      'the record viewer does not expose the anonymity link',
      `columns: ${ticketColumns.join(', ')}`
    );
  }

  // ------------------------------------------------------------
  // Leave nothing behind.
  invalidateAllSessions();

  console.log(`\n${'='.repeat(60)}`);
  console.log(`${checks - failures}/${checks} checks passed`);

  if (failures > 0) {
    console.log(`${failures} FAILED.`);
    process.exit(1);
  }

  console.log('All checks passed. No rows were written.');
  process.exit(0);
};

main().catch((error) => {
  console.error('\nThe verification script itself failed:', error);
  invalidateAllSessions();
  process.exit(1);
});
