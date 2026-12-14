#!/usr/bin/env node
/* Runs the catalog import and always leaves a readable report in
 * data/import-report.txt so CI failures are diagnosable from the repo. */
const fs = require('fs');
const path = require('path');
const out = path.join(process.cwd(), 'data', 'import-report.txt');
const lines = [];
function log(...a) { const s = a.map(String).join(' '); lines.push(s); console.log(s); }
function flush() {
  try { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, lines.join('\n') + '\n'); } catch (e) { console.error('report write failed', e); }
}
process.on('uncaughtException', (e) => { log('UNCAUGHT', e && e.stack || e); flush(); process.exit(1); });
(async () => {
  try {
    log('cwd', process.cwd());
    log('node', process.version);
    const catDir = path.join(process.cwd(), 'data', 'catalog');
    for (const f of fs.readdirSync(catDir)) log('catalog file', f, fs.statSync(path.join(catDir, f)).size, 'bytes');
    log('loading sqlite driver…');
    const { db } = require('../app/lib/db');
    log('sqlite ok', db.prepare('select sqlite_version() v').get().v);
    const mod = require('./import.js');
    const stats = typeof mod === 'function' ? mod() : mod.run();
    log('IMPORT OK', JSON.stringify(stats || {}));
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.close();
    flush();
  } catch (e) {
    log('IMPORT FAILED', e && e.stack || e);
    flush();
    process.exit(1);
  }
})();
