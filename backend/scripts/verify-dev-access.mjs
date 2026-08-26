/**
 * Verifies the DEV Command Center's authorisation boundary over real HTTP.
 *
 * WHY THIS EXISTS ALONGSIDE tests/devTools.test.mjs
 * ------------------------------------------------------------
 * The unit tests prove two things by inspection: that `requireDev` refuses every
 * role except DEV, and that it is mounted on the router ahead of every handler.
 * Those are the right assertions for CI, and they are structural rather than
 * per-endpoint on purpose.
 *
 * What they cannot prove is that the *deployed* application wires it up the same
 * way. Express is a stack of middleware assembled at boot; a mistake in
 * server.js — mounting the dev router before `requireAuth` was available, or
 * under a prefix that some earlier `app.use` already handled — would leave the
 * unit tests green and the endpoints open. So this script talks to a running
 * server the way an attacker would: by constructing the requests by hand.
 *
 * WHAT IT CHECKS WITHOUT ANY CREDENTIALS
 * ------------------------------------------------------------
 *   1. Every GET endpoint the registry declares refuses an unauthenticated
 *      request with 401. Enumerated from the registry rather than typed out, so
 *      a tool added later is covered automatically — which is the whole point.
 *   2. A malformed and an expired-looking bearer token are also refused.
 *   3. A genuinely public endpoint still answers, so a wall of 401s cannot be
 *      mistaken for "the server is down".
 *   4. Non-GET dev endpoints refuse an unauthenticated request too, and refuse
 *      it *before* validating the body — otherwise an unauthenticated caller
 *      could learn the schema from the validation errors.
 *
 * WHAT IT NEEDS CREDENTIALS FOR
 * ------------------------------------------------------------
 * Proving that a *signed-in non-DEV* account gets 403 needs a real session
 * token, and this script will not create accounts to obtain one — minting a
 * super admin on a live database to test a guard is a worse risk than the one
 * being tested. Instead it accepts tokens from the environment:
 *
 *   VERIFY_DEV_TOKEN      an access token for a DEV account
 *   VERIFY_NONDEV_TOKEN   an access token for any non-DEV account
 *
 * Get one from a browser signed in as that account:
 *   JSON.parse(localStorage.getItem(
 *     Object.keys(localStorage).find(k => k.endsWith('-auth-token'))
 *   )).access_token
 *
 * With both set, the script asserts the full matrix: DEV reads succeed, non-DEV
 * reads are refused with 403, and the refusal body does not disclose that a
 * developer surface exists.
 *
 * USAGE
 *   node scripts/verify-dev-access.mjs                  # against localhost
 *   VERIFY_BASE_URL=https://api.example.com node scripts/verify-dev-access.mjs
 *
 * Exits non-zero if any check fails, so it can gate a deploy.
 */

import { DEV_TOOLS } from '../src/config/devTools.js';

const BASE_URL = (process.env.VERIFY_BASE_URL ?? 'http://127.0.0.1:5000').replace(/\/$/, '');
const DEV_TOKEN = process.env.VERIFY_DEV_TOKEN ?? null;
const NONDEV_TOKEN = process.env.VERIFY_NONDEV_TOKEN ?? null;

let failures = 0;
let checks = 0;

const check = (ok, description, detail = '') => {
  checks += 1;
  if (ok) {
    console.log(`  ok    ${description}`);
  } else {
    failures += 1;
    console.log(`  FAIL  ${description}${detail ? ` — ${detail}` : ''}`);
  }
};

const heading = (text) => console.log(`\n${text}\n${'-'.repeat(text.length)}`);

/**
 * One request, with the timeout that matters.
 *
 * A hanging request would make the script appear to pass by never asserting, so
 * every call is bounded and a timeout is reported as a failure rather than
 * swallowed.
 */
