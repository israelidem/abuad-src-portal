/**
 * Local Supabase token verification.
 *
 * This file replaces a ~200 ms HTTPS round trip to Supabase's Auth server on every
 * authenticated request. That makes it the highest-leverage code in the migration
 * and also the most dangerous: a verifier that accepts a token it should not is a
 * complete authentication bypass, and the failure is silent — every request looks
 * fine, because every request succeeds.
 *
 * So the assertions here are weighted toward rejection. Real keys are generated
 * with Web Crypto and real tokens signed, so the accept path is exercised
 * end-to-end rather than mocked; and each classic JWT attack has its own test.
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  decodeJwt,
  verifySupabaseToken,
  jwtVerifierState,
  _resetJwksCache,
} from '../src/lib/supabaseJwt.js';

const ISSUER = 'https://example.supabase.co/auth/v1';
const JWKS_URL = 'https://example.supabase.co/auth/v1/.well-known/jwks.json';

const b64u = (input) =>
  Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const nowSeconds = () => Math.floor(Date.now() / 1000);

const basePayload = (overrides = {}) => ({
  sub: '0f8fad5b-d9cb-469f-a165-70867728950e',
  iss: ISSUER,
  aud: 'authenticated',
  role: 'authenticated',
  iat: nowSeconds() - 10,
  exp: nowSeconds() + 3600,
  ...overrides,
});

/* ---------------- key generation ---------------- */

const generateEs256 = async (kid = 'key-es-1') => {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { pair, jwk: { ...jwk, kid, alg: 'ES256', use: 'sig' } };
};

const generateRs256 = async (kid = 'key-rs-1') => {
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify']
  );
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { pair, jwk: { ...jwk, kid, alg: 'RS256', use: 'sig' } };
};

const sign = async (payload, { pair, kid, alg }) => {
  const header = b64u(JSON.stringify({ alg, typ: 'JWT', kid }));
  const body = b64u(JSON.stringify(payload));
  const input = new TextEncoder().encode(`${header}.${body}`);

  const signature = await crypto.subtle.sign(
    alg === 'ES256' ? { name: 'ECDSA', hash: 'SHA-256' } : 'RSASSA-PKCS1-v1_5',
    pair.privateKey,
    input
  );

  return `${header}.${body}.${b64u(Buffer.from(signature))}`;
};

