/**
 * Response contract comparison.
 *
 * This is the safety net for the Hono port: 132 endpoints, no frontend component
 * tests, and no existing response-level contract test. If these assertions are
 * wrong, the port ships breakages that nothing catches.
 *
 * The design under test is that a response is reduced to its *contract* — status,
 * a named set of headers, and the shape of the body — and contracts are compared.
 * Values are not, because the two backends are hit at different times against a
 * live database and byte comparison would report every new ticket as a
 * regression. A noisy contract test gets switched off, which is worse than none.
 *
 * So the tests below fall into two groups, and both matter equally:
 *
 *   - a real breakage IS caught (a dropped field, a changed type, a lost Vary)
 *   - ordinary data movement is NOT caught (more rows, new timestamps, different
 *     UUIDs)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyString,
  shapeOf,
  unifyShapes,
  describeShape,
  responseContract,
  diffContracts,
  diffShapes,
  classifyDiffs,
  COMPARED_HEADERS,
} from '../scripts/lib/responseShape.mjs';

describe('classifyString', () => {
  it('narrows the classes that matter to a client', () => {
    assert.equal(classifyString('0f8fad5b-d9cb-469f-a165-70867728950e'), 'string:uuid');
    assert.equal(classifyString('2026-09-05T12:00:00.000Z'), 'string:date-time');
    assert.equal(classifyString('2026-09-05'), 'string:date-time');
    assert.equal(classifyString('student@gmail.com'), 'string:email');
    assert.equal(classifyString('https://res.cloudinary.com/x/y'), 'string:url');
    assert.equal(classifyString(''), 'string:empty');
    assert.equal(classifyString('SRC-000142'), 'string');
  });

  it('is case-insensitive on UUIDs', () => {
    assert.equal(classifyString('0F8FAD5B-D9CB-469F-A165-70867728950E'), 'string:uuid');
  });
});

describe('shapeOf', () => {
  it('sorts object keys, so property order is not a difference', () => {
    assert.equal(
      describeShape(shapeOf({ b: 1, a: 'x' })),
      describeShape(shapeOf({ a: 'y', b: 2 }))
    );
  });

  it('distinguishes integer from float', () => {
    // A count that becomes fractional, or a rating that loses its decimal, is a
    // real change in what a client can render.
    assert.equal(shapeOf(3), 'integer');
    assert.equal(shapeOf(3.5), 'number');
  });

  /**
   * The property that makes this usable against a live database.
   */
  it('gives arrays of different lengths the same shape', () => {
    const three = shapeOf([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
    const five = shapeOf([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }]);
    assert.equal(describeShape(three), describeShape(five));
  });

  it('treats an empty array as unknown, so an empty page is not a change', () => {
    assert.equal(describeShape(shapeOf([])), 'unknown[]');
    assert.deepEqual(diffShapes(shapeOf([]), shapeOf([{ id: 1 }]), ''), []);
  });

  it('unifies heterogeneous array elements rather than taking the first', () => {
    // A ticket list where an optional field is populated on some rows and null on
    // others must not depend on which row came back first.
    const shape = shapeOf([{ note: 'x' }, { note: null }]);
    assert.match(describeShape(shape), /note:(null\|string|string\|null)/);
  });

  it('marks a key present on only some elements as optional', () => {
    const shape = shapeOf([{ a: 1, b: 2 }, { a: 1 }]);
    assert.match(describeShape(shape), /b:integer\|absent/);
  });

  it('caps recursion rather than hanging on pathological nesting', () => {
    let deep = { end: true };
    for (let i = 0; i < 40; i += 1) deep = { next: deep };
    assert.match(describeShape(shapeOf(deep)), /too-deep/);
  });
});

describe('unifyShapes', () => {
  it('is symmetric for scalars', () => {
    assert.equal(unifyShapes('integer', 'null'), unifyShapes('null', 'integer'));
  });

  it('absorbs unknown', () => {
    assert.equal(unifyShapes('unknown', 'integer'), 'integer');
    assert.equal(unifyShapes('integer', 'unknown'), 'integer');
  });
});

/* ------------------------------------------------------------------ */

const res = ({ status = 200, headers = {}, body = {} } = {}) =>
  responseContract({ status, headers, body });

