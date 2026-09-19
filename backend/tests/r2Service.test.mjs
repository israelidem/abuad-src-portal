/**
 * R2 attachment storage tests.
 *
 * R2 stores whatever bytes it is given. Cloudinary decoded every upload and
 * refused anything that was not an allowed image, so the properties tested here
 * are the ones that were previously somebody else's job and are now this
 * codebase's:
 *
 *   - a non-image is rejected on content, not on Content-Type or extension
 *   - the 5 MB cap is binding
 *   - an anonymous upload's key contains no user id
 *   - a rejected object is deleted rather than left readable
 *
 * `fetch` is injected, so every path is exercised without an R2 bucket. The
 * magic-byte detector is pure and tested directly against real file headers.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.R2_ACCOUNT_ID ??= 'test-account';
process.env.R2_ACCESS_KEY_ID ??= 'test-access-key';
process.env.R2_SECRET_ACCESS_KEY ??= 'test-secret';
process.env.R2_BUCKET ??= 'test-bucket';
process.env.R2_FOLDER ??= 'abuad-src-portal';

const {
  detectImageType,
  buildObjectKey,
  buildUploadAuthorisation,
  confirmUpload,
  deleteObject,
  buildDeliveryPath,
  isR2Configured,
  MAX_FILE_BYTES,
  SNIFF_BYTES,
  UPLOAD_TTL_SECONDS,
} = await import('../src/services/r2Service.js');

/* ---------------- fixtures: real file headers ---------------- */

const jpeg = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(28, 0)]);
const png = () =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(24, 0),
  ]);
const webp = () =>
  Buffer.concat([
    Buffer.from('RIFF', 'latin1'),
    Buffer.from([0x00, 0x00, 0x00, 0x00]),
    Buffer.from('WEBP', 'latin1'),
    Buffer.alloc(20, 0),
  ]);
const heic = (brand = 'heic') =>
  Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from('ftyp', 'latin1'),
    Buffer.from(brand, 'latin1'),
    Buffer.alloc(16, 0),
  ]);

/** A PHP web shell — the exact payload the format check exists to refuse. */
const phpShell = () =>
  Buffer.concat([
    Buffer.from('<?php system($_GET["c"]); ?>', 'latin1'),
    Buffer.alloc(8, 0x20),
  ]);

const svgWithScript = () =>
  Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'latin1');

/**
 * A scripted fetch double.
 *
 * Records every call so a test can assert that a rejected object was actually
 * deleted rather than merely reported. Keyed by method, because confirmUpload
 * issues HEAD, then GET, then possibly DELETE against the same key.
 */
const fetchDouble = (plan) => {
  const calls = [];
  const impl = async (url, options = {}) => {
    const method = options.method ?? 'GET';
    calls.push({ method, url: String(url), headers: options.headers ?? {} });

    const handler = plan[method];
    if (!handler) throw new Error(`fetchDouble: no plan for ${method}`);
    return typeof handler === 'function' ? handler(calls.length) : handler;
  };
  return { impl, calls };
};

const response = ({ status = 200, headers = {}, body = Buffer.alloc(0) } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
  arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
});

/* ---------------- detectImageType ---------------- */

describe('detectImageType', () => {
  it('identifies each accepted format from its magic bytes', () => {
    assert.equal(detectImageType(jpeg()), 'image/jpeg');
    assert.equal(detectImageType(png()), 'image/png');
    assert.equal(detectImageType(webp()), 'image/webp');
    assert.equal(detectImageType(heic()), 'image/heic');
  });

  it('accepts every HEIC/HEIF brand phones actually emit', () => {
    for (const brand of ['heic', 'heix', 'hevc', 'heim', 'heis', 'hevm', 'mif1', 'msf1']) {
      assert.equal(detectImageType(heic(brand)), 'image/heic', `brand ${brand}`);
    }
  });

  /**
   * The whole reason this function exists. Cloudinary rejected a renamed
   * executable because it decoded the content; R2 would store it happily.
   */
  it('rejects a PHP payload regardless of what it is named', () => {
    assert.equal(detectImageType(phpShell()), null);
  });

  it('rejects SVG, which is a script container and not a raster image', () => {
    // Deliberately not in the allow-list: an SVG served from the portal's own
    // origin can execute script, which is exactly what the CSP exists to stop.
    assert.equal(detectImageType(svgWithScript()), null);
  });

  it('rejects an MP4, which shares HEIC ftyp framing', () => {
    // `ftyp` alone would match. This is why the brand list is explicit.
    assert.equal(detectImageType(heic('isom')), null);
    assert.equal(detectImageType(heic('mp42')), null);
  });

  it('rejects a JPEG magic prefix that is too short to be anything', () => {
    assert.equal(detectImageType(Buffer.from([0xff, 0xd8, 0xff])), null);
  });

  it('rejects RIFF that is not WEBP', () => {
    const wav = Buffer.concat([
      Buffer.from('RIFF', 'latin1'),
      Buffer.from([0, 0, 0, 0]),
      Buffer.from('WAVE', 'latin1'),
      Buffer.alloc(20, 0),
    ]);
    assert.equal(detectImageType(wav), null);
  });

  it('rejects empty and non-buffer input', () => {
    assert.equal(detectImageType(Buffer.alloc(0)), null);
    assert.equal(detectImageType(null), null);
    assert.equal(detectImageType('\xff\xd8\xff'), null);
    assert.equal(detectImageType(undefined), null);
  });
});

