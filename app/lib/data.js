'use strict';
const { db } = require('./db');
const h = require('./helpers');

/* ---- generic item resolution: 'song' | 'album' | 'artist' ---- */
const TABLE = { song: 'songs', album: 'albums', artist: 'artists' };
const TYPE_LABEL = { song: 'Song', album: 'Album', artist: 'Artist' };
const TYPE_PLURAL = { song: 'songs', album: 'albums', artist: 'artists' };

function getItem(type, idOrSlug) {
  const table = TABLE[type];
  if (!table) return null;
  let row = null;
  if (/^\d+$/.test(String(idOrSlug))) row = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(Number(idOrSlug));
  if (!row) {
    if (type === 'artist') row = db.prepare('SELECT * FROM artists WHERE slug=?').get(idOrSlug);
    else if (type === 'album') row = db.prepare('SELECT * FROM albums WHERE slug=? ORDER BY fans DESC LIMIT 1').get(idOrSlug);
    else row = db.prepare('SELECT * FROM songs WHERE slug=? ORDER BY popularity DESC LIMIT 1').get(idOrSlug);
  }
  if (!row) return null;
  if (type !== 'artist') {
    row.artist = db.prepare('SELECT id,name,slug,picture FROM artists WHERE id=?').get(row.artist_id) || null;
  }
  if (!row.image) {
    row.image = type === 'artist'
      ? (row.picture || row.remote_picture || row.wiki_image || null)
      : (row.cover || row.remote_cover || null);
  }
  /* Keep the existing templates' cover field compatible with remote artwork. */
  if (type === 'album' && !row.cover) row.cover = row.remote_cover || null;
  if (type === 'artist' && !row.picture) row.picture = row.remote_picture || null;
  if (type === 'song' && !row.image && row.album_id) {
    const al = db.prepare('SELECT cover, remote_cover FROM albums WHERE id=?').get(row.album_id);
    if (al) row.image = al.cover || al.remote_cover || null;
  }
  return row;
}

function itemUrl(type, row) {
  if (!row) return '#';
  const base = { song: '/song', album: '/album', artist: '/artist' }[type];
  return `${base}/${row.slug}/`;
}

function itemTitle(type, row) {
  return row ? (row.title || row.name) : '';
}

function artistUrl(a) { return a ? `/artist/${a.slug}/` : '#'; }

function albumUrl(a) { return a ? `/album/${a.slug}/` : '#'; }
function songUrl(s) { return s ? `/song/${s.slug}/` : '#'; }

/* rating aggregate */
function ratingSummary(type, id) {
  const r = db.prepare(`SELECT COUNT(*) count, AVG(rating) average,
      SUM(CASE WHEN rating >= 4.5 THEN 1 ELSE 0 END) AS loved,
      SUM(CASE WHEN rating <= 1 THEN 1 ELSE 0 END) AS hated
    FROM ratings WHERE item_type=? AND item_id=?`).get(type, id);
  const dist = [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5];
  const counts = db.prepare('SELECT rating, COUNT(*) c FROM ratings WHERE item_type=? AND item_id=? GROUP BY rating').all(type, id);
  const distMap = {};
  counts.forEach((c) => (distMap[c.rating] = c.c));
  return {
    count: r.count || 0,
    average: r.average || 0,
    distribution: dist.map((v) => ({ value: v, count: distMap[v] || 0 })),
    loved: r.loved || 0,
  };
}

function userRating(type, id, userId) {
  if (!userId) return null;
  const r = db.prepare('SELECT rating FROM ratings WHERE user_id=? AND item_type=? AND item_id=?').get(userId, type, id);
  return r ? r.rating : null;
}

function isLiked(targetType, id, userId) {
  if (!userId) return false;
  return !!db.prepare('SELECT 1 FROM likes WHERE user_id=? AND target_type=? AND target_id=?').get(userId, targetType, id);
}

function likeCount(targetType, id) {
  return db.prepare('SELECT COUNT(*) c FROM likes WHERE target_type=? AND target_id=?').get(targetType, id).c;
}

function inWatchlist(type, id, userId) {
  if (!userId) return false;
  return !!db.prepare('SELECT 1 FROM watchlist WHERE user_id=? AND item_type=? AND item_id=?').get(userId, type, id);
}