const signHs256 = async (payload, secret) => {
  const header = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64u(JSON.stringify(payload));
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${header}.${body}`)
  );
  return `${header}.${body}.${b64u(Buffer.from(signature))}`;
};

/** A fetch double serving a JWKS, counting calls. */
const jwksServer = (keys) => {
  let calls = 0;
  const impl = async () => {
    calls += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({ keys }),
    };
  };
  return { impl, get calls() { return calls; } };
};

beforeEach(() => _resetJwksCache());

/* ---------------- decodeJwt ---------------- */

describe('decodeJwt', () => {
  it('rejects anything that is not three segments', () => {
    for (const bad of ['', 'a', 'a.b', 'a.b.c.d', null, undefined, 42]) {
      assert.throws(() => decodeJwt(bad), /missing token|malformed token/);
    }
  });

  /** Four segments is JWE. This cannot verify it and must not treat it as unsigned. */
  it('rejects an encrypted token rather than mis-parsing it', () => {
    assert.throws(() => decodeJwt('a.b.c.d.e'), /malformed token/);
  });

  it('rejects an empty segment', () => {
    assert.throws(() => decodeJwt('a..c'), /malformed token/);
  });

  it('rejects non-JSON segments', () => {
    assert.throws(() => decodeJwt(`${b64u('not json')}.${b64u('{}')}.sig`), /malformed token/);
  });
});

/* ---------------- the accept path ---------------- */

describe('verifySupabaseToken — accepts a genuine token', () => {
  it('verifies ES256 against the published JWKS', async () => {
    const { pair, jwk } = await generateEs256();
    const token = await sign(basePayload(), { pair, kid: jwk.kid, alg: 'ES256' });
    const server = jwksServer([jwk]);

    const result = await verifySupabaseToken(token, {
      jwksUrl: JWKS_URL,
      issuer: ISSUER,
      fetchImpl: server.impl,
    });

    assert.equal(result.ok, true, result.reason);
    assert.equal(result.claims.sub, '0f8fad5b-d9cb-469f-a165-70867728950e');
  });

  it('verifies RS256 as well', async () => {
    const { pair, jwk } = await generateRs256();
    const token = await sign(basePayload(), { pair, kid: jwk.kid, alg: 'RS256' });
    const server = jwksServer([jwk]);

    const result = await verifySupabaseToken(token, {
      jwksUrl: JWKS_URL,
      issuer: ISSUER,
      fetchImpl: server.impl,
    });

    assert.equal(result.ok, true, result.reason);
  });

  it('verifies HS256 when a symmetric secret is configured', async () => {
    const secret = 'a-legacy-project-jwt-secret-long-enough';
    const token = await signHs256(basePayload(), secret);

    const result = await verifySupabaseToken(token, {
      issuer: ISSUER,
      hmacSecret: secret,
    });

    assert.equal(result.ok, true, result.reason);
  });

  it('fetches the JWKS once for many tokens', async () => {
    const { pair, jwk } = await generateEs256();
    const server = jwksServer([jwk]);

    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const token = await sign(basePayload({ sub: `user-${i}` }), {
        pair,
        kid: jwk.kid,
        alg: 'ES256',
      });
      // eslint-disable-next-line no-await-in-loop
      const result = await verifySupabaseToken(token, {
        jwksUrl: JWKS_URL,
        issuer: ISSUER,
        fetchImpl: server.impl,
      });
      assert.equal(result.ok, true, result.reason);
    }

    assert.equal(server.calls, 1, 'the JWKS must be cached, not refetched per request');
  });

  it('collapses concurrent cold-start verifications onto one JWKS fetch', async () => {
    // A deploy produces exactly this: a burst of requests on a cold process.
    const { pair, jwk } = await generateEs256();
    const server = jwksServer([jwk]);
    const token = await sign(basePayload(), { pair, kid: jwk.kid, alg: 'ES256' });

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        verifySupabaseToken(token, {
          jwksUrl: JWKS_URL,
          issuer: ISSUER,
          fetchImpl: server.impl,
        })
      )
    );

    assert.ok(results.every((r) => r.ok), 'all concurrent verifications should succeed');
    assert.equal(server.calls, 1, 'concurrent callers must share one fetch');
  });
});

/* ---------------- the classic attacks ---------------- */

describe('verifySupabaseToken — refuses the classic JWT attacks', () => {
  /**
   * The original JWT vulnerability: a verifier that reads `alg` from the token and
   * honours `"alg":"none"`, accepting an unsigned token.
   */
  it('refuses alg: none', async () => {
    const header = b64u(JSON.stringify({ alg: 'none', typ: 'JWT' }));
    const body = b64u(JSON.stringify(basePayload()));
    const result = await verifySupabaseToken(`${header}.${body}.`, {
      jwksUrl: JWKS_URL,
      issuer: ISSUER,
    });

    assert.equal(result.ok, false);
    assert.match(result.reason, /malformed token|unsupported alg/);
  });

  /**
   * The algorithm-confusion downgrade: re-sign a token as HS256 using the
   * *public* key as the HMAC secret. A verifier that dispatches on the token's
   * `alg` accepts it, because the public key is not secret.
   */
  it('refuses an HS256 downgrade on an asymmetric project', async () => {
    const { jwk } = await generateEs256();
    const publicKeyAsSecret = JSON.stringify(jwk);
    const forged = await signHs256(basePayload(), publicKeyAsSecret);

    const result = await verifySupabaseToken(forged, {
      jwksUrl: JWKS_URL,
      issuer: ISSUER,
      // No hmacSecret: the project verifies with a public key.
    });

    assert.equal(result.ok, false);
    assert.match(result.reason, /no symmetric secret/);
  });

  it('refuses a token signed by a different key', async () => {
    const legitimate = await generateEs256('key-es-1');
    const attacker = await generateEs256('key-es-1'); // same kid, different key
    const forged = await sign(basePayload(), {
      pair: attacker.pair,
      kid: 'key-es-1',
      alg: 'ES256',
    });

    const result = await verifySupabaseToken(forged, {
      jwksUrl: JWKS_URL,
      issuer: ISSUER,
      fetchImpl: jwksServer([legitimate.jwk]).impl,
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'bad signature');
  });

  it('refuses a tampered payload', async () => {
    const { pair, jwk } = await generateEs256();
    const token = await sign(basePayload({ role: 'authenticated' }), {
      pair,
      kid: jwk.kid,
      alg: 'ES256',
    });

    // Swap the claims for an escalated set, keeping the original signature.
    const [header, , signature] = token.split('.');
    const escalated = b64u(JSON.stringify(basePayload({ role: 'service_role' })));

    const result = await verifySupabaseToken(`${header}.${escalated}.${signature}`, {
      jwksUrl: JWKS_URL,
      issuer: ISSUER,
      fetchImpl: jwksServer([jwk]).impl,
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'bad signature');
  });

  it('refuses a token whose alg does not match the key it names', async () => {
    const { pair, jwk } = await generateEs256();
    const token = await sign(basePayload(), { pair, kid: jwk.kid, alg: 'ES256' });

    // The published key claims RS256 while the token says ES256.
    const result = await verifySupabaseToken(token, {
      jwksUrl: JWKS_URL,
      issuer: ISSUER,
      fetchImpl: jwksServer([{ ...jwk, alg: 'RS256' }]).impl,
    });

    assert.equal(result.ok, false);
    // Either the import fails (RSA import of an EC key) or the alg check catches
    // it. Both are refusals; what matters is that it is not accepted.
    assert.match(result.reason, /unknown kid|alg does not match/);
  });

  it('refuses an unknown kid', async () => {
    const { pair } = await generateEs256();
    const other = await generateEs256('some-other-kid');
    const token = await sign(basePayload(), { pair, kid: 'not-published', alg: 'ES256' });

    const result = await verifySupabaseToken(token, {
      jwksUrl: JWKS_URL,
      issuer: ISSUER,
      fetchImpl: jwksServer([other.jwk]).impl,
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'unknown kid');
  });

  it('refuses an asymmetric token with no kid at all', async () => {
    const { pair } = await generateEs256();
    const token = await sign(basePayload(), { pair, kid: undefined, alg: 'ES256' });

    const result = await verifySupabaseToken(token, { jwksUrl: JWKS_URL, issuer: ISSUER });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'asymmetric token with no kid');
  });
});

/* ---------------- claims ---------------- */

describe('verifySupabaseToken — claim validation', () => {
  const withEs256 = async (payload) => {
    const { pair, jwk } = await generateEs256();
    const token = await sign(payload, { pair, kid: jwk.kid, alg: 'ES256' });
    return verifySupabaseToken(token, {
      jwksUrl: JWKS_URL,
      issuer: ISSUER,
      fetchImpl: jwksServer([jwk]).impl,
    });
  };

  it('refuses an expired token', async () => {
    const result = await withEs256(basePayload({ exp: nowSeconds() - 120 }));
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'expired');
  });

  it('allows a small amount of clock skew', async () => {
    // A student's device and the server disagreeing by a few seconds must not
    // read as an expired session.
    const result = await withEs256(basePayload({ exp: nowSeconds() - 5 }));
    assert.equal(result.ok, true, result.reason);
  });

  it('refuses a token with no exp', async () => {
    const payload = basePayload();
    delete payload.exp;
    const result = await withEs256(payload);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no exp claim');
  });

  it('refuses a token that is not yet valid', async () => {
    const result = await withEs256(basePayload({ nbf: nowSeconds() + 600 }));
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'not yet valid');
  });

  it('refuses a token issued in the future', async () => {
    const result = await withEs256(basePayload({ iat: nowSeconds() + 600 }));
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'issued in the future');
  });

  /**
   * Without an issuer check, a token from any other Supabase project signed by a
   * key this server happens to trust would be accepted.
   */
  it('refuses a token from a different project', async () => {
    const result = await withEs256(
      basePayload({ iss: 'https://someone-else.supabase.co/auth/v1' })
    );
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'wrong issuer');
  });

  it('refuses the wrong audience', async () => {
    const result = await withEs256(basePayload({ aud: 'anon' }));
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'wrong audience');
  });

  it('accepts an audience array containing the expected value', async () => {
    const result = await withEs256(basePayload({ aud: ['authenticated', 'other'] }));
    assert.equal(result.ok, true, result.reason);
  });

  it('refuses a token with no sub', async () => {
    const payload = basePayload();
    delete payload.sub;
    const result = await withEs256(payload);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no sub claim');
  });
});

/* ---------------- failure handling ---------------- */

describe('verifySupabaseToken — operational failure modes', () => {
  /**
   * A JWKS outage must be distinguishable from a forged token, because the caller
   * does different things: fall back to the Auth server, or reject. Conflating
   * them would sign every student out during a Supabase incident.
   */
  it('marks a JWKS outage as transient rather than as a bad token', async () => {
    const { pair, jwk } = await generateEs256();
    const token = await sign(basePayload(), { pair, kid: jwk.kid, alg: 'ES256' });

    const result = await verifySupabaseToken(token, {
      jwksUrl: JWKS_URL,
      issuer: ISSUER,
      fetchImpl: async () => {
        throw new Error('ECONNRESET');
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.transient, true);
    assert.match(result.reason, /jwks unavailable/);
  });

  it('treats a non-200 JWKS response as transient too', async () => {
    const { pair, jwk } = await generateEs256();
    const token = await sign(basePayload(), { pair, kid: jwk.kid, alg: 'ES256' });

    const result = await verifySupabaseToken(token, {
      jwksUrl: JWKS_URL,
      issuer: ISSUER,
      fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    });

    assert.equal(result.transient, true);
  });

  /**
   * A stream of forged `kid`s must not become an outbound request amplifier
   * against Supabase.
   */
  it('does not refetch the JWKS for every unknown kid', async () => {
    const { pair, jwk } = await generateEs256();
    const server = jwksServer([jwk]);

    for (let i = 0; i < 10; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const token = await sign(basePayload(), { pair, kid: `forged-${i}`, alg: 'ES256' });
      // eslint-disable-next-line no-await-in-loop
      await verifySupabaseToken(token, {
        jwksUrl: JWKS_URL,
        issuer: ISSUER,
        fetchImpl: server.impl,
      });
    }

    assert.ok(server.calls <= 2, `expected at most 2 fetches, got ${server.calls}`);
  });

  it('refuses to verify an asymmetric token with no JWKS url configured', async () => {
    const { pair, jwk } = await generateEs256();
    const token = await sign(basePayload(), { pair, kid: jwk.kid, alg: 'ES256' });

    const result = await verifySupabaseToken(token, { issuer: ISSUER });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no jwks url configured');
  });

  it('never throws, whatever it is given', async () => {
    for (const bad of ['', 'garbage', 'a.b.c', null, undefined, 'x'.repeat(5000)]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await verifySupabaseToken(bad, { jwksUrl: JWKS_URL, issuer: ISSUER });
      assert.equal(result.ok, false);
      assert.ok(typeof result.reason === 'string');
    }
  });
});

describe('jwtVerifierState', () => {
  it('reports cache state without exposing key material', async () => {
    const { pair, jwk } = await generateEs256();
    const token = await sign(basePayload(), { pair, kid: jwk.kid, alg: 'ES256' });
    await verifySupabaseToken(token, {
      jwksUrl: JWKS_URL,
      issuer: ISSUER,
      fetchImpl: jwksServer([jwk]).impl,
    });

    const state = jwtVerifierState();
    assert.equal(state.cachedKeys, 1);
    assert.deepEqual(state.keyIds, [jwk.kid]);
    assert.deepEqual(state.algorithms, ['ES256']);
    assert.ok(state.jwksAgeMs !== null);

    // Nothing in the diagnostic payload may be key material.
    const serialised = JSON.stringify(state);
    assert.ok(!serialised.includes(jwk.x), 'exposed an EC coordinate');
    assert.ok(!serialised.includes('"d"'), 'exposed a private component');
  });
});
