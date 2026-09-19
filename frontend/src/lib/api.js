/**
 * API client.
 *
 * Every request goes through here so three things happen consistently:
 *
 *   1. The Supabase access token is attached (fetched fresh each call —
 *      supabase-js refreshes it in the background, so reading it from a
 *      variable would eventually send a stale token).
 *   2. Errors become thrown ApiError objects instead of silent `ok: false`
 *      responses that callers forget to check.
 *   3. Field-level validation errors from Zod stay attached, so forms can
 *      show messages next to the right input.
 */

import { getAccessToken } from './supabase.js';

const BASE_URL = import.meta.env.VITE_API_URL || 'http://localhost:5000';

export class ApiError extends Error {
  constructor(status, message, details = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
  }

  /** `{ description: 'Too short.' }` — keyed by field, for form display. */
  get fieldErrors() {
    if (!Array.isArray(this.details)) return {};
    return this.details.reduce(
      (acc, d) => (d.field ? { ...acc, [d.field]: d.message } : acc),
      {}
    );
  }

  /**
   * Message suitable for a toast.
   *
   * The API returns a generic "Validation failed." with the specifics in
   * `details`. Showing only the generic text tells the user nothing about
   * what to fix, so fold the field messages in.
   */
  get displayMessage() {
    if (!Array.isArray(this.details) || this.details.length === 0) return this.message;

    const parts = this.details
      .map((d) => (d.field ? `${d.field}: ${d.message}` : d.message))
      .filter(Boolean);

    return parts.length ? `${this.message} ${parts.join('; ')}` : this.message;
  }

  get isAuthError() {
    return this.status === 401;
  }
}

const request = async (method, path, { body, params, auth = true, signal } = {}) => {
  const url = new URL(`${BASE_URL}${path}`);

  if (params) {
    Object.entries(params).forEach(([key, value]) => {
      // Skip empty filters rather than sending `?status=`
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    });
  }

  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  if (auth) {
    const token = await getAccessToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }

  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (err) {
    // AbortError is deliberate (component unmounted) — let callers ignore it
    if (err.name === 'AbortError') throw err;
    throw new ApiError(0, 'Could not reach the server. Check your connection.');
  }

  if (response.status === 204) return null;

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      // A non-JSON body means a proxy or crash page, not our API
      throw new ApiError(response.status, 'Unexpected response from the server.');
    }
  }

  if (!response.ok) {
    throw new ApiError(
      response.status,
      data?.error || `Request failed (${response.status}).`,
      data?.details ?? null
    );
  }

  return data;
};

export const api = {
  get: (path, options) => request('GET', path, options),
  post: (path, body, options) => request('POST', path, { ...options, body }),
  patch: (path, body, options) => request('PATCH', path, { ...options, body }),
  delete: (path, options) => request('DELETE', path, options),
};

// ------------------------------------------------------------
// Endpoint helpers
//
// Thin named wrappers so components don't hardcode URLs — renaming a
// route becomes a one-line change here.
// ------------------------------------------------------------

export const authApi = {
  checkEmail: (email) => api.post('/api/auth/check-email', { email }, { auth: false }),
  signup: (payload) => api.post('/api/auth/signup', payload, { auth: false }),
  me: (options) => api.get('/api/auth/me', options),
  updateMe: (payload) => api.patch('/api/auth/me', payload),
  deleteMe: (confirmation) => api.delete('/api/auth/me', { body: { confirmation } }),
};

