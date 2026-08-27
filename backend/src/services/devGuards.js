/**
 * Shared safety helpers for the DEV Command Center.
 *
 * Three concerns that every mutating developer tool shares, kept in one place
 * because a rule implemented separately in nine route handlers is a rule that
 * is enforced in eight of them.
 *
 *   1. **Typed confirmation, verified on the server.** A confirmation dialog
 *      in the browser stops a mis-click and nothing else. The endpoint has to
 *      demand the phrase too, or "requires typed confirmation" is a property
 *      of the UI rather than of the action.
 *
 *   2. **Serialisation that cannot leak a secret.** BigInt from pg_catalog,
 *      Date objects, and — the part that matters — any field whose *name*
 *      looks credential-shaped. The logger already does this for log lines;
 *      an API response that shows a developer a database row needs the same
 *      rule, because the row viewer's whole purpose is to display columns
 *      chosen at runtime.
 *
 *   3. **Audit before the act.** Every mutating tool records what it is about
 *      to do and then does it. The ordering is deliberate: an action that
 *      fails after its audit row is written is investigable, while one that
 *      succeeds and then fails to record itself is not.
 */

import { ApiError } from '../utils/ApiError.js';
import { env } from '../config/env.js';

/**
 * Requires the caller to have typed an exact phrase.
 *
 * The phrase is chosen per action and is deliberately not "yes" or "confirm":
 * it names the thing being done, so a copy-pasted request body from one
 * emergency control cannot trigger a different one. Comparison is exact after
 * trimming — case included, because the point is that it was read.
 *
 * @param supplied  `req.body.confirm`
 * @param expected  the phrase this action demands
 * @param action    human description, used in the refusal message
 */
export const assertTypedConfirmation = (supplied, expected, action) => {
  if (typeof supplied !== 'string' || supplied.trim() !== expected) {
    throw new ApiError(
      400,
      `This action requires confirmation. To ${action}, send the exact phrase "${expected}" in the "confirm" field.`
    );
  }
};

/**
 * Refuses an action in production unless the caller acknowledged the
 * environment by name.
 *
 * Used by the Test Data Generator. Creating fake tickets on a development
 * database is routine; doing it on the live portal puts fabricated reports in
 * front of the council, so the environment name itself becomes the phrase.
 * Nothing is blocked outright — a maintainer who genuinely needs to reproduce
 * a production-only bug must be able to — but it cannot happen by reflex.
 */
export const assertEnvironmentAcknowledged = (supplied, action) => {
  if (env.nodeEnv !== 'production') return;
  assertTypedConfirmation(supplied, 'production', `${action} in production`);
};

/**
 * Field names whose values never appear in a DEV response.
 *
 * WHY THIS IS A LIST OF ANCHORED PATTERNS AND NOT ONE LOOSE REGEX
 * ------------------------------------------------------------
 * The first version of this borrowed REDACTED_KEY from lib/logger.js verbatim.
 * That was a mistake, and it shipped broken in a way that was silent until
 * somebody used the console: the logger's pattern is a deliberately loose
 * substring match, which is right for a log line — where a field called `key`
 * or `pass` is far more likely to be a credential than anything worth reading —
 * and wrong for structured API payloads, where those words are ordinary.
 *
 * Three collisions were found in production use, each turning a working tool
 * into one that displayed `[redacted]` where data belonged:
 *
 *   `key`     the identifier field across this API's own payloads — a feature
 *             flag's key, a settings key, a simulator workflow's key, a cleanup
 *             category's key. The Workflow Simulator was the clearest symptom:
 *             every workflow came back with the same redacted key, so the
 *             dropdown submitted "[redacted]" as the workflow name and two
 *             different inputs wrote to one slot in the same state object.
 *   `passed`  matched by a bare `pass`. Every pass/fail verdict in the
 *             simulator's step list read `[redacted]`.
 *   `authSessions`, `cachedSessions`
 *             matched by a bare `session`. Cache sizes and counts, not secrets.
 *
 * So each pattern below is written to match the credential and nothing else,
 * anchored where the name is a whole word. The rule is still fail-closed for
 * anything genuinely credential-shaped — `apiKey`, `anonKey`, `privateKey`,
 * `serviceRoleKey`, `accessToken` and friends are all matched — but it no
 * longer redacts identifiers and metrics.
 *
 * This remains a *second* line of defence. The first is that the Database
 * Record Viewer works from a per-model column allow-list which never names a
 * sensitive column (see devInspect.js), and the Environment Inspector works
 * from an explicit manifest (see devEnvironment.js). This catches the case
 * where a new column is added to an allow-listed model and someone widens the
 * select without thinking, and the case where a raw pg_catalog query returns a
 * column nobody anticipated.
 *
 * tests/devTools.test.mjs asserts both directions: that each credential shape
 * is redacted, and that each of the legitimate field names above survives.
 * Both halves matter — a rule that redacts too much is how the console broke.
 */
