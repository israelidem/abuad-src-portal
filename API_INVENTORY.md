# API Endpoint Inventory

**GENERATED** by `backend/scripts/api-inventory.mjs`. Do not edit by hand.

Regenerate with `node scripts/api-inventory.mjs --out ../API_INVENTORY.md`.

## How to read this, and what it is not

The **route list is exact**. Method, path, middleware chain, guards, limiter and cache header are read from the source, and `--check` fails if the total drifts from the count the audit established by hand. That is the part to trust and the part that matters: a missing row in a porting checklist is a silently unported endpoint.

**The Worker compatibility class is a first pass, not a verdict.** It is pattern-matched against the handler body, so it is a floor rather than an answer: it under-reports YELLOW, because several of those need human judgement that no pattern captures, and it can over-report RED where a composite endpoint merely mentions per-process state alongside work that ports cleanly. It also attributes helper code defined after a file's last route to that route. Section 6 of `CLOUDFLARE_MIGRATION_AUDIT.md` is the authoritative classification; this column is here to make sure nothing is forgotten, not to replace it.

Where the two disagree, the audit wins and the disagreement is worth reading — it is usually the difference between "this endpoint touches something per-process" and "this endpoint cannot work at all".

| Class | Count | Meaning |
|---|---:|---|
| GREEN | 111 | mechanical Express to Hono rewrite only |
| YELLOW | 8 | needs a named architectural change |
| RED | 13 | needs redesign |
| **Total** | **132** | |

## /api/admin — 18 endpoint(s)

| Method | Path | Auth | Authz | Limiter | Cache | DB | Class |
|---|---|---|---|---|---|---|---|
| GET | `/api/admin/analytics` | requireAuth | requireStaff | inherited (apiLimiter) | none | department.findMany, ticket.aggregate, ticket.count, raw SELECT | **GREEN** |
| GET | `/api/admin/audit` | requireAuth | requireSuperAdmin | inherited (apiLimiter) | none | auditLog.count, auditLog.findMany, audit | **GREEN** |
| GET | `/api/admin/maintenance` | none | none | inherited (apiLimiter) | 30s | — | **GREEN** |
| GET | `/api/admin/moderation` | requireAuth | requireAdmin | inherited (apiLimiter) | none | ticket.findMany | **GREEN** |
| GET | `/api/admin/moderation/comments` | requireAuth | requireAdmin | inherited (apiLimiter) | none | ticketComment.count, ticketComment.findMany | **GREEN** |
| POST | `/api/admin/moderation/comments/:id/decision` | requireAuth | requireAdmin | adminWriteLimiter | none | ticketComment.findUnique, ticketComment.update | **GREEN** |
| GET | `/api/admin/moderation/comments/:id/history` | requireAuth | requireAdmin | inherited (apiLimiter) | none | moderationAction.findMany | **GREEN** |
| GET | `/api/admin/moderation/words` | requireAuth | requireAdmin | inherited (apiLimiter) | none | moderationWord.findMany | **GREEN** |
| POST | `/api/admin/moderation/words` | requireAuth | requireAdmin | adminWriteLimiter | none | moderationWord.create | **GREEN** |
| DELETE | `/api/admin/moderation/words/:id` | requireAuth | requireAdmin | adminWriteLimiter | none | moderationWord.delete, moderationWord.findUnique | **GREEN** |
| PATCH | `/api/admin/moderation/words/:id` | requireAuth | requireAdmin | adminWriteLimiter | none | moderationWord.findUnique, moderationWord.update | **GREEN** |
| GET | `/api/admin/settings` | requireAuth | requireSuperAdmin | inherited (apiLimiter) | none | — | **GREEN** |
| PATCH | `/api/admin/settings` | requireAuth | requireSuperAdmin | adminWriteLimiter | none | — | **GREEN** |
| POST | `/api/admin/tickets/:id/reveal` | requireAuth | requireAdmin | adminWriteLimiter | none | auditLog.create, ticket.findUnique | **GREEN** |
| GET | `/api/admin/users` | requireAuth | requireAdmin | inherited (apiLimiter) | none | profile.count, profile.findMany, profile.update, transaction, raw WRITE | **YELLOW** |
| POST | `/api/admin/users` | requireAuth | requireSuperAdmin | adminWriteLimiter | none | profile.findUnique, profile.update | **YELLOW** |
| PATCH | `/api/admin/users/:id/role` | requireAuth | requireAdmin | adminWriteLimiter | none | profile.findUnique | **GREEN** |
| PATCH | `/api/admin/users/:id/status` | requireAuth | requireAdmin | adminWriteLimiter | none | profile.findUnique | **GREEN** |

