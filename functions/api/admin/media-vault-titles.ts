import { withRouteDatabase } from "../../_shared/turso-runtime.ts";
import { json, requireOwner, type Env } from "../auth/_shared";
export const onRequestGet: PagesFunction<Env> = async (context) => withRouteDatabase(context.env, async ({ db }) => {
  const request = context.request;
  const env = { ...context.env, DB: db };
  const gate = await requireOwner(request, env, db);
  if (gate.response) return gate.response;
  const rows = await env.DB.prepare("SELECT id,name,kind FROM titles ORDER BY name COLLATE NOCASE ASC").all<{id:string;name:string;kind:string}>();
  return json({ ok:true, titles: rows.results || [] });
});