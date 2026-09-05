/**
 * Notification state, fetched once and shared by every subscriber.
 *
 * WHAT THIS SOLVES
 * ------------------------------------------------------------
 * `NotificationBell` used to own its own polling loop, and the shell mounts it
 * twice — once in the desktop cluster (`hidden md:flex`) and once in the mobile
 * one (`flex md:hidden`). Responsive visibility there is CSS-only, so *both*
 * instances are in the React tree for every signed-in user on every page, and
 * each ran:
 *
 *   - a mount fetch
 *   - a 60s setInterval
 *   - a `visibilitychange` listener
 *   - a `focus` listener
 *   - a service-worker `message` listener
 *
 * That is 120 requests/hour per signed-in tab instead of 60, two requests on
 * every tab focus, and two on every push delivery. `GET /api/notifications`
 * costs three database queries (a count of unread, a count of total, and the
 * page itself), so the duplicate loop was the single largest avoidable source
 * of database traffic in the portal.
 *
 * WHY THE FIX IS A SHARED STORE AND NOT "RENDER ONE BELL"
 * ------------------------------------------------------------
 * Deleting one mount point would also work, and would be less code. It was
 * rejected for two reasons.
 *
 * The second bell exists because of a real bug: the bell originally lived only
 * in the desktop cluster, so below 768px it was `display:none` and the
 * collapsed menu never rendered it either — on a phone the notification
 * feature did not exist. Removing a mount point re-opens that, or forces the
 * two very different header layouts to share one DOM node positioned by CSS,
 * which is fragile in exactly the place the header has already been debugged
 * twice (see the positioning note in NotificationBell.jsx).
 *
 * More importantly, "render one bell" fixes the symptom for today's markup and
 * nothing else. A third bell — in the mobile menu, on the dashboard, in a
 * future toast — would silently re-introduce the same defect. Lifting the
 * fetching out of the component makes duplicate polling *structurally
 * impossible*: any number of bells share one loop, because there is only one
 * loop and it belongs to the module.
 *
 * HOW THE LIFECYCLE WORKS
 * ------------------------------------------------------------
 * The loop is reference-counted. It starts when the first subscriber arrives
 * and stops when the last one leaves, so a signed-out visitor (who renders no
 * bell) performs no requests and no listeners stay attached. This matters more
 * than it looks: the previous implementation could not do this, because the
 * loop's lifetime was tied to a component that the shell decides whether to
 * render at all.
 *
 * WHY useSyncExternalStore
 * ------------------------------------------------------------
 * The store is mutated from outside React — by a timer, by a visibility event,
 * and by a service-worker message. `useSyncExternalStore` is the API designed
 * for exactly that, and it guarantees every subscriber sees the same snapshot
 * in the same render pass. A context provider would also work but would have to
 * wrap the tree above `Suspense` to be visible to lazy routes, and there is no
 * provider here to forget to mount. `usePortalSettings` takes the same
 * module-level approach for the same reason.
 *
 * PRIVACY
 * ------------------------------------------------------------
 * The snapshot is module state, so it outlives a route change but must NOT
 * outlive a session: the next person to sign in on a shared library machine
 * would otherwise see the previous student's notification titles for up to one
 * poll interval. `resetNotifications()` is called from AuthContext on sign-out
 * and whenever the authenticated user changes.
 */

import { useSyncExternalStore } from 'react';

import { notificationApi } from '../lib/api.js';
import { createRefCountedLoop } from '../lib/refCountedLoop.js';

/** Poll interval. Unchanged from the original per-component implementation. */
export const POLL_MS = 60_000;

/** How many notifications the bell shows. */
const PAGE_SIZE = 8;

/**
 * The single shared snapshot.
 *
 * Replaced wholesale rather than mutated, because `useSyncExternalStore`
 * compares snapshots by identity — mutating in place would not re-render.
 */
const EMPTY = Object.freeze({ items: [], unread: 0, loaded: false });

let snapshot = EMPTY;

/** Subscriber callbacks. Its size is also the reference count. */
const listeners = new Set();

/** Loop resources. Non-null only while at least one subscriber exists. */
let controller = null;
let intervalId = null;
let boundHandlers = null;

/** Serialises overlapping loads so a slow poll cannot overwrite a fresh one. */
let inFlight = null;

const emit = () => {
  for (const listener of listeners) listener();
};

const setSnapshot = (next) => {
  snapshot = Object.freeze({ ...snapshot, ...next });
  emit();
};

/**
 * Fetches the current page and unread count.
 *
 * Failures are swallowed deliberately: a failed poll is not worth a toast, and
 * the bell simply stays as it was. This mirrors the original behaviour.
 *
 * Concurrent calls collapse onto the in-flight promise. Without that, a focus
 * event landing on top of an interval tick would issue two requests and the
 * slower one would win — the exact race the shared store exists to remove.
 */
const load = () => {
  if (inFlight) return inFlight;

  inFlight = notificationApi
    .list({ limit: PAGE_SIZE }, { signal: controller?.signal })
    .then((data) => {
      setSnapshot({
        items: data.notifications ?? [],
        unread: data.unreadCount ?? 0,
        loaded: true,
      });
    })
    .catch(() => {
      // Includes AbortError on teardown, which is not a failure.
    })
    .finally(() => {
      inFlight = null;
    });

  return inFlight;
};

