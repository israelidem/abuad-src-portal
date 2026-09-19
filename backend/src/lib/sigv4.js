/**
 * AWS Signature Version 4 — presigned URL generation.
 *
 * WHY THIS EXISTS RATHER THAN @aws-sdk/*
 * ------------------------------------------------------------
 * R2 speaks the S3 API, so presigning is SigV4. The obvious move is
 * `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`, and it was rejected
 * for three specific reasons rather than a preference for hand-rolling:
 *
 *   1. Bundle size, and it is not theoretical. Phase 10 moves this code into a
 *      Cloudflare Worker, where the script limit is 3 MB gzipped on the free
 *      plan and 10 MB on paid. The AWS SDK v3 client plus presigner is a large
 *      dependency graph in a bundle that must also carry Prisma. This file is
 *      ~120 lines and adds nothing.
 *
 *   2. It ports to Workers unchanged in shape. Every primitive used here —
 *      HMAC-SHA256 and SHA-256 — exists in both Node's `crypto` and the Web
 *      Crypto API. Swapping the two `hmac`/`sha256` helpers is the entire port.
 *      The SDK would need its Node HTTP handler replaced.
 *
 *   3. Consistency with the code it replaces. `cloudinaryService.js:84` already
 *      hand-rolls Cloudinary's SHA-1 signature rather than pulling the
 *      Cloudinary SDK, and documents why. Two signing schemes, one style.
 *
 * WHY PRESIGNED URLS AT ALL
 * ------------------------------------------------------------
 * So the bytes never traverse the API. `cloudinaryService.js:4-24` records the
 * measured reasoning: proxying 5 MB bodies on a 512 MB single instance is ~100 MB
 * of heap at 20 concurrent uploads, holds a connection for the duration of a
 * mobile upstream transfer, and doubles bandwidth. A Worker has its own version
 * of the same problem — a 128 MB memory limit and a request duration budget.
 *
 * WHAT IS DELIBERATELY NOT IMPLEMENTED
 * ------------------------------------------------------------
 * Only query-string presigning (`X-Amz-*` in the URL) for single requests.
 * No Authorization-header signing, no chunked upload, no multipart. Attachments
 * are capped at 5 MB, which is one PUT; multipart begins at 5 MB parts and would
 * be unused code carrying its own signing rules.
 *
 * Pure and dependency-free apart from node:crypto, and exported piecewise so the
 * canonical request and the signing key can be tested against AWS's published
 * vectors rather than against this implementation's own output.
 */

import crypto from 'node:crypto';

const ALGORITHM = 'AWS4-HMAC-SHA256';

/** Hex SHA-256. */
export const sha256Hex = (value) =>
  crypto.createHash('sha256').update(value, 'utf8').digest('hex');

/** HMAC-SHA256 returning a Buffer, so keys can be chained. */
const hmac = (key, value) => crypto.createHmac('sha256', key).update(value, 'utf8').digest();

/**
 * RFC 3986 percent-encoding, which is stricter than encodeURIComponent.
 *
 * `encodeURIComponent` leaves `!'()*` unescaped. SigV4 requires them escaped,
 * and a single unescaped `(` in an object key produces a signature that does not
 * match — a failure that surfaces as an opaque 403 from R2 with no indication of
 * which character was wrong.
 */
export const uriEncode = (value, { encodeSlash = true } = {}) => {
  const encoded = encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return encodeSlash ? encoded : encoded.replace(/%2F/g, '/');
};

/**
 * `20260905T171500Z` and `20260905`.
 *
 * SigV4 wants both forms of the same instant, and they must agree — deriving the
 * date from the timestamp rather than calling the clock twice removes the
 * midnight race where the two disagree by a day and every signature that second
 * is rejected.
 */
export const amzDate = (date = new Date()) => {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
};

/**
 * The canonical request.
 *
 * Exported because it is where SigV4 implementations go wrong, and the failure
 * mode is an unhelpful 403. Testing it directly against AWS's documented example
 * is the difference between verifying the algorithm and verifying that this file
 * agrees with itself.
 *
 * Query parameters are sorted by key, then by value, and both sides are
 * percent-encoded. Header names are lower-cased, values trimmed, and the list
 * sorted — the signed-headers list must be in the same order.
 */
export const canonicalRequest = ({ method, path, query, headers, payloadHash }) => {
  const canonicalUri = uriEncode(path, { encodeSlash: false });

  const canonicalQuery = Object.entries(query)
    .map(([k, v]) => [uriEncode(k), uriEncode(String(v))])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

  const normalised = Object.entries(headers)
    .map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, ' ')])
    .sort((a, b) => (a[0] < b[0] ? -1 : 1));

  const canonicalHeaders = normalised.map(([k, v]) => `${k}:${v}\n`).join('');
  const signedHeaders = normalised.map(([k]) => k).join(';');

  return {
    canonical: [
      method,
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n'),
    signedHeaders,
  };
};