/* ---------------- keys ---------------- */

describe('buildObjectKey', () => {
  it('scopes an identified upload to the owner folder', () => {
    const key = buildObjectKey({ kind: 'ticket', ownerId: 'user-1' });
    assert.match(key, /^abuad-src-portal\/tickets\/u\/user-1\/[0-9a-f-]{36}$/);
  });

  /**
   * The bug 09_storage_anonymous.sql was written to fix: a user id in the path of
   * an anonymous ticket's attachment deanonymises the author to anyone who sees
   * the URL. It must not come back through a storage migration.
   */
  it('never puts the user id in an anonymous upload path', () => {
    for (let i = 0; i < 50; i += 1) {
      const key = buildObjectKey({ kind: 'ticket', ownerId: null });
      assert.ok(!key.includes('user-1'), 'anonymous key leaked a user id');
      assert.ok(!key.includes('/u/'), 'anonymous key used the owner scope');
      assert.match(key, /^abuad-src-portal\/tickets\/anon\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/);
    }
  });

  it('gives every anonymous upload a distinct folder', () => {
    const keys = new Set(
      Array.from({ length: 100 }, () => buildObjectKey({ kind: 'ticket', ownerId: null }))
    );
    assert.equal(keys.size, 100);
  });

  it('separates ticket and feedback namespaces', () => {
    assert.match(buildObjectKey({ kind: 'feedback', ownerId: 'u' }), /\/feedback\/u\/u\//);
    assert.match(buildObjectKey({ kind: 'ticket', ownerId: 'u' }), /\/tickets\/u\/u\//);
  });

  it('rejects an unknown kind', () => {
    assert.throws(() => buildObjectKey({ kind: 'avatar', ownerId: 'u' }), /Unknown upload kind/);
  });

  /**
   * The keys must satisfy the validator the create endpoints already use, or the
   * migration produces objects the API refuses to persist.
   */
  it('produces keys that isClaimableUploadPath accepts', async () => {
    process.env.CLOUDINARY_FOLDER ??= 'abuad-src-portal';
    const { isClaimableUploadPath } = await import('../src/services/cloudinaryService.js');

    const owned = buildObjectKey({ kind: 'ticket', ownerId: 'user-1' });
    assert.equal(isClaimableUploadPath(owned, { ownerId: 'user-1', kind: 'ticket' }), true);

    const anon = buildObjectKey({ kind: 'ticket', ownerId: null });
    assert.equal(isClaimableUploadPath(anon, { ownerId: 'user-1', kind: 'ticket' }), true);

    const other = buildObjectKey({ kind: 'ticket', ownerId: 'user-2' });
    assert.equal(isClaimableUploadPath(other, { ownerId: 'user-1', kind: 'ticket' }), false);
  });
});

/* ---------------- upload authorisation ---------------- */

describe('buildUploadAuthorisation', () => {
  it('is configured in this test environment', () => {
    assert.equal(isR2Configured(), true);
  });

  it('signs a PUT for exactly one object', () => {
    const auth = buildUploadAuthorisation({ kind: 'ticket', ownerId: 'user-1', sizeBytes: 1024 });
    const url = new URL(auth.uploadUrl);

    assert.equal(url.host, 'test-account.r2.cloudflarestorage.com');
    assert.ok(url.pathname.startsWith('/test-bucket/abuad-src-portal/tickets/u/user-1/'));
    assert.equal(url.searchParams.get('X-Amz-Expires'), String(UPLOAD_TTL_SECONDS));
    assert.match(url.searchParams.get('X-Amz-Signature'), /^[0-9a-f]{64}$/);
  });

  /**
   * The replacement for Cloudinary's `max_bytes`. Signing content-length is what
   * makes the size binding at R2's edge rather than advisory.
   */
  it('signs content-length, so a different body size fails at R2', () => {
    const auth = buildUploadAuthorisation({ ownerId: 'user-1', sizeBytes: 4096 });
    const url = new URL(auth.uploadUrl);

    assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), 'content-length;host');
    assert.equal(auth.requiredHeaders['Content-Length'], '4096');

    // A different declared size must produce a different signature.
    const other = buildUploadAuthorisation({ ownerId: 'user-1', sizeBytes: 4097 });
    assert.notEqual(
      new URL(other.uploadUrl).searchParams.get('X-Amz-Signature'),
      url.searchParams.get('X-Amz-Signature')
    );
  });

  it('refuses a size over the cap before signing anything', () => {
    assert.throws(
      () => buildUploadAuthorisation({ ownerId: 'u', sizeBytes: MAX_FILE_BYTES + 1 }),
      /exceeds/
    );
  });

  it('refuses a non-positive or non-integer size', () => {
    for (const sizeBytes of [0, -1, 1.5, NaN, null, undefined, '1024']) {
      assert.throws(
        () => buildUploadAuthorisation({ ownerId: 'u', sizeBytes }),
        /positive integer/,
        `should refuse ${sizeBytes}`
      );
    }
  });

  it('never returns the secret', () => {
    const auth = buildUploadAuthorisation({ ownerId: 'user-1', sizeBytes: 10 });
    const serialised = JSON.stringify(auth);
    assert.ok(!serialised.includes('test-secret'), 'secret leaked in the authorisation payload');
  });

  it('returns the key so the caller can persist it after confirmation', () => {
    const auth = buildUploadAuthorisation({ ownerId: 'user-1', sizeBytes: 10 });
    assert.ok(new URL(auth.uploadUrl).pathname.endsWith(auth.key));
  });
});