export const ticketApi = {
  list: (params, options) => api.get('/api/tickets', { ...options, params }),
  stats: (options) => api.get('/api/tickets/stats', options),
  get: (id, options) => api.get(`/api/tickets/${id}`, options),
  timeline: (id, options) => api.get(`/api/tickets/${id}/timeline`, options),
  create: (payload) => api.post('/api/tickets', payload),
  update: (id, payload) => api.patch(`/api/tickets/${id}`, payload),
  remove: (id) => api.delete(`/api/tickets/${id}`),

  /**
   * Status, optional note and optional re-route in one request.
   *
   * Sending status and department separately meant a failure on the
   * second left the first already applied.
   */
  setStatus: (id, status, note, departmentId) =>
    api.patch(`/api/tickets/${id}/status`, {
      status,
      ...(note ? { note } : {}),
      ...(departmentId !== undefined ? { departmentId } : {}),
    }),
  assign: (id, assignedToId) => api.patch(`/api/tickets/${id}/assign`, { assignedToId }),
  flag: (id, isFlagged, reason) => api.patch(`/api/tickets/${id}/flag`, { isFlagged, reason }),
  toggleVote: (id) => api.post(`/api/tickets/${id}/vote`),

  comments: (id, options) => api.get(`/api/tickets/${id}/comments`, options),
  addComment: (id, body, isInternal = false) =>
    api.post(`/api/tickets/${id}/comments`, { body, isInternal }),
  updateComment: (id, commentId, body) =>
    api.patch(`/api/tickets/${id}/comments/${commentId}`, { body }),
  deleteComment: (id, commentId) => api.delete(`/api/tickets/${id}/comments/${commentId}`),

  /**
   * Sends a comment to the moderation queue. Admin only, reason required.
   *
   * Distinct from `deleteComment`: this hides the comment and asks somebody to
   * decide, leaving the trail an appeal would be judged on. Deleting skips that.
   */
  flagComment: (id, commentId, reason) =>
    api.post(`/api/tickets/${id}/comments/${commentId}/flag`, { reason }),

  rate: (id, score, comment) => api.post(`/api/tickets/${id}/rating`, { score, comment }),
  reopen: (id, reason) => api.patch(`/api/tickets/${id}/reopen`, { reason }),

  // Public lookup by ticket number — no token, so a student can check
  // progress from a shared reference without an account.
  track: (ticketNumber) =>
    api.get(`/api/tickets/track/${encodeURIComponent(ticketNumber)}`, { auth: false }),
};

export const announcementApi = {
  list: (params, options) => api.get('/api/announcements', { ...options, params }),
  create: (payload) => api.post('/api/announcements', payload),
  update: (id, payload) => api.patch(`/api/announcements/${id}`, payload),
  remove: (id) => api.delete(`/api/announcements/${id}`),

  createPoll: (payload) => api.post('/api/announcements/polls', payload),
  vote: (pollId, optionId) => api.post(`/api/announcements/polls/${pollId}/vote`, { optionId }),
  closePoll: (pollId) => api.patch(`/api/announcements/polls/${pollId}/close`),
};

export const adminApi = {
  analytics: (days, options) => api.get('/api/admin/analytics', { ...options, params: { days } }),

  /// Flagged tickets awaiting an admin decision.
  moderation: (options) => api.get('/api/admin/moderation', options),

  /// Flagged *comments*, which are a separate queue from flagged tickets:
  /// tickets are flagged by staff, comments by the automatic filter.
  moderationComments: (params, options) =>
    api.get('/api/admin/moderation/comments', { ...options, params }),

  /// action is 'approve' | 'reject' | 'resolve'. One endpoint rather than
  /// three, because only the target state differs.
  decideComment: (id, action, reason) =>
    api.post(`/api/admin/moderation/comments/${id}/decision`, {
      action,
      ...(reason ? { reason } : {}),
    }),

  commentHistory: (id, options) =>
    api.get(`/api/admin/moderation/comments/${id}/history`, options),

  /// Admin-managed blocklist. Writes take effect on the next comment
  /// without a redeploy, so the UI can add a term and test it immediately.
  moderationWords: (options) => api.get('/api/admin/moderation/words', options),
  addModerationWord: (payload) => api.post('/api/admin/moderation/words', payload),
  updateModerationWord: (id, payload) =>
    api.patch(`/api/admin/moderation/words/${id}`, payload),
  removeModerationWord: (id) => api.delete(`/api/admin/moderation/words/${id}`),

  /// Breaks anonymity for one ticket. Requires a reason and is audited
  /// server-side, so this is deliberately not a plain GET.
  revealAuthor: (id, reason) => api.post(`/api/admin/tickets/${id}/reveal`, { reason }),

  users: (params, options) => api.get('/api/admin/users', { ...options, params }),
  /**
   * Manual account creation, SUPER_ADMIN only.
   *
   * The role travels in the body and is enforced server-side; sending
   * SUPER_ADMIN from a plain admin session is refused with 403 rather than
   * quietly downgraded, so the UI must not offer what the caller cannot do.
   */
  createUser: (payload) => api.post('/api/admin/users', payload),
  setUserRole: (id, role) => api.patch(`/api/admin/users/${id}/role`, { role }),
  setUserStatus: (id, isActive) => api.patch(`/api/admin/users/${id}/status`, { isActive }),

  settings: (options) => api.get('/api/admin/settings', options),
  updateSettings: (payload) => api.patch('/api/admin/settings', payload),

  // Public: the banner has to render before sign-in, so no token here.
  maintenance: (options) => api.get('/api/admin/maintenance', { ...options, auth: false }),
};

