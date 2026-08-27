/**
 * The fixes from this round, pinned so they cannot regress.
 *
 * Each `describe` below corresponds to something that was reported as broken and
 * is now fixed. The tests are deliberately written against the *mechanism* rather
 * than the symptom, because the symptom is what was noticed and the mechanism is
 * what will break again.
 *
 * Nothing here needs a database or a running server: the modules under test are
 * imported for their pure functions and schemas.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { createTicketSchema, flagCommentSchema } from '../src/validators/ticketSchemas.js';
import { SETTINGS } from '../src/config/settingsRegistry.js';
import { __redaction, safeJson, REDACTED } from '../src/services/devGuards.js';
import { ticketListInclude, ticketInclude } from '../src/services/ticketService.js';
import { authCacheStats } from '../src/services/authCache.js';
import {
  recordError,
  listErrors,
  __testing as telemetryTesting,
} from '../src/services/devTelemetry.js';
import { SIMULATIONS, runSimulation } from '../src/services/devDataTools.js';
import { cacheFor, noCache } from '../src/middleware/httpCache.js';

// ------------------------------------------------------------
// #9 — the attachment limit setting was unusable above 5
// ------------------------------------------------------------

describe('attachment limit', () => {
  /*
   * The bug: two limits for one rule, and the invisible one was lower.
   *
   * `maxAttachmentsPerTicket` is admin-editable up to 10 and enforced in the POST
   * handler. The request schema independently capped the array at 5, so raising
   * the setting to 8 changed what the form offered and nothing else — the eighth
   * file was rejected by a validator whose message contradicted the setting the
   * admin had just changed.
   */
  test('the schema ceiling is at least the registry maximum', () => {
    const registryMax = SETTINGS.maxAttachmentsPerTicket.max;

    const attachment = (n) => ({
      storagePath: `path/${n}.jpg`,
      mimeType: 'image/jpeg',
      sizeBytes: 1024,
    });

    const base = {
      faculty: 'Engineering',
      category: 'ICT',
      description: 'The wifi in the engineering block has been down since Monday morning.',
      locationText: 'Engineering block',
    };

    const atMax = createTicketSchema.safeParse({
      ...base,
      attachments: Array.from({ length: registryMax }, (_, i) => attachment(i)),
    });

    assert.equal(
      atMax.success,
      true,
      `the schema must accept ${registryMax} attachments, since an admin can set that`
    );
  });

  test('the schema still refuses more than the registry allows', () => {
    const registryMax = SETTINGS.maxAttachmentsPerTicket.max;

    const result = createTicketSchema.safeParse({
      faculty: 'Engineering',
      category: 'ICT',
      description: 'The wifi in the engineering block has been down since Monday morning.',
      locationText: 'Engineering block',
      attachments: Array.from({ length: registryMax + 1 }, (_, i) => ({
        storagePath: `path/${i}.jpg`,
        mimeType: 'image/jpeg',
        sizeBytes: 1024,
      })),
    });

    // The schema is a bound on the request, not the portal's policy — the per-
    // portal cap is enforced in the handler with a message naming the number.
    assert.equal(result.success, false);
  });
});

// ------------------------------------------------------------
// #10 — admins could not flag a comment
// ------------------------------------------------------------

describe('comment flagging', () => {
  test('a reason is required and must be substantive', () => {
    /*
     * Mandatory here, unlike on a ticket flag. A flagged comment goes into the
     * moderation queue and somebody else decides whether it stays up; that
     * decision is unreviewable if the flag arrived with no explanation.
     */
    assert.equal(flagCommentSchema.safeParse({}).success, false);
    assert.equal(flagCommentSchema.safeParse({ reason: '' }).success, false);
    assert.equal(flagCommentSchema.safeParse({ reason: 'bad' }).success, false);

    assert.equal(flagCommentSchema.safeParse({ reason: 'Personal attack on the reporter.' }).success, true);
  });

  test('the reason is bounded', () => {
    assert.equal(flagCommentSchema.safeParse({ reason: 'x'.repeat(501) }).success, false);
  });
});

// ------------------------------------------------------------
// #7 — the simulator reported "Unknown workflow"
// ------------------------------------------------------------