/* ---------------- confirmUpload ---------------- */

describe('confirmUpload', () => {
  const KEY = 'abuad-src-portal/tickets/u/user-1/0f8fad5b-d9cb-469f-a165-70867728950e';

  it('accepts a real image and reports its detected type and size', async () => {
    const { impl } = fetchDouble({
      HEAD: response({ headers: { 'content-length': '2048' } }),
      GET: response({ status: 206, body: png() }),
    });

    const result = await confirmUpload(KEY, { fetchImpl: impl });
    assert.deepEqual(result, { ok: true, mimeType: 'image/png', sizeBytes: 2048 });
  });

  it('reads only the first bytes, not the whole object', async () => {
    const { impl, calls } = fetchDouble({
      HEAD: response({ headers: { 'content-length': '5000000' } }),
      GET: response({ status: 206, body: jpeg() }),
    });

    await confirmUpload(KEY, { fetchImpl: impl });

    const get = calls.find((c) => c.method === 'GET');
    assert.equal(get.headers.Range, `bytes=0-${SNIFF_BYTES - 1}`);
  });

  /**
   * The security case. A non-image must be refused AND removed — a weekly orphan
   * sweep would leave known-bad bytes readable by anyone holding the key.
   */
  it('rejects a non-image and deletes it immediately', async () => {
    const { impl, calls } = fetchDouble({
      HEAD: response({ headers: { 'content-length': '512' } }),
      GET: response({ status: 206, body: phpShell() }),
      DELETE: response({ status: 204 }),
    });

    const result = await confirmUpload(KEY, { fetchImpl: impl });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'not_an_image');
    assert.ok(
      calls.some((c) => c.method === 'DELETE'),
      'a rejected object must be deleted, not merely reported'
    );
  });

  it('rejects an oversize object and deletes it', async () => {
    const { impl, calls } = fetchDouble({
      HEAD: response({ headers: { 'content-length': String(MAX_FILE_BYTES + 1) } }),
      DELETE: response({ status: 204 }),
    });

    const result = await confirmUpload(KEY, { fetchImpl: impl });

    assert.equal(result.reason, 'too_large');
    assert.ok(calls.some((c) => c.method === 'DELETE'));
    // Rejected on the HEAD alone: no bytes were fetched.
    assert.ok(!calls.some((c) => c.method === 'GET'), 'must not download an oversize object');
  });

  it('rejects an empty object and deletes it', async () => {
    const { impl, calls } = fetchDouble({
      HEAD: response({ headers: { 'content-length': '0' } }),
      DELETE: response({ status: 204 }),
    });

    const result = await confirmUpload(KEY, { fetchImpl: impl });
    assert.equal(result.reason, 'empty');
    assert.ok(calls.some((c) => c.method === 'DELETE'));
  });

  it('reports a missing object without attempting a delete', async () => {
    const { impl, calls } = fetchDouble({ HEAD: response({ status: 404 }) });

    const result = await confirmUpload(KEY, { fetchImpl: impl });
    assert.equal(result.reason, 'not_found');
    assert.equal(calls.length, 1);
  });

  /**
   * An R2 outage must not be reported as a rejected file, and must not delete
   * anything: the object may be perfectly valid and simply unreachable.
   */
  it('distinguishes an unreachable bucket from a bad file', async () => {
    const network = {
      impl: async () => {
        throw new Error('ECONNRESET');
      },
      calls: [],
    };
    assert.equal((await confirmUpload(KEY, { fetchImpl: network.impl })).reason, 'unreachable');

    const { impl, calls } = fetchDouble({ HEAD: response({ status: 500 }) });
    assert.equal((await confirmUpload(KEY, { fetchImpl: impl })).reason, 'unreachable');
    assert.ok(!calls.some((c) => c.method === 'DELETE'), 'must not delete on an outage');
  });

  it('refuses a traversal key without touching the network', async () => {
    const { impl, calls } = fetchDouble({});
    const result = await confirmUpload('a/../../b', { fetchImpl: impl });
    assert.equal(result.reason, 'invalid_key');
    assert.equal(calls.length, 0);
  });

  it('refuses empty and non-string keys', async () => {
    const { impl } = fetchDouble({});
    for (const key of ['', null, undefined, 42]) {
      assert.equal((await confirmUpload(key, { fetchImpl: impl })).reason, 'invalid_key');
    }
  });
});

