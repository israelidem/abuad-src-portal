/**
 * Observability and cost thresholds.
 *
 * Phase 11 of the Cloudflare migration.
 *
 * ## The problem this exists to solve
 *
 * The audit could not model growth from measurements, because none were ever
 * recorded. Every traffic figure in `CLOUDFLARE_MIGRATION_AUDIT.md` is a model
 * derived from per-page request counts read out of the source, and
 * `LOAD_TESTING.md:5-8` states plainly that no load test has been run at any
 * concurrency level. There is no analytics vendor in the product and no
 * first-party telemetry that outlives a process restart.
 *
 * So the goal here is not dashboards. It is that **the next person to ask "is this
 * growing?" has an answer that is not arithmetic.**
 *
 * ## Why Analytics Engine rather than the existing in-memory rings
 *
 * `services/devTelemetry.js` holds a 500-entry request ring, a 200-entry error ring
 * and per-route percentiles — all in process memory. In a Worker there are many
 * short-lived isolates, so a per-isolate ring shows a random 1/N sample of traffic
 * and reports it as if it were the whole picture. That is worse than no data,
 * because it looks like data.
 *
 * Analytics Engine is designed for exactly this shape: high-cardinality write-only
 * data points, queried later with SQL. Writes are non-blocking and do not count
 * against the subrequest limit.
 *
 * ## What is deliberately NOT instrumented
 *
 * Anything per-student. No user ids, no email addresses, no ticket contents, no
 * search terms. `ErrorBoundary.jsx:69-71` already excludes the query string from
 * crash reports because it can carry a student's search term, and that judgement
 * applies here too. Blobs below carry route templates and outcomes, never
 * identities.
 */

/**
 * Cost and usage thresholds.
 *
 * The brief asks for `Service / Metric / Expected Range / Warning / Critical /
 * Action`. Expected ranges come from the Scenario C model in the audit (10,000
 * registered students, ~5,000 monthly active) and every one of them should be
 * replaced by a measurement once there is a month of real data — which is the point
 * of recording it.
 *
 * Warning is set where something has changed and is worth understanding. Critical is
 * set where an included allowance is genuinely at risk, not merely approached.
 *
 * @type {Array<{
 *   service: string, metric: string, expected: string,
 *   warning: number|string, critical: number|string, action: string, unit: string
 * }>}
 */