export const feedbackApi = {
  /// §9 — a user reporting a problem with the portal itself.
  submit: (payload) => api.post('/api/feedback', payload),
  mine: (options) => api.get('/api/feedback/mine', options),

  /// Admin review queue. Cursor-paginated; `counts` drives the filter tabs.
  list: (params, options) => api.get('/api/feedback', { ...options, params }),
  update: (id, payload) => api.patch(`/api/feedback/${id}`, payload),

  /**
   * §10 — the rating prompt asks the server whether it should appear.
   *
   * Deliberately not a localStorage check: the "don't nag" rule has to
   * hold across devices and survive clearing site data, which only the
   * server can guarantee.
   */
  ratingState: (options) => api.get('/api/feedback/ratings/state', options),

  /// `dismissed: true` with no stars records a skip. The prompt round is
  /// assigned server-side, so it is not sent here.
  submitRating: (payload) => api.post('/api/feedback/ratings', payload),

  ratingSummary: (options) => api.get('/api/feedback/ratings/summary', options),
  ratingList: (params, options) =>
    api.get('/api/feedback/ratings/list', { ...options, params }),
};

export const notificationApi = {
  list: (params, options) => api.get('/api/notifications', { ...options, params }),
  markRead: (id) => api.patch(`/api/notifications/${id}/read`),
  markAllRead: () => api.patch('/api/notifications/read-all'),

  /**
   * Empties the bell.
   *
   * `unreadToo` defaults to false on the server, which clears only what the user
   * has already seen. An unread notification is something they have not looked at
   * yet, so removing it takes an explicit ask — the UI offers both and says which
   * it is doing.
   */
  clearAll: (unreadToo = false) =>
    api.delete('/api/notifications', { params: unreadToo ? { unreadToo: 'true' } : undefined }),

  // Public key, so no auth needed — the client must fetch it before it
  // can call pushManager.subscribe().
  vapidKey: (options) => api.get('/api/notifications/vapid-public-key', { ...options, auth: false }),
  subscribe: (subscription) => api.post('/api/notifications/subscribe', subscription),
  unsubscribe: (endpoint) => api.delete('/api/notifications/subscribe', { body: { endpoint } }),
};

