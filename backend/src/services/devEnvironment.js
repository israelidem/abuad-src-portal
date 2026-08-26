/**
 * Environment, deployment and dependency reporting.
 *
 * THE ONE RULE
 * ------------------------------------------------------------
 * A secret's value never leaves this process. Not truncated, not hashed, not
 * fingerprinted, not reported by length.
 *
 * That is stricter than it first looks, and the strictness is the point. The
 * tempting compromises are all oracles:
 *
 *   - "First four characters" identifies a key well enough to confirm which
 *     one is deployed, which is exactly what an attacker who has one candidate
 *     wants to know.
 *   - "SHA-256, truncated" lets somebody who has *guessed* a value verify the
 *     guess offline, at no cost, with no rate limit and no log entry.
 *   - "Length" distinguishes a service-role key from an anon key and a real
 *     key from a placeholder, which is enough to map the deployment.
 *
 * None of those is worth anything to the person this console is for. The
 * genuine question a maintainer has is "is this configured", and `configured:
 * true` answers it completely. So the manifest below declares, per variable,
 * whether its value is safe to show — and the default for a variable that is
 * not declared at all is that it is not.
 *
 * WHY A MANIFEST RATHER THAN A FILTER OVER process.env
 * ------------------------------------------------------------
 * The obvious implementation walks `process.env` and redacts anything matching
 * a name pattern. That fails open: a variable added later with a name the
 * pattern does not recognise — `SENTRY_DSN`, `SMTP_URL`, `TWILIO_AUTH` —
 * appears in full. An allow-list fails closed, which is the same reasoning
 * `toPublicSettings` in config/settingsRegistry.js uses and for the same
 * reason. Anything undeclared shows as present/absent and nothing else.
 */

import process from 'node:process';
import os from 'node:os';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { env, isCloudinaryConfigured } from '../config/env.js';
import { prisma } from '../lib/prisma.js';
import { supabaseAdmin } from '../lib/supabase.js';
import { pushEnabled } from './pushService.js';
import { getSettings } from './settingsService.js';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Every environment variable the portal reads, with an explicit decision about
 * exposure.
 *
 *   `safe: true`   the value is shown. Reserved for things that are already
 *                  public or that carry no authority — a hostname, a folder
 *                  name, an origin list the browser already sends.
 *   `safe: false`  presence only.
 *   `required`     whether the server refuses to boot without it, mirroring
 *                  config/env.js. Lets the inspector distinguish "missing and
 *                  fatal" from "missing and a feature is off".
 *   `feature`      what stops working when it is absent, so a missing value
 *                  reads as a consequence rather than a warning.
 */
const ENV_MANIFEST = [
  {
    key: 'NODE_ENV',
    safe: true,
    required: false,
    group: 'Runtime',
    feature: 'Log format, error detail and the production guards on the test-data tools.',
  },
  {
    key: 'PORT',
    safe: true,
    required: false,
    group: 'Runtime',
    feature: 'The port the API listens on. Set by the host platform.',
  },
  {
    key: 'LOG_LEVEL',
    safe: true,
    required: false,
    group: 'Runtime',
    feature: 'Minimum log level. `silent` disables logging entirely.',
  },
  {
    key: 'ALLOWED_ORIGINS',
    safe: true,
    required: false,
    group: 'Runtime',
    feature:
      'The CORS allow-list. Not a secret: the browser sends the Origin header, so this only confirms what is already visible from a rejected request.',
  },

  {
    key: 'SUPABASE_URL',
    safe: true,
    required: true,
    group: 'Supabase',
    feature:
      'Authentication and storage. Published in every client bundle, so showing it here reveals nothing new.',
  },
  {
    key: 'SUPABASE_ANON_KEY',
    safe: false,
    required: true,
    group: 'Supabase',
    feature:
      'The browser\u2019s Supabase key. Public by design, but withheld here anyway: there is no reason a diagnostics page needs to hand out a working credential, even a low-privilege one.',
  },
  {
    key: 'SUPABASE_SERVICE_ROLE_KEY',
    safe: false,
    required: true,
    group: 'Supabase',
    feature:
      'Server-side Supabase access. Bypasses row-level security completely. Never leaves the server under any circumstances.',
  },

  {
    key: 'DATABASE_URL',
    safe: false,
    required: true,
    group: 'Database',
    feature: 'The pooled Postgres connection. Contains the database password.',
  },
  {
    key: 'DIRECT_URL',
    safe: false,
    required: false,
    group: 'Database',
    feature: 'Direct Postgres connection, used by migrations. Also contains the password.',
  },

  {
    key: 'VAPID_PUBLIC_KEY',
    safe: false,
    required: false,
    group: 'Web Push',
    feature:
      'Web Push. The public half is served to subscribing clients by GET /api/notifications/vapid-public-key; it is withheld here so this page has one rule rather than two.',
  },
  {
    key: 'VAPID_PRIVATE_KEY',
    safe: false,
    required: false,
    group: 'Web Push',
    feature: 'Signs push messages. Absent means push is silently disabled.',
  },
  {
    key: 'VAPID_SUBJECT',
    safe: true,
    required: false,
    group: 'Web Push',
    feature: 'Contact address sent to push services. Not a credential.',
  },

  {
    key: 'CLOUDINARY_CLOUD_NAME',
    safe: true,
    required: false,
    group: 'Attachments',
    feature: 'Attachment storage. Appears in every delivery URL, so it is not a secret.',
  },
  {
    key: 'CLOUDINARY_API_KEY',
    safe: false,
    required: false,
    group: 'Attachments',
    feature:
      'Sent in upload requests, so Cloudinary treats it as semi-public — withheld regardless, for the same reason as the anon key.',
  },
  {
    key: 'CLOUDINARY_API_SECRET',
    safe: false,
    required: false,
    group: 'Attachments',
    feature: 'Signs uploads and authenticates Admin API calls. Absent means uploads return 503.',
  },
  {
    key: 'CLOUDINARY_FOLDER',
    safe: true,
    required: false,
    group: 'Attachments',
    feature: 'Namespace for uploaded files.',
  },
];

