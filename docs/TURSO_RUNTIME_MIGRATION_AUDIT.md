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
