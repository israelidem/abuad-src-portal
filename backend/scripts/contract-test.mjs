/**
 * API contract testing — record from one backend, compare against another.
 *
 * Phase 3.2 of the Cloudflare migration, and audit blocker B6.
 *
 *   node scripts/contract-test.mjs coverage
 *       Reports which of the inventory's endpoints have a fixture. No network.
 *
 *   node scripts/contract-test.mjs record --base https://api.example.com
 *       Sends the corpus and writes artifacts/contract-<label>.json
 *
 *   node scripts/contract-test.mjs compare --base https://workers.example.com \
 *       --against artifacts/contract-express.json
 *       Sends the same corpus and diffs the contracts.
 *
 * Options:
 *   --include-writes   include fixtures that change state. Off by default.
 *   --strict           treat nullability and extra fields as failures. Use only
 *                      against a seeded fixture database.
 *   --label <name>     names the recording. Defaults to the base host.
 *   --only <substr>    run only fixtures whose path contains substr.
 *
 * Tokens come from the environment, never from a file or a flag:
 *   CONTRACT_TOKEN_STUDENT, _STAFF, _ADMIN, _SUPERADMIN, _DEV
 * A fixture whose role has no token is skipped and reported, so a partial token
 * set gives partial coverage rather than a wall of 401s that look like diffs.
 *
 * ## Why record-then-compare rather than side-by-side
 *
 * Side-by-side would be simpler and was rejected: it requires both backends
 * running simultaneously, which is exactly the situation the migration is trying
 * to reach rather than the one it starts from. Recording from Express today
 * produces an artefact that can be committed, reviewed, and compared against a
 * Worker that does not exist yet.
 *
 * ## What is compared
 *
 * Status, three headers, and the *shape* of the body — not its values. The two
 * backends are hit at different times against a live database, so byte comparison
 * would report every new ticket as a regression. See the header of
 * lib/responseShape.mjs for the full reasoning.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CORPUS, KNOWN_UNCOVERED } from './lib/contractCorpus.mjs';
import {
  responseContract,
  diffContracts,
  classifyDiffs,
  describeShape,
} from './lib/responseShape.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ARTIFACTS = resolve(HERE, '..', 'artifacts');

const args = process.argv.slice(2);
const command = args[0];
const flag = (name) => args.includes(name);
const value = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? null : args[i + 1];
};

const baseUrl = value('--base');
const against = value('--against');
const only = value('--only');
const includeWrites = flag('--include-writes');
const strict = flag('--strict');

const TOKENS = {
  none: null,
  student: process.env.CONTRACT_TOKEN_STUDENT ?? null,
  staff: process.env.CONTRACT_TOKEN_STAFF ?? null,
  admin: process.env.CONTRACT_TOKEN_ADMIN ?? null,
  superadmin: process.env.CONTRACT_TOKEN_SUPERADMIN ?? null,
  dev: process.env.CONTRACT_TOKEN_DEV ?? null,
};

const fixtureKey = (f) => {
  const q = f.query ? `?${new URLSearchParams(f.query)}` : '';
  return `${f.method} ${f.path}${q} [${f.auth}]`;
};

/* ------------------------------------------------------------------ */
/* Placeholder resolution                                             */
/* ------------------------------------------------------------------ */

/**
 * Discovers real ids so fixtures can say "some ticket" instead of a UUID.
 *
 * A contract test cannot hardcode ids: the two backends may point at different
 * databases, and the same database changes. Discovery runs once per base URL,
 * before the corpus, using the highest-privilege token available so a private
 * ticket is reachable if one exists.
 *
 * A placeholder that cannot be resolved leaves its fixtures skipped and reported
 * rather than sending a literal `:ticketId` and recording a 404 as if it were the
 * contract.
 */
