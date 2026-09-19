/**
 * Cloudflare Worker entry point — SCAFFOLDING, NOT A COMPLETED PORT.
 *
 * Phase 10 of the migration.
 *
 * ## Read this before assuming the port is done
 *
 * This file wires up the three Worker handlers (`fetch`, `scheduled`, `queue`) and
 * the bindings they need. It does **not** contain 135 ported endpoints, and it
 * deliberately does not pretend to.
 *
 * The brief says "do not blindly rewrite" the API surface, and porting 135 handlers
 * without the ability to deploy or run the response-contract harness against the
 * result would be exactly that. What is here is the harness the port plugs into,
 * plus the parts that could be built and tested without a Cloudflare account:
 *
 *   done and tested          the rate limiter (Durable Object), the schedule
 *                            dispatcher, the push queue producer/consumer, local
 *                            JWT verification, cost thresholds, telemetry writers
 *   scaffolded here          the three handlers, binding wiring, the adapter that
 *                            lets Express routers be reached from a Worker
 *   NOT done                 the Hono rewrite of the routers, the Prisma 7 upgrade
 *                            that must precede it, and every job handler body
 *
 * Each `TODO(phase-10)` below marks a real gap rather than a nicety, and each says
 * what blocks it.
 *
 * ## Why the routers are not simply imported
 *
 * `src/app.js` exports a working Express application, and there are shims that run
 * Express inside a Worker. That was rejected: the shims emulate Node's
 * `http.IncomingMessage`, which means shipping a compatibility layer into the
 * bundle whose size is the reason the AWS SDK was hand-rolled away. It also keeps
 * every Express middleware — including `express-rate-limit`'s in-process store,
 * which is the thing the Durable Object exists to replace.
 *
 * The port is a Hono rewrite of the route *handlers*, keeping the services
 * underneath. `src/app.js` exists so the two can be diffed endpoint by endpoint
 * with the contract harness, not so it can be smuggled into a Worker whole.
 */

import { LIMITERS } from '../src/config/rateLimitPolicy.js';
import { counterKey } from '../src/config/rateLimitPolicy.js';
import { SCHEDULE, jobsFor, runJobs } from './schedule.js';
import { createQueueHandler } from './pushQueue.js';
import { recordRequest, recordUsage } from './observability.js';

export { RateLimiter } from './rateLimiterDurableObject.js';

/**
 * Asks the rate limiter whether a request may proceed.
 *
 * Addressed by `idFromName(counterKey(...))`, so each (limiter, identity) pair gets
 * its own Durable Object instance. That is the sharding decision: a single global
 * counter object would serialise every rate-limit check in the portal through one
 * thread and become the bottleneck it exists to prevent.
 *
 * **Fails OPEN on an infrastructure error, and that is a deliberate trade.** If the
 * Durable Object is unreachable, the choice is between refusing every request
 * (a total outage caused by the rate limiter) and allowing them through unmetered
 * for the duration. A rate limiter is a mitigation, not a correctness control — the
 * authorisation checks are elsewhere and unaffected — so an outage of the mitigation
 * must not become an outage of the portal. The WAF rule in front is still enforcing
 * a volumetric ceiling, so failing open here is not failing unprotected.
 *
 * The opposite decision would be right for something like a payment idempotency
 * check. It is not right for this.
 */
export const checkRateLimit = async (env, limiterName, identity, log = console) => {
  const policy = LIMITERS[limiterName];
  if (!policy) {
    // A typo in a limiter name must not silently remove a rate limit.
    log.error?.('ratelimit.unknown_limiter', { limiterName });
    return { allowed: true, degraded: true, reason: 'unknown limiter' };
  }

  try {
    const id = env.RATE_LIMITER.idFromName(counterKey(policy.name, identity));
    const stub = env.RATE_LIMITER.get(id);

    const response = await stub.fetch('https://rate-limiter/check', {
      method: 'POST',
      body: JSON.stringify({ limiter: policy.name, identity }),
    });

    if (!response.ok) throw new Error(`durable object returned ${response.status}`);
    return await response.json();
  } catch (err) {
    log.error?.('ratelimit.unavailable', { limiter: policy.name, message: err.message });
    return { allowed: true, degraded: true, reason: err.message };
  }
};

