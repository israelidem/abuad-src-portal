/**
 * Structural guard assertions, read from the real router stack.
 *
 * Phase 6 of the Cloudflare migration.
 *
 * ## Why structural rather than behavioural
 *
 * There are already tests that a `requireDev` guard refuses a SUPER_ADMIN, and
 * tests that role ranks are derived correctly. Those check that the guards *work*.
 * What nothing checked is that they are *mounted* — and mounting is what a
 * framework rewrite loses.
 *
 * Phase 10 replaces Express with Hono while keeping the routers. The risk is not
 * that `requireDev` stops working; it is that one route out of 135 gets ported
 * without it and nothing notices, because the endpoint still returns 200 for the
 * account the porter happened to test with.
 *
 * These tests walk `app._router.stack` and assert properties over the whole
 * surface at once. They are the reason `src/app.js` was extracted from the entry
 * point: the app has to be importable without starting a server for this to be
 * possible.
 *
 * ## What makes this checkable
 *
 * Guards are identified by function name. `requireAuth`, `optionalAuth` and
 * `requireDev` are named function expressions. `requireStaff` and friends come
 * from `requireRole(...)`, whose returned middleware is explicitly named
 * `requireRole[ROLE,...]` — done for stack traces first and this second.
 */

import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';

process.env.SUPABASE_URL ??= 'https://example.supabase.co';
process.env.SUPABASE_ANON_KEY ??= 'test-anon';
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test-service-role';
process.env.DATABASE_URL ??= 'postgresql://u:p@localhost:5432/db';

let routes = [];

/**
 * The names the rate limiters report, discovered rather than hardcoded.
 *
 * `build()` names each limiter after its configured identifier — `admin.write`,
 * `upload`, `comment.create` — which is the same string that appears in the
 * `ratelimit.exceeded` log line. Reading them from the module means renaming a
 * limiter cannot silently make this test stop finding it, which is the failure
 * mode a structural assertion must not have.
 */
let LIMITER_NAMES = new Set();
let WRITE_LIMITER_NAMES = new Set();

/**
 * Flattens the router stack into `{ method, path, guards }`.
 *
 * `guards` accumulates middleware names from every level, so a guard applied with
 * `router.use` at the top of a sub-router is attributed to each route beneath it.
 * That is the whole point: the DEV boundary is mounted once and inherited by 55
 * endpoints, and a per-route view would report every one of them as unguarded.
 */
const collect = (stack, prefix, inherited) => {
  const found = [];
  // Middleware declared before any route in this stack applies to all of them.
  const running = [...inherited];

  for (const layer of stack) {
    if (layer.route) {
      const names = layer.route.stack.map((s) => s.name).filter(Boolean);
      const methods = Object.keys(layer.route.methods)
        .filter((m) => m !== '_all')
        .map((m) => m.toUpperCase());

      for (const method of methods) {
        found.push({
          method,
          path: joinPath(prefix, layer.route.path),
          guards: [...running, ...names],
        });
      }
      continue;
    }

    if (layer.handle?.stack) {
      const literal = mountPrefix(layer);
      found.push(...collect(layer.handle.stack, joinPath(prefix, literal), running));
      continue;
    }

    // A bare middleware layer: applies to everything registered after it.
    if (layer.name) running.push(layer.name);
  }

  return found;
};

