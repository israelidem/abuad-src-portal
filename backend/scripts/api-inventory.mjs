/**
 * Generates the API endpoint inventory — Phase 3.1 of the Cloudflare migration.
 *
 * WHY GENERATED RATHER THAN WRITTEN
 * ------------------------------------------------------------
 * The brief asks for an inventory that is *maintained*. A hand-written table of
 * 131 endpoints is out of date by the second commit, and an inventory nobody
 * trusts is worse than none — during the Hono port it is the checklist, and a
 * missing row means a silently unported endpoint.
 *
 * WHY STATIC ANALYSIS RATHER THAN RUNTIME INTROSPECTION
 * ------------------------------------------------------------
 * Walking `app._router.stack` would be more accurate: it reports what is
 * actually mounted rather than what the source appears to mount. It was rejected
 * for now because importing server.js starts a listening server, registers
 * SIGTERM handlers, launches the event-loop sampler and pays the 1,965 ms
 * moderation warm-up. Making the app importable means extracting an `app.js`
 * from the entry point — a refactor of the production startup path, which is the
 * right move when the Hono port begins (it needs the same seam) and the wrong
 * one to make in order to build a reporting tool.
 *
 * The trade-off is honest and bounded: this reads the source, so a route
 * registered through an unusual construct would be missed. The count is
 * therefore cross-checked against the audit's figure and any drift is reported
 * rather than silently accepted.
 *
 * WHAT IT EXTRACTS PER ENDPOINT
 * ------------------------------------------------------------
 *   method, full path, middleware chain in order, auth guard, authorisation
 *   guard, rate limiter, validators, cache headers, Prisma models touched, raw
 *   SQL, transactions, external calls, Node-only APIs, and a Worker
 *   compatibility class with the reason.
 *
 * USAGE
 * ------------------------------------------------------------
 *   node scripts/api-inventory.mjs                 # markdown to stdout
 *   node scripts/api-inventory.mjs --json          # machine-readable
 *   node scripts/api-inventory.mjs --check         # exit non-zero on drift
 *   node scripts/api-inventory.mjs --out ../API_INVENTORY.md
 *
 * Read-only. Touches no network and no database.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const BACKEND = resolve(HERE, '..');

const asJson = process.argv.includes('--json');
const checkOnly = process.argv.includes('--check');
const verifyRuntime = process.argv.includes('--verify-runtime');
const outIdx = process.argv.indexOf('--out');
const outPath = outIdx === -1 ? null : process.argv[outIdx + 1];

/**
 * The endpoint count the audit established by hand, plus every deliberate change
 * since, each with a reason.
 *
 * ## Why a ledger rather than a number
 *
 * The point of the check is to notice an unexplained change. A bare
 * `EXPECTED_TOTAL` invites the wrong fix: the check fails, somebody edits the
 * number until it passes, and the tripwire quietly becomes a formality.
 *
 * Requiring an entry here means the number can only move when a person writes
 * down what moved it. That is a small amount of friction in exactly the right
 * place — and it is not hypothetical, because the very first run of this script
 * found a real missing endpoint (`GET /api/dev/whoami`, invisible to an earlier
 * version of the extractor) and the second failure was a legitimate addition.
 */
const BASELINE_TOTAL = 131;

const DELTAS = [
  {
    change: +1,
    endpoint: 'POST /api/auth/resend-verification',
    why:
      'Added with the requireEmailVerification setting. A student who cannot sign in ' +
      'because their address is unconfirmed has no authenticated route to ask for ' +
      'another link, so this one is unauthenticated and rate-limited.',
  },
  {
    change: +1,
    endpoint: 'POST /api/uploads/authorise',
    why:
      'R2 replacement for POST /api/uploads/signature. A new path rather than a ' +
      'changed one because the response shape differs (presigned PUT plus required ' +
      'headers, not a Cloudinary parameter set), and because the old endpoint\u2019s ' +
      '503 is a recorded contract that should be removed deliberately at cleanup.',
  },
  {
    change: +1,
    endpoint: 'POST /api/uploads/confirm',
    why:
      'No Cloudinary equivalent existed: Cloudinary validated content as a ' +
      'condition of accepting an upload, so the reported id could be trusted. R2 ' +
      'stores bytes, so validation has to be its own step.',
  },
  {
    change: +1,
    endpoint: 'GET /api/attachments/*',
    why:
      'Authorised delivery from a private bucket. Replaces an unauthenticated ' +
      'Cloudinary URL, which never enforced the ticket visibility rules that the ' +
      'ticket_attachments RLS policy describes.',
  },
  {
    change: +1,
    endpoint: 'DELETE /api/auth/me',
    why:
      'Added by the account-deletion feature in the current worktree. It is a ' +
      'destructive authenticated action with its own limiter and therefore must be ' +
      'tracked explicitly rather than silently changing the porting checklist.',
  },
];

