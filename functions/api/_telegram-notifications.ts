type NotificationEpisode = {
  season?: number | string;
  episode?: number | string;
  title?: string;
};

type NotificationTitle = {
  id?: string;
  name?: string;
  type?: string;
  year?: string | number;
  description?: string;
  posterUrl?: string;
  telegramEpisodeChannelLink?: string;
  telegramEpisodeChannelChatId?: string;
};

type TelegramNotificationEnv = {
  DB: D1Database;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_MINI_APP_URL?: string;
  TELEGRAM_WEBAPP_URL?: string;
};

/**
 * Sends one announcement to every active private bot subscriber and every
 * explicitly registered channel/group. A paused subscriber (active=0) is
 * intentionally excluded.
 */
export async function sendTelegramTitleNotifications(
  env: TelegramNotificationEnv,
  title: NotificationTitle,
  isNewTitle: boolean,
  newEpisodes: NotificationEpisode[]
): Promise<{ attempted: boolean; delivered: number; failed: number }> {
  const stats = { attempted: false, delivered: 0, failed: 0 };
  const token = String(env.TELEGRAM_BOT_TOKEN || "").trim();
  if (!token || (!isNewTitle && newEpisodes.length === 0)) return stats;

  if (!isNewTitle && newEpisodes.length) {
    const metadata = title;
    const normalizedTitle = String(title.name || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const knownSeriesChannel = normalizedTitle === "taming the husband"
      ? "blooms_Cdrama"
      : (normalizedTitle === "blossoms in darkness" || normalizedTitle === "blossom in darkness")
        ? "C_M_Eng_sub"
        : normalizedTitle === "river of no return"
          ? "ChineseDrama_MaseMediaTv"
          : "";
    const rawChannel = String(metadata.telegramEpisodeChannelChatId || metadata.telegramEpisodeChannelLink || knownSeriesChannel).trim();
    if (!rawChannel) {
      console.info("Episode announcement skipped: no individual Telegram channel link is configured for", title.id || title.name);
      return stats;
    }
    const channelInput = rawChannel.startsWith("-100") ? rawChannel : rawChannel.replace(/^https?:\/\/(?:www\.)?t\.me\//i, "").replace(/^@/, "").replace(/\/$/, "");
    if (!channelInput || /[/?#]/.test(channelInput)) {
      console.warn("Episode announcement skipped: the saved individual channel link is not a public t.me channel link.");
      return stats;
    }
    const botToken = token;
    const api = async (method: string, payload: Record<string, unknown>) => {
      const response = await fetch("https://api.telegram.org/bot" + botToken + "/" + method, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
      });
      const data = await response.json().catch(() => ({})) as { ok?: boolean; result?: { message_id?: number; chat?: { id?: number; username?: string }; id?: number; username?: string }; description?: string };
      if (!response.ok || !data.ok) throw new Error(data.description || "Telegram " + method + " failed");
      return data.result || {};
    };
    const individualChat = await api("getChat", { chat_id: channelInput.startsWith("-100") ? channelInput : "@" + channelInput });
    const individualChatId = String(individualChat.id || "");
    if (!individualChatId) throw new Error("Telegram did not return the individual channel ID.");
    const poster = String(title.posterUrl || "").trim();
    const titleName = String(title.name || "Untitled").trim().slice(0, 180);
    const episodeMiniAppUrl = (season: number, episode: number) => "https://t.me/MaseTv_Bot?startapp=" + encodeURIComponent("episode_" + String(title.id || "") + "_" + season + "_" + episode);
    // Main audience channels receive a pointer to the original episode channel post.
    // Keep this announcement free of direct Mini App episode links/buttons.
    const mainChannels = ["@MaseMediaTv", "@MoonDramaC"];
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS telegram_episode_notification_log (
      title_id TEXT NOT NULL, season INTEGER NOT NULL, episode INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (title_id, season, episode)
    )`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS telegram_episode_channel_entries (
      title_id TEXT NOT NULL, season INTEGER NOT NULL, episode INTEGER NOT NULL,
      channel_id TEXT NOT NULL, channel_username TEXT NOT NULL DEFAULT '', message_id INTEGER NOT NULL,
      PRIMARY KEY (title_id, season, episode)
    )`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS telegram_episode_channel_index (
      title_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, message_id INTEGER NOT NULL
    )`).run();
    stats.attempted = true;
    for (const ep of [...newEpisodes].sort((a,b)=>(Number(a.season)||1)-(Number(b.season)||1)||(Number(a.episode)||1)-(Number(b.episode)||1))) {
      const season = Math.max(1, Number(ep.season) || 1);
      const episode = Math.max(1, Number(ep.episode) || 1);
      const titleLine = "🎬 " + titleName + "\n" + (season > 1 ? "Season " + season + " · " : "") + "Episode " + episode +
        (ep.title && !/^episode\s+\d+$/i.test(String(ep.title)) ? " — " + String(ep.title).slice(0, 100) : "");
      const episodeMiniAppLink = episodeMiniAppUrl(season, episode);
      const claimed = await env.DB.prepare("INSERT OR IGNORE INTO telegram_episode_notification_log (title_id,season,episode) VALUES (?,?,?)")
        .bind(String(title.id || title.name || "unknown"), season, episode).run();
      if (!Number(claimed.meta?.changes || 0)) continue;
      try {
        const individualText = "🍿 NEW EPISODE OUT!\n\n" + titleLine + "\n\n▶️ Watch in MaseNet: " + episodeMiniAppLink;
        let individualMessage: { message_id?: number; chat?: { username?: string } } = {};
        if (/^https:\/\//i.test(poster)) {
          try {
            individualMessage = await api("sendPhoto", {
              chat_id: individualChatId, photo: poster, caption: individualText.slice(0, 1024),
              reply_markup: { inline_keyboard: [[{ text: "▶️ Watch in MaseNet", url: episodeMiniAppLink }]] }
            });
          } catch {
            individualMessage = await api("sendMessage", {
              chat_id: individualChatId, text: individualText,
              reply_markup: { inline_keyboard: [[{ text: "▶️ Watch in MaseNet", url: episodeMiniAppLink }]] }
            });
          }
        } else {
          individualMessage = await api("sendMessage", {
            chat_id: individualChatId, text: individualText,
            reply_markup: { inline_keyboard: [[{ text: "▶️ Watch in MaseNet", url: episodeMiniAppLink }]] }
          });
        }
        const channelUsername = String(individualChat.username || channelInput.replace(/^@/, ""));
        const messageId = Number(individualMessage.message_id || 0);
        const channelPostUrl = channelUsername && messageId
          ? "https://t.me/" + channelUsername + "/" + messageId
          : individualChatId.startsWith("-100") && messageId
            ? "https://t.me/c/" + individualChatId.slice(4) + "/" + messageId
            : "https://t.me/" + channelUsername;
        await env.DB.prepare("INSERT OR REPLACE INTO telegram_episode_channel_entries (title_id,season,episode,channel_id,channel_username,message_id) VALUES (?,?,?,?,?,?)")
          .bind(String(title.id || title.name || "unknown"), season, episode, individualChatId, channelUsername, messageId).run();
        const episodeEntries = await env.DB.prepare("SELECT season,episode,channel_username,message_id FROM telegram_episode_channel_entries WHERE title_id=? ORDER BY season ASC,episode ASC LIMIT 100")
          .bind(String(title.id || title.name || "unknown"))
          .all<{ season: number; episode: number; channel_username: string; message_id: number }>();
        const escapeHtml = (value: unknown) => String(value ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/\"/g,"&quot;");
        const groupedEpisodes = new Map<number, string[]>();
        for (const entry of episodeEntries.results || []) {
          const entrySeason = Number(entry.season) || 1;
          const entryEpisode = Number(entry.episode) || 1;
          const link = episodeMiniAppUrl(entrySeason, entryEpisode);
          const label = "<a href=\"" + link + "\">Episode " + entryEpisode + "</a>";
          const list = groupedEpisodes.get(entrySeason) || [];
          list.push(label);
          groupedEpisodes.set(entrySeason, list);
        }
        const indexText = "📚 <b>" + escapeHtml(titleName) + " — EPISODE GUIDE</b>\n\n" +
          [...groupedEpisodes.entries()].sort((x,y)=>x[0]-y[0]).map(([s,items]) => "<b>Season " + s + "</b>\n" + items.join("  ·  ")).join("\n\n") +
          "\n\nTap any episode to open its own page in MaseNet.";
        const indexRow = await env.DB.prepare("SELECT message_id FROM telegram_episode_channel_index WHERE title_id=?").bind(String(title.id || title.name || "unknown")).first<{ message_id: number }>();
        if (indexRow?.message_id) {
          try {
            await api("editMessageText", { chat_id: individualChatId, message_id: indexRow.message_id, text: indexText.slice(0, 4000), parse_mode: "HTML", disable_web_page_preview: true });
          } catch {
            const indexMessage = await api("sendMessage", { chat_id: individualChatId, text: indexText.slice(0, 4000), parse_mode: "HTML", disable_web_page_preview: true });
            if (indexMessage.message_id) {
              await env.DB.prepare("INSERT OR REPLACE INTO telegram_episode_channel_index (title_id,channel_id,message_id) VALUES (?,?,?)").bind(String(title.id || title.name || "unknown"), individualChatId, Number(indexMessage.message_id)).run();
              await api("pinChatMessage", { chat_id: individualChatId, message_id: Number(indexMessage.message_id), disable_notification: true }).catch(() => ({}));
            }
          }
        } else {
          const indexMessage = await api("sendMessage", { chat_id: individualChatId, text: indexText.slice(0, 4000), parse_mode: "HTML", disable_web_page_preview: true });
          if (indexMessage.message_id) {
            await env.DB.prepare("INSERT OR REPLACE INTO telegram_episode_channel_index (title_id,channel_id,message_id) VALUES (?,?,?)").bind(String(title.id || title.name || "unknown"), individualChatId, Number(indexMessage.message_id)).run();
            await api("pinChatMessage", { chat_id: individualChatId, message_id: Number(indexMessage.message_id), disable_notification: true }).catch(() => ({}));
          }
        }
        const mainText = "🔔 NEW EPISODE OUT!\\n\\n" + titleLine + "\\n\\nOpen the channel post for the episode update.";
        for (const mainChannel of mainChannels) {
          try {
            await api("sendMessage", {
              chat_id: mainChannel, text: mainText,
              reply_markup: { inline_keyboard: [[{ text: "📢 Channel Post", url: channelPostUrl }]] }
            });
          } catch (mainError) {
            console.error("Main channel episode announcement failed for " + mainChannel + ":", mainError instanceof Error ? mainError.message : String(mainError));
          }
        }
        stats.delivered++;
      } catch (error) {
        await env.DB.prepare("DELETE FROM telegram_episode_notification_log WHERE title_id=? AND season=? AND episode=?")
          .bind(String(title.id || title.name || "unknown"), season, episode).run().catch(() => undefined);
        stats.failed++;
        console.error("Individual episode announcement failed:", error instanceof Error ? error.message : String(error));
      }
    }
    return stats;
  }

  try {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS telegram_subscribers (
      chat_id TEXT PRIMARY KEY, chat_type TEXT NOT NULL, title TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`).run();

    const subscribers = await env.DB.prepare(
      "SELECT chat_id FROM telegram_subscribers WHERE active=1 AND chat_type IN ('private','channel','supergroup')"
    ).all<{ chat_id: string }>();
    const targets = [...new Set((subscribers.results || []).map(row => String(row.chat_id)).filter(Boolean))];
    // Category broadcast destinations. The title's type/language metadata determines its channel.
    const titleType = String(title.type || "").toLowerCase();
    // Catalogue descriptions often carry Country/Language metadata even when type is only "Drama".
    const classificationText = (titleType + " " + String(title.description || "")).toLowerCase();
    const isKoreanDrama = /korean|k-drama|k drama|south korea|country\s*:\s*(?:south\s+)?korea|language\s*:\s*korean/.test(classificationText);
    const categoryChannel = isKoreanDrama
      ? "@k_drama_net"
      : isNewTitle && /movie|film/.test(titleType)
        ? "@movieszoon10"
        : "";
    if (categoryChannel) targets.push(categoryChannel);
    const botUsername = "MaseTv_Bot";
    const appLink = "https://t.me/" + botUsername + "?startapp=" + encodeURIComponent("title_" + String(title.id || ""));
    const name = String(title.name || "Untitled").trim().slice(0, 180);
    const announcement = isNewTitle
      ? "🎬 NEW " + (String(title.type || "").toLowerCase() === "drama" ? "DRAMA" : "MOVIE") +
        " ON MASETV\n\n" + name +
        (title.year ? " (" + String(title.year).slice(0, 4) + ")" : "") +
        (title.description ? "\n\n" + String(title.description).trim().slice(0, 450) : "") +
        "\n\n▶️ Watch in MaseNet on Telegram: " + appLink
      : "🍿 NEW EPISODE\n\n" + name + "\n" +
        newEpisodes.map(ep =>
          "Season " + String(ep.season || 1) + " · Episode " + String(ep.episode || "?") +
          (ep.title ? " — " + String(ep.title).slice(0, 100) : "")
        ).join("\n") +
        "\n\n▶️ Open in MaseNet on Telegram: " + appLink;

    stats.attempted = true;
    for (const chatId of targets) {
      try {
        const poster = typeof title.posterUrl === "string" ? title.posterUrl.trim() : "";
        const canSendPoster = isNewTitle && /^https:\/\//i.test(poster);
        const method = canSendPoster ? "sendPhoto" : "sendMessage";
        const payload: Record<string, unknown> = canSendPoster
          ? { chat_id: chatId, photo: poster, caption: announcement.slice(0, 1024) }
          : { chat_id: chatId, text: announcement, disable_web_page_preview: true };
        const response = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload)
        });
        const data = await response.json().catch(() => ({})) as { ok?: boolean; description?: string };
        if (response.ok && data.ok) {
          stats.delivered++;
          continue;
        }

        if (canSendPoster) {
          const fallback = await fetch("https://api.telegram.org/bot" + token + "/sendMessage", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ chat_id: chatId, text: announcement, disable_web_page_preview: true })
          }).catch(() => null);
          const fallbackData = (fallback
            ? await fallback.json().catch(() => ({}))
            : {}) as { ok?: boolean; description?: string };
          if (fallback?.ok && fallbackData.ok) {
            stats.delivered++;
            continue;
          }
        }

        stats.failed++;
        if (/blocked by the user|chat not found|bot was kicked|user is deactivated/i.test(String(data.description || ""))) {
          await env.DB.prepare(
            "UPDATE telegram_subscribers SET active=0,updated_at=datetime('now') WHERE chat_id=?"
          ).bind(chatId).run();
        }
        console.error("MaseNet Telegram announcement failed for chat", chatId, data.description || response.status);
      } catch (error) {
        stats.failed++;
        console.error("MaseNet Telegram announcement request failed:", error instanceof Error ? error.message : String(error));
      }
    }
  } catch (error) {
    stats.failed++;
    console.error("MaseNet Telegram announcement dispatch failed:", error instanceof Error ? error.message : String(error));
  }

  return stats;
}
