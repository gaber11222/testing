'use strict';
const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const DATA_DIR = process.env.FIELDER_DATA_DIR || path.join(ROOT, 'data');
const DB_PATH = process.env.FIELDER_DB || path.join(DATA_DIR, 'fielder.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS artists (
  id INTEGER PRIMARY KEY,
  mbid TEXT UNIQUE,
  name TEXT NOT NULL,
  sort_name TEXT,
  slug TEXT NOT NULL UNIQUE,
  picture TEXT,            -- local cached file under /img/artists
  remote_picture TEXT,     -- source URL (cdn-images.dzcdn.net)
  wiki_image TEXT,
  bio TEXT,
  description TEXT,
  wikipedia TEXT,
  country TEXT,
  area TEXT,
  formed TEXT,
  artist_type TEXT,
  genres TEXT,             -- JSON array
  fans INTEGER DEFAULT 0,
  albums_n INTEGER DEFAULT 0,
  source TEXT DEFAULT 'deezer',
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS artists_name ON artists(name);

CREATE TABLE IF NOT EXISTS albums (
  id INTEGER PRIMARY KEY,
  mbid TEXT UNIQUE,
  title TEXT NOT NULL,
  slug TEXT NOT NULL,
  artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
  cover TEXT,              -- local cached
  remote_cover TEXT,
  release_date TEXT,
  year INTEGER,
  album_type TEXT,         -- album | ep | single | compilation
  label TEXT,
  nb_tracks INTEGER DEFAULT 0,
  duration INTEGER DEFAULT 0,
  genres TEXT,
  fans INTEGER DEFAULT 0,
  upc TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(artist_id, slug)
);
CREATE INDEX IF NOT EXISTS albums_artist ON albums(artist_id);
CREATE INDEX IF NOT EXISTS albums_year ON albums(year);
CREATE INDEX IF NOT EXISTS albums_label ON albums(label);

CREATE TABLE IF NOT EXISTS songs (
  id INTEGER PRIMARY KEY,
  mbid TEXT,
  title TEXT NOT NULL,
  slug TEXT NOT NULL,
  artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
  album_id INTEGER REFERENCES albums(id) ON DELETE SET NULL,
  track_no INTEGER,
  disc_no INTEGER,
  duration INTEGER,
  genres TEXT,
  isrc TEXT,
  popularity INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS songs_artist ON songs(artist_id);
CREATE INDEX IF NOT EXISTS songs_album ON songs(album_id);
CREATE INDEX IF NOT EXISTS songs_album_track ON songs(album_id, disc_no, track_no);
CREATE INDEX IF NOT EXISTS songs_slug ON songs(slug);
CREATE UNIQUE INDEX IF NOT EXISTS songs_mbid_u ON songs(mbid) WHERE mbid IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS songs_isrc_u ON songs(isrc) WHERE isrc IS NOT NULL;

CREATE TABLE IF NOT EXISTS album_artists (
  album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
  role TEXT DEFAULT 'main',
  PRIMARY KEY (album_id, artist_id)
);
CREATE TABLE IF NOT EXISTS song_artists (
  song_id INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
  role TEXT DEFAULT 'main',
  PRIMARY KEY (song_id, artist_id)
);

CREATE TABLE IF NOT EXISTS genres (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  slug TEXT NOT NULL UNIQUE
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
  favorite_artist_id INTEGER REFERENCES artists(id) ON DELETE SET NULL,
  favorite_album_id INTEGER REFERENCES albums(id) ON DELETE SET NULL,
  favorite_song_id INTEGER REFERENCES songs(id) ON DELETE SET NULL,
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

CREATE TABLE IF NOT EXISTS ratings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL CHECK (item_type IN ('song','album','artist')),
  item_id INTEGER NOT NULL,
  rating REAL NOT NULL CHECK (rating >= 0.5 AND rating <= 5),
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE (user_id, item_type, item_id)
);
CREATE INDEX IF NOT EXISTS ratings_item ON ratings(item_type, item_id);

CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL CHECK (item_type IN ('song','album','artist')),
  item_id INTEGER NOT NULL,
  rating REAL,
  body TEXT NOT NULL,
  contains_spoilers INTEGER DEFAULT 0,
  is_private INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE (user_id, item_type, item_id)
);
CREATE INDEX IF NOT EXISTS reviews_item ON reviews(item_type, item_id, created_at);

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

CREATE TABLE IF NOT EXISTS diary (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL CHECK (item_type IN ('song','album')),
  item_id INTEGER NOT NULL,
  listened_on TEXT NOT NULL,
  rating REAL,
  relisten INTEGER DEFAULT 0,
  review_id INTEGER REFERENCES reviews(id) ON DELETE SET NULL,
  note TEXT,
  is_private INTEGER DEFAULT 0,
  tags TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS diary_user ON diary(user_id, listened_on);
CREATE INDEX IF NOT EXISTS diary_item ON diary(item_type, item_id);

CREATE TABLE IF NOT EXISTS watchlist (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL CHECK (item_type IN ('song','album','artist')),
  item_id INTEGER NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, item_type, item_id)
);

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

CREATE TABLE IF NOT EXISTS list_items (
  list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL CHECK (item_type IN ('song','album','artist')),
  item_id INTEGER NOT NULL,
  position INTEGER NOT NULL,
  note TEXT,
  PRIMARY KEY (list_id, item_type, item_id)
);

CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  verb TEXT NOT NULL,               -- rated | reviewed | logged | listed | followed | liked | watched
  item_type TEXT,
  item_id INTEGER,
  ref_id INTEGER,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS activity_user ON activity(user_id, created_at);
CREATE INDEX IF NOT EXISTS activity_time ON activity(created_at);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);