const resolvePlaceholders = async (base) => {
  const found = {};
  const token = TOKENS.dev ?? TOKENS.admin ?? TOKENS.staff ?? TOKENS.student ?? null;

  const get = async (path) => {
    try {
      const response = await fetch(new URL(path, base), {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      /*
       * The request id is captured from whichever discovery call runs first, which
       * is what makes GET /api/dev/trace/:requestId testable at all — it needs an
       * id that exists in the in-memory request ring, and the only ids that do are
       * ones this run generated.
       */
      const requestId = response.headers.get('x-request-id');
      if (requestId && !found[':requestId']) found[':requestId'] = requestId;

      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    }
  };

  const tickets = await get('/api/tickets?limit=5');
  const list = tickets?.tickets ?? [];
  if (list.length > 0) {
    found[':ticketId'] = list[0].id;
    const publicOne = list.find((t) => t.isPublic !== false) ?? list[0];
    if (publicOne?.ticketNumber) found[':ticketNumber'] = publicOne.ticketNumber;

    const comments = await get(`/api/tickets/${list[0].id}/comments`);
    const firstComment = comments?.comments?.[0];
    if (firstComment) found[':commentId'] = firstComment.id;
  }

  const departments = await get('/api/departments');
  const dept = departments?.departments?.[0];
  if (dept) found[':departmentId'] = dept.id;

  const announcements = await get('/api/announcements');
  const ann = announcements?.announcements?.[0];
  if (ann) {
    found[':announcementId'] = ann.id;
    const poll = ann.polls?.[0];
    if (poll) found[':pollId'] = poll.id;
  }

  const notifications = await get('/api/notifications?limit=1');
  const note = notifications?.notifications?.[0];
  if (note) found[':notificationId'] = note.id;

  const flags = await get('/api/dev/flags');
  const flag = flags?.flags?.[0];
  if (flag?.key) found[':flagKey'] = flag.key;

  return found;
};

const substitute = (path, placeholders) => {
  let out = path;
  const unresolved = [];
  for (const token of path.match(/:[a-zA-Z]+/g) ?? []) {
    if (placeholders[token]) out = out.replace(token, placeholders[token]);
    else unresolved.push(token);
  }
  return { path: out, unresolved };
};

/* ------------------------------------------------------------------ */
/* Execution                                                          */
/* ------------------------------------------------------------------ */

const runFixture = async (base, fixture, placeholders) => {
  const token = TOKENS[fixture.auth];

  if (fixture.auth !== 'none' && !token) {
    return { skipped: `no CONTRACT_TOKEN_${fixture.auth.toUpperCase()} in the environment` };
  }

  const { path, unresolved } = substitute(fixture.path, placeholders);
  if (unresolved.length > 0) {
    return { skipped: `could not resolve ${unresolved.join(', ')} — no such row to point at` };
  }

  const url = new URL(path, base);
  for (const [k, v] of Object.entries(fixture.query ?? {})) url.searchParams.set(k, v);

  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (fixture.body) headers['Content-Type'] = 'application/json';

  let response;
  const started = Date.now();
  try {
    response = await fetch(url, {
      method: fixture.method,
      headers,
      body: fixture.body ? JSON.stringify(fixture.body) : undefined,
      // A backend that hangs must not hang the run. 30s is generous even for a
      // cold Render instance, which can take ~50s — that case is reported as a
      // timeout rather than silently waited on.
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    return { error: err.name === 'TimeoutError' ? 'timed out after 30s' : err.message };
  }

  const text = await response.text();
  let body;
  try {
    body = text === '' ? null : JSON.parse(text);
  } catch {
    // Non-JSON is itself contract information: an HTML error page where JSON was
    // expected is a breakage, and recording the raw text preserves that.
    body = text;
  }

  return {
    contract: responseContract({ status: response.status, headers: response.headers, body }),
    ms: Date.now() - started,
  };
};

const selected = () =>
  CORPUS.filter((f) => {
    if (f.write && !includeWrites) return false;
    if (only && !`${f.method} ${f.path}`.includes(only)) return false;
    return true;
  });

const runCorpus = async (base, label) => {
  console.log(`\nResolving placeholders against ${base} ...`);
  const placeholders = await resolvePlaceholders(base);
  const resolved = Object.keys(placeholders).length;
  console.log(`  resolved ${resolved} placeholder(s): ${Object.keys(placeholders).join(', ') || 'none'}`);

  const fixtures = selected();
  const writes = fixtures.filter((f) => f.write).length;

  console.log(`\nRunning ${fixtures.length} fixture(s)${writes ? `, including ${writes} write(s)` : ', reads only'}`);
  console.log('='.repeat(78));

  const results = {};
  let ok = 0;
  let skipped = 0;
  let errored = 0;

  for (const fixture of fixtures) {
    const key = fixtureKey(fixture);
    // eslint-disable-next-line no-await-in-loop
    const outcome = await runFixture(base, fixture, placeholders);

    if (outcome.skipped) {
      skipped += 1;
      console.log(`  SKIP  ${key}\n          ${outcome.skipped}`);
    } else if (outcome.error) {
      errored += 1;
      console.log(`  ERR   ${key}\n          ${outcome.error}`);
    } else {
      ok += 1;
      console.log(`  ${String(outcome.contract.status).padEnd(4)}  ${key}  (${outcome.ms}ms)`);
    }

    results[key] = outcome;
  }

  console.log('-'.repeat(78));
  console.log(`  ${ok} recorded, ${skipped} skipped, ${errored} errored\n`);

  return { label, base, recordedAt: new Date().toISOString(), includeWrites, results };
};

/* ------------------------------------------------------------------ */
/* Commands                                                           */
/* ------------------------------------------------------------------ */

async function coverage() {
  const inventoryPath = resolve(ARTIFACTS, 'inventory.json');
  let endpoints;

  try {
    endpoints = JSON.parse(await readFile(inventoryPath, 'utf8')).endpoints;
  } catch {
    console.error(
      `\nNo inventory at ${inventoryPath}. Generate it first:\n` +
        '  node scripts/api-inventory.mjs --json > artifacts/inventory.json\n'
    );
    process.exitCode = 1;
    return;
  }

  // Compare on method + path with concrete ids folded back to their param name,
  // so a fixture for /api/tickets/<uuid> counts as covering /api/tickets/:id.
  const normalise = (m, p) =>
    `${m} ${p.replace(/\/[0-9a-f]{8}-[0-9a-f-]{27}/gi, '/:id').replace(/\/:\w+/g, '/:id').replace(/\(\*\)/g, '')}`;

  const covered = new Set(CORPUS.map((f) => normalise(f.method, f.path)));
  const uncovered = endpoints.filter((e) => !covered.has(normalise(e.method, e.path)));

  const knownPatterns = KNOWN_UNCOVERED.map((k) => k.pattern);
  const matchesKnown = (e) =>
    knownPatterns.some((pattern) => {
      const re = new RegExp(
        `^${pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*').replace(/:\w+/g, '[^/]+')}$`
      );
      return re.test(`${e.method} ${e.path}`);
    });

  const explained = uncovered.filter(matchesKnown);
  const gaps = uncovered.filter((e) => !matchesKnown(e));

  console.log('\nCONTRACT COVERAGE');
  console.log('='.repeat(78));
  console.log(`  Endpoints in inventory   ${endpoints.length}`);
  console.log(`  Fixtures in corpus       ${CORPUS.length}`);
  console.log(`  Endpoints covered        ${endpoints.length - uncovered.length}`);
  console.log(`  Deliberately uncovered   ${explained.length}`);
  console.log(`  UNEXPLAINED GAPS         ${gaps.length}`);
  console.log('');

  if (gaps.length > 0) {
    console.log('  Unexplained gaps — either add a fixture or a KNOWN_UNCOVERED entry:');
    for (const e of gaps) console.log(`    ${e.method} ${e.path}`);
    console.log('');
    console.log('  "Not covered" and "deliberately not covered" are different facts,');
    console.log('  and only one of them is a gap. Recording which is which is the point.');
    console.log('');
  }

  const pct = Math.round(((endpoints.length - uncovered.length) / endpoints.length) * 100);
  console.log(`  Coverage: ${pct}% of endpoints, ${Math.round(((endpoints.length - gaps.length) / endpoints.length) * 100)}% accounted for.\n`);
}

async function record() {
  if (!baseUrl) {
    console.error('\n--base <url> is required for record.\n');
    process.exitCode = 1;
    return;
  }

  const label = value('--label') ?? new URL(baseUrl).hostname.replace(/\W+/g, '-');
  const recording = await runCorpus(baseUrl, label);

  await mkdir(ARTIFACTS, { recursive: true });
  const out = resolve(ARTIFACTS, `contract-${label}.json`);
  await writeFile(out, JSON.stringify(recording, null, 2), 'utf8');

  console.log(`Recording written: ${out}`);
  console.log('\nCommit it. It is the baseline the Worker port is measured against,');
  console.log('and it is only meaningful if it predates the port.\n');
}

async function compare() {
  if (!baseUrl || !against) {
    console.error('\ncompare needs --base <url> and --against <recording.json>.\n');
    process.exitCode = 1;
    return;
  }

  const text = (await readFile(resolve(process.cwd(), against), 'utf8')).replace(/^\uFEFF/, '');
  const baseline = JSON.parse(text);

  const label = value('--label') ?? new URL(baseUrl).hostname.replace(/\W+/g, '-');
  const current = await runCorpus(baseUrl, label);

  console.log('CONTRACT COMPARISON');
  console.log('='.repeat(78));
  console.log(`  Baseline  ${baseline.label} (${baseline.base}) recorded ${baseline.recordedAt}`);
  console.log(`  Current   ${current.label} (${current.base})`);
  console.log(`  Mode      ${strict ? 'STRICT — every difference fails' : 'tolerant — nullability and extra fields reported, not failed'}`);
  console.log('');

  let identical = 0;
  let breaking = 0;
  let tolerated = 0;
  let notInBaseline = 0;
  let missingNow = 0;

  for (const [key, expected] of Object.entries(baseline.results)) {
    const actual = current.results[key];

    if (!actual) {
      missingNow += 1;
      console.log(`  GONE      ${key}\n              in the baseline, not run now`);
      continue;
    }

    if (!expected.contract || !actual.contract) {
      // One side skipped or errored. Not a contract difference, but it means this
      // fixture proved nothing — counted separately so a run of skips cannot look
      // like a clean pass.
      console.log(`  UNPROVEN  ${key}`);
      continue;
    }

    const diffs = diffContracts(expected.contract, actual.contract);
    const { breaking: bad, tolerable } = classifyDiffs(diffs, { strict });

    if (diffs.length === 0) {
      identical += 1;
      continue;
    }

    if (bad.length > 0) {
      breaking += 1;
      console.log(`\n  BREAKING  ${key}`);
      for (const d of bad) {
        console.log(`      ${d.kind.padEnd(16)} ${d.path || '(status)'}`);
        console.log(`        expected: ${d.expected}`);
        console.log(`        actual:   ${d.actual}`);
      }
    } else {
      tolerated += 1;
      console.log(`  ~         ${key}  (${tolerable.length} tolerable: ${tolerable.map((d) => d.kind).join(', ')})`);
    }
  }

  for (const key of Object.keys(current.results)) {
    if (!(key in baseline.results)) {
      notInBaseline += 1;
      console.log(`  NEW       ${key}\n              run now, absent from the baseline`);
    }
  }

  console.log('');
  console.log('-'.repeat(78));
  console.log(`  identical           ${identical}`);
  console.log(`  tolerable diffs     ${tolerated}`);
  console.log(`  BREAKING            ${breaking}`);
  console.log(`  gone from current   ${missingNow}`);
  console.log(`  new in current      ${notInBaseline}`);
  console.log('');

  if (breaking > 0) {
    console.error(`  ${breaking} endpoint(s) changed contract. Do not cut over.\n`);
    process.exitCode = 1;
  } else if (identical === 0) {
    console.error('  Nothing was actually compared. A run of skips is not a pass.\n');
    process.exitCode = 1;
  } else {
    console.log('  No breaking contract changes.\n');
  }
}

async function main() {
  switch (command) {
    case 'coverage':
      await coverage();
      break;
    case 'record':
      await record();
      break;
    case 'compare':
      await compare();
      break;
    default:
      console.log(`
API contract testing.

  node scripts/contract-test.mjs coverage
  node scripts/contract-test.mjs record  --base <url> [--label name] [--include-writes]
  node scripts/contract-test.mjs compare --base <url> --against <recording.json> [--strict]

Tokens come from CONTRACT_TOKEN_{STUDENT,STAFF,ADMIN,SUPERADMIN,DEV}.
Fixtures whose role has no token are skipped and reported.
`);
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('\ncontract-test failed:', err.message);
  process.exitCode = 1;
});