export const departmentApi = {
  list: (options) => api.get('/api/departments', { ...options, auth: false }),

  // Admin-only management. The backend already enforced requireAdmin on
  // all three, and these helpers already existed — what was missing was
  // any UI, so departments (the routing backbone of every ticket) could
  // only be changed by someone with direct database access.
  //
  // listAll is separate from list() because the public submission form
  // must never offer a retired desk.
  listAll: (options) =>
    api.get('/api/departments', { ...options, params: { includeInactive: true } }),

  create: (payload) => api.post('/api/departments', payload),
  update: (id, payload) => api.patch(`/api/departments/${id}`, payload),

  // Deletes only when unreferenced; otherwise the API deactivates it and
  // reports which happened in `deactivated`. Callers should surface that
  // distinction rather than claiming "deleted".
  remove: (id) => api.delete(`/api/departments/${id}`),

  // ---- Staffing -------------------------------------------------------
  //
  // A department had no way to have people on it: `profiles.department_id`
  // existed in the schema and nothing could write it, so every desk showed
  // "0 staff" and reports could only be assigned by guessing who covered what.

  /**
   * Every account a report can be assigned to.
   *
   * Staff-visible, not admin-only: the point is the assignee picker in the
   * Representative Controls, and a rep has to be able to hand a report to a
   * colleague. Carries each person's open assignment count so the picker can
   * show who is already loaded.
   */
  staff: (options) => api.get('/api/departments/staff', options),

  /// Who staffs one desk.
  deskStaff: (id, options) => api.get(`/api/departments/${id}/staff`, options),

  /// Puts a rep or admin on a desk. Admin only, audited.
  addStaff: (id, userId) => api.post(`/api/departments/${id}/staff`, { userId }),

  /// Takes them off. Existing ticket assignments are deliberately left in
  /// place — the response reports how many, so the UI can say so.
  removeStaff: (id, userId) => api.delete(`/api/departments/${id}/staff/${userId}`),
};

// ------------------------------------------------------------
// Developer Tools
//
// Every helper here hits /api/dev, which sits behind `requireDev` on the
// server — applied once at the router, so a new endpoint cannot be reachable
// by forgetting a middleware. A SUPER_ADMIN calling any of these gets a 403.
//
// Named wrappers rather than raw paths for the usual reason, plus one specific
// to this surface: the mutating calls all take a `confirm` phrase that the
// server checks, and keeping them in one place makes it obvious which do. A
// helper without a `confirm` parameter is a read.
// ------------------------------------------------------------