## /api/announcements — 7 endpoint(s)

| Method | Path | Auth | Authz | Limiter | Cache | DB | Class |
|---|---|---|---|---|---|---|---|
| GET | `/api/announcements` | optionalAuth | none | inherited (apiLimiter) | 60s | announcement.findMany, pollVote.findMany | **GREEN** |
| POST | `/api/announcements` | requireAuth | requireStaff | inherited (apiLimiter) | none | announcement.create | **GREEN** |
| DELETE | `/api/announcements/:id` | requireAuth | requireStaff | inherited (apiLimiter) | none | announcement.delete, announcement.findUnique | **GREEN** |
| PATCH | `/api/announcements/:id` | requireAuth | requireStaff | inherited (apiLimiter) | none | announcement.findUnique, announcement.update | **GREEN** |
| POST | `/api/announcements/polls` | requireAuth | requireStaff | inherited (apiLimiter) | none | poll.create | **GREEN** |
| PATCH | `/api/announcements/polls/:id/close` | requireAuth | requireStaff | inherited (apiLimiter) | none | poll.findUnique, poll.update | **GREEN** |
| POST | `/api/announcements/polls/:id/vote` | requireAuth | none | inherited (apiLimiter) | none | poll.findUnique, pollVote.upsert | **GREEN** |

## /api/auth — 5 endpoint(s)

| Method | Path | Auth | Authz | Limiter | Cache | DB | Class |
|---|---|---|---|---|---|---|---|
| POST | `/api/auth/check-email` | none | none | emailCheckLimiter | none | — | **GREEN** |
| GET | `/api/auth/me` | requireAuth | none | inherited (apiLimiter) | none | — | **GREEN** |
| PATCH | `/api/auth/me` | requireAuth | none | inherited (apiLimiter) | none | profile.findUnique, profile.update | **GREEN** |
| POST | `/api/auth/resend-verification` | none | none | authLimiter | none | — | **YELLOW** |
| POST | `/api/auth/signup` | none | none | authLimiter | none | profile.findUnique, profile.update | **YELLOW** |

## /api/client-errors — 1 endpoint(s)

| Method | Path | Auth | Authz | Limiter | Cache | DB | Class |
|---|---|---|---|---|---|---|---|
| POST | `/api/client-errors` | optionalAuth | none | clientErrorLimiter | none | — | **GREEN** |

## /api/departments — 8 endpoint(s)

| Method | Path | Auth | Authz | Limiter | Cache | DB | Class |
|---|---|---|---|---|---|---|---|
| GET | `/api/departments` | none | none | inherited (apiLimiter) | 60s | department.findMany, ticket.groupBy | **GREEN** |
| POST | `/api/departments` | requireAuth | requireAdmin | inherited (apiLimiter) | none | department.create, department.findUnique | **GREEN** |
| DELETE | `/api/departments/:id` | requireAuth | requireAdmin | inherited (apiLimiter) | none | department.delete, department.findUnique, department.update | **GREEN** |
| PATCH | `/api/departments/:id` | requireAuth | requireAdmin | inherited (apiLimiter) | none | department.findUnique, department.update | **GREEN** |
| GET | `/api/departments/:id/staff` | requireAuth | requireStaff | inherited (apiLimiter) | none | department.findUnique, profile.findMany | **GREEN** |
| POST | `/api/departments/:id/staff` | requireAuth | requireAdmin | adminWriteLimiter | none | department.findUnique, profile.findUnique, profile.update, audit | **GREEN** |
| DELETE | `/api/departments/:id/staff/:userId` | requireAuth | requireAdmin | adminWriteLimiter | none | profile.findUnique, profile.update, ticket.count, audit | **GREEN** |
| GET | `/api/departments/staff` | requireAuth | requireStaff | inherited (apiLimiter) | none | profile.findMany, ticket.groupBy | **GREEN** |

