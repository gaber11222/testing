'use strict';
const express = require('express');
const { db } = require('../lib/db');
const D = require('../lib/data');
const h = require('../lib/helpers');
const auth = require('../lib/auth');

const router = express.Router();
const TYPES = new Set(['song', 'album', 'artist']);

/* ---------------- rate ---------------- */
router.post('/api/rate', auth.requireLogin, (req, res) => {
  const { item_type, item_id } = req.body;
  let rating = Number(req.body.rating || 0);
  if (!TYPES.has(item_type)) return res.status(400).json({ error: 'Invalid item type' });
  if (!(rating >= 0 && rating <= 5)) return res.status(400).json({ error: 'Ratings are 0.5–5 stars' });
  rating = Math.round(rating * 2) / 2;
  const item = D.getItem(item_type, item_id);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  if (rating === 0) {
    db.prepare('DELETE FROM ratings WHERE user_id=? AND item_type=? AND item_id=?').run(req.user.id, item_type, item.id);
    db.prepare('UPDATE reviews SET rating=NULL WHERE user_id=? AND item_type=? AND item_id=?').run(req.user.id, item_type, item.id);
  } else {
    db.prepare(`INSERT INTO ratings (user_id, item_type, item_id, rating) VALUES (?,?,?,?)
      ON CONFLICT(user_id, item_type, item_id) DO UPDATE SET rating=excluded.rating, updated_at=datetime('now')`)
      .run(req.user.id, item_type, item.id, rating);
    db.prepare(`UPDATE reviews SET rating=? WHERE user_id=? AND item_type=? AND item_id=?`).run(rating, req.user.id, item_type, item.id);
    D.logActivity(req.user.id, 'rated', item_type, item.id);
  }
  const s = D.ratingSummary(item_type, item.id);
  res.json({ ok: true, rating: rating || null, average: s.average, count: s.count });
});

/* ---------------- like ---------------- */
router.post('/api/like', auth.requireLogin, (req, res) => {
  const { target_type, target_id } = req.body;
  if (!['review', 'list', 'diary', 'song', 'album', 'artist'].includes(target_type)) return res.status(400).json({ error: 'Bad target' });
  const exists = db.prepare('SELECT 1 FROM likes WHERE user_id=? AND target_type=? AND target_id=?').get(req.user.id, target_type, target_id);
  if (exists) db.prepare('DELETE FROM likes WHERE user_id=? AND target_type=? AND target_id=?').run(req.user.id, target_type, target_id);
  else {
    db.prepare('INSERT INTO likes (user_id, target_type, target_id) VALUES (?,?,?)').run(req.user.id, target_type, target_id);
    D.logActivity(req.user.id, 'liked', null, null, Number(target_id));
  }
  res.json({ ok: true, liked: !exists, count: D.likeCount(target_type, target_id) });
});

/* ---------------- follow ---------------- */
router.post('/api/follow', auth.requireLogin, (req, res) => {
  const targetId = Number(req.body.user_id);
  if (!targetId || targetId === req.user.id) return res.status(400).json({ error: 'Invalid user' });
  const target = db.prepare('SELECT id, username FROM users WHERE id=?').get(targetId);
  if (!target) return res.status(404).json({ error: 'Member not found' });
  const exists = db.prepare('SELECT 1 FROM follows WHERE follower_id=? AND following_id=?').get(req.user.id, targetId);
  if (exists) db.prepare('DELETE FROM follows WHERE follower_id=? AND following_id=?').run(req.user.id, targetId);
  else {
    db.prepare('INSERT INTO follows (follower_id, following_id) VALUES (?,?)').run(req.user.id, targetId);
    D.logActivity(req.user.id, 'followed', null, null);
  }
  res.json({ ok: true, following: !exists, followers: D.followerCount(targetId) });
});

