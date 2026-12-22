'use strict';
const express = require('express');
const { db } = require('../lib/db');
const D = require('../lib/data');
const h = require('../lib/helpers');
const Providers = require('../lib/music-providers');

const router = express.Router();

function popularItemsAll(limit = 8, types = null) {
  return db.prepare(`
    SELECT item_type, item_id, COUNT(*) c, AVG(rating) avg_rating FROM ratings
    ${types ? `WHERE item_type IN (${types.map(() => '?').join(',')})` : ''}
    GROUP BY item_type, item_id
    HAVING COUNT(*) > 1
    ORDER BY c DESC, avg_rating DESC LIMIT ?`).all(...(types || []), limit).map((r) => {
    const item = D.getItem(r.item_type, r.item_id);
    if (!item) return null;
    const artist = r.item_type === 'artist' ? null : db.prepare('SELECT name, slug FROM artists WHERE id=?').get(item.artist_id);
    return {
      item_type: r.item_type,
      id: item.id,
      title: item.title || item.name,
      slug: item.slug,
      image: item.image,
      artist_name: artist ? artist.name : null,
      avg_rating: r.avg_rating,
      rating_count: r.c,
    };
  }).filter(Boolean);
}

function decorateReviews(rows, userId) {
  return rows.map((r) => ({
    ...r,
    item_year: r.item_year || null,
    liked: D.isLiked('review', r.id, userId),
  }));
}

router.get('/', async (req, res, next) => {
  try {
    if (!req.user) return await landing(req, res);
    return await home(req, res);
  } catch (error) { return next(error); }
});

async function landing(req, res) {
  /* The landing shelf is fetched live; it is not backed by an imported catalog. */
  let heroItems = [];
  try {
    heroItems = (await Providers.browseMusic('album', { limit: 7 })).map((item) => ({
      item_type: 'album', title: item.title, slug: item.slug, image: item.image, url: item.url,
    }));
  } catch (error) { console.error('FIELDER landing discovery failed:', error.message); }
  const reviews = decorateReviews(D.popularReviews({ per: 6 }), null);
  const lists = D.popularLists({ per: 3 }).map((l) => ({ ...l, covers: D.listPreview(l.id, 4) }));
  res.render('landing', {
    title: 'Social music discovery',
    bodyClass: 'landing',
    heroItems,
    popularReviews: reviews,
    popularLists: lists,
    stats: res.locals.siteStats,
  });
}

async function home(req, res) {
  const user = req.user;
  const followingIds = db.prepare('SELECT following_id FROM follows WHERE follower_id=?').all(user.id).map((r) => r.following_id);
  const followingActivity = followingIds.length
    ? D.feed({ userIds: followingIds, limit: 8 })
    : [];
  const popularReviews = decorateReviews(D.popularReviews({ per: 5 }), user.id);
  const recentDiary = D.diaryEntries({ publicOnly: true, limit: 6 });
  let popularItems = [];
  let newReleases = [];
  try {
    const liveSongs = await Providers.browseMusic('song', { limit: 8 });
    popularItems = liveSongs.map((item) => ({
      item_type: 'song', title: item.title, slug: item.slug, image: item.image,
      artist_name: item.sub || '', url: item.url, avg_rating: 0, rating_count: 0,
    }));
  } catch (error) { console.error('FIELDER home song discovery failed:', error.message); }
  try {
    const liveAlbums = await Providers.browseMusic('album', { limit: 6 });
    newReleases = liveAlbums.map((item) => ({
      title: item.title, slug: item.slug, cover: item.image, image: item.image,
      artist_name: item.sub || '', year: item.year, url: item.url,
    }));
  } catch (error) { console.error('FIELDER home album discovery failed:', error.message); }
  const popularLists = db.prepare(`SELECT l.*, u.username, u.display_name,
      (SELECT COUNT(*) FROM list_items li WHERE li.list_id=l.id) item_count
    FROM lists l JOIN users u ON u.id=l.user_id WHERE l.is_private=0 ORDER BY l.id DESC LIMIT 4`).all();
  const myStats = {
    rated: db.prepare('SELECT COUNT(*) c FROM ratings WHERE user_id=?').get(user.id).c,
    diary: db.prepare('SELECT COUNT(*) c FROM diary WHERE user_id=?').get(user.id).c,
    reviews: db.prepare('SELECT COUNT(*) c FROM reviews WHERE user_id=?').get(user.id).c,
    lists: db.prepare('SELECT COUNT(*) c FROM lists WHERE user_id=?').get(user.id).c,
  };
  const suggestedMembers = db.prepare(`SELECT u.*, (SELECT COUNT(*) FROM ratings r WHERE r.user_id=u.id) rated
    FROM users u WHERE u.id <> ? AND u.id NOT IN (SELECT following_id FROM follows WHERE follower_id=?)
    ORDER BY RANDOM() LIMIT 4`).all(user.id, user.id);

  res.render('home', {
    title: 'Home',
    followingActivity,
    popularReviews,
    recentDiary,
    popularItems,
    newReleases,
    popularLists,
    myStats,
    suggestedMembers,
  });
}

/* Root alias used after sign-in */
router.get('/home', async (req, res, next) => {
  if (!req.user) return res.redirect('/');
  try { return await home(req, res); } catch (error) { return next(error); }
});

router.get('/activity', (req, res) => {
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const per = 40;
  const rows = D.feed({ limit: per, offset: (page - 1) * per });
  res.render('activity', { title: 'Activity', rows, page });
});

router.get('/welcome', (req, res) => res.redirect('/'));

router.get('/about', (req, res) => res.render('about', { title: 'About' }));
router.get('/news', (req, res) => res.render('news', { title: 'News' }));
router.get('/apps', (req, res) => res.render('apps', { title: 'Apps' }));
router.get('/pro', (req, res) => res.render('pro', { title: 'FIELDER Pro' }));

module.exports = router;
module.exports.decorateReviews = decorateReviews;
module.exports.popularItemsAll = popularItemsAll;