const request = async (method, path, { token, body } = {}) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);

  try {
    const response = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });

    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }

    return { status: response.status, body: parsed, raw: text };
  } catch (error) {
    return { status: 0, body: null, raw: String(error?.message ?? error) };
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Concrete GET paths for every server-backed tool.
 *
 * Path parameters are filled with a syntactically valid but non-existent value.
 * That is deliberate: the assertion is that authorisation is refused *before*
 * the handler looks anything up, so a 404 would be a failure — it would mean the
 * request reached the database.
 */
const devGetPaths = () => {
  const paths = new Set(['/api/dev/whoami']);

  for (const tool of DEV_TOOLS) {
    for (const endpoint of tool.endpoints) {
      const [method, rawPath] = endpoint.split(' ');
      if (method !== 'GET') continue;

      paths.add(
        rawPath
          .replace(':requestId', '00000000-0000-4000-8000-000000000000')
          .replace(':id', '00000000-0000-4000-8000-000000000000')
          .replace(':key', 'verification.probe')
      );
    }
  }

  return [...paths].sort();
};

/** Mutating dev endpoints, with bodies that would be valid if authorised. */
const DEV_WRITE_PROBES = [
  { method: 'POST', path: '/api/dev/errors/clear', body: { target: 'errors', confirm: 'CLEAR' } },
  {
    method: 'POST',
    path: '/api/dev/emergency/maintenance',
    body: { enabled: true, confirm: 'ENABLE MAINTENANCE' },
  },
  {
    method: 'POST',
    path: '/api/dev/emergency/revoke-sessions',
    body: { confirm: 'REVOKE ALL SESSIONS' },
  },
  { method: 'POST', path: '/api/dev/cache/clear', body: { target: 'settings' } },
  {
    method: 'POST',
    path: '/api/dev/cleanup/execute',
    body: { categories: ['testData'], confirm: 'DELETE 0' },
  },
  { method: 'POST', path: '/api/dev/test-data', body: { kind: 'tickets', count: 1 } },
  { method: 'POST', path: '/api/dev/reconcile/apply', body: { confirm: 'RECONCILE' } },
  {
    method: 'POST',
    path: '/api/dev/flags',
    body: { key: 'verification.probe', isEnabled: true, rolloutPercentage: 100 },
  },
];

const main = async () => {
  console.log(`DEV access verification against ${BASE_URL}`);

  // ------------------------------------------------------------
  heading('0. The server is reachable, and public routes still work');
  // ------------------------------------------------------------

  const health = await request('GET', '/health');
  check(
    health.status === 200,
    'GET /health answers 200',
    health.status === 0 ? `unreachable: ${health.raw}` : `got ${health.status}`
  );

  if (health.status === 0) {
    console.log(
      '\nThe server is not answering, so nothing below would mean anything.\n' +
        'Start it with `npm run dev` (or set VERIFY_BASE_URL) and run this again.'
    );
    process.exit(1);
  }

  const publicSettings = await request('GET', '/api/admin/maintenance');
  check(
    publicSettings.status === 200,
    'GET /api/admin/maintenance is still public',
    `got ${publicSettings.status}`
  );

  // ------------------------------------------------------------
  heading('1. Every DEV read endpoint refuses an anonymous request');
  // ------------------------------------------------------------

  const paths = devGetPaths();
  console.log(`  (${paths.length} endpoints, enumerated from the tool registry)\n`);

  for (const path of paths) {
    const response = await request('GET', path);

    check(
      response.status === 401,
      `GET ${path} → 401`,
      response.status === 200
        ? 'RETURNED DATA WITHOUT A TOKEN'
        : `got ${response.status}`
    );

    // A 404 would mean the request reached a handler, which means the guard ran
    // too late. A 500 would mean it reached the database.
    if (response.status === 404 || response.status >= 500) {
      check(false, `GET ${path} was refused before reaching a handler`, `got ${response.status}`);
    }
  }

  // ------------------------------------------------------------
  heading('2. Malformed and forged tokens are refused');
  // ------------------------------------------------------------

  for (const [label, token] of [
    ['a garbage string', 'not-a-token'],
    ['an empty bearer', ''],
    // Structurally a JWT, signed with nothing. Supabase must reject it.
    [
      'an unsigned JWT',
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIwMDAwMDAwMC0wMDAwLTQwMDAtODAwMC0wMDAwMDAwMDAwMDAiLCJyb2xlIjoiREVWIn0.',
    ],
  ]) {
    const response = await request('GET', '/api/dev/overview', { token });
    check(response.status === 401, `${label} → 401`, `got ${response.status}`);
  }

  // ------------------------------------------------------------
  heading('3. Mutating DEV endpoints refuse before validating the body');
  // ------------------------------------------------------------

  for (const probe of DEV_WRITE_PROBES) {
    const response = await request(probe.method, probe.path, { body: probe.body });

    check(
      response.status === 401,
      `${probe.method} ${probe.path} → 401`,
      response.status === 400
        ? 'validated the body before authorising — the schema is disclosed to anonymous callers'
        : `got ${response.status}`
    );
  }

  // ------------------------------------------------------------
  heading('4. A signed-in non-DEV account is refused with 403');
  // ------------------------------------------------------------

  if (!NONDEV_TOKEN) {
    console.log(
      '  skipped — set VERIFY_NONDEV_TOKEN to an access token for any non-DEV\n' +
        '  account (a super admin is the interesting case) to run this section.\n' +
        '  tests/devTools.test.mjs asserts the same rule against requireDev directly.'
    );
  } else {
    const whoami = await request('GET', '/api/dev/whoami', { token: NONDEV_TOKEN });
    check(
      whoami.status === 403,
      'GET /api/dev/whoami → 403 for a non-DEV account',
      whoami.status === 200
        ? `ADMITTED role ${whoami.body?.role}`
        : `got ${whoami.status}`
    );

    check(
      !/dev|developer/i.test(whoami.body?.error ?? ''),
      'the refusal does not disclose that a developer surface exists',
      `message: ${whoami.body?.error}`
    );

    // A sample across categories rather than all sixty: the guard is one
    // middleware, so if it holds here it holds everywhere, and the anonymous
    // sweep above already covered every path.
    for (const path of [
      '/api/dev/overview',
      '/api/dev/environment',
      '/api/dev/db/records?model=profiles',
      '/api/dev/emergency',
      '/api/dev/audit',
    ]) {
      const response = await request('GET', path, { token: NONDEV_TOKEN });
      check(response.status === 403, `GET ${path} → 403`, `got ${response.status}`);
    }

    const write = await request('POST', '/api/dev/emergency/revoke-sessions', {
      token: NONDEV_TOKEN,
      body: { confirm: 'REVOKE ALL SESSIONS' },
    });
    check(
      write.status === 403,
      'POST /api/dev/emergency/revoke-sessions → 403',
      `got ${write.status}`
    );

    // The account must still be able to use the portal — a guard that broke
    // ordinary access would be a regression, not a fix.
    const ownProfile = await request('GET', '/api/auth/me', { token: NONDEV_TOKEN });
    check(
      ownProfile.status === 200,
      'the same token still reads its own profile (no collateral damage)',
      `got ${ownProfile.status}`
    );
  }

  // ------------------------------------------------------------
  heading('5. A DEV account is admitted');
  // ------------------------------------------------------------

  if (!DEV_TOKEN) {
    console.log(
      '  skipped — set VERIFY_DEV_TOKEN to an access token for a DEV account to\n' +
        '  confirm the positive path. Without it this script proves only that the\n' +
        '  surface is closed, not that it is usable.'
    );
  } else {
    const whoami = await request('GET', '/api/dev/whoami', { token: DEV_TOKEN });
    check(whoami.status === 200, 'GET /api/dev/whoami → 200 for DEV', `got ${whoami.status}`);
    check(whoami.body?.role === 'DEV', 'the server reports the caller as DEV', `got ${whoami.body?.role}`);

    // Read-only endpoints only. This script must never call a mutating one.
    for (const path of [
      '/api/dev/overview',
      '/api/dev/registry',
      '/api/dev/health',
      '/api/dev/metrics',
      '/api/dev/environment',
      '/api/dev/deployment',
      '/api/dev/permissions',
      '/api/dev/system-config',
      '/api/dev/db/models',
      '/api/dev/errors',
      '/api/dev/requests',
      '/api/dev/simulate',
      '/api/dev/emergency',
    ]) {
      const response = await request('GET', path, { token: DEV_TOKEN });
      check(response.status === 200, `GET ${path} → 200`, `got ${response.status}`);
    }

    const registry = await request('GET', '/api/dev/registry', { token: DEV_TOKEN });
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

    const environment = await request('GET', '/api/dev/environment', { token: DEV_TOKEN });
    const serialised = JSON.stringify(environment.body ?? {});
    const secret = process.env.SUPABASE_SERVICE_ROLE_KEY;
    check(
      !secret || !serialised.includes(secret),
      'the environment inspector does not return the service-role key',
      'THE SERVICE ROLE KEY WAS RETURNED OVER HTTP'
    );
  }

  // ------------------------------------------------------------
  console.log(`\n${'='.repeat(60)}`);
  console.log(`${checks - failures}/${checks} checks passed`);

  if (failures > 0) {
    console.log(`${failures} FAILED — the developer surface is not correctly protected.`);
    process.exit(1);
  }

  if (!DEV_TOKEN || !NONDEV_TOKEN) {
    console.log(
      'All checks passed. Sections 4 and 5 were skipped for want of tokens;\n' +
        'set VERIFY_DEV_TOKEN and VERIFY_NONDEV_TOKEN for the complete matrix.'
    );
  } else {
    console.log('All checks passed.');
  }
};

main().catch((error) => {
  console.error('\nThe verification script itself failed:', error);
  process.exit(1);
});
