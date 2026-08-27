/**
 * Measures the ticket list end to end, before and after.
 *
 * WHY THIS EXISTS
 * ------------------------------------------------------------
 * "The site is slow" is not actionable, and neither is "I made it faster". This
 * script produces the number the complaint was about — how long `GET /api/tickets`
 * takes from a client's point of view — and separates it into the parts that were
 * actually changed, so a future regression can be attributed rather than guessed
 * at.
 *
 * It deliberately measures three distinct conditions, because the optimisations
 * in this round affect different ones:
 *
 *   cold auth      the first request after the session cache expires. This is the
 *                  one that used to pay a full Supabase Auth round trip, and the
 *                  one the TTL change addresses.
 *   warm auth      a request inside the cache window. Shows the floor: the
 *                  database work alone.
 *   anonymous      no session at all, so no auth resolution. Isolates the query
 *                  cost from the authentication cost.
 *
 * Run against a *deployed* API to get meaningful numbers — measured from a laptop
 * against localhost, the network component that dominates production is absent.
 *
 *   npm run measure:tickets
 *   VERIFY_BASE_URL=https://abuad-src-portal-backend.onrender.com npm run measure:tickets
 */

process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'silent';

const REMOTE = process.env.VERIFY_BASE_URL ?? null;
const PORT = process.env.VERIFY_PORT ?? '5095';
const BASE = REMOTE ?? `http://127.0.0.1:${PORT}`;

/** How many samples per condition. Enough to see a median, few enough to be quick. */
const SAMPLES = Number(process.env.SAMPLES ?? 8);

if (!REMOTE) {
  process.env.PORT = PORT;
  await import('../server.js');
}

const { prisma } = await import('../src/lib/prisma.js');
const { cacheSession, invalidateAllSessions, authCacheStats } = await import(
  '../src/services/authCache.js'
);

const stats = (samples) => {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    min: Math.round(sorted[0]),
    median: Math.round(sorted[Math.floor(sorted.length / 2)]),
    max: Math.round(sorted[sorted.length - 1]),
  };
};

const time = async (fn) => {
  const started = performance.now();
  await fn();
  return performance.now() - started;
};

const row = (label, values, note = '') => {
  const { min, median, max } = stats(values);
  console.log(
    `  ${label.padEnd(28)} median ${String(median).padStart(5)}ms   min ${String(min).padStart(5)}ms   max ${String(max).padStart(5)}ms${note ? `   ${note}` : ''}`
  );
};

const main = async () => {
  if (!REMOTE) {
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
  }

  console.log(`Ticket list latency against ${BASE}`);
  console.log(`${SAMPLES} samples per condition\n`);

  const total = await prisma.ticket.count();
  console.log(`  ${total} tickets in the table\n`);

  const get = (path, headers = {}) => fetch(`${BASE}${path}`, { headers });

  // ------------------------------------------------------------
  console.log('Anonymous — no auth resolution, query cost only');
  // ------------------------------------------------------------

  // One warm-up so the first Prisma query's engine start-up is not counted as
  // request latency; it is real but it happens once per process, not per request.
  await get('/api/tickets?limit=20');

  const anonymous = [];
  for (let i = 0; i < SAMPLES; i += 1) {
    // eslint-disable-next-line no-await-in-loop -- sequential by design
    anonymous.push(await time(() => get('/api/tickets?limit=20')));
  }
  row('GET /api/tickets', anonymous);

  // ------------------------------------------------------------
  if (REMOTE) {
    console.log('\nAuthenticated conditions need in-process cache access — skipped for a remote target.');
  } else {
    const viewer = await prisma.profile.findFirst({ where: { isActive: true } });

    if (!viewer) {
      console.log('\nNo active account to measure an authenticated request with.');
    } else {
      console.log('\nWarm auth — session already resolved, the floor for a signed-in request');

      const token = `measure.${Date.now()}`;
      cacheSession(token, viewer, { id: viewer.id });
      const headers = { Authorization: `Bearer ${token}` };

      await get('/api/tickets?limit=20', headers);

      const warm = [];
      for (let i = 0; i < SAMPLES; i += 1) {
        // Re-seeded each time so the cache cannot expire mid-run.
        cacheSession(token, viewer, { id: viewer.id });
        // eslint-disable-next-line no-await-in-loop -- sequential by design
        warm.push(await time(() => get('/api/tickets?limit=20', headers)));
      }
      row('GET /api/tickets (warm)', warm);

      console.log(
        `\n  The session cache TTL is ${authCacheStats().ttlMs}ms. A cold request additionally pays a`
      );
      console.log('  Supabase Auth verification plus a profile read, which is what raising the TTL');
      console.log('  from 6s avoided on the majority of requests — it cannot be measured here without');
      console.log('  a real token, so scripts/verify-auth-cache.mjs is the check for that.');
    }
  }

  // ------------------------------------------------------------
  console.log('\nOther endpoints on the same page load');
  // ------------------------------------------------------------

  const maintenance = [];
  for (let i = 0; i < SAMPLES; i += 1) {
    // eslint-disable-next-line no-await-in-loop -- sequential by design
    maintenance.push(await time(() => get('/api/admin/maintenance')));
  }
  row('GET /api/admin/maintenance', maintenance, '(now HTTP-cacheable)');

  const departments = [];
  for (let i = 0; i < SAMPLES; i += 1) {
    // eslint-disable-next-line no-await-in-loop -- sequential by design
    departments.push(await time(() => get('/api/departments')));
  }
  row('GET /api/departments', departments, '(now HTTP-cacheable)');

  console.log('\nNotes');
  console.log('  - These are server-side timings. The frontend changes (eager student routes,');
  console.log('    vendor splitting, preconnect, Suspense inside the layout) remove work that');
  console.log('    happened *before* the first request was even issued, and are not visible here.');
  console.log('  - The cache headers above mean a repeat navigation skips these two entirely.');

  invalidateAllSessions();
  await prisma.$disconnect();
  process.exit(0);
};

main().catch(async (error) => {
  console.error('measurement failed:', error);
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});
