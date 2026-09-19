/**
 * Whether the first-run tour has been shown, in localStorage.
 *
 * Separate from the component for two reasons. Fast Refresh: a module exporting
 * both a component and plain functions cannot be hot-swapped safely, so React
 * reloads the tree and every open form loses its state. And the profile page
 * needs `replayTour` without importing the tour component itself.
 *
 * WHY LOCALSTORAGE AND NOT THE SERVER
 * ------------------------------------------------------------
 * A deliberate exception to the reasoning behind the rating prompt, which is
 * server-backed precisely so it survives a device change. The cost profile here
 * is inverted: an unnecessary tour is a mild annoyance dismissed in one click,
 * whereas asking the API "has this person seen the tour?" on every page load is a
 * permanent tax on the slowest part of the app. Somebody who clears their site
 * data and sees a five-step tour once more is an acceptable outcome; a request on
 * every visit forever is not.
 */

/** Bumped when the steps change materially, so an old completion does not suppress a new tour. */
export const TOUR_VERSION = 2;

const SEEN_KEY = `abuad.tour.v${TOUR_VERSION}`;

export const hasSeenTour = () => {
  try {
    return window.localStorage.getItem(SEEN_KEY) === 'done';
  } catch {
    // Storage blocked (private mode, or a hardened browser). Treat as seen:
    // repeatedly showing a tour that can never be dismissed permanently is
    // worse than never showing it.
    return true;
  }
};

export const markTourSeen = () => {
  try {
    window.localStorage.setItem(SEEN_KEY, 'done');
  } catch {
    /* Nothing to fall back to, and nothing depends on this succeeding. */
  }
};

/** Clears the flag so the tour runs again. Called from the profile page. */
export const replayTour = () => {
  try {
    window.localStorage.removeItem(SEEN_KEY);
  } catch {
    /* ignored */
  }
};
