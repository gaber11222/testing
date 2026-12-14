'use strict';
const express = require('express');
const { db } = require('../lib/db');
const D = require('../lib/data');
const h = require('../lib/helpers');
const auth = require('../lib/auth');

const router = express.Router();
const TYPES = new Set(['song', 'album', 'artist']);

function slugify(s) {
  return String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/&/g, ' and ').replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70) || 'list';
}

router.get('/lists/new', auth.requireLogin, (req, res) => {
  res.render('list-edit', { title: 'Start a list', list: null, items: [], error: null });
});

router.post('/lists/new', auth.requireLogin, (req, res) => {
  const title = String(req.body.title || '').trim();
  if (!title) return res.status(400).render('list-edit', { title: 'Start a list', list: null, items: [], error: 'Give your list a title.' });
  let slug = slugify(title);
  if (db.prepare('SELECT 1 FROM lists WHERE user_id=? AND slug=?').get(req.user.id, slug)) slug = slug + '-' + Date.now().toString(36).slice(-4);
  const info = db.prepare(`INSERT INTO lists (user_id, title, slug, description, is_private, is_ranked, tags)
    VALUES (?,?,?,?,?,?,?)`).run(req.user.id, title, slug, req.body.description || null,
    req.body.is_private ? 1 : 0, req.body.is_ranked ? 1 : 0, req.body.tags || null);
  D.logActivity(req.user.id, 'started a list', null, null, info.lastInsertRowid);
  res.redirect(`/${req.user.username}/list/${slug}/edit`);
});

router.get('/:username/list/:slug', (req, res, next) => {
  const list = D.getListBySlug(req.params.username, req.params.slug);
  if (!list) return next();
  const isOwner = req.user && req.user.id === list.user_id;
  if (list.is_private && !isOwner) return next();
  const items = D.listItems(list.id);
  res.render('list', {
    title: list.title, list, items, isOwner,
    liked: D.isLiked('list', list.id, req.user && req.user.id),
    likeCount: D.likeCount('list', list.id),
  });
});

router.get('/:username/list/:slug/edit', auth.requireLogin, (req, res, next) => {
  const list = D.getListBySlug(req.params.username, req.params.slug);
  if (!list || list.user_id !== req.user.id) return next();
  let results = [];
  const q = String(req.query.q || '').trim();
  if (q) {
    const like = `%${q}%`;
    results = [
      ...db.prepare('SELECT id, title, slug, cover image, "album" item_type, NULL sub FROM albums WHERE title LIKE ? ORDER BY fans DESC LIMIT 5').all(like),
      ...db.prepare('SELECT id, name title, slug, COALESCE(picture, wiki_image) image, "artist" item_type, NULL sub FROM artists WHERE name LIKE ? ORDER BY fans DESC LIMIT 5').all(like),
      ...db.prepare(`SELECT s.id, s.title, s.slug, COALESCE(al.cover, al.remote_cover) image, "song" item_type, ar.name sub FROM songs s
        JOIN artists ar ON ar.id=s.artist_id LEFT JOIN albums al ON al.id=s.album_id WHERE s.title LIKE ? ORDER BY s.popularity DESC LIMIT 5`).all(like),
    ];
  }
  res.render('list-edit', { title: 'Edit list', list, items: D.listItems(list.id), error: null, results });
});

router.post('/:username/list/:slug/edit', auth.requireLogin, (req, res, next) => {
  const list = D.getListBySlug(req.params.username, req.params.slug);
  if (!list || list.user_id !== req.user.id) return next();
  db.prepare(`UPDATE lists SET title=?, description=?, is_private=?, is_ranked=?, tags=?, updated_at=datetime('now') WHERE id=?`)
    .run(req.body.title || list.title, req.body.description || null, req.body.is_private ? 1 : 0,
      req.body.is_ranked ? 1 : 0, req.body.tags || null, list.id);
  res.redirect(`/${req.user.username}/list/${list.slug}/`);
});

router.post('/:username/list/:slug/delete', auth.requireLogin, (req, res, next) => {
  const list = D.getListBySlug(req.params.username, req.params.slug);
  if (!list || list.user_id !== req.user.id) return next();
  db.prepare('DELETE FROM lists WHERE id=?').run(list.id);
  res.redirect('/member/' + req.user.username + '/?tab=lists');
});

/* add items by search (used on the list edit page) */
router.post('/:username/list/:slug/add', auth.requireLogin, (req, res, next) => {
  const list = D.getListBySlug(req.params.username, req.params.slug);
  if (!list || list.user_id !== req.user.id) return next();
  const { item_type, item_id } = req.body;
  if (!TYPES.has(item_type)) return res.status(400).json({ error: 'Bad type' });
  const item = D.getItem(item_type, item_id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  const max = db.prepare('SELECT MAX(position) m FROM list_items WHERE list_id=?').get(list.id).m || 0;
  db.prepare('INSERT OR IGNORE INTO list_items (list_id, item_type, item_id, position, note) VALUES (?,?,?,?,?)')
    .run(list.id, item_type, item.id, max + 1, req.body.note || null);
  db.prepare("UPDATE lists SET updated_at=datetime('now') WHERE id=?").run(list.id);
  if (req.headers['x-requested-with']) return res.json({ ok: true });
  res.redirect(`/${req.user.username}/list/${list.slug}/edit`);
});

router.post('/:username/list/:slug/remove', auth.requireLogin, (req, res, next) => {
  const list = D.getListBySlug(req.params.username, req.params.slug);
  if (!list || list.user_id !== req.user.id) return next();
  db.prepare('DELETE FROM list_items WHERE list_id=? AND item_type=? AND item_id=?')
    .run(list.id, req.body.item_type, req.body.item_id);
  res.redirect(`/${req.user.username}/list/${list.slug}/edit`);
});

router.post('/:username/list/:slug/reorder', auth.requireLogin, (req, res, next) => {
  const list = D.getListBySlug(req.params.username, req.params.slug);
  if (!list || list.user_id !== req.user.id) return next();
  const order = String(req.body.order || '').split(',').filter(Boolean);
  order.forEach((key, i) => {
    const [type, id] = key.split(':');
    db.prepare('UPDATE list_items SET position=? WHERE list_id=? AND item_type=? AND item_id=?')
      .run(i + 1, list.id, type, Number(id));
  });
  res.json({ ok: true });
});

module.exports = router;
