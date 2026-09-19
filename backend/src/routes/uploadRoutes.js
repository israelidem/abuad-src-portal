/**
 * Upload authorisation.
 *
 * One endpoint: it hands the browser a signed, short-lived, tightly scoped
 * permission to upload a single image directly to Cloudinary. The bytes
 * never touch this server — see the rationale in cloudinaryService.js.
 *
 * Security properties, in order of importance:
 *
 *   1. Authentication required. An unauthenticated caller cannot obtain a
 *      signature, so the account's storage and bandwidth are not open to
 *      the internet. This is the difference between signed uploads and an
 *      unsigned preset, and the reason for the former.
 *   2. Rate limited per user. A valid account is still capable of
 *      requesting thousands of signatures; uploadLimiter bounds that.
 *   3. The folder is chosen by the server. The client sends a `kind`, not a
 *      path, so it cannot direct writes into another user's namespace.
 *   4. The signature covers format, size and folder, so client-side
 *      validation is not the enforcement point — Cloudinary is.
 */

import express from 'express';
import { z } from 'zod';

import { requireAuth } from '../middleware/auth.js';
import { uploadLimiter } from '../middleware/rateLimiter.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { validateBody } from '../middleware/validate.js';
import { ApiError } from '../utils/ApiError.js';
import {
  buildUploadSignature,
  isCloudinaryConfigured,
  isClaimableUploadPath,
  deleteImage,
} from '../services/cloudinaryService.js';
import {
  isR2Configured,
  buildUploadAuthorisation,
  confirmUpload,
  deleteObject,
  MAX_FILE_BYTES,
} from '../services/r2Service.js';
import { prisma } from '../lib/prisma.js';

const router = express.Router();

/* ------------------------------------------------------------------ */
/* R2 — the current storage provider                                  */
/* ------------------------------------------------------------------ */

const authoriseSchema = z.object({
  kind: z.enum(['ticket', 'feedback']).default('ticket'),
  anonymous: z.boolean().default(false),
  /**
   * The exact byte count, signed into the authorisation.
   *
   * Required, and that is the point: it is what replaces Cloudinary's server-side
   * `max_bytes`. R2 refuses a body of any other length, so the size stops being a
   * client-side suggestion. The client always knows it — it has the File.
   */
  sizeBytes: z.number().int().positive().max(MAX_FILE_BYTES, 'That file is too large.'),
});

/**
 * POST /api/uploads/authorise
 *
 * Issues a presigned PUT for exactly one object of exactly one size.
 *
 * ## Why the bytes still do not pass through here
 *
 * The measured reasoning in cloudinaryService.js:4-24 has not changed: proxying
 * 5 MB bodies through a 512 MB single instance is ~100 MB of heap at 20 concurrent
 * uploads and holds a connection for the length of a mobile upstream transfer.
 * A Worker has its own version — a 128 MB limit and a request-duration budget.
 *
 * Note the asymmetry with the delivery route in attachmentRoutes.js, which *does*
 * proxy. Uploads need no authorisation decision beyond "may this account upload at
 * all", so a signature is sufficient and the bytes can go direct. Downloads need a
 * decision about one specific object, which only this server can make.
 */
router.post(
  '/authorise',
  requireAuth,
  uploadLimiter,
  validateBody(authoriseSchema),
  asyncHandler(async (req, res) => {
    if (!isR2Configured()) {
      /*
       * 503, not 500: a deployment configuration gap rather than a bug, and the
       * distinction tells whoever is on call what to do about it.
       *
       * This is exactly the state Cloudinary was left in — credentials never set,
       * so uploads were silently disabled for months. The message is deliberately
       * the same one students already see, so configuring R2 changes behaviour
       * without changing the failure text they might have learned to expect.
       */
      throw new ApiError(
        503,
        'Attachment uploads are temporarily unavailable. Please submit without an image.'
      );
    }

    const { kind, anonymous, sizeBytes } = req.body;

    /*
     * `anonymous` is honoured but never trusted as an identity claim.
     *
     * It decides only whether the caller's id appears in the object key. Asking
     * for an anonymous path gets one, and that cannot impersonate anyone because
     * the resulting prefix is random rather than another user's. The inverse —
     * letting the client send an ownerId — would be a real vulnerability, which
     * is why this reads req.user.id and never a body field.
     */
    const authorisation = buildUploadAuthorisation({
      kind,
      ownerId: anonymous === true ? null : req.user.id,
      sizeBytes,
    });

    // Logged without the URL. It is short-lived and scoped, but it is still a
    // credential, and logs are the wrong place for one.
    req.log.info('upload.authorised', {
      kind,
      anonymous: anonymous === true,
      sizeBytes,
      key: authorisation.key,
    });

    res.json({
      uploadUrl: authorisation.uploadUrl,
      requiredHeaders: authorisation.requiredHeaders,
      key: authorisation.key,
      expiresAt: authorisation.expiresAt,
      maxBytes: authorisation.maxBytes,
    });
  })
);