/**
 * The scoped signing key: date, then region, then service, then 'aws4_request'.
 *
 * Chained rather than concatenated. Each HMAC's output is the next one's key,
 * which is what makes the final key usable only for that day, region and
 * service — the property that limits the damage from a leaked signature to a
 * single day of a single service.
 */
export const signingKey = ({ secretAccessKey, dateStamp, region, service }) =>
  hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, dateStamp), region), service), 'aws4_request');

/**
 * Builds a presigned URL.
 *
 * @param method            'PUT' | 'GET' | 'DELETE' | 'HEAD'
 * @param host              e.g. `<account>.r2.cloudflarestorage.com`
 * @param path              `/<bucket>/<key>`, unencoded
 * @param accessKeyId       R2 access key id
 * @param secretAccessKey   R2 secret
 * @param region            'auto' for R2
 * @param service           's3'
 * @param expiresIn         seconds, 1..604800
 * @param signedQuery       extra query parameters to sign (e.g. response headers)
 * @param signedHeaders     extra headers to sign. The client MUST send each one
 *                          with exactly the signed value or R2 rejects the
 *                          request — which is how `content-length` becomes a
 *                          binding upload size limit rather than a suggestion.
 *                          Use sparingly: a browser cannot control every header,
 *                          and signing one it will not send makes the URL
 *                          unusable.
 * @param now               injectable clock, for deterministic tests
 *
 * `X-Amz-Content-Sha256` is `UNSIGNED-PAYLOAD`: a presigned PUT is issued before
 * the bytes exist, so their hash cannot be known. This is why the content check
 * has to happen server-side after the upload rather than being enforced by the
 * signature — see the confirm step in r2Service.js.
 */
export const presign = ({
  method,
  host,
  path,
  accessKeyId,
  secretAccessKey,
  region = 'auto',
  service = 's3',
  expiresIn = 600,
  signedQuery = {},
  signedHeaders: extraHeaders = {},
  now = new Date(),
}) => {
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('presign requires accessKeyId and secretAccessKey');
  }
  if (!Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 604800) {
    // 7 days is the S3 maximum for a presigned URL. Rejecting rather than
    // clamping, because a caller asking for a month wants something this cannot
    // give and should be told, not quietly given ten minutes.
    throw new Error(`expiresIn must be an integer between 1 and 604800 (got ${expiresIn})`);
  }

  const { amzDate: timestamp, dateStamp } = amzDate(now);
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;

  // Host is always signed; anything else is opt-in per call.
  const headers = { host, ...extraHeaders };

  /*
   * The signed-headers list is computed BEFORE the query is assembled, because
   * X-Amz-SignedHeaders is itself a signed query parameter. Putting a
   * placeholder in the canonical request and overwriting it in the final URL
   * would produce a signature over a different string than the one the URL
   * declares — which was correct only while `host` was the sole signed header,
   * and became silently wrong the moment content-length was added.
   */
  const signedHeaderList = Object.keys(headers)
    .map((k) => k.toLowerCase())
    .sort()
    .join(';');

  const query = {
    ...signedQuery,
    'X-Amz-Algorithm': ALGORITHM,
    'X-Amz-Credential': `${accessKeyId}/${credentialScope}`,
    'X-Amz-Date': timestamp,
    'X-Amz-Expires': String(expiresIn),
    'X-Amz-SignedHeaders': signedHeaderList,
  };

  const { canonical } = canonicalRequest({
    method,
    path,
    query,
    headers,
    payloadHash: 'UNSIGNED-PAYLOAD',
  });

  const stringToSign = [ALGORITHM, timestamp, credentialScope, sha256Hex(canonical)].join('\n');

  const signature = crypto
    .createHmac('sha256', signingKey({ secretAccessKey, dateStamp, region, service }))
    .update(stringToSign, 'utf8')
    .digest('hex');

  const finalQuery = Object.entries(query)
    .map(([k, v]) => `${uriEncode(k)}=${uriEncode(String(v))}`)
    .sort()
    .join('&');

  return {
    url: `https://${host}${uriEncode(path, { encodeSlash: false })}?${finalQuery}&X-Amz-Signature=${signature}`,
    expiresAt: new Date(now.getTime() + expiresIn * 1000).toISOString(),
    signedHeaders: signedHeaderList,
    /** Exposed so a test can assert the algorithm, not just the output. */
    _canonical: canonical,
    _stringToSign: stringToSign,
    signature,
  };
};