/** Platform build variables, read for the deployment panel. */
const BUILD_VARS = [
  'RENDER_GIT_COMMIT',
  'RENDER_GIT_BRANCH',
  'RENDER_SERVICE_NAME',
  'RENDER_INSTANCE_ID',
  'VERCEL_GIT_COMMIT_SHA',
  'VERCEL_GIT_COMMIT_REF',
  'VERCEL_ENV',
  'GIT_COMMIT',
  'SOURCE_VERSION',
  'FLY_APP_NAME',
  'FLY_REGION',
];

/**
 * The environment as the inspector reports it.
 *
 * Every entry carries `configured`, and `value` only when the manifest says
 * the value is safe. There is no branch in which an undeclared or unsafe
 * variable contributes a value to this payload.
 */
export const environmentReport = () => {
  const declared = new Set(ENV_MANIFEST.map((entry) => entry.key));

  const variables = ENV_MANIFEST.map((entry) => {
    const raw = process.env[entry.key];
    const configured = Boolean(raw);

    return {
      key: entry.key,
      group: entry.group,
      configured,
      required: entry.required,
      // Only ever set for `safe: true`. See this file's header for why there
      // is no "partial" middle ground.
      value: entry.safe && configured ? raw : null,
      valueShown: Boolean(entry.safe && configured),
      feature: entry.feature,
      status: configured ? 'set' : entry.required ? 'missing-required' : 'unset',
    };
  });

  /*
   * Variables present in the process but not described above.
   *
   * Reported by *name only*, and this is the panel that earns the allow-list:
   * an undeclared variable is exactly the case where a name-pattern filter
   * would have leaked a value. Names are still useful — they show that a
   * platform injected something, or that a variable was added to the host
   * without being added to config/env.js, which is how a feature ends up
   * configured in one environment and not another.
   *
   * Platform noise (npm_*, and the shell's own PATH/HOME) is filtered out,
   * otherwise the panel is a hundred rows of nothing.
   */
  const PLATFORM_NOISE = /^(npm_|NODE_|_$|PATH$|HOME$|HOMEPATH$|USERPROFILE$|TMP$|TEMP$|PWD$|SHLVL$|LANG$|TERM$|COMSPEC$|OS$|Path$|PSModulePath$|SystemRoot$|WINDIR$|APPDATA$|LOCALAPPDATA$|PROGRAM|COMMONPROGRAM|PROCESSOR_|NUMBER_OF_PROCESSORS$|USERNAME$|USERDOMAIN|COMPUTERNAME$|LOGONSERVER$|SESSIONNAME$|DRIVERDATA$|PUBLIC$|ALLUSERSPROFILE$|CLIENTNAME$|EFC_|ChocolateyInstall$|ONEDRIVE|ZES_|__)/i;

  const undeclared = Object.keys(process.env)
    .filter((key) => !declared.has(key) && !PLATFORM_NOISE.test(key))
    .sort();

  return {
    variables,
    groups: [...new Set(ENV_MANIFEST.map((entry) => entry.group))],
    missingRequired: variables.filter((v) => v.status === 'missing-required').map((v) => v.key),
    undeclared: {
      names: undeclared,
      note: 'Names only. A variable this codebase does not describe never has its value returned, whatever it is called.',
    },
    policy:
      'Secret values are never returned by this endpoint — not truncated, hashed, or reported by length. A fingerprint of a key is an offline oracle for a guessed value, so there is deliberately no way to obtain one here.',
    derived: {
      // The questions a maintainer actually asks, answered from the same
      // config helpers the request path uses rather than re-deriving them.
      cloudinaryConfigured: isCloudinaryConfigured(),
      pushConfigured: pushEnabled,
      corsOrigins: env.cors.origins,
      isProduction: env.nodeEnv === 'production',
    },
  };
};

