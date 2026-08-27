/**
 * In-process telemetry for the DEV Command Center.
 *
 * WHAT THIS IS FOR
 * ------------------------------------------------------------
 * Four of the developer tools — the API Request Inspector, the Global Error
 * Log, the Performance Profiler and Request/Trace ID Search — all need the
 * same thing: the last N requests this process handled, with their ids,
 * statuses and durations, plus the errors that came out of them.
 *
 * That information already existed, but only as text on stdout. Render's log
 * viewer can show it; the portal could not, which meant "a student says it
 * failed at 2pm" required shell access to answer. These ring buffers make
 * the same data queryable through the API, and Request/Trace ID Search is
 * the tool that ties a request id printed in an error toast to the log line,
 * the error, and the audit rows written while handling it.
 *
 * WHY IN-MEMORY, AND WHAT THAT COSTS
 * ------------------------------------------------------------
 * Deliberately not a database table. Writing a row per request would double
 * the database traffic of the entire API to power a diagnostic screen, and
 * the table would grow without bound. The tradeoff is stated plainly in
 * DEV_TOOLS.md and surfaced in the UI: these buffers are per-process and
 * per-boot. A restart empties them, and on a multi-instance deployment you
 * see only the instance that served your request.
 *
 * That is acceptable because the questions these answer are recent-past
 * questions. Anything that must survive a restart is already written to the
 * audit log, which is a table.
 *
 * RULES THIS FILE FOLLOWS
 * ------------------------------------------------------------
 *   - **No request or response bodies.** Same rule as
 *     middleware/requestContext.js, for the same reason: bodies carry ticket
 *     text, matric numbers and credentials. Method, path, status and
 *     duration answer the operational question without turning a diagnostic
 *     buffer into a data export.
 *
 *   - **No query strings.** `?search=` is a student's search term. Paths are
 *     stored with the query removed, exactly as the access log does it.
 *
 *   - **Everything is bounded.** Fixed-capacity rings, capped strings, a
 *     capped number of distinct routes. A diagnostic buffer that can grow
 *     without limit is a memory leak with a dashboard.
 *
 *   - **Recording never throws.** These are called from the response
 *     'finish' handler and from the error handler. An exception there would
 *     turn a diagnostic feature into an outage, so every entry point is
 *     wrapped.
 */

import { logger } from '../lib/logger.js';

/**
 * How many requests are kept.
 *
 * 500 is roughly the last few minutes of a busy period, which is the window
 * in which someone reports a problem and a developer goes looking. Each
 * entry is a small flat object; the whole ring is well under a megabyte.
 */
const REQUEST_CAPACITY = 500;

/**
 * How many errors are kept.
 *
 * Smaller than the request ring but retained far longer in practice, because
 * errors are rare. Keeping 200 means a burst does not evict the first
 * occurrence, which is usually the informative one.
 */
const ERROR_CAPACITY = 200;

/**
 * Distinct route patterns tracked for latency percentiles.
 *
 * Capped because the key is derived from the URL. A scanner hitting
 * /api/tickets/<random-uuid> repeatedly would otherwise create an unbounded
 * number of buckets — id segments are normalised out below, which handles
 * the honest case, and this cap handles the hostile one.
 */
const ROUTE_CAPACITY = 200;

/** Latency samples kept per route, for percentiles. */
const SAMPLES_PER_ROUTE = 200;

/** Strings from a request are capped before being stored. */
const MAX_FIELD = 300;

/**
 * A fixed-capacity ring buffer.
 *
 * Written out rather than pulled in as a dependency: it is fifteen lines,
 * and the brief for this codebase is explicit about not adding packages for
 * things this small.
 */
class Ring {
  constructor(capacity) {
    this.capacity = capacity;
    this.items = [];
    this.dropped = 0;
  }

  push(item) {
    this.items.push(item);
    if (this.items.length > this.capacity) {
      this.items.shift();
      this.dropped += 1;
    }
  }

  /** Newest first — the order every one of these screens reads in. */
  toArray() {
    return [...this.items].reverse();
  }

  clear() {
    const had = this.items.length;
    this.items = [];
    this.dropped = 0;
    return had;
  }

  get size() {
    return this.items.length;
  }
}

const requests = new Ring(REQUEST_CAPACITY);
const errors = new Ring(ERROR_CAPACITY);

/** route key -> { count, samples[], errors, statuses: {2xx,3xx,4xx,5xx} } */
const routeStats = new Map();

const counters = {
  total: 0,
  byStatusClass: { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 },
  byMethod: {},
  slow: 0,
  errors: 0,
};

const startedAt = Date.now();

const cap = (value) =>
  typeof value === 'string' && value.length > MAX_FIELD
    ? `${value.slice(0, MAX_FIELD)}…`
    : value;

