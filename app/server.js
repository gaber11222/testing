'use strict';
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const { db } = require('./lib/db');
const auth = require('./lib/auth');
const h = require('./lib/helpers');

const app = express();
const PORT = process.env.PORT || 3000;

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.set('trust proxy', 1);

app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(express.json({ limit: '4mb' }));
app.use(cookieParser());
app.use('/static', express.static(path.join(__dirname, 'public'), { maxAge: '7d' }));
app.use('/img', express.static(path.join(__dirname, '..', 'data', 'images'), { maxAge: '30d' }));
app.use(auth.middleware());

app.use((req, res, next) => {
  res.locals.path = req.path;
  res.locals.h = h;
  res.locals.query = req.query;
  res.locals.title = 'FIELDER';
  res.locals.bodyClass = '';
  res.locals.flash = null;
  res.locals.csrf = '';
  res.locals.siteStats = getSiteStats();
  next();
});

let statsCache = { at: 0, val: null };
function getSiteStats() {
  if (Date.now() - statsCache.at < 30000 && statsCache.val) return statsCache.val;
  const val = {
    artists: db.prepare('SELECT COUNT(*) c FROM artists').get().c,
    albums: db.prepare('SELECT COUNT(*) c FROM albums').get().c,
    songs: db.prepare('SELECT COUNT(*) c FROM songs').get().c,
    users: db.prepare('SELECT COUNT(*) c FROM users').get().c,
    ratings: db.prepare('SELECT COUNT(*) c FROM ratings').get().c,
    reviews: db.prepare('SELECT COUNT(*) c FROM reviews').get().c,
    lists: db.prepare('SELECT COUNT(*) c FROM lists').get().c,
    diary: db.prepare('SELECT COUNT(*) c FROM diary').get().c,
  };
  statsCache = { at: Date.now(), val };
  return val;
}
app.locals.getSiteStats = getSiteStats;

/* routes */
app.use(require('./routes/auth'));
app.use(require('./routes/home'));
app.use(require('./routes/catalog'));
app.use(require('./routes/external-catalog'));
app.use(require('./routes/social'));
app.use(require('./routes/profile'));
app.use(require('./routes/lists'));
app.use(require('./routes/diary'));
app.use(require('./routes/search'));
app.use(require('./routes/browse'));
app.use(require('./routes/api'));
app.use(require('./routes/admin'));

app.use((req, res) => {
  res.status(404).render('error', { title: 'Page not found', code: 404, message: 'That page could not be found.' });
});
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).render('error', { title: 'Something went wrong', code: 500, message: 'An unexpected error occurred. Please try again.' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log('FIELDER running on http://0.0.0.0:' + PORT);
});
