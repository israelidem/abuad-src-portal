/**
 * Developer Tools — authorisation boundary, registry integrity, and the
 * disclosure rules.
 *
 * WHAT THESE TESTS ARE FOR, AND WHY THEY TEST WHAT THEY DO
 * ------------------------------------------------------------
 * The DEV Command Center is around sixty endpoints across nine route files. The
 * claim being made about it — "no non-DEV account can reach any of this, even by
 * constructing the request by hand" — is exactly the kind of claim that is true
 * on the day it is written and quietly false three commits later, when somebody
 * adds an endpoint and forgets a middleware.
 *
 * So the tests here are deliberately *structural* rather than per-endpoint. In
 * the same spirit as devRole.test.mjs, which tests the role hierarchy rather
 * than each admin route because "a rule enforced in one endpoint is not enforced
 * at all":
 *
 *   1. The guard is asserted to be mounted on the router itself, ahead of every
 *      sub-router, by walking the mounted middleware stack. That makes "every
 *      DEV endpoint is protected" a property of the router rather than a promise
 *      to grep carefully.
 *
 *   2. `requireDev` is asserted to refuse a SUPER_ADMIN. This is the one place
 *      in the portal where rank does not inherit, so it is the assertion most
 *      likely to be broken by someone "fixing" an apparent inconsistency.
 *
 *   3. The registry is asserted to be internally consistent — every mutating
 *      tool audited and confirmed — because the UI renders a read-only badge
 *      from that field, and a wrong badge is a false safety claim.
 *
 *   4. The environment inspector is asserted never to return a secret value.
 *      That is checked against the real process environment rather than a
 *      fixture, because the failure mode is a new variable being added without
 *      being classified.
 *
 * Nothing here needs a database. The two modules that touch Prisma are imported
 * for their pure functions only, and no query is issued.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  ROLES,
  ROLE_RANK,
  STAFF_ROLES,
  ADMIN_ROLES,
  SUPER_ADMIN_ROLES,
  DEV_ROLES,
  hasDevAccess,
  isDevRole,
} from '../src/config/roles.js';

import { requireDev } from '../src/middleware/auth.js';
import devRouter from '../src/routes/dev/index.js';

import {
  DEV_TOOLS,
  DEV_TOOL_IDS,
  CATEGORIES,
  TOOL_KINDS,
  CONFIRM_LEVELS,
  validateRegistry,
  devToolManifest,
  getTool,
} from '../src/config/devTools.js';

import {
  assertTypedConfirmation,
  assertEnvironmentAcknowledged,
  safeJson,
  paginate,
  pagination,
  isMissingRelation,
  REDACTED,
} from '../src/services/devGuards.js';

import {
  recordRequest,
  recordError,
  listRequests,
  listErrors,
  routeKey,
  routePerformance,
  trafficSummary,
  clearTelemetry,
  eventLoopLag,
  __testing as telemetryTesting,
} from '../src/services/devTelemetry.js';

import { auditChanges, AUDIT_REQUEST_ID_KEY } from '../src/services/auditService.js';
import { bucketOf, assertValidKey } from '../src/services/featureFlagService.js';
import { READABLE_MODELS, listModels, permissionMatrix } from '../src/services/devInspect.js';
import { environmentReport } from '../src/services/devEnvironment.js';

const user = (role, id = `${role.toLowerCase()}-1`) => ({ id, role });

// ------------------------------------------------------------
// 1. The authorisation boundary
// ------------------------------------------------------------

describe('DEV_ROLES is the one list that does not inherit downward', () => {
  test('DEV holds developer access', () => {
    assert.equal(hasDevAccess(user('DEV')), true);
    assert.equal(DEV_ROLES.includes('DEV'), true);
  });

  /*
   * The assertion this whole feature turns on.
   *
   * Every other list in config/roles.js follows "a higher rank holds everything
   * a lower one does", and DEV_ROLES deliberately does not. Anyone reading the
   * file and seeing SUPER_ADMIN absent will be tempted to add it as a
   * consistency fix, which would hand the environment manifest, the record
   * viewer and the emergency controls to every council admin.
   */
  test('SUPER_ADMIN does NOT hold developer access', () => {
    assert.equal(hasDevAccess(user('SUPER_ADMIN')), false);
    assert.equal(DEV_ROLES.includes('SUPER_ADMIN'), false);
  });

  test('no role below DEV holds developer access', () => {
    for (const role of ROLES) {
      if (role === 'DEV') continue;
      assert.equal(
        hasDevAccess(user(role)),
        false,
        `${role} must not hold developer access`
      );
    }
  });

  test('DEV still inherits every other permission set', () => {
    // The inverse of the rule above, and the reason DEV_ROLES is expressed as a
    // rank cut rather than a literal: DEV must be *more* privileged everywhere
    // else, or it stops being a recovery account.
    for (const [name, list] of Object.entries({ STAFF_ROLES, ADMIN_ROLES, SUPER_ADMIN_ROLES })) {
      assert.equal(list.includes('DEV'), true, `${name} must include DEV`);
    }
  });

  test('DEV_ROLES is derived from the rank table, not hard-coded', () => {
    // If a role is ever added above DEV it must inherit the console rather than
    // silently ending up with fewer permissions than the role beneath it — the
    // mistake migration 04 made with SUPER_ADMIN.
    const aboveOrEqualDev = ROLES.filter((role) => ROLE_RANK[role] >= ROLE_RANK.DEV);
    assert.deepEqual([...DEV_ROLES].sort(), aboveOrEqualDev.sort());
  });

  test('isDevRole and hasDevAccess answer different questions', () => {
    // Both are true for DEV today. They are kept separate because isDevRole is
    // used by the account-protection rules ("what may be done *to* this
    // account") and hasDevAccess by authorisation ("what may this account do").
    assert.equal(isDevRole(user('DEV')), true);
    assert.equal(hasDevAccess(user('DEV')), true);
    assert.equal(isDevRole(user('SUPER_ADMIN')), false);
  });
});

