/**
 * Cost thresholds and telemetry.
 *
 * Phase 11. The value here is not the code — `classify` is three comparisons — it
 * is that the thresholds are *reviewable data* rather than numbers scattered
 * through dashboards nobody owns. So most of these assertions are about the table
 * being complete and honest.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  THRESHOLDS,
  thresholdsByService,
  classify,
  evaluate,
  recordRequest,
  recordUsage,
} from '../worker/observability.js';

describe('the threshold table', () => {
  it('covers every service in the target architecture', () => {
    const services = new Set(THRESHOLDS.map((t) => t.service));
    for (const expected of ['Workers', 'Durable Objects', 'R2', 'Images', 'Queues', 'Supabase']) {
      assert.ok(services.has(expected), `no thresholds for ${expected}`);
    }
  });

  it('gives every entry a metric, a range, bounds and an action', () => {
    for (const t of THRESHOLDS) {
      assert.ok(t.service && t.metric, 'missing service or metric');
      assert.ok(t.expected, `${t.metric}: no expected range`);
      assert.ok(t.unit, `${t.metric}: no unit`);
      // An alert with no action is an alert people learn to ignore.
      assert.ok(t.action?.length > 40, `${t.metric}: action is not actionable`);
    }
  });

  it('orders warning below critical everywhere', () => {
    for (const t of THRESHOLDS) {
      if (typeof t.warning === 'number' && typeof t.critical === 'number') {
        assert.ok(
          t.warning <= t.critical,
          `${t.service} ${t.metric}: warning ${t.warning} is above critical ${t.critical}`
        );
      }
    }
  });

  /**
   * The audit's own conclusion is that the largest avoidable cost is the PostgreSQL
   * host, triggered by the 500 MB free-tier limit. A threshold table that did not
   * watch that number would be watching the wrong things.
   */
  it('watches the database size limit at exactly the free-tier boundary', () => {
    const t = THRESHOLDS.find((x) => x.service === 'Supabase' && x.metric === 'database size');
    assert.ok(t, 'no threshold on database size');
    assert.equal(t.critical, 500, 'critical must be the free-tier limit itself');
    assert.match(t.action, /retention/, 'the action must point at the actual cause');
  });

  /**
   * Notification row count moves before database size does, which makes it the
   * leading indicator and the one worth alerting on first.
   */
  it('watches the leading indicator as well as the limit', () => {
    const t = THRESHOLDS.find((x) => x.metric === 'notifications row count');
    assert.ok(t, 'no threshold on the notifications table');
    assert.match(t.action, /pg_cron|prune/, 'must name what to check');
  });

  /**
   * KV writes are $5.00/M — the most expensive per-operation price in the
   * catalogue, and the reason the rate limiter is a Durable Object rather than a KV
   * counter. If something starts using KV as a general store this is how it gets
   * noticed before the invoice.
   */
  it('watches KV writes, which are the priciest operation available', () => {
    const t = THRESHOLDS.find((x) => x.service === 'Workers KV' && x.metric === 'writes / month');
    assert.ok(t, 'no threshold on KV writes');
    assert.match(t.action, /\$5/, 'the action should name the price');
  });

  /**
   * Not everything here is money. Shadow-mode disagreement is a correctness signal
   * whose gate is zero, and a table that only tracked spend would miss it.
   */
  it('includes correctness signals, not only cost', () => {
    const auth = THRESHOLDS.find((x) => x.metric.includes('shadow_disagreement'));
    assert.ok(auth, 'no threshold on JWT shadow disagreement');
    assert.equal(auth.warning, 1, 'the gate for switching to local mode is zero, not "few"');
  });

  /**
   * The audit names database CPU as the only real scaling ceiling and could not
   * measure it. Recording that honestly in the table is more useful than inventing
   * a range.
   */
  it('admits which expected range is unknown', () => {
    const unknown = THRESHOLDS.filter((t) => /UNKNOWN/.test(t.expected));
    assert.ok(unknown.length > 0, 'at least one range is genuinely unmeasured and should say so');
    for (const t of unknown) {
      assert.match(t.action, /measure|Record/i, 'an unknown range must ask for a measurement');
    }
  });

  it('groups cleanly by service', () => {
    const grouped = thresholdsByService();
    const total = [...grouped.values()].reduce((n, list) => n + list.length, 0);
    assert.equal(total, THRESHOLDS.length);
  });
});

