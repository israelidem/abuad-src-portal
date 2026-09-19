/**
 * Scheduled work and the push fan-out queue.
 *
 * Phase 9. These two modules replace things the portal does not have at all — a
 * scheduler, and a durable broadcast — so the tests are about the properties that
 * make them safe rather than about preserving existing behaviour.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SCHEDULE, CRON_EXPRESSIONS, jobsFor, runJobs } from '../worker/schedule.js';
import {
  CHUNK_SIZE,
  buildBatches,
  classifyDelivery,
  processBatch,
} from '../worker/pushQueue.js';

const HERE = dirname(fileURLToPath(import.meta.url));

describe('the schedule', () => {
  it('covers the nine jobs the audit found missing', () => {
    assert.equal(SCHEDULE.length, 9);
  });

  it('gives every job a reason, not just a time', () => {
    for (const entry of SCHEDULE) {
      assert.ok(entry.job, 'missing job name');
      assert.match(entry.cron, /^[\d*/,\- ]+$/, `${entry.job}: cron looks wrong`);
      // A scheduled job nobody can explain is one nobody can safely change.
      assert.ok(entry.why?.length > 60, `${entry.job}: needs a recorded reason`);
    }
  });

  it('has no duplicate job names', () => {
    const names = SCHEDULE.map((e) => e.job);
    assert.equal(new Set(names).size, names.length);
  });

  /**
   * Two jobs on the same expression run in the same invocation and contend for the
   * same database connections — against the instance that is also serving students.
   * The retention delete alone can touch hundreds of thousands of rows.
   */
  it('staggers every job onto its own expression', () => {
    assert.equal(
      CRON_EXPRESSIONS.length,
      SCHEDULE.length,
      'two jobs share a cron expression and will contend for connections'
    );
  });

  it('dispatches on the exact expression Cloudflare delivers', () => {
    for (const entry of SCHEDULE) {
      assert.deepEqual(jobsFor(entry.cron), [entry.job]);
    }
  });

  it('returns nothing for an unknown expression', () => {
    // Which is why runJobs treats an empty job list as worth reporting: a typo in
    // wrangler.jsonc would otherwise silently run nothing forever.
    assert.deepEqual(jobsFor('0 0 * * *'), []);
  });

  /**
   * The keep-alive is the one job whose absence is an outage rather than a slow
   * degradation: a Supabase free project auto-pauses after 7 days idle, and today
   * the GitHub cron is the only thing preventing it.
   */
  it('includes the Supabase keep-alive', () => {
    const keepAlive = SCHEDULE.find((e) => e.job === 'keep-supabase-awake');
    assert.ok(keepAlive, 'the keep-alive must exist before keepalive.yml is deleted');
    assert.match(keepAlive.why, /keepalive\.yml/, 'must name the workflow it replaces');
  });

  /**
   * Two jobs are deliberately report-only. Auto-repairing counter drift hides the
   * bug that caused it — which is exactly how the poll double-count survived for
   * months.
   */
  it('keeps the destructive-adjacent jobs report-only', () => {
    for (const job of ['sweep-orphaned-objects', 'report-counter-drift']) {
      const entry = SCHEDULE.find((e) => e.job === job);
      assert.ok(entry, `${job} missing`);
      assert.match(entry.why, /REPORT ONLY/, `${job} must be report-only`);
    }
  });
});