/* Cross-source identifier registry used for duplicate detection.  An item can
 * have one row per source (deezer, musicbrainz, spotify, itunes, anghami,
 * isrc, upc, wikidata…); the UNIQUE(source, external_id) guarantees the same
 * external record can never be imported twice. */
CREATE TABLE IF NOT EXISTS external_ids (
  entity_type TEXT NOT NULL CHECK (entity_type IN ('song','album','artist')),
  entity_id INTEGER NOT NULL,
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (source, external_id)
);
CREATE INDEX IF NOT EXISTS external_ids_entity ON external_ids(entity_type, entity_id);

/* Alternative names / transliterations / spelling variants for catalog items */
CREATE TABLE IF NOT EXISTS aliases (
  entity_type TEXT NOT NULL CHECK (entity_type IN ('song','album','artist')),
  entity_id INTEGER NOT NULL,
  alias TEXT NOT NULL,
  norm TEXT NOT NULL,
  source TEXT DEFAULT 'curated',
  PRIMARY KEY (entity_type, entity_id, norm)
);
CREATE INDEX IF NOT EXISTS aliases_norm ON aliases(norm);

/* Bookkeeping for the continuous expansion pipeline (import / dedup report) */
CREATE TABLE IF NOT EXISTS catalog_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL,
  source TEXT,
  status TEXT DEFAULT 'running',
  inserted INTEGER DEFAULT 0,
  enriched INTEGER DEFAULT 0,
  skipped_duplicates INTEGER DEFAULT 0,
  merged_duplicates INTEGER DEFAULT 0,
  detail TEXT,
  started_at TEXT DEFAULT (datetime('now')),
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS import_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  user_id INTEGER,
  status TEXT DEFAULT 'pending',
  imported INTEGER DEFAULT 0,
  skipped INTEGER DEFAULT 0,
  detail TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
`;

db.exec(SCHEMA);

/* ---------- migrations for databases created by earlier versions ---------- */
function tableSql(name) {
  const r = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name);
  return r ? r.sql : '';
}

function migrate() {
  /* Songs used to carry UNIQUE(album_id, track_no, title) and UNIQUE(mbid),
     which forbids legitimate same-title bonus tracks and wastes ~55 bytes per
     song in auto-indexes.  Rebuild the table once, keeping rowids identical so
     ratings/reviews/list items stay attached. */
  const songsSql = tableSql('songs');
  if (songsSql && /UNIQUE\s*\(\s*album_id\s*,\s*track_no\s*,\s*title\s*\)/i.test(songsSql)) {
    db.pragma('foreign_keys = OFF');
    const cols = db.prepare('PRAGMA table_info(songs)').all().map((c) => c.name);
    const keep = ['id', 'mbid', 'title', 'slug', 'artist_id', 'album_id', 'track_no', 'disc_no', 'duration', 'genres', 'isrc', 'popularity', 'created_at'].filter((c) => cols.includes(c));
    try {
      db.exec('BEGIN');
      db.exec(`CREATE TABLE songs_new (
        id INTEGER PRIMARY KEY, mbid TEXT, title TEXT NOT NULL, slug TEXT NOT NULL,
        artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
        album_id INTEGER REFERENCES albums(id) ON DELETE SET NULL,
        track_no INTEGER, disc_no INTEGER, duration INTEGER, genres TEXT, isrc TEXT,
        popularity INTEGER DEFAULT 0, created_at TEXT DEFAULT (datetime('now')))`);
      db.exec(`INSERT INTO songs_new (${keep.join(',')}) SELECT ${keep.join(',')} FROM songs`);
      db.exec('DROP TABLE songs');
      db.exec('ALTER TABLE songs_new RENAME TO songs');
      db.exec(`CREATE INDEX IF NOT EXISTS songs_artist ON songs(artist_id);
        CREATE INDEX IF NOT EXISTS songs_album ON songs(album_id);
        CREATE INDEX IF NOT EXISTS songs_album_track ON songs(album_id, disc_no, track_no);
        CREATE INDEX IF NOT EXISTS songs_slug ON songs(slug);
        CREATE UNIQUE INDEX IF NOT EXISTS songs_mbid_u ON songs(mbid) WHERE mbid IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS songs_isrc_u ON songs(isrc) WHERE isrc IS NOT NULL;`);
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (e2) {}
      throw e;
    } finally {
      db.pragma('foreign_keys = ON');
    }
  }
  /* Maintenance: song_artists 'main' rows duplicate songs.artist_id; external_ids
     rows for the 'deezer' source duplicate the primary rowid. */
  try {
    db.exec("DELETE FROM song_artists WHERE role = 'main'");
    db.exec("DELETE FROM external_ids WHERE source = 'deezer' AND entity_type = 'song' AND external_id = CAST(entity_id AS TEXT)");
    db.exec("DELETE FROM external_ids WHERE source = 'deezer' AND entity_type = 'album' AND external_id = CAST(entity_id AS TEXT)");
    db.exec("DELETE FROM external_ids WHERE source = 'deezer' AND entity_type = 'artist' AND external_id = CAST(entity_id AS TEXT)");
  } catch (e) {}
  /* Redundant indexes replaced by the FTS index / composite indexes */
  db.exec(`DROP INDEX IF EXISTS songs_title;
    DROP INDEX IF EXISTS albums_title;
    DROP INDEX IF EXISTS artists_slug;
    CREATE INDEX IF NOT EXISTS artists_name ON artists(name);
    CREATE INDEX IF NOT EXISTS albums_label ON albums(label);`);
}
migrate();

module.exports = { db, DB_PATH, DATA_DIR, migrate };
