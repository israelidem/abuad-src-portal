/**
 * Response shape extraction and diffing, for API contract comparison.
 *
 * Phase 3.2 of the Cloudflare migration, and audit blocker B6. The Hono port
 * rewrites the HTTP layer under 132 endpoints. There is no component test layer
 * in the frontend and no response-level contract test anywhere, so without this
 * the port is a guess.
 *
 * ## Why shapes and not values
 *
 * The obvious design is to record a response from the Express API and assert the
 * Worker returns the same bytes. It does not work here, for a reason that is
 * structural rather than incidental: the two are hit at different times against a
 * live database. Between the recording and the replay a student files a ticket, a
 * counter moves, a timestamp advances. Byte comparison reports every one of those
 * as a regression, the output becomes noise, and a noisy contract test gets
 * switched off — which is worse than not having one.
 *
 * What must not change during a framework port is the *contract*: the status
 * code, the headers that clients depend on, the set of keys, their types, and
 * their nullability. `ticket.upvoteCount` being 3 rather than 4 is data.
 * `ticket.upvoteCount` becoming a string, or disappearing, is a broken client.
 *
 * So a response is reduced to a shape descriptor, and shapes are compared.
 *
 * ## What is still compared exactly
 *
 * Status code, and a named set of headers. Those are contract, not data, and a
 * port that quietly drops `Vary: Authorization` from a `private` cached response
 * is a cache-poisoning bug that no shape comparison would notice.
 *
 * ## Strings are classified, not just typed
 *
 * `'string'` alone would let a UUID become an arbitrary string, or an ISO
 * timestamp become a Unix epoch, without complaint. Both are breaking changes for
 * a client. So strings are narrowed to uuid / date-time / email / url / empty /
 * string, which is specific enough to catch a real change and loose enough to
 * ignore the value.
 *
 * Pure and dependency-free. Every function here is exercised by
 * tests/responseShape.test.mjs.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const URL_RE = /^https?:\/\/\S+$/;

/**
 * Narrows a string to a class.
 *
 * Order matters: a UUID is not an email, but a check for "contains @" before the
 * UUID test would misclassify nothing — whereas testing `URL_RE` before
 * `ISO_DATE_RE` would be wrong, because neither overlaps but the reader should
 * not have to work that out. Most specific first, cheapest first within that.
 */
export const classifyString = (value) => {
  if (value === '') return 'string:empty';
  if (UUID_RE.test(value)) return 'string:uuid';
  if (ISO_DATE_RE.test(value)) return 'string:date-time';
  if (EMAIL_RE.test(value)) return 'string:email';
  if (URL_RE.test(value)) return 'string:url';
  return 'string';
};

/**
 * Reduces a value to a canonical shape descriptor.
 *
 * Objects become `{ key: shape }` with keys sorted, so property order — which no
 * JSON client should depend on and which a framework change can easily alter —
 * is not treated as a difference.
 *
 * Arrays become `['array', <union of element shapes>]`. The union is the whole
 * point: a list of 3 tickets and a list of 5 tickets have the same shape, which
 * is what lets this run against a live, changing database. An empty array is
 * `['array', 'unknown']` and unifies with anything, because a page that happens
 * to be empty must not be reported as a contract change.
 *
 * @param depth guards against a pathological nesting depth. Nothing in this API
 *   comes close; the cap exists so a malformed or cyclic payload cannot hang the
 *   comparison.
 */
export const shapeOf = (value, depth = 0) => {
  if (depth > 24) return 'too-deep';

  if (value === null) return 'null';
  if (value === undefined) return 'undefined';

  if (Array.isArray(value)) {
    if (value.length === 0) return ['array', 'unknown'];
    return ['array', value.map((v) => shapeOf(v, depth + 1)).reduce(unifyShapes)];
  }

  switch (typeof value) {
    case 'string':
      return classifyString(value);
    case 'number':
      // Integer and float are distinguished: a count that becomes fractional, or
      // a rating that loses its decimal, is a real change in what a client can
      // render.
      return Number.isInteger(value) ? 'integer' : 'number';
    case 'boolean':
      return 'boolean';
    case 'object': {
      const shape = {};
      for (const key of Object.keys(value).sort()) {
        shape[key] = shapeOf(value[key], depth + 1);
      }
      return shape;
    }
    default:
      return typeof value;
  }
};

