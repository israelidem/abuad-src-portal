# DEV Tools — the Developer Command Center

A developer-only console inside the ABUAD SRC Portal: 35 tools for diagnosing,
inspecting and, where necessary, correcting the running system.

- **Frontend:** `/dev` (Command Center) and `/dev/:toolId`
- **Backend:** everything under `/api/dev`
- **Who can reach it:** accounts holding the `DEV` role, and nobody else — **not
  Super Admins**

---

## Contents

1. [Access control](#1-access-control)
2. [What was reused rather than rebuilt](#2-what-was-reused-rather-than-rebuilt)
3. [The 35 tools](#3-the-35-tools)
4. [API reference](#4-api-reference)
5. [Backend changes](#5-backend-changes)
6. [Database changes](#6-database-changes)
7. [Security controls](#7-security-controls)
8. [Verification](#8-verification)
9. [Limitations](#9-limitations)
10. [Bugs found in use](#11-bugs-found-in-use-and-what-they-were)
11. [Adding a tool](#12-adding-a-tool)

---

## 1. Access control

### The rule

`DEV` only. A Super Admin is refused with `403`.

This is the one place in the portal where the rank hierarchy does **not** apply.
Every other permission list in `backend/src/config/roles.js` follows "a higher
rank holds everything a lower one does", and `DEV_ROLES` deliberately stops short
of including `SUPER_ADMIN`.

The reason is that the two answer different questions. `requireSuperAdmin` asks
*may this account run the council's portal*. `requireDev` asks *is this account
the maintainer of the software*. The console exposes the environment manifest,
raw request and error telemetry, a database record viewer, the unfiltered audit
stream and portal-wide emergency switches. If the accounts the portal is
administered **by** could reach those, granting the Developer permission would
mean nothing.

Anyone reading `roles.js` and noticing `SUPER_ADMIN` missing from that one list
will be tempted to add it as a consistency fix. `tests/devTools.test.mjs` asserts
its absence for that reason.

### Where it is enforced

| Layer | Mechanism | What it actually does |
| --- | --- | --- |
| **API (the control)** | `router.use(requireAuth, requireDev)` in `backend/src/routes/dev/index.js` | Runs before every handler under `/api/dev`, including handlers added later |
| Route guard | `RequireDev` in `frontend/src/components/RouteGuards.jsx` | Redirects a non-DEV account to `/403` |
| Navigation | `access: 'dev'` in `frontend/src/components/Layout.jsx` | Hides the link from accounts the API would refuse |
| Console shell | `GET /api/dev/whoami` on mount | Distinguishes "not allowed" from "API down" before rendering 35 panels |
| Database | RLS enabled, zero policies, no grants to `anon`/`authenticated` on both new tables | A leaked anon key reaches nothing |

**Only the first row is a security control.** The other four are user experience.
Deleting the client guard yields a console full of 403s, not access.

### Why the guard is mounted once

`router.use` with no path, applied before any sub-router is mounted. That makes
"every DEV endpoint is protected" a property of the router rather than a promise
to grep carefully.

The alternative — repeating `requireAuth, requireDev` on each of ~60 endpoints —
has a known failure mode in this codebase. The audit that produced
`config/roles.js` found the role hierarchy written out in seven files with one
missed, and `adminRoutes.js` observes that "a rule enforced in only one endpoint
is not enforced at all". With 60 endpoints across nine files, the one that gets
forgotten is by definition the one nobody is looking at.

`tests/devTools.test.mjs` walks the mounted middleware stack and asserts that
`requireAuth` and `requireDev` are the first two layers and that no route is
registered before them.

### Rejection behaviour

- No session → `401 Authentication required.`
- Signed in, not DEV → `403 You do not have permission to perform this action.`

The 403 wording is identical to every other role guard. A distinct message
("developer only") would confirm to a probing admin both that the surface exists
and what it is. Every rejection is written to the security log as
`dev_console_denied` with the request id, path, user id and role — an ADMIN or
SUPER_ADMIN hitting `/api/dev` is not a typo, since the UI never links there for
them.

---

## 2. What was reused rather than rebuilt

The brief asked for no duplication. What already existed and is reused as-is:

| Capability | Existing implementation | How the console uses it |
| --- | --- | --- |
| Audit logging | `services/auditService.js`, `audit_logs` | Every DEV mutation calls `recordAudit`. No parallel log. |
| Role hierarchy | `config/roles.js` | `DEV_ROLES` is `atLeast('DEV')`; the permission matrix is derived from the same lists the middleware imports |
| Settings | `config/settingsRegistry.js`, `services/settingsService.js` | Read by the System Configuration Inspector; written only by Emergency Controls, through `updateSettings` |
| Session cache | `services/authCache.js` | Inspected and cleared by the Cache Manager; `invalidateAllSessions` powers session revocation |
| Moderation | `services/moderationService.js`, `lib/textModeration.js` | The Workflow Simulator calls `evaluateComment` — the real filter including the admin word list |
| Signup policy | `services/registrationPolicy.js`, `services/domainPolicy.js` | The simulator calls the real `checkSignupAllowed` and `checkEmailDomain` |
| Ticket rules | `services/ticketService.js` | Visibility and SLA simulations call `canViewTicket`, `canCommentOnTicket`, `calculateDueDate`, `assertValidTransition` |
| Web Push | `services/pushService.js` | The Push Tester calls `sendToUser` |
| Rate limiting | `middleware/rateLimiter.js` | `adminWriteLimiter` is reused for DEV writes; no new budget invented |
| Request ids | `middleware/requestContext.js` | Already existed; now also feeds the telemetry rings and is stored on audit rows |
| Validation | `middleware/validate.js` + Zod | Every DEV write body |
| Toasts, spinners, skeletons | `context/ToastContext.jsx`, `components/Spinner.jsx` | Reused directly |

**Deliberately not reused:** `GET /api/admin/audit` stays exactly as it was.
`GET /api/dev/audit` is a separate endpoint because the existing filters are all
exact-match and cannot express "what changed on Tuesday afternoon". No behaviour
of the super-admin view changed.

**New UI primitives, and why:** `components/dev/DevUI.jsx` is separate from the
portal's components because it renders machine output — uuids, ISO timestamps,
byte counts, stack traces — which needs a monospace column that does not wrap
mid-identifier and a table that scrolls rather than reflows. Same Tailwind
tokens, same forest-green accent, same dark-mode conventions; different
primitives. Forcing this through `TicketCard` would mean a worse ticket card and
a worse console.

---

## 3. The 35 tools

Numbering follows the specification. `Kind` is enforced: the registry refuses to
validate if a tool marked as writing is not also audited and confirmed, and the
UI renders its badge from the same field.

### Overview

| # | Tool | Kind | Purpose |
| --- | --- | --- | --- |
| 35 | **DEV Command Center** | read | Alerts, runtime state, portal workload, recent failures, and the full tool index. One request. Polls every 15s. |

Alert rules live server-side in `routes/dev/overview.js` so the console cannot
show a green header while the API believes something is wrong. The page also
diffs its own tool registry against the server's and reports any drift — see
[§12](#12-adding-a-tool).

### Monitoring

| # | Tool | Kind | Purpose |
| --- | --- | --- | --- |
| 1 | **System Health Dashboard** | read | Per-subsystem status: process, database, settings read, attachment storage, Web Push, moderation filter, session cache. Plus event-loop lag. |
| 2 | **System Metrics** | read | Memory (RSS, heap, external), CPU, host load, uptime, handle counts, traffic counters, cache sizes, exact row counts. |
| 3 | **Global Error Logs** | **mutate** | Every 5xx *and* every browser crash, with the real message and stack — the text production responses replace with "an unexpected error occurred". Filterable by origin. Clearing requires `CLEAR`. |
| 4 | **API Request Inspector** | read | The access log, queryable: request id, method, path, status, duration, caller role, IP bucket. |
| 20 | **Dependency Health Monitor** | read | Live probes: Postgres round trip, Supabase Auth admin call, Cloudinary `/ping`, Web Push configuration, uncached settings read. Plus installed versions. |

Tool 1 is deliberately separate from the public `GET /health`, which must stay a
single cheap query for the keep-alive workflow.

Tool 3 shows browser crashes alongside server errors. The error boundary told
users "this has been logged" and then only called `console.error`, so a blank page
on a student's phone left no trace anywhere a maintainer could read. It now posts
to `POST /api/client-errors` — open to any visitor, because a crash on the login
page is exactly the kind that would otherwise never be reported, and rate-limited
to 20 per 10 minutes by IP because a component that throws on every render would
otherwise report continuously. Entries are labelled `browser` and are user-supplied,
so they are a report rather than evidence.

### Users

| # | Tool | Kind | Purpose |
| --- | --- | --- | --- |
| 6 | **User Impersonation / View-As** | read | What an account can see and do — computed, never assumed. |
| 7 | **Permission Inspector** | read | The full role × capability matrix, derived from the live role lists. |
| 8 | **User Account Inspector** | read | One account: profile, activity counts, devices, moderation history, recent audit actions, recent reports. |

**Tool 6 is read-only in a structural sense, not by convention.** No token or
session is ever minted for the target account. The endpoint returns a
*description*: the target's role, which capabilities that role satisfies, what
their navigation would show, and counts of the data they can actually reach —
including a recomputation of the real board-visibility predicate, so "the student
says they cannot see their ticket" is answerable.

Two reasons it is not a session switcher:

1. **It would grant.** A DEV inside a SUPER_ADMIN's session would be
   indistinguishable to every downstream check — including account management,
   where DEV and SUPER_ADMIN deliberately have different powers. "Impersonation
   must not silently grant broader privileges" is only true if no privilege is
   transferred at all.
2. **It would be unattributable.** Actions in a minted session are recorded
   against the impersonated account, so the audit trail confidently names the
   wrong person.

Each use writes `dev.view_as`. Reads are not normally audited here; the exception
follows the precedent of the anonymous-author reveal, which is also "only" a read
and is audited because of what is being read.

Tool 8 shows the matric number; tool 15 does not. That is deliberate — a targeted
lookup of one named person is the exposure an admin already has in User
Management, whereas a pageable list of every matric number in the university is a
different thing.

### Reports

| # | Tool | Kind | Purpose |
| --- | --- | --- | --- |
| 9 | **Report Inspector** | read | One ticket in full: events, the whole comment thread with moderation state, attachments, votes, rating, SLA derivation. Accepts a uuid or `SRC-000142`. |
| 10 | **Audit Log Explorer** | read | The trail with a date range and text search, plus facets (which actions and actors exist). |
| 32 | **Event Timeline** | read | Ticket events, audit rows, moderation decisions and notifications merged on one clock, filterable by ticket, user, and window. |

**Anonymity is preserved.** An anonymous ticket returns `author: null` and the
comment thread inherits it, exactly as the public board and the moderation queue
behave. The panel says so and points at the existing audited reveal action rather
than duplicating it. This screen is not a second, silent route to a student's
identity.

### Notifications

| # | Tool | Kind | Purpose |
| --- | --- | --- | --- |
| 11 | **Notification Inspector** | read | Which notifications exist, for whom, read or unread, by type. Titles only. |
| 12 | **Push Notification Tester** | **mutate** | Sends a real Web Push and reports per-subscription results. |
| 13 | **Notification Queue Manager** | **mutate** | Unread backlog and undeliverable subscriptions. Pruning requires `PRUNE`. |

Tool 12 defaults to your own account. Targeting anyone else requires the typed
phrase `SEND TO USER`, enforced by the endpoint — a notification arriving on a
student's phone at 2am is a real cost borne by a real person. The in-app
notification row is **not** created by default; the thing being tested is push.

It reports the outcome **per device**, with the push service's own status code and
the host that accepted it. A count alone cannot distinguish "FCM took the message
and the phone is dozing" from "Mozilla rejected it", which is precisely the
ambiguity that makes an accepted-but-never-displayed push impossible to chase.
Messages are now sent with `urgency: 'high'` and a one-hour TTL: at the default
urgency, FCM and APNs are entitled to hold a message until the device next wakes,
which produced exactly the reported symptom — the in-app bell updating immediately
while the system notification never appeared. Everything this portal pushes is a
direct response to something the user is involved in, so `high` is the honest
classification rather than an attempt to game delivery. The panel also lists what
to check when a push is accepted and nothing arrives, since the remaining causes
(Focus Assist, Do Not Disturb, revoked browser permission, iOS requiring the site
be added to the Home Screen) are all invisible to the server.

Tool 13 is honest about there being no broker. The portal writes the notification
row and fires push inline (`services/pushService.js`), so there is no queue depth
to report and the response says so. What it manages instead is the state that
actually accumulates: the unread backlog, and subscriptions that can never
receive again.

### Database

| # | Tool | Kind | Purpose |
| --- | --- | --- | --- |
| 14 | **Database Diagnostics** | read | Nine independent probes: connectivity, table sizes and row estimates, unused indexes, connections, slowest statements, sequences, enum labels, RLS state, schema drift. |
| 15 | **Database Record Viewer** | read | Browse 23 tables through a per-table column allow-list. |
| 29 | **Orphaned Data Detector** | read | Eight checks for rows whose owner is gone, or was never there. |

**No SQL is accepted from any client, anywhere.** Tool 15 works from
`READABLE_MODELS` in `services/devInspect.js`: a column not declared there cannot
be selected, sorted or searched by any request, however constructed. Tool 14 and
29 are fixed queries. The brief's "do not introduce unrestricted production SQL
execution" is met by there being no mechanism for it, not by filtering one.

Deliberately **not** readable, each with a note shown in the UI so the omission
reads as a decision:

| Withheld | Why |
| --- | --- |
| `tickets.author_id` | The anonymity link. Exactly one audited path exists to it. |
| `tickets.description`, `ticket_comments.body` | Report text and student speech |
| `profiles.matric_number` (in bulk) | Identifies a real student; the other half of de-anonymisation |
| `push_subscriptions.endpoint/p256dh/auth` | An endpoint is a live capability URL for a device |
| `app_settings.allowed_domains/blocked_domains` | Publishing the policy hands out the shape of an acceptable account |
| `audit_logs.metadata` (in the bulk viewer) | Reveal entries name a student |

Tool 14's probes are independent, so a database without `pg_stat_statements`
shows one "unavailable" card and eight working ones. Row counts are the
statistics collector's estimates, not `COUNT(*)` — an exact count of every table
on page load is a full scan of the database.

Tool 29 **detects and never deletes.** Orphan checks are heuristic and a false
positive is likely; a tool that both decides a row is garbage and removes it
gives the mistake nowhere to be caught. Removal is tool 27's job.

### PWA / Client

| # | Tool | Kind | Purpose |
| --- | --- | --- | --- |
| 22 | **Device & Browser Diagnostics** | client | Viewport vs screen, capabilities, permissions, network information, storage quota. |
| 23 | **Service Worker Manager** | client | Registration state, the three worker slots, force update, activate a waiting worker, unregister. |
| 24 | **Client Cache Diagnostics** | client | Cache Storage buckets, localStorage/sessionStorage keys and sizes, IndexedDB, quota. Targeted clearing. |

These describe the browser you are reading them in and cannot affect the server
or another user. Each panel says so, because "clear caches" on a developer
console otherwise reads as portal-wide.

Tool 24 shows **key names and sizes, never values**. The Supabase session lives
in localStorage on this origin, and a diagnostics screen printing it would put a
live token on your screen and in any screenshot of it.

Clearing storage signs you out of this browser and the confirmation says so; it
requires `CLEAR STORAGE`.

### Testing

| # | Tool | Kind | Purpose |
| --- | --- | --- | --- |
| 26 | **Test Data Generator** | **mutate** | Create marked, registered test tickets, comments and notifications. |
| 27 | **Safe Data Cleanup** | **mutate** | Remove only what it can prove is disposable. Preview mandatory. |
| 28 | **Reconciliation Tool** | **mutate** | Find and repair drift in denormalised counters. |
| 31 | **Workflow Simulator** | read | Dry-run five real policies with no writes at all. |

#### 26 + 27 are only safe as a pair

The obvious cleanup tool matches on content: delete tickets whose description
contains "test". That works until the afternoon a student files a real report
about a failed test, and then a data-loss incident is indistinguishable from the
tool working as designed.

So nothing is inferred. Every generated row is registered in
`dev_test_data_marks`, and cleanup deletes a ticket, comment or notification
**only** if a mark exists for it. The mark is the authority; content is never
consulted. A cleanup bug therefore leaves test data behind — untidy — rather than
removing real data, which is not recoverable.

Generated rows are also constrained: authored by you (not a random student),
`isPublic: false` on tickets so they never appear on the public board, no
department so they never enter a real desk's queue, comments `isInternal` and
only ever on a generated ticket, and prefixed `[DEV TEST]` so they are obvious
wherever they surface. The row and its mark are written in one transaction — if
they could diverge, a crash between them would leave an unmarked test row, which
is a row cleanup can never remove precisely because cleanup refuses to guess.

In production, generating requires typing `production`. Not forbidden —
reproducing a production-only bug sometimes needs it, and a tool that refuses
outright gets worked around with a psql session, which leaves no marks and
therefore cannot be cleaned up.

Cleanup's four categories, each argued individually:

| Category | Destructive | Argument |
| --- | --- | --- |
| Generated test data | yes | Identified by registration, never by content |
| Stale test-data receipts | no | Deletes only the receipt; without it the preview overstates what cleanup will remove |
| Read notifications > 90 days | yes | Only rows the recipient has already read. **Unread notifications are never removed at any age.** |
| Push subscriptions with no owner | yes | The owning profile is gone, so nothing can ever be delivered |

**The confirmation phrase contains the row count.** `preview` returns
`DELETE <n>`; `execute` recomputes `n` immediately before deleting and refuses a
mismatch. This closes a specific accident: a developer previews a cleanup showing
4 rows, is interrupted, and confirms twenty minutes later after real data has
aged past a retention threshold. A phrase of "DELETE" would sail through;
`DELETE 4` does not match `DELETE 1207`.

#### 28 repairs counters, and refuses to invent one

`tickets.upvote_count`, `tickets.comment_count` and `poll_options.vote_count` are
trigger-maintained so the board can sort without a join. A bulk change made
outside the application, a restore, or a trigger dropped during a migration
leaves a number that no longer matches — and because the board *sorts* on
`upvote_count`, drift there silently changes what students see first.

Every repair statement recomputes a counter from the rows it summarises. There is
no input, so the worst outcome of a bug is a counter being set to the correct
value twice.

`tickets.resolved_at` is reported and **not** repaired. The obvious fix — set it
from `updated_at` — invents a resolution time that was never measured, and every
SLA figure derived from it then becomes fiction presented as data. Reporting it
and leaving the decision to a person is the honest behaviour.

#### 31 calls the real code

Five workflows: registration policy, the comment moderation filter, SLA due
dates, ticket visibility for a named account, and status transitions. Each calls
the same function the request path calls — including the admin-managed word list
from the database, so the simulator cannot clear text the live filter blocks.
Nothing is created: no account, ticket, comment or notification.

### Configuration

| # | Tool | Kind | Purpose |
| --- | --- | --- | --- |
| 16 | **Cache Manager** | **mutate** | The three caches, why each exists, what invalidates it, and what clearing costs. |
| 17 | **Feature Flag Manager** | **mutate** | Create, roll out, evaluate and retire runtime flags. |
| 18 | **Environment Inspector** | read | Which configuration is present. |
| 19 | **Deployment / Version Information** | read | What is actually running. |
| 30 | **System Configuration Inspector** | read | Every setting, what enforces it, and registry↔database drift. |

#### 18 never returns a secret value

Not truncated, not hashed, not fingerprinted, not reported by length. Presence
only, with the non-secret values (`NODE_ENV`, `PORT`, `LOG_LEVEL`,
`ALLOWED_ORIGINS`, `SUPABASE_URL`, `VAPID_SUBJECT`, `CLOUDINARY_CLOUD_NAME`,
`CLOUDINARY_FOLDER`) shown in full.

The tempting compromises are all oracles:

- *First four characters* identifies which key is deployed — exactly what someone
  holding a candidate wants to confirm.
- *Truncated hash* lets somebody who has **guessed** a value verify it offline, at
  no cost, with no rate limit and no log entry.
- *Length* distinguishes a service-role key from an anon key, and a real key from
  a placeholder.

None of those is worth anything to the person this console is for; `configured:
true` answers the real question completely.

It works from a **manifest**, not a filter over `process.env`. A name-pattern
filter fails open: a variable added later with an unrecognised name — `SENTRY_DSN`,
`SMTP_URL`, `TWILIO_AUTH` — would appear in full. An allow-list fails closed, the
same reasoning as `toPublicSettings` in the settings registry. Undeclared
variables are reported **by name only**, which is the panel that earns the
allow-list.

The anon key and the Cloudinary API key are public by design and are withheld
anyway: there is no reason a diagnostics page needs to hand out a working
credential, even a low-privilege one.

#### 17 is deliberately a narrow flag system

Enabled/disabled, a rollout percentage, a description. No targeting rules, no
segments, no expression language — each of those is a small evaluation engine
whose behaviour has to be reasoned about during an incident, which is the
opposite of what a kill switch is for.

Evaluation order is the contract:

1. Unknown flag → **off**. A typo cannot enable anything.
2. Disabled → **off**, whatever the percentage. The master switch is the
   emergency control, so it cannot be partially true.
3. 100% → on.
4. Enabled but 0% → off, with wording that says how to release it.
5. No subject → off. A percentage rollout needs somebody to bucket.
6. Otherwise `bucket < percentage`.

Buckets are `sha256(flagKey + ':' + subjectId) % 100`. The **subject** is in the
hash so a user gets the same answer on every request — a coin flip per request
would show them the new editor on one page load and the old one on the next,
making any bug report unreproducible. The **flag key** is in the hash so two
flags at 10% do not select the same 10% of users; without it the same small group
would be the test population for everything. SHA-256 rather than a cheap string
hash for distribution, not strength: a `charCodeAt` sum clusters badly on
sequential UUIDs, and a rollout that is 10% by arithmetic and 30% in practice is
worse than no rollout control.

Deleting a flag requires typing **the flag's own key** — a generic "DELETE" is
copy-pasteable between flags.

#### 30 is read-only, and the drift check is the point

The registry (`config/settingsRegistry.js`) exists because each setting used to
be described in five places, and during Phase 5 two of them drifted: the portal
quietly served defaults — registration open, the domain allow-list ignored — with
nothing in the logs. This panel compares the registry's key list against the
columns the settings row actually has, so the disagreement is visible **before**
it causes a symptom.

Editing settings stays on the super-admin Portal Settings screen. Adding a third
place that writes `app_settings` would mean three code paths enforcing the
don't-lock-everyone-out rules that `adminRoutes.js` currently enforces once.

### Diagnostics

| # | Tool | Kind | Purpose |
| --- | --- | --- | --- |
| 5 | **API Tester** | client | Call any endpoint with your own session and read the raw response. |
| 21 | **Performance Profiler** | read | Per-route p50/p95/p99, slowest requests, event-loop lag, on-demand latency probe. |
| 25 | **Real-Time Connection Monitor** | read | Database pool state, plus your browser's measured round trip. |
| 33 | **Request / Trace ID Search** | read | Everything recorded under one request id. |

#### 5 runs in the browser, and that is the security decision

The natural design is `POST /api/dev/api-test` with a URL in the body, and the
server performs the request. That endpoint is a **server-side request forger**:
it makes arbitrary requests from inside the deployment's network, where the cloud
metadata service, the database and every internal host are reachable.
"Restrict it to our own paths" becomes a URL-parsing exercise, and URL parsing is
a source of bypasses rather than a defence.

So requests are issued from the browser with the developer's own token. Nothing
is lost — the caller already holds a token with exactly these privileges — and
the SSRF surface never exists. The server's only contribution is
`GET /api/dev/api-catalog`, which is static data. Non-GET methods require
confirmation; unchecking "send my access token" is the quickest way to verify a
route is actually protected.

#### 21 sorts by p95, not mean

An endpoint that is usually fast and occasionally terrible is the one users
complain about, and a mean hides it. Routes are normalised — `/api/tickets/:id`
is one bucket, not one per ticket — with UUIDs, `SRC-` numbers and numeric ids
recognised, and a cap on distinct buckets so a scanner hitting random paths
cannot create unbounded ones.

Event-loop lag is the number that explains "slow, but the database is fine".
`sampling: false` is reported explicitly, so 0ms on an unsampled loop is never
presented as health.

#### 25 does not pretend to count sockets

The portal holds no long-lived connections: the bell polls, and push is a
one-shot HTTP call to the browser vendor. There is no persistent connection count
to report and the panel says so. What it reports instead is the database pool —
including `idle in transaction`, which is what a leaked Prisma transaction looks
like from the database side and is invisible from the API — plus a live latency
sparkline measured in your browser against `/health`.

#### 33 closes the loop the request id was created for

`requestContext` puts an id on every request and returns it in `X-Request-Id`;
the error handler includes it in the JSON body, so a student can read it off an
error toast. Until now that id led to a log line and nothing else. This assembles
the access record and error (in-process) plus every audit row written while
handling it (in the database) — which required `recordAudit` to start storing the
id. The two halves have different lifetimes and the response states both.

### Emergency Controls

| # | Tool | Kind | Purpose |
| --- | --- | --- | --- |
| 34 | **Emergency Controls** | **mutate** | Maintenance mode, registration, session revocation. |

Three switches, each with a direction-specific typed phrase verified by the
server, each audited **before** it takes effect.

| Action | Phrase | Effect | Reversible |
| --- | --- | --- | --- |
| Maintenance on | `ENABLE MAINTENANCE` | Students read but cannot submit or comment; staff unaffected; banner on every page including sign-in | Immediately |
| Maintenance off | `DISABLE MAINTENANCE` | Submissions reopen | Immediately |
| Close registration | `CLOSE REGISTRATION` | `POST /api/auth/signup` returns 403; sign-in and existing accounts untouched | Immediately |
| Open registration | `OPEN REGISTRATION` | New accounts allowed again | Immediately |
| Revoke sessions | `REVOKE ALL SESSIONS` | Every session re-verifies on its next request | Nothing to reverse |

Only these three, deliberately. Putting everything on an emergency panel makes it
a second admin screen with worse guardrails, and it means two code paths
enforcing the same lock-out protections. Everything else stays on Portal
Settings.

Phrases are direction-specific so a request body captured from one endpoint
cannot trigger a different one. The panel's consequence text is served by the API
rather than written into the UI, so the wording cannot drift from the behaviour.

**Session revocation is not a sign-out**, and the response says so. It clears the
6-second resolved-session cache, forcing the next request to re-verify the token
and re-read the profile. A valid token stays valid; Supabase refresh tokens are
untouched. Its purpose is forcing authorisation state to be re-read immediately —
after a restore, or when a privileged session is suspected compromised. The honest
way to end a session is to deactivate the account, which `resolveSession` refuses
at 403 on the very next request, and that remains an audited admin action.

---

## 4. API reference

All under `/api/dev`, all behind `requireAuth, requireDev`. Writes additionally
carry `adminWriteLimiter` (100 per 5 minutes, keyed by identity).

### Reads

```
GET  /whoami                            proof of access; returns id, role, request id
GET  /overview                          command centre payload (tool 35)
GET  /registry                          the 35-tool catalog + self-check

GET  /health                            per-subsystem health (tool 1)
GET  /metrics                           process, host, traffic, caches, row counts (2)
GET  /errors                            ?status &path &requestId &search &limit (3)
GET  /requests                          ?method &status &statusClass &path &userId
                                        &minDurationMs &limit (4)
GET  /api-catalog                        endpoint presets for the tester (5)
GET  /dependencies                      live external probes (20)
GET  /performance                       ?limit — per-route percentiles (21)
GET  /connections                       database pool + transport model (25)
GET  /trace/:requestId                  access record + errors + audit rows (33)

GET  /permissions                       role × capability matrix (7)
GET  /users                             ?search &role &isActive &page &limit (8)
GET  /users/:id                         one account in full (8)
GET  /users/:id/view-as                 computed capability view — AUDITED (6)

GET  /tickets                           ?search &status &flagged &anonymous (9)
GET  /tickets/:idOrNumber               one report in full (9)
GET  /audit                             ?action &entityType &entityId &actorId
                                        &from &to &search &page &limit (10)
GET  /audit/facets                      distinct actions, types, top actors (10)
GET  /timeline                          ?ticketId &userId &hours &limit (32)

GET  /notifications                     ?userId &type &isRead &page &limit (11)
GET  /notifications/push-state          configuration + your devices (12)
GET  /notifications/queue               backlog + prunable subscriptions (13)

GET  /db/diagnostics                    nine independent probes (14)
GET  /db/models                         readable tables + column allow-list (15)
GET  /db/records                        ?model &page &limit &search &orderBy
                                        &direction (15)
GET  /orphans                           eight orphan checks (29)

GET  /cache                             cache inventory + invalidation rules (16)
GET  /flags                             all flags + evaluation rules (17)
GET  /flags/:key                        one flag (17)
GET  /environment                       presence-only manifest (18)
GET  /deployment                        version, commit, runtime (19)
GET  /system-config                     settings + enforcedBy + drift (30)

GET  /simulate                          workflow catalog + live settings (31)
GET  /test-data                         inventory by batch + rules (26)
GET  /reconcile                         counter drift report (28)
GET  /emergency                         state, phrases, consequences (34)
```

### Writes

Every one is audited. `confirm` is verified server-side.

| Endpoint | `confirm` | Audit action |
| --- | --- | --- |
| `POST /errors/clear` | `CLEAR` | `dev.telemetry_cleared` |
| `POST /performance/probe` | — (read-only work) | — |
| `POST /notifications/push-test` | `SEND TO USER` when targeting another account | `dev.push_test` |
| `POST /notifications/queue/prune` | `PRUNE` | `dev.push_subscriptions_pruned` |
| `POST /cache/clear` | `CLEAR SESSIONS` for a full session flush | `dev.cache_cleared` |
| `POST /flags` | — | `dev.flag_created` |
| `PATCH /flags/:key` | — | `dev.flag_updated` |
| `DELETE /flags/:key` | the flag key | `dev.flag_deleted` |
| `POST /flags/:key/evaluate` | — (read-only) | — |
| `POST /simulate` | — (read-only) | — |
| `POST /test-data` | `production` in production | `dev.test_data_generated` |
| `POST /cleanup/preview` | — (read-only) | — |
| `POST /cleanup/execute` | `DELETE <count>` | `dev.cleanup_executed` |
| `POST /reconcile/apply` | `RECONCILE` | `dev.reconciliation_applied` |
| `POST /emergency/maintenance` | `ENABLE`/`DISABLE MAINTENANCE` | `dev.emergency_maintenance` |
| `POST /emergency/signups` | `CLOSE`/`OPEN REGISTRATION` | `dev.emergency_signups` |
| `POST /emergency/revoke-sessions` | `REVOKE ALL SESSIONS` | `dev.emergency_sessions_revoked` |

Some read-only operations are POSTs. `POST /simulate` and
`POST /flags/:key/evaluate` take email addresses, comment text and user ids,
which must not end up in a query string and therefore in the access log —
`requestContext` strips query strings for exactly that reason, and a tool should
not need the log to make an exception. `POST /performance/probe` performs real
repeated work that a browser prefetch should not be able to trigger.

---

## 5. Backend changes

### New files

| File | Purpose |
| --- | --- |
| `src/config/devTools.js` | The 35-tool registry, categories, and `validateRegistry()` |
| `src/services/devTelemetry.js` | Bounded request/error/latency rings, route normalisation, event-loop sampler |
| `src/services/devGuards.js` | Typed confirmation, `safeJson` redaction, pagination clamps, optional-table detection |
| `src/services/devInspect.js` | `READABLE_MODELS` allow-list, capability matrix, view-as, account detail |
| `src/services/devDiagnostics.js` | Database probes, orphan checks, drift detection and repair |
| `src/services/devEnvironment.js` | Environment manifest, deployment info, dependency probes, process metrics |
| `src/services/devDataTools.js` | Generator, cleanup categories, workflow simulator |
| `src/services/featureFlagService.js` | Flag CRUD and stable bucketing |
| `src/routes/dev/index.js` | The authorisation boundary and sub-router mounting |
| `src/routes/dev/{overview,monitoring,users,reports,notifications,database,configuration,dataTools,emergency}.js` | Endpoints |
| `tests/devTools.test.mjs` | 76 assertions on the boundary, registry, redaction and telemetry |
| `scripts/verify-dev-access.mjs` | Live HTTP check that the surface is closed |
| `scripts/verify-dev-roles.mjs` | Live HTTP check of the full role matrix, without writing anything |
| `prisma/sql/13_dev_tools.sql` | `feature_flags`, `dev_test_data_marks` |

### Modified files

| File | Change | Compatibility |
| --- | --- | --- |
| `src/config/roles.js` | Added `DEV_ROLES` (`atLeast('DEV')`) and `hasDevAccess` | Additive |
| `src/middleware/auth.js` | Added `requireDev` | Additive; existing guards unchanged |
| `src/middleware/requestContext.js` | Calls `recordRequest` on response finish | Log output unchanged |
| `src/middleware/errorHandler.js` | Calls `recordError` for 5xx | Response bodies unchanged |
| `src/services/auditService.js` | `recordAudit` stores `metadata.requestId`; added `auditChanges()` | **See note** |
| `src/routes/adminRoutes.js` | `GET /audit` splits `changes` from `requestId` | Response gains a field; `changes` no longer carries the id |
| `server.js` | Mounts `/api/dev`; starts the event-loop sampler | Additive |
| `prisma/schema.prisma` | `FeatureFlag`, `DevTestDataMark`, three `Profile` relations | Additive |
| `package.json` | `verify:dev`, `verify:dev-roles` scripts | Additive |

**Note on `recordAudit`:** audit rows now carry the request id under a reserved
`metadata.requestId` key. Rows that previously stored `undefined` metadata now
store `{ requestId }`. This is what makes tool 33 able to correlate a request with
what it changed. Readers presenting a previous/new-value diff should use
`auditChanges(metadata)`, which strips the reserved key — otherwise every row
would appear to have edited a field called "requestId".
`scripts/verify-audit-trail.mjs` still passes unchanged.

### Telemetry: what is and is not recorded

| Recorded | Not recorded |
| --- | --- |
| Request id, method, path (query stripped), status, duration | Request bodies |
| User id and role, when auth has run | Response bodies |
| `/64`-collapsed IP bucket | Raw IP addresses |
| Error name, message, code, first 12 stack frames | Query strings |

Bounded at 500 requests, 200 errors, 200 route buckets, 200 samples per route,
120 lag samples. Every entry point is wrapped so instrumentation can never break
a response that already succeeded.

The query string is stripped twice — by `requestContext` and again inside
`recordRequest`/`routeKey`. That is not belt-and-braces for its own sake: the
route key is stored separately from the path, and a test caught it retaining
`?search=my private problem` when only the path was cleaned.

---

## 6. Database changes

`backend/prisma/sql/13_dev_tools.sql`, run after `12_dev_role_and_comment_lifecycle.sql`:

```bash
cd backend
node scripts/apply-sql.mjs prisma/sql/13_dev_tools.sql
npm run check:dev-tables          # confirm it landed
```

Two tables. Everything else the console shows is derived from data that already
exists.

**`feature_flags`** — `key` (text primary key, CHECK-constrained shape),
`description`, `is_enabled`, `rollout_percentage` (CHECK 0..100), `metadata`
(jsonb), created/updated by and at, with an `updated_at` trigger so the timestamp
is true even when a maintainer edits the row by hand during an incident.

Not another column on `app_settings`: settings are a fixed, typed singleton row
fully described by the registry — which is what makes that table trustworthy —
whereas flags are an open set whose members come and go. A column per experiment
would mean a migration per experiment.

**`dev_test_data_marks`** — `batch`, `entity_type`, `entity_id`, `created_by`,
unique on `(entity_type, entity_id)`.

`entity_type`/`entity_id` are deliberately **not** foreign keys. A cascade would
erase the mark at the exact moment the row it describes disappears, which is when
cleanup most needs to know the row was disposable. A receipt that vanishes with
the goods is not one.

Both: RLS enabled, zero policies, no grants to `anon`/`authenticated` —
consistent with migrations 01, 06, 10 and 11. That matters more than usual for
`feature_flags`: a client that could read it would learn the names of unreleased
features, and one that could write it could turn them on.

### Running without the migration

**The API does not require it.** Both services catch the missing table and report
the feature unavailable with a pointer to this file, rather than 500-ing the
console. Affected tools: 17 (Feature Flags), 26 (Test Data Generator), the
`testData` and `staleMarks` cleanup categories, and one orphan check. Everything
else works normally.

This path is verified, not assumed: with the migration unapplied, all 163
role-matrix checks pass and the two affected tools return 200 with an explanatory
message. Getting there required recognising Prisma's `P2021` as well as
Postgres's `42P01` — Prisma does not surface the SQLSTATE for queries it builds
itself, so the first implementation degraded correctly for raw SQL and returned
500 for the model queries. `scripts/verify-dev-roles.mjs` caught it;
`tests/devTools.test.mjs` pins it.

### Confirming it applied

```bash
cd backend && npm run check:dev-tables
```

Eleven checks: both tables exist, RLS is on with zero policies on each, both
CHECK constraints and the `updated_at` trigger are installed, Prisma can query
both models, and the constraints actually reject a rollout of 250 and a key
containing a space — rather than merely existing. Worth re-running after any
restore, since `feature_flags` governs live behaviour and `dev_test_data_marks`
is what lets Safe Data Cleanup prove a row is disposable.

**Current status: applied and verified — 11/11.**

---

## 7. Security controls

### Confirmation

Every mutating tool requires it, and `validateRegistry()` fails if one does not.
The bar is set by what an action *is*, not by how bad the outcome would be, so a
developer never has to remember which tools are exempt — judgement calls are what
get skipped at 2am.

Typed confirmation is checked **server-side**. A dialog stops a mis-click and
nothing else; it does nothing about a copy-pasted curl, a script, or a stolen
session, and those are precisely what an emergency panel has to survive. The
comparison is exact after trimming, case included, because the point is that the
phrase was read. The refusal message states the required phrase so the endpoint
remains usable from curl.

### Audit

Every DEV mutation writes to the existing `audit_logs` table with a `dev.*`
action. Audit rows are written **before** the action, not after: an action that
fails after its audit row is written is investigable, while one that succeeds and
then fails to record itself is not. Reads are not audited, with one exception —
tool 6, following the precedent of the anonymous-author reveal.

### Secrets

- Environment values: presence only, from an allow-list manifest, with no
  fingerprint or length. ([§3](#configuration) explains why each compromise is an
  oracle.)
- `safeJson` redacts credential-shaped keys at any depth on every DEV response, as
  a second line of defence behind the allow-lists.
- Push endpoints are shown as 12-character SHA-256 fingerprints where two devices
  need comparing; the URL never leaves the server.
- `localStorage` values are never displayed by tool 24 — only key names and sizes.
- Error messages and stacks are the *real* ones, which is appropriate behind
  `requireDev` and reaches no student: the production response body still carries
  the generic message.

### No arbitrary SQL

There is no endpoint that accepts SQL, a table name, or a column name that
reaches a query as an identifier. Tool 15 works from a server-side allow-list;
tools 14, 28 and 29 are fixed queries; repairs recompute counters from source rows
with no parameter that becomes a value.

### Preserved controls

Nothing existing was weakened:

- Anonymous authors stay anonymous; the audited reveal is still the only path.
- Comment moderation, rate limits, `maintenanceGuard`, validation and the
  last-super-admin floor are untouched.
- The DEV account protection rules in `canManageAccount` are unchanged — a DEV
  still cannot be demoted, deactivated or deleted by a super admin, and the
  database triggers from migration 12 still back that up.
- `GET /api/admin/audit` behaves as before.
- Impersonation grants nothing, because no session is created.

---

## 8. Verification

### Automated

```bash
cd backend  && npm test    #  394 tests, 55 suites — all pass
cd frontend && npm test    #   40 tests,  4 suites — all pass
cd frontend && npm run build
cd frontend && npx eslint src   # 0 problems
```

`backend/tests/devTools.test.mjs` (76 assertions) covers: `DEV_ROLES` excluding
`SUPER_ADMIN`, `requireDev` against every role, the guard's position in the
mounted router stack, registry integrity and the audited-and-confirmed invariant,
typed confirmation edge cases, `safeJson` redaction, pagination clamps, telemetry
bounds and query stripping, audit metadata handling, flag bucketing distribution
and stability, the record-viewer allow-list exclusions, the environment
inspector's non-disclosure (against the real `process.env`), and the absence of
rank inversion in the permission matrix.

`frontend/tests/devTools.test.mjs` (24 assertions) covers the client registry's
count, ids, numbers, categories, search behaviour, drift detection in all three
failure modes, and the exact sets of mutating and client-only tools.

### Live HTTP

```bash
cd backend
npm run dev                      # in one terminal
npm run verify:dev               # 50 checks — the surface is closed
npm run verify:dev-roles         # 163 checks — the full role matrix
npm run check:dev-tables         # 11 checks — migration 13
```

`verify:dev` enumerates every GET endpoint **from the registry** (so a tool added
later is covered automatically) and asserts 401 for anonymous callers, a garbage
token, an empty bearer and an unsigned JWT; asserts mutating endpoints refuse
before validating the body, so the schema is not disclosed; and confirms public
routes still answer.

`verify:dev-roles` runs the real server in-process and pre-seeds
`services/authCache.js` with synthetic tokens mapped to **real profile rows**, so
it can assert the signed-in matrix without creating an account or knowing a
password. It writes nothing and touches no mutating endpoint.

**Results, current codebase:**

| Check | Result |
| --- | --- |
| 37 GET endpoints, anonymous | 401 — all |
| 8 mutating endpoints, anonymous | 401 before validation — all |
| Garbage / empty / unsigned-JWT tokens | 401 — all |
| STUDENT, REP, ADMIN, **SUPER_ADMIN** across 28 endpoints | **403 — all** |
| The 403 shown to each role | No mention of a developer surface |
| Same accounts on their own endpoints (`/api/auth/me`, `/api/admin/settings`, `/api/admin/audit`, `/api/admin/users`, `/api/admin/moderation`, `/api/admin/analytics`, `/api/tickets`) | 200 — no collateral damage |
| DEV across 28 endpoints | 200 — all |
| Migration 13 tables, RLS, constraints, triggers, Prisma models | 11/11 |
| Registry over HTTP | 35 tools, self-check passes |
| Service-role key, anon key, `DATABASE_URL`, VAPID private key in the environment response | Absent |
| `profiles.matricNumber`, `tickets.authorId` in the record viewer | Absent |

### Responsive behaviour

- Console layout is `lg:grid-cols-[16rem_1fr]`. Below `lg` the sidebar becomes a
  full-height drawer — 35 entries in a dropdown is a scrolling trap on a phone.
- Tables **scroll horizontally rather than reflowing into cards.** That is
  deliberate and the opposite of what the ticket list does: these tables exist to
  be compared down a column, and stacking destroys exactly that. The container is
  focusable so a keyboard user can scroll it, and the first column can be pinned.
- Stat grids are `grid-cols-2` on mobile and `auto-fit,minmax(9rem,1fr)` above,
  so no row ends with a single orphaned card at any width.
- Confirmation dialogs are bottom-sheet on mobile (`items-end sm:items-center`)
  with `pb-[max(1rem,env(safe-area-inset-bottom))]`, matching the toast
  container's safe-area handling.
- Dialog action buttons are `min-h-11`; toolbar buttons are `min-h-9`, which is
  above the size that makes a control hard to hit and appropriate for a dense
  console rather than a student's tap path.
- The drawer respects `pt-safe`, as the app header does.

### Regressions

- All 394 backend tests pass (318 pre-existing + 76 new); no pre-existing test
  was modified.
- All 40 frontend tests pass (16 pre-existing + 24 new).
- `npm run build` succeeds. The console is fully code-split: `DevConsole` 6.3 kB,
  `DevUI` 30 kB, and one chunk per category — none of it in the entry bundle, so
  a student downloads nothing extra.
- `npx eslint src` reports **0 problems across the whole tree**. Seven
  pre-existing errors were fixed as part of this work, in files the console
  touches indirectly:
  - `components/RatingPrompt.jsx` — the Escape handler called `dismiss` before its
    declaration. `send`, `dismiss` and the focus effect are now ordered and
    `useCallback`-wrapped, which also removed an `exhaustive-deps` suppression.
  - `components/UserName.jsx` — dropped a `badgeFor` export nothing imported and a
    `ROLE_LABELS` re-export whose consumers had already moved to `lib/roles.js`.
    Both broke Fast Refresh for the file.
  - `lib/uploads.js` — the three re-thrown upload errors now carry
    `{ cause: err }`, so the original API error (and its `requestId`) survives
    instead of being discarded, which makes an upload failure traceable in the
    new Trace ID Search.
  - `pages/Feedback.jsx`, `pages/FeedbackReview.jsx` — both loaded data by calling
    a state-setting function synchronously inside an effect. Restructured so the
    effect owns every write and can drop a late response, with the "start
    loading" transition moved to the click that causes it.
- Log output, response bodies and status codes for existing endpoints are
  unchanged. The only behavioural change outside `/api/dev` is the extra
  `metadata.requestId` on audit rows and the corresponding split in
  `GET /api/admin/audit`.

---

## 9. Limitations

Stated plainly, and surfaced in the UI wherever a number would otherwise be
misread.

### In-memory telemetry is per-process and per-boot

Tools 3, 4, 21 and half of 33 read ring buffers in the API process. A restart
empties them, and on a multi-instance deployment you see only the instance that
answered your request.

This is a deliberate trade. Writing a row per request would double the database
traffic of the entire API to power a diagnostics screen, and the table would grow
without bound. The questions these tools answer are recent-past questions;
anything that must survive a restart is already in `audit_logs`, which is a
table. Every affected panel says so.

### Migration 13 must be applied for two tools

Tools 17 and 26, plus two cleanup categories and one orphan check. Without it
they report themselves unavailable with the command to run. Nothing else is
affected and the API does not fail. **It is applied** — `npm run check:dev-tables`
confirms 11/11.

### Cache clearing is instance-local

Tool 16 clears the caches of the instance that serves the request. Others expire
on their own TTLs — 6 seconds for sessions, 10 for settings — so the effect is
portal-wide within seconds, but it is not synchronous across instances.

### Session revocation is not a sign-out

It clears the resolved-session cache. A valid token stays valid and Supabase
refresh tokens are untouched. To end a session outright, deactivate the account.
The response states this.

### `pg_stat_statements` may not be installed

Tool 14's slowest-statements panel reports itself unavailable if the extension is
absent. Tool 21 measures the same work from the API side.

### There is no queue to manage

Push is delivered inline, not through a broker. Tool 13 manages the unread
backlog and undeliverable subscriptions instead, and says so.

### `resolved_at` drift is reported, not repaired

Tool 28 refuses to fabricate a resolution timestamp. See
[§3](#28-repairs-counters-and-refuses-to-invent-one).

### Client tools describe your browser only

Tools 22, 23 and 24 cannot report a student's device. Their user agent is already
captured with their bug report on the Feedback & ratings screen.

### The API Tester cannot reach what you cannot

By design — it uses your own token. It is not a privilege-escalation path and not
a proxy.

### Orphan detection needs the `auth` schema

Two checks read `auth.users`, which works because Prisma connects as the owner.
On a database where that is not true they report themselves unavailable rather
than silently returning zero — an unavailable check is explicitly distinguished
from a clean result.

### The timeline merges in the API

Four bounded queries sorted in JavaScript rather than a `UNION ALL`, so a wide
window is paged rather than streamed. `truncated: true` is returned when any
source hit its cap.

### The client registry is a mirror

`frontend/src/lib/devTools.js` mirrors `backend/src/config/devTools.js`. See
[§12](#12-adding-a-tool) for why, and for the two mechanisms that catch drift.

---

## 11. Bugs found in use, and what they were

The console shipped with four defects that only appeared once it was being used
against real data. Each is recorded here because the cause was in every case
somewhere other than where the symptom was.

### The Workflow Simulator refused every workflow

**Symptom:** picking any workflow and running it returned `Unknown workflow
"[redacted]"`, and the signup form's two inputs shared one value.

**Cause:** not in the simulator. `safeJson` in `services/devGuards.js` borrowed its
redaction pattern verbatim from `lib/logger.js`, whose deliberately loose substring
matching is right for a log line and wrong for a structured payload. It matched
`key` — the identifier field across this API's own responses — so every workflow
and every input field came back with the same redacted key. The dropdown then
submitted the literal string `[redacted]`, and two inputs wrote to one slot in the
same state object. `pass` also matched `passed`, so every step verdict in the
simulator's result read `[redacted]`, and `session` matched `authSessions`.

**Fix:** the pattern is now a list of anchored per-credential patterns rather than
one loose alternation. `keys` (the Web Push key container) and `endpoint` are
matched as whole words, so the singular `key` and `endpointFingerprint` pass
through. `tests/devTools.test.mjs` asserts both directions — that each credential
shape is redacted *and* that each legitimate field name survives — because a rule
that redacts too much is a bug of the same order as one that redacts too little.

### Database Diagnostics crashed the page

**Symptom:** the panel showed the error boundary's "Something went wrong", and the
error was not in the Global Error Log.

**Two independent causes.** The crash: `pg_stat_statements` timings were rounded
with `ROUND(...::numeric, n)`, and Postgres `numeric` arrives through Prisma as a
Decimal.js instance whose own enumerable fields are `{ s, e, d }`. `safeJson`
walked into it and serialised those internals, so a millisecond figure reached the
client as `{"s":1,"e":4,"d":[58461,9000000]}`. React threw "Objects are not valid as
a React child" and unmounted the tree. Fixed at the source (`::float8`, rounding in
JavaScript), with `safeJson` now converting any `toNumber`-bearing value, and a
`renderable()` backstop in the table component so one unexpected column type can
never again take down a whole diagnostics screen.

The missing log entry: the error was in the *browser*, and the Global Error Log only
ever contained server-side 5xx responses. See tool 3 above.

Two smaller faults in the same panel: the sequences probe selected
`pg_sequences.is_called`, which does not exist on that view, failing the whole probe;
and the longest-active-query figure was measured against `now()`, the transaction
start time, so it reported a negative duration.

### Push notifications arrived in-app but not on the device

**Cause:** default urgency. See tool 12 above.

### Every request was twice as slow as it needed to be

**Symptom:** the ticket list took seconds to load with four tickets on it.

**Cause:** `connection_limit=1` in `DATABASE_URL`. With a pool of one, Prisma cannot
run two queries concurrently, so every `Promise.all` in the codebase was serialised
onto a single connection while still looking concurrent in the source. Measured:

| | limit=1 | limit=5 |
| --- | --- | --- |
| two trivial queries in `Promise.all` | 1840ms | 737ms |
| ticket list (`count` + `findMany`) | 1854ms | 781ms |

A round trip to the Supabase pooler is ~650ms from a development machine, so the
pool size was turning every concurrent pair into a serial one.

`connection_limit=1` is Prisma's own recommendation — for *serverless* deployments,
where many short-lived function instances each open a pool. This API is one
long-lived Express process holding one pool for its life, which is the opposite
shape.

`lib/prisma.js` now raises that specific value, loudly, and respects every other
value untouched; `DATABASE_CONNECTION_LIMIT` forces anything including 1. The
reasoning for overriding an explicit setting — normally indefensible — is argued in
full in that file's header, and `tests/prismaPool.test.mjs` pins the exact boundary
so a future change cannot widen it to "small values".

Also addressed in the same pass, each measured rather than assumed:

- The ticket list fetched `attachments`, `rating`, `assignedTo` and `_count` that no
  ticket card renders. Prisma issues one query per relation, so that was four
  avoidable round trips per page. `ticketListInclude` is now a separate, narrower
  shape from the detail view's.
- The viewer's votes were a *third* query issued after the page came back, which
  could not start until the ids were known. Now a filtered relation inside the same
  query.
- The session cache TTL was 6 seconds, which expired between one click and the next
  and made most requests pay a 200–400ms Supabase Auth round trip. Raised to 30s;
  the invalidation hooks, not the TTL, are what make it correct.
- `GET /api/admin/maintenance` and `GET /api/departments` now carry `Cache-Control`,
  so a repeat navigation skips them entirely. Per-viewer responses deliberately do
  not — see `middleware/httpCache.js` for the rule.
- `relationJoins` was tried and rejected: 739ms vs 781ms on the list, and slightly
  *worse* on the detail view. The note in `schema.prisma` records the measurement so
  nobody re-tries it on a hunch.

---

## 12. Adding a tool

1. Add an entry to `backend/src/config/devTools.js` — id, number, name, category,
   `kind`, purpose, endpoints, `confirm`, `audited`, `limits`.
2. Add the endpoint to the matching file in `backend/src/routes/dev/`. The guard
   is inherited; do not add it again.
3. If it writes: audit before acting, and require confirmation.
   `validateRegistry()` fails otherwise, at runtime and in CI.
4. Mirror the entry in `frontend/src/lib/devTools.js` with an icon and a blurb.
5. Add the panel to the category module in `frontend/src/pages/dev/panels/` and
   register it in that module's `PANELS` map. No routing changes.
6. Update the test counts in both `devTools.test.mjs` files and document the tool
   here.

### Why the client list is a mirror, and how drift is caught

Two things force a client-side list to exist regardless: every tool must be
mapped to a React component, which only the client can know; and the sidebar must
render before any request resolves, or the console is unusable when one endpoint
is down.

Given that, the choice is between the client list being the only list or a mirror
of an authoritative one. Mirroring is better because the *server* needs the
registry for its own invariants — read-only tools must not write, mutating tools
must be audited — and those checks belong where they are enforced. It is the same
pattern as `lib/roles.js` mirroring `config/roles.js`.

Mirrors go stale, and that file documents a bug caused by exactly this. So drift
is not left to discipline:

- **At runtime,** the Command Center calls `compareWithServer` against
  `GET /api/dev/registry` and renders any difference — a tool present on one side
  only, or a `kind` mismatch, which is the serious case because `kind` is what
  the safety badge is drawn from. Whoever introduced the drift sees it on the
  first page they open.
- **At build time,** both test suites assert 35 tools with unique ids and numbers
  1–35, plus the exact sets of mutating and client-only tools.

A test catches a miscount; the runtime comparison catches a rename. Neither alone
is sufficient.
