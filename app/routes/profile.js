'use strict';
const express = require('express');
const { db } = require('../lib/db');
const D = require('../lib/data');
const h = require('../lib/helpers');
const { decorateReviews } = require('./home');

const router = express.Router();

const TABS = ['overview', 'listening', 'diary', 'reviews', 'lists', 'watchlist', 'followers', 'following', 'likes', 'stats'];

function profileData(user, viewer) {
  const favArtist = user.favorite_artist_id ? db.prepare('SELECT * FROM artists WHERE id=?').get(user.favorite_artist_id) : null;
  const favAlbum = user.favorite_album_id ? db.prepare('SELECT * FROM albums WHERE id=?').get(user.favorite_album_id) : null;
  const favSong = user.favorite_song_id ? db.prepare('SELECT * FROM songs WHERE id=?').get(user.favorite_song_id) : null;
  const favSongAlbum = favSong && favSong.album_id ? db.prepare('SELECT cover FROM albums WHERE id=?').get(favSong.album_id) : null;
  const latestFav = db.prepare(`SELECT s.id, s.title, s.slug FROM ratings r JOIN songs s ON s.id=r.item_id
    WHERE r.user_id=? AND r.item_type='song' AND r.rating=5 ORDER BY r.created_at DESC LIMIT 1`).get(user.id);
  return {
    favArtist, favAlbum, favSong, favSongAlbum, latestFav,
    counts: {
      rated: db.prepare('SELECT COUNT(*) c FROM ratings WHERE user_id=?').get(user.id).c,
      diary: db.prepare('SELECT COUNT(*) c FROM diary WHERE user_id=?').get(user.id).c,
      reviews: db.prepare('SELECT COUNT(*) c FROM reviews WHERE user_id=? AND is_private=0').get(user.id).c,
      lists: db.prepare('SELECT COUNT(*) c FROM lists WHERE user_id=?').get(user.id).c,
      followers: D.followerCount(user.id),
      following: D.followingCount(user.id),
      watchlist: db.prepare('SELECT COUNT(*) c FROM watchlist WHERE user_id=?').get(user.id).c,
    },
    isFollowing: viewer ? D.isFollowing(viewer.id, user.id) : false,
    isSelf: viewer ? viewer.id === user.id : false,
  };
}

router.get('/member/:username', (req, res, next) => {
  const user = D.memberByName(req.params.username);
  if (!user) return next();
  const tab = TABS.includes(req.query.tab) ? req.query.tab : 'overview';
  const p = profileData(user, req.user);
  let data = {};
  if (tab === 'overview' || tab === 'listening') {
    data.recentRated = db.prepare(`SELECT r.*, 
        COALESCE(s.title, a.title, ar.name) title, COALESCE(s.slug, a.slug, ar.slug) slug,
        COALESCE(sa.cover, a.cover, ar.picture, ar.wiki_image) image
      FROM ratings r LEFT JOIN songs s ON r.item_type='song' AND s.id=r.item_id
        LEFT JOIN albums sa ON sa.id = s.album_id
        LEFT JOIN albums a ON r.item_type='album' AND a.id=r.item_id
        LEFT JOIN artists ar ON r.item_type='artist' AND ar.id=r.item_id
      WHERE r.user_id=? ORDER BY r.updated_at DESC LIMIT 12`).all(user.id);
    data.diaryRecent = D.diaryEntries({ userId: user.id, limit: 8, publicOnly: !p.isSelf });
    data.reviews = decorateReviews(db.prepare(`${D.REVIEW_SELECT} WHERE r.user_id=? AND (r.is_private=0 OR ?) ORDER BY r.created_at DESC LIMIT 4`)
      .all(user.id, p.isSelf ? 1 : 0), req.user && req.user.id);
  }
  if (tab === 'diary') {
    const page = Math.max(1, parseInt(req.query.page || '1', 10));
    data.entries = D.diaryEntries({ userId: user.id, limit: 50, offset: (page - 1) * 50, publicOnly: !p.isSelf });
    data.page = page;
  }
  if (tab === 'reviews' || tab === 'likes') {
    data.reviews = decorateReviews(db.prepare(`${D.REVIEW_SELECT} WHERE r.user_id=? AND (r.is_private=0 OR ?) ORDER BY r.created_at DESC`)
      .all(user.id, p.isSelf ? 1 : 0), req.user && req.user.id);
  }
  if (tab === 'lists' || tab === 'overview') {
    data.lists = db.prepare(`SELECT l.*, u.username, u.display_name,
        (SELECT COUNT(*) FROM list_items li WHERE li.list_id=l.id) item_count
      FROM lists l JOIN users u ON u.id=l.user_id
      WHERE l.user_id=? ${p.isSelf ? '' : 'AND l.is_private=0'} ORDER BY l.updated_at DESC`).all(user.id)
      .map((l) => ({ ...l, covers: D.listPreview(l.id, 4) }));
  }
  if (tab === 'watchlist') data.watchlist = D.watchlistFor(user.id);
  if (tab === 'followers') {
    data.followers = db.prepare(`SELECT u.* FROM follows f JOIN users u ON u.id=f.follower_id WHERE f.following_id=? ORDER BY f.created_at DESC`).all(user.id);
  }
  if (tab === 'following') {
    data.following = db.prepare(`SELECT u.* FROM follows f JOIN users u ON u.id=f.following_id WHERE f.follower_id=? ORDER BY f.created_at DESC`).all(user.id);
  }
  if (tab === 'stats') data.stats = userStats(user.id);
  res.render('member', { title: user.display_name || user.username, member: user, tab, p, data, favSongAlbum: p.favSongAlbum });
});

