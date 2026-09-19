/**
 * Refuses to let a secret be committed in a Cloudflare config file.
 *
 * WHY THIS GUARD EXISTS
 * ------------------------------------------------------------
 * The migration changes how secrets are handled in one specific, dangerous way.
 *
 * Today `render.yaml` is committed and every secret in it is `sync: false` —
 * a declaration that the value is entered in the dashboard, never in the file.
 * The syntax makes the safe thing the only thing you can write.
 *
 * `wrangler.jsonc` is also committed, but it has no such distinction. A secret
 * belongs in `wrangler secret put` (or `.dev.vars`, which is gitignored), while
 * ordinary configuration goes in a `vars` block *in the committed file*. Both
 * are objects of string keys. Nothing about the syntax stops someone pasting a
 * service-role key into `vars` during a late-night deploy, and once it is in a
 * commit it is in the history.
 *
 * This is the difference between a platform where the mistake is impossible and
 * one where it is merely discouraged. The guard restores the former.
 *
 * WHAT IT CHECKS
 * ------------------------------------------------------------
 *   1. No known secret NAME appears as a key in a `vars`/`define` block.
 *   2. No value in the file looks like a credential, by shape — a JWT, a long
 *      hex or base64 blob, a postgres URL with a password, an obvious API key
 *      prefix. This catches a secret pasted under an innocuous name, which name
 *      matching alone would miss.
 *   3. `.dev.vars` is gitignored, so the local equivalent cannot be committed
 *      either.
 *
 * USAGE
 * ------------------------------------------------------------
 *   node scripts/check-worker-secrets.mjs
 *
 * Exits non-zero on any finding. Wire it into `npm run verify` and CI.
 *
 * The script prints the offending KEY and never the value, including when the
 * finding is that the value looks like a credential. Printing it would move the
 * secret from a config file into a build log.
 */

import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** True when run directly, false when imported by a test. */
const IS_MAIN = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

/**
 * Names that must never appear as a committed variable.
 *
 * Derived from backend/.env.example plus the values the migration introduces.
 * Deliberately a list of *substrings*, matched case-insensitively, so
 * `MY_SUPABASE_SERVICE_ROLE_KEY_2` is caught too.
 */
const SECRET_NAME_PATTERNS = [
  'SERVICE_ROLE',
  'SECRET',
  'PRIVATE_KEY',
  'DATABASE_URL',
  'DIRECT_URL',
  'PASSWORD',
  'API_KEY',
  'ACCESS_KEY',
  'TOKEN',
  'CREDENTIAL',
];

/**
 * Names that contain a pattern above but are genuinely public.
 *
 * Each one is here because of a specific fact, not because it looked harmless:
 *
 *   VAPID_PUBLIC_KEY   the browser fetches it from an unauthenticated endpoint
 *   SUPABASE_ANON_KEY  public by design; RLS is the control
 *   R2_ACCESS_KEY_ID   half of X-Amz-Credential, visible in every presigned URL
 *   CLOUDINARY_API_KEY sent in every upload request body; Cloudinary expects it
 *
 * An exception list is a liability, so it is short and each entry is justified.
 */
const ALLOWED = new Set([
  'VAPID_PUBLIC_KEY',
  'SUPABASE_ANON_KEY',
  'VITE_SUPABASE_ANON_KEY',
  'R2_ACCESS_KEY_ID',
  'CLOUDINARY_API_KEY',
]);

/**
 * Value shapes that indicate a credential.
 *
 * The second half of the check, and the more important one: name matching only
 * catches a secret stored under a name someone anticipated.
 */
const VALUE_SHAPES = [
  { name: 'a JWT', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./ },
  {
    name: 'a postgres URL with a password',
    /*
     * Localhost is excluded, and the exclusion is narrow on purpose.
     *
     * `wrangler.jsonc` legitimately carries a `localConnectionString` for the
     * Hyperdrive binding so `wrangler dev` can reach a local database, and the
     * conventional value is `postgres:postgres@localhost`. A connection string
     * naming localhost cannot leak a production credential — it describes a
     * database on the developer's own machine.
     *
     * This was found by the guard itself firing on the Hyperdrive binding added in
     * Phase 10. Refining the pattern is the right response; adding the file to an
     * exception list would have been the wrong one, because it would stop checking
     * a file that will later hold real binding IDs.
     *
     * Any other host is still caught, including a private IP — a database on
     * 10.x is still somebody's database.
     */
    re: /postgres(?:ql)?:\/\/[^:\s]+:[^@\s]{3,}@(?!localhost[:/]|127\.0\.0\.1[:/]|\[::1\])/i,
  },
  { name: 'an OpenAI-style key', re: /\bsk-[A-Za-z0-9_-]{16,}/ },
  { name: 'a GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{16,}/ },
  { name: 'an AWS access key id', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'a Supabase publishable/secret key', re: /\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{8,}/ },
  { name: 'a long hex blob (32+ bytes)', re: /\b[0-9a-f]{64,}\b/i },
  {
    name: 'a long base64 blob',
    // Excludes anything that looks like a path, a URL or a hash-suffixed
    // filename, which are the common false positives in a config file.
    re: /(?<![A-Za-z0-9+/=\-_./])[A-Za-z0-9+/]{60,}={0,2}(?![A-Za-z0-9+/=\-_./])/,
  },
];

/** Config files to inspect, found rather than listed so a new one is not missed. */
const CONFIG_NAMES = [
  'wrangler.jsonc',
  'wrangler.json',
  'wrangler.toml',
  '.dev.vars.example',
];

const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'artifacts', 'backups']);