/**
 * Collapses a concrete URL into a route pattern.
 *
 * `/api/tickets/6f1c…/comments` becomes `/api/tickets/:id/comments`, so one
 * endpoint is one bucket rather than one bucket per ticket. Express knows the
 * real pattern via `req.route`, but it is unset for 404s and for anything
 * that never reached a router — the exact cases a diagnostic tool is opened
 * for — so this derives it from the path instead.
 *
 * UUIDs, numeric ids and the portal's own `SRC-000142` ticket numbers are all
 * recognised. Anything else is left alone: over-normalising would merge
 * genuinely different endpoints and make the percentiles meaningless.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TICKET_NUMBER = /^SRC-\d+$/i;

export const routeKey = (method, path) => {
  /*
   * Query string removed here as well as by the caller.
   *
   * This is not belt-and-braces for its own sake: the route key is the one
   * derived value that is *stored separately* from `path`, so if it were built
   * from the raw input a search term would survive in the bucket name even
   * though the path itself had been cleaned. That is precisely the bug the tests
   * caught, and stripping at the point of derivation is what makes the promise
   * in this file's header ("no query strings") hold regardless of what the
   * caller passes.
   *
   * It also keeps the buckets meaningful: `/api/tickets?search=a` and
   * `/api/tickets?search=b` are one endpoint, and treating them as two would
   * both leak input and destroy the percentiles.
   */
  const normalised = String(path ?? '')
    .split('?')[0]
    .split('/')
    .map((segment) => {
      if (!segment) return segment;
      if (UUID.test(segment)) return ':id';
      if (TICKET_NUMBER.test(segment)) return ':ticketNumber';
      if (/^\d+$/.test(segment)) return ':n';
      return segment;
    })
    .join('/');

  return `${method} ${normalised}`;
};

const statusClass = (status) => `${Math.floor(status / 100)}xx`;

/**
 * Records a completed request.
 *
 * Called from middleware/requestContext.js once the response has finished, so
 * the status and duration are final. Deliberately called for *every* request
 * including the health check, unlike the access log which suppresses those:
 * "is the keep-alive ping actually arriving" is a question the health
 * dashboard is asked, and the ring is bounded either way.
 */
export const recordRequest = (entry) => {
  try {
    const {
      requestId,
      method,
      path,
      status,
      durationMs,
      userId = null,
      role = null,
      ip = null,
    } = entry;

    const key = routeKey(method, path);
    const klass = statusClass(status);

    counters.total += 1;
    counters.byStatusClass[klass] = (counters.byStatusClass[klass] ?? 0) + 1;
    counters.byMethod[method] = (counters.byMethod[method] ?? 0) + 1;
    if (durationMs >= 1_000) counters.slow += 1;

    requests.push({
      requestId,
      method,
      // Query already stripped by the caller; stripped again here so a
      // future caller cannot reintroduce search terms by accident.
      path: cap(String(path ?? '').split('?')[0]),
      route: key,
      status,
      durationMs: Math.round(durationMs),
      userId,
      role,
      // Only the bucket, never the raw address: a diagnostic list read by a
      // developer should not double as a record of where students browse
      // from. The bucket is enough to spot "all of these came from one
      // client".
      ipBucket: ip ? cap(ip) : null,
      at: new Date().toISOString(),
    });

    let stats = routeStats.get(key);
    if (!stats) {
      // Over the cap, keep counting into the aggregate but stop creating
      // buckets. Refusing silently is better than evicting a real route to
      // make room for a scanner's noise.
      if (routeStats.size >= ROUTE_CAPACITY) return;
      stats = { count: 0, errors: 0, samples: [], statuses: {} };
      routeStats.set(key, stats);
    }

    stats.count += 1;
    stats.statuses[klass] = (stats.statuses[klass] ?? 0) + 1;
    if (status >= 500) stats.errors += 1;
    stats.samples.push(Math.round(durationMs));
    if (stats.samples.length > SAMPLES_PER_ROUTE) stats.samples.shift();
  } catch (error) {
    // Never let instrumentation break a response that already succeeded.
    logger.warn('devtelemetry.record_request_failed', { reason: error?.message });
  }
};

/**
 * Records a server-side failure.
 *
 * Called from middleware/errorHandler.js for 5xx responses and for any error
 * it chose to report. The message and stack come from an Error the API
 * produced, not from user input — but the stack is capped and the message is
 * passed through the logger's sanitiser conventions (key-name redaction
 * happens at the logger; here the risk is length, not content).
 *
 * `source` distinguishes a server failure from a browser one. The error
 * boundary reports client crashes through POST /api/client-errors, which lands
 * here too — the DEV console's Global Error Log is more useful when a blank
 * page and a 500 appear in the same list, and the field is what lets a
 * developer tell them apart. A `client` entry is user-supplied and must be read
 * as a claim rather than as evidence, which is why it is labelled rather than
 * silently merged.
 */
