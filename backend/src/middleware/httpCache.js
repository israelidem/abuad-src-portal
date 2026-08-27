/**
 * Response cache headers for the handful of GETs where they are safe.
 *
 * WHY THIS IS NARROW ON PURPOSE
 * ------------------------------------------------------------
 * The API sets no cache headers at all, which is the correct default: nearly
 * every response varies by viewer, and a shared cache holding one student's
 * ticket list would be a data leak rather than an optimisation. Express's
 * automatic weak ETag does nothing useful here either — `lib/api.js` never sends
 * `If-None-Match`, so there is nothing to revalidate against.
 *
 * A small number of endpoints are genuinely cacheable, and they are the ones a
 * single page load hits repeatedly or that every navigation re-fetches
 * unchanged. This middleware exists so those can opt in explicitly, one line
 * each, rather than a blanket policy nobody can reason about.
 *
 * THE RULES THIS FOLLOWS
 * ------------------------------------------------------------
 *   - **`private` unless the response is identical for everyone.** `private`
 *     permits the browser's own cache and forbids shared proxies, which is what
 *     makes a per-viewer response safe to cache at all.
 *   - **Never on a mutating method, and never on a non-2xx.** A cached 500 or a
 *     cached 403 outlives the condition that caused it.
 *   - **`stale-while-revalidate`**, so a repeat navigation renders immediately
 *     from cache while the browser refreshes in the background. This is the part
 *     that makes back-navigation feel instant without ever showing data older
 *     than the window allows.
 *   - **`Vary: Authorization`** on anything private. Two accounts share a
 *     browser cache in the same profile; without this, signing out and back in
 *     as somebody else could serve the previous account's response.
 */

/**
 * @param seconds        how long the response may be reused without asking.
 * @param scope          'private' (default) or 'public' for responses that are
 *                       byte-identical for every caller, signed in or not.
 * @param staleSeconds   how long a stale copy may be served while revalidating.
 */
export const cacheFor =
  (seconds, { scope = 'private', staleSeconds = seconds * 4 } = {}) =>
  (req, res, next) => {
    // Only ever a read. A POST that somehow reached here must not be cached.
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();

    /*
     * Set on the way out rather than immediately, so a handler that ends in an
     * error does not leave a cache header on the error response. `res.json` is
     * the single exit every one of these endpoints uses.
     */
    const originalJson = res.json.bind(res);

    res.json = (body) => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        res.setHeader(
          'Cache-Control',
          `${scope}, max-age=${seconds}, stale-while-revalidate=${staleSeconds}`
        );

        if (scope === 'private') {
          // Two accounts can share one browser profile's cache.
          res.setHeader('Vary', 'Authorization');
        }
      }

      return originalJson(body);
    };

    next();
  };

/**
 * Marks a response as never cacheable.
 *
 * Not needed for correctness — no cache header means the browser applies its own
 * heuristics, which for an API response with no `Last-Modified` is "do not
 * store". It is here for the endpoints where a heuristic would be actively
 * wrong and the intent is worth recording: anything reporting live state that a
 * developer is about to act on.
 */
export const noCache = (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
};
