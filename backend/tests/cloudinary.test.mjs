/**
 * Cloudinary storage tests.
 *
 * The signature and the folder guard are the two things that actually
 * enforce security here, so they are tested against known values rather
 * than against themselves. `signParams` is checked with a fixed secret and
 * an independently computed SHA-1 — if the implementation drifts, the test
 * fails instead of agreeing with the new behaviour.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.CLOUDINARY_CLOUD_NAME ??= 'test-cloud';
process.env.CLOUDINARY_API_KEY ??= '123456789';
process.env.CLOUDINARY_API_SECRET ??= 'test-secret';

const {
  signParams,
  buildUploadSignature,
  isPublicIdWithinFolder,
  isClaimableUploadPath,
  buildDeliveryUrl,
  ALLOWED_FORMATS,
  MAX_FILE_BYTES,
} = await import('../src/services/cloudinaryService.js');

describe('signParams', () => {
  it('matches an independently computed Cloudinary signature', () => {
    // Computed here by hand, not by calling the implementation: sorted
    // key=value pairs joined with &, secret appended, SHA-1.
    const expected = crypto
      .createHash('sha1')
      .update('folder=x/y&public_id=abc&timestamp=1700000000' + 'test-secret')
      .digest('hex');

    const actual = signParams(
      { timestamp: 1700000000, folder: 'x/y', public_id: 'abc' },
      'test-secret'
    );

    assert.equal(actual, expected);
  });

  it('sorts keys, so parameter order cannot change the signature', () => {
    const a = signParams({ a: 1, b: 2, c: 3 }, 's');
    const b = signParams({ c: 3, a: 1, b: 2 }, 's');
    assert.equal(a, b);
  });

  it('omits empty values, matching how Cloudinary recomputes the signature', () => {
    // If empties were included, uploads would fail with an opaque 401.
    const withEmpty = signParams({ a: 1, b: '', c: null, d: undefined }, 's');
    const without = signParams({ a: 1 }, 's');
    assert.equal(withEmpty, without);
  });

  it('changes when any signed parameter changes', () => {
    const base = signParams({ folder: 'a', timestamp: 1 }, 's');
    assert.notEqual(base, signParams({ folder: 'b', timestamp: 1 }, 's'));
    assert.notEqual(base, signParams({ folder: 'a', timestamp: 2 }, 's'));
  });
});

describe('buildUploadSignature', () => {
  it('scopes identified uploads to the owner folder', () => {
    const sig = buildUploadSignature({ kind: 'ticket', ownerId: 'user-42' });
    assert.ok(sig.folder.includes('u/user-42'), sig.folder);
    assert.ok(sig.folder.startsWith('abuad-src-portal/tickets/'), sig.folder);
  });

  it('never puts the user id in an anonymous upload path', () => {
    // This is the anonymity guarantee: a public-read URL containing the
    // author's id would deanonymise an anonymous ticket.
    const sig = buildUploadSignature({ kind: 'ticket', ownerId: null });
    assert.ok(!sig.folder.includes('u/'), sig.folder);
    assert.ok(sig.folder.includes('/anon/'), sig.folder);
  });

  it('gives every anonymous upload a distinct folder', () => {
    // Shared folders would let attachments of different anonymous tickets
    // be correlated with each other.
    const a = buildUploadSignature({ ownerId: null }).folder;
    const b = buildUploadSignature({ ownerId: null }).folder;
    assert.notEqual(a, b);
  });

  it('constrains format and size in the signed parameters', () => {
    const sig = buildUploadSignature({ ownerId: 'u1' });
    assert.deepEqual(sig.allowedFormats, ALLOWED_FORMATS);
    assert.equal(sig.maxBytes, MAX_FILE_BYTES);
  });

  it('strips image metadata, so GPS data cannot leak', () => {
    const sig = buildUploadSignature({ ownerId: 'u1' });
    assert.match(sig.transformation, /fl_strip_profile/);
  });

  it('never returns the API secret', () => {
    const sig = buildUploadSignature({ ownerId: 'u1' });
    const serialised = JSON.stringify(sig);
    assert.ok(!serialised.includes('test-secret'), 'API secret leaked to client payload');
  });

  it('rejects an unknown upload kind', () => {
    assert.throws(() => buildUploadSignature({ kind: 'evil', ownerId: 'u1' }));
  });
});

describe('isPublicIdWithinFolder', () => {
  const folder = 'abuad-src-portal/tickets/u/user-1';

  it('accepts a direct child of the authorised folder', () => {
    assert.equal(isPublicIdWithinFolder(`${folder}/abc-123`, folder), true);
  });

  it("rejects another user's folder", () => {
    // The IDOR case: claiming a public_id belonging to someone else would
    // attach their image to this user's ticket.
    const other = 'abuad-src-portal/tickets/u/user-2/abc';
    assert.equal(isPublicIdWithinFolder(other, folder), false);
  });

  it('rejects path traversal', () => {
    assert.equal(isPublicIdWithinFolder(`${folder}/../../secret`, folder), false);
  });

  it('rejects a nested path', () => {
    assert.equal(isPublicIdWithinFolder(`${folder}/a/b`, folder), false);
  });

  it('rejects a prefix collision', () => {
    // 'u/user-11' starts with 'u/user-1' as a string but is a different
    // user — the reason the check requires a trailing separator.
    const sibling = 'abuad-src-portal/tickets/u/user-11/abc';
    assert.equal(isPublicIdWithinFolder(sibling, folder), false);
  });

  it('rejects empty and non-string input', () => {
    assert.equal(isPublicIdWithinFolder('', folder), false);
    assert.equal(isPublicIdWithinFolder(null, folder), false);
    assert.equal(isPublicIdWithinFolder(undefined, undefined), false);
    assert.equal(isPublicIdWithinFolder(123, folder), false);
  });
});

/**
 * The gap `isClaimableUploadPath` closes.
 *
 * `isPublicIdWithinFolder` above was tested and correct but had zero call
 * sites, so `storagePath` arriving on POST /api/tickets and `screenshotPath` on
 * POST /api/feedback were validated for shape only. These assertions are about
 * the rule that is now actually enforced on those endpoints.
 *
 * The environment sets CLOUDINARY_CLOUD_NAME above; the folder root comes from
 * config/env.js, so the literal below must match its default.
 */
