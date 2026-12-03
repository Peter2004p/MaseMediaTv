# Turso runtime migration audit

Status: planning/audit only. Production continues to use Cloudflare D1.

## Verified current state

- The production Pages binding remains `DB` backed by D1.
- `functions/api/auth/_shared.ts` declares `Env.DB: D1Database` and performs admin role/session reads and writes through D1.
- `functions/api/telegram/webhook.ts` declares a separate local `Env.DB: D1Database` and uses it for subscriber setup and webhook state.
- `functions/api/titles/index.ts` uses D1 for catalogue reads/writes, Telegram subscriber reads/updates, and title creation.
- `functions/api/titles/[id].ts` uses D1 for title lookup, episode updates/deletes, status changes, and batched writes.
- `functions/api/auth/me.ts` and `functions/api/user-library.ts` depend on D1-backed session and profile/library records.
- `functions/api/presence.ts` creates and queries its presence table through D1.
- The repository currently has 89 TypeScript files under `functions/`; a full route-by-route dependency review is still required before changing the runtime database interface.

## SQL behavior that must be proven before webhook migration

The Telegram webhook and title-management routes use two adapter-sensitive patterns:

- DML statements with `RETURNING`, consumed through `.first()` (including `INSERT OR IGNORE ... RETURNING`). The fake-client suite now checks row extraction for this call shape, but only a real Turso integration test can prove the server accepts the SQL and returns the expected row.
- Multi-statement `.batch()` operations used to save paired AI conversation turns and update/delete groups of title records. The suite now includes a local libsql integration test that executes DML `RETURNING` and deliberately fails a multi-statement batch to verify rollback in the local libsql engine. This is stronger than fake-client forwarding tests, but it still does not prove the hosted Turso service behaves identically under production networking, permissions, or replication conditions.

These behaviors remain explicit migration gates. The local libsql test is a meaningful compatibility check, but hosted Turso validation against a separate disposable database is still required before moving Telegram webhook or title mutation routes. Never run destructive transaction tests against the production Turso database.

## Additional route dependency findings

A targeted audit of the authentication and user-state routes confirms that migration boundaries must include the session writers as well as their readers:

- Google sign-in creates both admin and site-user records/sessions.
- Google callback creates short-lived native exchange codes and admin/site-user sessions.
- Native exchange consumes the one-time code; logout deletes admin and site-user sessions.
- Telegram sign-in creates site-user records/sessions and depends on Telegram access verification.
- Profiles and profile preferences share the same user session and profile/unlock tables; notifications and preferences also resolve users through the shared session/auth helpers.
- Telegram access-status has its own D1 environment declaration and creates/updates verification state.

Do not migrate only `auth/me` or the profile read APIs. Session creation, exchange, logout, authorization, and profile state must use the same database during a migration stage.

## Migration groups that must stay consistent

1. **Identity and authorization** — admin sessions, site-user sessions, role lookup, OAuth/native/Telegram session creation and logout. Do not move a session reader without moving its writers and the authorization checks it depends on.
2. **Catalogue and notifications** — title CRUD, episode-level edits/deletes, missing-title request matching, subscriber targeting, and Telegram announcement bookkeeping. These operations must not write related state to different databases.
3. **Telegram bot state** — webhook, subscribers, channel configuration, access verification, user requests, and bot escalation state. Treat this as one dependency group; the webhook has its own D1 environment declaration.
4. **User state** — profiles, profile unlocks, watchlists/library payloads, notifications, and preferences.
5. **Admin and operations** — broadcasts, analytics, social integrations, media-vault metadata, migration/health diagnostics, and any scheduled dispatch endpoints.

## Required adapter compatibility checks

Before any route is migrated, tests must cover:

- positional and named parameter binding used by the route, including boolean-to-SQLite integer normalization, and D1-compatible single-statement `exec()` counts;
- `all()`, `first()`, `first(columnName)`, and `run()` result shapes;
- empty results, NULL values, blobs, booleans, and large integer handling;
- `batch()` ordering, rollback/atomicity on a failing statement, and mixed read/write batches (the current fake-client contract test only verifies ordering and write-mode forwarding; it does not prove remote rollback/atomicity);
- SQLite/D1 SQL compatibility for every statement in the migrated route;
- concurrent requests and idempotent schema initialization;
- session, title, episode, notification, and Telegram end-to-end behavior for the migrated group.

