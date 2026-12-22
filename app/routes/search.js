'use strict';
const express = require('express');
const { db } = require('../lib/db');
const h = require('../lib/helpers');
const Providers = require('../lib/music-providers');

const router = express.Router();

const TYPE_MAP = {
  song: ['song'], songs: ['song'],
  album: ['album'], albums: ['album'],
  artist: ['artist'], artists: ['artist'],
  label: [], labels: [],
  genre: [], genres: [],
};

function parseTypes(typeParam) {
  const raw = String(typeParam || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const kinds = [];
  for (const t of raw) for (const k of TYPE_MAP[t] || []) if (!kinds.includes(k)) kinds.push(k);
  return kinds;
}

function viewItem(item) {
  return {
    item_type: item.kind,
    kind: item.kind,
    title: item.title,
    slug: item.slug,
    sub: item.sub || '',
    sub_slug: null,
    image: item.image || null,
    year: item.year || null,
    url: item.url,
    type_label: item.type_label,
    source: item.source,
    source_url: item.source_url || null,
  };
}

function safeMembers(query) {
  if (!query) return [];
  return db.prepare(
    'SELECT * FROM users WHERE username LIKE ? OR display_name LIKE ? ORDER BY id LIMIT 5'
  ).all('%' + query + '%', '%' + query + '%');
}

function renderError(res, q, type, sort, page, per, membersTop = []) {
  return res.status(200).render('search', {
    title: q ? 'Search: ' + q : 'Search',
    q, type, sort, page, per, total: 0, results: [],
    songsTop: [], albumsTop: [], artistsTop: [],
    membersTop, labelsTop: [], genresTop: [],
    suggestions: [], fuzzy: false, searchedTypes: [],
    providerUnavailable: true,
  });
}

router.get('/search', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 160);
  const type = String(req.query.type || '').trim().toLowerCase();
  const sort = String(req.query.sort || '');
  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  const per = 30;
  const kinds = parseTypes(type);
  const membersTop = safeMembers(q);

  if (!q) {
    return res.render('search', {
      title: 'Search', q, type, sort, page, per, total: 0, results: [],
      songsTop: [], albumsTop: [], artistsTop: [], membersTop,
      labelsTop: [], genresTop: [], suggestions: [], fuzzy: false,
      searchedTypes: kinds, providerUnavailable: false,
    });
  }

  if (type && !kinds.length) {
    return res.render('search', {
      title: 'Search: ' + q, q, type, sort, page, per, total: 0, results: [],
      songsTop: [], albumsTop: [], artistsTop: [], membersTop,
      labelsTop: [], genresTop: [], suggestions: [], fuzzy: false,
      searchedTypes: kinds, providerUnavailable: false,
    });
  }

  try {
    const out = await Providers.searchMusic(q, {
      types: kinds.length ? kinds : ['song', 'album', 'artist'],
      limit: per,
      offset: (page - 1) * per,
    });
    const results = out.items.map(viewItem);
    const rails = { artist: [], album: [], song: [] };
    if (!kinds.length) {
      out.items.forEach((item) => {
        if (rails[item.kind] && rails[item.kind].length < 8) rails[item.kind].push(viewItem(item));
      });
    }

    return res.render('search', {
      title: 'Search: ' + q, q, type, sort, results,
      total: out.total, page, per,
      songsTop: rails.song,
      albumsTop: rails.album.map((item) => ({ ...item, artist_name: item.sub })),
      artistsTop: rails.artist,
      membersTop,
      labelsTop: [], genresTop: [],
      suggestions: [], fuzzy: false,
      searchedTypes: kinds,
      providerUnavailable: out.count === 0 && out.providerErrors.length > 0,
      providerErrors: out.providerErrors,
    });
  } catch (error) {
    console.error('FIELDER external search failed:', error.message);
    return renderError(res, q, type, sort, page, per, membersTop);
  }
});

/* Type-ahead uses the song search path only, avoiding repeated requests to
 * every provider while a visitor is typing. */
router.get('/api/suggest', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 120);
  if (q.length < 2) return res.json({ results: [] });

  try {
    const out = await Providers.searchMusic(q, { types: ['song'], limit: 8 });
    const items = out.items.map((r) => ({
      type: r.kind,
      title: h.escapeHtml(r.title),
      sub: h.escapeHtml(r.sub || ''),
      url: r.url,
    }));

    for (const m of db.prepare(
      'SELECT username, display_name FROM users WHERE username LIKE ? OR display_name LIKE ? LIMIT 2'
    ).all('%' + q + '%', '%' + q + '%')) {
      items.push({
        type: 'member',
        title: h.escapeHtml(m.display_name || m.username),
        sub: '@' + h.escapeHtml(m.username),
        url: '/member/' + encodeURIComponent(m.username) + '/',
      });
    }

    return res.json({ results: items.slice(0, 12) });
  } catch (error) {
    console.error('FIELDER external suggestions failed:', error.message);
    return res.json({ results: [] });
  }
});

/* Public JSON search API: /api/v1/search?q=…&type=…&limit=…&offset=… */
router.get('/api/v1/search', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 160);
  const kinds = parseTypes(req.query.type);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit || '20', 10) || 20));
  const offset = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);
  if (!q) return res.json({ query: q, total: 0, count: 0, items: [] });
  if (req.query.type && !kinds.length) {
    return res.json({ query: q, total: 0, count: 0, items: [] });
  }

  try {
    const out = await Providers.searchMusic(q, {
      types: kinds.length ? kinds : ['song', 'album', 'artist'],
      limit, offset,
    });
    return res.json({
      query: q,
      total: out.total,
      count: out.items.length,
      items: out.items.map((item) => ({
        type: item.kind,
        id: item.slug,
        slug: item.slug,
        title: item.title,
        sub: item.sub || '',
        year: item.year || null,
        url: item.url,
        source: item.source,
        source_url: item.source_url || null,
      })),
    });
  } catch (error) {
    console.error('FIELDER public search failed:', error.message);
    return res.status(503).json({
      query: q, total: 0, count: 0, items: [],
      error: 'Music search is temporarily unavailable. Please try again.',
    });
  }
});

module.exports = router;