const findConfigs = async (dir) => {
  const found = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return found;
  }

  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      found.push(...(await findConfigs(join(dir, entry.name))));
    } else if (CONFIG_NAMES.includes(entry.name)) {
      found.push(join(dir, entry.name));
    }
  }
  return found;
};

/**
 * Inspects one config file's text.
 *
 * Pure and exported: a guard that has only ever been observed passing is not a
 * guard. tests/checkWorkerSecrets.test.mjs feeds it the mistakes it exists to
 * catch and asserts each one is caught.
 *
 * @returns an array of `{ line, key, why }`. Never includes a value.
 */
export const inspectText = (text) => {
  const results = [];
  const lines = text.split('\n');

  lines.forEach((raw, index) => {
    const lineNo = index + 1;

    // Skip comment-only lines: a comment naming a secret is documentation, and
    // this file itself would otherwise fail the check.
    const trimmed = raw.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*')) return;

    // A key/value assignment, in either JSON(C) or TOML form.
    const match = raw.match(/^\s*"?([A-Za-z_][A-Za-z0-9_]*)"?\s*[:=]\s*(.+?)\s*,?\s*$/);
    if (!match) return;

    const [, key, rawValue] = match;
    const value = rawValue.replace(/^["']|["'],?$/g, '');

    // 1. Name check.
    const upper = key.toUpperCase();
    if (!ALLOWED.has(upper)) {
      const hit = SECRET_NAME_PATTERNS.find((p) => upper.includes(p));
      if (hit) {
        results.push({
          line: lineNo,
          key,
          why: `name contains "${hit}" and is not on the public allow-list`,
        });
        return;
      }
    }

    // 2. Value-shape check. Runs even for allow-listed names: an allow-listed
    // name holding a JWT is still a leak if that JWT is the service-role key.
    for (const shape of VALUE_SHAPES) {
      if (shape.re.test(value)) {
        results.push({
          line: lineNo,
          key,
          why: `value looks like ${shape.name} (value not printed)`,
        });
        return;
      }
    }
  });

  return results;
};

const findings = [];

async function main() {
  const configs = await findConfigs(ROOT);

  console.log('\nCommitted Cloudflare config secret check');
  console.log('='.repeat(66));

  if (configs.length === 0) {
    console.log('  No wrangler config found yet. Nothing to check.\n');
    return;
  }

  for (const file of configs) {
    const text = await readFile(file, 'utf8');
    const rel = relative(ROOT, file);
    findings.push(...inspectText(text).map((f) => ({ ...f, file: rel })));
    console.log(`  scanned  ${rel}`);
  }

  // 3. .dev.vars must be gitignored — it is the local secret file, and the one
  // most likely to be created in a hurry.
  const gitignore = await readFile(resolve(ROOT, '.gitignore'), 'utf8').catch(() => '');
  if (!/^\.dev\.vars/m.test(gitignore) && !/(^|\/)\*\*\/\.dev\.vars/m.test(gitignore)) {
    findings.push({
      file: '.gitignore',
      line: 0,
      key: '.dev.vars',
      why: 'not ignored — wrangler\'s local secret file could be committed',
    });
  }

  console.log('');

  if (findings.length === 0) {
    console.log('  PASS — no secret name or credential-shaped value in a committed config.\n');
    return;
  }

  console.error(`  FAIL — ${findings.length} finding(s):\n`);
  for (const f of findings) {
    console.error(`    ${f.file}${f.line ? `:${f.line}` : ''}  ${f.key}`);
    console.error(`      ${f.why}`);
  }
  console.error(
    '\n  Secrets belong in `wrangler secret put <NAME>` or in .dev.vars locally,\n' +
      '  never in a committed vars block. If a value has already been committed,\n' +
      '  rotate it first — removing it from the working tree does not remove it\n' +
      '  from the history.\n'
  );
  process.exitCode = 1;
}

// Guarded so a test can import inspectText() without the CLI running against
// the real repository and writing to stdout.
if (IS_MAIN) {
  main().catch((err) => {
    console.error('check-worker-secrets failed:', err.message);
    process.exitCode = 1;
  });
}