import { createClient, type InValue } from "@libsql/client/web";
import { json, requireOwner, type Env } from "../auth/_shared";

type MigrationEnv = Env & {
  MASENET_TEST_TURSO_URL?: string;
  MASENET_TEST_TURSO_AUTH_TOKEN?: string;
  MASENET_TEST_SCHEMA_TARGET_ENABLED?: string;
  MASENET_MAINTENANCE_MODE?: string;
};
type TableRow = { name: string };
type ColumnRow = { name: string; pk: number };
type ForeignKeyRow = { id: number; seq: number; table: string; from: string; to: string };
type ForeignKeyDependency = { child: string; parent: string; column: string; parentColumn: string };
type StateRow = { table_name: string; next_offset: number; copied_rows: number; completed: number };
const STATE_TABLE = "_masenet_migration_state";
const PAGE_SIZE = 200;
const quote = (value: string) => '"' + value.replace(/"/g, '""') + '"';
const maintenanceEnabled = (request: Request, env: MigrationEnv) =>
  ["1", "true", "on"].includes((env.MASENET_MAINTENANCE_MODE || "").trim().toLowerCase()) ||
  new URL(request.url).hostname === "masetv-cloudflare-migration.pages.dev";

async function ownerGate(request: Request, env: MigrationEnv) {
  const gate = await requireOwner(request, env);
  return gate.response;
}

async function listTables(env: MigrationEnv) {
  const result = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> '_cf_KV' ORDER BY name"
  ).all<TableRow>();
  return (result.results || []).map((row) => row.name);
}

async function getForeignKeyDependencies(env: MigrationEnv, tables: string[]): Promise<ForeignKeyDependency[]> {
  const results = await Promise.all(tables.map(async (child) => {
    const result = await env.DB.prepare(`PRAGMA foreign_key_list(${quote(child)})`).all<ForeignKeyRow>();
    return (result.results || []).map((row) => ({
      child,
      parent: String(row.table),
      column: String(row.from),
      parentColumn: String(row.to)
    }));
  }));
  return results.flat();
}

async function getState(client: ReturnType<typeof createClient>) {
  const result = await client.execute(
    `SELECT table_name,next_offset,copied_rows,completed FROM ${quote(STATE_TABLE)} ORDER BY table_name`
  );
  return result.rows.map((row) => ({
    table_name: String(row.table_name),
    next_offset: Number(row.next_offset),
    copied_rows: Number(row.copied_rows),
    completed: Number(row.completed)
  })) as StateRow[];
}

async function startMigration(env: MigrationEnv, client: ReturnType<typeof createClient>) {
  const tables = await listTables(env);
  if (!tables.length) return json({ ok: false, status: "source-schema-empty" }, 409);

  const targetTablesResult = await client.execute(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> '_cf_KV' ORDER BY name"
  );
  const targetTables = targetTablesResult.rows.map((row) => String(row.name)).filter((name) => name !== STATE_TABLE).sort();
  if (JSON.stringify(tables) !== JSON.stringify(targetTables)) {
    return json({ ok: false, status: "schema-mismatch", sourceTables: tables.length, targetTables: targetTables.length }, 409);
  }

  const stateExists = await client.execute(
    "SELECT name FROM sqlite_master WHERE type='table' AND name=?"
    , [STATE_TABLE]
  );
  if (stateExists.rows.length) {
    const state = await getState(client);
    return json({ ok: true, status: "already-initialized", tables: state.length, completedTables: state.filter((row) => row.completed === 1).length, copiedRows: state.reduce((sum, row) => sum + row.copied_rows, 0), note: "Existing migration progress found. Resume with Copy next batch; do not initialize again." });
  }

  // Confirm every application table in Turso is empty before creating migration state.
  for (let offset = 0; offset < tables.length; offset += 3) {
    const batch = tables.slice(offset, offset + 3);
    const sql = batch.map((table) =>
      `SELECT '${table.replace(/'/g, "''")}' AS table_name, COUNT(*) AS row_count FROM ${quote(table)}`
    ).join(" UNION ALL ");
    const counts = await client.execute(sql);
    const nonEmpty = counts.rows.filter((row) => Number(row.row_count) !== 0);
    if (nonEmpty.length) {
      return json({ ok: false, status: "target-not-empty", tables: nonEmpty.map((row) => String(row.table_name)), note: "No migration state was created and no application rows were changed." }, 409);
    }
  }

  const initializationStatements = [
    { sql: `CREATE TABLE ${quote(STATE_TABLE)} (table_name TEXT PRIMARY KEY, next_offset INTEGER NOT NULL DEFAULT 0, copied_rows INTEGER NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT (datetime('now')))` },
    ...tables.map((table) => ({
      sql: `INSERT INTO ${quote(STATE_TABLE)} (table_name,next_offset,copied_rows,completed) VALUES (?,0,0,0)`,
      args: [table]
    }))
  ];
  // libSQL batch runs as one atomic transaction and one HTTP request.
  await client.batch(initializationStatements, "write");
  return json({ ok: true, status: "initialized", tables: tables.length, pageSize: PAGE_SIZE, note: "Only migration progress metadata was created. Application rows are still untouched." });
}

