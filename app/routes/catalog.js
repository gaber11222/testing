'use strict';
const express = require('express');
const { db } = require('../lib/db');
const D = require('../lib/data');
const h = require('../lib/helpers');
const ExternalCatalog = require('../lib/external-catalog');
const { decorateReviews } = require('./home');

const router = express.Router();
const { canonicalGenre, canonicalGenres } = require('../lib/genres');
const Providers = require('../lib/music-providers');

/* Item genre badges resolve through the canonical map and the genres table,
   so every chip links to a genre page that actually lists matching items. */
function genreList(json) {
  let tags = [];
  try { tags = JSON.parse(json || '[]'); } catch (e) { return []; }
  const wanted = canonicalGenres(tags);
  const rows = wanted.length
    ? db.prepare(`SELECT name, slug FROM genres WHERE name IN (${wanted.map(() => '?').join(',')})`)
      .all(...wanted)
    : [];
  const byName = new Map(rows.map((r) => [r.name, r]));
  return wanted.filter((n) => byName.has(n)).map((n) => byName.get(n));
}

function myLists(user) {
  if (!user) return [];
  return db.prepare('SELECT * FROM lists WHERE user_id=? ORDER BY updated_at DESC').all(user.id);
}

function likersOf(type, id, limit = 8) {
  return db.prepare(`SELECT u.username, u.display_name, u.avatar FROM likes l JOIN users u ON u.id=l.user_id
    WHERE l.target_type=? AND l.target_id=? ORDER BY l.created_at DESC LIMIT ?`).all(type, id, limit);
}

function activityFor(type, id, limit = 6) {
  return db.prepare(`SELECT a.*, u.username, u.display_name, u.avatar FROM activity a JOIN users u ON u.id=a.user_id
    WHERE a.item_type=? AND a.item_id=? ORDER BY a.created_at DESC LIMIT ?`).all(type, id, limit);
}

/* Resolve only the single external record a visitor opens. No catalog import.
   The saved row is the small metadata anchor used by ratings/reviews/lists. */
router.get('/catalog/:kind/:source/:externalId', async (req, res, next) => {
  const kind = String(req.params.kind || '').toLowerCase();
  const source = String(req.params.source || '').toLowerCase();
  const externalId = String(req.params.externalId || '').trim();
  if (!['song', 'album', 'artist'].includes(kind) || !['itunes', 'musicbrainz', 'audius'].includes(source) || !externalId || externalId.length > 100) {
    return res.status(400).send('Unsupported music record.');
  }
  try {
    const item = await ExternalCatalog.ensureExternalItem(kind, source, externalId);
    if (!item) return res.status(404).send('This music record could not be found.');
    return res.redirect(ExternalCatalogUrl(kind, item));
  } catch (error) {
    console.error('FIELDER external record lookup failed:', error.message);
    return res.status(503).send('Music metadata is temporarily unavailable. Please try again.');
  }
});

function ExternalCatalogUrl(kind, item) {
  return D.itemUrl(kind, item);
}

