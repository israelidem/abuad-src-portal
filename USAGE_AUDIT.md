# SRC Feedback Portal — Infrastructure & Cost Audit

**Audit date:** 2026-08-27
**Commit audited:** `edc9dbb` plus uncommitted working-tree changes
**Scope:** read-only. No file in `backend/`, `frontend/`, `render.yaml`, or any SQL migration was modified.

---

## Audit Methodology

### What I inspected

- **Deployment config:** `render.yaml`, `frontend/vercel.json`, `.github/workflows/keepalive.yml`, `backend/.env.example`, `frontend/.env.example`, `backend/src/config/env.js`.
- **Backend entry point and middleware:** `backend/server.js`, `src/middleware/{auth,rateLimiter,requestContext,httpCache,maintenance,validate,errorHandler}.js`.
- **Every route file:** all 10 non-DEV routers and all 10 DEV routers. Endpoint inventory extracted programmatically from `router.<verb>('<path>')` across `backend/src/routes/**`.
- **Services:** `ticketService`, `pushService`, `authCache`, `settingsService`, `moderationService`, `cloudinaryService`, `devTelemetry`, plus `lib/{prisma,supabase,logger}.js`.
- **Database:** `prisma/schema.prisma` (822 lines, 25 models) and all 14 SQL migration files — indexes, triggers, functions, and RLS policies enumerated by grep.
- **Frontend:** `App.jsx`, `Layout.jsx`, `AuthContext.jsx`, `api.js`, `uploads.js`, `imageCompression.js`, `supabase.js`, `useTickets.js`, `usePortalSettings.js`, `NotificationBell.jsx`, `Dashboard.jsx`, `AdminDashboard.jsx`, `TicketDetail.jsx`, `public/sw.js`, `vite.config.js`.
- **Repo-wide greps** for `setInterval`, `setTimeout`, `cron`, `.channel(`, `realtime`, `onAuthStateChange`, `supabase.storage`, `findMany(`.

### What I could measure directly (code-derived facts)

- The complete endpoint surface: **132 HTTP endpoints** (77 application, 55 DEV-only).
- Exact rate-limit budgets, windows and keying strategy.
- Exact per-request database round-trip counts for every major workflow, by reading the handlers.
- Every index, trigger, RLS policy and database function that exists.
- Which queries are bounded and which are not.
- The actual storage provider (**Cloudinary, not Supabase Storage**), the upload path, the compression settings, the size cap and the accepted formats.
- The complete absence of Supabase Realtime, WebSockets, cron jobs, and background workers.
- The Render plan (`plan: free`), region (`oregon`), and health-check path.
- That Vercel is configured as a **pure static SPA host** — zero functions, zero image optimization, zero SSR/ISR.

### What I had to estimate

- **Behavioural volume.** Nothing in the repository records how many tickets a student files, how often they log in, or how many images they attach. Every traffic figure in §14 rests on stated assumptions.
- **Payload sizes and therefore egress.** I estimated row and response sizes from column types and `select` shapes; I did not measure real responses.
- **Bundle size.** `vite.config.js` has no manual chunking and there is no build output in the repo. Bundle figures are inferred from the dependency list and the lazy-route structure.
- **Provider pricing.** No pricing information exists in the repository. Every dollar figure below is marked as requiring verification against current provider pricing pages.

### Assumptions used throughout

| Assumption | Value | Basis |
|---|---|---|
| Sessions per daily-active user | 1.3/day | Assumption |
| Page views per session | 5 | Assumption |
| Session length | ~8 min (so ~8 bell polls) | Derived from `POLL_MS = 60_000` + assumed session length |
| Tickets filed per student per month | 0.3 | Assumption |
| Comments per ticket | 3 | Assumption |
| Tickets with attachments | 40% | Assumption |
| Images per attached ticket | 1.5 | Assumption; hard cap is `maxAttachmentsPerTicket` default 5 |
| Post-compression image size | ~300 KB | Derived from `MAX_DIMENSION = 1600`, `COMPRESSION_QUALITY = 0.82` |
| Announcements published per month | 4 | Assumption |
| Mean DB round trips per API request | ~5 | Derived by counting `prisma.*` calls per handler |

---

## 1. Executive Summary

**The headline: your architecture is cheaper than you think, and the thing that will actually break is not cost.**

1. **The current stack costs $0/month as configured.** `render.yaml` declares `plan: free`. Vercel is a static SPA with no functions. Supabase and Cloudinary are both usable on free tiers at this scale. There is no evidence in the repository of any paid plan being required *today*.

2. **Your premise about storage is wrong.** The audit brief says "Storage: Supabase Storage." That is no longer true. Attachments were migrated to **Cloudinary** (`backend/src/services/cloudinaryService.js`, `frontend/src/lib/uploads.js`). Supabase Storage is retained only as a read-only fallback for pre-migration rows (`isLegacySupabasePath()` in `uploads.js:225`). Any cost analysis that budgets Supabase Storage is budgeting for a service the code no longer writes to.

3. **There is one genuinely dangerous piece of code, and it is not a cost problem — it is an availability problem.** `broadcastAnnouncement()` (`backend/src/routes/announcementRoutes.js:48`) does an **unbounded** `findMany` over every active student, then `notifyMany` inserts one notification row per student and fans out one `pushSubscription.findMany` query **per recipient**. At 10,000 students, publishing one announcement means 1 unbounded SELECT, a 10,000-row `createMany`, and **10,000 additional database queries** plus up to 10,000 outbound HTTPS requests — all inside one request on a 0.1-CPU / 512 MB Render free instance. This is the single highest-severity finding in the audit. Classification: **CRITICAL**.

4. **Render is doing real work that serverless cannot replicate as-is.** Four pieces of in-process state matter: the auth session cache (`authCache.js`), the rate-limiter memory store (`express-rate-limit` default), the DEV telemetry ring buffers (`devTelemetry.js`), and the pre-compiled moderation regex cache (`textModeration.js`, warmed at boot with a measured 1,965 ms cost and a measured 29× first-comment speedup). Moving to Vercel Functions or Cloudflare Workers does not merely relocate the API — it silently breaks rate limiting, multiplies Supabase Auth calls, empties the diagnostic surface, and pays the regex warm-up on every cold start.

5. **The first thing that will cost you money is Supabase egress, not Supabase compute.** Because the API runs on Render, every row Postgres returns is Supabase egress. At Scenario C (10k registered / 5k DAU) my estimate is ~13 GB/month against a 5 GB free allowance. That, plus database growth from the `notifications` and `audit_logs` tables — which **have no retention or cleanup job anywhere in the codebase** — is what pushes you to Supabase Pro.

6. **Cloudflare would save you very little and cost you a rewrite.** Workers cannot run `web-push` (Node crypto), `express`, or Prisma-over-TCP without significant rework. R2's zero egress is genuinely attractive, but replacing Cloudinary means losing server-enforced `allowed_formats` validation and `fl_strip_profile` EXIF/GPS stripping — the latter is load-bearing for anonymous-ticket anonymity, documented at `cloudinaryService.js:131-135`.

7. **Realistic monthly cost for 10,000 students: $32–$57.** Optimistic $0–$7. That is not a number worth restructuring an architecture over. Spend the effort on the announcement fan-out and a notification retention policy instead.

**If the current architecture is good, say so:** it is good. It is a well-instrumented, defensively-written monolith with a static frontend, a managed database, and direct-to-CDN uploads. That is the correct shape for this workload. The problems are three specific code-level scaling bugs, not the topology.

---

## 2. Current Architecture

### As actually deployed (code-derived)

```
┌──────────────────────────────────────────────────────────────┐
│  Browser (PWA, service worker at public/sw.js)               │
│  React 19 + Vite 8 SPA, 22 lazy-loaded routes                │
└───────┬───────────────┬───────────────────┬──────────────────┘
        │               │                   │
        │ static        │ REST + Bearer JWT │ direct upload
        │ assets        │                   │ (multipart)
        ▼               ▼                   ▼
┌───────────────┐  ┌──────────────────┐  ┌────────────────────┐
│  Vercel       │  │  Render          │  │  Cloudinary        │
│  static host  │  │  Express 4 API   │  │  signed upload +   │
│  0 functions  │  │  plan: free      │  │  CDN delivery      │
│  SPA rewrites │  │  region: oregon  │  │  f_auto, w_1600    │
└───────────────┘  └────────┬─────────┘  └────────────────────┘
                            │
              ┌─────────────┼─────────────┐
              ▼             ▼             ▼
    ┌──────────────┐ ┌────────────┐ ┌──────────────────┐
    │ Supabase     │ │ Supabase   │ │ Browser push     │
    │ Postgres     │ │ Auth       │ │ services (FCM,   │
    │ via pgBouncer│ │ (getUser,  │ │ Mozilla, WNS)    │
    │ port 6543    │ │  admin API)│ │ via web-push     │
    └──────────────┘ └────────────┘ └──────────────────┘

┌──────────────────────────────────────────────────────────────┐
│  GitHub Actions — keepalive.yml, cron */10 * * * *           │
│  curl $API_URL/health  → keeps Render awake AND keeps the    │
│  Supabase project from pausing (health handler runs SELECT 1)│
└──────────────────────────────────────────────────────────────┘
```

### Component-by-component

