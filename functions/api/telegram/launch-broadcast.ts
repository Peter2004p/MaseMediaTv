import { withRouteDatabase } from "../../_shared/turso-runtime.ts";
import { Env, json, requireOwner } from "../auth/_shared";

type LaunchEnv = Env & {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_MINI_APP_URL?: string;
  TELEGRAM_WEBAPP_URL?: string;
};

type LaunchPost = {
  title: string;
  caption: string;
  mediaUrl: string;
  buttonLabel?: string;
  buttonUrl?: string;
  buttonEnabled?: boolean;
};

type TelegramResult = {
  ok?: boolean;
  description?: string;
  result?: { id?: number; title?: string; username?: string; message_id?: number; chat?: { id?: number; title?: string; username?: string } };
};

const OFFICIAL_CHANNELS = ["@MaseMediaTv", "@MoonDramaC"];

async function telegramCall(token: string, method: string, payload: Record<string, unknown>): Promise<TelegramResult> {
  const response = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await response.json().catch(() => ({})) as TelegramResult;
  if (!response.ok || data.ok !== true) throw new Error(data.description || "Telegram " + method + " failed (" + response.status + ")");
  return data;
}

export const onRequestPost: PagesFunction<LaunchEnv> = async (context) => withRouteDatabase(context.env, async ({ db }) => {
  const request = context.request;
  const env = { ...context.env, DB: db };
  const gate = await requireOwner(request, env, db);
  if (gate.response) return gate.response;
  const token = String(env.TELEGRAM_BOT_TOKEN || "").trim();
  if (!token) return json({ error: "TELEGRAM_BOT_TOKEN is not configured." }, 503);

  let body: { campaignId?: unknown; posts?: unknown };
  try { body = await request.json() as typeof body; }
  catch { return json({ error: "A valid JSON request body is required." }, 400); }

  const posts = Array.isArray(body.posts) ? body.posts as LaunchPost[] : [];
  if (posts.length !== 4) return json({ error: "Exactly four ordered launch posts are required." }, 400);
  for (const [index, post] of posts.entries()) {
    if (!post || typeof post.title !== "string" || !post.title.trim() ||
        typeof post.caption !== "string" || !post.caption.trim() ||
        typeof post.mediaUrl !== "string" || !/^https:\/\//i.test(post.mediaUrl.trim())) {
      return json({ error: "Post " + (index + 1) + " needs a title, caption and public HTTPS image URL." }, 400);
    }
    if (post.caption.length > 950) return json({ error: "Post " + (index + 1) + " caption must be 950 characters or fewer." }, 400);
    if (post.buttonEnabled !== false && post.buttonUrl && !/^https:\/\//i.test(String(post.buttonUrl).trim())) return json({ error: "Post " + (index + 1) + " button URL must use HTTPS." }, 400);
    if (post.buttonLabel && String(post.buttonLabel).length > 64) return json({ error: "Post " + (index + 1) + " button text must be 64 characters or fewer." }, 400);
  }

  const campaignId = String(body.campaignId || "masenet-miniapp-launch-2026").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
  if (!campaignId) return json({ error: "Invalid campaign ID." }, 400);

  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS telegram_launch_delivery_log (
    campaign_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    post_index INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    message_id INTEGER,
    error TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (campaign_id, chat_id, post_index)
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS telegram_subscribers (
    chat_id TEXT PRIMARY KEY, chat_type TEXT NOT NULL, title TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`).run();

  const registered = await env.DB.prepare(
    "SELECT chat_id,chat_type,title FROM telegram_subscribers WHERE active=1 AND chat_type IN ('channel','supergroup')"
  ).all<{ chat_id: string; chat_type: string; title: string | null }>();

  const destinations = new Map<string, { chatId: string; title: string }>();
  for (const row of registered.results || []) {
    if (row.chat_id) destinations.set(String(row.chat_id), { chatId: String(row.chat_id), title: String(row.title || row.chat_id) });
  }
  for (const username of OFFICIAL_CHANNELS) {
    try {
      const chat = await telegramCall(token, "getChat", { chat_id: username });
      const id = String(chat.result?.id || "");
      if (id) destinations.set(id, { chatId: id, title: String(chat.result?.title || username) });
    } catch (error) {
      console.warn("MaseNet launch could not resolve official channel", username, error instanceof Error ? error.message : String(error));
    }
  }
  if (!destinations.size) return json({
    campaignId, delivered: 0, failed: 0, channels: [],
    error: "No channels are registered or reachable. Add the bot as an administrator in each channel, then post /masenet_subscribe."
  }, 409);

  const appUrl = String(env.TELEGRAM_MINI_APP_URL || env.TELEGRAM_WEBAPP_URL || "https://masetv-cloudflare-migration.pages.dev").trim();
  const channelReports: Array<{ channel: string; postsDelivered: number; pinned: boolean; errors: string[] }> = [];
  let delivered = 0, failed = 0;

  for (const destination of destinations.values()) {
    const report = { channel: destination.title, postsDelivered: 0, pinned: false, errors: [] as string[] };
    for (let index = 0; index < posts.length; index++) {
      const post = posts[index];
      const previous = await env.DB.prepare(
        "SELECT status,message_id FROM telegram_launch_delivery_log WHERE campaign_id=? AND chat_id=? AND post_index=?"
      ).bind(campaignId, destination.chatId, index).first<{ status: string; message_id: number | null }>();
      if (previous?.status === "sent" || previous?.status === "pinned") {
        report.postsDelivered++;
        delivered++;
        if (index === 0 && previous.status === "pinned") report.pinned = true;
        continue;
      }
      if (index === 0 && previous?.status === "sent_unpinned" && previous.message_id) {
        try {
          await telegramCall(token, "pinChatMessage", { chat_id: destination.chatId, message_id: previous.message_id, disable_notification: true });
          await env.DB.prepare("UPDATE telegram_launch_delivery_log SET status='pinned',error=NULL,updated_at=datetime('now') WHERE campaign_id=? AND chat_id=? AND post_index=?")
            .bind(campaignId, destination.chatId, index).run();
          report.pinned = true;
        } catch (error) {
          const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
          await env.DB.prepare("UPDATE telegram_launch_delivery_log SET status='sent_unpinned',error=?,updated_at=datetime('now') WHERE campaign_id=? AND chat_id=? AND post_index=?")
            .bind(message, campaignId, destination.chatId, index).run();
          report.errors.push("Main post pin: " + message);
          failed++;
        }
        report.postsDelivered++;
        delivered++;
        continue;
      }

      await env.DB.prepare(`INSERT INTO telegram_launch_delivery_log (campaign_id,chat_id,post_index,status)
        VALUES (?,?,?,'sending')
        ON CONFLICT(campaign_id,chat_id,post_index) DO UPDATE SET status='sending',error=NULL,updated_at=datetime('now')`
      ).bind(campaignId, destination.chatId, index).run();

      const buttonEnabled = post.buttonEnabled !== false;
      const buttonUrl = String(post.buttonUrl || "").trim() || appUrl;
      const replyMarkup = buttonEnabled ? { inline_keyboard: [[{ text: String(post.buttonLabel || "🚀 Open MaseNet").trim().slice(0, 64) || "🚀 Open MaseNet", url: buttonUrl }]] } : undefined;
      try {
        const sent = await telegramCall(token, "sendPhoto", {
          chat_id: destination.chatId,
          photo: post.mediaUrl.trim(),
          caption: (post.title.trim() + "\n\n" + post.caption.trim()).slice(0, 1024),
          ...(replyMarkup ? { reply_markup: replyMarkup } : {})
        });
        const messageId = Number(sent.result?.message_id || 0);
        if (!messageId) throw new Error("Telegram did not return a message ID.");
        let status = "sent";
        await env.DB.prepare("UPDATE telegram_launch_delivery_log SET status=?,message_id=?,error=NULL,updated_at=datetime('now') WHERE campaign_id=? AND chat_id=? AND post_index=?")
          .bind(index === 0 ? "sent_unpinned" : status, messageId, campaignId, destination.chatId, index).run();
        report.postsDelivered++;
        delivered++;
        if (index === 0) {
          try {
            await telegramCall(token, "pinChatMessage", { chat_id: destination.chatId, message_id: messageId, disable_notification: true });
            await env.DB.prepare("UPDATE telegram_launch_delivery_log SET status='pinned',error=NULL,updated_at=datetime('now') WHERE campaign_id=? AND chat_id=? AND post_index=?")
              .bind(campaignId, destination.chatId, index).run();
            report.pinned = true;
          } catch (error) {
            const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
            await env.DB.prepare("UPDATE telegram_launch_delivery_log SET status='sent_unpinned',error=?,updated_at=datetime('now') WHERE campaign_id=? AND chat_id=? AND post_index=?")
              .bind(message, campaignId, destination.chatId, index).run();
            report.errors.push("Main post pin: " + message);
            failed++;
          }
        }
      } catch (error) {
        const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
        await env.DB.prepare("UPDATE telegram_launch_delivery_log SET status='failed',error=?,updated_at=datetime('now') WHERE campaign_id=? AND chat_id=? AND post_index=?")
          .bind(message, campaignId, destination.chatId, index).run();
        report.errors.push("Post " + (index + 1) + ": " + message);
        failed++;
        // Continue to the next channel/post so one permission or image failure does not stop all delivery.
      }
    }
    channelReports.push(report);
  }

  return json({
    campaignId,
    postsPlanned: 4,
    delivered,
    failed,
    channels: channelReports,
    note: "The first post is pinned separately in each destination when the bot has the required channel edit/pin permission. Re-running this campaign skips posts already delivered."
  });
});

export const onRequestGet: PagesFunction<LaunchEnv> = async (context) => withRouteDatabase(context.env, async ({ db }) => {
  const request = context.request;
  const env = { ...context.env, DB: db };
  const gate = await requireOwner(request, env, db);
  if (gate.response) return gate.response;
  return json({ service: "MaseNet Telegram launch broadcast", requiredPosts: 4, requiredSecrets: ["TELEGRAM_BOT_TOKEN"], destinations: "active registered channels and official MaseMediaTv/MoonDramaC channels" });
});