/* ---------------- SONGS ---------------- */
router.get('/songs', async (req, res) => {
  const sort = req.query.sort || 'popular';
  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  const per = 60;
  try {
    const items = await Providers.browseMusic('song', { limit: per, offset: (page - 1) * per });
    const rows = items.map((item) => ({
      ...item,
      cover: item.image,
      artist_name: item.sub || '',
      artist_url: '/search?q=' + encodeURIComponent(item.sub || '') + '&type=artist',
      duration: item.duration || null,
      avg_rating: 0,
      rating_count: 0,
    }));
    res.render('songs', { title: 'Songs', rows, sort, page, total: rows.length, per, liveCatalog: true });
  } catch (error) {
    console.error('FIELDER song browse failed:', error.message);
    res.render('songs', { title: 'Songs', rows: [], sort, page, total: 0, per, liveCatalog: true, providerUnavailable: true });
  }
});
router.get('/song/:slug', (req, res, next) => {
  const item = D.getItem('song', req.params.slug);
  if (!item) return next();
  const artist = db.prepare('SELECT * FROM artists WHERE id=?').get(item.artist_id);
  const album = item.album_id ? db.prepare('SELECT * FROM albums WHERE id=?').get(item.album_id) : null;
  const summary = D.ratingSummary('song', item.id);
  const myRating = D.userRating('song', item.id, req.user && req.user.id);
  const reviews = decorateReviews(D.reviewsForItem('song', item.id, { per: 6 }), req.user && req.user.id);
  const reviewCount = D.reviewCountForItem('song', item.id);
  const appearsOn = album ? db.prepare('SELECT * FROM albums WHERE (artist_id=? OR title=?) ORDER BY year DESC LIMIT 5').all(item.artist_id, album.title) : [];
  const related = db.prepare(`SELECT s.*, al.title album_title FROM songs s LEFT JOIN albums al ON al.id=s.album_id
    WHERE s.artist_id=? AND s.id<>? ORDER BY s.popularity DESC LIMIT 8`).all(item.artist_id, item.id);
  res.render('song', {
    title: item.title,
    item, artist, album, summary, myRating, reviews, reviewCount,
    appearsOn, related,
    genres: genreList(artist.genres),
    myReview: D.userReviewFor('song', item.id, req.user && req.user.id),
    myReviewValue: myRating,
    inWant: D.inWatchlist('song', item.id, req.user && req.user.id),
    likeTotal: D.likeCount('song', item.id),
    likers: likersOf('song', item.id),
    activity: activityFor('song', item.id),
    myLists: myLists(req.user),
  });
});

router.get('/song/:slug/reviews', (req, res, next) => {
  const item = D.getItem('song', req.params.slug);
  if (!item) return next();
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const per = 20;
  const reviews = decorateReviews(D.reviewsForItem('song', item.id, { page, per, sort: req.query.sort }), req.user && req.user.id);
  res.render('item-reviews', {
    title: `Reviews of ${item.title}`, item, itemType: 'song',
    reviews, page, total: D.reviewCountForItem('song', item.id), per,
  });
});

/* ---------------- ALBUMS ---------------- */
router.get('/albums', async (req, res) => {
  const sort = req.query.sort || 'popular';
  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  const per = 60;
  try {
    const items = await Providers.browseMusic('album', { limit: per, offset: (page - 1) * per });
    const rows = items.map((item) => ({
      ...item,
      cover: item.image,
      artist_name: item.sub || '',
      artist_url: '/search?q=' + encodeURIComponent(item.sub || '') + '&type=artist',
      album_type: 'album',
      avg_rating: 0,
      rating_count: 0,
    }));
    res.render('albums', { title: 'Albums', rows, sort, page, total: rows.length, per, liveCatalog: true });
  } catch (error) {
    console.error('FIELDER album browse failed:', error.message);
    res.render('albums', { title: 'Albums', rows: [], sort, page, total: 0, per, liveCatalog: true, providerUnavailable: true });
  }
});
router.get('/album/:slug', (req, res, next) => {
  const item = D.getItem('album', req.params.slug);
  if (!item) return next();
  const artist = db.prepare('SELECT * FROM artists WHERE id=?').get(item.artist_id);
  const tracks = D.getAlbumTracks(item.id);
  const summary = D.ratingSummary('album', item.id);
  const reviews = decorateReviews(D.reviewsForItem('album', item.id, { per: 6 }), req.user && req.user.id);
  const reviewCount = D.reviewCountForItem('album', item.id);
  const recentListens = db.prepare(`SELECT d.*, u.username, u.display_name, u.avatar FROM diary d JOIN users u ON u.id=d.user_id
    WHERE d.item_type='album' AND d.item_id=? AND d.is_private=0 ORDER BY d.listened_on DESC LIMIT 6`).all(item.id);
  const listens = db.prepare("SELECT COUNT(*) c FROM diary WHERE item_type='album' AND item_id=?").get(item.id).c;
  const maxDisc = tracks.reduce((m, t) => Math.max(m, t.disc_no || 1), 1);
  const moreAlbums = db.prepare('SELECT * FROM albums WHERE artist_id=? AND id<>? ORDER BY year DESC LIMIT 5').all(item.artist_id, item.id);
  res.render('album', {
    title: item.title, item, artist, tracks, summary,
    myRating: D.userRating('album', item.id, req.user && req.user.id),
    reviews, reviewCount, recentListens, listens, maxDisc, moreAlbums,
    itemGenres: genreList(item.genres && item.genres !== '[]' ? item.genres : artist.genres),
    myReview: D.userReviewFor('album', item.id, req.user && req.user.id),
    inWant: D.inWatchlist('album', item.id, req.user && req.user.id),
    likeTotal: D.likeCount('album', item.id),
    likers: likersOf('album', item.id),
    myLists: myLists(req.user),
  });
});

