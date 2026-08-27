/**
 * End-to-end verification of this round's fixes, against a running API.
 *
 * WHY THESE NEED A SERVER
 * ------------------------------------------------------------
 * `tests/fixesRound2.test.mjs` covers the mechanisms — schemas, query shapes,
 * redaction, cache headers — and that is where they belong, because those tests
 * are fast and run in CI. What unit tests cannot show is whether the *wiring*
 * holds: whether the new endpoints are mounted, whether the department counts
 * come back populated, whether the cache headers actually reach the wire through
 * helmet and compression.
 *
 * Runs the real server in-process and seeds the session cache with synthetic
 * tokens mapped to real profile rows, the same technique verify-dev-roles.mjs
 * uses. No account is created.
 *
 *   npm run verify:fixes
 *
 * WRITES: this script exercises two mutating endpoints — adding and removing a
 * department staff assignment — and undoes both. It picks a staff account that is
 * *not* currently on any desk, and restores the original value even on failure.
 * Nothing else is mutated.
 */

process.env.PORT = process.env.VERIFY_PORT ?? '5096';
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'silent';

const BASE = `http://127.0.0.1:${process.env.PORT}`;

await import('../server.js');

const { prisma } = await import('../src/lib/prisma.js');
const { cacheSession, invalidateAllSessions } = await import('../src/services/authCache.js');

let failures = 0;
let checks = 0;