const confirmSchema = z.object({
  key: z.string().min(1).max(500),
  kind: z.enum(['ticket', 'feedback']).default('ticket'),
});

/**
 * POST /api/uploads/confirm
 *
 * Validates what the client actually uploaded, and deletes it if it lied.
 *
 * ## Why this endpoint has to exist
 *
 * Cloudinary made it unnecessary. It decoded every upload as a condition of
 * accepting it, so a reported public_id could be trusted to be an image of an
 * allowed format and size. R2 stores bytes. Without this step `storagePath` names
 * an object of unknown content — and the frontend hands that name straight to
 * POST /api/tickets.
 *
 * Two checks, in this order and for this reason: a HEAD first, so a 400 MB object
 * is rejected without downloading any of it, then a ranged GET of the first 32
 * bytes, because the magic bytes are all that is needed and fetching the rest
 * would reintroduce the bandwidth cost direct upload exists to avoid.
 *
 * A rejected object is deleted immediately rather than left for the orphan sweep:
 * it is known-bad now, and a weekly sweep would leave it readable for up to a week
 * by anyone holding the key.
 */
router.post(
  '/confirm',
  requireAuth,
  uploadLimiter,
  validateBody(confirmSchema),
  asyncHandler(async (req, res) => {
    if (!isR2Configured()) {
      throw new ApiError(503, 'Attachment uploads are temporarily unavailable.');
    }

    const { key, kind } = req.body;

    /*
     * Ownership before content.
     *
     * The client could confirm any key, including one belonging to another
     * student, and a successful confirm is what makes a key usable in a ticket
     * submission. This is the same guard the create endpoints apply — see
     * isClaimableUploadPath — applied at the earliest point it can be, so a
     * hostile key never reaches the network calls below.
     */
    if (!isClaimableUploadPath(key, { ownerId: req.user.id, kind })) {
      req.log.warn('upload.confirm_rejected', { key, reason: 'not_claimable' });
      throw new ApiError(400, 'That upload reference is not valid.');
    }

    const result = await confirmUpload(key);

    if (!result.ok) {
      const messages = {
        not_found: 'That upload could not be found. Please try again.',
        empty: 'That file appears to be empty.',
        too_large: `Attachments must be under ${Math.floor(MAX_FILE_BYTES / (1024 * 1024))}MB.`,
        not_an_image: 'That file is not a supported image.',
        invalid_key: 'That upload reference is not valid.',
        unreachable: 'Storage is temporarily unreachable. Please try again.',
      };

      // 503 for an outage, 400 for a bad file. The client retries one and not the
      // other, and conflating them makes a transient failure look permanent.
      throw new ApiError(
        result.reason === 'unreachable' ? 503 : 400,
        messages[result.reason] ?? 'That upload could not be accepted.'
      );
    }

    req.log.info('upload.confirmed', {
      key,
      mimeType: result.mimeType,
      sizeBytes: result.sizeBytes,
    });

    /*
     * The shape the frontend persists into ticket_attachments. `storagePath` keeps
     * its name because the column does, and because the key scheme is unchanged
     * from Cloudinary's — no column rewrite is part of this migration.
     */
    res.json({
      storagePath: key,
      mimeType: result.mimeType,
      sizeBytes: result.sizeBytes,
    });
  })
);

/* ------------------------------------------------------------------ */
/* Cloudinary — superseded, retained until cleanup                    */
/* ------------------------------------------------------------------ */

/**
 * POST /api/uploads/signature
 *
 * SUPERSEDED by POST /api/uploads/authorise.
 *
 * Retained deliberately rather than deleted. It has been answering 503 in
 * production since Cloudinary was introduced without credentials, which means the
 * Cloudinary account holds no objects and this endpoint has never successfully
 * issued a signature there. That 503 is the *recorded contract*
 * (artifacts/contract-*.json), so removing the endpoint later is a visible,
 * deliberate diff rather than an unexplained 404 for any client still calling it.
 *
 * Body: { kind?: 'ticket' | 'feedback', anonymous?: boolean }
 */
router.post(
  '/signature',
  requireAuth,
  uploadLimiter,
  asyncHandler(async (req, res) => {
    if (!isCloudinaryConfigured()) {
      // 503, not 500: this is a deployment configuration gap, not a bug,
      // and the distinction tells whoever is on call what to do about it.
      throw new ApiError(
        503,
        'Attachment uploads are temporarily unavailable. Please submit without an image.'
      );
    }

    const { kind = 'ticket', anonymous = false } = req.body ?? {};

    if (kind !== 'ticket' && kind !== 'feedback') {
      throw new ApiError(400, 'Unsupported upload kind.');
    }

    /**
     * `anonymous` is honoured but never trusted as an identity claim.
     *
     * It only decides whether the caller's id appears in the storage path.
     * A user asking for an anonymous path gets one — that is the whole
     * point, and it cannot be used to impersonate anyone, because the
     * resulting folder is random rather than another user's.
     *
     * The inverse would be a real vulnerability: letting the client send
     * an arbitrary ownerId would allow writing into someone else's folder.
     * Hence req.user.id, never a body field.
     */
    const signature = buildUploadSignature({
      kind,
      ownerId: anonymous === true ? null : req.user.id,
    });

    // Log without the signature itself. It is short-lived and scoped, but
    // it is still a credential, and logs are the wrong place for one.
    req.log.info('upload.signature_issued', {
      kind,
      anonymous: anonymous === true,
      folder: signature.folder,
    });

    res.json(signature);
  })
);

