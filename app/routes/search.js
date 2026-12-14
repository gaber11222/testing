'use strict';
const express = require('express');
const { db } = require('../lib/db');
const D = require('../lib/data');
const h = require('../lib/helpers');

const router = express.Router();

function searchAll(q, type) {
  const like = `%${q}%`;
  const out = [];
  if (!type || type === 'song') {
    out.push(...db.prepare(`SELECT s.id, s.title, s.slug, s.duration, ar.name sub, ar.slug sub_slug, COALESCE(al.cover, al.remote_cover) image, al.year,
        'song' item_type FROM songs s JOIN artists ar ON ar.id=s.artist_id LEFT JOIN albums al ON al.id=s.album_id
      WHERE s.title LIKE ? ORDER BY s.popularity DESC LIMIT 40`).all(like));
  }
  if (!type || type === 'album') {
    out.push(...db.prepare(`SELECT a.id, a.title, a.slug, ar.name sub, ar.slug sub_slug, COALESCE(a.cover, a.remote_cover) image, a.year,
        'album' item_type FROM albums a JOIN artists ar ON ar.id=a.artist_id
      WHERE a.title LIKE ? ORDER BY a.fans DESC LIMIT 40`).all(like));
  }
  if (!type || type === 'artist') {
    out.push(...db.prepare(`SELECT a.id, a.name title, a.slug, a.area sub, NULL sub_slug,
        COALESCE(a.picture, a.wiki_image) image, NULL year, 'artist' item_type FROM artists a
      WHERE a.name LIKE ? ORDER BY a.fans DESC LIMIT 40`).all(like));
  }
  return out;
}

router.get('/search', (req, res) => {
  const q = String(req.query.q || '').trim();
  const type = req.query.type || '';
  const sort = req.query.sort || '';
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const per = 30;
  let results = [];
  let total = 0;
  if (q) {
    results = searchAll(q, type);
    if (sort === 'name') results.sort((a, b) => a.title.localeCompare(b.title));
    if (sort === 'year') results.sort((a, b) => (b.year || 0) - (a.year || 0));
    total = results.length;
    results = results.slice((page - 1) * per, page * per);
  }
  const songsTop = q ? db.prepare(`SELECT s.*, ar.name artist_name, ar.slug artist_slug, al.cover FROM songs s JOIN artists ar ON ar.id=s.artist_id LEFT JOIN albums al ON al.id=s.album_id WHERE s.title LIKE ? ORDER BY s.popularity DESC LIMIT 8`).all(`%${q}%`) : [];
  const albumsTop = q ? db.prepare(`SELECT a.*, ar.name artist_name FROM albums a JOIN artists ar ON ar.id=a.artist_id WHERE a.title LIKE ? ORDER BY a.fans DESC LIMIT 8`).all(`%${q}%`) : [];
  const artistsTop = q ? db.prepare(`SELECT * FROM artists WHERE name LIKE ? ORDER BY fans DESC LIMIT 8`).all(`%${q}%`) : [];
  const membersTop = q ? db.prepare(`SELECT * FROM users WHERE username LIKE ? OR display_name LIKE ? LIMIT 5`).all(`%${q}%`, `%${q}%`) : [];
  res.render('search', {
    title: q ? `Search: ${q}` : 'Search', q, type, sort, results, total, page, per,
    songsTop, albumsTop, artistsTop, membersTop,
  });
});

router.get('/api/suggest', (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json({ results: [] });
  const like = `%${q}%`;
  const items = [
    ...db.prepare(`SELECT 'artist' type, name title, slug, NULL sub FROM artists WHERE name LIKE ? ORDER BY fans DESC LIMIT 3`).all(like),
    ...db.prepare(`SELECT 'album' type, a.title, a.slug, ar.name sub FROM albums a JOIN artists ar ON ar.id=a.artist_id WHERE a.title LIKE ? ORDER BY a.fans DESC LIMIT 3`).all(like),
    ...db.prepare(`SELECT 'song' type, s.title, s.slug, ar.name sub FROM songs s JOIN artists ar ON ar.id=s.artist_id WHERE s.title LIKE ? ORDER BY s.popularity DESC LIMIT 3`).all(like),
    ...db.prepare(`SELECT 'member' type, username title, username slug, display_name sub FROM users WHERE username LIKE ? LIMIT 2`).all(like),
  ].map((r) => ({
    type: r.type,
    title: h.escapeHtml(r.title),
    sub: h.escapeHtml(r.sub || ''),
    url: r.type === 'member' ? `/member/${r.slug}/` : `/${r.type}/${r.slug}/`,
  }));
  res.json({ results: items });
});

module.exports = router;
