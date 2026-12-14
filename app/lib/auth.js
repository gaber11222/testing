'use strict';
const crypto = require('crypto');
const { db } = require('./db');

const ITER = 120000;
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt$${salt}$${hash}`;
}
function verifyPassword(pw, stored) {
  try {
    const [alg, salt, hash] = String(stored).split('$');
    if (alg !== 'scrypt') return false;
    const test = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(test, 'hex'));
  } catch (e) { return false; }
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + 1000 * 60 * 60 * 24 * 60).toISOString();
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)').run(token, userId, expires);
  return token;
}
function destroySession(token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token=?').run(token);
}
function userForToken(token) {
  if (!token) return null;
  const row = db.prepare(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ? AND s.expires_at > datetime('now')`).get(token);
  return row || null;
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function middleware() {
  return (req, res, next) => {
    const cookies = parseCookies(req.headers.cookie);
    req.user = userForToken(cookies.fielder_session) || null;
    if (req.user) {
      res.locals.user = req.user;
      if (!req.user.last_seen || Date.now() - new Date(req.user.last_seen + 'Z').getTime() > 60000) {
        db.prepare("UPDATE users SET last_seen = datetime('now') WHERE id=?").run(req.user.id);
      }
    } else {
      res.locals.user = null;
    }
    next();
  };
}

function requireLogin(req, res, next) {
  if (req.user) return next();
  if (req.method === 'GET') return res.redirect('/signin?next=' + encodeURIComponent(req.originalUrl));
  return res.status(401).json({ error: 'Sign in required' });
}

module.exports = { hashPassword, verifyPassword, createSession, destroySession, userForToken, parseCookies, middleware, requireLogin };
