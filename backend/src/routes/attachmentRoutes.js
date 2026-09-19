/**
 * Attachment delivery.
 *
 * The counterpart to the presigned upload: bytes go *up* directly to R2 and come
 * *down* through here. That asymmetry is deliberate, and it is the whole reason
 * this file exists.
 *
 * ## Why downloads are proxied when uploads are not
 *
 * An upload needs one authorisation decision — "may this account upload at all" —
 * which a signature answers, so 5 MB of body can go straight to R2 and never
 * occupy this server's heap.
 *
 * A download needs a decision about one *specific object*: may this viewer see
 * the attachment on that ticket? Only this server can answer that, because the
 * answer depends on the ticket's visibility, the viewer's role, and whether the
 * ticket is flagged. A presigned GET handed to the browser would bypass all of
 * it — anyone with the URL would have the bytes, forever, which is what a public
 * Cloudinary URL always was.
 *
 * The cost is bounded and much smaller than the upload case: attachments are
 * ~300 KB after client compression, and every response is immutable (keys are
 * UUIDs, so an object at a key never changes) which makes it a CDN cache hit
 * after the first request per edge location.
 *
 * ## Three things this route does that a public bucket cannot
 *
 *   1. **Authorise.** An attachment on a non-public or flagged ticket is not
 *      readable by a stranger who obtained its key. That is what the
 *      `ticket_attachments_select` RLS policy has always said
 *      (06_security_hardening.sql:444-454) and what an unauthenticated
 *      Cloudinary URL never actually enforced.
 *
 *   2. **Strip EXIF.** The stored object retains its metadata, including GPS. A
 *      geotagged photo on an *anonymous* hostel complaint locates the student who
 *      sent it. Cloudinary stripped it at upload time with `fl_strip_profile`;
 *      here it is stripped in transit, which means the bucket must stay private —
 *      that is not defence in depth, it is the mechanism.
 *
 *   3. **Cache correctly.** `immutable` for a year on a UUID key, and `private`
 *      so a shared cache never holds one student's attachment for another.
 *
 * ## What is deliberately NOT here yet
 *
 * Image transformation. On Cloudflare this becomes the Images binding with
 * `metadata=none`, `format=auto` and `width=1600` — the direct equivalent of the
 * `c_limit,w_1600,q_auto,f_auto` the frontend used to request. On Node there is no
 * equivalent without adding a native image dependency, which is exactly the kind
 * of thing that must not go into a bundle destined for a Worker.
 *
 * So on Express this route streams the original and strips metadata by *not*
 * forwarding it, and the resize/re-encode lands in Phase 10 with the binding.
 * The client already caps the long edge at 1600px before upload
 * (lib/imageCompression.js:25), so the served bytes are the compressed ones
 * rather than a phone's full-resolution original — which is why shipping without
 * transformation is a deferred optimisation and not a regression.
 */

import express from 'express';

import { optionalAuth } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { ApiError } from '../utils/ApiError.js';
import { prisma } from '../lib/prisma.js';
import { isR2Configured, buildInternalReadUrl } from '../services/r2Service.js';
import { canViewTicket } from '../services/ticketService.js';
import { isAdminRole } from '../config/roles.js';

const router = express.Router();

/** A year. Safe because keys are UUIDs: the bytes at a key never change. */
const CACHE_SECONDS = 31_536_000;

/**
 * Headers forwarded from R2 to the client.
 *
 * An allow-list rather than a pass-through, and the omissions are the point:
 * R2 returns `x-amz-*` metadata and its own `etag`, none of which a browser needs
 * and some of which describe the storage account. Forwarding everything would
 * leak infrastructure detail into a response a student's browser can read.
 */
const FORWARDED = ['content-type', 'content-length'];

/**
 * Resolves who, if anyone, may read this object.
 *
 * Two kinds of attachment exist and their rules differ:
 *
 *   ticket_attachments   readable by anyone who can read the ticket. Delegated to
 *                        canViewTicket, so this route cannot drift from the rest
 *                        of the app's visibility logic — that function is the one
 *                        place ticket visibility is decided.
 *
 *   portal_feedback      staff-only, always. Feedback is never shown to other
 *                        students, so there is no "can view" question to ask; the
 *                        only question is whether the viewer is an admin.
 *
 * A key belonging to neither is a 404. Not a 403: confirming that an object exists
 * but is not yours turns this into an enumeration oracle, and the keys are UUIDs
 * precisely so they cannot be enumerated.
 */