## /api/dev — 55 endpoint(s)

| Method | Path | Auth | Authz | Limiter | Cache | DB | Class |
|---|---|---|---|---|---|---|---|
| GET | `/api/dev/api-catalog` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **GREEN** |
| GET | `/api/dev/audit` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | auditLog.count, auditLog.findMany, audit | **GREEN** |
| GET | `/api/dev/audit/facets` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | auditLog.findFirst, auditLog.groupBy, profile.findMany | **GREEN** |
| GET | `/api/dev/cache` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **RED** |
| POST | `/api/dev/cache/clear` | requireAuth (router-level) | requireDev (router-level) | adminWriteLimiter | none | audit | **RED** |
| POST | `/api/dev/cleanup/execute` | requireAuth (router-level) | requireDev (router-level) | adminWriteLimiter | none | audit | **GREEN** |
| POST | `/api/dev/cleanup/preview` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **GREEN** |
| GET | `/api/dev/connections` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | pushSubscription.count, raw SELECT, audit | **RED** |
| GET | `/api/dev/db/diagnostics` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **GREEN** |
| GET | `/api/dev/db/models` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **GREEN** |
| GET | `/api/dev/db/records` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **GREEN** |
| GET | `/api/dev/dependencies` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **GREEN** |
| GET | `/api/dev/deployment` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **RED** |
| GET | `/api/dev/emergency` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | profile.count | **RED** |
| POST | `/api/dev/emergency/maintenance` | requireAuth (router-level) | requireDev (router-level) | adminWriteLimiter | none | audit | **GREEN** |
| POST | `/api/dev/emergency/revoke-sessions` | requireAuth (router-level) | requireDev (router-level) | adminWriteLimiter | none | audit | **RED** |
| POST | `/api/dev/emergency/signups` | requireAuth (router-level) | requireDev (router-level) | adminWriteLimiter | none | audit | **GREEN** |
| GET | `/api/dev/environment` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **GREEN** |
| GET | `/api/dev/errors` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **GREEN** |
| POST | `/api/dev/errors/clear` | requireAuth (router-level) | requireDev (router-level) | adminWriteLimiter | none | audit | **GREEN** |
| GET | `/api/dev/flags` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **GREEN** |
| POST | `/api/dev/flags` | requireAuth (router-level) | requireDev (router-level) | adminWriteLimiter | none | audit | **GREEN** |
| DELETE | `/api/dev/flags/:key` | requireAuth (router-level) | requireDev (router-level) | adminWriteLimiter | none | audit | **GREEN** |
| GET | `/api/dev/flags/:key` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | profile.count | **GREEN** |
| PATCH | `/api/dev/flags/:key` | requireAuth (router-level) | requireDev (router-level) | adminWriteLimiter | none | audit | **GREEN** |
| POST | `/api/dev/flags/:key/evaluate` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **GREEN** |
| GET | `/api/dev/health` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | raw SELECT | **RED** |
| GET | `/api/dev/metrics` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | auditLog.count, notification.count, profile.count | **RED** |
| GET | `/api/dev/notifications` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | notification.count, notification.findMany, notification.groupBy | **GREEN** |
| GET | `/api/dev/notifications/push-state` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | pushSubscription.count, pushSubscription.findMany, pushSubscription.groupBy | **GREEN** |
| POST | `/api/dev/notifications/push-test` | requireAuth (router-level) | requireDev (router-level) | adminWriteLimiter | none | notification.create, profile.findUnique, pushSubscription.count, audit | **GREEN** |
| GET | `/api/dev/notifications/queue` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | notification.count, notification.findFirst, notification.groupBy, raw SELECT | **GREEN** |
| POST | `/api/dev/notifications/queue/prune` | requireAuth (router-level) | requireDev (router-level) | adminWriteLimiter | none | pushSubscription.count, pushSubscription.deleteMany, raw WRITE, audit | **GREEN** |
| GET | `/api/dev/orphans` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **GREEN** |
| GET | `/api/dev/overview` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | notification.count, portalFeedback.count, profile.count | **RED** |
| GET | `/api/dev/performance` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **RED** |
| POST | `/api/dev/performance/probe` | requireAuth (router-level) | requireDev (router-level) | adminWriteLimiter | none | profile.findUnique, ticket.findMany, raw SELECT | **YELLOW** |
| GET | `/api/dev/permissions` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **GREEN** |
| GET | `/api/dev/reconcile` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **GREEN** |
| POST | `/api/dev/reconcile/apply` | requireAuth (router-level) | requireDev (router-level) | adminWriteLimiter | none | audit | **GREEN** |
| GET | `/api/dev/registry` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **GREEN** |
| GET | `/api/dev/requests` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **GREEN** |
| GET | `/api/dev/simulate` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **GREEN** |
| POST | `/api/dev/simulate` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **GREEN** |
| GET | `/api/dev/system-config` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **RED** |
| GET | `/api/dev/test-data` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **GREEN** |
| POST | `/api/dev/test-data` | requireAuth (router-level) | requireDev (router-level) | adminWriteLimiter | none | audit | **GREEN** |
| GET | `/api/dev/tickets` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | ticket.count, ticket.findMany | **GREEN** |
| GET | `/api/dev/tickets/:id` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | ticket.findFirst, ticketComment.findMany, ticketEvent.findMany | **GREEN** |
| GET | `/api/dev/timeline` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | auditLog.findMany, moderationAction.findMany, notification.findMany | **GREEN** |
| GET | `/api/dev/trace/:requestId` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | auditLog.findMany | **GREEN** |
| GET | `/api/dev/users` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | profile.count, profile.findMany | **GREEN** |
| GET | `/api/dev/users/:id` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **GREEN** |
| GET | `/api/dev/users/:id/view-as` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | audit | **GREEN** |
| GET | `/api/dev/whoami` | requireAuth (router-level) | requireDev (router-level) | inherited (apiLimiter) | none | — | **GREEN** |

