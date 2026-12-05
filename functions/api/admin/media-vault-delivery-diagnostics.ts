import { withRouteDatabase } from "../../_shared/turso-runtime.ts";
import { json, requireOwner, type Env as AuthEnv } from "../auth/_shared";

interface Env extends AuthEnv {}

export const onRequestGet: PagesFunction<Env> = async (context) => withRouteDatabase(context.env, async ({ db }) => {
  const request = context.request;
  const env = { ...context.env, DB: db };
  const gate = await requireOwner(request, env, db);
  if (gate.response) return gate.response;
  try {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS telegram_media_delivery_diagnostics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      stage TEXT NOT NULL,
      error_message TEXT NOT NULL,
      token_hash_prefix TEXT,
      media_asset_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      notified_at TEXT
    )`).run();
    const rows = await env.DB.prepare(
      "SELECT id,stage,error_message,token_hash_prefix,media_asset_id,created_at FROM telegram_media_delivery_diagnostics ORDER BY id DESC LIMIT 50"
    ).all();
    return json({ ok: true, diagnostics: rows.results || [] });
  } catch (error) {
    console.error("MaseNet download diagnostics read failed:", error instanceof Error ? error.message : "unknown error");
    return json({ ok: false, error: "Download diagnostics are temporarily unavailable." }, 503);
  }
});
