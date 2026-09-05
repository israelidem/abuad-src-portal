/**
 * SigV4 presigning, checked against AWS's own published vectors.
 *
 * This file signs the R2 upload authorisations that replace Cloudinary's signed
 * uploads. A wrong signature fails as an opaque 403 from R2 with no indication of
 * which byte was wrong, so the algorithm is verified against the worked examples
 * in AWS's Signature Version 4 documentation rather than against this
 * implementation's own output. If the implementation drifts, these fail instead
 * of agreeing with the new behaviour — the same standard tests/cloudinary.test.mjs
 * holds its SHA-1 signing to.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  presign,
  canonicalRequest,
  signingKey,
  sha256Hex,
  uriEncode,
  amzDate,
} from '../src/lib/sigv4.js';

/* AWS documented example credentials. Not real, and published by AWS. */
const AWS_EXAMPLE = {
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
};

describe('uriEncode', () => {
  /**
   * The characters encodeURIComponent leaves alone and SigV4 requires escaped.
   * One unescaped `(` in an object key is a 403 with no diagnostic.
   */
  it("escapes the characters encodeURIComponent does not", () => {
    assert.equal(uriEncode("!'()*"), '%21%27%28%29%2A');
  });

  it('escapes a slash by default and preserves it for paths', () => {
    assert.equal(uriEncode('a/b'), 'a%2Fb');
    assert.equal(uriEncode('a/b', { encodeSlash: false }), 'a/b');
  });

  it('escapes spaces as %20, never as +', () => {
    // `+` is form encoding. SigV4 rejects it.
    assert.equal(uriEncode('a b'), 'a%20b');
  });

  it('leaves the unreserved set untouched', () => {
    assert.equal(uriEncode("abcXYZ019-_.~"), 'abcXYZ019-_.~');
  });
});

describe('amzDate', () => {
  it('produces both required forms of one instant', () => {
    const { amzDate: ts, dateStamp } = amzDate(new Date('2013-05-24T00:00:00.000Z'));
    assert.equal(ts, '20130524T000000Z');
    assert.equal(dateStamp, '20130524');
  });

  /**
   * The date is derived from the timestamp rather than read from the clock a
   * second time. Otherwise a call spanning midnight produces a date and a
   * timestamp that disagree by a day, and every signature in that instant is
   * rejected.
   */
  it('derives the date from the timestamp, so the two cannot disagree', () => {
    const { amzDate: ts, dateStamp } = amzDate(new Date('2013-05-24T23:59:59.999Z'));
    assert.equal(dateStamp, ts.slice(0, 8));
  });
});

describe('signingKey', () => {
  /**
   * AWS "Task 3: Calculate the signature" worked example.
   * https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html
   */
  it('matches the AWS worked example for iam/us-east-1', () => {
    const key = signingKey({
      secretAccessKey: AWS_EXAMPLE.secretAccessKey,
      dateStamp: '20120215',
      region: 'us-east-1',
      service: 'iam',
    });

    assert.equal(
      key.toString('hex'),
      'f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d'
    );
  });

  it('is scoped: changing any component changes the key', () => {
    const base = {
      secretAccessKey: AWS_EXAMPLE.secretAccessKey,
      dateStamp: '20120215',
      region: 'us-east-1',
      service: 'iam',
    };
    const hex = (o) => signingKey(o).toString('hex');
    const original = hex(base);

    assert.notEqual(hex({ ...base, dateStamp: '20120216' }), original);
    assert.notEqual(hex({ ...base, region: 'auto' }), original);
    assert.notEqual(hex({ ...base, service: 's3' }), original);
    assert.notEqual(hex({ ...base, secretAccessKey: 'other' }), original);
  });
});

describe('canonicalRequest', () => {
  /**
   * AWS "Authenticating Requests: Using Query Parameters" worked example — a
   * presigned GET of s3://examplebucket/test.txt.
   */
  it('matches the AWS presigned-GET example byte for byte', () => {
    const { canonical, signedHeaders } = canonicalRequest({
      method: 'GET',
      path: '/test.txt',
      query: {
        'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
        'X-Amz-Credential': `${AWS_EXAMPLE.accessKeyId}/20130524/us-east-1/s3/aws4_request`,
        'X-Amz-Date': '20130524T000000Z',
        'X-Amz-Expires': '86400',
        'X-Amz-SignedHeaders': 'host',
      },
      headers: { host: 'examplebucket.s3.amazonaws.com' },
      payloadHash: 'UNSIGNED-PAYLOAD',
    });

    const expected = [
      'GET',
      '/test.txt',
      'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host',
      'host:examplebucket.s3.amazonaws.com',
      '',
      'host',
      'UNSIGNED-PAYLOAD',
    ].join('\n');

    assert.equal(canonical, expected);
    assert.equal(signedHeaders, 'host');

    // AWS publishes the hash of that canonical request. Asserting it catches a
    // difference this file's own string comparison could still miss, such as a
    // trailing newline.
    assert.equal(
      sha256Hex(canonical),
      '3bfa292879f6447bbcda7001decf97f4a54dc650c8942174ae0a9121cf58ad04'
    );
  });

  it('sorts query parameters by key, so insertion order cannot change the signature', () => {
    const a = canonicalRequest({
      method: 'PUT',
      path: '/k',
      query: { b: '2', a: '1', c: '3' },
      headers: { host: 'h' },
      payloadHash: 'UNSIGNED-PAYLOAD',
    });
    const b = canonicalRequest({
      method: 'PUT',
      path: '/k',
      query: { c: '3', a: '1', b: '2' },
      headers: { host: 'h' },
      payloadHash: 'UNSIGNED-PAYLOAD',
    });

    assert.equal(a.canonical, b.canonical);
    assert.match(a.canonical, /a=1&b=2&c=3/);
  });

  it('lower-cases and sorts header names, and collapses whitespace in values', () => {
    const { canonical, signedHeaders } = canonicalRequest({
      method: 'PUT',
      path: '/k',
      query: {},
      headers: { 'X-Zed': '  a   b  ', Host: 'h' },
      payloadHash: 'UNSIGNED-PAYLOAD',
    });

    assert.equal(signedHeaders, 'host;x-zed');
    assert.match(canonical, /host:h\nx-zed:a b\n/);
  });

  it('percent-encodes the path but not its separators', () => {
    const { canonical } = canonicalRequest({
      method: 'PUT',
      path: '/bucket/tickets/u/user 1/a(b).jpg',
      query: {},
      headers: { host: 'h' },
      payloadHash: 'UNSIGNED-PAYLOAD',
    });

    assert.match(canonical, /^PUT\n\/bucket\/tickets\/u\/user%201\/a%28b%29\.jpg\n/);
  });
});