The adapter contract tests currently exercise credential validation, result mapping, positional binding forwarding, boolean-to-SQLite integer normalization, rejection of unsupported binding values, empty batches, close behavior, and error propagation using a fake client. They do not yet prove Turso server transaction rollback, SQL dialect parity, or live service behavior. A TypeScript build alone does not establish runtime compatibility.

## Cutover safety

- Keep D1 as the production source of truth until every dependency group has passed integration tests against Turso.
- Do not dual-write unless a tested reconciliation strategy exists.
- Do not switch production bindings, disable maintenance, or retire D1 as part of adapter-only work.
- Prepare and verify a rollback path before requesting explicit production cutover approval.


## First route-level opt-in: live presence

`functions/api/presence.ts` now supports an isolated route-level Turso opt-in through
`TURSO_RUNTIME_ENABLED=true`, `TURSO_URL`, and `TURSO_AUTH_TOKEN`. When the flag is
absent or not exactly `true`, it continues to use D1. When enabled, it creates a
request-scoped adapter, runs the existing presence cleanup/count queries, and closes
the client in `finally`. An explicitly enabled but misconfigured Turso route fails
closed with the existing 503 response rather than silently falling back to D1.

This is intentionally limited to the presence endpoint and does not change the
application-wide database binding or production routing. Before enabling it in a
deployed environment, confirm the Turso database has the `analytics_presence`
table/schema and exercise the endpoint against a disposable Turso database. Do not
enable the flag in production as part of this code change.


## Shared route database selector

`functions/_shared/turso-runtime.ts` now centralizes the per-request database choice for routes that are explicitly migrated. It returns D1 unless `TURSO_RUNTIME_ENABLED` is exactly `true`; with explicit opt-in it validates Turso credentials through the adapter, returns the Turso-backed D1-compatible facade, and exposes a `close()` callback for request cleanup. Missing credentials fail closed and never silently fall back to D1.

The presence endpoint now uses this shared selector through `withRouteDatabase()`, which owns the request-scoped lifecycle and closes the selected client in a `finally` block even when route logic throws. Automated tests cover the D1 default, exact opt-in matching, missing-credential failure, Turso client creation, and cleanup after both successful and failed operations. This is migration infrastructure, not a production cutover: no global binding or production flag was changed.

## Middleware authentication boundary — confirmed blocker

A direct inspection of `functions/_middleware.ts` confirms that middleware itself is part of the identity migration boundary. It currently queries D1 for both:

- `admin_sessions` joined to `admins` and `admin_roles` before allowing admin dashboard reads during maintenance;
- `site_user_sessions` joined to `site_users`, then reads and updates `telegram_access_reviews` to enforce Telegram account restrictions on API requests.

Consequently, migrating Google/Telegram session writers or `auth/me` without migrating middleware in the same coordinated group would split session state across databases. The middleware must use the same request-scoped database selection and guaranteed cleanup as the corresponding session writers/readers. Its maintenance-mode fail-closed behavior and role checks must remain unchanged. The maintenance exemptions for OAuth and migration diagnostics must not become a general bypass.

The route files inspected for this boundary are `functions/_middleware.ts`, `functions/api/auth/google.ts`, `functions/api/auth/google/callback.ts`, `functions/api/auth/logout.ts`, `functions/api/auth/me.ts`, `functions/api/auth/native/exchange.ts`, `functions/api/auth/telegram.ts`, and `functions/api/telegram/enter.ts`. Google callback and Telegram entry also depend on short-lived native codes and fresh membership/access verification, so these records must remain transactionally consistent with the resulting session.

**Historical decision:** keep the identity boundary together; the earlier statement that no identity route had opted into Turso has been superseded by the implementation status below. The production flag nevertheless remains OFF until hosted integration and rollback testing pass.


## Updated implementation status — 2026-12-03

The earlier middleware blocker has now been addressed in the migration branch. The middleware and the Google/Telegram identity boundary use the shared request-scoped selector, including session creation, logout, native-code exchange, identity lookup, and Telegram access-review checks. The shared authorization helpers also use the selected runtime database when callers do not supply an explicit database.

Additional route families have been moved behind the same opt-in selector: user profiles and library state; notifications and player preferences; catalogue and title interactions; premieres; analytics and health checks; Telegram webhook, membership, channel, Media Vault, stream-manager and campaign routes; admin Media Vault/transcoding operations; broadcasts, homepage/hero/theme settings; and YouTube/social integrations. Existing route helpers receive an environment whose DB binding is the selected request database, so nested helper calls use the same adapter rather than opening unrelated connections.

