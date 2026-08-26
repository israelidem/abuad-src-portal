/**
 * Feature flags.
 *
 * WHY THIS IS NOT A SETTING
 * ------------------------------------------------------------
 * The portal already has a settings system, and it is a good one:
 * `app_settings` is a typed single-row table described exactly once in
 * config/settingsRegistry.js, from which the validator, the defaults, the
 * public payload and the admin form are all derived. That design is what makes
 * settings trustworthy — every setting has a real column type, a
 * database-level default, and a named file that enforces it.
 *
 * It is also, deliberately, a *closed* set. Adding a setting means a migration
 * and a registry entry, and the registry refuses an entry that cannot name the
 * file enforcing it. That is correct for "should anonymous tickets be allowed",
 * and wrong for "is the new comment editor on for a tenth of users this week" —
 * a thing that is created on Monday, ramped on Wednesday and deleted on Friday.
 * Forcing the second into the first means a migration per experiment.
 *
 * So flags are a separate, open, key-value table with a deliberately narrow
 * feature set: enabled/disabled, a rollout percentage, and a description. No
 * targeting rules, no segments, no expression language. Every one of those
 * would be a small evaluation engine whose behaviour has to be reasoned about
 * during an incident, which is the opposite of what a kill switch is for.
 *
 * ROLLOUT IS STABLE, NOT RANDOM
 * ------------------------------------------------------------
 * `evaluate` hashes the flag key together with a subject id. A given user
 * therefore gets the same answer for the same flag on every request, which is
 * the only version of a percentage rollout that is usable: a coin flip per
 * request would show a user the new editor on one page load and the old one on
 * the next, and any bug report about it would be unreproducible.
 *
 * Including the flag key in the hash — rather than hashing the user id alone —
 * means two flags at 10% do not select the same 10% of users. Without that,
 * the same small group of people would be the test population for everything,
 * and their experience would diverge from the portal's in a way no percentage
 * suggests.
 *
 * DEGRADED OPERATION
 * ------------------------------------------------------------
 * The table comes from prisma/sql/13_dev_tools.sql. If it has not been applied,
 * every read here reports the feature unavailable and every *evaluation*
 * returns the flag's default of off. That direction is not arbitrary: a flag
 * that fails on would enable unreleased behaviour the moment the database
 * hiccuped, so unknown means off, always.
 */

import { createHash } from 'node:crypto';

import { prisma } from '../lib/prisma.js';
import { logger } from '../lib/logger.js';
import { ApiError } from '../utils/ApiError.js';
import { isMissingRelation, safeJson } from './devGuards.js';

/**
 * Mirrors the CHECK constraint in the migration.
 *
 * Validated here as well as in the database because the error a constraint
 * produces ("violates check constraint feature_flags_key_shape") is not an
 * explanation. The shape itself is restricted to what is safe to embed in
 * source code and in a URL, and it forbids leading/trailing whitespace, which
 * is how a key becomes a second invisible flag that looks identical.
 */
const KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{1,80}$/;

export const assertValidKey = (key) => {
  if (typeof key !== 'string' || !KEY_PATTERN.test(key)) {
    throw new ApiError(
      400,
      'A flag key must be lowercase and 2–81 characters, using only letters, digits, dots, dashes and underscores — it is referenced from source code.'
    );
  }
  return key;
};

const SELECT = {
  key: true,
  description: true,
  isEnabled: true,
  rolloutPercentage: true,
  metadata: true,
  createdAt: true,
  updatedAt: true,
  createdBy: { select: { id: true, fullName: true, role: true } },
  updatedBy: { select: { id: true, fullName: true, role: true } },
};

/**
 * The migration-pending answer, shared by every read.
 *
 * Returned rather than thrown so the console renders one unavailable panel
 * instead of a failed page — the same reasoning as settingsService.js failing
 * open on a settings read error.
 */
const unavailable = () => ({
  available: false,
  flags: [],
  reason:
    'Feature flags need a table that does not exist yet. Apply backend/prisma/sql/13_dev_tools.sql, then reload.',
  migration: '13_dev_tools.sql',
});

export const listFlags = async () => {
  try {
    const flags = await prisma.featureFlag.findMany({
      select: SELECT,
      orderBy: [{ isEnabled: 'desc' }, { key: 'asc' }],
      // Bounded for the same reason as the moderation word list: a runaway
      // import should not become a multi-megabyte response.
      take: 500,
    });

    return {
      available: true,
      flags: safeJson(flags),
      summary: {
        total: flags.length,
        enabled: flags.filter((f) => f.isEnabled).length,
        // A flag that is on at less than 100% is mid-rollout, which is the
        // set somebody is actively watching.
        partial: flags.filter((f) => f.isEnabled && f.rolloutPercentage < 100).length,
      },
    };
  } catch (error) {
    if (isMissingRelation(error)) return unavailable();
    throw error;
  }
};

export const getFlag = async (key) => {
  try {
    const flag = await prisma.featureFlag.findUnique({ where: { key }, select: SELECT });
    return flag ? safeJson(flag) : null;
  } catch (error) {
    if (isMissingRelation(error)) return null;
    throw error;
  }
};