| Component | What it actually is | Evidence |
|---|---|---|
| **Frontend** | React 19.2 + Vite 8 SPA. 22 lazy routes via `React.lazy`. Tailwind 4 via `@tailwindcss/vite`. `recharts` and the 35-panel DEV console are code-split so students never download them. PWA with service worker: cache-first for `/assets/*` and `/icons/*`, network-first for navigations, **never** caches `/api/*` or `*.supabase.co`. | `frontend/src/App.jsx:31-63`, `frontend/public/sw.js:79-136`, `frontend/package.json` |
| **Vercel** | Pure static host. `vercel.json` contains only SPA rewrites and two `Cache-Control` headers (`/assets/*` → `max-age=31536000, immutable`; `/sw.js` → `max-age=0, must-revalidate`). **No functions, no API routes, no image optimization, no ISR, no SSR, no edge middleware.** | `frontend/vercel.json` (29 lines, entire file) |
| **Backend** | Single Express 4 process. `helmet`, `compression`, CORS allowlist, 1 MB JSON body cap. Mounts 10 routers. Node 22. Deps: `@prisma/client`, `@supabase/supabase-js`, `web-push`, `zod`, `express-rate-limit`. | `backend/server.js`, `backend/package.json` |
| **Render** | `type: web`, `runtime: node`, `region: oregon`, **`plan: free`**, `rootDir: backend`, `healthCheckPath: /health`. | `render.yaml:12-29` |
| **Database** | Supabase Postgres. Prisma with `url = DATABASE_URL` (pooled, port 6543, `pgbouncer=true&connection_limit=1`) and `directUrl = DIRECT_URL` (session pooler, 5432, migrations only). 25 models. | `prisma/schema.prisma:14-18`, `backend/.env.example:38-42` |
| **Auth** | Supabase Auth. Login/reset/refresh happen **client-side** via `supabase-js`. Signup is routed through `POST /api/auth/signup` specifically so domain policy can be enforced with the service-role key. Backend verifies every bearer token with `supabaseAdmin.auth.getUser(token)` then loads the profile row — both cached 30 s in-process. | `frontend/src/context/AuthContext.jsx`, `backend/src/middleware/auth.js:29-48`, `backend/src/services/authCache.js:94` |
| **Storage** | **Cloudinary.** Browser requests a signed upload from `POST /api/uploads/signature`, then POSTs bytes **directly to Cloudinary**. Bytes never touch Render. Signature covers `folder`, `public_id`, `allowed_formats`, `max_bytes`, `resource_type` and `transformation`. Supabase Storage is a legacy read-only fallback. | `backend/src/services/cloudinaryService.js:100-158`, `frontend/src/lib/uploads.js:92-184` |
| **Notifications** | Two layers. (1) In-app bell: `notifications` table, polled every 60 s by the client. (2) Web Push (VAPID) via `web-push`, one row per device in `push_subscriptions`, sent at `urgency: 'high'`, `TTL: 3600`. Service worker shows the notification and `postMessage`s open tabs so the bell refreshes immediately. **No FCM SDK, no OneSignal, no third-party push vendor.** | `backend/src/services/pushService.js`, `frontend/public/sw.js:142-184`, `frontend/src/components/NotificationBell.jsx` |
| **Realtime** | **None.** No `supabase.channel()`, no WebSocket, no Supabase Realtime subscription anywhere. Confirmed by grep across `frontend/` and `backend/`. `NotificationBell.jsx:1-7` documents the deliberate choice: "Polls rather than holding a socket open." | grep result: zero matches for `.channel(` / `realtime` outside `package-lock.json` |
| **Background work** | **None.** Zero cron, zero queue, zero worker. The only timers in the backend are `startEventLoopSampler()` (an unref'd diagnostic `setTimeout` loop) and a 5 s `AbortController` timeout in `devEnvironment.js`. | grep: `setInterval|setTimeout|cron` → 3 matches, all diagnostic |
| **Scheduled jobs** | One, external: GitHub Actions `keepalive.yml`, `*/10 * * * *`, `curl /health`. | `.github/workflows/keepalive.yml` |
| **Caching** | Three layers, all narrow and deliberate: (a) HTTP `Cache-Control` on exactly two endpoints via `cacheFor()`; (b) three in-process TTL caches (auth 30 s, settings 10 s, moderation words 30 s); (c) browser/service-worker caching of immutable hashed assets. | `backend/src/middleware/httpCache.js`, `authCache.js:94`, `settingsService.js:17`, `moderationService.js:37` |
| **Rate limiting** | 11 named limiters, in-memory store, identity-first keying (`u:<userId>` → `t:<sha256(token)>` → `ip:<bucket>`), IPv6 truncated to /64. | `backend/src/middleware/rateLimiter.js` |
| **Logging** | Structured JSON to stdout, request-id correlation, `/health` and `/` suppressed unless slow or ≥400. Additionally mirrored into fixed-capacity in-memory rings for the DEV console. | `backend/src/middleware/requestContext.js`, `backend/src/services/devTelemetry.js` |
| **Third-party services** | Supabase (Postgres + Auth), Cloudinary, browser push endpoints, GitHub Actions. **No Paystack, no Google APIs, no analytics vendor, no CAPTCHA, no email service, no maps.** | grep of all `fetch(`/`http` targets in `backend/src` and `frontend/src` |

### Environment variables (complete, code-derived)

**Backend required** (`env.js` throws at boot if missing): `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `DATABASE_URL`.
**Backend optional:** `NODE_ENV`, `PORT`, `ALLOWED_ORIGINS`, `DIRECT_URL`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`, `CLOUDINARY_FOLDER`.
**Frontend:** `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_API_URL`, `VITE_CLOUDINARY_CLOUD_NAME`.

> **Finding — configuration gap.** `render.yaml` declares no `CLOUDINARY_*` variables. `env.js:85-91` reads them as *optional*, and `POST /api/uploads/signature` returns **503** when they are absent (`uploadRoutes.js:48-55`). Whether uploads currently work in production **cannot be determined from the codebase** — the values may be set in the Render dashboard, which is outside the repo. To determine this you would need to inspect Render's environment variables or call `POST /api/uploads/signature` against production. Note also that `frontend/.env.example` does **not** list `VITE_CLOUDINARY_CLOUD_NAME`, even though `uploads.js:60` reads it and `getAttachmentUrl` returns `null` without it — meaning a correctly-uploaded image would render as a broken URL.

---

## 3. Application Workload

What the portal technically does, in order of how much infrastructure each flow consumes.

1. **Public issue board** (`GET /api/tickets`) — paginated, filterable, sortable list. `optionalAuth`, so it serves both signed-out visitors and students. Visibility is computed server-side in `buildWhere()`: anonymous callers get `isPublic AND NOT isFlagged`; a signed-in student additionally gets their own and their assigned tickets; staff get everything unless they pass `includePrivate=false`.
2. **Ticket detail** (3 parallel API calls: ticket, comments, timeline) — the heaviest read a student triggers. ~16–18 database round trips per page view.
3. **Ticket submission** — settings read, optional department validation, one transaction (ticket + attachments + CREATED event). Notably it does **not** notify staff, which keeps it cheap.
4. **Comment posting** — synchronous moderation regex pass, one transaction, optional moderation-audit row, one notification (never a fan-out).
5. **Staff workflow** — status transitions validated against a state machine, assignment, flagging, re-routing, internal notes. Each writes a `ticket_events` row and usually one notification.
6. **Moderation** — automatic word-list filter on every comment, an admin queue, an admin-managed blocklist table, a per-comment decision audit trail.
7. **Announcements + polls** — and the broadcast fan-out described in §1.3.
8. **Portal feedback and star ratings** — a separate table from tickets, deliberately.
9. **Anonymity machinery** — `authorId` is always stored; identity is stripped at the serialisation layer only (`serialiseTicket`). Uploads for anonymous tickets go to a random folder with no user id in the path, and Cloudinary strips EXIF/GPS.
10. **DEV Command Center** — 46 registered tools behind `requireDev`, mounted once at the router (`routes/dev/index.js`). Reachable only by the `DEV` role; a `SUPER_ADMIN` gets 403.

### Authorization model (code-derived)

Five roles, ranked in `backend/src/config/roles.js`: `STUDENT` < `REP` < `ADMIN` < `SUPER_ADMIN` < `DEV`. Guards: `requireAuth`, `requireStaff` (REP+), `requireAdmin` (ADMIN+), `requireSuperAdmin` (SUPER_ADMIN+), `requireDev` (**DEV only — deliberately not satisfied by SUPER_ADMIN**), `optionalAuth`. A `requireDev` rejection emits a `securityLog('dev_console_denied')` event.

---

## 4. API Audit

**Total: 132 endpoints.** 77 application + 55 DEV-only. Full inventory below.

Legend for the last three columns:
- **DB** = database round trips (each `prisma.*` call is one; relation `include`s cost one query each in Prisma 5)
- **SL** = serverless-compatible? `Y` / `Y*` (works but degrades) / `N` (breaks)
- **$$** = potentially expensive?

### 4.1 Unauthenticated / infrastructure

| Method | Path | Purpose | Auth | Role | DB | Storage | External | Notif | Complexity | SL | $$ |
|---|---|---|---|---|---|---|---|---|---|---|---|
| GET | `/health` | Liveness + DB reachability | — | — | 1 (`SELECT 1` raw) | — | — | — | O(1) | Y | No |
| GET | `/` | Version banner | — | — | 0 | — | — | — | O(1) | Y | No |

`/health` is also the keepalive target. Called every 10 min forever → ~4,320 calls/month → 4,320 `SELECT 1` queries/month. Negligible, but it is what keeps the Supabase project from auto-pausing.

### 4.2 Auth — `/api/auth`

| Method | Path | Purpose | Auth | Role | DB | External | Complexity | SL | $$ |
|---|---|---|---|---|---|---|---|---|---|
| POST | `/check-email` | Domain-policy pre-check while typing | — | — | 1 (settings, cached) | — | O(1) | Y | No |
| POST | `/signup` | Create account | — | — | 1 settings-fresh + 0–1 matric check + 1 profile update | **1 Supabase Auth Admin `createUser`** | O(1) | Y | Low |
| GET | `/me` | Return caller's profile | Y | any | 0 (returns `req.user` from auth middleware) | — | O(1) | Y* | No |
| PATCH | `/me` | Update profile | Y | any | 0–1 matric check + 0–1 current-values read + 1 update | — | O(1) | Y* | No |

`GET /me` is notable: it costs **zero** extra database work because `requireAuth` has already loaded the profile. This is the cheapest authenticated endpoint in the API and is called once per app boot.

`authLimiter` on signup: **10 per 15 min, IP-keyed**. Campus NAT means 10 registrations per 15 minutes per shared public IP. **Finding — MEDIUM:** during a mass-onboarding event (e.g. orientation week, the entire cohort registering from campus WiFi) this limiter will reject legitimate registrations. `emailCheckLimiter` at 40/15min IP-keyed has the same exposure.

### 4.3 Tickets — `/api/tickets` (20 endpoints)

| Method | Path | Purpose | Auth | Role | DB | Notif | Complexity | SL | $$ |
|---|---|---|---|---|---|---|---|---|---|
| GET | `/` | Public/filtered board | optional | — | **~5** (count + findMany + author/dept/votes relations) | — | O(page) | Y* | Medium |
| GET | `/stats` | Dashboard tiles | optional | — | **5** (3× groupBy + 2× count), parallel | — | O(table) | Y* | **Yes** |
| POST | `/` | Submit ticket | Y | any | **~8–10** (settings-fresh + dept + txn: create w/ 6 relations + event) | — | O(1) | Y* | Medium |
| GET | `/:id` | Ticket detail | optional | — | **~7–8** (findUnique + 6 relations + vote check) | — | O(1) | Y* | Medium |
| GET | `/:id/timeline` | Event history | optional | — | **~5** | — | O(events) | Y* | Medium |
| PATCH | `/:id` | Author edit (PENDING only) | Y | author/ADMIN | ~8 | — | O(1) | Y* | No |
| PATCH | `/:id/status` | Status transition + reroute + note | Y | REP+ | **~15–17** | 1 row + push | O(1) | Y* | Medium |
| PATCH | `/:id/assign` | Assign to rep | Y | REP+ | ~14 | 1 row + push | O(1) | Y* | No |
| PATCH | `/:id/flag` | Flag ticket | Y | ADMIN+ | ~14 | — | O(1) | Y* | No |
| DELETE | `/:id` | Delete (cascades) | Y | author-PENDING/ADMIN | ~8 | — | O(children) | Y* | No |
| POST | `/:id/vote` | Toggle "affected too" | Y | any | **~10** (getTicket ~2 + vote lookup + insert/delete + count re-read) | — | O(1) | Y* | No |
| GET | `/:id/comments` | Thread (`take: 200`) | optional | — | **~4** | — | O(200) | Y* | Medium |
| POST | `/:id/comments` | Post comment | Y | any | **~7–9** | 1 row + push | **CPU: 1.56 ms measured regex pass** | **Y\*** | **Yes** |
| PATCH | `/:id/comments/:commentId` | Edit + re-moderate | Y | author | ~6 | — | CPU: regex pass | Y* | Yes |
| DELETE | `/:id/comments/:commentId` | Soft delete | Y | author≤30min / staff | ~3 | — | O(1) | Y* | No |
| POST | `/:id/comments/:commentId/flag` | Send to mod queue | Y | ADMIN+ | ~4 | — | O(1) | Y* | No |
| POST | `/:id/rating` | Rate resolution | Y | reporter only | **~11** (getTicket ~7 + existing check + txn: rating + event) | 1 row + push | O(1) | Y* | No |
| PATCH | `/:id/reopen` | Reopen resolved | Y | reporter/staff | ~15 | 1 row + push | O(1) | Y* | No |
| GET | `/track/:ticketNumber` | Public lookup by number | **—** | — | 1 | — | O(1) | Y | No |

Rate limits: `createTicketLimiter` 15/hour per account; `commentLimiter` 20/5min; `interactionLimiter` 60/5min (votes, ratings, reopen); `adminWriteLimiter` 100/5min.

**`GET /api/tickets/stats` is the most expensive read in the application.** Five `groupBy`/`count` operations against the whole `tickets` table, with no cache header and no result cache. It is called on **every** Dashboard mount (`Dashboard.jsx:24`) and **every** AdminDashboard mount (`AdminDashboard.jsx:43`). Classification: **HIGH** at 10k users. Details in §5.

**`GET /track/:ticketNumber` is fully unauthenticated and has no dedicated rate limiter** — only the app-wide `apiLimiter`, which for an unauthenticated caller keys on `ip:<bucket>` at 600/15min. Ticket numbers are sequential and guessable (`SRC-000142`). The response is deliberately minimal (no description, no author, no comments) and only serves `isPublic` tickets, so the exposure is bounded, but enumeration of the public ticket count is possible. Classification: **LOW** (by design, documented at `ticketRoutes.js:1298-1305`).

### 4.4 Notifications — `/api/notifications` (7 endpoints)

| Method | Path | Purpose | Auth | DB | External | SL | $$ |
|---|---|---|---|---|---|---|---|
| GET | `/vapid-public-key` | Public key for `pushManager.subscribe` | — | 0 | — | Y | No |
| GET | `/` | Bell dropdown — **polled every 60 s** | Y | **3** (count + unread count + findMany), parallel | — | Y* | **Yes (volume)** |
| PATCH | `/read-all` | Clear badge | Y | 1 `updateMany` | — | Y* | No |
| PATCH | `/:id/read` | Mark one read | Y | 1 `updateMany` | — | Y* | No |
| DELETE | `/` | Clear notifications (`?unreadToo`) | Y | 2 (`deleteMany` + count) | — | Y* | No |
| POST | `/subscribe` | Register device | Y | 1 `upsert` | — | Y* | No |
| DELETE | `/subscribe` | Unregister device | Y | 1 `deleteMany` | — | Y* | No |

`notificationLimiter`: **150 per 5 min**. At a 60 s poll that is 5 polls per 5 min — a 30× margin, correctly sized.

**`GET /api/notifications` is the highest-volume authenticated endpoint by request count**, purely because of the poll. See §9 for the volume calculation. It costs 3 DB queries and has **no `cacheFor()`** — reasonably, since a cached unread badge is a broken unread badge.

### 4.5 Admin — `/api/admin` (18 endpoints)

| Method | Path | Purpose | Role | DB | SL | $$ |
|---|---|---|---|---|---|---|
| GET | `/settings` | Values + UI manifest | SUPER_ADMIN | 1 (fresh upsert) | Y* | No |
| PATCH | `/settings` | Update settings | SUPER_ADMIN | 3 (before + update + audit) | Y* | No |
| GET | `/maintenance` | **Public** allow-listed settings | **—** | 0–1 (10 s cache) | Y | No |
| POST | `/users` | Manual account creation | SUPER_ADMIN | ~3 + **Supabase Auth Admin API** | Y* | No |
| GET | `/users` | Paginated user list | ADMIN+ | 2 (findMany + count) | Y* | No |
| PATCH | `/users/:id/role` | Change role | ADMIN+ (rank-checked) | ~3 + `invalidateUser` | **N** | No |
| PATCH | `/users/:id/status` | Activate/deactivate | ADMIN+ (rank-checked) | ~3 + `invalidateUser` | **N** | No |
| GET | `/analytics` | Full analytics payload | REP+ | **~12 + 2 raw SQL** | Y* | **Yes** |
| GET | `/moderation` | Flagged tickets (`take: 100`) | ADMIN+ | 2 | Y* | No |
| GET | `/moderation/comments` | Comment queue (paginated, max 50) | ADMIN+ | 2 | Y* | No |
| POST | `/moderation/comments/:id/decision` | Approve/reject/resolve | ADMIN+ | ~4 | Y* | No |
| GET | `/moderation/comments/:id/history` | Decision trail (`take: 50`) | ADMIN+ | 1 | Y* | No |
| GET | `/moderation/words` | Blocklist | ADMIN+ | 1 (bounded) | Y* | No |
| POST | `/moderation/words` | Add term | ADMIN+ | ~2 + cache bust | **N** | No |
| PATCH | `/moderation/words/:id` | Edit term | ADMIN+ | ~2 + cache bust | **N** | No |
| DELETE | `/moderation/words/:id` | Remove term | ADMIN+ | ~2 + cache bust | **N** | No |
| POST | `/tickets/:id/reveal` | Break anonymity (audited) | ADMIN+ | ~3 | Y* | No |
| GET | `/audit` | Audit log (paginated) | SUPER_ADMIN | 2 | Y* | No |

`GET /api/admin/maintenance` is the only endpoint with `cacheFor(30, { scope: 'public', staleSeconds: 120 })`. It is fetched once per page load by `Layout` via `usePortalSettings`, which additionally deduplicates it to **one request per browser tab** with a module-level promise cache. Good engineering; it removes what would otherwise be one of the highest-volume requests in the app.

**`GET /api/admin/analytics` is the most expensive endpoint in the entire API:** 7 parallel aggregate queries, then a sequential `count`, then a conditional `findMany`, then 2 parallel `$queryRaw` `date_trunc` aggregations. Classification: **MEDIUM** (staff-only, low call frequency) — but note `requireStaff`, so every REP can trigger it, and there is no cache header.

### 4.6 Departments — `/api/departments` (8 endpoints)

| Method | Path | Purpose | Auth | DB | SL | $$ |
|---|---|---|---|---|---|---|
| GET | `/` | Desk list + counts | **—** | 2 (findMany with 2 `_count`s + `groupBy`) | Y | No |
| GET | `/staff` | Assignable staff + open load | REP+ | 2 | Y* | No |
| GET | `/:id/staff` | Who staffs one desk | REP+ | 2 | Y* | No |
| POST | `/:id/staff` | Add staff to desk | ADMIN+ | ~4 + `invalidateUser` | **N** | No |
| DELETE | `/:id/staff/:userId` | Remove from desk | ADMIN+ | ~4 + `invalidateUser` | **N** | No |
| POST | `/` | Create department | ADMIN+ | ~2 | Y* | No |
| PATCH | `/:id` | Update department | ADMIN+ | ~2 | Y* | No |
| DELETE | `/:id` | Delete if unreferenced, else deactivate | ADMIN+ | ~3 | Y* | No |

`GET /api/departments` has `cacheFor(60, { staleSeconds: 300 })`. Correct call — this is near-static data fetched by the report form and every filter bar.

### 4.7 Announcements — `/api/announcements` (7 endpoints)

| Method | Path | Purpose | Auth | DB | Notif | SL | $$ |
|---|---|---|---|---|---|---|---|
| GET | `/` | List (`take: 50`, polls + options + my votes) | optional | 2 + nested relation loads | — | Y* | Medium |
| POST | `/` | Create, optionally publish | ADMIN+ | ~2 **+ broadcast** | **N rows + N pushes** | **N** | **CRITICAL** |
| PATCH | `/:id` | Edit within 10 min window | ADMIN+ | ~3 **+ broadcast if newly published** | **N rows + N pushes** | **N** | **CRITICAL** |
| DELETE | `/:id` | Delete | ADMIN+ | 1 | — | Y* | No |
| POST | `/polls` | Create poll | ADMIN+ | ~2 | — | Y* | No |
| POST | `/polls/:id/vote` | Vote (trigger keeps counter) | Y | ~3 | — | Y* | No |
| PATCH | `/polls/:id/close` | Close poll | ADMIN+ | 1 | — | Y* | No |

`GET /api/announcements` has **no `cacheFor()`** despite being a public, near-identical-for-everyone list with `take: 50` and nested poll relations. Classification: **MEDIUM** — an easy win, see §20.

### 4.8 Uploads — `/api/uploads` (2 endpoints)

| Method | Path | Purpose | Auth | DB | External | SL | $$ |
|---|---|---|---|---|---|---|---|
| POST | `/signature` | Issue signed Cloudinary upload authorisation | Y | 0 | 0 (pure crypto: SHA-1 over sorted params) | Y | No |
| DELETE | `/:publicId(*)` | Delete orphaned image | Y (+ path ownership) | 1 (`ticketAttachment.findFirst`) | **1 Cloudinary Admin API POST** (10 s timeout) | Y | No |

`uploadLimiter`: **30 per 15 min per account** — the strictest authenticated budget, correctly so.

**`POST /signature` costs zero database queries and zero network calls.** It is pure local crypto. This is the single best architectural decision in the codebase from a cost perspective: image bytes never traverse Render, so upload bandwidth, memory and connection-hold time are all zero on your compute. `cloudinaryService.js:1-37` documents the measured reasoning.

### 4.9 Feedback — `/api/feedback` (8 endpoints)

| Method | Path | Purpose | Auth | DB | SL | $$ |
|---|---|---|---|---|---|---|
| POST | `/` | Submit portal bug report | Y | ~2 | Y* | No |
| GET | `/mine` | Own submissions (`take: 20`) | Y | 1 | Y* | No |
| GET | `/` | Admin queue (cursor-paginated) | ADMIN+ | 2 (findMany + groupBy) | Y* | No |
| PATCH | `/:id` | Triage | ADMIN+ | ~3 | Y* | No |
| GET | `/ratings/state` | Should the rating prompt appear? | Y | ~2 | Y* | No |
| POST | `/ratings` | Submit/dismiss star rating | Y | ~2 | Y* | No |
| GET | `/ratings/summary` | Aggregate score | REP+ | ~2 aggregate | Y* | No |
| GET | `/ratings/list` | Individual ratings | REP+ | ~2 | Y* | No |

`feedbackLimiter`: 10/hour per account.

### 4.10 Client errors — `/api/client-errors` (1 endpoint)

| Method | Path | Purpose | Auth | DB | SL | $$ |
|---|---|---|---|---|---|---|
| POST | `/` | Browser crash report → in-memory ring | **—** | 0 | **N** (writes to in-process ring buffer only) | No |

`clientErrorLimiter`: 20/10min IP-keyed. Writes **only** to the `devTelemetry` ring buffer — nothing is persisted. In a serverless deployment this endpoint accepts data and discards it, since the instance that received it will not be the instance the DEV console queries.

### 4.11 DEV Command Center — `/api/dev` (55 endpoints)

All 55 sit behind `requireAuth, requireDev` applied once with `router.use` at `backend/src/routes/dev/index.js`, and inherit `apiLimiter` and `maintenanceGuard` from `server.js:83-87`. Reachable by the `DEV` role only.

| Group | Endpoints | Notes on cost / serverless |
|---|---|---|
| `index` | `GET /whoami` | 0 DB. Y |
| `overview` | `GET /registry`, `GET /overview` | Aggregates. Y* |
| `monitoring` (11) | `GET /health`, `/metrics`, `/errors`, `POST /errors/clear`, `GET /requests`, `/api-catalog`, `/dependencies`, `/performance`, `POST /performance/probe`, `GET /connections`, `GET /trace/:requestId` | **Almost all read the in-process rings or the event-loop sampler. `N` — these return empty or wrong data in serverless.** `POST /performance/probe` deliberately runs a timed `findMany` against the tickets table. |
| `database` (4) | `GET /db/diagnostics`, `/db/models`, `/db/records`, `/orphans` | `/orphans` runs several unbounded-shaped diagnostic scans (`devDiagnostics.js:509,527`). Y* but expensive; DEV-only and on-demand. |
| `users` (4) | `GET /permissions`, `/users`, `/users/:id`, `/users/:id/view-as` | Paginated. Y* |
| `reports` (5) | `GET /tickets`, `/tickets/:id`, `/audit/facets`, `/audit`, `/timeline` | `/timeline` fans out 4 parallel `findMany`s. Y* |
| `notifications` (5) | `GET /notifications`, `/notifications/push-state`, `POST /notifications/push-test`, `GET /notifications/queue`, `POST /notifications/queue/prune` | `push-test` sends a real Web Push. Y* |
| `configuration` (11) | `GET /environment`, `/deployment`, `/system-config`, `/cache`, `POST /cache/clear`, `GET /flags`, `POST /flags`, `PATCH /flags/:key`, `DELETE /flags/:key`, `POST /flags/:key/evaluate`, `GET /flags/:key` | `GET /cache` and `POST /cache/clear` operate on **in-process** caches. **`N`** — clearing a cache in serverless clears one instance's. |
| `dataTools` (8) | `GET /simulate`, `POST /simulate`, `GET /test-data`, `POST /test-data`, `POST /cleanup/preview`, `POST /cleanup/execute`, `GET /reconcile`, `POST /reconcile/apply` | `POST /test-data` bulk-creates rows; `cleanup/execute` bulk-deletes. Long-running. Y* with timeout risk. |
| `emergency` (4) | `GET /emergency`, `POST /emergency/maintenance`, `POST /emergency/signups`, `POST /emergency/revoke-sessions` | `revoke-sessions` calls `invalidateAllSessions()` — **in-process only. `N`.** In serverless, "revoke all sessions" would clear one lambda's memory and leave every other instance serving cached sessions. This is a **security-relevant** serverless regression. |

**The DEV console polls.** `useDevResource(fetcher, deps, { pollMs })` sets `setInterval(refresh, pollMs)` (`useDevResource.js:111`), and `DiagnosticsPanels.jsx:522` runs a 5-second ping loop. This is a real request multiplier — but it applies to exactly one account (the DEV role) and only while a console tab is open. Not a scaling concern; worth knowing when reading request-volume graphs.

### 4.12 Endpoints defined but not called from the frontend

Cross-referencing `frontend/src/lib/api.js` and `frontend/src/lib/devTools.js` against the inventory:

| Endpoint | Status |
|---|---|
| `GET /` (root banner) | Not called by the SPA. Human/monitoring use only. |
| `GET /health` | Not called by the SPA. Called by Render's health check and the keepalive workflow. |
| `PATCH /api/tickets/:id/comments/:commentId` | `ticketApi.updateComment` exists in `api.js:165` — **verified reachable**. |
| `POST /api/tickets/:id/vote` | Called via `ticketApi.toggleVote`. Reachable. |
| `GET /api/departments/:id/staff` | `departmentApi.deskStaff` exists. Reachable. |
| `GET /api/dev/flags/:key` | Defined at `configuration.js:475` but `devApi` exposes `flags`, `createFlag`, `updateFlag`, `deleteFlag`, `evaluateFlag` — **no single-flag getter**. Appears unused by the UI. |

**No duplicated endpoints found.** Two things that look like duplicates are not: `GET /api/admin/settings` (full values + manifest, SUPER_ADMIN) vs `GET /api/admin/maintenance` (public allow-listed subset) serve genuinely different audiences; `GET /api/admin/moderation` (flagged *tickets*) vs `GET /api/admin/moderation/comments` (flagged *comments*) are separate queues.

### 4.13 Serverless-compatibility summary

| Category | Count | Reason |
|---|---|---|
| Fully serverless-safe (`Y`) | ~10 | Stateless, no in-process dependency: `/health`, `/`, `/api/auth/check-email`, `/api/notifications/vapid-public-key`, `/api/uploads/*`, `/api/tickets/track/:n`, `/api/departments/` (GET), `/api/admin/maintenance`, `/api/dev/whoami` |
| Works but degrades (`Y*`) | ~105 | Every authenticated endpoint. Functional, but `authCache` misses on every cold instance → **2 extra remote calls per request** (1 HTTPS to Supabase Auth + 1 SQL), and the rate limiter's memory store fragments per instance |
| Genuinely breaks (`N`) | ~17 | `POST /api/announcements` and `PATCH /api/announcements/:id` (unbounded fan-out exceeds function timeouts); `POST /api/client-errors` (writes to a ring nobody will read); all 11 `monitoring` telemetry endpoints; `GET/POST /api/dev/cache*`; `POST /api/dev/emergency/revoke-sessions`; the 6 endpoints that call `invalidateUser`/`invalidateWordCache` and would only invalidate one instance |

---

## 5. Database Audit

### 5.1 Tables (25 models)

| Table | Model | Purpose | Indexes declared | Growth driver |
|---|---|---|---|---|
| `profiles` | Profile | Mirrors `auth.users.id`; role, identity, SRC desk | `email`(U), `matric_number`(U), `role`, `is_active`, `department_id`, + normalised matric unique index (mig 12) | 1 row per student — **bounded at ~10k** |
| `departments` | Department | SRC desks; derives ticket category | `slug`(U) | ~10 rows |
| `tickets` | Ticket | The core entity | `status`, `category`, `urgency`, `author_id`, `assigned_to_id`, `department_id`, `created_at`, `upvote_count`, `due_at`, `(is_public,status)`, `ticket_number`(U), + `(created_at,status)`, `resolved_at`, `lower(ticket_number)` (mig 4) | **Unbounded, moderate** |
| `ticket_attachments` | TicketAttachment | Cloudinary `public_id` + metadata | `ticket_id` | Unbounded, small rows |
| `ticket_comments` | TicketComment | Thread + moderation + soft delete | `(ticket_id,created_at)`, `(moderation_status,flagged_at)`, `(ticket_id,is_hidden,created_at)`, `(ticket_id,deleted_at,created_at)`, + partial `ticket_comments_active_idx` (mig 12) | **Unbounded, ~3× tickets** |
| `ticket_events` | TicketEvent | Immutable timeline | `(ticket_id,created_at)` | **Unbounded, ~4–6× tickets** |
| `ticket_votes` | TicketVote | "Affected too" | `(ticket_id,user_id)`(U), `user_id` | Unbounded |
| `ticket_ratings` | TicketRating | One per ticket | `ticket_id`(U) | ≤ tickets |
| `notifications` | Notification | Bell rows | `(user_id,is_read,created_at)` | **UNBOUNDED — the fastest-growing table. See §5.6.** |
| `push_subscriptions` | PushSubscription | One per device | `endpoint`(U), `user_id` | ~1–3× students |
| `announcements` | Announcement | Notices | `published_at` | Small |
| `polls` / `poll_options` / `poll_votes` | — | Polls | `poll_id`, `(poll_id,user_id)`(U) | Moderate |
| `saved_views` | SavedView | Saved filters | `user_id` | Small |
| `app_settings` | AppSettings | **Single row**, `id` pinned to 1 | PK only | 1 row |
| `audit_logs` | AuditLog | Append-only actor trail | `(actor_id,created_at)`, `(entity_type,entity_id)` | **UNBOUNDED, append-only, no retention** |
| `moderation_words` | ModerationWord | Admin blocklist | `normalised`(U), `is_enabled` | Small (capped at 400 enforced *enabled*) |
| `moderation_actions` | ModerationAction | Per-comment decision trail | `(comment_id,created_at)` | Unbounded |
| `portal_feedback` | PortalFeedback | Bug reports about the portal | `(status,created_at)`, `(user_id,created_at)`, + partial open index (mig 11) | Moderate |
| `portal_ratings` | PortalRating | Star ratings of the portal | `(user_id,prompt_round)`(U), `(user_id,created_at)`, `created_at` | ≤ students × rounds |
| `feature_flags` | FeatureFlag | Runtime toggles, key is PK | `is_enabled` | Tiny |
| `dev_test_data_marks` | DevTestDataMark | Test-data receipts | `(entity_type,entity_id)`(U), `(batch,created_at)`, `(entity_type,created_at)` | Tiny |

**Index coverage is genuinely good.** Every column used in a `where` or `orderBy` in the request path has an index behind it. I looked specifically for the classic misses and did not find them:

- `tickets` list sorts (`createdAt`, `upvoteCount`, `commentCount`, `dueAt`, `urgency`) → `createdAt`, `upvoteCount`, `dueAt` indexed. **`commentCount` is NOT indexed** despite `buildOrderBy('most_discussed')` sorting on it (`ticketService.js:697`). Classification: **LOW** — one missing index on a rarely-used sort option. At 100k+ tickets this becomes a sort-without-index; at your scale it is irrelevant.
- Moderation queue → `(moderation_status, flagged_at)` exists, added specifically for it.
- Notification bell → `(user_id, is_read, created_at)` covers both the count and the list.
- Comment thread with soft-delete filter → `(ticket_id, deleted_at, created_at)` **plus** a partial index.

`ticket_comments` carries **five** indexes on a table that is written on every comment. That is index-write overhead on the hot write path. Classification: **LOW** (correct trade at read-heavy load, but worth knowing).

### 5.2 Row Level Security

RLS is **enabled on 22 tables** and there are **~40 policies** across migrations 01, 02, 04, 06, 09, 10, 11, 12, 13.

**The critical fact: RLS is not the runtime enforcement point.** `backend/src/lib/supabase.js` creates the client with `SUPABASE_SERVICE_ROLE_KEY`, and Prisma connects with the Postgres role in `DATABASE_URL`. Neither path is subject to RLS. **Every authorization decision in production is made by the Express middleware** (`requireAuth`, `requireStaff`, `requireAdmin`, `requireSuperAdmin`, `requireDev`) and by `buildWhere()` / `canViewTicket()` / `serialiseTicket()`.

RLS exists as **defence in depth** for the one path that does use a user JWT: the browser's `supabase-js` client with the anon key, which handles login, token refresh and password reset. `06_security_hardening.sql` also adds column-level `REVOKE` on `profiles.role`/`is_active` and a `protect_profile_privileged_columns()` trigger — so even if a policy were mis-written, a client session cannot escalate its own role.

This is the right design, but it has a cost implication: **you cannot remove the API server and let the browser talk to Postgres directly.** Several rules the API enforces have no RLS equivalent — anonymity stripping in `serialiseTicket`, the 30-minute comment-delete window, the status-transition state machine, `isInternal` comment filtering, and the moderation regex pass. A "just use Supabase directly, drop the backend" cost saving would be a security regression, not an optimisation.

### 5.3 Triggers, functions and views

**Functions** (13): `next_ticket_number()`, `handle_new_user()`, `enforce_signup_email_domain()`, `sync_ticket_upvote_count()`, `sync_ticket_comment_count()` (redefined in mig 12 to respect soft deletes), `sync_poll_option_vote_count()` / `sync_poll_option_votes()`, `is_staff()` (redefined in mig 4, 6, 12), `is_super_admin()`, `is_client_session()`, `dev_override_active()`, `protect_profile_privileged_columns()`, `protect_dev_accounts()`, `protect_dev_deletion()`, `touch_updated_at()`.

**Triggers** (9): `on_auth_user_created`, `on_auth_user_check_domain`, `trg_ticket_votes_count`, `trg_ticket_comments_count`, `trg_poll_votes_count` / `poll_votes_sync`, `trg_protect_profile_columns`, `trg_protect_dev_accounts`, `trg_protect_dev_deletion`, `feature_flags_touch_updated_at`.

**Views:** none.

**Raw SQL (`$queryRaw`/`$executeRaw`):** three sites — `server.js:68` (`SELECT 1` health check), and two `date_trunc` day-bucket aggregations in `adminRoutes.js:664` and `:671`. All parameterised via tagged templates; **no string interpolation, no SQL injection surface.**

**Cost note on the counter triggers.** `upvote_count` and `comment_count` are maintained by triggers, and `buildOrderBy` sorts the public board on them. `ticketListInclude` deliberately omits `_count` because of this (`ticketService.js:355-382`) — a genuinely good optimisation, saving one query per list request. The trade-off is documented: the DEV console's Reconciliation Tool exists to detect drift.

### 5.4 Per-workflow database operation counts (code-derived)

Counted by reading each handler. Prisma 5 issues **one query per `include`d relation**, which is where most of these numbers come from.

#### Student signup
| Op | Count |
|---|---|
| `getSettings({fresh:true})` → `appSettings.upsert` | 1 |
| `checkEmailDomain` → settings (cached) | 0–1 |
| Matric uniqueness `profile.findUnique` | 0–1 |
| **Supabase Auth Admin `createUser`** (HTTPS) | 1 |
| `handle_new_user` trigger → profile INSERT | 1 (server-side, free) |
| `enforce_signup_email_domain` trigger | 1 (server-side) |
| `profile.update` (department, verified domain) | 1 |
| **Total** | **~4 DB + 1 Auth HTTPS** |

#### Student login
Login happens **entirely client-side** via `supabase.auth.signInWithPassword`. Backend cost is only the subsequent `GET /api/auth/me`:
| Op | Count |
|---|---|
| Supabase Auth `getUser(token)` (HTTPS, cache miss) | 1 |
| `profile.findUnique` | 1 |
| Handler body | 0 |
| **Total** | **1 DB + 1 Auth HTTPS + 1 client-side Auth HTTPS** |

#### Student submits a report
| Op | Count |
|---|---|
| Auth (cache miss) | 1 DB + 1 Auth HTTPS |
| `getSettings({fresh:true})` | 1 |
| `department.findUnique` (if departmentId sent) | 0–1 |
| Transaction: `ticket.create` **with `ticketInclude`** (author, assignedTo, departmentRef, attachments, rating, `_count`) | 1 + ~6 |
| Transaction: `ticketEvent.create` (CREATED) | 1 |
| **Storage ops** | **0 server-side** — bytes went browser→Cloudinary directly |
| **Notifications** | **0** — no staff fan-out on create |
| **Total** | **~10–11 DB + 1 Auth HTTPS** |

Preceded by 1 `POST /api/uploads/signature` per image (0 DB, 0 network) and 1 direct Cloudinary upload per image.

#### Student views a report (one page view = 3 API calls)
| Call | DB ops |
|---|---|
| `GET /:id` — `findUnique` + 6 relations + `ticketVote.findUnique` | ~8 |
| `GET /:id/comments` — `getTicketOrThrow` (narrow) + `findMany` + author relation | ~4 |
| `GET /:id/timeline` — `getTicketOrThrow` (narrow, incl. rating) + `findMany` + actor relation | ~5 |
| Auth (once per call; cache hit after the first) | 1 DB + 1 Auth HTTPS, then 0 |
| **Total per page view** | **~17–18 DB round trips** |
| Image retrieval | Direct browser→Cloudinary CDN. **0 API, 0 DB.** |
| Notification reads | 0 (bell is separate) |

**This is the heaviest single user action in the application.** Classification of the relation-fanout: **MEDIUM**.

#### Student posts a comment
| Op | Count |
|---|---|
| Auth | 0–1 DB + 0–1 Auth HTTPS |
| `getTicketOrThrow` (narrow include) | ~2 |
| `evaluateComment` → `moderationWord.findMany` (30 s cache) | 0–1 |
| **CPU: synchronous regex pass** | **1.56 ms measured** (`capacity-model.mjs`, laptop, 400 terms, 2000-char pangram) |
| Transaction: `ticketComment.create` + author relation | 2 |
| Transaction: `ticketEvent.create` (COMMENTED) | 1 |
| `moderationAction.create` (only if flagged) | 0–1 |
| `notify()` → `notification.create` | 1 |
| `notify()` → `pushSubscription.findMany` | 1 |
| **Web Push HTTPS requests** | **0–N** (N = recipient's devices) |
| **Total** | **~8–9 DB + 1.56 ms blocking CPU + 0–N HTTPS** |

Recipient logic is strictly **one** person (`ticketRoutes.js:799`): staff replying → the reporter; reporter replying → the assignee. Never a fan-out. Correct.

#### Admin resolves a report
| Op | Count |
|---|---|
| Auth | 0–1 DB |
| `getTicketOrThrow` (full `ticketInclude`) | ~7 |
| `assertValidTransition` | 0 (pure) |
| `department.findUnique` (if rerouting) | 0–1 |
| Transaction: `ticket.update` **with `ticketInclude`** | 1 + ~6 |
| Transaction: `ticketEvent.create` (STATUS_CHANGED) | 1 |
| Transaction: `ticketEvent.create` (DEPARTMENT_CHANGED, if rerouting) | 0–1 |
| Transaction: `ticketComment.create` (if a note was supplied) | 0–1 |
| `notify()` → `notification.create` + `pushSubscription.findMany` | 2 |
| Web Push | 0–N HTTPS |
| **Total** | **~17–19 DB + 0–N HTTPS** |

The `include: ticketInclude` inside the transaction is the expensive part: 6 relation queries to build a response the client mostly re-renders from what it already had.

#### Student rates a resolution
| Op | Count |
|---|---|
| Auth | 0–1 |
| `getTicketOrThrow` (full include) | ~7 |
| `ticketRating.findUnique` (pre-check) | 1 |
| Transaction: `ticketRating.create` | 1 |
| Transaction: `ticketEvent.create` (RATED, with score+comment in metadata) | 1 |
| `notify()` (assignee only) | 0–2 |
| **Total** | **~11–13 DB** |
| Subsequent queries | The client does not reload; `ResolutionActions` updates locally. |

#### Admin dashboard / analytics load
| Call | DB ops |
|---|---|
| `GET /api/tickets/stats` | **5** (3 `groupBy` + 2 `count`) |
| `GET /api/tickets?overdue=true&limit=10` | ~5 |
| `GET /api/admin/analytics?days=30` | **~14** (7 parallel aggregates + 1 count + 1 conditional findMany + 2 raw SQL + 1 department lookup) |
| **Total for the Analytics page** | **~19–24 DB, several of them whole-table aggregates** |

#### Notification bell (every 60 s per open tab)
| Op | Count |
|---|---|
| Auth (usually a cache hit) | 0 |
| `notification.count({where})` | 1 |
| `notification.count({unread})` | 1 |
| `notification.findMany({take:8})` | 1 |
| **Total** | **3 DB per poll** |

#### Announcements list
| Op | Count |
|---|---|
| `announcement.findMany({take:50})` + author relation + polls relation + options relation | ~4 |
| `pollVote.findMany({userId})` — **unbounded, per user** | 1 |
| **Total** | **~5 DB, no cache header** |

#### Admin user management list
| Op | Count |
|---|---|
| `profile.findMany` (paginated) | 1 |
| `profile.count` | 1 |
| **Total** | **2 DB** |

#### Announcement publish — THE OUTLIER
| Op | Count at N students |
|---|---|
| `announcement.create` (+ audit) | ~2 |
| `profile.findMany({isActive, role:'STUDENT'})` — **NO `take`** | **1 query returning N rows** |
| `notification.createMany` | **1 query inserting N rows** |
| `sendToUser` → `pushSubscription.findMany` — **once per recipient**, chunks of 50 | **N queries** |
| `webpush.sendNotification` | **up to N HTTPS requests** |
| **Total at N = 10,000** | **~10,003 database queries + 10,000 row inserts + up to 10,000 outbound HTTPS** |

Evidence: `announcementRoutes.js:48-69`, `pushService.js:197-219`, `pushService.js:79`.

### 5.5 Efficiency findings, classified

| # | Finding | Location | Class | Effect at 10,000 users |
|---|---|---|---|---|
| 1 | **Unbounded recipient `findMany` + per-recipient push subscription query in announcement broadcast** | `announcementRoutes.js:49`; `pushService.js:207-210` | **CRITICAL** | One announcement = ~10,003 queries + 10,000 inserts + 10,000 HTTPS calls on a 0.1-CPU instance. Will time out, block the event loop, and probably exhaust the pgBouncer connection budget (`connection_limit=1`). Every other request queues behind it. |
| 2 | **`GET /api/tickets/stats` runs 5 whole-table aggregates, uncached, on every dashboard mount** | `ticketRoutes.js:146-199` | **HIGH** | At 5,000 DAU × 1.3 sessions × ≥1 dashboard view ≈ 6,500 calls/day × 5 aggregates = **32,500 aggregate scans/day**. Postgres will handle it, but this is pure waste: the numbers change slowly and there is no `cacheFor()`. |
| 3 | **`notifications` and `audit_logs` have no retention policy, no cleanup job, and no cron anywhere in the codebase** | grep: zero cron/scheduled jobs | **HIGH** | Estimated 55,000 notification rows/month at Scenario C (§14). Over 12 months ≈ 660k rows ≈ 130–200 MB. This is what exhausts the Supabase free 500 MB tier, and it is the primary driver of your first paid bill. |
| 4 | **Prisma relation fan-out: `ticketInclude` costs 6 extra queries and is used on 8 write endpoints to build a response the client barely uses** | `ticketService.js:328-353`; used in `POST /`, `PATCH /:id`, `/:id/status`, `/:id/assign`, `/:id/flag`, `/:id/reopen` | **MEDIUM** | ~6 wasted queries per staff write. `ticketListInclude` already proves the team knows how to fix this — the same narrowing was never applied to the write responses. |
| 5 | **`GET /api/announcements` uncached** with `take: 50` + nested polls + options, plus an unbounded per-user `pollVote.findMany` | `announcementRoutes.js:107-135` | **MEDIUM** | Public, near-identical for everyone, no cache header. One `cacheFor()` line would remove most of these. |
| 6 | **Thumbnails are implemented and never used.** `getAttachmentUrl(path, { thumb: true })` exists (`uploads.js:200-214`) and produces `c_fill,w_320,h_320`. Grep confirms **zero callers pass `thumb: true`.** `TicketDetail.jsx:278` renders the full `w_1600` image as the inline `<img src>`. The `ticket_attachments.thumb_path` column exists and **nothing ever writes it.** | `uploads.js:209`, `TicketDetail.jsx:272-278`, `schema.prisma:280` | **MEDIUM** | Every ticket-detail view downloads full-size images where a 320 px thumbnail would do. This is the single largest avoidable bandwidth line item — plausibly a 5–10× reduction on image egress. |
| 7 | **`GET /api/admin/analytics` runs a conditional unbounded `findMany` over all tickets resolved in the window** | `adminRoutes.js:600-603` | **MEDIUM** | Selects 3 columns for every ticket resolved in up to 365 days. At 3,000 tickets/month × 12 that is ~36,000 rows pulled into Node to compute two averages that SQL could compute. |
| 8 | **`authCache` is per-process, 30 s TTL, 5,000 entries max** | `authCache.js:94,104` | **MEDIUM** (becomes HIGH if you go serverless) | On a single Render instance this works well. At 10,000 concurrent-ish users the 5,000-entry cap means eviction churn and a rising miss rate → each miss is 1 HTTPS to Supabase Auth (~200 ms measured) + 1 SQL (~600 ms measured from Lagos). |
| 9 | **`POST /:id/vote` re-reads the ticket after the write to get the trigger-maintained counter** | `ticketRoutes.js:617-620` | **LOW** | 1 extra query per vote. Deliberate and correct (the trigger owns the value). |
| 10 | **`commentCount` is sorted on but not indexed** | `ticketService.js:697` vs `schema.prisma:261-270` | **LOW** | Sort-without-index on `?sort=most_discussed`. Irrelevant below ~100k tickets. |
| 11 | **`GET /:id/timeline` fetches events with no `take`** | `ticketRoutes.js:331-335` | **LOW** | Bounded in practice by workflow (~5–15 events per ticket). A pathological ticket with thousands of status flips would be slow. |
| 12 | **`ticket_comments` carries 5 indexes** | migrations 00, 10, 12 | **LOW** | Write amplification on the comment insert path. Correct trade for a read-heavy board. |
| 13 | **`GET /api/departments/staff` and `/:id/staff` are unbounded** | `departmentRoutes.js:180,224` | **LOW** | Bounded by the number of staff (tens), not students. |
| 14 | **`GET /api/tickets` `?q=` search uses `contains` with `mode: 'insensitive'` across 4 columns** | `ticketService.js:788-797` | **LOW→MEDIUM** | Four `ILIKE '%term%'` predicates. None can use a B-tree index; this is a sequential scan on `tickets`. Fine at 36k rows, degrades past ~500k. No full-text index exists. |
| 15 | **`invalidateUser` scans the whole session map** | `authCache.js:197-199` | **LOW** | O(cache size) on a rare admin action. Documented and correct. |
| 16 | **No N+1 loops found in the request path** | — | — | I looked specifically for `for`/`map` containing `await prisma.*`. The only instance is `deleteImages()` in `cloudinaryService.js:272`, which is **deliberately** sequential to avoid Cloudinary rate limits, and it runs on cleanup paths only. `announcementRoutes.js:128` explicitly avoids the N+1 it could have had. **This codebase is unusually clean on N+1.** |
| 17 | **No client-side filtering that should be in the database** | — | — | `buildWhere()` pushes every filter into Postgres. The only JS-side computation over a result set is the analytics averaging (finding #7) and the trend padding, both on already-narrowed rows. |
| 18 | **No `SELECT *` on wide tables in the request path** | — | — | Every hot query uses `select` or a narrow `include`. `getTicketOrThrow` is the widest and it is a single row. |

### 5.6 Database growth model (estimate)

Assumptions: 10,000 students, 0.3 tickets/student/month = 3,000 tickets/month, 3 comments/ticket, 4 events/ticket, 4 announcements/month.

| Table | Rows/month | Bytes/row (est.) | MB/month | MB/year |
|---|---|---|---|---|
| `tickets` | 3,000 | ~700 | 2.1 | 25 |
| `ticket_comments` | 9,000 | ~450 | 4.1 | 49 |
| `ticket_events` | 12,000 | ~250 | 3.0 | 36 |
| `ticket_attachments` | 1,800 | ~200 | 0.4 | 4 |
| `ticket_votes` | ~6,000 | ~100 | 0.6 | 7 |
| `notifications` — status+comment | ~15,000 | ~250 | 3.8 | 45 |
| **`notifications` — announcement broadcast** | **40,000** | ~250 | **10.0** | **120** |
| `audit_logs` | ~5,000 | ~350 | 1.8 | 21 |
| `moderation_actions` | ~500 | ~250 | 0.1 | 1.5 |
| `portal_feedback` + `portal_ratings` | ~1,500 | ~600 | 0.9 | 11 |
| `profiles` (one-off) | 10,000 total | ~400 | 4.0 | — |
| **Subtotal (data)** | | | **~27 MB** | **~320 MB** |
| Index overhead @ ~40% | | | ~11 MB | ~128 MB |
| **Total** | | | **~38 MB/month** | **~450 MB/year** |

**Conclusion: you cross the Supabase free 500 MB limit at roughly month 12–13**, and **the single largest contributor is announcement notification rows** — 120 MB/year, more than tickets, comments and events combined. Fixing the announcement fan-out is simultaneously the availability fix, the cost fix, and the growth fix.

---

## 6. Storage & Image Audit

### 6.1 The actual pipeline (code-derived)

```
User picks file(s)
  └─ AttachmentPicker → compressAll()  [frontend/src/lib/imageCompression.js]
       ├─ skip if ≤ 300 KB (SKIP_COMPRESSION_BELOW)
       ├─ skip if not jpeg/png/webp (HEIC excluded: canvas cannot decode it)
       ├─ resize long edge to 1600 px (MAX_DIMENSION)
       ├─ re-encode at quality 0.82 (COMPRESSION_QUALITY)
       ├─ PNG stays PNG (screenshot text protection), else → JPEG
       └─ keep the ORIGINAL if the re-encode came out larger
  └─ validateFile(): type ∈ {jpeg,png,webp,heic}, size ≤ 5 MB
  └─ POST /api/uploads/signature   → 0 DB, 0 network, pure SHA-1
  └─ POST multipart DIRECTLY to api.cloudinary.com  ← bytes never touch Render
       Cloudinary enforces: allowed_formats, max_bytes 5 MB, resource_type=image,
                            transformation q_auto:good,fl_strip_profile
  └─ store result.public_id in ticket_attachments.storage_path
  └─ display: https://res.cloudinary.com/<cloud>/image/upload/c_limit,w_1600,q_auto,f_auto/<id>
```

### 6.2 Answers to every storage question asked

| Question | Answer | Evidence |
|---|---|---|
| Maximum upload size | **5 MB**, enforced in three places that are deliberately kept in sync: client `MAX_FILE_BYTES`, server `MAX_FILE_BYTES`, and Cloudinary's signed `max_bytes` | `uploads.js:39`, `cloudinaryService.js:52,138` |
| Accepted file types | Client: `image/jpeg`, `image/png`, `image/webp`, `image/heic`. Signed server-side: `jpg, jpeg, png, webp, heic, heif` | `uploads.js:51`, `cloudinaryService.js:45` |
| Client-side compression | **Yes.** 1600 px long edge, quality 0.82, dependency-free canvas. Skips files ≤ 300 KB and non-re-encodable formats. Keeps the original if compression made it bigger. | `imageCompression.js` |
| Server-side compression | **Yes, at Cloudinary** via the signed `transformation: 'q_auto:good,fl_strip_profile'`. Not on Render. | `cloudinaryService.js:135` |
| Thumbnails | **Generated on delivery, never used.** `getAttachmentUrl(p,{thumb:true})` → `c_fill,w_320,h_320,g_auto`. Zero callers. `thumb_path` column exists and is never written. | `uploads.js:209`, grep |
| Originals preserved | **No.** The signed `transformation` is applied at upload, so Cloudinary stores the transformed derivative. EXIF (including GPS) is stripped by `fl_strip_profile` at store time. | `cloudinaryService.js:131-135` |
| Loaded directly from the storage provider | **Yes** — `res.cloudinary.com` CDN, straight from the browser | `uploads.js:213` |
| Proxied through the backend | **No.** Explicitly rejected with measured reasoning at `cloudinaryService.js:1-37` | — |
| Cached | **Yes** — Cloudinary CDN. `f_auto` negotiates WebP/AVIF. The service worker does **not** cache them (only same-origin `/assets/` and `/icons/`). | `sw.js:84-86` |
| Publicly accessible | **Yes.** Delivery URLs are unauthenticated. | — |
| Signed URLs / expiry | **No signed delivery URLs.** Signatures cover *uploads* only, with a 600 s TTL. Delivery is public-by-obscurity: the path is `<folder>/tickets/{u/<uuid>|anon/<uuid>}/<uuid>` — two-to-three unguessable UUIDs. | `cloudinaryService.js:55,110-114` |
| Images per report | Server-enforced from `app_settings.max_attachments_per_ticket`, **default 5**, DB `CHECK` constrains it to 1–10 | `ticketRoutes.js:232-237`, `schema.prisma:614` |
| Repeat downloads of the same image | Yes — CDN-cached, so repeats are cheap and mostly do not count as origin bandwidth | — |
| Unnecessary multiple downloads | **Yes, one real instance.** `TicketDetail.jsx:272-278` uses the identical `w_1600` URL for both the `<a href>` and the inline `<img src>`. Same URL, so the browser reuses it — but the *inline grid* is being served a full-size image instead of a thumbnail. | `TicketDetail.jsx:272-278` |

### 6.3 Security properties of the upload path (worth stating, because a "cheaper" storage swap would lose them)

1. **Authenticated signature only.** No unsigned upload preset. An unauthenticated party cannot obtain a signature, so your storage quota is not open to the internet.
2. **The server chooses the folder.** The client sends `kind` (`ticket`|`feedback`), never a path. It cannot write into another user's namespace.
3. **`allowed_formats` is signed**, so Cloudinary validates the *decoded content*, not the filename. A `.php` renamed to `.jpg` is rejected. A client-side MIME check would not achieve this.
4. **`resource_type: 'image'`** refuses anything that does not decode as an image.
5. **`fl_strip_profile` removes EXIF GPS.** This is load-bearing: a geotagged photo attached to an *anonymous* hostel complaint would locate the reporter.
6. **Anonymous uploads get a random folder segment**, not the user id — because delivery URLs are public and `/u/<userId>/` would de-anonymise the author (`cloudinaryService.js:90-99`).
7. **Deletion is proxied with an ownership check** (`uploadRoutes.js:127-174`): path must be under this deployment's folder, must contain the caller's id or be an anon path, and must not be referenced by any `ticket_attachments` row — the last check prevents a student stripping evidence from a complaint after staff have seen it.

### 6.4 Storage and bandwidth projection

**Code-derived facts:** 5 MB hard cap; 1600 px / q0.82 client compression; max 5 images per ticket by default; transformed-on-store; `f_auto` on delivery.

**Assumptions:** 3,000 tickets/month at 10,000 students; 40% carry attachments; 1.5 images per attached ticket; post-compression size ~300 KB; each ticket detail viewed ~10 times; `f_auto` WebP delivery ~250 KB.

| Metric | Scenario C (10k students) | Notes |
|---|---|---|
| Reports/month | 3,000 | Assumption |
| Images/month | **1,800** | 3,000 × 0.40 × 1.5 |
| Average stored size | **~300 KB** | Derived from compression settings |
| **Monthly storage growth** | **~540 MB** | 1,800 × 300 KB |
| **Annual storage growth** | **~6.5 GB** | |
| Image deliveries/month | 18,000 | 1,800 × 10 views |
| **Monthly image bandwidth** | **~4.5 GB** | 18,000 × 250 KB, CDN-cached so much of this is edge-served |
| **Worst case bandwidth** | **~18 GB/month** | If every image is viewed 40×, cache-missed, and served at full 1600 px |
| **Bandwidth if thumbnails were used in lists** | **~1–2 GB/month** | 320×320 WebP ≈ 25–40 KB |

Cloudinary's free tier is denominated in **credits** (1 credit ≈ 1 GB storage *or* 1 GB bandwidth *or* 1,000 transformations). The exact free allowance and overage pricing **cannot be determined from the codebase** and requires verification against Cloudinary's current pricing page. My estimate: year 1 you are inside a typical free allowance (≈6.5 GB stored + 4.5 GB/month bandwidth ≈ 11 credits in month 12); **year 2 you exceed it** as cumulative storage climbs past ~13 GB while bandwidth stays flat.

---

## 7. Authentication Audit

### 7.1 Flows

| Flow | Where it runs | Infrastructure consumed |
|---|---|---|
| **Login** | Client — `supabase.auth.signInWithPassword` (`AuthContext.jsx:113`) | 1 Supabase Auth HTTPS. Then 1 `GET /api/auth/me` → 1 Auth `getUser` + 1 SQL |
| **Signup** | Server — `POST /api/auth/signup` (so domain policy applies) | 1 Auth Admin `createUser` + ~4 DB. Then `setSession` client-side |
| **Email verification** | **Disabled.** `email_confirm: true` auto-confirms (`authRoutes.js:115`), with an inline note: "dev: auto-confirm. Switch off when SMTP is configured." | **0 emails sent. No SMTP configured anywhere in the repo.** |
| **Password reset** | Client — `resetPasswordForEmail` with `redirectTo: origin + '/reset-password'` | 1 Supabase Auth HTTPS + **1 email via Supabase's built-in SMTP** |
| **Session management** | Client — `persistSession: true`, `autoRefreshToken: true`, `detectSessionInUrl: true` | Token refresh ≈ 1 Auth HTTPS/hour per active session |
| **Token refresh** | `supabase-js` background timer; `onAuthStateChange('TOKEN_REFRESHED')` short-circuits the profile refetch (`AuthContext.jsx:92`) | 1 Auth HTTPS/hour/session, **0 backend calls** |
| **Google / OAuth** | **Not present.** No `signInWithOAuth`, no provider config anywhere. | — |
| **Profile creation** | Postgres trigger `on_auth_user_created` → `handle_new_user()` | 0 extra round trips |
| **Server-side verification** | `supabaseAdmin.auth.getUser(token)` — a **remote HTTPS call**, not local JWT verification | See §7.2 |
| **Client-side verification** | None; the client trusts its own session and the API re-checks everything | — |

### 7.2 The measurement that dominates this section

`authCache.js:6-13` records real measurements from `scripts/measure-latency.mjs`, taken from Lagos:

```
supabaseAdmin.auth.getUser(token)   ~200 ms   (HTTPS to Supabase Auth)
prisma.profile.findUnique(id)       ~600 ms   (SQL to Supabase Postgres)
```

Both are paid **per request** without the cache. With a 30 s TTL cache:

| | Auth HTTPS calls | DB queries |
|---|---|---|
| Cache **miss** | 1 | 1 |
| Cache **hit** | **0** | **0** |

A ticket-detail page view makes 3 API calls. Without the cache that is 3 × (200 + 600) ms = 2.4 s of pure authentication latency before any handler runs. With the cache it is one miss and two hits. **This cache is the single most valuable performance optimisation in the backend, and it is the single biggest thing you lose by going serverless.**

Its safety properties are worth recording because they are what make the optimisation legitimate rather than a vulnerability:
1. TTL is 30 s, not minutes (`authCache.js:94`).
2. `expiresAt = min(now + TTL, JWT.exp)` — a cache entry can never outlive its token (`:174`).
3. `invalidateUser()` is called by role change, deactivation, profile update, and department staffing (verified: `adminRoutes.js`, `authRoutes.js:238`, `departmentRoutes.js:304`).
4. Only **successful** resolutions are cached — a bad token is re-verified every time (`auth.js:29-48`).
5. Keys are SHA-256 of the token, so raw bearer tokens are not sitting in a long-lived map (`:109`).
6. Bounded at 5,000 entries with FIFO pruning (`:104,129-145`).

### 7.3 Authentication load by user volume (estimate)

Assumptions: 1.3 sessions/day per DAU; ~22 API requests/session; 30 s cache TTL absorbs the burst within a page load but not across a browsing session, so I model a **60% cache hit rate** for a typical 8-minute session with a 60 s bell poll.

| Registered | DAU | Sessions/mo | Client Auth ops/mo (login + refresh) | Backend `getUser` calls/mo | Supabase MAU | Free-tier MAU headroom |
|---|---|---|---|---|---|---|
| 1,000 | 300 | ~11,700 | ~35,000 | ~103,000 | ~500 | 50,000 → **1%** |
| 5,000 | 2,000 | ~78,000 | ~230,000 | ~690,000 | ~2,800 | 50,000 → **6%** |
| 10,000 | 5,000 | ~195,000 | ~580,000 | ~1,720,000 | ~7,000 | 50,000 → **14%** |
| 20,000 | 10,000 | ~390,000 | ~1,160,000 | ~3,440,000 | ~14,000 | 50,000 → **28%** |

**Conclusion: authentication is not a cost driver.** Supabase Auth's free allowance is denominated in **MAU** (distinct users who authenticate in a month), not in API calls. At 10,000 registered students your MAU is ~7,000 — comfortably inside a 50,000 free allowance. *(The exact current MAU limit requires verification against Supabase's pricing page.)*

Authentication **is** a latency driver: ~1.7M `getUser` calls/month at Scenario C, each ~200 ms, is ~95 hours of cumulative wall-clock latency spread across requests. That is the argument for the optimisation in §20 (local JWT verification), not an argument about money.

### 7.4 Security findings

| # | Finding | Class |
|---|---|---|
| 1 | **Email verification is disabled** (`email_confirm: true`). Anyone can register with any address that passes the domain policy, including someone else's `@abuad.edu.ng` address, without proving they control it. The comment says "Switch off when SMTP is configured" — no SMTP is configured. | **HIGH** |
| 2 | **`authLimiter` is 10/15min IP-keyed on signup.** Campus NAT means the whole campus shares that budget. During orientation this rejects legitimate registrations; conversely a single attacker on mobile data gets 10 attempts per rotation. | **MEDIUM** |
| 3 | Password minimum is 8 characters for public signup vs 12 for admin-created accounts (`adminRoutes.js:205`). Verify `authSchemas.js` for the public minimum. | **LOW** |
| 4 | **A privilege change made directly in the database takes up to 30 s to bite** (documented candidly at `authCache.js:81-92`). Changes made *through the API* are immediate via `invalidateUser`. The DEV console's `revoke-sessions` clears everything instantly. | **LOW** — accepted, documented, mitigated |
| 5 | Service-role key is server-only and correctly absent from `frontend/.env.example`. `frontend/src/lib/supabase.js` uses the anon key. **No key leakage found.** | ✅ |
| 6 | `optionalAuth` swallows all auth errors and continues (`auth.js:175-177`). Correct for public endpoints, but it means a student with an expired token silently sees the anonymous view of the board rather than being prompted to re-authenticate. | **LOW** (UX) |
| 7 | `requireDev` rejections emit a `securityLog` event. Good — an ADMIN hitting `/api/dev` is never a typo. | ✅ |
| 8 | Anonymity is an **API-layer** guarantee only (`authorId` is always stored). A future endpoint that returns a ticket row without going through `serialiseTicket` would leak it. The codebase is disciplined about this and documents it prominently, but it is structurally fragile. | **MEDIUM** (architectural) |

---

## 8. Notification Audit

### 8.1 Inventory

| Mechanism | Present? | Evidence |
|---|---|---|
| Browser Push API | **Yes** | `frontend/src/hooks/usePushNotifications.js`, `public/sw.js:142` |
| Service worker | **Yes** | `frontend/public/sw.js` (209 lines) |
| Web Push (VAPID) | **Yes** — `web-push@^3.6.7` | `backend/src/services/pushService.js` |
| Firebase Cloud Messaging SDK | **No** — reached indirectly, as the endpoint browsers hand out for Chrome | grep: no `firebase` dependency |
| Third-party push vendor (OneSignal, Pusher…) | **No** | `backend/package.json` |
| In-app notifications | **Yes** — `notifications` table + bell | `notificationRoutes.js`, `NotificationBell.jsx` |
| Polling | **Yes** — 60 s, visibility-gated | `NotificationBell.jsx:15,90-92` |
| Realtime subscriptions | **No** | grep: zero `.channel(` |
| Batching | **Yes**, for broadcasts only — `createMany` + push chunks of 50 | `pushService.js:183,201-210` |
| Cleanup / retention | **No automatic cleanup.** Manual only: `DELETE /api/notifications` (user-initiated) and `POST /api/dev/notifications/queue/prune` (prunes *subscriptions*, not notifications). **No cron, no TTL, no scheduled purge.** | grep: zero scheduled jobs |
| Expired-subscription reaping | **Yes** — 404/410 responses delete the row | `pushService.js:115-141` |

### 8.2 Per-event cost

| Event | Recipients | DB writes | Push HTTPS | Notes |
|---|---|---|---|---|
| Ticket created | **0** | 0 | 0 | No staff fan-out. Deliberate and cheap. |
| Status changed / resolved | 1 (author, if not self) | 1 `notification` + 1 `pushSubscription.findMany` | 1 per device | `tag: ticket-<id>` collapses repeats on the lock screen |
| Assigned | 1 (assignee) | 2 | 1/device | |
| New comment | **1** (author↔assignee) | 2 | 1/device | Never a fan-out — verified at `ticketRoutes.js:799` |
| Reopened | 1 (assignee) | 2 | 1/device | |
| Rating submitted | 1 (assignee) | 2 | 1/device | |
| **Announcement published** | **every active STUDENT** | **1 unbounded SELECT + N-row `createMany` + N `findMany`** | **up to N** | **The outlier.** `announcementRoutes.js:48` |
| Comment auto-flagged | 0 | 1 `moderation_action` | 0 | No notification |
| SLA breach | — | — | — | `SLA_BREACH` exists in the enum and **nothing ever emits it.** No scheduler exists to detect breaches. Dead code path. |
| `POLL_OPENED` | — | — | — | Also in the enum, also never emitted. |

**Can one action generate multiple notifications?** Yes, in exactly one place: `PATCH /api/tickets/:id/status` with a `note` writes the status notification *and* a comment row — but the comment does not itself trigger a second notification, because notification is only sent from the comments endpoint. So: one action, one notification. Correct.

### 8.3 Volume model (estimate)

Per month, at 10,000 students / 3,000 tickets / 3 comments per ticket / 4 announcements:

| Source | Low usage (1k students, 300 DAU) | Moderate (5k / 2k) | High (10k / 5k) | 10,000 DAU |
|---|---|---|---|---|
| Status-change notifications | 600 | 3,000 | 6,000 | 6,000 |
| Comment notifications | 900 | 4,500 | 9,000 | 9,000 |
| Assign / reopen / rating | 300 | 1,500 | 3,000 | 3,000 |
| **Announcement broadcasts** | **4,000** (4 × 1,000) | **20,000** | **40,000** | **40,000** |
| **Total notification rows/mo** | **5,800** | **29,000** | **58,000** | **58,000** |
| **Web Push HTTPS calls/mo** | ~6,000 | ~30,000 | ~60,000 | ~60,000 |
| Bell **poll** requests/mo | ~94,000 | ~624,000 | ~1,560,000 | ~3,120,000 |
| Bell poll **DB queries**/mo | ~280,000 | ~1,870,000 | ~4,680,000 | ~9,360,000 |

### 8.4 Is notification a meaningful cost driver?

**Two different answers.**

**Web Push delivery: no.** It is free. FCM, Mozilla's autopush and WNS charge nothing, and you are not paying a vendor. 60,000 outbound HTTPS requests/month is negligible egress from Render.

**Notification *storage and polling*: yes, substantially.**
- Announcement broadcasts are **69% of all notification rows** and ~120 MB/year of database — the largest single contributor to crossing the Supabase 500 MB free tier.
- The 60 s bell poll generates **~1.56 million requests and ~4.68 million database queries per month** at Scenario C. That is **36% of your total API request volume** and it exists to answer "is there a number on the bell". Each poll costs 3 queries.

The poll is defensible (`NotificationBell.jsx:1-7` explains why sockets were rejected on a free-tier host) and it is well-behaved: visibility-gated, refetches on `visibilitychange`/`focus`, and refreshes immediately on a service-worker push message. But at 4.68M queries/month it is the highest-volume single line item in your database traffic.

---

## 9. Realtime & Polling Audit

### 9.1 Realtime: there is none

Grep across `frontend/src` and `backend/src` for `.channel(`, `realtime`, `WebSocket`, `socket.io`: **zero matches** outside `frontend/package-lock.json` (where `@supabase/realtime-js` appears as a transitive dependency of `@supabase/supabase-js` that is never imported).

`NotificationBell.jsx:1-7` states the decision explicitly: *"Polls rather than holding a socket open: Render's free tier idles and drops long-lived connections, so a 60s poll is both cheaper and more reliable here. Realtime is a later phase."*

**This is the correct call, and you should not change it.** Supabase Realtime on the free tier is limited to 200 concurrent connections *(figure requires verification against current Supabase pricing)*. At 5,000 DAU with even 500 concurrent users you would exceed it immediately and be forced onto Pro for a feature the polling already covers adequately. Polling costs database queries; Realtime would cost a plan upgrade **plus** the connection ceiling would become your hardest scaling limit.

### 9.2 Every timer in the codebase

| Location | Interval | What subscribes | Cleanup | Network? |
|---|---|---|---|---|
| `NotificationBell.jsx:90` | **60 s** | Every authenticated page (rendered by `Layout`) | ✅ `clearInterval` + `AbortController.abort()` in the effect return | **Yes — 1 API call** |
| `NotificationBell.jsx:98-109` | event-driven | `visibilitychange`, `window.focus`, service-worker `message` | ✅ all three removed | **Yes — 1 API call per event** |
| `CommentDeleteButton.jsx:73` | 1 s | Per own-comment with a live delete window | ✅ | **No** — UI countdown only |
| `RatingPrompt.jsx:109` | 1 s | Rating prompt, while visible | ✅ | **No** |
| `Announcements.jsx:214` | 1 s | Per staff-editable announcement | ✅ | **No** |
| `dev/DevUI.jsx:539` | 1 s | DEV console clock | ✅ | **No** |
| `dev/useDevResource.js:111` | caller-set `pollMs` | DEV panels that opt in | ✅ | **Yes — DEV only** |
| `dev/DiagnosticsPanels.jsx:522` | **5 s** | DEV diagnostics panel | ✅ | **Yes — DEV only, 12 req/min** |
| `devTelemetry.js:514` (backend) | sampler | Event-loop lag sampling | `unref()`'d so it cannot block SIGTERM | **No** |

**Subscriptions per user:**
- Typical student: **exactly 1 network poll** (the bell), plus 0–2 non-network UI timers.
- Admin: same — the admin dashboard does not poll. `AdminDashboard.jsx` and `Analytics.jsx` fetch once on mount.
- DEV with the console open: 1 bell poll + a 5 s diagnostics ping + whatever panels set `pollMs`. Potentially 15–20 req/min from one account.

**Are subscriptions properly cleaned up?** Yes, every one. Each `setInterval` has a matching `clearInterval` in its effect cleanup, and the bell additionally aborts its in-flight fetch. `AuthContext.jsx:106` unsubscribes the `onAuthStateChange` listener.

**Can duplicate subscriptions be created accidentally?** The bell's effect depends only on `[load]`, and `load` is a `useCallback` with `[]` deps — so it is created once and the interval is armed once per mount. `NotificationBell` is rendered once by `Layout`. **No duplication risk found.** `Announcements.jsx:224` has a deliberately narrowed dep array (`[announcement.id, announcement.editWindowMs]`) with a comment explaining that depending on `remaining` would thrash the interval — the author was thinking about exactly this.

### 9.3 Scalability implications

The polling model scales **linearly with concurrent open tabs**, not with registered users. At 500 concurrent tabs: 500 requests/min = 8.3 req/s = 25 DB queries/s, purely for badge counts. At 2,000 concurrent tabs (a plausible spike): 33 req/s and 100 DB queries/s. On a 0.1-CPU Render instance with `connection_limit=1`, **the bell poll alone would saturate the connection at around 1,500–2,500 concurrent tabs** before any other request is served.

That is your real concurrency ceiling, and it is a *compute and connection* ceiling, not a cost ceiling.

---

## 10. Frontend Network Audit

### 10.1 Requests on app boot

| Order | Request | Trigger | Cacheable? |
|---|---|---|---|
| 1 | `supabase.auth.getSession()` | `AuthContext.jsx:69` | **Local** — reads `localStorage`. No network unless the token needs refresh. |
| 2 | `GET /api/auth/me` | `loadProfile` after session resolves | No |
| 3 | `GET /api/admin/maintenance` | `Layout` → `usePortalSettings` | **Yes** — `public, max-age=30` **and** deduplicated to one request per tab by a module-level promise |
| 4 | `GET /api/notifications?limit=8` | `NotificationBell` mount | No |

**4 requests to first paint, one of which is local and one of which is HTTP-cached.** That is lean.

### 10.2 Requests per route

| Route | Requests | Notes |
|---|---|---|
| `/` (Home) | 0 | Static marketing content |
| `/dashboard` | **2** — `GET /api/tickets?mine&limit=10` + `GET /api/tickets/stats?mine` | `Dashboard.jsx:21,24` |
| `/tickets` | **1–2** — `GET /api/tickets` + `GET /api/departments` (60 s cached) | `useTickets` + filter bar |
| `/tickets/:id` | **3 in parallel** — ticket, comments, timeline | `TicketDetail.jsx:88-92` |
| `/tickets/new` | **1–2** — `GET /api/departments` (cached) + `GET /api/admin/maintenance` (cached/deduped) | `NewTicket.jsx` |
| `/announcements` | **1** — `GET /api/announcements` | Uncached |
| `/feedback` | **1–2** | |
| `/admin` | **2** — stats + overdue list | `AdminDashboard.jsx:39,43` |
| `/admin/analytics` | **1** — the 14-query analytics endpoint | |
| `/admin/users` | **1** | |
| `/admin/moderation` | **1–2** | |
| `/profile` | **0** — renders from `AuthContext` | |
| `/track` | **1** on submit | Unauthenticated |

### 10.3 Request-multiplication audit

I looked for each of the classic patterns:

| Pattern | Found? | Detail |
|---|---|---|
| `useEffect` loops (effect triggers state that retriggers the effect) | **No** | `useTickets` keys its effect on `JSON.stringify(params)` (`useTickets.js:22`) rather than object identity — this is precisely the fix for the infinite-refetch bug. `Dashboard.jsx:20` and `AdminDashboard.jsx:39` wrap params in `useMemo` with `[]`. |
| Duplicate API requests across components | **One, and it is solved.** `GET /api/admin/maintenance` is needed by `Layout`, `NewTicket` and `Signup`. `usePortalSettings` deduplicates it with a module-level promise + cache (`usePortalSettings.js:61-84`) so it fires **once per page load** regardless of how many components ask. | |
| Requests fired on every render | **No** | Every fetch is inside a `useEffect` or an event handler. |
| Requests fired on every route transition | **Yes, by design** — each page fetches its own data on mount. There is no client-side query cache (no React Query / SWR), so navigating Dashboard → Tickets → Dashboard refetches. **Classification: MEDIUM.** |
| Unnecessary background polling | **One: the 60 s bell poll.** Justified (§9), but it is 36% of request volume. |
| Same data fetched from multiple components | **No** — resolved by `usePortalSettings` and by `AuthContext` holding the profile. |
| Stale-response race conditions | **Guarded.** `useTickets` aborts the previous request on param change (`:26-27`); `TicketDetail` catches `AbortError`; `AuthContext` uses an `activeUserId` ref to discard a profile fetch that resolves after sign-out (`:35,49`). |

### 10.4 Requests per typical student session (estimate)

Assumption: 8-minute session, 5 page views (Dashboard → Tickets → Detail → Detail → Dashboard).

| Component | Requests |
|---|---|
| Boot | 3 network (1 of 4 is local) |
| Dashboard × 2 | 4 |
| Tickets list × 1 | 2 (departments cached on the second visit) |
| Ticket detail × 2 | 6 |
| Bell polls (8 minutes) | 8 |
| **Total** | **~23 API requests per session** |

Against `apiLimiter` at **600 per 15 minutes**, a student would need to be ~26× more active than this to be throttled. Correctly sized. A DEV with the console open, however, could plausibly approach it — 20 req/min × 15 min = 300, half the budget.

### 10.5 Bundle and asset notes

`vite.config.js` is **11 lines** — plugins only, no `build.rollupOptions`, no `manualChunks`, no compression plugin, no bundle analyzer. Code splitting comes entirely from the 24 `React.lazy` calls in `App.jsx`.

**Cannot be determined from the codebase:** actual bundle sizes. There is no build output, no `stats.html`, and no size budget in CI. To determine this you would need to run `npm run build` in `frontend/` and inspect `dist/assets/`.

Inferred from the dependency list: `react` + `react-dom` (19.2) + `react-router-dom` (7.18) + `lucide-react` ≈ 150–200 KB gzipped for the shared chunk; `recharts` ≈ 90–120 KB gzipped in an admin-only chunk; the DEV console's 11 panel files (~6,700 lines) in DEV-only chunks. `frontend/src/assets/src-logo.png` and `hero.png` are committed raster images — sizes unknown, worth checking.

Assets are served with `Cache-Control: public, max-age=31536000, immutable` (`vercel.json:11-18`) **and** cached by the service worker cache-first. So a returning student downloads **nothing** but the API responses. This is the reason Vercel bandwidth will never be your problem.

---

## 11. Render Audit

### 11.1 What Render actually provides

Per `render.yaml`: one `web` service, `runtime: node`, `region: oregon`, **`plan: free`**, `rootDir: backend`, `buildCommand: npm ci` (with `postinstall: prisma generate`), `startCommand: npm start`, `healthCheckPath: /health`.

**Note the region.** `oregon` — US West. Your students are in Nigeria. Every request crosses the Atlantic and the continent. `authCache.js` records ~600 ms for a single SQL query measured from Lagos; the region choice is a material part of that. Whether the Supabase project is co-located in `oregon` **cannot be determined from the codebase** — `backend/.env.example` shows a placeholder of `aws-0-eu-west-2.pooler.supabase.com` (London), which if real would mean **every database query crosses from Oregon to London and back**. That would be the largest single latency cost in the system and it is invisible in the code. **To determine: check the actual `DATABASE_URL` region in Render's environment settings.**

### 11.2 Exactly what requires a persistent Node process

| # | Dependency | Location | What breaks in serverless |
|---|---|---|---|
| 1 | **Session/auth cache** — an in-process `Map` keyed by token hash, 30 s TTL, 5,000 entries | `authCache.js:107` | Every cold instance starts empty. Cache hit rate collapses. Each miss = 1 HTTPS to Supabase Auth (~200 ms) + 1 SQL (~600 ms). At Scenario C this multiplies `getUser` calls from ~1.7M/month to ~4.3M/month and adds ~800 ms to a meaningful fraction of requests. **This is the single largest serverless regression.** |
| 2 | **Rate-limiter store** — `express-rate-limit` default MemoryStore | `rateLimiter.js:95` (no `store:` option passed) | Each instance keeps its own counters. With 10 instances, effective limits are 10× looser. `authLimiter` (10/15min) becomes 100/15min. `createTicketLimiter` (15/hour) becomes 150/hour. **Rate limiting stops being a security control.** Requires Redis/Upstash to fix. |
| 3 | **DEV telemetry rings** — `Ring` instances for requests (500), errors (200), route latency buckets (200 × 200 samples) | `devTelemetry.js:61-83,95` | 11 monitoring endpoints, the trace search, the performance profiler and the global error log return one instance's fragment or nothing. `POST /api/client-errors` accepts crash reports and discards them. Explicitly acknowledged at `devTelemetry.js:18-30`. |
| 4 | **Moderation regex cache** — pre-compiled patterns, warmed at boot | `server.js:159`, `textModeration.js` | Measured in `server.js:150-152`: **without warm-up the first comment takes 4,782 ms; with warm-up 163 ms — 29×.** Boot cost is 1,965 ms. In serverless, every cold start either pays the 1,965 ms warm-up or serves a 4.8-second first comment. |
| 5 | **Settings cache** — 10 s TTL, module-level | `settingsService.js:32-33` | Every mutating request re-reads `app_settings`. Adds 1 query to every POST/PATCH/DELETE. |
| 6 | **Moderation word cache** — 30 s TTL, module-level | `moderationService.js:96-97` | 1 extra query per comment. `invalidateWordCache()` after an admin adds a term only affects one instance. |
| 7 | **`invalidateAllSessions()`** — the emergency "log everyone out" control | `authCache.js:203`, `dev/emergency.js` | Clears one instance's map. **A security control that silently does not work.** |
| 8 | **`invalidateUser()`** — called on role change, deactivation, profile update, staffing | `adminRoutes.js`, `authRoutes.js:238`, `departmentRoutes.js:304` | A demoted admin keeps admin rights on every instance except the one that handled the demotion, for up to 30 s. |
| 9 | **Event-loop lag sampler** — a persistent `setTimeout` loop | `devTelemetry.js:514` | Meaningless in a function that lives 200 ms. |
| 10 | **Announcement broadcast** — an un-awaited async IIFE that continues after the response is sent | `pushService.js:206-217` | **This is the hard blocker.** The function returns after `createMany`, then a background loop pushes to 10,000 users in chunks of 50. Serverless platforms freeze or kill the execution context once the response is returned. **The push half of every broadcast would silently never happen.** |

**Not dependencies:** local filesystem (nothing reads or writes disk), server-side sessions (JWT only), native Node addons (all deps are pure JS; `sharp` is a frontend *devDependency* used only by `scripts/generate-icons.mjs`), WebSockets, cron.

### 11.3 Per-endpoint classification

**Serverless-compatible (~10 endpoints, genuinely stateless):**
`GET /health`, `GET /`, `POST /api/auth/check-email`, `GET /api/notifications/vapid-public-key`, `POST /api/uploads/signature`, `DELETE /api/uploads/:publicId`, `GET /api/tickets/track/:ticketNumber`, `GET /api/departments/`, `GET /api/admin/maintenance`, `GET /api/dev/whoami`.

Why: no in-process state read or written; either zero DB work or a single indexed query; no timers; no background continuation.

**Serverless-tolerable but degraded (~105 endpoints):** every authenticated read and write. They *work*. They pay ~800 ms of extra authentication latency on cold instances and their rate limits become advisory.

**Persistent-server-dependent (~17 endpoints):** listed in §4.13. The ones that matter operationally are the two announcement endpoints, `POST /api/dev/emergency/revoke-sessions`, and all 11 monitoring endpoints.

### 11.4 Migration difficulty

**To Vercel Functions: MEDIUM-HIGH.** Concretely required:
1. Restructure `backend/` into `api/` handlers or wrap Express with `serverless-http`.
2. Replace the rate-limiter MemoryStore with Upstash Redis or Vercel KV — **11 limiters, all of them.** (New dependency, new service, new cost.)
3. Rewrite the announcement broadcast as a queued job (Vercel Cron + a job table, or QStash). This is a genuine feature rewrite, not a port.
4. Accept the loss of 11 DEV monitoring endpoints, or move the rings to a database table — which `devTelemetry.js:20-22` explicitly rejects because "writing a row per request would double the database traffic of the entire API."
5. Fix `revoke-sessions` — either drop the feature or move the cache to Redis.
6. Solve Prisma connection management. `connection_limit=1` per instance against pgBouncer is fine for 1 instance and hostile for 50 concurrent lambdas. Requires Prisma Accelerate, Supabase's Supavisor tuning, or Data Proxy.
7. Accept the moderation warm-up cost per cold start, or drop the warm-up and accept 4.8 s first comments.

**Estimated effort: 3–5 focused days, plus a rate-limiting service you now pay for, to end up with worse authentication latency and a diagnostic surface you've lost.**

**To Cloudflare Workers: HIGH, arguably a rewrite.**
1. `express` does not run on Workers. Every route needs re-hosting on Hono/itty-router or the raw Fetch API.
2. **`web-push` will not run.** It needs Node's `crypto` for VAPID ECDH/JWT signing. Workers' WebCrypto can do it, but you would be reimplementing VAPID by hand. This is the delivery path for every notification in the portal.
3. **Prisma over TCP does not work on Workers.** You need Prisma Accelerate (paid), a driver adapter over HTTP, or a rewrite onto `postgres.js`/Supabase's REST API.
4. `compression`, `helmet`, `express-rate-limit` all need replacing.
5. Everything from the Vercel list above still applies.

**Estimated effort: 2–4 weeks. Not justified by any cost saving identified in this audit.**

### 11.5 Verdict on Render

**Render is necessary given the current codebase.** Not because the workload inherently needs a persistent process — most of it does not — but because **the codebase has been deliberately optimised around having one**, with measurements to justify each optimisation. Removing the persistent process removes those optimisations and requires paid replacements (Redis for rate limiting, Accelerate for connection pooling) that cost more than the $0–7/month Render charges.

The honest framing: Render is not the expensive part of your stack. It is the free part.

**One caveat about the free plan.** Free Render services sleep after ~15 minutes idle and consume instance-hours. The keepalive workflow pings every 10 minutes, which means the service is awake ~720 hours/month — at or near the free monthly instance-hour allowance *(exact allowance requires verification against Render's current pricing)*. You are, in effect, spending your entire free budget to avoid cold starts. A $7 Starter plan removes the sleep behaviour entirely and gives you 512 MB guaranteed rather than shared — and lets you delete the keepalive workflow.

---

## 12. Vercel Audit

### 12.1 What is actually being consumed

| Resource | Used? | Evidence |
|---|---|---|
| Static asset hosting | **Yes** — the entire product | `vercel.json` rewrites everything except `/assets/` to `/index.html` |
| Serverless Functions | **No — zero.** No `api/` directory, no `functions` key in `vercel.json`, no `@vercel/node` dependency | `frontend/vercel.json` (29 lines, entire file) |
| Edge Functions / Middleware | **No** — no `middleware.js` | |
| Vercel Image Optimization | **No** — images come from Cloudinary; `next/image` is not applicable (this is Vite, not Next) | `uploads.js:213` |
| SSR | **No** — client-rendered SPA | `frontend/index.html` + `main.jsx` |
| ISR | **No** — not applicable | |
| Build minutes | **Yes** — `vite build && node scripts/stamp-sw.mjs` per deploy | `frontend/package.json:8` |
| Bandwidth | **Yes**, minimal — see below | |
| KV / Postgres / Blob | **No** | |
| Analytics / Speed Insights | **No** | no `@vercel/analytics` dependency |

### 12.2 Bandwidth estimate

Assumptions: ~400 KB of gzipped JS/CSS on first load; hashed assets served `immutable` for a year **and** cached by the service worker; students reload the app fully perhaps 1–2× per month (new deploy, cleared cache, new device).

| Scenario | Cold loads/month | Bandwidth |
|---|---|---|
| A (1,000 registered) | ~1,500 | ~0.6 GB |
| B (5,000) | ~7,500 | ~3 GB |
| C (10,000) | ~15,000 | ~6 GB |
| D (10,000, 8k DAU) | ~20,000 | ~8 GB |
| E (spike: all 10,000 in one hour) | 10,000 in 60 min | ~4 GB in an hour |

Vercel's Hobby plan includes **100 GB/month** of bandwidth *(requires verification against current pricing)*. You are using **6–8%** at full adoption. Even the spike scenario is a rounding error, and it is served entirely from Vercel's edge cache because the assets are `immutable`.

### 12.3 Does 10,000 students require Vercel Pro?

**On resource consumption: no, not remotely.** Zero functions, ~6 GB bandwidth, a handful of builds per week.

**On terms of service: this is the only real question, and it is not a technical one.** Vercel's Hobby plan prohibits commercial use. A student-union feedback portal at a private university is a genuine grey area — it generates no revenue, but it is operated by an institution that charges fees. **This cannot be determined from the codebase.** It is a decision for whoever owns the account, and if the answer is "we should be on a paid plan for compliance", that is a $20/month compliance cost, not an infrastructure cost.

### 12.4 Verdict

**Vercel can absolutely remain, and it is the best-value component in the stack.** You are using it as a global CDN for a static SPA with correct immutable caching. That is exactly what its free tier is for and it will not be a bottleneck at any scale this portal will reach.

Cloudflare Pages would be functionally equivalent and equally free. There is **no cost argument** for switching — you would be trading one free static host for another, and you would need to re-express `vercel.json` as `_headers`/`_redirects`. Do it only if you are consolidating vendors for other reasons.

---

## 13. Supabase Audit

### 13.1 Resource-by-resource

| Resource | How it is consumed | Estimated usage at Scenario C | Free-tier limit* | Verdict |
|---|---|---|---|---|
| **Database storage** | 25 tables. Fastest growth: `notifications` (announcement broadcasts), then `ticket_events`, `ticket_comments`, `audit_logs`. **No retention job anywhere.** | **~38 MB/month, ~450 MB/year** | 500 MB | **⚠️ Binding constraint at month ~12** |
| **Auth MAU** | Distinct students authenticating per month | **~7,000** | 50,000 | ✅ 14% used |
| **Database egress** | Every row Postgres returns to Render. ~4.3M API requests/mo × ~5 queries × est. ~600 B–3 KB per response | **~10–15 GB/month (estimate, wide error bars)** | 5 GB | **⚠️ First thing you exceed** |
| **Storage (object)** | **~0 new bytes.** Legacy read-only fallback for pre-migration attachments only | Whatever was written before the Cloudinary migration | 1 GB | ✅ Effectively unused |
| **Realtime** | **Not used at all** | 0 connections, 0 messages | 200 concurrent | ✅ Zero |
| **Database compute** | Shared micro instance on free tier | 5 aggregate scans per dashboard mount; ~715k queries/day | — | ⚠️ Under spike load |
| **Edge Functions** | **Not used** | 0 | — | ✅ |
| **Project pausing** | Free projects pause after 7 days of inactivity — **prevented** by the keepalive workflow, because `/health` runs `SELECT 1` | Never paused | — | ✅ Mitigated by design |

\* *All free-tier limits require verification against Supabase's current pricing page. They are stated here as the values I understand to apply, not as facts derived from the repository.*

### 13.2 Which specific resource causes the cost

This is the question that matters, so let me be precise rather than quote a plan price.

**It is database egress first, then database storage.** Neither is compute, and neither is auth.

**Egress**, because the API lives on Render and the database lives in Supabase. Every one of the ~21 million queries/month at Scenario C ships its result set across the public internet. Two things make this worse than it needs to be:
- The **Prisma relation fan-out** (`ticketInclude`): 6 separate queries where 1 join would do, each with its own round trip and its own row transfer. Used on 8 endpoints.
- The **bell poll**: 4.68M queries/month whose entire purpose is to return an integer.

**Storage**, because `notifications` and `audit_logs` grow monotonically with no purge, and announcement broadcasts write 40,000 notification rows per month at 10,000 students.

**Neither of these is fixed by upgrading the plan. Both are fixed by three code changes** (§20): cache the stats endpoint, chunk-or-queue the broadcast, and add a notification retention policy. Do those and Supabase free plausibly carries you through year 1 and into year 2.

### 13.3 Should Supabase remain?

**Yes, and this is not a close call.** The integration depth is the argument:

- `Profile.id` **is** `auth.users.id`, with a foreign key added in a manual migration (`schema.prisma:5-7`).
- The `on_auth_user_created` trigger creates the profile row inside the same transaction as the auth user.
- The `on_auth_user_check_domain` trigger enforces the email-domain policy at the database level.
- `~40 RLS policies` and 5 SQL security functions (`is_staff()`, `is_super_admin()`, `is_client_session()`, `dev_override_active()`, `protect_profile_privileged_columns()`) are written against Supabase's `auth.uid()` and JWT claims.
- Password reset, token refresh and session persistence all run through `supabase-js` in the browser with no code of your own.

**Replacing Supabase Auth means rewriting all of that plus building password reset, email delivery, token refresh and session management yourself.** That is the highest-risk change available in this codebase, for a saving of $25/month. Do not do it.

The **database** could in principle move to Neon (also Postgres, also has a free tier, better cold-start story for serverless). But `auth.users` lives in Supabase, so you would be splitting auth and data across two providers and losing the trigger-based profile creation and the FK. Not worth it.

### 13.4 Should Supabase Storage remain?

**It already does not.** The write path is Cloudinary. `isLegacySupabasePath()` (`uploads.js:225`) exists solely so pre-migration attachments still render, detected by the presence of a file extension.

The only decision left is whether to **migrate the legacy objects to Cloudinary and delete the Supabase bucket.** Arguments for: one fewer moving part, removes a code path, frees Supabase storage quota. Arguments against: the fallback is 8 lines of code and costs nothing, and the objects are already paid for. **Recommendation: leave it.** How many legacy objects exist **cannot be determined from the codebase**; you would need to query `SELECT count(*) FROM ticket_attachments WHERE storage_path ~ '\.(jpe?g|png|webp|heic|heif)$'`.

---

## 14. Traffic Model

### 14.1 Assumptions (stated, not hidden)

| Parameter | Value | Type |
|---|---|---|
| Sessions per DAU per day | 1.3 | **Assumption** |
| Page views per session | 5 | **Assumption** |
| Session duration | 8 min → 8 bell polls | **Assumption** + code-derived `POLL_MS = 60_000` |
| API requests per session | **~23** | **Derived** from §10.4 |
| Mean DB round trips per API request | **~5** | **Derived** by counting `prisma.*` calls per handler |
| Tickets per student per month | 0.3 | **Assumption** |
| Comments per ticket | 3 | **Assumption** |
| Ticket events per ticket | 4 | **Derived** from the workflow (CREATED + status changes + COMMENTED) |
| Attachment rate | 40% of tickets, 1.5 images each | **Assumption** |
| Post-compression image size | 300 KB | **Derived** from `MAX_DIMENSION`/`COMPRESSION_QUALITY` |
| Announcements per month | 4 | **Assumption** |
| Read:write request ratio | ~85:15 | **Derived** from the endpoint mix in §10.2 |

I am deliberately **not** assuming 10,000 students = 10,000 concurrent requests. DAU is modelled separately from registration, and concurrency separately from DAU.

### 14.2 Scenario A — Low adoption (1,000 registered, 300 DAU)

| Metric | Value |
|---|---|
| Sessions/day | 390 |
| **API requests/day** | **~9,000** |
| **API requests/month** | **~270,000** |
| DB queries/day | ~45,000 |
| — reads/day | ~38,000 |
| — writes/day | ~7,000 |
| **DB queries/month** | **~1.35M** |
| Auth events/month (backend `getUser`) | ~103,000 |
| Supabase MAU | ~500 |
| Notification rows/month | ~5,800 |
| Web Push sends/month | ~6,000 |
| Image uploads/month | ~180 |
| Storage growth/month | ~54 MB |
| DB growth/month | ~4 MB |
| Vercel bandwidth/month | ~0.6 GB |
| Supabase egress/month (est.) | ~1–1.5 GB |
| Realtime connections | **0** |
| **Peak concurrent users** | ~30 |

**Verdict: entirely free. Every provider's free tier is over-provisioned by 10×.**

### 14.3 Scenario B — Moderate adoption (5,000 registered, 2,000 DAU)

| Metric | Value |
|---|---|
| Sessions/day | 2,600 |
| **API requests/day** | **~60,000** |
| **API requests/month** | **~1.8M** |
| DB queries/day | ~300,000 |
| **DB queries/month** | **~9M** |
| Auth events/month | ~690,000 |
| Supabase MAU | ~2,800 |
| Notification rows/month | ~29,000 |
| Web Push sends/month | ~30,000 |
| Image uploads/month | ~900 |
| Storage growth/month | ~270 MB |
| DB growth/month | ~19 MB |
| Vercel bandwidth/month | ~3 GB |
| Supabase egress/month (est.) | ~5–7 GB |
| Realtime connections | **0** |
| **Peak concurrent users** | ~200 |

**Verdict: this is where Supabase egress crosses 5 GB.** Everything else still free. **A single announcement broadcast now writes 5,000 rows and makes ~5,000 subscription queries** — already enough to stall the Render instance for tens of seconds.

### 14.4 Scenario C — Full adoption (10,000 registered, 5,000 DAU)

| Metric | Value |
|---|---|
| Sessions/day | 6,500 |
| **API requests/day** | **~150,000** |
| **API requests/month** | **~4.5M** |
| — of which bell polls | **~1.56M (35%)** |
| DB queries/day | ~750,000 |
| — reads/day | ~640,000 |
| — writes/day | ~110,000 |
| **DB queries/month** | **~22.5M** |
| Auth events/month | ~1.72M |
| Supabase MAU | ~7,000 |
| Notification rows/month | ~58,000 |
| Web Push sends/month | ~60,000 |
| Image uploads/month | ~1,800 |
| Storage growth/month | ~540 MB (~6.5 GB/yr) |
| DB growth/month | ~38 MB (~450 MB/yr) |
| Vercel bandwidth/month | ~6 GB |
| Supabase egress/month (est.) | **~10–15 GB** |
| Cloudinary bandwidth/month | ~4.5 GB |
| Realtime connections | **0** |
| **Peak concurrent users** | **~500** |
| **Sustained req/s at peak** | ~15–25 |

**Verdict: Supabase Pro required (egress + storage trajectory). Render Starter advisable. Everything else free.**

### 14.5 Scenario D — Heavy adoption (10,000 registered, 8,000 DAU)

| Metric | Value |
|---|---|
| Sessions/day | 10,400 |
| **API requests/day** | **~240,000** |
| **API requests/month** | **~7.2M** |
| DB queries/day | ~1.2M |
| **DB queries/month** | **~36M** |
| Auth events/month | ~2.75M |
| Supabase MAU | ~9,000 |
| Notification rows/month | ~58,000 (announcement-dominated, so DAU-insensitive) |
| Image uploads/month | ~1,800 |
| Supabase egress/month (est.) | **~16–24 GB** |
| Vercel bandwidth/month | ~8 GB |
| **Peak concurrent users** | **~900** |
| **Sustained req/s at peak** | ~30–45 |

**Verdict: Render free tier (0.1 CPU shared, 512 MB) is now the binding constraint, not cost.** At ~40 req/s with a 1.56 ms synchronous regex pass on every comment and 6-query relation fan-outs on every staff write, the event loop becomes the ceiling. Supabase Pro's 250 GB egress allowance still covers you.

### 14.6 Scenario E — Extreme spike (all 10,000 within a short window)

Modelled as: an announcement or a deadline drives all 10,000 students to open the portal within **30 minutes**.

| Metric | Value |
|---|---|
| App boots | 10,000 |
| Boot requests (3 network each) | **30,000** |
| Plus one page view each (~2 req) | 20,000 |
| Plus bell polls during the window | ~10,000–20,000 |
| **Total requests in 30 min** | **~60,000–70,000** |
| **Average sustained rate** | **~35 req/s** |
| **If compressed into 5 min** | **~200 req/s** |
| DB queries in 30 min | ~300,000 (~170/s) |
| **Peak concurrent tabs** | **2,000–4,000** |
| Bell polls at 3,000 concurrent tabs | **50 req/s and 150 DB queries/s, forever, on badge counts alone** |
| Vercel asset requests | ~10,000 cold loads → **served entirely from edge cache. Not a problem.** |
| Realtime | **0 — nothing to exhaust** |

**Verdict: Vercel absorbs this without noticing. Render free tier does not.** At 200 req/s on 0.1 shared CPU with `connection_limit=1` against pgBouncer, the API will queue, then time out. **And if the trigger for the spike was an announcement, the broadcast fan-out is running at the same time** — 10,000 subscription queries and 10,000 push sends competing with 10,000 students trying to read it. That is the compound failure scenario, and it is the one most likely to actually happen.

**Mitigation ranking for Scenario E:**
1. Fix the broadcast (removes the self-inflicted half of the problem).
2. Cache `GET /api/tickets/stats` and `GET /api/announcements` (removes the most-repeated expensive reads).
3. Render Starter or Standard with 2+ instances — **but only after fixing the in-process state issues in §11.2, because horizontal scaling multiplies the auth cache misses and fragments the rate limiter.**

---

## 15. Current Cost Projection

> **All figures below require verification against current provider pricing pages.** No pricing information exists in the repository. Plan names and prices are stated as my understanding at the time of audit.

### 15.1 What triggers each cost

| Provider | What you would be paying for | Triggered by |
|---|---|---|
| **Vercel** | Nothing resource-wise. Possibly a ToS/compliance upgrade. | Not resource usage. ~6 GB of a 100 GB allowance. |
| **Render** | Removing the 15-min sleep; guaranteed CPU/RAM instead of shared 0.1 CPU / 512 MB | Concurrency, not request count. Binds around Scenario C–D. |
| **Supabase** | **Egress first** (>5 GB/mo, crossed at Scenario B), **then database storage** (>500 MB, crossed ~month 12) | The bell poll, the Prisma relation fan-out, and unpurged `notifications`/`audit_logs` |
| **Cloudinary** | Cumulative stored GB plus delivered GB, in credits | Storage accumulation in year 2, not bandwidth |

### 15.2 Cost by scenario

| | A (1k/300) | B (5k/2k) | C (10k/5k) | D (10k/8k) | E (spike) |
|---|---|---|---|---|---|
| Vercel | $0 | $0 | $0 | $0 | $0 |
| Render | $0 (free) | $0–7 | **$7** (Starter) | **$7–25** | $25+ (Standard, 2 instances) |
| Supabase | $0 | **$25** (egress) | **$25** | **$25** | $25 |
| Cloudinary | $0 | $0 | $0 (yr 1) → ~$89 (yr 2+) | $0 → ~$89 | $0 |
| **Total/month** | **$0** | **$25–32** | **$32** | **$32–50** | **$50+** |
| **With Cloudinary paid (yr 2)** | $0 | $25–32 | **~$121** | ~$121–139 | — |

### 15.3 The same table, after the three §20 "DO NOW" fixes

| | A | B | C | D |
|---|---|---|---|---|
| Supabase egress after caching stats + announcements | ~1 GB | ~3–4 GB | **~5–7 GB** | ~8–11 GB |
| Supabase storage after notification retention | ~3 MB/mo | ~12 MB/mo | **~20 MB/mo (~240 MB/yr)** | ~20 MB/mo |
| **Supabase plan needed** | Free | **Free** | **Free → Pro at ~18–24 months** | Pro |
| **Total/month** | **$0** | **$0** | **$0–7** | **$32** |

**This is the most important table in the audit.** Three code changes — none of them architectural, none of them a migration — move Scenario C from **$32/month** to **$0–7/month** and push the Supabase Pro decision out by a year or more.

---

## 16. Alternative Architecture Comparison

### Architecture 1 — Vercel + Supabase + Render (current)

| Dimension | Assessment |
|---|---|
| **Monthly cost** | $0 today; $32 at Scenario C; **$0–7 at Scenario C after the §20 fixes** |
| **Scalability** | Vertical on Render. Horizontal is possible but requires fixing the 4 in-process caches first. |
| **Reliability** | Three vendors, three failure domains, each independently degradable. `/health` covers the DB. Free-tier Render sleeps (mitigated). |
| **Complexity** | **Low.** One Express app, one Postgres, one CDN. A new contributor can read `server.js` and understand the whole backend. |
| **Migration difficulty** | **None — you are here.** |
| **Maintenance burden** | **Low.** No servers to patch, no backups to run, no OS. |
| **Vendor lock-in** | **Medium-high on Supabase Auth** (triggers, RLS, `auth.users` FK). **Low on Render** (it is a stock Node app — `render.yaml` is 82 lines, most of it comments). **Low on Vercel** (static files). **Medium on Cloudinary** (the signed-transformation security properties). |
| **Security** | **Strong.** API is the single enforcement point, RLS is defence in depth, 11 purpose-sized rate limiters with a real in-memory store, column-level REVOKEs, protective triggers, audit logging, anonymity stripped at serialisation. |
| **Performance** | Weak point: **region mismatch** (`oregon` compute, possibly `eu-west-2` database, Nigerian users). ~200 ms auth + ~600 ms SQL measured from Lagos, mitigated by the 30 s auth cache. |
| **Suitability for 10,000 students** | **Yes**, after the announcement fan-out fix. |
| **Suitability for spikes** | **Poor on the free plan** (0.1 CPU). Adequate on Starter/Standard. |

### Architecture 2 — Vercel + Supabase (Render → Vercel Functions)

| Dimension | Assessment |
|---|---|
| **Monthly cost** | **$25 (Supabase Pro) + $0–20 (Vercel) + ~$10 (Upstash Redis, now mandatory) = $35–55.** **More expensive than Architecture 1.** |
| **Scalability** | Excellent horizontally. But each new instance is a cold auth cache and a fresh regex compile. |
| **Reliability** | Fewer vendors. But: connection storms against pgBouncer at `connection_limit=1`, and the announcement broadcast **silently fails** because the background continuation is frozen. |
| **Complexity** | **Higher, not lower.** You gain a Redis dependency and lose the DEV console's diagnostic surface. |
| **Migration difficulty** | **MEDIUM-HIGH.** See §11.4 — 7 concrete workstreams, 3–5 days minimum, plus a broadcast rewrite. |
| **Maintenance** | Slightly lower (one fewer dashboard); offset by a new service to monitor. |
| **Vendor lock-in** | **Increases.** Vercel-specific handler signatures and cron. |
| **Security** | **Regression.** Rate limiting requires Redis or it becomes advisory. `revoke-sessions` becomes a control that silently does nothing. |
| **Performance** | **Worse for authenticated requests** (cold auth cache = +800 ms) and **worse for first comments** (regex warm-up). Better geographic distribution. |
| **Suitability for 10,000 students** | Yes, if you do the work. |
| **Suitability for spikes** | **Best of the five** — this is what serverless is actually good at. |

**Verdict: this is the migration people reach for and it is the wrong one here.** It costs more, breaks two security controls, degrades the measured hot path, and requires a feature rewrite. The only reason to do it is spike resilience, and there are cheaper ways to buy that.

### Architecture 3 — Cloudflare Pages + Workers + Supabase

| Dimension | Assessment |
|---|---|
| **Monthly cost** | Pages $0 + Workers $5 + Supabase Pro $25 + Prisma Accelerate or equivalent = **$30–55.** |
| **Scalability** | Outstanding. 300+ edge locations, no cold starts worth naming. |
| **Reliability** | Very good, once it works. |
| **Complexity** | **Highest of the five.** V8 isolates are not Node. |
| **Migration difficulty** | **VERY HIGH — 2–4 weeks.** `express` out, `web-push` needs hand-rolled VAPID on WebCrypto, Prisma needs Accelerate or a driver-adapter rewrite, `helmet`/`compression`/`express-rate-limit` all replaced. |
| **Maintenance** | Lower ongoing; much higher initial. |
| **Vendor lock-in** | **High** — Workers-specific runtime, KV/DO for state. |
| **Security** | Excellent primitives (WAF, DDoS, Turnstile at no cost). But you would be **reimplementing VAPID signing by hand**, which is a genuinely risky thing to hand-roll. |
| **Performance** | **Best latency for Nigerian users** — Cloudflare has Lagos PoPs. This is the strongest argument for Cloudflare and it is a *performance* argument, not a cost one. |
| **Suitability for 10,000 students** | Yes. |
| **Suitability for spikes** | Excellent. |

**Verdict: 2–4 weeks of rewrite for roughly the same cost. The latency benefit is real and the cost benefit is not.**

### Architecture 4 — Cloudflare Pages + Workers + Supabase + R2

Everything from Architecture 3, plus replacing Cloudinary with R2.

| Dimension | Assessment |
|---|---|
| **Monthly cost** | Architecture 3 + R2 (~$0.015/GB-month storage, **$0 egress**). At 6.5 GB/yr that is ~$0.10/month. Plus **Cloudflare Images (~$5/mo + delivery)** to replace the transformations. **Net: $35–60.** |
| **What you gain** | **Zero egress fees.** Genuinely the best bandwidth economics available. |
| **What you lose — and this matters** | Four security properties currently enforced by Cloudinary's signed parameters: (1) `allowed_formats` server-side **content** validation — R2 stores whatever bytes you send, so a `.php` renamed `.jpg` would be stored; (2) `resource_type: image` decode validation; (3) **`fl_strip_profile` EXIF/GPS stripping — this is load-bearing for anonymous-ticket anonymity** (`cloudinaryService.js:131-135`); (4) `q_auto`/`f_auto` responsive delivery. Replacing (1)–(3) means writing your own image validation and EXIF scrubber in a Worker, which is exactly the kind of security code you should not hand-roll. |
| **Migration difficulty** | **VERY HIGH.** Architecture 3's work plus a storage migration plus writing image validation. |
| **Verdict** | **The bandwidth saving is real (~$89/year in year 2) and the security regression is not worth it.** If bandwidth genuinely becomes the problem, the cheaper fix is one line: use the thumbnails that already exist (§20, Optimization 4). |

### Architecture 5 — Self-hosted / open-source

Single VPS (Hetzner CX22 or similar, ~$5–7/month) running Node + Postgres + Caddy, or a managed-Postgres split.

| Dimension | Assessment |
|---|---|
| **Monthly cost** | **$5–12 all-in.** Cheapest on paper by a wide margin. |
| **Scalability** | Vertical only, until you build the orchestration you were trying to avoid. A €5 Hetzner box will comfortably serve 10,000 students' actual load. |
| **Reliability** | **You are now the SRE.** No managed failover, no point-in-time recovery unless you build it, single machine, single disk. |
| **Complexity** | **Very high.** OS patching, TLS renewal, Postgres tuning, **backups you must test**, monitoring, log rotation, firewall, fail2ban, and an on-call rota made of students. |
| **Migration difficulty** | **EXTREME — and the blocker is authentication, not hosting.** Supabase Auth would have to be replaced with something (Keycloak, Ory, Lucia, or hand-rolled). That means rewriting: `handle_new_user()`, `enforce_signup_email_domain()`, all ~40 RLS policies that reference `auth.uid()`, the `Profile.id → auth.users.id` FK, `supabaseAdmin.auth.getUser` verification in `auth.js`, `createUser` in signup, and every client-side call in `AuthContext.jsx` (login, reset, refresh, `setSession`, `onAuthStateChange`). Plus you now need an SMTP provider and deliverability for password reset. |
| **Maintenance** | **Highest by far.** This is the hidden cost that makes "$6/month" a fiction. |
| **Vendor lock-in** | None. |
| **Security** | **Almost certainly worse.** You would be replacing a hardened managed auth provider with a rushed self-hosted one, on a box that a student volunteer patches when they remember. |
| **Suitability for 10,000 students** | Technically yes. Organisationally, for a student union with graduating maintainers, **no.** |
| **Verdict** | **Do not do this.** The $27/month saving is paid for with unbounded operational risk on a system holding students' identity data and complaints they filed anonymously. This is the one architecture in this list where "cheapest" and "best" are furthest apart. |

### Comparison summary

| | Cost/mo (Scenario C) | Migration | Maintenance | Security | Spike resilience | Verdict |
|---|---|---|---|---|---|---|
| **1. Vercel+Supabase+Render** | **$0–32** | None | Low | **Strong** | Poor (free) / OK (Starter) | ✅ **Recommended** |
| 2. Vercel+Supabase | $35–55 | Med-High | Low | **Regressed** | **Excellent** | ❌ Costs more, breaks controls |
| 3. CF Pages+Workers+Supabase | $30–55 | **Very High** | Low | Good (risky VAPID) | Excellent | ❌ Rewrite for no saving |
| 4. + R2 | $35–60 | **Very High** | Low | **Regressed** | Excellent | ❌ Security regression |
| 5. Self-hosted | $5–12 | **Extreme** | **Very High** | **Worse** | Poor | ❌ Operational risk |

---

## 17. Open-Source Alternatives

Evaluated against what this codebase actually requires: Supabase Auth with database triggers, relational Postgres with 25 tables and ~40 RLS policies, direct-to-CDN file uploads with server-side content validation, Web Push, a five-tier RBAC hierarchy, admin dashboards with SQL aggregations, and production reliability for 10,000 students.

| Technology | Could it replace what? | Honest assessment | Migration cost |
|---|---|---|---|
| **PocketBase** | Everything (SQLite + auth + storage + realtime, single binary) | **No.** SQLite cannot serve this: 25 relational tables, `groupBy` aggregations, `date_trunc` window queries, and concurrent writes at 40 req/s with a single-writer lock. There is no Prisma-equivalent path, no RLS, and no plausible route for the ~40 policies. It is an excellent tool for a much smaller app. | Total rewrite. **Reject.** |
| **Appwrite** | Auth + DB + storage + functions | **No.** Its database is document-oriented; your schema is deeply relational with cascade rules, unique composite constraints, trigger-maintained counters and a Postgres sequence for ticket numbers. Self-hosting Appwrite is also a multi-container operation with its own maintenance burden. | Total rewrite. **Reject.** |
| **Parse Server** | Auth + DB + storage | **No.** Effectively legacy for new work. Mongo-first. Same relational mismatch. | Total rewrite. **Reject.** |
| **Direct PostgreSQL** (managed or self-hosted, no BaaS) | The database only | **Technically fine** — you are already using Prisma against plain Postgres, so the *data* layer is portable today. But it does not solve auth, and auth is the hard part. | Low for data, **extreme for auth.** Only sensible if paired with keeping Supabase Auth, which defeats the purpose. |
| **Neon** | Postgres only | **Genuinely viable** as a Postgres host, and better than Supabase for serverless (HTTP driver, scale-to-zero, branching). **But** `auth.users` lives in Supabase, so adopting Neon means running two Postgres instances and losing the `Profile.id → auth.users.id` FK and the `on_auth_user_created` trigger. | Medium. **Only worth it if you also move to serverless — which §16 argues against.** |
| **Cloudflare D1** | Postgres | **No.** D1 is SQLite. No `date_trunc`, no arrays (your schema uses `String[]` for `moderationCategories` and `allowedDomains`), no RLS, no triggers of this kind, no Prisma parity. | Total data-layer rewrite. **Reject.** |
| **Cloudflare R2** | Cloudinary | **Viable for bytes, not for the security properties.** Zero egress is genuinely attractive. See Architecture 4 — you lose content-type validation, decode validation, and EXIF/GPS stripping. Pair it with Cloudflare Images (~$5/mo) and you have recreated most of Cloudinary at a similar price. | Medium-high. **Reject for now**; revisit only if bandwidth actually becomes the bill, and only after using the existing thumbnails. |
| **Cloudflare Workers** | Render | See Architecture 3. `web-push` and Prisma-over-TCP are the blockers. | Very high. **Reject.** |
| **Firebase** | Auth + DB + storage + FCM | **No.** Firestore is document-oriented — the relational mismatch is fatal for a schema with 25 tables, cascade deletes, composite uniques and SQL aggregations. Firebase Auth alone would be a plausible swap for Supabase Auth, but that is the highest-risk change available (§13.3) for no saving. | Total rewrite. **Reject.** |
| **Upstash Redis / Vercel KV** | Rate-limiter store, auth cache | **This is the one open-source-adjacent addition worth considering** — and only if you decide to run more than one Render instance. It is not a replacement for anything; it is what makes horizontal scaling safe. | Low. **Consider only when scaling out.** |
| **Umami / Plausible** (self-hosted analytics) | N/A | You have **no analytics vendor at all**, which is why this audit had to estimate behaviour. Adding a lightweight one would replace assumptions with measurements. | Low. **Worth considering** — see §20. |

**Conclusion: no open-source alternative meaningfully reduces cost for this application, and every one that replaces the database or auth is a rewrite.** The reason is structural: this codebase is built on *relational* Postgres with RLS, triggers, sequences, array columns and SQL aggregations. The BaaS alternatives are document stores. That is not a preference, it is an incompatibility.

The one genuine open-source win is already in place: **you are on plain Postgres via Prisma.** Your data layer is portable to any Postgres host today. That is the lock-in that matters and you do not have it.

---

## 18. Security Considerations

The cheapest architecture is not automatically the best. Here is precisely what each cost-saving option would weaken.

| Proposed saving | What it weakens | Severity | Detail |
|---|---|---|---|
| **Render → serverless (any platform)** | **Rate limiting** | **HIGH** | All 11 limiters use `express-rate-limit`'s in-memory store (`rateLimiter.js:95` passes no `store:`). Per-instance counters mean effective limits scale with instance count. `authLimiter` (10/15min, the brute-force defence on signup) becomes 10 × N. `createTicketLimiter` (15/hour, the spam defence) becomes 15 × N. This is not a degradation, it is the removal of a control. **Requires Redis to preserve.** |
| **Render → serverless** | **Emergency session revocation** | **HIGH** | `POST /api/dev/emergency/revoke-sessions` → `invalidateAllSessions()` clears one process's `Map`. In serverless it would report success while every other instance continues serving cached sessions for up to 30 s. A security control that silently does nothing is worse than no control, because it will be relied upon during an incident. |
| **Render → serverless** | **Privilege-change propagation** | **MEDIUM** | `invalidateUser()` on role change / deactivation only affects the instance that handled the request. A demoted admin retains admin rights on other instances for up to 30 s. |
| **Render → serverless** | **Announcement delivery integrity** | **MEDIUM** | The push half of `notifyMany` runs in an un-awaited continuation (`pushService.js:206`). Serverless freezes execution after the response. Notification *rows* would be written; *pushes* would silently never send. Students would stop receiving announcements with nothing in any log. |
| **Cloudinary → R2** | **Malicious upload defence** | **HIGH** | `allowed_formats` (signed) makes Cloudinary validate **decoded content**, not the filename — `cloudinaryService.js:116-124` documents this as the defence against "a PHP file renamed to .jpg". `resource_type: 'image'` is the second half. R2 stores whatever bytes it is given. You would need to write both checks yourself, in a Worker, on the upload path. |
| **Cloudinary → R2** | **Anonymity of anonymous tickets** | **HIGH** | `fl_strip_profile` removes EXIF including GPS (`cloudinaryService.js:131-135`): *"a geotagged image attached to an 'anonymous' complaint would locate the person who sent it."* Combined with the random `anon/<uuid>` folder, this is what makes the anonymity promise real. Losing EXIF stripping would de-anonymise reporters through their own photos. |
| **Supabase Auth → anything** | **Everything** | **CRITICAL** | Password hashing, reset-token generation and expiry, refresh-token rotation, session revocation, email deliverability, and the `auth.users` FK that ~40 RLS policies depend on. Replacing this to save $25/month is the single worst risk/reward trade available in this codebase. |
| **Dropping the API, browser → Supabase directly** | **Five rules with no RLS equivalent** | **CRITICAL** | (1) Anonymity stripping happens in `serialiseTicket`, not in the database — `authorId` is always present on the row. (2) The 30-minute comment-delete window (`canDeleteComment`). (3) The status-transition state machine (`ALLOWED_TRANSITIONS`). (4) `isInternal` staff-note filtering. (5) The moderation regex pass on every comment. RLS cannot express any of these. |
| **Removing the DEV telemetry rings to "save memory"** | **Audit and incident response** | **LOW** | The rings are the only way to answer "a student says it failed at 2pm" without shell access. Anything that must survive a restart already goes to `audit_logs`. |
| **Raising the `authCache` TTL to minutes** | **Privilege-change latency** | **MEDIUM** | `authCache.js:81-92` argues this correctly: at minutes, correctness rests entirely on the invalidation hooks, and one missed hook becomes a lingering privilege. 30 s is the right number. **Do not raise it — replace the mechanism instead (§20, Optimization 3).** |
| **Vercel → Cloudflare Pages** | Nothing | — | Functionally equivalent. No security implication either way. |

### Security issues found that are unrelated to cost

| # | Finding | Class | Location |
|---|---|---|---|
| 1 | **Email verification disabled** — `email_confirm: true` auto-confirms every signup. Anyone can register with any address matching the domain policy, including someone else's, without proving control of it. In a portal where identity is attached to complaints, this matters. | **HIGH** | `authRoutes.js:115` |
| 2 | `authLimiter` at 10/15min **IP-keyed** on signup will reject legitimate registrations from campus NAT during mass onboarding. | **MEDIUM** | `rateLimiter.js:142-148` |
| 3 | Anonymity is enforced only at the serialisation layer. Structurally fragile — a future endpoint returning a raw ticket row leaks the author. Well-documented and consistently applied today. | **MEDIUM** | `ticketService.js:1-15` |
| 4 | Cloudinary delivery URLs are **public and unexpiring** — security by unguessable UUID path. Adequate given that attachments are evidence photos on a mostly-public board, but an anonymous ticket's photo URL, once shared, is permanently public. | **LOW-MEDIUM** | `uploads.js:213` |
| 5 | `GET /api/tickets/track/:ticketNumber` is unauthenticated with sequential, guessable ticket numbers. Response is deliberately minimal and `isPublic`-gated. Enumeration of ticket volume is possible. | **LOW** (by design) | `ticketRoutes.js:1306` |
| 6 | `POST /api/client-errors` accepts unauthenticated input. Length-capped, IP-rate-limited at 20/10min, written only to a 200-entry ring. Correctly bounded. | ✅ | `clientErrorRoutes.js` |
| 7 | No SQL injection surface. All three `$queryRaw` sites use tagged templates with parameter binding. | ✅ | `adminRoutes.js:664,671`; `server.js:68` |
| 8 | Service-role key correctly server-only; absent from the frontend bundle and from `frontend/.env.example`. | ✅ | `env.js:43`, `frontend/.env.example` |
| 9 | CORS is an explicit allowlist with no wildcard; requests with no `Origin` (curl, mobile webviews) are allowed, which is standard and necessary. | ✅ | `server.js:48-58` |
| 10 | `helmet()` enabled, 1 MB body cap, `trust proxy: 1` set so rate limiting sees real client IPs. | ✅ | `server.js:38-63` |

---

## 19. Bottleneck Analysis

Ranked by **when it bites**, not by category.

### 1. Announcement broadcast fan-out — **CRITICAL**

- **Why it breaks:** unbounded `profile.findMany` over all students, then one `pushSubscription.findMany` **per recipient** (`pushService.js:207-210`), then up to N outbound HTTPS, all inside one Express request on a single 0.1-CPU instance with `connection_limit=1`.
- **Scale at which it bites:** **~1,000–2,000 students.** At 2,000 that is ~2,000 queries and up to 2,000 HTTPS calls. At 10,000 it is ~10,003 queries.
- **Effect:** **both.** Reduced performance (event loop blocked, every concurrent request queues, likely request timeout and a failed deploy-health-check cascade) **and** increased cost (40,000 notification rows/month = 120 MB/year = the largest single contributor to exceeding Supabase's free storage).
- **Mitigation:** batch the subscription lookup into **one** query (`pushSubscription.findMany({ where: { userId: { in: chunk } } })` — this alone turns 10,000 queries into 200). Then move the whole broadcast behind a job row processed incrementally, or gate it so only genuinely portal-wide notices broadcast.

### 2. Render free tier: 0.1 shared CPU / 512 MB, single instance — **HIGH**

- **Why:** Node is single-threaded, and two things on the hot path are synchronous: the moderation regex pass (**1.56 ms measured** per comment on a laptop; more on 0.1 shared CPU) and JSON serialisation of ticket lists.
- **Scale:** **~150–500 concurrent users** for comfortable service; **fails around 40+ sustained req/s** (Scenario D). Under Scenario E (200 req/s) it will queue and time out.
- **Effect:** **performance first, then cost** (you upgrade to fix it).
- **Mitigation:** Render Starter ($7) removes the sleep and gives dedicated resources. Horizontal scaling requires fixing §11.2 first.

### 3. Supabase database egress — **HIGH (first paid trigger)**

- **Why:** the API is on Render, the database is on Supabase, so **every row crossing between them is billed egress**. Amplified by the Prisma 6-query relation fan-out and by 4.68M bell-poll queries/month.
- **Scale:** crossed at **Scenario B (~5,000 registered)**.
- **Effect:** **cost.**
- **Mitigation:** cache `stats` and `announcements`; narrow the write-response includes; consider co-locating Render and Supabase in the same region (which may also fix a transatlantic latency problem — see §11.1).

### 4. Supabase database storage (500 MB free) — **HIGH**

- **Why:** `notifications` and `audit_logs` grow monotonically with **no retention policy and no cron anywhere in the codebase**. Announcement broadcasts contribute 120 MB/year alone.
- **Scale:** **month ~12–13** at Scenario C.
- **Effect:** **cost.**
- **Mitigation:** a retention policy — delete read notifications older than 90 days, archive `audit_logs` older than a year. There is currently no scheduler to run it, so this needs either a Supabase `pg_cron` job or a GitHub Actions workflow calling a new endpoint.

### 5. Database connections: `connection_limit=1` per instance against pgBouncer — **MEDIUM (HIGH if you scale out)**

- **Why:** `backend/.env.example:38` sets `connection_limit=1`, correct for one instance. Any long-running request (the broadcast, the 14-query analytics call) holds that single connection and serialises everything behind it.
- **Scale:** bites immediately during a broadcast; bites structurally the moment you run 2+ instances or move to serverless.
- **Effect:** **performance.**
- **Mitigation:** raise `connection_limit` modestly when moving to a paid Render plan; keep `pgbouncer=true`; never let a request hold a connection for seconds.

### 6. Notification bell poll volume — **MEDIUM**

- **Why:** 3 DB queries every 60 s per open tab. At 3,000 concurrent tabs: **50 req/s and 150 queries/s indefinitely**, purely for badge counts.
- **Scale:** ~1,500–2,500 concurrent tabs saturates the single connection.
- **Effect:** **both.** 35% of request volume and ~4.68M queries/month of egress.
- **Mitigation:** a dedicated lightweight `GET /api/notifications/unread-count` returning one integer with `cacheFor(15)`, called by the poll; fetch the full list only when the dropdown opens. Or back off the interval when the tab has been idle.

### 7. `GET /api/tickets/stats` whole-table aggregates — **MEDIUM**

- **Why:** 5 aggregate scans, uncached, on every dashboard mount. ~32,500 scans/day at Scenario C.
- **Scale:** noticeable at ~50,000 tickets.
- **Effect:** **both.**
- **Mitigation:** `cacheFor(60, { staleSeconds: 300 })`. One line.

### 8. Cloudinary credit accumulation — **MEDIUM**

- **Why:** storage accumulates forever (~6.5 GB/year) while bandwidth stays roughly flat.
- **Scale:** **year 2.**
- **Effect:** **cost.**
- **Mitigation:** **use the thumbnails that already exist** (`getAttachmentUrl(p, {thumb:true})`) in list and grid contexts. Plausibly a 5–10× bandwidth reduction for one changed argument.

### 9. Supabase Auth API latency (not quota) — **MEDIUM**

- **Why:** every cache miss is a remote HTTPS `getUser` (~200 ms measured). ~1.72M/month at Scenario C.
- **Scale:** already present; worsens with any horizontal scaling.
- **Effect:** **performance only.** MAU quota is at 14%.
- **Mitigation:** verify the JWT locally with the project's JWT secret instead of calling `getUser`. Removes one remote hop from every cache miss.

### 10. `?q=` search: 4 unindexed `ILIKE '%…%'` predicates — **LOW→MEDIUM**

- **Why:** `contains` with `mode: 'insensitive'` on `description`, `locationText`, `ticketNumber`, `faculty`. No B-tree can serve a leading wildcard; no full-text index exists.
- **Scale:** fine at 36,000 rows; degrades past ~500,000.
- **Effect:** **performance.**
- **Mitigation:** a `tsvector` GIN index, or `pg_trgm`. **Not needed at your scale — do not do this yet.**

### 11. Browser / device limitations — **LOW**

- Client-side compression decodes up to 12-megapixel images on mid-range Android. `compressAll` is **deliberately sequential** (`imageCompression.js:212-215`) precisely because parallel decoding crashes the tab, and `image.close()` is called to free bitmaps. **Already handled correctly.**
- Background tab throttling would have made the 60 s poll unreliable; `visibilitychange` + `focus` + service-worker message handlers close that gap (`NotificationBell.jsx:94-109`). **Already handled correctly.**

### 12. `apiLimiter` at 600/15min — **LOW**

- A normal student uses ~23 requests per session, a 26× margin. A DEV with the console open could reach ~300 in 15 minutes. Not a user-facing risk.

### 13. Region mismatch — **MEDIUM, and possibly the largest latency cost in the system**

- Render is `oregon`. `backend/.env.example` shows a `eu-west-2` (London) Supabase placeholder. Users are in Nigeria. If the real database is in London, **every query crosses Oregon↔London.** Cannot be determined from the codebase; check Render's environment variables. Effect is purely performance, and mitigating it is free (redeploy Render in a region near the database, or vice versa).

### 14. GitHub Actions keepalive fragility — **LOW**

- `keepalive.yml:16-18` documents it honestly: GitHub queues and drops scheduled jobs under load, and **disables scheduled workflows in repos with no commits for 60 days.** If Render starts sleeping again months from now, this is the first thing to check.

---

## 20. Cost Optimization Opportunities

Ranked by value. Each is scoped so it does not require an architecture change.

### Optimization 1 — Batch the push-subscription lookup in `notifyMany`

- **What should change:** in `pushService.js:206-210`, replace the per-recipient `sendToUser` (each of which runs its own `pushSubscription.findMany`) with **one** `pushSubscription.findMany({ where: { userId: { in: chunk } } })` per chunk of 50, then send from the grouped result.
- **Current cost impact:** at 10,000 students, one announcement = **~10,000 database queries** and the associated egress, all inside one request holding the single pgBouncer connection.
- **Expected savings:** turns 10,000 queries into ~200. Removes the primary cause of broadcast-induced request timeouts. Egress saving is modest in GB; the availability saving is the point.
- **Difficulty:** **LOW** (one function, ~20 lines).
- **Risk:** **LOW** — no behaviour change from the recipient's perspective.
- **Recommendation:** **DO NOW.** This is the highest-value change in the audit.

### Optimization 2 — Add a notification retention policy

- **What should change:** a scheduled purge of read notifications older than ~90 days. There is **no scheduler in the codebase**, so this needs either Supabase `pg_cron` or a new admin/DEV endpoint invoked by a GitHub Actions workflow alongside the existing keepalive.
- **Current cost impact:** `notifications` is the fastest-growing table — ~58,000 rows/month at Scenario C, ~120 MB/year from announcement broadcasts alone. It is the primary reason you cross Supabase's 500 MB free tier at ~month 12.
- **Expected savings:** **$25/month deferred by 12+ months**, and permanently caps the table.
- **Difficulty:** **LOW-MEDIUM** (the delete is trivial; adding a scheduler is the work).
- **Risk:** **LOW** — `notificationRoutes.js:118-138` already argues correctly that a notification is a disposable copy of something that still exists elsewhere.
- **Recommendation:** **DO NOW.**

### Optimization 3 — Cache the two expensive uncached GETs

- **What should change:** add `cacheFor(60, { staleSeconds: 300 })` to `GET /api/tickets/stats` and `cacheFor(30, { staleSeconds: 120, scope: 'private' })` to `GET /api/announcements`. The middleware already exists and is already used correctly on two other endpoints.
- **Current cost impact:** ~32,500 whole-table aggregate scans/day for stats; every announcements page load re-fetches 50 rows plus nested polls plus an unbounded per-user vote list.
- **Expected savings:** an estimated **3–5 GB/month of Supabase egress at Scenario C**, which is the difference between needing Pro and not.
- **Difficulty:** **LOW** (two lines).
- **Risk:** **LOW** — stats tiles being up to 60 s stale is invisible; `Vary: Authorization` already handles the shared-browser case.
- **Recommendation:** **DO NOW.**

### Optimization 4 — Use the thumbnails that already exist

- **What should change:** pass `{ thumb: true }` to `getAttachmentUrl` for the inline grid in `TicketDetail.jsx:278` and anywhere else attachments are shown in a list, keeping the full-size URL for the `<a href>` lightbox.
- **Current cost impact:** every ticket-detail view downloads full `w_1600` images (~250 KB each) where a `w_320` thumbnail (~30 KB) would render identically at display size.
- **Expected savings:** **5–10× reduction in Cloudinary delivery bandwidth** — approximately 4.5 GB/month → 0.6 GB/month at Scenario C. Defers or removes the year-2 Cloudinary upgrade (~$89/month avoided).
- **Difficulty:** **LOW** (the function already supports it).
- **Risk:** **LOW** — visual only, and the full image is one click away.
- **Recommendation:** **DO NOW.**

### Optimization 5 — Add a dedicated unread-count endpoint for the bell poll

- **What should change:** `GET /api/notifications/unread-count` returning `{ unreadCount }` from a single indexed `count` (the `(user_id, is_read, created_at)` index already covers it), with `cacheFor(15)`. The poll calls that; the full list is fetched only when the dropdown opens.
- **Current cost impact:** 3 DB queries × ~1.56M polls/month = **~4.68M queries/month, 35% of all API traffic**, to display an integer.
- **Expected savings:** ~3.1M queries/month and the associated egress (est. **1–3 GB/month**).
- **Difficulty:** **LOW-MEDIUM** (new endpoint + a small `NotificationBell` change).
- **Risk:** **LOW.**
- **Recommendation:** **DO NOW** if you are already touching the notification code for Optimization 2; otherwise **LATER**.

### Optimization 6 — Narrow the write-response includes

- **What should change:** `POST /api/tickets`, `PATCH /:id`, `/:id/status`, `/:id/assign`, `/:id/flag`, `/:id/reopen` all return `include: ticketInclude`, which is 6 extra relation queries. Introduce a `ticketWriteInclude` with only the relations the client actually re-renders — exactly the reasoning already applied to `ticketListInclude` (`ticketService.js:355-382`).
- **Current cost impact:** ~6 wasted queries per staff write, ~110,000 writes/day at Scenario C.
- **Expected savings:** modest egress; meaningful latency improvement on staff actions.
- **Difficulty:** **MEDIUM** (must verify each caller's rendering needs — get this wrong and a UI field goes blank).
- **Risk:** **MEDIUM.**
- **Recommendation:** **LATER.**

### Optimization 7 — Verify the JWT locally instead of calling `getUser`

- **What should change:** verify the Supabase access token's signature locally with the project's JWT secret, replacing the ~200 ms HTTPS `getUser` call on every auth-cache miss. Keep the profile lookup.
- **Current cost impact:** ~1.72M remote Auth calls/month at Scenario C, ~200 ms each.
- **Expected savings:** **$0 in money, ~200 ms per cache miss in latency.** This is a performance optimisation, not a cost one — and it is the correct alternative to raising the cache TTL, which §18 argues against.
- **Difficulty:** **MEDIUM** (requires a new secret, key rotation handling, and careful `exp`/`aud`/`iss` validation).
- **Risk:** **MEDIUM** — hand-rolled JWT verification is a classic source of auth bugs. Use a maintained library.
- **Recommendation:** **LATER**, and only if latency measurements justify it.

### Optimization 8 — Co-locate Render and Supabase in the same region

- **What should change:** confirm the actual Supabase region and move the Render service to match (or vice versa). Currently `render.yaml` says `oregon`; `.env.example` hints at `eu-west-2`.
- **Current cost impact:** if they are genuinely split across continents, **every one of ~22M queries/month pays a transatlantic round trip.**
- **Expected savings:** **$0 in money; potentially the single largest latency improvement available.**
- **Difficulty:** **LOW** for Render (change one line and redeploy); **HIGH** for Supabase (requires a project migration).
- **Risk:** **LOW** for the Render side.
- **Recommendation:** **DO NOW — investigate.** First confirm whether the mismatch is real; it may already be co-located.

### Optimization 9 — Render Starter ($7) and delete the keepalive workflow

- **What should change:** move from `plan: free` to Starter. Remove `.github/workflows/keepalive.yml`.
- **Current cost impact:** the free plan sleeps after 15 min, so you run a cron every 10 minutes forever to prevent it — consuming essentially the entire free instance-hour allowance, and depending on GitHub Actions scheduling that its own comments admit is unreliable and auto-disables after 60 days of repo inactivity.
- **Expected savings:** **negative $7/month.** But it buys: no cold starts, dedicated CPU/RAM instead of 0.1 shared, no keepalive fragility, and the headroom that Scenarios D and E need.
- **Difficulty:** **LOW.**
- **Risk:** **LOW.**
- **Recommendation:** **DO NOW.** $7/month is the best-value spend available in this entire audit.

### Optimization 10 — Add lightweight analytics

- **What should change:** add a privacy-respecting analytics tool (or simply log and aggregate the existing `devTelemetry` request rings into a periodic summary) so DAU, sessions/day and page views become measurements rather than the assumptions this audit had to make.
- **Current cost impact:** none directly. The cost is that **every capacity and cost decision is currently made on estimates.**
- **Expected savings:** unquantifiable, but it is the prerequisite for every decision in §21.4.
- **Difficulty:** **LOW.**
- **Risk:** **LOW** (choose something that does not ship PII).
- **Recommendation:** **DO NOW.**

### Things explicitly NOT worth doing

| Non-optimization | Why not |
|---|---|
| Migrate Render → Vercel Functions | Costs **more** ($35–55 vs $0–32), breaks rate limiting and session revocation, degrades the measured auth hot path, requires a broadcast rewrite. |
| Migrate to Cloudflare Workers | 2–4 weeks of rewrite (`web-push`, Prisma, `express` all blocked) for no cost saving. |
| Replace Cloudinary with R2 | Loses content validation, decode validation and **EXIF/GPS stripping that anonymous-ticket anonymity depends on**. Optimization 4 achieves most of the bandwidth saving for one changed argument. |
| Replace Supabase Auth | Highest-risk change in the codebase (~40 RLS policies, 2 triggers, an FK, and every client auth call) to save $25/month. |
| Self-host on a VPS | $27/month saved, unbounded operational risk, and you become the on-call SRE for students' identity data. |
| Add Supabase Realtime to replace the poll | Would cost a plan upgrade **and** introduce a 200-concurrent-connection ceiling that would become your hardest limit. The poll is cheaper and more reliable on this stack. |
| Add a full-text search index | Not needed below ~500,000 tickets. |
| Move `devTelemetry` rings to a database table | Explicitly rejected at `devTelemetry.js:20-22` for the right reason: it would double the API's total database traffic to power a diagnostic screen. |

---

## 21. Recommended Architecture

### ONE recommendation: keep Architecture 1, fix four things, and buy the $7 Render plan.

```
Vercel (static SPA, free)
   └── Render Starter, $7/mo, region co-located with Supabase
         ├── Supabase Postgres (free → Pro when storage/egress genuinely demand it)
         ├── Supabase Auth (free; ~7,000 MAU of a 50,000 allowance)
         └── Cloudinary (free; thumbnails actually used)
   └── GitHub Actions: retained only for CI, keepalive deleted
```

**Why this and not something cheaper or more modern:**

1. **It is already $0 and can stay near $0.** The three "DO NOW" cost optimisations move Scenario C from $32/month to $0–7/month. No migration achieves a better number.
2. **Every alternative that removes Render costs more, not less** — because the codebase's measured optimisations (auth cache, rate-limiter store, regex warm-up) are in-process, and replacing them requires paid services.
3. **The topology matches the workload.** A read-heavy CRUD app with a static frontend, a relational database, and direct-to-CDN uploads. There is nothing clever to be gained here.
4. **The security posture is genuinely good** and every proposed saving degrades some part of it (§18).
5. **Maintenance is near-zero**, which matters enormously for a system maintained by students who graduate.
6. **The identified problems are code-level, not architectural.** Four bugs in specific functions. Fixing them is a day of work; migrating is weeks and makes things worse.

**Required changes before declaring it 10,000-student ready:**

| # | Change | Why it is a blocker |
|---|---|---|
| 1 | Batch the push-subscription lookup in `notifyMany` | Without it, publishing one announcement to 10,000 students issues ~10,000 queries on a single-connection instance. This *will* fail. |
| 2 | Add a notification retention policy | Without it you cross Supabase's free storage tier in ~12 months, driven mostly by broadcast rows. |
| 3 | `cacheFor` on `/api/tickets/stats` and `/api/announcements` | The cheapest available reduction in the resource that triggers your first bill. |
| 4 | Use `{ thumb: true }` for inline attachment rendering | The cheapest available reduction in image bandwidth; defers the Cloudinary upgrade indefinitely. |
| 5 | Render Starter, and confirm/fix the region mismatch | Removes cold starts, removes keepalive fragility, and possibly removes a transatlantic round trip from every query. |

**Also fix, though not cost-related:** enable email verification (`authRoutes.js:115`). Configure SMTP and set `email_confirm: false`. An unverified-identity portal where complaints are attributed to named students is a problem waiting to be discovered.

---

## 22. Migration Plan

There is no architecture migration. This is a **fix-and-tune plan**, phased so each step is independently verifiable and independently revertible.

### Phase 0 — Measure (before changing anything)
1. Confirm the actual Supabase region against `render.yaml`'s `oregon`. **This is a two-minute check that may reveal the largest latency problem in the system.**
2. Confirm whether `CLOUDINARY_*` is set in Render's environment. If not, uploads are returning 503 and have been for however long.
3. Confirm `VITE_CLOUDINARY_CLOUD_NAME` is set in Vercel. If not, `getAttachmentUrl` returns `null` and attachments render broken.
4. Read the current Supabase dashboard: actual database size, actual egress, actual MAU. **Replace this audit's estimates with real numbers.**
5. Run `npm run build` in `frontend/` and record the real bundle sizes.
6. Add analytics (Optimization 10) so Phase 3 decisions have data.

**Exit criterion:** every "cannot be determined from the codebase" in this report is resolved.

### Phase 1 — The availability fix (1 day, do this first)
1. Batch the subscription lookup in `notifyMany` (Optimization 1).
2. Test by publishing an announcement against a seeded population of ~2,000 profiles and measuring wall-clock time and query count via the DEV console's Request Inspector and Performance Profiler — **which is exactly what those tools were built for.**
3. If it is still slow, move the broadcast behind a job row and drain it incrementally.

**Exit criterion:** publishing an announcement to 10,000 profiles completes without blocking other requests.

### Phase 2 — The cost fixes (1 day)
1. `cacheFor` on `/api/tickets/stats` and `/api/announcements` (Optimization 3).
2. `{ thumb: true }` for inline attachment grids (Optimization 4).
3. Notification retention: write the purge, then schedule it — `pg_cron` in Supabase is cleaner than another GitHub Actions workflow (Optimization 2).
4. Optionally add `GET /api/notifications/unread-count` while you are in this code (Optimization 5).

**Exit criterion:** measured Supabase egress drops; the `notifications` row count stops growing monotonically.

### Phase 3 — The $7 (1 hour)
1. Change `plan: free` → `plan: starter` in `render.yaml`.
2. If Phase 0 found a region mismatch, change `region:` in the same commit.
3. Verify `/health` and a full smoke pass (`backend/scripts/smoke-routes.mjs` exists for this).
4. Delete `.github/workflows/keepalive.yml`.

**Exit criterion:** no cold starts observed over a week; keepalive gone.

### Phase 4 — Security hygiene (1–2 days, independent of everything above)
1. Configure SMTP in Supabase.
2. Set `email_confirm: false` in `authRoutes.js` and handle the "check your email" state in `Signup.jsx`.
3. Re-examine `authLimiter`'s IP keying for the mass-onboarding case — consider a higher limit paired with a per-email check, or a temporary lift during orientation.

### Phase 5 — Only when real metrics demand it
- Supabase Pro, **when the dashboard says you need it**, not when this audit's estimate says so.
- Narrow the write-response includes (Optimization 6).
- Local JWT verification (Optimization 7).
- Horizontal Render scaling — **and only then** move the rate-limiter store and auth cache to Redis. Not before.

**Total effort for Phases 1–3: about three days. Expected outcome: Scenario C at $0–7/month instead of $32, with the CRITICAL availability bug removed.**

---

## 23. What NOT to Change

| Leave alone | Why |
|---|---|
| **The polling notification bell** | Deliberate, documented, and correct for a free-tier host (`NotificationBell.jsx:1-7`). Realtime would cost a plan upgrade and introduce a connection ceiling worse than the problem. |
| **Direct-to-Cloudinary uploads** | The best cost decision in the codebase. Bytes never touch your compute, which is why a 512 MB instance survives image uploads at all. `cloudinaryService.js:1-37` shows the measured reasoning. |
| **The 30-second `authCache` TTL** | Do not raise it (correctness would rest on invalidation hooks alone) and do not remove it (it saves ~800 ms per request). If you want it faster, replace the mechanism, not the number. |
| **The moderation warm-up at boot** | 1,965 ms of boot cost for a measured 29× improvement on the first comment. Removing it makes the first comment after every deploy take 4.8 seconds. |
| **The `ticketListInclude` / `_count` omission** | Deliberately trusts the trigger-maintained counters to avoid a query per list request. Correct, documented, and the Reconciliation Tool exists to catch drift. |
| **Trigger-maintained `upvote_count` / `comment_count`** | Doing this in application code would be slower and racier. |
| **RLS policies and the protective triggers** | They are not the runtime enforcement point, but they are correct defence in depth and they cost nothing at runtime. Removing them to "simplify" would remove the only backstop if an API check is ever missed. |
| **`serialiseTicket` as the single anonymity chokepoint** | Structurally fragile but consistently applied and loudly documented. Do not add a second serialisation path. |
| **The 11 purpose-sized rate limiters** | Each one's budget is justified in a comment. Do not consolidate them into one generic limiter. |
| **Identity-first rate-limit keying** | `rateLimiter.js:10-15` explains it: campus NAT means IP keying is really "a few thousand students" keying. Reverting to IP keys would make one heavy user 429 everyone else. |
| **The DEV telemetry ring buffers** | In-memory by design, with the trade-off documented. They are the only way to answer "it failed at 2pm" without shell access. |
| **`GET /api/admin/maintenance` deduplication in `usePortalSettings`** | A module-level promise cache that turns three components' needs into one request per page load. Do not replace it with a context provider "for idiomacy". |
| **Sequential `compressAll` and sequential `deleteImages`** | Both are sequential *on purpose* — parallel image decoding crashes mid-range Android tabs, and parallel Cloudinary deletes hit rate limits. |
| **The legacy Supabase Storage fallback** | 8 lines that keep pre-migration attachments rendering. Costs nothing. |
| **Vercel** | Free, correctly configured, will never be a bottleneck. Switching to Cloudflare Pages gains nothing. |
| **Prisma + plain Postgres** | This is what makes your data layer portable. Do not adopt a BaaS-specific data API. |
| **The `apiLimiter` 600/15min backstop** | 26× headroom over a normal session. Correctly sized. |

---

## 24. Final Verdict

> **"How much should I realistically expect to spend per month to operate this portal for 10,000 students?"**

### The four numbers

| Estimate | Monthly | What it assumes |
|---|---|---|
| **Optimistic** | **$0 – $7** | The three "DO NOW" cost optimisations are done. Render Starter for reliability (the only real spend). Supabase, Vercel, Cloudinary all free. Moderate adoption (~2,000–3,000 DAU). Realistic for **year 1 after the Phase 1–3 fixes.** |
| **Realistic** | **$32 – $40** | Nothing optimised, or full adoption at 5,000 DAU. Render Starter $7 + Supabase Pro $25. Vercel and Cloudinary still free. **This is where you land if you change nothing.** |
| **Heavy usage** | **$50 – $70** | 8,000 DAU. Render Standard $25 + Supabase Pro $25 + occasional egress overage. Cloudinary still inside free in year 1. |
| **Worst case** | **$140 – $200** | Year 2+, nothing optimised: Render Standard $25 + Supabase Pro $25 + egress overage $10–30 + **Cloudinary Plus ~$89** (because thumbnails are still unused and storage has accumulated) + Vercel Pro $20 for ToS compliance. |

**Every figure above requires verification against current provider pricing. No pricing information exists in the repository.**

### Infrastructure cost vs usage-dependent cost

**Infrastructure cost — fixed, paid regardless of traffic:**

| Item | Monthly | Note |
|---|---|---|
| Render Starter | **$7** | The only genuinely fixed cost worth paying. Buys no cold starts, dedicated CPU/RAM, and lets you delete the keepalive workflow. |
| Vercel | **$0** | Free forever at this scale on resources. A possible $20 ToS-compliance decision is a policy cost, not an infrastructure one. |
| Supabase base | **$0** until storage/egress demand Pro | |
| Cloudinary base | **$0** | |
| **Fixed total** | **$7/month** | |

**Usage-dependent cost — scales with behaviour, and every one of these is reducible by code:**

| Driver | What it scales with | Reducible by |
|---|---|---|
| **Supabase egress** (first paid trigger, crossed at ~5,000 registered) | Bell polls (35% of requests), Prisma relation fan-out, uncached aggregate endpoints | Optimizations 3, 5, 6 |
| **Supabase database storage** (crossed at ~month 12) | `notifications` — **69% of which are announcement broadcasts** — and `audit_logs`, neither purged | Optimizations 1, 2 |
| **Cloudinary credits** (year 2) | Cumulative image storage + delivered bandwidth at full 1600 px | Optimization 4 |
| **Render compute tier** | Peak concurrency, not request count | Fixing the broadcast; caching the expensive reads |

### The honest bottom line

**Your infrastructure is not expensive. It is free, and it is being made to look expensive by four specific pieces of code.**

- **$7/month** is what you should actually be spending — the Render Starter plan, bought for reliability rather than capacity.
- **$32/month** is what you will spend if you change nothing, and roughly **$25 of that $32 is avoidable with three one-line-to-one-day changes.**
- **The single most valuable thing in this audit is not a cost saving.** It is that publishing one announcement to 10,000 students currently issues ~10,003 database queries and up to 10,000 outbound HTTPS requests inside a single request on a 0.1-CPU instance with one database connection. That will fail before cost ever becomes your problem, and it will fail at the exact moment the portal is under the most load — because the announcement is what drove everyone to open it.

**Do not migrate anything.** Fix `notifyMany`, add a notification retention policy, add two cache headers, pass `{ thumb: true }`, pay Render $7, and confirm your region. That is roughly three days of work, and it is worth more than any of the five alternative architectures.

---

## Decision Summary

| Question | Finding | Confidence |
|---|---|---|
| **Is Render necessary?** | **Yes, given this codebase.** Not because the workload requires a persistent process, but because 10 pieces of in-process state — the auth cache (measured ~800 ms/request saved), the rate-limiter store (11 limiters, a real security control), the DEV telemetry rings, the regex warm-up (measured 29×), and the un-awaited broadcast continuation — were deliberately built around having one. Removing it requires paid replacements (Redis, Prisma Accelerate) that cost more than Render's $0–7. | **High** |
| **Is Vercel necessary?** | **No — but keep it.** It is a static SPA host with zero functions, using ~6 GB of a 100 GB free allowance. Cloudflare Pages is an equally free equivalent. There is no cost argument either way, so do not spend effort switching. | **High** |
| **Is Supabase necessary?** | **Yes for Auth, effectively yes for the database.** Auth is integrated via `Profile.id → auth.users.id`, two triggers, ~40 RLS policies and 5 SQL security functions, plus all client-side login/reset/refresh. Replacing it is the highest-risk change available for a $25/month saving. The Postgres layer is portable (plain Prisma), but splitting it from `auth.users` loses the FK and the trigger. | **High** |
| **Is Supabase Storage sufficient?** | **Not applicable — it has already been replaced by Cloudinary.** The write path is Cloudinary (`cloudinaryService.js`, `uploads.js`); Supabase Storage is an 8-line read-only fallback for pre-migration rows. Cloudinary is the right choice and provides four security properties (signed `allowed_formats` content validation, `resource_type` decode validation, `fl_strip_profile` EXIF/GPS stripping, `f_auto` delivery) that a plain object store does not. | **High** |
| **Can Cloudflare reduce costs?** | **No, materially.** Pages saves $0 (Vercel is already free). Workers cannot run `web-push`, `express` or Prisma-over-TCP without a 2–4 week rewrite, and would still need Supabase Pro. R2's zero egress is genuinely attractive but costs you EXIF stripping and content validation — and Optimization 4 (using the thumbnails that already exist) achieves most of the same bandwidth saving for one changed argument. Cloudflare's real benefit here is **latency for Nigerian users**, which is a performance argument, not a cost one. | **High** |
| **Can the system support 10k students?** | **Yes — after one specific fix.** Reads, writes, auth and storage all model comfortably at 10,000 registered / 5,000 DAU. The blocker is `broadcastAnnouncement` → `notifyMany`: ~10,003 database queries plus up to 10,000 outbound HTTPS in a single request on a 0.1-CPU instance with `connection_limit=1`. Fix that, add Render Starter, and 10,000 students is comfortable. Leave it, and the portal fails the first time a campus-wide notice goes out. | **High** on the finding; **Medium** on the traffic model, which rests on stated behavioural assumptions |
| **Expected monthly infrastructure cost** | **$7 fixed + $0–25 usage-dependent.** Optimistic $0–7 · Realistic $32–40 · Heavy $50–70 · Worst case $140–200. Roughly $25 of the realistic figure is avoidable with three changes. | **Medium** — resource estimates are code-derived, but all prices require verification against current provider pricing pages, and volume rests on assumed behaviour |
| **Recommended architecture** | **Keep Vercel + Render + Supabase + Cloudinary.** Change five things: batch the push-subscription lookup; add notification retention; add `cacheFor` to `/api/tickets/stats` and `/api/announcements`; use `{ thumb: true }` for inline attachments; move to Render Starter and confirm the region. Migrate nothing. | **High** |

---

*Audit complete. No repository file was modified other than the creation of this report. All quantitative claims are marked as either code-derived (with `file:line` evidence) or estimated (with the assumption stated). All pricing figures require verification against current provider pricing pages.*
