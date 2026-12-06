import { withRouteDatabase } from "../../_shared/turso-runtime.ts";
import type { TursoRuntimeEnv } from "../../_shared/turso-runtime.ts";
import { json } from "../auth/_shared";
import { sendTelegramTitleNotifications } from "../_telegram-notifications";

interface Env extends TursoRuntimeEnv {
  MASE_STREAM_BOT_TOKEN?: string;
  MASE_STREAM_BOT_WEBHOOK_SECRET?: string;
  ADMIN_TELEGRAM_CHAT_ID?: string;
  TELEGRAM_BOT_TOKEN?: string;
}
type TelegramMessage = {
  chat?: { id?: number | string; type?: string };
  from?: { id?: number | string };
  text?: string;
  caption?: string;
};
type ParsedStream = {
  url: string; filename: string; title: string; year: string; kind: "movie" | "drama";
  season: number; episode: number; quality: string; codec: string; format: string; host: string;
};
const normalize = (value: unknown) => String(value ?? "").normalize("NFKC").toLowerCase()
  .replace(/[’']/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const telegram = async (env: Env, method: string, payload: Record<string, unknown>) => {
  const token = String(env.MASE_STREAM_BOT_TOKEN || "").trim();
  if (!token) throw new Error("Stream Manager bot token is not configured.");
  const response = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
  });
  const result = await response.json().catch(() => ({})) as { ok?: boolean; description?: string };
  if (!response.ok || !result.ok) throw new Error(result.description || "Telegram API request failed.");
  return result;
};
const recordVaultDeliveryFailure = async (
  env: Env, stage: string, error: unknown, tokenHashPrefix: string, mediaAssetId: string
) => {
  const raw = error instanceof Error ? error.message : String(error || "Unknown error");
  const safeMessage = raw
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/\b-?\d{7,}\b/g, "[redacted]")
    .slice(0, 240);
  console.error("MaseNet vault delivery failure", { stage, message: safeMessage });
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
      .bind(stage, safeMessage, tokenHashPrefix, mediaAssetId).run();
  } catch (diagnosticError) {
    console.error("MaseNet vault diagnostic persistence failed:", diagnosticError instanceof Error ? diagnosticError.message : "unknown error");
  }
};

export async function deliverVaultDownload(env: Env, chatId: string, rawToken: string): Promise<"delivered"|"invalid"|"failed"> {
  const token = rawToken.toLowerCase();
  if (!/^[a-f0-9]{48}$/.test(token)) return "invalid";
  let stage = "token_hash";
  let tokenHash = "";
  let mediaAssetId = "";
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    tokenHash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
    const claimMarker = "processing:" + Math.floor(Date.now() / 1000);
    stage = "token_claim";
    const claim = await env.DB.prepare(`
      UPDATE telegram_media_delivery_tokens SET used_at=?
      WHERE token_hash=? AND expires_at>datetime('now')
        AND (used_at IS NULL OR (substr(used_at,1,11)='processing:' AND CAST(substr(used_at,12) AS INTEGER)<unixepoch()-120))
        AND media_asset_id IN (SELECT id FROM telegram_media_assets WHERE status='published' AND rights_confirmed=1)
      RETURNING media_asset_id
    `).bind(claimMarker, tokenHash).first<{media_asset_id:string}>();
    if (!claim?.media_asset_id) return "invalid";
    mediaAssetId = claim.media_asset_id;
    const release = async () => {
      await env.DB.prepare("UPDATE telegram_media_delivery_tokens SET used_at=NULL WHERE token_hash=? AND used_at=?")
        .bind(tokenHash, claimMarker).run().catch(() => undefined);
    };
    stage = "asset_lookup";
    const asset = await env.DB.prepare(`
      SELECT a.vault_chat_id,a.vault_message_id,a.title,a.media_kind,a.season,a.episode,a.quality,
        COALESCE(t.name,a.title) AS catalog_title
      FROM telegram_media_assets a LEFT JOIN titles t ON t.id=a.title_id
      WHERE a.id=? AND a.status='published' AND a.rights_confirmed=1
    `).bind(mediaAssetId).first<{
      vault_chat_id:string;vault_message_id:number;title:string;media_kind:string;
      season:number;episode:number;quality:string;catalog_title:string
    }>();
    if (!asset?.vault_chat_id || !asset.vault_message_id) {
      await release();
      await recordVaultDeliveryFailure(env, stage, new Error("Published asset is missing its private Telegram message reference."), tokenHash.slice(0,12), mediaAssetId);
      return "failed";
    }
    const title = String(asset.catalog_title || asset.title || "MaseNet media").trim();
    const episode = asset.media_kind === "drama" && Number(asset.episode) > 0
      ? "Episode " + Number(asset.episode) + (Number(asset.season) > 1 ? " • Season " + Number(asset.season) : "") : "";
    const caption = [title, episode, asset.quality ? "(" + asset.quality + " ⚙)" : "", "By: @MaseMediaTv 🚀"].filter(Boolean).join("\n\n").slice(0,1024);
    stage = "telegram_copy";
    try {
      await telegram(env, "copyMessage", { chat_id:chatId, from_chat_id:asset.vault_chat_id, message_id:asset.vault_message_id, caption });
    } catch (error) {
      await release();
      await recordVaultDeliveryFailure(env, stage, error, tokenHash.slice(0,12), mediaAssetId);
      return "failed";
    }
    stage = "mark_token_used";
    await env.DB.prepare("UPDATE telegram_media_delivery_tokens SET used_at=datetime('now') WHERE token_hash=? AND used_at=?")
      .bind(tokenHash, claimMarker).run().catch(async error => {
        await recordVaultDeliveryFailure(env, stage, error, tokenHash.slice(0,12), mediaAssetId);
      });
    stage = "delivery_log";
    await env.DB.prepare("INSERT INTO telegram_media_delivery_logs(media_asset_id,chat_id) VALUES (?,?)")
      .bind(mediaAssetId, chatId).run().catch(async error => {
        await recordVaultDeliveryFailure(env, stage, error, tokenHash.slice(0,12), mediaAssetId);
      });
    return "delivered";
  } catch (error) {
    await recordVaultDeliveryFailure(env, stage, error, tokenHash.slice(0,12), mediaAssetId);
    throw error;
  }
}

