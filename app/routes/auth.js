'use strict';
const express = require('express');
const { db } = require('../lib/db');
const auth = require('../lib/auth');

const router = express.Router();
const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;

router.get('/join', (req, res) => {
  if (req.user) return res.redirect('/');
  res.render('join', { title: 'Create account', error: null, values: {} });
});

router.get('/create-account', (req, res) => res.redirect('/join'));

router.post('/join', (req, res) => {
  const { username = '', email = '', password = '', password2 = '' } = req.body;
  const values = { username, email };
  const fail = (msg) => res.status(400).render('join', { title: 'Create account', error: msg, values });

  const uname = String(username).trim();
  if (!USERNAME_RE.test(uname)) return fail('Usernames must be 3–20 characters and use only letters, numbers and underscores.');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail('Please enter a valid email address.');
  if (String(password).length < 8) return fail('Passwords must be at least 8 characters.');
  if (password !== password2) return fail('Passwords do not match.');
  if (db.prepare('SELECT 1 FROM users WHERE username = ? COLLATE NOCASE').get(uname)) return fail('That username is already taken.');
  if (db.prepare('SELECT 1 FROM users WHERE email = ? COLLATE NOCASE').get(email)) return fail('An account already exists for that email address.');

  const info = db.prepare('INSERT INTO users (username, email, password_hash, display_name) VALUES (?,?,?,?)')
    .run(uname, String(email).toLowerCase(), auth.hashPassword(password), uname);
  const token = auth.createSession(info.lastInsertRowid);
  res.cookie('fielder_session', token, { httpOnly: true, sameSite: 'lax', maxAge: 1000 * 60 * 60 * 24 * 60 });
  res.redirect('/welcome');
});

router.get('/signin', (req, res) => {
  if (req.user) return res.redirect('/');
  res.render('signin', { title: 'Sign in', error: null, next: req.query.next || '' });
});

router.post('/signin', (req, res) => {
  const { username = '', password = '', next = '' } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE')
    .get(username.trim(), username.trim());
  if (!user || !auth.verifyPassword(password, user.password_hash)) {
    return res.status(400).render('signin', { title: 'Sign in', error: 'Incorrect username or password.', next });
  }
  const token = auth.createSession(user.id);
  res.cookie('fielder_session', token, { httpOnly: true, sameSite: 'lax', maxAge: 1000 * 60 * 60 * 24 * 60 });
  const dest = next && next.startsWith('/') ? next : `/${user.username}/`;
  res.redirect(dest === '/' ? '/home' : dest);
});

router.post('/signout', (req, res) => {
  auth.destroySession(req.cookies.fielder_session);
  res.clearCookie('fielder_session');
  res.redirect('/');
});

router.get('/welcome', auth.requireLogin, (req, res) => {
  res.render('welcome', { title: 'Welcome to FIELDER' });
});

router.get('/settings', auth.requireLogin, (req, res) => {
  const favArtist = req.user.favorite_artist_id ? db.prepare('SELECT * FROM artists WHERE id=?').get(req.user.favorite_artist_id) : null;
  const favAlbum = req.user.favorite_album_id ? db.prepare('SELECT * FROM albums WHERE id=?').get(req.user.favorite_album_id) : null;
  const favSong = req.user.favorite_song_id ? db.prepare('SELECT * FROM songs WHERE id=?').get(req.user.favorite_song_id) : null;
  res.render('settings', { title: 'Settings', error: null, ok: req.query.saved === '1', favArtist, favAlbum, favSong });
});

router.post('/settings', auth.requireLogin, (req, res) => {
  const { email, display_name, bio, pronoun, location, website, is_private } = req.body;
  const fail = (msg) => res.status(400).render('settings', {
    title: 'Settings', error: msg, ok: false,
    favArtist: null, favAlbum: null, favSong: null,
  });
  const addr = String(email || '').trim() || req.user.email;
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(addr)) return fail('Please enter a valid email address.');
  const clash = db.prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE AND id <> ?').get(addr, req.user.id);
  if (clash) return fail('That email is already in use by another account.');
  db.prepare(`UPDATE users SET email=?, display_name=?, bio=?, pronoun=?, location=?, website=?, is_private=?
    WHERE id=?`).run(
    addr, display_name || req.user.username, bio || null, pronoun || null,
    location || null, website || null, is_private ? 1 : 0, req.user.id
  );
  res.redirect('/settings?saved=1');
});

router.post('/settings/password', auth.requireLogin, (req, res) => {
  const { current, password, password2 } = req.body;
  if (!auth.verifyPassword(current, req.user.password_hash)) return res.redirect('/settings?error=1');
  if (String(password || '').length < 8 || password !== password2) return res.redirect('/settings?error=2');
  db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(auth.hashPassword(password), req.user.id);
  res.redirect('/settings?saved=1');
});

router.post('/settings/avatar', auth.requireLogin, (req, res) => {
  const { avatar } = req.body;
  if (avatar && !/^\/img\/avatars\/\d+\.jpg$/.test(avatar) && !/^https:\/\//.test(avatar)) {
    return res.redirect('/settings?error=3');
  }
  db.prepare('UPDATE users SET avatar=? WHERE id=?').run(avatar || null, req.user.id);
  res.redirect('/settings?saved=1');
});

module.exports = router;