describe('presign', () => {
  const FIXED = new Date('2026-09-05T12:00:00.000Z');

  const base = {
    method: 'PUT',
    host: 'accountid.r2.cloudflarestorage.com',
    path: '/attachments/tickets/u/user-1/0f8fad5b-d9cb-469f-a165-70867728950e',
    accessKeyId: 'r2accesskey',
    secretAccessKey: 'r2secret',
    region: 'auto',
    service: 's3',
    expiresIn: 600,
    now: FIXED,
  };

  it('produces a URL carrying every required X-Amz parameter', () => {
    const { url } = presign(base);
    const parsed = new URL(url);

    assert.equal(parsed.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
    assert.equal(
      parsed.searchParams.get('X-Amz-Credential'),
      'r2accesskey/20260905/auto/s3/aws4_request'
    );
    assert.equal(parsed.searchParams.get('X-Amz-Date'), '20260905T120000Z');
    assert.equal(parsed.searchParams.get('X-Amz-Expires'), '600');
    assert.equal(parsed.searchParams.get('X-Amz-SignedHeaders'), 'host');
    assert.match(parsed.searchParams.get('X-Amz-Signature'), /^[0-9a-f]{64}$/);
  });

  it('is deterministic for a fixed clock', () => {
    assert.equal(presign(base).url, presign(base).url);
  });

  /** Every input must affect the signature, or something is not being signed. */
  it('changes the signature when any signed input changes', () => {
    const original = presign(base).signature;

    assert.notEqual(presign({ ...base, method: 'GET' }).signature, original);
    assert.notEqual(presign({ ...base, path: `${base.path}x` }).signature, original);
    assert.notEqual(presign({ ...base, host: 'other.host' }).signature, original);
    assert.notEqual(presign({ ...base, expiresIn: 601 }).signature, original);
    assert.notEqual(presign({ ...base, region: 'us-east-1' }).signature, original);
    assert.notEqual(presign({ ...base, secretAccessKey: 'other' }).signature, original);
    assert.notEqual(
      presign({ ...base, now: new Date('2026-09-05T12:00:01.000Z') }).signature,
      original
    );
  });

  it('signs extra query parameters, so they cannot be tampered with', () => {
    const withQuery = presign({
      ...base,
      signedQuery: { 'response-content-disposition': 'attachment' },
    });

    assert.notEqual(withQuery.signature, presign(base).signature);
    assert.match(withQuery._canonical, /response-content-disposition=attachment/);
  });

  it('declares UNSIGNED-PAYLOAD, because a presigned PUT predates its bytes', () => {
    // This is why content validation has to happen server-side after the upload
    // rather than being enforced by the signature. See r2Service.confirmUpload.
    assert.match(presign(base)._canonical, /\nUNSIGNED-PAYLOAD$/);
  });

  it('reports an accurate expiry', () => {
    const { expiresAt } = presign({ ...base, expiresIn: 600 });
    assert.equal(expiresAt, new Date(FIXED.getTime() + 600_000).toISOString());
  });

  it('refuses an expiry outside the S3 range rather than clamping it', () => {
    // A caller asking for a month wants something this cannot give and should be
    // told, not quietly handed ten minutes.
    assert.throws(() => presign({ ...base, expiresIn: 0 }), /between 1 and 604800/);
    assert.throws(() => presign({ ...base, expiresIn: 604801 }), /between 1 and 604800/);
    assert.throws(() => presign({ ...base, expiresIn: 1.5 }), /between 1 and 604800/);
  });

  it('refuses to sign without credentials', () => {
    assert.throws(() => presign({ ...base, accessKeyId: '' }), /accessKeyId/);
    assert.throws(() => presign({ ...base, secretAccessKey: '' }), /accessKeyId/);
  });

  it('never puts the secret in the URL', () => {
    const { url } = presign(base);
    assert.ok(!url.includes(base.secretAccessKey), 'secret leaked into the presigned URL');
    // The access key id is expected — it is half of X-Amz-Credential by design.
    assert.ok(url.includes(base.accessKeyId));
  });

  it('encodes a key containing characters SigV4 treats specially', () => {
    const { url } = presign({ ...base, path: '/attachments/tickets/anon/a b(c)/x.jpg' });
    assert.ok(url.includes('/attachments/tickets/anon/a%20b%28c%29/x.jpg'));
  });
});
