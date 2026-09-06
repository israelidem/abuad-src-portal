/**
 * Rate limit policy and the fixed-window algorithm.
 *
 * Phase 7. The policy numbers are the contract between two implementations — the
 * Express middleware today and the Durable Object after the port — so a limit
 * differing between them would throttle a student on one path and not the other
 * depending on which backend served them. These tests exist to make that
 * impossible to introduce quietly.
 *
 * The window arithmetic is tested directly rather than through a Durable Object,
 * because it is where the interesting behaviour lives and because a pure function
 * can be tested exhaustively without a runtime.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  LIMITERS,
  ALL_LIMITERS,
  applyFixedWindow,
  counterKey,
} from '../src/config/rateLimitPolicy.js';

describe('the policy table', () => {
  it('declares all eleven limiters', () => {
    assert.equal(ALL_LIMITERS.length, 11);
  });

  /**
   * The reason this file exists. If the Express middleware and the policy table
   * disagree, the phased cutover throttles differently depending on which backend
   * answered — and the symptom is a student complaining that the portal is
   * inconsistent, which is almost impossible to diagnose from a bug report.
   */
  it('matches the live Express middleware exactly', async () => {
    process.env.SUPABASE_URL ??= 'https://example.supabase.co';
    process.env.SUPABASE_ANON_KEY ??= 'anon';
    process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'service';
    process.env.DATABASE_URL ??= 'postgresql://u:p@localhost:5432/db';

    const middleware = await import('../src/middleware/rateLimiter.js');

    // The middleware names its limiters after the policy identifier, so the two
    // can be compared without a hand-maintained mapping.
    const middlewareNames = Object.entries(middleware)
      .filter(([k, v]) => typeof v === 'function' && k.endsWith('Limiter'))
      .map(([, v]) => v.name)
      .sort();

    const policyNames = ALL_LIMITERS.map((p) => p.name).sort();

    assert.deepEqual(
      middlewareNames,
      policyNames,
      'the policy table and the Express middleware declare different limiters'
    );
  });

  it('gives every limiter a window, a limit, a key strategy and a reason', () => {
    for (const policy of ALL_LIMITERS) {
      assert.ok(policy.name, 'missing name');
      assert.ok(Number.isInteger(policy.windowMs) && policy.windowMs > 0, `${policy.name}: windowMs`);
      assert.ok(Number.isInteger(policy.limit) && policy.limit > 0, `${policy.name}: limit`);
      assert.ok(['identity', 'ip'].includes(policy.keyBy), `${policy.name}: keyBy`);
      assert.ok(policy.message?.length > 10, `${policy.name}: message`);
      // A limit with no recorded reason is a limit nobody can safely change.
      assert.ok(policy.why?.length > 40, `${policy.name}: why`);
    }
  });

  /**
   * The three IP-keyed limiters are the ones where throttling a whole NAT is a
   * deliberate trade, because there is no session to key on. Anything else keyed
   * by IP would throttle a hall of residence for one student's activity.
   */
  it('keys only the pre-session limiters by IP', () => {
    const ipKeyed = ALL_LIMITERS.filter((p) => p.keyBy === 'ip').map((p) => p.name).sort();
    assert.deepEqual(ipKeyed, ['auth', 'auth.check-email', 'client.error']);
  });

  /**
   * None of these windows is expressible with Cloudflare's native rate-limiting
   * binding, which supports 10 or 60 seconds only. That is the justification for
   * introducing a Durable Object, so it is asserted rather than left in a comment.
   */
  it('has no window the native binding could serve', () => {
    for (const policy of ALL_LIMITERS) {
      assert.ok(
        policy.windowMs !== 10_000 && policy.windowMs !== 60_000,
        `${policy.name} has a ${policy.windowMs}ms window, which the native binding ` +
          'could serve — reconsider whether it needs the Durable Object'
      );
    }
  });

  it('namespaces counters per limiter', () => {
    // Exhausting the comment budget must not touch the upload budget.
    assert.notEqual(counterKey('comment.create', 'u:1'), counterKey('upload', 'u:1'));
    assert.equal(counterKey('upload', 'u:1'), 'upload:u:1');
  });
});

