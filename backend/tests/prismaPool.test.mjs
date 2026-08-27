/**
 * The connection pool default.
 *
 * WHY THIS IS WORTH A TEST FILE
 * ------------------------------------------------------------
 * `connection_limit=1` in DATABASE_URL was the single largest performance defect
 * in the API and it was completely silent: nothing failed, every request that ran
 * queries concurrently was simply twice as slow as it needed to be, because a pool
 * of one cannot overlap two queries. Measured against the real database, two
 * trivial queries took 1840ms at limit=1 and 737ms at limit=5.
 *
 * `withConnectionPool` is the fix, and it has one property that must not regress:
 * it supplies a sane default and never overrides a deliberate setting. Somebody
 * sizing the pool down to fit a shared database has a reason, and silently undoing
 * that would be worse than the problem it solves.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { withConnectionPool } from '../src/lib/prisma.js';

describe('withConnectionPool', () => {
  test('adds a pool size when the URL specifies none', () => {
    const result = withConnectionPool('postgresql://user:pw@host:6543/postgres?pgbouncer=true');
    assert.match(result, /connection_limit=5/);
    // The existing query string is preserved, not replaced.
    assert.match(result, /pgbouncer=true/);
  });

  test('uses ? when the URL has no query string at all', () => {
    const result = withConnectionPool('postgresql://user:pw@host:5432/postgres');
    assert.equal(result, 'postgresql://user:pw@host:5432/postgres?connection_limit=5');
  });

  test('uses & when it already has one', () => {
    const result = withConnectionPool('postgresql://h/db?sslmode=require');
    assert.equal(result, 'postgresql://h/db?sslmode=require&connection_limit=5');
  });

  /*
   * The property that matters most. An operator who has deliberately set a pool
   * size — to fit a shared database, or because the deployment really is
   * serverless — must have that respected.
   */
  test('never overrides an explicit setting, including 1', () => {
    for (const limit of [1, 2, 10, 50]) {
      const url = `postgresql://h/db?pgbouncer=true&connection_limit=${limit}`;
      assert.equal(withConnectionPool(url), url, `connection_limit=${limit} must be left alone`);
    }
  });

  test('recognises the setting as the first parameter too', () => {
    const url = 'postgresql://h/db?connection_limit=1&pgbouncer=true';
    assert.equal(withConnectionPool(url), url);
  });

  test('does not mistake a similarly-named parameter for the real one', () => {
    // `pool_connection_limit` is not `connection_limit`; the URL still needs a
    // default. Anchoring on the `?`/`&` boundary is what makes this hold.
    const url = 'postgresql://h/db?some_connection_limit_thing=1';
    assert.match(withConnectionPool(url), /&connection_limit=5/);
  });

  test('accepts an override for the default', () => {
    assert.match(withConnectionPool('postgresql://h/db', { limit: 8 }), /connection_limit=8/);
  });

  test('passes through an absent URL rather than producing a broken one', () => {
    // env.js already refuses to boot without DATABASE_URL; this just means the
    // helper cannot turn undefined into the string "undefined?connection_limit=5".
    assert.equal(withConnectionPool(undefined), undefined);
    assert.equal(withConnectionPool(''), '');
  });
});