describe('workflow simulator', () => {
  /*
   * The cause was not in the simulator at all: `safeJson` was redacting the
   * `key` field out of the catalog, so the client's dropdown submitted the
   * literal string "[redacted]" and the server refused it.
   *
   * The redaction fix is asserted in devTools.test.mjs. What is asserted here is
   * the property that makes the round trip work: every workflow the catalog
   * advertises must survive serialisation with its key intact, and must be
   * accepted by name.
   */
  test('every advertised workflow key survives safeJson', () => {
    const catalog = Object.entries(SIMULATIONS).map(([key, value]) => ({ key, ...value }));
    const serialised = safeJson(catalog);

    for (const [index, entry] of serialised.entries()) {
      assert.equal(entry.key, catalog[index].key, 'workflow key must not be redacted');
      assert.notEqual(entry.key, REDACTED);

      for (const [inputIndex, input] of (entry.inputs ?? []).entries() ) {
        assert.equal(
          input.key,
          catalog[index].inputs[inputIndex].key,
          'input field key must not be redacted'
        );
      }
    }
  });

  test('input field keys within one workflow stay distinct after serialisation', () => {
    /*
     * The second-order symptom. Redacting every `key` to the same string meant
     * the signup workflow's two inputs — email and matric number — became the
     * same field name, so typing in one overwrote the other. The screenshot
     * showed an email address in both boxes.
     */
    for (const [name, definition] of Object.entries(SIMULATIONS)) {
      const keys = safeJson(definition.inputs).map((input) => input.key);
      assert.equal(
        new Set(keys).size,
        keys.length,
        `${name}: input keys collide after serialisation`
      );
    }
  });

  test('an unknown workflow is refused by name, not silently accepted', async () => {
    await assert.rejects(
      () => runSimulation({ workflow: 'no-such-workflow', input: {} }),
      /Unknown workflow/
    );
  });

  test('the redacted placeholder is not itself a valid workflow', async () => {
    // The exact request the broken client was making.
    await assert.rejects(
      () => runSimulation({ workflow: '[redacted]', input: {} }),
      /Unknown workflow/
    );
  });
});

// ------------------------------------------------------------
// #6 — client errors claimed to be logged and were not
// ------------------------------------------------------------

describe('client error reporting', () => {
  test('a browser crash is recorded and distinguishable from a server error', () => {
    telemetryTesting.reset();

    recordError({
      source: 'client',
      requestId: 'req-1',
      method: 'BROWSER',
      path: '/dev/db-diagnostics',
      status: 0,
      name: 'TypeError',
      message: 'Objects are not valid as a React child',
      context: { componentStack: '    at DbDiagnosticsPanel', appVersion: '2.0.0' },
    });

    recordError({
      requestId: 'req-2',
      method: 'GET',
      path: '/api/tickets',
      status: 500,
      name: 'PrismaClientKnownRequestError',
      message: 'boom',
    });

    const all = listErrors();
    assert.equal(all.matched, 2);

    // The tabs in the UI count on this.
    assert.equal(all.bySource.client, 1);
    assert.equal(all.bySource.server, 1);

    assert.equal(listErrors({ source: 'client' }).matched, 1);
    assert.equal(listErrors({ source: 'server' }).matched, 1);
  });

  test('a server error defaults to the server source', () => {
    telemetryTesting.reset();
    recordError({ requestId: 'r', status: 500, message: 'x' });

    assert.equal(listErrors().entries[0].source, 'server');
  });

  test('client context is kept but bounded', () => {
    telemetryTesting.reset();

    recordError({
      source: 'client',
      message: 'x',
      context: Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [`field${i}`, 'y'.repeat(1000)])
      ),
    });

    const [entry] = listErrors().entries;

    // Capped in both directions: at most 12 keys, each value truncated.
    assert.ok(Object.keys(entry.context).length <= 12);
    for (const value of Object.values(entry.context)) {
      assert.ok(value.length <= 301, 'context values must be truncated');
    }
  });
});

// ------------------------------------------------------------
// #12 — performance
// ------------------------------------------------------------

describe('ticket list query shape', () => {
  /*
   * Prisma issues one query per included relation, so the list's include is a
   * direct multiplier on how many round trips a page load costs. The detail view
   * legitimately needs all of them; the list rendered none of the expensive ones.
   */
  test('the list include omits relations the list does not render', () => {
    const include = ticketListInclude('user-1');

    for (const relation of ['attachments', 'rating', 'assignedTo', '_count']) {
      assert.equal(
        relation in include,
        false,
        `${relation} is not rendered by a ticket card and must not be fetched for the list`
      );
    }
  });

  test('the detail include still carries everything the detail page renders', () => {
    for (const relation of ['attachments', 'rating', 'assignedTo', 'author', 'departmentRef']) {
      assert.ok(relation in ticketInclude, `the detail view needs ${relation}`);
    }
  });

  test('the viewer’s vote is folded into the list query rather than fetched after it', () => {
    /*
     * The list route used to issue a separate `ticketVote.findMany` once the page
     * came back, which could not start until the ids were known — a strictly
     * serial round trip on every authenticated request, for one boolean per card.
     */
    const include = ticketListInclude('user-1');

    assert.ok(include.votes, 'the vote lookup must be nested in the list query');
    assert.deepEqual(include.votes.where, { userId: 'user-1' });
    assert.equal(include.votes.take, 1, 'one row is enough to answer "has this viewer voted"');
  });

  test('an anonymous viewer gets no vote relation at all', () => {
    // There is nobody to have voted, so fetching it would be a query for a
    // question that cannot have an answer.
    assert.equal('votes' in ticketListInclude(null), false);
  });
});

