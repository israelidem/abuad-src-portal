/**
 * The request corpus for contract testing.
 *
 * Each entry describes one request to send to both backends. The corpus is
 * deliberately data rather than code: adding coverage should be a table edit, and
 * the gap between "endpoints that exist" and "endpoints with a fixture" should be
 * visible rather than inferred — `contract-test.mjs --coverage` reports it against
 * the generated inventory.
 *
 * ## Read-only by default, and why that is not timidity
 *
 * A contract test that files a ticket on every run pollutes the database it is
 * testing against, and after fifty runs the "ordinary data movement" the shape
 * comparison is designed to tolerate is data this tool created. Worse, several
 * mutating endpoints have side effects that are not rows: publishing an
 * announcement pushes a notification to every active student.
 *
 * So writes are opt-in (`--include-writes`) and every write fixture declares what
 * it leaves behind, so a run against anything other than a scratch database is a
 * deliberate act.
 *
 * ## Auth
 *
 * `auth` names which token to use, not a token. Tokens come from the environment
 * at run time (`CONTRACT_TOKEN_STUDENT` and friends), so no credential is ever
 * in this file, and an endpoint's *authorisation* behaviour is itself part of the
 * contract: sending a student token at an admin endpoint should produce 403 from
 * both backends, and a port that produced 200 would be a privilege escalation
 * that shape comparison alone would not notice.
 */

/** Token roles the corpus can request. Resolved from env by the runner. */
export const TOKEN_ROLES = ['none', 'student', 'staff', 'admin', 'superadmin', 'dev'];

/**
 * Placeholders substituted at run time.
 *
 * A contract test cannot hardcode a ticket id: the two backends may be pointed at
 * different databases, and even the same database changes. The runner discovers
 * real ids from list endpoints first and substitutes them, so a fixture says
 * "some ticket" rather than a UUID that will not exist tomorrow.
 */
export const PLACEHOLDERS = {
  ':ticketId': 'first id from GET /api/tickets',
  ':commentId': 'first comment id on that ticket',
  ':departmentId': 'first id from GET /api/departments',
  ':announcementId': 'first id from GET /api/announcements',
  ':userId': 'first id from GET /api/admin/users',
  ':pollId': 'first poll id from GET /api/announcements',
  ':ticketNumber': 'ticketNumber of the first public ticket',
  ':notificationId': 'first id from GET /api/notifications',
  ':flagKey': 'first key from GET /api/dev/flags',
  ':requestId': 'x-request-id captured from a discovery response',
};

/**
 * @typedef {object} Fixture
 * @property {string}  method
 * @property {string}  path        with `:placeholder` segments where needed
 * @property {string}  auth        one of TOKEN_ROLES
 * @property {object} [query]
 * @property {object} [body]
 * @property {boolean}[write]      true if it changes state; requires --include-writes
 * @property {string} [leaves]     what a write leaves behind. Required when write.
 * @property {string} [why]        why this fixture is shaped as it is, when not obvious
 */

