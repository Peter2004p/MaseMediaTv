import { createClient } from "@libsql/client/web";
import { cookie, json, ownerEmail, sha256, type Env } from "../auth/_shared";

type PreflightEnv = Env & {
  MASENET_TEST_TURSO_URL?: string;
  MASENET_TEST_TURSO_AUTH_TOKEN?: string;
  MASENET_TEST_SCHEMA_TARGET_ENABLED?: string;
};
type TableRow = { name: string };
type CountRow = { table: string; d1: number; turso: number; difference: number };
const quoteIdentifier = (value: string) => `"${value.replace(/"/g, '""')}"`;

export const onRequestGet = async ({ request, env }: { request: Request; env: PreflightEnv }) => {
  const sessionToken = cookie(request, "masetv_session");
  if (!sessionToken) return json({ error: "Owner sign-in required" }, 401);
  const owner = ownerEmail(env);
  const admin = await env.DB.prepare(`
    SELECT a.id FROM admin_sessions s
    JOIN admins a ON a.id=s.admin_id
    JOIN admin_roles r ON lower(r.email)=lower(a.email)
    WHERE s.id_hash=? AND s.expires_at > datetime('now')
      AND lower(a.email)=? AND r.role='owner'
  `).bind(await sha256(sessionToken), owner).first<{ id: string }>();
  if (!admin) return json({ error: "MaseNet owner access required" }, 403);

  // This diagnostic must never use the populated production Turso credentials.
  if (env.MASENET_TEST_SCHEMA_TARGET_ENABLED !== "true") {
    return json({
      ok: false,
      service: "turso-data-preflight",
      status: "test-target-not-enabled",
      note: "No Turso database was contacted. Enable the isolated test target before running this read-only comparison."
    }, 403);
  }

  const url = env.MASENET_TEST_TURSO_URL?.trim();
  const authToken = env.MASENET_TEST_TURSO_AUTH_TOKEN?.trim();
  if (!url || !authToken) {
    return json({ ok: false, service: "turso-data-preflight", status: "test-target-not-configured" }, 503);
  }

  let hostname = "";
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return json({ ok: false, service: "turso-data-preflight", status: "test-target-url-invalid" }, 503);
  }
  if (!hostname.startsWith("masenet-test") || !hostname.endsWith(".turso.io")) {
    return json({
      ok: false,
      service: "turso-data-preflight",
      status: "test-target-host-rejected",
      note: "The configured URL is not an isolated masenet-test Turso host. No database connection was opened."
    }, 403);
  }

  const client = createClient({ url, authToken });
  let stage = "connect-and-list-tables";
  try {
    const [d1TablesResult, tursoTablesResult] = await Promise.all([
      env.DB.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('_cf_KV','_masenet_migration_state') ORDER BY name`).all<TableRow>(),
      client.execute(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('_cf_KV','_masenet_migration_state') ORDER BY name`)
    ]);
    const d1Names = (d1TablesResult.results || []).map(row => row.name).sort();
    const tursoNames = tursoTablesResult.rows.map(row => String(row.name)).sort();
    const missingInTurso = d1Names.filter(name => !tursoNames.includes(name));
    const extraInTurso = tursoNames.filter(name => !d1Names.includes(name));
    if (missingInTurso.length || extraInTurso.length) {
      return json({
        ok: false, service: "turso-data-preflight", status: "schema-not-ready",
        target: "isolated-test-database", d1Tables: d1Names.length, tursoTables: tursoNames.length,
        missingInTurso, extraInTurso,
        note: "No application records were read or changed. Resolve schema differences before any migration planning."
      }, 409);
    }

    stage = "count-application-rows";
    // D1's compound-SELECT limit is lower than the previous batch size.
    // Three tables per statement keeps each UNION small while reducing the
    // number of database subrequests below the Worker invocation limit.
    const batchSize = 3;
    const d1Counts = new Map<string, number>();
    const tursoCounts = new Map<string, number>();
    for (let offset = 0; offset < d1Names.length; offset += batchSize) {
      const batch = d1Names.slice(offset, offset + batchSize);
      const countSql = batch.map(table =>
        `SELECT '${table.replace(/'/g, "''")}' AS table_name, COUNT(*) AS row_count FROM ${quoteIdentifier(table)}`
      ).join(" UNION ALL ");
      const [d1Result, tursoResult] = await Promise.all([
        env.DB.prepare(countSql).all<{ table_name: string; row_count: number }>(),
        client.execute(countSql)
      ]);
      for (const item of d1Result.results || []) {
        const count = Number(item.row_count ?? 0);
        if (!Number.isSafeInteger(count) || count < 0) throw new Error("D1 returned an invalid row count.");
        d1Counts.set(item.table_name, count);
      }
      for (const item of tursoResult.rows) {
        const count = Number(item.row_count ?? 0);
        if (!Number.isSafeInteger(count) || count < 0) throw new Error("Turso returned an invalid row count.");
        tursoCounts.set(String(item.table_name), count);
      }
    }
    const rows: CountRow[] = d1Names.map(table => {
      if (!d1Counts.has(table) || !tursoCounts.has(table)) throw new Error(`A row count was missing for table ${table}.`);
      const d1 = d1Counts.get(table)!;
      const turso = tursoCounts.get(table)!;
      return { table, d1, turso, difference: d1 - turso };
    });
    const d1Total = rows.reduce((sum, row) => sum + row.d1, 0);
    const tursoTotal = rows.reduce((sum, row) => sum + row.turso, 0);
    const mismatches = rows.filter(row => row.difference !== 0);
    return json({
      ok: true, service: "turso-data-preflight",
      status: mismatches.length ? "row-counts-differ" : "row-counts-match",
      target: "isolated-test-database",
      readOnly: true, checkedAt: new Date().toISOString(), tablesChecked: rows.length,
      totals: { d1: d1Total, turso: tursoTotal, difference: d1Total - tursoTotal },
      mismatchedTables: mismatches.length, tables: rows,
      note: "Counts only against the isolated test database. No application row contents were read, created, updated, or deleted. D1 remains the active application database. Counts are a point-in-time baseline; writes during the check can affect comparisons."
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const safeMessage = message.replace(/(libsql:\/\/[^\s]+|https?:\/\/[^\s]+|Bearer\s+\S+)/gi, "[redacted]").slice(0, 240);
    console.error("MaseNet isolated-test Turso data preflight failed", { stage, name: error instanceof Error ? error.name : "UnknownError", message: safeMessage });
    return json({
      ok: false, service: "turso-data-preflight", status: "preflight-failed",
      target: "isolated-test-database", failedStage: stage,
      error: { name: error instanceof Error ? error.name : "UnknownError", message: safeMessage },
      note: "This was a read-only diagnostic against the isolated test target. No migration was started and no application records were changed."
    }, 503);
  } finally { client.close(); }
};