router.get('/album/:slug/details', (req, res, next) => {
  const item = D.getItem('album', req.params.slug);
  if (!item) return next();
  const artist = db.prepare('SELECT * FROM artists WHERE id=?').get(item.artist_id);
  const tracks = D.getAlbumTracks(item.id);
  res.render('album-details', {
    title: `${item.title} — details`, item, artist, tracks,
    itemGenres: genreList(item.genres), summary: D.ratingSummary('album', item.id),
  });
});

router.get('/album/:slug/reviews', (req, res, next) => {
  const item = D.getItem('album', req.params.slug);
  if (!item) return next();
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const per = 20;
  res.render('item-reviews', {
    title: `Reviews of ${item.title}`, item, itemType: 'album',
    reviews: decorateReviews(D.reviewsForItem('album', item.id, { page, per, sort: req.query.sort }), req.user && req.user.id),
    page, per, total: D.reviewCountForItem('album', item.id),
  });
});


router.get('/albums/year/:year', (req, res) => {
  const year = parseInt(req.params.year, 10);
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const per = 60;
  const total = db.prepare('SELECT COUNT(*) c FROM albums WHERE year=?').get(year).c;
  const rows = db.prepare(`SELECT a.*, ar.name artist_name, ar.slug artist_slug,
      (SELECT AVG(rating) FROM ratings r WHERE r.item_type='album' AND r.item_id=a.id) avg_rating,
      (SELECT COUNT(*) FROM ratings r WHERE r.item_type='album' AND r.item_id=a.id) rating_count
    FROM albums a JOIN artists ar ON ar.id=a.artist_id WHERE a.year=? ORDER BY a.fans DESC LIMIT ? OFFSET ?`)
    .all(year, per, (page - 1) * per);
  res.render('albums', { title: `Albums from ${year}`, rows, sort: 'year', page, total, per, heading: `Albums from ${year}` });
});

/* ---------------- ARTISTS ---------------- */
router.get('/artists', async (req, res) => {
  const letter = (req.query.letter || '').toUpperCase();
  const sort = req.query.sort || 'popular';
  const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
  const per = 96;
  try {
    let items = await Providers.browseMusic('artist', { limit: per, offset: (page - 1) * per });
    if (letter && /^[A-Z]$/.test(letter)) {
      items = items.filter((item) => String(item.title || '').toUpperCase().startsWith(letter));
    }
    const rows = items.map((item) => ({
      ...item,
      name: item.title,
      picture: item.image,
      fans: 0,
      url: item.url,
    }));
    res.render('artists', { title: 'Artists', rows, sort, page, total: rows.length, per, letter, liveCatalog: true });
  } catch (error) {
    console.error('FIELDER artist browse failed:', error.message);
    res.render('artists', { title: 'Artists', rows: [], sort, page, total: 0, per, letter, liveCatalog: true, providerUnavailable: true });
  }
});
router.get('/artist/:slug', (req, res, next) => {
  const item = D.getItem('artist', req.params.slug);
  if (!item) return next();
  const albums = D.artistAlbums(item.id, { limit: 40 });
  const topSongs = D.artistTopSongs(item.id, 10);
  const songTotal = db.prepare('SELECT COUNT(*) c FROM songs WHERE artist_id=?').get(item.id).c;
  const reviews = decorateReviews(D.reviewsForItem('artist', item.id, { per: 4 }), req.user && req.user.id);
  res.render('artist', {
    title: item.name, item, albums, topSongs, songTotal, reviews,
    summary: D.ratingSummary('artist', item.id),
    myRating: D.userRating('artist', item.id, req.user && req.user.id),
    reviewCount: D.reviewCountForItem('artist', item.id),
    genres: genreList(item.genres),
    related: D.relatedArtists(item.id, 8),
    myReview: D.userReviewFor('artist', item.id, req.user && req.user.id),
    inWant: D.inWatchlist('artist', item.id, req.user && req.user.id),
    likers: likersOf('artist', item.id),
    myLists: myLists(req.user),
  });
});

