# MaseNet Privacy-First, No-Persistent-User-Data Plan

Status: design and implementation gate. This document does not authorize a production data wipe or runtime cutover by itself.

## Product requirement

MaseNet should not persist personal data about viewers in any MaseNet-controlled database or durable storage. The public catalogue and externally sourced playback links must continue to work without viewer accounts.

This is distinct from a promise that external providers (including Telegram, Google, Cloudflare, hosting providers, or upstream media sources) retain no data. MaseNet cannot control those providers' independent records.

## Non-negotiable safety gates

- Do not enable TURSO_RUNTIME_ENABLED; D1 remains the production source until a separately approved migration.
- Do not delete or truncate production D1, the isolated Turso test copy, or any other data until replacement routes are deployed, tested, backups/retention obligations are reviewed, and a deletion plan is verified.
- Do not copy personal data into Turso as part of this redesign.
- Do not store viewer identifiers in cookies, local durable storage, analytics tables, logs, or support records.
- Keep admin access secure. Replace database-backed admin identity/session rows with short-lived, signed, secret-backed admin authorization before removing those tables. Never expose admin credentials or secrets to the browser.
- Preserve catalogue titles, posters, descriptions, stream/download URLs, subtitles, admin-managed catalogue content, and essential non-personal site configuration.
- Preserve the existing playback engine and Telegram Mini App routes unless a route specifically depends on persistent viewer identity.

## Data classification and target behavior

| Current data area | Privacy concern | Target |
|---|---|---|
| site_users, site_user_sessions | Email, name, picture, provider, session | Remove viewer account sign-in and durable viewer sessions |
| user_profiles, profile_*, user_library_state, user_title_preferences, user_player_preferences | Profiles, preferences, saved state | Remove persistence; player settings remain in-memory for the current visit only |
| title_user_events, user_notifications, premiere reminders/delivery keyed by user | Viewing activity and user-linked notifications | Remove user-level tracking; use non-identifying catalogue-wide counts only where genuinely needed |
| analytics_events, analytics_presence | Browser session identifiers, routes, item activity | Replace with coarse aggregate counters without cookies, IPs, raw queries, or per-visitor rows |
| telegram_subscribers, telegram_access_*, telegram_ai_memory, telegram_support_*, telegram_missing_searches requester fields | Telegram IDs, names, usernames, messages, support history | Make bot responses stateless; no subscriber registry, conversation memory, or requester identity persistence |
| reel_comments, reel_likes, title_discussion_comments, title_reviews, reports, reactions, YouTube comments | User-generated content and identity links | Disable or redesign as non-account features only if no personal data is retained; do not silently keep old records |
| watch_party_*, profile_unlocks, rate-limit rows keyed by user/chat | User identifiers and activity | Disable persistent identity-based features; use short-lived non-identifying abuse controls only if necessary |
| admins, admin_sessions, admin_roles, OAuth states | Operator identity/session data | Keep admin functions, but migrate authentication to secret-backed, short-lived signed authorization; no personal identity rows in viewer DB |
| Catalogue, media-vault configuration, stream-manager catalogue metadata, site settings | Primarily operational/content data | Retain after checking each field for embedded personal data or credentials |

## Implementation phases

### Phase 1 — Inventory and route map
- Trace every API, frontend component, bot workflow, cron, and Worker that reads/writes the tables above.
- Identify all cookies, local storage keys, request headers, logging statements, analytics SDKs, and third-party data transfers.
- Identify user-facing features that must be removed or changed because they require persistent identity.
- Identify database quotas and actual daily-limit source separately; data minimization does not itself reduce HTTP request quotas.

### Phase 2 — Build privacy-safe replacements
- Remove viewer account/profile flows and dependent UI.
- Remove persistent viewer activity, saved lists, personal notifications, and user-specific recommendations.
- Replace analytics with aggregate-only counters and no visitor cookie/session key.
- Make Telegram AI/support stateless and do not retain user messages or requester identifiers in D1/Turso.
- Preserve bot functionality that can work without subscriber tracking or identity storage.
- Replace database-backed admin sessions with short-lived signed authorization backed by Cloudflare secrets; test expiry, revocation/rotation, CSRF protection, and owner-only authorization.
- Ensure logs redact request bodies, cookies, tokens, chat IDs, emails, IPs, and media delivery identifiers.

### Phase 3 — Verification
- Add automated tests that fail if viewer identifiers are written to persistent storage.
- Test catalogue browsing, search, playback, subtitles, downloads, Telegram Mini App, bot help, admin catalogue management, and maintenance behavior.
- Inspect D1/Turso schemas and runtime queries for residual personal-data writes.
- Verify no viewer identifiers are emitted in cookies, analytics, logs, or third-party calls initiated by MaseNet.
- Measure Cloudflare and database usage before/after. Determine whether the reported daily limit is Workers requests, D1 rows read/written, CPU, bandwidth, Telegram, or another service.

### Phase 4 — Data deletion (separate controlled operation)
- Inventory exact tables/columns and distinguish personal records from catalogue/admin content.
- Check legal, security, abuse-prevention, and operational retention requirements.
- Take a restricted backup only if required for rollback/compliance; define its deletion date and access controls. A backup still contains personal data and must not be treated as already erased.
- Execute reviewed, table-scoped deletion against the intended database(s), not broad DROP TABLE or DELETE statements.
- Verify row counts and sample scans show no personal data remains; record only aggregate deletion evidence.
- Purge or expire relevant backups and provider-held copies where supported.
- Do not delete the 67,739-row test copy until its purpose is ended and the same verification is complete.

## Acceptance criteria

1. No viewer account, profile, session, watch history, saved list, personal notification, comment/review identity, Telegram requester identity, or conversation history is durably stored by MaseNet.
2. No visitor identifier cookie or per-visitor analytics row is created.
3. Public catalogue, external-source playback, and essential admin catalogue management still work.
4. Admin authorization remains secure without database-backed personal identity rows.
5. Production D1 remains authoritative until all tests pass and a separately approved cutover occurs.
6. The exact daily-limit metric is identified and measured independently of this privacy project.

## Current status

- The isolated Turso copy contains application records and must be treated as potentially containing personal data.
- The D1-to-Turso copy and adapter compatibility checks passed previously, but those tests do not establish privacy compliance.
- Production runtime cutover is not authorized.
- No production or test database rows have been deleted as part of this plan.
