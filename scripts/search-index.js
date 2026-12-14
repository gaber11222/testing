#!/usr/bin/env node
'use strict';
/* Rebuild the FIELDER search index (FTS5 + vocabulary + alias seeds).
 *   node scripts/search-index.js            # rebuild index + seed aliases
 *   node scripts/search-index.js aliases    # only re-seed built-in aliases
 * Called by scripts/import.js after every catalog import, and safe to run
 * standalone at any time (idempotent).
 */
const { db } = require('../app/lib/db');
const search = require('../app/lib/search');
const { seedAliases } = require('./search-alias-seeds');

function run({ log = console.log } = {}) {
  search.ensureSchema();
  const aliasCount = seedAliases(search, db);
  search.clearAliasCache();
  const counts = search.rebuild({ log });
  db.exec('DROP TABLE IF EXISTS search_vocab');
  let vocab = 0;
  try { vocab = db.prepare('SELECT COUNT(*) c FROM search_fts_v').get().c; } catch (e) { log('vocab unavailable:', e.message); }
  log('search index built', JSON.stringify(counts), 'aliases', aliasCount, 'vocab', vocab);
  return { ...counts, aliases: aliasCount, vocab };
}

if (require.main === module) {
  try {
    run();
  } catch (e) {
    console.error('search index failed:', e.stack || e.message);
    process.exit(1);
  }
}

module.exports = { run };