const startLoop = () => {
  if (controller) return;

  controller = new AbortController();

  void load();

  /*
   * Background tabs are throttled hard by every modern browser — setInterval
   * can be held to once a minute or stopped altogether, and a backgrounded PWA
   * may not run it for far longer. Polling alone therefore meant returning to
   * the tab and seeing a stale bell for up to a minute, which is what
   * "notifications don't arrive" actually looked like most of the time.
   *
   * Refetching whenever the tab becomes visible closes that gap.
   */
  intervalId = setInterval(() => {
    if (document.visibilityState === 'visible') void load();
  }, POLL_MS);

  const onVisible = () => {
    if (document.visibilityState === 'visible') void load();
  };

  /*
   * A push arriving is the strongest possible signal that the bell is out of
   * date. The service worker forwards a message on every push, so an open tab
   * updates immediately instead of waiting for the poll.
   */
  const onSwMessage = (event) => {
    if (event.data?.type === 'notification') void load();
  };

  document.addEventListener('visibilitychange', onVisible);
  // Covers alt-tab back to an already-visible tab, where visibilitychange
  // does not fire.
  window.addEventListener('focus', onVisible);
  navigator.serviceWorker?.addEventListener('message', onSwMessage);

  boundHandlers = { onVisible, onSwMessage };
};

const stopLoop = () => {
  if (!controller) return;

  controller.abort();
  controller = null;

  clearInterval(intervalId);
  intervalId = null;

  if (boundHandlers) {
    document.removeEventListener('visibilitychange', boundHandlers.onVisible);
    window.removeEventListener('focus', boundHandlers.onVisible);
    navigator.serviceWorker?.removeEventListener('message', boundHandlers.onSwMessage);
    boundHandlers = null;
  }

  inFlight = null;
};

/**
 * The one loop, shared by every mounted bell.
 *
 * Reference counting lives in lib/refCountedLoop.js so the invariant — one loop
 * for any number of subscribers, none when there are none — is asserted in a
 * test that needs no DOM.
 */
const loop = createRefCountedLoop({ start: startLoop, stop: stopLoop });

const subscribe = (listener) => {
  listeners.add(listener);
  const release = loop.acquire();

  return () => {
    listeners.delete(listener);
    release();
  };
};

const getSnapshot = () => snapshot;

/**
 * Clears the shared snapshot and discards any in-flight request.
 *
 * Called on sign-out and on a user change. The loop is restarted rather than
 * left down when subscribers remain, because the components are still mounted
 * and a signed-in user arriving next needs a live bell; `restart` is a no-op
 * when nothing is subscribed, so signing out on a page with no bell does not
 * start a loop as a side effect of clearing state.
 *
 * Exported rather than wired to an auth import so this module has no dependency
 * on the auth context and the direction of coupling stays one-way.
 */
export const resetNotifications = () => {
  snapshot = EMPTY;
  loop.restart();
  emit();
};

/**
 * Diagnostics.
 *
 * The invariant this fix establishes: `polling` is 0 or 1 for any value of
 * `subscribers`, and 0 whenever `subscribers` is 0. Asserted directly against
 * the loop primitive in tests/refCountedLoop.test.mjs.
 */
export const _notificationStoreState = () => ({
  subscribers: listeners.size,
  polling: loop.running ? 1 : 0,
  loopSubscribers: loop.count,
  loaded: snapshot.loaded,
  pollMs: POLL_MS,
});

/* ------------------------------------------------------------------ */
/* Mutations                                                          */
/*                                                                    */
/* Each updates the shared snapshot optimistically so every mounted    */
/* bell reflects the action immediately, then reconciles on failure by  */
/* reloading rather than by guessing.                                  */
/* ------------------------------------------------------------------ */

export const markAllRead = async () => {
  const previous = snapshot;
  setSnapshot({
    unread: 0,
    items: snapshot.items.map((n) => ({ ...n, isRead: true })),
  });

  try {
    await notificationApi.markAllRead();
  } catch {
    setSnapshot(previous);
    await load();
  }
};

export const markRead = async (id) => {
  const target = snapshot.items.find((n) => n.id === id);
  if (!target || target.isRead) return;

  setSnapshot({
    unread: Math.max(0, snapshot.unread - 1),
    items: snapshot.items.map((n) => (n.id === id ? { ...n, isRead: true } : n)),
  });

  await notificationApi.markRead(id).catch(() => {});
};

/**
 * Empties the list.
 *
 * @param unreadToo when false the API clears only what has already been read,
 *   which is the safe half. See the two-step flow in NotificationBell.
 * @returns `{ remaining }` so the caller can decide whether to prompt.
 */
export const clearAll = async (unreadToo) => {
  try {
    const result = await notificationApi.clearAll(unreadToo);

    if (unreadToo || result.remaining === 0) {
      setSnapshot({ items: [], unread: 0 });
      return { remaining: 0 };
    }

    // Read ones went; the unread ones are what is left. Reloading rather than
    // filtering locally keeps the count authoritative.
    await load();
    return { remaining: result.remaining ?? snapshot.unread };
  } catch {
    await load();
    return { remaining: snapshot.unread };
  }
};

/** Forces a refresh. For callers that know the server state just changed. */
export const refreshNotifications = () => load();

/**
 * @returns `{ items, unread, loaded }` — the shared snapshot.
 *
 * Subscribing is what starts the poll, so a component that renders the bell
 * conditionally (as the shell does, on `isAuthenticated`) also controls whether
 * any polling happens at all.
 */
export function useNotifications() {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
