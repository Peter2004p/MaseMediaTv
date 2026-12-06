import { withRouteDatabase, type TursoRuntimeEnv } from "../../_shared/turso-runtime.ts";
import { json, requireAdmin, type Env } from "../auth/_shared";

type SchemaEnv = Env & TursoRuntimeEnv;
type SchemaRow = { type: string; name: string; sql: string | null };

const schemaSql = `
  SELECT type, name, sql
  FROM sqlite_master
  WHERE (
    type = 'table'
    AND name NOT LIKE 'sqlite_%'
    AND name NOT IN ('_cf_KV','_masenet_migration_state')
  ) OR (
    type = 'index'
    AND sql IS NOT NULL
  )
  ORDER BY type, name
`;

export const onRequestGet = async ({ request, env }: { request: Request; env: SchemaEnv }) =>
  withRouteDatabase(env, async ({ db }) => {
    const selectedEnv = { ...env, DB: db };
    const gate = await requireAdmin(request, selectedEnv, db);
    if (gate.response) return gate.response;
    try {
      const result = await db.prepare(schemaSql).all<SchemaRow>();
      const rows = result.results || [];
      return json({
        ok: true,
        service: "turso-schema-check",
        status: "turso-schema-inspected",
        source: "turso",
        readOnly: true,
        checkedAt: new Date().toISOString(),
        turso: {
          tables: rows.filter(row => row.type === "table").length,
          indexes: rows.filter(row => row.type === "index").length
        },
        objects: rows.map(row => ({ type: row.type, name: row.name })),
        note: "Turso is the sole application database. D1 comparison is unavailable because the D1 source was removed; this check does not change schema or records."
      });
    } catch {
      return json({ ok: false, service: "turso-schema-check", status: "check-failed", note: "Turso schema inspection failed. No data was changed." }, 503);
    }
  });
