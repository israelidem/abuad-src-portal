# ABUAD SRC Feedback Portal — Cloudflare Migration & Cost Audit

**Status:** AUDIT ONLY. No application code, infrastructure, or configuration was modified.
**Audit date:** 2026-09-05
**Repository state:** `5d4f6c8` (`perf: raise the connection pool, and document the four bugs found in use`)
**Scope:** entire monorepo — `backend/` (17,291 lines of `src`), `frontend/` (23,341 lines of `src`), `render.yaml`, `frontend/vercel.json`, `.github/workflows/`, `backend/prisma/`.

## How to read this document

Every claim is tagged:

- **CONFIRMED FROM CODE** — read directly out of a file in this repository, cited as `file:line`.
- **CONFIRMED FROM VENDOR DOCS** — read from a provider's live pricing/limits page during this audit, with that page's own "last updated" date.
- **ASSUMPTION** — a behavioural or volumetric estimate. Every one is stated with its input.
- **RECOMMENDATION** — my judgement.
- **UNKNOWN** — cannot be determined from the repository; needs access or a measurement.

Numbers inherited from `USAGE_AUDIT.md` are marked as such. That document is itself an estimate, and where its numbers contradict the code, the code wins and the contradiction is called out.

---

# 1. Executive Summary

## Should this project migrate to Cloudflare?

**Yes — but not all of it, and not because of D1.**

Three of the four candidate migrations are clearly worth doing. One is not.

| Migration | Verdict | Why |
|---|---|---|
| Vercel to Cloudflare (frontend) | **Do it. Low risk.** | Static-asset requests on Workers are free and unlimited (CONFIRMED FROM VENDOR DOCS). It also removes a live ToS question about running a university portal on Vercel Hobby, and it is the natural moment to add the Content-Security-Policy that `frontend/vercel.json` currently does not set. |
| Cloudinary to R2 + Image Transformations | **Do it. Medium risk. Highest financial return.** | Cloudinary is the only line item in the current stack that scales to a three-figure monthly bill. Cumulative stored images push the account past the free 25-credit allowance in roughly month 12 and toward the ~$89/month Plus plan in year 2 (`USAGE_AUDIT.md:694`, `:1279`). R2 charges **$0 egress** and $0.015/GB-month; the same workload lands at **$0-$3/month**. |
| Render to Cloudflare Workers (API) | **Do it, second. Medium-high effort, high operational return.** | The current production API sleeps after ~15 minutes and takes **~50 seconds** to answer the first request (`PROD.md:234`), kept alive only by a GitHub Actions cron that GitHub itself disables after 60 days of repository inactivity (`keepalive.yml:16-18`). It is a single 0.1-CPU / 512 MB instance in **Oregon** serving students in Nigeria (`render.yaml:16`). Workers removes the cold start, the keepalive, the single-instance ceiling and the region mismatch in one move. |
| Supabase PostgreSQL to Cloudflare D1 | **Do not do it.** | See section 8. The blocker is not sentiment, it is 15 PL/pgSQL functions, 10 triggers, 29 RLS policies, ~30 column-level `GRANT`/`REVOKE` statements, 6 native enum types, 3 `TEXT[]` columns, and — decisively — **31 `$queryRaw` sites of which roughly 20 read PostgreSQL system catalogs** (`pg_stat_activity`, `pg_stat_statements`, `pg_class`, `pg_policies`, `pg_enum`, `information_schema`). Those catalogs are the entire data source for the DEV Command Center's database, connection, orphan and reconcile tooling — 55 endpoints and 9,108 lines of frontend. D1 has no schemas, no PL/pgSQL, no RLS, no column privileges, no catalogs, a **100-bound-parameter cap per query**, and a **6-connection cap per Worker invocation**. |

## Recommended final architecture

```
              Cloudflare DNS + WAF rate-limiting rule + Turnstile
                                  |
        +-------------------------+-------------------------+
        |                                                   |
  Worker: abuad-src-web                        Worker: abuad-src-api  (Hono)
  static assets (Vite dist/)                              |
  free + unlimited requests          +---------+----------+----------+----------+
  SPA fallback + _headers CSP        |         |          |          |          |
                              Hyperdrive   R2 bucket  Durable    Queue      Analytics
                                   |       (private)   Object    (push       Engine
                        Supabase PostgreSQL  + Images  RateLimiter fan-out)  (telemetry)
                        (schema unchanged)   binding
                                   |
                        Supabase Auth (unchanged)
                        verified LOCALLY via JWKS --
                        no per-request call to Supabase
```

Five decisions carry this design:

1. **PostgreSQL stays.** Reached through **Hyperdrive**, which is **$0 on the Workers Paid plan with unlimited queries** (CONFIRMED FROM VENDOR DOCS, `workers/platform/pricing`, updated 2026-08-28). The schema, all 15 functions, all 10 triggers, all 29 RLS policies and all 38 raw SQL sites survive untouched. This is what makes the migration a port rather than a rewrite.
2. **Supabase Auth stays**, but the way it is verified changes. Today `requireAuth` calls `supabaseAdmin.auth.getUser(token)` on every cache miss — a measured **~200 ms HTTPS round trip** (`authCache.js:8`). Supabase now supports **asymmetric JWT signing keys (ES256/RS256) with a public JWKS endpoint** (CONFIRMED FROM VENDOR DOCS, `supabase.com/docs/guides/auth/signing-keys`). Verifying ES256 locally with the Workers Web Crypto API removes that 200 ms from every request and deletes the entire `authCache.js` in-memory store — the single largest source of Workers incompatibility in the codebase. **Zero user accounts move. Zero passwords are re-hashed. No student is signed out.**
3. **Cloudinary is replaced by private R2 plus the Images binding.** Not a public R2 bucket: the originals carry EXIF/GPS, and `cloudinaryService.js:131-135` exists specifically to strip it so a geotagged photo attached to an *anonymous* hostel complaint cannot locate the student who sent it. That control must be preserved by keeping the bucket private and serving only through a transformation with `metadata=none`.
4. **The announcement broadcast moves to Cloudflare Queues.** This is not a compatibility workaround, it is a fix. `pushService.js:206-217` fires an un-awaited async IIFE that, at 10,000 students, attempts ~10,000 outbound HTTPS pushes after the response has already been sent — documented as the **#1 critical bottleneck, failing at 1,000-2,000 students** (`USAGE_AUDIT.md:1457`). A Worker cannot run detached work after the response either, so this *has* to be re-shaped, and Queues shapes it correctly for the first time.
5. **Rate limiting becomes a Durable Object.** `express-rate-limit`'s in-memory store cannot survive Workers, and the native Cloudflare rate-limiting binding only supports **10-second or 60-second periods** (CONFIRMED FROM VENDOR DOCS) while this app uses 5-minute, 15-minute and 1-hour windows across 11 purpose-specific limiters (`rateLimiter.js:128-280`). A single SQLite-backed Durable Object preserves the existing semantics exactly, and costs roughly $0.70/month at 10,000 students.

## The money, stated plainly

| | Current stack | Recommended Cloudflare stack |
|---|---|---|
| Today (< 500 MB DB, < 25 Cloudinary credits) | **$0-7/month** | **$5/month** |
| Month ~12 (DB crosses Supabase free 500 MB) | **$32/month** | **$5-6/month** if a notification-retention job is added first; **$30/month** if not |
| Year 2 (Cloudinary credits exceeded) | **$121-141/month** | **$6-8/month** |

The Cloudflare bill is **flat**. Workers Paid is a $5 minimum that absorbs the entire modelled workload at 10,000 students: 4.5 M API requests/month against 10 M included, ~22.5 M CPU-ms against 30 M included, Hyperdrive unlimited, R2 under the 10 GB free allowance for a year, Queues and KV inside their included tiers.

**Be honest about where the saving comes from.** At 10,000 students the recommended architecture's biggest single line item is not Cloudflare — it is **the PostgreSQL host**, at $25/month if Supabase Pro becomes necessary. And Supabase Pro becomes necessary because of one table: **announcement broadcast rows are 69% of all notification rows and 120 MB/year of the ~450 MB/year of database growth** (`USAGE_AUDIT.md:828`, `:604-621`). A retention job on `notifications` is a few hours of work and defers a $25/month bill by years. **That fix is worth more per hour of effort than the entire Cloudflare migration**, and it should be done first, on the current stack, before anything moves.

## What must be solved before migration starts

Six things, detailed in section 23. In short: Prisma must go from 5.15 to 7.x with a driver adapter; `web-push` must be reimplemented on Web Crypto; the DEV console's process/OS metrics have no Workers equivalent and must be redesigned or removed; the 1,965 ms moderation regex warm-up has no "boot" to hide in; Cloudinary is not configured in `render.yaml` at all, so **whether uploads currently work in production cannot be determined from the repository**; and there is **no verified load test at any concurrency level** (`LOAD_TESTING.md:5-8`), so every scale claim in this document — mine included — rests on a model, not a measurement.

---

# 2. Current Architecture

## 2.1 Diagram (as deployed)

```
  Student browser (PWA, hand-written service worker)
       |
       | 1. static assets  ---------->  Vercel  (frontend/, Vite 8 / Rolldown, dist/)
       |                                  vercel.json: SPA rewrite + 2 cache headers
       |                                  NO CSP, NO HSTS, NO X-Content-Type-Options
       |
       | 2. auth  ------------------->  Supabase Auth  (@supabase/supabase-js in browser)
       |      session incl. refresh token stored in localStorage
       |
       | 3. API (Bearer JWT)  ------->  Render  (backend/, Express 4, plan: free, region: oregon)
       |                                  |- 131 endpoints across 9 routers
       |                                  |- 11 in-memory rate limiters (MemoryStore)
       |                                  |- in-memory auth cache (30 s TTL, 5,000 entries)
       |                                  |- in-memory telemetry rings (500 req / 200 err)
       |                                  |- in-memory moderation regex cache (2,000 patterns)
       |                                  |- setInterval event-loop sampler
       |                                  |
       |                                  |- supabaseAdmin.auth.getUser()   ~200 ms   --+
       |                                  |- Prisma 5.15 -> Supabase pgBouncer :6543    |
       |                                  |     pool = 5 connections                    |
       |                                  |- web-push -> FCM / Mozilla / Apple          |
       |                                  +- fetch -> Cloudinary Admin API              |
       |                                                                                |
       | 4. image upload (direct, signed) ->  Cloudinary  api.cloudinary.com            |
       | 5. image delivery  --------------->  res.cloudinary.com/.../c_limit,w_1600,...  |
       |                                                                                |
       +-- GitHub Actions cron */10 * * * * -> GET /health -> SELECT 1 -----------------+
           (keeps Render awake AND stops Supabase auto-pausing)
```

## 2.2 Component inventory — CONFIRMED FROM CODE

| Component | Technology | Version | Deployed on | Evidence |
|---|---|---|---|---|
| Frontend | React + Vite (Rolldown) | React 19.2.7, Vite 8.1.1 | Vercel | `frontend/package.json:18,36` |
| Router | react-router-dom | 7.18.2 | — | `frontend/package.json:20` |
| Charts | recharts | 3.9.2 | — | `frontend/package.json:21` |
| Icons | lucide-react | 1.24.0 | — | `frontend/package.json:17` |
| Styling | Tailwind CSS v4 via Vite plugin (no config file) | 4.3.2 | — | `frontend/package.json:16,35`; config in `src/index.css:1` |
| API | Express | 4.19.2 | Render, `plan: free`, `region: oregon` | `backend/package.json:46`; `render.yaml:16-17` |
| Node runtime | Node | `22.x` declared | Render | `backend/package.json:8` |
| ORM | Prisma | 5.15.0 | — | `backend/package.json:41,55` |
| Database | PostgreSQL (Supabase) | — | Supabase | `render.yaml:46-50` |
| Auth | Supabase Auth | `@supabase/supabase-js` 2.45 server / 2.112 browser | Supabase | `backend/package.json:42`; `frontend/package.json:15` |
| Attachments | Cloudinary, signed direct upload | no SDK — hand-rolled SHA-1 signing | Cloudinary | `backend/src/services/cloudinaryService.js:84` |
| Legacy attachments | Supabase Storage bucket `ticket-attachments` | — | Supabase | `backend/prisma/sql/02_storage.sql:21-32`; read path `frontend/src/lib/uploads.js:203-231` |
| Push | Web Push (VAPID) | `web-push` 3.6.7 | — | `backend/package.json:49` |
| Rate limiting | `express-rate-limit` MemoryStore | 7.3.1 declared, 7.5.1 installed | in-process | `backend/package.json:47`; `rateLimiter.js:95` |
| Validation | zod | 3.23.8 | — | `backend/package.json:50` |
| Security headers (API) | helmet | 7.1.0 | — | `backend/server.js:40` |
| Compression | compression | 1.7.4 | — | `backend/server.js:41` |
| CORS | cors 2.8.5, explicit allowlist | — | — | `backend/server.js:48-58` |
| Keepalive | GitHub Actions cron `*/10 * * * *` | — | GitHub | `.github/workflows/keepalive.yml:26` |
| Background jobs | **none** | — | — | no cron, no queue, no worker anywhere |
| Realtime / WebSocket | **none** | — | — | verified absent in both `frontend/src` and `backend/src` |
| Email / SMTP | **none configured** | — | — | `USAGE_AUDIT.md:706` — `email_confirm: true` bypasses verification |
| Analytics / error vendor | **none** | — | — | no Sentry, GA, PostHog, Plausible, LogRocket, Datadog |

## 2.3 Endpoint count

131 HTTP endpoints, enumerated fresh in this audit: 2 at the server root (`server.js:66,79`), 74 across the eight `/api/*` feature routers, and **55 under `/api/dev`**. `USAGE_AUDIT.md:23` says 132 (77 + 55); the one-endpoint difference is in how the two root routes are counted and is immaterial.

**42% of the API surface is developer tooling.** Combined with 9,108 lines of `frontend/src/pages/dev/**` plus `components/dev/**` — 35% of the frontend — the DEV Command Center is, by volume, the largest single feature in the product. It is also the part most tightly coupled to PostgreSQL and to Node process internals, and therefore dominates migration risk. That is the central structural fact of this audit.

## 2.4 Cross-cutting middleware chain — CONFIRMED FROM CODE (`server.js:40-87`)

```
helmet() :40 -> compression() :41 -> requestContext :45 -> cors(allowlist) :48
-> express.json({limit:'1mb'}) :62 -> express.urlencoded :63
-> [/api only] apiLimiter :83 -> [/api only] maintenanceGuard :87
-> router -> notFoundHandler :125 -> errorHandler :126
```

`app.set('trust proxy', 1)` at `server.js:38` — required for correct `req.ip` behind Render's proxy, which every IP-keyed limiter depends on.

## 2.5 Operational facts that shape the recommendation

| Fact | Evidence |
|---|---|
| Render free tier sleeps after ~15 min idle; first request takes **~50 s** and returns 502 in the interim | `PROD.md:234`, `:349`; `DEPLOYMENT.md:53-54` |
| Keepalive runs every 10 min; GitHub cron is best-effort and **drops runs under load** | `keepalive.yml:13-15`; `PROD.md:241-243` |
| GitHub **disables scheduled workflows after 60 days with no commits** | `keepalive.yml:16-18`; `USAGE_AUDIT.md:1539` |
| Keeping the service awake consumes ~720 instance-hours/month — "spending your entire free budget to avoid cold starts" | `USAGE_AUDIT.md:1012` |
| Region mismatch: API in Oregon, database hinted `eu-west-2` (London), students in Nigeria — "possibly the largest latency cost in the system" | `USAGE_AUDIT.md:954`, `:1533-1535` |
| Rate limits only hold if the deployment stays **single-instance** | `RATE_LIMITS.md:82-91` |
| `render.yaml` declares **no `CLOUDINARY_*` variables**; `POST /api/uploads/signature` returns 503 without them | `render.yaml:31-82` (verified: 82 lines, no Cloudinary key); `env.js:85-91` |
| `frontend/.env.example` omits `VITE_CLOUDINARY_CLOUD_NAME`; without it `getAttachmentUrl` returns `null` and attachments render broken | `frontend/.env.example` (3 names only); `uploads.js:60,207` |
| **No load test has been run at any concurrency level** | `LOAD_TESTING.md:5-8`; `IMPLEMENTATION_STATUS.md:84-86`; `REMAINING_WORK.md:138-142` |
| No secrets are tracked in git — `.gitignore` excludes `.env`/`.env.*` with `!.env.example` re-inclusion; `git ls-files` returns only the two `.env.example` templates | root `.gitignore:1-30`, verified |

---

# 3. Frontend Audit

## 3.1 Build and deployment configuration

**CONFIRMED FROM CODE.**

| Aspect | Value | Evidence |
|---|---|---|
| Build | `vite build && node scripts/stamp-sw.mjs` | `frontend/package.json:8` |
| Output | `dist/` (Vite default — `build.outDir` not set) | `vite.config.js` has no `build` key |
| Base path | `/` (default) | no `base` key |
| Source maps | disabled (default) | no `build.sourcemap` |
| Dev proxy | **none** — the client calls `VITE_API_URL` cross-origin and depends on backend CORS | no `server.proxy` |
| Code splitting | route-level `React.lazy` plus one `manualChunks` fn | `vite.config.js:47-61` |
| SPA routing (Vercel) | `rewrites: [{ source: "/((?!assets/).*)", destination: "/index.html" }]` | `vercel.json:3-8` |
| Cache headers | `/assets/(.*)` -> `max-age=31536000, immutable`; `/sw.js` -> `max-age=0, must-revalidate` | `vercel.json:10-27` |
| Security headers | **none** | `vercel.json` — no CSP, HSTS, X-Content-Type-Options, Referrer-Policy, frame-ancestors, Permissions-Policy |
| Root directory | must be set to `frontend` in the Vercel dashboard — **not expressible in `vercel.json` and not recorded in the repo** | `vercel.json` has no `buildCommand`/`outputDirectory`/`framework` |

Two build defects matter for the migration, both **CONFIRMED FROM CODE**:

1. **`manualChunks` is path-separator dependent.** `vite.config.js:52-58` tests `id.includes('/react/')` and `id.includes('/react-dom/')`. On Windows those never match. The committed local `dist/` proves the consequence: `dist/assets/index-CEqNaQni.js:2` statically imports React core from a chunk named `charts-CcPln2gC.js`, which `dist/index.html:78` then modulepreloads from the entry — the exact opposite of the file's stated intent. Production builds on Vercel (Linux) are unaffected, but **a local `npm run build` does not reproduce the deployed graph**, which makes local bundle inspection misleading. A separator-agnostic test (`/[\\/]react[\\/]/`) removes the divergence. Fix this *before* the Cloudflare build is validated, or the comparison is against the wrong artifact.
2. **Two referenced env vars are declared nowhere.** `VITE_CLOUDINARY_CLOUD_NAME` (`uploads.js:60`) and `VITE_APP_VERSION` (`Feedback.jsx:169`, `RatingPrompt.jsx:195`, `ErrorBoundary.jsx:72`) are absent from both `frontend/.env` and `frontend/.env.example`. The first breaks every non-legacy attachment; the second silently ships telemetry without a version.

## 3.2 Environment variables exposed to the browser

**CONFIRMED FROM CODE — no secret is referenced anywhere in `frontend/src`.** There are zero `process.env.*` references in `src/`.

| Variable | Read at | Purpose | Secret? |
|---|---|---|---|
| `VITE_SUPABASE_URL` | `lib/supabase.js:15`, `lib/uploads.js:229`, `index.html:42` | Supabase client; legacy Storage URL; preconnect | Public by design |
| `VITE_SUPABASE_ANON_KEY` | `lib/supabase.js:16` (hard-throws if absent, `:18-23`) | Supabase client | **Public by design** — RLS is the control. Documented at `.env.example:6-16` |
| `VITE_API_URL` | `lib/api.js:17`, `ErrorBoundary.jsx:60`, `DiagnosticsPanels.jsx:54`, `index.html:41` | API base URL | Public |
| `VITE_CLOUDINARY_CLOUD_NAME` | `lib/uploads.js:60` | delivery URL construction | Public (Cloudinary publishes it) — **but undeclared** |
| `VITE_APP_VERSION` | 3 telemetry payloads | version tag | Public — **but undeclared** |
| `import.meta.env.DEV` / `.PROD` | `ErrorBoundary.jsx:111`, `registerSW.js:73` | dev-only error text; prod-only SW registration | built-in |

## 3.3 Routing and guards

25 routes, all in `src/App.jsx`. Provider order (`App.jsx:128-141`): `ErrorBoundary -> BrowserRouter -> ThemeProvider -> AuthProvider -> ToastProvider -> UpdatePrompt -> Routes`. `<Suspense>` sits **inside** `<Layout>` around the `<Outlet/>` (`:116-124`) so the shell paints while a lazy page loads.

4 routes are eager (`Home`, `TicketList`, `TicketDetail`, `Dashboard` — `App.jsx:62-65`); the other 21 are `React.lazy`.

Five `<Outlet>` guards in `src/components/RouteGuards.jsx`: `RequireAuth`, `RequireStaff` (`:34-43`), `RequireAdmin`, `RequireSuperAdmin`, `RequireDev` (`:82-91`). All three-step: `resolving -> spinner`, `!isAuthenticated -> /login` (stashing `location` in nav state, consumed at `Login.jsx:27`), `!permitted -> /403`. `resolving` is `loading || (session?.user && !profile && !error)` (`AuthContext.jsx:215`) — gating on this rather than on `loading` is what stops a signed-in user being bounced to `/login` while `GET /api/auth/me` is in flight.

The file's own header states these guards are UX only. **CONFIRMED FROM CODE that this is true**: every `/api/dev` route sits behind `requireDev` at the router level (`routes/dev/index.js:69`), and `RequireDev` is deliberately the one guard a `SUPER_ADMIN` does not pass (`roles.js:111`).

## 3.4 Authentication implementation (browser side)

`@supabase/supabase-js` is the **only** third-party runtime SDK. Client created once at `lib/supabase.js:25-33` with `persistSession: true`, `autoRefreshToken: true`, `detectSessionInUrl: true`.

`storage` is **not** overridden, so the session — including the refresh token — lives in `localStorage` under `sb-<ref>-auth-token`. `ClientPanels.jsx:654` acknowledges this. Combined with the absent CSP, that is the highest residual frontend risk. Mitigating factors, both **CONFIRMED FROM CODE**: there is no `dangerouslySetInnerHTML` anywhere in `src/`, and all user text renders as React children.

Methods used:

| Method | Where | For |
|---|---|---|
| `auth.getSession()` | `lib/supabase.js:37`, `AuthContext.jsx:69`, `ResetPassword.jsx:33` | fresh token per API request; hydration; recovery-fragment check |
| `auth.onAuthStateChange()` | `AuthContext.jsx:79` | cross-tab sync; skips profile refetch on `TOKEN_REFRESHED` (`:92`) |
| `auth.signInWithPassword()` | `AuthContext.jsx:113-116` | login; email lower-cased/trimmed; error text remapped (`:120-123`) |
| `auth.setSession()` | `AuthContext.jsx:152-155` | adopts the session the **backend** returned from signup |
| `auth.signOut()` | `AuthContext.jsx:58,176` | explicit, and auto on 401 from `/api/auth/me` |
| `auth.resetPasswordForEmail()` | `AuthContext.jsx:182-185` | `redirectTo: origin + /reset-password` |
| `auth.updateUser({ password })` | `AuthContext.jsx:190` | completes the reset |

**Not used:** `signUp`, `refreshSession`, `verifyOtp`, `signInWithOAuth`, `getUser`, `signInWithOtp`, `mfa.*`. **There is no OAuth and no Google login** — a significant simplification for any auth decision.

Signup deliberately goes through the backend (`AuthContext.jsx:149` -> `api.js:132` -> `POST /api/auth/signup`) so the email-domain policy is enforced server-side. Rationale at `lib/supabase.js:8-10`.

**No direct browser access to Supabase Postgres, Storage or Realtime.** Verified: no `.from(`, no `.channel(`, no `supabase.storage`, no `realtime`. The only Storage touchpoint is a hand-built public URL string for pre-migration rows (`uploads.js:228-232`) — no SDK call, no credentials. **This is the most important frontend finding for migration feasibility: the browser talks to exactly two origins, and one of them is used only for auth.**

## 3.5 Data fetching and polling — the request-volume driver

`src/lib/api.js` (453 lines) wraps native `fetch`. Notable: **no retries, no timeout** (no `AbortSignal.timeout` anywhere), `credentials` not set so auth is Bearer-only, caller-supplied `signal` passed through (`:58,84`), `204 -> null` (`:92`), errors normalised into an `ApiError` with `.status`/`.details`/`.fieldErrors`/`.displayMessage`/`.isAuthError`. Roughly 124 endpoint wrappers across 9 named groups.

Six endpoints are called with `auth: false`: `POST /api/auth/check-email`, `POST /api/auth/signup`, `GET /api/tickets/track/:n`, `GET /api/admin/maintenance`, `GET /api/notifications/vapid-public-key`, `GET /api/departments`.

### Polling — CONFIRMED FROM CODE

| Where | Interval | Request | Audience |
|---|---|---|---|
| `NotificationBell.jsx:15,101-103` | **60 s**, gated on `visibilityState === 'visible'` | `GET /api/notifications?limit=8` | **every signed-in user, every page** |
| `DiagnosticsPanels.jsx:522` | 5 s | `GET {API_BASE}/health` | DEV only |
| 8 further DEV panels | 10-20 s | `/api/dev/*` | DEV only |

**Finding — the notification bell is mounted twice, so its polling is doubled.** `Layout.jsx:281-283` renders `<NotificationBell/>` inside `hidden ... md:flex` and `Layout.jsx:335` renders a second one inside `flex ... md:hidden`. Responsive visibility here is **CSS-only** — both instances are in the React tree whenever `isAuthenticated`, so both run their own mount fetch, their own 60 s interval, and their own `visibilitychange`/`focus`/service-worker-message listeners (`NotificationBell.jsx:88-120`).

That is **~120 requests/hour per signed-in tab instead of 60**, plus two requests on every tab focus and every push delivery. `USAGE_AUDIT.md:818-819` already puts bell polling at **35% of all API traffic and ~4.68 M database queries/month** at Scenario C — and that figure assumes a single instance. **Rendering one bell and repositioning it with CSS roughly halves the largest steady-state request source in the entire application.** RECOMMENDATION: fix this before modelling anything, on the current stack. It is a one-line change with a five-figure monthly request impact.

Two smaller volume findings: `Signup.jsx:90-96` calls `adminApi.maintenance()` directly instead of through `usePortalSettings`, re-adding a request the hook exists to eliminate (`usePortalSettings.js:6-13`); and `TicketDetail.jsx:84-115` fires three parallel requests with **no `AbortController` and no effect cleanup** (`Home.jsx:38`, `Dashboard.jsx:24`, `AdminDashboard.jsx:43`, `AuthContext.jsx:48` also omit signals).

### Per-page request counts — CONFIRMED FROM CODE

First load, signed in: `GET /api/auth/me` + `GET /api/admin/maintenance` + `GET /api/notifications?limit=8` **x2**. Then: `/` +1 (`stats`), `/tickets` +1, `/dashboard` +2, `/tickets/:id` **+3 parallel** (+2 more for staff), `/admin` +2, and one `GET /api/feedback/ratings/state` after 90 s of visible time (`RatingPrompt.jsx:44,157-161`).

## 3.6 PWA and service worker

`frontend/public/sw.js` (209 lines), hand-written, no Workbox. Cache version is content-derived: `scripts/stamp-sw.mjs:59` rewrites `__BUILD_VERSION__` with `sha256(sorted(readdir('dist/assets'))).slice(0,12)`, so a byte-identical rebuild produces no update prompt. The script **exits non-zero** if the placeholder or `dist/assets` is missing (`:35-55`).

Caching strategy — this matters because it is already correct:

| Request | Strategy | Evidence |
|---|---|---|
| non-`GET` | never touched | `sw.js:92` |
| `/api/*`, `*.supabase.co`, `/auth/*` | **network only, never cached** | `sw.js:79-82,96` |
| `/assets/*`, `/icons/*` | cache-first, store only `response.ok` | `sw.js:84-113` |
| `mode === 'navigate'` | network-first -> cached `/index.html` -> `/` -> 503 | `sw.js:117-135` |

`install` uses `Promise.allSettled` so one 404 does not fail it (`:55`) and **deliberately omits `skipWaiting()`** (`:56-57`) because an open tab holds old chunk filenames. The update handshake (`registerSW.js` + `UpdatePrompt.jsx`) replays a pending registration for a React tree that mounts after registration began (`:34,46-52`) and guards the reload with a `reloading` flag (`:85-89`). `registration.update()` fires on every `visibilitychange` to visible (`:113-117`).

**Migration implication:** the SW is origin-relative and platform-agnostic. Moving the frontend to Cloudflare requires **no service worker changes**, provided `/sw.js` keeps its `max-age=0, must-revalidate` header — which must be re-expressed in a Cloudflare `_headers` file since `vercel.json` will no longer apply.

One defect: `/icons/*` is treated as immutable by `sw.js:86`, but icon filenames are not content-hashed (`generate-icons.mjs:39`) and `vercel.json` sets no cache header for them, so a changed icon is served from the SW cache until `CACHE_VERSION` rolls.

Push subscription flow (`hooks/usePushNotifications.js`): permission is **never** requested on mount (`:1-8`); `subscribe()` does `requestPermission` -> `GET /api/notifications/vapid-public-key` (unauthenticated) -> `serviceWorker.ready` -> reuse-or-create `pushManager.subscribe({userVisibleOnly, applicationServerKey})` -> `POST /api/notifications/subscribe`. `unsubscribe()` tells the server **first** so a failed API call cannot leave the server pushing to a dead endpoint (`:117-122`). Receive path at `sw.js:142-184` posts a message to every window client so an open tab refreshes its bell immediately instead of waiting up to 60 s (`:175-181` -> `NotificationBell.jsx:117-120`).

## 3.7 File and image uploads (browser side)

**Direct-to-Cloudinary with a backend-issued signature. Bytes never traverse the API.** `lib/uploads.js:92-184`:

1. `validateFile(file)` locally (`:93`)
2. `POST /api/uploads/signature` with `{ kind: 'ticket', anonymous }` (`:99`) — fails closed, with status-specific messages for 503/429 (`:100-123`)
3. `POST https://api.cloudinary.com/v1_1/{cloudName}/image/upload` as `FormData`, echoing every signed field verbatim (`:129-145`)
4. Returns `{ storagePath: result.public_id, mimeType, sizeBytes: result.bytes }` (`:174-183`)

| Limit | Value | Evidence |
|---|---|---|
| Max size per file | **5 MB** | `uploads.js:39`; server `cloudinaryService.js:52`; signed `max_bytes` `:138` |
| Max files/ticket | 5 default, DB `CHECK` 1-10 | `usePortalSettings.js:57`, `NewTicket.jsx:347`; `08_settings_registry.sql:83-89` |
| Accepted MIME (client) | `image/jpeg|png|webp|heic` | `uploads.js:51` |
| Accepted formats (signed, server-enforced) | `jpg,jpeg,png,webp,heic,heif` | `cloudinaryService.js:45` |
| Long-edge cap (client compression) | **1600 px** | `imageCompression.js:25` |
| Quality | 0.82 | `imageCompression.js:28` |
| Skip compression below | 300 KB | `imageCompression.js:36` |
| Delivery transform | `c_limit,w_1600,q_auto,f_auto` | `uploads.js:211` |
| Signature TTL | 600 s | `cloudinaryService.js:55` |

