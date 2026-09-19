# ABUAD SRC Portal — Cloudflare Migration Phase Log

Running record of implementation, findings and validation results, one section per
phase. Appended to as phases complete; nothing here is removed.

**Branch:** `migration/cloudflare-phase0` (cut from `main` at `5d4f6c8`)
**Approved architecture:** Cloudflare (frontend, Workers API, R2, edge security) + Supabase (PostgreSQL, Auth). D1 rejected. External Postgres providers rejected.

## Status

| Phase | Scope | Status |
|---|---|---|
| **0** | Safety, baseline, inventory tooling | **Code complete.** Execution blocked on credentials. |
| **0A** | Confirmed audit-finding remediation | **Complete.** |
| **0B** | Security hardening | **Complete**, plus one new vulnerability found and fixed. |
| **1** | R2 storage | **Wired.** Upload, confirm, delivery and delete live behind `isR2Configured()`. |
| **2** | Frontend to Cloudflare | **Config complete and validated.** DNS cutover blocked on account access. |
| **3** | Backend preparation | **3.0 app seam, 3.1 inventory + runtime cross-check, 3.2 contract harness complete.** 3.3 ORM upgrade outstanding. |
| **4** | Hyperdrive evaluation | **NOT evaluated.** Needs a Cloudflare account; no verdict fabricated. |
| **5** | Supabase Auth + Workers | **Local JWKS verification implemented**, shadow mode by default. |
| **6** | Role and permission hardening | **Complete.** Structural guard tests over all 135 endpoints; M7 fixed. |
| **7** | Rate limiting | **Durable Object + policy implemented and tested.** Not wired to routes; WAF rule and Turnstile need an account. |
| **8** | Caching strategy | **Complete.** Six cache headers, `noCache` on the DEV console, documented policy. |
| **9** | Background and async work | **Schedule dispatcher and push queue implemented and tested.** Job bodies stubbed pending B1/B2. |
| **10** | Backend to Workers | **Scaffolded, not ported.** Entry point, all bindings, `wrangler.jsonc`. The 135-handler Hono rewrite is deliberately not written blind. |
| **11** | Observability | **Complete.** Analytics Engine writers, 20-row cost threshold table. |

Final report: `MIGRATION_FINAL_REPORT.md`.
Build settings and the two deployment failures: `DEPLOY_BUILD_SETTINGS.md`.

## Verification at the end of the latest session

| Check | Result |
|---|---|
| `npm --prefix backend test` | **686 pass, 0 fail** (117 suites; was 436 at branch point, **+250**) |
| `npm --prefix frontend test` | **52 pass, 0 fail** |
| `npm --prefix frontend run lint` | **exit 0** |
| `npm --prefix frontend run build` | **exit 0**, `dist/_headers` generated |
| `npm run check:secrets` | **PASS** |
| `npm --prefix backend run inventory:check` | **135 endpoints, no unexplained drift** (131 baseline + 4 ledgered) |
| `npm --prefix backend run inventory:verify` | **135 from source = 135 from the router stack** |
| `npm --prefix backend run contract:coverage` | **0 unexplained gaps, 100% accounted for** |
| Full suite run 4x consecutively | **686/686 every time** — the intermittent flake is fixed, not noted |
| `node --check` on every worker and modified file | **pass** |
| `wrangler.jsonc` crons vs the dispatcher | **asserted equal by test** |

Nothing in any session touched production, deleted infrastructure, or ran against
the production database.

---

# Live deployment verification — 2026-09-19

## Frontend Static Assets Worker — DEPLOYED

Production Worker URL:

```text
https://abuad-src-web.abuad-lss-v2.workers.dev
```

Verified:

| URL | Result |
|---|---|
| `/` | 200 HTML |
| `/login` | 200 SPA fallback |
| `/tickets` | 200 SPA fallback |
| `/sw.js` | 200 JavaScript, revalidation cache policy |
| `/assets/*` | 200 immutable assets |
| Report-only CSP | Present |
| HSTS / nosniff | Present |

The frontend build embeds the existing Render API origin. It is **not functional
end-to-end yet** because that Render hostname currently returns 404 for `/`,
`/health`, `/api/departments` and CORS preflight requests. The next action is to
copy the actual current Live URL from the Render dashboard, verify its `/health`
response, update the Cloudflare build variable `VITE_API_URL`, and redeploy the
frontend.

## Backend health-only staging probe — DEPLOYED

```text
https://abuad-src-api-staging.abuad-lss-v2.workers.dev
```

This is intentionally **not the API migration**. It is a standalone deployment
probe that has no backend imports and proves the Worker account can deploy and
serve a script:

| URL | Result |
|---|---|
| `/health` | 200, `abuad-src-api-staging-health-probe` |
| `/` | 501 by design |
| `/api/auth/me` | 501 by design |

`backend/worker/index.js` remains an API scaffold that returns 501 for unported
paths. It must not receive frontend traffic.

## Current Cloudflare resource state

- Cloudflare authentication works locally for account `fcd6fea1a2812e89c40439f7d04fc879`.
- Hyperdrive exists: `abuad-src-api`, ID `2da225c75e4e420490f7c27bd5138c60`.
- KV exists: `JWKS_CACHE`, ID `abbc9f6791b4411db45fba684c4d4ecc`.
- R2 is **not enabled**. `wrangler r2 bucket list` returns API error `10042`.
- No production backend Worker has been deployed.

The local `wrangler.staging.jsonc` was added specifically for the health-only
probe so Wrangler does not warn about environment bindings that are not inherited.
The full `backend/worker/wrangler.jsonc` still contains intentional placeholder
IDs and is not ready for a real API deployment.

---

# Phase 0 — Pre-migration safety and baseline

## 0.1 Migration branch — DONE

`migration/cloudflare-phase0`, cut from `main`. All work below is on it. `main` is untouched.

## 0.2 Database backup — TOOLING DONE, EXECUTION BLOCKED

**Blocker:** requires the production `DATABASE_URL`. Not available to this session, and
deliberately not read from `backend/.env` — a dump is a mutating, data-exporting
operation that must be run by a person who can confirm where the output lands.

**Built:** `backend/scripts/verify-backup.mjs`

The plan says "do not continue until backup integrity is confirmed", and a `pg_dump`
exiting 0 is not that confirmation. A dump can complete having silently captured a
schema whose functions, triggers and policies are missing, because the role running it
could not read them — and that only surfaces at restore time.

The script fingerprints a database and diffs two fingerprints. It counts the things that
actually go missing, not just rows:

| Counted | Why this one |
|---|---|
| 23 portal tables, from a literal list | `select * from information_schema.tables` cannot notice an *absence* |
| Row counts via `count(*)` | `pg_class.reltuples` is an estimate and is wrong on a never-analysed restore |
| Functions with identity args | 15 exist; 3 protect the DEV role, 2 make signup atomic |
| Triggers across `public`, `auth`, `storage` | 2 live on `auth.users`, a schema a non-superuser dump may skip entirely |
| RLS policies | 29 in `public` + 5 on `storage.objects` |
| RLS *state* per table, separately | 7 tables are RLS-on with zero policies as a deny-all. That combination is invisible in `pg_policies`, so losing the enable would look identical to the intended state |
| Column privileges for `anon`/`authenticated` | ~30 `REVOKE`s are the primary DB-layer control; column privileges are checked *before* RLS |
| Enum labels | 6 types, 3 later `ADD VALUE`. A missing label breaks one code path and nothing else |
| Sequences with `last_value` | see below |
| Indexes, constraints, extensions | |

**Named check worth calling out:** the script separately compares `ticket_number_seq.last_value`
against the highest existing `ticket_number`. A sequence restored behind its table is the
failure mode most likely to corrupt data *after* an apparently successful restore —
`next_ticket_number()` would emit a `ticket_number` that already exists and the unique
index would reject the insert. The script prints the exact `setval` to fix it.

Read-only; every statement is a `SELECT`. Connection strings are never printed — only
host and database name, so the output identifies the target without disclosing how to
reach it.

**Runbook:**

```bash
# 1. Fingerprint production
cd backend && node scripts/verify-backup.mjs

# 2. Dump. --no-owner/--no-privileges are NOT used: the privileges are the point.
pg_dump "$DIRECT_URL" --format=custom --file=backups/prod-$(date +%F).dump

# 3. Restore into a scratch database
pg_restore --dbname="$SCRATCH_URL" --clean --if-exists backups/prod-*.dump

# 4. Verify the copy against the fingerprint
node scripts/verify-backup.mjs --url "$SCRATCH_URL" \
  --compare artifacts/db-fingerprint-<timestamp>.json

# 5. Continue only on "BACKUP VERIFIED"
```

Use `DIRECT_URL` (session pooler, 5432), not `DATABASE_URL` (transaction pooler, 6543) —
the transaction pooler cannot serve `pg_dump`, the same reason `render.yaml:60-64` keeps
both.

## 0.3 Storage inventory — TOOLING DONE, EXECUTION BLOCKED

**Blocker:** needs `DATABASE_URL` plus the three `CLOUDINARY_*` values.

**Built:** `backend/scripts/storage-inventory.mjs`. Read-only. Never deletes.

Produces exactly the requested shape per provider — object count, estimated size,
referenced, orphaned, public, private, migration priority — plus two things the brief did
not ask for and that matter more:

1. **Broken references** — a database row pointing at an object that does not exist.
   That is a broken image on a student's report *today*. Migration cannot repair it and
   must not silently drop it.
2. **Objects on anonymous or non-public tickets**, counted separately. This is not a
   statistic, it is a requirement carried into Phase 1: those objects must not become
   publicly readable in R2.

Cross-referencing is done per storage system rather than against one merged key space,
because the two are distinguishable by path shape (a Supabase Storage key ends in a file
extension; a Cloudinary `public_id` has it stripped) and merging them would manufacture
false orphans in both directions. This is the same discrimination `frontend/src/lib/uploads.js:203`
already relies on to choose a read path.

**This script also answers audit blocker B4** — whether Cloudinary is configured in
production at all. `render.yaml` declared no `CLOUDINARY_*` variables (see 0B.3), so
`POST /api/uploads/signature` may have been answering 503 since deployment. If the
Cloudinary section reports "not configured", there is nothing to migrate and Phase 1
shrinks dramatically. **That question must be answered before Phase 1 is planned in
detail.**

## 0.4 Performance baseline — PARTIALLY DONE

**Done and measured — frontend bundle:** `frontend/scripts/measure-bundle.mjs`, new.

`vite build` reports every emitted chunk, which answers "how big is the app" but not the
question that matters to a student on mobile data: *how many bytes arrive before first
paint*. Those are very different numbers here — the largest chunk in the build is the
analytics page, which almost nobody opens. The script reads `dist/index.html` and totals
the entry script, every `modulepreload` and every stylesheet. `preload`/`prefetch` are
deliberately excluded: those are hints a browser may defer, while `modulepreload` is a
committed high-priority fetch.

Recording it from the *output* rather than the config is the point, and it immediately
caught a real regression — see 0A.5.

Artifacts: `backend/artifacts/bundle-before-charts-fix.json`, `bundle-after-charts-fix.json`.
`--baseline <file>` re-compares and exits non-zero on >2% growth, so this is CI-ready.

**Blocked — everything requiring a live deployment:** endpoint latency, error rates,
request volume, slowest endpoints, database size, slow queries, connection behaviour,
Render cold-start timing, Cloudinary usage. The scripts already exist
(`measure-latency.mjs`, `measure-tickets.mjs`, `capacity-model.mjs`, `verify-warmup.mjs`)
and have never had their output recorded anywhere in the repository. **Run them and commit
the output before Phase 2**, or no later regression is provable.

---

# Phase 0A — Confirmed audit findings

## 0A.1 Duplicate NotificationBell mounting — FIXED

### Root cause

Both mount points are intentional and neither is redundant:

- `Layout.jsx:281-283` — inside `hidden items-center gap-2 md:flex` (desktop cluster)
- `Layout.jsx:335` — inside `flex items-center gap-1 md:hidden` (mobile cluster)

The mobile one exists because of a fixed bug, documented at `Layout.jsx:322-333`: the bell
originally lived only in the desktop cluster, so below 768px it was `display:none` and the
collapsed menu never rendered it — **on a phone the notification feature did not exist.**

Responsive visibility there is **CSS-only**. Both instances are in the React tree for
every signed-in user on every page. When the component owned its own polling, each ran a
mount fetch, a 60s `setInterval`, a `visibilitychange` listener, a `focus` listener and a
service-worker `message` listener. `GET /api/notifications` costs three database queries
(unread count, total count, the page), so the duplicate was the largest avoidable source
of database traffic in the portal.

### Why the fix is a shared store and not "render one bell"

Deleting a mount point is less code and was rejected for two reasons.

It re-opens the phone bug, or forces two very different header layouts to share one DOM
node positioned by CSS — in exactly the place the header has already been debugged twice
(see the 40-line positioning note in `NotificationBell.jsx`).

More importantly it fixes the symptom for today's markup and nothing else. A third bell —
in the mobile menu, on the dashboard, in a future toast — silently reintroduces the same
defect. **The brief is explicit: "the underlying duplicate behaviour must be removed."**
Lifting the fetching out of the component makes duplicate polling *structurally
impossible*: any number of bells share one loop, because there is one loop and it belongs
to the module.

### Implementation

