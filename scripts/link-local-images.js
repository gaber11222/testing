#!/usr/bin/env node
/* Point database artwork columns at already-cached files under data/images.
 * Used after a rebuild so a locally present image cache stays authoritative. */
const fs = require('fs');
const path = require('path');
const { db, DATA_DIR } = require('../app/lib/db');
const IMG = path.join(DATA_DIR, 'images');
const has = (rel) => fs.existsSync(path.join(IMG, rel));
let a = 0, al = 0, av = 0;
const tx = db.transaction(() => {
  for (const r of db.prepare('SELECT id FROM albums').all()) {
    if (has(`albums/${r.id}.jpg`)) { db.prepare('UPDATE albums SET cover=? WHERE id=?').run(`/img/albums/${r.id}.jpg`, r.id); a++; }
  }
  for (const r of db.prepare('SELECT id FROM artists').all()) {
    if (has(`artists/${r.id}.jpg`)) { db.prepare('UPDATE artists SET picture=? WHERE id=?').run(`/img/artists/${r.id}.jpg`, r.id); al++; }
  }
  for (const r of db.prepare('SELECT id FROM users').all()) {
    if (has(`avatars/${r.id}.jpg`)) { db.prepare('UPDATE users SET avatar=? WHERE id=?').run(`/img/avatars/${r.id}.jpg`, r.id); av++; }
  }
});
tx();
db.pragma('wal_checkpoint(TRUNCATE)');
db.pragma('journal_mode=DELETE');
console.log('linked local artwork — albums:', a, 'artists:', al, 'avatars:', av);
