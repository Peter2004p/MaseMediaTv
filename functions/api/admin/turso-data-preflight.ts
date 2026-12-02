import { createClient } from "@libsql/client/web";
import { cookie, json, ownerEmail, sha256, type Env } from "../auth/_shared";

type PreflightEnv = Env & { TURSO_URL?: string; TURSO_AUTH_TOKEN?: string; ADMIN_EMAIL?: string };
type TableRow = { name: string };
type CountRow = { table: string; d1: number; turso: number; difference: number };
const quoteIdentifier = (value: string) => `"${value.replace(/"/g, '""')}"`;

async function mapLimit<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const output = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      output[index] = await work(items[index]);
    }
  });
  await Promise.all(workers);
  return output;
}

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

  const url = env.TURSO_URL?.trim();
  const authToken = env.TURSO_AUTH_TOKEN?.trim();
  if (!url || !authToken) return json({ ok: false, service: "turso-data-preflight", status: "not-configured" }, 503);

  const client = createClient({ url, authToken });
  let stage = "connect-and-list-tables";
  try {
    const [d1TablesResult, tursoTablesResult] = await Promise.all([
      env.DB.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> '_cf_KV' ORDER BY name`).all<TableRow>(),
      client.execute(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> '_cf_KV' ORDER BY name`)
    ]);
    const d1Names = (d1TablesResult.results || []).map(row => row.name).sort();
    const tursoNames = tursoTablesResult.rows.map(row => String(row.name)).sort();
    const missingInTurso = d1Names.filter(name => !tursoNames.includes(name));
    const extraInTurso = tursoNames.filter(name => !d1Names.includes(name));
    if (missingInTurso.length || extraInTurso.length || d1Names.length !== 74) {
      return json({ ok: false, service: "turso-data-preflight", status: "schema-not-ready", d1Tables: d1Names.length, tursoTables: tursoNames.length, missingInTurso, extraInTurso, note: "No application records were read or changed. Resolve schema differences before data migration." }, 409);
    }

    stage = "count-application-rows";
    // Build one bounded UNION ALL statement per database. This avoids 74
    // separate D1/Turso requests, which exceed the Pages Worker subrequest cap.
    const countSql = d1Names.map(table =>
      `SELECT '${table.replace(/'/g, "''")}' AS table_name, COUNT(*) AS row_count FROM ${quoteIdentifier(table)}`
    ).join(" UNION ALL ");
    const [d1CountsResult, tursoCountsResult] = await Promise.all([
      env.DB.prepare(countSql).all<{ table_name: string; row_count: number }>(),
      client.execute(countSql)
    ]);
    const toCountMap = (items: Array<{ table_name: string; row_count: unknown }>) => {
      const counts = new Map<string, number>();
      for (const item of items) {
        const count = Number(item.row_count ?? 0);
        if (!Number.isSafeInteger(count) || count < 0) throw new Error("A table returned an invalid row count.");
        counts.set(item.table_name, count);
      }
      return counts;
    };
    const d1Counts = toCountMap(d1CountsResult.results || []);
    const tursoCounts = toCountMap(tursoCountsResult.rows.map(row => ({
      table_name: String(row.table_name),
      row_count: row.row_count
    })));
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
      ok: true, service: "turso-data-preflight", status: mismatches.length ? "row-counts-differ" : "row-counts-match",
      readOnly: true, checkedAt: new Date().toISOString(), tablesChecked: rows.length,
      totals: { d1: d1Total, turso: tursoTotal, difference: d1Total - tursoTotal },
      mismatchedTables: mismatches.length, tables: rows,
      note: "Counts only. No application row contents were read, created, updated, or deleted. D1 remains the active application database. Counts are a point-in-time baseline; writes during the check can affect comparisons."
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const safeMessage = message.replace(/(libsql:\/\/[^\s]+|https?:\/\/[^\s]+|Bearer\s+\S+)/gi, "[redacted]").slice(0, 240);
    console.error("MaseNet Turso data preflight failed", { stage, name: error instanceof Error ? error.name : "UnknownError", message: safeMessage });
    return json({
      ok: false, service: "turso-data-preflight", status: "preflight-failed", failedStage: stage,
      error: { name: error instanceof Error ? error.name : "UnknownError", message: safeMessage },
      note: "This was a read-only diagnostic. No migration was started and no application records were changed."
    }, 503);
  } finally { client.close(); }
};
