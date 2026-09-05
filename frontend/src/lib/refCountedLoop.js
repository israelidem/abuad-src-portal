/**
 * A single shared loop with reference-counted subscribers.
 *
 * WHY THIS EXISTS AS ITS OWN MODULE
 * ------------------------------------------------------------
 * The notification bell is mounted twice by the shell — once in the desktop
 * header cluster and once in the mobile one, both always present in the React
 * tree because their responsive visibility is CSS-only. When each instance
 * owned its own `setInterval`, every signed-in tab polled the API twice a
 * minute instead of once, and attached two of every listener.
 *
 * The fix is to let N subscribers share one loop. That invariant — *one* loop
 * for any number of subscribers, and *zero* when there are none — is the whole
 * point, so it lives here, dependency-free, where it can be asserted directly
 * in a test rather than inferred from a component's behaviour.
 *
 * Pure and exported for testing, in the same spirit as `fitWithin` in
 * lib/imageCompression.js: the interesting logic is the arithmetic of
 * reference counting, and it should not require a DOM to verify.
 *
 * @example
 *   const loop = createRefCountedLoop({
 *     start: () => { timer = setInterval(poll, 60_000); },
 *     stop:  () => { clearInterval(timer); },
 *   });
 *
 *   const off = loop.acquire();   // starts the loop (first subscriber)
 *   const off2 = loop.acquire();  // does NOT start a second loop
 *   off();                        // still running — one subscriber left
 *   off2();                       // stops
 */

/**
 * @param start called when the subscriber count goes from 0 to 1.
 * @param stop  called when it goes from 1 to 0.
 * @returns `{ acquire, count, running, restart }`
 */
export function createRefCountedLoop({ start, stop }) {
  if (typeof start !== 'function' || typeof stop !== 'function') {
    throw new TypeError('createRefCountedLoop requires start and stop functions.');
  }

  let count = 0;
  let running = false;

  /**
   * Guards against a release being called twice.
   *
   * React calls an effect's cleanup exactly once, but a caller holding the
   * returned function can call it again — and a double release would drive the
   * count negative, at which point the loop would never stop. Each release is
   * therefore idempotent.
   */
  const acquire = () => {
    count += 1;

    if (!running) {
      running = true;
      start();
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;

      count -= 1;

      if (count === 0 && running) {
        running = false;
        stop();
      }
    };
  };

  /**
   * Stops and restarts the loop without disturbing the subscriber count.
   *
   * For the one case that needs it: the authenticated user changed, so the
   * in-flight request and any buffered state belong to the previous session
   * and must be discarded, but the same components are still subscribed.
   *
   * A no-op when nothing is subscribed, so signing out on a page that renders
   * no bell does not start a loop as a side effect of clearing state.
   */
  const restart = () => {
    if (running) {
      running = false;
      stop();
    }

    if (count > 0) {
      running = true;
      start();
    }
  };

  return {
    acquire,
    restart,
    /** Number of live subscribers. */
    get count() {
      return count;
    },
    /** Whether the loop is currently running. Never true with count 0. */
    get running() {
      return running;
    },
  };
}
