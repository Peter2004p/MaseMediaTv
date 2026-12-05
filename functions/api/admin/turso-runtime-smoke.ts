import { json, requireOwner, type Env } from "../auth/_shared";

type SmokeEnv = Env & {
  MASENET_TEST_TURSO_URL?: string;
  MASENET_TEST_TURSO_AUTH_TOKEN?: string;
  MASENET_TEST_SCHEMA_TARGET_ENABLED?: string;
};

const confirmationPhrase = "RUN_ISOLATED_TURSO_SMOKE_TEST";
const testTable = "_masenet_runtime_smoke_test";

const guardedOwnerGate = async (request: Request, env: SmokeEnv) => {
  try {
    return await requireOwner(request, env);
  } catch (error) {
    console.error(
      "MaseNet isolated Turso smoke-test owner authorization failed:",
      error instanceof Error ? error.message : String(error)
    );
    return {
      admin: null,
      response: json({
        ok: false,
        service: "turso-runtime-smoke",
        status: "owner-auth-check-failed",
        note: "Owner authorization could not be completed. No test database was contacted."
      }, 503)
    };
  }
};

export const onRequestPost = async ({
  request,
  env
}: {
  request: Request;
  env: SmokeEnv;
}) => {
  const gate = await guardedOwnerGate(request, env);
  if (gate.response) return gate.response;

  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) {
    return json({ ok: false, service: "turso-runtime-smoke", status: "origin-rejected" }, 403);
  }

  let confirmation = "";
  try {
    const body = await request.json() as { confirm?: string };
    confirmation = typeof body.confirm === "string" ? body.confirm : "";
  } catch {
    return json({ ok: false, service: "turso-runtime-smoke", status: "invalid-json" }, 400);
  }
  if (confirmation !== confirmationPhrase) {
    return json({
      ok: false,
      service: "turso-runtime-smoke",
      status: "confirmation-required",
      required: confirmationPhrase
    }, 400);
  }

  if (env.MASENET_TEST_SCHEMA_TARGET_ENABLED !== "true") {
    return json({
      ok: false,
      service: "turso-runtime-smoke",
      status: "test-target-not-enabled"
    }, 403);
  }

  const url = env.MASENET_TEST_TURSO_URL?.trim();
  const authToken = env.MASENET_TEST_TURSO_AUTH_TOKEN?.trim();
  if (!url || !authToken) {
    return json({
      ok: false,
      service: "turso-runtime-smoke",
      status: "test-target-not-configured"
    }, 503);
  }

  let hostname = "";
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return json({
      ok: false,
      service: "turso-runtime-smoke",
      status: "test-target-url-invalid"
    }, 503);
  }
  if (!hostname.startsWith("masenet-test") || !hostname.endsWith(".turso.io")) {
    return json({
      ok: false,
      service: "turso-runtime-smoke",
      status: "test-target-host-rejected",
      note: "The configured URL is not a masenet-test Turso host. No test database connection was opened."
    }, 403);
  }

  let client: Awaited<ReturnType<typeof import("@libsql/client/web").createClient>> | null = null;
  let tableCreated = false;
  let cleanupSucceeded = true;
  const checks: Record<string, boolean> = {};
  let status = "test-failed";
  let responseStatus = 503;
  let note = "The test did not complete. Review the isolated test database before retrying.";

  try {
    const { createClient } = await import("@libsql/client/web");
    client = createClient({ url, authToken });

    const existing = await client.execute({
      sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      args: [testTable]
    });
    if (existing.rows.length > 0) {
      return json({
        ok: false,
        service: "turso-runtime-smoke",
        status: "reserved-test-table-already-exists",
        note: "No existing table or records were changed. Review the isolated test database before retrying."
      }, 409);
    }

    await client.execute(
      `CREATE TABLE ${testTable} (id INTEGER PRIMARY KEY, label TEXT NOT NULL UNIQUE)`
    );
    tableCreated = true;

    let batchRejected = false;
    try {
      await client.batch([
        { sql: `INSERT INTO ${testTable}(id,label) VALUES (?,?)`, args: [1, "rollback-check"] },
        { sql: `INSERT INTO ${testTable}(id,label) VALUES (?,?)`, args: [2, "rollback-check"] }
      ], "write");
    } catch {
      batchRejected = true;
    }
    const afterRollback = await client.execute(`SELECT COUNT(*) AS count FROM ${testTable}`);
    checks.transactionRollback = batchRejected && Number(afterRollback.rows[0]?.count) === 0;

    await client.execute({
      sql: `INSERT INTO ${testTable}(id,label) VALUES (?,?)`,
      args: [10, "before-update"]
    });
    const inserted = await client.execute({
      sql: `SELECT label FROM ${testTable} WHERE id = ?`,
      args: [10]
    });
    checks.insertAndRead = inserted.rows[0]?.label === "before-update";

    await client.execute({
      sql: `UPDATE ${testTable} SET label = ? WHERE id = ?`,
      args: ["after-update", 10]
    });
    const updated = await client.execute({
      sql: `SELECT label FROM ${testTable} WHERE id = ?`,
      args: [10]
    });
    checks.update = updated.rows[0]?.label === "after-update";

    await client.execute({
      sql: `DELETE FROM ${testTable} WHERE id = ?`,
      args: [10]
    });
    const afterDelete = await client.execute(`SELECT COUNT(*) AS count FROM ${testTable}`);
    checks.delete = Number(afterDelete.rows[0]?.count) === 0;

    const operationsPassed = Object.values(checks).length === 4 &&
      Object.values(checks).every(Boolean);
    status = operationsPassed ? "operations-passed" : "checks-failed";
    note = operationsPassed
      ? "Read, write, update, delete and rollback checks completed against the isolated test database."
      : "One or more database operation checks failed.";
  } catch (error) {
    console.error(
      "MaseNet isolated Turso runtime smoke test failed:",
      error instanceof Error ? error.message : String(error)
    );
  } finally {
    if (client && tableCreated) {
      try {
        await client.execute(`DROP TABLE IF EXISTS ${testTable}`);
        const remaining = await client.execute({
          sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
          args: [testTable]
        });
        cleanupSucceeded = remaining.rows.length === 0;
        checks.cleanup = cleanupSucceeded;
      } catch (error) {
        cleanupSucceeded = false;
        checks.cleanup = false;
        console.error(
          "MaseNet isolated Turso smoke-test cleanup failed:",
          error instanceof Error ? error.message : String(error)
        );
      }
    }
    client?.close();
  }

  const ok = status === "operations-passed" && cleanupSucceeded;
  if (!cleanupSucceeded) {
    status = "cleanup-failed";
    note = "The temporary test table could not be confirmed removed. Inspect the isolated test database before retrying.";
  } else if (ok) {
    status = "all-checks-passed";
    responseStatus = 200;
  }

  return json({
    ok,
    service: "turso-runtime-smoke",
    status,
    target: "isolated-test-database",
    checks,
    temporaryTableRemoved: cleanupSucceeded,
    applicationRecordsCopied: false,
    productionDatabaseChanged: false,
    note
  }, responseStatus);
};


