# ABUAD SRC Portal — Cloudflare Migration Final Report

**Branch:** `migration/cloudflare-phase0`
**Base:** `5d4f6c8`
**Date:** 2026-09-06

> **Nothing in this report has been deployed.** Every claim below is either read
> from code, verified by a test, or explicitly marked as unmeasured. No
> infrastructure was created, no DNS was changed, no production database was
> touched, and no service was decommissioned.

---

# 1. Executive Summary

## What changed

The migration is **implemented and tested up to the point where it needs a
Cloudflare account.** Seven of eleven phases are complete in code; three are
blocked on account access; one — the 135-endpoint Hono rewrite — is deliberately
scaffolded rather than written blind.

**686 backend tests** (from 436 at the branch point, +250) and **52 frontend
tests** (+12) pass. Lint, build, the committed-secret guard, the endpoint-inventory
drift check and its runtime cross-check are all clean.

## The three findings that mattered most

**Attachment upload has been broken in production, silently.** Cloudinary was
introduced as the replacement for Supabase Storage and its credentials were never
set, so `POST /api/uploads/signature` has been answering 503 ever since. The
Cloudinary account holds **zero objects**; every image that displays comes from the
Supabase Storage fallback that was written as a compatibility shim. **Configuring
R2 is the fix for a live bug**, not a cost optimisation — which reprioritised
Phase 1 entirely.

**An IDOR that was written, tested, and never wired in.** `isPublicIdWithinFolder`
had zero call sites. Its own documentation says *"this is the IDOR guard for
attachments; without it storagePath is attacker-controlled"* — and the create
endpoints had no equivalent. Medium severity today because delivery is a public
bucket of UUID paths; **HIGH** the moment a private R2 bucket authorises delivery
by "which ticket references this key". Fixed before the storage migration rather
than during it.

**The notification bell polls twice per tab.** The shell mounts it in both the
desktop and mobile header clusters, and responsive visibility there is CSS-only, so
both instances are always in the React tree. Bell polling was already 35% of all
API traffic; it was doubled. Fixed at the root — a shared store makes duplicate
polling structurally impossible for any number of bells — rather than by deleting a
mount point, which would have re-opened the phone bug the second bell exists to fix.

## The cost picture, corrected

The audit named **Cloudinary as the service most likely to become the largest
monthly cost** at ~$89/month in year two. **That cliff does not exist.** There is
no Cloudinary usage and never has been; the projection was arithmetically sound and
rested on an assumption the operator falsified.

The largest avoidable cost is the **PostgreSQL host** — $25/month when the database
crosses Supabase's 500 MB free limit. And that is triggered by one table:
announcement broadcast rows were 120 MB of the ~450 MB annual growth. Retention at
14/30 days takes steady-state `notifications` to roughly 4% of the unbounded
projection, which removes the trigger more or less permanently.

## Should this still migrate to Cloudflare?

**Yes, and the reasons have shifted.** The cost argument is weaker than the audit
thought — the year-two cliff was imaginary. The operational argument is stronger:
the API sleeps and takes ~50 seconds to answer the first request of the day, kept
awake by a GitHub cron with a 60-day fuse; rate limits only hold because the
deployment is a single instance; there is no scheduler, so seven pieces of
necessary work simply do not happen; and compute sits in Oregon serving students in
Nigeria.

---

# 2. Final Architecture

```
                          Cloudflare DNS + WAF rule + Turnstile
                                          |
            +-----------------------------+-----------------------------+
            |                                                           |
  Worker: abuad-src-web                                     Worker: abuad-src-api
  static assets (Vite dist/)                                        (Hono)
  free + unlimited requests                                            |
  _headers: CSP + 5 more            +---------+---------+--------+------+-------+
  SPA fallback                      |         |         |        |              |
                            Hyperdrive    R2 (private)  KV    Durable      Analytics
                                 |        + Images    (JWKS)  Object        Engine
                      Supabase PostgreSQL   binding          RateLimiter   (requests,
                      (schema unchanged)                                     usage)
                                 |                              |
                      Supabase Auth (unchanged)          Queue: push fan-out
                      JWT verified LOCALLY via JWKS         -> consumer + DLQ
                      -- no per-request Auth call --
                                                        9 Cron Triggers
                                                        (retention, sweeps,
                                                         SLA, keep-alive)
```

