import { TursoD1Adapter } from "../../_shared/turso-d1-adapter";
import { json, requireOwner, type Env } from "../auth/_shared";

type TestEnv = Env & { MASENET_TEST_TURSO_URL?: string; MASENET_TEST_TURSO_AUTH_TOKEN?: string; MASENET_TEST_SCHEMA_TARGET_ENABLED?: string };
const phrase = "RUN_MASENET_TEST_ADAPTER_COMPATIBILITY";
const table = "_masenet_adapter_compatibility_test";

export const onRequestPost = async ({ request, env }: { request: Request; env: TestEnv }) => {
  let gate;
  try { gate = await requireOwner(request, env); }
  catch { return json({ ok:false, service:"turso-adapter-compatibility", status:"owner-auth-check-failed" },503); }
  if (gate.response) return gate.response;
  if (request.headers.get("Origin") !== new URL(request.url).origin) return json({ok:false,status:"origin-rejected"},403);
  let confirm = "";
  try { confirm = (await request.json() as {confirm?:string}).confirm || ""; }
  catch { return json({ok:false,status:"invalid-json"},400); }
  if (confirm !== phrase) return json({ok:false,status:"confirmation-required",required:phrase},400);
  if (env.MASENET_TEST_SCHEMA_TARGET_ENABLED !== "true") return json({ok:false,status:"test-target-not-enabled"},403);
  const url=env.MASENET_TEST_TURSO_URL?.trim(), authToken=env.MASENET_TEST_TURSO_AUTH_TOKEN?.trim();
  if (!url || !authToken) return json({ok:false,status:"test-target-not-configured"},503);
  let hostname="";
  try { hostname=new URL(url).hostname.toLowerCase(); } catch { return json({ok:false,status:"test-target-url-invalid"},503); }
  if (!hostname.startsWith("masenet-test") || !hostname.endsWith(".turso.io")) return json({ok:false,status:"test-target-host-rejected"},403);

  let db:TursoD1Adapter|null=null, created=false, cleanup=true;
  const checks:Record<string,boolean>={};
  try {
    db=TursoD1Adapter.connect({url,authToken});
    const prior=await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").bind(table).first();
    if (prior) return json({ok:false,status:"reserved-test-table-already-exists",note:"No existing data was changed."},409);
    await db.exec(`CREATE TABLE "${table}" (id INTEGER PRIMARY KEY, label TEXT NOT NULL UNIQUE, enabled INTEGER NOT NULL, payload BLOB)`);
    created=true;

    let rejected=false;
    try {
      await db.batch([
        db.prepare(`INSERT INTO "${table}" (id,label,enabled) VALUES (?,?,?)`).bind(1,"duplicate",true),
        db.prepare(`INSERT INTO "${table}" (id,label,enabled) VALUES (?,?,?)`).bind(2,"duplicate",false)
      ]);
    } catch { rejected=true; }
    const empty=await db.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).first<{count:number}>();
    checks.atomicBatchRollback=rejected && Number(empty?.count)===0;

    const bytes=new Uint8Array([17,34,51,68]);
    const insert=await db.prepare(`INSERT INTO "${table}" (id,label,enabled,payload) VALUES (?,?,?,?)`).bind(10,"adapter-row",true,bytes).run();
    const row=await db.prepare(`SELECT id,label,enabled,payload FROM "${table}" WHERE id=?`).bind(10).first<{id:number;label:string;enabled:number;payload:Uint8Array}>();
    checks.bindRunFirst=insert.success && Number(row?.id)===10 && row?.label==="adapter-row" && Number(row?.enabled)===1;
    const payloadBytes = row?.payload instanceof ArrayBuffer
      ? new Uint8Array(row.payload)
      : ArrayBuffer.isView(row?.payload)
        ? new Uint8Array(row.payload.buffer, row.payload.byteOffset, row.payload.byteLength)
        : null;
    checks.binaryBinding=payloadBytes !== null && Array.from(payloadBytes).join(",")==="17,34,51,68";
    const all=await db.prepare(`SELECT id,label FROM "${table}"`).all<{id:number;label:string}>();
    checks.allD1Shape=all.success && all.results.length===1 && all.meta.served_by==="turso";

    const update=await db.prepare(`UPDATE "${table}" SET label=? WHERE id=?`).bind("updated-row",10).run();
    const updated=await db.prepare(`SELECT label FROM "${table}" WHERE id=?`).bind(10).first<{label:string}>();
    checks.update=update.success && update.meta.changes===1 && updated?.label==="updated-row";
    const batch=await db.batch([
      db.prepare(`INSERT INTO "${table}" (id,label,enabled) VALUES (?,?,?)`).bind(20,"batch-one",false),
      db.prepare(`INSERT INTO "${table}" (id,label,enabled) VALUES (?,?,?)`).bind(21,"batch-two",true)
    ]);
    checks.preparedBatch=batch.length===2 && batch.every(x=>x.success);
    const deletion=await db.prepare(`DELETE FROM "${table}" WHERE id=?`).bind(10).run();
    const count=await db.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).first<{count:number}>();
    checks.delete=deletion.success && Number(count?.count)===2;
  } catch(error) {
    console.error("MaseNet adapter compatibility test failed:",error instanceof Error?error.message:String(error));
  } finally {
    if(db && created) {
      try {
        await db.exec(`DROP TABLE IF EXISTS "${table}"`);
        const remains=await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").bind(table).first();
        cleanup=!remains;
      } catch { cleanup=false; }
      checks.cleanup=cleanup;
    }
    db?.close();
  }
  const passed=Object.keys(checks).length===8 && Object.values(checks).every(Boolean) && cleanup;
  return json({ok:passed,service:"turso-adapter-compatibility",status:passed?"all-checks-passed":cleanup?"checks-failed":"cleanup-failed",target:"isolated-test-database",checks,temporaryTableRemoved:cleanup,applicationRecordsChanged:false,d1Changed:false,productionDatabaseChanged:false,note:passed?"The D1-compatible adapter passed prepared bind/all/first/run, boolean and binary binding, batch rollback, successful batch, update, delete and cleanup checks. Application records were not changed.":"A compatibility check failed. Do not enable the production runtime flag."},passed?200:503);
};