export const recordError = (entry) => {
  try {
    const {
      requestId = null,
      method = null,
      path = null,
      status = 500,
      name = 'Error',
      message = '',
      code = null,
      stack = null,
      userId = null,
      role = null,
      source = 'server',
      context = null,
    } = entry;

    counters.errors += 1;

    errors.push({
      id: `${Date.now().toString(36)}-${errors.size}`,
      source,
      requestId,
      method,
      path: cap(String(path ?? '').split('?')[0]),
      status,
      name: cap(String(name)),
      message: cap(message),
      code,
      // Truncated hard. A full stack is tens of kilobytes and the top frames
      // are the ones that identify the fault.
      stack: stack ? String(stack).split('\n').slice(0, 12).join('\n') : null,
      // Free-form extras a client report carries: the route it happened on, the
      // build it happened in, the component stack. Capped and flattened.
      context: context
        ? Object.fromEntries(
            Object.entries(context)
              .slice(0, 12)
              .map(([key, value]) => [key, cap(String(value))])
          )
        : null,
      userId,
      role,
      at: new Date().toISOString(),
    });
  } catch (error) {
    logger.warn('devtelemetry.record_error_failed', { reason: error?.message });
  }
};

/** Percentile of an unsorted sample array. Returns null for an empty set. */
const percentile = (samples, p) => {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[index];
};

/**
 * Recent requests, newest first, with optional narrowing.
 *
 * Filtering happens here rather than in the route so the route stays a thin
 * shell, and so the same predicate is used by Request/Trace ID Search.
 */
export const listRequests = ({
  method,
  status,
  statusClass: klass,
  pathContains,
  requestId,
  userId,
  minDurationMs,
  limit = 100,
} = {}) => {
  const wanted = requests.toArray().filter((entry) => {
    if (method && entry.method !== method) return false;
    if (status && entry.status !== Number(status)) return false;
    if (klass && statusClass(entry.status) !== klass) return false;
    if (requestId && entry.requestId !== requestId) return false;
    if (userId && entry.userId !== userId) return false;
    if (minDurationMs && entry.durationMs < Number(minDurationMs)) return false;
    if (pathContains && !entry.path.toLowerCase().includes(String(pathContains).toLowerCase())) {
      return false;
    }
    return true;
  });

  return {
    entries: wanted.slice(0, Math.min(500, Math.max(1, Number(limit) || 100))),
    matched: wanted.length,
    buffered: requests.size,
    dropped: requests.dropped,
    capacity: REQUEST_CAPACITY,
  };
};