The middleware now avoids creating a database client for ordinary non-API page requests when maintenance is off. API requests and maintenance-mode access still use the selected database for session and restriction checks.

**Validation on the latest branch revision:** Cloudflare Pages build, Functions type-check, Turso adapter contract tests, and the Cloudflare migration frontend build/type-check/test workflow all passed. These are code-level checks; they do not prove hosted Turso behavior or full user-workflow correctness.

**Still required before production cutover:**
1. Finish an exhaustive inventory of every remaining D1 binding use, including scheduled/background jobs and helper modules, and explicitly classify routes that must stay on D1 during the migration.
2. Test the complete migrated route set against a separate disposable hosted Turso database, including SQLite/D1 compatibility cases, batch writes, schema setup, and cleanup.
3. Exercise sign-in, Telegram membership, admin roles, catalogue create/update/delete, media vault, downloads, user library, notifications, and bot workflows end to end on the disposable database.
4. Compare source/target row counts and data integrity after representative writes; prove rollback to D1 without losing writes.
5. Independently verify public production health and confirm all required Cloudflare bindings/secrets before proposing a production cutover.

**Production decision:** D1 remains the production database and `TURSO_RUNTIME_ENABLED` remains OFF. The branch is still a draft and is not deployed to production. Do not enable the flag or merge this work until the hosted-database integration and rollback gates above pass.


## Route and helper inventory follow-up — 2026-12-03

A follow-up inspection covered all 90 TypeScript files under `functions/` at the current branch head. The remaining direct D1 operations are not all application routes that were accidentally missed; they fall into distinct groups:

### Intentionally D1-backed migration control plane
These endpoints compare or copy from the active D1 source and must continue to use D1 explicitly during migration:
- `functions/api/admin/turso-data-preflight.ts`
- `functions/api/admin/turso-data-migrate.ts`
- `functions/api/admin/turso-schema-check.ts`
- `functions/api/admin/turso-schema-create.ts`
- `functions/api/admin/turso-check.ts`

Do not route their D1 source reads through the runtime selector. Their Turso operations are separately authenticated and explicitly target the configured Turso database. In particular, the migration/copy endpoints must not be used as the disposable integration-test harness against the populated destination.

### Shared helpers that use the route-selected DB
- `functions/api/_telegram-notifications.ts` and `functions/_telegram-missing-requests.ts` still receive an environment with a `DB` property. The migrated title create/update handlers pass their request-selected DB in that environment before invoking these helpers. Keep this injection intact; calling either helper with the original Pages environment while Turso is enabled would split writes back to D1.
- Telegram webhook and channel helpers are called from wrapped handlers; verify any new callsite passes the same selected DB environment.
- `functions/api/auth/_shared.ts` opens its own selected request DB only when a caller does not pass one. Migrated handlers should continue passing the already-selected `db` to avoid extra connections.

### Routes that do not need a SQL adapter
The inspected Telegram init-data signature verifier, bot-info lookup, media-file R2 delivery, media upload storage, and public weather/theme utility endpoints do not perform application SQL operations themselves. Their auth helper calls, where present, still follow the selector through the shared auth module.

### Outstanding audit boundary
The 90-file inventory is limited to Pages Functions TypeScript. It is not proof that every scheduled task, build-time script, external worker, or connected service has been inventoried. Search those execution surfaces separately before a production cutover. Also retain end-to-end checks for helper callsites and the exact SQL semantics they rely on.

**Decision unchanged:** keep the migration-control endpoints on D1 as source readers, keep D1 as production, and do not test destructive migration operations against the existing populated Turso database.

## Scheduled and external execution-surface inventory — 2026-12-03

A repository-wide recursive Git tree review identified the following scheduled execution surfaces:

### Legacy AppDeploy Telegram fallback manifest

