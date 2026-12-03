import { json, requireOwner, type Env } from "../auth/_shared";

type SchemaEnv = Env & {
  TURSO_URL?: string;
  TURSO_AUTH_TOKEN?: string;
  MASENET_TEST_TURSO_URL?: string;
  MASENET_TEST_TURSO_AUTH_TOKEN?: string;
  MASENET_TEST_TURSO_RUNTIME_ENABLED?: string;
  MASENET_TEST_SCHEMA_TARGET_ENABLED?: string;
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

// SQLite may format equivalent CREATE statements with different line breaks or
// spaces around punctuation. Normalize those before comparing schema definitions.
const canonicalSql = (sql: string | null | undefined) =>
  (sql || "")
    .replace(/\s+/g, " ")
    .replace(/\s*([(),])\s*/g, "$1")
    .trim()
    .toLowerCase();

const listSchema = async (client: any) => {
  const result = await client.execute(schemaSql);
  return result.rows.map((row: Record<string, unknown>) => ({
    type: String(row.type),
    name: String(row.name),
    sql: row.sql == null ? null : String(row.sql)
  })) as SchemaRow[];
};

const guardedOwnerGate = async (request: Request, env: SchemaEnv) => {
  try {
    return await requireOwner(request, env);
  } catch (error) {
    console.error(
      "MaseNet Turso schema owner authorization failed:",
      error instanceof Error ? error.message : String(error)
    );
    return {
      admin: null,
      response: json({
        ok: false,
        service: "turso-schema-create",
        status: "owner-auth-check-failed",
        note: "Owner authorization could not be completed. No schema or application data was changed."
      }, 503)
    };
  }
};

export const onRequestPost = async ({
  request,
  env
}: {
  request: Request;
  env: SchemaEnv;
}) => {
  const gate = await guardedOwnerGate(request, env);
  if (gate.response) return gate.response;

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

  // This endpoint is deliberately restricted to the isolated test database.
  // It must never fall back to the populated production Turso credentials.
  const testMode = env.MASENET_TEST_SCHEMA_TARGET_ENABLED === "true";
  if (!testMode) {
    return json({
      ok: false,
      status: "test-schema-target-not-enabled",
      note: "No database was contacted. Enable only the schema-specific test-target setting before using this operation."
    }, 403);
  }
  const url = env.MASENET_TEST_TURSO_URL?.trim();
  const authToken = env.MASENET_TEST_TURSO_AUTH_TOKEN?.trim();
  if (!url || !authToken) {
    return json({ ok: false, status: "test-target-not-configured" }, 503);
  }
  let targetHost = "";
  try {
    targetHost = new URL(url).hostname.toLowerCase();
  } catch {
    return json({ ok: false, status: "test-target-url-invalid" }, 503);
  }
  if (!targetHost.includes("masenet-test")) {
    return json({
      ok: false,
      status: "test-target-host-rejected",
      note: "The configured test URL does not identify the isolated masenet-test database. No connection was opened."
    }, 403);
  }

  let client: any = null;
  try {
    // Load the Turso client only for the POST action. The GET diagnostic must not
    // evaluate the libSQL runtime module, which can fail before a handler can catch it.
    const { createClient } = await import("@libsql/client/web");
    client = createClient({ url, authToken });
    const source = await env.DB.prepare(schemaSql).all<SchemaRow>();
    const sourceRows = (source.results || []) as SchemaRow[];
    const tables = sourceRows.filter((row) => row.type === "table" && row.sql);
    const indexes = sourceRows.filter((row) => row.type === "index" && row.sql);

    if (tables.length !== 75 || indexes.length !== 30 ||
        sourceRows.some((row) => !["table", "index"].includes(row.type) || !row.sql)) {
      return json({
        ok: false,
        status: "source-schema-unexpected",
        source: { tables: tables.length, indexes: indexes.length },
        note: "No target changes were made."
      }, 409);
    }

    const existing = await listSchema(client);
    let additiveRepair = false;
    if (existing.length !== 0) {
      const key = (row: SchemaRow) => `${row.type}:${row.name}`;
      const expected = new Map(sourceRows.map((row) => [key(row), row.sql]));
      const actual = new Map(existing.map((row) => [key(row), row.sql]));
      const missing = [...expected.keys()].filter((item) => !actual.has(item));
      const extra = [...actual.keys()].filter((item) => !expected.has(item));
      const changed = [...expected.keys()].filter((item) =>
        actual.has(item) &&
        canonicalSql(expected.get(item)) !== canonicalSql(actual.get(item))
      );
      const supportTableKey = "table:telegram_support_sessions";
      const supportTableSql = "CREATE TABLE telegram_support_sessions (chat_id TEXT PRIMARY KEY, category TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT(datetime('now')))";
      const sourceSupportTable = tables.find((row) => row.name === "telegram_support_sessions");
      const sourceSupportCount = await env.DB.prepare(
        "SELECT COUNT(*) AS row_count FROM telegram_support_sessions"
      ).first<{ row_count: number }>();
      const onlyExpectedMissingTable =
        missing.length === 1 &&
        missing[0] === supportTableKey &&
        extra.length === 0 &&
        changed.length === 0 &&
        sourceSupportTable &&
        canonicalSql(sourceSupportTable.sql) === canonicalSql(supportTableSql) &&
        Number(sourceSupportCount?.row_count || 0) === 0;
      if (!onlyExpectedMissingTable) {
        return json({
          ok: false,
          status: "target-schema-drift",
          target: {
            tables: existing.filter((row) => row.type === "table").length,
            indexes: existing.filter((row) => row.type === "index").length
          },
          differences: { missing, extra, changed },
          note: "No target changes were made. Only the single known, empty telegram_support_sessions table may be added automatically."
        }, 409);
      }
      await client.execute(supportTableSql);
      additiveRepair = true;
    } else {
      const statements = [
        ...tables.map((row) => row.sql as string),
        ...indexes.map((row) => row.sql as string)
      ];
      await client.batch(statements, "write");
    }

    const created = await listSchema(client);
    const expected = new Map(sourceRows.map((row) => [`${row.type}:${row.name}`, row.sql]));
    const actual = new Map(created.map((row) => [`${row.type}:${row.name}`, row.sql]));
    const missing = [...expected.keys()].filter((key) => !actual.has(key));
    const extra = [...actual.keys()].filter((key) => !expected.has(key));
    const changed = [...expected.keys()].filter((key) =>
      actual.has(key) &&
      canonicalSql(expected.get(key)) !== canonicalSql(actual.get(key))
    );

    return json({
      ok: missing.length === 0 && extra.length === 0 && changed.length === 0,
      service: "turso-schema-create",
      status: missing.length || extra.length || changed.length ? "verification-failed" : "schema-created",
      source: { tables: tables.length, indexes: indexes.length },
      target: {
        name: testMode ? "isolated-test-database" : "configured-turso-database",
        tables: created.filter((row) => row.type === "table").length,
        indexes: created.filter((row) => row.type === "index").length
      },
      differences: { missing, extra, changed },
      recordsCopied: false,
      additiveRepair,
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
    client?.close();
  }
};


export const onRequestGet = async ({
  request,
  env
}: {
  request: Request;
  env: SchemaEnv;
}) => {
  const gate = await guardedOwnerGate(request, env);
  if (gate.response) return gate.response;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>MaseNet · Turso schema setup</title>
<style>
:root{color-scheme:dark;font-family:Inter,system-ui,sans-serif;background:#080a09;color:#f4f0e8}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;box-sizing:border-box}
main{width:min(100%,520px);padding:28px;border:1px solid #39372f;border-radius:22px;background:#111310}
h1{font-size:23px;margin:0 0 12px}p{color:#bdb9af;line-height:1.55}
button{width:100%;padding:15px;border:0;border-radius:12px;background:#d8c18a;color:#15130f;font-weight:700;font-size:16px}
button:disabled{opacity:.55}pre{white-space:pre-wrap;overflow-wrap:anywhere;color:#d8c18a}
small{color:#aaa}
</style>
</head>
<body><main>
<h1>MaseNet · Prepare Turso database</h1>
<p>This creates the empty database structure only: 75 tables and 30 indexes, copied from the live D1 schema.</p>
<p><strong>No application records will be copied or deleted.</strong> D1 remains MaseNet's active database. An existing target is accepted only when its schema exactly matches except for the single known, empty telegram_support_sessions table; any other difference is refused.</p>
<button id="create">Create empty Turso schema</button>
<p id="status" role="status">Only continue if you are signed in as the MaseNet owner.</p>
<pre id="result"></pre>
<small>This action is protected by owner authentication and a server-side empty-target check.</small>
</main>
<script>
const button=document.getElementById("create");
button.addEventListener("click",async()=>{
 if(!confirm("Create 75 tables and 30 indexes in the empty Turso database? No application records will be copied."))return;
 button.disabled=true;
 document.getElementById("status").textContent="Creating and verifying schema…";
 try{
  const response=await fetch(location.pathname,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({confirm:"CREATE_MASENET_TURSO_SCHEMA"})});
  const data=await response.json();
  document.getElementById("result").textContent=JSON.stringify(data,null,2);
  document.getElementById("status").textContent=response.ok&&data.status==="schema-created"?"Schema created and verified.":"The operation did not complete successfully. Do not retry until the result is reviewed.";
 }catch(error){document.getElementById("status").textContent="Request failed. Do not retry until the target schema is checked.";document.getElementById("result").textContent=String(error)}
});
</script></body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
};