Two providers. Supabase keeps the database and authentication; Cloudflare becomes
the execution and delivery layer.

---

# 3. Migration Summary

| Component | Before | After | Status |
|---|---|---|---|
| Frontend hosting | Vercel | Worker static assets | **Config complete**, DNS cutover pending |
| API | Render (Express, 1 instance, Oregon) | Worker + Hono | **Scaffolded.** Handlers not ported — see §9 |
| Database | Supabase PostgreSQL | Supabase PostgreSQL, via Hyperdrive | **Unchanged by design.** Hyperdrive unevaluated |
| Auth | Supabase, `getUser()` per request | Supabase, local JWKS verification | **Implemented**, shadow mode by default |
| Attachment upload | Cloudinary (unconfigured → 503) | R2 presigned PUT + confirm | **Implemented**, needs credentials |
| Attachment delivery | Public Cloudinary URL | Authorised `/api/attachments/*` | **Implemented** |
| Legacy attachments | Supabase Storage | Supabase Storage, unchanged | **Deliberately untouched** |
| Rate limiting | `express-rate-limit`, in-process | Durable Object | **Implemented**, not wired to routes |
| Scheduled work | none | 9 Cron Triggers | **Dispatcher done**, handlers stubbed |
| Broadcast fan-out | un-awaited IIFE, no retry | Queue + consumer + DLQ | **Logic done**, web-push missing |
| Telemetry | in-process rings | Analytics Engine | **Writers done** |
| Security headers | none | CSP + 5 headers, generated | **Implemented**, report-only |
| Notification retention | none | 14/30 days via pg_cron | **Implemented**, migration unapplied |
| Purge tooling | none | notifications + resolved tickets | **Implemented**, migration unapplied |
| Email verification | hardcoded off | portal setting, default off | **Implemented** |

---

# 4. Audit Findings Remediation

| Finding | Status | Fix | Validation |
|---|---|---|---|
| Duplicate NotificationBell polling | **FIXED** | Shared module store over a reference-counted loop | 12 tests: N subscribers → 1 loop, 0 when none |
| Poll vote double-counting | **FIXED** (bug) / **READY** (data) | Dropped the trigger that cannot handle UPDATE; repair script with before-image + typed confirmation | Migration 14; verification queries embedded |
| Email verification disabled | **RESOLVED DIFFERENTLY** | Portal setting, default off, gated by `MAIL_SENDER_READY` | 15 tests incl. the lockout decision table |
| No notification retention | **IMPLEMENTED** | 14/30 days, batched, dry-run default, pg_cron | Migration 14 + 15 |
| Unnecessary API traffic | **REDUCED** | Shared store, 6 cache headers, AbortControllers, `-108.87 kB` critical path | Measured before/after, artifacts committed |
| No CSP | **IMPLEMENTED** | Generated, hash-verified, report-only | Hash independently recomputed |
| **H3** Cloudinary unconfigured | **RESOLVED** | Confirmed zero objects; R2 replaces it; `DO NOT CONFIGURE` blocks added | Operator confirmation |
| **H4** Rate limits single-instance | **DESIGNED** | Durable Object; policy extracted as data | 15 tests; policy asserted equal to middleware |
| **M7** Three unlimited department writes | **FIXED** | `adminWriteLimiter` added | Structural test over all 135 endpoints |
| **M9** Icons cached immutably | **FIXED** | `/icons/* max-age=604800` | In generated `_headers` |
| **NEW: unguarded `storagePath`** | **FIXED** | One shared `isClaimableUploadPath` on all three endpoints | 15 tests incl. anonymity |
| **NEW: feedback screenshots in the tickets namespace** | **FIXED** | `kind: 'feedback'` passed | Would now be rejected server-side |
| **NEW: `noCache` dead code** | **FIXED** | Applied at the `/api/dev` router level | — |
| **NEW: flaky test** | **FIXED** | 1-second real-time budget widened to 5s and the bound derived | 4 consecutive clean full runs |
| **B1** Prisma 5.15 | **NOT DONE** | — | Blocked: needs a live DB, and the brief requires it to land separately |
| **B2** `web-push` in Workers | **NOT DONE** | — | Blocked: needs real FCM/Mozilla/Apple endpoints |
| **B3** DEV process metrics | **DECIDED** | Operator approved removal over reporting zeros | Recorded; code not yet changed |
| **B6** No contract test | **DONE** | Shape-diffing harness, 100% of endpoints accounted for | 33 tests |

