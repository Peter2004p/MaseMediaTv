# MaseNet — no-storage rebuild

MaseNet is a stateless discovery and external-media-link application.

## Non-negotiable architecture
- Cloudflare Pages serves only website/application code.
- No movies, dramas, episodes, subtitles, posters, or media files are uploaded or hosted by MaseNet.
- No D1, Turso, R2, KV, Durable Objects, or persistent file store is bound to the Pages project.
- No viewer accounts, profiles, watch history, watchlists, visitor identifiers, cookies, personal analytics, or saved AI conversations.
- Catalogue searches are sent to external metadata providers and returned without application-side persistence or caching.
- Playback accepts a direct external URL in page memory only. MaseNet does not proxy, transcode, cache, or re-host it.
- The app clears retired browser storage and service-worker caches and expires the previous authentication cookies.
- Legacy database-backed API and admin routes are retired at the edge and return HTTP 410.

## External services
- Catalogue search uses TMDB when TMDB_API_KEY is configured. Without it, TVMaze is used for series discovery only.
- Metadata and poster images are loaded directly from the provider's CDN.
- Website and Telegram AI requests are stateless: the current message is sent to the configured AI provider, with no MaseNet conversation history.
- Telegram Mini App membership is checked on demand using signed Telegram initData and Telegram's Bot API. User IDs and membership results are not written to MaseNet storage.
- Membership checks cover the two Telegram channels. The YouTube channel is linked for users but is not identity-verified.
- Telegram and AI providers may independently process or retain requests under their own policies. Cloudflare may also process standard network request metadata; MaseNet does not control provider-side retention.

## Playback
- Direct MP4 and native HLS are supported by the browser.
- HLS.js is used where native HLS is unavailable.
- MKV files are not transcoded or proxied; users open the original source in a compatible external player.
- Optional subtitles are direct external WebVTT URLs.

## Build
Run npm run build and npm run typecheck:functions.
A successful build does not prove third-party provider availability or device-specific playback. Test the public catalogue, Telegram membership, AI provider, MP4/HLS playback and Android VLC handoff before declaring the rebuild complete.