export const THRESHOLDS = [
  /* ---------------- Cloudflare ---------------- */
  {
    service: 'Workers',
    metric: 'requests / month',
    unit: 'requests',
    expected: '4.5M–6.1M',
    warning: 8_000_000,
    critical: 10_000_000,
    action:
      'Included allowance is 10M. Before paying $0.30/M, check the notification ' +
      'bell is rendering once rather than twice — polling is ~35% of all traffic ' +
      'and was doubled by a CSS-only responsive mount.',
  },
  {
    service: 'Workers',
    metric: 'CPU ms / month',
    unit: 'cpu-ms',
    expected: '22M–30M',
    warning: 27_000_000,
    critical: 30_000_000,
    action:
      'Included allowance is 30M. The likely cause of a jump is the moderation ' +
      'regex warm-up: 1,965ms per cold isolate to compile 400 terms. Replacing the ' +
      'per-term regex with a trie matcher removes it.',
  },
  {
    service: 'Workers',
    metric: 'p95 CPU per request',
    unit: 'ms',
    expected: '3–8',
    warning: 15,
    critical: 30,
    action:
      'The one figure in the cost model that is an estimate rather than a ' +
      'measurement. If it lands above 15ms the monthly CPU projection is wrong and ' +
      'should be recomputed before anything else is tuned.',
  },
  {
    service: 'Durable Objects',
    metric: 'requests / month',
    unit: 'requests',
    expected: '1.0M–1.3M',
    warning: 3_000_000,
    critical: 8_000_000,
    action:
      'Only the purpose-specific limiters should reach the DO; the generic backstop ' +
      'belongs to the WAF rule and the native binding. A jump means the layering ' +
      'has collapsed and every request is being counted.',
  },
  {
    service: 'Durable Objects',
    metric: 'GB-s / month',
    unit: 'gb-s',
    expected: '< 5,000',
    warning: 200_000,
    critical: 400_000,
    action:
      'Included allowance is 400,000. This should be negligible because the rate ' +
      'limiter is hibernation-eligible immediately after each check. A large number ' +
      'means something added an alarm or a WebSocket and is now billed for wall time.',
  },
  {
    service: 'R2',
    metric: 'stored bytes',
    unit: 'GB',
    expected: '0.5–6.5 in year one',
    warning: 9,
    critical: 50,
    action:
      'Free allowance is 10 GB-month, then $0.015/GB. Growth is ~540 MB/month at ' +
      '1,800 uploads. A sharp rise means either an upload loop or orphans — run the ' +
      'weekly sweep report before adding storage.',
  },
  {
    service: 'R2',
    metric: 'Class A operations / month',
    unit: 'operations',
    expected: '~1,800',
    warning: 500_000,
    critical: 1_000_000,
    action:
      'Writes. One per upload, so this should track ticket volume closely. A number ' +
      'far above it means the confirm step is retrying or something is re-uploading.',
  },
  {
    service: 'Images',
    metric: 'unique transformations / month',
    unit: 'transformations',
    expected: '3,000–6,000',
    warning: 4_500,
    critical: 5_000,
    action:
      'Free allowance is 5,000, then $0.50/1,000 — trivial in money but the ' +
      'transformation API returns error 9422 when exceeded. The delivery route must ' +
      'carry an `onerror` fallback to the original so a busy month degrades to an ' +
      'unoptimised image rather than a broken one.',
  },
  {
    service: 'Queues',
    metric: 'operations / month',
    unit: 'operations',
    expected: '~2,400',
    warning: 500_000,
    critical: 1_000_000,
    action:
      '200 messages per broadcast x 3 operations x ~4 broadcasts. Anything near the ' +
      'included million means a retry loop — check the dead-letter queue depth first.',
  },
  {
    service: 'Queues',
    metric: 'dead-letter queue depth',
    unit: 'messages',
    expected: '0',
    warning: 1,
    critical: 50,
    action:
      'Any non-zero value is a notification nobody received. Warning at 1 ' +
      'deliberately: the bell is the source of truth so a lost push is degraded ' +
      'rather than broken, but a DLQ that is quietly non-empty is how that stops ' +
      'being true.',
  },
  {
    service: 'Workers KV',
    metric: 'writes / month',
    unit: 'writes',
    expected: '< 10,000',
    warning: 200_000,
    critical: 1_000_000,
    action:
      'KV writes are $5.00/M — the most expensive per-operation price in the ' +
      'catalogue. KV is used for one thing here: the JWKS cache. A large number ' +
      'means something started using it as a general store, which at 4.5M requests ' +
      'would cost more than the rest of the architecture combined.',
  },

  /* ---------------- Supabase ---------------- */
  {
    service: 'Supabase',
    metric: 'database size',
    unit: 'MB',
    expected: '50–450 in year one',
    warning: 400,
    critical: 500,
    action:
      'THE most important number here. 500 MB is the free-tier limit and crossing ' +
      'it is the $25/month decision. Before upgrading, confirm notification ' +
      'retention is actually running — announcement broadcast rows were 120 MB of ' +
      'the ~450 MB annual growth.',
  },
  {
    service: 'Supabase',
    metric: 'notifications row count',
    unit: 'rows',
    expected: '< 100,000 steady state',
    warning: 250_000,
    critical: 750_000,
    action:
      'The leading indicator for the row above, and it moves first. With 14/30-day ' +
      'retention this should plateau. A monotonic rise means the prune job is not ' +
      'running — check pg_cron before anything else.',
  },
  {
    service: 'Supabase',
    metric: 'egress / month',
    unit: 'GB',
    expected: '5–15',
    warning: 4,
    critical: 5,
    action:
      'Free allowance is 5 GB, which the model already exceeds — this is the second ' +
      'trigger for Pro alongside database size. Hyperdrive query caching on the ' +
      'read-mostly queries (app_settings, departments, moderation_words) is the ' +
      'cheapest reduction.',
  },
  {
    service: 'Supabase',
    metric: 'Auth monthly active users',
    unit: 'users',
    expected: '~7,000',
    warning: 40_000,
    critical: 50_000,
    action:
      'Free allowance is 50,000 — 14% utilised at 10,000 students. This is here to ' +
      'be *ruled out* as a cost driver rather than watched, and it is the evidence ' +
      'for keeping authentication on Supabase.',
  },
  {
    service: 'Supabase',
    metric: 'database CPU at peak',
    unit: '%',
    expected: 'UNKNOWN — never measured',
    warning: 60,
    critical: 85,
    action:
      'The single largest gap in the whole model. The audit identifies the database ' +
      'as the only real scaling ceiling and could not measure it. Record this before ' +
      'trusting any concurrency claim, including the audit\u2019s own.',
  },

  /* ---------------- Correctness, not cost ---------------- */
  {
    service: 'Auth',
    metric: 'auth.shadow_disagreement / day',
    unit: 'events',
    expected: '0',
    warning: 1,
    critical: 10,
    action:
      'Local JWT verification disagreeing with Supabase. Warning at 1 because the ' +
      'gate for switching SUPABASE_JWT_MODE to `local` is zero, not "few". A ' +
      '`subject_mismatch` at any volume is a stop-everything event.',
  },
  {
    service: 'API',
    metric: '5xx rate',
    unit: '%',
    expected: '< 0.1',
    warning: 0.5,
    critical: 2,
    action: 'Check the error ring and the trace for a shared requestId before scaling anything.',
  },
  {
    service: 'API',
    metric: '429 rate',
    unit: '%',
    expected: '< 0.5',
    warning: 2,
    critical: 5,
    action:
      'A rise is either abuse or a limit set too low. Identify which limiter is ' +
      'firing from the `ratelimit.exceeded` log line — it names the limiter — before ' +
      'raising anything.',
  },
];

