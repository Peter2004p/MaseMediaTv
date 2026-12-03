-- MaseNet production D1 schema snapshot

-- Source: live Cloudflare D1 sqlite_master, read-only query.

-- Captured 2026-12-02. DDL only: no application records or secrets.

-- Apply to an empty target only after review; this file is not an automatic migration.



CREATE TABLE admin_roles (email TEXT PRIMARY KEY, role TEXT NOT NULL CHECK(role IN ('owner','bulk')), created_at TEXT NOT NULL DEFAULT (datetime('now')));

CREATE TABLE admin_sessions (id_hash TEXT PRIMARY KEY, admin_id TEXT NOT NULL REFERENCES admins(id) ON DELETE CASCADE, expires_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));

CREATE TABLE admins (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), last_login_at TEXT);

CREATE TABLE ai_reports (id TEXT PRIMARY KEY, message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL DEFAULT (datetime('now')));

CREATE TABLE analytics_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type TEXT NOT NULL,
    item_id TEXT,
    item_name TEXT,
    session_key TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

CREATE TABLE analytics_presence (
    session_key TEXT PRIMARY KEY,
    route TEXT NOT NULL DEFAULT '/',
    last_seen TEXT NOT NULL DEFAULT (datetime('now'))
  );

CREATE TABLE broadcasts (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', media_url TEXT NOT NULL DEFAULT '', target TEXT NOT NULL DEFAULT 'website' CHECK (target IN ('website','telegram','both')), expires_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));

CREATE TABLE native_auth_codes (code_hash TEXT PRIMARY KEY, session_token TEXT NOT NULL, cookie_name TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));

CREATE TABLE premiere_delivery_log(premiere_id TEXT NOT NULL,chat_id TEXT NOT NULL,sent_at TEXT NOT NULL DEFAULT(datetime('now')),PRIMARY KEY(premiere_id,chat_id));

CREATE TABLE premiere_reminders(
 premiere_id TEXT NOT NULL,user_id TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT(datetime('now')),
 PRIMARY KEY(premiere_id,user_id)
 );

CREATE TABLE premiere_user_delivery_log(premiere_id TEXT NOT NULL,user_id TEXT NOT NULL,sent_at TEXT NOT NULL DEFAULT(datetime('now')),PRIMARY KEY(premiere_id,user_id));

CREATE TABLE profile_library_state (profile_id TEXT PRIMARY KEY REFERENCES user_profiles(id) ON DELETE CASCADE,payload TEXT NOT NULL DEFAULT '{}',updated_at TEXT NOT NULL DEFAULT (datetime('now')));

CREATE TABLE profile_pin_attempts (
    profile_id TEXT NOT NULL, user_id TEXT NOT NULL, failures INTEGER NOT NULL DEFAULT 0,
    window_started_at TEXT NOT NULL DEFAULT (datetime('now')), locked_until TEXT,
    PRIMARY KEY(profile_id,user_id)
  );

CREATE TABLE profile_preferences (
    profile_id TEXT PRIMARY KEY REFERENCES user_profiles(id) ON DELETE CASCADE,
    payload TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

CREATE TABLE profile_unlocks (
  profile_id TEXT NOT NULL,user_id TEXT NOT NULL,token_hash TEXT NOT NULL,expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),PRIMARY KEY(profile_id,user_id,token_hash)
 );

CREATE TABLE reel_comments (id TEXT PRIMARY KEY, reel_id TEXT NOT NULL, user_id TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), display_name TEXT NOT NULL DEFAULT 'MaseNet member');

CREATE TABLE reel_likes (reel_id TEXT NOT NULL, user_id TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (reel_id,user_id));

CREATE TABLE site_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL DEFAULT (datetime('now')));

CREATE TABLE site_user_sessions (id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES site_users(id) ON DELETE CASCADE, expires_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));

CREATE TABLE site_users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '', picture TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT 'google', created_at TEXT NOT NULL DEFAULT (datetime('now')), last_login_at TEXT NOT NULL DEFAULT (datetime('now')));

CREATE TABLE social_comment_drafts (id TEXT PRIMARY KEY, comment_id TEXT NOT NULL UNIQUE, video_id TEXT, video_title TEXT, author TEXT, comment_text TEXT, draft_text TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL DEFAULT (datetime('now')), published_at TEXT, last_error TEXT);

