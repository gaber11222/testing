#!/usr/bin/env node
/* Runs the catalog import and always leaves a readable report in
 * data/import-report.txt so CI failures are diagnosable from the repo. */
const fs = require('fs');
const path = require('path');
const out = path.join(process.cwd(), 'data', 'import-report.txt');
const lines = [];
function log(...a) { const s = a.join(' '); lines.push(s); console.log(s); }
(async () => {
  try {
    log('cwd', process.cwd());
    log('node', process.version);
    const catDir = path.join(process.cwd(), 'data', 'catalog');
    for (const f of fs.readdirSync(catDir)) {
      log('catalog file', f, fs.statSync(path.join(catDir, f)).size, 'bytes');
    }
    const { db } = require('../app/lib/db');
    log('sqlite ok', db.prepare('select sqlite_version() v').get().v);
    const { run } = require('./import.js');
    const stats = run();
    log('IMPORT OK', JSON.stringify(stats));
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.close();
    fs.writeFileSync(out, lines.join('\n') + '\n');
  } catch (e) {
    log('IMPORT FAILED', e && e.stack || e);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, lines.join('\n') + '\n');
    process.exit(1);
  }
})();