router.get('/artist/:slug/albums', (req, res, next) => {
  const item = D.getItem('artist', req.params.slug);
  if (!item) return next();
  const albums = D.artistAlbums(item.id, { limit: 200 });
  res.render('artist-albums', { title: `${item.name} — albums`, item, albums });
});

router.get('/artist/:slug/songs', (req, res, next) => {
  const item = D.getItem('artist', req.params.slug);
  if (!item) return next();
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const per = 60;
  const total = db.prepare('SELECT COUNT(*) c FROM songs WHERE artist_id=?').get(item.id).c;
  const rows = db.prepare(`SELECT s.*, al.title album_title, al.slug album_slug, al.cover, al.year
    FROM songs s LEFT JOIN albums al ON al.id=s.album_id WHERE s.artist_id=? ORDER BY al.year DESC, s.disc_no, s.track_no LIMIT ? OFFSET ?`)
    .all(item.id, per, (page - 1) * per);
  res.render('artist-songs', { title: `${item.name} — songs`, item, rows, page, per, total });
});

router.get('/artist/:slug/reviews', (req, res, next) => {
  const item = D.getItem('artist', req.params.slug);
  if (!item) return next();
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const per = 20;
  res.render('item-reviews', {
    title: `Reviews of ${item.name}`, item, itemType: 'artist',
    reviews: decorateReviews(D.reviewsForItem('artist', item.id, { page, per, sort: req.query.sort }), req.user && req.user.id),
    page, per, total: D.reviewCountForItem('artist', item.id),
  });
});

router.get('/artist/:slug/listeners', (req, res, next) => {
  const item = D.getItem('artist', req.params.slug);
  if (!item) return next();
  const rows = db.prepare(`SELECT u.*, r.rating FROM ratings r JOIN users u ON u.id=r.user_id
    WHERE r.item_type='artist' AND r.item_id=? ORDER BY r.updated_at DESC`).all(item.id);
  res.render('artist-listeners', { title: `${item.name} — members`, item, rows });
});

/* ---------------- genres ---------------- */
router.get('/genres', (req, res) => {
  const rows = db.prepare('SELECT * FROM genres ORDER BY name COLLATE NOCASE').all();
  const counts = new Map(db.prepare(`SELECT TRIM(LOWER(je.value)) g, COUNT(*) c FROM albums a, json_each(a.genres) je GROUP BY g`).all().map((r) => [r.g, r.c]));
  res.render('genres', { title: 'Genres', rows, counts });
});

router.get('/genre/:slug', (req, res, next) => {
  const genre = db.prepare('SELECT * FROM genres WHERE slug=?').get(req.params.slug);
  if (!genre) return next();
  /* Items are matched through the same tag->genre mapping used at import time,
     so every canonical genre page lists real catalog items. */
  const matches = (rows) => rows.filter((r) => {
    let tags = [];
    try { tags = JSON.parse(r.genres || '[]'); } catch (e) { return false; }
    return tags.some((t) => canonicalGenre(t) === genre.name);
  });
  const albums = matches(db.prepare(`SELECT a.*, ar.name artist_name FROM albums a
    JOIN artists ar ON ar.id=a.artist_id WHERE a.genres IS NOT NULL ORDER BY a.fans DESC LIMIT 400`).all()).slice(0, 24);
  const artists = matches(db.prepare(`SELECT * FROM artists WHERE genres IS NOT NULL
    ORDER BY fans DESC LIMIT 400`).all()).slice(0, 24);
  res.render('genre', { title: genre.name, genre, albums, artists, h });
});

router.get('/film/:slug', (req, res) => res.redirect('/song/' + req.params.slug + '/'));

module.exports = router;
module.exports.genreList = genreList;
module.exports.myLists = myLists;