MIME validation is `file.type` only — no magic-byte sniffing. That is acceptable **because** the signed `allowed_formats` plus `resource_type: 'image'` make Cloudinary the enforcing party on decoded content (`cloudinaryService.js:120-141`). **This is load-bearing and must be replicated when Cloudinary is replaced.**

Client compression (`lib/imageCompression.js`, 220 lines) is a dependency-free canvas pipeline: HEIC deliberately excluded because browsers cannot decode it and `drawImage` would silently yield a blank canvas (`:38-47`); PNG stays PNG (resize only) because JPEG ringing is worst on screenshot text (`:81-92`); `createImageBitmap(file, { imageOrientation: 'from-image' })` honours EXIF rotation with an `<img>` fallback (`:95-120`); **honest size check** — if the re-encode is not smaller, the original is kept (`:186`); **never throws** (`:130-138,204-207`); `compressAll` is sequential because parallel decodes crash mid-range Android tabs (`:210-219`).

**Inconsistency:** `AttachmentPicker.jsx:71-80` compresses *then* validates, so a 7 MB phone photo that shrinks to 800 KB is accepted. `Feedback.jsx:107-127` validates the **original** and never compresses, so an equivalent 6 MB screenshot is rejected. Not a security issue; worth aligning.

## 3.8 Realtime, third-party SDKs, error tracking

**No WebSocket, no EventSource, no SSE, no Supabase Realtime, no Web Workers.** Verified absent. The design decision is recorded at `NotificationBell.jsx:1-7`: *"Render's free tier idles and drops long-lived connections, so a 60s poll is both cheaper and more reliable here."*

**No analytics vendor and no third-party error tracking.** Case-insensitive search for `sentry|gtag|posthog|plausible|mixpanel|amplitude|hotjar|clarity|datadog|logrocket|bugsnag|rollbar|firebase` across `src/` returns no SDK matches. This is why every traffic number in this document is a model rather than a measurement.

Client error reporting is first-party: `components/ErrorBoundary.jsx` (137 lines) posts to `/api/client-errors` with `keepalive: true` so it survives the "Go home" navigation (`:81-86`), caps at 3 reports per mounted boundary (`:27,56-57`), truncates every field, and **deliberately excludes the query string** because it can carry a student's search term (`:69-71`). There are **no global `window.onerror` / `unhandledrejection` handlers**, so async failures outside React rendering go unreported.

One PII note, not a bug: a real name, personal Gmail address and phone number are hardcoded in the shipped bundle at `ContactDeveloper.jsx:20-24`. That is the intended feature, but the values are publicly scrapeable from any deploy.

## 3.9 Static assets and source size

`frontend/public/` — 5 entries: `sw.js`, `manifest.webmanifest` (61 lines, 5 icons, 2 shortcuts), `favicon.svg`, `icons.svg`, `icons/` (5 PNGs generated by `scripts/generate-icons.mjs`, output committed so a deploy never needs `sharp`). **No fonts, no `@font-face`, no Google Fonts** — typography is the Tailwind system-UI stack, which is zero requests and no FOIT/FOUT.

Two leftovers ship on every build: `public/icons.svg` is a purple third-party sprite (bluesky/discord/github icons) referenced **nowhere**, and `public/favicon.svg` is a purple `#863bff` lightning bolt — not the ABUAD SRC mark, and off-brand against `theme_color: #006633` (`manifest.webmanifest:11`). The favicon is also one of four URLs precached into the SW shell (`sw.js:48`). `src/assets/{hero.png,react.svg,vite.svg}` are unused and not bundled.

**Source size:** 78 files in `frontend/src` (64 `.jsx` + 14 `.js`), **23,341 lines**, plus `index.css` (159 lines).

| Area | Files | Lines |
|---|---:|---:|
| `pages/dev/panels/` | 11 | **7,564** |
| `pages/` | 22 | 6,247 |
| `components/` | 23 | 5,169 |
| `components/dev/` | 3 | 1,134 |
| `lib/` | 9 | 1,659 |
| `context/` | 3 | 567 |
| `pages/dev/` | 2 | 410 |
| `hooks/` | 3 | 333 |
| root | 2 | 258 |

**Tests: 2 files, 417 lines** — `tests/devTools.test.mjs` (292) and `tests/imageCompression.test.mjs` (125). There is **no component or DOM test layer** (no jsdom, no Testing Library, no Vitest), so routing, guards, the auth context and every form are structurally unverified. That is the largest gap in the frontend's verification story and it directly increases migration risk: there is no automated way to prove the frontend still works after a platform change.

---

# 4. Backend Audit

## 4.1 Framework, entry point, lifecycle

Express 4.19 ESM, single entry at `backend/server.js` (211 lines). Nine routers mounted under `/api/*`. Lifecycle work with **no Workers equivalent**:

| Line | What | Workers status |
|---|---|---|
| `server.js:38` | `app.set('trust proxy', 1)` | replace with `CF-Connecting-IP` |
| `server.js:128` | `app.listen(env.port, ...)` | no listener; `export default { fetch }` |
| `server.js:140` | `startEventLoopSampler()` — `setInterval`, unref'd | **delete: no event loop to sample** |
| `server.js:159` | `warmPatternCache(BUILTIN_WORDLIST)` — 1,965 ms of CPU, after `listen`, not awaited | **no boot phase exists**; see 5.4 |
| `server.js:184-190` | `shutdown()` -> `server.close()` -> `prisma.$disconnect()` -> `process.exit(0)` | delete |
| `server.js:195-209` | `process.on('unhandledRejection'/'uncaughtException'/'SIGTERM'/'SIGINT')` | per-request try/catch plus Workers Logs |

## 4.2 Authentication and authorisation middleware

`backend/src/middleware/auth.js` (178 lines). `resolveSession(token)` at `:29`:

```
getCachedSession(token)                            // sha256(token) -> Map, 30 s TTL
  | miss
supabaseAdmin.auth.getUser(token)                  // :33   ~200 ms HTTPS   <- measured
prisma.profile.findUnique({ where: { id } })       // :36   ~600 ms SQL     <- measured
  | !profile          -> 401
  | !profile.isActive -> 403   (checked BEFORE caching, :44)
cacheSession(token, profile, authUser)             // :46
```

Both latencies are **CONFIRMED FROM CODE** as recorded measurements at `authCache.js:8-9`, taken from Lagos with `scripts/measure-latency.mjs`. Combined tax is ~800 ms per uncached request; `DEPLOYMENT.md:28` records `GET /api/auth/me` going from ~250 ms to **7 ms** warm once the cache landed.

Guards: `requireAuth` (`:54`), `requireRole(...)` (`:75`), `requireStaff`/`requireAdmin`/`requireSuperAdmin` derived from `config/roles.js` (`:100-102`), `requireDev` (`:137`), `optionalAuth` (`:161`, never rejects).

`requireDev` is the only guard a `SUPER_ADMIN` does not pass, and it logs a `securityLog('dev_console_denied')` on rejection (`:141-147`) with the same generic 403 message as every other guard — deliberately, so a probing account cannot confirm the surface exists (`:128-130`).

**This function is the crux of the whole migration.** It is the reason `authCache.js` exists, the reason the app has 5,000 entries of in-memory state, and the reason a serverless move was previously judged to add "+2 remote calls per request on cold instances" (`USAGE_AUDIT.md:975-982`). Section 10 shows how local JWKS verification removes the first call entirely and makes the cache optional.

## 4.3 In-process state — the ten items that cannot cross to Workers unchanged

**CONFIRMED FROM CODE.** This is the definitive list.

| # | State | File:line | Bound | Workers replacement |
|---|---|---|---|---|
| 1 | `sessions = new Map()` — hash(token) -> profile | `authCache.js:107` | 5,000 entries (`:104`), 30 s TTL (`:94`) | **Delete.** Local JWKS verify plus optional KV/DO profile cache |
| 2 | `express-rate-limit` MemoryStore x11 | `rateLimiter.js:95` (no `store:`) | per-limiter | **Durable Object** counter (section 14) |
| 3 | `requests = new Ring(500)` | `devTelemetry.js:127` | 500 | **Analytics Engine** |
| 4 | `errors = new Ring(200)` — server *and* browser crash reports | `devTelemetry.js:128` | 200 | **Durable Object** ring (needed by `trace/:requestId`) |
| 5 | `routeStats = new Map()` | `devTelemetry.js:131` | 200 routes x 200 samples | **Analytics Engine** |
| 6 | `counters` (total/byStatusClass/byMethod/slow/errors) | `devTelemetry.js:133-139` | small | **Analytics Engine** |
| 7 | `lagSamples = []` plus `lagTimer` | `devTelemetry.js:509-510` | 120 samples | **Delete — meaningless in Workers** |
| 8 | moderation `patternCache` plus `badTerms` | `textModeration.js:275-282` | 2,000 patterns | per-isolate; see 5.4 |
| 9 | settings `cache` plus `cachedAt` | `settingsService.js:32-33` | 1 row, 10 s TTL | **Hyperdrive query cache** (ideal candidate) |
| 10 | moderation `wordCache` plus `wordCachedAt` | `moderationService.js:96-97` | 400 terms, 30 s TTL | **Hyperdrive query cache** or KV |

Plus one timer: `devTelemetry.js:514`, a self-rescheduling 1,000 ms `setTimeout`, `unref()`'d at `:523`. And one detached continuation: the un-awaited async IIFE at `pushService.js:206-217`.

**`perf_hooks`, `v8`, `child_process` and `worker_threads` have zero occurrences anywhere in `backend/`, and no Node streams are used.** That absence is meaningful — it removes four whole categories of incompatibility. `devTelemetry.js:501-505` explicitly documents choosing a plain timer over `perf_hooks.monitorEventLoopDelay`.

## 4.4 Node-specific API usage

**CONFIRMED FROM CODE.** Concentrated almost entirely in one file.

| API | Sites | Workers status |
|---|---|---|
| `process.memoryUsage()` / `cpuUsage()` | `devEnvironment.js:480-481` | **Unavailable** |
| `process._getActiveHandles()` / `_getActiveRequests()` | `devEnvironment.js:519-524` (feature-detected) | **Unavailable** |
| `process.uptime()` x6, `process.pid`, `process.version`, `process.platform`, `process.arch` | `devEnvironment.js:323-329,500-516`; `monitoring.js:93` | **Unavailable / meaningless** |
| `os.hostname/cpus/totalmem/freemem/loadavg/uptime` | `devEnvironment.js:330-332,505-509` | **Unavailable** |
| `process.hrtime.bigint()` | `requestContext.js:57,62`; `devDiagnostics.js:49,55,63,114,116`; `monitoring.js:70,77,85,433,437`; `devEnvironment.js:359,366,374` | Replace with `Date.now()` / `performance.now()` |
| `fs/promises.readFile` | `devEnvironment.js:38,277` — reads `package.json` once, memoised | Replace with a build-time constant |
| `path` + `fileURLToPath` + `dotenv.config()` | `config/env.js:14-19`; `devEnvironment.js:39-48` | Delete — Workers bindings |
| `process.env[key]` / `Object.keys(process.env)` | `config/env.js:24`; `devEnvironment.js:215,247,294-303` | Replace with the `env` binding object plus an explicit manifest |
| `crypto.createHash('sha256')` | `rateLimiter.js:33,75`; `authCache.js:53,109`; `featureFlagService.js:49,211`; `devGuards.js:246-247` | **Available** via `nodejs_compat` or Web Crypto `subtle.digest` |
| `crypto.createHash('sha1')` | `cloudinaryService.js:39,84` | Available; **moot** once Cloudinary goes |
| `crypto.randomUUID()` | `requestContext.js:26,49`; `cloudinaryService.js:110,114`; `devDataTools.js:38,121` | **Available** (global) |
| `Buffer.from(...)` | `authCache.js:121`; `devEnvironment.js:413`; `devGuards.js:180` | **Available** via `nodejs_compat` |
| `process.stdout.write` / `stderr.write` | `lib/logger.js:134,147-149` | Replace with `console.log/error` -> Workers Logs |
| `setImmediate` | `textModeration.js:427` | Available via `nodejs_compat` |

**Conclusion: the Node coupling is narrow and localised.** `services/devEnvironment.js` accounts for the overwhelming majority of it, and every user-facing route is free of it. That is a much better starting position than the 219 MB `node_modules` tree suggests.

## 4.5 Database access patterns

Prisma 5.15 singleton at `backend/src/lib/prisma.js`. Pool sizing is actively rewritten at boot (`resolveConnectionPool`, `:88-124`): `connection_limit=1` in `DATABASE_URL` is treated as a misconfiguration and raised to **5**, logged loudly at `:137-143`. The measurements justifying it are recorded at `:22-31` — a pool of 1 turned every `Promise.all` into a serial pair and roughly doubled latency.

**That override is correct for Render and exactly wrong for serverless**, as the file itself says at `:62-63`: *"If this deployment ever moves to serverless functions, that variable is the switch."* Under Workers plus Hyperdrive, Hyperdrive owns pooling (~20 origin connections free / ~100 paid, CONFIRMED FROM VENDOR DOCS) and the Prisma-side limit becomes per-isolate. `DATABASE_CONNECTION_LIMIT` must be set explicitly during migration.

**Raw SQL — CONFIRMED FROM CODE:**

- `$queryRawUnsafe` / `$executeRawUnsafe`: **zero occurrences anywhere in `backend/`.** All raw SQL uses tagged-template parameter binding. The only non-literal identifier input is `PORTAL_TABLES`, bound as an array parameter (`= ANY($1)`), not interpolated. **This is a clean bill of health on SQL injection.**
- `prisma.$transaction`: **11 sites** — `ticketRoutes.js:256,422,503,548,753,1166,1258`; `adminRoutes.js:489`; `devDataTools.js:129,181,207`
- `$executeRaw`: **7 sites** — `adminRoutes.js:491`; `dev/notifications.js:433`; `devDataTools.js:389,438`; `devDiagnostics.js:795,808,821`
- `$queryRaw`: **31 sites** — `server.js:68`; `adminRoutes.js:664,671`; `dev/monitoring.js:97,451,507,514,519`; `dev/notifications.js:340,350`; `devEnvironment.js:382`; `devDiagnostics.js:115,118,150,194,212,216,235,268,295,333,364,386,450,459,483,572,592,615,673,699,720,752`; `devDataTools.js:376,429`

Of those 31, roughly 20 read PostgreSQL system catalogs. **This single fact decides section 8.**

The most consequential raw statement is `adminRoutes.js:491`:

```sql
select set_config('app.dev_override', 'on', true)
```

executed **inside** the `$transaction` at `:489`, immediately before a `profile.update`. The third argument makes the setting transaction-local, and the `protect_dev_accounts()` trigger (`12_dev_role_and_comment_lifecycle.sql:142-170`) reads it via `current_setting('app.dev_override', true)`. **Both statements must run on the same connection.** Prisma interactive transactions pin a connection, and Hyperdrive honours that, so this survives — but it is the one thing in the whole port that must be explicitly verified rather than assumed.

## 4.6 Services layer

| Service | Purpose | Migration note |
|---|---|---|
| `authCache.js` | 30 s session cache | **Delete** (section 10) |
| `pushService.js` | `sendToUser` (`:76`), `notify` (`:152`), `notifyMany` (`:197`) | `web-push` must be reimplemented; broadcast must become a Queue |
| `cloudinaryService.js` | SHA-1 signing, `buildDeliveryUrl`, `deleteImage`, `isPublicIdWithinFolder` (the attachment IDOR guard, `:173`) | Rewrite for R2 (section 11) |
| `moderationService.js` | word cache (30 s, 400-term cap) plus `evaluateComment` | KV / Hyperdrive cache; CPU concern |
| `settingsService.js` | `app_settings` singleton cache (10 s) | Hyperdrive query cache |
| `auditService.js` | `auditLog.create` | Unchanged |
| `ticketService.js` | includes, visibility, serialisation, `recordEvent` | Unchanged |
| `domainPolicy.js` | signup domain allow/block plus self-heal | Unchanged |
| `registrationPolicy.js` | signup gate | Unchanged |
| `featureFlagService.js` | flags plus `sha256`-based percentage rollout (`:211-215`) | Unchanged |
| `devTelemetry.js` | 6 in-memory structures plus sampler | **Rewrite** (section 16) |
| `devEnvironment.js` | `process`/`os`/`fs` inspection | **Rewrite / partially remove** |
| `devDiagnostics.js` | 12 + 6 + 4 catalog `$queryRaw` | Unchanged **iff** PostgreSQL stays |
| `devDataTools.js` | test-data generate/cleanup/reconcile | Unchanged |
| `devInspect.js`, `devGuards.js` | allow-listed record reader; typed-confirmation gates; `safeJson` redaction | Unchanged |

## 4.7 Logging, errors, request context

`lib/logger.js` writes structured JSON to `process.stdout`/`stderr` (`:134,147-149`), level from `LOG_LEVEL`/`NODE_ENV`. `securityLog` is a distinct channel, emitted for 401/403 at `errorHandler.js:114` and for DEV denials at `auth.js:141`.

`middleware/requestContext.js` assigns `req.id = randomUUID()` (`:26,49`), sets `X-Request-Id`, times with `process.hrtime.bigint()` (`:57,62`), and on `res.'finish'` calls `recordRequest()` (`:84`) plus an access-log line. Health checks are excluded from the access log — which is why `server.js:74` logs `health.db_unreachable` explicitly.

`middleware/errorHandler.js:99` pushes 5xx into the telemetry error ring. `middleware/maintenance.js:28` reads cached settings and, only when maintenance is on, runs `optionalAuth` inline (`:42`) to resolve a staff exemption; exempt paths are `/api/auth/*` and `/api/admin/settings` (`:26`).

`X-Request-Id` propagation is worth preserving verbatim: `/api/dev/trace/:requestId` (`monitoring.js:574`) joins the request ring, the error ring **and** `auditLog.findMany` filtered on `metadata.requestId` (`:595`) — a JSON path filter that works on PostgreSQL JSONB and is a further argument against D1.

## 4.8 What the backend does not have

**CONFIRMED FROM CODE — all four absences are load-bearing for the migration decision:**

- **No cron, no queue, no worker, no scheduled job of any kind.** The only recurring work in the entire system is an external GitHub Actions curl.
- **No retention or cleanup for `notifications` or `audit_logs`.** Both are append-only and unbounded. This is the root cause of the Supabase 500 MB cliff.
- **No email/SMTP.** Signup uses `email_confirm: true`, so **email verification is effectively disabled** (`USAGE_AUDIT.md:706,760`). Password reset relies on Supabase's built-in mailer.
- **No payment integration.** Nothing to migrate.

Two dead enum paths confirm the absence of a scheduler: `SLA_BREACH` and `POLL_OPENED` are declared in `NotificationType` but nothing emits them (`USAGE_AUDIT.md:801-802`).

---

# 5. Dependency Compatibility Audit

## 5.1 Backend dependencies

`backend/node_modules` measures **219.1 MB** on disk (verified), but that is mostly Prisma query engines and dev tooling; the shipped Worker bundle is a separate question addressed in 5.3.

| Dependency | Version | Current purpose | Worker compatible | Pages compatible | Migration risk | Replacement required |
|---|---|---|---|---|---|---|
| `express` | ^4.19.2 | HTTP framework, 9 routers, 131 endpoints | **No** — Node `http.Server`, `req`/`res` streams, `app.listen` | n/a | **HIGH** | **Hono.** Closest routing/middleware semantics; first-class Workers support. About 131 handler signatures change from `(req,res,next)` to `(c)`. |
| `@prisma/client` | ^5.15.0 | ORM, 23 models, 11 transactions, 38 raw SQL sites | **No at 5.15** — requires driver adapters, GA only from 6.x and restructured in 7.x | n/a | **HIGH** | **Prisma 7.x + `@prisma/adapter-pg` + `nodejs_compat`** (CONFIRMED FROM VENDOR DOCS, Prisma "Deploy to Cloudflare Workers & Pages", v7.10.0). Two major-version bumps: generated-client output moves, `prisma.config.ts` replaces `datasource.url` in the schema, `PrismaClient({ adapter })` becomes required. |
| `express-rate-limit` | ^7.3.1 (7.5.1 installed) | 11 purpose-specific limiters | **No** — `MemoryStore` is per-process; Express-coupled | n/a | **HIGH** | **Durable Object counter** (section 14). The native CF rate-limit binding cannot express 5 min / 15 min / 1 h windows — only 10 s or 60 s (CONFIRMED FROM VENDOR DOCS). |
| `web-push` | ^3.6.7 | VAPID signing plus RFC 8291 payload encryption | **No** — `crypto.createECDH`/`diffieHellman` and the Node `https` agent | n/a | **HIGH** | Reimplement on **Web Crypto**: ES256 VAPID JWT via `subtle.sign`, and aes128gcm via ECDH P-256 + HKDF-SHA256 + AES-GCM (`subtle.deriveBits`/`encrypt`). All primitives exist in `workerd`. Must be verified against FCM, Mozilla autopush and Apple separately. |
| `cors` | ^2.8.5 | explicit-allowlist CORS | **No** — Express middleware | n/a | LOW | `hono/cors` with the same allowlist read from a binding |
| `helmet` | ^7.1.0 | API security headers | **No** — Express middleware | n/a | LOW | `hono/secure-headers` |
| `compression` | ^1.7.4 | gzip responses | **No** — Node stream transform | n/a | LOW | **Delete.** Cloudflare compresses at the edge; keeping this is wasted CPU. |
| `dotenv` | ^16.4.5 | loads `backend/.env` at import | **No** — `fs` plus `path` | n/a | LOW | **Delete.** `wrangler secret put` plus `[vars]`; `.dev.vars` locally. |
| `zod` | ^3.23.8 | 6 validator modules | **Yes** — pure JS | Yes | **NONE** | Keep unchanged |
| `@supabase/supabase-js` | ^2.45.4 | `auth.getUser`, `auth.admin.createUser`, `auth.admin.listUsers` | **Yes** — `fetch`-based | Yes | LOW | Keep for the two admin calls; **replace `getUser` with local JWKS verification** (section 10) |
| `prisma` (dev) | ^5.15.0 | CLI: generate, migrate, studio | n/a (build-time) | n/a | MED | Upgrade with the client |
| `dotenv-cli` (dev) | ^7.4.2 | feeds `.env` to the Prisma CLI | n/a | n/a | NONE | Keep — now pointed at `.dev.vars` |
| `nodemon` (dev) | ^3.1.0 | dev reload | n/a | n/a | NONE | Replace with `wrangler dev` |

### Node API categories, checked explicitly

| Requirement | Present in this codebase? | Evidence |
|---|---|---|
| Filesystem access | **Yes, once** — `readFile('<backendRoot>/package.json')` | `devEnvironment.js:38,277` |
| Native binaries | **No** in the runtime path. `sharp` is frontend dev-only with committed output | `frontend/package.json:34`; `generate-icons.mjs:5` |
| Raw TCP sockets | **No direct use.** Prisma/`pg` needs TCP, satisfied by Workers `connect()` under `node_compat`, or removed entirely by Hyperdrive | — |
| Long-running processes | **Yes** — `setTimeout` sampler | `devTelemetry.js:514,523` |
| Child processes | **No occurrences** | verified |
| Node crypto incompatibilities | **Yes, one** — `web-push`'s ECDH | `pushService.js:93` |
| Unsupported Node APIs | **Yes** — `process.memoryUsage/cpuUsage/_getActiveHandles`, `os.*` | `devEnvironment.js:480-524` |
| Persistent server state | **Yes — 10 stores** | 4.3 |
| Express server lifecycle | **Yes** — listen/close/SIGTERM/`$disconnect` | `server.js:128-209` |

## 5.2 Frontend dependencies

Every frontend dependency is browser-only, so **Cloudflare Pages / Workers static-assets compatibility is 100%.** The frontend migration is a hosting change, not a code change.

| Dependency | Version | Purpose | Pages compatible | Risk | Action |
|---|---|---|---|---|---|
| `react` / `react-dom` | ^19.2.7 | UI | Yes | NONE | Keep |
| `react-router-dom` | ^7.18.2 | SPA routing | Yes — needs an SPA fallback rule | NONE | Keep; set `not_found_handling: "single-page-application"` |
| `@supabase/supabase-js` | ^2.112.2 | browser auth only | Yes | NONE | Keep |
| `recharts` | ^3.9.2 | admin analytics charts | Yes | NONE | Keep (lazy-loaded, staff-only) |
| `lucide-react` | ^1.24.0 | icons | Yes | NONE | Keep |
| `@tailwindcss/vite` | ^4.3.2 | build plugin | Yes | NONE | Keep (misplaced in `dependencies`; belongs in `devDependencies`) |
| `vite` (dev) | ^8.1.1 (Rolldown) | bundler | Yes | LOW | Keep; **fix the `manualChunks` separator bug first** (3.1) |
| `sharp` (dev) | 0.35.3 pinned exact | icon generation | n/a — output committed | NONE | Keep |
| `postcss` + `autoprefixer` (dev) | ^8.5.17 / ^10.5.2 | **declared but unused** — no config file exists | n/a | NONE | Remove |
| `eslint` plus 3 plugins (dev) | ^10.6.0 | lint | n/a | NONE | Keep |

`frontend/package.json` has **no `engines` field**, so the build's Node version is unpinned. Pin it in `wrangler.jsonc`/CI to avoid silent toolchain drift during migration.

## 5.3 Worker bundle size

**CONFIRMED FROM VENDOR DOCS:** the Workers script size limit is **3 MB gzipped on Free** and 10 MB on Paid; Prisma's own docs flag this explicitly ("if your application bundle with Prisma ORM exceeds that size, we recommend upgrading to a paid Worker plan").

**ASSUMPTION:** with the driver-adapter path (no Rust query engine binary in the bundle) plus Hono, zod and the Supabase JS client, the API Worker lands in the **1-3 MB gzipped** range. That is comfortable on Paid and marginal on Free.

**RECOMMENDATION:** treat Workers Paid as a requirement, not an optimisation. Section 18 shows the workload needs it anyway.

## 5.4 The moderation regex warm-up — the sharpest CPU finding

**CONFIRMED FROM CODE.** `backend/src/lib/textModeration.js` (671 lines) compiles each blocked term into a regex with nested bounded quantifiers. Its own comments record the cost:

- one 12-character term becomes a **497-character pattern** (`:332-333`)
- the first exec of each pattern costs **~29 ms of blocked event loop**, and is **~2,900x more expensive than subsequent passes** (`:331-337`)
- `warmPatternCache` pays this at boot instead: **400 terms compiled in 1,965 ms** (`server.js:152`), turning first-comment latency from **4,782 ms to 163 ms (29x)**
- steady state is **~1.56 ms per comment** at 400 terms against a 1,944-character body (`LOAD_TESTING.md:53-58`; `capacity-model.mjs:24-36`)
- measured single-process ceiling: **~470 comment submissions/sec** (`LOAD_TESTING.md:58`)

**The problem in Workers:** there is no boot. `patternCache` (`:275`) is per-isolate, and isolates are created and evicted continuously. Every new isolate pays the compile cost on its first comments.

**On the Workers Free plan this is fatal** — 10 ms CPU per invocation, versus ~29 ms for a single uncached term. **On Workers Paid it is survivable**: the default limit is 30 s of CPU per invocation, and the worst realistic case is one comment paying part of the 1,965 ms once per cold isolate.

Cost impact, computed: at Scenario C there are ~9,000 comments/month (`USAGE_AUDIT.md:604`). Even if **every** comment landed on a cold isolate and paid the full 1,965 ms — an absurd upper bound — that is 17.7 M CPU-ms, which alongside the ~22.5 M from ordinary traffic pushes past the 30 M included and costs `(40.2M - 30M) / 1M x $0.02 = ~$0.20/month`. Financially irrelevant. **Operationally it is a latency problem, not a cost problem**: some students would see a multi-second comment post.

**RECOMMENDATION (Phase 7, not a blocker):** replace the per-term regex with a single Aho-Corasick / trie matcher over the already-normalised text. The normalisation and prefilter machinery already exists in `textModeration.js`. That makes compilation microseconds instead of seconds and removes the warm-up concept entirely. Measure before and after with the existing `scripts/verify-warmup.mjs` and `scripts/bench-moderation.mjs`.

**Correction to an existing document, relevant to capacity planning:** `LOAD_TESTING.md:74-80` derives a demand of ~833 comment submissions/sec from "5,000 users x 10 comments/min" and concludes a single process is 1.8x short. The comment limiter is **20 per 5 minutes = 4/min** (`rateLimiter.js:196-199`; `RATE_LIMITS.md:45`), so the real ceiling on demand is `5,000 x 4 / 60 = ~333/sec` — *below* the measured 470/sec. The document's only capacity conclusion is inverted by its own rate limit.

---

# 6. API Route Compatibility Matrix

## 6.1 Classification summary

131 endpoints. Classification assumes the **recommended** target (Hono + Prisma 7 + Hyperdrive + PostgreSQL). A parallel D1 column is given because the difference is stark.

| Class | Count (Hyperdrive + PostgreSQL) | Count (D1) |
|---|---:|---:|
| **GREEN** — direct migration, mechanical rewrite only | **106** | 41 |
| **YELLOW** — compatible with architectural changes | **17** | 42 |
| **RED** — requires redesign | **8** | **48** |

That comparison is the section 8 conclusion in one table: **choosing D1 turns roughly 40 working endpoints into broken ones.**

## 6.2 GREEN — direct migration (106)

These need only the Express-to-Hono mechanical rewrite: `req.params`/`req.query`/`req.body` become `c.req.param()`/`c.req.query()`/`await c.req.json()`, `res.json(x)` becomes `c.json(x)`, `res.status(n)` becomes `c.json(x, n)`, `next(err)` becomes `throw`, `req.ip` becomes `c.req.header('CF-Connecting-IP')`. Prisma calls and raw SQL are unchanged.

| Router | Endpoints | Notes |
|---|---|---|
| root | `GET /`, `GET /health` | drop `prisma.$disconnect`; keep `SELECT 1` (`server.js:68`) |
| `/api/auth` | all 4 — `POST /check-email`, `POST /signup`, `GET /me`, `PATCH /me` | `supabaseAdmin.auth.admin.createUser` (`authRoutes.js:112`) is a `fetch` call and works in Workers. `invalidateUser()` (`:238`) becomes a KV/DO delete. |
| `/api/tickets` | 18 of 19 | includes all 7 `$transaction` sites and all 9 `recordEvent` calls. `notify()` calls become `c.executionCtx.waitUntil(...)`. |
| `/api/departments` | all 8 | `cacheFor(60,{staleSeconds:300})` on `GET /` (`departmentRoutes.js:82`) maps directly onto `Cache-Control` |
| `/api/notifications` | all 7 | `pushSubscription.upsert` (`:193`) unchanged |
| `/api/announcements` | 5 of 7 | `GET /`, `DELETE /:id`, `POST /polls`, `POST /polls/:id/vote`, `PATCH /polls/:id/close` |
| `/api/feedback` | 7 of 8 | all reads and admin writes |
| `/api/admin` | 18 of 20 | includes `GET /analytics` with its two `date_trunc` raw queries (`:664,671`), all moderation queues, `POST /tickets/:id/reveal` with its awaited audit gate (`:1275`), `GET /audit` |
| `/api/dev` | about 39 of 55 | everything reading application tables or PostgreSQL catalogs: `whoami`, `registry`, `permissions`, `users`, `users/:id`, `users/:id/view-as`, `tickets`, `tickets/:id`, `audit`, `audit/facets`, `timeline`, `notifications`, `notifications/push-state`, `notifications/queue`, `db/diagnostics` (12 catalog queries), `db/models`, `db/records`, `orphans` (6 queries incl. `auth.users` joins), `connections` (3 `pg_stat_activity` queries), `flags` x6, `simulate` x2, `test-data` x2, `cleanup/preview`, `cleanup/execute`, `reconcile`, `reconcile/apply`, `system-config`, `emergency` x4, `api-catalog` |

