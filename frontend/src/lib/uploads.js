/**
 * Attachment uploads — Cloudinary.
 *
 * ## History
 *
 * The original app read images with FileReader and posted them as base64
 * in the request body: ~33% larger than the file, held in memory, stored
 * in the database row. That was replaced by direct-to-Supabase-Storage
 * uploads, sending only the path to the API. This module keeps that shape
 * and swaps the destination to Cloudinary.
 *
 * ## Why the interface is unchanged
 *
 * `uploadAttachment`, `getAttachmentUrl`, `removeAttachment`,
 * `validateFile`, `MAX_FILE_BYTES`, `MAX_FILES`, `ACCEPTED_TYPES` and
 * `formatBytes` all keep their previous signatures, and `uploadAttachment`
 * still resolves to `{ storagePath, mimeType, sizeBytes }`.
 *
 * That is deliberate. AttachmentPicker, NewTicket and TicketDetail consume
 * these, the backend's ticketSchemas validator expects `storagePath`, and
 * the `ticket_attachments.storage_path` column already holds Supabase
 * paths for existing rows. Renaming the field would mean a schema change,
 * a validator change, a data migration and edits to three components — for
 * no behavioural gain. `storagePath` now holds a Cloudinary public_id
 * instead of a bucket path; it is still "the identifier for the stored
 * object", which is all the callers ever treated it as.
 *
 * ## Credentials
 *
 * No Cloudinary key or secret appears in this file or anywhere in the
 * bundle. The browser asks the API for a signature, and the API signs with
 * a server-only secret. The signature covers folder, allowed formats and
 * max size, so the validation below is a courtesy to the user — Cloudinary
 * enforces the same limits and rejects anything that disagrees.
 */

import { api } from './api.js';

export const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB

/**
 * Fallback attachment count, used only until the portal settings load.
 *
 * The real limit is `maxAttachmentsPerTicket` in app_settings, which the API
 * enforces and the report form now reads through `usePortalSettings`. This
 * constant exists so `AttachmentPicker` has a sane default when rendered without
 * one, and it matches the registry's own default — but it is not the authority,
 * and treating it as one is what made the setting appear to do nothing.
 */
export const MAX_FILES = 5;
export const ACCEPTED_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic'];

export const formatBytes = (bytes) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

/** Returns an error message, or null when the file is acceptable. */
export const validateFile = (file) => {
  if (!ACCEPTED_TYPES.includes(file.type)) {
    return `${file.name} isn\u2019t a supported image (JPEG, PNG, WebP or HEIC).`;
  }
  if (file.size > MAX_FILE_BYTES) {
    return `${file.name} is ${formatBytes(file.size)} — the limit is ${formatBytes(MAX_FILE_BYTES)}.`;
  }
  return null;
};

/**
 * Uploads one file and returns the attachment payload for the API.
 *
 * Two steps: ask our API to authorise the upload, then send the bytes
 * straight to Cloudinary. The file never passes through our server — see
 * cloudinaryService.js for why that matters under load.
 *
 * The anonymity property from the Supabase implementation is preserved.
 * Delivery URLs are public, so a path containing the uploader's id would
 * deanonymise the author of an anonymous ticket to anyone who can see the
 * image. `anonymous: true` makes the server issue a signature for a random
 * folder with no user id in it.
 */
