'use strict';
const express = require('express');
const { db } = require('../lib/db');
const D = require('../lib/data');
const auth = require('../lib/auth');
const h = require('../lib/helpers');

const router = express.Router();

function requireAdmin(req, res, next) {
  if (!req.user) return res.redirect('/signin?next=/admin');
  if (!req.user.is_admin) return res.status(403).render('error', { title: 'Forbidden', code: 403, message: 'You need administrator access to view this page.' });
  next();
}

router.get('/admin', requireAdmin, (req, res) => {
  const counts = {
    artists: db.prepare('SELECT COUNT(*) c FROM artists').get().c,
    albums: db.prepare('SELECT COUNT(*) c FROM albums').get().c,
    songs: db.prepare('SELECT COUNT(*) c FROM songs').get().c,
    users: db.prepare('SELECT COUNT(*) c FROM users').get().c,
    ratings: db.prepare('SELECT COUNT(*) c FROM ratings').get().c,
    reviews: db.prepare('SELECT COUNT(*) c FROM reviews').get().c,
    comments: db.prepare('SELECT COUNT(*) c FROM comments').get().c,
    lists: db.prepare('SELECT COUNT(*) c FROM lists').get().c,
    diary: db.prepare('SELECT COUNT(*) c FROM diary').get().c,
    likes: db.prepare('SELECT COUNT(*) c FROM likes').get().c,
    genres: db.prepare('SELECT COUNT(*) c FROM genres').get().c,
    jobs: db.prepare('SELECT COUNT(*) c FROM import_jobs').get().c,
  };
  const noImageArtists = db.prepare("SELECT COUNT(*) c FROM artists WHERE picture IS NULL AND (wiki_image IS NULL OR wiki_image='')").get().c;
  const noCoverAlbums = db.prepare('SELECT COUNT(*) c FROM albums WHERE cover IS NULL').get().c;
  const noDateAlbums = db.prepare('SELECT COUNT(*) c FROM albums WHERE release_date IS NULL').get().c;
  const noGenreArtists = db.prepare("SELECT COUNT(*) c FROM artists WHERE genres IS NULL OR genres='[]'").get().c;
  const recentUsers = db.prepare('SELECT * FROM users ORDER BY id DESC LIMIT 12').all();
  const recentRatings = db.prepare(`SELECT r.*, u.username FROM ratings r JOIN users u ON u.id=r.user_id ORDER BY r.id DESC LIMIT 12`).all();
  const recentReviews = db.prepare(`SELECT r.*, u.username FROM reviews r JOIN users u ON u.id=r.user_id ORDER BY r.id DESC LIMIT 10`).all();
  const jobs = db.prepare('SELECT * FROM import_jobs ORDER BY id DESC LIMIT 10').all();
  res.render('admin', { title: 'Admin', counts, noImageArtists, noCoverAlbums, noDateAlbums, noGenreArtists, recentUsers, recentRatings, recentReviews, jobs });
});

router.post('/admin/user/:id', requireAdmin, (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
  if (!u) return res.redirect('/admin');
  if (req.body.action === 'admin') db.prepare('UPDATE users SET is_admin=? WHERE id=?').run(u.is_admin ? 0 : 1, u.id);
  if (req.body.action === 'delete' && u.id !== req.user.id) db.prepare('DELETE FROM users WHERE id=?').run(u.id);
  res.redirect('/admin');
});

router.post('/admin/genres/sync', requireAdmin, (req, res) => {
  const set = new Map();
  for (const row of db.prepare('SELECT genres FROM albums WHERE genres IS NOT NULL').all()) {
    try { JSON.parse(row.genres).forEach((g) => { const s = String(g).toLowerCase().replace(/[^a-z0-9]+/g, '-'); if (s) set.set(s, g); }); } catch (e) {}
  }
  const ins = db.prepare('INSERT OR IGNORE INTO genres (name, slug) VALUES (?,?)');
  for (const [slug, name] of set) ins.run(name, slug);
  res.redirect('/admin');
});

/* ---------- import endpoints (front-end for scripts/catalog + importers) ---------- */
router.get('/import', auth.requireLogin, (req, res) => {
  const jobs = db.prepare('SELECT * FROM import_jobs WHERE user_id=? ORDER BY id DESC LIMIT 20').all(req.user.id);
  res.render('import', { title: 'Import listening history', jobs, result: null });
});