## /api/feedback — 8 endpoint(s)

| Method | Path | Auth | Authz | Limiter | Cache | DB | Class |
|---|---|---|---|---|---|---|---|
| GET | `/api/feedback` | requireAuth | requireAdmin | inherited (apiLimiter) | none | portalFeedback.findMany, portalFeedback.groupBy | **GREEN** |
| POST | `/api/feedback` | requireAuth | none | feedbackLimiter | none | portalFeedback.count, portalFeedback.create, audit | **YELLOW** |
| PATCH | `/api/feedback/:id` | requireAuth | requireAdmin | adminWriteLimiter | none | portalFeedback.findUnique, portalFeedback.update, audit | **GREEN** |
| GET | `/api/feedback/mine` | requireAuth | none | inherited (apiLimiter) | none | portalFeedback.findMany | **GREEN** |
| POST | `/api/feedback/ratings` | requireAuth | none | feedbackLimiter | none | portalRating.create, portalRating.findFirst | **GREEN** |
| GET | `/api/feedback/ratings/list` | requireAuth | requireAdmin | inherited (apiLimiter) | none | portalRating.findMany | **GREEN** |
| GET | `/api/feedback/ratings/state` | requireAuth | none | inherited (apiLimiter) | none | portalRating.findFirst, profile.findUnique | **GREEN** |
| GET | `/api/feedback/ratings/summary` | requireAuth | requireAdmin | inherited (apiLimiter) | none | portalRating.aggregate, portalRating.count, portalRating.groupBy | **GREEN** |

## /api/notifications — 7 endpoint(s)

