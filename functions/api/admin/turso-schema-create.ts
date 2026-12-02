import { createClient } from "@libsql/client/web";
import { json, requireOwner, type Env } from "../auth/_shared";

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
    AND name <> '_cf_KV'
  ) OR (
    type = 'index'
    AND sql IS NOT NULL
  )
  ORDER BY type, name
`;

const listSchema = async (client: ReturnType<typeof createClient>) => {
  const result = await client.execute(schemaSql);
  return result.rows.map((row) => ({
    type: String(row.type),
    name: String(row.name),
    sql: row.sql == null ? null : String(row.sql)
  })) as SchemaRow[];
};

export const onRequestPost = async ({
  request,
  env
}: {
  request: Request;
  env: SchemaEnv;
}) => {
  const gate = await requireOwner(request, env);
  if (gate.response) return gate;

  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) {
    return json({ ok: false, status: "origin-rejected" }, 403);
  }

  let confirmation = "";
  try {
    const body = await request.json() as { confirm?: string };
    confirmation = typeof body.confirm === "string" ? body.confirm : "";
  } catch {
    return json({ ok: false, status: "invalid-json" }, 400);
  }

  if (confirmation !== "CREATE_MASENET_TURSO_SCHEMA") {
    return json({
      ok: false,
      status: "confirmation-required",
      required: "CREATE_MASENET_TURSO_SCHEMA",
      note: "This operation creates schema objects only. It does not copy or modify application records."
    }, 400);
  }

  const url = env.TURSO_URL?.trim();
  const authToken = env.TURSO_AUTH_TOKEN?.trim();
  if (!url || !authToken) {
    return json({ ok: false, status: "not-configured" }, 503);
  }

  const client = createClient({ url, authToken });
  try {
    const source = await env.DB.prepare(schemaSql).all<SchemaRow>();
    const sourceRows = (source.results || []) as SchemaRow[];
    const tables = sourceRows.filter((row) => row.type === "table" && row.sql);
    const indexes = sourceRows.filter((row) => row.type === "index" && row.sql);

    if (tables.length !== 74 || indexes.length !== 30 ||
        sourceRows.some((row) => !["table", "index"].includes(row.type) || !row.sql)) {
      return json({
        ok: false,
        status: "source-schema-unexpected",
        source: { tables: tables.length, indexes: indexes.length },
        note: "No target changes were made."
      }, 409);
    }

    const existing = await listSchema(client);
    if (existing.length !== 0) {
      return json({
        ok: false,
        status: "target-not-empty",
        target: {
          tables: existing.filter((row) => row.type === "table").length,
          indexes: existing.filter((row) => row.type === "index").length
        },
        note: "Refusing to modify a non-empty Turso database."
      }, 409);
    }

    const statements = [
      ...tables.map((row) => row.sql as string),
      ...indexes.map((row) => row.sql as string)
    ];

    await client.batch(statements, "write");

    const created = await listSchema(client);
    const expected = new Map(sourceRows.map((row) => [`${row.type}:${row.name}`, row.sql]));
    const actual = new Map(created.map((row) => [`${row.type}:${row.name}`, row.sql]));
    const missing = [...expected.keys()].filter((key) => !actual.has(key));
    const extra = [...actual.keys()].filter((key) => !expected.has(key));
    const changed = [...expected.keys()].filter((key) =>
      actual.has(key) &&
      (expected.get(key) || "").replace(/\\s+/g, " ").trim().toLowerCase() !==
      (actual.get(key) || "").replace(/\\s+/g, " ").trim().toLowerCase()
    );

    return json({
      ok: missing.length === 0 && extra.length === 0 && changed.length === 0,
      service: "turso-schema-create",
      status: missing.length || extra.length || changed.length ? "verification-failed" : "schema-created",
      source: { tables: tables.length, indexes: indexes.length },
      target: {
        tables: created.filter((row) => row.type === "table").length,
        indexes: created.filter((row) => row.type === "index").length
      },
      differences: { missing, extra, changed },
      recordsCopied: false,
      note: "Only DDL was applied. No application records were read or copied. D1 remains the active application database."
    });
  } catch {
    console.error("MaseNet guarded Turso schema creation failed.");
    return json({
      ok: false,
      service: "turso-schema-create",
      status: "creation-failed",
      note: "The operation may have stopped before completion. Do not retry until the target schema is checked."
    }, 503);
  } finally {
    client.close();
  }
};