Three GREEN items deserve a note because the move *improves* them:

- `GET /api/tickets/track/:ticketNumber` (`ticketRoutes.js:1306`) — no auth, no validator, a narrow select of 8 non-identifying fields, and a uniform 404 for both "missing" and "private" (`:1326-1330`) precisely because ticket numbers are sequential (`SRC-` + `lpad(nextval,6,'0')`, `01_post_migration.sql:68-74`). **This is correctly designed.** In Workers it also becomes a natural edge-cache candidate.
- `GET /api/admin/maintenance` (`adminRoutes.js:145`) — `cacheFor(30,{scope:'public'})`, no auth, identical for every caller. **The one endpoint in the app that can genuinely be cached at the Cloudflare edge.**
- `GET /api/departments` — `private, max-age=60, stale-while-revalidate=300, Vary: Authorization`. Browser caching already works; edge caching stays off because of `Vary`.

## 6.3 YELLOW — compatible with modifications (17)

| Endpoint | What breaks | Cloudflare replacement |
|---|---|---|
| `POST /api/tickets/:id/comments` (`:701`) | moderation regex compile per cold isolate (5.4) | Works on Paid. Optimise the matcher in Phase 7. |
| `PATCH /api/tickets/:id/comments/:commentId` (`:817`) | same | same |
| `POST /api/feedback` (`:75`) | same (`moderationService`) | same |
| `PATCH /api/admin/users/:id/role` (`:496`) | `$executeRaw set_config('app.dev_override','on',true)` plus `profile.update` **must share a connection** (`:489-491`) | Prisma interactive transaction over Hyperdrive pins a connection. **Must be explicitly verified**, not assumed. |
| `POST /api/admin/users` (`:231`) | `supabaseAdmin.auth.admin.createUser` | Works over `fetch`; keep. Becomes RED only if auth migrates off Supabase. |
| `POST /api/client-errors` (`clientErrorRoutes.js:69`) | writes to the in-memory error ring (`:85`) | Durable Object ring, so `trace/:requestId` can still join it |
| `GET /api/dev/overview` (`overview.js:68`) | mixes 8 DB counts (fine) with `processMetrics()` and the telemetry rings | Split: DB counts stay; process/ring fields come from Analytics Engine or are dropped |
| `GET /api/dev/health` (`monitoring.js:66`) | `process.uptime()`, `process.version`, `eventLoopLag` | Keep the DB/settings/word-cache probes; drop the process card |
| `GET /api/dev/cache` (`configuration.js:209`) | reports `authCacheStats` plus `_wordCacheState` | Rewrite to report KV / Hyperdrive / DO cache state |
| `POST /api/dev/cache/clear` (`:269`) | `invalidateUser`/`invalidateAllSessions` on a local Map | KV/DO deletes; **note the consistency change** — KV is eventually consistent up to about 60 s |
| `POST /api/dev/emergency/revoke-sessions` (`emergency.js:275`) | `invalidateAllSessions()` | Bump a global `sessionEpoch` in the DB and compare during verification. **Strictly better than today**: currently it only clears one process's Map. |
| `POST /api/dev/notifications/push-test` (`:177`) | `web-push` | new Web Crypto push implementation |
| `POST /api/dev/notifications/queue/prune` (`:423`) | nothing technically | unchanged; listed because it shares the push module |
| `GET /api/dev/dependencies` (`monitoring.js:365`) | `readFile('package.json')` (`:277`), `os.*`, `process.*`, `AbortController` plus `setTimeout` around a Cloudinary `/ping` | build-time constants; drop OS fields; keep the DB / Supabase / R2 reachability probes |
| `GET /api/dev/environment` (`configuration.js:74`) | `process.env[key]` and `Object.keys(process.env)` (`devEnvironment.js:215,247`) | explicit key manifest plus presence check against the `env` binding. **Security improvement**: enumeration is replaced by an allow-list. |
| `GET /api/dev/deployment` (`:85`) | `readFile`, `os.*`, `process.*`, `RENDER_GIT_COMMIT` | inject commit/branch/build-time via `wrangler` `define`; use `CF_VERSION_METADATA` |
| `PATCH /api/announcements/:id` (`:197`) | broadcast on draft-to-published | Queue (same as `POST /`) |

## 6.4 RED — requires redesign (8)

| Endpoint | Why RED | Required redesign |
|---|---|---|
| `POST /api/announcements` (`:156`) | On publish: `profile.findMany` over every active student (`pushService.js:49`) then `notification.createMany` of up to 10,000 rows (`:201`) then an **un-awaited async IIFE** fanning out up to 10,000 HTTPS pushes in chunks of 50 **after the response is sent** (`:206-217`). A Worker cannot run detached work after the response. Already the documented **#1 critical bottleneck, failing at 1,000-2,000 students** (`USAGE_AUDIT.md:1457`). | **Cloudflare Queues.** Handler: insert rows in batches, enqueue one message per 50 recipients, return. Consumer Worker: send pushes, retry with the queue's own backoff, dead-letter permanent failures. Cost: `10,000 / 50 = 200` messages x 3 ops x 4 broadcasts/month = **2,400 ops/month, free**. |
| `POST /api/uploads/signature` (`uploadRoutes.js:43`) | Cloudinary-specific: SHA-1 signature over `folder`, `public_id`, `allowed_formats`, `transformation`, `max_bytes`, `resource_type` (`cloudinaryService.js:126-142`) | R2 presigned `PUT` (AWS SigV4) or a Worker-mediated upload with magic-byte validation. **Must preserve all five constraints** — see 11.4. |
| `DELETE /api/uploads/:publicId(*)` (`:127`) | `fetch` to `api.cloudinary.com/.../image/destroy` with SHA-1 signing (`cloudinaryService.js:234`) | `env.BUCKET.delete(key)`. Keep the `isPublicIdWithinFolder` IDOR guard (`:173`) and the `ticketAttachment.findFirst` ownership check (`uploadRoutes.js:156`) verbatim. |
| `GET /api/dev/metrics` (`monitoring.js:169`) | `processMetrics()` uses `memoryUsage`, `cpuUsage`, `os.loadavg/freemem/totalmem/cpus/uptime`, `process._getActiveHandles/_getActiveRequests` (`devEnvironment.js:480-524`). **None exist in Workers.** | Keep the 6 exact row counts. Replace process/OS cards with Workers Analytics Engine plus the GraphQL Analytics API: request counts, CPU-time percentiles, error rates, subrequest counts. Anything with no equivalent must be **removed, not faked**. |
| `GET /api/dev/requests` (`:262`) | reads the 500-entry in-memory access ring | Analytics Engine data points written per request (method, route, status, duration), queried via the SQL API |
| `GET /api/dev/errors` (`:208`) plus `POST /api/dev/errors/clear` (`:238`) | reads/clears the 200-entry error ring; the clear also resets `routeStats` | Durable Object ring — single writer, strongly consistent, and `trace/:requestId` needs to join it against the request stream |
| `GET /api/dev/performance` (`:385`) | `routeStats` percentiles plus slowest requests | Analytics Engine percentiles |
| `POST /api/dev/performance/probe` (`:422`) | 1-20 iterations of `SELECT 1` plus `profile.findUnique` plus settings plus `ticket.findMany`, timed with `process.hrtime.bigint()` | Keep the probe; swap the clock for `Date.now()`. **Semantics change and must be documented**: it now measures one isolate's path to one Hyperdrive pool, not a fixed server. |
| `GET /api/dev/trace/:requestId` (`:574`) | joins request ring, error ring and an `auditLog` JSON-path filter (`:595`) | The audit half is GREEN. The ring half needs the DO. |

**Every RED item except the two upload routes is DEV-only diagnostics.** No student-facing feature is in the RED column. That is the strongest single argument that this migration is tractable.

## 6.5 Route-level detail, applied to the three highest-risk endpoints

### `POST /api/announcements` — RED

```
Method/path       POST /api/announcements
Purpose           Create an announcement as a draft, or publish it and notify every active student
Auth required     Yes - requireAuth
Authz required    Yes - requireStaff (REP and above)
Validation        validateBody(announcementSchema)
DB operations     announcement.create (:164)
                  [on publish] profile.findMany({ where: { isActive: true } })  pushService.js:49
                  [on publish] notification.createMany(...)                     pushService.js:201
External calls    web-push sendNotification x up to 10,000, chunked 50           pushService.js:207-209
File operations   none
Dependencies      @prisma/client, web-push
Worker compat     RED - detached post-response work; unbounded outbound subrequests
Complexity        HIGH - new Queue producer plus consumer Worker plus DLQ
Target            Handler writes rows and enqueues; QUEUE consumer sends pushes with retry/DLQ
Why it improves   A per-recipient failure no longer takes the batch with it, retries become the
                  platform's job, and the request returns in milliseconds instead of holding a
                  connection through 10,000 HTTPS calls.
```

### `PATCH /api/admin/users/:id/role` — YELLOW

```
Method/path       PATCH /api/admin/users/:id/role
Purpose           Change a role, with rank checks and a last-super-admin floor
Auth/Authz        requireAuth -> requireAdmin -> adminWriteLimiter -> validateBody(roleSchema)
                  plus canManageAccount and canGrantRole  (config/roles.js:222,271)
DB operations     profile.findUnique (:504); profile.count (:443)
                  $transaction (:489):
                    tx.$executeRaw`select set_config('app.dev_override','on',true)`  (:491)
                    tx.profile.update (:486)
                  auditLog.create (:538)
Side effects      invalidateUser(id) (:536)
Worker compat     YELLOW - the GUC is transaction-local, so both statements must share a connection
Target            Unchanged Prisma interactive transaction over Hyperdrive
Validation test   Promote and demote a DEV account through the API and assert the
                  protect_dev_accounts() trigger (12_dev...sql:142-170) still fires on a
                  non-override path. This is the single must-verify item of the whole port.
```

### `POST /api/uploads/signature` — RED

```
Method/path       POST /api/uploads/signature
Purpose           Issue a scoped, expiring, parameter-bound upload authorisation
Auth/Authz        requireAuth -> uploadLimiter (30/15min)
DB operations     none
External          none - pure signing
Crypto            crypto.createHash('sha1') over sorted k=v pairs plus secret  cloudinaryService.js:77-85
                  crypto.randomUUID() x2 for public_id and the anonymous folder segment (:110,114)
Signed limits     folder            server-chosen allow-list (:64-67)
                  public_id         server-generated UUID
                  allowed_formats   content-decoded validation - the malicious-upload defence (:120-124)
                  transformation    'q_auto:good,fl_strip_profile' - EXIF/GPS strip (:131-135)
                  max_bytes         5 MB, server-enforced (:136-138)
                  resource_type     'image' (:139-141)
                  TTL               600 s (:55)
Anonymity         ownerId ? `u/<id>` : `anon/<uuid>` - the anonymous path must NOT contain the
                  user id, because the bucket is public-read (:93-98)
Worker compat     RED - Cloudinary-specific
Target            R2 presigned PUT (SigV4) with the same TTL, plus Worker-side magic-byte
                  validation and a private bucket (11.4). Every one of the six constraints above
                  must have a named replacement or the migration is a security regression.
```

---

# 7. Supabase Database Audit

Source of truth: `backend/prisma/schema.prisma` (842 lines) plus all 14 files in `backend/prisma/sql/` (`00_schema.sql` through `13_dev_tools.sql`). All **CONFIRMED FROM CODE**.

## 7.1 Headline numbers

| Metric | Count | Note |
|---|---:|---|
| Tables in `public` | **23** | all 23 are also Prisma models; no SQL-only tables |
| Tables outside `public` touched | **3** | `auth.users`, `storage.buckets`, `storage.objects` |
| PostgreSQL enum types | **6** | plus 3 later `ALTER TYPE ... ADD VALUE` |
| Foreign-key constraints | **36** | **1 crosses into the `auth` schema** |
| Named CHECK constraints | **18** | |
| Indexes | ~75 | 23 PK plus ~52 secondary (9 unique, 8 effective partial, 2 expression) |
| Database functions | **15** | 6 trigger functions, 4 predicates, 1 generator, 4 protection/utility |
| Triggers | **10** | **2 of them on `auth.users`** |
| Tables with RLS enabled | **23 / 23** | |
| RLS policies (`public`) | **29** across 16 tables; 7 tables are RLS-on / policy-free (deny-all) | |
| RLS policies (`storage.objects`) | **5** | |
| Sequences | **1** | `public.ticket_number_seq` |
| Views / materialized views | **0** | |
| `CREATE EXTENSION` | **0** | relies on Supabase-preinstalled `pgcrypto` for `gen_random_uuid()` |
| Full-text search objects | **0** | no `tsvector`, `to_tsvector`, GIN, or `pg_trgm` |

## 7.2 Table inventory (23)

`profiles`, `departments`, `tickets`, `ticket_attachments`, `ticket_comments`, `ticket_events`, `ticket_votes`, `ticket_ratings`, `notifications`, `push_subscriptions`, `announcements`, `polls`, `poll_options`, `poll_votes`, `saved_views`, `app_settings`, `audit_logs`, `moderation_words`, `moderation_actions`, `portal_feedback`, `portal_ratings`, `feature_flags`, `dev_test_data_marks`.

Widest and most indexed:

- **`tickets`** (`00_schema.sql:50-77`) — 25 columns, **15 indexes**, 3 FKs, 2 trigger-maintained counters (`upvote_count`, `comment_count`), 2 `DOUBLE PRECISION` geo columns, and a `ticket_number` default of `public.next_ticket_number()` (`01_post_migration.sql:79-80`).
- **`ticket_comments`** (`00:93-104`, extended by `10` and `12`) — 20 columns after two migrations, including a `text[]` array (`moderation_categories`, `10:71-72`), soft-delete columns (`12:232-234`), and 4 indexes of which 2 are partial.
- **`app_settings`** — a **singleton enforced by `CHECK (id = 1)`** (`01:37-40`) with 16 columns accumulated across five migrations, including two nullable `TEXT[]` columns.

## 7.3 PostgreSQL-specific feature matrix

| Feature | Present | Evidence |
|---|---|---|
| `gen_random_uuid()` | **Yes** | `01:414-419`, `05:82`, `10:147`, `10:207`, `11:45`, `11:150`, `13:125` |
| `uuid` column type | **Yes, pervasive** — 40+ columns | Prisma `@db.Uuid` at `schema.prisma:135,196,207,233,...` |
| `jsonb` columns | **Yes — 4** | `ticket_events.metadata` (`00:114`), `saved_views.filters` (`00:222`), `audit_logs.metadata` (`00:248`), `feature_flags.metadata` (`13:68`) |
| JSONB operators | **Yes** — `->>` | `01:129-131` reading `auth.users.raw_user_meta_data` |
| JSONB path filter from application code | **Yes** | `dev/monitoring.js:595` filters `auditLog` on `metadata.requestId` |
| GIN / GiST indexes | **No** | none exist |
| Native enums | **Yes — 6 types** | `00:2,5,8,11,14,17`; extended at `03:19`, `04:14`, `12:39` |
| `timestamptz` | **Yes — 14 columns** | `10:87,90,161-162,218`; `11:78,80-81,170`; `12:233`; `13:71-72,133` |
| `timestamp(3)` without TZ | **Yes — 25 columns** | all Prisma-generated, `00:31-250` |
| Arrays (`TEXT[]`) | **Yes — 3 app columns** | `app_settings.allowed_domains`/`blocked_domains` (`00:232,234`), `ticket_comments.moderation_categories` (`10:72`) |
| Array functions | **Yes** | `FOREACH ... IN ARRAY` (`01:174,186`), `array_to_string` (`01:195`, `08:122`), `array_agg` (`08:102`), `unnest` (`08:104`), `array_length` (`09:80`), `storage.foldername(...)[1]` (`02:47`) |
| Full-text search | **No** | search uses Prisma `contains + mode:'insensitive'` = unindexed `ILIKE '%q%'` on 4 columns (`ticketService.js:791-794`) |
| PL/pgSQL functions | **Yes — 15** | see 7.4 |
| Triggers | **Yes — 10** | see 7.5 |
| Views / matviews | **No** | |
| RLS | **Yes — 23/23 tables**, 29 + 5 policies | see 7.6 |
| Partial indexes | **Yes — 8 effective** | `04:162-163`; `05:40-42`; `10:129-131`; `10:193-195`; `11:135-137`; `11:216-218`; `12:223-225`; `12:268-270` |
| Expression indexes | **Yes — 2** | `lower(ticket_number)` (`04:165-166`), `upper(btrim(matric_number))` (`12:223-225`) |
| CHECK constraints | **Yes — 18 named** | |
| Regex CHECK / `~` operator | **Yes** | `09:84-85` (UUID shape in a storage policy), `13:98` (flag-key shape) |
| `ON CONFLICT` | **Yes — 6** | `01:57,135,420`; `02:29-32`; `05:89`; `07:113` |
| `COUNT(*) FILTER (WHERE ...)` | **Yes** | `devDiagnostics.js:699,808`; `12:337-349` |
| `date_trunc`, `EXTRACT(EPOCH FROM ...)` | **Yes** | `adminRoutes.js:664,671`; `monitoring.js:519`; `devDiagnostics.js:235` |
| `UPDATE ... FROM (subquery)` | **Yes — 3** | `devDiagnostics.js:795,808,821` |
| CTEs / window functions / `RETURNING` / `GENERATED ALWAYS` | **No** | |
| Sequences | **Yes — 1** | `CREATE SEQUENCE public.ticket_number_seq` (`01:66`), `nextval` (`01:73`), `setval` (`01:106`) |
| `serial` / identity | **No** | `app_settings.id` is a plain `INTEGER DEFAULT 1` |
| `DO $$ ... $$` anonymous blocks | **Yes — 15** | which is what makes every SQL file re-runnable |
| `SECURITY DEFINER` + `SET search_path` | **Yes — 8 functions** | `01:121-122,157-158,316-317`; `04:43-44,63-64`; `06:80-81,95-96,175-176`; `12:60-61,75-76,145-146,183-184` |
| `RAISE EXCEPTION ... USING errcode` | **Yes** | `01:177-178,194-196`; `06:193-222`; `12:160-189` |
| GUC via `current_setting` / `set_config` | **Yes** | `current_setting('app.dev_override', true)` (`12:138`), written at `adminRoutes.js:491` |
| `current_user` / `pg_user.usesuper` | **Yes** | `06:121`, `12:139` |
| Column-level `GRANT`/`REVOKE` | **Yes — about 30 statements** | `06:140-157,269,273,332-333,383-384,404-406,426-427,432`; `10:263-265`; `11:245-246`; `12:397-398`; `13:164-165` |
| `IS DISTINCT FROM` | **Yes** | `06:192-219`, `12:316` |
| Catalog / `information_schema` introspection | **Yes, extensively** | `pg_constraint`, `pg_enum`, `pg_type`, `pg_policies`, `pg_trigger`, `pg_indexes`, `pg_class`, `pg_namespace`, `pg_proc`, `pg_get_functiondef`, `pg_stat_activity`, `pg_stat_user_tables`, `pg_stat_user_indexes`, `pg_stat_statements`, `pg_sequences`, `pg_total_relation_size`, `information_schema.columns/column_privileges/role_table_grants` |
| Trigger-type bitmask arithmetic | **Yes** | `tgtype & 16 = 16` (`12:454`) |
| Cross-schema FK | **Yes — 1** | `public.profiles.id -> auth.users.id` (`01:23-25`) |
| Realtime publication changes | **No** | no `ALTER PUBLICATION` anywhere; Realtime is future intent only (`01:281-282`) |

## 7.4 Database functions (15)

| Function | Language / attrs | Purpose |
|---|---|---|
`next_ticket_number()` | `sql`, volatile | `'SRC-' || lpad(nextval('ticket_number_seq'), 6, '0')`; wired as the `tickets.ticket_number` default. Replaced a random generator that could collide with the unique index. `01:68-74` |
`handle_new_user()` | `plpgsql`, security definer | Trigger on `auth.users` INSERT: creates the `profiles` row, lower-casing email, pulling `full_name`/`matric_number`/`faculty` from `raw_user_meta_data` with `->>` + `nullif`, `ON CONFLICT DO NOTHING`. **Makes signup atomic.** `01:118-138` |
`enforce_signup_email_domain()` | `plpgsql`, security definer | Trigger on `auth.users` BEFORE INSERT: reads the `app_settings` singleton into a `%ROWTYPE`, rejects blocked domains unconditionally, enforces `allowed_domains` when `restrict_signup_domains` is on, subdomain match via `LIKE '%.' || domain`, raises SQLSTATE 22023. `01:154-201` |
`sync_ticket_upvote_count()` | `plpgsql` | keeps `tickets.upvote_count` in step with `ticket_votes`, floored at 0. `01:215-227` |
`sync_ticket_comment_count()` | `plpgsql` | keeps `tickets.comment_count` honest; **redefined** at `12:287-327` to handle soft delete, restore and `is_internal` flips as UPDATE transitions |
`sync_poll_option_vote_count()` | `plpgsql` | `poll_options.vote_count` on INSERT/DELETE. `01:256-268` |
`sync_poll_option_votes()` | `plpgsql` | near-duplicate of the above that also moves the count when `option_id` changes. `04:126-145` — **both are live; see 7.8 Finding 1** |
`is_staff()` | `sql`, stable, security definer | `auth.uid()`'s profile has `role::text IN ('REP','ADMIN','SUPER_ADMIN','DEV') AND is_active`. Backs most RLS policies. **Defined 4x** — `01:312`, `04:40`, `06:76`, `12:56` |
`is_super_admin()` | `sql`, stable, security definer | `role::text IN ('SUPER_ADMIN','DEV')`. **Defined 3x** — `04:60`, `06:91`, `12:71` |
`is_client_session()` | `sql`, stable | `current_user IN ('anon','authenticated')` — distinguishes PostgREST browser traffic from Prisma/psql. `06:116-122` |
`protect_profile_privileged_columns()` | `plpgsql`, security definer | BEFORE UPDATE on `profiles`: on a client session that is not already super admin, refuses any change to `role`, `is_active`, `id`, `email`, `email_verified_domain`, `department_id`, using `IS DISTINCT FROM` and SQLSTATE 42501. `06:172-226` |
`dev_override_active()` | `plpgsql`, stable | true when `current_setting('app.dev_override', true) = 'on'` **or** the session role is superuser. The DEV-manages-DEV escape hatch. `12:130-140` |
`protect_dev_accounts()` | `plpgsql`, security definer | BEFORE UPDATE on `profiles`: if `OLD.role = 'DEV'` and no override, blocks demotion and deactivation. `12:142-170` |
`protect_dev_deletion()` | `plpgsql`, security definer | BEFORE DELETE on `profiles`: blocks deleting a DEV row without the override. Separate function because BEFORE DELETE has no `NEW`. `12:180-192` |
`touch_updated_at()` | `plpgsql` | sets `NEW.updated_at = now()`; attached to `feature_flags`. `13:178-185` |

## 7.5 Triggers (10)

