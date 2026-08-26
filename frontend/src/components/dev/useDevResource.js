/**
 * `useDevResource` — the load/refresh/poll hook every console panel uses.
 *
 * In its own module rather than alongside the UI primitives because a file that
 * exports both components and non-components defeats Fast Refresh: React cannot
 * tell whether a change to a hook is safe to hot-swap, so it reloads the whole
 * tree and every panel loses its filters. With thirty-five panels, that is the
 * difference between the console being pleasant to work on and not.
 *
 * WHAT IT GUARANTEES
 * ------------------------------------------------------------
 * Every panel needs the same four states — loading, loaded, empty, failed — plus
 * the same abort-on-unmount discipline the rest of the app uses. Writing that out
 * thirty-five times guarantees that some panels handle an error and others render
 * `undefined.map()`.
 *
 * Three behaviours are deliberate:
 *
 *   1. **Only the first load blanks the panel.** A refresh or a poll keeps the
 *      previous data on screen. A panel that flashes to a spinner every ten
 *      seconds cannot be read, which defeats the point of polling it.
 *
 *   2. **A failed refresh does not discard good data.** `data` and `error` are
 *      independent, so the consumer can show the last successful result *and*
 *      say that the refresh failed. Replacing the data with an error message
 *      would lose the numbers somebody was mid-way through reading.
 *
 *   3. **`loading` is never set from inside the effect.** It starts true, is
 *      cleared when the request settles, and is set again only by `refresh`,
 *      which is called from an event handler or a timer. Setting state
 *      synchronously in an effect body forces an extra render pass on every
 *      dependency change, and React's lint rules object to it for that reason.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

export function useDevResource(fetcher, deps = [], { pollMs = 0 } = {}) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshedAt, setRefreshedAt] = useState(null);

  // Bumped to force a refetch without the caller having to change `deps`.
  const [nonce, setNonce] = useState(0);

  /*
   * The fetcher lives in a ref so the effect does not depend on its identity —
   * panels pass an inline arrow, which is a new function on every render, and
   * depending on it would refetch in a loop.
   *
   * Assigned in an effect rather than during render: mutating a ref while
   * rendering is what React's `refs` rule forbids, and it is genuinely unsafe
   * under concurrent rendering, where a render can be thrown away after the
   * mutation has already happened. Declared before the fetching effect so it
   * updates first when both run in the same commit.
   */
  const fetcherRef = useRef(fetcher);
  useEffect(() => {
    fetcherRef.current = fetcher;
  });

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;

    fetcherRef
      .current({ signal: controller.signal })
      .then((result) => {
        if (cancelled) return;
        setData(result);
        setError(null);
        setRefreshedAt(new Date());
      })
      .catch((err) => {
        // An abort is the expected outcome of unmounting mid-request, not a
        // failure worth showing.
        if (cancelled || err.name === 'AbortError') return;
        setError(err);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
    /*
     * The spread is intentional and the warning that follows from it is
     * accepted: the dependency list is supplied by the caller, because only the
     * panel knows which of its filters should trigger a refetch. A hook that
     * inferred them would either refetch on every render (the fetcher is an
     * inline arrow) or never (if it depended on nothing).
     */
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see the note above
  }, [...deps, nonce]);

  /**
   * Refetch.
   *
   * Sets `loading` here rather than in the effect. This runs from a click or a
   * poll timer, where a state update is ordinary and expected.
   */
  const refresh = useCallback(() => {
    setLoading(true);
    setNonce((value) => value + 1);
  }, []);

  useEffect(() => {
    if (!pollMs) return undefined;
    const timer = setInterval(refresh, pollMs);
    return () => clearInterval(timer);
  }, [pollMs, refresh]);

  return { data, error, loading, refresh, refreshedAt, setData };
}