| File | Change |
|---|---|
| `frontend/src/lib/refCountedLoop.js` | **New.** Dependency-free reference-counted loop primitive. `acquire()` returns an idempotent release. Starts on 0→1, stops on 1→0. `restart()` cycles without disturbing the count. |
| `frontend/src/hooks/useNotifications.js` | **New.** Module-level snapshot + `useSyncExternalStore`. One `AbortController`, one interval, one set of listeners. Overlapping loads collapse onto the in-flight promise. Optimistic `markAllRead`/`markRead`/`clearAll` shared across every bell. |
| `frontend/src/components/NotificationBell.jsx` | Now presentation only. All 67 lines of fetching and lifecycle removed; every positioning, measurement and two-step-clear behaviour preserved verbatim. |
| `frontend/src/context/AuthContext.jsx` | Calls `resetNotifications()` on `signOut()`, on the auth listener's no-session branch, and on a user change. |

`useSyncExternalStore` rather than a context: the store is mutated from outside React (a
timer, a visibility event, a service-worker message), which is exactly what that API is
for, and it guarantees every subscriber sees the same snapshot in one render pass. A
provider would have to wrap above `<Suspense>` to reach lazy routes. `usePortalSettings.js`
already takes the same module-level approach for the same reason.

### Privacy fix included

The snapshot is module state, so it outlives a route change by design. It must not outlive
a session: on a shared library machine the next person to sign in would otherwise see the
previous student's notification titles for up to one poll interval. `resetNotifications()`
is wired into **three** paths, not one — `signOut()` covers the button, the listener's
no-session branch covers a sign-out in another tab and an expired refresh token, and the
user-change branch covers two accounts in one tab. In `signOut()` it runs *before*
`supabase.auth.signOut()` so there is no window pairing a stale snapshot with a new session.

### Validation

`frontend/tests/refCountedLoop.test.mjs` — **12 new tests, all passing.** The invariant is
asserted directly rather than inferred from component behaviour:

- one subscriber → 1 start; two subscribers → still 1 start (the regression test)
- 25 subscribers → 1 start; releasing 24 → 0 stops; releasing the 25th → 1 stop
- a repeated release is a no-op (a double release would drive the count negative and the
  loop would never stop — a leaked interval for the life of the tab)
- `restart` preserves the count; `restart` with no subscribers does nothing (so clearing
  state at sign-out cannot start a loop as a side effect)
- `running` is never true with `count === 0`

### Measured effect

Request rate per signed-in tab: **120/hour → 60/hour.** Two requests on every tab focus
and every push delivery → one. Against `USAGE_AUDIT.md:818-819`, which puts bell polling
at 35% of all API traffic and ~4.68 M database queries/month at 10,000 students *assuming
a single instance*, this removes roughly **1.5 M requests and 4.5 M database queries per
month**.

**Not yet measured against production**, because there is no analytics in the product
(§3.8 of the audit) and no recorded baseline. The arithmetic is exact; the traffic model it
multiplies is an estimate.

## 0A.2 Poll vote double-counting — FIXED (bug), REPAIR READY (data)

### Root cause

Two AFTER-row triggers on `public.poll_votes` both maintained `poll_options.vote_count`:

| Trigger | Function | Fires on | Created |
|---|---|---|---|
| `trg_poll_votes_count` | `sync_poll_option_vote_count()` | INSERT, DELETE | `01_post_migration.sql:270-273` |
| `poll_votes_sync` | `sync_poll_option_votes()` | INSERT, UPDATE, DELETE | `04_phase4.sql:147-150` |

Each file drops only its own trigger name, so `04` did not replace `01` — it joined it.
`04`'s comment describes the mechanism as "the same denormalisation pattern the ticket
counters use", apparently unaware it was already installed for polls.

Observable behaviour for any vote after `04` was applied:

```
INSERT  both fire  ->  vote_count += 2
DELETE  both fire  ->  vote_count -= 2   (floored at 0 by greatest())
UPDATE  only poll_votes_sync fires  ->  correct (-1 old, +1 new)
```

### Which implementation is authoritative — and why the obvious answer is wrong

`sync_poll_option_votes()` (from `04`). It is the only one that handles UPDATE, and UPDATE
is a live code path: `announcementRoutes.js:315-319` votes with
`prisma.pollVote.upsert({ update: { optionId } })`, so a student changing their mind
produces an UPDATE of `option_id`, not DELETE + INSERT. The unique constraint
`poll_votes(poll_id, user_id)` (`00_schema.sql:337`) is what forces that shape.

**Dropping `04`'s trigger and keeping `01`'s would have been worse than the bug**: it trades
a visible double-count for a silent failure to move the tally when a vote changes.

### Implementation

`backend/prisma/sql/14_phase0a_remediation.sql`, section 1:

- `drop trigger if exists trg_poll_votes_count on public.poll_votes;`
- `comment on function` both functions, one marking itself SUPERSEDED with an explicit
  "do NOT attach a trigger to this function" and the reason
- the superseded **function is left defined but unattached**, deliberately: dropping it
  would make a re-run of `01_post_migration.sql` recreate both function and trigger and
  reintroduce the defect silently, whereas leaving it means a re-run is *caught* by
  verification query A at the bottom of the file. An unattached function costs nothing.

### Historical data integrity

**Not repaired by the migration.** `backend/scripts/repair-poll-counts.mjs`, new, does it
as a deliberate act:

- **report-only by default**; `--apply` required
- **writes a before-image to `backend/backups/poll-counts-<timestamp>.json` before any
  write**, on dry runs too, and **aborts if it cannot** — a repair with no way back is not
  a repair
- **refuses to run while both triggers are attached**, because the drift would return with
  the next vote and the "validated" counts would already be stale
- separates options that are *exactly doubled* (consistent with the known defect) from
  those drifted by some other amount, and tells the operator to review the latter before
  overwriting
- **typed confirmation** (`repair <n>`) derived from live state, so a stale terminal or a
  copied command cannot approve a repair that no longer matches what was reviewed —
  the pattern `services/devGuards.js` already uses
- repairs in **one transaction, one statement** (`update ... from (subquery)`), the same
  shape as the existing reconciliation at `devDiagnostics.js:821`
- **re-reads and re-validates after writing.** The only acceptable result is zero
  disagreements; anything else exits non-zero and prints the before-image path

**The drift cannot be fixed by halving.** Three things break that assumption:
`greatest(vote_count - 1, 0)` floors at zero so deletes stop being the inverse of inserts;
UPDATE was counted correctly so a poll where students changed their minds has a mixture;
and counts predating `04` were never doubled. The only authoritative source is
`poll_votes` itself, which is what the script recomputes from.

### Validation

- SQL splitter dry run: migration 14 parses into **10 clean statements, no dangling
  `$tag$`, no unterminated tail** — verified because the pg_cron block nests
  `$job$...$job$` inside `do $$ ... $$`, the exact case that breaks a naive splitter
- `node --check` passes on the repair script
- Verification queries A and B are embedded in the migration
- **Not yet run against a database.** Requires credentials.

## 0A.3 Email verification — INVESTIGATED, BLOCKED, NEEDS APPROVAL

### What the code does — CONFIRMED

`backend/src/routes/authRoutes.js:115`:

```js
email_confirm: true, // dev: auto-confirm. Switch off when SMTP is configured.
```

Email verification is **deliberately disabled**, and the comment says so. An address is
marked confirmed without any mail being sent. There is **no SMTP configuration anywhere**
in `render.yaml`, `backend/.env.example` or the code.

Consequence: anyone who knows the ABUAD email format can register as another person,
constrained only by the domain allow-list (`domainPolicy.js` in the API, plus the
`enforce_signup_email_domain()` trigger on `auth.users`). Password reset relies on
Supabase's built-in mailer and its delivery is **UNKNOWN**.

### Blocked

Testing delivery, links, redirects, resend, expiry, already-verified and email-change
requires the Supabase dashboard and a real inbox. Neither is available to this session.
Per the brief, this is explicitly not complete just because a UI says "verification email
sent" — so it is recorded as blocked rather than done.

### The decisive constraint

Supabase's **built-in** email service is rate-limited to a handful of messages per hour on
a free project and is documented as unsuitable for production. For 10,000 students with a
registration-week burst it is not a candidate. **Custom SMTP is required, not optional.**

### Recommendation — evaluate in this order

**1. ABUAD's own mail infrastructure. Cost: £0. Evaluate this first.**

If the university runs Google Workspace or Microsoft 365 for `abuad.edu.ng` — which almost
every institution issuing `@abuad.edu.ng` addresses does — an SMTP relay or app password
gives the portal a sender on its own domain at no cost, already paid for, with no new
domain reputation to build. Every recipient is an `@abuad.edu.ng` address, so mail from
the institution's own relay is the *highest-deliverability* option available, not merely
the cheapest. Reaching for an ESP before asking IT would be adding a third-party
dependency and a spam-folder risk to solve a problem the institution has already solved.

**2. Amazon SES. ~$1-2/month at peak, effectively $0 in steady state.**
$0.10 per 1,000 messages, no daily cap after sandbox exit. 10,000 verification emails
costs $1.00. Cheapest at volume by a wide margin. Costs: domain verification, a sandbox
exit request, and DKIM/SPF setup.

**3. Zoho ZeptoMail. ~$2.50 per 10,000, no sandbox.**
Simpler onboarding than SES; slightly more per message; still trivial at this volume.

**Rejected on the daily cap, which is what registration week breaks:** Resend free
(100/day), Brevo free (300/day). A registration burst of ~5,000 emails in a week is
~700/day, so both fail exactly when they are needed.

**Not implemented.** Options 2 and 3 are paid third-party infrastructure, and the brief
requires explicit approval before adding any. Option 1 is free and needs a conversation
with ABUAD IT, not a code change.

### Code changes required once a sender exists

1. `authRoutes.js:115` — `email_confirm: true` → `false`, plus an `emailRedirectTo`
2. A resend endpoint, rate-limited (it is a mail-amplification vector)
3. Frontend handling for unconfirmed sign-in, expired link, already-verified
4. Decide whether an unverified account may submit a report at all — currently it can,
   and that is the actual security consequence
5. Verify the password-reset mail path end to end, which is untested today

## 0A.4 Notification retention — IMPLEMENTED

### Policy

| Class | Retained | Reasoning |
|---|---|---|
| read | **90 days** | already seen; the ticket timeline is the durable record |
| unread | **365 days** | not yet seen, so 90 days is too short to destroy it. Longer than an academic year: an unread notification from last session will not be read |

**No type is exempt, and the justification for that is the whole basis of the policy.** A
notification is derivative, not a record of fact. Every one points at something that
remains: a ticket, comment, rating, status change, announcement. The audit-grade history
is `public.ticket_events`, which is immutable by design —
`06_security_hardening.sql:497` revokes INSERT, UPDATE and DELETE on it from every client
role — plus `audit_logs` for privileged actions. Pruning a notification loses the fact
that a badge was once displayed. It loses nothing about the report. **If that ever stops
being true, this policy must be revisited, not an exemption list started.**

### Index

`notifications_created_at_idx on public.notifications (created_at)`.

The existing `notifications_user_id_is_read_created_at_idx` (`00_schema.sql:322`) leads
with `user_id`; retention deletes across all users, so there is no `user_id` predicate and
that index is unusable for it — without a new one, cleanup is a sequential scan of the
largest table in the schema.

**One plain index, not two partial ones.** Two windows invites a partial index per window,
but a single btree on `created_at` serves both — each is a range scan with `is_read`
filtered from the heap — and the candidate set per daily run is small. Two indexes would
double write amplification on the highest-insert-rate table in the schema to save a heap
filter on a few thousand rows.

### Function

`public.prune_notifications(p_read_after_days, p_unread_after_days, p_batch_size, p_max_batches, p_dry_run)`

- **`p_dry_run` defaults to `true`.** Calling it with no arguments reports and deletes
  nothing. A cleanup routine whose default is destructive is one that eventually runs by
  accident.
- **Batched.** The first run may face hundreds of thousands of rows; one unbounded DELETE
  would hold row locks for the duration, bloat a single WAL transaction, and on Supabase
  risk the statement timeout — leaving nothing deleted and no progress recorded. Every
  batch commits, so an interrupted run has still made progress.
- **Validates its own arguments**, raising SQLSTATE 22023 on a window under 1 day, an
  unread window shorter than the read window, or a batch outside 1..50,000. A "prune"
  function must never interpret bad input as "delete everything".
- **Deliberately not `SECURITY DEFINER`**, and `EXECUTE` is revoked from `public`, `anon`
  and `authenticated`. `06_security_hardening.sql:432` revokes INSERT and DELETE on
  `notifications` from those roles on purpose; a callable definer function would be a way
  around it.
- Returns per-scope `(scope, cutoff, candidates, deleted, batches_run, more_remaining)`
  so a run is observable rather than silent.

### Scheduling — evaluated, as the brief required

| Option | Verdict |
|---|---|
| **pg_cron in this database** | **CHOSEN when available.** Database-native. No external service, no Cloudflare product, no dependency on the API being deployed, awake or migrated. It keeps working through the Render→Workers migration untouched — which matters, because retention is worth roughly $25/month in deferred Supabase Pro and should not wait for a platform move. |
| Cloudflare Cron Trigger | **Fallback only.** Does not exist until Phase 10, and makes database housekeeping depend on the application layer's availability. |
| Opportunistic cleanup on write | **Rejected.** Unpredictable request latency, untestable, and hides the growth it exists to control. |
| A manual DEV button | **Necessary but not sufficient.** Needed for observability and for environments without pg_cron, but a policy that depends on somebody remembering is not a policy. |