describe('requireDev', () => {
  /** Runs the middleware and returns whatever it passed to next(). */
  const run = (reqUser) => {
    let passed;
    const req = { user: reqUser, method: 'GET', originalUrl: '/api/dev/overview', id: 'req-1' };
    requireDev(req, {}, (error) => {
      passed = error;
    });
    return passed;
  };

  test('rejects an unauthenticated request with 401', () => {
    const error = run(undefined);
    assert.equal(error?.statusCode, 401);
  });

  test('rejects every non-DEV role with 403', () => {
    for (const role of ROLES.filter((r) => r !== 'DEV')) {
      const error = run(user(role));
      assert.equal(error?.statusCode, 403, `${role} must be refused`);
    }
  });

  test('admits DEV', () => {
    assert.equal(run(user('DEV')), undefined);
  });

  test('the refusal does not reveal that a developer surface exists', () => {
    /*
     * A distinct message ("developer only", "DEV role required") would confirm
     * to a probing admin both that the endpoint exists and what it is. The
     * wording matches every other role guard in the codebase.
     */
    const error = run(user('SUPER_ADMIN'));
    assert.equal(error.message, 'You do not have permission to perform this action.');
    assert.doesNotMatch(error.message, /dev|developer/i);
  });
});

describe('the guard is mounted on the router, not on each handler', () => {
  /*
   * This is the structural assertion. Walking the mounted stack proves the two
   * middlewares run before anything else under /api/dev, so an endpoint added
   * later inherits the boundary without anyone remembering to apply it.
   */
  test('requireAuth then requireDev are the first two layers', () => {
    const [first, second] = devRouter.stack;

    assert.equal(first.handle.name, 'requireAuth');
    assert.equal(second.handle.name, 'requireDev');

    // Neither is attached to a route — they are `router.use` layers, which is
    // what makes them apply to everything below.
    assert.equal(first.route, undefined);
    assert.equal(second.route, undefined);
  });

  test('no route or sub-router is registered before the guard', () => {
    const guardIndex = devRouter.stack.findIndex((layer) => layer.handle.name === 'requireDev');
    assert.ok(guardIndex >= 0, 'requireDev must be mounted');

    for (const layer of devRouter.stack.slice(0, guardIndex)) {
      assert.equal(
        layer.route,
        undefined,
        'a route mounted before requireDev would be reachable without it'
      );
    }
  });

  test('the router mounts every sub-router', () => {
    // Nine sub-routers plus /whoami plus the two guards. Asserted loosely — the
    // point is that mounting is not silently skipped, not the exact count.
    assert.ok(devRouter.stack.length >= 11, `unexpectedly few layers: ${devRouter.stack.length}`);
  });
});

// ------------------------------------------------------------
// 2. Registry integrity
// ------------------------------------------------------------