router.post('/import', auth.requireLogin, (req, res) => {
  const source = String(req.body.source || 'spotify').toLowerCase();
  const raw = String(req.body.payload || '').trim();
  const jobs = db.prepare('SELECT * FROM import_jobs WHERE user_id=? ORDER BY id DESC LIMIT 20').all(req.user.id);
  if (!['spotify', 'anghami', 'apple', 'lastfm'].includes(source)) {
    return res.status(400).render('import', { title: 'Import listening history', jobs, result: { error: 'Unsupported source.' } });
  }
  if (!raw) return res.status(400).render('import', { title: 'Import listening history', jobs, result: { error: 'Paste your export or upload a file first.' } });

  const job = db.prepare('INSERT INTO import_jobs (source, user_id, status) VALUES (?,?,?)').run(source, req.user.id, 'running');
  const jobId = job.lastInsertRowid;

  let entries = [];
  try {
    const parsed = JSON.parse(raw);
    entries = normaliseImport(parsed, source);
  } catch (e) {
    db.prepare('UPDATE import_jobs SET status=?, detail=? WHERE id=?').run('failed', 'Could not parse the file as JSON: ' + e.message, jobId);
    return res.render('import', { title: 'Import listening history', jobs, result: { error: 'Could not parse that file as JSON. Upload a Spotify "StreamingHistory" JSON export or a list of {"title","artist","played_at"} objects.' } });
  }

  let imported = 0, skipped = 0, unmatched = [];
  for (const e of entries) {
    const song = findSong(e.title, e.artist);
    if (!song) { skipped++; if (unmatched.length < 12) unmatched.push(`${e.title} — ${e.artist}`); continue; }
    const date = (e.played_at || '').slice(0, 10) || new Date().toISOString().slice(0, 10);
    const exists = db.prepare('SELECT 1 FROM diary WHERE user_id=? AND item_type=? AND item_id=? AND listened_on=?').get(req.user.id, 'song', song.id, date);
    if (exists) { skipped++; continue; }
    db.prepare(`INSERT INTO diary (user_id, item_type, item_id, listened_on, note) VALUES (?,?,?,?,?)`)
      .run(req.user.id, 'song', song.id, date, `Imported from ${source}`);
    imported++;
  }
  db.prepare('UPDATE import_jobs SET status=?, imported=?, skipped=?, detail=? WHERE id=?')
    .run('complete', imported, skipped, unmatched.length ? 'Unmatched: ' + unmatched.join('; ') : null, jobId);
  D.logActivity(req.user.id, 'imported listening history from', null, null);
  const jobs2 = db.prepare('SELECT * FROM import_jobs WHERE user_id=? ORDER BY id DESC LIMIT 20').all(req.user.id);
  res.render('import', { title: 'Import listening history', jobs: jobs2, result: { imported, skipped, unmatched } });
});

function normaliseImport(parsed, source) {
  const list = Array.isArray(parsed) ? parsed : (parsed.items || parsed.history || parsed.data || []);
  return list.map((row) => {
    if (typeof row === 'string') {
      const [title, artist] = row.split(' - ').map((s) => s && s.trim());
      return { title, artist };
    }
    return {
      title: row.trackName || row.title || row.name || row.song || row.track || '',
      artist: row.artistName || row.artist || row.artist_name || (row.artists && row.artists[0] && (row.artists[0].name || row.artists[0])) || '',
      played_at: row.endTime || row.played_at || row.ts || row.playedAt || row.date || '',
    };
  }).filter((e) => e.title);
}

function findSong(title, artist) {
  if (!title) return null;
  const t = String(title).replace(/\s*\(.*?\)\s*/g, '').trim();
  if (artist) {
    const row = db.prepare(`SELECT s.* FROM songs s JOIN artists ar ON ar.id=s.artist_id
      WHERE s.title = ? COLLATE NOCASE AND ar.name = ? COLLATE NOCASE LIMIT 1`).get(t, artist.trim());
    if (row) return row;
  }
  return db.prepare('SELECT * FROM songs WHERE title = ? COLLATE NOCASE ORDER BY popularity DESC LIMIT 1').get(t);
}

module.exports = router;