---

# 5. Cloudflare Services Used

## Required

| Service | Why it is required |
|---|---|
| **Workers** (2) | The execution layer. Static-asset requests are free and unlimited. |
| **R2** | Replaces Cloudinary *and* Supabase Storage. $0 egress. Configuring it fixes broken uploads. |
| **Hyperdrive** | The only thing that makes this a port rather than a rewrite: real PostgreSQL, so 15 functions, 10 triggers, 29 RLS policies and 38 raw SQL sites survive untouched. $0 on Workers Paid. |
| **Durable Objects** (1 class) | **Justified, not assumed.** The native rate-limit binding supports 10s or 60s periods only; all eleven limiters use 5-minute to 1-hour windows. KV would cost $17-40/month in writes and is eventually consistent. |
| **Queues** (1) | The only work needing durable per-message retry: one publish fanning out to 10,000 independent pushes. ~2,400 ops/month against 1M included. |
| **Cron Triggers** (9) | Seven pieces of necessary work that currently do not happen at all. |
| **KV** (1 namespace) | Exactly one use: the JWKS cache. |
| **Analytics Engine** (2) | In-process rings show a random 1/N sample in a Worker and report it as the whole picture. |

## Optional — recommended but not implemented

**Images binding** for `metadata=none`, `format=auto`, `width=1600`. Replaces
Cloudinary's `fl_strip_profile`, which is a *privacy* control: a geotagged photo on
an anonymous hostel complaint locates the student. Until then the property rests on
the bucket being private and the delivery route being the only way in — recorded as
a gap, not glossed. **WAF rate-limiting rule** and **Turnstile** are designed and
not created.

## Rejected

| Service | Why |
|---|---|
| **D1** | Would delete 15 PL/pgSQL functions, 10 triggers, 29 RLS policies, ~30 column grants and ~20 catalog queries that eight DEV endpoints depend on entirely. Its 100-bound-parameter cap breaks `notification.createMany` at the exact call site that is already the #1 bottleneck. Its 6-connection cap reverses a measured performance fix. **And it costs the same as Hyperdrive: $0.** |
| **Workflows** | No job here has a second step. Complexity without a requirement. |
| **Pages** | Workers static assets instead: same free unlimited requests, one product for frontend and API. |
| **Cloudflare Access** | The portal has its own role model; a second authorisation layer would be two places to get it wrong. |

---

# 6. Cost Analysis

| | Current | Recommended |
|---|---|---|
| Today | **$0-7/month** (Render free, with ~50s cold starts) | **$5/month** |
| Month ~12 | **$32/month** | **$5-6** with retention; **$30-31** without |
| Year 2 | **$32-52/month** | **$6-8** |

Year 2 is **corrected downward** from the audit's $121-141: that figure assumed a
Cloudinary bill that will never arrive.

Cloudflare is a flat **$5/month** Workers Paid minimum absorbing the whole modelled
workload at 10,000 students: 6.1M requests against 10M included, ~30M CPU-ms
against 30M, Hyperdrive unlimited, R2 under the 10 GB free allowance for a year,
Queues and KV inside their tiers.

**Largest single cost: the PostgreSQL host**, at $25/month if Supabase Pro becomes
necessary — 80% of a $31 bill. It is triggered by database size, which is driven by
one table, which retention addresses. **That fix is worth more per hour than the
entire platform migration.**

**Lowest-confidence figure: Worker CPU per request** (3-8 ms, estimated). It must be
measured; a threshold at 15 ms is in the observability table for exactly that.

---

# 7. Performance Comparison

**Measured:**

| Metric | Before | After | How |
|---|---|---|---|
| Critical-path payload | 278.19 kB gzip | **169.32 kB** (−39.1%) | `measure-bundle.mjs`, artifacts committed |
| Critical-path assets | 10 | 9 | same |
| Bell requests per tab/hour | 120 | **60** | code: one poll loop, 12 tests |

