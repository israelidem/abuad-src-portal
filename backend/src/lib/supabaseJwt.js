/**
 * Supabase access-token verification, performed locally.
 *
 * Phase 5 of the Cloudflare migration, and the single largest latency win in it.
 *
 * ## What this replaces
 *
 * `middleware/auth.js` resolves a session by calling
 * `supabaseAdmin.auth.getUser(token)` — an HTTPS round trip to Supabase's Auth
 * server on every cache miss, measured at **~200 ms from Lagos**
 * (services/authCache.js:8). That call is the entire reason `authCache.js` exists:
 * a 5,000-entry in-process Map with a 30 s TTL, whose only job is to avoid paying
 * 200 ms again.
 *
 * A JWT is self-describing. If the signature can be verified locally, the round
 * trip is unnecessary — and so is the cache that was built to hide it. Supabase's
 * own documentation says as much for asymmetric keys: *"JWT validation is fast and
 * does not involve the Auth server"*.
 *
 * Removing that cache matters beyond latency. It is in-process state, which is the
 * largest single obstacle to running this API on Workers, where there is no
 * process to hold it.
 *
 * ## Two signing schemes, and why both are supported
 *
 * Supabase projects sign access tokens one of two ways:
 *
 *   ES256 / RS256   asymmetric. The public key is published at
 *                   `<project>/auth/v1/.well-known/jwks.json`, so verification
 *                   needs no secret at all. This is the recommended
 *                   configuration and the one that makes local verification
 *                   genuinely free.
 *
 *   HS256           symmetric, the legacy default. The signing key IS the
 *                   verification key, so local verification requires holding the
 *                   project's JWT secret — a credential of the same weight as the
 *                   service-role key.
 *
 * Both are implemented because a project that has not yet rotated to asymmetric
 * keys should not be excluded from the improvement. But the asymmetric path is
 * strictly better and the HS256 path is documented as an interim: with HS256 this
 * server must hold a secret that can *mint* tokens, not merely check them.
 *
 * ## What this does NOT do
 *
 * It does not decide whether the account may act. `is_active` and `role` live in
 * `profiles`, not in the token, so the profile read in `resolveSession` stays
 * mandatory. A JWT says nothing about a student who was deactivated thirty
 * seconds ago, and treating a valid signature as authorisation would be a
 * regression dressed as an optimisation.
 *
 * ## Web Crypto, not `jsonwebtoken`
 *
 * `crypto.subtle` is available in Node 18+ and in Workers, so the same code runs
 * in both. A Node-only JWT library would have to be replaced during the Workers
 * port, and the replacement would be this file.
 */

const encoder = new TextEncoder();

/** Base64url decode to bytes. */
const b64uToBytes = (value) => {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const withPad = padded + '='.repeat((4 - (padded.length % 4)) % 4);
  return Uint8Array.from(Buffer.from(withPad, 'base64'));
};

/** Base64url decode to a parsed JSON object. */
const b64uToJson = (value) => JSON.parse(Buffer.from(b64uToBytes(value)).toString('utf8'));

/**
 * Splits and structurally validates a compact JWS.
 *
 * Deliberately strict about the three-segment shape before touching crypto: a
 * token with four segments is JWE (encrypted), which this cannot verify and must
 * not silently treat as unsigned.
 */
export const decodeJwt = (token) => {
  if (typeof token !== 'string' || !token) throw new Error('missing token');

  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('malformed token');

  const [headerB64, payloadB64, signatureB64] = parts;
  if (!headerB64 || !payloadB64 || !signatureB64) throw new Error('malformed token');

  let header;
  let payload;
  try {
    header = b64uToJson(headerB64);
    payload = b64uToJson(payloadB64);
  } catch {
    throw new Error('malformed token');
  }

  return {
    header,
    payload,
    signature: b64uToBytes(signatureB64),
    signingInput: `${headerB64}.${payloadB64}`,
  };
};

/**
 * The algorithms accepted, and the ones deliberately refused.
 *
 * `none` is refused explicitly rather than by omission. The classic JWT
 * vulnerability is a verifier that reads `alg` from the token and honours
 * `"alg":"none"`, accepting an unsigned token as valid. Listing the permitted
 * algorithms and rejecting everything else — rather than dispatching on whatever
 * the token claims — is what closes that.
 *
 * HS256 is also refused when the caller did not supply a symmetric secret, so a
 * token claiming HS256 cannot downgrade a project that verifies with a public
 * key. That is the second classic attack: an attacker re-signs a token with the
 * *public* key as an HMAC secret, and a verifier that trusts `alg` accepts it.
 */