/* ---------------- watchlist ---------------- */
router.post('/api/watchlist', auth.requireLogin, (req, res) => {
  const { item_type, item_id } = req.body;
  if (!TYPES.has(item_type)) return res.status(400).json({ error: 'Bad type' });
  const item = D.getItem(item_type, item_id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  const exists = db.prepare('SELECT 1 FROM watchlist WHERE user_id=? AND item_type=? AND item_id=?').get(req.user.id, item_type, item.id);
  if (exists) db.prepare('DELETE FROM watchlist WHERE user_id=? AND item_type=? AND item_id=?').run(req.user.id, item_type, item.id);
  else {
    db.prepare('INSERT INTO watchlist (user_id, item_type, item_id) VALUES (?,?,?)').run(req.user.id, item_type, item.id);
    D.logActivity(req.user.id, 'added to want to listen', item_type, item.id);
  }
  res.json({ ok: true, inList: !exists });
});

/* ---------------- comments ---------------- */
router.post('/api/comment', auth.requireLogin, (req, res) => {
  const reviewId = Number(req.body.review_id);
  const body = String(req.body.body || '').trim().slice(0, 4000);
  const review = db.prepare('SELECT * FROM reviews WHERE id=?').get(reviewId);
  if (!review) return res.status(404).json({ error: 'Review not found' });
  if (!body) return res.status(400).json({ error: 'Comment cannot be empty' });
  db.prepare('INSERT INTO comments (user_id, review_id, body) VALUES (?,?,?)').run(req.user.id, reviewId, body);
  D.logActivity(req.user.id, 'commented on a review of', review.item_type, review.item_id, reviewId);
  const html = `<img class="avatar sm" src="${req.user.avatar || '/static/img/avatar-default.svg'}" alt="">
    <div class="comment-body"><div class="comment-meta"><a href="/member/${req.user.username}/">${h.escapeHtml(req.user.display_name || req.user.username)}</a> · just now</div>${h.escapeHtml(body)}</div>`;
  res.json({ ok: true, html });
});

/* ---------------- add to a list from an item page ---------------- */
router.post('/api/list/add', auth.requireLogin, (req, res) => {
  const listId = Number(req.body.list_id);
  const { item_type, item_id } = req.body;
  const list = db.prepare('SELECT * FROM lists WHERE id=? AND user_id=?').get(listId, req.user.id);
  if (!list) return res.status(404).json({ error: 'List not found' });
  if (!TYPES.has(item_type)) return res.status(400).json({ error: 'Bad type' });
  const max = db.prepare('SELECT MAX(position) m FROM list_items WHERE list_id=?').get(listId).m || 0;
  const info = db.prepare('INSERT OR IGNORE INTO list_items (list_id, item_type, item_id, position) VALUES (?,?,?,?)')
    .run(listId, item_type, item_id, max + 1);
  db.prepare("UPDATE lists SET updated_at=datetime('now') WHERE id=?").run(listId);
  if (!info.changes) return res.json({ ok: true, already: true });
  res.json({ ok: true });
});

/* ---------------- favorites ---------------- */
router.post('/api/favorite', auth.requireLogin, (req, res) => {
  const { item_type, item_id } = req.body;
  if (!TYPES.has(item_type)) return res.status(400).json({ error: 'Bad type' });
  const col = { song: 'favorite_song_id', album: 'favorite_album_id', artist: 'favorite_artist_id' }[item_type];
  const current = req.user[col];
  const val = Number(current) === Number(item_id) ? null : Number(item_id);
  db.prepare(`UPDATE users SET ${col}=? WHERE id=?`).run(val, req.user.id);
  res.json({ ok: true, value: val });
});

/* ---------------- public JSON API ---------------- */
router.get('/api/docs', (req, res) => {
  res.render('api-docs', { title: 'API' });
});
router.get('/api', (req, res) => res.redirect('/api/docs'));
router.get('/api-docs', (req, res) => res.redirect('/api/docs'));

router.get('/api/v1/items', (req, res) => {
  const type = req.query.type || 'album';
  if (!TYPES.has(type)) return res.status(400).json({ error: 'type must be song, album or artist' });
  const limit = Math.min(100, parseInt(req.query.limit || '20', 10));
  const offset = Math.max(0, parseInt(req.query.offset || '0', 10));
  const q = String(req.query.q || '').trim();
  if (q) {
    const out = require('../lib/search').search(q, { types: [type], limit, offset });
    return res.json({ type, count: out.items.length, items: out.items.map((r) => ({ id: r.id, slug: r.slug, title: r.title, type })) });
  }
  const table = D.TABLE[type];
  const rows = db.prepare(`SELECT * FROM ${table} ORDER BY ${type === 'artist' ? 'fans' : type === 'album' ? 'fans' : 'popularity'} DESC LIMIT ? OFFSET ?`).all(limit, offset);
  res.json({ type, count: rows.length, items: rows.map((r) => ({ id: r.id, slug: r.slug, title: r.title || r.name, type })) });
});

router.get('/api/v1/ratings', (req, res) => {
  const type = req.query.type || 'album';
  if (!TYPES.has(type)) return res.status(400).json({ error: 'bad type' });
  const rows = db.prepare(`SELECT item_id, COUNT(*) count, AVG(rating) average FROM ratings WHERE item_type=? GROUP BY item_id ORDER BY count DESC LIMIT 100`).all(type);
  res.json({ type, ratings: rows });
});

module.exports = router;