/* Reviews for an item (or globally) */
const REVIEW_SELECT = `
  SELECT r.*, u.username, u.display_name, u.avatar,
    COALESCE(sg.title, a.title, ar.name) AS item_title,
    COALESCE(sg.slug, a.slug, ar.slug) AS item_slug,
    COALESCE(ay.cover, ay.remote_cover, a.cover, a.remote_cover, ar.picture, ar.remote_picture, ar.wiki_image) AS item_image,
    COALESCE(a.year, ay.year) AS item_year,
    (SELECT COUNT(*) FROM likes l WHERE l.target_type='review' AND l.target_id=r.id) AS like_count,
    (SELECT COUNT(*) FROM comments c WHERE c.review_id=r.id) AS comment_count
  FROM reviews r
  JOIN users u ON u.id = r.user_id
  LEFT JOIN songs sg ON r.item_type='song' AND sg.id = r.item_id
  LEFT JOIN albums ay ON ay.id = sg.album_id
  LEFT JOIN albums a ON r.item_type='album' AND a.id = r.item_id
  LEFT JOIN artists ar ON r.item_type='artist' AND ar.id = r.item_id
`;

function reviewsForItem(type, id, { page = 1, per = 15, sort = 'likes' } = {}) {
  const order = sort === 'recent' ? 'r.created_at DESC' : sort === 'rating-high' ? 'r.rating DESC' : 'like_count DESC, r.created_at DESC';
  return db.prepare(`${REVIEW_SELECT} WHERE r.item_type=? AND r.item_id=? AND r.is_private=0 ORDER BY ${order} LIMIT ? OFFSET ?`)
    .all(type, id, per, (page - 1) * per);
}
function reviewCountForItem(type, id) {
  return db.prepare('SELECT COUNT(*) c FROM reviews WHERE item_type=? AND item_id=? AND is_private=0').get(type, id).c;
}
function getReview(id) {
  return db.prepare(`${REVIEW_SELECT} WHERE r.id=?`).get(id);
}
function userReviewFor(type, id, userId) {
  if (!userId) return null;
  return db.prepare(`${REVIEW_SELECT} WHERE r.item_type=? AND r.item_id=? AND r.user_id=?`).get(type, id, userId);
}
function commentsFor(reviewId) {
  return db.prepare(`SELECT c.*, u.username, u.display_name, u.avatar FROM comments c JOIN users u ON u.id=c.user_id
    WHERE c.review_id=? ORDER BY c.created_at ASC`).all(reviewId);
}

function slugItemPath(type, row) {
  return itemUrl(type, row);
}

function getAlbumTracks(albumId) {
  return db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM ratings r WHERE r.item_type='song' AND r.item_id=s.id) rating_count,
      (SELECT AVG(rating) FROM ratings r WHERE r.item_type='song' AND r.item_id=s.id) avg_rating
    FROM songs s WHERE s.album_id=? ORDER BY s.disc_no, s.track_no`).all(albumId);
}

function artistAlbums(artistId, { limit = 60 } = {}) {
  return db.prepare(`SELECT a.*, (SELECT COUNT(*) FROM ratings r WHERE r.item_type='album' AND r.item_id=a.id) rating_count,
      (SELECT AVG(rating) FROM ratings r WHERE r.item_type='album' AND r.item_id=a.id) avg_rating
    FROM albums a WHERE a.artist_id=? OR a.id IN (SELECT album_id FROM album_artists WHERE artist_id=?)
    GROUP BY a.id ORDER BY COALESCE(a.year,0) DESC, a.release_date DESC LIMIT ?`).all(artistId, artistId, limit);
}

function artistTopSongs(artistId, limit = 10) {
  return db.prepare(`SELECT s.*, al.title album_title, al.slug album_slug, al.cover album_cover
    FROM songs s LEFT JOIN albums al ON al.id=s.album_id
    WHERE s.artist_id=? ORDER BY s.popularity DESC LIMIT ?`).all(artistId, limit);
}

function relatedArtists(artistId, limit = 8) {
  const genres = db.prepare('SELECT genres FROM artists WHERE id=?').get(artistId);
  let list = [];
  try {
    const g = JSON.parse(genres.genres || '[]');
    if (g.length) {
      const q = g.slice(0, 3).map(() => 'genres LIKE ?').join(' OR ');
      list = db.prepare(`SELECT * FROM artists WHERE id<>? AND (${q}) ORDER BY fans DESC LIMIT ?`)
        .all(artistId, ...g.slice(0, 3).map((x) => `%"${x}"%`), limit);
    }
  } catch (e) {}
  if (list.length < limit) {
    const extra = db.prepare('SELECT * FROM artists WHERE id<>? ORDER BY fans DESC LIMIT ?').all(artistId, limit);
    const seen = new Set(list.map((a) => a.id));
    for (const a of extra) { if (!seen.has(a.id) && list.length < limit) { list.push(a); seen.add(a.id); } }
  }
  return list;
}

/* activity feed */
function feed({ userIds = null, limit = 30, offset = 0, includePrivate = false } = {}) {
  let where = '1=1';
  const params = [];
  if (userIds && userIds.length) {
    where += ` AND a.user_id IN (${userIds.map(() => '?').join(',')})`;
    params.push(...userIds);
  }
  return db.prepare(`
    SELECT a.*, u.username, u.display_name, u.avatar,
      CASE a.item_type
        WHEN 'song' THEN (SELECT title FROM songs WHERE id=a.item_id)
        WHEN 'album' THEN (SELECT title FROM albums WHERE id=a.item_id)
        WHEN 'artist' THEN (SELECT name FROM artists WHERE id=a.item_id)
        WHEN 'member' THEN (SELECT display_name FROM users WHERE id=a.item_id)
      END AS item_title,
      CASE a.item_type
        WHEN 'song' THEN (SELECT slug FROM songs WHERE id=a.item_id)
        WHEN 'album' THEN (SELECT slug FROM albums WHERE id=a.item_id)
        WHEN 'artist' THEN (SELECT slug FROM artists WHERE id=a.item_id)
        WHEN 'member' THEN (SELECT username FROM users WHERE id=a.item_id)
      END AS item_slug,
      (SELECT rating FROM ratings r WHERE r.user_id=a.user_id AND r.item_type=a.item_type AND r.item_id=a.item_id) AS rating
    FROM activity a JOIN users u ON u.id=a.user_id
    WHERE ${where}
    ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
}

