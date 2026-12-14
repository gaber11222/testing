#!/usr/bin/env node
/* CI helper: fold the WAL back into the main database file and switch to the
 * rollback journal so the committed fielder.db is a single, self-contained
 * file. Opening the app later re-enables WAL automatically if configured. */
const path = require('path');
const { db } = require('../app/lib/db');
try {
  /* Drop import-job rows whose member no longer exists, so the shipped
     database has no orphaned admin history. */
  db.prepare('DELETE FROM import_jobs WHERE user_id IS NOT NULL AND user_id NOT IN (SELECT id FROM users)').run();
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.pragma('journal_mode=DELETE');
  const tables = ['artists', 'albums', 'songs', 'genres', 'users', 'ratings', 'reviews', 'diary', 'lists'];
  for (const t of tables) console.log(t, db.prepare('SELECT COUNT(*) c FROM ' + t).get().c);
  db.close();
  console.log('database finalised at', path.resolve(process.env.FIELDER_DB || 'data/fielder.db'));
} catch (e) {
  console.error('finalize failed:', e.message);
  process.exit(1);
}