router.get('/:username', (req, res, next) => {
  const user = D.memberByName(req.params.username);
  if (!user) return next();
  res.redirect('/member/' + user.username + '/');
});

router.get('/members', (req, res) => {
  const q = String(req.query.q || '').trim();
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const per = 48;
  let rows, total;
  if (q) {
    total = db.prepare('SELECT COUNT(*) c FROM users WHERE username LIKE ? OR display_name LIKE ?').get(`%${q}%`, `%${q}%`).c;
    rows = db.prepare(`SELECT u.*, (SELECT COUNT(*) FROM ratings r WHERE r.user_id=u.id) rated FROM users u
      WHERE u.username LIKE ? OR u.display_name LIKE ? ORDER BY u.id LIMIT ? OFFSET ?`).all(`%${q}%`, `%${q}%`, per, (page - 1) * per);
  } else {
    total = db.prepare('SELECT COUNT(*) c FROM users').get().c;
    rows = db.prepare(`SELECT u.*, (SELECT COUNT(*) FROM ratings r WHERE r.user_id=u.id) rated FROM users u
      ORDER BY u.id LIMIT ? OFFSET ?`).all(per, (page - 1) * per);
  }
  res.render('members', { title: 'Members', rows, page, per, total, q });
});

function userStats(userId) {
  const byStar = db.prepare('SELECT rating, COUNT(*) c FROM ratings WHERE user_id=? GROUP BY rating ORDER BY rating').all(userId);
  const byType = db.prepare('SELECT item_type, COUNT(*) c FROM ratings WHERE user_id=? GROUP BY item_type').all(userId);
  const topArtists = db.prepare(`SELECT ar.name, ar.slug, ar.picture, COUNT(*) c, AVG(r.rating) avg FROM ratings r JOIN artists ar ON ar.id=r.item_id
    WHERE r.user_id=? AND r.item_type='artist' GROUP BY ar.id ORDER BY c DESC LIMIT 10`).all(userId);
  const topGenres = db.prepare(`SELECT ar.genres FROM ratings r JOIN albums ar ON ar.id=r.item_id WHERE r.user_id=? AND r.item_type='album'`).all(userId);
  const genreCount = {};
  topGenres.forEach((r) => { try { JSON.parse(r.genres || '[]').forEach((g) => (genreCount[g] = (genreCount[g] || 0) + 1)); } catch (e) {} });
  const genres = Object.entries(genreCount).sort((a, b) => b[1] - a[1]).slice(0, 10);
  const monthly = db.prepare("SELECT substr(listened_on,1,4) y, COUNT(*) c FROM diary WHERE user_id=? GROUP BY y ORDER BY y").all(userId);
  const avg = db.prepare('SELECT AVG(rating) a FROM ratings WHERE user_id=?').get(userId).a;
  const total = db.prepare('SELECT COUNT(*) c FROM ratings WHERE user_id=?').get(userId).c;
  return { byStar, byType, topArtists, genres, monthly, avg, total };
}

router.get('/:username/stats', (req, res, next) => {
  const user = D.memberByName(req.params.username);
  if (!user) return next();
  res.redirect('/member/' + user.username + '/?tab=stats');
});

router.get('/stats', (req, res) => res.redirect(req.user ? `/member/${req.user.username}/?tab=stats` : '/join'));

router.get('/diary/:username', (req, res, next) => {
  const user = D.memberByName(req.params.username);
  if (!user) return next();
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const per = 40;
  const isSelf = req.user && req.user.id === user.id;
  const entries = D.diaryEntries({ userId: user.id, limit: per, offset: (page - 1) * per, publicOnly: !isSelf });
  res.render('diary-user', { title: `${user.display_name || user.username}'s listening diary`, member: user, entries, page, isSelf });
});

router.get('/diary', (req, res) => {
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const per = 40;
  const entries = D.diaryEntries({ limit: per, offset: (page - 1) * per, publicOnly: true });
  res.render('diary-all', { title: 'Listening diary', entries, page });
});

router.get('/watchlist/:username', (req, res, next) => {
  const user = D.memberByName(req.params.username);
  if (!user) return next();
  const rows = D.watchlistFor(user.id);
  res.render('watchlist', { title: `${user.display_name || user.username}'s want-to-listen`, member: user, rows });
});

module.exports = router;
module.exports.profileData = profileData;
module.exports.userStats = userStats;