/**
 * Read-only emergency delivery path used when D1 token writes are unavailable.
 * Only published assets with explicitly confirmed distribution rights can be sent.
 * This function intentionally performs no D1 writes.
 */
export async function deliverVaultAssetDirect(env: Env, chatId: string, rawAssetId: string): Promise<"delivered"|"unavailable"|"failed"> {
  const assetId = rawAssetId.toLowerCase();
  if (!/^[0-9a-f-]{36}$/.test(assetId)) return "unavailable";
  try {
    const asset = await env.DB.prepare(`
      SELECT a.vault_chat_id,a.vault_message_id,a.title,a.media_kind,a.season,a.episode,a.quality,
        COALESCE(t.name,a.title) AS catalog_title
      FROM telegram_media_assets a LEFT JOIN titles t ON t.id=a.title_id
      WHERE a.id=? AND a.status='published' AND a.rights_confirmed=1
    `).bind(assetId).first<{
      vault_chat_id:string;vault_message_id:number;title:string;media_kind:string;
      season:number;episode:number;quality:string;catalog_title:string
    }>();
    if (!asset?.vault_chat_id || !asset.vault_message_id) return "unavailable";
    const title = String(asset.catalog_title || asset.title || "MaseNet media").trim();
    const episode = asset.media_kind === "drama" && Number(asset.episode) > 0
      ? "Episode " + Number(asset.episode) + (Number(asset.season) > 1 ? " • Season " + Number(asset.season) : "") : "";
    const caption = [title, episode, asset.quality ? "(" + asset.quality + " ⚙)" : "", "By: @MaseMediaTv 🚀"]
      .filter(Boolean).join("\n\n").slice(0,1024);
    await telegram(env, "copyMessage", {
      chat_id:chatId, from_chat_id:asset.vault_chat_id, message_id:asset.vault_message_id, caption
    });
    return "delivered";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error || "Unknown error");
    console.error("MaseNet direct vault delivery failed:", message.replace(/bot\d+:[A-Za-z0-9_-]+/g, "[redacted]").slice(0,200));
    return "failed";
  }
}

