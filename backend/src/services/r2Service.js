/**
 * Cloudflare R2 attachment storage.
 *
 * Phase 1 of the Cloudflare migration. Replaces cloudinaryService.js.
 *
 * NOT YET WIRED INTO ANY ROUTE. This module is complete and tested but nothing
 * imports it outside its tests. Routing uploads here is a separate, deliberate
 * step that must not happen before the storage inventory has run
 * (scripts/storage-inventory.mjs) — the migration plan forbids touching storage
 * before its contents are known, and it is still unconfirmed whether Cloudinary
 * is configured in production at all.
 *
 * ## Why the bytes still do not traverse the API
 *
 * The same reasoning cloudinaryService.js:4-24 records from measurement:
 * proxying 5 MB bodies through a 512 MB single instance is ~100 MB of heap at 20
 * concurrent uploads, holds a connection for the length of a mobile upstream
 * transfer, and doubles bandwidth. A Worker has its own version of the problem —
 * a 128 MB memory limit and a request-duration budget. So the browser uploads
 * directly, with a presigned URL, exactly as it does today.
 *
 * ## The five Cloudinary guarantees, and how each is replaced
 *
 * Cloudinary was not just a bucket; it enforced things. R2 accepts whatever
 * bytes it is given. Each guarantee therefore needs a named replacement, or the
 * migration is a security regression rather than a cost saving.
 *
 *   1. `allowed_formats` + `resource_type: 'image'`
 *      Cloudinary decoded the upload and rejected a PHP file renamed .jpg.
 *      -> REPLACED BY: magic-byte inspection in confirmUpload(), reading the
 *         first bytes of the stored object. Content-Type is never trusted.
 *
 *   2. `transformation: 'q_auto:good,fl_strip_profile'`
 *      Stripped EXIF, including GPS, at upload time. This is a privacy control,
 *      not an optimisation: a geotagged photo on an *anonymous* hostel complaint
 *      locates the student who sent it.
 *      -> REPLACED BY: a PRIVATE bucket plus `metadata=none` on every
 *         transformation at delivery. The stored object keeps its EXIF, so the
 *         bucket being private is load-bearing, not defence in depth. See
 *         buildDeliveryPath().
 *
 *   3. `max_bytes: 5 MB`, enforced by Cloudinary at upload time.
 *      -> REPLACED BY: `content-length` as a *signed* header, so R2 rejects a
 *         body of any other size, plus a HEAD re-check in confirmUpload(). Both,
 *         because the first depends on the browser sending the length it
 *         declared and the second does not depend on the browser at all.
 *
 *   4. Server-chosen folder from an allow-list.
 *      -> UNCHANGED. The client sends a `kind`, never a path.
 *
 *   5. Server-generated object name, and no user id in an anonymous path.
 *      -> UNCHANGED, and the key scheme is byte-identical to Cloudinary's, which
 *         is why ticket_attachments.storage_path needs no rewriting.
 *
 * ## Why the key scheme is copied rather than improved
 *
 * `<root>/<sub>/u/<userId>/<uuid>` and `<root>/<sub>/anon/<uuid>/<uuid>`, exactly
 * as buildUploadSignature() produces. Two reasons: isClaimableUploadPath() in
 * cloudinaryService.js already validates this shape and is used by three
 * endpoints, so a new scheme would mean a second validator; and identical keys
 * mean the migration copies objects and leaves the database column alone. A
 * storage migration that also rewrites a column in the same step has two ways to
 * fail instead of one.
 */

import crypto from 'node:crypto';

import { env } from '../config/env.js';
import { presign } from '../lib/sigv4.js';
import { logger } from '../lib/logger.js';

/** Mirrors cloudinaryService.FOLDERS so the two key spaces are the same shape. */
const FOLDERS = {
  ticket: 'tickets',
  feedback: 'feedback',
};

/** 5 MB. Matches cloudinaryService.MAX_FILE_BYTES and the frontend's cap. */
export const MAX_FILE_BYTES = 5 * 1024 * 1024;

/** How long an upload authorisation is valid. Matches Cloudinary's 600s. */
export const UPLOAD_TTL_SECONDS = 600;