/** Recovers a mount prefix from Express's compiled regexp. */
const mountPrefix = (layer) => {
  const source = layer.regexp?.source ?? '';
  const literal = source
    .replace(/^\^/, '')
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
    .replace(/\$$/, '')
    .replace(/\\\//g, '/');
  return /^[/\w-]*$/.test(literal) ? literal : '';
};

const joinPath = (...parts) => {
  const joined = parts.filter(Boolean).join('');
  const collapsed = joined.replace(/\/{2,}/g, '/');
  return collapsed.length > 1 ? collapsed.replace(/\/$/, '') : collapsed || '/';
};

const hasAuthGuard = (r) =>
  r.guards.some((g) => g === 'requireAuth' || g === 'optionalAuth' || g === 'requireDev');

const hasRequiredAuth = (r) => r.guards.includes('requireAuth');

before(async () => {
  const { default: app } = await import('../src/app.js');
  routes = collect(app._router.stack, '', []);

  const limiters = await import('../src/middleware/rateLimiter.js');
  for (const [exportName, value] of Object.entries(limiters)) {
    if (typeof value === 'function' && exportName.endsWith('Limiter')) {
      LIMITER_NAMES.add(value.name);
      /*
       * `apiLimiter` is excluded from the write set deliberately. It is mounted on
       * `/api` and inherited by everything, so counting it would make every route
       * appear rate-limited and the assertion below would pass vacuously. The
       * question this test asks is whether a privileged write has a *purpose-built*
       * budget on top of the generic backstop.
       */
      if (exportName !== 'apiLimiter') WRITE_LIMITER_NAMES.add(value.name);
    }
  }
});

describe('the router stack is readable', () => {
  it('finds every route', () => {
    // If this drops to a handful, the stack walker is broken and every assertion
    // below is vacuously true — which is the failure mode a structural test must
    // not have.
    assert.ok(routes.length > 100, `expected 100+ routes, found ${routes.length}`);
  });

  it('resolves real paths rather than regex fragments', () => {
    assert.ok(routes.some((r) => r.path === '/api/tickets'));
    assert.ok(routes.some((r) => r.path === '/api/dev/whoami'));
  });
});

describe('the DEV boundary', () => {
  /**
   * The property routes/dev/index.js:64-69 claims in a comment, asserted against
   * the assembled application rather than trusted.
   *
   * `requireDev` is the one guard a SUPER_ADMIN does not pass, and the surface
   * behind it includes the environment manifest, raw telemetry, a database record
   * viewer and the emergency controls. A single endpoint ported without it widens
   * the most privileged surface in the product.
   */
  it('covers every /api/dev endpoint without exception', () => {
    const devRoutes = routes.filter((r) => r.path.startsWith('/api/dev'));

    assert.ok(devRoutes.length >= 50, `expected 50+ DEV routes, found ${devRoutes.length}`);

    const unguarded = devRoutes.filter((r) => !r.guards.includes('requireDev'));
    assert.deepEqual(
      unguarded.map((r) => `${r.method} ${r.path}`),
      [],
      'every /api/dev route must inherit requireDev'
    );
  });

  it('authenticates before authorising on every DEV endpoint', () => {
    // requireDev returns 401 without a user and 403 with the wrong role, so the
    // order matters for the status code a client receives.
    const devRoutes = routes.filter((r) => r.path.startsWith('/api/dev'));

    for (const r of devRoutes) {
      const authAt = r.guards.indexOf('requireAuth');
      const devAt = r.guards.indexOf('requireDev');
      assert.ok(authAt !== -1, `${r.method} ${r.path} has no requireAuth`);
      assert.ok(authAt < devAt, `${r.method} ${r.path} authorises before authenticating`);
    }
  });

  it('applies the boundary once, not per route', () => {
    // Inherited from router.use rather than repeated on 55 handlers. If a future
    // change moves it onto individual routes, a new handler can be added without
    // it — which is exactly what the router-level mount prevents.
    const whoami = routes.find((r) => r.path === '/api/dev/whoami');
    assert.ok(whoami, '/api/dev/whoami not found');
    assert.ok(
      whoami.guards.filter((g) => g === 'requireDev').length === 1,
      'requireDev should be inherited exactly once'
    );
  });
});

describe('every mutating endpoint is authenticated', () => {
  /**
   * The deliberate exceptions, each with a reason.
   *
   * An allow-list rather than a rule, because "which writes may an anonymous
   * visitor perform" is a security decision that should be enumerated and
   * reviewable, not inferred from whatever the code currently does.
   */
  const PUBLIC_WRITES = new Map([
    [
      'POST /api/auth/check-email',
      'Pre-signup domain check. Rate-limited at 40/15min per IP to bound email enumeration.',
    ],
    [
      'POST /api/auth/signup',
      'Account creation. There is no session yet, by definition.',
    ],
    [
      'POST /api/auth/resend-verification',
      'A student who cannot sign in has no token to present. Returns an identical 202 either way.',
    ],
    [
      'POST /api/client-errors',
      'Browser crash reports. The crashes worth seeing are the ones happening to signed-out students.',
    ],
  ]);

  it('has no unauthenticated write outside the reviewed allow-list', () => {
    const writes = routes.filter((r) => r.method !== 'GET' && r.method !== 'HEAD');

    const unguarded = writes
      .filter((r) => !hasAuthGuard(r))
      .map((r) => `${r.method} ${r.path}`)
      .filter((key) => !PUBLIC_WRITES.has(key));

    assert.deepEqual(
      unguarded,
      [],
      'a mutating endpoint with no auth guard was added without a reviewed reason'
    );
  });

  it('requires authentication, not merely optional auth, for writes outside the allow-list', () => {
    // optionalAuth never rejects, so a write behind it alone is effectively public.
    const writes = routes.filter((r) => r.method !== 'GET' && r.method !== 'HEAD');

    const weak = writes
      .filter((r) => !hasRequiredAuth(r) && !r.guards.includes('requireDev'))
      .map((r) => `${r.method} ${r.path}`)
      .filter((key) => !PUBLIC_WRITES.has(key));

    assert.deepEqual(weak, [], 'a write is behind optionalAuth, which never rejects');
  });

  it('keeps the allow-list honest', () => {
    // Every entry must correspond to a route that actually exists, or the list is
    // silently excusing something else. A stale exception is how an allow-list
    // stops being a review artefact.
    const all = new Set(routes.map((r) => `${r.method} ${r.path}`));
    for (const key of PUBLIC_WRITES.keys()) {
      assert.ok(all.has(key), `${key} is allow-listed but does not exist`);
    }
  });
});

describe('privileged writes are rate limited', () => {
  /**
   * Audit finding M7: three department writes had no `adminWriteLimiter` while
   * every other admin write did. The generated API inventory surfaced it
   * independently, and this asserts it stays fixed.
   *
   * The limiter is not about distrusting admins. It caps the blast radius of a
   * stolen privileged session and stops a looping script rewriting portal-wide
   * configuration hundreds of times.
   */
  it('covers every admin write under /api/departments and /api/admin', () => {
    const privileged = routes.filter(
      (r) =>
        r.method !== 'GET' &&
        (r.path.startsWith('/api/departments') || r.path.startsWith('/api/admin')) &&
        r.guards.some((g) => g.startsWith('requireRole['))
    );

    assert.ok(privileged.length > 0, 'no privileged writes found — the walker is wrong');

    const unlimited = privileged
      .filter((r) => !r.guards.some((g) => WRITE_LIMITER_NAMES.has(g)))
      .map((r) => `${r.method} ${r.path}`);

    assert.deepEqual(unlimited, [], 'a privileged write has no purpose-built rate limiter');
  });

  it('discovered the limiter names it needs', () => {
    // Guards against the previous version of this test, which matched on the
    // export name (`adminWriteLimiter`) while the middleware reports its
    // configured name (`admin.write`) — so it flagged every route including the
    // ones that were correctly limited.
    assert.ok(LIMITER_NAMES.size >= 10, `expected 10+ limiters, found ${LIMITER_NAMES.size}`);
    assert.ok(LIMITER_NAMES.has('admin.write'), 'admin.write limiter not discovered');
    assert.ok(!WRITE_LIMITER_NAMES.has('api'), 'the generic backstop must not count as a write limiter');
  });
});

describe('guards are identifiable', () => {
  /**
   * Every assertion above depends on reading middleware names. If `requireRole`
   * ever returns an anonymous function again, the checks silently stop finding
   * guards and pass for the wrong reason.
   */
  it('requireRole reports the roles it permits', async () => {
    const { requireStaff, requireAdmin, requireSuperAdmin } = await import(
      '../src/middleware/auth.js'
    );

    assert.match(requireStaff.name, /^requireRole\[/);
    assert.match(requireStaff.name, /REP/);
    assert.match(requireAdmin.name, /ADMIN/);
    assert.match(requireSuperAdmin.name, /SUPER_ADMIN/);

    // DEV appears in all three: a higher role must never hold fewer permissions
    // than the one below it.
    for (const guard of [requireStaff, requireAdmin, requireSuperAdmin]) {
      assert.match(guard.name, /DEV/, `${guard.name} should include DEV`);
    }
  });

  it('the named guards keep their names', async () => {
    const { requireAuth, optionalAuth, requireDev } = await import('../src/middleware/auth.js');
    assert.equal(requireAuth.name, 'requireAuth');
    assert.equal(optionalAuth.name, 'optionalAuth');
    assert.equal(requireDev.name, 'requireDev');
  });
});