const parseStream = (raw: string): ParsedStream | null => {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== "https:") return null;
  let filename = url.pathname.split("/").pop() || "";
  try { filename = decodeURIComponent(filename); } catch { return null; }
  filename = filename.replace(/\+/g, " ").trim();
  if (!/\.(?:mkv|mp4|m4v|webm)$/i.test(filename)) return null;

  const year = filename.match(/\b(19\d{2}|20\d{2})\b/)?.[1] || "";
  const quality = filename.match(/\b(2160p|1440p|1080p|720p|576p|540p|480p|360p)\b/i)?.[1]?.toLowerCase() || "Unknown";
  const codec = filename.match(/\b(x265|h265|hevc|x264|h264|av1)\b/i)?.[1]?.toLowerCase() || "Unknown";
  const format = filename.split(".").pop()?.toLowerCase() || "unknown";
  const se = filename.match(/\bS(\d{1,2})E(\d{1,3})\b/i);
  const cleanTitle = (value: string) => value
    .replace(/\.(?:mkv|mp4|m4v|webm)$/i, "")
    .replace(/\b(19\d{2}|20\d{2})\b/g, " ")
    .replace(/\b(2160p|1440p|1080p|720p|576p|540p|480p|360p|x265|h265|hevc|x264|h264|av1|10bit|8bit|hdr10?|hdr|web[- .]?dl|webrip|bluray|blu[- .]?ray|brrip|dvdrip|aac\d*|ddp?\d*|dts(?:-hd)?|proper|repack)\b/ig, " ")
    .replace(/^@[^\s-]+[-_]/, " ")
    .replace(/[\[\](){}]/g, " ")
    .replace(/[+_.-]+/g, " ").replace(/\s+/g, " ").trim();

  if (se) {
    const after = filename.slice((se.index || 0) + se[0].length).replace(/^[\s@._-]+|[\s._-]+$/g, "");
    const title = cleanTitle(after);
    if (!title) return null;
    return { url: raw, filename, title, year, kind: "drama", season: Number(se[1]), episode: Number(se[2]), quality, codec, format, host: url.hostname };
  }

  const title = cleanTitle(filename);
  if (!title) return null;
  return { url: raw, filename, title, year, kind: "movie", season: 0, episode: 0, quality, codec, format, host: url.hostname };
};
const extractUrl = (message: TelegramMessage) => {
  const text = String(message.text || message.caption || "");
  return text.match(/https:\/\/[^\s<>]+/i)?.[0]?.replace(/[),.]+$/, "") || "";
};
const inferCodec = (streamUrl: unknown): string => {
  if (typeof streamUrl !== "string" || !streamUrl) return "unknown";
  try {
    const filename = decodeURIComponent(new URL(streamUrl).pathname.split("/").pop() || "").replace(/\+/g, " ");
    return filename.match(/\b(x265|h265|hevc|x264|h264|av1)\b/i)?.[1]?.toLowerCase() || "unknown";
  } catch { return "unknown"; }
};
const findMatches = async (env: Env, parsed: ParsedStream) => {
  const kind = parsed.kind === "drama" ? "drama" : "movie";
  const rows = await env.DB.prepare("SELECT id,name,kind,metadata_json FROM titles WHERE kind=?")
    .bind(kind).all<{ id: string; name: string; kind: string; metadata_json: string }>();
  return (rows.results || []).filter(row => {
    if (normalize(row.name) !== normalize(parsed.title)) return false;
    if (!parsed.year) return true;
    try {
      const existingYear = String((JSON.parse(row.metadata_json || "{}") as Record<string, unknown>).year || "");
      return !existingYear || existingYear === parsed.year;
    } catch { return true; }
  });
};
const applyPending = async (env: Env, pendingId: string) => {
  // Season/episode 0/0 is reserved for a standalone movie in the existing pending table.
  const pending = await env.DB.prepare("UPDATE stream_manager_pending SET status='applying' WHERE id=? AND status='pending' RETURNING id,stream_url,title,year,season,episode,quality,codec,format,host")
    .bind(pendingId)
    .first<{ id: string; stream_url: string; title: string; year: string; season: number; episode: number; quality: string; codec: string; format: string; host: string }>();
  if (!pending) return { ok: false, message: "This item was already processed or has expired." };
  const isMovie = Number(pending.season) === 0 && Number(pending.episode) === 0;
  const kind = isMovie ? "movie" : "drama";
  const type = isMovie ? "Movie" : "Drama";
  try {
    const matches = await env.DB.prepare("SELECT id,name,kind,metadata_json FROM titles WHERE kind=?")
      .bind(kind).all<{ id: string; name: string; kind: string; metadata_json: string }>();
    const matching = (matches.results || []).filter(row => {
      if (normalize(row.name) !== normalize(pending.title)) return false;
      if (!pending.year) return true;
      try {
        const existingYear = String((JSON.parse(row.metadata_json || "{}") as Record<string, unknown>).year || "");
        return !existingYear || existingYear === pending.year;
      } catch { return true; }
    });
    let row = matching.length === 1 ? matching[0] : null;
    let metadata: Record<string, unknown> = {};
    if (row) {
      try { metadata = JSON.parse(row.metadata_json || "{}") as Record<string, unknown>; } catch {}
    } else if (matching.length > 1) {
      await env.DB.prepare("UPDATE stream_manager_pending SET status='needs_review',processed_at=datetime('now') WHERE id=? AND status='applying'")
        .bind(pendingId).run();
      return { ok: false, message: "More than one matching " + kind + " title exists. Resolve the duplicate titles in the Admin Library first." };
    }

    const episodes = Array.isArray(metadata.episodes) ? metadata.episodes as Record<string, unknown>[] : [];
    const streamVariant = {
      quality: pending.quality, codec: pending.codec, streamUrl: pending.stream_url,
      mimeType: pending.format === "mkv" ? "video/x-matroska" : pending.format === "m4v" ? "video/x-m4v" : pending.format === "webm" ? "video/webm" : "video/mp4"
    };
    let action: string;
    let episodeIndex = -1;

    if (!row) {
      const id = crypto.randomUUID();
      const firstEpisode = {
        id: crypto.randomUUID(), season: isMovie ? 1 : pending.season, episode: isMovie ? 1 : pending.episode,
        title: isMovie ? "Full Movie" : "Episode " + pending.episode,
        ...streamVariant, qualities: []
      };
      metadata = {
        id, name: pending.title, type, year: pending.year,
        quality: pending.quality, episodes: [firstEpisode]
      };
      await env.DB.prepare("INSERT INTO titles (id,name,kind,metadata_json) VALUES (?,?,?,?)")
        .bind(id, pending.title, kind, JSON.stringify(metadata)).run();
      action = isMovie ? "Created a new movie and added its stream" : "Created a new drama and added its first episode";
    } else {
      if (isMovie) {
        // The MaseNet title/player model represents a movie as one playable entry
        // inside its episodes array (season 1, episode 1).
        episodeIndex = episodes.findIndex(ep => Number(ep.season || 1) === 1 && Number(ep.episode || 1) === 1);
      } else {
        episodeIndex = episodes.findIndex(ep => Number(ep.season || 1) === pending.season && Number(ep.episode || 0) === pending.episode);
      }

      if (episodeIndex < 0) {
        episodes.push({
          id: crypto.randomUUID(), season: isMovie ? 1 : pending.season,
          episode: isMovie ? 1 : pending.episode,
          title: isMovie ? "Full Movie" : "Episode " + pending.episode,
          ...streamVariant, qualities: []
        });
        metadata.episodes = episodes;
        await env.DB.prepare("UPDATE titles SET metadata_json=?,updated_at=datetime('now') WHERE id=?")
          .bind(JSON.stringify(metadata), row.id).run();
        action = isMovie ? "Added a stream to the existing movie record" : "Added a new episode to the existing drama";
      } else {
        const episode = { ...episodes[episodeIndex] };
        const variants = Array.isArray(episode.qualities) ? episode.qualities as Record<string, unknown>[] : [];
        const existingRootCodec = String(episode.codec || inferCodec(episode.streamUrl)).toLowerCase();
        const metadataKnown = pending.quality.toLowerCase() !== "unknown" && pending.codec.toLowerCase() !== "unknown";
        const rootMatches = metadataKnown
          && String(episode.quality || "").toLowerCase() === pending.quality.toLowerCase()
          && existingRootCodec !== "unknown" && existingRootCodec === pending.codec.toLowerCase();
        const variantIndex = metadataKnown ? variants.findIndex(v => {
          const variantCodec = String(v.codec || inferCodec(v.streamUrl)).toLowerCase();
          return String(v.quality || "").toLowerCase() === pending.quality.toLowerCase()
            && variantCodec !== "unknown" && variantCodec === pending.codec.toLowerCase();
        }) : -1;
        if (rootMatches) {
          episodes[episodeIndex] = { ...episode, ...streamVariant };
          action = "Replaced the existing " + (isMovie ? "movie" : "episode") + " stream for the same quality and codec";
        } else if (variantIndex >= 0) {
          variants[variantIndex] = { ...variants[variantIndex], ...streamVariant };
          episodes[episodeIndex] = { ...episode, qualities: variants };
          action = "Replaced the matching quality and codec version";
        } else {
          variants.push(streamVariant);
          episodes[episodeIndex] = { ...episode, qualities: variants };
          action = "Added another quality/codec version to the existing " + (isMovie ? "movie" : "episode");
        }
        metadata.episodes = episodes;
        await env.DB.prepare("UPDATE titles SET metadata_json=?,updated_at=datetime('now') WHERE id=?")
          .bind(JSON.stringify(metadata), row.id).run();
      }
    }

    await env.DB.prepare("UPDATE stream_manager_pending SET status='applied',processed_at=datetime('now') WHERE id=? AND status='applying'")
      .bind(pendingId).run();
    if (!row) {
      await sendTelegramTitleNotifications(env, {
        id: String(metadata.id || ""), name: pending.title, type,
        year: pending.year, description: String(metadata.description || ""),
        posterUrl: String(metadata.posterUrl || "")
      }, true, []).catch(error => console.error("Stream Manager new-title notification failed:", error));
    } else if (!isMovie && episodeIndex < 0) {
      await sendTelegramTitleNotifications(env, {
        id: row.id, name: pending.title, type,
        year: String(metadata.year || pending.year || ""),
        description: String(metadata.description || ""),
        posterUrl: String(metadata.posterUrl || ""),
        telegramEpisodeChannelLink: String(metadata.telegramEpisodeChannelLink || ""),
        telegramEpisodeChannelChatId: String(metadata.telegramEpisodeChannelChatId || "")
      }, false, [{ season: pending.season, episode: pending.episode, title: "Episode " + pending.episode }])
        .catch(error => console.error("Stream Manager episode notification failed:", error));
    }
    const detail = isMovie
      ? "Movie: " + pending.title + (pending.year ? " (" + pending.year + ")" : "")
      : "Drama: " + pending.title + (pending.year ? " (" + pending.year + ")" : "") +
        "\nS" + String(pending.season).padStart(2, "0") + "E" + String(pending.episode).padStart(2, "0");
    return { ok: true, message: action + ".\n" + detail + "\n" + pending.quality + " · " + pending.codec };
  } catch (error) {
    await env.DB.prepare("UPDATE stream_manager_pending SET status='pending' WHERE id=? AND status='applying'")
      .bind(pendingId).run().catch(() => undefined);
    throw error;
  }
};