describe('the deployed config matches the dispatcher', () => {
  /**
   * Two places declare the schedule: `worker/schedule.js` dispatches on it and
   * `worker/wrangler.jsonc` tells Cloudflare when to fire. If they disagree the
   * failure is silent in the worst direction — an expression in the config that no
   * job claims fires into nothing forever, which is indistinguishable from the job
   * failing.
   *
   * The config is read and compared rather than generated, because wrangler needs a
   * literal file and a generated one would be a build step to forget.
   */
  const readCrons = async () => {
    const raw = await readFile(resolve(HERE, '..', 'worker', 'wrangler.jsonc'), 'utf8');

    // JSONC: strip block comments, then line comments, before parsing.
    const json = raw
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((line) => line.replace(/(^|\s)\/\/.*$/, ''))
      .join('\n');

    return JSON.parse(json).triggers.crons;
  };

  it('declares exactly the expressions the dispatcher knows', async () => {
    const configured = [...(await readCrons())].sort();
    assert.deepEqual(
      configured,
      CRON_EXPRESSIONS,
      'wrangler.jsonc and worker/schedule.js declare different cron expressions'
    );
  });

  it('claims every configured expression with a job', async () => {
    for (const cron of await readCrons()) {
      assert.ok(
        jobsFor(cron).length > 0,
        `${cron} is configured in wrangler.jsonc but no job claims it — it would fire into nothing`
      );
    }
  });

  /**
   * Staging deliberately has no cron triggers. Retention and purges against a
   * staging database are pointless, and a staging Worker accidentally pointed at
   * the production database would then be deleting production rows on a schedule.
   */
  it('runs no scheduled jobs in staging', async () => {
    const raw = await readFile(resolve(HERE, '..', 'worker', 'wrangler.jsonc'), 'utf8');
    const json = raw
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((line) => line.replace(/(^|\s)\/\/.*$/, ''))
      .join('\n');

    assert.deepEqual(JSON.parse(json).env.staging.triggers.crons, []);
  });
});

describe('runJobs', () => {
  const silent = { info: () => {}, warn: () => {}, error: () => {} };

  it('runs each job and collects results', async () => {
    const handlers = {
      a: async () => 'ra',
      b: async () => 'rb',
    };
    const out = await runJobs(['a', 'b'], handlers, {}, silent);

    assert.equal(out.ran, 2);
    assert.deepEqual(out.failed, []);
    assert.deepEqual(out.results, { a: 'ra', b: 'rb' });
  });

  /**
   * The property that matters most. A throw would abandon every job after it in the
   * same invocation, so a failed orphan sweep would silently stop the SLA check
   * from ever running.
   */
  it('isolates a failure so later jobs still run', async () => {
    const ran = [];
    const handlers = {
      first: async () => {
        ran.push('first');
      },
      boom: async () => {
        throw new Error('storage unreachable');
      },
      last: async () => {
        ran.push('last');
      },
    };

    const out = await runJobs(['first', 'boom', 'last'], handlers, {}, silent);

    assert.deepEqual(ran, ['first', 'last'], 'a failure must not abandon later jobs');
    assert.deepEqual(out.failed, ['boom']);
    assert.equal(out.results.boom.error, 'storage unreachable');
  });

  /**
   * A scheduled name with no handler is a configuration error. Treating it as a
   * no-op is how "retention has not run for three months" gets discovered when the
   * database fills rather than on the first invocation.
   */
  it('reports a missing handler as a failure rather than skipping it', async () => {
    const out = await runJobs(['ghost'], {}, {}, silent);
    assert.deepEqual(out.failed, ['ghost']);
  });

  it('logs a duration for every job', async () => {
    const lines = [];
    const log = { info: (e, c) => lines.push([e, c]), warn: () => {}, error: () => {} };

    await runJobs(['a'], { a: async () => null }, {}, log);

    const done = lines.find(([e]) => e === 'cron.job_done');
    assert.ok(done, 'a job with no recorded duration cannot be tuned');
    assert.equal(typeof done[1].ms, 'number');
  });
});

describe('buildBatches', () => {
  const subs = (n) => Array.from({ length: n }, (_, i) => ({ endpoint: `https://push/${i}` }));

  it('chunks recipients at 50', () => {
    const batches = buildBatches(subs(120), { announcementId: 'a1' });
    assert.equal(batches.length, 3);
    assert.equal(batches[0].subscriptions.length, 50);
    assert.equal(batches[2].subscriptions.length, 20);
  });

  it('numbers batches and records the total', () => {
    const batches = buildBatches(subs(120), { announcementId: 'a1' });
    assert.deepEqual(batches.map((b) => b.batch), [0, 1, 2]);
    for (const b of batches) assert.equal(b.totalBatches, 3);
  });

  it('produces nothing for no recipients', () => {
    assert.deepEqual(buildBatches([], { announcementId: 'a1' }), []);
  });

  /**
   * 200 messages for a 10,000-student broadcast, x3 billed operations x4 broadcasts
   * a month = 2,400 against 1,000,000 included. The cost claim in the audit is
   * arithmetic, so it is asserted.
   */
  it('keeps a full-scale broadcast inside the free tier', () => {
    const batches = buildBatches(subs(10_000), { announcementId: 'a1' });
    assert.equal(batches.length, 200);
    assert.ok(batches.length * 3 * 4 < 1_000_000);
  });

  it('carries the announcement id on every message', () => {
    for (const b of buildBatches(subs(60), { announcementId: 'a1' })) {
      assert.equal(b.announcementId, 'a1');
    }
  });

  it('defaults to the documented chunk size', () => {
    assert.equal(CHUNK_SIZE, 50);
    assert.equal(buildBatches(subs(50), {}).length, 1);
    assert.equal(buildBatches(subs(51), {}).length, 2);
  });
});

