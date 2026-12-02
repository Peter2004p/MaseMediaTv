import { json } from "../auth/_shared";
import { loadMediaVaultConfig } from "../admin/_media-vault-config";
import { deliverVaultAssetDirect, deliverVaultDownload } from "./stream-manager";

interface Env {
  DB: D1Database;
  MASE_STREAM_BOT_WEBHOOK_SECRET?: string;
  MASE_STREAM_BOT_TOKEN?: string;
}
type TgFile = { file_id?: string; file_unique_id?: string; file_name?: string; file_size?: number; mime_type?: string };
type TgMessage = {
  message_id?: number;
  chat?: { id?: number | string; type?: string };
  from?: { id?: number | string };
  text?: string;
  caption?: string;
  video?: TgFile;
  document?: TgFile;
};
const telegram = async (env: Env, method: string, payload: Record<string, unknown>) => {
  const token = String(env.MASE_STREAM_BOT_TOKEN || "").trim();
  if (!token) throw new Error("Stream Manager bot token is not configured.");
  const response = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
  });
  const data = await response.json().catch(() => ({})) as { ok?: boolean; description?: string; result?: any };
  if (!response.ok || !data.ok) throw new Error(data.description || "Telegram " + method + " failed.");
  return data.result;
};
const clean = (s: string) => s.replace(/\.(mkv|mp4|m4v|webm|mov)$/i, "")
  .replace(/[._]+/g, " ").replace(/\s+/g, " ").trim();