- The root `cron.json` and `appdeploy-source/cron.json` both declare a five-minute `telegram-fallback` job targeting `telegramFallbackHandler`.
- The handler is defined in `appdeploy-source/backend/index.ts`, not under the active Cloudflare Pages `functions/` directory.
- That legacy handler calls `pollTelegramOnce()`, which uses the AppDeploy SDK database abstraction, Telegram `getUpdates`, and webhook delete/set operations. Its configured webhook URL and application URL point to the historical AppDeploy deployment.
- The root README identifies `appdeploy-source` as a historical backup rather than the active Cloudflare deployment source. The Pages repository tree contains no Pages scheduled-event entry point or separate Worker source for this handler.
- Therefore, this manifest/handler is not part of the request-scoped Turso selector implementation and must not be mechanically rewritten to use Turso. Its actual scheduler deployment state cannot be established from the Git repository alone. Before retiring the legacy AppDeploy deployment, independently confirm whether its five-minute cron is still enabled; if it is active, assess its Telegram polling/webhook side effects and avoid running it concurrently with the current Cloudflare webhook.

### GitHub Actions production monitor

- `.github/workflows/masenet-production-reliability.yml` runs every 15 minutes and on pushes to `cloudflare-migration`.
- Its scheduled job makes read-only HTTP requests to the production `/api/_health` endpoint and homepage, checking database readiness, catalogue presence, and media-storage readiness.
- It does not directly connect to D1 or Turso, issue SQL, or write application records. It therefore does not require a database adapter migration. Its HTTP health request exercises the deployed Pages route and whatever database that route selects in that environment.
- The build workflows are CI jobs, not scheduled application database workers.

### Inventory conclusion and remaining external verification

The repository-level scheduled-job inventory distinguishes the legacy AppDeploy polling job from the active Pages request handlers and the read-only GitHub Actions monitor. The branch tree does not contain the deployed Cloudflare Worker source files; a separate read-only inventory of the linked Cloudflare account identified the deployed Workers documented below. This does not prove that no separately configured AppDeploy scheduler, external automation, or third-party service exists outside the repository. Check Cloudflare account Worker/cron configuration and the legacy AppDeploy project configuration before declaring the external execution-surface audit complete.

**Decision unchanged:** D1 remains production; `TURSO_RUNTIME_ENABLED` remains OFF. Do not activate the legacy polling job as a migration workaround, do not run it alongside the live Telegram webhook without verifying its effects, and do not cut over production based on this repository inventory alone.

## Deployed Cloudflare Worker inventory — 2026-12-03

A read-only inventory of the linked Cloudflare account found five Worker scripts. Their Cron Trigger schedules and binding metadata were inspected without changing scripts, bindings, or schedules.

| Worker | Cron Trigger | Database binding | Migration classification |
|---|---|---|---|
| `masenet-telegram-promo-cron` | Every minute | None | Calls authenticated Pages dispatch routes; those routes select the request database |
| `masenet-youtube-auto-reply` | Every 15 minutes | None | Calls the authenticated Pages auto-reply route; that route selects the request database |
| `masenet-asian-discovery-preview` | Every 6 hours | D1 binding `DB` | Separate preview database; direct D1 SQL, not behind the Pages selector |
| `masemediatv` | No Cron Trigger found | Not relevant to a scheduled DB job | No scheduled migration action identified |
| `masetv-source` | No Cron Trigger found | Not relevant to a scheduled DB job | No scheduled migration action identified |

### Telegram promotion scheduler

The deployed `masenet-telegram-promo-cron` Worker has no database binding. Its scheduled handler sends authenticated HTTP POST requests to the Pages review, premiere, and Telegram-promotion dispatch endpoints. The review dispatch endpoint is explicitly retired and returns a no-op response. The premiere and promotion dispatch routes both use `withRouteDatabase()` and pass the selected database into their helper environment. Therefore, those route database operations follow the Pages `TURSO_RUNTIME_ENABLED` selector; the Worker itself does not need a D1-to-Turso adapter. Do not rotate or remove its secret binding as part of this audit.

### YouTube auto-reply scheduler

The deployed `masenet-youtube-auto-reply` Worker has no database binding. Every 15 minutes it calls the Pages `/api/social/youtube/auto-reply` endpoint using its configured scheduler authorization header. That Pages handler uses `withRouteDatabase()` and replaces the helper environment's `DB` with the selected request database before reading/writing social settings and comment-draft records. Its application SQL therefore follows the Pages selector. This workflow also performs external YouTube API actions; end-to-end testing must verify authorization, duplicate prevention, draft state, and publish/reconcile behavior against a disposable hosted Turso database before enabling the production flag.

### Asian discovery preview Worker — separate D1 database

