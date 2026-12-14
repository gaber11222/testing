'use strict';
const express = require('express');
const { db } = require('../lib/db');
const D = require('../lib/data');
const h = require('../lib/helpers');
const auth = require('../lib/auth');
const { decorateReviews } = require('./home');

const router = express.Router();
const TYPES = new Set(['song', 'album', 'artist']);

/* ---------------- reviews: create / update / view ---------------- */
router.post('/:slug/review', auth.requireLogin, (req, res, next) => {
  const type = req.body.item_type || req.params.type;
  const { slug } = req.params;
  const candidates = ['song', 'album', 'artist'];
  let item = null; let itemType = null;
  for (const t of candidates) { const it = D.getItem(t, slug); if (it) { item = it; itemType = t; break; } }
  if (!item) return next();
  const body = String(req.body.body || '').trim();
  if (!body) return res.redirect(D.itemUrl(itemType, item) + '?error=empty');
  const existing = db.prepare('SELECT id FROM reviews WHERE user_id=? AND item_type=? AND item_id=?').get(req.user.id, itemType, item.id);
  if (existing) {
    db.prepare("UPDATE reviews SET body=?, contains_spoilers=?, is_private=?, updated_at=datetime('now') WHERE id=?")
      .run(body, req.body.contains_spoilers ? 1 : 0, req.body.is_private ? 1 : 0, existing.id);
    D.logActivity(req.user.id, 'updated a review of', itemType, item.id, existing.id);
  } else {
    const info = db.prepare(`INSERT INTO reviews (user_id, item_type, item_id, rating, body, contains_spoilers, is_private)
      VALUES (?,?,?,?,?,?,?)`).run(req.user.id, itemType, item.id, null, body,
      req.body.contains_spoilers ? 1 : 0, req.body.is_private ? 1 : 0);
    D.logActivity(req.user.id, 'reviewed', itemType, item.id, info.lastInsertRowid);
  }
  res.redirect('/' + itemType + '/' + item.slug + '/');
});

router.get('/:username/review/:id', (req, res, next) => {
  const review = D.getReview(req.params.id);
  if (!review) return next();
  if (review.username.toLowerCase() !== req.params.username.toLowerCase()) return next();
  if (review.is_private && (!req.user || req.user.id !== review.user_id)) return next();
  if (req.query.delete === '1' && req.user && req.user.id === review.user_id) {
    db.prepare('DELETE FROM reviews WHERE id=?').run(review.id);
    return res.redirect('/member/' + req.user.username + '/');
  }
  const item = D.getItem(review.item_type, review.item_id);
  const comments = D.commentsFor(review.id);
  const liked = D.isLiked('review', review.id, req.user && req.user.id);
  const others = db.prepare(`${D.REVIEW_SELECT} WHERE r.user_id=? AND r.id<>? AND r.is_private=0 ORDER BY r.created_at DESC LIMIT 3`)
    .all(review.user_id, review.id);
  res.render('review', {
    title: `Review of ${item ? (item.title || item.name) : ''}`,
    review, item, comments, liked,
    likeCount: D.likeCount('review', review.id),
    others: decorateReviews(others, req.user && req.user.id),
  });
});

/* ---------------- lists (browse) ---------------- */
router.get('/lists', (req, res) => {
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const per = 12;
  const total = db.prepare('SELECT COUNT(*) c FROM lists WHERE is_private=0').get().c;
  const rows = D.popularLists({ page, per }).map((l) => ({ ...l, covers: D.listPreview(l.id, 4) }));
  res.render('lists', { title: 'Lists', rows, page, per, total });
});

router.get('/reviews', (req, res) => {
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const per = 15;
  const total = db.prepare('SELECT COUNT(*) c FROM reviews WHERE is_private=0').get().c;
  const rows = decorateReviews(D.popularReviews({ page, per }), req.user && req.user.id);
  res.render('reviews', { title: 'Reviews', rows, page, per, total });
});

router.get('/reviews/popular', (req, res) => {
  const period = req.params.period || 'week';
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const per = 15;
  const total = db.prepare('SELECT COUNT(*) c FROM reviews WHERE is_private=0').get().c;
  const rows = decorateReviews(D.popularReviews({ page, per, period }), req.user && req.user.id);
  res.render('reviews', { title: 'Popular reviews', rows, page, per, total, heading: 'Popular reviews' });
});
router.get('/reviews/popular/:period/:unit', (req, res) => {
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const per = 15;
  const total = db.prepare('SELECT COUNT(*) c FROM reviews WHERE is_private=0').get().c;
  const rows = decorateReviews(D.popularReviews({ page, per, period: req.params.period }), req.user && req.user.id);
  const unitLabel = { week: 'week', month: 'month', year: 'year' }[req.params.unit] || 'week';
  res.render('reviews', { title: 'Popular reviews', rows, page, per, total, heading: 'Popular reviews this ' + unitLabel });
});

router.get('/activity', (req, res) => {
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const per = 40;
  const rows = D.feed({ limit: per, offset: (page - 1) * per });
  res.render('activity', { title: 'Activity', rows, page });
});

router.post('/follow/:username', auth.requireLogin, (req, res) => {
  const target = D.memberByName(req.params.username);
  if (!target || target.id === req.user.id) return res.redirect('/members/');
  const exists = db.prepare('SELECT 1 FROM follows WHERE follower_id=? AND following_id=?').get(req.user.id, target.id);
  if (exists) db.prepare('DELETE FROM follows WHERE follower_id=? AND following_id=?').run(req.user.id, target.id);
  else {
    db.prepare('INSERT INTO follows (follower_id, following_id) VALUES (?,?)').run(req.user.id, target.id);
    D.logActivity(req.user.id, 'followed a member', 'member', target.id);
  }
  res.redirect(req.get('Referrer') || '/members/');
});

module.exports = router;