/**
 * Combines two shapes into one that describes both.
 *
 * Needed because a JSON array is not required to be homogeneous, and this API's
 * are not: a ticket list contains tickets whose optional fields are present on
 * some rows and null on others. Unifying rather than picking the first element
 * means `[{a: 'string'}, {a: 'null'}]` becomes `{a: 'string|null'}` instead of
 * reporting a difference that depends on which row came back first.
 */
export const unifyShapes = (a, b) => {
  if (a === 'unknown') return b;
  if (b === 'unknown') return a;
  if (a === b) return a;

  const aIsArr = Array.isArray(a);
  const bIsArr = Array.isArray(b);

  if (aIsArr && bIsArr) return ['array', unifyShapes(a[1], b[1])];

  const aIsObj = a && typeof a === 'object' && !aIsArr;
  const bIsObj = b && typeof b === 'object' && !bIsArr;

  if (aIsObj && bIsObj) {
    const merged = {};
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)]).values()) {
      if (key in a && key in b) merged[key] = unifyShapes(a[key], b[key]);
      // A key present on only some elements becomes optional rather than a
      // difference. Optionality is part of the contract and is preserved as such.
      else merged[key] = `${(key in a ? a[key] : b[key])}|absent`;
    }
    return Object.fromEntries(Object.keys(merged).sort().map((k) => [k, merged[k]]));
  }

  // Scalars that differ become a union, sorted so the descriptor is stable
  // regardless of which side was seen first.
  return [String(a), String(b)].sort().join('|');
};

/** Renders a shape as a stable string, for display and for equality. */
export const describeShape = (shape) => {
  if (Array.isArray(shape)) return `${describeShape(shape[1])}[]`;
  if (shape && typeof shape === 'object') {
    return `{${Object.keys(shape).map((k) => `${k}:${describeShape(shape[k])}`).join(',')}}`;
  }
  return String(shape);
};

/**
 * Headers compared exactly, and why each one is here.
 *
 * A framework port can drop a header without any test noticing, and three of
 * these are load-bearing:
 *
 *   content-type   a client that expected JSON and receives text/html has no
 *                  useful error to show
 *   cache-control  the difference between a 30s private cache and no cache is
 *                  the difference between the Phase 0A.5 traffic reduction
 *                  working and not
 *   vary           `Vary: Authorization` on a `private` response is what stops a
 *                  shared browser profile serving one account's data to another.
 *                  Dropping it is a data-leak bug that a shape comparison cannot
 *                  see.
 *
 * `content-type` has its parameters stripped: a charset appearing or
 * disappearing is not a contract change.
 */
export const COMPARED_HEADERS = ['content-type', 'cache-control', 'vary'];

/**
 * Headers whose PRESENCE is contract but whose value is per-request.
 *
 * `x-request-id` is a fresh UUID every time (middleware/requestContext.js:26).
 * Comparing the value would fail always; not comparing it at all would let the
 * port silently stop emitting the header that `/api/dev/trace/:requestId`
 * depends on.
 */
export const PRESENCE_ONLY_HEADERS = ['x-request-id'];

const normaliseHeaderValue = (name, value) => {
  if (value === null || value === undefined) return null;
  if (name === 'content-type') return String(value).split(';')[0].trim().toLowerCase();
  return String(value).trim();
};

/**
 * Reduces a response to its comparable contract.
 *
 * @param status  HTTP status
 * @param headers a plain object or a Headers instance
 * @param body    the parsed JSON body, or a string for non-JSON
 */
export const responseContract = ({ status, headers, body }) => {
  const get = (name) =>
    typeof headers?.get === 'function' ? headers.get(name) : headers?.[name] ?? headers?.[name.toLowerCase()];

  const compared = {};
  for (const name of COMPARED_HEADERS) {
    compared[name] = normaliseHeaderValue(name, get(name));
  }

  const presence = {};
  for (const name of PRESENCE_ONLY_HEADERS) {
    presence[name] = get(name) !== null && get(name) !== undefined;
  }

  return {
    status,
    headers: compared,
    headerPresence: presence,
    bodyShape: shapeOf(body),
  };
};

/**
 * Diffs two contracts.
 *
 * @returns an array of `{ kind, path, expected, actual }`. Empty means the two
 *   are contract-identical.
 *
 * Every difference is reported rather than stopping at the first, because during
 * a port they cluster: one missing serialiser field shows up on every endpoint
 * that includes that object, and seeing all of them at once is what identifies
 * the single cause.
 */