/** Recent errors, newest first. */
export const listErrors = ({ status, pathContains, requestId, search, source, limit = 100 } = {}) => {
  const needle = search ? String(search).toLowerCase() : null;

  const wanted = errors.toArray().filter((entry) => {
    if (status && entry.status !== Number(status)) return false;
    if (requestId && entry.requestId !== requestId) return false;
    if (source && (entry.source ?? 'server') !== source) return false;
    if (pathContains && !String(entry.path).toLowerCase().includes(String(pathContains).toLowerCase())) {
      return false;
    }
    if (needle) {
      const haystack = `${entry.name} ${entry.message} ${entry.code ?? ''}`.toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    return true;
  });

  return {
    entries: wanted.slice(0, Math.min(200, Math.max(1, Number(limit) || 100))),
    matched: wanted.length,
    buffered: errors.size,
    dropped: errors.dropped,
    capacity: ERROR_CAPACITY,
    // Counted over the whole buffer, not the filtered set, so the tabs can show
    // how many of each exist without a second request.
    bySource: errors.toArray().reduce((acc, entry) => {
      const key = entry.source ?? 'server';
      acc[key] = (acc[key] ?? 0) + 1;
      return acc;
    }, {}),
  };
};

/**
 * Per-route latency and error rates, worst first.
 *
 * Sorted by p95 rather than by mean: an endpoint that is usually fast and
 * occasionally terrible is the one users complain about, and a mean hides it.
 */
export const routePerformance = ({ limit = 50 } = {}) =>
  [...routeStats.entries()]
    .map(([key, stats]) => ({
      route: key,
      count: stats.count,
      errors: stats.errors,
      errorRatePct: stats.count ? Math.round((stats.errors / stats.count) * 1000) / 10 : 0,
      p50: percentile(stats.samples, 50),
      p95: percentile(stats.samples, 95),
      p99: percentile(stats.samples, 99),
      max: stats.samples.length ? Math.max(...stats.samples) : null,
      statuses: stats.statuses,
    }))
    .sort((a, b) => (b.p95 ?? 0) - (a.p95 ?? 0))
    .slice(0, Math.min(200, Math.max(1, Number(limit) || 50)));

/** Aggregate request counters since boot. */
export const trafficSummary = () => ({
  since: new Date(startedAt).toISOString(),
  total: counters.total,
  byStatusClass: { ...counters.byStatusClass },
  byMethod: { ...counters.byMethod },
  slowRequests: counters.slow,
  serverErrors: counters.errors,
  errorRatePct: counters.total
    ? Math.round((counters.byStatusClass['5xx'] / counters.total) * 1000) / 10
    : 0,
  buffers: {
    requests: { size: requests.size, capacity: REQUEST_CAPACITY, dropped: requests.dropped },
    errors: { size: errors.size, capacity: ERROR_CAPACITY, dropped: errors.dropped },
    routes: { size: routeStats.size, capacity: ROUTE_CAPACITY },
  },
});

/**
 * Everything recorded under one request id.
 *
 * This is Request/Trace ID Search's server-side half: the access record and
 * any errors. The route adds the audit rows, which live in the database and
 * therefore outlive this buffer.
 */
export const traceById = (requestId) => ({
  requestId,
  requests: requests.toArray().filter((entry) => entry.requestId === requestId),
  errors: errors.toArray().filter((entry) => entry.requestId === requestId),
});

/**
 * Empties a buffer.
 *
 * A mutation, so the route behind it requires confirmation and writes an
 * audit row. Clearing diagnostics is not destructive to portal data, but it
 * destroys evidence someone else may be mid-way through reading, which is
 * enough to warrant both.
 */
export const clearTelemetry = (target) => {
  if (target === 'requests') return { cleared: requests.clear(), target };
  if (target === 'errors') return { cleared: errors.clear(), target };
  if (target === 'routes') {
    const had = routeStats.size;
    routeStats.clear();
    return { cleared: had, target };
  }

  const cleared = requests.clear() + errors.clear() + routeStats.size;
  routeStats.clear();
  return { cleared, target: 'all' };
};

// ------------------------------------------------------------
// Event loop lag
// ------------------------------------------------------------

/**
 * Event loop lag samples.
 *
 * The single most useful number for "the API feels slow but the database is
 * fine". A setTimeout scheduled for 1000ms that fires at 1400ms means 400ms
 * of the loop was blocked — by regex compilation, a large JSON serialisation,
 * or a synchronous crypto call.
 *
 * Sampled with a plain timer rather than `perf_hooks.monitorEventLoopDelay`
 * because the histogram version keeps a native resource alive for the
 * lifetime of the process and reports in nanoseconds with a resolution
 * argument nobody will tune. One number per second is enough to see a stall.
 */
const LAG_INTERVAL_MS = 1_000;
const LAG_SAMPLES = 120; // two minutes of history

const lagSamples = [];
let lagTimer = null;

const sampleLag = () => {
  const expected = Date.now() + LAG_INTERVAL_MS;
  lagTimer = setTimeout(() => {
    const lag = Math.max(0, Date.now() - expected);
    lagSamples.push(lag);
    if (lagSamples.length > LAG_SAMPLES) lagSamples.shift();
    sampleLag();
  }, LAG_INTERVAL_MS);

  // unref so this timer can never be the reason the process refuses to exit
  // — a diagnostic sampler must not keep a container alive through SIGTERM.
  lagTimer.unref?.();
};

/** Starts the sampler. Idempotent; called once from server.js. */
export const startEventLoopSampler = () => {
  if (lagTimer) return;
  sampleLag();
};

/** Stops the sampler. Exists for tests, which must not leave a timer behind. */
export const stopEventLoopSampler = () => {
  if (!lagTimer) return;
  clearTimeout(lagTimer);
  lagTimer = null;
};

export const eventLoopLag = () => ({
  intervalMs: LAG_INTERVAL_MS,
  samples: lagSamples.length,
  currentMs: lagSamples.at(-1) ?? null,
  p50Ms: percentile(lagSamples, 50),
  p95Ms: percentile(lagSamples, 95),
  maxMs: lagSamples.length ? Math.max(...lagSamples) : null,
  // A running process with no samples yet is not the same as a healthy one
  // with zero lag, and the profiler screen says so rather than showing 0ms.
  sampling: Boolean(lagTimer),
});

/** Exported for the tests. */
export const __testing = {
  Ring,
  percentile,
  REQUEST_CAPACITY,
  ERROR_CAPACITY,
  ROUTE_CAPACITY,
  reset: () => {
    requests.clear();
    errors.clear();
    routeStats.clear();
    counters.total = 0;
    counters.errors = 0;
    counters.slow = 0;
    counters.byStatusClass = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 };
    counters.byMethod = {};
  },
};