const SENSITIVE_FIELD_PATTERNS = [
  // Credentials. `pass(word|wd|phrase)` rather than a bare `pass`, which
  // matched `passed`, `bypassed` and anything else containing the word.
  /pass(word|wd|phrase)/i,
  /token/i,
  /secret/i,
  /credential/i,

  // Authorisation headers and their contents.
  /^authorization$/i,
  /bearer/i,
  /^jwt$/i,
  /cookie/i,

  // Supabase and Cloudinary keys, in every casing the codebase uses.
  /service_?role/i,
  /anon_?key/i,
  /api_?key/i,
  /private_?key/i,

  /*
   * Web Push subscription material.
   *
   * `p256dh` and `auth` are the two encryption keys; `keys` is the object that
   * holds them, matched as a whole word so the singular `key` is untouched.
   * `endpoint` is anchored so `endpointFingerprint` — which exists precisely so
   * two devices can be compared without exposing the URL — still comes through.
   */
  /p256dh/i,
  /^auth$/i,
  /^keys$/i,
  /^endpoint$/i,

  // Connection strings.
  /connection_?string/i,
  /^dsn$/i,
];

const isSensitiveField = (name) =>
  SENSITIVE_FIELD_PATTERNS.some((pattern) => pattern.test(name));

/** Exported for the tests, which assert both directions of the rule. */
export const __redaction = { patterns: SENSITIVE_FIELD_PATTERNS, isSensitiveField };

export const REDACTED = '[redacted]';

/**
 * Makes an arbitrary value safe to send as JSON from a DEV endpoint.
 *
 * Handles four things the raw values from Prisma and pg_catalog cannot be
 * serialised as-is:
 *
 *   - **BigInt.** `pg_total_relation_size()` returns int8, which Prisma maps
 *     to BigInt, which `JSON.stringify` throws on. Converted to Number, and
 *     to a string past 2^53 so a table size cannot be silently rounded.
 *   - **Date.** ISO strings, so the client formats rather than parses.
 *   - **Buffer.** Reported by length, never by content.
 *   - **Credential-shaped keys.** Replaced, at any depth.
 *
 * Depth- and breadth-capped: a Prisma object with unexpected relations
 * included could otherwise serialise most of the database into one response.
 */
export const safeJson = (value, depth = 0, seen = new WeakSet()) => {
  if (value === null || value === undefined) return value ?? null;

  if (typeof value === 'bigint') {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
  }

  if (value instanceof Date) return value.toISOString();

  if (Buffer.isBuffer(value)) return `[buffer ${value.length} bytes]`;

  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'function' || typeof value === 'symbol') return undefined;

  if (typeof value !== 'object') return String(value);

  /*
   * Prisma Decimal, and anything else that knows how to be a number.
   *
   * Postgres `numeric` arrives as a Decimal.js instance, whose own enumerable
   * fields are `{ s, e, d }` — sign, exponent and a digit array. Without this
   * branch the walk below treated it as a plain object and serialised those
   * internals, so a rounded millisecond figure reached the client as
   * `{"s":1,"e":4,"d":[58461,9000000]}`. React then threw "Objects are not
   * valid as a React child" and took the whole Database Diagnostics page down
   * with it.
   *
   * Duck-typed rather than imported: importing Prisma's Decimal here to run an
   * `instanceof` would tie a serialisation helper to the ORM, and the same
   * treatment is correct for any value that offers `toNumber`.
   *
   * A Decimal too large for a double becomes a string, matching what the BigInt
   * branch above does and for the same reason — silently rounding a number
   * somebody is reading as data is worse than changing its type.
   */
  if (typeof value.toNumber === 'function') {
    const asNumber = value.toNumber();
    return Number.isFinite(asNumber) ? asNumber : String(value);
  }

  if (depth > 8) return '[depth limit]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    const capped = value.slice(0, 500).map((item) => safeJson(item, depth + 1, seen));
    return value.length > 500 ? [...capped, `…${value.length - 500} more`] : capped;
  }

  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = isSensitiveField(key) ? REDACTED : safeJson(item, depth + 1, seen);
  }
  return out;
};

