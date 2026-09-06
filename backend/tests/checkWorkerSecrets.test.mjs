/**
 * The committed-secret guard, tested against the mistakes it exists to catch.
 *
 * A guard that has only ever been observed passing is not a guard. `render.yaml`
 * makes the safe choice the only writable one — every secret is `sync: false`.
 * A committed `wrangler.jsonc` has no such distinction: `vars` and
 * `wrangler secret put` are both objects of string keys, and nothing about the
 * syntax stops a service-role key going into the committed one.
 *
 * Each case below is a specific way that goes wrong.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { inspectText } from '../../scripts/check-worker-secrets.mjs';

const findings = (text) => inspectText(text);
const keys = (text) => findings(text).map((f) => f.key);

describe('inspectText — secret names', () => {
  it('catches the service-role key in a vars block', () => {
    const text = `{
  "vars": {
    "SUPABASE_SERVICE_ROLE_KEY": "placeholder"
  }
}`;
    assert.deepEqual(keys(text), ['SUPABASE_SERVICE_ROLE_KEY']);
  });

  it('catches every secret name from backend/.env.example', () => {
    for (const name of [
      'SUPABASE_SERVICE_ROLE_KEY',
      'DATABASE_URL',
      'DIRECT_URL',
      'VAPID_PRIVATE_KEY',
      'CLOUDINARY_API_SECRET',
      'R2_SECRET_ACCESS_KEY',
    ]) {
      assert.equal(findings(`  "${name}": "x"`).length, 1, `should catch ${name}`);
    }
  });

  it('catches a name it was never told about, by substring', () => {
    // The list is substrings on purpose: a variable invented later still trips it.
    assert.equal(findings('  "MY_NEW_SIGNING_SECRET": "x"').length, 1);
    assert.equal(findings('  "TURNSTILE_SECRET_KEY": "x"').length, 1);
    assert.equal(findings('  "SOME_ADMIN_TOKEN": "x"').length, 1);
  });

  it('is case-insensitive on the name', () => {
    assert.equal(findings('  "database_url": "x"').length, 1);
  });

  it('reads TOML assignments as well as JSON', () => {
    assert.equal(findings('DATABASE_URL = "x"').length, 1);
  });
});

describe('inspectText — public values are not flagged', () => {
  /**
   * Each allow-list entry exists because of a specific fact, and a false positive
   * here would push someone toward disabling the check.
   */
  it('allows the values that are public by design', () => {
    const text = `{
  "vars": {
    "VAPID_PUBLIC_KEY": "BN4GvZ...",
    "SUPABASE_ANON_KEY": "public-by-design",
    "R2_ACCESS_KEY_ID": "half-of-x-amz-credential",
    "CLOUDINARY_API_KEY": "sent-in-every-upload"
  }
}`;
    assert.deepEqual(keys(text), []);
  });

  it('allows ordinary configuration', () => {
    const text = `{
  "vars": {
    "NODE_ENV": "production",
    "ALLOWED_ORIGINS": "https://src.abuad.edu.ng",
    "R2_BUCKET": "abuad-src-attachments",
    "R2_FOLDER": "abuad-src-portal",
    "CLOUDINARY_FOLDER": "abuad-src-portal"
  }
}`;
    assert.deepEqual(keys(text), []);
  });

  it('does not flag a comment that names a secret', () => {
    // Otherwise the script's own documentation, and every explanatory comment in
    // a wrangler file, would fail the check.
    const text = `
// SUPABASE_SERVICE_ROLE_KEY goes in \`wrangler secret put\`, never here.
# DATABASE_URL is a Hyperdrive binding.
 * VAPID_PRIVATE_KEY is a secret.
`;
    assert.deepEqual(keys(text), []);
  });

  it('does not flag a Cloudflare binding declaration', () => {
    const text = `{
  "hyperdrive": [{ "binding": "DB", "id": "abc123" }],
  "r2_buckets": [{ "binding": "ATTACHMENTS", "bucket_name": "abuad-src-attachments" }]
}`;
    assert.deepEqual(keys(text), []);
  });
});

