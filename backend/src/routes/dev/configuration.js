/**
 * Configuration tools.
 *
 * Tools 16 (Cache Manager), 17 (Feature Flag Manager), 18 (Environment
 * Inspector), 19 (Deployment / Version Information) and 30 (System
 * Configuration Inspector).
 *
 * Tools 18, 19 and 30 are reads. Tools 16 and 17 mutate, and both are audited
 * and confirmed.
 *
 * Tool 30 is deliberately read-only even though it displays every portal
 * setting. Editing settings stays where it already is — the super-admin Portal
 * Settings screen — and the two emergency switches a developer genuinely needs
 * during an incident are in Emergency Controls with typed confirmation. Adding a
 * third place that writes app_settings would mean three code paths enforcing the
 * "don't lock everyone out" rules that adminRoutes.js currently enforces once.
 */

import express from 'express';
import { z } from 'zod';

import { asyncHandler } from '../../middleware/errorHandler.js';
import { validateBody } from '../../middleware/validate.js';
import { adminWriteLimiter } from '../../middleware/rateLimiter.js';
import { prisma } from '../../lib/prisma.js';
import { recordAudit, changes } from '../../services/auditService.js';
import {
  environmentReport,
  deploymentReport,
  processMetrics,
} from '../../services/devEnvironment.js';
import {
  getSettings,
  invalidateSettingsCache,
} from '../../services/settingsService.js';
import {
  invalidateAllSessions,
  invalidateUser,
  authCacheStats,
} from '../../services/authCache.js';
import { invalidateWordCache, _wordCacheState } from '../../services/moderationService.js';
import {
  SETTINGS,
  SETTING_KEYS,
  PUBLIC_SETTING_KEYS,
  settingsManifest,
  GROUPS,
} from '../../config/settingsRegistry.js';
import { ROLE_RANK, ALL_ROLES, STAFF_ROLES, ADMIN_ROLES, SUPER_ADMIN_ROLES, DEV_ROLES } from '../../config/roles.js';
import {
  listFlags,
  getFlag,
  createFlag,
  updateFlag,
  deleteFlag,
  evaluateFlag,
  assertValidKey,
} from '../../services/featureFlagService.js';
import { assertTypedConfirmation, safeJson } from '../../services/devGuards.js';

const router = express.Router();

// ------------------------------------------------------------
// Tool 18 — Environment Inspector
// ------------------------------------------------------------

/**
 * GET /api/dev/environment
 *
 * Presence, never values, for anything that carries authority. The full
 * argument — including why a truncated prefix or a truncated hash is worse than
 * nothing — is in the header of services/devEnvironment.js.
 */
router.get(
  '/environment',
  asyncHandler(async (_req, res) => {
    res.json(environmentReport());
  })
);

// ------------------------------------------------------------
// Tool 19 — Deployment / Version Information
// ------------------------------------------------------------

router.get(
  '/deployment',
  asyncHandler(async (_req, res) => {
    const [deployment] = await Promise.all([deploymentReport()]);

    res.json({
      ...deployment,
      // Included so the version and the thing it is running on are read
      // together: "which build is this" and "how long has it been up" are one
      // question when a deploy is suspected.
      metrics: processMetrics(),
    });
  })
);

// ------------------------------------------------------------
// Tool 30 — System Configuration Inspector
// ------------------------------------------------------------

/**
 * GET /api/dev/system-config
 *
 * Every portal setting, its live value, what enforces it — and a drift check
 * between the registry and the database.
 *
 * THE DRIFT CHECK IS THE POINT
 * ------------------------------------------------------------
 * config/settingsRegistry.js is the single description of every setting, and
 * settingsService.js derives its fallback defaults from it. The failure mode
 * that registry was written to end is a column present in one place and absent
 * in the other: during Phase 5 the two disagreed and the portal quietly served
 * defaults — registration open, the domain allow-list ignored — with nothing in
 * the logs.
 *
 * That specific failure is now logged, but only when a read actually fails.
 * This compares the registry's key list against the columns the settings row
 * really has, so the disagreement is visible before it causes a symptom.
 */