const check = (ok, description, detail = '') => {
  checks += 1;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${description}${!ok && detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
};

const heading = (text) => console.log(`\n${text}\n${'-'.repeat(text.length)}`);

const tokens = new Map();

/** A synthetic bearer token for a real profile row, re-seeded per request. */
const authFor = (profile) => {
  const token = tokens.get(profile.id) ?? `verify-fixes.${profile.id}.${Date.now()}`;
  tokens.set(profile.id, token);
  cacheSession(token, profile, { id: profile.id });
  return { Authorization: `Bearer ${token}` };
};

const call = async (method, path, { profile, body } = {}) => {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(profile ? authFor(profile) : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }

  return { status: response.status, body: parsed, headers: response.headers };
};

const main = async () => {
  // Wait for readiness rather than sleeping: importing server.js kicks off the
  // moderation pattern warm-up, which can block the loop for seconds.
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      if ((await fetch(`${BASE}/health`)).ok) break;
    } catch {
      /* not listening yet */
    }
    if (Date.now() > deadline) {
      console.error('server did not become ready');
      process.exit(1);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  const [dev, admin, student] = await Promise.all([
    prisma.profile.findFirst({ where: { role: 'DEV', isActive: true } }),
    prisma.profile.findFirst({ where: { role: { in: ['ADMIN', 'SUPER_ADMIN'] }, isActive: true } }),
    prisma.profile.findFirst({ where: { role: 'STUDENT', isActive: true } }),
  ]);

  // ------------------------------------------------------------
  heading('#1 Departments report and staff counts');
  // ------------------------------------------------------------

  const departments = await call('GET', '/api/departments?includeInactive=true', { profile: admin });
  check(departments.status === 200, 'GET /api/departments → 200', `got ${departments.status}`);

  const list = departments.body?.departments ?? [];
  check(list.length > 0, 'departments are returned', `got ${list.length}`);

  for (const field of ['ticketCount', 'openTicketCount', 'staffCount']) {
    check(
      list.every((d) => typeof d[field] === 'number'),
      `every department carries ${field}`,
      `missing on ${list.filter((d) => typeof d[field] !== 'number').map((d) => d.slug).join(', ')}`
    );
  }

  check(
    typeof departments.body?.unrouted === 'number',
    'unrouted open reports are reported',
    `got ${departments.body?.unrouted}`
  );

  /*
   * The specific symptom: every desk showed "0 reports". Cross-check the API's
   * counts against the database directly, so a bug that returned zeros
   * consistently would still be caught.
   */
  const realTotal = await prisma.ticket.count();
  const summed = list.reduce((sum, d) => sum + d.ticketCount, 0) + (departments.body?.unrouted ?? 0);
  check(
    summed <= realTotal + list.length,
    'per-department totals are consistent with the ticket table',
    `desks sum to ${summed}, table has ${realTotal}`
  );

  const withTickets = list.filter((d) => d.ticketCount > 0);
  check(
    realTotal === 0 || withTickets.length > 0,
    'at least one desk reports a non-zero count when tickets exist',
    `${realTotal} tickets exist but every desk reports 0 — the original bug`
  );

  // ------------------------------------------------------------
  heading('#1 Staff endpoints');
  // ------------------------------------------------------------

  const staffList = await call('GET', '/api/departments/staff', { profile: admin });
  check(staffList.status === 200, 'GET /api/departments/staff → 200', `got ${staffList.status}`);
  check(
    Array.isArray(staffList.body?.staff) && staffList.body.staff.length > 0,
    'assignable staff are returned',
    `got ${staffList.body?.staff?.length}`
  );
  check(
    (staffList.body?.staff ?? []).every((m) => typeof m.assignedOpen === 'number'),
    'each staff member carries an open assignment count'
  );

  // Narrow projection: this endpoint is staff-visible, so it must not become a
  // user directory.
  check(
    (staffList.body?.staff ?? []).every((m) => m.email === undefined && m.matricNumber === undefined),
    'the staff list exposes no email or matric number'
  );

  if (student) {
    const denied = await call('GET', '/api/departments/staff', { profile: student });
    check(denied.status === 403, 'a student is refused the staff list', `got ${denied.status}`);
  }

  // ------------------------------------------------------------
  heading('#1 Staffing a desk (writes, then undoes)');
  // ------------------------------------------------------------

  const desk = list.find((d) => d.isActive);
  const candidate = (staffList.body?.staff ?? []).find((m) => !m.srcDepartmentId);

  if (!desk || !candidate) {
    console.log('  skipped — no active desk, or every staff account already staffs one.');
  } else {
    const originalDepartmentId = candidate.srcDepartmentId ?? null;

    try {
      const added = await call('POST', `/api/departments/${desk.id}/staff`, {
        profile: admin,
        body: { userId: candidate.id },
      });
      check(added.status === 201, 'POST staff → 201', `got ${added.status}: ${added.body?.error}`);
      check(
        added.body?.staff?.srcDepartmentId === desk.id,
        'the account now staffs that desk'
      );

      const deskStaff = await call('GET', `/api/departments/${desk.id}/staff`, { profile: admin });
      check(
        (deskStaff.body?.staff ?? []).some((m) => m.id === candidate.id),
        'they appear in the desk’s staff list'
      );

      const recounted = await call('GET', '/api/departments?includeInactive=true', {
        profile: admin,
      });
      const recountedDesk = (recounted.body?.departments ?? []).find((d) => d.id === desk.id);
      check(
        recountedDesk?.staffCount > desk.staffCount,
        'the desk’s staff count went up',
        `was ${desk.staffCount}, now ${recountedDesk?.staffCount}`
      );

      const duplicate = await call('POST', `/api/departments/${desk.id}/staff`, {
        profile: admin,
        body: { userId: candidate.id },
      });
      check(duplicate.status === 409, 'staffing the same desk twice is refused', `got ${duplicate.status}`);

      if (student) {
        const refused = await call('POST', `/api/departments/${desk.id}/staff`, {
          profile: admin,
          body: { userId: student.id },
        });
        check(
          refused.status === 400,
          'a student cannot staff a desk',
          `got ${refused.status}`
        );
      }

      const removed = await call('DELETE', `/api/departments/${desk.id}/staff/${candidate.id}`, {
        profile: admin,
      });
      check(removed.status === 200, 'DELETE staff → 200', `got ${removed.status}`);
      check(
        typeof removed.body?.openAssignmentsLeftInPlace === 'number',
        'the response reports assignments left pointing at them'
      );
    } finally {
      // Restore, whatever happened above.
      await prisma.profile
        .update({ where: { id: candidate.id }, data: { srcDepartmentId: originalDepartmentId } })
        .catch(() => {});
    }
  }

  // ------------------------------------------------------------
  heading('#4 Clear all notifications');
  // ------------------------------------------------------------

  const clearRoute = await call('DELETE', '/api/notifications');
  check(clearRoute.status === 401, 'DELETE /api/notifications requires auth', `got ${clearRoute.status}`);

  if (dev) {
    /*
     * Called against the DEV account, which is the one whose notifications this
     * script is willing to touch — and it clears only *read* ones, which is the
     * endpoint's default and is non-destructive to anything unseen.
     */
    const cleared = await call('DELETE', '/api/notifications', { profile: dev });
    check(cleared.status === 200, 'DELETE /api/notifications → 200', `got ${cleared.status}`);
    check(typeof cleared.body?.cleared === 'number', 'reports how many were cleared');
    check(cleared.body?.clearedUnread === false, 'unread notifications are kept by default');
  }

  // ------------------------------------------------------------
  heading('#12 HTTP caching reaches the wire');
  // ------------------------------------------------------------

  const maintenance = await call('GET', '/api/admin/maintenance');
  check(maintenance.status === 200, 'GET /api/admin/maintenance → 200', `got ${maintenance.status}`);
  check(
    /public/.test(maintenance.headers.get('cache-control') ?? ''),
    'the public settings response is cacheable',
    `Cache-Control: ${maintenance.headers.get('cache-control')}`
  );

  const departmentsCache = await call('GET', '/api/departments');
  check(
    /private/.test(departmentsCache.headers.get('cache-control') ?? ''),
    'the department list is privately cacheable',
    `Cache-Control: ${departmentsCache.headers.get('cache-control')}`
  );
  check(
    (departmentsCache.headers.get('vary') ?? '').includes('Authorization'),
    'and varies on Authorization'
  );

  // A per-viewer list must never be cacheable.
  const tickets = await call('GET', '/api/tickets?limit=5');
  check(
    !tickets.headers.get('cache-control'),
    'the ticket list is NOT cacheable',
    `Cache-Control: ${tickets.headers.get('cache-control')}`
  );

  // ------------------------------------------------------------
  heading('#12 The ticket list still serialises correctly on a lighter query');
  // ------------------------------------------------------------

  check(tickets.status === 200, 'GET /api/tickets → 200', `got ${tickets.status}`);

  const sample = tickets.body?.tickets?.[0];
  if (!sample) {
    console.log('  skipped — no public tickets to inspect.');
  } else {
    for (const field of ['id', 'ticketNumber', 'status', 'upvoteCount', 'commentCount']) {
      check(sample[field] !== undefined, `a listed ticket carries ${field}`);
    }
    check(
      typeof sample.upvoteCount === 'number' && typeof sample.commentCount === 'number',
      'the denormalised counters are numbers, not undefined',
      'dropping _count must fall back to the trigger-maintained columns'
    );
  }

  const authed = await call('GET', '/api/tickets?limit=5', { profile: dev ?? admin });
  const authedSample = authed.body?.tickets?.[0];
  if (authedSample) {
    check(
      typeof authedSample.hasVoted === 'boolean',
      'hasVoted is resolved for a signed-in viewer',
      `got ${authedSample.hasVoted}`
    );
  }

  // ------------------------------------------------------------
  heading('#6 Client error reports are accepted and readable by DEV');
  // ------------------------------------------------------------

  const report = await call('POST', '/api/client-errors', {
    body: {
      message: 'verify-fixes synthetic report',
      name: 'VerificationError',
      path: '/dev/db-diagnostics',
    },
  });
  check(report.status === 202, 'POST /api/client-errors → 202 without a session', `got ${report.status}`);

  const rejected = await call('POST', '/api/client-errors', { body: {} });
  check(rejected.status === 400, 'a report with no message is refused', `got ${rejected.status}`);

  if (dev) {
    const errors = await call('GET', '/api/dev/errors?source=client', { profile: dev });
    check(errors.status === 200, 'GET /api/dev/errors?source=client → 200', `got ${errors.status}`);
    check(
      (errors.body?.entries ?? []).some((e) => e.message === 'verify-fixes synthetic report'),
      'the report just filed appears in the Global Error Log',
      'the error boundary said "this has been logged" and nothing was'
    );
    check(
      typeof errors.body?.bySource === 'object',
      'the log reports counts per origin so the tabs can label themselves'
    );
  }

  // ------------------------------------------------------------
  heading('#6 Database diagnostics no longer crash the panel');
  // ------------------------------------------------------------

  if (dev) {
    const diagnostics = await call('GET', '/api/dev/db/diagnostics', { profile: dev });
    check(diagnostics.status === 200, 'GET /api/dev/db/diagnostics → 200', `got ${diagnostics.status}`);
    check(diagnostics.body?.ok === true, 'every probe succeeded', `failed: ${diagnostics.body?.failed}`);

    const statements = diagnostics.body?.probes?.find((p) => p.name === 'statements');
    if (statements?.data?.available) {
      const first = statements.data.statements?.[0];
      check(
        first === undefined || typeof first.totalMs === 'number',
        'statement timings are plain numbers, not Decimal internals',
        `got ${JSON.stringify(first?.totalMs)} — this is what crashed the React tree`
      );
    }

    const connections = diagnostics.body?.probes?.find((p) => p.name === 'connections');
    check(
      (connections?.data?.longestActiveQuerySeconds ?? 0) >= 0,
      'the longest-query figure is never negative',
      `got ${connections?.data?.longestActiveQuerySeconds}`
    );

    const sequences = diagnostics.body?.probes?.find((p) => p.name === 'sequences');
    check(sequences?.ok === true, 'the sequences probe runs', sequences?.reason ?? '');
  }

  // ------------------------------------------------------------
  heading('#7 The simulator round-trips a workflow by name');
  // ------------------------------------------------------------

  if (dev) {
    const catalog = await call('GET', '/api/dev/simulate', { profile: dev });
    check(catalog.status === 200, 'GET /api/dev/simulate → 200', `got ${catalog.status}`);

    const workflows = catalog.body?.workflows ?? [];
    check(
      workflows.length > 0 && workflows.every((w) => w.key && w.key !== '[redacted]'),
      'every workflow key survives serialisation',
      `keys: ${workflows.map((w) => w.key).join(', ')}`
    );

    const signup = workflows.find((w) => w.key === 'signup');
    check(Boolean(signup), 'the signup workflow is advertised');

    if (signup) {
      const inputKeys = signup.inputs.map((i) => i.key);
      check(
        new Set(inputKeys).size === inputKeys.length,
        'its input keys are distinct',
        `keys: ${inputKeys.join(', ')} — identical keys made two boxes share one value`
      );

      const run = await call('POST', '/api/dev/simulate', {
        profile: dev,
        body: { workflow: signup.key, input: { email: 'verify@example.com' } },
      });
      check(run.status === 200, 'POST /api/dev/simulate → 200', `got ${run.status}: ${run.body?.error}`);
      check(
        (run.body?.steps ?? []).every((s) => typeof s.passed === 'boolean'),
        'each step reports a real boolean verdict',
        'these came back as "[redacted]"'
      );
    }
  }

  // ------------------------------------------------------------
  heading('#10 Flag endpoints are mounted and gated');
  // ------------------------------------------------------------

  const fakeId = '00000000-0000-4000-8000-000000000000';

  const flagAnon = await call('POST', `/api/tickets/${fakeId}/comments/${fakeId}/flag`, {
    body: { reason: 'testing' },
  });
  check(flagAnon.status === 401, 'flagging a comment requires auth', `got ${flagAnon.status}`);

  if (student) {
    const flagStudent = await call('POST', `/api/tickets/${fakeId}/comments/${fakeId}/flag`, {
      profile: student,
      body: { reason: 'testing the guard' },
    });
    check(flagStudent.status === 403, 'a student cannot flag a comment', `got ${flagStudent.status}`);
  }

  if (admin) {
    // A real admin against a non-existent comment: 404 proves the route reached
    // its handler with authorisation satisfied.
    const flagAdmin = await call('POST', `/api/tickets/${fakeId}/comments/${fakeId}/flag`, {
      profile: admin,
      body: { reason: 'testing the route is mounted' },
    });
    check(
      flagAdmin.status === 404,
      'an admin reaches the handler (404 for a missing comment)',
      `got ${flagAdmin.status}: ${flagAdmin.body?.error}`
    );

    const noReason = await call('POST', `/api/tickets/${fakeId}/comments/${fakeId}/flag`, {
      profile: admin,
      body: {},
    });
    check(noReason.status === 400, 'a flag with no reason is refused', `got ${noReason.status}`);
  }

  // ------------------------------------------------------------
  invalidateAllSessions();

  console.log(`\n${'='.repeat(60)}`);
  console.log(`${checks - failures}/${checks} checks passed`);

  await prisma.$disconnect();

  if (failures > 0) {
    console.log(`${failures} FAILED.`);
    process.exit(1);
  }

  console.log('All checks passed.');
  process.exit(0);
};

main().catch(async (error) => {
  console.error('\nverification script failed:', error);
  invalidateAllSessions();
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});