export const onRequestPost: PagesFunction<Env> = async (context) => withRouteDatabase(context.env, async ({ db }) => {
  const request = context.request;
  const env: Env = { ...context.env, DB: db };
  const token = String(env.MASE_STREAM_BOT_TOKEN || "").trim();
  const secret = String(env.MASE_STREAM_BOT_WEBHOOK_SECRET || "").trim();
  const adminId = String(env.ADMIN_TELEGRAM_CHAT_ID || "").trim();
  if (!token || !secret || !adminId) return json({ ok: false, error: "Stream Manager bot secrets or admin ID are not configured." }, 503);
  if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== secret) return json({ ok: false }, 401);
  const update = await request.json().catch(() => ({})) as {
    update_id?: number;
    message?: TelegramMessage;
    callback_query?: { id: string; data?: string; from?: { id?: number | string }; message?: { chat?: { id?: number | string } } };
  };
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS stream_manager_pending (
    id TEXT PRIMARY KEY, stream_url TEXT NOT NULL, filename TEXT NOT NULL, title TEXT NOT NULL,
    year TEXT NOT NULL DEFAULT '', season INTEGER NOT NULL, episode INTEGER NOT NULL,
    quality TEXT NOT NULL, codec TEXT NOT NULL, format TEXT NOT NULL, host TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', received_at TEXT NOT NULL DEFAULT(datetime('now')),
    processed_at TEXT
  )`).run();
  // Telegram retries webhook deliveries. Claim each update ID once so a retry
  // cannot create a second pending item or repeat a catalogue write.
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS stream_manager_updates (
    update_id INTEGER PRIMARY KEY, received_at TEXT NOT NULL DEFAULT(datetime('now'))
  )`).run();
  if (Number.isSafeInteger(update.update_id)) {
    const claimed = await env.DB.prepare("INSERT OR IGNORE INTO stream_manager_updates (update_id) VALUES (?)")
      .bind(update.update_id).run();
    if (Number(claimed.meta?.changes || 0) === 0) return json({ ok: true, duplicate: true });
  }
  if (update.callback_query) {
    const cb = update.callback_query;
    if (String(cb.from?.id || "") !== adminId) {
      await telegram(env, "answerCallbackQuery", { callback_query_id: cb.id, text: "Not authorised.", show_alert: true }).catch(() => undefined);
      return json({ ok: true });
    }
    const match = String(cb.data || "").match(/^(apply|ignore):([0-9a-f-]{36})$/i);
    if (!match) return json({ ok: true });
    await telegram(env, "answerCallbackQuery", { callback_query_id: cb.id, text: match[1] === "apply" ? "Applying catalogue update…" : "Submission dismissed." }).catch(() => undefined);
    if (match[1] === "ignore") {
      await env.DB.prepare("UPDATE stream_manager_pending SET status='ignored',processed_at=datetime('now') WHERE id=? AND status='pending'").bind(match[2]).run();
      return json({ ok: true });
    }
    const result = await applyPending(env, match[2]);
    const chatId = cb.message?.chat?.id;
    if (chatId) await telegram(env, "sendMessage", { chat_id: chatId, text: result.message });
    return json({ ok: true, applied: result.ok });
  }
  const message = update.message;
  const incoming = String(message?.text || message?.caption || "").trim();
  const chatId = String(message?.chat?.id || "");
  const downloadStart = incoming.match(/^\/start(?:@\w+)?\s+dl_([a-f0-9]{48})$/i);
  if (message?.chat?.type === "private" && chatId && downloadStart) {
    const delivery = await deliverVaultDownload(env, chatId, downloadStart[1]);
    const reply = delivery === "delivered"
      ? "✅ Your MaseNet file is ready. The published media has been delivered above."
      : delivery === "invalid"
        ? "This download link is invalid, expired, or already used. Return to MaseNet and request a fresh link."
        : "I couldn't deliver this file just now. Please tap the download link again or request a fresh link from MaseNet.";
    await telegram(env, "sendMessage", { chat_id:chatId, text:reply });
    return json({ ok:true, vaultDelivery:delivery });
  }
  if (!message || String(message.chat?.type || "") !== "private" || String(message.from?.id || "") !== adminId || String(message.chat?.id || "") !== adminId) {
    return json({ ok: true, ignored: true });
  }
  if (/^\/(start|help)(?:\s|$)/i.test(incoming)) {
    await telegram(env, "sendMessage", { chat_id: adminId, text: "MaseNet Stream Manager is ready. Forward a movie or drama Streamlink URL and I will automatically publish it. New titles and episodes are announced; matching quality/codec links are replaced, while different versions are added." });
    return json({ ok: true });
  }
  const rawUrl = extractUrl(message);
  const parsed = rawUrl ? parseStream(rawUrl) : null;
  if (!parsed) {
    await telegram(env, "sendMessage", { chat_id: adminId, text: "I couldn't identify a supported movie or drama Streamlink. Forward an HTTPS video URL with a recognisable title and MKV, MP4, M4V or WEBM extension. Drama filenames should include S01E01-style episode numbering." });
    return json({ ok: true, parsed: false });
  }
  const matches = await findMatches(env, parsed);
  const id = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO stream_manager_pending
    (id,stream_url,filename,title,year,season,episode,quality,codec,format,host)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).bind(id, parsed.url, parsed.filename, parsed.title, parsed.year, parsed.season, parsed.episode, parsed.quality, parsed.codec, parsed.format, parsed.host).run();
  const detail = parsed.kind === "movie"
    ? "🎞 Movie"
    : "📺 Drama · S" + String(parsed.season).padStart(2, "0") + "E" + String(parsed.episode).padStart(2, "0");
  const result = await applyPending(env, id);
  const text = result.ok
    ? "✅ AUTOMATICALLY PUBLISHED\n\n" + result.message
      + "\n\nQuality: " + parsed.quality + " · " + parsed.codec
      + "\nFormat: " + parsed.format.toUpperCase()
      + "\nHost: " + parsed.host
    : "⚠️ AUTOMATIC PUBLISHING NEEDS ATTENTION\n\n" + parsed.title
      + "\n" + detail + "\n" + result.message
      + "\n\nNo catalogue change was made. Please check this title in the Admin Library.";
  await telegram(env, "sendMessage", { chat_id: adminId, text, disable_web_page_preview: true });
  return json({ ok: true, parsed: true, automaticallyApplied: result.ok, pendingId: id });
});