/** Reads the backend's own package.json once, for versions. */
let packageCache = null;
const readPackage = async () => {
  if (packageCache) return packageCache;
  try {
    const raw = await readFile(path.join(backendRoot, 'package.json'), 'utf8');
    packageCache = JSON.parse(raw);
  } catch {
    packageCache = { version: null, dependencies: {}, devDependencies: {} };
  }
  return packageCache;
};

/**
 * What is actually running.
 *
 * The point of this panel is to end the "is the fix deployed?" conversation.
 * Version and commit come from the build, not from anything a client sends.
 */
export const deploymentReport = async () => {
  const pkg = await readPackage();

  const build = Object.fromEntries(
    BUILD_VARS.filter((key) => process.env[key]).map((key) => [key, process.env[key]])
  );

  const commit =
    process.env.RENDER_GIT_COMMIT ??
    process.env.VERCEL_GIT_COMMIT_SHA ??
    process.env.GIT_COMMIT ??
    process.env.SOURCE_VERSION ??
    null;

  return {
    api: {
      name: pkg.name ?? 'abuad-src-portal-backend',
      version: pkg.version ?? null,
      environment: env.nodeEnv,
    },
    build: {
      commit,
      shortCommit: commit ? String(commit).slice(0, 8) : null,
      branch: process.env.RENDER_GIT_BRANCH ?? process.env.VERCEL_GIT_COMMIT_REF ?? null,
      // Absent locally, which is not a fault — stated so the empty panel
      // does not read as a broken deployment.
      note: commit
        ? null
        : 'No build metadata: the host platform did not set a commit variable. Expected when running locally.',
      platformVariables: build,
    },
    runtime: {
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      pid: process.pid,
      // Boot time rather than uptime, so two instances can be compared
      // without both being read at the same instant.
      startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      hostname: os.hostname(),
      cpus: os.cpus().length,
      totalMemoryMb: Math.round(os.totalmem() / 1024 / 1024),
    },
    dependencies: {
      runtime: pkg.dependencies ?? {},
      development: pkg.devDependencies ?? {},
    },
    prisma: {
      // The client version the server is running, which is the one that
      // matters when a query fails on a column the schema claims exists.
      clientVersion: pkg.dependencies?.['@prisma/client'] ?? null,
    },
  };
};

/**
 * Live reachability for everything the portal depends on.
 *
 * Each check is a real network call, so this endpoint is deliberately the
 * slowest in the console. The alternative — reporting configuration rather
 * than reachability — answers the wrong question: "the key is set" is exactly
 * what you already believed when the feature stopped working.
 *
 * `Promise.allSettled`, not `all`: one dead dependency must not hide the
 * status of the other three.
 */
