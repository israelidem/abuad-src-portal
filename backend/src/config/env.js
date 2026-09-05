/**
 * Validated environment configuration.
 *
 * Loads `.env` relative to this file rather than the current working
 * directory, so the server starts correctly no matter where it's launched
 * from. This has to happen here (not in server.js) because ESM hoists all
 * `import` statements above other top-level code — by the time server.js
 * could call dotenv, this module has already been evaluated.
 *
 * Throws at startup if a required variable is missing, so misconfiguration
 * surfaces immediately instead of at the first API call.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
dotenv.config({ path: path.join(backendRoot, '.env') });

const missing = [];

const required = (name) => {
  const value = process.env[name];
  if (!value) {
    missing.push(name);
    return '';
  }
  return value;
};

const optional = (name, fallback = '') => process.env[name] ?? fallback;

export const env = {
  nodeEnv: optional('NODE_ENV', 'development'),
  port: parseInt(optional('PORT', '5000'), 10),
  isDev: optional('NODE_ENV', 'development') !== 'production',

  supabase: {
    url: required('SUPABASE_URL'),
    anonKey: required('SUPABASE_ANON_KEY'),
    // Server-only. Bypasses RLS — never expose to the browser.
    serviceRoleKey: required('SUPABASE_SERVICE_ROLE_KEY'),

    /**
     * Local access-token verification.
     *
     * `mode` decides what `resolveSession` does with a bearer token:
     *
     *   off     call supabaseAdmin.auth.getUser() — the current behaviour, a
     *           measured ~200 ms HTTPS round trip per cache miss.
     *   shadow  verify locally AND call getUser(), compare, log any
     *           disagreement, and trust getUser(). Costs the same as `off` and
     *           proves the verifier against real production traffic.
     *   local   verify locally only. getUser() is not called.
     *
     * Defaults to `shadow` rather than `local`, and that is the important choice.
     * A verifier that wrongly ACCEPTS a token is a complete authentication
     * bypass, and it fails silently — every request succeeds, so nothing looks
     * wrong. Shadow mode makes the first production exposure observational: the
     * decision still comes from Supabase, while every disagreement is logged with
     * enough detail to explain it.
     *
     * Switch to `local` only after shadow mode has reported zero disagreements
     * over a meaningful period. That is what removes the round trip and makes
     * services/authCache.js unnecessary.
     */
    jwtMode: (() => {
      const raw = optional('SUPABASE_JWT_MODE', 'shadow').toLowerCase();
      return ['off', 'shadow', 'local'].includes(raw) ? raw : 'shadow';
    })(),

    /**
     * The project's JWT secret, for projects still signing with HS256.
     *
     * Optional, and preferably absent. HS256 is symmetric: the verification key
     * IS the signing key, so holding it means this server can mint tokens as well
     * as check them — a credential of the same weight as the service-role key.
     *
     * The better configuration is asymmetric signing keys (ES256), where the
     * public key is published at the JWKS endpoint and no secret is needed at all.
     * Set this only if the project has not been rotated yet, and remove it once it
     * has.
     */
    jwtSecret: optional('SUPABASE_JWT_SECRET'),
  },

  database: {
    url: required('DATABASE_URL'),
  },

  cors: {
    // Comma-separated list
    origins: optional('ALLOWED_ORIGINS', 'http://localhost:5173')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
  },

  vapid: {
    publicKey: optional('VAPID_PUBLIC_KEY'),
    privateKey: optional('VAPID_PRIVATE_KEY'),
    subject: optional('VAPID_SUBJECT', 'mailto:admin@abuad.edu.ng'),
  },

  /**
   * Cloudinary — attachment storage.
   *
   * `optional`, not `required`, and that is a deliberate decision rather
   * than laziness. Existing deployments store attachments in Supabase
   * Storage; making these required would refuse to boot an otherwise
   * healthy server the moment this code ships, and would break every
   * environment (CI, local, the existing production instance) until
   * credentials were added everywhere. The upload route reports 503 when
   * unconfigured instead — a broken uploader is recoverable, a server that
   * will not start is not.
   *
   * `apiSecret` never leaves the server. It signs upload requests and
   * authenticates Admin API calls; the browser only ever receives a
   * signature, which is scoped to one upload and expires.
   *
   * `cloudName` and `apiKey` are not secrets — Cloudinary publishes both in
   * delivery URLs and expects the api_key in the upload request body. Only
   * the secret matters, which is why it is read here and never sent to a
   * client.
   */
  cloudinary: {
    cloudName: optional('CLOUDINARY_CLOUD_NAME'),
    apiKey: optional('CLOUDINARY_API_KEY'),
    apiSecret: optional('CLOUDINARY_API_SECRET'),
    /** Everything the portal uploads is namespaced under this folder. */
    folder: optional('CLOUDINARY_FOLDER', 'abuad-src-portal'),
  },

  /**
   * Whether a mail sender exists, as asserted by an operator.
   *
   * ## Why this is a flag rather than a detected fact
   *
   * The verification email is sent by Supabase Auth, not by this server. Custom
   * SMTP is configured in the Supabase dashboard, and there is no API this
   * backend can call to ask whether it has been. So "is there a mail sender"
   * is genuinely undetectable from here, and pretending otherwise would mean
   * either guessing or ignoring the question.
   *
   * ## Why it exists at all
   *
   * `app_settings.require_email_verification` is a switch in the admin UI. With
   * it on and no sender behind it, every new account is created unconfirmed and
   * unable to sign in — and the symptom looks like a broken signup form rather
   * than a missing mail server. One click, in a UI built for a student union
   * executive rather than an engineer, locks out every future registration.
   *
   * Requiring this flag makes enabling verification a two-step act performed by
   * two different kinds of person: an operator configures Supabase SMTP and
   * sets this, and only then can an admin turn the setting on. The settings
   * endpoint returns a specific, actionable 409 otherwise.
   *
   * Setting this to true without actually configuring Supabase SMTP defeats the
   * guard. That is accepted: the purpose is to stop an accidental lockout, not
   * a determined one.
   */
  mail: {
    senderReady: optional('MAIL_SENDER_READY', '').toLowerCase() === 'true',
  },

  /**
   * Cloudflare R2 — attachment storage, Phase 1 of the migration.
   *
   * `optional` for the same reason Cloudinary's block is, and the reason is
   * sharper here: this is the *incoming* provider. During the migration both
   * exist, uploads are routed to one while reads resolve from either, and every
   * environment that has not yet been given R2 credentials — CI, local, the
   * running production instance — must keep booting. Making these required would
   * refuse to start the server the moment this code merges.
   *
   * `accountId` and `bucket` are not secrets; they appear in the endpoint host
   * and path of every request. `accessKeyId` is half of X-Amz-Credential and is
   * visible in every presigned URL, by design. Only `secretAccessKey` is a
   * credential, and it never leaves the server: the browser receives a
   * signature scoped to one object, one method and one size, and it expires.
   *
   * The token should be minted with **Object Read & Write scoped to this one
   * bucket**, not account-wide. A leaked key is then bounded to the attachments
   * it could already reach through the API.
   */
  r2: {
    accountId: optional('R2_ACCOUNT_ID'),
    accessKeyId: optional('R2_ACCESS_KEY_ID'),
    secretAccessKey: optional('R2_SECRET_ACCESS_KEY'),
    bucket: optional('R2_BUCKET'),
    /**
     * Root prefix for every object this deployment writes.
     *
     * Defaults to the same value as CLOUDINARY_FOLDER on purpose: the key scheme
     * is copied byte for byte so that ticket_attachments.storage_path needs no
     * rewriting when objects are copied across. See the header of
     * services/r2Service.js.
     */
    folder: optional('R2_FOLDER', optional('CLOUDINARY_FOLDER', 'abuad-src-portal')),
  },
};

/**
 * Whether attachment uploads can work at all.
 *
 * Checked by the upload route so it can answer 503 with a clear message
 * rather than producing an invalid signature that fails opaquely at
 * Cloudinary.
 */
export const isCloudinaryConfigured = () =>
  Boolean(env.cloudinary.cloudName && env.cloudinary.apiKey && env.cloudinary.apiSecret);

// Report every missing variable at once rather than one per restart.
if (missing.length > 0) {
  throw new Error(
    `Missing required environment variable(s): ${missing.join(', ')}\n` +
      `Expected in: ${path.join(backendRoot, '.env')}\n` +
      `See backend/.env.example for the full list.`
  );
}