/** Thresholds grouped by service, for a dashboard or a report. */
export const thresholdsByService = () => {
  const grouped = new Map();
  for (const t of THRESHOLDS) {
    if (!grouped.has(t.service)) grouped.set(t.service, []);
    grouped.get(t.service).push(t);
  }
  return grouped;
};

/**
 * Classifies an observed value.
 *
 * `>=` on both bounds, deliberately: a threshold of 500 MB against a free limit of
 * 500 MB must fire *at* 500, not above it. Off-by-one here means the alert arrives
 * after the thing it was meant to prevent.
 */
export const classify = (value, { warning, critical }) => {
  if (typeof warning !== 'number' || typeof critical !== 'number') return 'unknown';
  if (value >= critical) return 'critical';
  if (value >= warning) return 'warning';
  return 'ok';
};

/**
 * Evaluates a set of observations against the table.
 *
 * @param observations `{ 'Service|metric': number }`
 * @returns `{ ok, warning, critical, unmatched }`
 */
export const evaluate = (observations) => {
  const result = { ok: [], warning: [], critical: [], unmatched: [] };

  for (const [key, value] of Object.entries(observations)) {
    const [service, metric] = key.split('|');
    const threshold = THRESHOLDS.find((t) => t.service === service && t.metric === metric);

    if (!threshold) {
      // Reported rather than ignored: an observation nobody has a threshold for is
      // a metric being collected for no reason, or a threshold that was renamed.
      result.unmatched.push(key);
      continue;
    }

    const verdict = classify(value, threshold);
    if (verdict === 'unknown') result.unmatched.push(key);
    else result[verdict].push({ ...threshold, value });
  }

  return result;
};

/**
 * Writes one request data point to Analytics Engine.
 *
 * Analytics Engine indexes on ONE field and stores the rest as unindexed blobs and
 * doubles. `route` is chosen as the index because every question worth asking starts
 * with "which endpoint" — slowest, most errors, most traffic. Indexing on status or
 * method instead would make those queries scan everything.
 *
 * The route TEMPLATE, never the resolved path: `/api/tickets/:id` rather than
 * `/api/tickets/<uuid>`. A resolved path makes the index unbounded, which is both
 * expensive and useless for aggregation.
 *
 * A no-op when the binding is absent, so this can be called unconditionally from
 * code that also runs on Express.
 */
export const recordRequest = (analytics, { route, method, status, cpuMs, durationMs, outcome }) => {
  if (!analytics?.writeDataPoint) return;

  analytics.writeDataPoint({
    indexes: [route ?? 'unknown'],
    blobs: [method ?? '', String(status ?? 0), outcome ?? ''],
    doubles: [Number(cpuMs) || 0, Number(durationMs) || 0, status >= 500 ? 1 : 0],
  });
};

/**
 * Writes a daily usage snapshot.
 *
 * Indexed on the metric name so a single query returns one metric's whole history —
 * which is the shape of the question this exists to answer: not "how big is the
 * database" but "is it growing, and how fast".
 */
export const recordUsage = (analytics, { metric, value, unit }) => {
  if (!analytics?.writeDataPoint) return;

  analytics.writeDataPoint({
    indexes: [metric],
    blobs: [unit ?? ''],
    doubles: [Number(value) || 0],
  });
};
