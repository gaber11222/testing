'use strict';
const express = require('express');
const { db } = require('../lib/db');
const h = require('../lib/helpers');
const S = require('../lib/search');

const router = express.Router();

/* Allowed `type` query values → search kinds.  Kept backwards compatible with
 * the original song/album/artist filters and adds labels and genres. */
const TYPE_MAP = {
  song: ['song'], songs: ['song'],
  album: ['album'], albums: ['album'],
  artist: ['artist'], artists: ['artist'],
  label: ['label'], labels: ['label'],
  genre: ['genre'], genres: ['genre'],
};

function parseTypes(typeParam) {
  const raw = String(typeParam || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const kinds = [];
  for (const t of raw) for (const k of TYPE_MAP[t] || []) if (!kinds.includes(k)) kinds.push(k);
  return kinds;
}

function itemUrl(r) {
  if (r.kind === 'artist') return `/artist/${r.slug}/`;
  if (r.kind === 'album') return `/album/${r.slug}/`;
  if (r.kind === 'song') return `/song/${r.slug}/`;
  if (r.kind === 'genre') return `/genre/${r.slug}/`;
  if (r.kind === 'label') return `/search?q=${encodeURIComponent(r.title)}&type=album`;
  return '#';
}

function typeLabel(k) {
  return { song: 'Song', album: 'Album', artist: 'Artist', label: 'Label', genre: 'Genre' }[k] || k;
}

router.get('/search', (req, res) => {
  const q = String(req.query.q || '').trim();
  const type = String(req.query.type || '').trim().toLowerCase();
  const sort = req.query.sort || '';
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const per = 30;
  const kinds = parseTypes(type);

  let out = { items: [], total: 0, suggestions: [], fuzzy: false };
  if (q) {
    out = S.search(q, { types: kinds.length ? kinds : undefined, limit: per, offset: (page - 1) * per, sort });
  }
  const results = out.items.map((r) => ({
    item_type: r.kind, kind: r.kind, title: r.title, slug: r.slug,
    sub: r.sub, sub_slug: r.sub_slug, image: r.image, year: r.year,
    url: itemUrl(r), type_label: typeLabel(r.kind),
  }));

  /* per-type rails on the "everything" view */
  const rails = { artist: [], album: [], song: [], label: [], genre: [] };
  if (q && !kinds.length) {
    const rail = S.search(q, { limit: 60, offset: 0, sort: '' });
    for (const r of rail.items) {
      if (rails[r.kind] && rails[r.kind].length < 8) rails[r.kind].push(r);
    }
  }
  const artistsTop = rails.artist;
  const albumsTop = rails.album.map((r) => ({ ...r, artist_name: r.sub, cover: r.image }));
  const songsTop = rails.song.map((r) => ({ ...r, artist_name: r.sub, title: r.title }));
  const labelsTop = rails.label;
  const genresTop = rails.genre;

  const membersTop = q
    ? db.prepare('SELECT * FROM users WHERE username LIKE ? OR display_name LIKE ? ORDER BY id LIMIT 5').all(`%${q}%`, `%${q}%`)
    : [];

  res.render('search', {
    title: q ? `Search: ${q}` : 'Search', q, type, sort, results,
    total: out.total, page, per,
    songsTop, albumsTop, artistsTop, membersTop, labelsTop, genresTop,
    suggestions: out.suggestions, fuzzy: out.fuzzy,
    searchedTypes: kinds,
  });
});

/* Type-ahead: mixed entity suggestions using the same ranked engine. */
router.get('/api/suggest', (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json({ results: [] });
  const items = S.suggest(q, 10).map((r) => ({
    type: r.kind,
    title: h.escapeHtml(r.title),
    sub: h.escapeHtml(r.sub || ''),
    url: r.kind === 'label' ? `/search?q=${encodeURIComponent(r.title)}&type=album`
      : r.kind === 'genre' ? `/genre/${r.slug}/`
      : `/${r.kind}/${r.slug}/`,
  }));
  /* members still appear after catalog results */
  for (const m of db.prepare('SELECT username, display_name FROM users WHERE username LIKE ? OR display_name LIKE ? LIMIT 2').all(`%${q}%`, `%${q}%`)) {
    items.push({ type: 'member', title: h.escapeHtml(m.display_name || m.username), sub: '@' + h.escapeHtml(m.username), url: `/member/${m.username}/` });
  }
  res.json({ results: items.slice(0, 12) });
});

/* Public JSON search API: /api/v1/search?q=…&type=…&limit=…&offset=… */
router.get('/api/v1/search', (req, res) => {
  const q = String(req.query.q || '').trim();
  const kinds = parseTypes(req.query.type);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '20', 10) || 20));
  const offset = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);
  if (!q) return res.json({ query: q, total: 0, count: 0, items: [] });
  const out = S.search(q, { types: kinds.length ? kinds : undefined, limit, offset });
  res.json({
    query: q, total: out.total, count: out.items.length, fuzzy: out.fuzzy,
    suggestions: out.suggestions,
    items: out.items.map((r) => ({
      type: r.kind, id: r.id, slug: r.slug, title: r.title, sub: r.sub || '',
      year: r.year || null, score: Math.round(r.score * 10) / 10,
      url: itemUrl(r),
    })),
  });
});

module.exports = router;