const ALGORITHMS = {
  ES256: { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' },
  RS256: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
  HS256: { name: 'HMAC', hash: 'SHA-256' },
};

/* ------------------------------------------------------------------ */
/* JWKS                                                               */
/* ------------------------------------------------------------------ */

/**
 * Imported public keys, by `kid`.
 *
 * Module-level and unbounded in principle, bounded in practice: a Supabase
 * project has a small number of signing keys, and a rotation adds one. Unlike the
 * session cache this replaces, nothing user-specific is held here — it is public
 * key material, so its lifetime is not a security question.
 */
const keyCache = new Map();

let jwksFetchedAt = 0;
let jwksInFlight = null;

/**
 * How long a fetched JWKS is reused.
 *
 * Ten minutes, matching the cache Supabase itself applies at the edge. Longer
 * would delay a key rotation taking effect; shorter would add requests for a
 * document that changes a few times a year.
 *
 * The consequence to be aware of: revoking a compromised key is not instant. A
 * token signed by the old key stays verifiable until this expires. Supabase's own
 * documentation calls this out, and the mitigation is the same either way —
 * revocation is a two-step operation, not a single dashboard click.
 */
const JWKS_TTL_MS = 10 * 60 * 1000;

const jwkToCryptoKey = async (jwk) => {
  const alg = ALGORITHMS[jwk.alg];
  if (!alg || jwk.alg === 'HS256') {
    // HS256 keys are symmetric and are never published in a JWKS. One appearing
    // there is a malformed document, not a key to import.
    throw new Error(`unsupported jwk algorithm: ${jwk.alg}`);
  }

  return crypto.subtle.importKey(
    'jwk',
    jwk,
    jwk.alg === 'ES256'
      ? { name: 'ECDSA', namedCurve: 'P-256' }
      : { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );
};

/**
 * Fetches and caches the project's JWKS.
 *
 * Concurrent callers collapse onto one request. Without that, a burst of requests
 * arriving on a cold process — which is exactly what a deploy produces — would
 * each issue their own fetch for the same document.
 */
const loadJwks = async (jwksUrl, { fetchImpl = fetch, now = Date.now } = {}) => {
  if (jwksInFlight) return jwksInFlight;

  jwksInFlight = (async () => {
    const response = await fetchImpl(jwksUrl, {
      headers: { Accept: 'application/json' },
      // A hung JWKS fetch must not hang authentication. Failing fast lets the
      // caller fall back to the Auth server rather than holding the request.
      signal: AbortSignal.timeout(5_000),
    });

    if (!response.ok) throw new Error(`jwks fetch failed: ${response.status}`);

    const body = await response.json();
    if (!Array.isArray(body?.keys)) throw new Error('jwks response has no keys array');

    // Replaced wholesale rather than merged. A key removed from the published set
    // has been retired, and keeping it cached would keep honouring it.
    keyCache.clear();

    for (const jwk of body.keys) {
      if (!jwk.kid) continue;
      try {
        keyCache.set(jwk.kid, { key: await jwkToCryptoKey(jwk), alg: jwk.alg });
      } catch {
        // An unusable key in the set is skipped rather than fatal: the others may
        // be exactly the one this token needs.
      }
    }

    jwksFetchedAt = now();
    return keyCache;
  })().finally(() => {
    jwksInFlight = null;
  });

  return jwksInFlight;
};

/**
 * Resolves the verification key for a token's `kid`.
 *
 * An unknown `kid` triggers exactly one refetch, even if the cache is still
 * within its TTL — that is what makes a key rotation take effect immediately
 * rather than after ten minutes. The refetch is bounded by the `kid` being unknown
 * *and* the cache being older than a second, so a token with a bogus `kid` cannot
 * be used to hammer the JWKS endpoint.
 */
const resolveKey = async (kid, jwksUrl, options = {}) => {
  const now = options.now ?? Date.now;

  if (keyCache.has(kid) && now() - jwksFetchedAt < JWKS_TTL_MS) {
    return keyCache.get(kid);
  }

  if (!keyCache.has(kid) && now() - jwksFetchedAt < 1_000) {
    // Just refetched and still unknown. Refusing rather than refetching stops a
    // stream of forged `kid`s becoming an outbound request amplifier.
    return null;
  }

  await loadJwks(jwksUrl, options);
  return keyCache.get(kid) ?? null;
};

/** Clears cached key material. For tests and for an explicit rotation. */
export const _resetJwksCache = () => {
  keyCache.clear();
  jwksFetchedAt = 0;
  jwksInFlight = null;
};

/* ------------------------------------------------------------------ */
/* Verification                                                       */
/* ------------------------------------------------------------------ */

/** Clock skew allowance, in seconds. */
const SKEW_SECONDS = 30;

/**
 * Verifies a Supabase access token and returns its claims.
 *
 * @param token        the raw bearer token
 * @param jwksUrl      `<project>/auth/v1/.well-known/jwks.json`
 * @param issuer       expected `iss`, i.e. `<project>/auth/v1`
 * @param audience     expected `aud`. Supabase uses `authenticated`.
 * @param hmacSecret   the project JWT secret, for HS256 projects only
 *
 * @returns `{ ok: true, claims }` or `{ ok: false, reason }`.
 *
 * Never throws for an invalid token, and that is deliberate: an exception would
 * be indistinguishable at the call site from a bug in this code, and the caller's
 * decision — fall back to the Auth server, or reject — depends on knowing which.
 */
export const verifySupabaseToken = async (
  token,
  { jwksUrl, issuer, audience = 'authenticated', hmacSecret = null, ...options } = {}
) => {
  let decoded;
  try {
    decoded = decodeJwt(token);
  } catch (err) {
    return { ok: false, reason: err.message };
  }

  const { header, payload, signature, signingInput } = decoded;
  const alg = header?.alg;

  if (!alg || !Object.hasOwn(ALGORITHMS, alg)) {
    // Covers `"alg":"none"` and every unknown algorithm. Dispatching on whatever
    // the token claims, without an allow-list, is the original JWT vulnerability.
    return { ok: false, reason: `unsupported alg: ${alg}` };
  }

  let verified = false;

  if (alg === 'HS256') {
    if (!hmacSecret) {
      /*
       * Refused rather than attempted.
       *
       * On a project verifying with a published public key, an attacker can
       * re-sign a token as HS256 using that public key as the HMAC secret. A
       * verifier that honours the token's `alg` accepts it. Requiring the caller
       * to have configured a symmetric secret before HS256 is even considered
       * removes the downgrade entirely.
       */
      return { ok: false, reason: 'HS256 token but no symmetric secret configured' };
    }

    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(hmacSecret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );

    verified = await crypto.subtle.verify(
      'HMAC',
      key,
      signature,
      encoder.encode(signingInput)
    );
  } else {
    if (!header.kid) return { ok: false, reason: 'asymmetric token with no kid' };
    if (!jwksUrl) return { ok: false, reason: 'no jwks url configured' };

    let entry;
    try {
      entry = await resolveKey(header.kid, jwksUrl, options);
    } catch (err) {
      // A JWKS outage is reported as its own reason so the caller can fall back to
      // the Auth server rather than rejecting a legitimate student.
      return { ok: false, reason: `jwks unavailable: ${err.message}`, transient: true };
    }

    if (!entry) return { ok: false, reason: 'unknown kid' };

    // The key's own algorithm decides, not the token's header. A token claiming
    // RS256 against an ES256 key must fail rather than be reinterpreted.
    if (entry.alg !== alg) return { ok: false, reason: 'alg does not match the key' };

    const spec = ALGORITHMS[alg];
    verified = await crypto.subtle.verify(
      alg === 'ES256' ? { name: 'ECDSA', hash: 'SHA-256' } : spec.name,
      entry.key,
      signature,
      encoder.encode(signingInput)
    );
  }

  if (!verified) return { ok: false, reason: 'bad signature' };

  /*
   * Claims are checked only after the signature, never before.
   *
   * Reading `exp` from an unverified token and rejecting on it first would look
   * like a cheap optimisation and would leak whether a forged token's other
   * claims were plausible.
   */
  const nowSeconds = Math.floor((options.now ? options.now() : Date.now()) / 1000);

  if (typeof payload.exp !== 'number') return { ok: false, reason: 'no exp claim' };
  if (payload.exp + SKEW_SECONDS < nowSeconds) return { ok: false, reason: 'expired' };

  if (typeof payload.nbf === 'number' && payload.nbf - SKEW_SECONDS > nowSeconds) {
    return { ok: false, reason: 'not yet valid' };
  }
  if (typeof payload.iat === 'number' && payload.iat - SKEW_SECONDS > nowSeconds) {
    return { ok: false, reason: 'issued in the future' };
  }

  if (issuer && payload.iss !== issuer) {
    // Without this, a token from any other Supabase project signed by a key this
    // server happens to trust would be accepted.
    return { ok: false, reason: 'wrong issuer' };
  }

  if (audience) {
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(audience)) return { ok: false, reason: 'wrong audience' };
  }

  if (!payload.sub) return { ok: false, reason: 'no sub claim' };

  return { ok: true, claims: payload };
};

/** Diagnostics for the DEV console. Reports state, never key material. */
export const jwtVerifierState = () => ({
  cachedKeys: keyCache.size,
  keyIds: [...keyCache.keys()],
  algorithms: [...new Set([...keyCache.values()].map((v) => v.alg))],
  jwksAgeMs: jwksFetchedAt === 0 ? null : Date.now() - jwksFetchedAt,
  ttlMs: JWKS_TTL_MS,
});