router.get(
  '/system-config',
  asyncHandler(async (_req, res) => {
    const settings = await getSettings({ fresh: true });

    const rowKeys = new Set(Object.keys(settings));

    const registryEntries = SETTING_KEYS.map((key) => {
      const definition = SETTINGS[key];
      return {
        key,
        group: definition.group,
        type: definition.type,
        label: definition.label,
        help: definition.help,
        public: Boolean(definition.public),
        // The field the registry makes mandatory. A setting that names no
        // enforcing file is a setting that tells an administrator they have
        // changed something when they have not.
        enforcedBy: definition.enforcedBy,
        default: definition.default,
        value: settings[key] ?? null,
        // A value differing from the declared default is the set somebody has
        // deliberately changed, which is what you want to see first.
        isDefault: JSON.stringify(settings[key] ?? null) === JSON.stringify(definition.default ?? null),
        presentInDatabase: rowKeys.has(key),
      };
    });

    res.json({
      settings: safeJson(registryEntries),
      groups: GROUPS,
      manifest: settingsManifest(),
      publicKeys: PUBLIC_SETTING_KEYS,
      drift: {
        // Registry knows about it, the row does not have it: a migration in
        // prisma/sql was not applied.
        declaredButMissing: SETTING_KEYS.filter((key) => !rowKeys.has(key)),
        // The row has it, the registry does not describe it: a column added
        // without a registry entry, so it is invisible in the admin UI and
        // unvalidated.
        presentButUndeclared: [...rowKeys].filter(
          (key) => !SETTING_KEYS.includes(key) && !['id', 'updatedById', 'updatedAt'].includes(key)
        ),
      },
      /*
       * The role hierarchy, from the same module the middleware imports. Shown
       * here because "what does this portal consider an admin" is a
       * configuration question, and because a rank inversion — a higher role
       * holding fewer permissions — is the bug config/roles.js exists to
       * prevent and is only visible when the lists are laid out together.
       */
      roles: {
        ranks: ROLE_RANK,
        all: ALL_ROLES,
        staff: STAFF_ROLES,
        admin: ADMIN_ROLES,
        superAdmin: SUPER_ADMIN_ROLES,
        dev: DEV_ROLES,
        note: 'DEV_ROLES is the only list that excludes SUPER_ADMIN. Every other list includes every role above it, so a higher role can never hold fewer permissions.',
      },
      moderation: {
        adminWordCache: _wordCacheState(),
        note: 'The built-in word list is in config/moderationWordlist.js and version-controlled. Admin additions live in the database and take effect on the next comment.',
      },
      note: 'Read-only. Settings are edited on the super-admin Portal Settings screen; the two switches needed during an incident are in Emergency Controls.',
    });
  })
);

// ------------------------------------------------------------
// Tool 16 — Cache Manager
// ------------------------------------------------------------

/**
 * GET /api/dev/cache
 *
 * What is cached, for how long, and what invalidates it.
 *
 * The `invalidatedBy` field is the useful part. Every cache in this codebase is
 * safe only because something invalidates it at the right moment — a role
 * change calls invalidateUser, a settings write refreshes the settings copy, a
 * new blocked word drops the word cache. Listing those alongside the sizes turns
 * this from a set of numbers into an explanation of why caching authorisation is
 * not a vulnerability here.
 */
router.get(
  '/cache',
  asyncHandler(async (_req, res) => {
    res.json({
      caches: [
        {
          key: 'authSessions',
          label: 'Resolved sessions',
          ...authCacheStats(),
          purpose:
            'Skips a Supabase token verification and a profile read per request. Without it a page making four API calls pays both round trips four times.',
          invalidatedBy:
            'invalidateUser() on any role change or deactivation, the entry\u2019s own 6s TTL, and the token\u2019s own expiry — whichever comes first.',
          risk:
            'Clearing it costs latency on the next request for every signed-in user. It does not sign anyone out.',
        },
        {
          key: 'settings',
          label: 'Portal settings',
          ttlMs: 10_000,
          purpose:
            'Read on nearly every mutating request by the maintenance guard. Uncached, turning on a boolean would add a database round trip to every write.',
          invalidatedBy: 'updateSettings() on save, and the 10s TTL.',
          risk: 'Clearing it costs one database read. Nothing else.',
        },
        {
          key: 'moderationWords',
          label: 'Admin blocked words',
          ..._wordCacheState(),
          purpose:
            'Compiled match patterns for the admin-managed blocklist. Recompiling per comment is the difference between 163ms and 4.8s on a cold process.',
          invalidatedBy: 'invalidateWordCache() on every blocklist write.',
          risk:
            'Clearing it makes the next comment slower while patterns recompile. No comment is mis-moderated.',
        },
      ],
      targets: ['authSessions', 'settings', 'moderationWords', 'all'],
      note: 'Clears the caches of the instance that serves the request. Other instances expire on their own TTLs, which are seconds.',
    });
  })
);