describe('session cache TTL', () => {
  test('is long enough to span a page burst and short enough to stay a backstop', () => {
    const { ttlMs } = authCacheStats();

    // Raised from 6s, which expired between one click and the next and made
    // every subsequent request pay a 200-400ms Supabase Auth round trip.
    assert.ok(ttlMs >= 20_000, 'a TTL under ~20s expires between ordinary interactions');

    // The ceiling is the same judgement documented on TTL_MS: at minutes,
    // correctness would rest on the invalidation hooks alone.
    assert.ok(ttlMs <= 30_000, 'must stay in the seconds range');
  });
});

describe('HTTP cache headers', () => {
  /** Minimal Express doubles — enough to observe what the middleware sets. */
  const fakeRes = () => {
    const headers = {};
    return {
      statusCode: 200,
      headers,
      setHeader: (name, value) => {
        headers[name] = value;
      },
      json(body) {
        this.sent = body;
        return this;
      },
    };
  };

  test('sets a private, revalidating Cache-Control on a successful GET', () => {
    const res = fakeRes();
    cacheFor(60)({ method: 'GET' }, res, () => {});
    res.json({ ok: true });

    assert.match(res.headers['Cache-Control'], /private/);
    assert.match(res.headers['Cache-Control'], /max-age=60/);
    assert.match(res.headers['Cache-Control'], /stale-while-revalidate=240/);
  });

  test('varies on Authorization for a private response', () => {
    // Two accounts share one browser profile's cache. Without this, signing out
    // and in as somebody else could serve the previous account's response.
    const res = fakeRes();
    cacheFor(60)({ method: 'GET' }, res, () => {});
    res.json({ ok: true });

    assert.equal(res.headers.Vary, 'Authorization');
  });

  test('a public response does not vary on Authorization', () => {
    const res = fakeRes();
    cacheFor(30, { scope: 'public' })({ method: 'GET' }, res, () => {});
    res.json({ ok: true });

    assert.match(res.headers['Cache-Control'], /public/);
    assert.equal(res.headers.Vary, undefined);
  });

  test('never caches a non-2xx response', () => {
    // A cached 500 or 403 outlives the condition that caused it.
    for (const status of [304, 400, 401, 403, 500, 503]) {
      const res = fakeRes();
      res.statusCode = status;
      cacheFor(60)({ method: 'GET' }, res, () => {});
      res.json({ error: 'x' });

      assert.equal(
        res.headers['Cache-Control'],
        undefined,
        `a ${status} must not be cacheable`
      );
    }
  });

  test('never caches a mutating method', () => {
    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
      const res = fakeRes();
      cacheFor(60)({ method }, res, () => {});
      res.json({ ok: true });

      assert.equal(res.headers['Cache-Control'], undefined, `${method} must not be cacheable`);
    }
  });

  test('noCache is explicit rather than relying on browser heuristics', () => {
    const res = fakeRes();
    noCache({ method: 'GET' }, res, () => {});
    assert.equal(res.headers['Cache-Control'], 'no-store');
  });
});

// ------------------------------------------------------------
// Redaction, both directions
// ------------------------------------------------------------

describe('the redaction rule is precise in both directions', () => {
  const { isSensitiveField } = __redaction;

  test('matches every credential shape the codebase actually uses', () => {
    for (const name of [
      'password',
      'passwd',
      'passphrase',
      'accessToken',
      'refresh_token',
      'apiKey',
      'api_key',
      'anonKey',
      'anon_key',
      'privateKey',
      'private_key',
      'SUPABASE_SERVICE_ROLE_KEY',
      'serviceRoleKey',
      'authorization',
      'cookie',
      'jwt',
      'secret',
      'CLOUDINARY_API_SECRET',
      'credential',
      'p256dh',
      'auth',
      'keys',
      'endpoint',
      'connectionString',
      'connection_string',
      'dsn',
    ]) {
      assert.equal(isSensitiveField(name), true, `${name} must be redacted`);
    }
  });

  test('leaves the ordinary field names this API returns alone', () => {
    for (const name of [
      // Identifiers.
      'key',
      'id',
      'entityId',
      'requestId',
      // Verdicts and metrics.
      'passed',
      'bypassed',
      'authSessions',
      'cachedSessions',
      'sessionCache',
      // Comparable-not-recoverable fingerprints.
      'endpointFingerprint',
      // Ordinary words that merely contain a sensitive substring.
      'keyboard',
      'authored',
      'authorId',
      'author',
    ]) {
      assert.equal(isSensitiveField(name), false, `${name} must NOT be redacted`);
    }
  });
});
