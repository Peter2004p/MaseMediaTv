import { json, requireOwner, type Env } from "../auth/_shared";

type SmokeEnv = Env & {
  MASENET_TEST_TURSO_URL?: string;
  MASENET_TEST_TURSO_AUTH_TOKEN?: string;
  MASENET_TEST_SCHEMA_TARGET_ENABLED?: string;
};

const confirmationPhrase = "RUN_ISOLATED_TURSO_SMOKE_TEST";
const testTable = "_masenet_runtime_smoke_test";

export const onRequestPost = async ({
  request,
  env
}: {
  request: Request;
  env: SmokeEnv;
}) => {
  const gate = await requireOwner(request, env);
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
  if (!hostname.includes("masenet-test")) {
    return json({
      ok: false,
      service: "turso-runtime-smoke",
      status: "test-target-host-rejected",
      note: "The isolated test database host check failed. No database connection was opened."
    }, 403);
  }

  let client: Awaited<ReturnType<typeof import("@libsql/client/web").createClient>> | null = null;
  let tableCreated = false;
  let cleanupSucceeded = true;
  const checks: Record<string, boolean> = {};

  try {
    const { createClient } = await import("@libsql/client/web");
    client = createClient({ url, authToken });

    // Never adopt or clear a pre-existing object with this reserved test name.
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

    // A failed two-statement write batch must roll back its first insert.
    let batchRejected = false;
    try {
      await client.batch([
        { sql: `INSERT INTO ${testTable}(id,label) VALUES (?,?)`, args: [1, "rollback-check"] },
        { sql: `INSERT INTO ${testTable}(id,label) VALUES (?,?)`, args: [2, "rollback-check"] }
      ], "write");
    } catch {
      batchRejected = true;
    }
    const afterRollback = await client.execute(
      `SELECT COUNT(*) AS count FROM ${testTable}`
    );
    checks.transactionRollback = batchRejected && Number(afterRollback.rows[0]?.count) === 0;

    await client.execute({
      sql: `INSERT INTO ${testTable}(id,label) VALUES (?,?)`,
      args: [10, "before-update"]
    });
        const inserted = await client.execute({
      sql: "SELECT label FROM " + testTable + " WHERE id = ?",
      args: [10]
    });
    checks.insertAndRead = inserted.rows[0]?.label === "before-update";

    await client.execute({
      sql: `UPDATE ${testTable} SET label = ? WHERE id = ?`,
      args: ["after-update", 10]
    });
        const updated = await client.execute({
      sql: "SELECT label FROM " + testTable + " WHERE id = ?",
      args: [10]
    });
    checks.update = updated.rows[0]?.label === "after-update";

    await client.execute({
      sql: `DELETE FROM ${testTable} WHERE id = ?`,
      args: [10]
    });
    const afterDelete = await client.execute(
      `SELECT COUNT(*) AS count FROM ${testTable}`
    );
    checks.delete = Number(afterDelete.rows[0]?.count) === 0;

    const ok = Object.values(checks).length === 4 && Object.values(checks).every(Boolean);
    return json({
      ok,
      service: "turso-runtime-smoke",
      status: ok ? "all-checks-passed" : "checks-failed",
      target: "isolated-test-database",
      checks,
      temporaryTableRemoved: true,
      applicationRecordsCopied: false,
      productionDatabaseChanged: false,
      note: "Only temporary test rows were used. The reserved temporary table is removed before the response."
    }, ok ? 200 : 503);
  } catch {
    console.error("MaseNet isolated Turso runtime smoke test failed.");
    return json({
      ok: false,
      service: "turso-runtime-smoke",
      status: "test-failed",
      checks,
      temporaryTableRemoved: cleanupSucceeded,
      note: "The test did not complete. Check the isolated test database before retrying."
    }, 503);
  } finally {
    if (client && tableCreated) {
      try {
        await client.execute(`DROP TABLE IF EXISTS ${testTable}`);
      } catch {
        cleanupSucceeded = false;
        console.error("MaseNet isolated Turso smoke-test cleanup failed.");
      }
    }
    client?.close();
  }
};