describe('inspectText — credential shapes', () => {
  /**
   * The more important half. Name matching only catches a secret stored under a
   * name someone anticipated; this catches one hidden under an innocuous name.
   */
  it('catches a JWT under a harmless name', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    const found = findings(`  "GREETING": "${jwt}"`);
    assert.equal(found.length, 1);
    assert.match(found[0].why, /JWT/);
  });

  it('catches a postgres URL with a password', () => {
    const found = findings('  "CONN": "postgresql://postgres.abc:hunter2@aws.pooler.supabase.com:5432/postgres"');
    assert.equal(found.length, 1);
    assert.match(found[0].why, /postgres URL/);
  });

  /**
   * The Hyperdrive binding legitimately carries a `localConnectionString` so
   * `wrangler dev` can reach a local database, and the conventional value is
   * `postgres:postgres@localhost`. A string naming localhost cannot leak a
   * production credential — it describes a database on the developer's machine.
   *
   * Found by the guard firing on the real binding added in Phase 10. The exclusion
   * is narrow deliberately: refining the pattern keeps checking the file, whereas
   * allow-listing the file would have stopped checking one that later holds real
   * binding IDs.
   */
  it('allows a localhost connection string, which cannot leak anything', () => {
    for (const host of ['localhost:5432', '127.0.0.1:5432']) {
      assert.deepEqual(
        keys(`  "localConnectionString": "postgresql://postgres:postgres@${host}/postgres"`),
        [],
        `${host} should be allowed`
      );
    }
  });

  it('still catches a private-network host, which is somebody\u2019s database', () => {
    const found = findings('  "CONN": "postgresql://admin:secret123@10.0.0.5:5432/app"');
    assert.equal(found.length, 1, 'a 10.x host is not localhost');
  });

  it('catches an AWS access key id and a GitHub token', () => {
    assert.equal(findings('  "A": "AKIAIOSFODNN7EXAMPLE"').length, 1);
    assert.equal(findings('  "B": "ghp_16CharactersOfNoise00"').length, 1);
  });

  it('catches a long hex blob', () => {
    const hex = 'a'.repeat(64);
    assert.equal(findings(`  "NOISE": "${hex}"`).length, 1);
  });

  /**
   * Checked even for allow-listed names: `SUPABASE_ANON_KEY` is a legitimate
   * name, but if someone pastes the *service-role* JWT into it the leak is just
   * as complete.
   */
  it('checks the value even when the name is allow-listed', () => {
    const serviceRoleShapedJwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.abcdefghijklmnop';
    const found = findings(`  "SUPABASE_ANON_KEY": "${serviceRoleShapedJwt}"`);
    assert.equal(found.length, 1);
    assert.match(found[0].why, /JWT/);
  });

  it('does not flag a content-hashed filename or a URL', () => {
    const text = `{
  "MAIN": "./dist/assets/index-DSy6-e1P.js",
  "SCHEMA": "node_modules/wrangler/config-schema.json",
  "SITE": "https://src.abuad.edu.ng/tickets/0f8fad5b-d9cb-469f-a165-70867728950e"
}`;
    assert.deepEqual(keys(text), []);
  });

  it('does not flag a compatibility date or a version', () => {
    const text = `{
  "compatibility_date": "2026-09-01",
  "name": "abuad-src-web"
}`;
    assert.deepEqual(keys(text), []);
  });
});

describe('inspectText — output safety', () => {
  it('never includes the value in a finding', () => {
    const secret = 'AKIAIOSFODNN7EXAMPLE';
    const found = findings(`  "WHATEVER": "${secret}"`);
    assert.equal(found.length, 1);
    // Printing it would move the secret from a config file into a build log.
    assert.ok(!JSON.stringify(found).includes(secret), 'the value must not appear in the finding');
  });

  it('reports the line number so the finding is actionable', () => {
    const text = ['{', '  "NAME": "ok",', '  "DATABASE_URL": "x"', '}'].join('\n');
    assert.equal(findings(text)[0].line, 3);
  });
});