export const diffContracts = (expected, actual) => {
  const diffs = [];

  if (expected.status !== actual.status) {
    diffs.push({
      kind: 'status',
      path: '',
      expected: expected.status,
      actual: actual.status,
    });
  }

  for (const name of COMPARED_HEADERS) {
    if (expected.headers[name] !== actual.headers[name]) {
      diffs.push({
        kind: 'header',
        path: name,
        expected: expected.headers[name],
        actual: actual.headers[name],
      });
    }
  }

  for (const name of PRESENCE_ONLY_HEADERS) {
    if (expected.headerPresence[name] !== actual.headerPresence[name]) {
      diffs.push({
        kind: 'header-presence',
        path: name,
        expected: expected.headerPresence[name],
        actual: actual.headerPresence[name],
      });
    }
  }

  diffShapes(expected.bodyShape, actual.bodyShape, '', diffs);

  return diffs;
};

/**
 * Walks two shapes in parallel, reporting differences by path.
 *
 * Recursing rather than comparing rendered strings so the output names the field
 * that changed. `{ticket:{id:string:uuid,...40 more}}` differing from another
 * 40-field descriptor is unactionable; `body.ticket.upvoteCount: integer ->
 * string` is a one-line fix.
 */
export const diffShapes = (expected, actual, path, diffs = []) => {
  const at = path || 'body';

  /*
   * `unknown` matches anything, mirroring unifyShapes.
   *
   * It is what an empty array reduces to, and an empty array is a page that
   * happened to have no rows — not a contract change. Without this, an endpoint
   * that returned no tickets on one run and two on the other is reported as
   * `unknown[]` versus `{...}[]`, which is precisely the false positive the whole
   * shape approach exists to avoid. Caught by a test rather than in production
   * use, which is the point of having one.
   */
  if (expected === 'unknown' || actual === 'unknown') return diffs;

  const expIsArr = Array.isArray(expected);
  const actIsArr = Array.isArray(actual);

  if (expIsArr && actIsArr) {
    diffShapes(expected[1], actual[1], `${at}[]`, diffs);
    return diffs;
  }

  const expIsObj = expected && typeof expected === 'object' && !expIsArr;
  const actIsObj = actual && typeof actual === 'object' && !actIsArr;

  if (expIsObj && actIsObj) {
    for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
      if (!(key in actual)) {
        diffs.push({
          kind: 'missing-field',
          path: `${at}.${key}`,
          expected: describeShape(expected[key]),
          actual: 'absent',
        });
      } else if (!(key in expected)) {
        diffs.push({
          kind: 'extra-field',
          path: `${at}.${key}`,
          expected: 'absent',
          actual: describeShape(actual[key]),
        });
      } else {
        diffShapes(expected[key], actual[key], `${at}.${key}`, diffs);
      }
    }
    return diffs;
  }

  if (describeShape(expected) !== describeShape(actual)) {
    /*
     * `null` versus a concrete type is called out separately from an outright
     * type change. It is the single most common false positive when comparing
     * against live data — an optional field that happened to be populated on one
     * run and not the other — and conflating it with `integer -> string` would
     * bury the real breakages.
     */
    const nullable =
      isNullVariant(expected, actual) || isNullVariant(actual, expected);

    diffs.push({
      kind: nullable ? 'nullability' : 'type',
      path: at,
      expected: describeShape(expected),
      actual: describeShape(actual),
    });
  }

  return diffs;
};

/** True when `b` is `a` with null or absence added, or vice versa. */
const isNullVariant = (a, b) => {
  const as = describeShape(a);
  const bs = describeShape(b);
  if (as === 'null' || as === 'absent') return true;
  const parts = bs.split('|');
  return parts.includes(as) && (parts.includes('null') || parts.includes('absent'));
};

/**
 * Splits a diff list into breaking and tolerable.
 *
 * Nullability and extra fields are reported but do not fail a run by default,
 * because both are overwhelmingly caused by the data differing between two
 * points in time rather than by the port. A missing field, a changed type or a
 * changed status is a broken client every time.
 *
 * `strict` collapses the distinction, for a run against a seeded fixture
 * database where the data genuinely is identical and any difference is real.
 */
export const classifyDiffs = (diffs, { strict = false } = {}) => {
  const breakingKinds = new Set(['status', 'header', 'header-presence', 'missing-field', 'type']);
  const breaking = diffs.filter((d) => (strict ? true : breakingKinds.has(d.kind)));
  const tolerable = diffs.filter((d) => !breaking.includes(d));
  return { breaking, tolerable };
};
