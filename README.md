# MaseNet — no-storage rebuild

MaseNet is a stateless discovery and external-media-link application.

## Non-negotiable architecture
- Cloudflare Pages serves only website/application code.
- No movies, dramas, episodes, subtitles, posters, or media files are uploaded or hosted by MaseNet.
- No D1, Turso, R2, KV, Durable Objects, or persistent file store.
- No viewer accounts, profiles, watch history, watchlists, visitor IDs, cookies, personal analytics, or saved AI conversations.
- Catalogue searches are sent to an external metadata provider and returned without application-side persistence or caching.
- Playback accepts a direct external URL in page memory only. MaseNet does not proxy, transcode, cache, or re-host it.
- Legacy API routes are retired at the edge and return HTTP 410.

## External catalogue
The search endpoint uses TMDB when the TMDB_API_KEY Pages secret is configured. Without it, the app falls back to TVMaze for series discovery only. Metadata and poster images are loaded directly from the provider's CDN. Provider privacy and availability policies apply.

## Build
Run npm run build and npm run typecheck:functions.
A successful build does not prove third-party provider availability or device-specific playback. Test direct MP4/HLS links in supported browsers and open MKV source links in a compatible external player.