describe('the tool registry', () => {
  test('describes exactly 35 tools', () => {
    assert.equal(DEV_TOOLS.length, 35);
  });

  test('passes its own self-check', () => {
    const { ok, problems } = validateRegistry();
    assert.equal(ok, true, problems.join('; '));
  });

  test('ids and numbers are unique, and the numbers are 1..35', () => {
    assert.equal(new Set(DEV_TOOL_IDS).size, 35);

    const numbers = DEV_TOOLS.map((tool) => tool.number).sort((a, b) => a - b);
    assert.deepEqual(
      numbers,
      Array.from({ length: 35 }, (_, index) => index + 1)
    );
  });

  /*
   * The security-relevant invariant.
   *
   * The console renders a "read-only" or "changes data" badge from `kind`. A
   * tool that writes while declaring itself read-only is a false safety claim
   * shown to the person deciding whether to click, which is worse than showing
   * no badge at all.
   */
  test('every mutating tool is audited and requires confirmation', () => {
    for (const tool of DEV_TOOLS.filter((t) => t.kind === 'mutate')) {
      assert.equal(tool.audited, true, `${tool.id} must write an audit row`);
      assert.notEqual(tool.confirm, 'none', `${tool.id} must require confirmation`);
      assert.ok(
        CONFIRM_LEVELS.includes(tool.confirm),
        `${tool.id} has an unknown confirm level`
      );
    }
  });

  test('the most destructive tools demand a typed phrase, not just a dialog', () => {
    // Named individually rather than derived, because this is a judgement about
    // which actions are irreversible and it should be reviewed when it changes.
    for (const id of ['cleanup', 'emergency', 'test-data', 'reconcile', 'notification-queue']) {
      assert.equal(getTool(id).confirm, 'typed', `${id} must require a typed confirmation`);
    }
  });

  test('client-side tools declare no server endpoints, and server tools declare some', () => {
    for (const tool of DEV_TOOLS) {
      if (tool.kind === 'client') {
        // A client tool with endpoints contradicts the badge, which is what
        // tells the reader nothing is being called.
        assert.ok(
          tool.endpoints.length === 0 || tool.id === 'api-tester',
          `${tool.id} is a client tool but declares endpoints`
        );
      } else {
        assert.ok(tool.endpoints.length > 0, `${tool.id} declares no endpoints`);
      }
    }
  });

  test('every kind and category is a declared value', () => {
    const categoryIds = new Set(CATEGORIES.map((category) => category.id));
    for (const tool of DEV_TOOLS) {
      assert.ok(TOOL_KINDS.includes(tool.kind), `${tool.id}: bad kind`);
      assert.ok(categoryIds.has(tool.category), `${tool.id}: bad category`);
      assert.ok(tool.purpose?.length > 10, `${tool.id}: needs a real purpose line`);
    }
  });

  test('the manifest exposes every tool exactly once', () => {
    const manifested = devToolManifest().flatMap((category) => category.tools);
    assert.equal(manifested.length, 35);
    assert.equal(new Set(manifested.map((tool) => tool.id)).size, 35);
  });

  test('all eleven categories are populated', () => {
    // An empty category would render as a heading with nothing under it.
    assert.equal(devToolManifest().length, CATEGORIES.length);
  });
});

// ------------------------------------------------------------
// 3. Confirmation
// ------------------------------------------------------------

describe('typed confirmation is enforced server-side', () => {
  test('refuses a missing, wrong or partial phrase', () => {
    for (const supplied of [undefined, null, '', 'clear', 'CLEA', 'CLEARR', 42, {}]) {
      assert.throws(
        () => assertTypedConfirmation(supplied, 'CLEAR', 'clear the buffers'),
        /requires confirmation/
      );
    }
  });

  test('is case-sensitive', () => {
    // The point of the phrase is that it was read. A case-insensitive match
    // would let "delete 4" through for "DELETE 4".
    assert.throws(() => assertTypedConfirmation('clear', 'CLEAR', 'x'), /requires confirmation/);
  });

  test('accepts the exact phrase, tolerating surrounding whitespace', () => {
    assert.doesNotThrow(() => assertTypedConfirmation('CLEAR', 'CLEAR', 'x'));
    // A trailing space from a copy-paste is not a different intention.
    assert.doesNotThrow(() => assertTypedConfirmation('  CLEAR  ', 'CLEAR', 'x'));
  });

  test('the refusal tells the caller the exact phrase required', () => {
    // Otherwise the endpoint is unusable outside the console, and a developer
    // debugging with curl cannot proceed.
    assert.throws(() => assertTypedConfirmation('', 'REVOKE ALL SESSIONS', 'revoke'), {
      message: /"REVOKE ALL SESSIONS"/,
    });
  });

  test('environment acknowledgement is a no-op outside production', () => {
    // NODE_ENV is not production in the test environment, so generating test
    // data must stay frictionless here.
    assert.doesNotThrow(() => assertEnvironmentAcknowledged(undefined, 'generate test data'));
  });
});

// ------------------------------------------------------------
// 4. Redaction and serialisation
// ------------------------------------------------------------