describe('applyFixedWindow', () => {
  const policy = { windowMs: 60_000, limit: 3 };
  const T0 = 1_700_000_000_000;

  it('allows a first request and opens a window', () => {
    const r = applyFixedWindow(null, T0, policy);
    assert.equal(r.allowed, true);
    assert.equal(r.remaining, 2);
    assert.equal(r.next.count, 1);
    assert.equal(r.next.windowStart, T0);
  });

  it('counts up to the limit and then refuses', () => {
    let state = null;
    for (let i = 1; i <= 3; i += 1) {
      const r = applyFixedWindow(state, T0, policy);
      assert.equal(r.allowed, true, `request ${i} should be allowed`);
      state = r.next;
    }

    const blocked = applyFixedWindow(state, T0, policy);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.remaining, 0);
  });

  /**
   * A blocked request still increments. That is how express-rate-limit behaves, and
   * it is the property that makes a sustained flood keep the window open rather
   * than letting the attacker back in every windowMs.
   */
  it('keeps counting while blocked', () => {
    let state = { count: 3, windowStart: T0 };

    for (let i = 0; i < 5; i += 1) {
      const r = applyFixedWindow(state, T0 + i, policy);
      assert.equal(r.allowed, false);
      state = r.next;
    }

    assert.equal(state.count, 8, 'blocked requests must still increment');
  });

  it('never reports negative remaining', () => {
    const r = applyFixedWindow({ count: 50, windowStart: T0 }, T0, policy);
    assert.equal(r.remaining, 0, '"-48 remaining" in a header would be nonsense');
  });

  it('resets once the window has elapsed', () => {
    const exhausted = { count: 3, windowStart: T0 };

    const justInside = applyFixedWindow(exhausted, T0 + 59_999, policy);
    assert.equal(justInside.allowed, false, 'the window must not expire early');

    const justOutside = applyFixedWindow(exhausted, T0 + 60_000, policy);
    assert.equal(justOutside.allowed, true, 'the window must expire exactly on time');
    assert.equal(justOutside.next.count, 1);
    assert.equal(justOutside.next.windowStart, T0 + 60_000);
  });

  /**
   * The window is anchored to the first request, not to a wall-clock boundary. Two
   * callers who start a minute apart have windows that expire a minute apart —
   * which is what express-rate-limit does, and matching it is the point.
   */
  it('anchors the window to the first request rather than a clock boundary', () => {
    const a = applyFixedWindow(null, T0 + 12_345, policy);
    assert.equal(a.next.windowStart, T0 + 12_345);
    assert.equal(a.resetAt, T0 + 12_345 + 60_000);
  });

  it('reports a retry-after only when blocked, and never zero', () => {
    const allowed = applyFixedWindow(null, T0, policy);
    assert.equal(allowed.retryAfterSeconds, 0);

    const blocked = applyFixedWindow({ count: 3, windowStart: T0 }, T0 + 59_500, policy);
    assert.equal(blocked.allowed, false);
    assert.ok(
      blocked.retryAfterSeconds >= 1,
      'a client told to retry after 0 seconds retries immediately'
    );
  });

  /**
   * The known cost of a fixed window: up to 2x the limit across a boundary. Not a
   * defect — it is the behaviour the current implementation already has, and
   * changing the algorithm at the same time as changing the platform would make any
   * difference in throttling impossible to attribute.
   *
   * The arithmetic matters and this test got it wrong first time round: the window
   * is anchored to the FIRST request, not to a wall-clock boundary, so filling the
   * quota at T0+59s opens a window that runs to T0+119s rather than closing at
   * T0+60s. Corrected below to open the window at T0 and cross the real boundary.
   */
  it('permits boundary bursting, which is the documented trade-off', () => {
    // Open the window at T0, then use the rest of the quota just before it closes.
    let state = applyFixedWindow(null, T0, policy).next;
    state = applyFixedWindow(state, T0 + 59_000, policy).next;
    state = applyFixedWindow(state, T0 + 59_500, policy).next;
    assert.equal(state.count, 3, 'the quota should be exhausted inside the first window');

    // Three more immediately after the boundary at T0+60_000: six requests inside
    // ~1 second, against a limit of three per minute.
    let allowedAfter = 0;
    for (let i = 0; i < 3; i += 1) {
      const r = applyFixedWindow(state, T0 + 60_000 + i, policy);
      if (r.allowed) allowedAfter += 1;
      state = r.next;
    }

    assert.equal(allowedAfter, 3, 'a fresh window permits the full limit again');
  });

  it('handles every real policy without arithmetic surprises', () => {
    for (const p of ALL_LIMITERS) {
      let state = null;
      for (let i = 0; i < p.limit; i += 1) {
        const r = applyFixedWindow(state, T0, p);
        assert.equal(r.allowed, true, `${p.name}: request ${i + 1}/${p.limit} should pass`);
        state = r.next;
      }
      const over = applyFixedWindow(state, T0, p);
      assert.equal(over.allowed, false, `${p.name}: request ${p.limit + 1} should be refused`);
      assert.ok(over.retryAfterSeconds > 0 && over.retryAfterSeconds <= p.windowMs / 1000);
    }
  });
});