`pg_cron` is **not created** by the migration — creating an extension needs privileges a
migration should not assume, and on Supabase it is a deliberate one-time dashboard action.
The `do` block schedules `15 3 * * *` UTC **only if the extension is already present**,
unschedules any previous definition first so a re-run cannot leave two jobs pruning the
same table, and raises a plain `notice` explaining what to do if it is absent. It never
fails the migration.

### Effect

Steady-state `notifications` drops to roughly 25% of the current projection — about
**-124 MB/year** against ~450 MB/year total growth. That is the single largest contributor
to crossing Supabase's 500 MB free-tier limit, projected at month 12-13.

### Validation

Six verification queries embedded in the migration, including that `anon` and
`authenticated` both return **false** for `has_function_privilege(..., 'execute')`.
**Not yet run against a database.**

## 0A.5 Unnecessary API traffic — REDUCED

| # | Change | Before | After | Effect |
|---|---|---|---|---|
| 1 | Shared notification store (0A.1) | 2 polls/min/tab | 1 | **-1.5 M req/mo, -4.5 M queries/mo** at 10k students |
| 2 | `cacheFor(30, {staleSeconds:120})` on `GET /api/tickets/stats` | no cache header | 30s private + SWR | ~**-16,000 aggregate scans/day** (5 whole-table aggregates, on both home and dashboard) |
| 3 | `cacheFor(60, {staleSeconds:300})` on `GET /api/announcements` | no cache header | 60s private + SWR | ~-60% of announcement queries |
| 4 | `Signup.jsx` reads `usePortalSettings()` | own `adminApi.maintenance()` call | shared module cache | -1 request per signup view |
| 5 | `AbortController` in `Home`, `Dashboard`, `AdminDashboard`, `TicketDetail` | no cleanup | aborted on unmount / `id` change | no wasted responses; fixes a stale-load race between two tickets |
| 6 | Dropped the `charts` manual chunk | **278.19 kB gzip** critical path | **169.32 kB** | **-108.87 kB (-39.1%) on every first paint** |

Both cache headers are `private` and therefore never edge-cached, and `cacheFor` adds
`Vary: Authorization`. That is not incidental: `/stats` is computed from
`buildWhere(..., viewer)`, so staff see private and anonymous submissions in those totals
and students do not, and `/api/announcements` varies by `?includeDrafts` and by
`myVoteOptionId`. **Two accounts sharing one browser profile must not share one cached
response.**

### Correction to the original audit

**§3.1 of `CLOUDFLARE_MIGRATION_AUDIT.md` was wrong about the cause of item 6.** It
claimed `vite.config.js`'s `manualChunks` React test (`id.includes('/react/')`) fails on
Windows because of path separators. **It does not** — Vite 8.1.4 / Rolldown normalises
module IDs to forward slashes, and a local build produces a correct 232 kB `react-*.js`
chunk containing react-dom. Verified by inspecting the built chunks: the `charts` chunk
neither contained nor imported react-dom.

