/**
 * Administrative audit trail.
 *
 * The `audit_logs` table and a local helper already existed in
 * adminRoutes.js, but three things limited it:
 *
 *   1. **Write-only.** Rows went in and nothing ever read them, so the
 *      trail could not answer a question without direct SQL access.
 *   2. **Route-local.** Only admin routes could reach the helper, so
 *      ticket status changes and assignments — the actions students
 *      actually dispute — were never recorded.
 *   3. **Silent on failure.** `catch {}` meant a broken audit write looked
 *      exactly like an action nobody had performed.
 *
 * The shape the brief asks for is Admin / Action / Target / Timestamp /
 * Previous value / New value. `changes()` below produces the last two as a
 * field-by-field diff, so "changed the ticket" becomes "changed status from
 * PENDING to IN_PROGRESS".
 *
 * Still deliberately non-fatal: an admin's action must not fail because
 * its audit row didn't write. The difference is that it now says so.
 */

import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';

/**
 * Fields that must never be written to the audit metadata.
 *
 * The trail is readable by admins, so it's a lower bar than the database
 * itself: recording a matric number in a diff would expose the identity
 * behind an anonymous ticket to anyone reading the log.
 */
const NEVER_RECORD = new Set([
  'password',
  'matricNumber',
  'matric_number',
  'authorId', // the anonymity link — traceable via the ticket row, not here
  'accessToken',
  'refreshToken',
]);

/**
 * Builds a `{ field: { from, to } }` diff of what actually changed.
 *
 * Only differing fields are included — a PATCH that sends the whole form
 * back would otherwise record thirty unchanged values and bury the one
 * that moved.
 *
 * Dates are normalised to ISO strings so that a Date and its serialised
 * form don't read as a change.
 */
export const changes = (before = {}, after = {}) => {
  const diff = {};

  for (const key of Object.keys(after)) {
    if (NEVER_RECORD.has(key)) continue;

    const normalise = (v) => (v instanceof Date ? v.toISOString() : v);
    const from = normalise(before?.[key]);
    const to = normalise(after[key]);

    if (from === to) continue;
    // Objects would need a deep compare; the fields worth auditing here
    // are all scalars, so anything else is skipped rather than guessed at.
    if (typeof to === 'object' && to !== null) continue;

    diff[key] = { from: from ?? null, to: to ?? null };
  }

  return Object.keys(diff).length ? diff : null;
};

/**
 * Reserved metadata key holding the request id that produced the row.
 *
 * A constant rather than a literal because two places need to agree on it:
 * the writer below, and `auditChanges()`, which strips it back out so a
 * previous/new-value diff does not grow a phantom "requestId" field.
 */
export const AUDIT_REQUEST_ID_KEY = 'requestId';

/** Merges the request id into the caller's metadata. */
const withRequestId = (req, metadata) => {
  const requestId = req?.id ?? null;

  if (!metadata) return requestId ? { [AUDIT_REQUEST_ID_KEY]: requestId } : undefined;
  if (!requestId) return metadata;

  // Caller's own fields win. The id is bookkeeping, and silently overwriting
  // a recorded value with it would be a worse bug than losing the id.
  return { [AUDIT_REQUEST_ID_KEY]: requestId, ...metadata };
};

/**
 * The caller-supplied part of an audit row's metadata.
 *
 * Use this rather than reading `metadata` directly when presenting a
 * previous/new value diff, so the reserved request id does not appear as
 * though somebody changed a field called "requestId".
 */
export const auditChanges = (metadata) => {
  if (!metadata || typeof metadata !== 'object') return metadata ?? null;

  const { [AUDIT_REQUEST_ID_KEY]: _ignored, ...rest } = metadata;
  return Object.keys(rest).length ? rest : null;
};

/**
 * Records an administrative action.
 *
 * @param req          Express request — supplies actor, IP and request id.
 * @param action       Dotted verb, e.g. 'user.role_change'. Kept stable so
 *                     the trail stays filterable as the code changes.
 * @param entityType   'Profile' | 'Ticket' | 'AppSettings' | 'Department' …
 * @param entityId     Row the action targeted.
 * @param metadata     Free-form context; pass `changes(before, after)` for
 *                     a previous/new value diff.
 */
export const recordAudit = async (req, action, entityType, entityId, metadata) => {
  try {
    await prisma.auditLog.create({
      data: {
        actorId: req.user?.id ?? null,
        action,
        entityType,
        entityId: entityId ?? null,
        /*
         * The request id travels with the row.
         *
         * Without it the audit trail and the access log were two separate
         * universes: the log could say a request 500'd and the trail could
         * say a setting changed, and nothing tied the two together. The DEV
         * console's Request/Trace ID Search exists to answer "what happened
         * during this one request", and it can only do that if the audit
         * rows carry the id.
         *
         * Stored under a reserved `requestId` key alongside the caller's
         * metadata rather than in a new column: adding a column would mean a
         * migration on the busiest write path in the audit system for a field
         * that is only ever read by one diagnostic screen. Readers that want
         * the diff on its own use `auditChanges()` below.
         */
        metadata: withRequestId(req, metadata),
        ipAddress: req.ip,
      },
    });

    // Mirrored to the log so the action is visible in log search too, and
    // survives even if the row itself is later deleted.
    (req.log ?? logger).info(`audit.${action}`, {
      actorId: req.user?.id,
      entityType,
      entityId,
      ...(metadata ? { changes: metadata } : {}),
    });
  } catch (error) {
    // Non-fatal, but no longer invisible: a missing audit row is now
    // distinguishable from an action that never happened.
    (req.log ?? logger).error('audit.write_failed', {
      action,
      entityType,
      entityId,
      actorId: req.user?.id,
      err: error,
    });
  }
};
