import { json, requireOwner, type Env as AuthEnv } from "../auth/_shared";

interface Env extends AuthEnv {}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  const gate = await requireOwner(request, env);
  if (gate.response) return gate.response;
  try {
    const rows = await env.DB.prepare(
      "SELECT id,stage,error_message,token_hash_prefix,media_asset_id,created_at FROM telegram_media_delivery_diagnostics ORDER BY id DESC LIMIT 50"
    ).all();
    return json({ ok: true, diagnostics: rows.results || [] });
  } catch {
    return json({ ok: true, diagnostics: [] });
  }
};