/* ---------------- delete ---------------- */

describe('deleteObject', () => {
  const KEY = 'abuad-src-portal/tickets/u/user-1/abc';

  it('reports success on 204', async () => {
    const { impl } = fetchDouble({ DELETE: response({ status: 204 }) });
    assert.equal(await deleteObject(KEY, { fetchImpl: impl }), true);
  });

  /** Every caller is a cleanup path that cannot act on the difference. */
  it('treats a missing object as success, so cleanup is idempotent', async () => {
    const { impl } = fetchDouble({ DELETE: response({ status: 404 }) });
    assert.equal(await deleteObject(KEY, { fetchImpl: impl }), true);
  });

  it('reports failure without throwing on an outage', async () => {
    const impl = async () => {
      throw new Error('ECONNRESET');
    };
    assert.equal(await deleteObject(KEY, { fetchImpl: impl }), false);
  });

  it('refuses a traversal key', async () => {
    const { impl, calls } = fetchDouble({});
    assert.equal(await deleteObject('a/../b', { fetchImpl: impl }), false);
    assert.equal(calls.length, 0);
  });
});

/* ---------------- delivery ---------------- */

describe('buildDeliveryPath', () => {
  const KEY = 'abuad-src-portal/tickets/u/user-1/abc';

  /**
   * Same-origin, not an R2 URL. The bucket is private, the stored object still
   * carries its EXIF, and delivery has to be authorised against the owning
   * ticket — none of which a public bucket URL can do.
   */
  it('returns a path on the portal origin, never an R2 URL', () => {
    const path = buildDeliveryPath(KEY);
    assert.equal(path, `/attachments/${KEY}`);
    assert.ok(!path.includes('r2.cloudflarestorage.com'));
    assert.ok(!path.includes('X-Amz-Signature'));
  });

  it('distinguishes the thumbnail variant', () => {
    assert.equal(buildDeliveryPath(KEY, { variant: 'thumb' }), `/attachments/${KEY}?v=thumb`);
  });

  it('returns null rather than a broken path when there is no key', () => {
    assert.equal(buildDeliveryPath(null), null);
    assert.equal(buildDeliveryPath(''), null);
  });
});