export const onRequestGet = async ({
  request,
  env
}: {
  request: Request;
  env: SmokeEnv;
}) => {
  const gate = await guardedOwnerGate(request, env);
  if (gate.response) return gate.response;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>MaseNet · Turso runtime test</title>
<style>
:root{color-scheme:dark;font-family:Inter,system-ui,sans-serif;background:#080a09;color:#f4f0e8}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;box-sizing:border-box}
main{width:min(100%,560px);padding:28px;border:1px solid #39372f;border-radius:22px;background:#111310}
h1{font-size:23px;margin:0 0 12px}
p{color:#bdb9af;line-height:1.55}
button{width:100%;padding:15px;border:0;border-radius:12px;background:#d8c18a;color:#15130f;font-weight:700;font-size:16px}
button:disabled{opacity:.55}
pre{white-space:pre-wrap;overflow-wrap:anywhere;color:#d8c18a}
small{color:#aaa}
</style>
</head>
<body><main>
<h1>MaseNet · Isolated Turso runtime test</h1>
<p>This checks basic reads, writes, updates, deletes and transaction rollback against the isolated <strong>masenet-test</strong> database only.</p>
<p><strong>No MaseNet application records are copied.</strong> The test creates a temporary table, runs test operations, and verifies that the table is removed. Production remains on D1.</p>
<button id="run">Run isolated database test</button>
<p id="status" role="status">Only continue if you are signed in as the MaseNet owner.</p>
<pre id="result"></pre>
<small>Owner authentication, test-target flag, and test-database hostname checks are enforced server-side.</small>
</main>
<script>
const button=document.getElementById("run");
button.addEventListener("click",async()=>{
 if(!confirm("Run read/write/update/delete and rollback tests on the isolated masenet-test database? No application records will be copied."))return;
 button.disabled=true;
 document.getElementById("status").textContent="Running isolated database checks…";
 try{
  const response=await fetch(location.pathname,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({confirm:"RUN_ISOLATED_TURSO_SMOKE_TEST"})});
  const data=await response.json();
  document.getElementById("result").textContent=JSON.stringify(data,null,2);
  document.getElementById("status").textContent=response.ok&&data.status==="all-checks-passed"?"All isolated database checks passed.":"Test did not pass completely. Review the result before retrying.";
 }catch(error){
  document.getElementById("status").textContent="Request failed. Check the result before retrying.";
  document.getElementById("result").textContent=String(error);
 }
 button.disabled=false;
});
</script></body></html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
};