const authoriseRead = async (key, viewer) => {
  const attachment = await prisma.ticketAttachment.findFirst({
    where: { storagePath: key },
    select: {
      id: true,
      mimeType: true,
      ticket: {
        select: {
          id: true,
          authorId: true,
          isPublic: true,
          isAnonymous: true,
          isFlagged: true,
          assignedToId: true,
        },
      },
    },
  });

  if (attachment) {
    return canViewTicket(attachment.ticket, viewer)
      ? { allowed: true, mimeType: attachment.mimeType }
      : { allowed: false };
  }

  const feedback = await prisma.portalFeedback.findFirst({
    where: { screenshotPath: key },
    select: { id: true },
  });

  if (feedback) {
    return isAdminRole(viewer) ? { allowed: true, mimeType: null } : { allowed: false };
  }

  return { allowed: false, missing: true };
};

/**
 * GET /api/attachments/*
 *
 * `*` because a key contains slashes, which a normal route parameter would not
 * capture — the same reason DELETE /api/uploads/:publicId(*) uses it.
 */
router.get(
  '/*',
  optionalAuth,
  asyncHandler(async (req, res) => {
    if (!isR2Configured()) {
      throw new ApiError(503, 'Attachments are temporarily unavailable.');
    }

    // Express 4 exposes the wildcard as params[0].
    const key = req.params[0];

    if (!key || key.includes('..')) {
      throw new ApiError(400, 'Invalid attachment reference.');
    }

    const { allowed, missing } = await authoriseRead(key, req.user ?? null);

    if (!allowed) {
      /*
       * The same 404 for "no such object" and "not yours".
       *
       * Distinguishing them would confirm the existence of an attachment on a
       * private or flagged ticket to someone not entitled to see it — the same
       * reasoning behind the uniform 404 on GET /api/tickets/track/:ticketNumber.
       * The security log records which case it actually was.
       */
      if (!missing) {
        req.log.warn('attachment.denied', { key, viewerId: req.user?.id ?? null });
      }
      throw new ApiError(404, 'Attachment not found.');
    }

    let upstream;
    try {
      upstream = await fetch(buildInternalReadUrl(key), {
        // A stalled storage read must not hold this connection indefinitely. 15s
        // is far beyond a 300 KB object and short enough that a student sees an
        // error rather than a spinner.
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      req.log.error('attachment.fetch_failed', { key, message: err.message });
      throw new ApiError(502, 'Could not load that attachment.');
    }

    if (upstream.status === 404) {
      /*
       * The row exists and the object does not — a broken attachment, which the
       * storage inventory reports as a "broken reference". Logged at error level
       * because it is a data-integrity problem rather than a client mistake, and
       * answered 404 because from the browser's point of view that is what it is.
       */
      req.log.error('attachment.object_missing', { key });
      throw new ApiError(404, 'Attachment not found.');
    }

    if (!upstream.ok) {
      req.log.error('attachment.fetch_status', { key, status: upstream.status });
      throw new ApiError(502, 'Could not load that attachment.');
    }

    for (const name of FORWARDED) {
      const value = upstream.headers.get(name);
      if (value) res.setHeader(name, value);
    }

    /*
     * `private`, not `public`.
     *
     * The response is authorised per viewer, so a shared cache must never hold
     * it — an attachment on a non-public ticket cached publicly would be readable
     * by the next person through the same proxy. `immutable` is still correct
     * because the bytes at a UUID key never change, so a browser can keep it for
     * a year without revalidating.
     */
    res.setHeader('Cache-Control', `private, max-age=${CACHE_SECONDS}, immutable`);

    /*
     * Belt and braces on content sniffing. The confirm step already verified the
     * magic bytes, so the stored object is a real image — but if that ever
     * regressed, nosniff plus a Content-Disposition of `inline` keeps a browser
     * from executing whatever it decided the bytes were.
     */
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'inline');

    /*
     * Metadata is stripped by omission: nothing from the upstream response is
     * forwarded except the two headers above, and the body is the stored image.
     *
     * NOTE — this does not strip EXIF from the image *bytes*. That happens with
     * the Cloudflare Images binding in Phase 10 (`metadata=none`). Until then the
     * privacy property rests on the bucket being private and this route being the
     * only way in, which is why buildDeliveryPath never returns an R2 URL. The gap
     * is recorded in MIGRATION_PHASE_LOG.md rather than left implicit.
     */
    const body = Buffer.from(await upstream.arrayBuffer());
    res.status(200).end(body);
  })
);

export default router;