export const devApi = {
  /// Cheapest possible proof that the caller holds the Developer permission.
  /// Used by the console shell to distinguish "not allowed" from "API down"
  /// before rendering thirty-five broken panels.
  whoami: (options) => api.get('/api/dev/whoami', options),

  // --- Overview (tool 35) ---
  overview: (options) => api.get('/api/dev/overview', options),
  registry: (options) => api.get('/api/dev/registry', options),

  // --- Monitoring (tools 1, 2, 3, 4, 20) ---
  health: (options) => api.get('/api/dev/health', options),
  metrics: (options) => api.get('/api/dev/metrics', options),
  errors: (params, options) => api.get('/api/dev/errors', { ...options, params }),
  /// Destroys diagnostic evidence, so the server demands the phrase "CLEAR".
  clearTelemetry: (target, confirm) => api.post('/api/dev/errors/clear', { target, confirm }),
  requests: (params, options) => api.get('/api/dev/requests', { ...options, params }),
  dependencies: (options) => api.get('/api/dev/dependencies', options),

  // --- Diagnostics (tools 5, 21, 25, 33) ---
  apiCatalog: (options) => api.get('/api/dev/api-catalog', options),
  performance: (params, options) => api.get('/api/dev/performance', { ...options, params }),
  performanceProbe: (iterations) => api.post('/api/dev/performance/probe', { iterations }),
  connections: (options) => api.get('/api/dev/connections', options),
  trace: (requestId, options) =>
    api.get(`/api/dev/trace/${encodeURIComponent(requestId)}`, options),

  // --- Users (tools 6, 7, 8) ---
  permissions: (options) => api.get('/api/dev/permissions', options),
  users: (params, options) => api.get('/api/dev/users', { ...options, params }),
  user: (id, options) => api.get(`/api/dev/users/${encodeURIComponent(id)}`, options),
  /// Read-only. No token is minted for the target account; the response is a
  /// computed description. Audited server-side.
  viewAs: (id, options) => api.get(`/api/dev/users/${encodeURIComponent(id)}/view-as`, options),

  // --- Reports (tools 9, 10, 32) ---
  tickets: (params, options) => api.get('/api/dev/tickets', { ...options, params }),
  ticket: (id, options) => api.get(`/api/dev/tickets/${encodeURIComponent(id)}`, options),
  audit: (params, options) => api.get('/api/dev/audit', { ...options, params }),
  auditFacets: (options) => api.get('/api/dev/audit/facets', options),
  timeline: (params, options) => api.get('/api/dev/timeline', { ...options, params }),

  // --- Notifications (tools 11, 12, 13) ---
  notifications: (params, options) => api.get('/api/dev/notifications', { ...options, params }),
  pushState: (options) => api.get('/api/dev/notifications/push-state', options),
  /// Sends a real notification. `confirm` is only required when targeting
  /// someone other than yourself, and the server is what enforces that.
  pushTest: (payload) => api.post('/api/dev/notifications/push-test', payload),
  notificationQueue: (options) => api.get('/api/dev/notifications/queue', options),
  pruneSubscriptions: (targets, confirm) =>
    api.post('/api/dev/notifications/queue/prune', { targets, confirm }),

  // --- Database (tools 14, 15, 29) ---
  dbDiagnostics: (options) => api.get('/api/dev/db/diagnostics', options),
  dbModels: (options) => api.get('/api/dev/db/models', options),
  dbRecords: (params, options) => api.get('/api/dev/db/records', { ...options, params }),
  orphans: (options) => api.get('/api/dev/orphans', options),

  // --- Configuration (tools 16, 17, 18, 19, 30) ---
  cache: (options) => api.get('/api/dev/cache', options),
  clearCache: (payload) => api.post('/api/dev/cache/clear', payload),
  flags: (options) => api.get('/api/dev/flags', options),
  createFlag: (payload) => api.post('/api/dev/flags', payload),
  updateFlag: (key, payload) => api.patch(`/api/dev/flags/${encodeURIComponent(key)}`, payload),
  /// The confirmation phrase is the flag's own key — a generic word would be
  /// copy-pasteable between flags.
  deleteFlag: (key, confirm) =>
    api.delete(`/api/dev/flags/${encodeURIComponent(key)}`, { body: { confirm } }),
  evaluateFlag: (key, subject) =>
    api.post(`/api/dev/flags/${encodeURIComponent(key)}/evaluate`, { subject }),
  environment: (options) => api.get('/api/dev/environment', options),
  deployment: (options) => api.get('/api/dev/deployment', options),
  systemConfig: (options) => api.get('/api/dev/system-config', options),

  // --- Testing (tools 26, 27, 28, 31) ---
  simulations: (options) => api.get('/api/dev/simulate', options),
  simulate: (workflow, input) => api.post('/api/dev/simulate', { workflow, input }),
  testData: (options) => api.get('/api/dev/test-data', options),
  generateTestData: (payload) => api.post('/api/dev/test-data', payload),
  /// Must be called before execute: the server recomputes the count and puts it
  /// in the phrase, so a stale preview cannot be confirmed.
  cleanupPreview: (payload) => api.post('/api/dev/cleanup/preview', payload),
  cleanupExecute: (payload) => api.post('/api/dev/cleanup/execute', payload),
  reconcile: (options) => api.get('/api/dev/reconcile', options),
  applyReconciliation: (confirm) => api.post('/api/dev/reconcile/apply', { confirm }),

  // --- Emergency (tool 34) ---
  emergency: (options) => api.get('/api/dev/emergency', options),
  setMaintenance: (payload) => api.post('/api/dev/emergency/maintenance', payload),
  setSignups: (payload) => api.post('/api/dev/emergency/signups', payload),
  revokeSessions: (confirm) => api.post('/api/dev/emergency/revoke-sessions', { confirm }),
};