async function copyNextBatch(env: MigrationEnv, client: ReturnType<typeof createClient>) {
  const state = await getState(client);
  if (!state.length) return json({ ok: false, status: "not-initialized", note: "Initialize the empty target first." }, 409);
  const dependencies = await getForeignKeyDependencies(env, state.map((row) => row.table_name));
  const completed = new Set(state.filter((row) => row.completed === 1).map((row) => row.table_name));
  const pending = state.filter((row) => row.completed !== 1);
  const current = pending.find((row) =>
    dependencies
      .filter((dependency) => dependency.child === row.table_name)
      .every((dependency) => dependency.parent === row.table_name || completed.has(dependency.parent))
  );
  if (!current && !pending.length) {
    return json({ ok: true, status: "copy-complete", tables: state.length, completedTables: state.length, copiedRows: state.reduce((sum, row) => sum + row.copied_rows, 0) });
  }
  if (!current) {
    const blocked = pending.map((row) => ({
      table: row.table_name,
      waitingFor: dependencies
        .filter((dependency) => dependency.child === row.table_name && dependency.parent !== row.table_name && !completed.has(dependency.parent))
        .map((dependency) => dependency.parent)
    }));
    return json({
      ok: false,
      status: "foreign-key-dependency-cycle",
      completedTables: completed.size,
      pendingTables: pending.length,
      blocked,
      note: "No pending table can be copied without violating a foreign-key dependency. No records were changed by this diagnostic."
    }, 409);
  }

  const table = current.table_name;
  const selfReferencing = dependencies.some((dependency) => dependency.child === table && dependency.parent === table);
  const columnsResult = await env.DB.prepare(`PRAGMA table_info(${quote(table)})`).all<ColumnRow>();
  const columns = columnsResult.results || [];
  if (!columns.length) throw new Error(`Source table metadata unavailable for ${table}.`);
  const primaryKey = columns.filter((column) => Number(column.pk) > 0).sort((a, b) => a.pk - b.pk);
  if (!primaryKey.length) throw new Error(`Refusing to copy table without a primary key: ${table}.`);
  const names = columns.map((column) => column.name);
  const orderBy = primaryKey.map((column) => quote(column.name)).join(",");
  const source = await env.DB.prepare(
    `SELECT * FROM ${quote(table)} ORDER BY ${orderBy} LIMIT ? OFFSET ?`
  ).bind(PAGE_SIZE, current.next_offset).all<Record<string, unknown>>();
  const rows = source.results || [];
  try {
    const statements: { sql: string; args?: InValue[] }[] = [];
    if (selfReferencing) {
      statements.push({ sql: "PRAGMA defer_foreign_keys = ON" });
    }
    if (rows.length) {
      const placeholders = names.map(() => "?").join(",");
      const insertSql = `INSERT INTO ${quote(table)} (${names.map(quote).join(",")}) VALUES (${placeholders})`;
      for (const row of rows) {
        const args = names.map((name) => {
          const value = row[name];
          if (value === undefined) return null;
          if (typeof value === "boolean") return value ? 1 : 0;
          if (value instanceof ArrayBuffer || value instanceof Uint8Array) return value as InValue;
          if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint") return value as InValue;
          throw new Error(`Unsupported SQLite value type in ${table}.`);
        });
        statements.push({ sql: insertSql, args });
      }
    }
    const nextOffset = current.next_offset + rows.length;
    const isComplete = rows.length < PAGE_SIZE;
    statements.push({
      sql: `UPDATE ${quote(STATE_TABLE)} SET next_offset=?,copied_rows=copied_rows+?,completed=?,updated_at=datetime('now') WHERE table_name=?`,
      args: [nextOffset, rows.length, isComplete ? 1 : 0, table]
    });
    // All inserts and the progress update commit atomically in one HTTP batch.
    // A table is eligible only after every referenced parent table is complete.
    await client.batch(statements, "write");
    const completedTables = state.filter((row) => row.completed === 1).length + (isComplete ? 1 : 0);
    const copiedRows = state.reduce((sum, row) => sum + row.copied_rows, 0) + rows.length;
    return json({
      ok: true,
      status: "batch-copied",
      table,
      batchRows: rows.length,
      tableRowsCopied: nextOffset,
      completedTables,
      totalTables: state.length,
      copiedRows,
      nextAction: "copy",
      note: "D1 remains the source of truth. Keep maintenance enabled until final verification succeeds."
    });
  } catch (error) {
    // client.batch is atomic; failed inserts leave the saved offset unchanged.
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Copy failed for table ${table}: ${detail}`);
  }
}


async function verifyMigration(env: MigrationEnv, client: ReturnType<typeof createClient>) {
  const state = await getState(client);
  if (!state.length || state.some((row) => row.completed !== 1)) {
    return json({ ok: false, status: "copy-not-complete", completedTables: state.filter((row) => row.completed === 1).length, totalTables: state.length, note: "Verification is read-only and requires every table copy to be complete." }, 409);
  }
  const sourceTables = await listTables(env);
  const targetResult = await client.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> '_cf_KV' ORDER BY name");
  const targetTables = targetResult.rows.map((row) => String(row.name)).filter((name) => name !== STATE_TABLE && name !== CHECKSUM_STATE_TABLE).sort();
  if (JSON.stringify(sourceTables) !== JSON.stringify(targetTables)) {
    return json({ ok: false, status: "verification-schema-mismatch", sourceTables: sourceTables.length, targetTables: targetTables.length, note: "No records were changed." }, 409);
  }
  const sourceCounts: { table: string; sourceRows: number }[] = [];
  for (let offset = 0; offset < sourceTables.length; offset += 3) {
    const batch = sourceTables.slice(offset, offset + 3);
    const sql = batch.map((table) => `SELECT '${table.replace(/'/g, "''")}' AS table_name, COUNT(*) AS row_count FROM ${quote(table)}`).join(" UNION ALL ");
    const result = await env.DB.prepare(sql).all<{ table_name: string; row_count: number }>();
    for (const row of result.results || []) sourceCounts.push({ table: String(row.table_name), sourceRows: Number(row.row_count) });
  }
  const targetCounts: { table: string; targetRows: number }[] = [];
  for (let offset = 0; offset < targetTables.length; offset += 3) {
    const batch = targetTables.slice(offset, offset + 3);
    const sql = batch.map((table) => `SELECT '${table.replace(/'/g, "''")}' AS table_name, COUNT(*) AS row_count FROM ${quote(table)}`).join(" UNION ALL ");
    const result = await client.execute(sql);
    for (const row of result.rows) targetCounts.push({ table: String(row.table_name), targetRows: Number(row.row_count) });
  }
  const targetByTable = new Map(targetCounts.map((row) => [row.table, row.targetRows]));
  const mismatches = sourceCounts.flatMap((row) => {
    const targetRows = targetByTable.get(row.table);
    return targetRows === row.sourceRows ? [] : [{ table: row.table, sourceRows: row.sourceRows, targetRows: targetRows ?? null }];
  });
  const fkResult = await client.execute("PRAGMA foreign_key_check");
  const foreignKeyViolations = fkResult.rows.slice(0, 50).map((row) => ({
    table: String(row.table ?? ""),
    rowid: row.rowid === null ? null : String(row.rowid),
    parent: String(row.parent ?? ""),
    foreignKeyIndex: Number(row.fkid ?? 0)
  }));
  const sourceTotal = sourceCounts.reduce((sum, row) => sum + row.sourceRows, 0);
  const targetTotal = targetCounts.reduce((sum, row) => sum + row.targetRows, 0);
  const passed = mismatches.length === 0 && fkResult.rows.length === 0 && sourceTotal === targetTotal;
  return json({
    ok: passed,
    status: passed ? "row-count-and-foreign-key-verified" : "verification-mismatch",
    readOnly: true,
    tablesChecked: sourceTables.length,
    sourceRows: sourceTotal,
    targetRows: targetTotal,
    mismatchedTables: mismatches,
    foreignKeyViolationCount: fkResult.rows.length,
    foreignKeyViolations,
    contentChecksumsVerified: false,
    note: passed
      ? "All table row counts match and Turso reports no foreign-key violations. This is not a byte-for-byte content checksum; keep maintenance enabled and do not cut over until content-level verification is completed."
      : "Read-only verification found differences. Do not cut over. No application records or migration progress were changed."
  });
}


