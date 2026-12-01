import { json } from "../auth/_shared";

interface Env { DB: D1Database; }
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
        telegramUrl:"https://t.me/MaseNetStreamManagerBot?start=media_"+assetId,
        deliveryMode:"direct-vault",
        expiresInSeconds:null
      });
    }
    // Expired/consumed token cleanup is best-effort and must never block a new link.
    void env.DB.prepare("DELETE FROM telegram_media_delivery_tokens WHERE expires_at <= datetime('now') OR (used_at IS NOT NULL AND used_at NOT LIKE 'processing:%')").run()
      .catch((cleanupError) => console.warn("MaseNet download token cleanup deferred:", cleanupError instanceof Error ? cleanupError.message : "unknown error"));
    return json({ok:true,telegramUrl:"https://t.me/MaseNetStreamManagerBot?start=dl_"+token,expiresInSeconds:600});
  } catch (error) {
    console.error("MaseNet download token creation failed at",stage,":",error instanceof Error?error.message:"unknown error");
    return json({ok:false,error:"MaseNet could not prepare this download. Please try again shortly.",code:"DOWNLOAD_PREPARE_FAILED"},503);
  }
};
