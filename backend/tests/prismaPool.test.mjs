/**
 * The connection pool decision.
 *
 * WHY THIS IS WORTH ITS OWN TEST FILE
 * ------------------------------------------------------------
 * `connection_limit=1` in DATABASE_URL was the single largest performance defect
 * in the API and it was completely silent: nothing failed, every request that ran
 * queries concurrently was simply twice as slow as it needed to be, because a pool
 * of one cannot overlap two queries. Measured against the real database, two
 * trivial queries took 1840ms at limit=1 and 737ms at limit=5.
 *
 * `resolveConnectionPool` is the fix, and it does something normally
 * indefensible — it overrides an explicit operator setting. That makes the exact
 * boundary of the rule the thing worth pinning:
 *
 *   - it overrides *only* `1`, which is a value that makes concurrency impossible
 *     rather than a tuning choice;
 *   - it respects every other value, including small ones;
 *   - `DATABASE_CONNECTION_LIMIT` forces anything, including 1, so the override is
 *     escapable;
 *   - it reports what it did, so the change cannot be a silent side effect.
 *
 * If a future change widens this to "small values", these tests fail — which is
 * the point.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { resolveConnectionPool } from '../src/lib/prisma.js';

describe('resolveConnectionPool — supplying a default', () => {
  test('adds a pool size when the URL specifies none', () => {
    const result = resolveConnectionPool('postgresql://u:p@h:6543/postgres?pgbouncer=true');

    assert.equal(result.action, 'added');
    assert.equal(result.to, 5);
    assert.match(result.url, /connection_limit=5/);
    // The existing query string is preserved, not replaced.
    assert.match(result.url, /pgbouncer=true/);
  });

  test('uses ? when the URL has no query string at all', () => {
    const result = resolveConnectionPool('postgresql://u:p@h:5432/postgres');
    assert.equal(result.url, 'postgresql://u:p@h:5432/postgres?connection_limit=5');
  });

  test('uses & when it already has one', () => {
    const result = resolveConnectionPool('postgresql://h/db?sslmode=require');
    assert.equal(result.url, 'postgresql://h/db?sslmode=require&connection_limit=5');
  });

  test('does not mistake a similarly-named parameter for the real one', () => {
    // `some_connection_limit_thing` is not `connection_limit`. Anchoring on the
    // ?/& boundary is what makes this hold.
    const result = resolveConnectionPool('postgresql://h/db?some_connection_limit_thing=9');

    assert.equal(result.action, 'added');
    assert.match(result.url, /&connection_limit=5/);
  });
});

describe('resolveConnectionPool — respecting deliberate values', () => {
  /*
   * The boundary that keeps the override defensible. `2` and `3` are small but
   * they permit concurrency, so they are choices; only `1` is not.
   */
  test('leaves every value except 1 exactly as configured', () => {
    for (const limit of [2, 3, 5, 10, 25, 100]) {
      const url = `postgresql://h/db?pgbouncer=true&connection_limit=${limit}`;
      const result = resolveConnectionPool(url);

      assert.equal(result.url, url, `connection_limit=${limit} must be untouched`);
      assert.equal(result.action, 'unchanged');
    }
  });

  test('recognises the setting as the first parameter too', () => {
    const url = 'postgresql://h/db?connection_limit=7&pgbouncer=true';
    assert.equal(resolveConnectionPool(url).url, url);
  });
});

describe('resolveConnectionPool — overriding the impossible value', () => {
  test('raises connection_limit=1 and says so', () => {
    const result = resolveConnectionPool('postgresql://h/db?pgbouncer=true&connection_limit=1');

    assert.equal(result.action, 'overridden');
    assert.equal(result.from, 1);
    assert.equal(result.to, 5);
    assert.match(result.url, /connection_limit=5/);
    // Rewritten in place, not appended twice — two conflicting values in one URL
    // would be worse than either.
    assert.equal((result.url.match(/connection_limit=/g) ?? []).length, 1);
  });

  test('rewrites in place wherever the parameter sits', () => {
    const first = resolveConnectionPool('postgresql://h/db?connection_limit=1&sslmode=require');

    assert.match(first.url, /connection_limit=5/);
    assert.match(first.url, /sslmode=require/);
    assert.equal((first.url.match(/connection_limit=/g) ?? []).length, 1);
  });
});

describe('resolveConnectionPool — the escape hatch', () => {
  test('DATABASE_CONNECTION_LIMIT beats the URL', () => {
    const result = resolveConnectionPool('postgresql://h/db?connection_limit=10', { forced: 3 });

    assert.equal(result.action, 'forced');
    assert.equal(result.from, 10);
    assert.equal(result.to, 3);
    assert.match(result.url, /connection_limit=3/);
  });

  test('and can force 1 back, for a genuinely serverless deployment', () => {
    // The override above must be escapable, or it is just a hardcoded value.
    const result = resolveConnectionPool('postgresql://h/db?connection_limit=1', { forced: 1 });

    assert.match(result.url, /connection_limit=1/);
    assert.equal(result.action, 'unchanged');
  });

  test('an absurd forced value is still honoured — it is an explicit instruction', () => {
    const result = resolveConnectionPool('postgresql://h/db', { forced: 1 });
    assert.match(result.url, /connection_limit=1/);
  });

  test('a non-numeric or non-positive forced value is ignored', () => {
    // Comes from an environment variable, so it can be anything.
    for (const forced of [null, 0, -1, Number.NaN]) {
      const result = resolveConnectionPool('postgresql://h/db?connection_limit=1', { forced });
      assert.equal(result.to, 5, `forced=${forced} should fall through to the override`);
    }
  });
});

describe('resolveConnectionPool — edge cases', () => {
  test('passes through an absent URL rather than producing a broken one', () => {
    // env.js already refuses to boot without DATABASE_URL; this only means the
    // helper cannot turn undefined into "undefined?connection_limit=5".
    assert.equal(resolveConnectionPool(undefined).url, undefined);
    assert.equal(resolveConnectionPool('').url, '');
  });

  test('the fallback is configurable', () => {
    assert.match(resolveConnectionPool('postgresql://h/db', { fallback: 8 }).url, /connection_limit=8/);
  });
});