| Trigger | Table | Timing | Function | Evidence |
|---|---|---|---|---|
| `on_auth_user_created` | **`auth.users`** | AFTER INSERT | `handle_new_user()` | `01:140-143` |
| `on_auth_user_check_domain` | **`auth.users`** | BEFORE INSERT | `enforce_signup_email_domain()` | `01:203-206` |
| `trg_ticket_votes_count` | `ticket_votes` | AFTER INSERT/DELETE | `sync_ticket_upvote_count()` | `01:229-232` |
| `trg_ticket_comments_count` | `ticket_comments` | AFTER INSERT/DELETE/**UPDATE** | `sync_ticket_comment_count()` | `01:250-253`, redefined `12:329-332` |
| `trg_poll_votes_count` | `poll_votes` | AFTER INSERT/DELETE | `sync_poll_option_vote_count()` | `01:270-273` |
| `poll_votes_sync` | `poll_votes` | AFTER INSERT/UPDATE/DELETE | `sync_poll_option_votes()` | `04:147-150` |
| `trg_protect_profile_columns` | `profiles` | BEFORE UPDATE | `protect_profile_privileged_columns()` | `06:228-231` |
| `trg_protect_dev_accounts` | `profiles` | BEFORE UPDATE | `protect_dev_accounts()` | `12:172-176` |
| `trg_protect_dev_deletion` | `profiles` | BEFORE DELETE | `protect_dev_deletion()` | `12:194-198` |
| `feature_flags_touch_updated_at` | `feature_flags` | BEFORE UPDATE | `touch_updated_at()` | `13:187-192` |

## 7.6 Row Level Security and column privileges

RLS is enabled on **all 23 tables** (`01:287-303`; `10:247-248`; `11:242-243`; `13:161-162`). `FORCE ROW LEVEL SECURITY` is deliberately **not** used, preserving the table-owner bypass (`06:50-52`).

29 policies span 16 tables. **7 tables are RLS-on with zero policies (deny-all by design):** `audit_logs` (`06:520`), `moderation_words`, `moderation_actions` (`10:250-258`), `portal_feedback`, `portal_ratings` (`11:228-246`), `feature_flags`, `dev_test_data_marks` (`13:149-165`). `06:565-575` even ships a query to detect *unintentional* cases of this.

Beyond RLS, ~30 column-level `GRANT`/`REVOKE` statements form what `06_security_hardening.sql:41-52` calls the primary DB-layer control, **because column privileges are checked before RLS**. The most security-relevant:

| Statement | Purpose | Evidence |
|---|---|---|
| `REVOKE SELECT (author_id) ON tickets` | **anonymity enforced at the database layer** | `06:269` |
| `REVOKE SELECT (actor_id) ON ticket_events` | same, for the timeline | `06:273` |
| `REVOKE UPDATE ON profiles` then `GRANT UPDATE (full_name, matric_number, faculty, department, avatar_url)` | students can edit only 5 columns | `06:140-145` |
| `REVOKE UPDATE (upvote_count, comment_count, ticket_number, author_id) ON tickets` | counters cannot be forged | `06:332-333` |
| `REVOKE UPDATE ON notifications` then `GRANT UPDATE (is_read)` | only the read flag is writable | `06:426-427` |
| `REVOKE INSERT, UPDATE, DELETE ON ticket_events` | the timeline is append-only from the API's side | `06:497` |
| `REVOKE SELECT` on 7 moderation columns of `ticket_comments` | clients cannot see moderation state | `10:263-265` |
| `REVOKE UPDATE (deleted_at, deleted_by) ON ticket_comments` | soft delete is server-only | `12:397-398` |

**Important nuance, and the source of a documentation conflict:** `01:279`, `10:242`, `11:229` say the API connects with the `service_role` key, while `06:41-52` says Prisma connects as the table owner `postgres`. `USAGE_AUDIT.md:418` confirms both paths exist and **neither is subject to RLS**. Either way, the conclusion holds: **RLS is defence-in-depth, not the runtime authorisation control.** The controls that *do* apply to the API's own writes are the triggers, the CHECK constraints and the column grants — and those are what a migration must carry across first.

## 7.7 Supabase coupling — the hard dependency

### Storage (`02_storage.sql`, `09_storage_anonymous.sql`)

A bucket row is inserted **directly into `storage.buckets`** (`02:21-32`): id `ticket-attachments`, `public = true`, `file_size_limit = 5242880`, `allowed_mime_types = array['image/jpeg','image/png','image/webp','image/heic']`, upserted with `ON CONFLICT DO UPDATE`. Five policies on `storage.objects` (`02:43-72`, `09:71-86`) enforce owner-folder writes and public reads.

`09_storage_anonymous.sql` exists because the owner-folder scheme **leaked the author's user id in the public URL of an anonymous ticket's attachment** (`09:8-26`); anonymous uploads move to `anon/<uuid>/<uuid>.ext`, with no UPDATE/DELETE policy granted on that prefix, deliberately (`09:88-98`).

**Current reality:** the live upload path has moved to Cloudinary (`uploads.js:2,10,177`), and `ticket_attachments.storage_path` now holds a Cloudinary `public_id`. Pre-migration rows still hold Supabase paths and are detected and served from Storage (`uploads.js:203-231`). **The bucket and its 5 policies are legacy read-only surface, not the write path.** `DEPLOYMENT.md:168-183` records that `09_storage_anonymous.sql` had **never been applied**, silently breaking anonymous submissions with attachments.

### `auth.users` — the single hardest coupling

| Coupling | Evidence | Migration impact |
|---|---|---|
| **FK `profiles.id -> auth.users(id) ON DELETE CASCADE`** | `01:20-27` | The only cross-schema FK. Deleting an auth user cascades through **most of the database**. |
| Trigger `on_auth_user_created` | `01:140-143` | Profile creation is a database-side effect of Supabase signup |
| Trigger `on_auth_user_check_domain` | `01:203-206` | Domain policy lives on a table you would not own |
| `raw_user_meta_data->>'full_name'/'matric_number'/'faculty'` | `01:129-131` | signup metadata contract |
| `auth.users.email` is the source of truth | `06:151`, `06:209-212` | the trigger refuses profile-side email edits |
| `auth.uid()` in policies and predicates | **~45 occurrences** across `01`, `02`, `04`, `06`, `12` | every RLS policy and both staff predicates break without a compatible `auth.uid()` |
| `anon` / `authenticated` roles | ~30 GRANT/REVOKE statements; `is_client_session()` tests `current_user IN ('anon','authenticated')` (`06:121`) | created by Supabase/PostgREST; on plain Postgres they must be created explicitly or every REVOKE fails |
| `auth.users` joined directly in application code | `devDiagnostics.js:450,459,483` — orphan detection | breaks if the identity store moves |

### Cascade blast radius from one `auth.users` delete

`auth.users` -> `profiles` (CASCADE) -> CASCADE to `tickets`, `ticket_comments`, `ticket_votes`, `ticket_ratings`, `notifications`, `push_subscriptions`, `announcements`, `poll_votes`, `saved_views`, `portal_ratings`; and `tickets` cascades onward to `ticket_attachments`, `ticket_comments`, `ticket_events`, `ticket_votes`, `ticket_ratings`; `announcements` cascades to `polls` -> `poll_options` -> `poll_votes`.

SET NULL (records deliberately preserved): `tickets.assigned_to_id`, `ticket_events.actor_id`, `app_settings.updated_by_id`, `audit_logs.actor_id`, `ticket_comments.moderated_by`/`deleted_by`, `moderation_words.created_by`, `moderation_actions.actor_id`, `portal_feedback.user_id`/`resolved_by`, `feature_flags.created_by`/`updated_by`, `dev_test_data_marks.created_by`, `profiles.department_id`.

**Feasibility read:** the schema is portable. `public` contains no Supabase-proprietary objects — one FK, two triggers and one JSONB metadata read are the entire `auth`-schema footprint, and Storage is already vestigial. What does *not* survive a lift-and-shift is the **authorisation layer**: 29 policies plus three predicates written against `auth.uid()` and the `anon`/`authenticated` roles. Because that layer is documented as *not* the runtime enforcement point, it can be re-implemented without an outage — but it must be re-implemented, or the safety net silently disappears.

## 7.8 Database findings that affect migration

**Finding 1 — `poll_options.vote_count` is double-counted (live bug).** Two AFTER-INSERT row triggers on `poll_votes` both increment the same column: `trg_poll_votes_count` (`01:270-273`) and `poll_votes_sync` (`04:147-150`). Neither file drops the other's trigger. **Every vote adds 2 and every delete subtracts 2**, so displayed poll tallies are 2x actual for any vote cast after `04` was applied. Fix: one `DROP TRIGGER` plus a reconciliation `UPDATE`, following the pattern already used for comment counts at `12:337-349`. **Fix this before any data migration**, or the wrong numbers get carried across and validated as correct.

**Finding 2 — two different timestamp types, sometimes in the same table.** 25 Prisma-generated columns are `TIMESTAMP(3)` (*without* time zone); 14 hand-written columns are `timestamptz`. `ticket_comments` has both. `schema.prisma` declares all of them as plain `DateTime` with no `@db.Timestamptz`, so **Prisma's own view of the schema disagrees with the database** and `prisma migrate diff` will propose type changes. Safe on Supabase because the session `TimeZone` is UTC; **move to a host whose default is not UTC and `now()` stored into a `timestamp` column shifts silently.** This is a concrete, named risk for any PostgreSQL host change.

**Finding 3 — Prisma index declarations drift from the applied SQL.** `schema.prisma:362,366,704-705,839-840` declare indexes that exist in SQL under different names with narrower (partial) definitions (`10:129`, `12:268`, `11:131-142`, `13:141-145`). A `prisma migrate dev` against this database would create Prisma-named duplicates and drop the hand-written partial ones. **Never run `prisma migrate dev` against production during this migration.**

**Finding 4 — `00_schema.sql` is a stale snapshot, not the current schema.** It predates `SUPER_ADMIN`/`DEV`, `DEPARTMENT_CHANGED`, the `ticket_number` default, `profiles.department_id`, `departments.category`, all 9 later `app_settings` columns and all 12 later `ticket_comments` columns. A fresh environment requires `00` through `13` **in order**, and three files contain statements that **cannot share a transaction** with the statements that use them (`03:14-16`, `04:11-13`, `12:16-27`) — hence `backend/scripts/apply-sql.mjs`, which sends statements individually. `08:23-27` records migration `07` already failing once by being pasted into the Supabase SQL editor's implicit transaction. **This is the exact procedure a staging environment must follow.**

**Finding 5 — `is_staff()` is defined 4x and `is_super_admin()` 3x.** `CREATE OR REPLACE` means the last one wins, so re-running an older file after `12` would **silently strip DEV of every RLS permission**. The copies are kept byte-identical for that reason, and `12:477-481` asserts the property by reading `pg_get_functiondef` for the literal `'DEV'`. Handled correctly today; a standing hazard during migration replays.

**Finding 6 — 16 foreign-key columns have no supporting index.** `ticket_comments.author_id`, `ticket_comments.moderated_by`, `ticket_comments.deleted_by`, `ticket_events.actor_id`, `ticket_ratings.user_id`, `announcements.author_id`, `polls.announcement_id`, `poll_votes.option_id`, `poll_votes.user_id`, `app_settings.updated_by_id`, `moderation_words.created_by`, `moderation_actions.actor_id`, `portal_feedback.resolved_by`, `feature_flags.created_by`, `feature_flags.updated_by`, `dev_test_data_marks.created_by`. Given the cascade radius above, each referential action requires a sequential scan of the child table. `ticket_comments.author_id` and `poll_votes.user_id` are the two that will hurt as the tables grow.

**Finding 7 — no search infrastructure.** Ticket search is `ILIKE '%q%'` against `description`, `location_text`, `ticket_number` and `faculty` (`ticketService.js:791-794`), none trigram-indexed, and the `lower(ticket_number)` expression index cannot serve a leading wildcard. Fine at ~36,000 rows; degrades past ~500,000 (`USAGE_AUDIT.md:1520`). **This is the one place where adding a PostgreSQL feature (`pg_trgm` + GIN) would pay off — and it is a reason to keep PostgreSQL, since D1 has no equivalent.**

**Finding 8 — no DB-level length bound on the two largest free-text columns.** `tickets.description` (`00:57`) and `ticket_comments.body` (`00:97`) have no CHECK, unlike `portal_feedback.description` (`11:126`). API validators cap them, but a direct connection can store arbitrarily large values. **Relevant to D1, whose maximum row size is 2 MB.**

**Finding 9 — `app_settings.allowed_domains`/`blocked_domains` are nullable in the database** (`00:232,234`) while `schema.prisma:604,606` declares them `String[] @default([])`, which cannot represent NULL. The plpgsql path defends itself with `coalesce(..., array[]::text[])` (`01:174,186`); the Prisma path does not.

## 7.9 Growth model

**ASSUMPTION** (inputs from `USAGE_AUDIT.md:604-619`, Scenario C: 10,000 registered, 5,000 MAU, 3,000 tickets/month):

| Table | Rows/month | MB/month | MB/year |
|---|---:|---:|---:|
| **`notifications` — announcement broadcast** | **40,000** | **10.0** | **120** |
| `notifications` — status + comment | ~15,000 | 3.8 | 45 |
| `ticket_comments` | 9,000 | 4.1 | 49 |
| `ticket_events` | 12,000 | 3.0 | 36 |
| `tickets` | 3,000 | 2.1 | 25 |
| `audit_logs` | ~5,000 | 1.8 | 21 |
| `poll_votes` + `ticket_votes` | ~12,000 | 1.2 | 14 |
| `portal_feedback` + `portal_ratings` | ~1,500 | 0.9 | 11 |
| `ticket_attachments` | 1,800 | 0.4 | 4 |
| Index overhead at ~40% | | ~11 | ~128 |
| **Total** | | **~38 MB** | **~450 MB** |

**Two conclusions drive the whole cost section:**

1. **Announcement broadcast rows are the single largest table by growth — 120 MB/year, more than tickets, comments and events combined**, and 69% of all notification rows (`USAGE_AUDIT.md:828`).
2. **The Supabase free 500 MB limit is crossed at roughly month 12-13** (`USAGE_AUDIT.md:621`, `:1478`). D1's free 500 MB limit is identical, so **D1 does not solve this** — only a retention policy does.

There is **no retention or cleanup job for `notifications` or `audit_logs` anywhere in the codebase.** That is the highest-leverage unfixed problem in the system.

---

# 8. D1 Compatibility Analysis

## 8.1 Feature-by-feature

| Database feature | Current usage | D1 compatible | Migration required | Risk |
|---|---|---|---|---|
| Schemas (`public`, `auth`, `storage`) | 3 schemas; 1 cross-schema FK (`01:23-25`) | **No** — D1 has no schemas | Flatten; drop the FK; re-home identity | **CRITICAL** |
| PL/pgSQL functions | **15** | **No** — SQLite has no procedural language | 6 counter functions become SQLite triggers; the 3 protection functions and 3 predicates have **no equivalent** and must move into application code | **CRITICAL** |
| Triggers | **10** (2 on `auth.users`) | Partially — SQLite has triggers, but not `plpgsql` bodies, `SQLSTATE`, `RAISE ... USING errcode`, `current_user`, `current_setting`, `IS DISTINCT FROM` on `NEW`/`OLD` in this form | Rewrite 6; **lose 4** | **CRITICAL** |
| RLS (29 + 5 policies) | 23/23 tables | **No — D1 has no RLS at all** | Entire defence-in-depth layer deleted | **HIGH** |
| Column-level `GRANT`/`REVOKE` (~30) | anonymity, counter integrity, moderation-column hiding | **No — D1 has no column privileges and no roles** | Entire layer deleted | **HIGH** |
| Native enums (6 types, 3 `ADD VALUE`) | `UserRole`, `TicketStatus`, `TicketCategory`, `Urgency`, `TicketEventType`, `NotificationType` | **No** | `TEXT` + `CHECK` (the codebase already does this for later state machines, so the pattern exists) | MEDIUM |
| `uuid` type + `gen_random_uuid()` | 40+ columns | **No native type** | `TEXT` storing UUID strings; generate with `crypto.randomUUID()` in the Worker. Storage and index size grow ~2x per key | MEDIUM |
| `jsonb` (4 columns) + `->>` + JSON-path filter | `ticket_events.metadata`, `saved_views.filters`, `audit_logs.metadata`, `feature_flags.metadata`; `auditLog` filtered on `metadata.requestId` (`monitoring.js:595`) | Partially — SQLite JSON1 is text-based with different operators; **Prisma's JSON filters are not supported on SQLite** | Rewrite the trace query as raw `json_extract` | MEDIUM |
| `TEXT[]` arrays (3 columns) | `allowed_domains`, `blocked_domains`, `moderation_categories` | **No** | JSON arrays + `json_each`; rewrite `FOREACH IN ARRAY`, `array_to_string`, `array_agg`, `unnest`, `array_length` (7 sites) | MEDIUM |
| Timestamps (25 `TIMESTAMP(3)` + 14 `timestamptz`) | mixed | **No date type at all** in SQLite | Store as TEXT (ISO 8601) or INTEGER epoch; **every date comparison, `date_trunc`, and `EXTRACT(EPOCH ...)` must be rewritten** | **HIGH** |
| `date_trunc('day', ...)` | analytics trend, 2 sites (`adminRoutes.js:664,671`) | **No** | `strftime('%Y-%m-%d', ...)` | MEDIUM |
| `EXTRACT(EPOCH FROM ...)` | 2 sites | **No** | `unixepoch()` arithmetic | MEDIUM |
| `COUNT(*) FILTER (WHERE ...)` | 3 sites | **Yes** — SQLite 3.30+ | none | LOW |
| `UPDATE ... FROM (subquery)` | 3 reconcile sites | **Yes** — SQLite 3.33+ | none | LOW |
| `ON CONFLICT` | 6 sites | **Yes** | none | LOW |
| Partial + expression indexes (10) | | **Yes** | none | LOW |
| Sequences (`ticket_number_seq`) | `nextval` in a column default | **No sequences in SQLite** | `INTEGER PRIMARY KEY AUTOINCREMENT` in a helper table, or generate in the Worker. **Note the collision risk the sequence was introduced to fix** (`01:68-74`) | **HIGH** |
| PostgreSQL system catalogs | **~20 `$queryRaw` sites** across `devDiagnostics.js`, `dev/monitoring.js`, `dev/notifications.js`, `devDataTools.js`, `devEnvironment.js` | **No** — no `pg_stat_activity`, `pg_stat_statements`, `pg_class`, `pg_indexes`, `pg_policies`, `pg_enum`, `pg_sequences`, `pg_total_relation_size`, `information_schema` | SQLite has `sqlite_master`, `PRAGMA table_info`, `PRAGMA index_list` and `dbstat` — a **fraction** of the surface. Table sizes, dead tuples, autovacuum times, index scan counts, connection states, wait events, query statistics: **all gone** | **CRITICAL** |
| `pg_stat_activity` connection monitor | 3 queries (`monitoring.js:507,514,519`) | **No — D1 has no connection concept** | Endpoint becomes meaningless | **HIGH** |
| Transactions | 11 `$transaction` sites | Partially — D1 supports `batch()`; **interactive transactions are limited** | Convert to `batch()` where the shape allows | MEDIUM |
| Transaction-local GUC (`set_config(...,true)`) | `adminRoutes.js:491` + `dev_override_active()` (`12:130-140`) | **No** | Move the DEV protection rule entirely into application code | **HIGH** |
| `service_role` / `anon` / `authenticated` roles | ~30 statements | **No roles in D1** | Delete | **HIGH** |
| Full-text / `pg_trgm` | not present, but the search gap needs it | **No `pg_trgm`** (D1 has FTS5) | different implementation | MEDIUM |
| Bound parameters per query | Prisma `IN (...)` lists; `notification.createMany` of up to 10,000 rows (`pushService.js:201`); `deleteMany({ id: { in: expired } })` (`pushService.js:139`) | **Hard cap: 100 bound parameters per query** (CONFIRMED FROM VENDOR DOCS) | **Every batch insert and every `IN` list must be chunked below 100 parameters.** Affects `createMany`, `deleteMany`, `groupBy` and several `findMany` filters | **CRITICAL** |
| Parallel queries per invocation | `/api/admin/analytics` runs **7 aggregates in `Promise.all`** (`adminRoutes.js:592-611`); `/api/dev/overview` runs 8 counts; `db/diagnostics` runs 12 | **Cap: 6 simultaneous connections to D1 per Worker invocation** (CONFIRMED FROM VENDOR DOCS) | Restructure every parallel fan-out to batches of <= 6, or serialise | **HIGH** |
| Concurrency model | Express + pool of 5, real parallelism | **Each D1 database is single-threaded and processes queries one at a time** (CONFIRMED FROM VENDOR DOCS) | Analytics full-table scans now block every other query on the database | **HIGH** |
| Max database size | ~450 MB/year growth | **10 GB Paid (cannot be increased), 500 MB Free** | ~20 years of headroom on Paid; **the Free limit is crossed at month 12-13, identically to Supabase** | LOW on Paid |
| Max row size | `tickets.description` and `ticket_comments.body` have no length CHECK (Finding 8) | **2 MB** | add CHECKs | LOW |
| Backups | Supabase PITR | **Time Travel, 30 days PITR on Paid** (CONFIRMED FROM VENDOR DOCS) | none — this is genuinely better than Supabase Free | **improvement** |

## 8.2 Conclusion

### **Option C — Keep PostgreSQL.**

D1 is not merely inconvenient here; it deletes capabilities the application actively uses.

The decisive evidence, all **CONFIRMED FROM CODE**:

1. **~20 of the 31 `$queryRaw` sites read PostgreSQL system catalogs.** Those queries are the entire data source for `/api/dev/db/diagnostics` (12 queries), `/api/dev/connections` (3), `/api/dev/orphans` (6), `/api/dev/reconcile` (4) and `/api/dev/notifications/queue` (2). D1 offers `sqlite_master`, `PRAGMA` and `dbstat` — no table sizes with dead-tuple counts, no autovacuum timestamps, no index scan counters, no connection states, no wait events, no query statistics. **These 8 endpoints and their panels do not have a degraded D1 version; they have no D1 version.**
2. **The 100-bound-parameter cap breaks `notification.createMany` at its most important call site.** `pushService.js:201` inserts one row per active student — up to 10,000 — in a single statement. On D1 that becomes 100+ separate batched statements against a **single-threaded** database. The announcement broadcast is already the #1 bottleneck; D1 makes it worse, not better.
3. **The 6-connection cap breaks the parallelism the codebase was explicitly tuned for.** `lib/prisma.js:22-31` records measurements proving that serialising `Promise.all` roughly doubles latency, and that finding is why the pool was raised from 1 to 5. `/api/admin/analytics` runs 7 parallel aggregates. D1 caps at 6 and is single-threaded underneath. **This directly reverses a measured performance fix.**
4. **The security model is written in PostgreSQL.** 29 RLS policies, ~30 column-level `GRANT`/`REVOKE` statements, 3 protection triggers, and a transaction-local GUC. `06_security_hardening.sql` exists as a distinct migration precisely to add this layer. It is defence-in-depth rather than the primary control, so losing it is not an immediate vulnerability — but "we deleted the security hardening migration to save $0/month" is not a trade a portal handling student complaints should make, and D1 costs the same as Hyperdrive here anyway (both $0 within Workers Paid).
5. **Timestamps are the quiet killer.** 39 date columns across two PostgreSQL types, declared inconsistently in `schema.prisma` (Finding 2), moving to a database with **no date type at all**. Every comparison, ordering, `date_trunc` and epoch extraction would need rewriting and re-verifying, with silent wrong-answer failure modes rather than errors.
6. **There is no financial reason.** Hyperdrive is **$0 with unlimited queries on Workers Paid** (CONFIRMED FROM VENDOR DOCS). D1 at this workload is also $0 (see 18.4). **D1 saves nothing and costs weeks.**

**When would D1 be right?** If the project ever decided to abandon Supabase Auth *and* accept the loss of the DEV console's PostgreSQL tooling *and* rebuild the authorisation layer in application code. That is a different product, not a migration.

---

# 9. PostgreSQL Alternative Analysis

## 9.1 Is Hyperdrive appropriate?

**Yes.** It is the specific piece of Cloudflare infrastructure that makes this migration a port instead of a rewrite.

| Requirement from the current code | Hyperdrive answer | Evidence |
|---|---|---|
| Connection pooling from many short-lived isolates | Hyperdrive owns the pool: ~20 origin connections Free, ~100 Paid | CONFIRMED FROM VENDOR DOCS, `hyperdrive/platform/limits`, updated 2026-06-09 |
| The `connection_limit=1` serverless trap that `lib/prisma.js:33-63` warns about | Removed — Hyperdrive is the pooler, so the per-isolate Prisma limit stops mattering | `lib/prisma.js:62-63` names `DATABASE_CONNECTION_LIMIT` as the switch |
| Interactive transactions (11 sites) and the transaction-local GUC | Supported — Hyperdrive passes through a pinned connection | **must be verified** (6.5) |
| Raw SQL, catalogs, `plpgsql`, RLS, triggers | All unchanged — it is real PostgreSQL | — |
| Query latency from Nigeria | Hyperdrive keeps warm pooled connections and caches read-only query results at the edge | — |
| Cost | **$0, unlimited queries, on Workers Paid.** Free plan: 100,000 queries/day | CONFIRMED FROM VENDOR DOCS |
| Max query duration | 60 s (well above anything here) | CONFIRMED FROM VENDOR DOCS |

**Hyperdrive free-tier check:** the modelled workload at Scenario C is ~22.5 M database queries/month = **~750,000/day**, which is 7.5x the 100,000/day free limit. **Another reason Workers Paid is a requirement rather than a choice.**

**Two Hyperdrive caveats to design around:**

1. **Query caching must be applied selectively.** It caches read-only queries. Safe and valuable for `app_settings` (a single row read on nearly every request, currently cached 10 s in-process at `settingsService.js:32-33`), `departments` (already `cacheFor(60)`), and `moderation_words` (400 rows, currently cached 30 s at `moderationService.js:96-97`). **Must be off for anything per-user** — the ticket list, notifications, profiles.
2. **"Failed to acquire a connection from the pool"** is the documented failure when connections are held too long. The 11 interactive transactions in this codebase are short, but `/api/admin/analytics`'s 7 parallel aggregates and the analytics `findMany` pulling ~36,000 rows into memory (`USAGE_AUDIT.md:587`) are the two places to watch under spike load.

## 9.2 Current connection behaviour

**CONFIRMED FROM CODE:** one Express process, one Prisma pool of 5 (raised from 1 by `resolveConnectionPool`), pointed at the Supabase **transaction pooler on port 6543 with `pgbouncer=true`** (`render.yaml:46-50`), with a **separate session-mode `DIRECT_URL` on 5432 for migrations** because the transaction pooler cannot serve `prisma migrate` (`render.yaml:60-64`).

**Concurrent-connection projection (ASSUMPTION, inputs from `USAGE_AUDIT.md`):** peak concurrency is ~500 tabs at Scenario C and ~900 at Scenario D, producing 8-45 sustained requests/sec and 25-150 database queries/sec. Today all of that funnels through 5 connections on one instance; `USAGE_AUDIT.md:1492` puts the ceiling at **~1,500-2,500 concurrent tabs before the single connection set saturates**. Under Hyperdrive, ~100 origin connections replace 5, and the Worker side scales without a connection count at all.

## 9.3 PostgreSQL hosting options

**UNKNOWN — requires verification against live pricing pages at the time of decision.** Provider pricing changes frequently and the figures below are ranges, not quotes. What is *not* unknown is the workload: **~450 MB/year of growth, ~22.5 M queries/month, and 5-15 GB/month of egress before Hyperdrive caching.**

| Option | Fit for this workload | Cost shape | Real risk |
|---|---|---|---|
| **Supabase Free (status quo)** | Exact fit today. 500 MB DB, 5 GB egress, 50,000 Auth MAU. **Keeps Auth, keeps `auth.users`, keeps the two auth triggers, keeps zero migration work.** Free projects pause after 7 days idle — already solved by the keepalive, which itself becomes unnecessary once Workers replaces Render, so **a Cron Trigger must take over the `SELECT 1`**. | **$0** until the 500 MB crossing at month ~12-13 | The 500 MB cliff. **Deferrable by years with a notification retention job.** |
| **Supabase Pro** | 8 GB DB, 250 GB egress. Zero migration work. | **$25/month** | None technical. It is simply the largest line item in the recommended architecture. |
| **Managed Postgres elsewhere** (Neon, Prisma Postgres, Nile, Xata, Aiven and similar) | Workable, but **you lose Supabase Auth and `auth.users`, which means re-homing 1 FK, 2 triggers, ~45 `auth.uid()` references and the entire signup path.** That converts a hosting change into the auth migration section 10 recommends against. | free tiers exist; paid entry typically $5-20/month | Ties a cost decision to an auth decision. **Do not couple them.** |
| **Self-managed Postgres on a VPS** (e.g. Hetzner CX22, ~$5-7/month per `USAGE_AUDIT.md:1364`) | Cheapest on paper and gives full PostgreSQL including `pg_trgm`. | ~$5-7/month | **You now own backups, PITR, patching, TLS, failover and monitoring.** For a portal maintained by one student, an unattended Postgres is a data-loss incident waiting for exam week. **Not recommended.** |

**RECOMMENDATION: stay on Supabase Postgres.** Not because Supabase is popular, but for three specific reasons:

1. **It is the only option that costs zero migration work**, because the identity coupling in 7.7 (1 FK, 2 triggers on `auth.users`, ~45 `auth.uid()` references) is satisfied only by Supabase.
2. **At $25/month worst case it is still 4x cheaper than the current stack's year-2 total** and it comes with managed backups.
3. **The 500 MB cliff is a code problem, not a hosting problem.** Announcement broadcast rows are 120 MB/year of ~450 MB/year. A retention policy on read notifications older than 90 days, plus (better) replacing per-user broadcast rows with one announcement row and a read-receipt table, removes most of the growth. **Do that first and the hosting question may never need answering.**

**Phase 3 exit ramp, if it does:** because Hyperdrive speaks plain PostgreSQL, moving the database later is a `pg_dump`/`pg_restore` plus one Hyperdrive config change — provided auth is decoupled first. Keeping Hyperdrive in the design *is* the vendor-lock-in mitigation.

---

# 10. Authentication Audit

## 10.1 How Supabase Auth is used today — CONFIRMED FROM CODE

| Capability | Implementation | Evidence |
|---|---|---|
| **Login** | `supabase.auth.signInWithPassword` in the **browser** | `AuthContext.jsx:113-116` |
| **Signup** | **Through the backend**, not the browser: `POST /api/auth/signup` -> `supabaseAdmin.auth.admin.createUser` with `email_confirm: true`, then `profile.update` to fill identity fields | `authRoutes.js:58,112,132`; rationale `lib/supabase.js:8-10` |
| **Session management** | Supabase client with `persistSession` + `autoRefreshToken`; session in `localStorage`; **no manual refresh anywhere** | `lib/supabase.js:25-33` |
| **JWT verification** | **`supabaseAdmin.auth.getUser(token)` — a remote HTTPS call, ~200 ms** | `middleware/auth.js:33`; `authCache.js:8` |
| **Password reset** | `resetPasswordForEmail` -> `/reset-password` -> `updateUser({ password })` | `AuthContext.jsx:182-190` |
| **Email verification** | **Disabled.** `email_confirm: true` marks the address confirmed without sending anything, and **no SMTP is configured** | `USAGE_AUDIT.md:706,760`; `render.yaml` has no mail vars |
| **OAuth / Google login** | **None.** `signInWithOAuth` appears nowhere | verified absent |
| **Role handling** | **Not from the JWT.** Role comes from `profiles.role` via `GET /api/auth/me` and is re-derived through `lib/roles.js` | `AuthContext.jsx:48,233-257` |
| **User metadata** | `raw_user_meta_data->>'full_name'/'matric_number'/'faculty'` consumed by the `handle_new_user()` trigger | `01_post_migration.sql:129-131` |
| **Auth hooks** | **2 database triggers on `auth.users`** — profile creation and domain enforcement | `01:140-143`, `01:203-206` |
| **Admin user management** | `auth.admin.createUser` (`adminRoutes.js:262`), `auth.admin.listUsers` (`devEnvironment.js:395`), `scripts/delete-user.mjs` | |
| **Domain policy** | Enforced twice: in the API (`domainPolicy.js`) and in a `BEFORE INSERT` trigger on `auth.users` (`01:154-201`) | |
| **MFA** | **None** | verified absent |

## 10.2 The decision

### **Option A/B — Auth stays on Supabase. Permanently, unless a specific new requirement forces a change.**

Reasons, in order of weight:

1. **There is no financial benefit.** Supabase Auth's free tier is **50,000 MAU** and the portal models ~7,000 at Scenario C — **14% utilisation** (`USAGE_AUDIT.md:1512-1514`). Auth is not a cost driver now and will not become one at 10,000 students.
2. **The database is welded to `auth.users`.** One FK with `ON DELETE CASCADE` reaching most of the schema, two triggers that make signup atomic, ~45 `auth.uid()` references across 29 RLS policies and 3 predicate functions, and one JSONB metadata contract. Moving auth means rewriting all of it.
3. **Password migration is the highest-risk operation in any migration, and there is no reason to attempt it.** Supabase hashes are not exportable in a form another provider can consume without either a forced reset for every student or a dual-verify shim. Neither is acceptable for a portal students use to report problems.
4. **There is no OAuth to preserve**, which removes the one thing that usually makes auth migration attractive.
5. **The role model is already independent of the JWT.** Role comes from `profiles.role`, not a claim — so authorisation is unaffected by the identity provider either way. That is good design and it also means changing providers buys nothing.

### But change *how* the token is verified — this is the migration's single biggest win

**CONFIRMED FROM VENDOR DOCS** (`supabase.com/docs/guides/auth/signing-keys`): Supabase now supports **asymmetric JWT signing keys (ES256 recommended, RS256 available)** with a public discovery endpoint:

```
GET https://<project-ref>.supabase.co/auth/v1/.well-known/jwks.json
```

The docs state plainly: *"If using asymmetric signing key, JWT validation is fast and does not involve Auth server"*, and the algorithms were chosen for **Web Crypto API compatibility** — which is exactly what a Worker has.

**What this changes:**

```
BEFORE  (per request, on a 30 s cache miss)
  supabaseAdmin.auth.getUser(token)          ~200 ms HTTPS to Supabase Auth
  prisma.profile.findUnique(id)              ~600 ms SQL
  cacheSession(...)                          in-memory Map, 5,000 entries

AFTER   (per request, no cache needed for step 1)
  crypto.subtle.verify(ES256, jwks, token)   sub-millisecond, local, zero network
  read sub / exp / role claims               local
  prisma.profile.findUnique(id)              one indexed PK query over a warm
                                             Hyperdrive pooled connection
```

**Consequences, in order:**

- **~200 ms disappears from every request.** On the current stack that cost is paid on every cache miss; `DEPLOYMENT.md:28` measures the difference between paying it and not as 250 ms versus 7 ms.
- **`services/authCache.js` is deleted.** That removes in-process state item #1 (4.3) — the largest single Workers blocker — along with its 5,000-entry cap, its 30 s TTL, its `invalidateUser` scan and the documented 30-second window in which a hand-edited deactivation does not bite (`authCache.js:81-92`).
- **`POST /api/dev/emergency/revoke-sessions` becomes correct for the first time.** Today `invalidateAllSessions()` clears one process's Map (`authCache.js:203`). Under a `sessionEpoch` column compared during verification, it revokes globally and instantly.
- **Key rotation and revocation become zero-downtime**, per the vendor docs, and no user is signed out.

**Two things must be handled explicitly:**

1. **JWKS caching.** The docs state the discovery endpoint is edge-cached for 10 minutes and client libraries cache for another 10, with the multi-level cache clearing every ~20 minutes. **RECOMMENDATION:** cache the JWKS in Workers KV with a 10-minute TTL, keyed by `kid`, and fall back to a direct fetch on an unknown `kid`. Document that urgent key revocation requires an explicit cache bust — the vendor docs call this out as the one real hazard.
2. **The `isActive` check must not be skipped.** `auth.js:44` rejects deactivated accounts *after* the profile lookup and *before* caching. Local JWT verification says nothing about `is_active`, so the profile read stays mandatory on every authenticated request. **Do not "optimise" it away.** If measurement later shows it needs caching, cache the profile in a Durable Object (strongly consistent) rather than KV (eventually consistent, up to ~60 s) — a 60-second window in which a deactivated account still works is a real security regression.

## 10.3 What is *not* recommended

- **Do not migrate to a different auth provider** (Auth0, Clerk, WorkOS, Better Auth, Lucia). No financial benefit, no OAuth to preserve, and a forced password reset for 10,000 students.
- **Do not build custom auth on Workers + D1.** It means owning password hashing (Argon2id or bcrypt in WASM, which is CPU-expensive per login and interacts badly with Workers CPU limits), reset-token lifecycle, email delivery (which does not exist today) and session revocation. For a student-maintained portal that is a security liability, not a saving.
- **Do not move the role claim into the JWT.** Reading role from `profiles.role` on every request is what makes `invalidateUser` and the deactivation check work at all. A JWT claim would be stale for the token's full lifetime.

## 10.4 Auth-adjacent findings worth fixing regardless of migration

| Severity | Finding | Evidence |
|---|---|---|
| **HIGH** | **Email verification is effectively disabled.** `email_confirm: true` at signup with no SMTP configured means an address is never proven. Combined with a domain allow-list this is *partially* mitigated — but anyone who knows the domain format can register as anyone. | `USAGE_AUDIT.md:706,760` |
| **HIGH** | **No CSP on the frontend while the refresh token sits in `localStorage`.** Any script injection on the origin exfiltrates a long-lived credential. No injection sink was found in application code, so this is a defence-in-depth gap rather than an exploit — but it is the cheapest high-value fix in this entire audit, and the Cloudflare move is the natural moment. | `vercel.json`; `lib/supabase.js:27` |
| MEDIUM | Login is rate-limited at **10 per 15 min per IP** (`rateLimiter.js:142-148`), IP-keyed. Behind campus NAT that is a shared quota for thousands of students. **Turnstile on the login form is the correct fix**, not a higher limit. | `rateLimiter.js:147`; note `DEPLOYMENT.md:114` incorrectly cites "5-attempt" |
| LOW | `DEPLOYMENT.md:40` says the auth cache TTL is ~6 seconds; it is **30 s** (`authCache.js:94`). Stale documentation. | |

---

# 11. Storage and R2 Analysis

## 11.1 Where files live today

**Three storage systems, two of them active — CONFIRMED FROM CODE.**

| System | Status | What it holds | Evidence |
|---|---|---|---|
| **Cloudinary** | **Active write path** | ticket attachments (`tickets/` folder) and portal-feedback screenshots (`feedback/` folder) | `cloudinaryService.js:64-67`; `uploads.js:2,10,177`; `11_feedback_and_ratings.sql:56-59` |
| **Supabase Storage** (`ticket-attachments`, public-read, 5 MB, 4 MIME types) | **Legacy read-only** | pre-migration attachments; `storage_path` values that end in an image extension are detected and served from Storage | `02_storage.sql:21-32`; read path `uploads.js:203-231` |
| **Database** | Active | only *paths*, never bytes: `ticket_attachments.storage_path`/`thumb_path`, `portal_feedback.screenshot_path` | `00_schema.sql:80-90`; `11:56-59` |

**Bytes never pass through the API.** `server.js:62` caps bodies at 1 MB precisely because of this, and `cloudinaryService.js:4-24` records the measured reasoning: proxying 5 MB bodies on a 512 MB single instance means ~100 MB of heap at 20 concurrent uploads, holds a connection for the duration of a mobile upstream transfer, and doubles bandwidth. **That architecture is correct and must be preserved through the migration.**

## 11.2 File characteristics

| Property | Value | Source |
|---|---|---|
| File types | JPEG, PNG, WebP, HEIC/HEIF images only | `cloudinaryService.js:45`; `uploads.js:51` |
| Max upload size | **5 MB**, enforced three ways: client (`uploads.js:39`), server constant (`cloudinaryService.js:52`), and **signed `max_bytes` that Cloudinary enforces** (`:138`) | CONFIRMED FROM CODE |
| Average stored size | **~300 KB** after client compression (1600 px long edge, quality 0.82) | ASSUMPTION, `USAGE_AUDIT.md:686`; compression constants CONFIRMED at `imageCompression.js:25,28` |
| Max files per ticket | 5 default; DB `CHECK` allows 1-10 | `08_settings_registry.sql:83-89` |
| Upload frequency | **~1,800 images/month** at 10,000 students (3,000 tickets x 40% with attachments x 1.5 images) | ASSUMPTION, `USAGE_AUDIT.md:685` |
| Download frequency | **~18,000 deliveries/month** (10 views per image) | ASSUMPTION, `USAGE_AUDIT.md:689` |
| Public or private | **Public.** Cloudinary delivery URLs are unguessable but unauthenticated; the legacy Supabase bucket is `public = true` | `cloudinaryService.js:200-209`; `02:24` |
| Signed URLs used? | **For upload, yes** (10-minute signature). **For download, no** — delivery is a plain public URL | `cloudinaryService.js:55,200` |
| Students upload images? | **Yes** — phone photos of hostel and classroom problems, explicitly | `cloudinaryService.js:131-134` |
| Retention requirements | **None defined anywhere.** Images live until the ticket is deleted (DB cascade) or a cleanup path fires | no retention code exists |
| Existing transformations | delivery `c_limit,w_1600,q_auto,f_auto`; thumb `c_fill,w_320,h_320,g_auto,q_auto,f_auto` (**implemented, zero callers — `thumb_path` is never written**); upload-time `q_auto:good,fl_strip_profile` | `uploads.js:210-211`; `cloudinaryService.js:135`; `USAGE_AUDIT.md:586,655` |

## 11.3 Is R2 appropriate?

**Yes, and it is the highest-return migration in this audit.**

| Dimension | Cloudinary today | R2 + Image Transformations |
|---|---|---|
| Storage cost | credits: 1 GB stored = 1 credit; 25 credits/month free | **$0.015/GB-month**, 10 GB-month free (CONFIRMED FROM VENDOR DOCS) |
| **Egress** | counted as credits: 1 GB = 1 credit | **$0. Always.** (CONFIRMED FROM VENDOR DOCS) |
| Transformations | 1,000 transformations = 1 credit | **5,000 unique transformations/month free**, then $0.50/1,000 (CONFIRMED FROM VENDOR DOCS, Images Free plan works on R2-hosted images) |
| Cost at year 1 (~6.5 GB stored, ~4.5 GB/month egress, ~18,000 deliveries) | ~29 credits in month 12 -> **exceeds the free 25** | **$0** |
| Cost at year 2 (~13 GB cumulative) | **~$89/month (Plus plan)** | **~$0.05 storage + $0-2 transformations = under $3/month** |
| Class A ops (writes) | n/a | 1,800/month vs **1 M free** |
| Class B ops (reads) | n/a | 18,000/month vs **10 M free**, and most are CDN cache hits that never touch R2 |

**This one change removes the only three-figure line item in the entire cost model.**

## 11.4 Recommended R2 architecture

### The five Cloudinary constraints that must be replaced, not dropped

`cloudinaryService.js` signs six parameters, and four of them are **security controls, not conveniences**. Any R2 design that does not replace all four is a regression.

| Constraint | What it prevents | R2 replacement |
|---|---|---|
| `allowed_formats` (`:130`) with `resource_type: 'image'` (`:141`) | "makes Cloudinary reject a PHP file renamed to .jpg, because the check is on the decoded content" (`:120-124`) | **Worker-side magic-byte validation.** Read the first 32 bytes, match against JPEG `FF D8 FF`, PNG `89 50 4E 47 0D 0A 1A 0A`, WebP `RIFF....WEBP`, HEIC/HEIF `ftypheic`/`ftypheix`/`ftypmif1`. Reject anything else **before** the object becomes reachable. Optionally re-verify with the Images binding's `.info()` method, which is **not billed** (CONFIRMED FROM VENDOR DOCS). |
| `transformation: 'q_auto:good,fl_strip_profile'` (`:135`) | **Strips EXIF including GPS.** "a geotagged image attached to an *anonymous* complaint would locate the person who sent it" | **Private bucket plus `metadata=none` on every transformation.** Cloudflare Image Transformations strip metadata; setting `metadata=none` explicitly makes it unconditional. **The bucket must be private**, because the R2 object still holds the original EXIF and a public bucket would leak it. |
| `max_bytes: 5 MB` (`:138`) | server-enforced size cap | Presigned PUT with `Content-Length` in the signed policy, **plus** a Worker check that deletes any object exceeding the cap on the confirmation call. Do not rely on the client-declared length alone. |
| server-chosen `folder` from an allow-list (`:64-67,105-111`) | "If the client could name the folder it could write anywhere in the account — including over another user's namespace" | Identical: the Worker chooses the key prefix; the client never supplies it |
| server-generated `public_id` UUID (`:114`) | unguessable, non-enumerable object names | `crypto.randomUUID()` in the Worker |
| `ownerId ? 'u/<id>' : 'anon/<uuid>'` (`:110`) | **anonymity** — the id must not be in the path of an anonymous ticket's attachment (`:93-98`; the bug that prompted `09_storage_anonymous.sql:8-26`) | Identical key scheme. **This is the single property most likely to be lost by accident; assert it in a test.** |

### Bucket structure and object naming

```
abuad-src-attachments/                        <- PRIVATE bucket, no public access
  tickets/u/<userId>/<uuid>.<ext>             <- identified submission
  tickets/anon/<randomUuid>/<uuid>.<ext>      <- anonymous: NO user id anywhere in the key
  feedback/u/<userId>/<uuid>.<ext>            <- portal feedback screenshots
  legacy/<original-supabase-path>             <- copied from Supabase Storage during Phase 4
```

Exactly mirrors the existing Cloudinary layout (`cloudinaryService.js:111`), so `ticket_attachments.storage_path` values keep the same shape and **no data migration of the path column is required.**

### Public vs private, and how delivery works

**Private bucket. No public R2 URL, no `r2.dev` domain, no public custom domain.**

Delivery goes through a Worker route that:

1. resolves the object key from `ticket_attachments.storage_path` or `portal_feedback.screenshot_path`;
2. applies the same authorisation the ticket itself has — attachments of a non-public or flagged ticket must not be readable by a stranger, which the existing `ticket_attachments_select` RLS policy already expresses (`06:444-454`);
3. transforms via the **Images binding** with `metadata=none`, `format=auto`, `width=1600`, `fit=scale-down` (the direct equivalent of `c_limit,w_1600,q_auto,f_auto` at `uploads.js:211`);
4. returns with `Cache-Control: public, max-age=31536000, immutable` — keys are UUIDs, so objects are immutable by construction and every repeat view is a CDN hit that costs nothing.

**This is strictly better than today**, where a leaked Cloudinary URL grants permanent access to an attachment on a private or flagged ticket regardless of the RLS policy.

### Signed upload flow

```
1. Browser:  compress locally (existing imageCompression.js, unchanged)
2. Browser:  POST /api/uploads/signature   { kind, anonymous }
   Worker:   requireAuth -> uploadLimiter (DO) ->
             choose prefix from the allow-list -> generate UUID key ->
             return a presigned PUT (SigV4, 600 s TTL, Content-Length bound)
             + the key + the max byte count
3. Browser:  PUT the bytes directly to R2. Bytes never touch the Worker.
4. Browser:  POST /api/uploads/confirm     { key }
   Worker:   verify the key is inside the prefix it just authorised
               (port isPublicIdWithinFolder verbatim, cloudinaryService.js:173-186)
             HEAD the object -> check size <= 5 MB, else delete and 400
             GET the first 32 bytes -> magic-byte check, else delete and 400
             return { storagePath: key, mimeType, sizeBytes }
5. Browser:  submit the ticket with storagePath, exactly as today
```

**Why a confirm step is needed and Cloudinary did not need one:** Cloudinary validated content itself as a condition of accepting the upload. R2 accepts any bytes. Without step 4, `storagePath` is attacker-influenced content, which is exactly the hole `cloudinaryService.js:160-172` was written to close. Step 4 is the replacement for that guarantee and is **not optional**.

**Do not proxy the bytes through the Worker.** The existing reasoning at `cloudinaryService.js:4-24` still applies, and Workers add their own: a 5 MB body against a 128 MB memory limit and a request-duration budget. Presigned PUT is the correct shape.

### Validation, limits and abuse prevention

| Control | Value | Where |
|---|---|---|
| Max size | 5 MB | signed `Content-Length` + HEAD re-check on confirm |
| Accepted types | JPEG, PNG, WebP, HEIC/HEIF | magic bytes on confirm — **not `Content-Type`** |
| Max files per ticket | from `app_settings.max_attachments_per_ticket`, DB-bounded 1-10 | unchanged |
| Upload rate limit | 30 per 15 min per account (current `uploadLimiter`) | Durable Object (section 14) |
| Signature TTL | 600 s | unchanged |
| Key guessability | UUID v4 prefix + UUID v4 name | unchanged |
| EXIF/GPS | stripped on delivery via `metadata=none`; original never publicly reachable | private bucket + Images binding |
| Anonymity | no user id in an anonymous key | **assert in a test** |

### Retention, deletion and orphan cleanup

**There is no retention policy today, and no orphan cleanup for storage.** The DEV console detects orphaned *database* rows (`devDiagnostics.js:450-615`) but nothing reconciles R2/Cloudinary objects against `ticket_attachments`.

RECOMMENDATION:

| Rule | Mechanism |
|---|---|
| Delete objects when a ticket is deleted | Today `ticket.delete` (`ticketRoutes.js:582`) relies on a DB cascade and does **not** delete images. Fix by enqueueing the keys to the existing Queue on delete. |
| Delete on failed submission | Already best-effort (`NewTicket.jsx:156`, `Feedback.jsx:185-188`); keep, and make the Worker `DELETE` idempotent (Cloudinary already treats "not found" as success, `cloudinaryService.js:250`) |
| **Orphan sweep** | **New Cron Trigger, weekly.** `list()` the bucket, left-join against `ticket_attachments.storage_path` and `portal_feedback.screenshot_path`, report objects with no row **older than 48 hours** (the grace window covers an in-flight submission), and delete only after a typed confirmation — mirroring the `assertTypedConfirmation` pattern already used by every destructive DEV tool (`devGuards.js`). **Report first, delete second.** |
| Infrequent Access tier | R2 offers $0.01/GB-month with a $0.01/GB retrieval fee. At 6.5 GB the saving is ~$0.03/month. **Not worth the complexity.** |

## 11.5 Legacy data migration

**UNKNOWN — the number of objects in the Supabase Storage bucket cannot be determined from the repository.** `USAGE_AUDIT.md:1110` supplies the SQL to count them.

Migration path (Phase 4):

1. Count and total the bytes in `storage.objects` for `bucket_id = 'ticket-attachments'`.
2. Copy to R2 under `legacy/<same-path>` using `rclone` or a one-off script; **verify with a size and checksum comparison, object by object**.
3. Extend the read path in `uploads.js:203-231` — which already branches on whether `storage_path` looks like a Supabase path — to resolve legacy paths from R2 instead of Supabase.
4. Copy the Cloudinary objects the same way, keying off distinct `ticket_attachments.storage_path` and `portal_feedback.screenshot_path` values.
5. **Run both read paths in parallel for at least one full academic term** before deleting anything from Cloudinary or Supabase Storage. Storage is the cheapest thing in this architecture; a lost attachment on a complaint is not recoverable.

---

# 12. Security Audit

## 12.1 Secret inventory and correct destination

**No secret is currently exposed in the frontend.** Verified: zero `process.env` references in `frontend/src`, and every `import.meta.env.VITE_*` value is public by construction. **No secrets are tracked in git** — `.gitignore` excludes `.env` and `.env.*` with an explicit `!.env.example` re-inclusion, and `git ls-files` returns only the two template files.

| Secret / value | Today | Sensitivity | Correct destination after migration |
|---|---|---|---|
| `SUPABASE_SERVICE_ROLE_KEY` | Render env var, `sync: false` (`render.yaml:43-44`) | **CRITICAL — bypasses RLS** | **Cloudflare Worker secret** (`wrangler secret put`). Never a `[vars]` entry, never in `wrangler.jsonc`. |
| `DATABASE_URL` (pooled, 6543) | Render env var, `sync: false` | **CRITICAL** | **Hyperdrive binding.** The connection string is stored in the Hyperdrive config, not in the Worker — a genuine improvement, since the Worker never holds the credential. |
| `DIRECT_URL` (session, 5432, for `prisma migrate`) | Render env var | **CRITICAL** | **Never in the Worker at all.** CI-only secret (GitHub Actions), used solely by migration jobs. |
| `SUPABASE_ANON_KEY` | Render env var + browser | Public by design | Worker `[vars]`; frontend build-time var |
| `SUPABASE_URL` | Render env var + browser | Public | Worker `[vars]`; frontend build-time var |
| `VAPID_PRIVATE_KEY` | Render env var (`render.yaml:79`) | **CRITICAL — regenerating silently kills every existing subscription** (`render.yaml:66-70`) | **Cloudflare Worker secret.** Must be shared with the Queue consumer Worker. |
| `VAPID_PUBLIC_KEY` | Render env var | Public — the browser fetches it from `/api/notifications/vapid-public-key` | Worker `[vars]`, but kept adjacent to the private key so the pair cannot drift |
| `VAPID_SUBJECT` | Render env var | Public | Worker `[vars]` |
| `CLOUDINARY_API_SECRET` | **Not declared in `render.yaml` at all** | **CRITICAL** | **Eliminated** by the R2 migration |
| `CLOUDINARY_API_KEY` / `CLOUD_NAME` | Not declared | Public (`env.js:79-83`) | Eliminated |
| `ALLOWED_ORIGINS` | Render env var | Config, not a secret | Worker `[vars]` |
| **R2 access key / secret (new)** | — | **CRITICAL** | **Worker secret**, only if presigned URLs are generated with SigV4. Prefer the **R2 binding** for everything except presigning, so the credential's blast radius is one code path. |
| **Supabase JWKS (new)** | — | **Public by definition** — it is a public key set | Fetched at runtime, cached in KV. Not a secret. |
| **Turnstile secret key (new)** | — | Medium | Worker secret |

**No secret currently in the frontend is migrated anywhere**, because there are none. The migration's net effect on secret handling is *positive*: two Cloudinary secrets disappear, and `DATABASE_URL` moves out of application config into a Hyperdrive binding.

**One process risk:** `render.yaml` uses `sync: false` so secrets are prompted rather than committed (`:6-8`). The Cloudflare equivalent is `wrangler secret put`, which is interactive and equally safe — but `wrangler.jsonc` **is** committed, so a secret pasted into `[vars]` instead of `secret put` would be a git leak. Add a CI check that fails if any known secret name appears in `wrangler.jsonc`.

## 12.2 Findings by severity

### CRITICAL

**None found.** No SQL injection vector (`$queryRawUnsafe`/`$executeRawUnsafe` have zero occurrences; every raw query uses tagged-template binding). No secrets in the repository or the client bundle. No unauthenticated write endpoint. No `dangerouslySetInnerHTML`. Authorisation is enforced server-side on every route (section 13).

### HIGH

| # | Finding | Evidence | Migration relevance |
|---|---|---|---|
| H1 | **Email verification is effectively disabled.** `email_confirm: true` at signup with no SMTP configured. Anyone who knows the ABUAD email format can register as someone else, subject only to the domain allow-list. | `USAGE_AUDIT.md:706,760`; `render.yaml` has no mail configuration | Independent of migration. **Fix separately.** Verification requires an email path that does not exist. |
| H2 | **No Content-Security-Policy, and the Supabase refresh token is in `localStorage`.** Any script injection on the origin exfiltrates a long-lived credential. No injection sink exists in application code, so this is a defence-in-depth gap rather than a live exploit. | `vercel.json` (no headers block); `lib/supabase.js:27`; acknowledged at `ClientPanels.jsx:654` | **The Cloudflare move is the fix.** A `_headers` file adds CSP, HSTS, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy` and `frame-ancestors 'none'` in one file. |
| H3 | **Cloudinary is not configured in `render.yaml`**, so `POST /api/uploads/signature` returns 503 in production and `VITE_CLOUDINARY_CLOUD_NAME` is undeclared, so `getAttachmentUrl` returns `null`. **Whether uploads work in production cannot be determined from the repository.** | `render.yaml:31-82` (verified, no Cloudinary key); `env.js:85-91`; `uploads.js:60,207` | **Must be resolved before Phase 4.** You cannot migrate storage without knowing what is in it. |
| H4 | **Rate limits are per-process and the documentation says the deployment must stay single-instance.** Any horizontal scaling silently multiplies every limit. | `rateLimiter.js:95`; `RATE_LIMITS.md:82-91` | **The migration fixes this.** A Durable Object counter is globally consistent. |
| H5 | **`poll_options.vote_count` is double-counted by two live triggers.** Displayed poll tallies are 2x actual. | `01:270-273` and `04:147-150` both increment | **Fix before any data migration**, or wrong numbers get validated as correct on the far side. |

### MEDIUM

| # | Finding | Evidence |
|---|---|---|
| M1 | **Login is IP-keyed at 10/15 min.** Behind campus NAT that is a shared quota for thousands of students; one attacker can lock out a whole subnet, and one NAT can mask distributed guessing. | `rateLimiter.js:142-148` |
| M2 | **No bot protection anywhere.** No CAPTCHA, no Turnstile, no proof-of-work on signup, login, password reset or ticket creation. | verified absent |
| M3 | **The keepalive is a single point of failure with a 60-day fuse.** GitHub disables scheduled workflows after 60 days without commits, and best-effort cron drops runs under load. When it stops, the first student request waits ~50 s and Supabase eventually auto-pauses. | `keepalive.yml:13-18`; `PROD.md:241-244` |
| M4 | **`GET /api/notifications/vapid-public-key` is unauthenticated** despite a comment implying otherwise. Harmless — the key is public by design — but the comment and the code disagree. | `notificationRoutes.js:33` |
| M5 | **`GET /api/admin/users` reads raw `req.query`** with inline clamping rather than a zod validator, unlike the rest of the codebase. Same for `GET /api/admin/analytics` (`?days`) and `GET /api/dev/errors`/`requests`. | `adminRoutes.js:330-333`, `:587`; `dev/monitoring.js:208,262` |
| M6 | **`PATCH /api/tickets/:id/comments/:commentId` and `DELETE` of the same have no `validateParams`**, unlike their siblings. IDs reach Prisma unvalidated; Prisma's UUID typing catches malformed input, so this is a consistency gap rather than a vulnerability. | `ticketRoutes.js:817,924` |
| M7 | **Three department write endpoints have no `adminWriteLimiter`** while every other admin write does: `POST /api/departments`, `PATCH /:id`, `DELETE /:id`. | `departmentRoutes.js:371,386,414` |
| M8 | **No global `window.onerror`/`unhandledrejection` handler**, so async client failures outside React rendering are never reported. | `ErrorBoundary.jsx` |
| M9 | **`/icons/*` is treated as immutable by the service worker but the filenames are not content-hashed**, so a changed icon is cached indefinitely. | `sw.js:86`; `generate-icons.mjs:39` |
| M10 | **The developer's real name, personal email and phone number ship in the client bundle.** Intended feature, publicly scrapeable. | `ContactDeveloper.jsx:20-24` |

### LOW

| # | Finding | Evidence |
|---|---|---|
| L1 | `firebase-debug.log` is untracked but present in the working tree — unrelated tooling residue; not a secret leak (untracked), but it should be removed and added to `.gitignore` | verified via `git status` |
| L2 | `tickets.description` and `ticket_comments.body` have no DB-level length CHECK, unlike other free-text columns | `00:57,97` vs `11:126` |
| L3 | 16 FK columns unindexed, with a wide cascade radius | 7.8 Finding 6 |
| L4 | Two off-brand third-party assets ship on every build (`public/icons.svg`, purple `favicon.svg`); the favicon is also SW-precached | 3.9 |
| L5 | Stale documentation: auth cache TTL, login attempt count, "broadcast is awaited", "polling replaced" | `DEPLOYMENT.md:40,76-79,114`; `IMPLEMENTATION_STATUS.md:66-67` |

## 12.3 Specific vulnerability classes, checked

| Class | Status | Evidence |
|---|---|---|
| **SQL injection** | **Not present.** Zero `$queryRawUnsafe`/`$executeRawUnsafe`; all 38 raw sites use tagged-template binding; the only dynamic identifier is `PORTAL_TABLES` bound as `= ANY($1)` | verified across `backend/` |
| **XSS** | **No sink found.** No `dangerouslySetInnerHTML` anywhere in `frontend/src`; all user text renders as React children. **Mitigation gap:** no CSP (H2) | verified |
| **CSRF** | **Not applicable by design.** Auth is `Authorization: Bearer` only; `credentials` is never set on `fetch`, so no cookie is sent cross-origin | `lib/api.js` (no `credentials`) |
| **IDOR** | **Well defended.** Attachment ownership is checked twice — path containment (`cloudinaryService.js:173-186`) and DB ownership (`uploadRoutes.js:156`). Notification mutations put ownership **in the WHERE clause** rather than checking after read (`notificationRoutes.js:106,147`). Comment soft-delete uses a compare-and-set on `deletedAt: null` (`ticketRoutes.js:998`). Ticket visibility is centralised in `ticketService.js`. | CONFIRMED FROM CODE |
| **Privilege escalation** | **Well defended.** Four layers: `canGrantRole` ("you cannot grant a role you do not hold", `roles.js:271-285`), `canManageAccount` (rank + self-management + protected-role rules, `:222-255`), a last-super-admin floor (`adminRoutes.js:443`), and DB triggers as a backstop (`06:229`, `12:173`, `12:195`). Every list is *derived* from one `ROLE_RANK` table so a new role cannot be missed. See section 13. | CONFIRMED FROM CODE |
| **Brute force** | **Partially defended.** `authLimiter` 10/15 min IP-keyed; no CAPTCHA (M1, M2) | `rateLimiter.js:142-148` |
| **API abuse** | **Defended in-process only** (H4) | `rateLimiter.js:95` |
| **Bot abuse** | **Undefended** (M2) | — |
| **File upload** | **Well defended today** — content-decoded format validation, server-enforced size, server-chosen path, EXIF strip. **Every one of these is Cloudinary's doing** and must be explicitly replaced (11.4) | `cloudinaryService.js:116-142` |
| **Enumeration** | **Defended where it matters.** `GET /api/tickets/track/:n` returns a uniform 404 for missing and private, specifically because ticket numbers are sequential (`ticketRoutes.js:1326-1330`). `requireDev` returns the same generic 403 as every other guard so the DEV surface is not confirmable (`auth.js:128-130,149`). `POST /api/auth/check-email` is IP-limited at 40/15 min to stop email enumeration (`rateLimiter.js:158-164`) — though it still reveals domain policy by design. | CONFIRMED FROM CODE |
| **Information disclosure via diagnostics** | **Defended.** `/api/dev/environment` reports **presence, never values** (`devEnvironment.js:215`); `/api/dev/api-catalog` deliberately ships no server-side fetcher to avoid SSRF (`monitoring.js:305`); `db/records` reads only allow-listed models and columns (`devInspect.js:408-447`) with `safeJson` redaction; `pushService.js:122-124` logs subscription **row ids, not endpoints**, because an endpoint is a capability URL; `ErrorBoundary.jsx:69-71` excludes the query string from crash reports. This is unusually careful work. | CONFIRMED FROM CODE |
| **Audit integrity** | **Strong.** `audit_logs` has RLS enabled with **zero policies and `REVOKE ALL`** (`06:520`), so it is unreachable from any client session. `POST /api/admin/tickets/:id/reveal` **awaits the audit write as a gate** before de-anonymising (`adminRoutes.js:1275`) — the audit row exists before the disclosure happens. Emergency toggles write the audit row **before** the state change (`emergency.js:188,232`). | CONFIRMED FROM CODE |

## 12.4 CORS

`server.js:48-58`: explicit allowlist from `ALLOWED_ORIGINS`, `credentials: true`, and **requests with no `Origin` header are allowed** (`:52`) to permit curl and mobile webviews.

That last line is worth stating plainly: since auth is Bearer-only and no cookie is ever sent, allowing origin-less requests does not create a CSRF path. It does mean the API is directly callable by any non-browser client with a valid token — which is intended, and is what `scripts/smoke-routes.mjs` relies on.

**After migration:** `hono/cors` with the same allowlist. **Add `frontend` and `api` on the same registrable domain** (e.g. `src.abuad.edu.ng` and `api.src.abuad.edu.ng`) so the CORS surface narrows to one origin and the preflight round-trip disappears for most requests.

## 12.5 Security posture summary

The honest summary: **this codebase is more carefully secured than most student projects and than many production ones.** The role hierarchy is derived from a single rank table rather than hand-copied lists, and the file explains that the copies previously accumulated and left `is_staff()` behind (`roles.js:4-20`). Destructive DEV operations require typed confirmations recomputed against live counts (`devDataTools.js:233-241`). The audit trail is a gate, not a log. Anonymity is enforced at the database layer with a column-level `REVOKE`, not just in a serialiser.

The gaps are of two kinds: **things that do not exist yet** (email verification, CSP, bot protection) and **things that only work single-instance** (rate limits, session invalidation). The Cloudflare migration directly fixes the second category and creates the natural moment to fix the first.

---

# 13. Role and Permission Audit

## 13.1 Role storage and hierarchy

**CONFIRMED FROM CODE.** Roles live in exactly one place: `profiles.role`, a PostgreSQL enum `UserRole` with 5 values.

`backend/src/config/roles.js` declares the hierarchy once, and **every permission list is derived from it**:

```js
ROLE_RANK = { STUDENT: 0, REP: 20, ADMIN: 40, SUPER_ADMIN: 60, DEV: 80 }   // :46-52
atLeast = (role) => ALL_ROLES.filter(r => ROLE_RANK[r] >= ROLE_RANK[role])  // :70-71

STAFF_ROLES       = atLeast('REP')          // :74
ADMIN_ROLES       = atLeast('ADMIN')        // :77
SUPER_ADMIN_ROLES = atLeast('SUPER_ADMIN')  // :88  -- includes DEV
DEV_ROLES         = atLeast('DEV')          // :111 -- the one list SUPER_ADMIN is NOT in
PROTECTED_ROLES   = ['DEV']                 // :132
```

The file's header records why this matters (`:4-20`): the same role list was previously spelled out by hand in **at least seven places**, and when `SUPER_ADMIN` was added in migration `04` one copy was missed — `is_staff()` in SQL — **leaving the highest-privilege role with fewer permissions than the role below it.** Deriving everything from one rank table means adding `DEV` could not repeat that mistake.

`DEV_ROLES` is written as `atLeast('DEV')` rather than the literal `['DEV']` for the same reason (`:102-106`): if a role is ever inserted above DEV it inherits the console automatically instead of silently ending up with fewer permissions.

## 13.2 Where permission checks run

| Layer | Mechanism | Is it security? |
|---|---|---|
| **Frontend guards** | 5 `<Outlet>` guards in `RouteGuards.jsx` | **No — UX only, and the file says so.** They hide navigation; they cannot prevent a crafted request. |
| **Frontend UI** | role-derived booleans from `AuthContext.jsx:233-257` via `lib/roles.js` (mirrored from the server's rank table) | No |
| **API route middleware** | `requireAuth` -> `requireStaff`/`requireAdmin`/`requireSuperAdmin`/`requireDev` | **Yes — this is the boundary** |
| **API handler logic** | `canManageAccount` (`roles.js:222`), `canGrantRole` (`:271`), last-super-admin floor (`adminRoutes.js:443`) | **Yes** |
| **Database triggers** | `protect_profile_privileged_columns()` (`06:172-226`), `protect_dev_accounts()` (`12:142-170`), `protect_dev_deletion()` (`12:180-192`) | **Yes — backstop** |
| **Database column grants** | `REVOKE UPDATE ON profiles` then `GRANT UPDATE` on 5 safe columns (`06:140-145`) | **Yes — checked before RLS** |
| **RLS policies** | 29 policies using `is_staff()` / `is_super_admin()` / `auth.uid()` | Defence-in-depth only — the API connects as owner/`service_role` and bypasses them |

**Confirmation requested by the audit brief: are security-sensitive permissions enforced server-side rather than merely hidden in the frontend?**

**Yes — CONFIRMED FROM CODE, structurally rather than by inspection of each handler.** The decisive evidence is `routes/dev/index.js:69`:

```js
router.use(requireAuth, requireDev);   // applied BEFORE any sub-router is mounted
```

All 55 `/api/dev` endpoints are guarded by construction. `middleware/auth.js:123-126` states the property explicitly: *"so a handler added later cannot be reachable by forgetting a middleware. This is the difference between 'every DEV endpoint is guarded' as a claim and as a structural fact."* And it is asserted in `backend/tests/devTools.test.mjs`.

For the other routers the guard is per-route, and the enumeration in section 6 found **no unguarded mutating endpoint**. The only truly public routes are: `GET /`, `GET /health`, `GET /api/departments`, `GET /api/admin/maintenance`, `GET /api/notifications/vapid-public-key`, `GET /api/tickets/track/:n`, `POST /api/auth/check-email`, `POST /api/auth/signup`, `POST /api/client-errors`, and the `optionalAuth` read endpoints (`GET /api/tickets`, `/stats`, `/:id`, `/:id/timeline`, `/:id/comments`, `GET /api/announcements`). Every one of those is a read or a deliberately open write, and each is rate-limited.

## 13.3 The DEV role — deliberate inversion of inheritance

`requireDev` is the only guard a `SUPER_ADMIN` fails. `middleware/auth.js:112-119` gives the reasoning: `requireSuperAdmin` answers *"may this account run the council's portal"*; `requireDev` answers *"is this account the maintainer of the software"*. The DEV console exposes the environment manifest, raw request/error telemetry, a database record viewer, emergency controls and the unfiltered audit stream. Letting the accounts the portal is administered *by* reach those would make granting the Developer permission meaningless.

The protection is symmetric and closes the obvious bypasses:

- `canManageAccount` refuses to change the role of, deactivate, or delete a `DEV` from a lower rank (`roles.js:235-245`), **and protects demotion as well as deactivation** — because "demote to STUDENT first, then deactivate" would otherwise be theatre (`:128-130`).
- `canGrantRole` refuses to grant a role you do not hold (`:271-285`), which stops a `SUPER_ADMIN` minting a DEV to act on their behalf — an account they would control but then be forbidden from managing.
- Nobody manages their own account through the admin endpoints (`:225-230`) — stated as a lockout-prevention rule, not a privilege one.
- The database enforces the same rules independently via `protect_dev_accounts()` and `protect_dev_deletion()`, gated on the transaction-local `app.dev_override` GUC that only the API sets, and only inside the specific transaction that legitimately needs it (`adminRoutes.js:489-491`).

**Privilege escalation risks found: none.** The layering is unusually thorough.

## 13.4 How this must work after migration to Workers

| Element | Change | Risk |
|---|---|---|
| `config/roles.js` | **None.** Pure JS, zero dependencies. Copies across verbatim. | NONE |
| Role source of truth (`profiles.role`) | **None.** Still read per request via `profile.findUnique`. | NONE |
| `requireAuth` | JWT verified locally via JWKS instead of `auth.getUser` (section 10). **The profile read stays**, because `isActive` and `role` come from the database, not the token. | LOW |
| `requireRole` family | Mechanical: Hono middleware instead of Express. Same derived lists. | NONE |
| **Router-level `requireDev`** | **Must be preserved as router-level, not per-route.** Hono's `app.use('/api/dev/*', requireAuth, requireDev)` gives the same structural guarantee. **Add a test that asserts every `/api/dev` route 403s for a SUPER_ADMIN**, mirroring the existing `devTools.test.mjs` assertion. | **MEDIUM — this is the property most easily lost in a framework rewrite** |
| `invalidateUser()` on role change | Today a Map scan (`authCache.js:196`). Becomes either a KV delete (eventually consistent, up to ~60 s) or — **recommended** — no cache at all, since the profile read is a single indexed PK query over a warm Hyperdrive connection. | **MEDIUM if KV is used**: a demoted admin keeps admin rights for up to a minute. **Do not accept that.** |
| `securityLog('dev_console_denied')` | `console.warn` -> Workers Logs, plus an Analytics Engine data point so it is queryable and alertable. **An improvement**: today it is a stdout line in a single container's log. | **improvement** |
| DB triggers and column grants | **Unchanged** under Hyperdrive + PostgreSQL. **All deleted** under D1. | NONE / **CRITICAL** |
| `set_config('app.dev_override', ...)` transaction | Must stay on one pinned connection (6.5) | **MEDIUM — verify explicitly** |

**RECOMMENDATION: do not cache authorisation in KV.** The whole reason `authCache.js` is safe today is that its TTL is 30 seconds *and* `invalidateUser` fires synchronously in the same process (`authCache.js:69-79`). Neither property survives a move to an eventually-consistent global store. Either drop the cache (measure first — a PK lookup over Hyperdrive should be a few milliseconds) or use a Durable Object, which is strongly consistent. **This is the one place where a Cloudflare-native default would quietly weaken the security model.**

---

# 14. Rate Limiting and Abuse Protection

## 14.1 Current implementation

**CONFIRMED FROM CODE.** `backend/src/middleware/rateLimiter.js` (280 lines) — 11 purpose-specific limiters on `express-rate-limit` with the **default `MemoryStore`** (no `store:` option is ever passed, `:95`).

Two design decisions are worth carrying forward verbatim:

1. **Identity, not address** (`:10-15,68-80`). ABUAD students browse from campus WiFi behind a handful of NATs, so an IP bucket is really a "few thousand students" bucket. Authenticated requests key on `u:<userId>`; requests with a bearer token but no resolved user key on `t:<sha256(token)[0:24]>`; only genuinely anonymous traffic falls back to `ip:<bucket>`.
2. **IPv6 is truncated to its /64 prefix** (`:16-23,45-55`), because a single customer is routinely handed a whole /64 and keying on the full address lets an attacker rotate through billions of "new" clients. `::ffff:` IPv4-mapped addresses are unwrapped first so one client is not tracked under two keys. The comment notes `express-rate-limit` 7.5.1 does not export `ipKeyGenerator`, verified via `scripts/probe-ratelimit.mjs`.

| Limiter | Window | Limit | Key | Applied to |
|---|---|---|---|---|
| `apiLimiter` | 15 min | 600 | identity | **all `/api/*`** (`server.js:83`) |
| `authLimiter` | 15 min | 10 | **IP** | `POST /api/auth/signup` |
| `emailCheckLimiter` | 15 min | 40 | **IP** | `POST /api/auth/check-email` |
| `createTicketLimiter` | **1 h** | 15 | identity | `POST /api/tickets` |
| `interactionLimiter` | 5 min | 60 | identity | vote, rating, reopen |
| `commentLimiter` | 5 min | 20 | identity | comment create/edit/delete |
| `notificationLimiter` | 5 min | 150 | identity | all notification reads/writes |
| `uploadLimiter` | 15 min | 30 | identity | upload signature + delete |
| `feedbackLimiter` | **1 h** | 10 | identity | feedback + ratings |
| `adminWriteLimiter` | 5 min | 100 | identity | ~15 admin/DEV writes |
| `clientErrorLimiter` | 10 min | 20 | **IP** | `POST /api/client-errors` |

18 tests assert real HTTP 429s (`RATE_LIMITS.md:8-10`).

## 14.2 Weaknesses

| # | Weakness | Evidence |
|---|---|---|
| W1 | **Per-process state.** Every limit multiplies by the instance count. `RATE_LIMITS.md:82-91` states the deployment "must remain single-instance for these limits to hold as documented." | `rateLimiter.js:95` |
| W2 | **Counters reset on every deploy and every Render cold start.** After a ~50 s wake, all 11 buckets are empty. | inherent to `MemoryStore` |
| W3 | **Login is IP-keyed behind campus NAT.** One student's failed attempts consume the quota for everyone on the same NAT; conversely one NAT masks distributed guessing. | `rateLimiter.js:147` |
| W4 | **No bot protection at all.** No CAPTCHA, no Turnstile, no proof of work. | verified absent |
| W5 | **Nothing runs before the application.** Every request — including a scripted flood — costs a full Express dispatch, and behind `apiLimiter` also an auth resolution. | `server.js:83` |
| W6 | **Three department write endpoints have no write limiter.** | `departmentRoutes.js:371,386,414` |

## 14.3 Recommended Cloudflare architecture — four layers

The native rate-limiting binding **cannot express this app's windows**. CONFIRMED FROM VENDOR DOCS: `simple.period` "must be either 10 or 60" seconds, and limits are **per Cloudflare location**, permissive and eventually consistent, and explicitly "not to be used as an accurate accounting system." The app uses 5-minute, 15-minute and 1-hour windows. A single-layer replacement is therefore not possible.

### Layer 1 — WAF rate-limiting rule (before the Worker, costs nothing per request)

One rule on `http.request.uri.path starts_with "/api/"`, IP-keyed, sized well above legitimate use (e.g. 300 requests / 1 minute -> block 10 minutes). Purpose: shed volumetric floods before they invoke a Worker or reach Hyperdrive. Fixes W5.

**Note:** the Cloudflare free plan includes a limited number of rate-limiting rules. **UNKNOWN — the exact free-plan rule allowance must be verified against the current WAF pricing page before relying on more than one.**

### Layer 2 — Turnstile on the four credential and abuse surfaces

Free, unlimited, privacy-preserving, and no user interaction in the common case. Apply to **signup, login, password reset and ticket creation**. Verify the token server-side in the Worker before any expensive work. Fixes W3 and W4 — and it is the *correct* fix for the NAT problem, because it distinguishes humans from scripts without needing to distinguish IP addresses.

### Layer 3 — Cloudflare rate-limiting binding as a cheap pre-filter

Two bindings with 60-second periods, keyed on the same `identityKey` the code already computes:

| Binding | Limit / 60 s | Purpose |
|---|---|---|
| `RL_BURST` | 60 | catches a runaway client before it touches the Durable Object |
| `RL_AUTH_BURST` | 5 | catches credential-stuffing bursts on `/api/auth/*` |

Near-zero latency (counters are cached in the same machine as the Worker) and no per-request cost.

### Layer 4 — one Durable Object for the exact existing semantics

```
class RateLimiter (SQLite-backed Durable Object)
  id derived from: hash(limiterName + ':' + identityKey)
  storage:  a small table of (windowStart, count) per key
  method:   check({ windowMs, limit }) -> { allowed, remaining, retryAfterSeconds }
```

All 11 limiters keep their exact windows and limits. `identityKey`/`ipOnlyKey`/`ipBucket` (`rateLimiter.js:45-83`) copy across **unchanged** — they are pure functions, and `req.ip` simply becomes `CF-Connecting-IP`.

**Why a Durable Object and not KV:** KV writes are $5 per million beyond 1 M/month included (CONFIRMED FROM VENDOR DOCS). At 4.5 M API requests/month, each hitting 1-2 limiters, that is 4.5-9 M writes = **$17.50-$40/month** — more than the entire rest of the architecture. Durable Object requests are $0.15/million beyond 1 M included, i.e. **$0.53-$1.20/month**. DO is both cheaper and strongly consistent.

**Fixes W1 and W2** — the counters become globally consistent and survive deploys.

### Recommended limits for realistic student usage

Keep every current value. They were sized against a measured request model (`rateLimiter.js:121-127` documents `apiLimiter`'s 600/15 min as ~40/min sustained, "far above real usage but low enough to blunt a scripted flood"), and section 3.5's per-page counts confirm the headroom. Two changes, plus one correction:

| Endpoint | Current | Recommended | Reason |
|---|---|---|---|
| `POST /api/auth/signup` | 10 / 15 min per IP | **keep, plus Turnstile** | Turnstile, not a lower limit, is the answer to NAT |
| Login (browser-side, so **currently unlimited by this API**) | — | **Turnstile plus a WAF rule on the Supabase auth origin** | **Gap worth naming: login goes browser-to-Supabase, so `authLimiter` never sees it.** Supabase applies its own limits; if login is ever proxied through the Worker, apply 10/15 min plus Turnstile. |
| `GET /api/notifications` | 150 / 5 min | **keep; then halve real traffic by fixing the double-mounted bell** (3.5) | The limit is not the problem; the client is |
| Department writes | none | **add `adminWriteLimiter`** | W6 |
| `POST /api/tickets` | 15 / h | keep | matches a genuine reporting burst during an incident |
| `POST /api/tickets/:id/comments` | 20 / 5 min | keep | this is the 4/min that corrects `LOAD_TESTING.md` (5.4) |
| Uploads | 30 / 15 min | keep | strictest authenticated budget, and correctly so |
| DEV console endpoints | inherit `apiLimiter` + `adminWriteLimiter` | keep | `server.js:118-121` deliberately mounts `/api/dev` **behind** `apiLimiter` so the console cannot be used to bypass rate limiting. Preserve that ordering in Hono. |

---

# 15. Caching Strategy

## 15.1 What exists today

**CONFIRMED FROM CODE.** `backend/src/middleware/httpCache.js` (83 lines) is deliberately narrow, and its header states the reasoning: *"nearly every response varies by viewer, and a shared cache holding one student's ticket list would be a data leak rather than an optimisation."*

Rules it follows (`:17-31`): `private` unless byte-identical for everyone; never on a mutating method or a non-2xx (headers are set on the way out via a wrapped `res.json`, `:50-66`, so an error response never inherits a cache header); `stale-while-revalidate` for instant back-navigation; `Vary: Authorization` on anything private, because two accounts share one browser profile's cache.

**Only two endpoints opt in:**

| Endpoint | Header | Evidence |
|---|---|---|
| `GET /api/departments` | `private, max-age=60, stale-while-revalidate=300`, `Vary: Authorization` | `departmentRoutes.js:82` |
| `GET /api/admin/maintenance` | `public, max-age=30, stale-while-revalidate=120` | `adminRoutes.js:145` |

Plus three in-process caches: sessions (30 s), settings (10 s), moderation words (30 s). Plus browser/SW caching of static assets (`vercel.json:10-18`, `sw.js:84-113`).

## 15.2 Classification of every cacheable endpoint

### Do not cache — ever

| Endpoint | Why |
|---|---|
| `GET /api/auth/me` | the caller's own profile and role; **caching this is a privilege-escalation vector** |
| `GET /api/notifications` | per-user, changes constantly |
| `GET /api/tickets?mine=true` | per-user |
| `GET /api/tickets/:id/comments` | contains internal notes filtered **in SQL** by viewer role (`ticketRoutes.js:643`) — the response body differs by role |
| `GET /api/tickets/:id`, `/:id/timeline` | anonymity and internal fields vary by viewer |
| `GET /api/feedback/mine`, `/ratings/state` | per-user |
| **every `/api/admin/*` and `/api/dev/*`** | privileged, and the DEV console reports live state a developer is about to act on. `noCache` (`httpCache.js:80`) exists for exactly this. |

### Short-term cache (seconds to a minute)

| Endpoint | Recommendation | Basis |
|---|---|---|
| `GET /api/admin/maintenance` | **`public, max-age=30, s-maxage=30, stale-while-revalidate=120`, cached at the Cloudflare edge** | Already `public` and identical for every caller. `usePortalSettings.js` collapses it to one fetch per page load, but `Signup.jsx:90` still bypasses that (3.5). **This is the single best edge-cache candidate in the API** — every first page load hits it. |
| `GET /api/tickets/stats` | `private, max-age=30, stale-while-revalidate=120` | 5 DB queries (3 `groupBy` + 2 `count`, `ticketRoutes.js:172-186`) on every home and dashboard load. `USAGE_AUDIT.md:582` estimates **32,500 aggregate scans/day** at Scenario C. **The highest-value new cache header available.** |
| `GET /api/tickets` (public board, page 1, no filters) | `private, max-age=30, stale-while-revalidate=120` | most-hit list; 30 s staleness on a public complaint board is acceptable |
| `GET /api/announcements` | `private, max-age=60, stale-while-revalidate=300` | currently **no cache header at all** (`USAGE_AUDIT.md:556`); ~5 queries per call, changes a few times a month |
| `GET /api/tickets/track/:n` | `public, max-age=60` — **safe to edge-cache** | returns only 8 non-identifying fields with a uniform 404 (`ticketRoutes.js:1313-1330`). Genuinely public. |

### Long-term cache (minutes to hours)

| Endpoint | Recommendation | Basis |
|---|---|---|
| `GET /api/departments` | keep `max-age=60`; **raise to 300** | 7-8 rows that change perhaps once a term (`01:412-420`, `05:80-89`) |
| `GET /api/notifications/vapid-public-key` | **`public, max-age=86400`, edge-cached** | a build-time constant returned from an unauthenticated endpoint |
| `GET /api/dev/registry`, `GET /api/dev/permissions`, `GET /api/dev/api-catalog` | `private, max-age=300` | derived from static config (`config/devTools.js`, `config/roles.js`); changes only on deploy |
| Static assets `/assets/*` | already `max-age=31536000, immutable` | content-hashed |
| `/icons/*` | **add `max-age=604800`** — currently no header (M9) | not content-hashed, so not `immutable` |
| `/sw.js` | keep `max-age=0, must-revalidate` | **must not change**, or updates stop reaching installed PWAs |

## 15.3 Which Cloudflare mechanism for which job

| Mechanism | Use it for | Do NOT use it for |
|---|---|---|
| **HTTP `Cache-Control` (browser)** | everything above — it is free, requires no code, and works today | anything without `Vary: Authorization` on a `private` response |
| **Cloudflare CDN / edge cache (`s-maxage`)** | the 3 genuinely public endpoints: `/api/admin/maintenance`, `/api/notifications/vapid-public-key`, `/api/tickets/track/:n` | **anything with `Vary: Authorization`.** A `private` response must never reach a shared cache. |
| **Cache API in the Worker** | expensive computed reads with a short TTL, keyed manually — `/api/tickets/stats` is the candidate if the header alone proves insufficient | authenticated per-user data |
| **Workers KV** | the **JWKS key set** (10-minute TTL, keyed by `kid`) and portal settings if Hyperdrive caching is not used. Reads are 10 M/month included. | **authorisation state** — KV is eventually consistent up to ~60 s (section 13.4). **Never cache `profiles.role` or `is_active` in KV.** |
| **Hyperdrive query caching** | read-only, non-per-user queries: the `app_settings` singleton (replacing `settingsService.js`'s 10 s cache) and `moderation_words` (replacing `moderationService.js`'s 30 s cache) | any query whose result differs by user |
| **Durable Object** | strongly consistent shared state: rate-limit counters, the error ring, and the profile cache **if** one is needed | high-volume read caching (each request is billed) |
| **Static asset serving** | the whole frontend | — |

## 15.4 Measured impact

The single largest available win is **not** an endpoint cache. It is 15.2's short-term cache on `/api/tickets/stats` combined with the three client-side fixes from 3.5:

| Fix | Effort | Effect at Scenario C (ASSUMPTION, inputs from `USAGE_AUDIT.md`) |
|---|---|---|
| Render one `NotificationBell` instead of two | 1 line | **-1.5 M requests/month, -4.5 M DB queries/month** (bell polling is 35% of all traffic and it is currently doubled) |
| Cache header on `/api/tickets/stats` | 1 line | **-16,000 aggregate scans/day** (~half of 32,500) |
| `Signup.jsx` uses `usePortalSettings` | 1 line | -1 request per signup page view |
| Cache header on `/api/announcements` | 1 line | ~-60% of announcement list queries |

**Three lines of code and one middleware call remove roughly a third of all API traffic.** Do this on the current stack, before migrating. It shrinks every subsequent number in this document.

---

# 16. Background Jobs and Async Processing

## 16.1 What exists today

**CONFIRMED FROM CODE: there is no scheduler, no queue, no worker and no cron anywhere in the application.** The only recurring work in the entire system is external: a GitHub Actions cron curling `/health` every 10 minutes (`keepalive.yml:26`).

The three pieces of asynchronous work that do exist are all in-request:

| Work | Mechanism | Problem |
|---|---|---|
| Single-user push | `notify()` calls `sendToUser().catch(...)` **without awaiting** (`pushService.js:175-177`) | fire-and-forget after the DB row is written. The row is the source of truth, so a lost push is degraded, not broken. |
| **Broadcast push** | `notifyMany()` writes rows with `createMany`, then runs an **un-awaited async IIFE** looping chunks of 50 (`pushService.js:206-217`) | **up to 10,000 outbound HTTPS calls continuing after the response is sent.** The #1 documented bottleneck (`USAGE_AUDIT.md:1457`). |
| Moderation pattern warm-up | `warmPatternCache` after `listen()`, not awaited (`server.js:159`) | 1,965 ms of CPU at boot |

## 16.2 Work that should exist but does not

| Missing job | Consequence today | Evidence |
|---|---|---|
| **Notification retention** | `notifications` grows unbounded; **165 MB/year, 69% of it from announcement broadcasts** — the single largest contributor to the Supabase 500 MB cliff at month 12-13 | `USAGE_AUDIT.md:604-621,828` |
| **Audit log retention** | `audit_logs` is append-only with no policy | `USAGE_AUDIT.md:786` |
| **Orphaned image cleanup** | no reconciliation between storage objects and `ticket_attachments`; `ticket.delete` does not delete images | `ticketRoutes.js:582` |
| **SLA breach detection** | `SLA_BREACH` exists in `NotificationType` and nothing emits it; `tickets.due_at` is stored and never checked | `USAGE_AUDIT.md:801` |
| **Poll open/close notification** | `POLL_OPENED` is declared and never emitted; `polls.closes_at` is stored and never acted on | `USAGE_AUDIT.md:802` |
| **Counter reconciliation** | exists only as a manual DEV tool (`/api/dev/reconcile/apply`); with the double-counting bug live (7.8 Finding 1), drift is guaranteed | `devDiagnostics.js:795-821` |
| **Dead push subscription pruning** | happens opportunistically on 404/410 (`pushService.js:137-141`) and manually via a DEV tool; never scheduled | |

**This is the strongest non-cost argument for the migration.** Cloudflare provides Cron Triggers, Queues and Workflows at no meaningful additional cost, and the current platform provides none of them. Seven pieces of missing work become straightforward.

## 16.3 Recommended mapping

| Work | Mechanism | Why that one | Cost |
|---|---|---|---|
| **Announcement broadcast fan-out** | **Queues** | Needs durability, retry, backoff, dead-lettering and back-pressure across up to 10,000 recipients. `ctx.waitUntil` is bounded by the invocation and gives no retry; a Cron Trigger cannot react to a publish. | 200 messages/broadcast x 3 ops x 4 broadcasts/month = **2,400 ops/month vs 1 M included = $0** |
| **Single-user push** | **`ctx.waitUntil()`** | One or two subrequests, best-effort by design, the row is already durable. A queue would be over-engineering. | $0 |
| **Notification retention** (delete read notifications older than 90 days, and all notifications older than 1 year) | **Cron Trigger**, daily | Simple, idempotent, time-driven. Must delete in bounded batches. | 30 invocations/month = $0 |
| **Audit log retention** (archive to R2, then delete beyond the retention window) | **Cron Trigger**, monthly | Audit data must be retained, not destroyed — write a JSONL export to R2 first, then delete. **Requires a written retention policy decision that does not exist yet.** | $0 |
| **Orphaned object sweep** | **Cron Trigger**, weekly, **report-only by default** | R2 `list()` left-joined against the two path columns. Deletion behind a typed confirmation, mirroring `devGuards.js`. | $0 |
| **SLA breach detection** | **Cron Trigger**, hourly, enqueueing notifications to the existing Queue | `due_at` and the `SLA_BREACH` enum already exist; only the scheduler is missing | $0 |
| **Poll open/close** | **Cron Trigger**, hourly | same shape | $0 |
| **Counter reconciliation drift check** | **Cron Trigger**, daily, **report-only** | `detectDrift()` already exists (`devDiagnostics.js:673-752`); alert rather than auto-fix, because silent auto-repair hides the bug that caused the drift | $0 |
| **Supabase keep-alive `SELECT 1`** | **Cron Trigger**, every 6 h | **Must be created.** Render's cold start disappears, but Supabase free projects still auto-pause after 7 days idle, and today the GitHub cron is what prevents that (`USAGE_AUDIT.md:1074`). **Do not delete `keepalive.yml` until this exists.** | $0 |
| **Dead subscription prune** | **Cron Trigger**, weekly | the SQL already exists (`dev/notifications.js:433`) | $0 |
| Multi-step orchestration | **Workflows — not needed** | Nothing here has durable multi-step state with human-scale delays. Adding Workflows would be complexity without a requirement. | — |
| External background processing | **Not needed** | Nothing requires a long-running process, a native binary, or more than 30 s of CPU | — |

**Total added cost for eleven jobs, nine of which do not exist today: $0.** All of it sits inside the Workers Paid plan's included allowances.

## 16.4 Explicit warning against over-Workerising

The audit brief cautions against forcing everything into a request lifecycle. Two specific temptations to refuse:

1. **Do not put the broadcast in `ctx.waitUntil`.** It would appear to work at 50 students and fail silently at 5,000, with no retry and no visibility — the same failure mode as today, just relocated. Use the Queue.
2. **Do not put retention deletes in a request path** ("delete a few old rows on every write"). It makes latency unpredictable, it is untestable, and it hides the very growth problem the job exists to make visible. Use a Cron Trigger with bounded batches and a logged count.

---

# 17. Traffic and Scale Modelling

## 17.1 Model inputs

Every figure in this section is an **ASSUMPTION**. There is no analytics vendor in the product (3.8) and **no load test has been run at any concurrency level** (`LOAD_TESTING.md:5-8`). The behavioural inputs are inherited from `USAGE_AUDIT.md:44-53` and the per-request counts are **CONFIRMED FROM CODE** (3.5).

| Input | Value | Source |
|---|---|---|
| Sessions per daily-active user per day | 1.3 | ASSUMPTION, `USAGE_AUDIT.md:44` |
| Page views per session | 5 | ASSUMPTION, `:45` |
| Session length | ~8 min | ASSUMPTION, `:46` |
| Bell polls per session | **8 with one bell, 16 as currently shipped** | CONFIRMED: `POLL_MS = 60_000` (`NotificationBell.jsx:15`), **mounted twice** (`Layout.jsx:281,335`) |
| API requests per session | **~23 with one bell, ~31 as shipped** | derived from 3.5 |
| DB round trips per API request | ~5 | ASSUMPTION, `:53`; upper end CONFIRMED — a ticket detail page view is ~17-18 round trips (`:150`) |
| Tickets per student per month | 0.3 | ASSUMPTION, `:47` |
| Comments per ticket | 3 | ASSUMPTION, `:48` |
| Tickets with attachments | 40%, 1.5 images each | ASSUMPTION, `:49-50` |
| Announcements per month | 4 | ASSUMPTION, `:52` |
| Read : write ratio | ~85 : 15 | ASSUMPTION, `:1131` |

**The double-mounted bell matters enough to be modelled explicitly**, because bell polling is 35% of traffic at one instance and 52% at two. Both columns are given throughout; **"as shipped" is the number to plan against until the fix lands.**

## 17.2 Scenario 1 — Normal day

| Metric | Low (1,000 MAU) | Medium (5,000 MAU) | High (10,000 MAU) |
|---|---:|---:|---:|
| Registered students | 1,000 | 5,000 | 10,000 |
| Daily active users | 300 | 2,000 | 5,000 |
| Sessions/day | 390 | 2,600 | 6,500 |
| **API requests/day** (one bell) | ~9,000 | ~60,000 | ~150,000 |
| **API requests/day** (as shipped) | **~12,100** | **~81,000** | **~202,000** |
| **API requests/month** (one bell) | ~270,000 | ~1.8 M | ~4.5 M |
| **API requests/month** (as shipped) | **~364,000** | **~2.43 M** | **~6.07 M** |
| DB queries/month (one bell) | ~1.35 M | ~9 M | ~22.5 M |
| DB queries/month (as shipped) | ~1.8 M | ~12 M | **~30 M** |
| DB reads : writes | ~85 : 15 | ~85 : 15 | ~85 : 15 |
| Rows written/month (incl. index amplification) | ~40,000 | ~200,000 | **~400,000** |
| Image uploads/month | ~180 | ~900 | **~1,800** |
| New image storage/month | ~54 MB | ~270 MB | **~540 MB** |
| Cumulative image storage after 12 months | ~0.65 GB | ~3.2 GB | **~6.5 GB** |
| Image bandwidth/month | ~0.5 GB | ~2.3 GB | **~4.5 GB** |
| Frontend bandwidth/month | ~0.6 GB | ~3 GB | ~6 GB |
| DB growth/month | ~4 MB | ~19 MB | **~38 MB** |
| DB size after 12 months | ~50 MB | ~230 MB | **~450 MB** |
| Peak concurrent users | ~30 | ~200 | **~500** |
| Sustained requests/sec at peak | <1 | ~5-8 | **~15-25** |
| Supabase Auth MAU | ~500 | ~2,800 | ~7,000 (14% of the 50,000 free tier) |

Source for the derived volumes: `USAGE_AUDIT.md:1137-1207`.

## 17.3 Scenario 2 — Busy period

Trigger examples that apply to this specific portal: **registration week** (signup + first-ticket burst), **a campus-wide incident** (water, power, hostel, ICT outage -> a complaint spike plus an announcement broadcast), **an SRC election** (poll voting concentrated into hours), **results release** (academic complaints).

| Metric | Value | Notes |
|---|---:|---|
| Registered | 10,000 | |
| Daily active | **8,000** | 80% of the population in one day |
| Sessions/day | 10,400 | |
| API requests/day (one bell / as shipped) | ~240,000 / **~323,000** | |
| API requests/month (one bell / as shipped) | ~7.2 M / **~9.7 M** | |
| DB queries/month | ~36 M / ~48 M | |
| Peak concurrent users | **~900** | |
| Sustained requests/sec at peak | **~30-45** | |
| DB queries/sec at peak | **~150-225** | |
| Upload volume | ~1,800/month, but concentrated | |
| **Announcement broadcast** | **1 publish -> 10,000 `notification` rows + up to 10,000 outbound pushes** | The defining event of a busy period, and today the thing most likely to break |

**Today's failure mode at this level, CONFIRMED FROM CODE:** `render.yaml:17` is `plan: free` — 0.1 shared CPU, 512 MB, one instance. `USAGE_AUDIT.md:1464` puts the comfortable ceiling at 150-500 concurrent and predicts failure past **~40 sustained requests/sec**. This scenario sits at 30-45 req/s. **The current stack is at or slightly past its ceiling during a busy period**, and the announcement fan-out — which is exactly what an incident triggers — is documented as failing from **1,000-2,000 students** (`:1457`).

**Under the recommended architecture:** 30-45 req/s is unremarkable for Workers. The load moves onto the database, where ~150-225 queries/sec must be served by Supabase's free-tier compute through Hyperdrive's pool. That is the real limit, and it is where measurement is needed.

## 17.4 Scenario 3 — Extreme spike

**Model:** a campus-wide failure at 09:00. Word spreads via WhatsApp. **3,000 students open the portal within 30 minutes**; 2,000 of them keep a tab open; the SRC publishes an announcement mid-event.

| Metric | Value | Basis |
|---|---:|---|
| Students arriving in 30 min | 3,000 | ASSUMPTION |
| Concurrent open tabs | **2,000-4,000** | `USAGE_AUDIT.md:1235-1248` |
| Requests in the 30-min window | ~60,000-70,000 | `:1240` |
| Sustained requests/sec | **~35** | `:1246` |
| **If compressed into 5 minutes** | **~200 req/s** | `:1246` |
| Bell polling alone at 3,000 tabs | **50 req/s and 150 DB queries/sec, continuously** — doubled to 100/300 as shipped | `:870,1246` |
| DB queries in the window | ~300,000 (~170/s) | `:1240` |
| Ticket creation burst | capped at 15/hour/account by `createTicketLimiter` (`rateLimiter.js:173-178`) | CONFIRMED |
| Comment burst | capped at 4/min/account (`:196-199`) -> theoretical max ~333/s against a measured ~470/s single-process moderation ceiling | CONFIRMED, 5.4 |
| Broadcast during the event | 10,000 rows + 10,000 pushes | CONFIRMED |

### Component-by-component under this load

| Component | Verdict | Reasoning |
|---|---|---|
| **Worker compute** | **Not a bottleneck.** | 200 req/s is ~17 M requests/day-equivalent; Workers scale horizontally with no configured concurrency limit. CPU per request is milliseconds. |
| **Static assets / CDN** | **Not a bottleneck.** | Free and unlimited, served from the edge. Content-hashed with `immutable`. Nigeria is served from a nearby PoP rather than Oregon. |
| **Rate limiting** | **Protective, if layered as recommended.** | The WAF rule and the rate-limit binding shed a scripted flood **before** a Worker is invoked. The DO handles the per-purpose budgets. Today, by contrast, every flood request costs a full Express dispatch plus an auth resolution. |
| **Database — the actual bottleneck** | **The limiting resource in every architecture.** | 170-1,000 queries/sec must reach Supabase. Hyperdrive caps at ~100 origin connections (Paid). At 5 ms per query that is a theoretical 20,000 queries/sec, so **the pool is not the limit — Supabase's free-tier compute is.** UNKNOWN: the actual instance size and its ceiling. **This is the single measurement the project most needs.** |
| **`GET /api/tickets/stats`** | **Highest-risk endpoint.** | 5 whole-table aggregates (3 `groupBy` + 2 `count`, `ticketRoutes.js:172-186`) on the home and dashboard pages — the two pages a spike lands on. `USAGE_AUDIT.md:582` estimates 32,500 aggregate scans/day at normal load. **A 30 s cache header (15.2) is the mitigation and it is one line.** |
| **`GET /api/admin/analytics`** | Second-highest risk. | 7 parallel aggregates plus a conditional `findMany` pulling **~36,000 rows into memory** (`USAGE_AUDIT.md:587`) plus 2 raw `date_trunc` scans. Staff-only, so low frequency — but it competes for the same connections. |
| **Ticket search (`?q=`)** | Degrades, does not fail. | 4 unindexed `ILIKE '%q%'` scans (`ticketService.js:791-794`). Fine at ~36,000 rows; the fix is `pg_trgm` + GIN, which requires PostgreSQL. |
| **Storage** | **Not a bottleneck.** | Direct-to-R2 presigned PUT: bytes never touch a Worker. R2 has no meaningful throughput ceiling at this scale, and delivery is CDN-cached with immutable keys. |
| **Broadcast** | **Fixed by Queues.** | Today: 10,000 detached HTTPS calls after the response, no retry, no visibility. With Queues: bounded batches, platform retry, dead-letter queue, and back-pressure that does not touch the request path. |
| **Push services (FCM/Mozilla/Apple)** | External limit, unchanged. | 10,000 pushes will be throttled by the vendors regardless of platform. The Queue's retry and backoff is the correct response; the current chunk-of-50 loop is not. |

### Named failure modes, in the order they would occur

1. **Supabase compute saturation.** First and most likely. Symptom: query latency climbs, then `Failed to acquire a connection from the pool` from Hyperdrive. Mitigation: cache headers on `/stats` and `/announcements`, Hyperdrive query caching on `app_settings` and `departments`, fix the double bell. Escalation: Supabase Pro.
2. **Bell polling saturating the database while nothing else is wrong.** 3,000 tabs = 150 queries/sec (300 as shipped) purely for a badge count. Mitigation: fix the double mount; then consider raising the interval during high load, or serving the unread count from a cheaper source.
3. **Push vendor throttling.** Visible as a growing dead-letter queue rather than a user-facing failure, because the bell is the source of truth.
4. **Moderation CPU on cold isolates.** Comment posts occasionally take seconds. Bounded by the Workers Paid 30 s CPU limit; the fix is the trie matcher (5.4).
5. **Image transformation cap.** If a spike drives many distinct images past 5,000 unique transformations in a month, new transformations return a `9422` error — and Cloudflare documents an `onerror` parameter to fall back to the original. **Design the delivery Worker with that fallback**, so a busy month degrades to an unoptimised image rather than a broken one.

**What does not happen under the recommended architecture, and does happen today:** a 50-second cold start at the exact moment 3,000 students arrive, because the keepalive cron dropped a run.

---

# 18. Cost Analysis

## 18.1 Verified unit prices

All **CONFIRMED FROM VENDOR DOCS**, read during this audit.

| Service | Free allowance | Paid rate |
|---|---|---|
| **Workers** (`workers/platform/pricing`, upd. 2026-08-28) | 100,000 req/day; 10 ms CPU per invocation | **$5/month minimum.** 10 M requests + 30 M CPU-ms included; +$0.30/M requests; +$0.02/M CPU-ms; **no egress or bandwidth charges** |
| **Workers static assets** (`workers/static-assets/billing-and-limitations`) | — | **Requests to static assets are free and unlimited. No storage cost.** |
| **Hyperdrive** | 100,000 queries/day | **Unlimited queries. No charge.** ~100 origin connections |
| **D1** (`d1/platform/pricing`, upd. 2026-04-21) | 5 M rows read/day; 100,000 rows written/day; 5 GB | 25 B rows read + 50 M rows written + 5 GB included; +$0.001/M read; +$1.00/M written; +$0.75/GB-mo |
| **R2** | 10 GB-month; 1 M Class A; 10 M Class B | $0.015/GB-mo; $4.50/M Class A; $0.36/M Class B; **egress free** |
| **Images Transformations** (`images/pricing`, upd. 2026-07-08) | **5,000 unique transformations/month** (works on R2-hosted images) | +$0.50 / 1,000 unique transformations |
| **Durable Objects** | 100,000 req/day; 13,000 GB-s/day | 1 M req + 400,000 GB-s included; +$0.15/M req; +$12.50/M GB-s; SQLite rows match D1 rates |
| **Workers KV** | 100,000 reads/day; 1,000 writes/day; 1 GB | 10 M reads + 1 M writes + 1 GB included; +$0.50/M reads; **+$5.00/M writes**; +$0.50/GB-mo |
| **Queues** | 10,000 ops/day | 1 M ops/month included; +$0.40/M. 3 ops per delivered message |
| **Workers Logs** | 200,000 events/day, 3-day retention | 20 M events/month included; +$0.60/M; 7-day retention |
| **Turnstile** | free, unlimited | — |
| **Analytics Engine** | **UNKNOWN — pricing not verified in this audit** | Workers Logs is the price-confirmed fallback for the same job |

## 18.2 Current architecture cost

| | Low (1k MAU) | Medium (5k) | High (10k) — year 1 | High (10k) — year 2 | Busy month |
|---|---|---|---|---|---|
| **Vercel** Hobby | $0 | $0 | $0 (6-8% of 100 GB) | $0, or **$20** Pro if the commercial-use ToS is enforced | $0 |
| **Render** | $0 free (**with ~50 s cold starts**) or **$7** Starter | $0-7 | **$7** Starter | $7 | **$7-25** Standard |
| **Supabase** | $0 | **$25** Pro (egress, per `USAGE_AUDIT.md:1471`) | **$25** Pro (500 MB DB crossed at ~month 12-13) | $25 | $25 |
| **Cloudinary** | $0 | $0 | $0 (~29 credits vs 25 free by month 12) | **~$89** Plus | $0 / $89 |
| **GitHub Actions** keepalive | $0 | $0 | $0 | $0 | $0 |
| **Total** | **$0-7** | **$25-32** | **$32** | **$121-141** | **$32-50** / **$121-139** |

**Assumptions stated:** Render Starter is treated as required at Medium and above because the free tier's ~50 s cold start is not an acceptable user experience and the keepalive burns the entire free instance-hour allowance (`USAGE_AUDIT.md:1012`). Supabase Pro is triggered by egress at Medium and by the 500 MB storage limit at High. Cloudinary Plus is triggered by cumulative stored images, not by monthly traffic — which is why it appears in year 2 regardless of whether usage grows.

**`USAGE_AUDIT.md:1285-1290` shows the same stack at $0-7 at High if three optimisations are done first.** That is a real and important alternative to migrating, and it is treated as Option D in section 19.

## 18.3 Recommended architecture cost (Option B: Workers + Hyperdrive + Supabase Postgres + R2)

Volumes are the **as-shipped** column from 17.2 (double bell), which is the conservative choice. CPU is modelled at **5 ms/request central, 8 ms pessimistic**.

| Line item | Low (364k req/mo) | Medium (2.43 M) | High (6.07 M) | Busy month (9.7 M) |
|---|---:|---:|---:|---:|
| Workers Paid base | $5.00 | $5.00 | $5.00 | $5.00 |
| Static assets (whole frontend) | $0 | $0 | $0 | $0 |
| Worker requests (10 M included) | $0 | $0 | $0 | $0 |
| Worker CPU @5 ms / @8 ms | $0 / $0 | $0 / $0 | **$0.01 / $0.37** | **$0.37 / $0.95** |
| Hyperdrive (unlimited) | $0 | $0 | $0 | $0 |
| Durable Objects (rate limit, ~20% of requests) | $0 | $0 | **$0.00** | **$0.00** |
| Queues (4 broadcasts x 200 msgs x 3 ops) | $0 | $0 | $0 | $0 |
| KV (JWKS, ~1 read per cold isolate) | $0 | $0 | $0 | $0 |
| Workers Logs (1 event/request, 20 M included) | $0 | $0 | $0 | $0 |
| R2 storage — year 1 / year 2 | $0 / $0 | $0 / $0 | **$0 / $0.05** | $0.05 |
| R2 Class A + Class B ops | $0 | $0 | $0 | $0 |
| Image Transformations — year 1 / year 2 | $0 / $0 | $0 / $0 | **$0.50 / $2.50** | $0.50-2.50 |
| **Cloudflare subtotal** | **$5.00** | **$5.00** | **$5.51-5.87** (yr 1) / **$7.55-8.05** (yr 2) | **$5.92-8.50** |
| PostgreSQL — Supabase **Free** | $0 | $0 | $0 *(requires the notification retention job)* | $0 |
| PostgreSQL — Supabase **Pro** | — | — | **$25** *(without the retention job, from ~month 13)* | $25 |
| **TOTAL, free Postgres** | **~$5** | **~$5** | **~$6** (yr 1) / **~$8** (yr 2) | **~$6-9** |
| **TOTAL, Supabase Pro** | **~$30** | **~$30** | **~$31** (yr 1) / **~$33** (yr 2) | **~$31-34** |

### Where the numbers come from

- **Requests:** 6.07 M/month at High is 61% of the 10 M included. Even the busy month's 9.7 M stays inside. **Request volume never becomes a cost at 10,000 students.**
- **CPU:** `6.07 M x 5 ms = 30.4 M CPU-ms` — which lands *exactly* at the 30 M included allowance. **The double-mounted bell is what pushes CPU to the boundary; fixing it drops the figure to 22.5 M and restores ~25% headroom.** Even at a pessimistic 8 ms the overage is under $1.
- **Durable Objects:** only the purpose-specific limiters call the DO; the generic backstop and the bell are handled by the free WAF rule and the rate-limit binding. That puts DO calls at ~20% of requests = ~1.2 M/month, just above the 1 M included, so ~$0.03. Duration is negligible **because the DO is hibernation-eligible immediately after each `check()`** — no WebSockets, no alarms.
- **KV is deliberately used for almost nothing.** KV writes at $5.00/M are the most expensive per-operation price in the whole Cloudflare catalogue; routing 6 M rate-limit counters through KV would cost **$30/month, more than everything else combined.** That is why section 14 specifies a Durable Object.
- **R2 and Images stay inside free allowances for a full year**, and cost single-digit dollars in year 2.

## 18.4 Option A cost (D1 instead of Postgres), for comparison

| Line item | High (10k MAU) |
|---|---:|
| Workers Paid base | $5.00 |
| Worker requests + CPU | $0.01-0.37 |
| **D1 rows read** — ~30 M queries x ~30 rows avg = ~900 M rows | **$0** (25 **billion** included) |
| **D1 rows written** — ~400,000 rows incl. index amplification | **$0** (50 M included) |
| **D1 storage** — ~450 MB/year | **$0** (5 GB included) |
| R2 + Images + DO + Queues + KV | $0.50-2.55 |
| **TOTAL** | **~$5.50-8.00** |

**D1 is $0 at this workload, and so is Hyperdrive.** The two options cost the same. **There is no financial argument for D1** — only the weeks of rewrite and the capability losses catalogued in section 8. That is the whole case, in one table.

## 18.5 Which service is most likely to become the largest monthly cost?

**Today: Cloudinary.** It is the only line item that reaches three figures, and it does so on **cumulative stored images**, not on traffic — so it arrives even if the student population never grows. `USAGE_AUDIT.md:694` projects ~29 credits against a 25-credit free allowance by month 12, and clearly past it as cumulative storage passes ~13 GB in year 2. **That $89/month is the single largest avoidable cost in the project, and R2 removes it entirely.**

**After migration: the PostgreSQL host.** At $25/month for Supabase Pro it would be **80% of a $31 bill**, with Cloudflare's entire share under $9. Every other component is inside an included allowance at 10,000 students.

**And that $25 is itself avoidable.** It is triggered by the 500 MB database limit, and **`notifications` is 165 MB/year of the ~450 MB/year of growth, 69% of it from announcement broadcast rows** (`USAGE_AUDIT.md:604-621,828`). Two changes remove most of it:

| Change | Effort | Effect |
|---|---|---|
| Cron Trigger: delete read notifications older than 90 days | hours | steady-state `notifications` drops to roughly 25% of the current projection — about **-124 MB/year** |
| Replace per-user announcement rows with one announcement row plus a read-receipt table | 1-2 days | removes **~120 MB/year** and turns a 10,000-row insert into a 1-row insert, which also fixes the #1 bottleneck at its source |

**Doing either defers the Supabase 500 MB crossing by years and takes the recommended architecture's total cost to ~$6/month at 10,000 students.**

## 18.6 Honest uncertainty

| Estimate | Confidence | Primary uncertainty |
|---|---|---|
| Cloudflare unit prices | **High** | read from live docs during this audit; subject to vendor change |
| Cloudflare subtotal at each tier | **Medium-high** | the volumes are modelled, but every tier sits so far inside the included allowances that even a 3x error in the traffic model does not change the $5-10 conclusion |
| Worker CPU per request | **Low-medium** | 5 ms is an estimate. **Must be measured** with a real Prisma-over-Hyperdrive request in staging. This is the one Cloudflare figure that could move materially. |
| Current-stack cost | **Medium** | inherited from `USAGE_AUDIT.md`, which flags every provider price as needing verification (`:1076`) |
| Cloudinary year-2 cliff | **Medium** | depends on actual image volume and view counts, neither of which is instrumented |
| Traffic model | **Low-medium** | no analytics, no load test. `USAGE_AUDIT.md:1821` rates its own traffic model "Medium" confidence. |
| Supabase compute ceiling under spike | **UNKNOWN** | not measurable from the repository; the single most important gap |

**Estimated monthly cost of the recommended architecture at 10,000 students: $5-$10, or $30-$35 if Supabase Pro becomes necessary.**
**Primary uncertainty: whether the notification retention job is done, which is worth $25/month — five times more than every Cloudflare line item combined.**

---

# 19. Architecture Options Comparison

## OPTION A — Maximum Cloudflare

```
Cloudflare Workers (static assets)  +  Workers (API, Hono)
  + D1  +  R2  +  Durable Objects  +  Queues  +  KV
  + custom authentication
```

| Dimension | Assessment |
|---|---|
| **Cost** | **~$5.50-8/month at every tier.** Cheapest, but only by ~$0.50 versus Option B on a free Postgres, and identical once Supabase Pro is excluded from both. |
| **Performance** | Excellent for indexed point reads. **Worse for the aggregate-heavy endpoints**: D1 is single-threaded per database, capped at 6 simultaneous connections per invocation, and `/api/admin/analytics` currently runs 7 aggregates in parallel — directly reversing the measured fix at `lib/prisma.js:22-31`. |
| **Migration difficulty** | **Very high.** Rewrite 15 PL/pgSQL functions, 10 triggers, 6 enum types, 3 array columns, 39 date columns and ~20 catalog queries. Chunk every batch insert below **100 bound parameters**. Re-home the `auth.users` FK. Rebuild the authorisation layer in application code. Plus a full auth migration with a forced password reset for 10,000 students. |
| **Risk** | **Very high.** Silent wrong-answer failure modes on dates. Total loss of RLS and column privileges. 40 endpoints break (section 6.1). |
| **Vendor lock-in** | **Highest.** D1 is SQLite-with-Cloudflare-semantics; leaving means another full migration. |
| **Scalability** | Storage capped at **10 GB per database, which cannot be increased**. Fine here (~20 years), but the single-threaded write path is a real ceiling. |
| **Verdict** | **Reject.** Costs the same as Option B and pays weeks of work for capability losses. |

## OPTION B — Cloudflare + PostgreSQL **(RECOMMENDED)**

```
Cloudflare Workers (static assets)  +  Workers (API, Hono)
  + Hyperdrive -> Supabase PostgreSQL (schema unchanged)
  + R2 (private) + Images binding
  + Durable Object (rate limiting)  +  Queues (push fan-out)
  + KV (JWKS)  +  Cron Triggers (9 new jobs)  +  Turnstile  +  WAF rule
  + Supabase Auth, verified locally via JWKS
```

| Dimension | Assessment |
|---|---|
| **Cost** | **$5-6/month** on Supabase Free (with the retention job), **$30-31/month** on Supabase Pro. Cloudflare's own share never exceeds ~$9 even in a busy month. |
| **Performance** | **Best of the options.** Eliminates the ~50 s cold start; eliminates the ~200 ms per-request Supabase Auth call; moves compute to an edge PoP near Nigeria instead of Oregon; Hyperdrive keeps warm pooled connections and can cache the read-mostly queries. |
| **Migration difficulty** | **Medium-high but bounded.** 106 of 131 endpoints are a mechanical Express-to-Hono rewrite. Prisma 5->7 with `@prisma/adapter-pg`. Four genuinely new pieces: `web-push` on Web Crypto, the rate-limit DO, the Queue, and the DEV telemetry rewrite. **Zero database migration. Zero auth migration. Zero password resets.** |
| **Database compatibility** | **Perfect.** Real PostgreSQL: all 15 functions, 10 triggers, 29 RLS policies, ~30 column grants, 6 enums, 4 JSONB columns, 3 arrays and all ~20 catalog queries keep working untouched. |
| **Scalability** | Workers scale without configuration. Hyperdrive supplies ~100 origin connections against today's 5. The database becomes the only ceiling, and it can be sized or moved independently. |
| **Vendor lock-in** | **Lowest of the Cloudflare options.** Hyperdrive speaks plain PostgreSQL, so moving the database later is `pg_dump`/`pg_restore` plus one config change. Hono runs on Node, Bun and Deno, so the API is not permanently Workers-bound. |
| **Risk** | **Medium, and concentrated in five named items** (section 23) rather than spread across the schema. |
| **Verdict** | **RECOMMENDED.** |

## OPTION C — Minimal migration

```
Cloudflare Workers (static assets)  +  R2 (+ Images)
Keep Render for the API.  Keep Supabase for Postgres and Auth.
```

| Dimension | Assessment |
|---|---|
| **Cost savings** | **The large one.** Removes the ~$89/month Cloudinary cliff and any Vercel ToS exposure. Leaves Render $7 + Supabase $0-25. **Total $7-32/month.** |
| **Migration risk** | **Low.** Two independent, individually reversible changes. No API rewrite, no database change, no auth change. |
| **Technical debt** | **All of it stays.** ~50 s cold starts. A keepalive cron with a 60-day fuse. Rate limits that only hold single-instance. Oregon-to-Nigeria latency. No cron, no queue, so the #1 broadcast bottleneck and all seven missing jobs remain. Three hosting providers instead of one. |
| **Long-term viability** | **Good as a stage, poor as a destination.** Every reason to move the API remains true, and the work does not get smaller. |
| **Verdict** | **Adopt as Phases 1-2 of Option B, not as the end state.** This is exactly what the phased plan in section 22 does. |

## OPTION D — Do not migrate; optimise the current stack

The honest control case, drawn from `USAGE_AUDIT.md:1285-1290`.

```
Vercel + Render Starter + Supabase + Cloudinary
  + render one NotificationBell instead of two
  + cache headers on /api/tickets/stats and /api/announcements
  + a notification retention job
```

| Dimension | Assessment |
|---|---|
| **Cost** | **$7/month** near-term (Render Starter only). `USAGE_AUDIT.md:1285-1290` puts Scenario C at **$0-7** with the three fixes applied. |
| **Effort** | **~3 days** (`USAGE_AUDIT.md:1736`) versus 2-4 weeks for a Workers migration (`:1004`). |
| **What it fixes** | Roughly a third of API traffic. The Supabase 500 MB cliff. The largest database-query source. |
| **What it does not fix** | Cold starts. The keepalive fuse. Single-instance rate limits. Oregon-to-Nigeria latency. **The Cloudinary year-2 cliff.** The broadcast bottleneck. All seven missing background jobs. |
| **Verdict** | **Do this first, immediately, regardless of the migration decision.** It is the highest return per hour of work in the entire audit, it makes every subsequent migration measurement smaller and cleaner, and it costs nothing if the migration then proceeds. But it is not a substitute: it leaves a portal that takes 50 seconds to answer the first request of the day and a storage bill that arrives in year 2 anyway. |

## Side-by-side

| | A — Max Cloudflare | **B — CF + PostgreSQL** | C — Minimal | D — Optimise only |
|---|---|---|---|---|
| Monthly cost, 10k students | $5.50-8 | **$5-6** (or $30-31 on Pro) | $7-32 | $0-7 (yr 1), $96-121 (yr 2) |
| Effort | 6-10 weeks | **3-5 weeks** | 1 week | **3 days** |
| Endpoints needing redesign | ~48 | **8** | 2 | 0 |
| Database migration | Full rewrite | **None** | None | None |
| Auth migration | Full, with password resets | **None** | None | None |
| Cold start eliminated | Yes | **Yes** | No | No |
| Rate limits correct when scaled | Yes | **Yes** | No | No |
| Broadcast bottleneck fixed | Yes | **Yes** | No | No |
| Cron / queues available | Yes | **Yes** | No | No |
| Cloudinary cliff removed | Yes | **Yes** | **Yes** | No |
| RLS + column grants retained | **No** | **Yes** | Yes | Yes |
| DEV console DB tooling retained | **No** | **Yes** | Yes | Yes |
| Vendor lock-in | High | **Low-medium** | Low | None |
| Providers to operate | 1 | **2** (Cloudflare + Supabase) | 4 | 4 |

---

# 20. Recommended Final Architecture

## 20.1 Target topology

```
                          abuad-src.example / api.abuad-src.example
                                    Cloudflare DNS (proxied)
                                             |
                        WAF rate-limiting rule on /api/*  (pre-Worker flood shield)
                                             |
              +------------------------------+------------------------------+
              |                                                             |
  Worker: abuad-src-web                                     Worker: abuad-src-api  (Hono)
  ------------------------------                            ---------------------------------
  assets = frontend/dist                                    routers ported 1:1 from Express
  not_found_handling = SPA                                  middleware: secure-headers, cors,
  _headers: CSP, HSTS, nosniff,                                requestContext, rateLimit(DO),
    Referrer-Policy, Permissions-Policy                        maintenanceGuard, requireAuth,
  /assets/* immutable 1y                                       requireStaff|Admin|SuperAdmin|Dev
  /icons/*  1w                                              |
  /sw.js    max-age=0 must-revalidate                       +-- HYPERDRIVE ---> Supabase PostgreSQL
  requests: FREE and UNLIMITED                              |     Prisma 7 + @prisma/adapter-pg
                                                            |     schema, 15 fns, 10 triggers,
                                                            |     29 RLS policies: UNCHANGED
                                                            |     query cache: app_settings,
                                                            |       departments, moderation_words
                                                            |
                                                            +-- KV: JWKS (10 min TTL, by kid)
                                                            |
                                                            +-- DO RateLimiter (SQLite)
                                                            |     11 limiters, exact windows
                                                            |
                                                            +-- DO ErrorRing (DEV error log + trace)
                                                            |
                                                            +-- Analytics Engine (requests, perf)
                                                            |
                                                            +-- R2 (PRIVATE) + Images binding
                                                            |     presigned PUT, magic-byte confirm
                                                            |     delivery: metadata=none, w=1600
                                                            |
                                                            +-- QUEUE push-fanout  --> Worker: push-consumer
                                                            |                            web-push on Web Crypto
                                                            |                            + DLQ
                                                            +-- Supabase Auth (HTTPS, admin ops only)
                                                                  JWT verified LOCALLY, ES256, Web Crypto

  Worker: abuad-src-cron   (9 Cron Triggers)
  ---------------------------------------------
  daily    notification retention (read > 90d)
  daily    counter-drift report (no auto-fix)
  hourly   SLA breach detection -> QUEUE
  hourly   poll open/close -> QUEUE
  weekly   R2 orphan sweep (report-only)
  weekly   dead push-subscription prune
  monthly  audit_logs archive to R2, then prune
  6-hourly Supabase keep-alive SELECT 1
  daily    Hyperdrive/DB health snapshot

  Turnstile on: signup, login, password reset, ticket creation
```

## 20.2 Cloudflare Compatibility Matrix (Deliverable C)

| Component | Current platform | Cloudflare compatibility | Recommended destination | Migration complexity | Risk |
|---|---|---|---|---|---|
| React/Vite SPA | Vercel | **Full** | Worker static assets (or Pages) | **Low** | **Low** |
| Security headers | absent | **Full** | `_headers` file: CSP, HSTS, nosniff, Referrer-Policy, Permissions-Policy | Low | Low — **and it closes finding H2** |
| Service worker + PWA manifest | Vercel static | **Full, no code change** | static assets; preserve `/sw.js` cache header | Low | Low |
| Express HTTP layer | Render | **None** | Hono | **Medium** (131 handlers, mechanical) | Medium |
| `helmet` / `cors` / `compression` | Render | None / None / N/A | `hono/secure-headers`, `hono/cors`, **delete** compression | Low | Low |
| Prisma ORM 5.15 | Render | **Requires 7.x + driver adapter** | Prisma 7 + `@prisma/adapter-pg` + `nodejs_compat` | **Medium-high** (2 major bumps) | Medium |
| PostgreSQL schema (23 tables, 15 fns, 10 triggers, 29 policies) | Supabase | **Full via Hyperdrive** | Supabase PostgreSQL, unchanged | **None** | **Low** |
| Connection pooling | Prisma pool of 5 -> pgBouncer 6543 | **Full** | Hyperdrive (~100 origin connections) | Low | Low |
| 11 `$transaction` sites | Prisma interactive | **Full** | unchanged | Low | **Medium** — verify the `set_config` GUC case |
| 38 raw SQL sites (~20 catalog) | Prisma | **Full — real PostgreSQL** | unchanged | **None** | Low |
| Supabase Auth | Supabase | **Full** | unchanged; **verify JWT locally via JWKS** | **Low** | **Low** |
| `authCache` (in-memory) | Render | **None** | **delete** — local verify makes it unnecessary | Low | Low — **removes the biggest blocker** |
| `express-rate-limit` MemoryStore x11 | Render | **None** | Durable Object + rate-limit binding + WAF rule | **Medium** | Medium |
| `web-push` | Render | **None** — Node ECDH | Web Crypto VAPID + RFC 8291 aes128gcm | **Medium-high** | **Medium-high** |
| Broadcast fan-out (un-awaited IIFE) | Render | **None** | **Cloudflare Queues** + consumer Worker + DLQ | Medium | Medium — **and it fixes the #1 bottleneck** |
| Single-user push | Render | Partial | `ctx.waitUntil()` | Low | Low |
| Moderation regex engine | Render (warmed at boot) | **Works on Paid; unusable on Free** | unchanged now; trie matcher in Phase 7 | Low now / Medium later | Medium |
| DEV telemetry rings (500/200/200x200) | Render memory | **None** | Analytics Engine + DO error ring | **High** | Medium (DEV-only) |
| `process.*` / `os.*` metrics | Render | **None — no equivalent exists** | remove; replace with Workers analytics | **High** | Low (DEV-only, but visible) |
| Event-loop sampler | Render `setInterval` | **None — meaningless** | **delete** | Low | Low |
| `fs.readFile('package.json')` | Render | None | build-time constant | Low | Low |
| Cloudinary attachments | Cloudinary | N/A | **private R2 + Images binding** | **Medium** | **Medium-high** — 4 security controls to re-implement |
| Supabase Storage (legacy read) | Supabase | N/A | copy to `r2://legacy/`, dual-read | Medium | **Medium** — data integrity |
| Settings cache (10 s) | Render memory | None | Hyperdrive query cache | Low | Low |
| Moderation word cache (30 s) | Render memory | None | Hyperdrive query cache or KV | Low | Low |
| Keepalive cron | GitHub Actions | N/A | **Cron Trigger** (Supabase still auto-pauses) | Low | **Medium if forgotten** |
| Cron / queues / scheduled jobs | **do not exist** | **Full** | 9 Cron Triggers + 1 Queue | Medium | Low |
| Bot protection | **does not exist** | **Full** | Turnstile | Low | Low |
| Email / SMTP | **does not exist** | N/A | out of scope; needs a decision | — | **HIGH as a standing gap** |
| Secrets | Render `sync: false` | **Full** | `wrangler secret put`; `DATABASE_URL` moves into the Hyperdrive config | Low | Medium — see 12.1 |

## 20.3 Database recommendation (Deliverable D)

### **External PostgreSQL — specifically, Supabase PostgreSQL reached through Cloudflare Hyperdrive.**

Not D1. Not a hybrid. Evidence, restated as the shortest sufficient argument:

1. **~20 of 31 `$queryRaw` sites read PostgreSQL system catalogs.** Eight DEV endpoints have no D1 equivalent, only a deletion.
2. **D1's 100-bound-parameter cap breaks `notification.createMany`** at the exact call site that already constitutes the #1 bottleneck (`pushService.js:201`).
3. **D1's 6-connection-per-invocation cap and single-threaded execution reverse a measured performance fix** recorded at `lib/prisma.js:22-31`.
4. **15 PL/pgSQL functions and 10 triggers** — including 3 privilege-protection triggers and a transaction-local GUC — have no procedural equivalent.
5. **29 RLS policies plus ~30 column-level `GRANT`/`REVOKE`** statements would be deleted outright. `06_security_hardening.sql` exists as a distinct migration for that layer.
6. **39 date columns across two PostgreSQL types**, already declared inconsistently in `schema.prisma`, moving to a database with no date type — silent wrong answers, not errors.
7. **D1 costs the same as Hyperdrive at this workload: $0.** There is no financial argument.

A hybrid (D1 for hot reads, PostgreSQL for the rest) is worse than either: two schemas, two migration paths, two consistency models, and a synchronisation problem in a system that already has a documented counter-drift bug.

## 20.4 What the migration deletes, and what it adds

**Deleted:**

| Removed | Why it can go |
|---|---|
| `services/authCache.js` (206 lines) | local JWKS verification makes it unnecessary |
| `express`, `cors`, `helmet`, `compression`, `dotenv`, `express-rate-limit`, `web-push` (7 dependencies) | replaced by Hono, platform features and Web Crypto |
| `startEventLoopSampler()` + `lagSamples` | no event loop to sample |
| `shutdown()`, SIGTERM/SIGINT handlers, `prisma.$disconnect()` | no process lifecycle |
| `warmPatternCache` at boot | no boot phase |
| `.github/workflows/keepalive.yml` | **only after the Cron Trigger replaces it** |
| `CLOUDINARY_API_SECRET` and 3 sibling variables | R2 uses a binding |
| `process`/`os` metric reporting in 3 DEV endpoints | no equivalent; must be removed rather than faked |

**Added:**

| Added | Why |
|---|---|
| Durable Object `RateLimiter` | globally consistent limits, exact existing windows |
| Durable Object `ErrorRing` | DEV error log + `trace/:requestId` |
| Cloudflare Queue + consumer Worker | broadcast fan-out with retry and DLQ |
| 9 Cron Triggers | 7 jobs that never existed, plus keep-alive and drift reporting |
| Turnstile | the correct answer to NAT-shared login limits |
| WAF rate-limiting rule | shed floods before a Worker runs |
| KV namespace (JWKS) | one small, correct use of KV |
| Analytics Engine data points | replaces the in-memory telemetry rings |
| `_headers` with CSP + HSTS | closes finding H2 |
| Web Crypto VAPID + aes128gcm module | replaces `web-push` |
| R2 upload `confirm` endpoint with magic-byte validation | replaces Cloudinary's content-decoded format check |

**Net: 7 dependencies and ~400 lines of workaround removed; 11 capabilities added, 9 of which do not exist today.**

---

# 21. Migration Risk Register

| # | Risk | Probability | Impact | Mitigation | Rollback plan |
|---|---|---|---|---|---|
| R1 | **Attachment data loss during storage migration** | Low | **Critical** — a photo attached to a complaint is unrecoverable evidence | Copy, never move. Verify every object by size **and** checksum. Dual-read for a full academic term. Never delete from Cloudinary or Supabase Storage until the audit shows zero legacy reads for 30 days. | Flip the read path back to Cloudinary — one env var. Source data untouched. |
| R2 | **`web-push` reimplementation silently fails for one vendor** — accepted by the push service but never displayed | **Medium-high** | High — the symptom is exactly the one the codebase already fought (`pushService.js:58-71`) | Test against FCM, Mozilla autopush **and** Apple separately, using the existing `POST /api/dev/notifications/push-test` which already returns per-device status codes (`dev/notifications.js:177`). Assert `urgency: 'high'` and `TTL: 3600` are preserved. | Keep the Render service alive as a push-only endpoint until parity is proven. |
| R3 | **DEV role protection weakens** — the `set_config` GUC and `profile.update` land on different connections through Hyperdrive, so `protect_dev_accounts()` sees no override and either blocks a legitimate change or (worse) a code workaround removes the trigger | Low | **Critical** — this is the recovery-account backstop | Verify explicitly in staging: promote and demote a DEV through the API, then attempt the same without the override and assert SQLSTATE 42501. **Never "fix" a failure by dropping the trigger.** | Revert the endpoint to Render while the transaction behaviour is investigated. |
| R4 | **Session invalidation becomes eventually consistent** — `invalidateUser` on KV means a demoted admin or deactivated account keeps access for up to ~60 s | **Medium** (it is the tempting default) | High | **Do not cache authorisation in KV** (13.4). Either no cache (measure the PK lookup first) or a Durable Object. Add a test that deactivates an account and asserts the very next request 403s. | Remove the cache entirely; correctness over latency. |
| R5 | **Rate limits regress** — the DO is not wired to all 11 limiters, or 60 s binding periods silently replace 15-minute windows | Medium | High | Port the existing 18 rate-limiter tests to run against the deployed Worker. Assert each limiter's window and limit, not just that a 429 occurs. | Reinstate stricter WAF rules while the DO is fixed. |
| R6 | **R2 upload security regresses** — magic-byte validation, EXIF stripping, the 5 MB cap, path containment or anonymity is dropped | **Medium-high** | **Critical** — a geotagged photo on an anonymous complaint identifies the student | Treat 11.4's six constraints as a checklist with a test each. **The anonymity assertion (no user id in an anonymous key) is the one most likely to be lost silently** — write that test first. | Revert to Cloudinary signatures; both paths can coexist. |
| R7 | **Broken sessions at cutover** — students holding valid Supabase JWTs are rejected by the new local verifier | Low | High | Auth is unchanged; the same tokens verify. During the JWKS rotation, `getUser()` and local verification both accept both keys (per the vendor docs, non-expired tokens keep working). **Run local verification in shadow mode** — verify locally, still call `getUser()`, log any disagreement — for at least a week before switching. | Re-enable `getUser()` with one flag. |
| R8 | **Prisma 5 -> 7 breaks a query** — `prisma.config.ts`, generated-client relocation, adapter behaviour, JSON filter differences | **Medium-high** | Medium | Upgrade Prisma **on Render first, as a separate deploy**, so the ORM change and the platform change are never debugged together. Run the existing 220-test suite. | Revert the Prisma bump independently. |
| R9 | **`prisma migrate dev` run against production** creates duplicate indexes and drops the hand-written partial ones (7.8 Finding 3) | Medium | **Critical** | `migrate deploy` only, never `migrate dev`. Schema changes go through `prisma/sql/*.sql` + `scripts/apply-sql.mjs`, as they already do. Add a CI guard. | Restore from PITR; re-apply `00`-`13` in order. |
| R10 | **API incompatibility** — a Hono handler returns a subtly different body, status or header and the SPA breaks in a way no test catches (there is **no component test layer**, 3.9) | **High** | Medium | **Response diffing:** replay a recorded request corpus against both Render and the Worker and assert byte-equal JSON. `scripts/smoke-routes.mjs` is the starting point. Extend it to all 131 endpoints. | Route traffic back to Render per-path via a Worker proxy. |
| R11 | **DNS problems at cutover** | Low | High | Migrate to Cloudflare DNS **before** any application change, with the origin unchanged, and verify. Lower TTLs 48 h ahead. Cut over one hostname at a time. | Revert the DNS record; low TTL makes it minutes. |
| R12 | **Environment variable / secret errors** — a secret pasted into committed `wrangler.jsonc` `[vars]` instead of `wrangler secret put` | Medium | **Critical** | CI check that fails if any known secret name appears in `wrangler.jsonc`. Port the `missing.length` startup assertion from `config/env.js:105-111` into a Worker startup check so a missing binding fails loudly. | Rotate the leaked secret; `git filter-repo`. |
| R13 | **Keepalive removed before the Cron Trigger exists** -> Supabase free project auto-pauses after 7 days | **Medium** (it looks redundant once cold starts are gone) | High | The Cron Trigger is a **Phase 3 exit criterion**. Do not delete `keepalive.yml` until the Cron Trigger has run successfully for 7 consecutive days. | Re-enable the GitHub workflow. |
| R14 | **Performance regression** — a Prisma query that was fast against a warm 5-connection pool is slow through Hyperdrive from a cold isolate | Medium | Medium | Baseline first with `scripts/measure-latency.mjs` and `measure-tickets.mjs` **on the current stack**, then compare. Keep both stacks live and compare p50/p95 on the same endpoints. | Route the affected paths back to Render. |
| R15 | **Worker bundle exceeds the size limit** | Low (Paid) / **High** (Free) | Medium | Workers Paid from day one. Measure the bundle in Phase 1. Lazy-import the DEV router if needed. | Split the DEV surface into a second Worker behind a service binding. |
| R16 | **Moderation CPU spike on cold isolates** makes comment posting occasionally take seconds | **Medium-high** | Low-medium | Accept on Paid (30 s CPU limit). Instrument comment latency percentiles from day one. Trie matcher in Phase 7. | Raise the per-invocation CPU limit; it is configurable. |
| R17 | **DEV console partially broken after migration** — `metrics`, `requests`, `performance`, `errors`, `trace` return less or nothing | **High** (it is a certainty for some fields) | Low-medium | Plan it as deliberate scope: name every removed field in the UI as "not available on this platform" rather than showing zeros. **A metrics panel that silently reports 0 MB of memory is worse than one that says the metric does not exist.** | Keep the Render instance as a diagnostics-only deployment during transition. |
| R18 | **Production downtime during cutover** | Low | High | Cut over per-hostname and per-path with a Worker proxy in front, not all at once. Do it outside term time or in a low-traffic window. | DNS revert; the Render service stays deployed and warm for 30 days. |
| R19 | **Existing data bugs get carried across and validated as correct** — notably the doubled `poll_options.vote_count` (7.8 Finding 1) | **High** | Medium | **Fix the double-counting trigger and run `/api/dev/reconcile/apply` before any migration begins.** Otherwise the post-migration validation compares wrong numbers to wrong numbers and passes. | — (data correction, not a rollback) |
| R20 | **Vercel ToS / commercial use** becomes an issue mid-migration | Low | Low | Frontend moves in Phase 2, which removes the exposure early | — |

---

# 22. Phased Migration Plan

No big-bang. Every phase ships independently, is independently reversible, and leaves the portal working.

## Phase 0 — Fix, measure, back up (do this even if the migration is cancelled)

**Objective:** eliminate known bugs and establish a baseline, so migration changes are attributable.

| Task | Detail |
|---|---|
| 0.1 | **Fix the double-mounted `NotificationBell`** (`Layout.jsx:281,335`). Render one; reposition with CSS. **Removes ~35% of API traffic and ~4.5 M DB queries/month.** |
| 0.2 | **Fix the doubled poll vote counter** — drop one of the two `poll_votes` triggers, then run `/api/dev/reconcile/apply` (R19) |
| 0.3 | Add `cacheFor(30)` to `GET /api/tickets/stats` and `cacheFor(60)` to `GET /api/announcements` |
| 0.4 | Point `Signup.jsx:90` at `usePortalSettings` |
| 0.5 | **Add the notification retention job** (however it must run today — a GitHub Actions cron is fine as an interim). **This is worth $25/month.** |
| 0.6 | Fix the `manualChunks` path-separator bug (`vite.config.js:52-58`) so local builds match the deploy |
| 0.7 | **Resolve H3:** determine whether Cloudinary is configured in production. Declare `CLOUDINARY_*` in `render.yaml` and `VITE_CLOUDINARY_CLOUD_NAME` in `frontend/.env.example`. **You cannot migrate storage you cannot inventory.** |
| 0.8 | **Count the legacy Supabase Storage objects** (`USAGE_AUDIT.md:1110` has the SQL) and the distinct Cloudinary `public_id` values |
| 0.9 | **Verified backup:** `pg_dump` to two locations, plus a documented, *tested* restore into a scratch database. Confirm Supabase PITR is enabled and note the retention window. |
| 0.10 | **Baseline measurements:** run `scripts/measure-latency.mjs`, `measure-tickets.mjs`, `verify-warmup.mjs`, `capacity-model.mjs` and record the output **in the repository**. There is currently no recorded latency output anywhere (only the two figures at `authCache.js:8-9`). |
| 0.11 | Run `npm run verify` (tests + lint + build) and `npm run verify:rls` — expect **21 passed, 0 failed** (`DEPLOYMENT.md:172`) |
| 0.12 | **Extend `scripts/smoke-routes.mjs` into a response-diffing corpus** covering all 131 endpoints with recorded request/response pairs. This is the only automated safety net for R10. |

**Risk:** Low. **Validation:** 220 tests pass; baseline numbers recorded; retention job reduces `notifications` row count. **Rollback:** ordinary git revert.

**Do not proceed until 0.7, 0.9, 0.10 and 0.12 are done.** They are the audit trail the rest of the plan depends on.

## Phase 1 — Cloudflare account, DNS, staging

**Objective:** own the DNS and have a staging environment, with the application unchanged.

| Task |
|---|
| 1.1 Create the Cloudflare account; **subscribe to Workers Paid** (5.3, 18.1) |
| 1.2 Move DNS to Cloudflare with the **origin unchanged** — Vercel and Render keep serving. Lower TTLs 48 h beforehand. Verify. |
| 1.3 Create the WAF rate-limiting rule on `/api/*` in **log-only mode**; observe for a week before enforcing |
| 1.4 Create the Turnstile site (do not wire it yet) |
| 1.5 Create the R2 bucket (**private**), the KV namespace, the Queue + DLQ, and the Hyperdrive config pointed at the **existing** Supabase database |
| 1.6 `wrangler secret put` for every secret; add the CI check that fails if a secret name appears in committed `wrangler.jsonc` (R12) |
| 1.7 **Create a staging Supabase project** and apply `prisma/sql/00` through `13` **in order** via `scripts/apply-sql.mjs`. Verify with `npm run verify:rls` and `check:dev-tables`. This is also the rehearsal for 7.8 Finding 4. |
| 1.8 Deploy a hello-world Worker on `api-staging.<domain>`; confirm the Hyperdrive binding reaches staging Postgres |

**Risk:** Low. **Validation:** DNS resolves through Cloudflare with no change in behaviour; staging schema matches production (compare `/api/dev/db/diagnostics` output). **Rollback:** revert DNS.

## Phase 2 — Frontend to Cloudflare

**Objective:** static hosting moves; no API or database change.

| Task |
|---|
| 2.1 Add `wrangler.jsonc` for the web Worker: `assets` = `frontend/dist`, `not_found_handling: "single-page-application"` |
| 2.2 Add `_headers`: re-express both `vercel.json` rules **and add CSP, HSTS, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`, `frame-ancestors 'none'`** (closes H2). Add `/icons/* max-age=604800` (closes M9). |
| 2.3 Build with the production `VITE_API_URL` still pointing at Render |
| 2.4 Deploy to a preview hostname. **Test the full matrix**: all 25 routes, all 5 guards, login/signup/reset, ticket create with attachment, comment, vote, poll, notifications, push subscribe/receive, **service worker install and update prompt**, offline navigation, dark mode, mobile |
| 2.5 **Verify the CSP does not break Supabase, Cloudinary or the SW.** Deploy it `Content-Security-Policy-Report-Only` first and collect violations for a week. |
| 2.6 Cut over the apex/www DNS record. Keep the Vercel deployment live and reachable. |
| 2.7 **Watch for 48 h**: SW update prompts firing, no chunk 404s, `/api/client-errors` volume flat |

**Risk:** Low-medium — the CSP is the only thing that can break silently. **Validation:** the matrix in 2.4; zero new client errors; SW cache version changes exactly once. **Rollback:** revert one DNS record; Vercel is still live.

## Phase 3 — API to Workers (the substantial phase)

Split into sub-phases; each is independently deployable.

### 3a — Prisma upgrade, on Render, as its own deploy

Prisma 5.15 -> 7.x + `@prisma/adapter-pg` + `prisma.config.ts`, still on Render. **Purpose: never debug the ORM change and the platform change together (R8).** Exit: 220 tests pass; `measure-latency` within 10% of the Phase 0 baseline.

### 3b — Local JWT verification, on Render, in shadow mode

| Task |
|---|
| Enable Supabase asymmetric signing keys; rotate to ES256 per the vendor procedure (10.2) |
| Implement ES256 verification against the JWKS with a 10-minute cache |
| **Shadow mode:** verify locally **and** call `getUser()`; log every disagreement. Run for at least a week. |
| When disagreements are zero, switch to local-only and **delete `authCache.js`** |
| Verify: `verify:cache` (10/10 checks), and a new test asserting a deactivated account 403s on its very next request (R4) |

**This sub-phase alone removes ~200 ms from every request and the largest Workers blocker — on the current platform, before any migration risk is taken.**

### 3c — Hono port, endpoint group by endpoint group

Order chosen so the lowest-risk groups prove the harness first:

1. `GET /`, `GET /health` — proves Hyperdrive + Prisma-in-Workers
2. `/api/departments` (8) — simple reads, one cache header
3. `/api/notifications` (7) — highest volume; proves the rate-limit DO under real load
4. `/api/auth` (4) — proves JWT verification and the Supabase admin call
5. `/api/tickets` (19) — the core, including 7 transactions
6. `/api/feedback` (8) and `/api/announcements` reads (5)
7. `/api/admin` (20) — **including the `set_config` transaction; verify R3 here**
8. `/api/dev` (55) — last, and largest; the RED items become deliberate scope decisions (R17)

For each group: implement, run the response-diffing corpus from 0.12 against both Render and the Worker asserting byte-equal JSON, then route that path prefix to the Worker via a proxy Worker in front of the API hostname. **Traffic shifts per-path, not all at once.** Any regression reverts one route rule.

### 3d — The four genuinely new pieces

| Piece | Exit criterion |
|---|---|
| **DO `RateLimiter`** | all 18 existing rate-limiter tests pass against the deployed Worker, asserting each limiter's exact window |
| **Web Crypto push** | `POST /api/dev/notifications/push-test` returns success from a real FCM, a real Mozilla and a real Apple endpoint (R2) |
| **Queue broadcast** | publish an announcement to a staging population of 10,000 marked test rows; assert all rows written, all messages consumed, DLQ empty, handler p95 under 500 ms |
| **Analytics Engine + DO error ring** | `/api/dev/requests`, `/performance`, `/errors` and `/trace/:requestId` return real data; every removed field is labelled, not zeroed (R17) |

### 3e — Cron Triggers

Deploy all 9. **Run the Supabase keep-alive alongside the GitHub workflow for 7 days before deleting `keepalive.yml` (R13).**

**Risk:** Medium-high overall, but each sub-phase is Low-Medium. **Validation:** response diffing, the 220-test suite, per-endpoint p50/p95 versus the Phase 0 baseline. **Rollback:** per-path route rules; Render stays deployed and warm.

## Phase 4 — Storage to R2

| Task |
|---|
| 4.1 Implement the presigned PUT + `confirm` flow with magic-byte validation (11.4). **Write the anonymity test first (R6).** |
| 4.2 Implement the delivery Worker: authorisation check, Images binding, `metadata=none`, `width=1600`, `format=auto`, **and the `onerror` fallback for the 5,000-transformation cap** |
| 4.3 Point new uploads at R2. **Leave the read path resolving both R2 and Cloudinary.** |
| 4.4 Copy Cloudinary objects to R2; **verify by size and checksum, object by object**. Log every mismatch; do not proceed past any. |
| 4.5 Copy legacy Supabase Storage objects to `r2://legacy/<path>`; same verification |
| 4.6 Extend the `uploads.js:203-231` branch to resolve legacy paths from R2 |
| 4.7 **Dual-read for one full academic term.** Instrument which backend served each attachment. |
| 4.8 When Cloudinary reads have been zero for 30 days, and only then, consider deleting from Cloudinary. **Deleting from Supabase Storage can wait indefinitely — it is free.** |
| 4.9 Add image deletion on ticket delete via the Queue; deploy the weekly orphan sweep in report-only mode |

**Risk:** Medium-high — R1 and R6 both live here. **Validation:** checksums; a test asserting no user id in an anonymous key; a test asserting EXIF is absent from a delivered image; dual-read telemetry. **Rollback:** flip the read path back; Cloudinary is untouched.

## Phase 5 — Database decision point

**Do not migrate the database.** Section 8 and 20.3 conclude PostgreSQL stays and Hyperdrive is the access path — which Phase 3 already delivered.

What this phase actually is: **a scheduled re-evaluation**, three months after Phase 4.

| Question | Action if the answer is bad |
|---|---|
| Is the database still under 500 MB? | If not, verify the retention job is working before considering Supabase Pro |
| Are Hyperdrive pool errors appearing? | Tune query caching; look at `/api/dev/connections` (which still works, because PostgreSQL was kept) |
| Is the `?q=` search degrading? | Add `pg_trgm` + a GIN index — **possible only because PostgreSQL was kept** |
| Is Supabase Pro now unavoidable? | Compare $25/month against migrating Postgres elsewhere, **and note that moving it requires decoupling auth first** (9.3) |

**Risk:** None — it is a review. **Validation:** the four questions have written answers.

## Phase 6 — Production cutover completion and decommissioning

| Task |
|---|
| 6.1 Move 100% of `/api/*` to the Worker; remove the proxy route rules |
| 6.2 Monitor for **30 days**: p50/p95 per endpoint, error rate, 429 rate, DLQ depth, Hyperdrive pool errors, DB size, R2 usage, and the **actual Cloudflare bill** against 18.3 |
| 6.3 Keep the Render service **deployed and warm** for the whole 30 days |
| 6.4 After 30 clean days: delete `keepalive.yml` (if not already), suspend the Render service, delete the Vercel project |
| 6.5 Update `render.yaml`, `DEPLOYMENT.md`, `PROD.md`, `SETUP.md`, `API.md` and `RATE_LIMITS.md`. **Fix the five stale statements in L5 while you are there.** |
| 6.6 Rotate every secret that existed on Render, since it now lives in two places |

**Risk:** Low by this point. **Validation:** 30 days of clean telemetry and a bill matching the model. **Rollback:** Render is warm; DNS/route reversion is minutes. **After 6.4 there is no cheap rollback — that is why it comes last.**

## Phase 7 — Cost and performance optimisation

| Task | Expected effect |
|---|---|
| 7.1 Replace the moderation regex with a trie/Aho-Corasick matcher (5.4) | removes the 1,965 ms cold-isolate compile; comment latency becomes flat |
| 7.2 Replace per-user announcement notification rows with one row + a read-receipt table | **-120 MB/year of DB growth**; turns a 10,000-row insert into a 1-row insert |
| 7.3 Enable Hyperdrive query caching for `app_settings`, `departments`, `moderation_words` | removes the three in-process caches |
| 7.4 Add the 16 missing FK indexes (7.8 Finding 6) | faster cascades |
| 7.5 Add `pg_trgm` + GIN for search (7.8 Finding 7) | search stays usable past 500,000 rows |
| 7.6 Generate and use thumbnails — the code exists with **zero callers** and `thumb_path` is never written | **image bandwidth ~4.5 GB -> ~1 GB/month** (`USAGE_AUDIT.md:692`) |
| 7.7 Add DB length CHECKs on `tickets.description` and `ticket_comments.body` (L2) | bounds row size |
| 7.8 Remove the dead assets: `public/icons.svg`, the off-brand `favicon.svg`, `src/assets/{hero,react,vite}.*`, `postcss`/`autoprefixer` | smaller deploy, correct branding |
| 7.9 Enforce the WAF rule (out of log-only) and wire Turnstile | closes M1 and M2 |
| 7.10 **Run the load test that has never been run** (`LOAD_TESTING.md:119-138` prescribes the method) | the first verified concurrency figure this project has ever had |

**Risk:** Low, each independently. **Validation:** before/after measurements for each.

---

# 23. Critical Blockers

Six items must be resolved before Phase 3 begins. Each is a hard prerequisite, not a nice-to-have.

| # | Blocker | Why it blocks | How to resolve | Owner effort |
|---|---|---|---|---|
| **B1** | **Prisma 5.15 cannot run in Workers.** Driver adapters are GA from 6.x and restructured in 7.x. | Nothing else in the API can be ported until the data layer runs. | Upgrade to Prisma 7.x with `@prisma/adapter-pg`, **on Render first** (Phase 3a). Verify all 38 raw SQL sites, 11 transactions and every JSON filter. | 3-5 days |
| **B2** | **`web-push` cannot run in Workers.** Node `crypto.createECDH`/`diffieHellman` and the `https` agent. | Push notifications are a shipped feature with a live subscriber base; VAPID keys cannot be regenerated without silently killing every subscription (`render.yaml:66-70`). | Implement VAPID ES256 JWT + RFC 8291 aes128gcm on Web Crypto. **Verify against FCM, Mozilla and Apple separately** using the existing per-device Push Tester. | 2-4 days |
| **B3** | **The DEV console's process/OS metrics have no Workers equivalent.** `process.memoryUsage`, `cpuUsage`, `_getActiveHandles`, `os.loadavg/freemem/cpus/uptime` do not exist. | 5 endpoints and several panels have no working version. Shipping zeros is worse than shipping nothing. | Decide the scope explicitly: which fields move to Analytics Engine, which are removed and labelled "not available on this platform". **Write the decision down before coding.** | 1 day of design, 3-5 days of implementation |
| **B4** | **UNKNOWN: is Cloudinary configured in production?** `render.yaml` declares no `CLOUDINARY_*` variables, so `POST /api/uploads/signature` may be returning 503; and `VITE_CLOUDINARY_CLOUD_NAME` is undeclared, so delivery URLs may be `null`. | **You cannot migrate storage you cannot inventory.** If uploads have been broken, there may be nothing to migrate — or a set of orphaned objects with no rows. | Check the live Render dashboard. Count objects in Cloudinary and in `storage.objects`. Count `ticket_attachments` rows by path shape. Declare all five variables in the repo templates. | Hours |
| **B5** | **The transaction-local GUC must be proven to work through Hyperdrive.** `adminRoutes.js:489-491` runs `set_config('app.dev_override','on',true)` and `profile.update` in one transaction, and `protect_dev_accounts()` (`12:142-170`) depends on both landing on the same connection. | This is the DEV recovery-account protection — the backstop against a compromised or locked-out SUPER_ADMIN. If it silently stops working, the failure is invisible until it matters. | Staging test: promote a DEV, demote a DEV, and attempt both without the override asserting SQLSTATE 42501. **Never resolve a failure by dropping the trigger.** | 1 day |
| **B6** | **There is no automated way to prove the frontend or the API still works.** Frontend tests: 2 files, no DOM layer. Backend: 220 tests, but no response-level contract test across the 131 endpoints. **No load test has ever been run.** | R10 is rated High probability precisely because of this. A 131-endpoint framework rewrite without response diffing is a guess. | Extend `scripts/smoke-routes.mjs` into a recorded request/response corpus covering all 131 endpoints, runnable against any base URL, asserting byte-equal JSON. | 3-5 days |

**Two further items are not blockers but must be tracked as standing risks:**

- **Email verification does not exist** (H1). It is independent of the migration, but it is the most significant security gap in the product and it will not be fixed by moving platforms.
- **No verified concurrency figure exists at any level** (`REMAINING_WORK.md:138-142`: *"not 5,000, not 100"*). Every scale claim in this document, including mine, is a model. Phase 7.10 exists to close this.

---

# 24. Immediate Next Steps

In order. Nothing here requires a Cloudflare account.

| Step | Action | Why now |
|---|---|---|
| 1 | **Render one `NotificationBell`** (`Layout.jsx:281,335`) | one line; **-35% of API traffic, -4.5 M DB queries/month**; also what keeps Worker CPU inside the included allowance later |
| 2 | **Drop one of the two `poll_votes` triggers and run `/api/dev/reconcile/apply`** | poll results are currently 2x wrong; fix before any migration validates the wrong numbers |
| 3 | **Add the notification retention job** | worth **$25/month**; more financial impact than the entire Cloudflare migration |
| 4 | **Answer B4:** is Cloudinary configured in production, and what is actually stored where? | blocks Phase 4 and may change the storage plan entirely |
| 5 | **Take a verified backup and test the restore** | non-negotiable before any infrastructure change |
| 6 | **Record baseline measurements in the repo** (`measure-latency`, `measure-tickets`, `verify-warmup`, `capacity-model`) | there is currently no recorded latency output anywhere; without a baseline no regression is provable |
| 7 | **Add cache headers** to `/api/tickets/stats` and `/api/announcements`; point `Signup.jsx:90` at `usePortalSettings` | three lines; removes the largest remaining query source |
| 8 | **Fix `vite.config.js:52-58`** so local builds match the deploy | otherwise the Cloudflare build is compared against the wrong artifact |
| 9 | **Extend `scripts/smoke-routes.mjs` into a 131-endpoint response-diffing corpus** | the only safety net for the Hono port |
| 10 | **Decide B3 in writing:** which DEV metrics survive, which are removed | prevents a metrics panel that quietly reports zeros |
| 11 | **Upgrade Prisma 5 -> 7 on Render** as its own deploy | separates the ORM risk from the platform risk |
| 12 | **Enable Supabase asymmetric JWT signing keys and run local verification in shadow mode** | **-200 ms per request and deletes `authCache.js`, on the current platform, before any migration risk** |

Steps 1-3 and 7 are roughly one day of work and are worth about **$25/month plus a third of all API traffic**. Steps 11-12 are the two highest-value pieces of migration preparation and both ship safely to Render first.

---

# 25. Final Verdict

## The question

> For the ABUAD SRC Feedback Portal, serving potentially 10,000 students on a limited student budget, what is the safest, cheapest, most scalable and most maintainable infrastructure architecture — and exactly how should we migrate to it?

## The answer

**Cloudflare Workers for both the frontend and the API, Cloudflare R2 for attachments, Cloudflare Hyperdrive in front of the existing Supabase PostgreSQL database, and Supabase Auth kept exactly as it is but verified locally with JWKS.**

That is **Option B** in section 19. It costs **$5-6/month at 10,000 students** on Supabase Free, or **$30-31/month** if Supabase Pro becomes necessary — against **$32/month today rising to $121-141/month in year 2** on the current stack.

## Why this and not the alternatives

**Not D1.** It costs the same as Hyperdrive — both are $0 at this workload — and it would delete 15 PL/pgSQL functions, 10 triggers, 29 RLS policies, ~30 column-level privilege statements and ~20 PostgreSQL catalog queries that eight DEV endpoints depend on. Its 100-bound-parameter cap breaks `notification.createMany` at the exact call site that is already the system's #1 bottleneck, and its 6-connection-per-invocation cap reverses a performance fix this codebase measured and documented. **There is no financial argument for D1 and a substantial engineering argument against it.**

**Not a new auth provider.** Supabase Auth uses 14% of a 50,000-MAU free tier, there is no OAuth to preserve, the role model already lives in `profiles.role` rather than a JWT claim, and the database is welded to `auth.users` by one cascading FK, two triggers and ~45 `auth.uid()` references. Migrating auth would mean a forced password reset for 10,000 students to save nothing.

**Not a minimal migration as the destination.** Moving only the frontend and storage removes the Cloudinary cliff — the single largest avoidable cost — but leaves a portal that takes ~50 seconds to answer the first request of the day, kept awake by a GitHub cron with a 60-day fuse, with rate limits that only hold on one instance and no way to run a scheduled job. Those are the problems that make the API migration worth its cost.

**Not "just optimise the current stack" — but do that first anyway.** Three lines of code and a retention job remove about a third of all API traffic and defer $25/month by years. That is genuinely the highest return per hour in this audit and it should ship this week regardless of what happens next. It is not a substitute, because it leaves the cold starts, the keepalive fragility, the single-instance ceiling, the Oregon-to-Nigeria round trip and the year-2 storage bill untouched.

## The honest accounting

**What the migration is really buying**, in descending order of value:

1. **The elimination of a ~50-second cold start.** This is a user-experience defect, not a cost line. A student reporting a broken hostel tap at 7 a.m. currently waits most of a minute, or sees a 502.
2. **Removal of the ~$89/month Cloudinary cliff** that arrives in year 2 on cumulative storage regardless of whether the student population grows.
3. **~200 ms removed from every authenticated request**, and the deletion of the in-memory session cache that made it tolerable.
4. **Nine background jobs that cannot exist today**, including the notification retention that is worth $25/month and the SLA-breach detection whose enum has been sitting unused in the schema.
5. **A broadcast that works at 10,000 students** instead of failing between 1,000 and 2,000.
6. **Rate limits and session revocation that remain correct when the service is not a single process.**
7. **Compute at an edge PoP near Nigeria** instead of Oregon.
8. **A flat bill.** $5-10/month across every modelled scenario, including a busy month at 10,000 students.

**What it costs:** three to five weeks of careful work, six named blockers, and twenty tracked risks — of which six are rated Medium-high or higher and every one has a named mitigation and a rollback.

**What it does not fix:** email verification still does not exist. No load test has still ever been run. Neither is a platform problem.

## Confidence

| Claim | Confidence |
|---|---|
| D1 is the wrong choice for this codebase | **High** — grounded in enumerated code, not preference |
| Auth should stay on Supabase | **High** |
| The recommended architecture costs $5-10/month at 10,000 students | **Medium-high** — every tier sits far inside the included allowances, so even a 3x traffic-model error does not change the conclusion |
| Cloudinary reaches three figures in year 2 | **Medium** — depends on uninstrumented image volume |
| 106 of 131 endpoints are a mechanical port | **Medium-high** — based on a full route enumeration, but no port has been attempted |
| Worker CPU is ~5 ms per request | **Low-medium** — an estimate that must be measured, and the one Cloudflare figure that could move materially |
| The database is the only real scaling ceiling | **Medium** — the conclusion is sound; the actual Supabase compute limit is **UNKNOWN** |
| Any specific concurrency figure | **None. There is no load test.** |

## Single-sentence recommendation

**Fix the double-mounted notification bell, the doubled poll counter and the missing notification retention this week; upgrade Prisma and switch to local JWKS verification on Render next; then migrate the frontend, the API and storage to Cloudflare Workers and R2 over three to five weeks, keeping the Supabase PostgreSQL schema and Supabase Auth entirely intact behind Hyperdrive — and do not touch D1.**

---

*End of audit. No application code, configuration, or infrastructure was modified in producing this document.*