type ChecksumStateRow = { table_name: string; next_offset: number; rows_checked: number; completed: number; mismatch_pages: number };
const CHECKSUM_STATE_TABLE = "_masenet_content_checksum_state";

function canonicalChecksumValue(value: unknown): unknown {
  if (value === null || value === undefined) return ["null"];
  if (typeof value === "string") return ["text", value];
  if (typeof value === "boolean") return ["integer", value ? "1" : "0"];
  if (typeof value === "bigint") return ["integer", value.toString()];
  if (typeof value === "number") return [Number.isInteger(value) ? "integer" : "real", String(value)];
  const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : value instanceof Uint8Array ? value : null;
  if (bytes) {
    let hex = "";
    for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
    return ["blob", hex];
  }
  throw new Error("Unsupported SQLite value encountered during content checksum verification.");
}

async function checksumPageDigest(rows: Record<string, unknown>[], names: string[]) {
  const canonicalRows = rows.map((row) => names.map((name) => canonicalChecksumValue(row[name])));
  const bytes = new TextEncoder().encode(JSON.stringify(canonicalRows));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function initializeContentChecksums(env: MigrationEnv, client: ReturnType<typeof createClient>) {
  const verificationResponse = await verifyMigration(env, client);
  const verification = await verificationResponse.json() as { ok?: boolean; status?: string };
  if (!verification.ok || verification.status !== "row-count-and-foreign-key-verified") {
    return json({ ok: false, status: "preverification-required", verification, note: "Content checksums require passing row-count and foreign-key verification first. No checksum progress was changed." }, 409);
  }
  const state = await getState(client);
  const exists = await client.execute("SELECT name FROM sqlite_master WHERE type='table' AND name=?", [CHECKSUM_STATE_TABLE]);
  if (exists.rows.length) {
    const progress = await client.execute(
      "SELECT COUNT(*) AS total_tables, SUM(completed) AS completed_tables, SUM(rows_checked) AS rows_checked, SUM(mismatch_pages) AS mismatch_pages FROM " + quote(CHECKSUM_STATE_TABLE)
    );
    const row = progress.rows[0] || {};
    return json({
      ok: true, status: "checksum-already-initialized",
      totalTables: Number(row.total_tables || 0),
      completedTables: Number(row.completed_tables || 0),
      rowsChecked: Number(row.rows_checked || 0),
      mismatchedPages: Number(row.mismatch_pages || 0),
      note: "Existing checksum progress was preserved. Continue verification; application rows were not changed."
    });
  }
  const statements = [
    { sql: "CREATE TABLE " + quote(CHECKSUM_STATE_TABLE) + " (table_name TEXT PRIMARY KEY, next_offset INTEGER NOT NULL DEFAULT 0, rows_checked INTEGER NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0, mismatch_pages INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT (datetime('now')))" },
    ...state.map((row) => ({
      sql: "INSERT INTO " + quote(CHECKSUM_STATE_TABLE) + " (table_name,next_offset,rows_checked,completed,mismatch_pages) VALUES (?,0,0,0,0)",
      args: [row.table_name]
    }))
  ];
  await client.batch(statements, "write");
  return json({ ok: true, status: "checksum-initialized", totalTables: state.length, completedTables: 0, rowsChecked: 0, mismatchedPages: 0, note: "Checksum progress metadata initialized. Application records remain untouched." });
}

async function verifyNextChecksumPage(env: MigrationEnv, client: ReturnType<typeof createClient>) {
  const stateResult = await client.execute(
    "SELECT table_name,next_offset,rows_checked,completed,mismatch_pages FROM " + quote(CHECKSUM_STATE_TABLE) + " ORDER BY table_name"
  );
  if (!stateResult.rows.length) return json({ ok: false, status: "checksum-not-initialized" }, 409);
  const states = stateResult.rows.map((row) => ({
    table_name: String(row.table_name), next_offset: Number(row.next_offset),
    rows_checked: Number(row.rows_checked), completed: Number(row.completed),
    mismatch_pages: Number(row.mismatch_pages)
  })) as ChecksumStateRow[];
  const current = states.find((row) => row.completed !== 1);
  if (!current) {
    const completed = states.length;
    const rowsChecked = states.reduce((sum, row) => sum + row.rows_checked, 0);
    const mismatchedPages = states.reduce((sum, row) => sum + row.mismatch_pages, 0);
    const mismatchedTables = states.filter((row) => row.mismatch_pages > 0).map((row) => ({ table: row.table_name, mismatchedPages: row.mismatch_pages }));
    return json({
      ok: true,
      status: mismatchedPages === 0 ? "content-checksum-verified" : "content-checksum-mismatch",
      contentChecksumsVerified: mismatchedPages === 0,
      tablesChecked: completed, rowsChecked, mismatchedPages, mismatchedTables,
      readOnlyApplicationData: true,
      note: mismatchedPages === 0
        ? "SHA-256 page checksums match for every row in every application table. Only separate checksum progress metadata was written; application data was not changed. Keep maintenance enabled until cutover and smoke tests are explicitly approved."
        : "Content checksums differ. Do not cut over. Application data was not changed; only checksum progress metadata was written."
    });
  }
  const table = current.table_name;
  const sourceColumnsResult = await env.DB.prepare("PRAGMA table_info(" + quote(table) + ")").all<ColumnRow>();
  const sourceColumns = sourceColumnsResult.results || [];
  const targetColumnsResult = await client.execute("PRAGMA table_info(" + quote(table) + ")");
  const targetColumns = targetColumnsResult.rows.map((row) => ({ name: String(row.name), pk: Number(row.pk) }));
  const sourceNames = sourceColumns.map((column) => column.name);
  const targetNames = targetColumns.map((column) => column.name);
  if (!sourceNames.length || JSON.stringify(sourceNames) !== JSON.stringify(targetNames)) throw new Error("Column schema differs or is unavailable for checksum table " + table + ".");
  const primaryKey = sourceColumns.filter((column) => Number(column.pk) > 0).sort((a, b) => a.pk - b.pk);
  if (!primaryKey.length) throw new Error("Cannot checksum table without a primary key: " + table + ".");
  const orderBy = primaryKey.map((column) => quote(column.name)).join(",");
  const sourceResult = await env.DB.prepare("SELECT * FROM " + quote(table) + " ORDER BY " + orderBy + " LIMIT ? OFFSET ?").bind(PAGE_SIZE, current.next_offset).all<Record<string, unknown>>();
  const sourceRows = sourceResult.results || [];
  const targetResult = await client.execute({
    sql: "SELECT * FROM " + quote(table) + " ORDER BY " + orderBy + " LIMIT ? OFFSET ?",
    args: [PAGE_SIZE, current.next_offset]
  });
  const targetRows = targetResult.rows as unknown as Record<string, unknown>[];
  const mismatch = sourceRows.length !== targetRows.length ||
    (sourceRows.length > 0 && targetRows.length > 0 &&
      (await checksumPageDigest(sourceRows, sourceNames)) !== (await checksumPageDigest(targetRows, targetNames)));
  const nextOffset = current.next_offset + sourceRows.length;
  const isComplete = sourceRows.length < PAGE_SIZE;
  await client.execute({
    sql: "UPDATE " + quote(CHECKSUM_STATE_TABLE) + " SET next_offset=?,rows_checked=rows_checked+?,completed=?,mismatch_pages=mismatch_pages+?,updated_at=datetime('now') WHERE table_name=?",
    args: [nextOffset, sourceRows.length, isComplete ? 1 : 0, mismatch ? 1 : 0, table]
  });
  const completedTables = states.filter((row) => row.completed === 1).length + (isComplete ? 1 : 0);
  const rowsChecked = states.reduce((sum, row) => sum + row.rows_checked, 0) + sourceRows.length;
  const mismatchedPages = states.reduce((sum, row) => sum + row.mismatch_pages, 0) + (mismatch ? 1 : 0);
  return json({
    ok: true, status: "checksum-batch-verified", table,
    batchRowsChecked: sourceRows.length, rowsChecked, completedTables,
    totalTables: states.length, mismatchedPages,
    note: "One deterministic SHA-256 page comparison completed. Only checksum progress metadata was updated; application records and D1 were not modified."
  });
}

export const onRequestGet = async ({ request, env }: { request: Request; env: MigrationEnv }) => {
  const denied = await ownerGate(request, env);
  if (denied) return denied;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MaseNet · Database transfer</title>
<style>:root{color-scheme:dark;background:#080a09;color:#f4f0e8;font-family:Inter,system-ui,sans-serif}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;box-sizing:border-box}main{width:min(100%,560px);padding:28px;border:1px solid #ffffff24;border-radius:22px;background:#111512}h1{font-size:23px}p{color:#c0c2bb;line-height:1.6}.warning{color:#e6c98e}button{width:100%;padding:14px;border:0;border-radius:12px;margin-top:10px;font-size:15px;font-weight:700;background:#d8c18a;color:#17140e}button:disabled{opacity:.5}pre{white-space:pre-wrap;overflow-wrap:anywhere;color:#d8c18a}</style></head>
<body><main><h1>MaseNet · D1 → Turso data transfer</h1><p class="warning">This tool must only be used during the approved maintenance window. All normal site traffic is blocked while maintenance is ON.</p>
<p>It copies records in resumable batches of 200, preserves source primary keys and binary values, and stores progress separately from application tables. It never deletes or modifies D1 records.</p>
<p id="mode">Checking migration safeguards…</p><button id="start">Initialize empty Turso target</button><button id="diagnose">Diagnose foreign keys (read-only)</button><button id="copy" disabled>Copy next batch</button><button id="verify" disabled>Verify row counts & foreign keys (read-only)</button><button id="checksum" disabled>Verify content checksums</button><pre id="result" aria-live="polite"></pre></main>
<script>
const mode=document.getElementById("mode"),start=document.getElementById("start"),diagnose=document.getElementById("diagnose"),copy=document.getElementById("copy"),verify=document.getElementById("verify"),checksum=document.getElementById("checksum"),result=document.getElementById("result");
async function call(action){const r=await fetch(location.pathname,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action,confirm:"MASENET_COPY_D1_TO_TURSO"})});const data=await r.json();result.textContent=JSON.stringify(data,null,2);if(!r.ok||!data.ok)throw new Error(data.status||"Request failed");return data}
async function runDiagnosis(){diagnose.disabled=true;try{const d=await call("diagnose");mode.textContent="Read-only foreign-key diagnostic complete. Review the result before resuming.";copy.disabled=!(d.tables>0&&d.pendingTables>0&&d.eligibleNextTable!==null);verify.disabled=!(d.tables>0&&d.pendingTables===0);checksum.disabled=!(d.tables>0&&d.pendingTables===0);return d;}catch(e){mode.textContent="Diagnostic failed: "+String(e);copy.disabled=true;return null;}finally{diagnose.disabled=false}}diagnose.addEventListener("click",runDiagnosis);verify.addEventListener("click",async()=>{verify.disabled=true;try{const d=await call("verify");mode.textContent=d.status==="row-count-and-foreign-key-verified"?"Row counts and foreign keys verified. Content-level checksums are ready.": "Verification found differences. Do not cut over.";checksum.disabled=d.status!=="row-count-and-foreign-key-verified"; }catch(e){mode.textContent="Verification failed: "+String(e);}finally{verify.disabled=false}});checksum.addEventListener("click",async()=>{checksum.disabled=true;try{let d=await call("checksum-init");if(d.status==="preverification-required")throw new Error("Row-count and foreign-key verification must pass first.");while(true){d=await call("checksum");if(d.status!=="checksum-batch-verified")break;mode.textContent="Checking content · "+d.rowsChecked+" rows · "+d.completedTables+"/"+d.totalTables+" tables · "+d.mismatchedPages+" mismatched pages";}mode.textContent=d.status==="content-checksum-verified"?"All content checksums match. Keep maintenance enabled for final cutover review.":d.status==="content-checksum-mismatch"?"Content checksum mismatch found. Do not cut over.":"Checksum verification paused: "+d.status;}catch(e){mode.textContent="Checksum verification paused safely: "+String(e)+". Press Verify content checksums to resume.";}finally{checksum.disabled=false}});
start.addEventListener("click",async()=>{if(!confirm("Initialize the empty Turso target for migration? This does not copy or delete application records."))return;start.disabled=true;try{const d=await call("start");copy.disabled=false;mode.textContent=d.status==="initialized"?"Ready. Maintenance must remain ON.":"Review the result."; }catch(e){mode.textContent=String(e);start.disabled=false}});
copy.addEventListener("click",async()=>{copy.disabled=true;start.disabled=true;try{let d=await call("copy");while(d.status==="batch-copied"){mode.textContent="Copying "+d.table+" · "+d.copiedRows+" rows · "+d.completedTables+"/"+d.totalTables+" tables";await new Promise(resolve=>setTimeout(resolve,120));d=await call("copy")}mode.textContent=d.status==="copy-complete"?"All table batches copied. Run the read-only verification now.":"Migration stopped: "+d.status;copy.disabled=d.status==="copy-complete";verify.disabled=d.status!=="copy-complete";}catch(e){mode.textContent="Paused safely: "+String(e)+". Use Copy next batch to resume after reviewing the error.";copy.disabled=false}});
mode.textContent="Owner authentication passed. Checking saved migration progress…";runDiagnosis();
</script></body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
};