describe('isClaimableUploadPath', () => {
  const ROOT = 'abuad-src-portal';
  const OWNER = 'user-1';
  const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e';

  it('accepts the caller’s own ticket upload', () => {
    const path = `${ROOT}/tickets/u/${OWNER}/${uuid}`;
    assert.equal(isClaimableUploadPath(path, { ownerId: OWNER, kind: 'ticket' }), true);
  });

  it('accepts the caller’s own feedback screenshot', () => {
    const path = `${ROOT}/feedback/u/${OWNER}/${uuid}`;
    assert.equal(isClaimableUploadPath(path, { ownerId: OWNER, kind: 'feedback' }), true);
  });

  it('accepts an anonymous upload, whose owner is unknowable by design', () => {
    const path = `${ROOT}/tickets/anon/${uuid}/${uuid}`;
    assert.equal(isClaimableUploadPath(path, { ownerId: OWNER, kind: 'ticket' }), true);
  });

  /** The IDOR case the whole function exists for. */
  it("rejects another user's path", () => {
    const path = `${ROOT}/tickets/u/user-2/${uuid}`;
    assert.equal(isClaimableUploadPath(path, { ownerId: OWNER, kind: 'ticket' }), false);
  });

  it('rejects a prefix collision on the user id', () => {
    // 'user-11' starts with 'user-1' as a string but is a different account.
    const path = `${ROOT}/tickets/u/user-11/${uuid}`;
    assert.equal(isClaimableUploadPath(path, { ownerId: OWNER, kind: 'ticket' }), false);
  });

  /**
   * A ticket signature must not be redeemable as a feedback screenshot. The two
   * have different audiences: a ticket image can be visible to other students,
   * a feedback screenshot is only ever read by staff.
   */
  it('rejects a path from the wrong subfolder when a kind is given', () => {
    const ticketPath = `${ROOT}/tickets/u/${OWNER}/${uuid}`;
    assert.equal(isClaimableUploadPath(ticketPath, { ownerId: OWNER, kind: 'feedback' }), false);

    const feedbackPath = `${ROOT}/feedback/u/${OWNER}/${uuid}`;
    assert.equal(isClaimableUploadPath(feedbackPath, { ownerId: OWNER, kind: 'ticket' }), false);
  });

  /** The delete endpoint is handed a path without a purpose, so it omits kind. */
  it('accepts either subfolder when no kind is given', () => {
    assert.equal(
      isClaimableUploadPath(`${ROOT}/tickets/u/${OWNER}/${uuid}`, { ownerId: OWNER }),
      true
    );
    assert.equal(
      isClaimableUploadPath(`${ROOT}/feedback/u/${OWNER}/${uuid}`, { ownerId: OWNER }),
      true
    );
  });

  it('rejects a path outside this deployment’s folder', () => {
    const path = `some-other-app/tickets/u/${OWNER}/${uuid}`;
    assert.equal(isClaimableUploadPath(path, { ownerId: OWNER, kind: 'ticket' }), false);
  });

  it('rejects path traversal', () => {
    assert.equal(
      isClaimableUploadPath(`${ROOT}/tickets/u/${OWNER}/../../../secret`, {
        ownerId: OWNER,
        kind: 'ticket',
      }),
      false
    );
  });

  it('rejects a nested path under an authorised folder', () => {
    assert.equal(
      isClaimableUploadPath(`${ROOT}/tickets/u/${OWNER}/a/b`, { ownerId: OWNER, kind: 'ticket' }),
      false
    );
    assert.equal(
      isClaimableUploadPath(`${ROOT}/tickets/anon/${uuid}/a/b`, {
        ownerId: OWNER,
        kind: 'ticket',
      }),
      false
    );
  });

  /**
   * The anonymous segment is matched by shape because the real value is
   * recorded nowhere. A loose match would let any folder name pass as
   * anonymous, which would re-open the whole hole.
   */
  it('rejects an anonymous segment that is not a UUID', () => {
    for (const segment of ['anyone', '../../etc', '0f8fad5b', `${uuid}x`]) {
      assert.equal(
        isClaimableUploadPath(`${ROOT}/tickets/anon/${segment}/${uuid}`, {
          ownerId: OWNER,
          kind: 'ticket',
        }),
        false,
        `should reject anon segment: ${segment}`
      );
    }
  });

  it('rejects the authorised folder itself, with no object under it', () => {
    assert.equal(
      isClaimableUploadPath(`${ROOT}/tickets/u/${OWNER}`, { ownerId: OWNER, kind: 'ticket' }),
      false
    );
  });

  it('rejects an unknown kind rather than falling through to allow', () => {
    const path = `${ROOT}/tickets/u/${OWNER}/${uuid}`;
    assert.equal(isClaimableUploadPath(path, { ownerId: OWNER, kind: 'avatar' }), false);
  });

  it('rejects empty, missing and non-string input', () => {
    assert.equal(isClaimableUploadPath('', { ownerId: OWNER }), false);
    assert.equal(isClaimableUploadPath(null, { ownerId: OWNER }), false);
    assert.equal(isClaimableUploadPath(undefined, { ownerId: OWNER }), false);
    assert.equal(isClaimableUploadPath(123, { ownerId: OWNER }), false);
    assert.equal(isClaimableUploadPath(`${ROOT}/tickets/u/${OWNER}/${uuid}`), false);
  });

  /**
   * A missing owner must not make the owned branch pass. `u/undefined/...` is a
   * path an attacker can write literally.
   */
  it('does not accept an owned path when no ownerId is supplied', () => {
    assert.equal(
      isClaimableUploadPath(`${ROOT}/tickets/u/undefined/${uuid}`, { kind: 'ticket' }),
      false
    );
  });
});

describe('buildDeliveryUrl', () => {
  it('builds a delivery URL with automatic format and a width cap', () => {
    const url = buildDeliveryUrl('folder/abc');
    assert.match(url, /^https:\/\/res\.cloudinary\.com\/test-cloud\/image\/upload\//);
    assert.match(url, /f_auto/);
    assert.match(url, /w_1600/);
    assert.ok(url.endsWith('/folder/abc'));
  });

  it('builds a square crop for thumbnails', () => {
    const url = buildDeliveryUrl('folder/abc', { thumb: true });
    assert.match(url, /c_fill,w_320,h_320/);
  });

  it('returns null rather than a broken URL when there is no id', () => {
    assert.equal(buildDeliveryUrl(null), null);
    assert.equal(buildDeliveryUrl(''), null);
  });
});
