import { withRouteDatabase } from "../../_shared/turso-runtime.ts";
import { json, requireOwner, type Env as AuthEnv } from "../auth/_shared";
import { loadMediaVaultConfig } from "./_media-vault-config";

interface Env extends AuthEnv { MASE_STREAM_BOT_WEBHOOK_SECRET?: string; }

export const onRequestGet = async (context: { request: Request; env: Env }) => withRouteDatabase(context.env, async ({ db }) => {
  const request = context.request;
  const env = { ...context.env, DB: db };
  const gate = await requireOwner(request, env, db);
  if (gate.response) return gate.response;
  const origin = new URL(request.url).origin;
  const webhookUrl = new URL("/api/telegram/media-vault", origin).toString();
  const html = `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect MaseNet Media Vault</title><body style="font:16px system-ui;max-width:560px;margin:48px auto;padding:20px;background:#10131b;color:#f5f6fa"><h2>Connect MaseNet Media Vault</h2><p>This registers <b>@MaseNetStreamManagerBot</b> to receive your uploaded video and document files, copy them into the private Telegram vault, and stage them for your approval. It does not publish files automatically and does not change @MaseTv_Bot.</p><p style="overflow-wrap:anywhere;color:#aab4c8">${webhookUrl}</p><form method="post"><button style="padding:14px 20px;border:0;border-radius:12px;background:#5b7cfa;color:white;font-weight:700;font-size:16px">Register Media Vault upload webhook</button></form><p style="color:#aab4c8;font-size:13px">Uses the encrypted manager-bot credentials already saved in MaseNet. No token needs to be entered here.</p></body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" } });
});

export const onRequestPost = async (context: { request: Request; env: Env }) => withRouteDatabase(context.env, async ({ db }) => {
  const request = context.request;
  const env = { ...context.env, DB: db };
  let stage = "owner_authentication";
  try {
    const gate = await requireOwner(request, env, db);
    if (gate.response) return gate.response;
    stage = "origin_check";
    const origin = request.headers.get("Origin");
    if (!origin || origin !== new URL(request.url).origin) return json({ ok: false, error: "Same-origin confirmation is required." }, 403);

    stage = "secret_validation";
    const secret = String(env.MASE_STREAM_BOT_WEBHOOK_SECRET || "").trim();
    if (!secret) return json({ ok: false, error: "The Media Vault encryption secret is missing from Cloudflare Production." }, 503);
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(secret)) return json({ ok: false, error: "The configured webhook secret contains unsupported characters." }, 500);

    stage = "load_saved_bot_config";
    const config = await loadMediaVaultConfig(env.DB, secret);
    if (!config) return json({ ok: false, error: "Media Vault bot setup is incomplete. Reconnect and verify the manager bot in Media Vault settings first." }, 503);
    const webhookUrl = new URL("/api/telegram/media-vault", origin).toString();

    const callTelegram = async (method: string, payload?: Record<string, unknown>) => {
      const response = await fetch("https://api.telegram.org/bot" + config.token + "/" + method, {
        method: payload ? "POST" : "GET",
        headers: payload ? { "Content-Type": "application/json" } : undefined,
        body: payload ? JSON.stringify(payload) : undefined
      });
      const data = await response.json().catch(() => ({})) as { ok?: boolean; description?: string; result?: Record<string, unknown> };
      if (!response.ok || !data.ok) throw new Error(data.description || "Telegram API request failed.");
      return data.result || {};
    };

    stage = "telegram_set_webhook";
    await callTelegram("setWebhook", {
      url: webhookUrl,
      secret_token: secret,
      allowed_updates: ["message"],
      drop_pending_updates: false
    });
    stage = "telegram_verify_webhook";
    const info = await callTelegram("getWebhookInfo");
    if (String(info.url || "") !== webhookUrl) {
      return json({ ok: false, error: "Telegram accepted registration, but the Media Vault webhook URL did not verify. Please retry." }, 502);
    }
    return json({
      ok: true,
      message: "The MaseNet private Media Vault upload webhook is registered and verified.",
      webhook: info.url,
      pendingUpdates: Number(info.pending_update_count || 0),
      lastErrorDate: info.last_error_date || null,
      lastErrorMessage: info.last_error_message || null
    });
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error || "Unknown error");
    const safeMessage = raw.replace(/bot\d+:[A-Za-z0-9_-]+/g, "[redacted]").replace(/\b-?\d{7,}\b/g, "[redacted]").slice(0, 220);
    console.error("MaseNet Media Vault webhook registration failed", { stage, message: safeMessage });
    return json({ ok: false, error: "Webhook registration failed safely.", stage }, 500);
  }
});
