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
CREATE INDEX IF NOT EXISTS artists_slug ON artists(slug);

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
CREATE INDEX IF NOT EXISTS albums_title ON albums(title);
CREATE INDEX IF NOT EXISTS albums_year ON albums(year);

CREATE TABLE IF NOT EXISTS songs (
  id INTEGER PRIMARY KEY,
  mbid TEXT UNIQUE,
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
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(album_id, track_no, title)
);
CREATE INDEX IF NOT EXISTS songs_artist ON songs(artist_id);
CREATE INDEX IF NOT EXISTS songs_album ON songs(album_id);
CREATE INDEX IF NOT EXISTS songs_title ON songs(title);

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

module.exports = { db, DB_PATH, DATA_DIR };