| Method | Path | Auth | Authz | Limiter | Cache | DB | Class |
|---|---|---|---|---|---|---|---|
| DELETE | `/api/notifications` | requireAuth | none | notificationLimiter | none | notification.count, notification.deleteMany | **GREEN** |
| GET | `/api/notifications` | requireAuth | none | notificationLimiter | none | notification.count, notification.findMany | **GREEN** |
| PATCH | `/api/notifications/:id/read` | requireAuth | none | notificationLimiter | none | notification.updateMany | **GREEN** |
| PATCH | `/api/notifications/read-all` | requireAuth | none | notificationLimiter | none | notification.updateMany | **GREEN** |
| DELETE | `/api/notifications/subscribe` | requireAuth | none | inherited (apiLimiter) | none | pushSubscription.deleteMany | **GREEN** |
| POST | `/api/notifications/subscribe` | requireAuth | none | notificationLimiter | none | pushSubscription.upsert | **GREEN** |
| GET | `/api/notifications/vapid-public-key` | none | none | inherited (apiLimiter) | none | — | **GREEN** |

## /api/tickets — 19 endpoint(s)

| Method | Path | Auth | Authz | Limiter | Cache | DB | Class |
|---|---|---|---|---|---|---|---|
| GET | `/api/tickets` | optionalAuth | none | inherited (apiLimiter) | none | ticket.count, ticket.findMany | **GREEN** |
| POST | `/api/tickets` | requireAuth | none | createTicketLimiter | none | department.findUnique, ticket.create, transaction, timeline | **GREEN** |
| DELETE | `/api/tickets/:id` | requireAuth | none | inherited (apiLimiter) | none | ticket.delete | **GREEN** |
| GET | `/api/tickets/:id` | optionalAuth | none | inherited (apiLimiter) | none | ticketVote.findUnique | **GREEN** |
| PATCH | `/api/tickets/:id` | requireAuth | none | inherited (apiLimiter) | none | department.findUnique, ticket.update | **GREEN** |
| PATCH | `/api/tickets/:id/assign` | requireAuth | requireStaff | inherited (apiLimiter) | none | profile.findUnique, ticket.update, transaction, push, timeline | **GREEN** |
| GET | `/api/tickets/:id/comments` | optionalAuth | none | inherited (apiLimiter) | none | ticketComment.findMany | **GREEN** |
| POST | `/api/tickets/:id/comments` | requireAuth | none | commentLimiter | none | ticketComment.create, transaction, push, timeline | **YELLOW** |
| DELETE | `/api/tickets/:id/comments/:commentId` | requireAuth | none | commentLimiter | none | ticketComment.findUnique, ticketComment.updateMany | **GREEN** |
| PATCH | `/api/tickets/:id/comments/:commentId` | requireAuth | none | commentLimiter | none | ticket.findUnique, ticketComment.findUnique, ticketComment.update | **YELLOW** |
| POST | `/api/tickets/:id/comments/:commentId/flag` | requireAuth | requireAdmin | adminWriteLimiter | none | ticketComment.findUnique, ticketComment.update, audit | **GREEN** |
| PATCH | `/api/tickets/:id/flag` | requireAuth | requireAdmin | inherited (apiLimiter) | none | ticket.update, transaction, timeline | **GREEN** |
| POST | `/api/tickets/:id/rating` | requireAuth | none | interactionLimiter | none | ticketRating.create, ticketRating.findUnique, transaction, push, timeline | **GREEN** |
| PATCH | `/api/tickets/:id/reopen` | requireAuth | none | interactionLimiter | none | ticket.update, transaction, push, timeline | **GREEN** |
| PATCH | `/api/tickets/:id/status` | requireAuth | requireStaff | inherited (apiLimiter) | none | department.findUnique, ticket.update, ticketComment.create, transaction, push, timeline | **GREEN** |
| GET | `/api/tickets/:id/timeline` | optionalAuth | none | inherited (apiLimiter) | none | ticketEvent.findMany | **GREEN** |
| POST | `/api/tickets/:id/vote` | requireAuth | none | interactionLimiter | none | ticket.findUnique, ticketVote.create, ticketVote.delete | **GREEN** |
| GET | `/api/tickets/stats` | optionalAuth | none | inherited (apiLimiter) | 30s | ticket.count, ticket.groupBy | **GREEN** |
| GET | `/api/tickets/track/:ticketNumber` | none | none | inherited (apiLimiter) | none | ticket.findUnique | **GREEN** |