const cacheClearSchema = z.object({
  target: z.enum(['authSessions', 'settings', 'moderationWords', 'all']),
  // Present so the console can offer "reload just this user" without flushing
  // every session, which is the difference between a targeted fix and a
  // latency spike for everyone.
  userId: z.string().uuid().optional(),
  confirm: z.string().optional(),
});

/**
 * POST /api/dev/cache/clear
 *
 * Clearing a cache changes no data, which is why this is `confirm: 'dialog'` in
 * the registry rather than a typed phrase — with one exception, enforced here:
 * flushing every session cache entry at once affects every signed-in user's next
 * request, so that specific target demands the typed phrase. A per-user
 * invalidation does not.
 */
router.post(
  '/cache/clear',
  adminWriteLimiter,
  validateBody(cacheClearSchema),
  asyncHandler(async (req, res) => {
    const { target, userId, confirm } = req.body;

    const flushesEverySession = (target === 'authSessions' || target === 'all') && !userId;
    if (flushesEverySession) {
      assertTypedConfirmation(
        confirm,
        'CLEAR SESSIONS',
        'clear every cached session on this instance'
      );
    }

    const before = {
      authSessions: authCacheStats(),
      moderationWords: _wordCacheState(),
    };

    const cleared = [];

    if (target === 'authSessions' || target === 'all') {
      if (userId) {
        invalidateUser(userId);
        cleared.push(`authSessions(user:${userId})`);
      } else {
        invalidateAllSessions();
        cleared.push('authSessions');
      }
    }

    if (target === 'settings' || target === 'all') {
      invalidateSettingsCache();
      cleared.push('settings');
    }

    if (target === 'moderationWords' || target === 'all') {
      invalidateWordCache();
      cleared.push('moderationWords');
    }

    await recordAudit(req, 'dev.cache_cleared', 'Cache', target, {
      target,
      userId: userId ?? null,
      cleared,
      before,
    });

    res.json({
      cleared,
      after: { authSessions: authCacheStats(), moderationWords: _wordCacheState() },
      note: 'Nobody is signed out by this. A cleared session cache means the next request re-verifies the token, which is what it would do anyway once the TTL lapsed.',
    });
  })
);

// ------------------------------------------------------------
// Tool 17 — Feature Flag Manager
// ------------------------------------------------------------

router.get(
  '/flags',
  asyncHandler(async (_req, res) => {
    const flags = await listFlags();
    res.json({
      ...flags,
      rules: [
        'A disabled flag is off for everyone, whatever its rollout percentage. The master switch is the emergency control, so it cannot be partially true.',
        'A partial rollout buckets by hashing the flag key with the subject id, so a given user gets the same answer on every request.',
        'The flag key is part of the hash, so two flags at 10% do not select the same 10% of users.',
        'An unknown flag is always off. A typo in a flag name cannot enable anything.',
      ],
    });
  })
);

const flagCreateSchema = z.object({
  key: z.string().trim().min(2).max(81),
  description: z.string().trim().max(300).nullable().optional(),
  isEnabled: z.boolean().default(false),
  rolloutPercentage: z.number().int().min(0).max(100).default(0),
  metadata: z.record(z.any()).nullable().optional(),
});

