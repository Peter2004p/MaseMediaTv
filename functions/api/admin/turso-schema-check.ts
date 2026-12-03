import { createClient } from "@libsql/client/web";
import { json, requireAdmin, type Env } from "../auth/_shared";

type SchemaEnv = Env & {
  TURSO_URL?: string;
  TURSO_AUTH_TOKEN?: string;
};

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

const normalizeSql = (value: string | null) =>
  (value || "").replace(/\s+/g, " ").trim().toLowerCase();

export const onRequestGet = async ({
  request,
  env
}: {
  request: Request;
  env: SchemaEnv;
}) => {
  const gate = await requireAdmin(request, env);
  if (gate.response) return gate;

  const url = env.TURSO_URL?.trim();
  const authToken = env.TURSO_AUTH_TOKEN?.trim();
  if (!url || !authToken) {
    return json({
      ok: false,
      service: "turso-schema-check",
      status: "not-configured"
    }, 503);
  }

  const client = createClient({ url, authToken });
  try {
    const [d1Result, tursoResult] = await Promise.all([
      env.DB.prepare(schemaSql).all<SchemaRow>(),
      client.execute(schemaSql)
    ]);

    const d1Rows = (d1Result.results || []) as SchemaRow[];
    const tursoRows = tursoResult.rows.map((row) => ({
      type: String(row.type),
      name: String(row.name),
      sql: row.sql == null ? null : String(row.sql)
    })) as SchemaRow[];

    const key = (row: SchemaRow) => `${row.type}:${row.name}`;
    const d1ByKey = new Map(d1Rows.map((row) => [key(row), row]));
    const tursoByKey = new Map(tursoRows.map((row) => [key(row), row]));

    const missingInTurso = [...d1ByKey.keys()]
      .filter((item) => !tursoByKey.has(item))
      .sort();
    const extraInTurso = [...tursoByKey.keys()]
      .filter((item) => !d1ByKey.has(item))
      .sort();
    const definitionDifferences = [...d1ByKey.keys()]
      .filter((item) => {
        const target = tursoByKey.get(item);
        return target && normalizeSql(d1ByKey.get(item)?.sql || "") !== normalizeSql(target.sql);
      })
      .sort();

    const d1Tables = d1Rows.filter((row) => row.type === "table").length;
    const tursoTables = tursoRows.filter((row) => row.type === "table").length;
    const d1Indexes = d1Rows.filter((row) => row.type === "index").length;
    const tursoIndexes = tursoRows.filter((row) => row.type === "index").length;

    return json({
      ok: true,
      service: "turso-schema-check",
      status: missingInTurso.length || extraInTurso.length || definitionDifferences.length
        ? "schema-differs"
        : "schema-matches",
      readOnly: true,
      checkedAt: new Date().toISOString(),
      d1: { tables: d1Tables, indexes: d1Indexes },
      turso: { tables: tursoTables, indexes: tursoIndexes },
      differences: {
        missingInTurso,
        extraInTurso,
        definitionDifferences
      },
      note: "Schema metadata only. No records were read, created, updated, or deleted."
    });
  } catch {
    console.error("MaseNet read-only D1/Turso schema comparison failed.");
    return json({
      ok: false,
      service: "turso-schema-check",
      status: "check-failed",
      message: "The read-only schema comparison could not be completed."
    }, 503);
  } finally {
    client.close();
  }
};
