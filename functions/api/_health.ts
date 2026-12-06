import { withRouteDatabase } from "../_shared/turso-runtime.ts";
import type { TursoRuntimeEnv } from "../_shared/turso-runtime.ts";

interface Env extends TursoRuntimeEnv {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_MEDIA_VAULT_CHAT_ID?: string;
  MEDIA_VAULT?: KVNamespace;
  AI?: unknown;
  OPENAI_API_KEY?: string;
  GEMINI_API_KEY?: string;
  GROQ_API_KEY?: string;
}

export const onRequestGet = async (context: { env: Env }) =>
  withRouteDatabase(context.env, async ({ db }) => {
    let catalogueCount: number | null = null;
    let databaseReady = false;
    try {
      const result = await db.prepare("SELECT COUNT(*) AS count FROM titles").first<{ count: number }>();
      catalogueCount = Number(result?.count ?? 0);
      databaseReady = true;
    } catch {
      databaseReady = false;
    }

    const readiness = {
      database: databaseReady,
      catalogueHasTitles: catalogueCount !== null && catalogueCount > 0,
      telegramBot: Boolean(context.env.TELEGRAM_BOT_TOKEN && context.env.TELEGRAM_WEBHOOK_SECRET),
      telegramVaultBinding: Boolean(context.env.MEDIA_VAULT && context.env.TELEGRAM_MEDIA_VAULT_CHAT_ID),
      aiAssistant: Boolean(context.env.AI || context.env.OPENAI_API_KEY || context.env.GEMINI_API_KEY || context.env.GROQ_API_KEY)
    };

    const productionReady = readiness.database
      && readiness.catalogueHasTitles
      && readiness.telegramBot
      && readiness.telegramVaultBinding;

    return Response.json({
      ok: databaseReady,
      app: "MaseNet",
      platform: "Cloudflare Pages Functions",
      stage: "deployed",
      productionReady,
      readiness,
      catalogueCount,
      note: productionReady
        ? "Turso, catalogue, Telegram bot, and Telegram vault bindings are present. End-to-end admin, download, and playback tests are still required."
        : "One or more required production bindings or catalogue data are not ready. This endpoint checks runtime bindings; it does not certify every user workflow."
    }, { headers: { "Cache-Control": "no-store" } });
  });