export const dependencyHealth = async () => {
  const timed = async (name, critical, fn) => {
    const startedAt = process.hrtime.bigint();
    try {
      const detail = await fn();
      return {
        name,
        critical,
        status: detail?.status ?? 'ok',
        ms: Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6),
        ...detail,
      };
    } catch (error) {
      return {
        name,
        critical,
        status: 'error',
        ms: Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6),
        reason: String(error?.message ?? 'Unknown error').split('\n')[0],
      };
    }
  };

  const checks = await Promise.all([
    timed('Postgres', true, async () => {
      await prisma.$queryRaw`SELECT 1`;
      return { detail: 'Simple query round trip through the pooled connection.' };
    }),

    timed('Supabase Auth', true, async () => {
      /*
       * A deliberately tiny admin listing.
       *
       * `getUser` needs a token and `signUp` would create an account, so the
       * cheapest call that proves the service-role key is accepted is a
       * one-row user list. Only the count is used; no user data is returned
       * from this endpoint.
       */
      const { error } = await supabaseAdmin.auth.admin.listUsers({ page: 1, perPage: 1 });
      if (error) throw new Error(error.message);
      return { detail: 'Admin API accepted the service-role key.' };
    }),

    timed('Cloudinary', false, async () => {
      if (!isCloudinaryConfigured()) {
        return {
          status: 'not-configured',
          detail: 'Attachment uploads return 503. Existing attachments served from Supabase Storage are unaffected.',
        };
      }

      /*
       * `/ping` is Cloudinary's own health endpoint and is authenticated with
       * basic auth over the key pair — which is why the secret is used here
       * and never returned anywhere.
       */
      const auth = Buffer.from(
        `${env.cloudinary.apiKey}:${env.cloudinary.apiSecret}`
      ).toString('base64');

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5_000);
      try {
        const response = await fetch(
          `https://api.cloudinary.com/v1_1/${env.cloudinary.cloudName}/ping`,
          { headers: { Authorization: `Basic ${auth}` }, signal: controller.signal }
        );
        if (!response.ok) {
          throw new Error(`Cloudinary responded ${response.status}`);
        }
        return { detail: 'Admin API ping succeeded.' };
      } finally {
        clearTimeout(timeout);
      }
    }),

    timed('Web Push (VAPID)', false, async () => {
      if (!pushEnabled) {
        return {
          status: 'not-configured',
          detail: 'VAPID keys are absent, so push delivery is a no-op. In-app notifications still work.',
        };
      }

      // There is nothing to ping: Web Push has no central service, only the
      // browser vendors' endpoints, and probing one of those would need a
      // real subscription. Configuration presence plus the subscription count
      // is the honest answer.
      const subscriptions = await prisma.pushSubscription.count();
      return {
        detail: `Configured. ${subscriptions} device subscription(s) registered.`,
        subscriptions,
      };
    }),

    timed('App settings', true, async () => {
      /*
       * Not an external service, but the same class of dependency: nearly
       * every mutating request reads it, and when the read fails the portal
       * silently runs on defaults — the failure settingsService.js was
       * rewritten to make visible. `fresh: true` bypasses the cache so this
       * tests the database read rather than the memory copy.
       */
      const settings = await getSettings({ fresh: true });
      return {
        detail: 'Settings row read from the database, bypassing the cache.',
        maintenanceMode: settings.maintenanceMode,
      };
    }),
  ]);

  const criticalFailures = checks.filter((c) => c.critical && c.status === 'error');

  return {
    checks,
    status: criticalFailures.length ? 'degraded' : 'ok',
    criticalFailures: criticalFailures.map((c) => c.name),
    generatedAt: new Date().toISOString(),
  };
};

/** Process-level metrics for the System Metrics tool. */
export const processMetrics = () => {
  const memory = process.memoryUsage();
  const cpu = process.cpuUsage();

  return {
    memory: {
      // rss is the number that matters on a memory-capped container: it is
      // what the platform kills the process for.
      rssMb: Math.round((memory.rss / 1024 / 1024) * 10) / 10,
      heapUsedMb: Math.round((memory.heapUsed / 1024 / 1024) * 10) / 10,
      heapTotalMb: Math.round((memory.heapTotal / 1024 / 1024) * 10) / 10,
      externalMb: Math.round((memory.external / 1024 / 1024) * 10) / 10,
      arrayBuffersMb: Math.round((memory.arrayBuffers / 1024 / 1024) * 10) / 10,
    },
    cpu: {
      userSeconds: Math.round((cpu.user / 1e6) * 10) / 10,
      systemSeconds: Math.round((cpu.system / 1e6) * 10) / 10,
      // Share of one core since boot. Above 1.0 means the process has used
      // more CPU-seconds than wall-clock seconds, i.e. it is using more than
      // one core.
      averageLoad:
        process.uptime() > 0
          ? Math.round(((cpu.user + cpu.system) / 1e6 / process.uptime()) * 100) / 100
          : null,
    },
    host: {
      loadAverage: os.loadavg().map((value) => Math.round(value * 100) / 100),
      freeMemoryMb: Math.round(os.freemem() / 1024 / 1024),
      totalMemoryMb: Math.round(os.totalmem() / 1024 / 1024),
      cpus: os.cpus().length,
      uptimeSeconds: Math.round(os.uptime()),
      platform: process.platform,
    },
    process: {
      pid: process.pid,
      node: process.version,
      uptimeSeconds: Math.round(process.uptime()),
      startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      // Handle and request counts are the classic leak signal: a number that
      // only ever climbs means something is not being closed.
      activeHandles: typeof process._getActiveHandles === 'function'
        ? process._getActiveHandles().length
        : null,
      activeRequests: typeof process._getActiveRequests === 'function'
        ? process._getActiveRequests().length
        : null,
    },
  };
};