export const onRequestPost = async ({ request, env }: { request: Request; env: MigrationEnv }) => {
  const denied = await ownerGate(request, env);
  if (denied) return denied;
  if (!maintenanceEnabled(request, env)) return json({ ok: false, status: "maintenance-required", note: "Maintenance must be enabled before any data transfer. No records were changed." }, 409);
  const origin = request.headers.get("Origin");
  if (origin !== new URL(request.url).origin) return json({ ok: false, status: "origin-rejected" }, 403);
  let body: { action?: string; confirm?: string };
  try { body = await request.json() as { action?: string; confirm?: string }; }
  catch { return json({ ok: false, status: "invalid-json" }, 400); }
  if (body.confirm !== "MASENET_COPY_D1_TO_TURSO") return json({ ok: false, status: "confirmation-required" }, 400);
  if (!["start", "copy", "diagnose", "verify", "checksum-init", "checksum"].includes(body.action || "")) return json({ ok: false, status: "invalid-action" }, 400);
  // Migration tooling is deliberately restricted to the isolated test database.
  // Production TURSO_URL/TURSO_AUTH_TOKEN are never read by this route.
  if (env.MASENET_TEST_SCHEMA_TARGET_ENABLED !== "true") {
    return json({ ok: false, status: "test-target-not-enabled", note: "No database connection was opened and no records were changed." }, 403);
  }
  const url = env.MASENET_TEST_TURSO_URL?.trim();
  const authToken = env.MASENET_TEST_TURSO_AUTH_TOKEN?.trim();
  if (!url || !authToken) return json({ ok: false, status: "test-target-not-configured" }, 503);
  let hostname = "";
  try { hostname = new URL(url).hostname.toLowerCase(); }
  catch { return json({ ok: false, status: "test-target-url-invalid" }, 503); }
  if (!hostname.startsWith("masenet-test") || !hostname.endsWith(".turso.io")) {
    return json({ ok: false, status: "test-target-host-rejected", note: "No database connection was opened and no records were changed." }, 403);
  }
  const client = createClient({ url, authToken });
  try {
    if (body.action === "start") return await startMigration(env, client);
    if (body.action === "verify") return await verifyMigration(env, client);
    if (body.action === "checksum-init") return await initializeContentChecksums(env, client);
    if (body.action === "checksum") return await verifyNextChecksumPage(env, client);
    if (body.action === "diagnose") {
      const stateTable = await client.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
        [STATE_TABLE]
      );
      if (!stateTable.rows.length) {
        return json({
          ok: true,
          status: "not-initialized",
          readOnly: true,
          tables: 0,
          completedTables: 0,
          pendingTables: 0,
          eligibleNextTable: null,
          blockedTables: [],
          note: "The isolated test database has no migration progress table yet. It is not initialized; no application rows or migration metadata were changed."
        });
      }
      const state = await getState(client);
      const dependencies = await getForeignKeyDependencies(env, state.map((row) => row.table_name));
      const completed = new Set(state.filter((row) => row.completed === 1).map((row) => row.table_name));
      const pending = state.filter((row) => row.completed !== 1);
      const eligibleNext = pending.find((row) => dependencies
        .filter((dependency) => dependency.child === row.table_name)
        .every((dependency) => dependency.parent === row.table_name || completed.has(dependency.parent)));
      return json({
        ok: true,
        status: "foreign-key-diagnostic",
        readOnly: true,
        tables: state.length,
        completedTables: completed.size,
        pendingTables: pending.length,
        dependencies,
        eligibleNextTable: eligibleNext?.table_name ?? null,
        blockedTables: pending.map((row) => ({
          table: row.table_name,
          waitingFor: dependencies.filter((dependency) => dependency.child === row.table_name && dependency.parent !== row.table_name && !completed.has(dependency.parent)).map((dependency) => dependency.parent)
        })).filter((row) => row.waitingFor.length > 0),
        note: "Read-only diagnosis. No application records or migration progress were changed."
      });
    }
    return await copyNextBatch(env, client);
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).replace(/(libsql:\/\/[^\s]+|https?:\/\/[^\s]+|Bearer\s+\S+)/gi, "[redacted]").slice(0, 220);
    console.error("MaseNet D1 to Turso migration batch failed", { message });
    return json({ ok: false, status: "batch-failed", error: message, note: "The current transaction was rolled back. D1 was not modified. Review before resuming." }, 503);
  } finally { client.close(); }
};
