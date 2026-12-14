'use strict';
const express = require('express');
const { db } = require('../lib/db');
const D = require('../lib/data');
const h = require('../lib/helpers');
const { decorateReviews, popularItemsAll } = require('./home');

const router = express.Router();

function ranked(type, order, limit = 50) {
  const table = D.TABLE[type];
  return db.prepare(`SELECT t.*, (SELECT AVG(rating) FROM ratings r WHERE r.item_type=? AND r.item_id=t.id) avg_rating,
      (SELECT COUNT(*) FROM ratings r WHERE r.item_type=? AND r.item_id=t.id) rating_count
    FROM ${table} t WHERE avg_rating IS NOT NULL ORDER BY ${order} LIMIT ?`).all(type, type, limit);
}

router.get('/popular', (req, res) => {
  const week = db.prepare(`SELECT item_type, item_id, COUNT(*) c, AVG(rating) avg_rating FROM ratings
    WHERE created_at >= datetime('now','-7 days') GROUP BY item_type, item_id ORDER BY c DESC LIMIT 24`).all();
  const items = week.map((r) => {
    const it = D.getItem(r.item_type, r.item_id);
    return it ? { item_type: r.item_type, title: it.title || it.name, slug: it.slug, image: it.image, avg_rating: r.avg_rating, rating_count: r.c } : null;
  }).filter(Boolean);
  const newReviews = decorateReviews(D.popularReviews({ per: 8, period: 'week' }), req.user && req.user.id);
  const newLists = D.popularLists({ per: 6 }).map((l) => ({ ...l, covers: D.listPreview(l.id, 4) }));
  res.render('popular', {
    title: 'Popular this week',
    items: items.length ? items : popularItemsAll(24),
    newReviews, newLists,
    trendingSongs: db.prepare(`SELECT s.*, ar.name artist_name, ar.slug artist_slug, al.cover,
        (SELECT COUNT(*) FROM diary d WHERE d.item_type='song' AND d.item_id=s.id AND d.listened_on >= date('now','-30 days')) listens
      FROM songs s JOIN artists ar ON ar.id=s.artist_id LEFT JOIN albums al ON al.id=s.album_id
      ORDER BY listens DESC, s.popularity DESC LIMIT 12`).all(),
  });
});

router.get('/songs/popular', (req, res) => {
  const rows = ranked('song', 'rating_count DESC, avg_rating DESC', 100).map((s) => ({ ...s, artist: db.prepare('SELECT name, slug FROM artists WHERE id=?').get(s.artist_id) }));
  res.render('rankings', { title: 'Popular songs', heading: 'Popular songs', type: 'song', rows, mode: 'popular' });
});

router.get('/artists/popular', (req, res) => {
  const rows = ranked('artist', 'rating_count DESC, avg_rating DESC', 100);
  res.render('rankings', { title: 'Popular artists', heading: 'Popular artists', type: 'artist', rows, mode: 'popular' });
});

router.get('/albums/popular', (req, res) => {
  const rows = ranked('album', 'rating_count DESC, avg_rating DESC', 100)
    .map((a) => ({ ...a, artist: db.prepare('SELECT name, slug FROM artists WHERE id=?').get(a.artist_id) }));
  res.render('rankings', { title: 'Popular albums', heading: 'Popular albums', type: 'album', rows, mode: 'popular' });
});

router.get('/albums/top-rated', (req, res) => {
  const rows = db.prepare(`SELECT a.*, ar.name artist_name,
      (SELECT AVG(rating) FROM ratings r WHERE r.item_type='album' AND r.item_id=a.id) avg_rating,
      (SELECT COUNT(*) FROM ratings r WHERE r.item_type='album' AND r.item_id=a.id) rating_count
    FROM albums a JOIN artists ar ON ar.id=a.artist_id
    WHERE rating_count >= 3 ORDER BY avg_rating DESC, rating_count DESC LIMIT 100`).all();
  res.render('rankings', { title: 'Top rated albums', heading: 'Top 100 albums', type: 'album', rows, mode: 'top' });
});

router.get('/songs/top-rated', (req, res) => {
  const rows = db.prepare(`SELECT s.*, ar.name artist_name, al.cover,
      (SELECT AVG(rating) FROM ratings r WHERE r.item_type='song' AND r.item_id=s.id) avg_rating,
      (SELECT COUNT(*) FROM ratings r WHERE r.item_type='song' AND r.item_id=s.id) rating_count
    FROM songs s JOIN artists ar ON ar.id=s.artist_id LEFT JOIN albums al ON al.id=s.album_id
    WHERE rating_count >= 2 ORDER BY avg_rating DESC, rating_count DESC LIMIT 100`).all();
  res.render('rankings', { title: 'Top rated songs', heading: 'Top 100 songs', type: 'song', rows, mode: 'top' });
});

