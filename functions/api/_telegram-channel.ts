export type TelegramChannelPost = { title: string; text: string; url: string; channel: string; date?: string; score: number };

const CHANNELS = [{ username: "MaseMediaTv", label: "MaseMediaTv" }, { username: "MoonDramaC", label: "MoonDramaC" }] as const;

type TelegramChannelMessage = {
  message_id?: number;
  date?: number;
  chat?: { username?: string };
  text?: string;
  caption?: string;
};

// Channel-index schema setup was previously executed on every indexed post and
// every indexed search. Cache successful setup per D1 binding/isolate so normal
// webhook traffic does not repeatedly issue CREATE/ALTER/CREATE INDEX writes.
const channelIndexSetup = new WeakMap<object, Promise<void>>();

async function ensureChannelIndex(db: D1Database) {
  const key = db as unknown as object;
  const existing = channelIndexSetup.get(key);
  if (existing) return existing;
  const setup = (async () => {
    await db.prepare(`CREATE TABLE IF NOT EXISTS telegram_channel_posts (
      post_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      post_text TEXT NOT NULL,
      post_date TEXT,
      post_url TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`).run();
    try { await db.prepare("ALTER TABLE telegram_channel_posts ADD COLUMN source_channel TEXT NOT NULL DEFAULT 'MaseMediaTv'").run(); } catch { /* Column already exists. */ }
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_telegram_channel_posts_date ON telegram_channel_posts(post_date)").run();
  })();
  channelIndexSetup.set(key, setup);
  try {
    await setup;
  } catch (error) {
    channelIndexSetup.delete(key);
    throw error;
  }
}

export async function indexTelegramChannelPost(db: D1Database, message: TelegramChannelMessage): Promise<boolean> {
  const username = String(message.chat?.username || "").replace(/^@/, "");
  const channel = CHANNELS.find(item => item.username.toLowerCase() === username.toLowerCase());
  if (!channel) return false;
  const postId = Number(message.message_id || 0);
  const postText = String(message.text || message.caption || "").trim().slice(0, 12000);
  if (!postId || !postText) return false;
  await ensureChannelIndex(db);
  const title = postText.split("\n").map(line => line.trim()).find(Boolean)?.slice(0, 140) || channel.label + " channel post";
  const date = message.date ? new Date(message.date * 1000).toISOString() : null;
  const url = "https://t.me/" + channel.username + "/" + postId;
  const indexKey = channel.username.toLowerCase() + ":" + postId;
  await db.prepare(`INSERT INTO telegram_channel_posts (post_id,title,post_text,post_date,post_url,source_channel,updated_at)
    VALUES (?,?,?,?,?,?,datetime('now'))
    ON CONFLICT(post_id) DO UPDATE SET
      title=excluded.title,
      post_text=excluded.post_text,
      post_date=excluded.post_date,
      post_url=excluded.post_url,
      source_channel=excluded.source_channel,
      updated_at=datetime('now')`).bind(indexKey, title, postText, date, url, channel.label).run();
  return true;
}

