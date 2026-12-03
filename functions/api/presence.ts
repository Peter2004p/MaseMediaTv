import type { Env } from "./auth/_shared";
import { TursoD1Adapter } from "../_shared/turso-d1-adapter";

type PresenceEnv = Env & {
  DB: D1Database;
  TURSO_URL?: string;
  TURSO_AUTH_TOKEN?: string;
  TURSO_RUNTIME_ENABLED?: string;
};

export const onRequestGet = async ({ env }: { env: PresenceEnv }) => {
  let turso: TursoD1Adapter | null = null;
  try {
    // Route-level opt-in only. D1 remains the default until the production cutover is approved.
    const db: D1Database = env.TURSO_RUNTIME_ENABLED === "true"
      ? (turso = TursoD1Adapter.connect({ url: env.TURSO_URL || "", authToken: env.TURSO_AUTH_TOKEN || "" })) as unknown as D1Database
      : env.DB;
    await db.prepare(`CREATE TABLE IF NOT EXISTS analytics_presence (
      session_key TEXT PRIMARY KEY,
      route TEXT NOT NULL DEFAULT '/',
      last_seen TEXT NOT NULL DEFAULT (datetime('now'))
    )`).run();
    await env.DB.prepare("DELETE FROM analytics_presence WHERE last_seen < datetime('now','-10 minutes')").run();
    const result = await env.DB.prepare("SELECT COUNT(*) AS count FROM analytics_presence WHERE last_seen >= datetime('now','-90 seconds')").first<{count:number}>();
    return Response.json({ ok:true, online:Number(result?.count||0), windowSeconds:90 }, { headers:{ "Cache-Control":"no-store, max-age=0" } });
  } catch (error) {
    console.error("MaseNet live presence unavailable", error instanceof Error ? error.message : "unknown error");
    return Response.json({ ok:false, online:null }, { status:503, headers:{ "Cache-Control":"no-store" } });
  } finally {
    turso?.close();
  }
};