describe('diffContracts — real breakages ARE caught', () => {
  it('catches a changed status', () => {
    const diffs = diffContracts(res({ status: 200 }), res({ status: 500 }));
    assert.equal(diffs.length, 1);
    assert.equal(diffs[0].kind, 'status');
  });

  it('catches a dropped field', () => {
    const diffs = diffContracts(
      res({ body: { ticket: { id: 'a', upvoteCount: 3 } } }),
      res({ body: { ticket: { id: 'a' } } })
    );
    const missing = diffs.find((d) => d.kind === 'missing-field');
    assert.ok(missing, 'a dropped field must be reported');
    assert.equal(missing.path, 'body.ticket.upvoteCount');
  });

  it('catches a changed type', () => {
    const diffs = diffContracts(
      res({ body: { count: 3 } }),
      res({ body: { count: '3' } })
    );
    const typed = diffs.find((d) => d.kind === 'type');
    assert.ok(typed);
    assert.equal(typed.path, 'body.count');
    assert.equal(typed.expected, 'integer');
    assert.equal(typed.actual, 'string');
  });

  it('catches a UUID that stopped being a UUID', () => {
    const diffs = diffContracts(
      res({ body: { id: '0f8fad5b-d9cb-469f-a165-70867728950e' } }),
      res({ body: { id: '12345' } })
    );
    assert.equal(diffs.find((d) => d.kind === 'type')?.expected, 'string:uuid');
  });

  it('catches an ISO timestamp that became an epoch number', () => {
    const diffs = diffContracts(
      res({ body: { createdAt: '2026-09-05T12:00:00.000Z' } }),
      res({ body: { createdAt: 1788000000 } })
    );
    assert.equal(diffs.find((d) => d.kind === 'type')?.path, 'body.createdAt');
  });

  it('catches a breakage nested inside an array', () => {
    const diffs = diffContracts(
      res({ body: { tickets: [{ id: 'a', status: 'OPEN' }] } }),
      res({ body: { tickets: [{ id: 'a' }] } })
    );
    assert.equal(diffs.find((d) => d.kind === 'missing-field')?.path, 'body.tickets[].status');
  });

  /**
   * The header case that is a data-leak bug rather than a cosmetic one.
   * `Vary: Authorization` on a `private` cached response is what stops a shared
   * browser profile serving one account's data to another.
   */
  it('catches a dropped Vary on a cached response', () => {
    const diffs = diffContracts(
      res({ headers: { 'cache-control': 'private, max-age=30', vary: 'Authorization' } }),
      res({ headers: { 'cache-control': 'private, max-age=30' } })
    );
    const header = diffs.find((d) => d.kind === 'header' && d.path === 'vary');
    assert.ok(header, 'a dropped Vary must be reported');
    assert.equal(header.actual, null);
  });

  it('catches a lost cache header', () => {
    const diffs = diffContracts(
      res({ headers: { 'cache-control': 'private, max-age=30' } }),
      res({ headers: {} })
    );
    assert.ok(diffs.some((d) => d.kind === 'header' && d.path === 'cache-control'));
  });

  it('catches JSON that became HTML', () => {
    const diffs = diffContracts(
      res({ headers: { 'content-type': 'application/json' } }),
      res({ headers: { 'content-type': 'text/html' } })
    );
    assert.ok(diffs.some((d) => d.path === 'content-type'));
  });

  /**
   * x-request-id is a fresh UUID per request, so its value can never be
   * compared — but the header disappearing breaks /api/dev/trace/:requestId.
   */
  it('catches a lost x-request-id without comparing its value', () => {
    const withId = res({ headers: { 'x-request-id': 'aaaa-1111' } });
    const otherId = res({ headers: { 'x-request-id': 'bbbb-2222' } });
    const noId = res({ headers: {} });

    assert.deepEqual(diffContracts(withId, otherId), [], 'differing ids must not be a diff');
    assert.ok(
      diffContracts(withId, noId).some((d) => d.kind === 'header-presence'),
      'a missing x-request-id must be reported'
    );
  });
});

