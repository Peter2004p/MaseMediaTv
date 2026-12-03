import { withRouteDatabase } from "../../_shared/turso-runtime.ts";
import { json, requireOwner, type Env } from "../auth/_shared";
import { onRequestPost as publishAssets } from "./media-vault-assets";
export const onRequestPost: PagesFunction<Env> = async (context) => withRouteDatabase(context.env, async ({ db }) => {
  const request = context.request;
  const env = { ...context.env, DB: db };
  const gate = await requireOwner(request, env, db);
  if (gate.response) return gate.response;
  if (request.headers.get("Origin") !== new URL(request.url).origin) return json({ok:false,error:"Same-origin confirmation is required."},403);
  let body: { assetIds?: string[]; assetId?: string };
  try { body = await request.clone().json() as typeof body; }
  catch { return json({ok:false,error:"Invalid request."},400); }
  const ids = [...new Set((Array.isArray(body.assetIds) ? body.assetIds : body.assetId ? [body.assetId] : []).map(x => String(x || "").trim()))];
  if (!ids.length || ids.length > 100 || ids.some(id => !/^[0-9a-f-]{36}$/i.test(id))) return json({ok:false,error:"Select between 1 and 100 valid staged files."},400);
  const placeholders = ids.map(() => "?").join(",");
  const rows = await env.DB.prepare("SELECT id,status FROM telegram_media_assets WHERE id IN ("+placeholders+")").bind(...ids).all<{id:string;status:string}>();
  const found = rows.results || [];
  if (found.length !== ids.length) return json({ok:false,error:"One or more selected files no longer exist. Refresh and try again."},404);
  if (found.some(row => row.status !== "staged")) return json({ok:false,error:"Only files awaiting approval can be published from this Control Center. Refresh and select staged files only."},409);
  return publishAssets({ ...context, env });
});