/**
 * Generates `dist/_headers` after a production build.
 *
 * WHY THIS IS GENERATED AND NOT A STATIC FILE
 * ------------------------------------------------------------
 * Two parts of the header set cannot be written by hand without going stale:
 *
 *   1. `script-src` carries a SHA-256 hash of the inline theme bootstrap in
 *      index.html. That script must stay inline — it applies the saved theme
 *      before the first paint, and React mounts too late to prevent the white
 *      flash a dark-mode user would otherwise see on every load. A hash is the
 *      only way to allow it without `'unsafe-inline'`, and the hash must match
 *      the exact bytes the bundler emitted, not the bytes in the source file.
 *      Hand-maintaining it means the CSP silently breaks the theme the first
 *      time anyone edits that script.
 *
 *   2. `connect-src` and `img-src` must name the deployment's actual Supabase,
 *      API and asset origins. Those come from the same environment variables
 *      the bundle is built with, so a staging build gets staging origins
 *      without anyone editing a file.
 *
 * Reading the hash out of the built HTML rather than the source is the whole
 * point: it cannot drift.
 *
 * ROLL-OUT MODE
 * ------------------------------------------------------------
 * Defaults to `Content-Security-Policy-Report-Only`. A policy this specific
 * will find something it did not anticipate, and discovering that from a
 * violation report is very different from discovering it from a student unable
 * to sign in. Deploy report-only, watch, then re-run with `--enforce`.
 *
 *   node scripts/generate-headers.mjs             # report-only (default)
 *   node scripts/generate-headers.mjs --enforce    # enforcing
 *   node scripts/generate-headers.mjs --print      # show the policy, write nothing
 *
 * `_headers` is the format Cloudflare Pages and Workers static assets read.
 * The same values are mirrored into frontend/vercel.json by hand so the current
 * production deployment is protected too — security hardening should not wait
 * for the platform migration. If you change the policy here, change it there.
 */

import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(HERE, '..', 'dist');

const enforce = process.argv.includes('--enforce');
const printOnly = process.argv.includes('--print');

/**
 * Turns a URL into a CSP source expression: scheme + host + port, no path.
 *
 * CSP host-source syntax has no path component, so passing a full URL through
 * unmodified produces a directive the browser silently ignores — a
 * fail-open mistake that is invisible until something is blocked in
 * production. Anything unparseable is dropped rather than emitted broken.
 */
const origin = (value) => {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  // An unsubstituted Vite placeholder, e.g. when a var is unset at build time.
  if (!trimmed || trimmed.startsWith('%')) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
};

/** Unique, non-null, stable order. Keeps the emitted policy diffable. */
const sources = (...values) => [...new Set(values.filter(Boolean))];

/**
 * Reads the deployment's real origins out of the built HTML.
 *
 * index.html carries two `<link rel="preconnect">` hints whose hrefs are
 * `%VITE_API_URL%` and `%VITE_SUPABASE_URL%`, substituted by Vite at build
 * time. Those are exactly the two origins `connect-src` must allow, and taking
 * them from the emitted HTML rather than from `process.env` matters:
 *
 *   - Vite loads `.env`, `.env.production` and mode-specific files itself. A
 *     plain Node script does not see any of that, so reading `process.env` here
 *     would silently miss a correctly configured build and emit a policy that
 *     blocks every request the app makes.
 *   - The HTML is the artefact being shipped. If the preconnect says one origin
 *     and the CSP another, the CSP is wrong by definition.
 *
 * `process.env` is still honoured as an override, for a deployment that sets the
 * variables in CI without an `.env` file present.
 */
const originsFromHtml = (html) => {
  const hrefs = [...html.matchAll(/<link[^>]*rel="preconnect"[^>]*href="([^"]+)"/g)].map(
    (m) => m[1]
  );
  return hrefs.map(origin).filter(Boolean);
};

