/**
 * Calls one DEV endpoint as a real DEV account and prints the response.
 *
 * Debugging aid for the Command Center. The console's panels render whatever
 * shape the API returns, so when a panel crashes the first question is always
 * "what did the endpoint actually send" — and that is awkward to answer from a
 * browser, because the payloads are large and the failing panel is the thing
 * that would have displayed them.
 *
 * Runs the real server in-process and seeds services/authCache.js with a
 * synthetic token mapped to a real DEV profile row, the same technique
 * verify-dev-roles.mjs uses. No account is created and nothing is written.
 *
 *   node scripts/probe-dev-endpoint.mjs /api/dev/db/diagnostics
 *   node scripts/probe-dev-endpoint.mjs /api/dev/simulate --post '{"workflow":"signup","input":{"email":"a@b.com"}}'
 *   node scripts/probe-dev-endpoint.mjs /api/dev/flags --keys
 *
 * `--keys` prints the shape (key paths and value types) instead of the values,
 * which is what you want for a large payload.
 */

process.env.PORT = process.env.VERIFY_PORT ?? '5098';
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'silent';

const [, , path, ...rest] = process.argv;

if (!path) {
  console.error('usage: node scripts/probe-dev-endpoint.mjs <path> [--post <json>] [--keys]');
  process.exit(1);
}

const postIndex = rest.indexOf('--post');
const body = postIndex >= 0 ? rest[postIndex + 1] : null;
const shapeOnly = rest.includes('--keys');

await import('../server.js');

const { prisma } = await import('../src/lib/prisma.js');
const { cacheSession, invalidateAllSessions } = await import('../src/services/authCache.js');

/** Recursively describes a payload's shape without printing its values. */
const shapeOf = (value, depth = 0) => {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    return value.length === 0 ? '[]' : [shapeOf(value[0], depth + 1), `…${value.length}`];
  }
  if (typeof value !== 'object') return typeof value;
  if (depth > 4) return '{…}';

  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shapeOf(v, depth + 1)]));
};

const main = async () => {
  /*
   * Wait for the server to be genuinely ready, not merely imported.
   *
   * Importing server.js kicks off warmPatternCache(), which compiles the
   * moderation word list and can block the loop for seconds on a cold process.
   * Priming the session cache before that finishes meant the 6-second entry had
   * already expired by the time requireAuth looked for it, and the probe
   * reported a confusing 401. Polling /health first, then seeding the token
   * immediately before the real request, removes the race.
   */
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      const ping = await fetch(`http://127.0.0.1:${process.env.PORT}/health`);
      if (ping.ok) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) {
      console.error('server did not become ready within 60s');
      process.exit(1);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  const dev = await prisma.profile.findFirst({
    where: { role: 'DEV', isActive: true },
    orderBy: { createdAt: 'asc' },
  });

  if (!dev) {
    console.error('No active DEV account to probe as.');
    process.exit(1);
  }

  const token = `probe.${Date.now()}`;
  cacheSession(token, dev, { id: dev.id });

  const response = await fetch(`http://127.0.0.1:${process.env.PORT}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ?? undefined,
  });

  const text = await response.text();
  console.log(`\n${response.status} ${response.statusText}  ${path}\n`);

  try {
    const parsed = JSON.parse(text);
    console.log(JSON.stringify(shapeOnly ? shapeOf(parsed) : parsed, null, 2));
  } catch {
    console.log(text.slice(0, 4000));
  }

  invalidateAllSessions();
  await prisma.$disconnect();
  process.exit(response.ok ? 0 : 1);
};

main().catch(async (error) => {
  console.error('probe failed:', error);
  await prisma.$disconnect();
  process.exit(1);
});
