import test from "node:test";
import assert from "node:assert/strict";
import { createClient as createLocalClient } from "@libsql/client";
import { TursoD1Adapter } from "../functions/_shared/turso-d1-adapter.ts";
import { createRouteDatabase, withRouteDatabase } from "../functions/_shared/turso-runtime.ts";

function fakeClient({ executeResults = [], batchResults = [] } = {}) {
  const calls = { execute: [], batch: [], closed: false };
  return {
    calls,
    execute: async (statement) => {
      calls.execute.push(statement);
      if (!executeResults.length) throw new Error("Unexpected execute call");
      const next = executeResults.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    batch: async (statements, mode) => {
      calls.batch.push({ statements, mode });
      if (!batchResults.length) throw new Error("Unexpected batch call");
      const next = batchResults.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    close: () => { calls.closed = true; }
  };
}
const result = (rows = [], rowsAffected = 0, lastInsertRowid = undefined) => ({
  rows, rowsAffected, lastInsertRowid
});

test("connect rejects missing credentials before creating a client", () => {
  let called = false;
  assert.throws(() => TursoD1Adapter.connect({ url: " ", authToken: "x" }, () => {
    called = true;
    return {};
  }), /required/);
  assert.equal(called, false);
});

test("all returns rows and D1-shaped metadata", async () => {
  const client = fakeClient({ executeResults: [result([{ id: "a" }], 0)] });
  const db = TursoD1Adapter.connect({ url: "libsql://example", authToken: "token" }, () => client);
  const response = await db.prepare("SELECT id FROM titles WHERE id=?").bind("a").all();
  assert.deepEqual(response.results, [{ id: "a" }]);
  assert.equal(response.success, true);
  assert.equal(response.meta.served_by, "turso");
  assert.equal(response.meta.changes, 0);
  assert.deepEqual(client.calls.execute[0].args, ["a"]);
});

test("first returns null for empty rows and supports a selected column", async () => {
  const client = fakeClient({ executeResults: [result([]), result([{ total: 7 }])] });
  const db = TursoD1Adapter.connect({ url: "libsql://example", authToken: "token" }, () => client);
  assert.equal(await db.prepare("SELECT id FROM titles").first(), null);
  assert.equal(await db.prepare("SELECT COUNT(*) AS total").first("total"), 7);
});

test("first reads rows returned by INSERT RETURNING", async () => {
  const client = fakeClient({ executeResults: [result([{ id: 73 }], 1, 73n)] });
  const db = TursoD1Adapter.connect({ url: "libsql://example", authToken: "token" }, () => client);
  const row = await db.prepare("INSERT OR IGNORE INTO support_escalations(issue_hash) VALUES (?) RETURNING id").bind("hash").first();
  assert.deepEqual(row, { id: 73 });
  assert.equal(client.calls.execute[0].sql.includes("RETURNING id"), true);
});

test("first returns null when a requested column is absent", async () => {
  const client = fakeClient({ executeResults: [result([{ other: "value" }])] });
  const db = TursoD1Adapter.connect({ url: "libsql://example", authToken: "token" }, () => client);
  assert.equal(await db.prepare("SELECT other FROM example").first("missing"), null);
});

test("run maps affected rows and insert row id", async () => {
  const client = fakeClient({ executeResults: [result([], 1, 42n)] });
  const db = TursoD1Adapter.connect({ url: "libsql://example", authToken: "token" }, () => client);
  const response = await db.prepare("INSERT INTO titles(id) VALUES (?)").bind("x").run();
  assert.equal(response.meta.changes, 1);
  assert.equal(response.meta.last_row_id, 42);
});

test("batch preserves statement order and requests transactional write mode", async () => {
  const client = fakeClient({ batchResults: [[result([], 1), result([], 1)]] });
  const db = TursoD1Adapter.connect({ url: "libsql://example", authToken: "token" }, () => client);
  const response = await db.batch([
    db.prepare("UPDATE titles SET name=? WHERE id=?").bind("A", "1"),
    db.prepare("DELETE FROM titles WHERE id=?").bind("2")
  ]);
  assert.equal(response.length, 2);
  assert.equal(client.calls.batch[0].mode, "write");
  assert.deepEqual(client.calls.batch[0].statements.map(x => x.args), [["A", "1"], ["2"]]);
});

test("empty batch makes no remote call", async () => {
  const client = fakeClient();
  const db = TursoD1Adapter.connect({ url: "libsql://example", authToken: "token" }, () => client);
  assert.deepEqual(await db.batch([]), []);
  assert.equal(client.calls.batch.length, 0);
});

test("exec returns affected-row count and close closes the client", async () => {
  const client = fakeClient({ executeResults: [result([], 3)] });
  const db = TursoD1Adapter.connect({ url: "libsql://example", authToken: "token" }, () => client);
  assert.deepEqual(await db.exec("DELETE FROM titles"), { count: 1, duration: 0 });
  assert.deepEqual(await db.exec("   "), { count: 0, duration: 0 });
  db.close();
  assert.equal(client.calls.closed, true);
});

test("bind normalizes booleans to SQLite integers", async () => {
  const client = fakeClient({ executeResults: [result([], 1)] });
  const db = TursoD1Adapter.connect({ url: "libsql://example", authToken: "token" }, () => client);
  await db.prepare("UPDATE profiles SET is_kids=? WHERE id=?").bind(true, "p1").run();
  assert.deepEqual(client.calls.execute[0].args, [1, "p1"]);
});

test("bind accepts ArrayBuffer views and forwards their exact bytes", async () => {
  const client = fakeClient({ executeResults: [result([], 1)] });
  const db = TursoD1Adapter.connect({ url: "libsql://example", authToken: "token" }, () => client);
  const bytes = new Uint8Array([9, 4, 7, 2]);
  await db.prepare("INSERT INTO blobs(payload) VALUES (?)").bind(new DataView(bytes.buffer, 1, 2)).run();
  assert.deepEqual([...client.calls.execute[0].args[0]], [4, 7]);
});

test("binary result values are normalized to D1 ArrayBuffer shape", async () => {
  const backing = new Uint8Array([99, 17, 34, 51, 68, 99]);
  const client = fakeClient({ executeResults: [result([{ payload: backing.subarray(1, 5) }])] });
  const db = TursoD1Adapter.connect({ url: "libsql://example", authToken: "token" }, () => client);
  const row = await db.prepare("SELECT payload FROM blobs").first();
  assert.equal(row.payload instanceof ArrayBuffer, true);
  assert.deepEqual([...new Uint8Array(row.payload)], [17, 34, 51, 68]);
});

test("bind rejects unsupported values instead of forwarding invalid SQL arguments", () => {
  const client = fakeClient();
  const db = TursoD1Adapter.connect({ url: "libsql://example", authToken: "token" }, () => client);
  assert.throws(() => db.prepare("SELECT ?").bind(new Date()), /Unsupported SQL binding value/);
  assert.equal(client.calls.execute.length, 0);
});

test("client errors propagate to callers", async () => {
  const client = fakeClient({ executeResults: [new Error("remote database unavailable")] });
  const db = TursoD1Adapter.connect({ url: "libsql://example", authToken: "token" }, () => client);
  await assert.rejects(db.prepare("SELECT 1").first(), /remote database unavailable/);
});

test("local libsql integration: RETURNING works and failed batches roll back", async () => {
  const db = TursoD1Adapter.connect(
    { url: "file::memory:", authToken: "local-test-token" },
    () => createLocalClient({ url: "file::memory:" })
  );
  try {
    await db.exec("CREATE TABLE integration_items (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL UNIQUE)");
    const inserted = await db.prepare("INSERT INTO integration_items(label) VALUES (?) RETURNING id")
      .bind("first").first();
    assert.equal(Number(inserted.id), 1);

    await assert.rejects(
      db.batch([
        db.prepare("INSERT INTO integration_items(label) VALUES (?)").bind("second"),
        db.prepare("INSERT INTO integration_items(label) VALUES (?)").bind("first")
      ])
    );
    const rows = await db.prepare("SELECT label FROM integration_items ORDER BY id").all();
    assert.deepEqual(rows.results.map(row => row.label), ["first"]);

    await db.exec("CREATE TABLE IF NOT EXISTS analytics_presence (session_key TEXT PRIMARY KEY, route TEXT NOT NULL DEFAULT '/', last_seen TEXT NOT NULL DEFAULT (datetime('now')))");
    await db.prepare("INSERT INTO analytics_presence(session_key,route,last_seen) VALUES(?,?,datetime('now','-20 minutes'))").bind("stale","/old").run();
    await db.prepare("INSERT INTO analytics_presence(session_key,route,last_seen) VALUES(?,?,datetime('now'))").bind("active","/").run();
    await db.prepare("DELETE FROM analytics_presence WHERE last_seen < datetime('now','-10 minutes')").run();
    const presence = await db.prepare("SELECT COUNT(*) AS count FROM analytics_presence WHERE last_seen >= datetime('now','-90 seconds')").first();
    assert.equal(Number(presence.count), 1);
  } finally {
    db.close();
  }
});

test("route database selector keeps D1 as the default and close is harmless", () => {
  const d1 = { marker: "production-d1-binding" };
  const selected = createRouteDatabase({ DB: d1, TURSO_RUNTIME_ENABLED: "false" });
  assert.equal(selected.db, d1);
  assert.equal(selected.source, "d1");
  assert.doesNotThrow(() => selected.close());
});

test("route database selector requires exact opt-in and fails closed on missing Turso credentials", () => {
  const d1 = { marker: "production-d1-binding" };
  assert.equal(createRouteDatabase({ DB: d1, TURSO_RUNTIME_ENABLED: "TRUE" }).source, "d1");
  assert.throws(
    () => createRouteDatabase({ DB: d1, TURSO_RUNTIME_ENABLED: "true" }),
    /required/
  );
});

test("route database selector creates and closes a request-scoped Turso client only when opted in", () => {
  const d1 = { marker: "production-d1-binding" };
  const client = fakeClient();
  const selected = createRouteDatabase(
    { DB: d1, TURSO_RUNTIME_ENABLED: "true", TURSO_URL: "libsql://example", TURSO_AUTH_TOKEN: "token" },
    () => client
  );
  assert.equal(selected.source, "turso");
  assert.notEqual(selected.db, d1);
  selected.close();
  assert.equal(client.calls.closed, true);
});

test("withRouteDatabase always closes a request-scoped client after operation failure", async () => {
  const client = fakeClient();
  const env = { DB: { marker: "d1" }, TURSO_RUNTIME_ENABLED: "true", TURSO_URL: "libsql://example", TURSO_AUTH_TOKEN: "token" };
  await assert.rejects(
    withRouteDatabase(env, async ({ source }) => {
      assert.equal(source, "turso");
      throw new Error("route operation failed");
    }, () => client),
    /route operation failed/
  );
  assert.equal(client.calls.closed, true);
});

test("withRouteDatabase returns the operation result and closes the client", async () => {
  const client = fakeClient();
  const env = { DB: { marker: "d1" }, TURSO_RUNTIME_ENABLED: "true", TURSO_URL: "libsql://example", TURSO_AUTH_TOKEN: "token" };
  const value = await withRouteDatabase(env, async ({ source }) => source, () => client);
  assert.equal(value, "turso");
  assert.equal(client.calls.closed, true);
});

test("schema-only test flags and credentials cannot redirect application routes", () => {
  const d1 = { marker: "production-d1-binding" };
  const selected = createRouteDatabase({
    DB: d1,
    TURSO_RUNTIME_ENABLED: "false",
    MASENET_TEST_SCHEMA_TARGET_ENABLED: "true",
    MASENET_TEST_TURSO_RUNTIME_ENABLED: "true",
    MASENET_TEST_TURSO_URL: "libsql://test-example",
    MASENET_TEST_TURSO_AUTH_TOKEN: "test-token"
  });
  assert.equal(selected.db, d1);
  assert.equal(selected.source, "d1");
  assert.doesNotThrow(() => selected.close());
});