describe('diffContracts — ordinary data movement is NOT caught', () => {
  it('ignores different values of the same type', () => {
    assert.deepEqual(
      diffContracts(
        res({ body: { ticket: { upvoteCount: 3, commentCount: 1 } } }),
        res({ body: { ticket: { upvoteCount: 47, commentCount: 12 } } })
      ),
      []
    );
  });

  it('ignores different UUIDs and different timestamps', () => {
    assert.deepEqual(
      diffContracts(
        res({
          body: {
            id: '0f8fad5b-d9cb-469f-a165-70867728950e',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        }),
        res({
          body: {
            id: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
            createdAt: '2026-09-05T19:30:00.000Z',
          },
        })
      ),
      []
    );
  });

  it('ignores a list that grew', () => {
    assert.deepEqual(
      diffContracts(
        res({ body: { tickets: [{ id: 'a', ticketNumber: 'SRC-000001' }] } }),
        res({
          body: {
            tickets: [
              { id: 'b', ticketNumber: 'SRC-000002' },
              { id: 'c', ticketNumber: 'SRC-000003' },
            ],
          },
        })
      ),
      []
    );
  });

  it('ignores a charset appearing on content-type', () => {
    assert.deepEqual(
      diffContracts(
        res({ headers: { 'content-type': 'application/json' } }),
        res({ headers: { 'content-type': 'application/json; charset=utf-8' } })
      ),
      []
    );
  });

  it('ignores reordered object keys', () => {
    assert.deepEqual(
      diffContracts(
        res({ body: { a: 1, b: 'x', c: true } }),
        res({ body: { c: false, a: 2, b: 'y' } })
      ),
      []
    );
  });
});

describe('classifyDiffs', () => {
  /**
   * A field that was populated on one run and null on the other is the most
   * common false positive against live data. Reporting it is useful; failing the
   * run on it would bury the real breakages underneath.
   */
  it('treats nullability as tolerable by default', () => {
    const diffs = diffContracts(
      res({ body: { resolvedAt: '2026-01-01T00:00:00.000Z' } }),
      res({ body: { resolvedAt: null } })
    );
    const { breaking, tolerable } = classifyDiffs(diffs);

    assert.equal(breaking.length, 0);
    assert.equal(tolerable.length, 1);
    assert.equal(tolerable[0].kind, 'nullability');
  });

  it('treats an extra field as tolerable, and a missing one as breaking', () => {
    const extra = diffContracts(res({ body: { a: 1 } }), res({ body: { a: 1, b: 2 } }));
    assert.equal(classifyDiffs(extra).breaking.length, 0);

    const missing = diffContracts(res({ body: { a: 1, b: 2 } }), res({ body: { a: 1 } }));
    assert.equal(classifyDiffs(missing).breaking.length, 1);
  });

  /**
   * Against a seeded fixture database the data genuinely is identical, so any
   * difference is real and the distinction should collapse.
   */
  it('strict mode makes every difference breaking', () => {
    const diffs = diffContracts(
      res({ body: { resolvedAt: '2026-01-01T00:00:00.000Z' } }),
      res({ body: { resolvedAt: null } })
    );
    assert.equal(classifyDiffs(diffs, { strict: true }).breaking.length, 1);
  });

  it('reports every difference rather than stopping at the first', () => {
    // During a port they cluster: one missing serialiser field shows up on every
    // endpoint that includes that object, and seeing all of them identifies the
    // single cause.
    const diffs = diffContracts(
      res({ status: 200, body: { a: 1, b: 'x', c: true } }),
      res({ status: 201, body: { a: '1' } })
    );
    assert.ok(diffs.length >= 4, `expected several diffs, got ${diffs.length}`);
  });
});

describe('responseContract', () => {
  it('reads headers from a Headers instance as well as a plain object', () => {
    const headers = new Headers({ 'content-type': 'application/json', vary: 'Authorization' });
    const contract = responseContract({ status: 200, headers, body: {} });

    assert.equal(contract.headers['content-type'], 'application/json');
    assert.equal(contract.headers.vary, 'Authorization');
  });

  it('records null for an absent compared header rather than omitting it', () => {
    // Omitting would make "absent" and "not compared" indistinguishable, and a
    // dropped header would silently pass.
    const contract = responseContract({ status: 200, headers: {}, body: {} });
    for (const name of COMPARED_HEADERS) {
      assert.ok(name in contract.headers, `${name} must be present as a key`);
      assert.equal(contract.headers[name], null);
    }
  });

  it('handles a non-JSON body without throwing', () => {
    const contract = responseContract({ status: 503, headers: {}, body: 'Service Unavailable' });
    assert.equal(contract.bodyShape, 'string');
  });
});