export const uploadAttachment = async (file, userId, { anonymous = false, kind = 'ticket' } = {}) => {
  const error = validateFile(file);
  if (error) throw new Error(error);

  /*
   * Step 1: authorisation. Fails closed — no authorisation, no upload.
   *
   * `sizeBytes` is sent and is binding: the server signs it into the presigned
   * PUT, so R2 refuses a body of any other length. That is what replaces
   * Cloudinary's server-enforced `max_bytes`, and it is why the size has to be
   * declared up front rather than discovered afterwards.
   */
  let auth;
  try {
    auth = await api.post('/api/uploads/authorise', {
      kind,
      anonymous,
      sizeBytes: file.size,
    });
  } catch (err) {
    /*
     * The user-facing message replaces the status code, and `cause` keeps the
     * original error attached.
     *
     * Without it the API error — including its `requestId` — was discarded, so
     * "Could not start upload" was untraceable: the request that actually failed
     * could not be found in the logs or in the developer console's trace search.
     * Re-throwing with a cause preserves that chain while still showing the user
     * something they can act on.
     */
    if (err?.status === 503) {
      throw new Error(
        'Image uploads are temporarily unavailable. You can submit without a photo.',
        { cause: err }
      );
    }
    if (err?.status === 429) {
      throw new Error('Too many uploads just now. Please wait a moment and try again.', {
        cause: err,
      });
    }
    throw new Error(`Could not start upload for ${file.name}. Please try again.`, { cause: err });
  }

  /*
   * Step 2: the bytes, straight to R2.
   *
   * A plain PUT rather than a FormData POST, because that is what a presigned S3
   * URL expects: the body IS the object. Every constraint lives in the signature
   * rather than in the request, so there are no fields to echo back and no way to
   * alter what was authorised.
   *
   * `requiredHeaders` carries the signed Content-Length. The browser sets that
   * header itself from the body and will not let script override it, so sending it
   * is belt and braces — but the signature covers it either way, which means a
   * body of a different length is rejected by R2 rather than by us.
   */
  let response;
  try {
    response = await fetch(auth.uploadUrl, {
      method: 'PUT',
      body: file,
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
    });
  } catch {
    // Network-level failure: offline, DNS, connection dropped mid-transfer.
    // Nothing was stored, so there is nothing to clean up.
    throw new Error(`Could not upload ${file.name}. Check your connection and try again.`);
  }

  if (!response.ok) {
    /*
     * R2 answers with an XML error body aimed at S3 clients, which is no use to a
     * student. The status is more informative than the text:
     *
     *   403  the signature did not match — almost always a size that differs from
     *        the one authorised, which is the limit doing its job
     *   413  the object exceeded a bucket-level cap
     */
    if (response.status === 403) {
      throw new Error(
        `${file.name} could not be uploaded — it may have changed size. Please try again.`
      );
    }
    if (response.status === 413) {
      throw new Error(`${file.name} is too large — the limit is ${formatBytes(MAX_FILE_BYTES)}.`);
    }
    throw new Error(`Could not upload ${file.name}. Please try again.`);
  }

  /*
   * Step 3: confirmation, and this step is not optional.
   *
   * Cloudinary decoded every upload as a condition of accepting it, so the id it
   * returned could be trusted to name an image of an allowed format and size. R2
   * stored whatever was sent. The server now reads the object's first bytes and
   * checks the magic number, deleting it if it is not a real image — so what comes
   * back here is a key that has been verified rather than merely claimed.
   *
   * The size and MIME type in the response are the server's, read from the stored
   * object, not `file.size` and `file.type` from the browser. Recording the claimed
   * values would make the database describe something other than what exists.
   */
  try {
    const confirmed = await api.post('/api/uploads/confirm', { key: auth.key, kind });

    return {
      storagePath: confirmed.storagePath,
      mimeType: confirmed.mimeType,
      sizeBytes: confirmed.sizeBytes,
    };
  } catch (err) {
    /*
     * A rejected confirmation means the object has already been deleted server
     * side, so there is nothing to clean up here — and the message is the server's
     * because it knows *why* (not an image, too large, empty), which is more useful
     * than anything this function could infer.
     */
    throw new Error(err?.displayMessage ?? `${file.name} could not be accepted.`, { cause: err });
  }
};

