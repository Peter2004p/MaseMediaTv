import { withRouteDatabase } from "../../_shared/turso-runtime.ts";
import { Env, json, requireOwner } from "../auth/_shared";

type LaunchDraftEnv = Env;

export const onRequestGet: PagesFunction<LaunchDraftEnv> = async (context) => withRouteDatabase(context.env, async ({ db }) => {
  const request = context.request;
  const env = { ...context.env, DB: db };
  const gate = await requireOwner(request, env, db);
  if (gate.response) return gate.response;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS telegram_launch_drafts (
    campaign_id TEXT PRIMARY KEY,
    posts_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`).run();
  const row = await env.DB.prepare("SELECT posts_json,updated_at FROM telegram_launch_drafts WHERE campaign_id=?")
    .bind("masenet-miniapp-launch-2026").first<{posts_json:string;updated_at:string}>();
  if (!row) return json({ posts: null, updatedAt: null });
  try { return json({ posts: JSON.parse(row.posts_json), updatedAt: row.updated_at }); }
  catch { return json({ posts: null, updatedAt: row.updated_at }); }
});

export const onRequestPost: PagesFunction<LaunchDraftEnv> = async (context) => withRouteDatabase(context.env, async ({ db }) => {
  const request = context.request;
  const env = { ...context.env, DB: db };
  const gate = await requireOwner(request, env, db);
  if (gate.response) return gate.response;
  let body: { posts?: unknown };
  try { body = await request.json() as typeof body; }
  catch { return json({ error: "A valid JSON request body is required." }, 400); }
  if (!Array.isArray(body.posts) || body.posts.length !== 4) return json({ error: "Exactly four launch posts are required." }, 400);
  const posts = body.posts as Array<Record<string, unknown>>;
  for (const [index, post] of posts.entries()) {
    if (!post || typeof post.title !== "string" || typeof post.caption !== "string" ||
        typeof post.mediaUrl !== "string" || typeof post.buttonEnabled !== "boolean") {
      return json({ error: "Launch post " + (index + 1) + " has invalid fields." }, 400);
    }
    if (post.title.length > 180 || post.caption.length > 950 || post.mediaUrl.length > 4096) {
      return json({ error: "Launch post " + (index + 1) + " exceeds the allowed field length." }, 400);
    }
    if (post.mediaUrl && !/^https:\/\//i.test(post.mediaUrl)) return json({ error: "Poster URLs must use HTTPS." }, 400);
  }
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS telegram_launch_drafts (
    campaign_id TEXT PRIMARY KEY,
    posts_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`).run();
  await env.DB.prepare(`INSERT INTO telegram_launch_drafts (campaign_id,posts_json,updated_at)
    VALUES (?,?,datetime('now'))
    ON CONFLICT(campaign_id) DO UPDATE SET posts_json=excluded.posts_json,updated_at=datetime('now')`)
    .bind("masenet-miniapp-launch-2026", JSON.stringify(posts)).run();
  return json({ saved: true });
});