describe('classifyDelivery', () => {
  it('treats 2xx as delivered', () => {
    for (const status of [200, 201, 204]) assert.equal(classifyDelivery(status), 'delivered');
  });

  /**
   * 404 and 410 mean the subscription is dead. Retrying is an infinite loop with a
   * guaranteed outcome, which is why they are separated from every other failure.
   */
  it('treats 404 and 410 as gone, not retryable', () => {
    assert.equal(classifyDelivery(404), 'gone');
    assert.equal(classifyDelivery(410), 'gone');
  });

  it('treats everything else as retryable', () => {
    // 503 from a push service is transient and is the whole reason for the queue.
    for (const status of [0, 429, 500, 502, 503]) {
      assert.equal(classifyDelivery(status), 'retry', `status ${status}`);
    }
  });
});

describe('processBatch', () => {
  const silent = { info: () => {}, warn: () => {}, error: () => {} };
  const message = (n) => ({
    announcementId: 'a1',
    batch: 0,
    subscriptions: Array.from({ length: n }, (_, i) => ({ endpoint: `https://push/${i}` })),
  });

  it('counts deliveries', async () => {
    const out = await processBatch(message(3), async () => ({ status: 201 }), silent);
    assert.equal(out.delivered, 3);
    assert.equal(out.retry, 0);
    assert.equal(out.gone, 0);
  });

  it('collects dead endpoints for pruning', async () => {
    const out = await processBatch(message(2), async () => ({ status: 410 }), silent);
    assert.equal(out.gone, 2);
    assert.equal(out.goneEndpoints.length, 2);
    assert.equal(out.retrySubscriptions.length, 0, 'a 410 must never be retried');
  });

  /**
   * The property the current implementation lacks entirely: it has no concept of a
   * partial failure, so a batch either appeared to work or vanished. Retrying only
   * the failures is what stops a retry double-notifying everyone who succeeded.
   */
  it('returns only the failures for retry, never the successes', async () => {
    let call = 0;
    const send = async () => {
      call += 1;
      return { status: call === 2 ? 503 : 201 };
    };

    const out = await processBatch(message(3), send, silent);

    assert.equal(out.delivered, 2);
    assert.equal(out.retry, 1);
    assert.equal(out.retrySubscriptions.length, 1);
    assert.equal(out.retrySubscriptions[0].endpoint, 'https://push/1');
  });

  it('treats a thrown network error as retryable rather than losing it', async () => {
    const out = await processBatch(
      message(1),
      async () => {
        throw new Error('ECONNRESET');
      },
      silent
    );

    assert.equal(out.retry, 1);
    assert.equal(out.delivered, 0);
  });

  /**
   * A push endpoint is a capability URL — anyone holding it can notify that device.
   * pushService.js:122-124 already makes this distinction; the queue must not undo
   * it.
   */
  it('never logs an endpoint', async () => {
    const lines = [];
    const log = { info: (e, c) => lines.push(JSON.stringify(c)), warn: () => {}, error: () => {} };

    await processBatch(message(2), async () => ({ status: 410 }), log);

    for (const line of lines) {
      assert.ok(!line.includes('https://push/'), 'a push endpoint reached a log line');
    }
  });

  it('handles a message with no subscriptions', async () => {
    const out = await processBatch({ announcementId: 'a1', batch: 0 }, async () => ({ status: 201 }), silent);
    assert.equal(out.delivered, 0);
  });
});
