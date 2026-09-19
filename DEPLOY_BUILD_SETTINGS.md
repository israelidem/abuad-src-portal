# Cloudflare and Vercel build settings

Written after two real build failures on `migration/cloudflare-phase0`. Both are
recorded here with their cause, because both were configuration rather than code
and both will recur on a fresh project otherwise.

---

## Cloudflare — frontend (Workers static assets)

### Settings

| Setting | Value |
|---|---|
| **Root directory** | `frontend` |
| Build command | `npm run build` |
| Deploy command / output | `dist` (from `frontend/wrangler.jsonc`) |
| Node version | 22 or later |

Root directory is the setting that matters. `frontend/wrangler.jsonc` declares
`assets.directory: "./dist"` relative to itself, and `frontend/package-lock.json`
is what tells the build system to use npm.

### Required build variables

| Variable | Example | Why |
|---|---|---|
| `VITE_API_URL` | `https://abuad-src-api.onrender.com` | API base. Also becomes a `connect-src` and an `img-src` in the CSP. |
| `VITE_SUPABASE_URL` | `https://<ref>.supabase.co` | Auth, and the legacy attachment host. |
| `VITE_SUPABASE_ANON_KEY` | `eyJ...` | Public by design — RLS is the control. |
| `VITE_APP_VERSION` | commit SHA or tag | Attached to crash reports. Without it a bug cannot be tied to a build. |
| `VITE_ASSETS_URL` | *leave unset* | Only for a separate attachment host. Same-origin delivery is the chosen design. |

`VITE_CLOUDINARY_CLOUD_NAME` is deliberately **not** set. Cloudinary was never
configured, holds no objects, and is being removed.

### What went wrong: `sh: 1: vite: not found`

```
Installing project dependencies: bun install
bun install v1.2.15
[38.00ms] done
No packages! Deleted empty lockfile
> npm --prefix frontend run build
sh: 1: vite: not found
```

Three things compounded:

1. The build was pointed at the **repository root**, whose `package.json` has zero
   dependencies — it only holds scripts that delegate.
2. There is **no lockfile at the root**, only in `backend/` and `frontend/`.
   Cloudflare picks a package manager by sniffing for one, found nothing, and
   defaulted to **bun**.
3. `bun install` at the root therefore installed nothing —
   *"No packages! Deleted empty lockfile"* — so `frontend/node_modules` never
   existed and `vite` was not on the path.

**Fixed by setting root directory to `frontend`.** Two changes were also made in
the repository so the failure cannot recur silently:

- `packageManager: "npm@12.0.1"` in both `package.json` files, so no manager has to
  be guessed.
- A root `build:web` script (`npm --prefix frontend ci && npm --prefix frontend run
  build`) for the case where a host genuinely must be pointed at the root. Root
  directory `frontend` is still preferred; this is a fallback, not an alternative.

---

## Vercel — frontend (until it is retired)

### Settings

| Setting | Value |
|---|---|
| **Root directory** | `frontend` |
| Framework preset | Vite |
| Build command | `npm run build` |
| Output directory | `dist` |

### Required build variables

The same list as Cloudflare — **and they must be enabled for the `Preview`
environment, not only `Production`.**

That is the whole cause of the second failure. Vercel scopes variables per
environment, and a branch deployment is a Preview. With none set:

```
(!) %VITE_API_URL% is not defined in env variables found in /index.html
generate-headers: cannot build a correct policy without VITE_API_URL.
Error: Command "npm run build" exited with 1
```

### What went wrong, and what was fixed in the code

`scripts/generate-headers.mjs` exited non-zero when it could not name the API
origin. The reasoning was that a CSP missing `connect-src` blocks every request —
true, but **only when the policy is enforced**. The default is
`Content-Security-Policy-Report-Only`, where a wrong or absent policy does nothing
at all except change which violation reports are generated.

So the script killed an entire deployment over a header with zero user-facing
effect. **That is strictly worse than the outcome it was protecting against**, and
the severity of the failure did not match the severity of the consequence.

Now:

| Mode | Missing origin | Behaviour |
|---|---|---|
| report-only (default) | yes | Warn loudly, emit every origin-independent header, **omit the CSP**, exit 0 |
| `--enforce` | yes | **Hard failure.** An enforced policy without the API origin takes the portal down. |
| either | no | Full policy |

The CSP is omitted entirely rather than emitted with `connect-src 'self'` and a
hole in it — a policy that is wrong in a way a reader might not notice is worse
than no policy, because it looks like one. The generated `_headers` file says at
the top that the CSP is absent and why.