const EXPECTED_TOTAL = DELTAS.reduce((total, d) => total + d.change, BASELINE_TOTAL);

/* ------------------------------------------------------------------ */
/* Mount table                                                        */
/* ------------------------------------------------------------------ */

/**
 * Where the mount table lives.
 *
 * `src/app.js` since the entry point was split — see the header of that file.
 * `server.js` is kept as a fallback so this script does not become the reason a
 * bisect over that refactor fails.
 *
 * Worth recording that the split was caught here: pointing at the old file
 * reported **0 endpoints**, and the ledger check failed loudly rather than
 * letting an empty porting checklist look like a passing build. That is the
 * whole purpose of the tripwire, demonstrated on a refactor rather than a
 * hypothetical.
 */
const APP_FILE_CANDIDATES = ['src/app.js', 'server.js'];

const readAppSource = async () => {
  for (const candidate of APP_FILE_CANDIDATES) {
    try {
      const src = await readFile(resolve(BACKEND, candidate), 'utf8');
      // The right file is the one that actually mounts routers, not merely the
      // first that exists — server.js still imports app.js and would otherwise
      // match on a stale checkout.
      if (/app\.use\(\s*'\/api/.test(src)) return { src, file: candidate };
    } catch {
      // try the next candidate
    }
  }
  throw new Error(
    `No router mount table found in ${APP_FILE_CANDIDATES.join(' or ')}. ` +
      'If the app was moved again, add the new path to APP_FILE_CANDIDATES.'
  );
};

/**
 * Reads `app.use('<prefix>', <router>)` out of the app module.
 *
 * Taken from the source rather than hardcoded so that adding a router is picked
 * up automatically. Only mounts whose second argument looks like a router
 * variable are considered — `app.use('/api', apiLimiter)` is middleware, not a
 * mount, and including it would attribute every route to the wrong prefix.
 */
const readMounts = async () => {
  const { src, file } = await readAppSource();

  const imports = new Map();
  // Matches both './src/routes/x.js' (server.js style) and './routes/x.js'
  // (app.js style), so the split did not need two extraction paths.
  for (const m of src.matchAll(/import\s+(\w+)\s+from\s+'\.(?:\/src)?\/routes\/([^']+)'/g)) {
    imports.set(m[1], `src/routes/${m[2]}`);
  }

  const mounts = [];
  for (const m of src.matchAll(/app\.use\(\s*'([^']+)'\s*,\s*(\w+)\s*\)/g)) {
    const [, prefix, handler] = m;
    if (imports.has(handler)) mounts.push({ prefix, file: imports.get(handler) });
  }

  // Root-level routes registered directly on the app.
  const rootRoutes = [];
  for (const m of src.matchAll(/app\.(get|post|patch|put|delete)\(\s*'([^']+)'/g)) {
    rootRoutes.push({ method: m[1].toUpperCase(), path: m[2] });
  }

  return { mounts, rootRoutes, appFile: file };
};

/**
 * The dev router mounts sub-routers of its own. Read the same way, one level
 * deeper, so all 55 DEV endpoints appear with their real paths rather than as a
 * single `/api/dev` row.
 */
const readDevMounts = async () => {
  const file = resolve(BACKEND, 'src/routes/dev/index.js');
  let src;
  try {
    src = await readFile(file, 'utf8');
  } catch {
    return [];
  }

  const imports = new Map();
  for (const m of src.matchAll(/import\s+(\w+)\s+from\s+'\.\/([^']+)'/g)) {
    imports.set(m[1], `src/routes/dev/${m[2]}`);
  }

  const mounts = [];
  // Both `router.use(sub)` and `router.use('/prefix', sub)`.
  for (const m of src.matchAll(/router\.use\(\s*(?:'([^']*)'\s*,\s*)?(\w+)\s*\)/g)) {
    const [, prefix, handler] = m;
    if (imports.has(handler)) mounts.push({ prefix: prefix ?? '', file: imports.get(handler) });
  }

  return mounts;
};

/* ------------------------------------------------------------------ */
/* Route extraction                                                   */
/* ------------------------------------------------------------------ */

/** Guards, recognised by name. Mirrors src/middleware/auth.js. */
const AUTH_GUARDS = ['requireAuth', 'optionalAuth'];
const AUTHZ_GUARDS = ['requireDev', 'requireSuperAdmin', 'requireAdmin', 'requireStaff', 'requireRole'];
const LIMITERS = [
  'apiLimiter',
  'authLimiter',
  'emailCheckLimiter',
  'createTicketLimiter',
  'interactionLimiter',
  'commentLimiter',
  'notificationLimiter',
  'uploadLimiter',
  'feedbackLimiter',
  'adminWriteLimiter',
  'clientErrorLimiter',
];

/**
 * Node APIs with no Workers equivalent, and the ones that merely need swapping.
 *
 * Split because the distinction is the whole point of the classification: a
 * `process.hrtime` call is a one-line change, whereas `process.memoryUsage` has
 * no equivalent at all and the endpoint reporting it has to be redesigned.
 */
const NODE_UNAVAILABLE = [
  'process.memoryUsage',
  'process.cpuUsage',
  'process._getActiveHandles',
  'process._getActiveRequests',
  'process.uptime',
  'os.hostname',
  'os.cpus',
  'os.totalmem',
  'os.freemem',
  'os.loadavg',
  'os.uptime',
];
const NODE_SWAPPABLE = ['process.hrtime', 'readFile', 'process.env', 'setImmediate'];

/**
 * Extracts every `router.<method>('<path>', ...)` from one file.
 *
 * ## Why the body is delimited by the next registration rather than by parens
 *
 * The first implementation brace-matched forward from `router.get(` to find the
 * end of the call. That is the obvious approach and it was wrong: a handler body
 * contains parens inside string literals, comments and regex literals, so the
 * depth counter drifted, some blocks ran past their own route and swallowed the
 * next, and others were truncated. The visible symptom was a classifier that
 * attributed `authCacheStats` to `/api/dev/connections` while missing it on
 * `/api/dev/errors` — plausible-looking output that was quietly wrong, which in a
 * porting checklist is worse than no output.
 *
 * Slicing from one registration to the next needs no tokenizer and cannot drift.
 * Everything between two `router.<method>(` calls belongs to the first, which for
 * classification purposes is exactly the right attribution.
 *
 * The one known imprecision: helper code defined *after* the final route in a
 * file is attributed to that route. It is reported rather than hidden, and it
 * cannot cause a missing row — only an over-cautious classification on one
 * endpoint per file.
 */
const extractRoutes = (src) => {
  const re = /router\.(get|post|patch|put|delete)\(\s*\n?\s*'([^']*)'/g;
  const found = [...src.matchAll(re)];

  return found.map((m, i) => {
    const start = m.index;
    const end = i + 1 < found.length ? found[i + 1].index : src.length;
    const block = src.slice(start, end);

    /*
     * The middleware chain is the argument list before the handler. `asyncHandler(`
     * is the boundary in every route in this codebase; the fallbacks cover a
     * handler passed directly. A plain indexOf rather than a parser, because the
     * chain is a flat list of identifiers and cannot contain a nested body.
     */
    let chainEnd = block.indexOf('asyncHandler(');
    if (chainEnd === -1) chainEnd = block.indexOf('async (');
    if (chainEnd === -1) chainEnd = block.indexOf('(req,');
    const chain = chainEnd === -1 ? block.slice(0, 400) : block.slice(0, chainEnd);

    const named = [...chain.matchAll(/\b([a-zA-Z_][\w]*)\s*(?:\(|,|\n|$)/g)].map((x) => x[1]);

    return {
      method: m[1].toUpperCase(),
      path: m[2],
      line: src.slice(0, start).split('\n').length,
      middleware: named.filter((n) => n !== 'router' && n !== m[1]),
      body: block,
      chain,
    };
  });
};

/** Classifies one route's Worker compatibility, with a reason. */
const classify = (route) => {
  const reasons = [];
  const { body } = route;

  const unavailable = NODE_UNAVAILABLE.filter((api) => body.includes(api));
  const swappable = NODE_SWAPPABLE.filter((api) => body.includes(api));

  // In-memory telemetry, the DEV console's own state.
  const inMemory = [
    'recentRequests',
    'recentErrors',
    'routeStats',
    'clearErrors',
    'telemetrySnapshot',
    'processMetrics',
    'eventLoopLag',
    'authCacheStats',
    'invalidateAllSessions',
    '_wordCacheState',
  ].filter((name) => body.includes(name));

  if (unavailable.length > 0) {
    reasons.push(`no Workers equivalent: ${unavailable.join(', ')}`);
  }
  if (inMemory.length > 0) {
    reasons.push(`per-process state: ${inMemory.join(', ')}`);
  }
  if (body.includes('notifyMany')) {
    reasons.push('broadcast fan-out continues after the response — needs Cloudflare Queues');
  }
  if (body.includes('buildUploadSignature') || body.includes('deleteImage')) {
    reasons.push('Cloudinary-specific — replaced by r2Service');
  }

  const yellow = [];
  if (body.includes('evaluateComment')) {
    yellow.push('moderation regex compile per cold isolate');
  }
  if (body.includes('set_config')) {
    yellow.push('transaction-local GUC must stay on one pinned connection');
  }
  if (body.includes('supabaseAdmin')) {
    yellow.push('Supabase admin call — works over fetch, verify in staging');
  }
  if (swappable.length > 0) {
    yellow.push(`swap: ${swappable.join(', ')}`);
  }

  if (reasons.length > 0) return { klass: 'RED', reasons };
  if (yellow.length > 0) return { klass: 'YELLOW', reasons: yellow };
  return { klass: 'GREEN', reasons: ['mechanical Express -> Hono rewrite only'] };
};

/** What the handler touches, for the inventory's "database operations" column. */
const describeOperations = (body) => {
  const models = new Set();
  for (const m of body.matchAll(/(?:prisma|tx)\.(\w+)\.(\w+)/g)) {
    if (!['$queryRaw', '$executeRaw', '$transaction'].includes(m[1])) {
      models.add(`${m[1]}.${m[2]}`);
    }
  }

  const flags = [];
  if (/\$transaction/.test(body)) flags.push('transaction');
  if (/\$queryRaw/.test(body)) flags.push('raw SELECT');
  if (/\$executeRaw/.test(body)) flags.push('raw WRITE');
  if (/\bnotify\(/.test(body)) flags.push('push');
  if (/notifyMany/.test(body)) flags.push('broadcast');
  if (/recordAudit/.test(body)) flags.push('audit');
  if (/recordEvent/.test(body)) flags.push('timeline');
  if (/fetch\(/.test(body)) flags.push('outbound fetch');

  return { models: [...models].sort(), flags };
};

/* ------------------------------------------------------------------ */
/* Assembly                                                           */
/* ------------------------------------------------------------------ */

const joinPath = (...parts) => {
  const joined = parts.filter((p) => p !== undefined && p !== null).join('');
  const collapsed = joined.replace(/\/{2,}/g, '/');
  return collapsed.length > 1 ? collapsed.replace(/\/$/, '') : collapsed;
};

async function build() {
  const { mounts, rootRoutes, appFile } = await readMounts();
  const devMounts = await readDevMounts();

  const endpoints = [];

  for (const r of rootRoutes) {
    endpoints.push({
      method: r.method,
      path: r.path,
      router: appFile,
      file: appFile,
      line: null,
      middleware: [],
      auth: 'none',
      authz: 'none',
      limiter: 'none',
      validators: [],
      cache: 'none',
      models: [],
      flags: [],
      klass: 'GREEN',
      reasons: ['mechanical Express -> Hono rewrite only'],
    });
  }

  for (const mount of mounts) {
    // The dev router is expanded through its own sub-mounts instead.
    const isDev = mount.file.endsWith('dev/index.js');
    const targets = isDev
      ? [
          /*
           * The dev index file both mounts sub-routers AND defines routes of its
           * own (`GET /api/dev/whoami`). Reading only its `router.use` calls lost
           * exactly one endpoint, which the --check tripwire caught as a
           * one-endpoint drift against the audit's hand count. That is what the
           * tripwire is for: a silently missing row in a porting checklist is an
           * unported endpoint.
           */
          { prefix: mount.prefix, file: mount.file },
          ...devMounts.map((d) => ({ prefix: joinPath(mount.prefix, d.prefix), file: d.file })),
        ]
      : [mount];

    for (const target of targets) {
      let src;
      try {
        src = await readFile(resolve(BACKEND, target.file), 'utf8');
      } catch {
        continue;
      }

      for (const route of extractRoutes(src)) {
        const { klass, reasons } = classify(route);
        const { models, flags } = describeOperations(route.body);

        const mw = route.middleware;
        // Numeric separators are legal in JS (`86_400`), so the digits are matched
        // with them included and stripped afterwards. Without this, `cacheFor(86_400)`
        // was reported as "86s" — a plausible-looking wrong answer.
        const cacheMatch = route.chain.match(/cacheFor\(\s*([\d_]+)/);

        endpoints.push({
          method: route.method,
          path: joinPath(target.prefix, route.path === '/' ? '' : route.path) || '/',
          router: target.prefix || '/api/dev',
          file: target.file,
          line: route.line,
          middleware: mw,
          auth: AUTH_GUARDS.find((g) => mw.includes(g)) ?? 'none',
          authz: AUTHZ_GUARDS.find((g) => mw.includes(g)) ?? 'none',
          limiter: LIMITERS.find((l) => mw.includes(l)) ?? 'inherited (apiLimiter)',
          validators: mw.filter((n) => n.startsWith('validate')),
          cache: cacheMatch ? `${cacheMatch[1].replace(/_/g, '')}s` : 'none',
          models,
          flags,
          klass,
          reasons,
        });
      }
    }
  }

  /*
   * The dev router applies requireAuth + requireDev with router.use before any
   * sub-router is mounted (routes/dev/index.js:69), so per-route extraction sees
   * no guard on any DEV endpoint. Recording "none" would be actively misleading —
   * it is the strongest guarantee in the codebase, because a handler added later
   * cannot be reachable by forgetting a middleware.
   */
  for (const e of endpoints) {
    if (e.path.startsWith('/api/dev')) {
      if (e.auth === 'none') e.auth = 'requireAuth (router-level)';
      if (e.authz === 'none') e.authz = 'requireDev (router-level)';
    }
  }

  return endpoints.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}

/* ------------------------------------------------------------------ */
/* Runtime verification                                               */
/* ------------------------------------------------------------------ */

/**
 * Walks the real Express router stack and compares it with the static extraction.
 *
 * ## Why this became possible, and why it matters
 *
 * The static reader exists because importing `server.js` used to start a
 * listener, a sampler and a ~2s regex warm-up. Splitting `src/app.js` out of the
 * entry point removed that obstacle, so the accurate method is now available as a
 * cross-check rather than as a replacement.
 *
 * Keeping both is better than switching to runtime introspection alone. They fail
 * differently: the static reader misses an unusual registration construct, while
 * the runtime walk cannot see a route the app fails to build. Agreement between
 * two methods with different blind spots is a much stronger claim than either
 * alone — and it is what upgrades the compatibility inventory from "read from
 * source" to "read from source and confirmed against the running app".
 *
 * Express layer paths come back with regex-derived params (`:id`), which is the
 * same notation the source uses, so the two are directly comparable after
 * normalising the wildcard suffix Express keeps on `'/:publicId(*)'`.
 */
const walkRuntimeRoutes = async () => {
  // Imported lazily. A `--check` run should not pay the cost of building the
  // whole app, and a machine with no DATABASE_URL should still be able to lint
  // the inventory.
  //
  // pathToFileURL, not a bare path: on Windows an absolute path starts with a
  // drive letter, which the ESM loader reads as an unsupported URL scheme
  // ("Received protocol 'c:'").
  const { default: app } = await import(pathToFileURL(resolve(BACKEND, 'src/app.js')).href);

  const found = [];

  const walk = (stack, prefix) => {
    for (const layer of stack) {
      if (layer.route) {
        const methods = Object.keys(layer.route.methods)
          .filter((m) => m !== '_all')
          .map((m) => m.toUpperCase());
        for (const method of methods) {
          found.push(`${method} ${joinPath(prefix, layer.route.path)}`);
        }
      } else if (layer.handle?.stack) {
        /*
         * Recover the mount prefix from the layer's regexp.
         *
         * Express compiles `app.use('/api/tickets', router)` into
         * /^\/api\/tickets\/?(?=\/|$)/i. Unescaping is the only way to get the
         * literal back, since the mount string itself is not retained.
         */
        const source = layer.regexp?.source ?? '';
        const literal = source
          .replace(/^\^/, '')
          .replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
          .replace(/\$$/, '')
          .replace(/\\\//g, '/');

        const mounted = /^[/\w-]*$/.test(literal) ? literal : '';
        walk(layer.handle.stack, joinPath(prefix, mounted));
      }
    }
  };

  walk(app._router.stack, '');
  return found;
};

/** Normalises for comparison: Express keeps the `(*)` suffix, the source shows it. */
const normaliseKey = (key) => key.replace(/\(\*\)/g, '').replace(/\/$/, '') || '/';

async function runtimeVerify(endpoints) {
  const staticKeys = new Set(endpoints.map((e) => normaliseKey(`${e.method} ${e.path}`)));

  let runtimeKeys;
  try {
    runtimeKeys = new Set((await walkRuntimeRoutes()).map(normaliseKey));
  } catch (err) {
    console.error(
      `\nCould not build the app for runtime verification: ${err.message}\n` +
        '  This needs the same environment the server needs (SUPABASE_URL,\n' +
        '  DATABASE_URL and the rest). It does NOT connect to anything — the app\n' +
        '  is constructed and inspected, never started.\n'
    );
    process.exitCode = 1;
    return;
  }

  const onlyStatic = [...staticKeys].filter((k) => !runtimeKeys.has(k)).sort();
  const onlyRuntime = [...runtimeKeys].filter((k) => !staticKeys.has(k)).sort();

  console.log('\nRuntime verification');
  console.log('='.repeat(70));
  console.log(`  From source        ${staticKeys.size}`);
  console.log(`  From router stack  ${runtimeKeys.size}`);
  console.log('');

  if (onlyStatic.length === 0 && onlyRuntime.length === 0) {
    console.log('  EXACT MATCH — two methods with different blind spots agree.\n');
    return;
  }

  if (onlyStatic.length > 0) {
    console.error(`  In source but NOT mounted (${onlyStatic.length}):`);
    for (const k of onlyStatic) console.error(`    ${k}`);
    console.error('    A route the app does not actually serve, or a path the');
    console.error('    extractor read differently from how Express mounted it.\n');
  }

  if (onlyRuntime.length > 0) {
    console.error(`  Mounted but NOT in source (${onlyRuntime.length}):`);
    for (const k of onlyRuntime) console.error(`    ${k}`);
    console.error('    The extractor missed a registration pattern. This is the');
    console.error('    dangerous direction: a live endpoint absent from the porting');
    console.error('    checklist is one that gets silently left behind.\n');
  }

  process.exitCode = 1;
}

/* ------------------------------------------------------------------ */
/* Output                                                             */
/* ------------------------------------------------------------------ */

const toMarkdown = (endpoints) => {
  const counts = endpoints.reduce((acc, e) => ({ ...acc, [e.klass]: (acc[e.klass] ?? 0) + 1 }), {});
  const byRouter = new Map();
  for (const e of endpoints) {
    if (!byRouter.has(e.router)) byRouter.set(e.router, []);
    byRouter.get(e.router).push(e);
  }

  const lines = [];
  lines.push('# API Endpoint Inventory');
  lines.push('');
  lines.push('**GENERATED** by `backend/scripts/api-inventory.mjs`. Do not edit by hand.');
  lines.push('');
  lines.push('Regenerate with `node scripts/api-inventory.mjs --out ../API_INVENTORY.md`.');
  lines.push('');
  lines.push('## How to read this, and what it is not');
  lines.push('');
  lines.push(
    'The **route list is exact**. Method, path, middleware chain, guards, limiter ' +
      'and cache header are read from the source, and `--check` fails if the total ' +
      'drifts from the count the audit established by hand. That is the part to ' +
      'trust and the part that matters: a missing row in a porting checklist is a ' +
      'silently unported endpoint.'
  );
  lines.push('');
  lines.push(
    '**The Worker compatibility class is a first pass, not a verdict.** It is ' +
      'pattern-matched against the handler body, so it is a floor rather than an ' +
      'answer: it under-reports YELLOW, because several of those need human ' +
      'judgement that no pattern captures, and it can over-report RED where a ' +
      'composite endpoint merely mentions per-process state alongside work that ' +
      'ports cleanly. It also attributes helper code defined after a file\'s last ' +
      'route to that route. Section 6 of `CLOUDFLARE_MIGRATION_AUDIT.md` is the ' +
      'authoritative classification; this column is here to make sure nothing is ' +
      'forgotten, not to replace it.'
  );
  lines.push('');
  lines.push(
    'Where the two disagree, the audit wins and the disagreement is worth reading — ' +
      'it is usually the difference between "this endpoint touches something ' +
      'per-process" and "this endpoint cannot work at all".'
  );
  lines.push('');
  lines.push(`| Class | Count | Meaning |`);
  lines.push(`|---|---:|---|`);
  lines.push(`| GREEN | ${counts.GREEN ?? 0} | mechanical Express to Hono rewrite only |`);
  lines.push(`| YELLOW | ${counts.YELLOW ?? 0} | needs a named architectural change |`);
  lines.push(`| RED | ${counts.RED ?? 0} | needs redesign |`);
  lines.push(`| **Total** | **${endpoints.length}** | |`);
  lines.push('');

  for (const [router, group] of [...byRouter].sort()) {
    lines.push(`## ${router} — ${group.length} endpoint(s)`);
    lines.push('');
    lines.push('| Method | Path | Auth | Authz | Limiter | Cache | DB | Class |');
    lines.push('|---|---|---|---|---|---|---|---|');
    for (const e of group) {
      const db = [...e.models.slice(0, 3), ...e.flags].join(', ') || '—';
      lines.push(
        `| ${e.method} | \`${e.path}\` | ${e.auth} | ${e.authz} | ${e.limiter} | ${e.cache} | ${db} | **${e.klass}** |`
      );
    }
    lines.push('');
  }

  const notGreen = endpoints.filter((e) => e.klass !== 'GREEN');
  if (notGreen.length > 0) {
    lines.push('## Endpoints needing more than a rewrite');
    lines.push('');
    for (const e of notGreen) {
      lines.push(`### ${e.klass} — \`${e.method} ${e.path}\``);
      lines.push('');
      lines.push(`Source: \`${e.file}:${e.line}\``);
      lines.push('');
      for (const r of e.reasons) lines.push(`- ${r}`);
      lines.push('');
    }
  }

  return lines.join('\n');
};

async function main() {
  const endpoints = await build();

  if (verifyRuntime) {
    await runtimeVerify(endpoints);
    return;
  }

  if (checkOnly) {
    console.log(`Endpoints found: ${endpoints.length}`);
    console.log(`Expected:        ${EXPECTED_TOTAL}  (audit baseline ${BASELINE_TOTAL}${DELTAS.length ? `, ${DELTAS.length} recorded change(s)` : ''})`);

    for (const d of DELTAS) {
      console.log(`  ${d.change > 0 ? '+' : ''}${d.change}  ${d.endpoint}`);
    }

    if (endpoints.length !== EXPECTED_TOTAL) {
      console.error(
        `\nDRIFT: ${Math.abs(endpoints.length - EXPECTED_TOTAL)} endpoint(s) unaccounted for.\n\n` +
          '  Either a route was added or removed without a ledger entry, or this\n' +
          '  extractor missed a registration pattern.\n\n' +
          '  If the change is intentional, add it to DELTAS in this file with a\n' +
          '  reason. Do not just edit the total — the point of the check is that\n' +
          '  the number cannot move without somebody writing down why.\n\n' +
          '  If it is not intentional, resolve it before using the inventory as a\n' +
          '  porting checklist: a missing row means a silently unported endpoint.\n'
      );
      process.exitCode = 1;
    } else {
      console.log('\nOK — no unexplained drift.');
    }
    return;
  }

  if (asJson) {
    console.log(JSON.stringify({ generatedAt: new Date().toISOString(), endpoints }, null, 2));
    return;
  }

  const markdown = toMarkdown(endpoints);

  if (outPath) {
    await writeFile(resolve(process.cwd(), outPath), `${markdown}\n`, 'utf8');
    console.log(`Wrote ${outPath} — ${endpoints.length} endpoints`);
  } else {
    console.log(markdown);
  }
}

main().catch((err) => {
  console.error('api-inventory failed:', err.message);
  process.exitCode = 1;
});