/**
 * DELETE /api/uploads/:publicId
 *
 * Cleanup for an image that was uploaded but never attached to anything —
 * the user picked a photo, the upload succeeded, then the ticket submission
 * failed or they removed the photo before submitting.
 *
 * ## Why this endpoint needs an ownership check
 *
 * Deletion requires the Cloudinary API secret, so it cannot happen in the
 * browser; it has to be proxied. But a naive proxy is a destructive IDOR:
 * any authenticated student could delete every image in the account by
 * enumerating public_ids. So the caller must prove the image is theirs.
 *
 * Three cases, in order of checking:
 *
 *   1. The path contains the caller's own user id (`.../u/<uid>/<file>`).
 *      Direct ownership — allow.
 *   2. The path is an anonymous upload (`.../anon/<random>/<file>`). There
 *      is no owner recorded anywhere, by design, so ownership cannot be
 *      proven. Knowledge of two unguessable UUIDs is treated as proof of
 *      possession — the same reasoning the Supabase policy used, and the
 *      only option that does not either break anonymous cleanup or record
 *      the association that anonymity exists to avoid.
 *   3. Anything else — refuse.
 *
 * ## Why an attached image cannot be deleted here
 *
 * Once a row in ticket_attachments references the image, deleting it would
 * leave a broken image on someone's ticket, and a student could use this to
 * strip evidence from a complaint after staff had seen it. Attached images
 * are removed only when the ticket itself is deleted. So this endpoint
 * refuses if the image is referenced, which also makes it safe to call
 * blindly from a failed-submission cleanup path.
 */
router.delete(
  '/:publicId(*)',
  requireAuth,
  uploadLimiter,
  asyncHandler(async (req, res) => {
    // `(*)` because a public_id contains slashes, which a normal route
    // parameter would not capture.
    const publicId = req.params.publicId;

    if (!publicId) {
      throw new ApiError(400, 'Invalid image reference.');
    }

    /*
     * The three cases described above, evaluated by the shared predicate rather
     * than re-implemented here.
     *
     * This endpoint used to carry its own copy of the rule: a traversal check, a
     * deployment-folder prefix test, `includes('/u/<id>/')` and a loose
     * `[0-9a-f-]{36}` segment match. That was correct but it was the only copy,
     * and the create endpoints — which need exactly the same rule and are the
     * ones the guard's own documentation warns about — had none. One definition
     * means the two cannot drift.
     *
     * The shared version is slightly stricter than the code it replaces: it
     * requires a direct child of the authorised folder and a real UUID shape for
     * the anonymous segment. No path buildUploadSignature can produce is
     * affected, because it only ever emits `<folder>/<sub>/<scope>/<uuid>`.
     */
    if (!isClaimableUploadPath(publicId, { ownerId: req.user.id })) {
      // 403 with no detail. Confirming "that image exists but isn't yours"
      // would turn this into an enumeration oracle.
      throw new ApiError(403, 'Not permitted.');
    }

    const ownsPath = publicId.includes(`/u/${req.user.id}/`);
    const isAnonPath = !ownsPath;

    // Refuse if the image is attached to a ticket (see above).
    const attached = await prisma.ticketAttachment.findFirst({
      where: { storagePath: publicId },
      select: { id: true },
    });

    if (attached) {
      throw new ApiError(409, 'This image is attached to a ticket and cannot be removed here.');
    }

    /*
     * Deleted from whichever provider is configured.
     *
     * R2 first, because it is the current write path and therefore where a
     * just-uploaded, not-yet-attached object lives. Cloudinary is only reached on
     * a deployment that somehow has Cloudinary configured and R2 not — a
     * combination that does not exist in production and is kept purely so this
     * endpoint does not become a no-op on an older environment.
     *
     * The key schemes are identical, so no branching on the path is needed: the
     * same string is a valid key in both.
     */
    const deleted = isR2Configured()
      ? await deleteObject(publicId)
      : await deleteImage(publicId);

    req.log.info('upload.deleted', {
      publicId,
      deleted,
      provider: isR2Configured() ? 'r2' : 'cloudinary',
      anonymous: isAnonPath && !ownsPath,
    });

    // 200 even when the provider reported a failure. The caller is a best-effort
    // cleanup path that cannot act on the difference, and the orphan is logged
    // above for a later sweep.
    res.json({ deleted });
  })
);

export default router;