/** @type {Fixture[]} */
export const CORPUS = [
  /* ---------------- root ---------------- */
  { method: 'GET', path: '/', auth: 'none' },
  {
    method: 'GET',
    path: '/health',
    auth: 'none',
    why:
      'Also the keep-alive target. Its 200/503 split on database reachability is ' +
      'contract: the GitHub cron and any uptime monitor read the status code.',
  },

  /* ---------------- auth ---------------- */
  {
    method: 'POST',
    path: '/api/auth/check-email',
    auth: 'none',
    body: { email: 'contract-probe@gmail.com' },
    why: 'Reveals domain policy by design, so the response shape is what clients render.',
  },
  { method: 'GET', path: '/api/auth/me', auth: 'student' },
  {
    method: 'GET',
    path: '/api/auth/me',
    auth: 'none',
    why:
      'The unauthenticated case is contract too. A port that returned 200 with a ' +
      'null profile instead of 401 would break every guard in the frontend.',
  },

  /* ---------------- tickets ---------------- */
  { method: 'GET', path: '/api/tickets', auth: 'none' },
  { method: 'GET', path: '/api/tickets', auth: 'student' },
  {
    method: 'GET',
    path: '/api/tickets',
    auth: 'staff',
    why:
      'Staff see private and anonymous submissions that a student does not, so the ' +
      'same path returns a different shape by role. Both must be recorded or the ' +
      'visibility rules are untested.',
  },
  { method: 'GET', path: '/api/tickets', auth: 'student', query: { mine: 'true' } },
  { method: 'GET', path: '/api/tickets', auth: 'none', query: { q: 'water' } },
  { method: 'GET', path: '/api/tickets', auth: 'none', query: { status: 'PENDING', limit: '5' } },
  { method: 'GET', path: '/api/tickets/stats', auth: 'none' },
  { method: 'GET', path: '/api/tickets/stats', auth: 'student', query: { mine: 'true' } },
  {
    method: 'GET',
    path: '/api/tickets/stats',
    auth: 'staff',
    why: 'Carries the Phase 0A.5 cache header. Cache-Control and Vary are compared exactly.',
  },
  { method: 'GET', path: '/api/tickets/:ticketId', auth: 'none' },
  { method: 'GET', path: '/api/tickets/:ticketId', auth: 'staff' },
  { method: 'GET', path: '/api/tickets/:ticketId/comments', auth: 'none' },
  {
    method: 'GET',
    path: '/api/tickets/:ticketId/comments',
    auth: 'staff',
    why: 'Internal staff notes are filtered in SQL by viewer role, so the body differs.',
  },
  { method: 'GET', path: '/api/tickets/:ticketId/timeline', auth: 'none' },
  { method: 'GET', path: '/api/tickets/track/:ticketNumber', auth: 'none' },
  {
    method: 'GET',
    path: '/api/tickets/track/SRC-999999',
    auth: 'none',
    why:
      'The uniform 404. This endpoint answers identically for "missing" and ' +
      '"private" because ticket numbers are sequential and enumerable. A port that ' +
      'distinguished them would create an enumeration oracle.',
  },
  {
    method: 'GET',
    path: '/api/tickets/00000000-0000-4000-8000-000000000000',
    auth: 'none',
    why: 'The 404 shape for a well-formed but absent id.',
  },
  {
    method: 'GET',
    path: '/api/tickets/not-a-uuid',
    auth: 'none',
    why:
      'Malformed input. Which of 400 and 404 comes back is contract — the frontend ' +
      'routes 404 to /404 and shows an error for 400.',
  },

  /* ---------------- departments ---------------- */
  {
    method: 'GET',
    path: '/api/departments',
    auth: 'none',
    why: 'Cached 60s private with Vary: Authorization. Header comparison matters here.',
  },
  { method: 'GET', path: '/api/departments', auth: 'staff' },
  { method: 'GET', path: '/api/departments/staff', auth: 'staff' },
  { method: 'GET', path: '/api/departments/:departmentId/staff', auth: 'staff' },
  {
    method: 'GET',
    path: '/api/departments/staff',
    auth: 'student',
    why: 'requireStaff must still refuse. 403 is the contract.',
  },

  /* ---------------- notifications ---------------- */
  {
    method: 'GET',
    path: '/api/notifications',
    auth: 'student',
    query: { limit: '8' },
    why:
      'The single highest-volume endpoint in the portal — the bell polls it once a ' +
      'minute per signed-in tab. Its shape is what the shared store parses.',
  },
  { method: 'GET', path: '/api/notifications', auth: 'student' },
  { method: 'GET', path: '/api/notifications/vapid-public-key', auth: 'none' },
  {
    method: 'GET',
    path: '/api/notifications',
    auth: 'none',
    why: '401 shape. The frontend signs out on a 401 from an authenticated read.',
  },

  /* ---------------- announcements ---------------- */
  {
    method: 'GET',
    path: '/api/announcements',
    auth: 'none',
    why: 'Cached 60s private (Phase 0A.5).',
  },
  { method: 'GET', path: '/api/announcements', auth: 'student' },
  {
    method: 'GET',
    path: '/api/announcements',
    auth: 'staff',
    query: { includeDrafts: 'true' },
    why: 'Drafts are staff-only, so the same path returns more rows and the same shape.',
  },

  /* ---------------- feedback ---------------- */
  { method: 'GET', path: '/api/feedback/mine', auth: 'student' },
  { method: 'GET', path: '/api/feedback/ratings/state', auth: 'student' },
  { method: 'GET', path: '/api/feedback/ratings/summary', auth: 'admin' },
  { method: 'GET', path: '/api/feedback/ratings/list', auth: 'admin', query: { limit: '5' } },
  { method: 'GET', path: '/api/feedback', auth: 'admin' },
  {
    method: 'GET',
    path: '/api/feedback',
    auth: 'student',
    why: 'requireAdmin must refuse. Reading other students\u2019 feedback is the escalation.',
  },

  /* ---------------- admin ---------------- */
  {
    method: 'GET',
    path: '/api/admin/maintenance',
    auth: 'none',
    why:
      'The only genuinely public, caller-identical endpoint in the API, and the one ' +
      'real edge-cache candidate. Its `public, max-age=30` is contract.',
  },
  { method: 'GET', path: '/api/admin/settings', auth: 'superadmin' },
  {
    method: 'GET',
    path: '/api/admin/settings',
    auth: 'admin',
    why: 'requireSuperAdmin. An ADMIN must not read portal settings.',
  },
  { method: 'GET', path: '/api/admin/users', auth: 'admin', query: { limit: '5' } },
  { method: 'GET', path: '/api/admin/analytics', auth: 'admin', query: { days: '30' } },
  { method: 'GET', path: '/api/admin/moderation', auth: 'admin' },
  { method: 'GET', path: '/api/admin/moderation/comments', auth: 'admin' },
  { method: 'GET', path: '/api/admin/moderation/words', auth: 'admin' },
  { method: 'GET', path: '/api/admin/moderation/comments/:commentId/history', auth: 'admin' },
  { method: 'GET', path: '/api/admin/audit', auth: 'admin', query: { limit: '5' } },
  {
    method: 'GET',
    path: '/api/admin/audit',
    auth: 'student',
    why: 'The audit trail is the one thing a compromised student account most wants.',
  },

  /* ---------------- dev ---------------- */
  { method: 'GET', path: '/api/dev/whoami', auth: 'dev' },
  {
    method: 'GET',
    path: '/api/dev/whoami',
    auth: 'superadmin',
    why:
      'The deliberate inversion: requireDev is the one guard a SUPER_ADMIN fails. ' +
      'A port that let a super admin into the console would silently widen the ' +
      'most privileged surface in the product. 403 is the contract.',
  },
  { method: 'GET', path: '/api/dev/registry', auth: 'dev' },
  { method: 'GET', path: '/api/dev/permissions', auth: 'dev' },
  { method: 'GET', path: '/api/dev/overview', auth: 'dev' },
  { method: 'GET', path: '/api/dev/health', auth: 'dev' },
  { method: 'GET', path: '/api/dev/db/models', auth: 'dev' },
  { method: 'GET', path: '/api/dev/db/diagnostics', auth: 'dev' },
  { method: 'GET', path: '/api/dev/connections', auth: 'dev' },
  { method: 'GET', path: '/api/dev/orphans', auth: 'dev' },
  { method: 'GET', path: '/api/dev/flags', auth: 'dev' },
  { method: 'GET', path: '/api/dev/audit/facets', auth: 'dev' },
  { method: 'GET', path: '/api/dev/users', auth: 'dev', query: { limit: '5' } },
  { method: 'GET', path: '/api/dev/tickets', auth: 'dev', query: { limit: '5' } },
  { method: 'GET', path: '/api/dev/notifications/push-state', auth: 'dev' },
  { method: 'GET', path: '/api/dev/system-config', auth: 'dev' },
  { method: 'GET', path: '/api/dev/api-catalog', auth: 'dev' },
  { method: 'GET', path: '/api/dev/dependencies', auth: 'dev' },
  { method: 'GET', path: '/api/dev/cache', auth: 'dev' },
  { method: 'GET', path: '/api/dev/environment', auth: 'dev' },
  { method: 'GET', path: '/api/dev/deployment', auth: 'dev' },
  { method: 'GET', path: '/api/dev/emergency', auth: 'dev' },
  { method: 'GET', path: '/api/dev/audit', auth: 'dev', query: { limit: '5' } },
  { method: 'GET', path: '/api/dev/timeline', auth: 'dev', query: { limit: '5' } },
  { method: 'GET', path: '/api/dev/notifications', auth: 'dev', query: { limit: '5' } },
  { method: 'GET', path: '/api/dev/notifications/queue', auth: 'dev' },
  { method: 'GET', path: '/api/dev/reconcile', auth: 'dev' },
  { method: 'GET', path: '/api/dev/simulate', auth: 'dev' },
  { method: 'GET', path: '/api/dev/test-data', auth: 'dev' },
  { method: 'GET', path: '/api/dev/tickets/:ticketId', auth: 'dev' },
  { method: 'GET', path: '/api/dev/users/:userId', auth: 'dev' },
  { method: 'GET', path: '/api/dev/users/:userId/view-as', auth: 'dev' },
  {
    method: 'GET',
    path: '/api/dev/db/records',
    auth: 'dev',
    query: { model: 'department', limit: '5' },
    why:
      'Reads an allow-listed model through devInspect. `department` is chosen ' +
      'deliberately: it holds no student data, so a recording of this response can ' +
      'be committed without redaction.',
  },

  /*
   * The five endpoints the audit classifies RED because they read per-process
   * state that has no Workers equivalent.
   *
   * Recorded precisely BECAUSE they are going to change. The Worker versions lose
   * fields — memory, CPU, load average, event-loop lag — and the operator has
   * approved removing them rather than reporting zeros. A recording made now is
   * what turns that into a reviewable, itemised diff at cutover instead of a
   * vague "the DEV console looks different".
   */
  { method: 'GET', path: '/api/dev/metrics', auth: 'dev' },
  { method: 'GET', path: '/api/dev/requests', auth: 'dev', query: { limit: '5' } },
  { method: 'GET', path: '/api/dev/errors', auth: 'dev', query: { limit: '5' } },
  { method: 'GET', path: '/api/dev/performance', auth: 'dev' },
  {
    method: 'GET',
    path: '/api/dev/trace/:requestId',
    auth: 'dev',
    why:
      'Joins the in-memory request ring, the error ring and an auditLog JSON-path ' +
      'filter. The request id comes from a preceding response in the same run, so ' +
      'this fixture only works when discovery captured one.',
  },
  { method: 'GET', path: '/api/dev/flags/:flagKey', auth: 'dev' },

  /* ---------------- client errors ---------------- */
  {
    method: 'POST',
    path: '/api/client-errors',
    auth: 'none',
    body: {
      message: 'contract probe',
      componentStack: 'at ContractProbe',
      url: '/contract-probe',
    },
    write: true,
    leaves: 'one entry in the in-memory error ring. No database row. Self-evicting.',
    why:
      'Included as a write because it is the only one whose side effect is bounded ' +
      'and non-durable — the ring holds 200 entries and rotates.',
  },

  /* ---------------- writes, opt-in ---------------- */
  {
    method: 'POST',
    path: '/api/uploads/signature',
    auth: 'student',
    body: { kind: 'ticket', anonymous: false },
    write: true,
    leaves:
      'Nothing. Pure signing, no row and no object. Marked as a write only because ' +
      'it consumes uploadLimiter budget.',
    why:
      'SUPERSEDED by /authorise and retained only so its 503 stays a recorded ' +
      'contract. Recording it is how the endpoint\u2019s eventual removal becomes a ' +
      'visible diff rather than an unexplained 404.',
  },
  {
    method: 'POST',
    path: '/api/uploads/authorise',
    auth: 'student',
    body: { kind: 'ticket', anonymous: false, sizeBytes: 12_345 },
    write: true,
    leaves:
      'Nothing. Issues a presigned PUT and creates no object — the URL expires ' +
      'unused. Marked as a write because it consumes uploadLimiter budget.',
    why:
      'The R2 replacement for /signature. Answers 503 until R2 is configured, and ' +
      'that 503 is the current contract: recording it now is how the cutover is ' +
      'verified to have changed it deliberately. `sizeBytes` is required and signed, ' +
      'which is what replaces Cloudinary\u2019s server-enforced max_bytes.',
  },
];