export const onRequestGet = async ({request,env}:{request:Request;env:TestEnv}) => {
  let gate;
  try { gate=await requireOwner(request,env); } catch { return new Response("Owner authorization unavailable",{status:503}); }
  if(gate.response) return gate.response;
  const html=`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MaseNet adapter compatibility</title><style>body{margin:0;background:#080a09;color:#f4f0e8;font:16px system-ui;display:grid;place-items:center;min-height:100vh;padding:20px;box-sizing:border-box}main{max-width:560px;background:#111512;border:1px solid #444;border-radius:18px;padding:24px}button{width:100%;padding:15px;background:#d8c18a;border:0;border-radius:10px;font-weight:700}pre{white-space:pre-wrap;overflow-wrap:anywhere;color:#d8c18a}p{line-height:1.5;color:#ccc}</style></head><body><main><h2>MaseNet · Isolated adapter compatibility</h2><p>Tests the D1-compatible adapter against the populated isolated masenet-test database using a temporary table only. It checks prepared bind/all/first/run, boolean and binary values, batch rollback, successful batch, update, delete and cleanup. Application records, D1 and production Turso are not changed.</p><button id="run">Run adapter compatibility test</button><p id="status">Only continue if signed in as the MaseNet owner.</p><pre id="result"></pre><script>document.getElementById("run").onclick=async()=>{if(!confirm("Run adapter checks against the isolated test database? Only a temporary test table is used."))return;const b=document.getElementById("run"),s=document.getElementById("status"),o=document.getElementById("result");b.disabled=true;s.textContent="Running…";try{const r=await fetch(location.pathname,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({confirm:"RUN_MASENET_TEST_ADAPTER_COMPATIBILITY"})});const d=await r.json();o.textContent=JSON.stringify(d,null,2);s.textContent=d.status==="all-checks-passed"?"All adapter checks passed.":"Review result; do not enable production runtime."}catch(e){s.textContent="Request failed; review before retrying.";o.textContent=String(e)}b.disabled=false}</script></main></body></html>`;
  return new Response(html,{headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"}});
};
