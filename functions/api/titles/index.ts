import { withRouteDatabase } from "../../_shared/turso-runtime.ts";
import { Env, json, requireAdmin } from "../auth/_shared";
import { notifyMatchingMissingTitleRequests } from "../../_telegram-missing-requests";
const validateExternalEpisodeLinks = (episodes: unknown, requestUrl: string): string | null => {
  if (!Array.isArray(episodes)) return null;
  const ownOrigin = new URL(requestUrl).origin;
  for (const episode of episodes) {
    if (!episode || typeof episode !== "object" || Array.isArray(episode)) continue;
    const item = episode as Record<string, unknown>;
    const variants = Array.isArray(item.qualities) ? item.qualities as Record<string, unknown>[] : [];
    const sources = [item.streamUrl, item.downloadUrl, ...variants.flatMap(v => [v.streamUrl, v.downloadUrl])];
    for (const source of sources) {
      if (typeof source !== "string" || !source.trim()) continue;
      try {
        const url = new URL(source);
        if (url.protocol !== "https:") return "Movie and drama sources must use HTTPS.";
        if (url.origin === ownOrigin && url.pathname === "/api/media/file") return "MaseNet-hosted video files are disabled. Save an external HTTPS source URL instead.";
      } catch { return "Every movie and drama source must be a valid absolute HTTPS URL."; }
    }
  }
  return null;
};
type StoredTitle = { id: string; name: string; kind: string; metadata_json: string; created_at: string };
const normalizeTitleType = (...values: unknown[]): "Movie" | "Drama" => {
  for (const value of values) {
    const type = String(value ?? "").trim().toLowerCase().replace(/[_-]+/g, " ");
    if (["drama", "dramas", "series", "tv series", "tv show", "show", "episode"].includes(type)) return "Drama";
    if (["movie", "movies", "film", "films", "feature film"].includes(type)) return "Movie";
  }
  return "Movie";
});
export const onRequestGet: PagesFunction<Env> = async (context) => withRouteDatabase(context.env, async ({ db }) => {
  const env = { ...context.env, DB: db };
  const rows = await env.DB.prepare("SELECT id,name,kind,metadata_json,created_at FROM titles ORDER BY created_at DESC").all<StoredTitle>();
  const titles = (rows.results || []).map((row) => {
    let metadata: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.metadata_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) metadata = parsed as Record<string, unknown>;
    } catch { /* Fall back to the canonical database columns. */ }
    // The database columns are authoritative for identity. A malformed or older
    // metadata payload must not make a published card impossible to open.
    const episodes = Array.isArray(metadata.episodes)
      ? metadata.episodes.filter((episode): episode is Record<string, unknown> => !!episode && typeof episode === "object" && !Array.isArray(episode)).map((episode, index) => ({
          ...episode,
          id: String(episode.id || row.id + "-episode-" + (index + 1)),
          title: String(episode.title || episode.name || ("Episode " + (index + 1))),
          season: Number(episode.season) || 1,
          episode: Number(episode.episode) || index + 1,
          quality: String(episode.quality || metadata.quality || "720p"),
          streamUrl: typeof episode.streamUrl === "string" ? episode.streamUrl : "",
        }))
      : [];
    return {
      ...metadata,
      id: row.id,
      name: String(metadata.name || row.name || "Untitled"),
      type: normalizeTitleType(metadata.type, row.kind),
      description: typeof metadata.description === "string" ? metadata.description : "",
      year: String(metadata.year || ""),
      posterUrl: typeof metadata.posterUrl === "string" ? metadata.posterUrl : "",
      quality: String(metadata.quality || episodes[0]?.quality || "720p"),
      episodes,
    };
  });
  // Keep movies as individual records. Only drama records are merged into series folders.
  const grouped = new Map<string, Record<string, unknown>>();
  const standaloneMovies: Record<string, unknown>[] = [];
  for (const rawTitle of titles as Record<string, unknown>[]) {
    const title: Record<string, unknown> = { ...rawTitle, type: normalizeTitleType(rawTitle.type) };
    if (title.type !== "Drama") {
      standaloneMovies.push(title);
      continue;
    }
    const normalizedName = String(title.name || "").normalize("NFKC").toLowerCase().replace(/[’']/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const key = "drama|" + (normalizedName || String(title.id || crypto.randomUUID()));
    const current = grouped.get(key);
    if (!current) { grouped.set(key, title); continue; }
    const all = [...(Array.isArray(current.episodes) ? current.episodes as Record<string, unknown>[] : []), ...(Array.isArray(title.episodes) ? title.episodes as Record<string, unknown>[] : [])];
    const seen = new Map<string, Record<string, unknown>>();
    for (const ep of all) {
      const episodeKey = String(ep.season || 1) + "|" + String(ep.episode || 1) + "|" + String(ep.quality || "");
      if (!seen.has(episodeKey)) seen.set(episodeKey, ep);
    }
    current.episodes = [...seen.values()].sort((a,b) => Number(a.season||1)-Number(b.season||1) || Number(a.episode||1)-Number(b.episode||1));
    for (const field of ["description","posterUrl","posterPath","trailerUrl","year"]) if (!current[field] && title[field]) current[field] = title[field];
  }
  return Response.json({ titles: [...standaloneMovies, ...grouped.values()] }, { headers: { "Cache-Control": "public, max-age=20, s-maxage=30, stale-while-revalidate=120" } });
});
export const onRequestPost: PagesFunction<Env> = async (context) => withRouteDatabase(context.env, async ({ db }) => {
  const request = context.request;
  const env = { ...context.env, DB: db };
  const gate = await requireAdmin(request, env, db); if (gate.response) return gate.response;
  const body = await request.json() as Record<string, unknown>;
  const sourceError = validateExternalEpisodeLinks(body.episodes, request.url);
  if (sourceError) return json({ error: sourceError }, 400);
  if (typeof body.name !== "string" || !body.name.trim()) return json({ error: "A title name is required." }, 400);
  const kind = normalizeTitleType(body.type) === "Drama" ? "drama" : "movie";
  // POST is create-only. Updates must use PUT with the explicit title ID.
  // Matching records by name here can silently overwrite another title's poster/trailer
  // when names normalize to the same value. The admin UI handles intentional same-title
  // episode merges before calling this endpoint.
  const id = typeof body.id === "string" && body.id ? body.id : crypto.randomUUID();
  const title: Record<string, unknown> = { ...body, id };
  await env.DB.prepare("INSERT INTO titles (id,name,kind,metadata_json) VALUES (?,?,?,?)")
    .bind(id, String(title.name), kind, JSON.stringify(title)).run();
  const missingTitleNotifications = await notifyMatchingMissingTitleRequests(env, String(title.name));

  // Notify opted-in private chats and explicitly registered channels. Existing episodes
  // are compared by season/episode number so edits do not resend old announcements.
  const config = env as Env & { TELEGRAM_BOT_TOKEN?: string; TELEGRAM_MINI_APP_URL?: string; TELEGRAM_WEBAPP_URL?: string };
  const token = config.TELEGRAM_BOT_TOKEN;
  const telegramNotifications = { attempted: false, delivered: 0, failed: 0 };
  const previousEpisodeKeys = new Set<string>();
  const allEpisodes = (Array.isArray(title.episodes) ? title.episodes : []) as Record<string, unknown>[];
  const newEpisodes = allEpisodes.filter(ep => !previousEpisodeKeys.has(String(ep.season || 1) + "|" + String(ep.episode || 1)));
  const isNewTitle = true;
  const followedTelegramChats:string[]=[];

  if (token && (isNewTitle || newEpisodes.length)) {
    try {
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS telegram_subscribers (
        chat_id TEXT PRIMARY KEY, chat_type TEXT NOT NULL, title TEXT,
        active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`).run();
      // Private bot subscribers are the primary notification audience. Include
      // registered channels/groups as well, while respecting active=0 opt-outs.
      const subscriberTargets = await env.DB.prepare("SELECT chat_id FROM telegram_subscribers WHERE active=1 AND chat_type IN ('private','channel','supergroup')").all<{chat_id:string}>();
      const targetIds=[...(subscriberTargets.results||[]).map(x=>x.chat_id),...(!isNewTitle?followedTelegramChats:[])];
      const targets={results:[...new Set(targetIds)].map(chat_id=>({chat_id}))};
      // Telegram notifications must open the Mini App, not the public website.
      // startapp is passed through Telegram's configured main Mini App for this bot.
      const botUsername = "MaseTv_Bot";
      const appLink = "https://t.me/" + botUsername + "?startapp=" + encodeURIComponent("title_" + String(title.id || id));
      const announcement = isNewTitle
        ? "🎬 NEW " + (kind === "drama" ? "DRAMA" : "MOVIE") + " ON MASETV\n\n" + String(title.name).trim().slice(0,180) + (title.year ? " (" + String(title.year).slice(0,4) + ")" : "") + (typeof title.description === "string" && title.description.trim() ? "\n\n" + title.description.trim().slice(0,500) : "") + "\n\n▶️ Watch in MaseNet on Telegram: " + appLink
        : "🍿 NEW EPISODE\n\n" + String(title.name).trim().slice(0,180) + "\n" + newEpisodes.map(ep => "Season " + String(ep.season || 1) + " · Episode " + String(ep.episode || "?") + (ep.title ? " — " + String(ep.title).slice(0,100) : "")).join("\n") + "\n\n▶️ Open in MaseNet on Telegram: " + appLink;
      telegramNotifications.attempted = true;
      for (const target of targets.results || []) {
        try {
          const poster = typeof title.posterUrl === "string" ? title.posterUrl.trim() : "";
          const canSendPoster = isNewTitle && /^https:\/\//i.test(poster);
          const method = canSendPoster ? "sendPhoto" : "sendMessage";
          const payload: Record<string, unknown> = canSendPoster
            ? { chat_id: target.chat_id, photo: poster, caption: announcement.slice(0,1024) }
            : { chat_id: target.chat_id, text: announcement, disable_web_page_preview: true };
          const response = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
          });
          const data = await response.json().catch(() => ({})) as {ok?:boolean;description?:string};
          if (response.ok && data.ok) telegramNotifications.delivered++;
          else {
            // If Telegram cannot fetch the poster URL, still deliver the Mini App link as text.
            if (canSendPoster) {
              const fallback = await fetch("https://api.telegram.org/bot" + token + "/sendMessage", {
                method: "POST", headers: { "content-type": "application/json" },
                body: JSON.stringify({ chat_id: target.chat_id, text: announcement, disable_web_page_preview: true })
              }).catch(() => null);
              const fallbackData = fallback ? await fallback.json().catch(() => ({})) as {ok?:boolean;description?:string} : {};
              if (fallback?.ok && fallbackData.ok) { telegramNotifications.delivered++; continue; }
            }
            telegramNotifications.failed++;
            if (/blocked by the user|chat not found|bot was kicked|user is deactivated/i.test(String(data.description || ""))) {
              await env.DB.prepare("UPDATE telegram_subscribers SET active=0,updated_at=datetime('now') WHERE chat_id=?").bind(target.chat_id).run();
            }
          }
        } catch { telegramNotifications.failed++; }
      }
    } catch { telegramNotifications.failed++; }
  }
  return json({ title, telegramNotifications, missingTitleNotifications }, 201);
});