export async function searchIndexedTelegramChannel(db: D1Database, query: string, limit = 5): Promise<TelegramChannelPost[]> {
  const normalized = query.normalize("NFKC").toLowerCase().replace(/[’']/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  if (normalized.length < 2) return [];
  await ensureChannelIndex(db);
  const stopWords = new Set(["the","and","for","with","from","that","this","what","where","when","how","can","you","me","please","show","find","search","look","looking","available","movie","movies","drama","dramas","episode","episodes","season","recommend","watch","want","need","is","are","in","on","of","to","a","an","do","have"]);
  const terms = normalized.split(/\s+/).filter(term => term.length > 1 && !stopWords.has(term)).slice(0, 8);
  if (!terms.length) return [];
  const where = terms.map(() => "post_text LIKE ?").join(" OR ");
  const rows = await db.prepare("SELECT title,post_text,post_date,post_url,source_channel FROM telegram_channel_posts WHERE " + where + " ORDER BY post_date DESC LIMIT 200")
    .bind(...terms.map(term => "%" + term.replace(/[%_\\]/g, "\\$&") + "%"))
    .all<{title:string;post_text:string;post_date:string|null;post_url:string;source_channel:string}>();
  return (rows.results || []).map(row => {
    const haystack = row.post_text.normalize("NFKC").toLowerCase().replace(/[’']/g, "").replace(/[^\p{L}\p{N}]+/gu, " ");
    const matched = terms.filter(term => haystack.includes(term)).length;
    const headline = normalize(row.title);
    const required = terms.length === 1 ? 1 : Math.max(2, Math.ceil(terms.length * 0.7));
    const score = haystack.includes(normalized) && terms.length >= 2 ? 100 :
      (terms.length === 1 && headline.split(" ").includes(terms[0])) ? 70 :
      (terms.length >= 2 && matched >= required) ? Math.round((matched / terms.length) * 80) : 0;
    return {
      title: row.title,
      text: row.post_text.slice(0, 1200),
      url: row.post_url,
      channel: row.source_channel || "MaseMediaTv",
      ...(row.post_date ? { date: row.post_date } : {}),
      score
    };
  }).filter(post => post.score > 0)
    .sort((a, b) => b.score - a.score || String(b.date || "").localeCompare(String(a.date || "")))
    .slice(0, Math.max(1, Math.min(10, limit)));
}

const decode = (value: string) => value
  .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));

const cleanHtml = (value: string) => decode(value
  .replace(/<br\s*\/?\s*>/gi, "\n")
  .replace(/<\/(?:p|div|li|blockquote)>/gi, "\n")
  .replace(/<[^>]*>/g, ""))
  .replace(/[\t\r ]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();

const normalize = (value: string) => value.normalize("NFKC").toLocaleLowerCase()
  .replace(/[’']/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export async function searchPublicTelegramChannel(query: string, limit = 5, db?: D1Database, allowedChannels?: string[]): Promise<TelegramChannelPost[]> {
  const q = normalize(query);
  if (q.length < 2) return [];
  const stopWords = new Set(["the","and","for","with","from","that","this","what","where","when","how","can","you","please","find","search","movie","movies","drama","dramas","episode","episodes","season","channel","links","link","posted","post","list","any","all"]);
  const terms = q.split(/\s+/).filter(term => term.length > 2 && !stopWords.has(term));
  if (!terms.length) return [];
  const indexedResults: TelegramChannelPost[] = db ? await searchIndexedTelegramChannel(db, query, limit * 2).catch(() => []) : [];
  const results: TelegramChannelPost[] = allowedChannels?.length ? indexedResults.filter(post => allowedChannels.some(name => name.toLowerCase() === post.channel.toLowerCase())) : indexedResults;
  // Crawl up to 12 public-preview pages per channel (about 240 recent posts each).
  // Telegram Bot API cannot retrieve arbitrary historical channel messages; older posts
  // must have been indexed when published or imported by an authorized archive process.
  const channelsToSearch = allowedChannels?.length ? CHANNELS.filter(channel => allowedChannels.some(name => name.toLowerCase() === channel.username.toLowerCase())) : CHANNELS;
  await Promise.all(channelsToSearch.map(async channel => {
    let before = 0;
    for (let page = 0; page < 12; page++) {
      const pageUrl = "https://t.me/s/" + channel.username + (before ? "?before=" + before : "");
      let response: Response;
      try {
        response = await fetch(pageUrl, {
          headers: { "User-Agent": "Mozilla/5.0 (compatible; MaseNetSearch/1.0)" },
          cf: { cacheTtl: 45, cacheEverything: true }
        } as RequestInit);
      } catch { break; }
      if (!response.ok) break;
      const html = await response.text();
      const blocks = html.match(/<div class="tgme_widget_message_wrap[\s\S]*?(?=<div class="tgme_widget_message_wrap|$)/gi) || [];
      let oldestId = Number.POSITIVE_INFINITY;
      for (const block of blocks) {
        const postId = block.match(new RegExp('data-post="' + channel.username + '/(\\d+)"', "i"))?.[1];
        if (!postId) continue;
        oldestId = Math.min(oldestId, Number(postId));
        const textMatch = block.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
        const postText = textMatch ? cleanHtml(textMatch[1]) : "";
        if (!postText) continue;
        const haystack = normalize(postText);
        const matched = terms.filter(term => haystack.includes(term)).length;
        const headline = normalize(postText.split("\n").map(line => line.trim()).find(Boolean) || "");
        const required = terms.length === 1 ? 1 : Math.max(2, Math.ceil(terms.length * 0.7));
        const score = haystack.includes(q) && terms.length >= 2 ? 100 :
          (terms.length === 1 && headline.split(" ").includes(terms[0])) ? 70 :
          (terms.length >= 2 && matched >= required) ? Math.round((matched / terms.length) * 80) : 0;
        const date = block.match(/<time[^>]+datetime="([^"]+)"/i)?.[1];
        const url = "https://t.me/" + channel.username + "/" + postId;
        const title = postText.split("\n").map(line => line.trim()).find(Boolean)?.slice(0, 140) || channel.label + " channel post";
        if (db) {
          const key = channel.username.toLowerCase() + ":" + postId;
          await db.prepare(`INSERT INTO telegram_channel_posts (post_id,title,post_text,post_date,post_url,source_channel,updated_at)
            VALUES (?,?,?,?,?,?,datetime('now'))
            ON CONFLICT(post_id) DO UPDATE SET title=excluded.title,post_text=excluded.post_text,
            post_date=excluded.post_date,post_url=excluded.post_url,source_channel=excluded.source_channel,updated_at=datetime('now')`)
            .bind(key,title,postText.slice(0,12000),date || null,url,channel.label).run().catch(()=>undefined);
        }
        if (score && !results.some(post => post.url === url)) {
          results.push({ title, text: postText.slice(0,1200), url, channel: channel.label, ...(date ? { date } : {}), score });
        }
      }
      if (!Number.isFinite(oldestId) || oldestId <= 1 || (before > 0 && oldestId >= before)) break;
      before = oldestId;
    }
  }));
  return results.sort((a, b) => b.score - a.score || String(b.date || "").localeCompare(String(a.date || "")))
    .slice(0, Math.max(1, Math.min(10, limit)));
}
