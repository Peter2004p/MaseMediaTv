import { withRouteDatabase } from "../../_shared/turso-runtime.ts";
import { json, requireOwner, type Env as AuthEnv } from "../auth/_shared";
import { loadMediaVaultConfig } from "./_media-vault-config";

interface Env extends AuthEnv {
  MASE_STREAM_BOT_WEBHOOK_SECRET?: string;
  MASE_STREAM_BOT_TOKEN?: string;
}

export const onRequestGet: PagesFunction<Env> = async (context) => withRouteDatabase(context.env, async ({ db }) => {
  const request = context.request;
  const env = { ...context.env, DB: db };
  const gate = await requireOwner(request, env, db);
  if (gate.response) return gate.response;

  const checks: Record<string, unknown> = {};
  const secret = String(env.MASE_STREAM_BOT_WEBHOOK_SECRET || "").trim();
  checks.webhookSecretConfigured = Boolean(secret);
  checks.runtimeBotTokenConfigured = Boolean(String(env.MASE_STREAM_BOT_TOKEN || "").trim());

  let config = null;
  try {
    if (!secret) throw new Error("missing_secret");
    config = await loadMediaVaultConfig(env.DB, secret);
    checks.savedConfigDecrypts = Boolean(config);
    if (config) {
      checks.savedBotUsername = config.botUsername || "unknown";
      checks.vaultChatConfigured = Boolean(config.vaultChatId);
      checks.ownerChatConfigured = Boolean(config.adminChatId);
    }
  } catch {
    checks.savedConfigDecrypts = false;
    checks.configRead = "failed";
  }

  try {
    const counts = await env.DB.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status='staged' THEN 1 ELSE 0 END) AS staged,
        SUM(CASE WHEN status='published' AND rights_confirmed=1 THEN 1 ELSE 0 END) AS published_rights_confirmed
      FROM telegram_media_assets
    `).first<{ total: number; staged: number; published_rights_confirmed: number }>();
    checks.vaultDatabase = {
      reachable: true,
      total: Number(counts?.total || 0),
      staged: Number(counts?.staged || 0),
      publishedRightsConfirmed: Number(counts?.published_rights_confirmed || 0)
    };
  } catch {
    checks.vaultDatabase = { reachable: false };
  }

  const runtimeToken = String(env.MASE_STREAM_BOT_TOKEN || "").trim();
  const savedUsername = String(config?.botUsername || "").replace(/^@/, "").toLowerCase();
  if (runtimeToken) {
    try {
      const runtimeResponse = await fetch("https://api.telegram.org/bot" + runtimeToken + "/getMe");
      const runtimeData = await runtimeResponse.json().catch(() => ({})) as {
        ok?: boolean; description?: string; result?: Record<string, unknown>;
      };
      if (!runtimeResponse.ok || !runtimeData.ok) throw new Error(runtimeData.description || "Telegram getMe failed.");
      const runtimeUsername = String(runtimeData.result?.username || "");
      checks.runtimeBotIdentity = {
        reachable: true,
        username: runtimeUsername,
        matchesSavedBot: savedUsername ? runtimeUsername.replace(/^@/, "").toLowerCase() === savedUsername : null
      };
    } catch (error) {
      checks.runtimeBotIdentity = {
        reachable: false,
        reason: (error instanceof Error ? error.message : "Telegram getMe failed.").slice(0, 160)
      };
    }
  } else {
    checks.runtimeBotIdentity = { reachable: false, reason: "Runtime bot token is not configured." };
  }

  const token = String(config?.token || env.MASE_STREAM_BOT_TOKEN || "").trim();
  if (!token) {
    checks.telegramBot = { reachable: false, reason: "No usable bot token is configured." };
    return json({ ok: true, checks });
  }

  const telegramCall = async (method: string) => {
    const response = await fetch("https://api.telegram.org/bot" + token + "/" + method);
    const data = await response.json().catch(() => ({})) as {
      ok?: boolean;
      description?: string;
      result?: Record<string, unknown>;
    };
    if (!response.ok || !data.ok) throw new Error(data.description || "Telegram API request failed.");
    return data.result || {};
  };

  try {
    const me = await telegramCall("getMe");
    checks.telegramBot = {
      reachable: true,
      username: String(me.username || ""),
      expectedUsernameMatches: config?.botUsername
        ? String(me.username || "").replace(/^@/, "").toLowerCase() === config.botUsername.replace(/^@/, "").toLowerCase()
        : null
    };
  } catch (error) {
    checks.telegramBot = {
      reachable: false,
      reason: (error instanceof Error ? error.message : "Telegram API request failed.").slice(0, 160)
    };
  }

  try {
    const info = await telegramCall("getWebhookInfo");
    const expected = new URL("/api/telegram/media-vault", new URL(request.url).origin).toString();
    checks.telegramWebhook = {
      urlMatches: String(info.url || "") === expected,
      registered: Boolean(info.url),
      pendingUpdates: Number(info.pending_update_count || 0),
      lastErrorDate: info.last_error_date || null,
      lastErrorMessage: info.last_error_message || null,
      lastErrorAt: info.last_error_date
        ? new Date(Number(info.last_error_date) * 1000).toISOString()
        : null
    };
  } catch (error) {
    checks.telegramWebhook = {
      reachable: false,
      reason: (error instanceof Error ? error.message : "Telegram API request failed.").slice(0, 160)
    };
  }

  return json({ ok: true, checks });
});