`nosniff`, `Referrer-Policy`, `Permissions-Policy`, `Cross-Origin-Opener-Policy`,
HSTS and all the cache rules are origin-independent and are still emitted. There
was never a reason to lose them because one variable was unset.

A second, cosmetic fix: `index.html` contained the literal placeholder pattern
inside an explanatory comment, so Vite warned about it on every build and buried
the warning that actually mattered. The comment no longer repeats the pattern.

---

## Backend — Render (unchanged)

### Current live deployment status (verified 2026-09-19)

The frontend Static Assets Worker is live at:

```text
https://abuad-src-web.abuad-lss-v2.workers.dev
```

Verified live:

- `/` -> `200` HTML
- `/login` -> `200` SPA HTML
- `/tickets` -> `200` SPA HTML
- `/sw.js` -> `200` JavaScript
- `/assets/*` -> `200` immutable static assets
- security headers are present, including report-only CSP, HSTS and `nosniff`

The deployed frontend was built with the existing Render API origin:

```text
VITE_API_URL=https://abuad-src-portal-backend.onrender.com
```

However, that Render hostname currently returns `404` for all tested paths:

- `/`
- `/health`
- `/api/departments`
- CORS preflight requests

Therefore the Cloudflare frontend is live as static hosting but is **not currently
functional end-to-end**. Do not point students at it as the primary site until the
Render API URL is corrected or the Express backend is restored. A 404 from the API
origin is an upstream deployment/hostname problem, not a frontend Worker problem.

Check Render before changing `VITE_API_URL`:

1. Open the Render dashboard and select the `abuad-src-portal-backend` service.
2. Copy the service's current **Live URL** exactly. Do not infer it from the
   service name; Render URLs can change after a service rename or recreation.
3. Open `<live-url>/health` in a browser or run `curl -i <live-url>/health`.
4. Continue only when it returns HTTP `200` with the API health JSON.
5. Set that exact URL, without a trailing slash, as `VITE_API_URL` in Cloudflare's
   frontend production build variables.
6. Redeploy the frontend Worker and repeat the `/`, `/login`, `/tickets` and API
   smoke tests.

### Backend Worker status

Cloudflare authentication is configured locally and a health-only staging probe is
deployed at:

```text
https://abuad-src-api-staging.abuad-lss-v2.workers.dev
```

Verified behavior:

- `/health` -> `200` with `service: abuad-src-api-staging-health-probe`
- `/` -> `501` by design
- `/api/auth/me` -> `501` by design

This is **not the API migration**. `backend/worker/index.js` is still a scaffold
that intentionally returns `501` for unported API paths. Do not set
`VITE_API_URL` to this staging probe. Doing so would make the frontend load while
every real API request fails.

Cloudflare R2 is also not enabled for the account yet (`wrangler r2 bucket list`
returns API error `10042`). Hyperdrive exists, and the existing KV namespace
`JWKS_CACHE` exists, but production backend deployment remains blocked until:

- the Prisma/Hyperdrive compatibility work is completed;
- the Hono API handlers are ported and response-diffed;
- R2 is enabled and the private bucket is created;
- the remaining Worker bindings and secrets are configured;
- the API staging Worker passes endpoint and security validation.

`render.yaml` is the source of truth. Note that several variables are declared and
deliberately left unset:

- `CLOUDINARY_*` — **do not configure.** Uploads route to R2 now; see the block in
  `render.yaml` for why filling these in would be a step backwards.
- `R2_*` — configuring these is what turns attachment upload back on. It has been
  returning 503 since Cloudinary was introduced without credentials.
- `SUPABASE_JWT_MODE` — `shadow` by default. Do not set `local` until shadow mode
  has logged zero `auth.shadow_disagreement` entries.
- `MAIL_SENDER_READY` — leave `false` until Supabase custom SMTP is configured.
  While it is false, the admin UI refuses to enable email verification, which is
  what stops one click creating accounts that cannot sign in.

---

## Verifying a build locally the way CI sees it

The Vercel failure was reproducible, and reproducing it is how the fix was
confirmed rather than assumed:

```bash
cd frontend
mv .env .env.hidden        # a Preview build has no environment
npm run build              # must exit 0, with a warning and no CSP
node scripts/generate-headers.mjs --enforce   # must exit 1
mv .env.hidden .env
npm run build              # must exit 0, with the CSP present
```

`npm run verify` at the root runs the secret guard, both test suites, lint and the
build — which is the same sequence CI should run.