The deployed `masenet-asian-discovery-preview` Worker has a six-hour Cron Trigger and a D1 binding named `DB`. The binding points to a D1 database named `masenet-asian-discovery-preview`; its database ID was checked internally and does **not** match the production Pages D1 database. The Worker runs direct D1 SQL against `asian_discovery_items`, `asian_discovery_runs`, and a local `titles` table. The repository's four checked-in SQL migrations do not define the two `asian_discovery_*` tables. Its scheduled discovery flow uses public Internet Archive and Wikimedia Commons endpoints and writes to its isolated preview database; it is not currently behind the Pages Turso selector and was not changed.

Keep this preview Worker isolated. Before connecting it to production catalogue data or migrating its database, separately review its schema, data provenance, moderation/publishing behavior, and whether the preview is still wanted. Do not repoint its D1 binding to production or Turso as part of this adapter work.

### Runtime migration conclusion

The two schedulers that call production Pages endpoints inherit the Pages request-scoped selector through their target handlers. The Asian discovery preview is a separate D1-backed execution surface and remains outside the production catalogue migration boundary unless a future, explicit integration decision changes that. The legacy AppDeploy cron manifest remains a separate unresolved deployment-state check.

**No Cloudflare Worker schedule, script, binding, or production database was modified during this inventory.** The D1 production default and `TURSO_RUNTIME_ENABLED=OFF` decision remain unchanged.

## Latest branch CI verification — 2026-12-03

Commit `a8e10d3b6ad5e76b6fd531fc718ef00c43c38519` completed both pull-request workflows successfully:

- **MaseNet Pages build:** dependency installation, Pages Functions type-check/frontend build, and `npm run test:turso-adapter` all passed.
- **Cloudflare migration frontend build:** dependency installation, frontend build, Functions type-check, and `npm run test:turso-adapter` all passed.
- The adapter test step includes fake-client contract checks and a local in-memory libsql integration test for DML `RETURNING`, failed-batch rollback, and a presence-table cleanup/query scenario.

These are local/CI compatibility checks only. They do not constitute a connection to the hosted Turso service or a complete route-level test against a disposable hosted database. The latest documentation-only commit does not change application runtime behavior.

**Gate status:** CI build and adapter suite passed; hosted Turso route integration remains blocked on a separate disposable database and its credentials. Production D1 remains unchanged.


## External scheduler inventory follow-up — 2026-12-03

The repository contains both a root `cron.json` and a matching `appdeploy-source/cron.json`. Each declares a `telegram-fallback` job on the five-minute schedule and names `telegramFallbackHandler`. The handler is exported from `appdeploy-source/backend/index.ts` and calls `pollTelegramOnce()`.

The fallback implementation temporarily calls Telegram `deleteWebhook`, reads the saved `telegram-state` offset, polls `getUpdates`, persists the next offset, then restores the configured webhook. This is a legacy AppDeploy backend execution path, not a Cloudflare Pages scheduled handler. It uses the AppDeploy backend's `db` storage abstraction and is outside the 90-file Pages Functions inventory.

**Operational status is not verifiable from this repository alone.** The presence of cron configuration and an exported handler proves that the legacy scheduler is defined in source; it does not prove that the AppDeploy deployment is still active, disabled, or receiving cron invocations. Do not assume it is inactive. Before cutover, inspect the legacy AppDeploy project's deployment/cron status and logs. If active, disable or retire this polling fallback only after confirming the Cloudflare Telegram webhook is healthy and no other live workflow depends on the legacy scheduler. Do not run the fallback manually as a test: it changes Telegram webhook state and consumes pending updates.

The scheduled job is not currently Turso-adapted. Its database calls use the legacy AppDeploy `db` abstraction, so it must be treated as an independent persistence surface until its deployment is confirmed retired or separately migrated and tested. No change was made to either cron configuration or the legacy handler in this audit.

### Other repository automation

The migration branch has three GitHub Actions workflows: frontend build, Pages build, and a production reliability monitor scheduled every 15 minutes. The scheduled reliability workflow performs read-only HTTP checks against the production Pages health route and homepage; it does not directly access D1 or Turso. It is CI monitoring, not an application database writer. The repository's root package scripts contain build/type-check and test commands, with no additional application scheduler declared there.

**Updated remaining gates:** confirm the legacy AppDeploy scheduler's deployed status; keep its DB path separate from the Pages selector unless explicitly migrated; complete hosted disposable-Turso integration and workflow/rollback testing; and verify production health/bindings before any cutover.