/**
 * Endpoints known to have no fixture, with the reason.
 *
 * Written down rather than left to `--coverage` to infer, because "not covered"
 * and "deliberately not covered" are different facts and only one of them is a
 * gap. Every entry here is either destructive, has an unbounded side effect, or
 * needs a fixture that does not exist yet.
 */
export const KNOWN_UNCOVERED = [
  /* ---- creates a durable identity ---- */
  {
    pattern: 'POST /api/auth/signup',
    reason: 'Creates a real auth user. Needs a scratch Supabase project, not a corpus entry.',
  },
  {
    pattern: 'POST /api/auth/resend-verification',
    reason: 'Sends mail. No sender configured, and probing it repeatedly is the abuse case.',
  },
  {
    pattern: 'POST /api/admin/users',
    reason: 'Same: mints an auth user through the admin API.',
  },
  {
    pattern: 'PATCH /api/auth/me',
    reason:
      'Rewrites the test account\u2019s own identity fields. Harmless but it mutates the ' +
      'account every other fixture authenticates with, so a failed run leaves the ' +
      'corpus authenticating as something it did not expect.',
  },

  /* ---- unbounded side effect ---- */
  {
    pattern: 'POST /api/announcements',
    reason:
      'Publishing pushes a notification to every active student. The single most ' +
      'consequential side effect in the API.',
  },
  {
    pattern: 'PATCH /api/announcements/:id',
    reason: 'Can trigger the same broadcast on a draft-to-published transition.',
  },
  {
    pattern: 'POST /api/dev/notifications/push-test',
    reason: 'Sends a real push to a real device.',
  },

  /* ---- writes student-visible content ---- */
  {
    pattern: 'POST /api/tickets',
    reason:
      'Files a real complaint on a public board. Fifty runs is fifty reports staff ' +
      'have to triage, and it inflates the very counters the shape comparison ' +
      'tolerates as "ordinary data movement".',
  },
  { pattern: 'POST /api/tickets/:id/comments', reason: 'Writes a comment other students can read.' },
  { pattern: 'PATCH /api/tickets/:id/comments/:commentId', reason: 'Edits published content.' },
  {
    pattern: 'POST /api/tickets/:id/comments/:commentId/flag',
    reason: 'Puts a real comment into the moderation queue for a human to review.',
  },
  { pattern: 'PATCH /api/tickets/:id/flag', reason: 'Flags a real ticket.' },
  { pattern: 'POST /api/tickets/:id/vote', reason: 'Changes a public tally.' },
  { pattern: 'POST /api/tickets/:id/rating', reason: 'Writes a rating, once per ticket per user.' },
  { pattern: 'POST /api/announcements/polls/:id/vote', reason: 'Changes a public tally.' },
  { pattern: 'POST /api/announcements/polls', reason: 'Creates student-visible content.' },
  { pattern: 'POST /api/feedback', reason: 'Writes into the staff feedback queue.' },
  { pattern: 'POST /api/feedback/ratings', reason: 'Writes a portal rating.' },
  {
    pattern: 'PATCH /api/feedback/:id',
    reason:
      'Triages a real feedback item and can notify its author. The status field is a ' +
      'small state machine, so a single request would cover one transition and imply ' +
      'coverage of the rest.',
  },

  /* ---- changes ticket state ---- */
  {
    pattern: 'PATCH /api/tickets/:id/status',
    reason:
      'Notifies the author and writes a timeline event. Also the one path with a ' +
      'status-transition state machine, which needs a purpose-built fixture set ' +
      'rather than a single request.',
  },
  { pattern: 'PATCH /api/tickets/:id/assign', reason: 'Notifies the assignee.' },
  { pattern: 'PATCH /api/tickets/:id/reopen', reason: 'Reopens closed work and notifies staff.' },
  { pattern: 'PATCH /api/tickets/:id', reason: 'Edits a real report inside its edit window.' },

  /* ---- privileged config ---- */
  {
    pattern: 'PATCH /api/admin/settings',
    reason:
      'Portal-wide config, and one of its fields can close registration. Needs a ' +
      'scratch database.',
  },
  {
    pattern: 'PATCH /api/admin/users/:id/role',
    reason:
      'Privilege change, and the one path that sets the transaction-local ' +
      'app.dev_override GUC. Must be verified in staging by hand \u2014 see risk R3.',
  },
  {
    pattern: 'PATCH /api/admin/users/:id/status',
    reason: 'Deactivating the wrong account locks a real person out.',
  },
  {
    pattern: 'POST /api/admin/tickets/:id/reveal',
    reason:
      'De-anonymises an anonymous report and writes an irreversible audit row. The ' +
      'audit entry is the point of the endpoint, so exercising it pollutes the trail ' +
      'that exists to be trustworthy.',
  },
  {
    pattern: 'POST /api/admin/moderation/comments/:id/decision',
    reason: 'Approves or rejects real content and notifies the author.',
  },
  { pattern: 'POST /api/admin/moderation/words', reason: 'Changes what the filter blocks portal-wide.' },
  { pattern: 'PATCH /api/admin/moderation/words/:id', reason: 'Same.' },
  { pattern: 'PATCH /api/announcements/polls/:id/close', reason: 'Ends a live poll.' },
  { pattern: 'POST /api/departments', reason: 'Departments are referenced by every ticket.' },
  { pattern: 'PATCH /api/departments/:id', reason: 'Same.' },
  { pattern: 'POST /api/departments/:id/staff', reason: 'Grants a staff assignment.' },

  /* ---- notification writes ---- */
  {
    pattern: 'PATCH /api/notifications/:id/read',
    reason:
      'Marks a real notification read, which is invisible to a diff but wrong: it ' +
      'consumes the unread state that other fixtures observe.',
  },
  { pattern: 'PATCH /api/notifications/read-all', reason: 'Same, for every notification at once.' },
  {
    pattern: 'POST /api/notifications/subscribe',
    reason: 'Registers a push endpoint. A fabricated one becomes a dead subscription to prune.',
  },

  /* ---- DEV tooling with side effects ---- */
  {
    pattern: 'POST /api/dev/emergency/*',
    reason:
      'Maintenance mode, session revocation, registration lockdown. Exercising these ' +
      'against a shared environment is an outage.',
  },
  { pattern: 'POST /api/dev/test-data', reason: 'Generates rows. Covered by tests/devTools.test.mjs.' },
  { pattern: 'POST /api/dev/cleanup/*', reason: 'Deletes rows.' },
  { pattern: 'POST /api/dev/reconcile*', reason: 'Rewrites counters.' },
  { pattern: 'POST /api/dev/cache/clear', reason: 'Invalidates live sessions for every user.' },
  {
    pattern: 'POST /api/dev/errors/clear',
    reason:
      'Empties the error ring, which is the data GET /api/dev/errors and ' +
      'GET /api/dev/trace/:requestId are recorded against.',
  },
  { pattern: 'POST /api/dev/notifications/queue/prune', reason: 'Deletes push subscriptions.' },
  { pattern: 'POST /api/dev/flags', reason: 'Creates a feature flag that then affects behaviour.' },
  { pattern: 'PATCH /api/dev/flags/:key', reason: 'Changes a live rollout.' },
  {
    pattern: 'POST /api/dev/flags/:key/evaluate',
    reason: 'Read-only in effect, but takes a body describing a hypothetical user. Add a fixture.',
  },
  {
    pattern: 'POST /api/dev/simulate',
    reason: 'Deliberately raises errors to test the handler. Pollutes the error ring.',
  },
  {
    pattern: 'POST /api/dev/performance/probe',
    reason:
      'Runs up to 20 timed database round trips. Safe, but it measures rather than ' +
      'returns a stable shape, and its numbers are the thing that differs by design.',
  },

  /* ---- destructive ---- */
  {
    pattern: 'DELETE *',
    reason: 'Destructive by definition. Needs seeded fixtures created by the run itself.',
  },

  /* ---- needs an object that does not exist yet ---- */
  {
    pattern: 'POST /api/uploads/confirm',
    reason:
      'Confirms a key that has actually been uploaded, so a fixture would have to ' +
      'perform a real PUT to R2 first. Covered instead by tests/r2Service.test.mjs, ' +
      'which exercises every branch — accepted image, PHP payload, oversize, empty, ' +
      'missing, unreachable — with an injected fetch and no bucket.',
  },
  {
    pattern: 'GET /api/attachments/*',
    reason:
      'Needs a stored R2 object to serve. There are none: Cloudinary was never ' +
      'configured, so every existing attachment is a legacy Supabase Storage path ' +
      'that this route does not handle. Becomes coverable once R2 is configured and ' +
      'the first upload lands, at which point the placeholder resolver can discover ' +
      'a key from a ticket\u2019s attachments.',
  },
];
