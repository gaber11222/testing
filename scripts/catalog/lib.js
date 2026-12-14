'use strict';
/* Shared helpers for the FIELDER catalog pipeline.
 * Runs inside GitHub Actions (full internet access).
 * Sources: Deezer public API (catalog + artwork), MusicBrainz (MBIDs, genres,
 * release groups) and Wikipedia REST (artist biographies).
 */
const fs = require('fs');
const path = require('path');

const OUT = path.join(process.cwd(), 'data', 'catalog');
const UA = 'FIELDER/1.0 (https://github.com/gaber11222/testing; catalog-builder@fielder.local)';

function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function request(url, { retries = 4, headers = {}, timeout = 25000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), timeout);
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json', ...headers }, signal: ac.signal });
      clearTimeout(t);
      if (res.status === 404) return null;
      if (res.status === 429 || res.status >= 500) throw new Error('HTTP ' + res.status);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const txt = await res.text();
      if (!txt) return null;
      try { return JSON.parse(txt); } catch (e) { return txt; }
    } catch (err) {
      lastErr = err;
      await sleep(600 * Math.pow(2, attempt) + Math.random() * 400);
    }
  }
  console.error('FAILED', url, lastErr && lastErr.message);
  return null;
}

/* Deezer: documented public API, 50 requests / 5 seconds. We stay well under. */
const dz = {
  artists: {},
  async get(pathname) {
    const url = 'https://api.deezer.com' + pathname;
    for (let i = 0; i < 3; i++) {
      const j = await request(url);
      if (j && !j.error) { await sleep(110); return j; }
      if (j && j.error && j.error.code === 4) return null; // quota
      await sleep(900);
    }
    return null;
  },
};

/* Simple concurrency pool. */
async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let idx = 0;
  const runners = new Array(Math.min(limit, items.length || 1)).fill(0).map(async () => {
    while (idx < items.length) {
      const i = idx++;
      try { results[i] = await worker(items[i], i); } catch (e) { console.error('worker error', e.message); }
    }
  });
  await Promise.all(runners);
  return results;
}

/* Slug that stays meaningful for non-Latin titles: Latin text behaves exactly
 * as before; Arabic/Cyrillic/Greek are transliterated; anything with no usable
 * characters falls back to a stable short hash so slugs never collapse to ''. */
let _fold = null;
function slugify(str) {
  const raw = String(str || '').trim();
  const ascii = raw.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 80);
  if (ascii) return ascii;
  try {
    if (!_fold) _fold = require('../../app/lib/normalize').fold;
    const folded = _fold(raw).replace(/ /g, '-').replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, 72);
    if (folded) return folded;
    let h = 2166136261;
    for (let i = 0; i < raw.length; i++) { h ^= raw.charCodeAt(i); h = Math.imul(h, 16777619); }
    return 'x-' + (h >>> 0).toString(36);
  } catch (e) {
    return 'x-' + Buffer.from(raw).toString('hex').slice(0, 10);
  }
}

function readNdjson(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try { out.push(JSON.parse(s)); } catch (e) { /* skip partial line */ }
  }
  return out;
}

class Writer {
  constructor(file) {
    ensureDir(path.dirname(file));
    this.file = file;
    this.seen = new Set();
    for (const rec of readNdjson(file)) if (rec && rec.id != null) this.seen.add(String(rec.id));
    this.fd = fs.openSync(file, 'a');
  }
  has(id) { return this.seen.has(String(id)); }
  write(obj) {
    const key = String(obj.id);
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    fs.writeSync(this.fd, JSON.stringify(obj) + '\n');
    return true;
  }
  close() { try { fs.closeSync(this.fd); } catch (e) {} }
}

const shard = (() => {
  const idx = Number(process.env.SHARD_INDEX || 0);
  const total = Number(process.env.SHARD_TOTAL || 1);
  return { idx, total, suffix: total > 1 ? `.${idx}` : '' };
})();

module.exports = { OUT, UA, ensureDir, sleep, request, dz, pool, slugify, readNdjson, Writer, shard, fs, path };