router.get('/artists/top-rated', (req, res) => {
  const rows = db.prepare(`SELECT a.*, (SELECT AVG(rating) FROM ratings r WHERE r.item_type='artist' AND r.item_id=a.id) avg_rating,
      (SELECT COUNT(*) FROM ratings r WHERE r.item_type='artist' AND r.item_id=a.id) rating_count
    FROM artists a WHERE rating_count >= 2 ORDER BY avg_rating DESC, rating_count DESC LIMIT 100`).all();
  res.render('rankings', { title: 'Top rated artists', heading: 'Top 100 artists', type: 'artist', rows, mode: 'top' });
});

/* Hub pages keep every documented section reachable from one place. */
router.get('/rankings', (req, res) => {
  const sections = [
    { title: 'Top-rated albums', sub: 'Highest average rating from FIELDER members', href: '/albums/top-rated/' },
    { title: 'Top-rated songs', sub: 'The best individual tracks right now', href: '/songs/top-rated/' },
    { title: 'Top-rated artists', sub: 'Artists with the strongest averages', href: '/artists/top-rated/' },
    { title: 'Popular albums', sub: 'Most rated albums across the site', href: '/albums/popular/' },
    { title: 'Popular songs', sub: 'Most rated tracks across the site', href: '/songs/popular/' },
    { title: 'Popular artists', sub: 'Most rated artists across the site', href: '/artists/popular/' },
  ];
  res.render('rankings-index', { title: 'Rankings', sections });
});

router.get('/stats', (req, res) => res.redirect(req.user ? `/member/${req.user.username}/?tab=stats` : '/join'));

router.get('/charts', (req, res) => {
  const mostLogged = db.prepare(`SELECT d.item_type, d.item_id, COUNT(*) c FROM diary d WHERE d.is_private=0 GROUP BY d.item_type, d.item_id ORDER BY c DESC LIMIT 20`).all()
    .map((r) => { const it = D.getItem(r.item_type, r.item_id); return it ? { ...r, title: it.title || it.name, slug: it.slug, image: it.image, item_type: r.item_type } : null; }).filter(Boolean);
  const mostListed = db.prepare(`SELECT li.item_type, li.item_id, COUNT(*) c FROM list_items li GROUP BY li.item_type, li.item_id ORDER BY c DESC LIMIT 20`).all()
    .map((r) => { const it = D.getItem(r.item_type, r.item_id); return it ? { ...r, title: it.title || it.name, slug: it.slug, image: it.image, item_type: r.item_type } : null; }).filter(Boolean);
  res.render('charts', { title: 'Charts', mostLogged, mostListed });
});

router.get('/recommendations', (req, res) => {
  if (!req.user) return res.redirect('/join');
  const topGenres = db.prepare(`SELECT al.genres FROM ratings r JOIN albums al ON al.id=r.item_id
    WHERE r.user_id=? AND r.item_type='album' AND r.rating >= 4`).all(req.user.id);
  const genreCount = {};
  topGenres.forEach((r) => { try { JSON.parse(r.genres || '[]').forEach((g) => (genreCount[g] = (genreCount[g] || 0) + 1)); } catch (e) {} });
  const top = Object.entries(genreCount).sort((a, b) => b[1] - a[1]).slice(0, 4).map((g) => g[0]);
  const rated = new Set(db.prepare("SELECT item_type || ':' || item_id k FROM ratings WHERE user_id=?").all(req.user.id).map((r) => r.k));
  let albums = [];
  if (top.length) {
    const where = top.map(() => 'a.genres LIKE ?').join(' OR ');
    albums = db.prepare(`SELECT a.*, ar.name artist_name FROM albums a JOIN artists ar ON ar.id=a.artist_id
      WHERE (${where}) ORDER BY a.fans DESC LIMIT 60`).all(...top.map((g) => `%"${g}"%`));
  }
  albums = albums.filter((a) => !rated.has('album:' + a.id)).slice(0, 18);
  if (albums.length < 12) {
    const extra = db.prepare('SELECT a.*, ar.name artist_name FROM albums a JOIN artists ar ON ar.id=a.artist_id ORDER BY a.fans DESC LIMIT 80').all()
      .filter((a) => !rated.has('album:' + a.id));
    albums = albums.concat(extra.slice(0, 18 - albums.length));
  }
  const artists = db.prepare(`SELECT * FROM artists ORDER BY fans DESC LIMIT 30`).all().filter((a) => !rated.has('artist:' + a.id)).slice(0, 12);
  res.render('recommendations', { title: 'Recommended for you', albums, artists, topGenres: top });
});

module.exports = router;