CREATE TABLE social_connections (
    provider TEXT PRIMARY KEY, channel_id TEXT NOT NULL, channel_title TEXT NOT NULL,
    encrypted_refresh_token TEXT NOT NULL, connected_by TEXT NOT NULL,
    connected_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

CREATE TABLE social_oauth_states (state_hash TEXT PRIMARY KEY, admin_id TEXT NOT NULL, provider TEXT NOT NULL, expires_at TEXT NOT NULL);

CREATE TABLE social_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')));

CREATE TABLE stream_manager_pending (
    id TEXT PRIMARY KEY, stream_url TEXT NOT NULL, filename TEXT NOT NULL, title TEXT NOT NULL,
    year TEXT NOT NULL DEFAULT '', season INTEGER NOT NULL, episode INTEGER NOT NULL,
    quality TEXT NOT NULL, codec TEXT NOT NULL, format TEXT NOT NULL, host TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', received_at TEXT NOT NULL DEFAULT(datetime('now')),
    processed_at TEXT
  );

CREATE TABLE stream_manager_updates (
    update_id INTEGER PRIMARY KEY, received_at TEXT NOT NULL DEFAULT(datetime('now'))
  );

CREATE TABLE streamlink_recovery_history (id TEXT PRIMARY KEY, title_id TEXT NOT NULL, episode_id TEXT NOT NULL DEFAULT '', season INTEGER NOT NULL DEFAULT 0, episode INTEGER NOT NULL DEFAULT 0, quality TEXT NOT NULL DEFAULT 'Unknown', codec TEXT NOT NULL DEFAULT 'Unknown', old_url TEXT NOT NULL, new_url TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'telegram-user-session', created_at TEXT NOT NULL DEFAULT (datetime('now')));

CREATE TABLE telegram_access_review_notifications (chat_id TEXT PRIMARY KEY,notified_at TEXT NOT NULL DEFAULT (datetime('now')));

CREATE TABLE telegram_access_reviews(chat_id TEXT PRIMARY KEY,status TEXT NOT NULL DEFAULT 'clear',reason TEXT NOT NULL DEFAULT '',flagged_at TEXT,deadline_at TEXT,updated_at TEXT NOT NULL DEFAULT (datetime('now')));

CREATE TABLE telegram_access_submissions (
      id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, display_name TEXT NOT NULL,
      username TEXT, status TEXT NOT NULL DEFAULT 'pending',
      submitted_at TEXT NOT NULL DEFAULT (datetime('now')),
      reviewed_at TEXT
    , ai_verdict TEXT, ai_reason TEXT, ai_reviewed_at TEXT);

CREATE TABLE telegram_access_verification (
      chat_id TEXT PRIMARY KEY, youtube_ok INTEGER NOT NULL DEFAULT 0,
      masemedia_ok INTEGER NOT NULL DEFAULT 0, moondramac_ok INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    , youtube_provisional INTEGER NOT NULL DEFAULT 0, membership_checked_at TEXT);

CREATE TABLE telegram_ai_memory (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('user','assistant')),
    content TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

CREATE TABLE telegram_ai_rate_limits (
    chat_id TEXT PRIMARY KEY,
    window_started_at INTEGER NOT NULL,
    request_count INTEGER NOT NULL DEFAULT 0
  );

CREATE TABLE telegram_channel_posts (
    post_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    post_text TEXT NOT NULL,
    post_date TEXT,
    post_url TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  , source_channel TEXT NOT NULL DEFAULT 'MaseMediaTv');

CREATE TABLE telegram_episode_channel_entries (
      title_id TEXT NOT NULL, season INTEGER NOT NULL, episode INTEGER NOT NULL,
      channel_id TEXT NOT NULL, channel_username TEXT NOT NULL DEFAULT '', message_id INTEGER NOT NULL,
      PRIMARY KEY (title_id, season, episode)
    );

CREATE TABLE telegram_episode_channel_index (
      title_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, message_id INTEGER NOT NULL
    );

CREATE TABLE telegram_episode_notification_log (
      title_id TEXT NOT NULL, season INTEGER NOT NULL, episode INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (title_id, season, episode)
    );

CREATE TABLE telegram_launch_delivery_log (
    campaign_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    post_index INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    message_id INTEGER,
    error TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (campaign_id, chat_id, post_index)
  );

CREATE TABLE telegram_launch_drafts (
    campaign_id TEXT PRIMARY KEY,
    posts_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

CREATE TABLE telegram_media_assets (id TEXT PRIMARY KEY,title_id TEXT,media_kind TEXT NOT NULL CHECK(media_kind IN ('movie','drama')),title TEXT NOT NULL,release_year INTEGER,season INTEGER NOT NULL DEFAULT 0,episode INTEGER NOT NULL DEFAULT 0,episode_title TEXT,quality TEXT NOT NULL DEFAULT 'Unknown',codec TEXT NOT NULL DEFAULT 'Unknown',container_format TEXT NOT NULL DEFAULT 'Unknown',language TEXT NOT NULL DEFAULT 'Unknown',file_name TEXT NOT NULL,file_size INTEGER,mime_type TEXT,vault_chat_id TEXT NOT NULL,vault_message_id INTEGER NOT NULL,file_unique_id TEXT,source_update_id INTEGER UNIQUE,source_bot TEXT NOT NULL DEFAULT 'MaseNetStreamManagerBot',status TEXT NOT NULL DEFAULT 'staged' CHECK(status IN ('staged','published','disabled','missing')),rights_confirmed INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL DEFAULT(datetime('now')),updated_at TEXT NOT NULL DEFAULT(datetime('now')),UNIQUE(vault_chat_id,vault_message_id));

CREATE TABLE telegram_media_delivery_diagnostics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        stage TEXT NOT NULL,
        error_message TEXT NOT NULL,
        token_hash_prefix TEXT NOT NULL DEFAULT '',
        media_asset_id TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT(datetime('now'))
      );

CREATE TABLE telegram_media_delivery_logs(id INTEGER PRIMARY KEY AUTOINCREMENT,media_asset_id TEXT NOT NULL REFERENCES telegram_media_assets(id),chat_id TEXT NOT NULL,delivered_at TEXT NOT NULL DEFAULT(datetime('now')));

CREATE TABLE telegram_media_delivery_tokens(token_hash TEXT PRIMARY KEY,media_asset_id TEXT NOT NULL REFERENCES telegram_media_assets(id) ON DELETE CASCADE,expires_at TEXT NOT NULL,used_at TEXT,created_at TEXT NOT NULL DEFAULT(datetime('now')) );

CREATE TABLE telegram_media_updates (
    update_id INTEGER PRIMARY KEY, created_at TEXT NOT NULL DEFAULT(datetime('now'))
  );

CREATE TABLE telegram_media_vault_config (
    id INTEGER PRIMARY KEY CHECK (id=1),
    ciphertext TEXT NOT NULL,
    iv TEXT NOT NULL,
    bot_username TEXT NOT NULL,
    vault_title TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

CREATE TABLE telegram_missing_searches (id INTEGER PRIMARY KEY AUTOINCREMENT, query TEXT NOT NULL, chat_type TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), requester_chat_id TEXT, requester_name TEXT, requester_username TEXT, status TEXT NOT NULL DEFAULT 'pending', feedback TEXT, admin_notified_at TEXT);

CREATE TABLE telegram_owner_library (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL DEFAULT '',
        urls_json TEXT NOT NULL DEFAULT '[]', source TEXT NOT NULL DEFAULT 'Owner-saved',
        saved_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

CREATE TABLE telegram_promo_campaigns (
    slot TEXT PRIMARY KEY,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

CREATE TABLE telegram_promo_delivery_log (
    campaign_slot TEXT NOT NULL, chat_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'sending',
    claimed_at TEXT NOT NULL DEFAULT (datetime('now')),
    sent_at TEXT,
    PRIMARY KEY(campaign_slot,chat_id)
  );

CREATE TABLE telegram_promo_delivery_metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sent_at TEXT NOT NULL DEFAULT (datetime('now')),
      content_type TEXT NOT NULL,
      delivered INTEGER NOT NULL,
      failed INTEGER NOT NULL,
      targets INTEGER NOT NULL,
      failure_category TEXT NOT NULL,
      failure_count INTEGER NOT NULL
    , failure_detail TEXT NOT NULL DEFAULT '');

CREATE TABLE telegram_promo_engagement_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sent_at TEXT NOT NULL DEFAULT (datetime('now')),
      question TEXT NOT NULL
    );

CREATE TABLE telegram_promo_history (
    title_name TEXT PRIMARY KEY,
    last_sent_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

CREATE TABLE telegram_social_draft_history (
      content_key TEXT PRIMARY KEY,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

CREATE TABLE telegram_social_platform_promo_history (
      promo_day TEXT PRIMARY KEY,
      sent_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

CREATE TABLE telegram_subscribers (
        chat_id TEXT PRIMARY KEY, chat_type TEXT NOT NULL, title TEXT,
        active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

CREATE TABLE telegram_support_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, requester_name TEXT,
    requester_username TEXT, issue TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
    feedback TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

CREATE TABLE telegram_support_sessions (
        chat_id TEXT PRIMARY KEY, category TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT(datetime('now'))
      );

CREATE TABLE telegram_verification_replays (
      init_hash TEXT PRIMARY KEY, expires_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

CREATE TABLE title_comment_reactions (
    comment_id TEXT NOT NULL,user_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),PRIMARY KEY(comment_id,user_id)
  );

CREATE TABLE title_comment_reports (
    id TEXT PRIMARY KEY,comment_id TEXT NOT NULL,user_id TEXT NOT NULL,
    reason TEXT NOT NULL,details TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','dismissed','actioned')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),UNIQUE(comment_id,user_id)
  );

CREATE TABLE title_discussion_comments (
    id TEXT PRIMARY KEY,title_id TEXT NOT NULL,user_id TEXT NOT NULL,body TEXT NOT NULL,parent_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  , status TEXT NOT NULL DEFAULT 'published', episode_key TEXT);

CREATE TABLE title_premieres(
 id TEXT PRIMARY KEY,title_id TEXT NOT NULL,title_name TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',
 premiere_at TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'scheduled' CHECK(status IN ('scheduled','cancelled','published')),
 created_at TEXT NOT NULL DEFAULT(datetime('now')),updated_at TEXT NOT NULL DEFAULT(datetime('now'))
 , media_url TEXT NOT NULL DEFAULT '', media_type TEXT NOT NULL DEFAULT '', show_on_hero INTEGER NOT NULL DEFAULT 1, shadow_enabled INTEGER NOT NULL DEFAULT 1);

CREATE TABLE title_review_reports (
    id TEXT PRIMARY KEY,review_id TEXT NOT NULL,user_id TEXT NOT NULL,
    reason TEXT NOT NULL,details TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','dismissed','actioned')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(review_id,user_id)
  );

CREATE TABLE title_review_votes (
    review_id TEXT NOT NULL,user_id TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY(review_id,user_id)
  );

CREATE TABLE title_reviews (
    id TEXT PRIMARY KEY,title_id TEXT NOT NULL,user_id TEXT NOT NULL,
    rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),body TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'published' CHECK(status IN ('published','hidden')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(title_id,user_id)
  );

CREATE TABLE title_user_events (
    id TEXT PRIMARY KEY,user_id TEXT NOT NULL,title_id TEXT NOT NULL,
    event_type TEXT NOT NULL CHECK(event_type IN ('view','watch','complete','skip','save')),
    progress INTEGER NOT NULL DEFAULT 0 CHECK(progress BETWEEN 0 AND 100),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

CREATE TABLE titles (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', poster_url TEXT NOT NULL DEFAULT '', year INTEGER, kind TEXT NOT NULL DEFAULT 'movie' CHECK (kind IN ('movie','drama','reel')), season INTEGER, episode INTEGER, quality TEXT NOT NULL DEFAULT '', stream_url TEXT NOT NULL DEFAULT '', download_url TEXT NOT NULL DEFAULT '', subtitles_json TEXT NOT NULL DEFAULT '[]', metadata_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));

CREATE TABLE user_library_state (
    user_id TEXT PRIMARY KEY,
    payload TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

CREATE TABLE user_notifications(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,title_id TEXT,title TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',kind TEXT NOT NULL DEFAULT 'episode',target TEXT,created_at TEXT NOT NULL DEFAULT(datetime('now')),read_at TEXT);

CREATE TABLE user_player_preferences(user_id TEXT PRIMARY KEY,subtitle_language TEXT NOT NULL DEFAULT 'off',audio_language TEXT NOT NULL DEFAULT 'auto',updated_at TEXT NOT NULL DEFAULT(datetime('now')));

CREATE TABLE user_profiles (id TEXT PRIMARY KEY,user_id TEXT NOT NULL,name TEXT NOT NULL,avatar TEXT NOT NULL DEFAULT '',is_kids INTEGER NOT NULL DEFAULT 0,pin_hash TEXT,created_at TEXT NOT NULL DEFAULT (datetime('now')),updated_at TEXT NOT NULL DEFAULT (datetime('now')),UNIQUE(user_id,name));

CREATE TABLE user_title_preferences (
    user_id TEXT PRIMARY KEY,languages_json TEXT NOT NULL DEFAULT '[]',
    genres_json TEXT NOT NULL DEFAULT '[]',updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

CREATE TABLE watch_party_members(
  room_id TEXT NOT NULL REFERENCES watch_party_rooms(id) ON DELETE CASCADE, user_id TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT 'Viewer', is_host INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT NOT NULL DEFAULT (datetime('now')), joined_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(room_id,user_id)
 );

CREATE TABLE watch_party_rooms(
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, host_user_id TEXT NOT NULL, title_id TEXT NOT NULL,
  episode_id TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active', is_private INTEGER NOT NULL DEFAULT 1,
  current_time REAL NOT NULL DEFAULT 0, is_playing INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
 );

CREATE TABLE youtube_comments (
    id TEXT PRIMARY KEY,
    video_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    profile_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    avatar TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  , is_ai INTEGER NOT NULL DEFAULT 0);



-- Explicit indexes (SQLite autoindexes are recreated by table constraints).

CREATE INDEX idx_admin_sessions_expires ON admin_sessions(expires_at);

CREATE INDEX idx_analytics_events_created ON analytics_events(created_at);

CREATE INDEX idx_analytics_events_type ON analytics_events(event_type, created_at);

CREATE INDEX idx_analytics_presence_seen ON analytics_presence(last_seen);

CREATE INDEX idx_comment_reactions_comment ON title_comment_reactions(comment_id);

CREATE INDEX idx_comment_reports_status ON title_comment_reports(comment_id,status,created_at DESC);

CREATE INDEX idx_profile_unlocks_expiry ON profile_unlocks(expires_at);

CREATE INDEX idx_reel_comments_reel ON reel_comments(reel_id,created_at);

CREATE INDEX idx_reel_likes_reel ON reel_likes(reel_id);

CREATE INDEX idx_review_reports_review_status ON title_review_reports(review_id,status,created_at DESC);

CREATE INDEX idx_streamlink_recovery_title_time ON streamlink_recovery_history(title_id, created_at DESC);

CREATE INDEX idx_telegram_ai_memory_chat ON telegram_ai_memory(chat_id,id);

CREATE INDEX idx_telegram_channel_posts_date ON telegram_channel_posts(post_date);

CREATE INDEX idx_telegram_media_delivery_asset ON telegram_media_delivery_logs(media_asset_id,delivered_at);

CREATE INDEX idx_telegram_media_delivery_expiry ON telegram_media_delivery_tokens(expires_at);

CREATE INDEX idx_telegram_media_title_episode ON telegram_media_assets(title_id,media_kind,season,episode,quality);

CREATE INDEX idx_telegram_media_title_status ON telegram_media_assets(title,status);

CREATE INDEX idx_title_discussion_episode ON title_discussion_comments(title_id,episode_key,created_at DESC);

CREATE INDEX idx_title_discussion_title ON title_discussion_comments(title_id,created_at DESC);

CREATE INDEX idx_title_events_analytics ON title_user_events(event_type,created_at DESC);

CREATE INDEX idx_title_events_user_time ON title_user_events(user_id,created_at DESC);

CREATE INDEX idx_title_premieres_at ON title_premieres(status,premiere_at);

CREATE INDEX idx_title_review_votes_review ON title_review_votes(review_id);

CREATE INDEX idx_title_reviews_title_status ON title_reviews(title_id,status,created_at DESC);

CREATE INDEX idx_titles_kind_created ON titles(kind, created_at);

CREATE INDEX idx_titles_name ON titles(name);

CREATE INDEX idx_user_notifications_user_time ON user_notifications(user_id,created_at DESC);

CREATE INDEX idx_user_profiles_owner ON user_profiles(user_id,created_at);

CREATE INDEX idx_watch_party_active ON watch_party_rooms(status,expires_at);

CREATE INDEX idx_youtube_comments_video_created ON youtube_comments(video_id,created_at);