/**
 * A short, non-reversible fingerprint of a value.
 *
 * Used where two things need to be *compared* without either being shown —
 * "is this the same push endpoint as that one", "did this subscription
 * change". Truncated to 12 hex characters, which is ample for eyeballing
 * equality and useless for recovering the input.
 *
 * Deliberately never applied to a secret from the environment. A fingerprint
 * of an API key is still an oracle: it lets someone confirm a guess. The
 * Environment Inspector reports presence only, and this helper exists for
 * device identifiers, which are not secrets to the developer who can already
 * read the row.
 */
export const fingerprint = async (value) => {
  if (!value) return null;
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
};

/**
 * Clamps a page/limit pair.
 *
 * Every list endpoint in the console takes these, and an unbounded `?limit=`
 * is how a diagnostic list becomes an accidental full-table export — the same
 * reasoning as the moderation queue's cap in adminRoutes.js.
 */
export const paginate = (query = {}, { defaultLimit = 50, maxLimit = 200 } = {}) => {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(maxLimit, Math.max(1, Number(query.limit) || defaultLimit));
  return { page, limit, skip: (page - 1) * limit, take: limit };
};

/** `{ page, limit, total }` -> the shape every list response uses. */
export const pagination = (page, limit, total) => ({
  page,
  limit,
  total,
  pages: Math.max(1, Math.ceil(total / limit)),
});

/**
 * Postgres error code for "relation does not exist".
 *
 * The DEV console reads tables added by prisma/sql/13_dev_tools.sql. Code can
 * ship before SQL is applied, and when it does the right behaviour is one
 * tool reporting itself unavailable — not a 500 that makes the whole console
 * look broken. Same philosophy as settingsService.js failing open.
 */
export const MISSING_RELATION = '42P01';

/**
 * Prisma's own code for the same condition.
 *
 * This is the one that actually fires in practice and the one that was missed
 * first time round. Prisma does not surface the Postgres SQLSTATE for a query it
 * built itself — a missing table becomes `P2021` with the message "The table
 * `public.feature_flags` does not exist in the current database", which matches
 * neither `42P01` nor a regex looking for "relation ... does not exist". Only
 * `$queryRaw` failures carry the SQLSTATE, and then it is nested in `meta.code`
 * behind a `P2010`.
 *
 * So all three shapes have to be recognised, and the verification script caught
 * exactly this: the raw-SQL tools degraded correctly and the Prisma-model tools
 * returned 500.
 */
const PRISMA_TABLE_MISSING = 'P2021';

/** True when an error means "that table isn't there yet". */
export const isMissingRelation = (error) =>
  error?.code === MISSING_RELATION ||
  error?.code === PRISMA_TABLE_MISSING ||
  // `$queryRaw` failures: Prisma reports P2010 and nests the SQLSTATE.
  error?.meta?.code === MISSING_RELATION ||
  /relation .* does not exist/i.test(error?.message ?? '') ||
  /table .* does not exist in the current database/i.test(error?.message ?? '');

/**
 * Runs a query that depends on an optional table.
 *
 * Returns `{ available: false, reason }` instead of throwing when the table is
 * absent, and lets every other error propagate — a permissions failure or a
 * syntax error must not be disguised as "migration pending".
 */
export const withOptionalTable = async (fn, { migration, feature }) => {
  try {
    return { available: true, data: await fn() };
  } catch (error) {
    if (!isMissingRelation(error)) throw error;

    return {
      available: false,
      reason: `${feature} needs a database table that does not exist yet. Apply backend/prisma/sql/${migration}, then reload.`,
      migration,
    };
  }
};