describe('safeJson', () => {
  test('redacts credential-shaped keys at any depth', () => {
    const output = safeJson({
      ok: 'visible',
      password: 'hunter2',
      nested: {
        accessToken: 'abc',
        deeper: { SUPABASE_SERVICE_ROLE_KEY: 'xyz', p256dh: 'k', auth: 'a' },
      },
      list: [{ apiKey: 'k1' }],
    });

    assert.equal(output.ok, 'visible');
    assert.equal(output.password, REDACTED);
    assert.equal(output.nested.accessToken, REDACTED);
    assert.equal(output.nested.deeper.SUPABASE_SERVICE_ROLE_KEY, REDACTED);
    assert.equal(output.nested.deeper.p256dh, REDACTED);
    assert.equal(output.nested.deeper.auth, REDACTED);
    assert.equal(output.list[0].apiKey, REDACTED);
  });

  /*
   * The other half of the rule, and the half that shipped broken.
   *
   * The first version of the redaction pattern was borrowed verbatim from
   * lib/logger.js, whose loose substring matching is right for a log line and
   * wrong for a structured payload. `key`, `passed` and `session` are ordinary
   * field names in this API's own responses, and redacting them turned four
   * working tools into ones that displayed `[redacted]` where data belonged —
   * most visibly the Workflow Simulator, whose dropdown submitted the literal
   * string "[redacted]" as the workflow name and produced "Unknown workflow".
   *
   * A rule that redacts too much is a bug of the same order as one that redacts
   * too little, so both directions are asserted.
   */
  test('does NOT redact ordinary identifier and metric field names', () => {
    const output = safeJson({
      // Feature flags, settings, simulator workflows and cleanup categories all
      // use `key` as their identifier.
      key: 'comments.new-editor',
      // Every pass/fail verdict in the simulator's step list.
      passed: true,
      // Cache sizes reported by the Cache Manager and the health dashboard.
      authSessions: { size: 12 },
      cachedSessions: 12,
      // A push endpoint's comparable fingerprint, which exists precisely so two
      // devices can be told apart without exposing the URL.
      endpointFingerprint: 'a1b2c3d4e5f6',
      // The DEV tool registry's own fields.
      keyboard: 'shortcut',
      bypassed: false,
    });

    assert.equal(output.key, 'comments.new-editor');
    assert.equal(output.passed, true);
    assert.deepEqual(output.authSessions, { size: 12 });
    assert.equal(output.cachedSessions, 12);
    assert.equal(output.endpointFingerprint, 'a1b2c3d4e5f6');
    assert.equal(output.keyboard, 'shortcut');
    assert.equal(output.bypassed, false);
  });

  test('still redacts the Web Push key container and the endpoint itself', () => {
    // `keys` (plural) is the container holding p256dh and auth; `endpoint` is the
    // capability URL. Both are whole-word matches, which is what lets the
    // singular `key` and `endpointFingerprint` through above.
    const output = safeJson({
      keys: { p256dh: 'x', auth: 'y' },
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc123',
    });

    assert.equal(output.keys, REDACTED);
    assert.equal(output.endpoint, REDACTED);
  });

  test('redacts a push subscription endpoint, which is a live capability URL', () => {
    const output = safeJson({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc123' });
    assert.equal(output.endpoint, REDACTED);
  });

  test('converts BigInt from pg_catalog rather than throwing', () => {
    // pg_total_relation_size() returns int8, which JSON.stringify refuses.
    assert.equal(safeJson({ bytes: 1024n }).bytes, 1024);
    // Past 2^53 it becomes a string, so a table size cannot be silently rounded.
    assert.equal(typeof safeJson({ bytes: 2n ** 60n }).bytes, 'string');
  });

  /*
   * The crash that took the whole Database Diagnostics page down.
   *
   * A Postgres `numeric` column arrives through Prisma as a Decimal.js instance
   * whose own enumerable fields are `{ s, e, d }`. Without this branch the walk
   * treated it as a plain object and serialised those internals, so a rounded
   * millisecond figure reached the client as `{"s":1,"e":4,"d":[58461,9000000]}`.
   * React then threw "Objects are not valid as a React child" and the error
   * boundary replaced the page.
   */
  test('converts a Decimal-like value to a number', () => {
    const decimal = { s: 1, e: 4, d: [58461, 9000000], toNumber: () => 58461.894 };
    assert.equal(safeJson({ totalMs: decimal }).totalMs, 58461.894);
  });

  test('a Decimal too large for a double becomes a string, not Infinity', () => {
    const huge = { toNumber: () => Infinity, toString: () => '1e400' };
    assert.equal(safeJson({ value: huge }).value, '1e400');
  });

  test('serialises dates as ISO strings and buffers by length', () => {
    const date = new Date('2026-08-26T12:00:00.000Z');
    assert.equal(safeJson({ at: date }).at, '2026-08-26T12:00:00.000Z');
    assert.match(safeJson({ blob: Buffer.from('abc') }).blob, /buffer 3 bytes/);
  });

  test('is bounded in depth and breadth', () => {
    // A Prisma object with unexpected relations included could otherwise
    // serialise most of the database into one response.
    let deep = { value: 'bottom' };
    for (let i = 0; i < 20; i += 1) deep = { child: deep };
    assert.match(JSON.stringify(safeJson(deep)), /depth limit/);

    const wide = safeJson(Array.from({ length: 600 }, (_, i) => i));
    assert.equal(wide.length, 501);
    assert.match(String(wide.at(-1)), /more/);
  });

  test('survives a circular structure', () => {
    const node = { name: 'a' };
    node.self = node;
    assert.equal(safeJson(node).self, '[circular]');
  });
});

describe('pagination helpers', () => {
  test('clamps the limit so a diagnostic list cannot become a full export', () => {
    assert.equal(paginate({ limit: 100000 }, { maxLimit: 200 }).take, 200);
    assert.equal(paginate({ limit: 0 }).take, 50);
    assert.equal(paginate({ page: -5 }).page, 1);
    assert.equal(paginate({ page: 3, limit: 10 }).skip, 20);
  });

  test('reports at least one page even when empty', () => {
    assert.equal(pagination(1, 25, 0).pages, 1);
    assert.equal(pagination(1, 25, 26).pages, 2);
  });
});

describe('optional-table detection', () => {
  test('recognises a missing relation by code and by message', () => {
    assert.equal(isMissingRelation({ code: '42P01' }), true);
    assert.equal(
      isMissingRelation({ message: 'relation "public.feature_flags" does not exist' }),
      true
    );
  });

  /*
   * The shape that actually fires, and the one missed on the first pass.
   *
   * Prisma does not surface the Postgres SQLSTATE for a query it built itself: a
   * missing table becomes P2021 with wording that matches neither `42P01` nor a
   * regex looking for "relation ... does not exist". The result was that the
   * raw-SQL tools degraded gracefully and the Prisma-model tools returned 500 —
   * caught by scripts/verify-dev-roles.mjs, and pinned here so it cannot return.
   */
  test('recognises Prisma P2021, which is what a missing model table reports', () => {
    assert.equal(
      isMissingRelation({
        code: 'P2021',
        message:
          'The table `public.dev_test_data_marks` does not exist in the current database.',
      }),
      true
    );
  });

  test('recognises a raw-query failure, where the SQLSTATE is nested', () => {
    assert.equal(
      isMissingRelation({
        code: 'P2010',
        meta: { code: '42P01' },
        message: 'Raw query failed. Code: `42P01`.',
      }),
      true
    );
  });

  test('does not mistake other failures for a pending migration', () => {
    // A permission error reported as "apply the migration" would send somebody
    // down completely the wrong path.
    assert.equal(isMissingRelation({ code: '42501', message: 'permission denied' }), false);
    assert.equal(isMissingRelation(new Error('connection refused')), false);
    // A *column* that does not exist is a schema mismatch, not a missing table,
    // and must not be swallowed as "migration pending".
    assert.equal(
      isMissingRelation({ code: 'P2022', message: 'The column `x` does not exist' }),
      false
    );
  });
});

// ------------------------------------------------------------
// 5. Telemetry
// ------------------------------------------------------------

describe('request telemetry', () => {
  test('normalises ids out of the route key', () => {
    assert.equal(
      routeKey('GET', '/api/tickets/6f1c9d2e-1a2b-4c3d-8e9f-0a1b2c3d4e5f/comments'),
      'GET /api/tickets/:id/comments'
    );
    assert.equal(routeKey('GET', '/api/tickets/SRC-000142'), 'GET /api/tickets/:ticketNumber');
    assert.equal(routeKey('GET', '/api/departments/12'), 'GET /api/departments/:n');
    // Anything unrecognised is left alone: over-normalising would merge
    // genuinely different endpoints and make the percentiles meaningless.
    assert.equal(routeKey('GET', '/api/dev/overview'), 'GET /api/dev/overview');
  });

  test('strips query strings, because a search term is private input', () => {
    telemetryTesting.reset();

    recordRequest({
      requestId: 'r1',
      method: 'GET',
      path: '/api/tickets?search=my%20private%20problem',
      status: 200,
      durationMs: 12,
    });

    const [entry] = listRequests().entries;
    assert.equal(entry.path, '/api/tickets');
    assert.doesNotMatch(JSON.stringify(entry), /private/);
  });

  test('records no request body under any key', () => {
    telemetryTesting.reset();

    recordRequest({
      requestId: 'r2',
      method: 'POST',
      path: '/api/tickets',
      status: 201,
      durationMs: 30,
      // Not part of the accepted shape; asserted to be dropped rather than
      // stored under an unexpected name.
      body: { description: 'sensitive report text' },
    });

    const [entry] = listRequests().entries;
    assert.doesNotMatch(JSON.stringify(entry), /sensitive report text/);
    assert.equal(entry.body, undefined);
  });

  test('the ring is bounded and reports what it dropped', () => {
    telemetryTesting.reset();

    const capacity = telemetryTesting.REQUEST_CAPACITY;
    for (let i = 0; i < capacity + 25; i += 1) {
      recordRequest({
        requestId: `r${i}`,
        method: 'GET',
        path: '/api/health',
        status: 200,
        durationMs: 1,
      });
    }

    const result = listRequests({ limit: 500 });
    assert.equal(result.buffered, capacity);
    assert.equal(result.dropped, 25);
  });

  test('filters narrow correctly', () => {
    telemetryTesting.reset();

    recordRequest({ requestId: 'a', method: 'GET', path: '/api/x', status: 200, durationMs: 5 });
    recordRequest({ requestId: 'b', method: 'POST', path: '/api/y', status: 500, durationMs: 900 });

    assert.equal(listRequests({ method: 'POST' }).matched, 1);
    assert.equal(listRequests({ statusClass: '5xx' }).matched, 1);
    assert.equal(listRequests({ minDurationMs: 500 }).matched, 1);
    assert.equal(listRequests({ pathContains: '/api/x' }).matched, 1);
    assert.equal(listRequests({ requestId: 'a' }).matched, 1);
  });

  test('newest first — the order these screens are read in', () => {
    telemetryTesting.reset();
    recordRequest({ requestId: 'old', method: 'GET', path: '/a', status: 200, durationMs: 1 });
    recordRequest({ requestId: 'new', method: 'GET', path: '/b', status: 200, durationMs: 1 });
    assert.equal(listRequests().entries[0].requestId, 'new');
  });

  test('percentiles are computed per normalised route', () => {
    telemetryTesting.reset();

    for (const ms of [10, 20, 30, 40, 1000]) {
      recordRequest({
        requestId: `p${ms}`,
        method: 'GET',
        path: '/api/tickets/6f1c9d2e-1a2b-4c3d-8e9f-0a1b2c3d4e5f',
        status: 200,
        durationMs: ms,
      });
    }

    const [route] = routePerformance();
    assert.equal(route.route, 'GET /api/tickets/:id');
    assert.equal(route.count, 5);
    assert.equal(route.max, 1000);
    assert.ok(route.p95 >= route.p50);
  });

  test('error entries keep the real message and a truncated stack', () => {
    telemetryTesting.reset();

    recordError({
      requestId: 'e1',
      method: 'GET',
      path: '/api/dev/overview',
      status: 500,
      name: 'PrismaClientKnownRequestError',
      message: 'Table does not exist',
      code: 'P2021',
      stack: Array.from({ length: 40 }, (_, i) => `    at frame${i}`).join('\n'),
    });

    const [entry] = listErrors().entries;
    assert.equal(entry.message, 'Table does not exist');
    assert.equal(entry.code, 'P2021');
    // Capped at 12 frames — a full stack is tens of kilobytes and the top
    // frames identify the fault.
    assert.equal(entry.stack.split('\n').length, 12);
  });

  test('clearing reports how many entries went', () => {
    telemetryTesting.reset();
    recordError({ requestId: 'e', status: 500, message: 'boom' });
    assert.equal(clearTelemetry('errors').cleared, 1);
    assert.equal(listErrors().matched, 0);
  });

  test('the traffic summary reports its own buffer state', () => {
    telemetryTesting.reset();
    recordRequest({ requestId: 's', method: 'GET', path: '/a', status: 500, durationMs: 2000 });

    const summary = trafficSummary();
    assert.equal(summary.total, 1);
    assert.equal(summary.byStatusClass['5xx'], 1);
    assert.equal(summary.slowRequests, 1);
    assert.ok(summary.buffers.requests.capacity > 0);
  });

  test('event-loop lag distinguishes "no samples" from "zero lag"', () => {
    // The sampler is not started in tests. A screen showing 0ms for an
    // unsampled loop would report health it has not measured.
    const lag = eventLoopLag();
    assert.equal(lag.sampling, false);
    assert.equal(lag.p95Ms, null);
  });
});

// ------------------------------------------------------------
// 6. Audit correlation
// ------------------------------------------------------------

describe('audit metadata carries the request id without polluting the diff', () => {
  test('auditChanges strips the reserved key', () => {
    const metadata = { [AUDIT_REQUEST_ID_KEY]: 'req-1', maintenanceMode: { from: false, to: true } };
    const changes = auditChanges(metadata);

    assert.equal(changes.requestId, undefined);
    assert.deepEqual(changes.maintenanceMode, { from: false, to: true });
  });

  test('a row with only a request id reports no changes', () => {
    // Otherwise every audited action with no diff would render as though a
    // field called "requestId" had been edited.
    assert.equal(auditChanges({ [AUDIT_REQUEST_ID_KEY]: 'req-1' }), null);
  });

  test('null metadata stays null', () => {
    assert.equal(auditChanges(null), null);
  });
});

// ------------------------------------------------------------
// 7. Feature flags
// ------------------------------------------------------------

describe('feature flag bucketing', () => {
  test('is deterministic for the same flag and subject', () => {
    // A coin flip per request would show a user the new feature on one page load
    // and the old one on the next, making every bug report unreproducible.
    const first = bucketOf('comments.editor', 'user-1');
    const second = bucketOf('comments.editor', 'user-1');
    assert.equal(first, second);
  });

  test('stays inside 0..99', () => {
    for (let i = 0; i < 200; i += 1) {
      const bucket = bucketOf('flag', `user-${i}`);
      assert.ok(bucket >= 0 && bucket < 100, `bucket out of range: ${bucket}`);
    }
  });

  test('two flags at the same percentage do not select the same people', () => {
    /*
     * The flag key is part of the hash for this reason. Hashing the user id
     * alone would make the same small group the test population for every
     * experiment, and their experience of the portal would diverge from
     * everybody else's in a way no percentage suggests.
     */
    const subjects = Array.from({ length: 200 }, (_, i) => `user-${i}`);
    const a = subjects.map((subject) => bucketOf('flag.a', subject));
    const b = subjects.map((subject) => bucketOf('flag.b', subject));

    const identical = a.filter((value, index) => value === b[index]).length;
    // With independent hashes about 1 in 100 will coincide by chance. Anything
    // near 200 means the key is not in the hash.
    assert.ok(identical < 40, `buckets are correlated across flags: ${identical}/200 identical`);
  });

  test('distribution is roughly uniform', () => {
    // A naive character-sum hash clusters badly on sequential UUIDs, which is
    // exactly the shape of the input — a rollout that is 10% by arithmetic and
    // 30% in practice is worse than no rollout control.
    const subjects = Array.from({ length: 2000 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const under10 = subjects.filter((subject) => bucketOf('flag', subject) < 10).length;
    assert.ok(under10 > 130 && under10 < 270, `expected ~200 in the first decile, got ${under10}`);
  });

  test('keys are restricted to what is safe in source and in a URL', () => {
    for (const key of ['comments.new-editor', 'a1', 'x_y-z.1']) {
      assert.doesNotThrow(() => assertValidKey(key), `${key} should be valid`);
    }

    for (const key of ['A', 'has space', '.leading', '', 'x'.repeat(200), 'Ünicode', null]) {
      assert.throws(() => assertValidKey(key), /flag key/, `${key} should be refused`);
    }
  });
});

// ------------------------------------------------------------
// 8. Disclosure rules
// ------------------------------------------------------------

describe('the record viewer allow-list', () => {
  test('never exposes the anonymity link on tickets', () => {
    /*
     * tickets.author_id is what makes an anonymous report anonymous. The portal
     * has exactly one way to break that — the audited reveal endpoint — and a
     * table browser showing the column would be a silent, unaudited alternative.
     */
    assert.equal(READABLE_MODELS.tickets.columns.includes('authorId'), false);
    assert.equal(READABLE_MODELS.tickets.columns.includes('author_id'), false);
  });

  test('never exposes report or comment free text in bulk', () => {
    assert.equal(READABLE_MODELS.tickets.columns.includes('description'), false);
    assert.equal(READABLE_MODELS.ticket_comments.columns.includes('body'), false);
  });

  test('never exposes matric numbers in bulk', () => {
    assert.equal(READABLE_MODELS.profiles.columns.includes('matricNumber'), false);
  });

  test('never exposes push endpoints or encryption keys', () => {
    for (const column of ['endpoint', 'p256dh', 'auth']) {
      assert.equal(
        READABLE_MODELS.push_subscriptions.columns.includes(column),
        false,
        `push_subscriptions must not expose ${column}`
      );
    }
  });

  test('never exposes the signup domain policy', () => {
    // Publishing the allow-list hands out the exact shape of an acceptable
    // account — the same reasoning that keeps it out of GET /api/admin/maintenance.
    for (const column of ['allowedDomains', 'blockedDomains']) {
      assert.equal(READABLE_MODELS.app_settings.columns.includes(column), false);
    }
  });

  test('no allow-listed column looks credential-shaped', () => {
    const suspicious = /pass|token|secret|apikey|api_key|privatekey|p256dh|^auth$|endpoint/i;

    for (const [model, definition] of Object.entries(READABLE_MODELS)) {
      for (const column of definition.columns) {
        assert.doesNotMatch(column, suspicious, `${model}.${column} looks sensitive`);
      }
    }
  });

  test('searchable columns are a subset of the visible columns', () => {
    // Searching a column is a stronger capability than displaying it: it turns
    // the viewer into a lookup tool. It must never reach an undeclared column.
    for (const [model, definition] of Object.entries(READABLE_MODELS)) {
      for (const column of definition.searchable) {
        assert.ok(
          definition.columns.includes(column),
          `${model}.${column} is searchable but not selectable`
        );
      }
    }
  });

  test('the catalog does not leak the Prisma delegate names', () => {
    // Model names are an internal detail; the client works from the table keys.
    for (const entry of listModels()) {
      assert.equal(entry.model, undefined);
    }
  });
});

describe('the environment inspector', () => {
  const report = environmentReport();

  test('never returns the value of a secret', () => {
    /*
     * Checked against the real process environment rather than a fixture,
     * because the failure this guards against is a *new* variable being added
     * without being classified.
     */
    const secretNames = [
      'SUPABASE_SERVICE_ROLE_KEY',
      'SUPABASE_ANON_KEY',
      'DATABASE_URL',
      'DIRECT_URL',
      'VAPID_PRIVATE_KEY',
      'VAPID_PUBLIC_KEY',
      'CLOUDINARY_API_SECRET',
      'CLOUDINARY_API_KEY',
    ];

    const serialised = JSON.stringify(report);

    for (const name of secretNames) {
      const value = process.env[name];
      if (!value) continue;

      assert.equal(
        serialised.includes(value),
        false,
        `${name}'s value appears in the environment report`
      );

      const entry = report.variables.find((variable) => variable.key === name);
      assert.equal(entry.value, null, `${name} must report no value`);
      assert.equal(entry.valueShown, false);
    }
  });

  test('does not fingerprint or truncate a secret either', () => {
    /*
     * A prefix identifies which key is deployed; a truncated hash lets somebody
     * who has guessed a value verify it offline, at no cost, with no rate limit
     * and no log entry. Both are oracles, so neither is offered.
     */
    for (const name of ['SUPABASE_SERVICE_ROLE_KEY', 'DATABASE_URL']) {
      const value = process.env[name];
      if (!value || value.length < 12) continue;

      const serialised = JSON.stringify(report);
      assert.equal(serialised.includes(value.slice(0, 8)), false, `${name} prefix leaked`);
    }

    for (const variable of report.variables) {
      // No length field, no hash field, no fingerprint field — asserted rather
      // than trusted, because adding one would look like a helpful improvement.
      assert.equal(variable.length, undefined);
      assert.equal(variable.hash, undefined);
      assert.equal(variable.fingerprint, undefined);
    }
  });

  test('still reports whether each variable is configured', () => {
    // Presence is the question a maintainer actually has, and withholding
    // values must not cost that answer.
    const entry = report.variables.find((v) => v.key === 'SUPABASE_SERVICE_ROLE_KEY');
    assert.equal(typeof entry.configured, 'boolean');
    assert.equal(entry.required, true);
    assert.ok(entry.feature.length > 10);
  });

  test('shows non-secret values in full', () => {
    const nodeEnv = report.variables.find((v) => v.key === 'NODE_ENV');
    if (process.env.NODE_ENV) {
      assert.equal(nodeEnv.value, process.env.NODE_ENV);
      assert.equal(nodeEnv.valueShown, true);
    }
  });

  test('reports undeclared variables by name only', () => {
    assert.ok(Array.isArray(report.undeclared.names));
    for (const name of report.undeclared.names) {
      assert.equal(typeof name, 'string');
      // The whole point of the allow-list: an undeclared variable's value is
      // never in the payload, whatever it happens to be called.
      const value = process.env[name];
      if (value && value.length > 8) {
        assert.equal(JSON.stringify(report).includes(value), false, `${name}'s value leaked`);
      }
    }
  });

  test('states its own policy, so the omissions read as decisions', () => {
    assert.match(report.policy, /never returned/i);
  });
});

// ------------------------------------------------------------
// 9. Permission matrix
// ------------------------------------------------------------

describe('the permission matrix', () => {
  const matrix = permissionMatrix();

  test('is derived from the live role lists', () => {
    assert.deepEqual(
      matrix.roles.map((entry) => entry.role),
      ROLES
    );
  });

  test('grants the developer console to DEV and to nobody else', () => {
    const capability = matrix.capabilities.find((entry) => entry.id === 'dev.console');
    assert.deepEqual(capability.grantedTo, ['DEV']);
  });

  test('shows no rank inversion', () => {
    /*
     * The invariant config/roles.js exists to protect: a higher-ranked role must
     * never hold fewer permissions than a lower one — except for the DEV-only
     * capabilities, which are the documented exception.
     */
    for (const capability of matrix.capabilities) {
      if (capability.requires === 'DEV') continue;

      const ranks = capability.grantedTo.map((role) => ROLE_RANK[role]);
      const lowest = Math.min(...ranks);

      for (const role of ROLES) {
        if (ROLE_RANK[role] > lowest) {
          assert.ok(
            capability.grantedTo.includes(role),
            `${role} outranks a holder of ${capability.id} but does not hold it`
          );
        }
      }
    }
  });

  test('every capability names the file that enforces it', () => {
    // Same rule as settingsRegistry.js: a claim about a permission that names no
    // enforcing file is unverifiable, and a permission screen that is wrong is
    // worse than none.
    for (const capability of matrix.capabilities) {
      assert.ok(
        capability.enforcedBy?.length > 5,
        `${capability.id} does not say what enforces it`
      );
    }
  });
});