async function main() {
  const htmlPath = resolve(DIST, 'index.html');

  let html;
  try {
    html = await readFile(htmlPath, 'utf8');
  } catch {
    console.error(
      `generate-headers: no build at ${htmlPath}.\n` +
        'Run "vite build" first — this script reads the emitted HTML, not the source.'
    );
    process.exitCode = 1;
    return;
  }

  /*
   * Every inline script gets a hash. There is one today (the theme bootstrap),
   * but hashing whatever is actually there means adding a second one does not
   * require touching this script — and if the bundler ever starts injecting its
   * own inline snippet, the policy accommodates it instead of breaking.
   */
  const inlineScripts = [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1])
    // A genuinely empty inline script needs no hash.
    .filter((body) => body.trim().length > 0);

  if (inlineScripts.length === 0) {
    console.warn(
      'generate-headers: no inline scripts found in the build.\n' +
        '  If the theme bootstrap has been removed that is fine. If it has not,\n' +
        '  the extraction regex no longer matches and the CSP would break it.'
    );
  }

  const scriptHashes = inlineScripts.map(
    (body) => `'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`
  );

  /*
   * Origin resolution, in order of trustworthiness:
   *   1. an explicit process.env override (CI sets it, no .env file present)
   *   2. the preconnect hints in the emitted HTML (Vite already substituted the
   *      values it built the bundle with)
   *
   * The preconnects are ordered API then Supabase in index.html, but they are
   * matched by shape rather than position so reordering the file cannot silently
   * swap them: a Supabase origin is identifiable, anything else is the API.
   */
  const htmlOrigins = originsFromHtml(html);
  const supabaseFromHtml = htmlOrigins.find((o) => o.includes('supabase.'));
  const apiFromHtml = htmlOrigins.find((o) => !o.includes('supabase.'));

  const apiOrigin = origin(process.env.VITE_API_URL) ?? apiFromHtml ?? null;
  const supabaseOrigin = origin(process.env.VITE_SUPABASE_URL) ?? supabaseFromHtml ?? null;
  const assetsOrigin = origin(process.env.VITE_ASSETS_URL);

  const missing = [];
  if (!apiOrigin) missing.push('VITE_API_URL');
  if (!supabaseOrigin) missing.push('VITE_SUPABASE_URL');

  /**
   * How a missing origin is handled depends on whether the policy would be
   * enforced. The severity of the failure has to match the severity of the
   * consequence, and the first version of this script got that inverted.
   *
   * ## What went wrong
   *
   * It failed the build unconditionally, reasoning that a CSP without the API
   * origin blocks every request the app makes. True — but only when the policy is
   * *enforced*. The default is `Content-Security-Policy-Report-Only`, where a
   * wrong policy does nothing at all except generate violation reports.
   *
   * So on a Vercel preview deployment, where `VITE_API_URL` is scoped to
   * Production and not Preview, this killed the whole build. No deployment, over a
   * header that would have had zero user-facing effect. **That is strictly worse
   * than the outcome it was protecting against.**
   *
   * ## What it does now
   *
   *   report-only  warn loudly, emit every header that does NOT depend on an
   *                origin, omit the CSP, exit 0. Nothing is lost that the
   *                deployment would otherwise have had, and the operator gets a
   *                message naming the setting to fix.
   *
   *   enforcing    hard failure. An enforced policy missing the API origin takes
   *                the portal down, and that must not be reachable by forgetting
   *                an environment variable.
   */
  const degraded = missing.length > 0;

  if (degraded && enforce) {
    console.error(
      `generate-headers: refusing to emit an ENFORCED policy without ${missing.join(', ')}.\n\n` +
        '  An enforced CSP whose connect-src omits the API origin blocks every\n' +
        '  request the app makes. That is a broken portal, not a broken header.\n\n' +
        '  These are normally read from the preconnect hints in the built\n' +
        '  index.html. If those still contain the literal %VITE_...% placeholders,\n' +
        '  the build had no environment:\n\n' +
        '    Vercel     Settings > Environment Variables — the variables must be\n' +
        '               enabled for the environment being built (Preview as well as\n' +
        '               Production), or a preview deploy has none.\n' +
        '    Cloudflare Settings > Build > Variables and Secrets.\n\n' +
        '  Or build report-only (drop --enforce) until they are set.\n'
    );
    process.exitCode = 1;
    return;
  }

  if (degraded) {
    console.warn(
      `generate-headers: ${missing.join(', ')} not available — emitting headers WITHOUT a CSP.\n\n` +
        '  The build is not failed for this. The policy would be report-only, so a\n' +
        '  missing one has no user-facing effect, and every other header here\n' +
        '  (nosniff, Referrer-Policy, Permissions-Policy, HSTS, cache rules) is\n' +
        '  origin-independent and still worth emitting.\n\n' +
        '  To get the CSP, set the variables for THIS build environment:\n' +
        '    Vercel     Settings > Environment Variables, enabled for Preview too\n' +
        '    Cloudflare Settings > Build > Variables and Secrets\n\n' +
        '  A --enforce build will refuse rather than warn.\n'
    );
  }

  /*
   * Cloudinary is still the live attachment host and is named explicitly rather
   * than as a wildcard:
   *
   *   res.cloudinary.com  delivery (img-src)     — see lib/uploads.js:207
   *   api.cloudinary.com  direct upload (connect-src) — lib/uploads.js:129
   *
   * Both entries come out when Phase 1 finishes moving storage to R2. Until
   * then, removing them breaks attachments; adding a wildcard would allow every
   * Cloudinary account on the internet to be a script-adjacent image source.
   */
  const CLOUDINARY_DELIVERY = 'https://res.cloudinary.com';
  const CLOUDINARY_UPLOAD = 'https://api.cloudinary.com';

  const policy = {
    // Everything falls back to same-origin unless a directive below widens it.
    'default-src': ["'self'"],

    // No <base> element is used, so nothing legitimate needs this. Blocking it
    // removes a way for injected markup to re-point every relative URL.
    'base-uri': ["'none'"],

    // No <object>, <embed> or <applet> anywhere in the app.
    'object-src': ["'none'"],

    // The modern replacement for X-Frame-Options. Nothing embeds this portal,
    // and clickjacking an admin action is the risk it removes.
    'frame-ancestors': ["'none'"],

    // Nothing is framed either.
    'frame-src': ["'none'"],

    // Forms post to the API via fetch, never via a native submission to a third
    // party. 'self' rather than 'none' because the login form is a real <form>.
    'form-action': ["'self'"],

    /*
     * 'self' plus the hash of the inline theme bootstrap. No 'unsafe-inline'
     * and no 'unsafe-eval':
     *
     *   'unsafe-eval'   nothing needs it. React 19 does not, and neither does
     *                   any dependency in this build.
     *   'unsafe-inline' would defeat the directive entirely, and is what the
     *                   hash exists to avoid.
     *
     * Note that a browser supporting hashes ignores 'unsafe-inline' when a hash
     * is present, so there is no "compatibility" reason to include both.
     */
    'script-src': sources("'self'", ...scriptHashes),

    /*
     * Vite extracts all CSS to a file in production — verified: the built HTML
     * contains no <style> element and the built stylesheet contains no data: or
     * remote url(). So 'self' is enough and no inline styles are allowed.
     */
    'style-src': ["'self'"],

    /*
     * THE ONE UNAVOIDABLE 'unsafe-inline'.
     *
     * React renders `style={{ ... }}` as a real inline style attribute, which
     * CSP3 governs with style-src-attr. The app uses it where a value genuinely
     * cannot be a class: the header's brand colour constant, and the
     * notification panel's measured `--bell-top` offset, which is a runtime
     * pixel measurement of the trigger's position.
     *
     * Scoped to the *attribute* directive only. `style-src` above still refuses
     * inline <style> elements, so this permits styling a single element and not
     * the injection of a stylesheet. The residual risk from a style attribute
     * is layout manipulation, not script execution.
     *
     * Removing it would mean rewriting those to CSS custom properties set from
     * a stylesheet, which is possible but not worth doing before the platform
     * migration settles.
     */
    'style-src-attr': ["'unsafe-inline'"],

    // System-UI font stack only: no @font-face, no Google Fonts.
    'font-src': ["'self'"],

    /*
     * blob: is required. AttachmentPicker previews the selected files with
     * URL.createObjectURL (AttachmentPicker.jsx:36) and the compression
     * pipeline's <img> decode fallback does the same (imageCompression.js:108).
     *
     * The API origin is required too, and that is a change from the Cloudinary
     * era: attachments are now served from /api/attachments/<key> on the API
     * rather than from a public bucket URL, because the bucket is private and
     * delivery has to be authorised against the owning ticket. So the API is both
     * a connect-src and an img-src.
     *
     * data: is deliberately absent. Nothing in the app or the built CSS uses a
     * data: image today, and report-only mode will say so if that changes.
     */
    'img-src': sources(
      "'self'",
      'blob:',
      apiOrigin, // authorised attachment delivery
      CLOUDINARY_DELIVERY,
      supabaseOrigin, // legacy Supabase Storage attachments — lib/uploads.js:229
      assetsOrigin // R2 delivery origin, if delivery ever moves off the API
    ),

    /*
     * Every origin the app talks to:
     *
     *   'self'          same-origin assets and the service worker
     *   API             the backend (Render today, Workers after the migration)
     *   Supabase        auth: signIn, getSession, refresh, password reset
     *   api.cloudinary  direct upload — the bytes never traverse the API
     *   assets          R2, once it serves attachments
     */
    'connect-src': sources("'self'", apiOrigin, supabaseOrigin, CLOUDINARY_UPLOAD, assetsOrigin),

    // The service worker. public/sw.js is same-origin.
    'worker-src': ["'self'"],

    'manifest-src': ["'self'"],

    // No <audio>, <video> or <track>.
    'media-src': ["'none'"],
  };

  const csp = Object.entries(policy)
    .map(([directive, values]) => `${directive} ${values.join(' ')}`)
    .join('; ');

  const cspHeader = enforce ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only';

  /*
   * The CSP line, or nothing.
   *
   * Omitted entirely when an origin is missing rather than emitted with a hole in
   * it. A `connect-src` listing only `'self'` would be a policy that is wrong in a
   * way a reader might not notice — worse than no policy, because it looks like
   * one. The warning above says what is absent and why.
   */
  const cspLine = degraded ? '' : `\n  ${cspHeader}: ${csp}`;

  /*
   * `_headers` rules are matched most-specific-first by Cloudflare, but the
   * values are not merged across matching rules for the same header name — the
   * most specific match wins outright. The security headers are therefore
   * repeated in the asset rules rather than relying on inheritance from `/*`.
   */
  const headers = `# GENERATED by scripts/generate-headers.mjs — do not edit by hand.
#
# Mode: ${enforce ? 'ENFORCING' : 'REPORT-ONLY'}${degraded ? ' — CSP OMITTED, see below' : ''}
# Built: ${new Date().toISOString()}
#${
  degraded
    ? `
