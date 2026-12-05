import { withRouteDatabase } from "../../_shared/turso-runtime.ts";
import type { TursoRuntimeEnv } from "../../_shared/turso-runtime.ts";
import { json, requireAdmin } from "../auth/_shared";

interface Env extends TursoRuntimeEnv { ADMIN_EMAIL?: string; }

export const onRequestGet = async ({ request, env }: { request: Request; env: Env }) => withRouteDatabase(env, async ({ db }) => {
  const admin = await requireAdmin(request, env, db);
  if (!admin) return json({ error: "Admin access required" }, 401);
  try {
    await db.prepare("CREATE TABLE IF NOT EXISTS telegram_missing_searches (id INTEGER PRIMARY KEY AUTOINCREMENT, query TEXT NOT NULL, chat_type TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    for (const [name, definition] of [["requester_chat_id","TEXT"],["requester_name","TEXT"],["requester_username","TEXT"],["status","TEXT NOT NULL DEFAULT 'pending'"],["feedback","TEXT"],["admin_notified_at","TEXT"]] as const) {
      try { await db.prepare("ALTER TABLE telegram_missing_searches ADD COLUMN " + name + " " + definition).run(); } catch {}
    }
    const [summary, rows, requestRecords] = await Promise.all([
      db.prepare("SELECT COUNT(*) AS total, COUNT(DISTINCT lower(trim(query))) AS unique_queries FROM telegram_missing_searches WHERE date(created_at) = date('now')").first<{ total: number; unique_queries: number }>(),
      db.prepare("SELECT query, COUNT(*) AS requests, MAX(created_at) AS last_requested FROM telegram_missing_searches WHERE date(created_at) = date('now') GROUP BY lower(trim(query)) ORDER BY requests DESC, last_requested DESC LIMIT 100").all<{ query: string; requests: number; last_requested: string }>(),
      db.prepare("SELECT id,query,requester_chat_id,requester_name,requester_username,status,feedback,created_at FROM telegram_missing_searches ORDER BY created_at DESC LIMIT 200").all<{id:number;query:string;requester_chat_id:string|null;requester_name:string|null;requester_username:string|null;status:string;feedback:string|null;created_at:string}>()
    ]);
    return json({ date: new Date().toISOString().slice(0, 10), total: summary?.total || 0, uniqueQueries: summary?.unique_queries || 0, requests: rows.results || [], requestRecords: requestRecords.results || [] });
  } catch {
    return json({ error: "Could not load missing-search report." }, 500);
  }
});
