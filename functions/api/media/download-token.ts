import { json } from "../auth/_shared";

interface Env { DB: D1Database; TELEGRAM_BOT_TOKEN?: string; ADMIN_TELEGRAM_CHAT_ID?: string; }

async function recordDownloadFailure(env: Env, stage: string, assetId: string, error: unknown) {
  const detail = (error instanceof Error ? error.message : String(error || "Unknown error"))
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/https?:\/\/\S+/g, "[link omitted]")
    .slice(0, 240);
  let diagnosticId: number | null = null;
  let alreadyAlerted = false;
  try {
    await env.DB.prepare(\`CREATE TABLE IF NOT EXISTS telegram_media_delivery_diagnostics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      stage TEXT NOT NULL,
      error_message TEXT NOT NULL,
      token_hash_prefix TEXT,
      media_asset_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      notified_at TEXT
    )\`).run();
    const row = await env.DB.prepare(
      "INSERT INTO telegram_media_delivery_diagnostics(stage,error_message,media_asset_id) VALUES(?,?,?) RETURNING id"
    ).bind(stage.slice(0,60), detail || "Unknown failure", assetId).first<{id:number}>();
    diagnosticId = Number(row?.id) || null;
    const recent = await env.DB.prepare(
      "SELECT id FROM telegram_media_delivery_diagnostics WHERE stage=? AND media_asset_id=? AND notified_at IS NOT NULL AND created_at >= datetime('now','-15 minutes') LIMIT 1"
    ).bind(stage.slice(0,60),assetId).first<{id:number}>();
    alreadyAlerted = Boolean(recent);
  } catch (logError) {
    console.error("MaseNet download failure diagnostic could not be saved:",logError instanceof Error?logError.message:"unknown error");
  }
  const owner = String(env.ADMIN_TELEGRAM_CHAT_ID || "").trim();
  const token = String(env.TELEGRAM_BOT_TOKEN || "").trim();
  if (!owner || !token || alreadyAlerted) return;
  try {
    const response = await fetch("https://api.telegram.org/bot"+token+"/sendMessage", {
      method:"POST", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({chat_id:owner,text:[
        "⚠️ MaseNet download preparation failed",
        "Stage: "+stage,
        "Media asset: "+assetId,
        "Reason: "+(detail || "Unknown failure"),
        diagnosticId ? "Diagnostic: #"+diagnosticId : "Diagnostic could not be saved to D1"
      ].join("\n"),disable_web_page_preview:true})
    });
    const result = await response.json().catch(()=>({})) as {ok?:boolean};
    if (response.ok && result.ok && diagnosticId) {
      await env.DB.prepare("UPDATE telegram_media_delivery_diagnostics SET notified_at=datetime('now') WHERE id=?").bind(diagnosticId).run().catch(()=>undefined);
    }
  } catch (alertError) {
    console.error("MaseNet download owner alert failed:",alertError instanceof Error?alertError.message:"unknown error");
  }
}
const sha256 = async (value:string) => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((x)=>x.toString(16).padStart(2,"0")).join("");
};

export const onRequestPost: PagesFunction<Env> = async ({request,env}) => {
  const origin = request.headers.get("Origin");
  if (origin !== new URL(request.url).origin) return json({ok:false,error:"Same-origin requests are required."},403);
  let body: {assetId?:string};
  try { body = await request.json() as {assetId?:string}; } catch { return json({ok:false,error:"Invalid request."},400); }
  const assetId = String(body.assetId || "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(assetId)) return json({ok:false,error:"Invalid media selection."},400);
  let stage = "asset_lookup";
  try {
    // The token table is provisioned by the migration. Avoid running DDL on every
    // download request: it adds latency and can contend with concurrent D1 writes.
    const asset = await env.DB.prepare(
      "SELECT id FROM telegram_media_assets WHERE id=? AND status='published' AND rights_confirmed=1"
    ).bind(assetId).first<{id:string}>();
    if (!asset) return json({ok:false,error:"This media is not currently available."},404);
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    const token = [...bytes].map((x)=>x.toString(16).padStart(2,"0")).join("");
    const tokenHash = await sha256(token);
    stage = "token_insert";
    try {
      await env.DB.prepare(
        "INSERT INTO telegram_media_delivery_tokens(token_hash,media_asset_id,expires_at) VALUES(?,?,datetime('now','+10 minutes'))"
      ).bind(tokenHash,assetId).run();
    } catch (insertError) {
      const detail = insertError instanceof Error ? insertError.message : String(insertError || "");
      if (!/7500|row.?write|daily.*limit|quota/i.test(detail)) throw insertError;
      console.warn("MaseNet D1 write quota reached; using read-only Telegram vault delivery fallback.");
      return json({
        ok:true,
        telegramUrl:"https://t.me/MaseTv_Bot?start=media_"+assetId,
        deliveryMode:"direct-vault",
        expiresInSeconds:null
      });
    }
    // Expired/consumed token cleanup is best-effort and must never block a new link.
    void env.DB.prepare("DELETE FROM telegram_media_delivery_tokens WHERE expires_at <= datetime('now') OR (used_at IS NOT NULL AND used_at NOT LIKE 'processing:%')").run()
      .catch((cleanupError) => console.warn("MaseNet download token cleanup deferred:", cleanupError instanceof Error ? cleanupError.message : "unknown error"));
    return json({ok:true,telegramUrl:"https://t.me/MaseTv_Bot?start=dl_"+token,expiresInSeconds:600});
  } catch (error) {
    console.error("MaseNet download token creation failed at",stage,":",error instanceof Error?error.message:"unknown error");
    await recordDownloadFailure(env,stage,assetId,error);
    return json({ok:false,error:"MaseNet could not prepare this download. Please try again shortly.",code:"DOWNLOAD_PREPARE_FAILED"},503);
  }
};