/**
 * The HTTP handler.
 *
 * TODO(phase-10): replace this with the Hono app once the routers are ported.
 * Blocked on the Prisma 5 -> 7 upgrade (audit blocker B1), which the brief requires
 * to land on the existing infrastructure first so the ORM change and the platform
 * change are never debugged together.
 *
 * Until then this answers `/health` only — enough to prove the deployment,
 * the bindings and the Hyperdrive connection without claiming anything else works.
 */
const handleFetch = async (request, env, ctx) => {
  const url = new URL(request.url);
  const started = Date.now();

  let response;

  if (url.pathname === '/health') {
    response = await handleHealth(env);
  } else {
    /*
     * 501, not 404.
     *
     * A 404 would be indistinguishable from a route that genuinely does not exist,
     * and during a phased cutover the difference matters: a proxy in front routes
     * ported prefixes here and leaves the rest on Render. If this Worker starts
     * answering 404 for an unported path, the proxy config is wrong and the symptom
     * looks like a deleted endpoint.
     */
    response = Response.json(
      {
        error: 'Not migrated to Workers yet.',
        path: url.pathname,
        hint: 'This endpoint is still served by the Express deployment. See MIGRATION_PHASE_LOG.md Phase 10.',
      },
      { status: 501 }
    );
  }

  /*
   * Telemetry is written with waitUntil so it never delays the response, and the
   * route recorded is a template rather than the resolved path — a resolved path
   * makes the Analytics Engine index unbounded and useless for aggregation.
   */
  ctx.waitUntil(
    Promise.resolve(
      recordRequest(env.REQUEST_ANALYTICS, {
        route: url.pathname === '/health' ? '/health' : 'unmigrated',
        method: request.method,
        status: response.status,
        durationMs: Date.now() - started,
        outcome: response.status < 400 ? 'ok' : 'error',
      })
    )
  );

  return response;
};

/**
 * Health check, and the first real proof that the bindings work.
 *
 * Reports each binding separately rather than one boolean. A single "ok" would make
 * a missing KV namespace and an unreachable database look identical, and those need
 * different responses — one is a config error, the other is an incident.
 */
const handleHealth = async (env) => {
  const bindings = {
    hyperdrive: Boolean(env.HYPERDRIVE?.connectionString),
    r2: Boolean(env.ATTACHMENTS),
    kv: Boolean(env.JWKS_CACHE),
    rateLimiter: Boolean(env.RATE_LIMITER),
    pushQueue: Boolean(env.PUSH_QUEUE),
    analytics: Boolean(env.REQUEST_ANALYTICS),
  };

  const missing = Object.entries(bindings)
    .filter(([, present]) => !present)
    .map(([name]) => name);

  /*
   * TODO(phase-10): add `SELECT 1` through Hyperdrive, matching what
   * src/app.js:/health does today. Needs the Prisma driver adapter, so it lands
   * with the ORM upgrade — and it is the check that actually answers whether
   * Hyperdrive works, which is Phase 4's open question.
   */
  return Response.json(
    {
      status: missing.length === 0 ? 'ok' : 'degraded',
      bindings,
      missing,
      db: 'not-checked-yet',
      note: 'Scaffolding. Endpoints are not ported; see MIGRATION_PHASE_LOG.md Phase 10.',
      timestamp: new Date().toISOString(),
    },
    { status: missing.length === 0 ? 200 : 503 }
  );
};