router.post(
  '/flags',
  adminWriteLimiter,
  validateBody(flagCreateSchema),
  asyncHandler(async (req, res) => {
    // Validated here as well as by the database CHECK, because "violates check
    // constraint feature_flags_key_shape" is not an explanation.
    assertValidKey(req.body.key);

    const flag = await createFlag(req.body, req.user.id);

    await recordAudit(req, 'dev.flag_created', 'FeatureFlag', flag.key, {
      isEnabled: flag.isEnabled,
      rolloutPercentage: flag.rolloutPercentage,
    });

    res.status(201).json({ flag });
  })
);

const flagPatchSchema = z
  .object({
    description: z.string().trim().max(300).nullable().optional(),
    isEnabled: z.boolean().optional(),
    rolloutPercentage: z.number().int().min(0).max(100).optional(),
    metadata: z.record(z.any()).nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'Nothing to update.');

router.patch(
  '/flags/:key',
  adminWriteLimiter,
  validateBody(flagPatchSchema),
  asyncHandler(async (req, res) => {
    const before = await getFlag(req.params.key);
    const flag = await updateFlag(req.params.key, req.body, req.user.id);

    /*
     * A field-by-field diff, using the same helper adminRoutes.js uses for
     * settings. Turning a flag on is the change somebody will need explained
     * later, and "the flag was updated" does not explain it.
     */
    await recordAudit(
      req,
      'dev.flag_updated',
      'FeatureFlag',
      flag.key,
      changes(before ?? {}, { ...req.body })
    );

    res.json({ flag });
  })
);

const flagDeleteSchema = z.object({ confirm: z.string() });

/**
 * DELETE /api/dev/flags/:key
 *
 * Typed confirmation, and the phrase is the flag's own key.
 *
 * Deleting a flag is not the same as disabling it: code still referencing the
 * key silently reverts to off, which may be the old behaviour or may be a
 * feature disappearing. Using the key as the phrase means the delete cannot be
 * confirmed without reading which flag it is — a generic "DELETE" is
 * copy-pasteable between flags.
 */
router.delete(
  '/flags/:key',
  adminWriteLimiter,
  validateBody(flagDeleteSchema),
  asyncHandler(async (req, res) => {
    const { key } = req.params;
    assertTypedConfirmation(req.body.confirm, key, `delete the flag "${key}"`);

    const before = await getFlag(key);
    await deleteFlag(key);

    await recordAudit(req, 'dev.flag_deleted', 'FeatureFlag', key, {
      wasEnabled: before?.isEnabled ?? null,
      wasRolloutPercentage: before?.rolloutPercentage ?? null,
    });

    res.json({
      deleted: key,
      note: 'Any code still checking this key now evaluates it as off, because an unknown flag is always off.',
    });
  })
);

const evaluateSchema = z.object({
  // Blank means "no subject", which is a meaningful case: it is what an
  // anonymous request looks like to a partial rollout.
  subject: z.string().trim().max(120).optional(),
});

/**
 * POST /api/dev/flags/:key/evaluate
 *
 * "Is this flag on for this user?" — the question a percentage rollout makes
 * impossible to answer by looking at the row.
 *
 * A POST rather than a GET because the subject id is a user identifier and
 * putting it in a query string writes it into the access log. requestContext
 * strips query strings for exactly this reason, and a tool should not need the
 * log to make an exception.
 */
router.post(
  '/flags/:key/evaluate',
  validateBody(evaluateSchema),
  asyncHandler(async (req, res) => {
    res.json(await evaluateFlag(req.params.key, req.body.subject || null));
  })
);

/**
 * GET /api/dev/flags/:key
 *
 * Declared after the mutating routes so it cannot shadow `/flags` itself.
 */
router.get(
  '/flags/:key',
  asyncHandler(async (req, res) => {
    const flag = await getFlag(req.params.key);
    if (!flag) {
      res.status(404).json({ error: `No flag called "${req.params.key}".` });
      return;
    }

    // Usage context: which accounts exist to bucket against. Cheap, and it
    // saves opening the account inspector to test a rollout.
    const users = await prisma.profile.count({ where: { isActive: true } });

    res.json({ flag, activeUsers: users });
  })
);

export default router;