**Arithmetic from a measured model, not measured directly:** ~−1.5M requests and
−4.5M database queries per month at 10,000 students; ~−16,000 aggregate scans/day
from the `/stats` cache header; −200 ms per authenticated request once
`SUPABASE_JWT_MODE=local`.

**Not measured, and the honest gap:** no before/after endpoint latency, because no
baseline was ever recorded and the scripts to record it need production
credentials. **Do this before Phase 2 cutover** or no regression is provable. The
audit's own concurrency claims remain unverified — `LOAD_TESTING.md:5-8` still
stands.

---

# 8. Security Improvements

**Fixed**

- Unguarded `storagePath`/`screenshotPath` on both create endpoints (would become
  HIGH under private-bucket delivery)
- Feedback screenshots authorised into the tickets namespace
- Three privileged writes with no rate limiter
- `noCache` never applied to the DEV console, which reports live state a maintainer
  acts on
- Icons cached immutably despite not being content-hashed

**New protections**

- CSP with a build-verified inline-script hash, plus `nosniff`,
  `Referrer-Policy`, a 19-feature `Permissions-Policy`, COOP and HSTS. No
  `unsafe-eval`; no `unsafe-inline` in `script-src`. One documented exception:
  `style-src-attr`, because React renders `style={{…}}` as an attribute — scoped so
  inline `<style>` elements remain refused.
- Authorised attachment delivery. A leaked URL no longer grants permanent access to
  an attachment on a private or flagged ticket, which a public Cloudinary URL always
  did.
- Magic-byte content validation replacing Cloudinary's decode check. Tests reject a
  real PHP web shell, an SVG, and an MP4 sharing HEIC's `ftyp` framing.
- Local JWT verification refusing `alg:none`, the HS256-with-public-key downgrade,
  algorithm/key mismatch, unknown `kid`, wrong issuer and wrong audience. A JWKS
  outage is `transient` so an incident does not sign every student out.
- Structural guard tests over all 135 endpoints: every `/api/dev` route inherits
  `requireDev`, no unauthenticated write outside a four-entry reviewed allow-list,
  no write behind `optionalAuth` alone.
- A committed-secret guard checking names *and* value shapes, with 20 tests feeding
  it real mistakes.
- Email verification cannot be enabled without a mail sender, so one click cannot
  create accounts that are unable to sign in.

**Remaining**

| Risk | Severity | Note |
|---|---|---|
| Email verification effectively disabled | **HIGH** | The switch exists; a sender does not. Not a platform problem. |
| No bot protection | MEDIUM | Turnstile designed, not created. |
| Refresh token in `localStorage` | MEDIUM | Mitigated by CSP once enforced; no injection sink exists in app code. |
| EXIF not stripped from stored bytes | MEDIUM | Needs the Images binding. Private bucket is the current control. |
| Login IP-keyed behind campus NAT | MEDIUM | Turnstile is the correct fix, not a lower limit. |

---

# 9. Remaining Risks

## Blocked on a Cloudflare account

**Phase 4 — Hyperdrive is not evaluated.** The brief asks for a measured comparison
and says not to adopt it because it is available. That needs a deployed Worker.
Writing a verdict from documentation would be the reasoning the brief prohibits, so
there is none. **The single go/no-go item:** the transaction-local GUC at
`adminRoutes.js:489-491` must land on the same pinned connection, or
`protect_dev_accounts()` sees no override — risk R3.

**Phase 7 partially** — WAF rule and Turnstile are designed, not created. The
Durable Object is written and tested but not wired to any route.

## Deliberately not done

**Phase 10 — the Hono rewrite of 135 handlers.** Blocked on the Prisma 5→7 upgrade,
which the brief requires to land on existing infrastructure first so the ORM change
and the platform change are never debugged together. Porting 135 handlers without
the ability to deploy or run the contract harness against the result would be
precisely the blind rewrite the brief forbids. What exists: the Worker entry, all
bindings, the `wrangler.jsonc`, and `/health` reporting each binding separately.
Unported paths answer **501, not 404** — during a phased cutover a 404 is
indistinguishable from a deleted endpoint.

