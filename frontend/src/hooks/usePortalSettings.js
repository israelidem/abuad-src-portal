/**
 * The portal's public settings, fetched once and shared.
 *
 * WHAT THIS SOLVES
 * ------------------------------------------------------------
 * `GET /api/admin/maintenance` returns the allow-listed public settings — the
 * maintenance banner state, whether registration is open, whether anonymous
 * reports are allowed, and the attachment limit. Three separate places need it,
 * and before this each fetched it independently: the Layout for the banner, the
 * report form for the attachment cap, and the signup page for the registration
 * gate. On a single-instance free-tier API, three requests for one unchanging
 * payload is three requests too many.
 *
 * WHY A MODULE-LEVEL CACHE RATHER THAN A CONTEXT
 * ------------------------------------------------------------
 * A context provider would work and would be more idiomatic, but it would have to
 * wrap the tree above `Suspense` to be available to lazy routes, and it would
 * make every consumer re-render when the value arrives whether or not it reads
 * the field that changed. The data here is fetched once per session and never
 * mutated by the client, which is exactly the shape a module-level promise
 * handles well: the first caller starts the request, everybody else awaits the
 * same one, and there is no provider to forget to mount.
 *
 * The response is also HTTP-cacheable (`public, max-age=30` — see
 * backend/src/middleware/httpCache.js), so even a genuinely new page load after
 * a soft navigation is usually served by the browser without touching the
 * network.
 *
 * FAILING OPEN
 * ------------------------------------------------------------
 * A failed fetch resolves to `null` rather than rejecting, and every consumer
 * treats `null` as "assume normal operation". The alternative — blocking the
 * report form because a settings read failed — would turn a cosmetic outage into
 * a functional one.
 */

import { useEffect, useState } from 'react';

import { adminApi } from '../lib/api.js';

/**
 * Sensible values for every consumer, used until the real ones arrive and if the
 * request fails.
 *
 * These mirror the defaults in backend/src/config/settingsRegistry.js. They are
 * deliberately the *permissive* choices: a form that is briefly more generous
 * than the portal allows shows a server-side refusal, which is recoverable,
 * whereas one that is briefly stricter silently prevents something the user is
 * entitled to do.
 */
export const SETTINGS_FALLBACK = Object.freeze({
  portalName: 'ABUAD SRC Portal',
  maintenanceMode: false,
  allowStudentSignups: true,
  allowAnonymousTickets: true,
  requireMatricNumber: true,
  maxAttachmentsPerTicket: 5,
  // Only rendered when allowStudentSignups is false, so an empty default is
  // correct rather than merely harmless: the signup page falls back to its own
  // wording when this is blank.
  signupClosedMessage: '',
});

/** The in-flight or completed request. One per page load. */
let pending = null;

/** The last successful payload, so a later mount renders synchronously. */
let cached = null;

const fetchSettings = () => {
  pending ??= adminApi
    .maintenance()
    .then((data) => {
      cached = data;
      return data;
    })
    .catch(() => {
      /*
       * Cleared so a later mount can retry. Without this a single failed request
       * — a dropped connection during the first paint, say — would leave every
       * consumer on fallbacks for the rest of the session.
       */
      pending = null;
      return null;
    });

  return pending;
};

/**
 * @returns `{ settings, loading }`. `settings` is never null: it is the fallback
 *   until the real payload arrives, so consumers do not need a loading branch
 *   just to read a number.
 */
export function usePortalSettings() {
  const [settings, setSettings] = useState(cached);

  useEffect(() => {
    if (cached) return undefined;

    let active = true;
    fetchSettings().then((data) => {
      if (active && data) setSettings(data);
    });

    return () => {
      active = false;
    };
  }, []);

  return {
    settings: { ...SETTINGS_FALLBACK, ...(settings ?? {}) },
    loading: settings === null,
  };
}

/**
 * Discards the cache.
 *
 * For the one case that legitimately invalidates it: an admin saving portal
 * settings, or the DEV console's emergency controls flipping maintenance mode.
 * Without this the banner would not appear until a full reload.
 */
export const refreshPortalSettings = () => {
  cached = null;
  pending = null;
};