describe('classify', () => {
  const t = { warning: 100, critical: 200 };

  it('reports ok below the warning', () => {
    assert.equal(classify(0, t), 'ok');
    assert.equal(classify(99, t), 'ok');
  });

  /**
   * Inclusive on both bounds. A threshold of 500 MB against a free limit of 500 MB
   * must fire *at* 500 — an exclusive comparison means the alert arrives after the
   * thing it was meant to prevent.
   */
  it('fires exactly at the boundary, not above it', () => {
    assert.equal(classify(100, t), 'warning');
    assert.equal(classify(200, t), 'critical');
  });

  it('reports unknown when a bound is not numeric', () => {
    assert.equal(classify(5, { warning: 'n/a', critical: 'n/a' }), 'unknown');
  });
});

describe('evaluate', () => {
  it('sorts observations into ok, warning and critical', () => {
    const out = evaluate({
      'Supabase|database size': 450,
      'Supabase|notifications row count': 1_000_000,
      'API|5xx rate': 0.01,
    });

    assert.equal(out.warning.length, 1);
    assert.equal(out.warning[0].metric, 'database size');
    assert.equal(out.critical.length, 1);
    assert.equal(out.critical[0].metric, 'notifications row count');
    assert.equal(out.ok.length, 1);
  });

  /**
   * An observation with no threshold is either a metric collected for no reason or
   * a threshold that was renamed. Both are worth surfacing; silently dropping it is
   * how a dashboard ends up full of numbers nobody reads.
   */
  it('reports an observation it has no threshold for', () => {
    const out = evaluate({ 'Nothing|invented metric': 1 });
    assert.deepEqual(out.unmatched, ['Nothing|invented metric']);
  });

  it('carries the value and the action through to the result', () => {
    const out = evaluate({ 'Supabase|database size': 510 });
    assert.equal(out.critical[0].value, 510);
    assert.ok(out.critical[0].action.length > 40);
  });
});

describe('telemetry writers', () => {
  const spy = () => {
    const points = [];
    return { points, writeDataPoint: (p) => points.push(p) };
  };

  /**
   * Analytics Engine indexes ONE field. Route is the right choice because every
   * question worth asking starts with "which endpoint" — indexing on status would
   * make those queries scan everything.
   */
  it('indexes a request on the route', () => {
    const a = spy();
    recordRequest(a, { route: '/api/tickets/:id', method: 'GET', status: 200, cpuMs: 4, durationMs: 90 });

    assert.equal(a.points.length, 1);
    assert.deepEqual(a.points[0].indexes, ['/api/tickets/:id']);
    assert.equal(a.points[0].doubles[0], 4);
  });

  it('flags a 5xx as a double so error rate is aggregatable', () => {
    const a = spy();
    recordRequest(a, { route: '/x', method: 'GET', status: 500, cpuMs: 1, durationMs: 2 });
    assert.equal(a.points[0].doubles[2], 1);

    const b = spy();
    recordRequest(b, { route: '/x', method: 'GET', status: 200, cpuMs: 1, durationMs: 2 });
    assert.equal(b.points[0].doubles[2], 0);
  });

  /**
   * A no-op without the binding, so the same call site works on Express and in a
   * Worker. Requiring a conditional at every call site is how one gets forgotten.
   */
  it('does nothing when the binding is absent', () => {
    assert.doesNotThrow(() => recordRequest(null, { route: '/x' }));
    assert.doesNotThrow(() => recordRequest({}, { route: '/x' }));
    assert.doesNotThrow(() => recordUsage(undefined, { metric: 'm', value: 1 }));
  });

  it('indexes a usage snapshot on the metric name', () => {
    const a = spy();
    recordUsage(a, { metric: 'database.size_mb', value: 412, unit: 'MB' });

    assert.deepEqual(a.points[0].indexes, ['database.size_mb']);
    assert.equal(a.points[0].doubles[0], 412);
  });

  it('coerces a missing number to zero rather than writing NaN', () => {
    const a = spy();
    recordRequest(a, { route: '/x', method: 'GET', status: 200 });
    assert.equal(a.points[0].doubles[0], 0);
    assert.ok(!Number.isNaN(a.points[0].doubles[1]));
  });
});
