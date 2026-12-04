# MaseNet D1 and Turso Usage Guardrails

## Purpose

Keep MaseNet within the existing zero-cost database allowances without changing production data, enabling a new database runtime, or adding visitor tracking.

## Current operating boundary

- Cloudflare D1 remains the production source of truth.
- `TURSO_RUNTIME_ENABLED` must remain off until the separate route-level migration and rollback programme is complete.
- The isolated `masenet-test` Turso database is for controlled compatibility tests only.
- Do not point production traffic at the test database or copy production credentials into test configuration.
- Do not add per-visitor, per-session, IP-address, chat-ID, or request-body usage telemetry. Use provider-level aggregate usage reporting instead.

## What caused the recent D1 spike

The 24-hour account analytics snapshot showed approximately 11.8 million D1 rows read, against the Free allowance of 5 million rows read per day. The largest query pattern was a generic table-browser query:

```sql
SELECT *
FROM "telegram_promo_delivery_log"
ORDER BY "campaign_slot", "chat_id"
LIMIT ? OFFSET ?;
```

It ran hundreds of times and returned successive pages of 200 rows. Similar generic `SELECT * ... LIMIT ? OFFSET ?` patterns appeared for other tables. This strongly suggests repeated table browsing/pagination in Cloudflare D1 Studio. It is not evidence that the Telegram promotion dispatcher is sending campaigns; the dispatcher currently returns a paused/skipped response.

## Operating rules for D1 Studio

1. Avoid opening large production tables in the row browser. Do not scroll through pages or repeatedly refresh a large table.
2. Never use the table browser to inspect every row of delivery logs, analytics, diagnostics, or request records.
3. Prefer the MaseNet admin report when it answers the question.
4. If a direct inspection is essential, run one narrowly scoped query with only the required columns, a selective indexed filter, and a small limit. Do not paginate through the full table.
5. Avoid unbounded `SELECT *`, `ORDER BY` over large tables, and large `OFFSET` values.
6. Do not run repeated full-table `COUNT(*)` or `COUNT(DISTINCT ...)` checks as a substitute for a report.
7. Run schema checks, migration checks, and diagnostics only when needed; avoid repeated polling.

## Query design rules for application changes

- Every list endpoint must have a bounded page size (normally 25–50; never return an unbounded table).
- Prefer keyset/cursor pagination over deep `OFFSET` pagination for large datasets.
- Select only columns needed by the response; avoid `SELECT *`.
- Add indexes that match actual `WHERE`, join, and ordering patterns. Verify the query plan before adding an index; indexes also consume storage and add write work.
- Put a bounded time window on historical reports where product requirements allow it.
- Cache public catalogue/config responses at the edge when safe. Never put authenticated or user-specific responses in a shared cache.
- Debounce search and avoid frequent client polling. Presence/heartbeat endpoints should not run more often than required.
- Do not introduce database-backed per-user usage counters or new personal-data retention to measure quota.

## Turso usage rules

Turso Free publishes monthly allowances (including monthly row-read and row-write quotas), rather than a separate daily row cap in its public pricing. Track usage against the current plan's monthly allowance and monitor storage and sync separately. Do not assume a daily reset or treat a monthly average as a hard daily quota.

- Keep test traffic on `masenet-test` only.
- Run the adapter smoke test only when code changes warrant it; it creates and removes a temporary test object.
- Do not run full data-copy, checksum, or schema-rebuild jobs repeatedly.
- Keep production Turso isolated and the runtime flag off until every required route-level test and rollback check passes.

## Monitoring and response thresholds

Use Cloudflare and Turso provider dashboards/aggregate account analytics. Do not persist request-level or visitor-level telemetry in MaseNet.

For the D1 daily read allowance, review usage at roughly:
- 50%: inspect the trend and stop unnecessary dashboard browsing.
- 70%: identify the top query patterns and check whether they come from Studio, an admin report, or a public route.
- 85%: pause nonessential diagnostics and bulk admin reports until the next reset; prioritize only essential app operations.
- 100%: Free-tier queries can fail until the daily reset. Do not attempt to work around this by repeatedly retrying requests.

For Turso, use the same 50% / 70% / 85% review points against the monthly allowance, and separately watch storage and sync.

## Incident checklist

1. Record the provider, database, time window, and aggregate rows-read/written/query figures.
2. Identify the top query shape and execution count.
3. Determine whether it came from D1 Studio, a MaseNet endpoint, a scheduled job, or a migration.
4. Stop repeated full-table browsing or unnecessary polling first.
5. If it is application SQL, reproduce it against the isolated test database, inspect its query plan, then make a narrowly scoped code/index change with tests.
6. Recheck provider analytics after the next representative traffic window.
7. Do not delete production rows, disable maintenance, change database bindings, or enable Turso runtime as a quota workaround.

## Current decision

The observed high-volume query shape is consistent with D1 Studio table browsing. The first corrective action is operational: stop browsing successive pages of large production tables. No application SQL or database schema should be changed solely on the basis of that generic query shape until its source is confirmed.
