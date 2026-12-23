-- FIELDER community-only D1 schema.
-- Deliberately excludes songs, albums, artists, artwork, tracklists, lyrics, and audio.
-- Legacy numeric item IDs are retained for unresolved records; item_ref is used for new live-provider identities.

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS music_refs (
  ref_key TEXT PRIMARY KEY,
  item_type TEXT NOT NULL CHECK (item_type IN ('song','album','artist')),
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (item_type, source, external_id)
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  display_name TEXT,
  bio TEXT,
  pronoun TEXT,
  location TEXT,
  website TEXT,
  avatar TEXT,
  favorite_artist_id INTEGER,
  favorite_album_id INTEGER,
  favorite_song_id INTEGER,
  favorite_artist_ref TEXT REFERENCES music_refs(ref_key) ON DELETE SET NULL,
  favorite_album_ref TEXT REFERENCES music_refs(ref_key) ON DELETE SET NULL,
  favorite_song_ref TEXT REFERENCES music_refs(ref_key) ON DELETE SET NULL,
  is_admin INTEGER DEFAULT 0,
  is_private INTEGER DEFAULT 0,
  theme TEXT DEFAULT 'dark',
  created_at TEXT DEFAULT (datetime('now')),
  last_seen TEXT
);

CREATE TABLE IF NOT EXISTS follows (
  follower_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  following_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (follower_id, following_id),
  CHECK (follower_id <> following_id)
);
CREATE INDEX IF NOT EXISTS follows_following ON follows(following_id, created_at);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS lists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  slug TEXT NOT NULL,
  description TEXT,
  is_private INTEGER DEFAULT 0,
  is_ranked INTEGER DEFAULT 1,
  tags TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE (user_id, slug)
);
CREATE INDEX IF NOT EXISTS lists_user_updated ON lists(user_id, updated_at);

CREATE TABLE IF NOT EXISTS ratings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL CHECK (item_type IN ('song','album','artist')),
  item_id INTEGER,
  item_ref TEXT REFERENCES music_refs(ref_key) ON DELETE RESTRICT,
  rating REAL NOT NULL CHECK (rating >= 0.5 AND rating <= 5),
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  CHECK (item_id IS NOT NULL OR item_ref IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS ratings_legacy_unique
  ON ratings(user_id, item_type, item_id) WHERE item_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ratings_external_unique
  ON ratings(user_id, item_ref) WHERE item_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS ratings_item_legacy ON ratings(item_type, item_id);
CREATE INDEX IF NOT EXISTS ratings_item_ref ON ratings(item_ref);

CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL CHECK (item_type IN ('song','album','artist')),
  item_id INTEGER,
  item_ref TEXT REFERENCES music_refs(ref_key) ON DELETE RESTRICT,
  rating REAL,
  body TEXT NOT NULL,
  contains_spoilers INTEGER DEFAULT 0,
  is_private INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  CHECK (item_id IS NOT NULL OR item_ref IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS reviews_legacy_unique
  ON reviews(user_id, item_type, item_id) WHERE item_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS reviews_external_unique
  ON reviews(user_id, item_ref) WHERE item_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS reviews_item_legacy ON reviews(item_type, item_id, created_at);
CREATE INDEX IF NOT EXISTS reviews_item_ref ON reviews(item_ref, created_at);

CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS comments_review ON comments(review_id);

CREATE TABLE IF NOT EXISTS likes (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL CHECK (target_type IN ('review','list','diary')),
  target_id INTEGER NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, target_type, target_id)
);
CREATE INDEX IF NOT EXISTS likes_target ON likes(target_type, target_id);

CREATE TABLE IF NOT EXISTS diary (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL CHECK (item_type IN ('song','album')),
  item_id INTEGER,
  item_ref TEXT REFERENCES music_refs(ref_key) ON DELETE RESTRICT,
  listened_on TEXT NOT NULL,
  rating REAL,
  relisten INTEGER DEFAULT 0,
  review_id INTEGER REFERENCES reviews(id) ON DELETE SET NULL,
  note TEXT,
  is_private INTEGER DEFAULT 0,
  tags TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  CHECK (item_id IS NOT NULL OR item_ref IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS diary_user ON diary(user_id, listened_on);
CREATE INDEX IF NOT EXISTS diary_item_legacy ON diary(item_type, item_id);
CREATE INDEX IF NOT EXISTS diary_item_ref ON diary(item_ref);

CREATE TABLE IF NOT EXISTS watchlist (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL CHECK (item_type IN ('song','album','artist')),
  item_id INTEGER,
  item_ref TEXT REFERENCES music_refs(ref_key) ON DELETE RESTRICT,
  created_at TEXT DEFAULT (datetime('now')),
  CHECK (item_id IS NOT NULL OR item_ref IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS watchlist_legacy_unique
  ON watchlist(user_id, item_type, item_id) WHERE item_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS watchlist_external_unique
  ON watchlist(user_id, item_ref) WHERE item_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS watchlist_user_created ON watchlist(user_id, created_at);

CREATE TABLE IF NOT EXISTS list_items (
  list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL CHECK (item_type IN ('song','album','artist')),
  item_id INTEGER,
  item_ref TEXT REFERENCES music_refs(ref_key) ON DELETE RESTRICT,
  position INTEGER NOT NULL,
  note TEXT,
  CHECK (item_id IS NOT NULL OR item_ref IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS list_items_legacy_unique
  ON list_items(list_id, item_type, item_id) WHERE item_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS list_items_external_unique
  ON list_items(list_id, item_ref) WHERE item_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS list_items_position ON list_items(list_id, position);

CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  verb TEXT NOT NULL,
  item_type TEXT,
  item_id INTEGER,
  item_ref TEXT REFERENCES music_refs(ref_key) ON DELETE RESTRICT,
  ref_id INTEGER,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS activity_user ON activity(user_id, created_at);
CREATE INDEX IF NOT EXISTS activity_time ON activity(created_at);
CREATE INDEX IF NOT EXISTS activity_item_ref ON activity(item_ref);

INSERT OR IGNORE INTO schema_migrations(version) VALUES ('0001_community_identity');