export const createFlag = async ({ key, description, isEnabled, rolloutPercentage, metadata }, actorId) => {
  assertValidKey(key);

  try {
    return safeJson(
      await prisma.featureFlag.create({
        data: {
          key,
          description: description ?? null,
          isEnabled: Boolean(isEnabled),
          rolloutPercentage: rolloutPercentage ?? 0,
          metadata: metadata ?? undefined,
          createdById: actorId,
          updatedById: actorId,
        },
        select: SELECT,
      })
    );
  } catch (error) {
    if (error?.code === 'P2002') {
      throw new ApiError(409, `A flag called "${key}" already exists.`);
    }
    if (isMissingRelation(error)) {
      throw new ApiError(503, unavailable().reason);
    }
    throw error;
  }
};

export const updateFlag = async (key, data, actorId) => {
  try {
    return safeJson(
      await prisma.featureFlag.update({
        where: { key },
        data: { ...data, updatedById: actorId, updatedAt: new Date() },
        select: SELECT,
      })
    );
  } catch (error) {
    if (error?.code === 'P2025') throw new ApiError(404, `No flag called "${key}".`);
    if (isMissingRelation(error)) throw new ApiError(503, unavailable().reason);
    throw error;
  }
};

export const deleteFlag = async (key) => {
  try {
    await prisma.featureFlag.delete({ where: { key } });
    return true;
  } catch (error) {
    if (error?.code === 'P2025') throw new ApiError(404, `No flag called "${key}".`);
    if (isMissingRelation(error)) throw new ApiError(503, unavailable().reason);
    throw error;
  }
};

/**
 * Deterministic bucket for a subject, 0..99.
 *
 * The flag key is part of the hash so two flags at the same percentage do not
 * select the same people — see this file's header for why that matters more
 * than it sounds.
 *
 * SHA-256 rather than a cheap string hash: not for cryptographic strength,
 * which is irrelevant here, but for uniform distribution. A naive
 * `charCodeAt` sum clusters badly on sequential UUIDs, which is exactly the
 * shape of the input, and a rollout that is 10% by arithmetic and 30% in
 * practice is worse than no rollout control.
 */
export const bucketOf = (key, subject) => {
  const digest = createHash('sha256').update(`${key}:${subject}`).digest();
  // First four bytes as an unsigned int, modulo 100. Reading a whole 32-bit
  // window rather than one byte avoids the modulo bias a 0..255 range gives
  // against 100.
  return digest.readUInt32BE(0) % 100;
};

/**
 * Whether a flag is on for a subject.
 *
 * Exported so application code can call it later; the console uses it to let a
 * maintainer check "is this flag on for *this* user", which is the question a
 * percentage rollout makes hard to answer by inspection.
 *
 * Order of the checks is the contract:
 *   1. Unknown flag  -> off. A typo in a flag name must not enable anything.
 *   2. Not enabled   -> off, regardless of percentage. The master switch is
 *                       the emergency control, so it cannot be partially true.
 *   3. 100%          -> on, without hashing. Also means a flag with no subject
 *                       still works when fully rolled out.
 *   4. No subject    -> off. A percentage rollout needs somebody to bucket;
 *                       guessing would make anonymous traffic a coin flip.
 *   5. Otherwise     -> bucket < percentage.
 */
export const evaluateFlag = async (key, subject = null) => {
  const flag = await getFlag(key);

  if (!flag) {
    return { key, enabled: false, reason: 'No such flag. Unknown flags are always off.' };
  }

  if (!flag.isEnabled) {
    return { key, enabled: false, reason: 'The flag is disabled, so it is off for everyone.' };
  }

  if (flag.rolloutPercentage >= 100) {
    return { key, enabled: true, reason: 'Enabled at 100%.' };
  }

  if (flag.rolloutPercentage <= 0) {
    return {
      key,
      enabled: false,
      reason: 'Enabled but rolled out to 0%, so it is off for everyone. Raise the percentage to release it.',
    };
  }

  if (!subject) {
    return {
      key,
      enabled: false,
      reason: 'A partial rollout needs a subject to bucket. Without one the flag is off.',
      rolloutPercentage: flag.rolloutPercentage,
    };
  }

  const bucket = bucketOf(key, subject);
  const enabled = bucket < flag.rolloutPercentage;

  return {
    key,
    enabled,
    subject,
    bucket,
    rolloutPercentage: flag.rolloutPercentage,
    reason: enabled
      ? `Bucket ${bucket} is inside the ${flag.rolloutPercentage}% rollout.`
      : `Bucket ${bucket} is outside the ${flag.rolloutPercentage}% rollout.`,
    note: 'The bucket is derived from the flag key and this subject id, so the answer is identical on every request.',
  };
};

/**
 * A convenience wrapper for application code.
 *
 * Swallows errors to `false`. That is the right default for a flag check on a
 * request path — a database blip must not throw out of a feature test — and it
 * is the wrong default for the console, which is why the functions above
 * report unavailability explicitly instead.
 */
export const isFlagOn = async (key, subject = null) => {
  try {
    const { enabled } = await evaluateFlag(key, subject);
    return enabled;
  } catch (error) {
    logger.warn('featureflag.evaluate_failed', { key, reason: error?.message });
    return false;
  }
};