/**
 * Accepted image types, by magic bytes.
 *
 * The whole point is that this does not consult Content-Type or the file
 * extension, either of which the client controls. `check` receives the first
 * bytes of the object as actually stored.
 *
 * HEIC/HEIF is an ISO-BMFF container: bytes 4..8 are `ftyp` and the brand that
 * follows identifies the flavour. Several brands are in use by different phones
 * for what a user calls "a HEIC photo", so the brand list is explicit rather
 * than a prefix test — `ftyp` alone would also match MP4.
 */
const SIGNATURES = [
  {
    mime: 'image/jpeg',
    check: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  {
    mime: 'image/png',
    check: (b) =>
      b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
      b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a,
  },
  {
    mime: 'image/webp',
    check: (b) =>
      b.slice(0, 4).toString('latin1') === 'RIFF' &&
      b.slice(8, 12).toString('latin1') === 'WEBP',
  },
  {
    mime: 'image/heic',
    check: (b) => {
      if (b.slice(4, 8).toString('latin1') !== 'ftyp') return false;
      const brand = b.slice(8, 12).toString('latin1');
      return ['heic', 'heix', 'hevc', 'heim', 'heis', 'hevm', 'mif1', 'msf1'].includes(brand);
    },
  },
];

/** How many bytes confirmUpload needs to identify a type. 32 covers every case. */
export const SNIFF_BYTES = 32;

/**
 * Identifies an image from its leading bytes.
 *
 * @returns the detected MIME type, or null if it is not an accepted image.
 *
 * Pure, and exported for testing — the security property is "a non-image is
 * rejected", and that must be verifiable without an R2 bucket.
 */
export const detectImageType = (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  for (const { mime, check } of SIGNATURES) {
    try {
      if (check(buffer)) return mime;
    } catch {
      // A truncated buffer can index out of range. Not an image.
    }
  }
  return null;
};

export const isR2Configured = () =>
  Boolean(
    env.r2.accountId && env.r2.accessKeyId && env.r2.secretAccessKey && env.r2.bucket
  );

const requireConfigured = () => {
  if (!isR2Configured()) throw new Error('R2 is not configured');
};

const host = () => `${env.r2.accountId}.r2.cloudflarestorage.com`;

/** `/<bucket>/<key>` — the S3 path-style form R2 uses. */
const objectPath = (key) => `/${env.r2.bucket}/${key}`;

/**
 * Builds the object key for a new upload.
 *
 * @param kind    'ticket' | 'feedback'
 * @param ownerId user id, or null for an anonymous submission
 *
 * The anonymous branch deliberately omits the user id. The reason is recorded at
 * length in 09_storage_anonymous.sql:8-26: a path of `u/<userId>/photo.jpg`
 * deanonymised the author of an anonymous ticket to anyone who could see the
 * URL. That was a real, shipped bug. It must not be reintroduced by a storage
 * migration, and there is a test asserting it.
 */
export const buildObjectKey = ({ kind = 'ticket', ownerId = null } = {}) => {
  const subfolder = FOLDERS[kind];
  if (!subfolder) throw new Error(`Unknown upload kind: ${kind}`);

  const scope = ownerId ? `u/${ownerId}` : `anon/${crypto.randomUUID()}`;
  return `${env.r2.folder}/${subfolder}/${scope}/${crypto.randomUUID()}`;
};

/**
 * Issues a presigned PUT for one object of one exact size.
 *
 * @param kind        'ticket' | 'feedback'
 * @param ownerId     user id, or null for anonymous
 * @param sizeBytes   the client's declared size. Signed, so it is binding.
 *
 * ## Why the size is signed rather than merely checked
 *
 * A presigned PUT cannot cover the payload hash, because the bytes do not exist
 * when it is issued — the signature declares UNSIGNED-PAYLOAD. Signing
 * `content-length` is the one thing that does bound the upload at R2's edge: a
 * body of any other length produces a signature mismatch and R2 refuses it,
 * which is the closest available equivalent to Cloudinary's `max_bytes`.
 *
 * It relies on the browser sending the Content-Length it declared, which it does
 * automatically for a Blob body. That is why confirmUpload() re-checks the
 * stored size with a HEAD as well: the signed header is the fast path and does
 * not depend on the server, and the HEAD is the authority and does not depend on
 * the client.
 *
 * ## Why R2's lack of presigned POST matters here
 *
 * S3's POST Object policy documents support `content-length-range`, which would
 * enforce a range rather than an exact value. R2 does not implement presigned
 * POST, so an exact signed length is the available mechanism. The practical
 * difference: the client must know the byte count before asking, which it does.
 */
export const buildUploadAuthorisation = ({ kind = 'ticket', ownerId = null, sizeBytes }) => {
  requireConfigured();

  if (!Number.isInteger(sizeBytes) || sizeBytes < 1) {
    throw new Error('sizeBytes must be a positive integer');
  }
  if (sizeBytes > MAX_FILE_BYTES) {
    throw new Error(`File exceeds the ${MAX_FILE_BYTES} byte limit`);
  }

  const key = buildObjectKey({ kind, ownerId });

  const { url, expiresAt } = presign({
    method: 'PUT',
    host: host(),
    path: objectPath(key),
    accessKeyId: env.r2.accessKeyId,
    secretAccessKey: env.r2.secretAccessKey,
    expiresIn: UPLOAD_TTL_SECONDS,
    /*
     * Signed so the client cannot substitute a different length. The header name
     * is lower-cased here because the canonical request lower-cases it anyway,
     * and keeping the two identical makes the signed-headers list obvious when
     * debugging a 403.
     */
    signedHeaders: { 'content-length': String(sizeBytes) },
  });

  return {
    uploadUrl: url,
    /** The client must PUT with exactly these headers or the signature fails. */
    requiredHeaders: { 'Content-Length': String(sizeBytes) },
    /** Persisted as ticket_attachments.storage_path after confirmUpload(). */
    key,
    expiresAt,
    maxBytes: MAX_FILE_BYTES,
  };
};

/**
 * Signed request helper for the server's own R2 calls.
 *
 * HEAD, GET-range and DELETE are made by this server, not by a browser, so they
 * could use header-based signing. They use presigning for the same reason the
 * upload does: one code path, already tested against AWS's vectors. 60 seconds is
 * ample for a server-to-R2 request and keeps the window small if a URL is logged
 * by accident.
 */
const signedSelfUrl = (method, key, signedQuery = {}) =>
  presign({
    method,
    host: host(),
    path: objectPath(key),
    accessKeyId: env.r2.accessKeyId,
    secretAccessKey: env.r2.secretAccessKey,
    expiresIn: 60,
    signedQuery,
  }).url;

/**
 * Validates what the client claims it uploaded, and deletes it if it lied.
 *
 * This is the step Cloudinary made unnecessary and R2 makes mandatory.
 * Cloudinary decoded every upload and refused anything that was not an image of
 * an allowed format, so the server could trust the reported public_id. R2 stores
 * bytes. Without this function, `storagePath` names an object of unknown content
 * and unknown size.
 *
 * Order matters. Size is checked first because it needs only a HEAD, and
 * rejecting a 400 MB object before reading any of it is the point. Content is
 * checked second, with a ranged GET of the first 32 bytes rather than the whole
 * object — the magic bytes are all that is needed and downloading the rest would
 * reintroduce the bandwidth cost that direct upload exists to avoid.
 *
 * A rejected object is deleted immediately rather than left for the orphan
 * sweep. It is known-bad now; a weekly sweep would leave it readable for up to a
 * week by anyone holding its key.
 *
 * @returns `{ ok, mimeType, sizeBytes }` on success, or `{ ok: false, reason }`.
 *   Deliberately not throwing: the caller turns this into a 400 with a message
 *   for a student, and every failure mode here is a client problem rather than a
 *   server fault.
 */
export const confirmUpload = async (key, { fetchImpl = fetch } = {}) => {
  requireConfigured();

  if (typeof key !== 'string' || !key || key.includes('..')) {
    return { ok: false, reason: 'invalid_key' };
  }

  let head;
  try {
    head = await fetchImpl(signedSelfUrl('HEAD', key), { method: 'HEAD' });
  } catch (err) {
    logger.error('r2.confirm_head_failed', { key, message: err.message });
    return { ok: false, reason: 'unreachable' };
  }

  if (head.status === 404) return { ok: false, reason: 'not_found' };
  if (!head.ok) {
    logger.error('r2.confirm_head_status', { key, status: head.status });
    return { ok: false, reason: 'unreachable' };
  }

  const sizeBytes = Number(head.headers.get('content-length') ?? 0);

  if (!Number.isFinite(sizeBytes) || sizeBytes < 1) {
    await deleteObject(key, { fetchImpl }).catch(() => {});
    return { ok: false, reason: 'empty' };
  }

  if (sizeBytes > MAX_FILE_BYTES) {
    // Reached only if the signed content-length was somehow bypassed. Deleted
    // rather than reported, because it is already occupying storage.
    await deleteObject(key, { fetchImpl }).catch(() => {});
    logger.warn('r2.confirm_oversize', { key, sizeBytes, limit: MAX_FILE_BYTES });
    return { ok: false, reason: 'too_large' };
  }

  let sniff;
  try {
    sniff = await fetchImpl(signedSelfUrl('GET', key), {
      method: 'GET',
      headers: { Range: `bytes=0-${SNIFF_BYTES - 1}` },
    });
  } catch (err) {
    logger.error('r2.confirm_sniff_failed', { key, message: err.message });
    return { ok: false, reason: 'unreachable' };
  }

  if (!sniff.ok && sniff.status !== 206) {
    logger.error('r2.confirm_sniff_status', { key, status: sniff.status });
    return { ok: false, reason: 'unreachable' };
  }

  const head32 = Buffer.from(await sniff.arrayBuffer());
  const mimeType = detectImageType(head32);

  if (!mimeType) {
    await deleteObject(key, { fetchImpl }).catch(() => {});
    // The rejected bytes are not logged, only the fact and the length. A hostile
    // payload does not belong in a log line that a person will read.
    logger.warn('r2.confirm_rejected_content', { key, sizeBytes, sniffedBytes: head32.length });
    return { ok: false, reason: 'not_an_image' };
  }

  return { ok: true, mimeType, sizeBytes };
};

/**
 * Deletes an object.
 *
 * Idempotent by contract: R2 answers 204 for a key that was never there, and a
 * 404 is treated as success for the same reason cloudinaryService.deleteImage
 * does — every caller is a cleanup path that cannot act on the difference.
 */
export const deleteObject = async (key, { fetchImpl = fetch } = {}) => {
  requireConfigured();

  if (typeof key !== 'string' || !key || key.includes('..')) return false;

  try {
    const response = await fetchImpl(signedSelfUrl('DELETE', key), { method: 'DELETE' });
    return response.ok || response.status === 404;
  } catch (err) {
    logger.error('r2.delete_failed', { key, message: err.message });
    return false;
  }
};

/**
 * The path a browser should request for a stored object.
 *
 * Returns a path on the portal's own origin, not an R2 URL, and that is the
 * whole design:
 *
 *   - the bucket is PRIVATE, so there is no public R2 URL to hand out;
 *   - the stored object retains its EXIF, so serving it directly would undo the
 *     GPS stripping that Cloudinary did at upload time;
 *   - delivery has to be authorised. An attachment on a non-public or flagged
 *     ticket must not be readable by a stranger who obtained its key, which is
 *     what the existing `ticket_attachments_select` RLS policy already says
 *     (06_security_hardening.sql:444-454) and what a public Cloudinary URL has
 *     never actually enforced.
 *
 * The delivery route applies Image Transformations with `metadata=none`,
 * `format=auto` and `width=1600` — the direct equivalent of the current
 * `c_limit,w_1600,q_auto,f_auto` at frontend/src/lib/uploads.js:211 — and
 * responds `Cache-Control: public, max-age=31536000, immutable`, which is safe
 * because keys are UUIDs and an object at a given key never changes.
 *
 * Image Transformations is the one Cloudflare product added here beyond R2, and
 * it is added because dropping `f_auto`/`q_auto`/width-capping and EXIF stripping
 * would be a visible regression in both bandwidth and privacy, not because it is
 * available. 5,000 unique transformations a month are free.
 */
export const buildDeliveryPath = (key, { variant = 'full' } = {}) => {
  if (typeof key !== 'string' || !key) return null;
  const suffix = variant === 'thumb' ? '?v=thumb' : '';
  return `/attachments/${key}${suffix}`;
};

/**
 * A short-lived presigned GET, for the delivery route to stream from.
 *
 * Not for the browser. Handing a presigned R2 URL to a client would bypass both
 * the authorisation check and the metadata stripping, which are the two reasons
 * the bucket is private.
 */
export const buildInternalReadUrl = (key) => {
  requireConfigured();
  return signedSelfUrl('GET', key);
};