**Cron job bodies** are stubs that report `not-implemented` with what blocks them.
`runJobs` treats a missing handler as a *failure*, so "retention has not run for
three months" surfaces on the first invocation rather than when the database fills.

**`web-push` on Web Crypto** (blocker B2). The queue's batching, retry-only-failures
and dead-endpoint pruning are implemented and tested; the outbound push is not.
Must be verified against FCM, Mozilla and Apple separately.

## Honest uncertainties

- **Worker CPU per request** is an estimate. It could move the cost model.
- **Supabase compute ceiling** is UNKNOWN and is the only real scaling ceiling.
- **No load test has ever been run**, at any concurrency.
- **No latency baseline exists**, so Phase 2+ improvement is unprovable until one is
  recorded.

## A mistake made and corrected

I overwrote an existing tracked test file (`backend/tests/observability.test.mjs`,
158 lines) by choosing a filename that already existed, destroying its tests.
Restored from git and my new tests moved to `costThresholds.test.mjs`. Both now
run. Recorded because the phase log is meant to be a truthful record, not a
flattering one.

---

# 10. Rollback and Recovery

**Nothing is deployed, so nothing needs rolling back today.** All work is on
`migration/cloudflare-phase0`; `main` is untouched.

## Per component, once deployed

| Change | Rollback | Recovery window |
|---|---|---|
| Frontend on Cloudflare | Revert one DNS record | Minutes. Keep Vercel live 30 days. |
| API on Workers | Per-path route rules in a front proxy | Minutes per endpoint group. Keep Render deployed and warm 30 days. |
| R2 uploads | Env var flip; the read path resolves both | Immediate. Supabase Storage objects are never deleted. |
| Migration 14/15 | Every statement is idempotent; the poll trigger can be recreated from `01` | Immediate |
| Poll count repair | JSON before-image in `backend/backups/` | Manual, from the artefact |
| Ticket purge | JSON export written **before** deletion; the run aborts if it cannot be written | From the artefact only — **there is no undo** |
| `SUPABASE_JWT_MODE=local` | Set back to `shadow` or `off` | Immediate |
| CSP enforcement | Rebuild without `--enforce` | One deploy |

## Database recovery

1. `node scripts/verify-backup.mjs` — fingerprints tables, row counts, 15
   functions, 10 triggers, 29 policies, ~30 column grants, enum labels, sequences,
   indexes, constraints, RLS state
2. `pg_dump` via `DIRECT_URL` (session pooler; the transaction pooler cannot serve it)
3. Restore into a scratch database
4. `verify-backup.mjs --url <scratch> --compare <fingerprint>`
5. **Proceed only on `BACKUP VERIFIED`**

The tooling separately checks `ticket_number_seq` is not behind the highest
`ticket_number` — a sequence restored behind its table is the failure that corrupts
data *after* an apparently successful restore.

## What must stay available during any rollback

- **Render**, deployed and warm, 30 days minimum
- **Vercel**, 30 days minimum
- **Supabase Storage** — indefinitely. It holds every attachment that exists.
- **`.github/workflows/keepalive.yml`** — until the Cron Trigger has run
  successfully for 7 consecutive days. A Supabase free project auto-pauses after 7
  days idle and this is currently the only thing preventing it.
- **Cloudinary** — nothing to preserve (zero objects), but revoke rather than delete
  so a rollback does not need new credentials.

---

# What to do next, in order

1. **Configure R2** — turns attachment upload back on. It has been broken for months.
2. **Verified backup** — `verify-backup.mjs` → dump → restore → compare.
3. **Apply migrations 14 and 15** on staging, then production.
4. **Repair poll counts** — report, review, `--apply`. Before anything validates the
   wrong numbers as correct.
5. **Enable `pg_cron`**, re-run migration 14, confirm the job is scheduled.
6. **Record a latency baseline** — the four scripts exist and their output has never
   been committed.
7. **Cloudflare account + Workers Paid** — unblocks Phases 4, 7 and 10.
8. **Prisma 5 → 7 on Render**, as its own deploy.
9. **Watch shadow-mode logs.** Zero `auth.shadow_disagreement` is the gate for
   `local`, which is worth ~200 ms per request.
10. **Deploy the report-only CSP**, collect violations a week, then enforce.