/**
 * Delivery URL for a stored attachment.
 *
 * Three cases, in the order they are checked:
 *
 *   1. A pre-migration Supabase Storage path. Served from Supabase's public
 *      bucket, unchanged. These are ALL of the attachments that currently exist —
 *      Cloudinary was never configured, so nothing was ever stored there.
 *
 *   2. An R2 key. Served through the API at /api/attachments/<key>, never from a
 *      bucket URL. The bucket is private, and delivery has to be authorised
 *      against the owning ticket: an attachment on a non-public or flagged ticket
 *      must not be readable by a stranger holding the key. See
 *      backend/src/routes/attachmentRoutes.js.
 *
 *   3. Neither, or no API URL configured — null rather than a broken URL, so a
 *      caller renders nothing instead of a broken image icon.
 *
 * `thumb` is accepted and currently ignored. Thumbnails were implemented in the
 * Cloudinary delivery builder and never had a caller — `thumb_path` is written
 * nowhere in the codebase — so honouring it would mean requesting a variant that
 * does not exist. It stays in the signature because callers pass it and because
 * the Cloudflare Images binding will make it real in Phase 10.
 */
export const getAttachmentUrl = (storagePath, { thumb = false } = {}) => {
  if (!storagePath) return null;

  /*
   * `thumb` is accepted and not honoured, and that is said out loud rather than
   * silently ignored.
   *
   * A thumbnail variant was implemented in the Cloudinary delivery builder and
   * never had a caller — `thumb_path` is written nowhere in the codebase — so
   * requesting one would ask for a variant that does not exist. The parameter
   * stays in the signature because callers pass it and because the Cloudflare
   * Images binding makes it real in Phase 10.
   *
   * Warned in development only: a production console warning per rendered image
   * would be noise, and the audience for this is whoever adds the caller.
   */
  if (thumb && import.meta.env.DEV) {
    console.warn(
      'getAttachmentUrl: thumbnails are not generated yet — serving the full image. ' +
        'See Phase 10 (Cloudflare Images binding).'
    );
  }

  if (isLegacySupabasePath(storagePath)) {
    return legacySupabaseUrl(storagePath);
  }

  const base = import.meta.env.VITE_API_URL;
  if (!base) return null;

  /*
   * The key is encoded segment by segment rather than with a single
   * encodeURIComponent. The path separators must survive — the key is
   * `folder/sub/scope/uuid` and encoding the slashes would produce a URL that does
   * not match the route.
   */
  const encoded = storagePath.split('/').map(encodeURIComponent).join('/');
  return `${base.replace(/\/$/, '')}/api/attachments/${encoded}`;
};

/**
 * Distinguishes a pre-migration Supabase path from an R2 key.
 *
 * Supabase paths always end in a file extension (`<uuid>/<uuid>.jpg`), because the
 * extension was part of the object name. Keys issued by the current uploader are
 * bare UUIDs under a folder prefix, with the format recorded as a column — so a
 * trailing image extension is a reliable marker of the old scheme.
 *
 * This is the same discrimination backend/scripts/storage-inventory.mjs uses to
 * classify a stored path, and the two must agree: if one calls a path legacy and
 * the other does not, an attachment is served from the wrong place.
 */
const isLegacySupabasePath = (path) => /\.(jpe?g|png|webp|heic|heif)$/i.test(path);

/** Public URL for an attachment still stored in Supabase Storage. */
const legacySupabaseUrl = (path) => {
  const base = import.meta.env.VITE_SUPABASE_URL;
  if (!base) return null;
  return `${base}/storage/v1/object/public/ticket-attachments/${path}`;
};

/**
 * Best-effort cleanup when a submission fails after uploading.
 *
 * Deletion goes through our API, never directly to storage: it needs a credential,
 * and shipping one to the browser would let anyone delete any object in the bucket.
 *
 * Swallows failures by design. This runs when the user's submission has
 * already failed, and a second error message about storage would be noise.
 * An orphaned image costs a few kilobytes and the weekly sweep finds it.
 */
export const removeAttachment = async (storagePath) => {
  if (!storagePath) return;
  try {
    await api.delete(`/api/uploads/${encodeURIComponent(storagePath)}`);
  } catch {
    // Orphan left behind; harmless, and sweepable later.
  }
};