function logActivity(userId, verb, itemType, itemId, refId) {
  db.prepare('INSERT INTO activity (user_id, verb, item_type, item_id, ref_id) VALUES (?,?,?,?,?)')
    .run(userId, verb, itemType || null, itemId || null, refId || null);
}

function memberByName(username) {
  return db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(username);
}

function followerCount(userId) {
  return db.prepare('SELECT COUNT(*) c FROM follows WHERE following_id=?').get(userId).c;
}
function followingCount(userId) {
  return db.prepare('SELECT COUNT(*) c FROM follows WHERE follower_id=?').get(userId).c;
}
function isFollowing(followerId, followingId) {
  if (!followerId) return false;
  return !!db.prepare('SELECT 1 FROM follows WHERE follower_id=? AND following_id=?').get(followerId, followingId);
}

function avatarFor(user) {
  return user && user.avatar ? user.avatar : null;
}

function topItemForUser(user) {
  const out = {};
  for (const type of ['song', 'album', 'artist']) {
    const table = TABLE[type];
    out[type] = db.prepare(`SELECT t.*, AVG(r.rating) avg_rating FROM ratings r JOIN ${table} t ON t.id=r.item_id
      WHERE r.user_id=? AND r.item_type=? GROUP BY t.id ORDER BY AVG(r.rating) DESC, COUNT(*) DESC LIMIT 1`).get(userId2(user), type);
  }
  return out;
}
function userId2(u) { return typeof u === 'object' ? u.id : u; }

function diaryEntries({ userId = null, itemType = null, itemId = null, publicOnly = false, limit = 20, offset = 0 } = {}) {
  let where = '1=1'; const p = [];
  if (userId) { where += ' AND d.user_id=?'; p.push(userId); }
  if (itemType) { where += ' AND d.item_type=?'; p.push(itemType); }
  if (itemId) { where += ' AND d.item_id=?'; p.push(itemId); }
  if (publicOnly) where += ' AND d.is_private=0';
  return db.prepare(`SELECT d.*, u.username, u.display_name, u.avatar,
      COALESCE(s.title, al.title) item_title,
      COALESCE(s.slug, al.slug) item_slug,
      COALESCE(s.artist_id, al.artist_id) main_artist_id,
      COALESCE(al.cover, (SELECT cover FROM albums WHERE id = s.album_id)) cover
    FROM diary d JOIN users u ON u.id=d.user_id
    LEFT JOIN songs s ON d.item_type='song' AND s.id=d.item_id
    LEFT JOIN albums al ON d.item_type='album' AND al.id=d.item_id
    WHERE ${where} ORDER BY d.listened_on DESC, d.id DESC LIMIT ? OFFSET ?`).all(...p, limit, offset);
}

function popularReviews({ period = 'week', page = 1, per = 12, itemType = null } = {}) {
  const days = period === 'month' ? 30 : period === 'year' ? 365 : 7;
  let where = "r.is_private=0";
  const p = [];
  if (itemType) { where += ' AND r.item_type=?'; p.push(itemType); }
  const rows = db.prepare(`${REVIEW_SELECT} WHERE ${where} ORDER BY like_count DESC, r.created_at DESC LIMIT ? OFFSET ?`)
    .all(...p, per, (page - 1) * per);
  return rows;
}

