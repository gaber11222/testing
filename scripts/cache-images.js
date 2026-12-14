'use strict';
/* Cache remote artwork locally so the site never hot-links third-party CDNs.
 *   node scripts/cache-images.js artists
 *   node scripts/cache-images.js albums [limit]
 * Sources: Deezer CDN for tracks/albums/artists, Wikimedia Commons for artist photos.
 */
const fs = require('fs');
const path = require('path');
const { db, DATA_DIR } = require('../app/lib/db');

const IMG = path.join(DATA_DIR, 'images');
const UA = 'FIELDER/1.0 (https://github.com/gaber11222/testing)';
const mode = process.argv[2] || 'artists';
const limit = Number(process.argv[3] || 0);

function ensure(p) { fs.mkdirSync(p, { recursive: true }); }

async function download(url, dest, tries = 2) {
  if (fs.existsSync(dest) && fs.statSync(dest).size > 1500) return true;
  for (let i = 0; i < tries; i++) {
    try {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 20000);
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: ac.signal, redirect: 'follow' });
      clearTimeout(t);
      if (!res.ok) return false;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 1200) return false;
      ensure(path.dirname(dest));
      fs.writeFileSync(dest, buf);
      return true;
    } catch (e) { await new Promise((r) => setTimeout(r, 500)); }
  }
  return false;
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(new Array(Math.min(n, items.length || 1)).fill(0).map(async () => {
    while (i < items.length) { const x = items[i++]; try { await fn(x); } catch (e) { console.error(e.message); } }
  }));
}

(async () => {
  if (mode === 'artists') {
    const rows = db.prepare('SELECT id, remote_picture, wiki_image, slug FROM artists').all();
    let n = 0;
    await pool(rows, 8, async (a) => {
      const url = a.remote_picture || a.wiki_image;
      if (!url) return;
      const dest = path.join(IMG, 'artists', `${a.id}.jpg`);
      if (await download(url, dest)) { db.prepare('UPDATE artists SET picture=? WHERE id=?').run(`/img/artists/${a.id}.jpg`, a.id); n++; }
    });
    console.log('artist images cached:', n, '/', rows.length);
  } else if (mode === 'albums') {
    let rows = db.prepare("SELECT id, remote_cover FROM albums WHERE remote_cover IS NOT NULL").all();
    if (limit) rows = rows.slice(0, limit);
    let n = 0;
    await pool(rows, 8, async (a) => {
      const dest = path.join(IMG, 'albums', `${a.id}.jpg`);
      if (await download(a.remote_cover, dest)) { db.prepare('UPDATE albums SET cover=? WHERE id=?').run(`/img/albums/${a.id}.jpg`, a.id); n++; }
    });
    console.log('album covers cached:', n, '/', rows.length);
  } else if (mode === 'avatars') {
    /* Member avatars are optional: only users that already point at a remote
       image are fetched. Members without one render their initials. */
    const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
    if (!cols.includes('avatar_remote')) { console.log('avatars cached: 0 (no remote avatar column)'); db.pragma('wal_checkpoint(TRUNCATE)'); return; }
    const rows = db.prepare('SELECT id, username, avatar_remote FROM users').all();
    let n = 0;
    await pool(rows, 6, async (u) => {
      if (!u.avatar_remote) return;
      const dest = path.join(IMG, 'avatars', `${u.id}.jpg`);
      if (await download(u.avatar_remote, dest)) { db.prepare('UPDATE users SET avatar=? WHERE id=?').run(`/img/avatars/${u.id}.jpg`, u.id); n++; }
    });
    console.log('avatars cached:', n);
  }
  db.pragma('wal_checkpoint(TRUNCATE)');
})();
