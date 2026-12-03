import { withRouteDatabase } from "../../_shared/turso-runtime.ts";
import type { TursoRuntimeEnv } from "../../_shared/turso-runtime.ts";
import { json } from "../auth/_shared";

interface Env extends TursoRuntimeEnv { TELEGRAM_BOT_TOKEN?: string; ADMIN_TELEGRAM_CHAT_ID?: string; }

async function recordDownloadFailure(env: Env, stage: string, assetId: string, error: unknown) {
  const detail = (error instanceof Error ? error.message : String(error || "Unknown failure"))
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/https?:\/\/\S+/g, "[link omitted]")
    .slice(0, 240);
  let diagnosticId: number | null = null;
  try {
    const row = await env.DB.prepare(
      "INSERT INTO telegram_media_delivery_diagnostics(stage,error_message,media_asset_id) VALUES(?,?,?) RETURNING id"
    ).bind(stage.slice(0,60), detail || "Unknown failure", assetId).first<{id:number}>();
    diagnosticId = Number(row?.id) || null;
  } catch (logError) {
    console.error("MaseNet download preparation diagnostic could not be saved:", logError instanceof Error ? logError.message : "unknown error");
  }
  const owner = String(env.ADMIN_TELEGRAM_CHAT_ID || "").trim();
  const token = String(env.TELEGRAM_BOT_TOKEN || "").trim();
  if (!owner || !token) return;
  try {
    const response = await fetch("https://api.telegram.org/bot" + token + "/sendMessage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: owner,
        text: ["⚠️ MaseNet permanent download link preparation failed", "Stage: " + stage,
          "Media asset: " + assetId, "Reason: " + detail,
          diagnosticId ? "Diagnostic: #" + diagnosticId : "Diagnostic could not be saved"].join("\n"),
        disable_web_page_preview: true
      })
    });
    if (!response.ok) console.error("MaseNet download preparation owner alert returned HTTP", response.status);
  } catch (alertError) {
    console.error("MaseNet download preparation owner alert failed:", alertError instanceof Error ? alertError.message : "unknown error");
  }
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => withRouteDatabase(env, async ({ db }) => {
  const origin = request.headers.get("Origin");
  if (origin !== new URL(request.url).origin) return json({ ok: false, error: "Same-origin requests are required." }, 403);
  let body: { assetId?: string };
  try { body = await request.json() as { assetId?: string }; }
  catch { return json({ ok: false, error: "Invalid request." }, 400); }
  const assetId = String(body.assetId || "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(assetId)) return json({ ok: false, error: "Invalid media selection." }, 400);
  try {
    const asset = await db.prepare(
      "SELECT id FROM telegram_media_assets WHERE id=? AND status='published' AND rights_confirmed=1"
    ).bind(assetId).first<{ id: string }>();
    if (!asset) return json({ ok: false, error: "This media is not currently available." }, 404);

    // Permanent reusable deep link: the bot rechecks publication, rights, membership,
    // bot identity, and vault access on every use before copying the file.
    return json({
      ok: true,
      telegramUrl: "https://t.me/MaseTv_Bot?start=media_" + assetId,
      deliveryMode: "direct-vault",
      expiresInSeconds: null
    });
  } catch (error) {
    console.error("MaseNet permanent download link preparation failed:", error instanceof Error ? error.message : "unknown error");
    await recordDownloadFailure({ ...env, DB: db }, "permanent_link_prepare", assetId, error);
    return json({ ok: false, error: "MaseNet could not prepare this download. Please try again shortly.", code: "DOWNLOAD_PREPARE_FAILED" }, 503);
  }
});