The *conclusion* (recharts on the critical path) was right; the *mechanism* was not. The
real cause: **naming a manual chunk promotes it into the entry's preload set.** `dist/index.html`
emitted `<link rel="modulepreload" href="/assets/charts-*.js">`, so every visitor —
including a signed-out student on the home page, who cannot reach `/admin/analytics` at
all — fetched ~112 kB gzipped of charting code at high priority and never executed it.
The config comment asserted the opposite ("naming it here does not *add* a download for
anyone — that page is already lazy").

Removing the group puts recharts inside the `Analytics` lazy chunk. The de-duplication
argument for naming it does not apply: `Analytics.jsx` is the only module in the codebase
that imports recharts.

### Validation

Measured both ways with `measure-bundle.mjs`, artifacts committed:

```
before: 278.19 kB gzip / 1003.62 kB raw / 10 critical assets
after:  169.32 kB gzip /  614.38 kB raw /  9 critical assets
delta:  -108.87 kB (-39.1%)
```

### Not changed, and why

`AuthContext.loadProfile` (`:49`) has no abort signal. Left alone: it already guards
against a stale response with `activeUserId.current !== userId`, which is the correct
mechanism for that case, and aborting there risks cancelling a legitimate profile load
during a token refresh.

---

# Phase 0B — Security hardening

## 0B.1 CSP and security headers — IMPLEMENTED, REPORT-ONLY

### Approach

`frontend/scripts/generate-headers.mjs`, new, wired into `npm run build`. Two parts of the
header set cannot be hand-written without going stale:

**The inline script hash.** `index.html` carries one inline script — the theme bootstrap,
which must stay inline because it applies the saved theme before first paint and React
mounts too late to prevent the white flash a dark-mode user would otherwise see on every
load. A SHA-256 hash is the only way to allow it without `'unsafe-inline'`, and the hash
must match the bytes the *bundler emitted*, not the source file. Hand-maintaining it means
the CSP silently breaks the theme the first time anyone edits that script.

**The origins.** `connect-src` and `img-src` must name the deployment's real Supabase and
API origins. These are read from the `<link rel="preconnect">` hrefs in the built HTML,
which Vite has already substituted — not from `process.env`, because Vite loads `.env`
files itself and a plain Node script sees none of that. Emitting a policy from
`process.env` would silently miss a correctly configured build and block every request the
app makes. **`process.env` is honoured as an override for CI.**

The script **fails hard** rather than emitting a policy without the API origin.

### The policy

```
default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none';
frame-src 'none'; form-action 'self';
script-src 'self' 'sha256-fAxcBBAw49NBt6v5xUdWub+njeJhSAgY2GmGyvkDPaE=';
style-src 'self'; style-src-attr 'unsafe-inline'; font-src 'self';
img-src 'self' blob: https://res.cloudinary.com <supabase-origin>;
connect-src 'self' <api-origin> <supabase-origin> https://api.cloudinary.com;
worker-src 'self'; manifest-src 'self'; media-src 'none'
```

Plus `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`,
a 19-feature `Permissions-Policy` deny list, `Cross-Origin-Opener-Policy: same-origin`,
and `Strict-Transport-Security: max-age=31536000; includeSubDomains`.

Frame protection is `frame-ancestors 'none'` in CSP, not `X-Frame-Options` — the brief
requires the modern directive and forbids the deprecated header as a substitute.

### Every source justified against the code

| Directive | Value | Evidence |
|---|---|---|
| `script-src` | `'self'` + one hash | **no `'unsafe-eval'`** — nothing needs it; **no `'unsafe-inline'`** — the hash exists to avoid it, and a browser supporting hashes ignores `'unsafe-inline'` anyway |
| `style-src` | `'self'` | verified: built HTML has **no `<style>` element**, built CSS has **no `data:` and no remote `url()`** |
| `style-src-attr` | `'unsafe-inline'` | **the one unavoidable exception.** React renders `style={{...}}` as a real style attribute. Used where the value cannot be a class: the header's brand colour, and the notification panel's `--bell-top`, a runtime pixel measurement of its trigger. Scoped to the *attribute* directive only, so inline `<style>` elements remain refused — the residual risk is layout manipulation, not script execution. Removing it means moving those to stylesheet-set custom properties: possible, not worth doing before the platform settles. |
| `img-src blob:` | required | `AttachmentPicker.jsx:36` previews with `createObjectURL`; `imageCompression.js:108` does the same in its `<img>` decode fallback |
| `img-src` **no `data:`** | deliberate omission | nothing in the app or built CSS uses one. Report-only mode will say so if that changes |
| `connect-src api.cloudinary.com` | required | `uploads.js:129` uploads bytes directly, never through the API |
| `img-src res.cloudinary.com` | required | `uploads.js:207` delivery URLs |
| `img-src <supabase>` | required | legacy Supabase Storage attachments, `uploads.js:229` |
| Cloudinary named explicitly, not wildcarded | | a wildcard would allow every Cloudinary account on the internet to be an image source. Both entries come out when Phase 1 completes |

### Roll-out — report-only first, as required

Default output is `Content-Security-Policy-Report-Only`. A policy this specific will find
something it did not anticipate, and discovering that from a violation report is very
different from discovering it from a student unable to sign in. `npm run build:enforce-csp`
switches to enforcing, and is the deliberate second step.

### Applied to both platforms

- **Cloudflare:** `dist/_headers`, generated per build. Exact origins.
- **Vercel (current production):** mirrored by hand into `frontend/vercel.json`, using
  wildcards (`https://*.supabase.co`, `https://*.onrender.com`) because that file is static
  and cannot read the build environment. **Deliberately looser than the Cloudflare version**,
  and recorded as such. Security hardening should not wait for the platform migration.
  Also added there: `/icons/* max-age=604800` (closes audit finding M9 — icons are treated
  as immutable by `sw.js:86` but are not content-hashed).
  **Known limitation:** the hash in `vercel.json` is hardcoded and goes stale if the theme
  bootstrap changes. Acceptable because Vercel is transitional and the policy is
  report-only there, so the consequence is a noisy report rather than a broken page.

### Validation

- The emitted `sha256-fAxc...` hash was **recomputed independently** (PowerShell
  `SHA256` over the extracted script body): **exact match**
- Built end to end: origins correctly derived from the HTML preconnects, one hash emitted,
  and the script correctly warns that `VITE_ASSETS_URL` is unset so no R2 origin is allowed
  yet
- **Not yet observed in a browser.** The report-only deploy is the test.

## 0B.2 XSS audit — CLEAN, and one real vulnerability found next door

### Sink audit — all clean

Searched `frontend/src/**` and `public/sw.js` for: `dangerouslySetInnerHTML`, `innerHTML`,
`outerHTML`, `insertAdjacentHTML`, `document.write`, `eval(`, `new Function`, `Function(`,
`srcdoc`, `<iframe`, `DOMParser`, `createContextualFragment`.

**Zero occurrences of every one.** All user text renders as React children. There is no
markdown renderer and no HTML sanitiser, because there is no HTML rendering to sanitise.

The single `javascript:` match is a *comment* at `FeedbackReview.jsx:265` explaining why
the user-supplied `pageUrl` is rendered as text and not as an anchor — the developer
already reasoned about this correctly.

Every `href`/`src`/`to` binding was reviewed. All are either literals, server-generated
ids interpolated into a fixed path, or `getAttachmentUrl()` output, which hardcodes scheme
and host. `NotificationBell`'s `to={n.link ?? '/dashboard'}` reads a server-written column.

### NEW FINDING (not in the original audit) — unguarded `storagePath`, and it was fixed

**`isPublicIdWithinFolder` had zero call sites.** The function whose own documentation says:

> *"a hostile client could report anything — including a public_id belonging to a different
> user's file, which would attach someone else's private image to a ticket. […] This is the
> IDOR guard for attachments. Without it, `storagePath` is attacker-controlled and points
> anywhere in the account."*

…was written, **tested (6 tests)**, and never wired into anything. Tested dead code.

The audit stated the delete endpoint used it. It does not — `uploadRoutes.js:136-153`
carried its own inline equivalent. So DELETE **was** correctly guarded; the audit was
wrong about the mechanism and right about the outcome.

The gap was on the **create** paths, which had no equivalent at all:

| Endpoint | Field | Validation before this fix |
|---|---|---|
| `POST /api/tickets` | `attachments[].storagePath`, `.thumbPath` | `z.string().min(1).max(500)` — shape only |
| `POST /api/feedback` | `screenshotPath` | same |

The browser learns a `public_id` by uploading and reading Cloudinary's response
(`uploads.js:174`) and sends it back for persistence. A hostile client sends anything.

**Exploitability today: MEDIUM.** Delivery is a public bucket of UUID paths, so there is no
confidentiality boundary to cross by re-pointing — you must already know the UUID. Real
impacts: attach a known-URL image belonging to someone else to your own ticket; create rows
pointing anywhere in the storage account including outside this deployment's folder; and
**deny another user their own cleanup** — `DELETE /api/uploads/:publicId` refuses when a
`ticket_attachments` row references the id (`uploadRoutes.js:156`), so referencing a
stranger's un-attached upload pins it permanently.

**Severity after Phase 1: HIGH.** With a private R2 bucket and a delivery Worker
authorising by "which ticket references this key", attaching someone else's private object
to your own public ticket authorises you to read it. That is a straightforward
confidentiality break. **This is precisely why it is fixed before the storage migration
rather than during it.**

### Fix

`isClaimableUploadPath(publicId, { ownerId, kind })` in `cloudinaryService.js`, new. One
definition of the rule, used by all three endpoints:

1. within this deployment's root folder, and
2. a **direct child** of either `<root>/<sub>/u/<callerId>/` (proven ownership) or
   `<root>/<sub>/anon/<uuid>/` (possession of two unguessable UUIDs — the anonymous folder
   segment is recorded nowhere by design, so shape is the only checkable property)

`kind` restricts to one subfolder. A ticket signature must not be redeemable as a feedback
screenshot: a ticket image can be visible to other students, a feedback screenshot is only
ever read by staff.

`thumbPath` is validated on the same terms. Nothing writes it today, but the column and
validator both accept it, and an unchecked second path field is the same bug waiting for
its first caller.

`uploadRoutes.js` DELETE was **refactored onto the shared predicate**, removing its
duplicate inline copy. The shared version is slightly stricter — it requires a direct child
and a real UUID shape rather than `includes('/u/<id>/')` and `[0-9a-f-]{36}` — and no path
`buildUploadSignature` can produce is affected, because it only ever emits
`<root>/<sub>/<scope>/<uuid>`.

Rejections are logged as `upload.path_rejected` with the attempted path.

### Validation

`backend/tests/cloudinary.test.mjs` — **15 new tests, all passing** (35 in the file). Covers
the IDOR case, user-id prefix collision (`user-11` vs `user-1`), cross-subfolder redemption
both ways, path traversal, nested paths, non-UUID anonymous segments, paths outside the
deployment folder, the folder itself with no object under it, an unknown `kind`, and —
importantly — that a **missing `ownerId` does not make the owned branch pass**, since
`u/undefined/...` is a path an attacker can write literally.

## 0B.3 Secrets audit — COMPLETE

### No secret is exposed

- **Zero `process.env` references in `frontend/src`.** Every `import.meta.env.VITE_*` value
  is public by construction.
- **No secret is tracked in git.** `.gitignore` excludes `.env` and `.env.*` with an
  explicit `!.env.example` re-inclusion; `git ls-files` returns only the two templates.
- No service-role key, database credential or Cloudinary secret appears in any bundle.

### Classification

| Variable | Class | Destination after migration |
|---|---|---|
| `SUPABASE_SERVICE_ROLE_KEY` | **SERVER SECRET** (bypasses RLS) | Worker secret via `wrangler secret put`. Never `[vars]`. |
| `DATABASE_URL` | **SERVER SECRET** | **Hyperdrive binding** — the string lives in the Hyperdrive config, so the Worker never holds the credential. A genuine improvement. |
| `DIRECT_URL` | **SERVER SECRET** | **Never in the Worker.** CI-only, for migrations. |
| `CLOUDINARY_API_SECRET` | **SERVER SECRET** | **Eliminated** by Phase 1. Revoke after cutover. |
| `VAPID_PRIVATE_KEY` | **SERVER SECRET** | Worker secret, shared with the Queue consumer. **Regenerating silently kills every existing subscription** (`render.yaml:66-70`). |
| `VAPID_PUBLIC_KEY`, `VAPID_SUBJECT` | PUBLIC | Worker `[vars]`, kept beside the private key so the pair cannot drift |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY` | **SUPABASE CONFIGURATION** — public by design, RLS is the control | Worker `[vars]` + frontend build var |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` | PUBLIC (Cloudinary publishes both) | Eliminated by Phase 1 |
| `CLOUDINARY_FOLDER`, `ALLOWED_ORIGINS`, `NODE_ENV`, `PORT` | Config | Worker `[vars]`; `PORT` becomes **DEPRECATED** |
| `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_API_URL`, `VITE_CLOUDINARY_CLOUD_NAME`, `VITE_APP_VERSION`, `VITE_ASSETS_URL` | PUBLIC (frontend build) | Build-time vars |
| **new:** R2 access key/secret | **SERVER SECRET** | Worker secret, only if SigV4 presigning is used. Prefer the R2 **binding** everywhere else so the credential's blast radius is one code path. |
| **new:** Turnstile secret | SERVER SECRET | Worker secret |
| **new:** Supabase JWKS | **PUBLIC by definition** | Fetched at runtime, cached in KV. Not a secret. |

**Net effect of the migration on secret handling is positive:** two Cloudinary secrets
disappear and `DATABASE_URL` moves out of application config into a Hyperdrive binding.

### Undeclared variables — FIXED

Three variables were read by code but declared in no template, which is how a deployment
ends up with a feature silently switched off:

| Variable | Read at | Consequence when unset | Fixed in |
|---|---|---|---|
| `CLOUDINARY_CLOUD_NAME` / `_API_KEY` / `_API_SECRET` | `env.js:86-88` | `POST /api/uploads/signature` answers **503** — attachment uploads silently disabled | `backend/.env.example`, **`render.yaml`** |
| `VITE_CLOUDINARY_CLOUD_NAME` | `uploads.js:60` | `getAttachmentUrl()` returns `null` — **every attachment renders broken**, no error anywhere | `frontend/.env.example` |
| `VITE_APP_VERSION` | 3 telemetry payloads | crash reports arrive with no version, so a bug cannot be tied to a build | `frontend/.env.example` |

This is audit finding **H3** and blocker **B4**. Declaring them does not set them — it makes
the omission visible in the Render dashboard instead of invisible in production.
`VITE_ASSETS_URL` was added for Phase 1.

### Process risk to carry into Phase 1

`render.yaml` uses `sync: false`, so secrets are prompted and never committed. The
Cloudflare equivalent is `wrangler secret put`, which is equally safe — but
**`wrangler.jsonc` is committed**, so a secret pasted into `[vars]` would be a git leak.
**Add a CI check that fails if any known secret name appears in `wrangler.jsonc`.** Also
port the `missing.length` startup assertion from `env.js:105-111` into a Worker startup
check, so a missing binding fails loudly rather than at first use.

---

# Phase 1 — R2 storage

**Storage layer implemented and tested. Deliberately not wired into any route.**

Nothing outside its own tests imports `r2Service.js`. Routing uploads to R2 is a
separate, deliberate step that must not happen before `storage-inventory.mjs` has
run: the plan forbids touching storage before its contents are known, and it is
still unconfirmed whether Cloudinary is configured in production at all.

## What was built

| File | Purpose |
|---|---|
| `backend/src/lib/sigv4.js` | AWS Signature Version 4 presigning, ~200 lines, no dependencies beyond `node:crypto` |
| `backend/src/services/r2Service.js` | Key scheme, upload authorisation, content confirmation, delete, delivery path |
| `backend/tests/sigv4.test.mjs` | **22 tests**, against AWS's published vectors |
| `backend/tests/r2Service.test.mjs` | **37 tests**, `fetch` injected so every path runs without a bucket |

## Why SigV4 is hand-rolled rather than `@aws-sdk/*`

Three specific reasons, not a preference:

1. **Bundle size, and it is not theoretical.** Phase 10 moves this code into a
   Worker, where the script limit is 3 MB gzipped on the free plan and 10 MB on
   paid — a bundle that must also carry Prisma. The SDK v3 client plus presigner
   is a large dependency graph. This file adds nothing measurable.
2. **It ports to Workers in shape.** Every primitive used is HMAC-SHA256 or
   SHA-256, both of which exist in Node `crypto` and in Web Crypto. Swapping two
   helpers is the entire port. The SDK would need its Node HTTP handler replaced.
3. **Consistency.** `cloudinaryService.js:84` already hand-rolls Cloudinary's
   SHA-1 signature rather than pulling that SDK, and documents why.

**Verified against AWS's own worked examples**, not against itself:

- the signing key for `iam/us-east-1/20120215` matches AWS's documented hex
  `f4780e2d…db404d`
- the canonical request for AWS's presigned-GET example matches byte for byte,
  and its SHA-256 matches AWS's published
  `3bfa2928…cf58ad04`

## The five Cloudinary guarantees, and what replaces each

Cloudinary was not a bucket; it enforced things. R2 stores whatever bytes it is
given. Each guarantee needed a named replacement or the migration would be a
security regression dressed as a cost saving.

| # | Cloudinary did | Replacement | Verified by |
|---|---|---|---|
| 1 | `allowed_formats` + `resource_type: 'image'` — decoded the upload and refused a PHP file renamed `.jpg` | **Magic-byte inspection in `confirmUpload()`**, on the bytes as actually stored. Content-Type is never consulted. | tests reject a real PHP web shell, an SVG, and an MP4 that shares HEIC's `ftyp` framing |
| 2 | `fl_strip_profile` — stripped EXIF including GPS at upload time. **A privacy control**: a geotagged photo on an *anonymous* hostel complaint locates the student who sent it | **Private bucket + `metadata=none` on every delivery transformation.** The stored object keeps its EXIF, so the bucket being private is load-bearing rather than defence in depth | `buildDeliveryPath()` returns a same-origin path and a test asserts it is never an R2 URL |
| 3 | `max_bytes: 5 MB`, enforced at upload | **`content-length` as a *signed* header**, so R2 refuses a body of any other size — plus a HEAD re-check in `confirmUpload()`. Both: the first depends on the browser sending the length it declared, the second depends on nothing | a test asserts `X-Amz-SignedHeaders` is `content-length;host` and that a different declared size changes the signature |
| 4 | server-chosen folder from an allow-list | unchanged — the client sends a `kind`, never a path | `buildObjectKey` throws on an unknown kind |
| 5 | server-generated object name; **no user id in an anonymous path** | unchanged, byte-identical key scheme | 50 generated anonymous keys asserted to contain no user id and no `/u/` |

**R2 does not implement presigned POST**, so S3's `content-length-range` policy is
unavailable and an exact signed length is the mechanism that exists. The practical
difference: the client must know the byte count before asking, which it does.

## Why the key scheme is copied rather than improved

`<root>/<sub>/u/<userId>/<uuid>` and `<root>/<sub>/anon/<uuid>/<uuid>`, exactly as
`buildUploadSignature()` produces. Two reasons:

- `isClaimableUploadPath()` already validates this shape and is used by three
  endpoints (see 0B.2). A new scheme would mean a second validator.
- Identical keys mean the migration copies objects and leaves
  `ticket_attachments.storage_path` alone. **A storage migration that also
  rewrites a database column has two ways to fail instead of one.**

A test asserts the generated keys satisfy `isClaimableUploadPath`, so the two
modules cannot drift into disagreement.

## The confirm step, and why it is not optional

Cloudinary made it unnecessary: it decoded every upload as a condition of
accepting it, so the reported `public_id` could be trusted. Without a confirm
step, `storagePath` names an object of unknown content and unknown size.

Order matters and is deliberate:

1. **HEAD first** — size is checked before any bytes are read, so a 400 MB object
   is rejected without downloading it. A test asserts no GET is issued in that case.
2. **Ranged GET of 32 bytes second** — the magic bytes are all that is needed, and
   downloading the rest would reintroduce the bandwidth cost that direct upload
   exists to avoid. A test asserts the `Range` header.
3. **Delete on rejection, immediately** — not left for the weekly orphan sweep. It
   is known-bad now, and a sweep would leave it readable for up to a week by
   anyone holding the key. Tests assert a DELETE is actually issued.

An R2 outage returns `unreachable` and **deletes nothing** — the object may be
perfectly valid and merely unreachable. A test asserts that distinction, because
conflating it would destroy good attachments during an incident.

## Configuration

`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`,
`R2_FOLDER` added to `backend/.env.example` and declared in `render.yaml`.

All `optional`, and the reason is sharper than it was for Cloudinary: **this is
the incoming provider.** During the migration both exist, uploads route to one
while reads resolve from either, and every environment not yet given credentials —
CI, local, the running production instance — must keep booting.

`R2_FOLDER` defaults to `CLOUDINARY_FOLDER` so the two key spaces coincide by
default rather than by remembering.

**The token must be minted with Object Read & Write scoped to the one bucket**,
not account-wide, so a leaked key is bounded to attachments the API could already
reach. **The bucket must be private**, per guarantee 2 above.

## Still outstanding for Phase 1

| Item | Blocked on |
|---|---|
| `POST /api/uploads/authorise` + `POST /api/uploads/confirm` routes | nothing — but pointless before the inventory |
| `GET /attachments/*` delivery route with authorisation + Images binding | Cloudflare account |
| Frontend `lib/uploads.js` second backend | the routes above |
| Copy Cloudinary and Supabase Storage objects, verify by size and checksum | inventory + credentials |
| Dual-read for one academic term, then Cloudinary removal | the copy |

---

# Phase 2 — Frontend to Cloudflare

**Deploy configuration complete and validated. DNS cutover blocked on account access.**

## What was built

`frontend/wrangler.jsonc` — Workers static assets, with `staging` and
`production` environments.

## Workers static assets, not Pages

Two concrete reasons beyond following Cloudflare's current guidance:

1. **Requests that resolve to a static asset are free and unlimited, and there is
   no storage charge.** The entire frontend therefore costs nothing to serve at
   any traffic level — the largest single line item removed from the bill.
2. **Phase 10 puts the API on Workers.** One product means one deploy tool, one
   observability surface and one place secrets live, which is the consolidation
   this migration exists for. Pages would keep two.

**There is deliberately no `main` entry.** Nothing is server-rendered, so no
request needs to invoke a script and none does. Adding one would convert free
asset requests into billed invocations for no functional gain.

## SPA routing

`"not_found_handling": "single-page-application"` — the equivalent of the
`rewrites` block in `vercel.json`. The alternative, `404-page`, would return the
status a crawler reads as "this route does not exist" for every deep link.

Noted honestly: a genuinely wrong URL renders the app's own 404 route with HTTP
200. That is inherent to a client-routed SPA and is exactly what Vercel does
today, so it is not a behaviour change.

## No bindings, no secrets

Neither environment declares either, and that is the reason this phase is
low-risk. Every value the frontend needs is baked in at build time by Vite and
all of them are public by construction. **There is nothing here to leak.**

The build is environment-specific and runs before wrangler:

```
staging:     VITE_API_URL=https://api-staging.<domain> npm run build
production:  VITE_API_URL=https://api.<domain>         npm run build
```

`npm run build` also regenerates `dist/_headers` with a CSP whose `connect-src`
names that exact API origin, read back out of the built HTML — **so a staging
build cannot ship a policy that allows the production API.**

## New guard: no secret in a committed Cloudflare config

This is the process risk recorded as R12, and it is now enforced rather than
noted.

`render.yaml` makes the safe choice the only writable one: every secret is
`sync: false`, a declaration that the value lives in the dashboard. **A committed
`wrangler.jsonc` has no such distinction** — `vars` and `wrangler secret put` are
both objects of string keys, and nothing in the syntax stops a service-role key
being pasted into the committed one during a late deploy. Once it is in a commit
it is in the history.

`scripts/check-worker-secrets.mjs`, wired into `npm run verify`, checks three
things:

1. **No secret name** appears as a key, matched by case-insensitive substring so a
   variable invented later still trips it. A four-entry allow-list covers the
   values that are public by design, each justified in a comment.
2. **No credential-shaped value**, by shape — JWT, postgres URL with a password,
   AWS access key id, GitHub token, long hex or base64 blob. This is the more
   important half: name matching only catches a secret stored under a name
   somebody anticipated.
3. **`.dev.vars` is gitignored**, since it is wrangler's local secret file and the
   one most likely to be created in a hurry.

Findings print the key and **never the value** — printing it would move the secret
from a config file into a build log.

**Validated by 18 tests** (`backend/tests/checkWorkerSecrets.test.mjs`) that feed
it the mistakes it exists to catch: the service-role key in a vars block, every
secret name from `.env.example`, a JWT hidden under `GREETING`, a
service-role-shaped JWT pasted into the legitimately-named `SUPABASE_ANON_KEY`.
And the false positives that would push someone toward disabling it: comments that
name secrets, Cloudflare binding declarations, content-hashed filenames,
compatibility dates. **A guard only ever observed passing is not a guard.**

## Still outstanding for Phase 2

DNS onto Cloudflare with the origin unchanged; a staging deploy; the full
25-route/5-guard test matrix; a week of `Content-Security-Policy-Report-Only`
before enforcing; then the apex cutover with Vercel left live.

---

# Phase 3 — Backend preparation

## 3.1 API inventory — DONE

`backend/scripts/api-inventory.mjs` generates `API_INVENTORY.md`.

**131 endpoints, matching the audit's hand count exactly.** `--check` exits
non-zero on drift and is CI-ready.

| Router | Endpoints |
|---|---:|
| `/api/dev` | 55 |
| `/api/tickets` | 19 |
| `/api/admin` | 18 |
| `/api/departments` | 8 |
| `/api/feedback` | 8 |
| `/api/announcements` | 7 |
| `/api/notifications` | 7 |
| `/api/auth` | 4 |
| `/api/uploads` | 2 |
| `/api/client-errors` | 1 |
| `server.js` root | 2 |

### Generated, because an inventory nobody trusts is worse than none

A hand-written table of 131 rows is stale by the second commit. During the Hono
port this is the checklist, and **a missing row is a silently unported endpoint.**

### Static analysis, and the trade-off stated plainly

Walking `app._router.stack` would be more accurate — it reports what is mounted
rather than what the source appears to mount. Rejected for now because importing
`server.js` starts a listening server, registers SIGTERM handlers, launches the
event-loop sampler and pays the 1,965 ms moderation warm-up. Making the app
importable means extracting an `app.js` from the entry point: the right move when
the Hono port begins, since it needs the same seam, and the wrong one to make in
order to build a reporting tool.

The tripwire against the audit's hand count is what makes the trade-off safe, and
**it earned its place immediately** — the first run reported 130 against 131. The
missing endpoint was `GET /api/dev/whoami`, defined in `dev/index.js`, which the
extractor read only for its `router.use` mounts. One line, and without the
tripwire it would have been an endpoint quietly absent from the porting checklist.

### One correction made during implementation

The first extractor brace-matched forward from `router.get(` to find the end of
each call. That is the obvious approach and it was wrong: handler bodies contain
parens inside strings, comments and regex literals, so the depth counter drifted —
some blocks swallowed the following route, others truncated. The visible symptom
was a classifier attributing `authCacheStats` to `/api/dev/connections` while
missing it on `/api/dev/errors`: **plausible-looking output that was quietly
wrong.** Replaced with slicing from one registration to the next, which needs no
tokenizer and cannot drift.

### What the classification column is, and is not

Counts and metadata — method, path, middleware chain, guards, limiter, cache
header, Prisma models — are **exact and verified.** That is the part that matters.

The Worker compatibility class is a **first pass, not a verdict**: 111 GREEN,
7 YELLOW, 13 RED against the audit's hand analysis of 106/17/8. It is
pattern-matched, so it under-reports YELLOW (several need judgement no pattern
captures) and over-reports RED where a composite endpoint merely mentions
per-process state alongside work that ports cleanly. It also attributes helper
code after a file's last route to that route. **Section 6 of the audit is
authoritative**; this column exists so nothing is forgotten, not to replace it.
The generated document says so at the top rather than letting a reader assume
otherwise.

### It independently reproduced an audit finding

The `Limiter` column shows `POST /api/departments`, `PATCH /api/departments/:id`
and `DELETE /api/departments/:id` as `inherited (apiLimiter)` while every other
admin write shows `adminWriteLimiter`. That is audit finding **M7**, surfaced by a
tool that was not told to look for it.

### Also visible in the generated table

The Phase 0A.5 cache headers are recorded — `/api/announcements` and
`/api/tickets/stats` both now show a window where they previously showed `none`.

## 3.2 Response compatibility harness — NOT DONE

Audit blocker **B6**, and the most important remaining piece of Phase 3. There is
no component test layer in the frontend and no response-level contract test across
the 131 endpoints, so a framework rewrite without response diffing is a guess.

The inventory is the input it needs, so it is now unblocked. Design constraints
already known: volatile fields (`X-Request-Id`, timestamps, generated UUIDs,
`Date`, latency numbers) must be normalised before comparison, and the harness
needs both an unauthenticated and a bearer-token mode.

## 3.3 Prisma 5.15 to 7.x — NOT DONE, deliberately

Audit blocker **B1**. The brief requires the ORM upgrade to land on existing
infrastructure, with full tests, before the platform move — so the two risks are
never debugged together. That sequencing needs a live database to validate
against, which this session did not have. **Attempting it blind would violate the
separation the brief asks for.**

---

# Operator answers, 2026-09-05 — and what they changed

Four answers arrived that resolved a blocker and redirected a phase.

## B4 RESOLVED: Cloudinary holds nothing, and uploads are broken in production

> *"Images show. But after I migrated to cloudinary, I could no longer upload because I hadn't configured cloudinary in env. But images that I uploaded while I was using supabase storage still show. It's still a legacy fallback."*

Three facts, and each one changes something:

1. **The Cloudinary account holds zero objects.** Credentials were never set, so
   `isCloudinaryConfigured()` has been false and `POST /api/uploads/signature`
   has been answering 503 since the switch.
2. **Attachment upload is currently broken in production.** Not degraded — a
   student attaching a photo to a hostel complaint cannot.
3. **Every attachment that displays comes from the Supabase Storage fallback** at
   `frontend/src/lib/uploads.js:203-231`, which was written as a compatibility
   shim for pre-migration rows and is in fact carrying the entire feature.

### What this changes about Phase 1

The audit and the plan both assumed a Cloudinary-to-R2 migration with a dual-read
period. **There is nothing in Cloudinary to migrate.** Phase 1 is now:

| Was | Is |
|---|---|
| Copy Cloudinary objects to R2, verify, dual-read, remove Cloudinary | **Never configure Cloudinary.** R2 replaces it directly. |
| Copy Supabase Storage objects as a secondary legacy concern | **Supabase Storage is the only source of existing objects** and the only copy that matters |
| Storage migration is a cost optimisation | **Configuring R2 fixes a live production bug** — it is the only way attachment upload starts working again |

That reprioritises Phase 1 from "worth doing for the year-2 bill" to "the fix for
a broken feature", and it removes the dual-provider complexity entirely.

### Configuration reversed accordingly

Last session declared `CLOUDINARY_*` in `render.yaml` and `.env.example` on the
reasoning that an invisible omission is worse than a visible one. That was right
about the omission and wrong about the remedy: with this answer, a declared
`CLOUDINARY_API_SECRET` is an **invitation to fix uploads by configuring a
provider that is being removed in the same migration** — which would also create
the only Cloudinary objects that have ever existed, and they would then need
migrating.

The declarations are now blank with an explicit `DO NOT CONFIGURE` block naming
the date, the reason, and where to go instead. Same for
`VITE_CLOUDINARY_CLOUD_NAME`.

### One correction to the audit

`CLOUDFLARE_MIGRATION_AUDIT.md` §11.2 estimates ~1,800 Cloudinary uploads/month
and ~6.5 GB of cumulative Cloudinary storage, and §18.5 names **Cloudinary as the
service most likely to become the largest monthly cost** at ~$89/month in year 2.

**That cliff does not exist.** There is no Cloudinary usage and never has been.
The projection was arithmetically sound and rested on an assumption the operator
has now falsified. The largest avoidable cost is therefore the PostgreSQL host,
as §18.5's second paragraph says — and it is addressed by the retention work
below rather than by a storage migration.

The storage migration is still worth doing, but for the reason above: it is how
uploads start working.

## Email: no institutional addresses, so verification must be optional

> *"Yes [Workspace/365 exists]. But students do not have emails so I am currently using normal mails. So we would need a third party SMTP. Make it possible that I can turn off the need for mail verification in settings."*

This is a better answer than the SMTP recommendation it replaces. Students
register with personal addresses, so:

- **there is no trusted domain**, which is why `restrictSignupDomains` is off and
  the `enforce_signup_email_domain()` trigger has nothing to enforce;
- **relaying through ABUAD's tenant is not the free win** it would have been for
  `@abuad.edu.ng` recipients — sending institutional mail to arbitrary Gmail
  addresses is a deliverability question, not a free one;
- **the toggle is the right primitive.** Turning verification off is not a
  workaround, it is a legitimate configuration for a portal whose users have no
  verifiable institutional identity.

Implemented in full — see below. The SMTP decision is now deferrable
indefinitely rather than blocking.

## Retention: 14 days read, 30 days unread

Changed from the 90/365 the migration first proposed. Recorded in
`14_phase0a_remediation.sql` with the trade-off stated rather than buried: **a
student who does not open the portal for three weeks returns to an empty bell.**
What they have not lost is any of the underlying work — every ticket, comment,
status change and announcement is still there, and `/dashboard` still lists their
reports. Only the "you were notified" markers go.

In exchange, steady-state notifications fall to roughly **4%** of the unbounded
projection instead of 25%, which takes the largest contributor to the Supabase
500 MB limit off the table more or less permanently.

## The other three answers

| Question | Answer | Effect |
|---|---|---|
| Delivery path | same-origin | `buildDeliveryPath` already returns `/attachments/<key>`; `VITE_ASSETS_URL` re-documented as "leave blank", not "set in Phase 1" |
| `app.js` extraction | any time convenient | will be done with Phase 3.2, which needs the same seam for in-process response diffing |
| DEV process/OS metrics | remove them | confirmed; the 13 RED endpoints in the inventory lose those fields rather than reporting zeros |

---

# Phase 0A.3 — Email verification switch — IMPLEMENTED

## What was built

| Piece | Where |
|---|---|
| `app_settings.require_email_verification` | `15_retention_tooling.sql` section A, `schema.prisma`, `settingsRegistry.js` |
| Signup honours it | `authRoutes.js` — `email_confirm: !requireVerification` |
| `POST /api/auth/resend-verification` | `authRoutes.js`, `authSchemas.js` |
| Lockout guard | `adminRoutes.js` PATCH `/settings` |
| `MAIL_SENDER_READY` | `env.js`, `.env.example`, `render.yaml` |
| 15 tests | `backend/tests/emailVerificationSetting.test.mjs` |

## Default OFF, and why that is the important half

`default: false` reproduces today's behaviour exactly: Supabase is asked to
auto-confirm and no mail is sent. A default of `true` would mean a fresh
deployment — or any environment whose settings row cannot be read — creates
accounts that are unconfirmed and unable to sign in, **with no mail server to
confirm them**. The failure would present as a broken signup form rather than as
a missing SMTP configuration, which is the worst possible way for it to present.
There is a test whose only job is to assert that default.

## The lockout guard, and why it is a flag rather than a probe

`PATCH /api/admin/settings` refuses to turn verification **on** unless
`MAIL_SENDER_READY=true`, with a 409 naming the three steps required.

`MAIL_SENDER_READY` is an **operator assertion, not a detected fact**, and the
reason is worth stating: the verification mail is sent by Supabase Auth, and
custom SMTP is configured in the Supabase dashboard. **There is no API this
server can call to find out whether one exists.** Pretending otherwise would mean
guessing.

What the flag buys is that enabling verification becomes a two-step act performed
by two different kinds of person — an operator configures Supabase SMTP and sets
the flag; only then can an admin flip the setting. One click in a UI built for a
student union executive cannot lock out every future registration.

**Only the transition into the enabled state is checked.** Turning it off is
always allowed, whatever the environment says — the recovery path out of a
lockout must never itself be gated. A no-op re-save while it is already on is
also allowed, so a missing env var cannot make the whole settings screen
unusable. Both properties are asserted in the decision-table tests.

## What is honestly not implemented

`admin.createUser` does not send mail — it is the admin API, by design. Delivery
needs two dashboard actions this codebase cannot perform or verify: Supabase's
project-level "Confirm email" setting, and custom SMTP (the built-in mailer is a
few messages an hour and documented as unsuitable for production).

So the toggle controls **what this code does** — auto-confirm or not, and which
screen the signup response asks for — and `resend-verification` calls
`auth.resend`. Whether a mail arrives is untested against a live sender and is
labelled as such in the code. **The OFF path is complete and is the path in use.**

## The resend endpoint's abuse surface

Unauthenticated, because the caller cannot sign in — that is the situation it
exists for. Three things bound mail amplification:

1. `authLimiter` — 10 per 15 min per IP, the same budget as signup.
2. Supabase's own per-address resend interval, so a flood is refused at source.
3. **An identical 202 whether or not the address exists**, is already confirmed,
   or was never registered. A different response would make this the account
   enumeration oracle that `POST /api/auth/check-email` is rate-limited to avoid
   being. It also returns the same 202 when verification is off, so the response
   does not disclose how the portal is configured.

202 rather than 200: the request was accepted, and whether mail arrives is not
something this endpoint can honestly claim to know.

---

# Phase 0A.4 (extended) — Purge tooling — IMPLEMENTED

`backend/prisma/sql/15_retention_tooling.sql` and `backend/scripts/purge.mjs`.

## Two functions, not one, and the reason matters

| | `prune_notifications()` | `purge_notifications_by_age()` |
|---|---|---|
| Role | the standing policy | an operator action |
| Windows | two fixed (14 read / 30 unread) | one arbitrary age |
| Runs | on a schedule, unattended | once, because the DB is near a limit |
| Validation | **enforces** unread window >= read window | deliberately does **not** |

Folding the second into the first would mean either loosening the scheduled
function's validation — removing the guard that stops a typo emptying the table
nightly — or refusing the operator a legitimate request. "Delete everything older
than 7 days regardless of read state" is exactly what the ad-hoc tool is for.
Two functions, two contracts.

## `purge_resolved_tickets()` — the one genuinely dangerous function

**RESOLVED and CLOSED only.** Not REOPENED, which is active work again — that is
the whole point of the status.

**Age from `resolved_at`, and rows with a NULL `resolved_at` are skipped rather
than guessed at.** `updated_at` moves whenever anything touches the row,
including a staff member reading and re-saving it, so a genuinely finished ticket
could look permanently recent. `created_at` would delete long-running open work
that happened to start a year ago. `resolved_at` is the only column that means
"this stopped being live".

**What the cascade takes:** attachments, comments, votes, ratings, and
`ticket_events` — the immutable audit trail for that report. Immutable against
*clients* (`06_security_hardening.sql:497`) is not immunity from its parent being
deleted. That is the real cost and it is why the function defaults to a dry run.

**What survives:** `audit_logs` has no foreign key to tickets, so privileged
actions taken on a purged report stay on record. Who did what remains; the
content goes. That is the right side of the trade.

**It returns the attachment storage keys**, dry run or not. A database cannot
delete an R2 or Supabase Storage object, and cascading away the
`ticket_attachments` rows while leaving the bytes behind converts tracked storage
into untracked storage and *increases* the bill the tool exists to reduce.

## Four guards in `purge.mjs`

1. **Report by default.** `--apply` is required and never implied. `--older-than`
   has no default at all — a purge that deletes "everything older than the
   default" is one absent-minded command from emptying a table.
2. **A JSON export written before any delete, and the run aborts if it cannot
   be.** It carries the ticket *content* — tickets, comments, events, attachment
   paths — not just identifiers. A list of ticket numbers is not a recovery path.
3. **Typed confirmation derived from the live count**, so a stale terminal or a
   copied command cannot approve a batch that no longer matches what was
   reviewed. The pattern `services/devGuards.js` already uses.
4. **Storage deleted after the rows, never before.** If an object delete fails
   the result is an orphan the weekly sweep will find — recoverable, costing
   pennies. The reverse ordering risks a live ticket whose attachment is gone,
   which is a visibly broken report and is not recoverable.

Batch ceiling for tickets is **2000, enforced in SQL**, because a batch nobody
can read is a batch nobody should approve. The report prints the first 40 rows
with comment and event counts, then the totals, and states plainly that
`audit_logs` is unaffected.

## Supporting index

`tickets_resolved_purge_idx on (resolved_at) where status in ('RESOLVED','CLOSED')
and resolved_at is not null`. Partial, because only terminal rows with a
`resolved_at` are ever candidates — keeps the index small on the table with the
second-highest write rate. `tickets_status_idx` leads on status alone and cannot
serve the range.

---

# Inventory drift check: from a number to a ledger

The `--check` tripwire fired on `POST /api/auth/resend-verification` — a
**legitimate** addition, which exposed a design flaw in the check itself.

A bare `EXPECTED_TOTAL` invites the wrong fix: the check fails, somebody edits
the number until it passes, and the tripwire quietly becomes a formality.

Replaced with `BASELINE_TOTAL = 131` plus a `DELTAS` ledger, each entry carrying
the endpoint and a reason. The total is now derived. **The number can only move
when a person writes down what moved it** — a small amount of friction in exactly
the right place. `--check` prints the ledger, so the expected figure is always
accompanied by its justification.

Current: 132 endpoints = 131 baseline + 1 recorded change.

---

# Phase 3 (continued) — the app seam and the contract harness

## 3.0 `src/app.js` extracted from `server.js` — DONE

Approved at any convenient time; done now because Phase 3.2 needs the same seam.

`server.js` used to build the app *and* start it, so the app could not be obtained
without also starting a listener, an event-loop sampler, a ~2s regex warm-up and
four process-level signal handlers. `src/app.js` now assembles and exports the
app; `server.js` imports it and owns everything with a process-wide side effect.

**Nothing about the app changed.** Middleware order, the CORS predicate, body
limits, mount prefixes, the two root routes and the terminal error handlers are
what they were. This is a move.

**`app.listen()` stays unconditional.** The idiomatic way to make an entry point
importable is an "only listen when run as the main module" guard, and it was
rejected: if that detection is ever wrong on the deployment platform, the API
starts and never binds — an outage caused by a convenience. Importing
`src/app.js` is the supported way to get the app.

### Verified

```
app imported in 8859 ms; type = function
router layers reachable: 132
listening handles: 0
```

Zero listening handles: importing the app binds nothing.

### The tripwire earned its keep again, immediately

The inventory reads the mount table from source. Moving it broke that, and
`--check` reported **0 endpoints found, 132 unaccounted for** — a loud failure
rather than a silently empty porting checklist that would have looked like a
passing build. Fixed by pointing the reader at `src/app.js` with `server.js` as a
fallback, matching both `'./src/routes/x.js'` and `'./routes/x.js'` import forms.

## 3.1 (extended) — Runtime cross-check of the inventory

`--verify-runtime` walks the real Express router stack and diffs it against the
static extraction:

```
From source        132
From router stack  132
EXACT MATCH — two methods with different blind spots agree.
```

This closes the caveat the generated document carried. The static reader misses an
unusual registration construct; the runtime walk cannot see a route the app fails
to build. **Agreement between two methods with different blind spots is a much
stronger claim than either alone**, and it upgrades the inventory from "read from
source" to "read from source and confirmed against the running app". Both are kept
rather than switching to runtime alone, precisely because they fail differently.

Mount prefixes are recovered by unescaping `layer.regexp.source` — Express does
not retain the mount string — and `'/:publicId(*)'` is normalised so the wildcard
suffix Express keeps does not read as a difference.

## 3.2 Response contract harness — DONE (audit blocker B6)

| File | Purpose |
|---|---|
| `backend/scripts/lib/responseShape.mjs` | shape extraction and diffing. Pure. |
| `backend/tests/responseShape.test.mjs` | **33 tests** |
| `backend/scripts/lib/contractCorpus.mjs` | 93 request fixtures + 62 documented exclusions |
| `backend/scripts/contract-test.mjs` | `coverage` / `record` / `compare` |

### Shapes, not values — and why byte comparison was rejected

The obvious design records a response from Express and asserts the Worker returns
the same bytes. It does not work here, for a structural reason: the two are hit at
different times against a live database. Between recording and replay a student
files a ticket, a counter moves, a timestamp advances. Byte comparison reports
every one as a regression, the output becomes noise, and **a noisy contract test
gets switched off — which is worse than not having one.**

What must not change during a framework port is the contract: status code, the
headers clients depend on, and the set of keys with their types and nullability.
`ticket.upvoteCount` being 3 rather than 4 is data. `upvoteCount` becoming a
string, or disappearing, is a broken client.

The test file is split to make that explicit — one suite asserts **real breakages
ARE caught**, another asserts **ordinary data movement is NOT caught**. Both
matter equally.

### Design decisions worth recording

**Strings are classified, not just typed.** `'string'` alone would let a UUID
become an arbitrary string or an ISO timestamp become a Unix epoch without
complaint — both breaking for a client. Narrowed to
uuid / date-time / email / url / empty / string.

**Arrays reduce to a union of element shapes.** A list of 3 tickets and a list of
5 have the same shape, which is what makes this usable against live data. An
empty array is `unknown` and matches anything, so a page that happens to be empty
is not a change.

**A key present on only some array elements becomes `type|absent`** rather than a
difference. Without this, a ticket list where an optional field is populated on
some rows would report a difference depending on which row came back first.

**Three headers compared exactly**, each because a port can drop it silently:
`content-type` (JSON becoming HTML leaves a client with no useful error),
`cache-control` (the difference between the Phase 0A.5 traffic reduction working
and not), and **`vary`** — `Vary: Authorization` on a `private` response is what
stops a shared browser profile serving one account's data to another. Dropping it
is a data-leak bug no shape comparison would see. There is a test for exactly that.

**`x-request-id` is compared for presence only.** Its value is a fresh UUID per
request, so comparing it would fail always; not comparing it at all would let the
port stop emitting the header `/api/dev/trace/:requestId` depends on.

**Nullability and extra fields are tolerable by default, breaking under
`--strict`.** A field populated on one run and null on the other is the most
common false positive against live data; failing on it would bury real breakages.

### A bug the tests caught

`diffShapes` did not treat `unknown` as matching anything, so an endpoint
returning no rows on one run and two on the other was reported as `unknown[]`
versus `{...}[]` — **precisely the false positive the whole shape approach exists
to avoid.** Found by the test written to assert the property, not in use.

### Record-then-compare, not side-by-side

Side-by-side needs both backends running at once, which is the situation the
migration is trying to *reach* rather than the one it starts from. Recording
Express today produces an artefact that can be committed, reviewed, and compared
against a Worker that does not exist yet.

### The corpus, and what it deliberately does not cover

**Read-only by default.** A contract test that files a ticket on every run
pollutes the database it tests against, and after fifty runs the "ordinary data
movement" the comparison tolerates is data this tool created. Worse, several
mutating endpoints have side effects that are not rows — publishing an
announcement pushes to every active student. Writes are `--include-writes`, and
every write fixture declares what it leaves behind.

```
Endpoints in inventory   132
Fixtures in corpus        93
Endpoints covered         70   (53%)
Deliberately uncovered    62
UNEXPLAINED GAPS           0   (100% accounted for)
```

53% is the real read-only coverage. **"Not covered" and "deliberately not
covered" are different facts, and only one is a gap** — so each of the 62
exclusions carries a written reason, and `--coverage` enforces the distinction
rather than letting it be inferred. The reasons group into: creates a durable
identity, unbounded side effect, writes student-visible content, changes ticket
state, privileged config, notification writes, DEV tooling with side effects, and
destructive.

**Authorisation is itself contract.** Fixtures deliberately send the *wrong* role
at protected endpoints — a student token at `/api/admin/audit`, an ADMIN token at
`/api/admin/settings`, and a **SUPER_ADMIN token at `/api/dev/whoami`**, which
must 403 because `requireDev` is the one guard a super admin fails. A port that
returned 200 there would silently widen the most privileged surface in the
product, and shape comparison alone would not notice.

**The five RED DEV endpoints are recorded precisely because they will change.**
The Worker versions lose memory, CPU, load average and event-loop lag, which you
approved removing rather than reporting zeros. A recording made now turns that
into a reviewable, itemised diff at cutover instead of "the DEV console looks
different".

**Placeholders are resolved at run time**, not hardcoded: the runner discovers a
real ticket, comment, department, announcement, poll, notification and
feature-flag key from list endpoints first. One that cannot be resolved leaves its
fixtures **skipped and reported**, rather than sending a literal `:ticketId` and
recording a 404 as if it were the contract. `:requestId` is captured from an
`x-request-id` during discovery, which is the only way
`/api/dev/trace/:requestId` is testable at all — it needs an id in the in-memory
ring, and the only ones there are from this run.

**A run of skips is not a pass.** `compare` exits non-zero if nothing was actually
compared, and counts `UNPROVEN` fixtures separately from identical ones.

### Tokens

From `CONTRACT_TOKEN_{STUDENT,STAFF,ADMIN,SUPERADMIN,DEV}`, never a file or a
flag. A fixture whose role has no token is skipped and reported, so a partial
token set gives partial coverage rather than a wall of 401s that look like diffs.

## One observed flake, not reproduced

A single run reported `576 tests, 575 pass, 1 fail` with no assertion detail. Two
subsequent full runs were clean at 576/576. Recorded rather than ignored: the
suite now takes ~136s and something timing-sensitive flaked under contention.
**If it recurs, the candidate is a rate-limiter or cache-TTL test with a real
clock** — those are the only time-dependent assertions in the suite. Not chased
on one occurrence, but written down so a second is a pattern rather than a
surprise.




## New

| File | Purpose |
|---|---|
| `frontend/src/lib/refCountedLoop.js` | Reference-counted single-loop primitive |
| `frontend/src/hooks/useNotifications.js` | Shared notification store |
| `frontend/tests/refCountedLoop.test.mjs` | 12 tests for the polling invariant |
| `frontend/scripts/generate-headers.mjs` | CSP + security header generation |
| `frontend/scripts/measure-bundle.mjs` | Critical-path payload measurement |
| `frontend/wrangler.jsonc` | Phase 2 — Workers static assets, staging + production |
| `backend/prisma/sql/14_phase0a_remediation.sql` | Poll trigger fix, retention index, prune function, pg_cron schedule |
| `backend/scripts/repair-poll-counts.mjs` | Historical poll-count repair, backed up and validated |
| `backend/scripts/storage-inventory.mjs` | Phase 0.3 inventory |
| `backend/scripts/verify-backup.mjs` | Phase 0.2 backup fingerprint and diff |
| `backend/scripts/api-inventory.mjs` | Phase 3.1 inventory generator with drift check |
| `backend/src/lib/sigv4.js` | Phase 1 — SigV4 presigning |
| `backend/src/services/r2Service.js` | Phase 1 — R2 storage layer |
| `backend/tests/sigv4.test.mjs` | 22 tests against AWS's published vectors |
| `backend/tests/r2Service.test.mjs` | 37 tests, fetch injected |
| `backend/tests/checkWorkerSecrets.test.mjs` | 18 tests for the committed-secret guard |
| `scripts/check-worker-secrets.mjs` | Repo-wide guard against a secret in a committed Cloudflare config |
| `API_INVENTORY.md` | Generated endpoint inventory |
| `MIGRATION_PHASE_LOG.md` | This file |

## Modified

| File | Change |
|---|---|
| `frontend/src/components/NotificationBell.jsx` | Presentation only; fetching removed |
| `frontend/src/context/AuthContext.jsx` | `resetNotifications()` on 3 session-change paths |
| `frontend/src/hooks/usePortalSettings.js` | `signupClosedMessage` added to the fallback |
| `frontend/src/pages/Signup.jsx` | Reads shared settings instead of its own fetch |
| `frontend/src/pages/{Home,Dashboard,AdminDashboard,TicketDetail}.jsx` | `AbortController` cleanup |
| `frontend/vite.config.js` | `charts` manual chunk removed, with the measurement recorded |
| `frontend/vercel.json` | Security headers + `/icons/*` caching |
| `frontend/package.json` | `generate-headers` in build; `build:enforce-csp`; `bundle:measure` |
| `frontend/.env.example` | 4 undeclared variables |
| `backend/src/config/env.js` | `env.r2` block |
| `backend/src/services/cloudinaryService.js` | `isClaimableUploadPath` |
| `backend/src/routes/ticketRoutes.js` | Attachment path validation; `cacheFor` on `/stats` |
| `backend/src/routes/feedbackRoutes.js` | Screenshot path validation |
| `backend/src/routes/uploadRoutes.js` | DELETE refactored onto the shared predicate |
| `backend/src/routes/announcementRoutes.js` | `cacheFor` on `GET /` |
| `backend/tests/cloudinary.test.mjs` | 15 tests for `isClaimableUploadPath` |
| `backend/.env.example` | `CLOUDINARY_*`, `R2_*` |
| `render.yaml` | `CLOUDINARY_*`, `R2_*` declared |
| `package.json` | `check:secrets`; `test` runs both suites; `verify` gains the secret guard |
| `.gitignore` | `backend/backups/`, `backend/artifacts/`, `.dev.vars*`, `.wrangler/`, `firebase-debug.log` |

## Added in the Phase 1/5/6 round

| File | Purpose |
|---|---|
| `backend/src/routes/attachmentRoutes.js` | authorised delivery from the private bucket |
| `backend/src/lib/supabaseJwt.js` | local access-token verification |
| `backend/tests/supabaseJwt.test.mjs` | 31 tests, including every classic JWT attack |
| `backend/tests/routeGuards.test.mjs` | 12 structural guard assertions over the router stack |

| Modified | Change |
|---|---|
| `backend/src/routes/uploadRoutes.js` | `authorise` + `confirm`; DELETE is provider-aware |
| `backend/src/routes/departmentRoutes.js` | `adminWriteLimiter` on the three unlimited writes (M7) |
| `backend/src/middleware/auth.js` | local/shadow verification; derived JWKS URL and issuer |
| `backend/src/middleware/rateLimiter.js` | limiters carry their configured name |
| `backend/src/config/env.js` | `supabase.jwtMode`, `supabase.jwtSecret` |
| `backend/src/app.js` | `/api/attachments` mounted |
| `backend/scripts/api-inventory.mjs` | reads `src/app.js`; `--verify-runtime`; ledger of 4 deltas |
| `frontend/src/lib/uploads.js` | authorise → PUT → confirm; same-origin delivery URLs |
| `frontend/src/pages/Feedback.jsx` | passes `kind: 'feedback'` |
| `frontend/scripts/generate-headers.mjs` | API origin added to `img-src` |
| `render.yaml`, `backend/.env.example` | `SUPABASE_JWT_MODE`, `SUPABASE_JWT_SECRET` |

---

# Phase 1 (completed) — R2 wired, uploads fixed

Three endpoints added and one made provider-aware. Configuring R2 is now the fix
for the broken-upload bug.

| Endpoint | Purpose |
|---|---|
| `POST /api/uploads/authorise` | presigned PUT for one object of one exact size |
| `POST /api/uploads/confirm` | magic-byte + size validation of what was actually stored |
| `GET /api/attachments/*` | authorised delivery from the private bucket |
| `DELETE /api/uploads/:publicId(*)` | now deletes from R2 when configured |

## Why `authorise` is a new path rather than a changed `signature`

`POST /api/uploads/signature` is retained, still answering 503. Three reasons: the
response shape genuinely differs (a presigned PUT plus required headers, not a
Cloudinary parameter set); its 503 is a **recorded contract** in
`artifacts/contract-*.json`, so removing it at cleanup is a visible diff rather
than an unexplained 404; and a client that has not been redeployed keeps getting the
error it already got instead of a new one.

## The confirm step is not optional

Cloudinary decoded every upload as a condition of accepting it, so the id it
returned could be trusted to name an image of an allowed format and size. R2 stores
bytes. Without confirmation, `storagePath` names an object of unknown content — and
the frontend hands that name straight to `POST /api/tickets`.

Order: **HEAD first**, so a 400 MB object is rejected without downloading it, then a
**ranged GET of 32 bytes**, because the magic bytes are all that is needed. Rejected
objects are deleted immediately rather than left for the weekly sweep: known-bad
bytes should not stay readable for a week by anyone holding the key.

An outage returns 503 and deletes nothing; a bad file returns 400. The client
retries one and not the other, and conflating them makes a transient failure look
permanent.

## Delivery proxies, and uploads do not

The asymmetry is the design, not an inconsistency.

An upload needs one decision — "may this account upload at all" — which a signature
answers, so 5 MB of body goes straight to R2 and never touches this server's heap.
The measured reasoning at `cloudinaryService.js:4-24` still holds.

A download needs a decision about **one specific object**: may this viewer see the
attachment on that ticket? Only this server can answer, because it depends on the
ticket's visibility, the viewer's role and whether it is flagged. A presigned GET
handed to the browser bypasses all of it — which is what a public Cloudinary URL
always did.

Three things this route does that a public bucket cannot:

1. **Authorise**, by delegating to `canViewTicket` — the same function the rest of
   the app uses, so delivery cannot drift from ticket visibility. Feedback
   screenshots are admin-only, always.
2. **Refuse to distinguish "no such object" from "not yours".** Both are 404.
   Distinguishing them confirms the existence of an attachment on a private ticket
   to someone not entitled to know — the same reasoning behind the uniform 404 on
   `/api/tickets/track/:ticketNumber`.
3. **Cache correctly.** `private, max-age=31536000, immutable` — safe because keys
   are UUIDs so bytes at a key never change, and `private` because the response is
   authorised per viewer.

**Honest gap:** the route does not strip EXIF from the image *bytes*. Cloudinary did
that at upload with `fl_strip_profile`; here it needs the Cloudflare Images binding,
which is Phase 10. Until then the privacy property rests on the bucket being private
and this route being the only way in — which is why `buildDeliveryPath` never
returns an R2 URL. Recorded rather than left implicit.

## A latent bug this surfaced

`Feedback.jsx` called `uploadAttachment(screenshot, user.id)` and the uploader
hardcoded `kind: 'ticket'`, so a feedback screenshot was authorised into the
**tickets** namespace. The Phase 0B validation added earlier would have rejected it
at `POST /api/feedback`, which checks the path against `kind: 'feedback'` — a ticket
image can be visible to other students, a feedback screenshot is only ever read by
staff. Fixed by passing `kind: 'feedback'`. No stored object is affected, because
uploads have been returning 503 and nothing was ever written.

## CSP updated

The API origin is now an `img-src` as well as a `connect-src`, because attachments
are served from `/api/attachments/<key>` rather than a bucket URL.
`generate-headers.mjs` adds it automatically from the built HTML's preconnect hints,
so staging and production each get their own.

---

# Phase 5 — local access-token verification

`backend/src/lib/supabaseJwt.js`, **31 tests**. The largest latency win in the
migration, and the most dangerous code in it.

## What it replaces

`resolveSession` calls `supabaseAdmin.auth.getUser(token)` on every cache miss — a
**measured ~200 ms from Lagos** (`authCache.js:8`). That call is the entire reason
`authCache.js` exists: a 5,000-entry Map with a 30 s TTL whose only job is to avoid
paying 200 ms again.

A JWT is self-describing. Verified locally, the round trip is unnecessary — and so
is the cache built to hide it. Removing that cache matters beyond latency: it is
in-process state, and the largest single obstacle to running this API on Workers,
where there is no process to hold it.

## Shadow mode by default, and why that is the important decision

`SUPABASE_JWT_MODE` is `off` / `shadow` / `local`, defaulting to **shadow**: verify
locally *and* call `getUser()`, compare, log any disagreement, and trust
`getUser()`.

The 200 ms only actually disappears in `local`. Shadow mode costs exactly what the
current behaviour costs and buys nothing operationally — which is the point. **A
verifier that wrongly accepts a token is a complete authentication bypass, and it
fails silently: every request succeeds, so nothing looks wrong.** No amount of unit
testing substitutes for running it against real traffic while something else is
still making the decision.

Three disagreement directions are logged separately, because they mean different
things:

| Direction | Severity | Why |
|---|---|---|
| local accepted, remote rejected | **error** | The dangerous one — a revoked session, a rotated key, or a bug |
| local rejected, remote accepted | warn | Safe direction: a spurious 401 rather than a bypass. Still not ready. |
| both accepted, **different `sub`** | **error** | The worst outcome, and the one a naive boolean comparison misses entirely |

## Security properties, each with a test

- **`alg: none` refused.** The original JWT vulnerability is a verifier that reads
  `alg` from the token and honours `none`. The permitted algorithms are an
  allow-list; everything else is refused before any crypto runs.
- **HS256 downgrade refused.** The algorithm-confusion attack re-signs a token as
  HS256 using the *public* key as the HMAC secret. A verifier that dispatches on the
  token's `alg` accepts it, because a public key is not secret. HS256 is not even
  considered unless the caller has configured a symmetric secret.
- **The key's algorithm decides, not the token's header.** A token claiming RS256
  against an ES256 key fails rather than being reinterpreted.
- **Claims are checked only after the signature**, never before. Rejecting on `exp`
  from an unverified token would leak whether a forged token's other claims were
  plausible.
- **Issuer is verified.** Without it, a token from any other Supabase project signed
  by a key this server happens to trust would be accepted.
- **A JWKS outage is `transient`, not "bad token".** Reported distinctly because the
  caller does different things — fall back to the Auth server, or reject.
  Conflating them would sign every student out during a Supabase incident.
- **An unknown `kid` triggers exactly one refetch**, rate-limited to once a second,
  so a stream of forged `kid`s cannot become an outbound request amplifier.
- **Never throws.** An exception would be indistinguishable at the call site from a
  bug in the verifier, and the caller's decision depends on knowing which.

## What it deliberately does not do

**It does not decide whether the account may act.** `is_active` and `role` live in
`profiles`, not in the token, so the profile read stays mandatory in every mode. A
valid signature says nothing about a student deactivated thirty seconds ago, and
treating one as authorisation would be a regression dressed as an optimisation.

## Two signing schemes

ES256/RS256 via the published JWKS is the recommended path and needs no secret at
all. HS256 is supported for a project that has not rotated yet, but requires holding
the project JWT secret — which is symmetric, so this server could then *mint* tokens
as well as check them. `.env.example` says so, and says to remove it after rotating.

Web Crypto rather than a JWT library, so the same code runs in Node and in a Worker.
A Node-only library would have to be replaced during the port, and the replacement
would be this file.

---

# Phase 6 — role and permission hardening

## Structural guard tests

`backend/tests/routeGuards.test.mjs`, **12 tests**, walking the real router stack.

There were already tests that `requireDev` refuses a SUPER_ADMIN, and that role
ranks derive correctly. Those check the guards *work*. Nothing checked they are
**mounted** — and mounting is what a framework rewrite loses. The risk in Phase 10
is not that `requireDev` stops working; it is that one route out of 135 gets ported
without it and nothing notices, because the endpoint still returns 200 for the
account the porter happened to test with.

What is now asserted over the whole surface at once:

- **Every `/api/dev` endpoint inherits `requireDev`** — the property
  `routes/dev/index.js:64` claims in a comment, now asserted against the assembled
  app.
- **Authentication precedes authorisation** on every DEV endpoint, because
  `requireDev` returns 401 without a user and 403 with the wrong role.
- **The boundary is inherited exactly once**, not repeated per handler. If a future
  change moves it onto individual routes, a new handler can be added without it.
- **No unauthenticated write outside a four-entry allow-list**, each with a written
  reason — and a test that the allow-list contains no stale entries, because a stale
  exception is how an allow-list stops being a review artefact.
- **No write behind `optionalAuth` alone**, which never rejects and would make a
  write effectively public.
- **Every privileged write has a purpose-built rate limiter**, with `apiLimiter`
  excluded from that check because it is inherited by everything and would make the
  assertion pass vacuously.
- **A sanity check that the walker found 100+ routes**, so the assertions cannot
  pass by finding nothing.

## Two small production changes to make guards identifiable

Both were needed for the tests and are worth having anyway:

- `requireRole(...)` now returns a **named** function — `requireRole[REP,ADMIN,...]`
  — instead of an anonymous arrow. An Express stack trace previously reported it as
  `<anonymous>`, so a 403 from it was indistinguishable from any other middleware.
- Rate limiters now carry their configured name (`admin.write`, `upload`), which is
  the same string already used in the `ratelimit.exceeded` log line. Leaving the
  function anonymous while logging the name was an inconsistency.

## Finding M7 fixed

`POST /api/departments`, `PATCH /api/departments/:id` and
`DELETE /api/departments/:id` had no `adminWriteLimiter` while every other admin
write did. Added. The generated inventory now shows all six department writes
limited and the three reads inherited, and the structural test keeps it that way.

**A correction worth recording:** the first version of that test matched on the
*export* name (`adminWriteLimiter`) while the middleware reports its *configured*
name (`admin.write`), so it flagged all fourteen privileged writes including the
ones that were correctly limited. Fixed by discovering the names from the module
rather than hardcoding them — a test that reports a false positive on every route is
one that gets deleted.

---

# Phase 4 — Hyperdrive: NOT evaluated, deliberately

The brief asks for a measured comparison of `Workers → Hyperdrive → Supabase`
against `Workers → Supabase` on latency, transaction behaviour, prepared statements,
connection limits and cold/warm behaviour, and says explicitly: *"Do not use
Hyperdrive simply because it is available."*

**That comparison cannot be run without a Cloudflare account and a deployed
Worker.** Writing a verdict from documentation would be exactly the reasoning the
brief prohibits, so there is no verdict here.

What is already established and does not need a test:

- Hyperdrive is **$0 with unlimited queries on Workers Paid**, and the free plan's
  100,000 queries/day is 7.5x short of the modelled ~750,000/day, so Workers Paid is
  a prerequisite either way.
- `lib/prisma.js:62-63` already names `DATABASE_CONNECTION_LIMIT` as the switch for
  a serverless deployment, and the pool-of-5 override is correct for Render and wrong
  for Workers.
- The one behaviour that **must** be tested rather than assumed is the
  transaction-local GUC at `adminRoutes.js:489-491`: `set_config('app.dev_override',
  'on', true)` and the subsequent `profile.update` must land on the same pinned
  connection, or `protect_dev_accounts()` sees no override. This is risk R3 and the
  single go/no-go item for Phase 4.

Phase 4 becomes actionable the moment there is a Cloudflare account. It is not
blocked on anything else.

---

# Phase 7 — rate limiting: NOT started

The Durable Object counter, the WAF rule and Turnstile are designed in section 14 of
the audit and none is implemented. The design decision that matters is already
settled: the native Cloudflare rate-limit binding supports **only 10s or 60s
periods**, while this app uses 5-minute, 15-minute and 1-hour windows across 11
purpose-specific limiters — so a Durable Object is required to preserve the existing
semantics, not merely preferred.

Phase 6 did the part of Phase 7 that does not need Cloudflare: the structural test
that every privileged write is rate limited, and the M7 fix it found.

---

# Phases 7 to 11 — the overnight round

## Phase 7 — rate limiting

`src/config/rateLimitPolicy.js`, `worker/rateLimiterDurableObject.js`, **15 tests**.

**The policy is extracted from the mechanism.** `middleware/rateLimiter.js` couples
what the limits *are* to how they are *enforced*; the policy has to survive the port
and the mechanism cannot. A test asserts the policy table and the live Express
middleware declare **exactly the same eleven limiters**, so a limit cannot silently
differ between the two backends during a phased cutover — a student throttled at 20
comments on one path and 100 on the other is almost impossible to diagnose from a
bug report.

**The Durable Object is justified rather than assumed**, as the brief requires. The
native binding supports **10s or 60s periods only**; every window here is 5 minutes
to 1 hour, and a test asserts none of them is 10s or 60s so the justification cannot
quietly stop being true. KV was rejected on cost — writes at $5.00/M against ~4.5M
monthly requests is $17-40/month, more than the rest of the architecture — and on
consistency, since two concurrent requests can both read "9 attempts".

**Fixed window, not sliding**, deliberately. Sliding is more accurate; matching
`express-rate-limit` exactly is more valuable, because changing the algorithm at the
same time as the platform would make any difference in throttling impossible to
attribute. The boundary-bursting cost is asserted rather than hidden.

**Fails OPEN on infrastructure error.** If the DO is unreachable the choice is
between refusing every request and allowing them unmetered. A rate limiter is a
mitigation, not a correctness control — authorisation is elsewhere — so an outage of
the mitigation must not become an outage of the portal. The WAF rule in front is
still enforcing a ceiling. The opposite decision would be right for a payment
idempotency check; it is not right for this.

**A test found my own arithmetic error.** The boundary-bursting test assumed the
window closed at a wall-clock boundary; it is anchored to the first request, so
filling the quota at T+59s opens a window running to T+119s. The implementation was
right and the test was wrong.

## Phase 8 — caching

Six endpoints now carry a header, up from two:

| Endpoint | Header | Why |
|---|---|---|
| `/api/admin/maintenance` | 30s **public** | Identical for every caller — one of only three genuinely shareable responses |
| `/api/tickets/stats` | 30s private | Five whole-table aggregates on the two pages a spike lands on |
| `/api/announcements` | 60s private | Changes a few times a month |
| `/api/departments` | **300s** private (was 60s) | Changes about once a term |
| `/api/notifications/vapid-public-key` | **86400s public** | A build-time constant; the key pair is stable by necessity |
| `/api/tickets/track/:n` | **60s public** | Eight non-identifying fields, byte-identical for everyone including the uniform 404 |

`public` is used only where the body cannot vary by viewer. Everything else is
`private` with `Vary: Authorization`, because a shared cache holding one student's
ticket list would be a data leak rather than an optimisation.

**`noCache` is now applied at the `/api/dev` router level** — it was exported and
had zero callers, which the audit found as dead code. The DEV console reports live
state a maintainer is about to act on; a cached response there is not a stale read
but a *wrong answer to an operational question*, and reading a 30-second-old
"maintenance: off" before running an emergency toggle is how someone turns
maintenance on twice and off never. Mounted at the router level so a handler added
later inherits it.

## Phase 9 — background and async work

`worker/schedule.js` and `worker/pushQueue.js`, **30 tests**.

**Nine jobs, each with a written reason**, and a test that refuses an entry whose
`why` is shorter than a sentence — a scheduled job nobody can explain is one nobody
can safely change. Each has its own cron expression, asserted, so two never share an
invocation and contend for connections against the instance also serving students.

**A missing handler is a failure, not a no-op.** That is the property that makes
"retention has not run for three months" discoverable on the first invocation rather
than when the database fills. Failures are isolated per job, so a failed orphan
sweep cannot abandon the SLA check.

**The queue is the only thing that needed to be a queue.** One publish fanning out
to 10,000 independent pushes, each needing its own retry. Everything else time-driven
is a Cron Trigger; nothing is a Workflow, because no job here has a second step.

Three behaviours the current implementation lacks entirely:

- **Retry only the failures.** `message.retry()` would re-deliver the original body
  and re-notify everyone who already received it. Acking and re-queueing the
  remainder makes a retry idempotent from the student's point of view.
- **404/410 is `gone`, not retryable.** Retrying a dead subscription is an infinite
  loop with a guaranteed outcome.
- **Endpoints are never logged.** A push endpoint is a capability URL; a test asserts
  none reaches a log line.

The cost claim is arithmetic, so it is asserted: 10,000 recipients → 200 messages ×
3 ops × 4 broadcasts = 2,400 against 1,000,000 included.

## Phase 10 — Workers scaffolding, NOT a port

`worker/index.js`, `worker/wrangler.jsonc`.

**The 135-handler Hono rewrite is deliberately not written.** It is blocked on the
Prisma 5→7 upgrade, which the brief requires to land on existing infrastructure
first; and porting 135 handlers without the ability to deploy or run the contract
harness against the result would be exactly the blind rewrite the brief forbids.

What exists: the three handlers wired, every binding declared, and `/health`
reporting each binding **separately** — a single "ok" would make a missing KV
namespace and an unreachable database look identical, and those need different
responses.

Unported paths answer **501, not 404**. During a phased cutover a 404 is
indistinguishable from a deleted endpoint, and the symptom of a misconfigured proxy
would look like a bug in the API.

Every `TODO(phase-10)` names what blocks it. Job handlers report
`not-implemented` with the blocker rather than logging a success they did not
achieve.

`wrangler.jsonc` decisions worth noting: the Hyperdrive **session** pooler, not the
transaction pooler, because two poolers disagreeing about connection state cannot
hold the pinned connection the `set_config` transaction needs; the R2 **binding**
preferred over presigning everywhere except the browser upload, so no credential is
needed; KV for exactly one thing; and **no cron triggers in staging**, because a
staging Worker accidentally pointed at production would otherwise delete production
rows on a schedule.

## Phase 11 — observability

`worker/observability.js`, **20 tests** in `costThresholds.test.mjs`.

A **20-row threshold table** in the `Service / Metric / Expected / Warning /
Critical / Action` shape the brief asks for. Every row carries an action, asserted
to be longer than a sentence, because an alert with no action is an alert people
learn to ignore.

Details worth recording:

- **`>=` on both bounds.** A 500 MB threshold against a 500 MB free limit must fire
  *at* 500; an exclusive comparison means the alert arrives after the thing it was
  meant to prevent.
- **The leading indicator is watched as well as the limit.** Notification row count
  moves before database size does.
- **KV writes are watched** because they are the priciest operation in the catalogue
  and the reason the rate limiter is a Durable Object.
- **Not everything is cost.** Shadow-mode disagreement has a warning threshold of
  **1**, because the gate for switching to `local` is zero, not "few".
- **One expected range says `UNKNOWN — never measured`** (database CPU at peak), and
  a test asserts an unknown range must ask for a measurement. That is the largest gap
  in the whole model and inventing a number for it would have hidden it.

Analytics Engine indexes on **route template**, never the resolved path — a resolved
path makes the index unbounded and useless for aggregation. Nothing per-student is
instrumented.

## The flaky test: found and fixed, not noted again

I recorded an intermittent full-suite failure earlier and said a second occurrence
would make it a pattern. It occurred twice more, so I chased it.

`authCache.test.mjs` created a token expiring in **1 second** and then asserted it
was still cached. `node --test` runs files in parallel, and the moderation suite
compiles ~400 regexes — under that contention the second was occasionally spent on
scheduling, the token expired, and `getCachedSession` correctly returned null. **The
test was right; its budget was wrong.**

Widened to 5 seconds — still far below the 30 s TTL, so the capping invariant is
unchanged. My first attempt broke it *deterministically*, because the assertion bound
was a hardcoded `1000` paired with the literal 1-second token. Now derived from the
token's life so the two cannot drift again. **Four consecutive full-suite runs at
686/686.**

## A mistake I made and corrected

I wrote new tests to `backend/tests/observability.test.mjs` — a filename that already
existed — and destroyed 158 lines of existing tests for the request-context and
logger observability. Caught by `git status` showing a modification where a new file
was expected. Restored from git; my tests moved to `costThresholds.test.mjs`. Both
files now run.

Recorded because this log is meant to be a truthful record rather than a flattering
one, and because the lesson is concrete: check whether a test filename is taken
before writing to it.


---

# What must happen before Phase 1

Ordered. Items 1-4 need access this session did not have.

| # | Action | Blocks |
|---|---|---|
| 1 | **Answer B4:** run `node scripts/storage-inventory.mjs`. Is Cloudinary configured in production, and what is actually stored where? | All of Phase 1. You cannot migrate storage you cannot inventory. |
| 2 | **Verified backup:** `verify-backup.mjs` → `pg_dump` → restore → `--compare` → "BACKUP VERIFIED" | Everything |
| 3 | **Apply migration 14** to staging, then production: `node scripts/apply-sql.mjs prisma/sql/14_phase0a_remediation.sql`, then run verification queries A-F | 0A.2, 0A.4 |
| 4 | **Repair poll counts:** `repair-poll-counts.mjs` (report), review, `--apply` | Data integrity. Do this **before** any migration validates the wrong numbers as correct. |
| 5 | **Enable `pg_cron`** in the Supabase dashboard, re-run migration 14, confirm the job is scheduled | Retention actually running |
| 6 | **Deploy the report-only CSP**, collect violations for a week, adjust, then `build:enforce-csp` | 0B.1 completion |
| 7 | **Record the performance baseline:** run the four existing measurement scripts and commit their output | Proving Phase 2+ improves rather than regresses |
| 8 | **Decide the email sender** (ABUAD IT first; SES or ZeptoMail need approval) | 0A.3 |

## Deferred deliberately

- **Prisma 5.15 → 7.x** — audit blocker B1. Belongs in Phase 3a, on Render, as its own
  deploy, so the ORM change and the platform change are never debugged together. The brief
  requires exactly this separation.
- **`web-push` on Web Crypto** — blocker B2, Phase 3d.
- **DEV console `process`/`os` metrics** — blocker B3. Needs a written scope decision on
  which fields survive before any code is written.
- **The 131-endpoint response-diffing corpus** — blocker B6. The single most important
  piece of Phase 3 preparation, because there is no component test layer and no automated
  way to prove a Hono port is behaviour-identical.
