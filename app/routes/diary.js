'use strict';
const express = require('express');
const { db } = require('../lib/db');
const D = require('../lib/data');
const auth = require('../lib/auth');
const h = require('../lib/helpers');

const router = express.Router();

/* Full diary page: log a listen via a form */
router.get('/log', auth.requireLogin, (req, res) => {
  const type = req.query.type || 'album';
  const recent = db.prepare(`SELECT d.*, COALESCE(s.title, a.title) item_title, COALESCE(s.slug, a.slug) item_slug
    FROM diary d LEFT JOIN songs s ON d.item_type='song' AND s.id=d.item_id
    LEFT JOIN albums a ON d.item_type='album' AND a.id=d.item_id
    WHERE d.user_id=? ORDER BY d.created_at DESC LIMIT 10`).all(req.user.id);
  res.render('log', { title: 'Log a listen', type, recent, q: req.query.q || '', results: null });
});

router.get('/log/search', auth.requireLogin, (req, res) => {
  const q = String(req.query.q || '').trim();
  let results = [];
  if (q) {
    const like = `%${q}%`;
    results = [
      ...db.prepare(`SELECT a.id, a.title, a.slug, COALESCE(a.cover, a.remote_cover) image, 'album' item_type, ar.name sub, a.year FROM albums a JOIN artists ar ON ar.id=a.artist_id WHERE a.title LIKE ? ORDER BY a.id DESC LIMIT 8`).all(like),
      ...db.prepare(`SELECT s.id, s.title, s.slug, COALESCE(al.cover, al.remote_cover) image, 'song' item_type, ar.name sub, al.year FROM songs s JOIN artists ar ON ar.id=s.artist_id LEFT JOIN albums al ON al.id=s.album_id WHERE s.title LIKE ? ORDER BY s.popularity DESC LIMIT 8`).all(like),
    ];
  }
  res.render('log', { title: 'Log a listen', type: req.query.type || 'album', recent: [], q, results });
});

/* API */
router.post('/api/diary', auth.requireLogin, (req, res) => {
  const { item_type, item_id, listened_on, rating, relisten, note, is_private } = req.body;
  if (!['song', 'album'].includes(item_type)) return res.status(400).json({ error: 'Diary entries can only be songs or albums.' });
  const item = D.getItem(item_type, item_id);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const date = /^\d{4}-\d{2}-\d{2}$/.test(listened_on || '') ? listened_on : new Date().toISOString().slice(0, 10);
  const info = db.prepare(`INSERT INTO diary (user_id, item_type, item_id, listened_on, rating, relisten, note, is_private)
    VALUES (?,?,?,?,?,?,?,?)`).run(req.user.id, item_type, item.id, date,
    rating ? Number(rating) : null, relisten ? 1 : 0, note || null, is_private ? 1 : 0);
  if (rating) {
    db.prepare(`INSERT INTO ratings (user_id, item_type, item_id, rating) VALUES (?,?,?,?)
      ON CONFLICT(user_id, item_type, item_id) DO UPDATE SET rating=excluded.rating, updated_at=datetime('now')`)
      .run(req.user.id, item_type, item.id, Number(rating));
  }
  D.logActivity(req.user.id, 'logged', item_type, item.id, info.lastInsertRowid);
  res.json({ ok: true, message: 'Logged to your diary', id: info.lastInsertRowid });
});

router.post('/api/diary/:id/delete', auth.requireLogin, (req, res) => {
  const row = db.prepare('SELECT * FROM diary WHERE id=?').get(req.params.id);
  if (!row || row.user_id !== req.user.id) return res.status(404).json({ error: 'Not found' });
  db.prepare('DELETE FROM diary WHERE id=?').run(row.id);
  res.json({ ok: true });
});

module.exports = router;