/**
 * The scheduled handler.
 *
 * Dispatches on `event.cron` rather than running everything, so nine jobs on nine
 * expressions do not contend for the same database connections.
 *
 * TODO(phase-10): every handler below is a stub that reports itself unimplemented.
 * They are listed rather than omitted so the schedule and the dispatcher stay in
 * step — `tests/scheduledAndQueue.test.mjs` asserts a scheduled name with no
 * handler is a *failure* rather than a silent no-op, which is the property that
 * makes "retention has not run for three months" discoverable on the first
 * invocation instead of when the database fills.
 */
const notImplemented = (job) => async () => ({
  job,
  status: 'not-implemented',
  blockedOn: 'Prisma 7 driver adapter (audit blocker B1)',
});

const JOB_HANDLERS = {
  /*
   * The one exception. This needs no ORM — it is a bare query whose only purpose is
   * to stop a Supabase free project auto-pausing after 7 days idle. It is
   * implemented first because .github/workflows/keepalive.yml cannot be deleted
   * until something else is doing this, and GitHub disables scheduled workflows
   * after 60 days without a commit.
   *
   * TODO(phase-10): issue the query once the driver adapter is available. Until
   * then this reports honestly rather than logging a success it did not achieve.
   */
  'keep-supabase-awake': async (env) => ({
    job: 'keep-supabase-awake',
    status: env.HYPERDRIVE ? 'not-implemented' : 'no-binding',
    blockedOn: 'Prisma 7 driver adapter (audit blocker B1)',
    warning: 'Do NOT delete .github/workflows/keepalive.yml until this returns ok.',
  }),

  'prune-notifications': notImplemented('prune-notifications'),
  'sweep-orphaned-objects': notImplemented('sweep-orphaned-objects'),
  'archive-audit-logs': notImplemented('archive-audit-logs'),
  'detect-sla-breaches': notImplemented('detect-sla-breaches'),
  'close-expired-polls': notImplemented('close-expired-polls'),
  'report-counter-drift': notImplemented('report-counter-drift'),
  'prune-dead-subscriptions': notImplemented('prune-dead-subscriptions'),
  'snapshot-usage': notImplemented('snapshot-usage'),
};

const handleScheduled = async (event, env, ctx) => {
  const jobs = jobsFor(event.cron);

  if (jobs.length === 0) {
    /*
     * An expression in wrangler.jsonc that no job claims. Logged as an error
     * because the alternative is a cron firing into nothing, forever, with no
     * symptom — which is indistinguishable from the job silently failing.
     */
    console.error('cron.unclaimed_expression', {
      cron: event.cron,
      known: SCHEDULE.map((e) => e.cron),
    });
    return;
  }

  const outcome = await runJobs(jobs, JOB_HANDLERS, env, console);

  ctx.waitUntil(
    Promise.resolve(
      recordUsage(env.USAGE_ANALYTICS, {
        metric: 'cron.jobs_failed',
        value: outcome.failed.length,
        unit: 'jobs',
      })
    )
  );

  if (outcome.failed.length > 0) {
    // Surfaced so Cloudflare's observability records the invocation as failed,
    // while runJobs has already isolated each job so one failure did not abandon
    // the others.
    throw new Error(`scheduled jobs failed: ${outcome.failed.join(', ')}`);
  }
};

/**
 * The queue consumer.
 *
 * TODO(phase-10): supply the real `send` (Web Crypto VAPID + RFC 8291 aes128gcm,
 * audit blocker B2) and `deleteSubscriptions`. The batching, retry-only-the-failures
 * and dead-endpoint-pruning logic is implemented and tested in worker/pushQueue.js;
 * what is missing is the outbound push itself.
 */
const handleQueue = createQueueHandler({
  send: async () => {
    throw new Error('web push not implemented yet — audit blocker B2');
  },
  deleteSubscriptions: async () => {
    throw new Error('subscription pruning not implemented yet');
  },
});

export default {
  fetch: handleFetch,
  scheduled: handleScheduled,
  queue: handleQueue,
};