const parseMetadata = (fileName: string, caption: string) => {
  const combined = (caption + "\n" + fileName).trim();
  const seasonEpisode = combined.match(/\bS(\d{1,2})\s*E(\d{1,3})\b/i);
  const explicitTitle = caption.match(/(?:^|\n)\s*(?:title|name)\s*:\s*(.+)/i)?.[1]?.trim();
  const rawName = explicitTitle || clean(fileName);
  const title = rawName
    .replace(/\bS\d{1,2}\s*E\d{1,3}\b/ig, " ")
    .replace(/\b(2160p|1440p|1080p|720p|576p|540p|480p|360p|x265|h265|hevc|x264|h264|av1|10bit|8bit)\b/ig, " ")
    .replace(/\b(19\d{2}|20\d{2})\b/g, " ")
    .replace(/\s+/g, " ").trim();
  const quality = combined.match(/\b(2160p|1440p|1080p|720p|576p|540p|480p|360p)\b/i)?.[1]?.toLowerCase() || "Unknown";
  const codec = combined.match(/\b(x265|h265|hevc|x264|h264|av1)\b/i)?.[1]?.toLowerCase() || "Unknown";
  const year = Number(combined.match(/\b(19\d{2}|20\d{2})\b/)?.[1] || 0) || null;
  const season = seasonEpisode ? Number(seasonEpisode[1]) : 0;
  const episode = seasonEpisode ? Number(seasonEpisode[2]) : 0;
  const kind = seasonEpisode || /(?:^|\n)\s*type\s*:\s*drama/i.test(caption) ? "drama" : "movie";
  const language = caption.match(/(?:^|\n)\s*language\s*:\s*(.+)/i)?.[1]?.trim() || "Unknown";
  return { title: title || "Untitled upload", year, season, episode, kind, quality, codec, language };
};
const reply = (env: Env, chatId: string | number, text: string, markup?: unknown) =>
  telegram(env, "sendMessage", { chat_id: chatId, text, ...(markup ? { reply_markup: markup } : {}) });

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  let webhookStage = "request_parse";
  let failureReplyEnv: Env | null = null;
  let failureReplyChatId: string | number | null = null;
  try {
  const secret = String(env.MASE_STREAM_BOT_WEBHOOK_SECRET || "").trim();
  if (!secret) return json({ ok: false, error: "Media Vault encryption is not configured." }, 503);
  if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== secret) return json({ ok: false }, 401);
  webhookStage = "request_parse";
  const update = await request.json().catch(() => ({})) as { update_id?: number; message?: TgMessage };
  const msg = update.message;
  const incomingText = String(msg?.text || "").trim();
  // Plain help/start replies must not depend on D1 or encrypted owner settings.
  // The runtime bot token is already checked by the owner health endpoint.
  if (msg?.chat?.type === "private" && msg.chat?.id &&
      /^\/(?:start|help)(?:@\w+)?(?:\s.*)?$/i.test(incomingText) &&
      String(env.MASE_STREAM_BOT_TOKEN || "").trim()) {
    webhookStage = "send_user_welcome";
    await reply(env, msg.chat.id,
      "Welcome to MaseNet Stream Manager.\n\nTo receive a file, return to MaseNet, open an approved title, and tap Download. The download link will send the approved file here.\n\nFor account or download problems, contact MaseNet support.\n\nThis bot only delivers files approved for distribution.");
    return json({ ok: true, help: true, mode: "user-welcome-read-only" });
  }
  // Download deep links and owner uploads may need the saved encrypted config.
  webhookStage = "config_load";
  const config = await loadMediaVaultConfig(env.DB, secret).catch((error) => {
    console.error("MaseNet Media Vault config lookup failed:", error instanceof Error ? error.message : "unknown error");
    return null;
  });
  const runtimeToken = String(config?.token || env.MASE_STREAM_BOT_TOKEN || "").trim();
  const runtimeEnv: Env = { ...env, MASE_STREAM_BOT_TOKEN: runtimeToken };
  failureReplyEnv = runtimeEnv;
  const directStart = incomingText.match(/^\/start(?:@\w+)?\s+media_([a-f0-9-]{36})$/i);
  if (msg?.chat?.type === "private" && msg.chat?.id && directStart) {
    webhookStage = "direct_vault_delivery";
    if (!runtimeToken) return json({ ok: false, error: "Download bot token is not configured." }, 503);
    const delivery = await deliverVaultAssetDirect(runtimeEnv, String(msg.chat.id), directStart[1]);
    const deliveryReply = delivery === "delivered"
      ? "✅ Your MaseNet file is ready. The approved media has been delivered above."
      : delivery === "unavailable"
        ? "This file is not available for delivery. It may not be published or rights-confirmed."
        : "MaseNet couldn't send this file right now. Please try again shortly.";
    await reply(runtimeEnv, msg.chat.id, deliveryReply);
    return json({ ok: true, vaultDelivery: delivery, mode: "direct-read-only" });
  }
  const downloadStart = incomingText.match(/^\/start(?:@\w+)?\s+dl_([a-f0-9]{48})$/i);
  if (msg?.chat?.type === "private" && msg.chat?.id && downloadStart) {
    webhookStage = "download_delivery";
    if (!runtimeToken) {
      console.error("MaseNet download command received but no Stream Manager bot token is available.");
      return json({ ok: false, error: "Download bot token is not configured." }, 503);
    }
    try {
      const delivery = await deliverVaultDownload(runtimeEnv, String(msg.chat.id), downloadStart[1]);
      const deliveryReply = delivery === "delivered"
        ? "✅ Your MaseNet file is ready. The published media has been delivered above."
        : delivery === "invalid"
          ? "This download link is invalid, expired, or already used. Return to MaseNet and request a fresh link."
          : "I couldn't deliver this file just now. Please request a fresh download link from MaseNet.";
      await reply(runtimeEnv, msg.chat.id, deliveryReply);
      return json({ ok: true, vaultDelivery: delivery });
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error || "Unknown error");
      const safeMessage = raw.replace(/bot\\d+:[A-Za-z0-9_-]+/g, "[redacted]").replace(/\\b-?\\d{7,}\\b/g, "[redacted]").slice(0, 240);
      console.error("MaseNet Telegram vault delivery handler failed:", safeMessage);
      let failureReplySent = false;
      try {
        await reply(runtimeEnv, msg.chat.id, "MaseNet couldn't complete this download right now. Please return to the website and request a fresh link.");
        failureReplySent = true;
      } catch (replyError) {
        const replyMessage = replyError instanceof Error ? replyError.message : "unknown error";
        console.error("MaseNet download failure reply failed:", replyMessage.replace(/bot\\d+:[A-Za-z0-9_-]+/g, "[redacted]").replace(/\\b-?\\d{7,}\\b/g, "[redacted]").slice(0, 160));
      }
      try {
        await env.DB.prepare(`CREATE TABLE IF NOT EXISTS telegram_media_delivery_diagnostics (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          stage TEXT NOT NULL,
          error_message TEXT NOT NULL,
          token_hash_prefix TEXT NOT NULL DEFAULT '',
          media_asset_id TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL DEFAULT(datetime('now'))
        )`).run();
        await env.DB.prepare(`INSERT INTO telegram_media_delivery_diagnostics
          (stage,error_message,token_hash_prefix,media_asset_id) VALUES (?,?,?,?)`)
          .bind("webhook:download_delivery", safeMessage, "", "").run();
      } catch (diagnosticError) {
        const diagnosticMessage = diagnosticError instanceof Error ? diagnosticError.message : "unknown error";
        console.error("MaseNet download diagnostic write failed:", diagnosticMessage.slice(0, 160));
      }
      // Once Telegram has received the failure notice, acknowledge this update.
      // Otherwise Telegram retries the same failed command and blocks newer updates.
      return json({ ok: failureReplySent, vaultDelivery: "error", acknowledged: failureReplySent }, failureReplySent ? 200 : 500);
    }
  }
  if (!config) return json({ ok: false, error: "Media Vault manager bot setup is incomplete." }, 503);
  const adminId = config.adminChatId;
  const vaultChatId = config.vaultChatId;
  if (!msg || String(msg.chat?.type || "") !== "private" ||
      String(msg.from?.id || "") !== adminId || String(msg.chat?.id || "") !== adminId) {
    return json({ ok: true, ignored: true });
  }
  failureReplyChatId = adminId;
  webhookStage = "ensure_media_tables";
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS telegram_media_assets (
    id TEXT PRIMARY KEY, title_id TEXT, media_kind TEXT NOT NULL, title TEXT NOT NULL,
    release_year INTEGER, season INTEGER NOT NULL DEFAULT 0, episode INTEGER NOT NULL DEFAULT 0,
    episode_title TEXT, quality TEXT NOT NULL DEFAULT 'Unknown', codec TEXT NOT NULL DEFAULT 'Unknown',
    container_format TEXT NOT NULL DEFAULT 'Unknown', language TEXT NOT NULL DEFAULT 'Unknown',
    file_name TEXT NOT NULL, file_size INTEGER, mime_type TEXT, vault_chat_id TEXT NOT NULL,
    vault_message_id INTEGER NOT NULL, file_unique_id TEXT, source_update_id INTEGER UNIQUE, source_bot TEXT NOT NULL DEFAULT 'MaseNetStreamManagerBot',
    status TEXT NOT NULL DEFAULT 'staged', rights_confirmed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(vault_chat_id,vault_message_id)
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS telegram_media_updates (
    update_id INTEGER PRIMARY KEY, created_at TEXT NOT NULL DEFAULT(datetime('now'))
  )`).run();
  webhookStage = "deduplicate_update";
  const updateId = Number.isSafeInteger(update.update_id) ? Number(update.update_id) : null;
  if (updateId !== null) {
    const prior = await env.DB.prepare("SELECT id FROM telegram_media_assets WHERE source_update_id=?").bind(updateId).first<{id:string}>();
    if (prior) return json({ ok:true, duplicate:true, mediaId:prior.id });
  }
  const incoming = msg.video || msg.document;
  if (!incoming?.file_id || !msg.message_id) {
    webhookStage = "send_admin_welcome";
    await reply(runtimeEnv, adminId, "🎬 MaseNet Media Vault is ready. Send a video or document file here. I will store it in the private vault and organise its metadata.\n\nBest filename format: Title (2026) S01E02 1080p x265.mkv\nFor a movie, omit SxxExx. You can add a caption with Title:, Type:, and Language:.");
    return json({ ok: true, help: true });
  }
  const fileName = String(incoming.file_name || (msg.video ? "video.mp4" : "document.bin")).slice(0, 255);
  const caption = String(msg.caption || "").slice(0, 1500);
  const meta = parseMetadata(fileName, caption);
  // Telegram file_unique_id is stable across bots. Use it with the parsed
  // identity fields to avoid copying the same upload into the private vault twice.
  const fileUniqueId = String(incoming.file_unique_id || "").trim();
  if (fileUniqueId) {
    const duplicate = await env.DB.prepare(
      "SELECT id FROM telegram_media_assets WHERE vault_chat_id=? AND file_unique_id=? AND title=? AND season=? AND episode=? AND quality=? AND codec=? LIMIT 1"
    ).bind(vaultChatId, fileUniqueId, meta.title, meta.season, meta.episode, meta.quality, meta.codec).first<{id:string}>();
    if (duplicate) {
      await reply(runtimeEnv, adminId,
        "ℹ️ This exact media file is already in the private vault. I did not create another copy.\nVault ID: " + duplicate.id);
      return json({ ok:true, duplicate:true, mediaId:duplicate.id });
    }
  }
  // Claim each Telegram update before calling copyMessage. Telegram retries
  // webhook updates, and concurrent retries must not create multiple vault copies.
  if (updateId !== null) {
    await env.DB.prepare(
      "DELETE FROM telegram_media_updates WHERE created_at < datetime('now','-10 minutes') AND NOT EXISTS (SELECT 1 FROM telegram_media_assets WHERE source_update_id=telegram_media_updates.update_id)"
    ).run();
    const claim = await env.DB.prepare(
      "INSERT OR IGNORE INTO telegram_media_updates(update_id) VALUES (?)"
    ).bind(updateId).run();
    if (!Number(claim.meta?.changes || 0)) {
      const completed = await env.DB.prepare(
        "SELECT id FROM telegram_media_assets WHERE source_update_id=?"
      ).bind(updateId).first<{id:string}>();
      return json({ ok:true, duplicate:true, processing:!completed, ...(completed ? {mediaId:completed.id} : {}) });
    }
  }
  let copied: { message_id?: number };
  webhookStage = "copy_to_private_vault";
  try {
    copied = await telegram(runtimeEnv, "copyMessage", {
      chat_id: vaultChatId, from_chat_id: adminId, message_id: msg.message_id,
      disable_notification: true
    }) as { message_id?: number };
    if (!copied?.message_id) throw new Error("Telegram did not return a vault message reference.");
  } catch (error) {
    const copyError = error instanceof Error ? error.message : String(error || "");
    // Telegram can occasionally reject a valid incoming update's source message
    // as unavailable to copy. The bot already has the file_id from that update,
    // so send the same original file directly into the vault as a safe fallback.
    if (/message to copy not found/i.test(copyError) && incoming.file_id) {
      try {
        copied = await telegram(runtimeEnv, msg.video ? "sendVideo" : "sendDocument", {
          chat_id: vaultChatId,
          ...(msg.video ? { video: incoming.file_id } : { document: incoming.file_id }),
          caption: String(msg.caption || fileName).slice(0, 1024),
          disable_notification: true
        }) as { message_id?: number };
        if (!copied?.message_id) throw new Error("Telegram did not return a fallback vault message reference.");
      } catch (fallbackError) {
        if (updateId !== null) {
          await env.DB.prepare("DELETE FROM telegram_media_updates WHERE update_id=?").bind(updateId).run().catch(()=>{});
        }
        throw fallbackError;
      }
    } else {
      if (updateId !== null) {
        await env.DB.prepare("DELETE FROM telegram_media_updates WHERE update_id=?").bind(updateId).run().catch(()=>{});
      }
      throw error;
    }
  }
  const id = crypto.randomUUID();
  const format = fileName.split(".").pop()?.toLowerCase() || "unknown";
  await env.DB.prepare(`INSERT INTO telegram_media_assets
    (id,media_kind,title,release_year,season,episode,quality,codec,language,container_format,file_name,file_size,mime_type,vault_chat_id,vault_message_id,file_unique_id,source_update_id,status)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'staged')`)
    .bind(id, meta.kind, meta.title, meta.year, meta.season, meta.episode, meta.quality, meta.codec,
      meta.language, format, fileName, Number(incoming.file_size || 0) || null, String(incoming.mime_type || ""), vaultChatId,
      copied.message_id, String(incoming.file_unique_id || ""), updateId).run();
  const category = meta.kind === "movie" ? "🎞 MOVIE" : "📺 DRAMA EPISODE";
  const episode = meta.kind === "drama" ? "\nEpisode: S" + String(meta.season).padStart(2,"0") + "E" + String(meta.episode).padStart(2,"0") : "";
  webhookStage = "send_upload_confirmation";
  await reply(runtimeEnv, adminId,
    "✅ STORED IN PRIVATE TELEGRAM VAULT\n\n" + category + "\nTitle: " + meta.title +
    (meta.year ? "\nYear: " + meta.year : "") + episode + "\nQuality: " + meta.quality +
    "\nCodec: " + meta.codec + "\nFormat: " + format.toUpperCase() +
    "\n\nStatus: STAGED — not yet visible to MaseNet users.\nVault ID: " + id +
    "\n\nThe file is safely referenced by its private Telegram message. Website publishing and public-bot delivery remain disabled until the title is approved and rights are confirmed.");
  return json({ ok: true, stored: true, mediaId: id, status: "staged" });
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error || "Unknown error");
    const safeMessage = raw.replace(/bot\\d+:[A-Za-z0-9_-]+/g, "[redacted]").replace(/\\b-?\\d{7,}\\b/g, "[redacted]").slice(0, 240);
    console.error("MaseNet Media Vault webhook failure", { stage: webhookStage, message: safeMessage });
    try {
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS telegram_media_delivery_diagnostics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        stage TEXT NOT NULL,
        error_message TEXT NOT NULL,
        token_hash_prefix TEXT NOT NULL DEFAULT '',
        media_asset_id TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT(datetime('now'))
      )`).run();
      await env.DB.prepare(`INSERT INTO telegram_media_delivery_diagnostics
        (stage,error_message,token_hash_prefix,media_asset_id) VALUES (?,?,?,?)`)
        .bind("webhook:" + webhookStage, safeMessage, "", "").run();
    } catch (diagnosticError) {
      console.error("MaseNet Media Vault webhook diagnostic write failed:", diagnosticError instanceof Error ? diagnosticError.message : "unknown error");
    }
    let acknowledged = false;
    if (failureReplyEnv && failureReplyChatId !== null) {
      try {
        const quotaBlocked = /D1.*(daily row write limit|free tier)/i.test(raw);
        await reply(
          failureReplyEnv,
          failureReplyChatId,
          quotaBlocked
            ? "⚠️ MaseNet received your upload message, but Cloudflare's free database write limit has been reached today. The file may not be registered in Media Vault yet. Please pause further uploads for now. The limit resets at 01:00 Nigeria time; after that, check Media Vault before resending anything so we avoid duplicates."
            : "⚠️ MaseNet received your upload, but couldn't finish registering it. Please don't resend the whole batch yet. Check Media Vault or contact support with this message so we can avoid duplicate files."
        );
        acknowledged = true;
      } catch (replyError) {
        console.error("MaseNet upload failure reply failed:", replyError instanceof Error ? replyError.message.slice(0, 160) : "unknown error");
      }
    }
    return json({ ok: acknowledged, error: "Media Vault webhook handler failed.", stage: webhookStage, acknowledged }, acknowledged ? 200 : 500);
  }
};