# NO CSP IN THIS FILE. ${missing.join(', ')} was not available at build time, so
# connect-src and img-src could not name the API and Supabase origins. Every other
# header below is origin-independent and is present as normal.
#
# Set the variables for this build environment and redeploy to get the policy.
#`
    : ''
}
# Regenerate with:
#   node scripts/generate-headers.mjs${enforce ? ' --enforce' : ''}
#
# The script-src hash below covers the inline theme bootstrap in index.html.
# Editing that script changes the hash, so this file must be regenerated as
# part of every build. See package.json "build".

/*${cspLine}
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: accelerometer=(), autoplay=(), camera=(), display-capture=(), encrypted-media=(), fullscreen=(self), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), midi=(), payment=(), picture-in-picture=(), publickey-credentials-get=(), screen-wake-lock=(), usb=(), xr-spatial-tracking=()
  Cross-Origin-Opener-Policy: same-origin
  Strict-Transport-Security: max-age=31536000; includeSubDomains

# Content-hashed by the bundler, so the bytes at a given URL never change.
/assets/*
  Cache-Control: public, max-age=31536000, immutable
  X-Content-Type-Options: nosniff

# NOT content-hashed (scripts/generate-icons.mjs emits stable filenames), so
# these must not be immutable — a changed icon would otherwise be served from
# cache for a year. A week is long enough to be worth caching and short enough
# that a brand fix lands.
/icons/*
  Cache-Control: public, max-age=604800
  X-Content-Type-Options: nosniff

# The service worker must always be revalidated. If this is ever cached, an
# installed PWA stops receiving updates: sw.js is the only file that can tell a
# client a new build exists.
/sw.js
  Cache-Control: public, max-age=0, must-revalidate
  X-Content-Type-Options: nosniff

/manifest.webmanifest
  Cache-Control: public, max-age=3600
  X-Content-Type-Options: nosniff
`;

  if (printOnly) {
    console.log(headers);
    return;
  }

  const outPath = resolve(DIST, '_headers');
  await writeFile(outPath, headers, 'utf8');

  console.log(
    `generate-headers: wrote dist/_headers (${enforce ? 'ENFORCING' : 'report-only'}), ` +
      `${scriptHashes.length} inline script hash(es)`
  );
  console.log(`  connect-src: ${policy['connect-src'].join(' ')}`);
  console.log(`  img-src:     ${policy['img-src'].join(' ')}`);
  if (!assetsOrigin) {
    console.log(
      '  note: VITE_ASSETS_URL is unset, so no R2 origin is allowed yet. Set it\n' +
        '        in Phase 1 before switching attachment delivery to R2.'
    );
  }
}

main().catch((err) => {
  console.error('generate-headers failed:', err.message);
  process.exitCode = 1;
});