## /api/uploads — 2 endpoint(s)

| Method | Path | Auth | Authz | Limiter | Cache | DB | Class |
|---|---|---|---|---|---|---|---|
| DELETE | `/api/uploads/:publicId(*)` | requireAuth | none | uploadLimiter | none | ticketAttachment.findFirst | **RED** |
| POST | `/api/uploads/signature` | requireAuth | none | uploadLimiter | none | — | **RED** |

## server.js — 2 endpoint(s)

| Method | Path | Auth | Authz | Limiter | Cache | DB | Class |
|---|---|---|---|---|---|---|---|
| GET | `/` | none | none | none | none | — | **GREEN** |
| GET | `/health` | none | none | none | none | — | **GREEN** |

## Endpoints needing more than a rewrite

### YELLOW — `GET /api/admin/users`

Source: `src/routes/adminRoutes.js:357`

- transaction-local GUC must stay on one pinned connection

### YELLOW — `POST /api/admin/users`

Source: `src/routes/adminRoutes.js:263`

- Supabase admin call — works over fetch, verify in staging

### YELLOW — `POST /api/auth/resend-verification`

Source: `src/routes/authRoutes.js:256`

- Supabase admin call — works over fetch, verify in staging

### YELLOW — `POST /api/auth/signup`

Source: `src/routes/authRoutes.js:59`

- Supabase admin call — works over fetch, verify in staging

### RED — `GET /api/dev/cache`

Source: `src/routes/dev/configuration.js:209`

- per-process state: authCacheStats, _wordCacheState

### RED — `POST /api/dev/cache/clear`

Source: `src/routes/dev/configuration.js:269`

- per-process state: authCacheStats, invalidateAllSessions, _wordCacheState

### RED — `GET /api/dev/connections`

Source: `src/routes/dev/monitoring.js:503`

- per-process state: authCacheStats

### RED — `GET /api/dev/deployment`

Source: `src/routes/dev/configuration.js:85`

- per-process state: processMetrics

### RED — `GET /api/dev/emergency`

Source: `src/routes/dev/emergency.js:71`

- per-process state: authCacheStats

### RED — `POST /api/dev/emergency/revoke-sessions`

Source: `src/routes/dev/emergency.js:275`

- per-process state: authCacheStats, invalidateAllSessions

### RED — `GET /api/dev/health`

Source: `src/routes/dev/monitoring.js:66`

- no Workers equivalent: process.uptime
- per-process state: eventLoopLag, authCacheStats, _wordCacheState

### RED — `GET /api/dev/metrics`

Source: `src/routes/dev/monitoring.js:169`

- per-process state: processMetrics, eventLoopLag, authCacheStats, _wordCacheState

### RED — `GET /api/dev/overview`

Source: `src/routes/dev/overview.js:68`

- no Workers equivalent: process.uptime
- per-process state: recentErrors, processMetrics, eventLoopLag, authCacheStats

### RED — `GET /api/dev/performance`

Source: `src/routes/dev/monitoring.js:385`

- per-process state: eventLoopLag

### YELLOW — `POST /api/dev/performance/probe`

Source: `src/routes/dev/monitoring.js:422`

- swap: process.hrtime

### RED — `GET /api/dev/system-config`

Source: `src/routes/dev/configuration.js:123`

- per-process state: _wordCacheState

### YELLOW — `POST /api/feedback`

Source: `src/routes/feedbackRoutes.js:76`

- moderation regex compile per cold isolate

### YELLOW — `POST /api/tickets/:id/comments`

Source: `src/routes/ticketRoutes.js:757`

- moderation regex compile per cold isolate

### YELLOW — `PATCH /api/tickets/:id/comments/:commentId`

Source: `src/routes/ticketRoutes.js:873`

- moderation regex compile per cold isolate

### RED — `DELETE /api/uploads/:publicId(*)`

Source: `src/routes/uploadRoutes.js:127`

- Cloudinary-specific — replaced by r2Service

### RED — `POST /api/uploads/signature`

Source: `src/routes/uploadRoutes.js:43`

- Cloudinary-specific — replaced by r2Service