function popularLists({ page = 1, per = 12, itemType = null } = {}) {
  return db.prepare(`SELECT l.*, u.username, u.display_name, u.avatar,
      (SELECT COUNT(*) FROM list_items li WHERE li.list_id=l.id) item_count,
      (SELECT COUNT(*) FROM likes k WHERE k.target_type='list' AND k.target_id=l.id) like_count
    FROM lists l JOIN users u ON u.id=l.user_id WHERE l.is_private=0
    ORDER BY like_count DESC, l.updated_at DESC LIMIT ? OFFSET ?`).all(per, (page - 1) * per);
}

function listPreview(listId, limit = 4) {
  return db.prepare(`
    SELECT li.item_type, li.item_id,
      COALESCE(am.cover, am.remote_cover, a.cover, a.remote_cover, ar.picture, ar.remote_picture, ar.wiki_image) image,
      COALESCE(sg.title, a.title, ar.name) title,
      COALESCE(sg.slug, a.slug, ar.slug) slug
    FROM list_items li
    LEFT JOIN songs sg ON li.item_type='song' AND sg.id=li.item_id
    LEFT JOIN albums am ON am.id = sg.album_id
    LEFT JOIN albums a ON li.item_type='album' AND a.id=li.item_id
    LEFT JOIN artists ar ON li.item_type='artist' AND ar.id=li.item_id
    WHERE li.list_id=? ORDER BY li.position LIMIT ?`).all(listId, limit);
}

function getListById(id) {
  return db.prepare(`SELECT l.*, u.username, u.display_name, u.avatar FROM lists l JOIN users u ON u.id=l.user_id WHERE l.id=?`).get(id);
}
function getListBySlug(username, slug) {
  return db.prepare(`SELECT l.*, u.username, u.display_name, u.avatar FROM lists l JOIN users u ON u.id=l.user_id
    WHERE u.username = ? COLLATE NOCASE AND l.slug = ?`).get(username, slug);
}
function listItems(listId) {
  return db.prepare(`
    SELECT li.*, COALESCE(sg.title, a.title, ar.name) title,
      COALESCE(sg.slug, a.slug, ar.slug) slug,
      COALESCE(am.cover, am.remote_cover, a.cover, a.remote_cover, ar.picture, ar.remote_picture, ar.wiki_image) image,
      a.year,
      ar2.name artist_name, ar2.slug artist_slug,
      (SELECT AVG(rating) FROM ratings r WHERE r.item_type=li.item_type AND r.item_id=li.item_id) avg_rating,
      (SELECT COUNT(*) FROM ratings r WHERE r.item_type=li.item_type AND r.item_id=li.item_id) rating_count
    FROM list_items li
    LEFT JOIN songs sg ON li.item_type='song' AND sg.id=li.item_id
    LEFT JOIN albums am ON am.id = sg.album_id
    LEFT JOIN albums a ON li.item_type='album' AND a.id=li.item_id
    LEFT JOIN artists ar ON li.item_type='artist' AND ar.id=li.item_id
    LEFT JOIN artists ar2 ON ar2.id = COALESCE(a.artist_id, sg.artist_id, ar.id)
    WHERE li.list_id=? ORDER BY li.position`).all(listId);
}

function watchlistFor(userId) {
  return db.prepare(`
    SELECT w.*, COALESCE(sg.title, a.title, ar.name) title, COALESCE(sg.slug, a.slug, ar.slug) slug,
      COALESCE(am.cover, am.remote_cover, a.cover, a.remote_cover, ar.picture, ar.remote_picture, ar.wiki_image) image,
      a.year,
      ar2.name artist_name, ar2.slug artist_slug
    FROM watchlist w
    LEFT JOIN songs sg ON w.item_type='song' AND sg.id=w.item_id
    LEFT JOIN albums am ON am.id = sg.album_id
    LEFT JOIN albums a ON w.item_type='album' AND a.id=w.item_id
    LEFT JOIN artists ar ON w.item_type='artist' AND ar.id=w.item_id
    LEFT JOIN artists ar2 ON ar2.id = COALESCE(a.artist_id, sg.artist_id, ar.id)
    WHERE w.user_id=? ORDER BY w.created_at DESC`).all(userId);
}

module.exports = {
  TABLE, TYPE_LABEL, TYPE_PLURAL, getItem, itemUrl, itemTitle, artistUrl, albumUrl, songUrl,
  ratingSummary, userRating, isLiked, likeCount, inWatchlist, reviewsForItem, reviewCountForItem,
  getReview, userReviewFor, commentsFor, getAlbumTracks, artistAlbums, artistTopSongs, relatedArtists,
  feed, logActivity, memberByName, followerCount, followingCount, isFollowing, avatarFor, topItemForUser,
  diaryEntries, popularReviews, popularLists, listPreview, getListById, getListBySlug, listItems,
  watchlistFor, REVIEW_SELECT,
};
