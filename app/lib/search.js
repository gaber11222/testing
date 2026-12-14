'use strict';
/* FIELDER search engine.
 *
 * Design notes
 * ------------
 *  - All searchable text lives in a compact FTS5 index (`search_fts`, contentless,
 *    detail=none, columnsize=0 ≈ 21 bytes per row).  The table is rebuilt by
 *    `scripts/search-index.js` and refreshed on demand for new rows, so search
 *    always covers the WHOLE catalog — every song, album, artist, label, genre
 *    and credit — not a "recent/popular" slice.
 *  - Queries are normalised (diacritics, Arabic/Cyrillic/Greek transliteration,
 *    punctuation, case) and matched with prefix AND/OR expressions so partial
 *    and multi-word queries work.  Every query token is also expanded through
 *    `aliases` (spelling variants, transliterations, nicknames).
 *  - Relevance blends bm25 (title/artist weighted), exact/prefix tiers, and
 *    popularity.  When the strict query yields too few hits, a typo-tolerant
 *    pass (vocabulary edit-distance + trigram overlap) kicks in.
 *  - Existing features (members search, lists, diary) keep working; this module
 *    only answers catalog questions.
 */
const { db } = require('./db');
const { fold, tokens, editDistance, trigrams } = require('./normalize');

/* Entity kinds stored in the index.  `t` is the public item type used by URL
 * builders and the search UI. */
const KINDS = {
  song: { table: 'songs', weight: 1.0, pop: 'popularity' },
  album: { table: 'albums', weight: 1.05, pop: 'fans' },
  artist: { table: 'artists', weight: 1.1, pop: 'fans' },
  label: { table: null, weight: 0.8, pop: 'fans' },
  genre: { table: 'genres', weight: 0.85, pop: 'fans' },
};

/* FTS5 table.  `body` is the normalised token stream; separate columns make
 * bm25 weighting possible (title > artist > context). */
const FTS_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
  title, artist, ctx,
  tokenize = 'unicode61 remove_diacritics 0',
  detail = none, columnsize = 0, content = ''
)`;

function ensureSchema() {
  db.exec(FTS_DDL);
  db.exec(`CREATE TABLE IF NOT EXISTS search_alias (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    term TEXT NOT NULL,
    canon TEXT NOT NULL,
    kind TEXT DEFAULT 'any'
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS search_alias_term ON search_alias(term)');
  db.exec(`CREATE TABLE IF NOT EXISTS search_meta (key TEXT PRIMARY KEY, value TEXT)`);
  db.exec(`CREATE TABLE IF NOT EXISTS aliases (
    entity_type TEXT NOT NULL,
    entity_id INTEGER NOT NULL,
    alias TEXT NOT NULL,
    norm TEXT NOT NULL,
    source TEXT DEFAULT 'curated',
    PRIMARY KEY (entity_type, entity_id, norm)
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS aliases_norm ON aliases(norm)');
}

/* ---------- index writes ---------- */

/* Rows are keyed by a synthetic rowid: (kind << 40) | id, so one FTS table
 * serves every entity type and rowid lookups stay O(1). */
const KIND_ID = { song: 1, album: 2, artist: 3, label: 4, genre: 5 };
function rowKey(kind, id) {
  return BigInt(KIND_ID[kind]) * 1000000000000n + BigInt(id); // 1e12 per kind
}

function decodeKey(rowid) {
  const n = Number(rowid);
  const kindNum = Math.floor(n / 1e12);
  const id = n - kindNum * 1e12;
  const kind = Object.keys(KIND_ID).find((k) => KIND_ID[k] === kindNum);
  return kind ? { kind, id } : null;
}

/* Build the three FTS columns for an entity row. */
function buildDoc(kind, row, extras) {
  const ex = extras || {};
  if (kind === 'song') {
    return {
      title: fold(row.title),
      artist: fold(ex.artist || ''),
      ctx: fold([ex.album || '', ex.aliases || '', ex.credits || ''].join(' ')),
    };
  }
  if (kind === 'album') {
    return {
      title: fold(row.title),
      artist: fold(ex.artist || ''),
      ctx: fold([ex.label || '', ex.aliases || '', (row.genres || '').replace(/[\[\]"]/g, ' ')].join(' ')),
    };
  }
  if (kind === 'artist') {
    return {
      title: fold(row.name),
      artist: fold(ex.aliases || ''),
      ctx: fold([row.area || '', row.country || '', row.description || '', (row.genres || '').replace(/[\[\]"]/g, ' ')].join(' ')),
    };
  }
  return { title: fold(row.name || row.title || ''), artist: '', ctx: fold(ex.ctx || '') };
}

/* ---------- index rebuild ---------- */

function entityAliases() {
  /* alias rows grouped by "type:id" so the rebuild can fold them into docs. */
  const map = new Map();
  try {
    for (const r of db.prepare('SELECT entity_type AS t, entity_id AS id, alias FROM aliases').all()) {
      const k = r.t + ':' + r.id;
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(r.alias);
    }
  } catch (e) { /* table may not exist on first run */ }
  return map;
}

/* Distinct record labels, grouped case-insensitively ("Amr Diab" and "amr diab"
 * are the same label).  Returns the most common spelling as display name. */
function labelList() {
  const map = new Map();
  try {
    for (const r of db.prepare(`SELECT label AS name, COUNT(*) AS n, MAX(fans) AS fans FROM albums
        WHERE label IS NOT NULL AND TRIM(label) <> '' GROUP BY label`).all()) {
      const key = fold(r.name);
      if (!key) continue;
      if (!map.has(key)) map.set(key, { name: r.name, n: 0, fans: 0 });
      const o = map.get(key);
      o.n += r.n;
      o.fans = Math.max(o.fans, r.fans || 0);
      if (r.n > o._top || o._top === undefined) { o._top = r.n; o.name = r.name; }
    }
  } catch (e) {}
  return [...map.entries()].map(([key, v]) => ({ id: fnv1a(key), name: v.name, n: v.n, fans: v.fans, norm: key }));
}

/* Rebuild `search_fts` from scratch.  Returns counts per kind. */
function rebuild({ log = () => {} } = {}) {
  ensureSchema();
  const aliases = entityAliases();
  const aliasFor = (kind, id) => (aliases.get(kind + ':' + id) || []).join(' ');
  const ins = db.prepare('INSERT INTO search_fts(rowid, title, artist, ctx) VALUES (?,?,?,?)');
  const counts = { song: 0, album: 0, artist: 0, label: 0, genre: 0 };
  let firstRun = false;
  try { firstRun = db.prepare("SELECT count(*) c FROM search_fts").get().c === 0; } catch (e) { firstRun = true; }

  const tx = db.transaction(() => {
    /* contentless FTS5 tables reject DELETE/SELECT; the documented way to
       empty them is the 'delete-all' command. */
    if (!firstRun) db.exec("INSERT INTO search_fts(search_fts) VALUES('delete-all')");

    /* artists */
    for (const a of db.prepare('SELECT id, name, area, country, description, genres, artist_type FROM artists').all()) {
      const d = buildDoc('artist', a, { aliases: aliasFor('artist', a.id) });
      ins.run(rowKey('artist', a.id), d.title, d.artist, d.ctx);
      counts.artist++;
    }
    log('indexed artists', counts.artist);

    /* albums (label folded into ctx) */
    for (const a of db.prepare(`SELECT a.id, a.title, a.label, a.genres, ar.name AS artist_name
        FROM albums a JOIN artists ar ON ar.id = a.artist_id`).all()) {
      const d = buildDoc('album', a, { artist: a.artist_name, aliases: aliasFor('album', a.id) });
      ins.run(rowKey('album', a.id), d.title, d.artist, d.ctx);
      counts.album++;
    }
    log('indexed albums', counts.album);

    /* songs (artist, album, featured credits) */
    const feat = new Map();
    try {
      for (const r of db.prepare(`SELECT sa.song_id AS id, ar.name FROM song_artists sa
          JOIN artists ar ON ar.id = sa.artist_id WHERE sa.role IN ('featured','producer','composer','writer','remixer')`).all()) {
        if (!feat.has(r.id)) feat.set(r.id, []);
        feat.get(r.id).push(r.name);
      }
    } catch (e) { /* older schema */ }
    for (const s of db.prepare(`SELECT s.id, s.title, ar.name AS artist_name, al.title AS album_title
        FROM songs s JOIN artists ar ON ar.id = s.artist_id LEFT JOIN albums al ON al.id = s.album_id`).all()) {
      const d = buildDoc('song', s, { artist: s.artist_name, album: s.album_title, aliases: aliasFor('song', s.id), credits: (feat.get(s.id) || []).join(' ') });
      /* a handful of source titles fold to nothing (e.g. all-punctuation); index
         them under their artist so the row counts still match the table */
      ins.run(rowKey('song', s.id), d.title || d.artist || 'untitled', d.artist, d.ctx);
      counts.song++;
    }
    log('indexed songs', counts.song);

    /* labels (distinct album labels, case-insensitive) */
    for (const l of labelList()) {
      ins.run(rowKey('label', l.id), fold(l.name), '', 'record label');
      counts.label++;
    }
    log('indexed labels', counts.label);

    /* genres */
    for (const g of db.prepare('SELECT id, name FROM genres').all()) {
      ins.run(rowKey('genre', g.id), fold(g.name), '', 'genre');
      counts.genre++;
    }

    setMeta('built_at', new Date().toISOString() + ':' + Date.now());
    setMeta('counts', JSON.stringify(counts));
  });
  tx();
  invalidateVocab();
  ensureVocab();
  return counts;
}

function fnv1a(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0);
}

function setMeta(key, value) {
  db.prepare('INSERT INTO search_meta(key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value));
}
function getMeta(key) {
  try { const r = db.prepare('SELECT value FROM search_meta WHERE key=?').get(key); return r ? r.value : null; } catch (e) { return null; }
}

/* True when the index covers the current row counts (rebuild otherwise). */
function indexFresh() {
  try {
    const meta = getMeta('built_at');
    if (!meta) return false;
    const counts = JSON.parse(getMeta('counts') || '{}');
    const songs = db.prepare('SELECT COUNT(*) c FROM songs').get().c;
    const artists = db.prepare('SELECT COUNT(*) c FROM artists').get().c;
    const albums = db.prepare('SELECT COUNT(*) c FROM albums').get().c;
    if ((counts.song || 0) < songs || (counts.artist || 0) < artists || (counts.album || 0) < albums) return false;
    return true;
  } catch (e) { return false; }
}

function ensureIndex() {
  if (!indexFresh()) rebuild({ log: () => {} });
}

/* ---------- alias handling ---------- */

function normAlias(term) { return fold(term); }

/* Register a spelling variant for a thing: "Tchaikovsky" → "Чайковский". */
function addAlias(term, canon, kind = 'any') {
  ensureSchema();
  const t = normAlias(term), c = normAlias(canon);
  if (!t || !c || t === c) return;
  db.prepare('INSERT OR IGNORE INTO search_alias(term, canon, kind) VALUES (?,?,?)').run(t, c, kind);
  aliasCache = null;
}
function addEntityAlias(entityType, entityId, alias, source = 'curated') {
  ensureSchema();
  const a = String(alias || '').trim();
  const n = fold(a);
  if (!n) return;
  db.prepare('INSERT OR IGNORE INTO aliases(entity_type, entity_id, alias, norm, source) VALUES (?,?,?,?,?)').run(entityType, entityId, a, n, source);
}
function clearAliasCache() { aliasCache = null; }

let aliasCache = null;
let aliasStamp = null;
function aliasTable() {
  const stamp = getMeta('built_at') || '';
  if (aliasCache && aliasStamp === stamp) return aliasCache;
  const map = new Map();
  const add = (a, b) => {
    const x = fold(a), y = fold(b);
    if (!x || !y || x === y) return;
    if (!map.has(x)) map.set(x, new Set());
    map.get(x).add(y);
  };
  try {
    for (const r of db.prepare('SELECT term, canon FROM search_alias').all()) add(r.term, r.canon);
  } catch (e) { /* not built yet */ }
  /* entity aliases (artist stage names, transliterations): every alias of an
     entity becomes interchangeable with its primary name */
  try {
    const byEntity = new Map();
    for (const r of db.prepare('SELECT entity_type, entity_id, alias FROM aliases').all()) {
      const k = r.entity_type + ':' + r.entity_id;
      if (!byEntity.has(k)) byEntity.set(k, []);
      byEntity.get(k).push(r.alias);
    }
    if (byEntity.size) {
      const primary = db.prepare('SELECT name FROM artists WHERE id=?');
      for (const [k, list] of byEntity) {
        const [type, id] = k.split(':');
        let name = null;
        if (type === 'artist') { const r = primary.get(Number(id)); name = r && r.name; }
        if (!name) continue;
        for (const a of list) add(a, name);
        for (const a of list) for (const b of list) add(a, b);
      }
    }
  } catch (e) {}
  aliasCache = map;
  aliasStamp = stamp;
  return map;
}

/* Expanded spellings for a single query token. */
function expandToken(tok) {
  const out = new Set([tok]);
  const table = aliasTable();
  for (const c of table.get(tok) || []) out.add(c);
  /* mid-typing prefix against known aliases: "tchaik" → Tchaikovsky cycle */
  if (tok.length >= 4) {
    for (const [term, canons] of table) {
      if (term !== tok && term.startsWith(tok)) {
        out.add(term);
        for (const c of canons) out.add(c);
      }
    }
  }
  return [...out];
}

/* Vocabulary (token → document frequency) exposed by SQLite's fts5vocab
 * module on top of the FTS index.  Loaded once into memory and invalidated
 * whenever the index is rebuilt. */
let vocabCache = null;
let vocabStamp = null;
function ensureVocab() {
  try { db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS search_fts_v USING fts5vocab(search_fts, row)'); } catch (e) {}
}
function loadVocab() {
  const stamp = getMeta('built_at') || '';
  if (vocabCache && vocabStamp === stamp) return vocabCache;
  const terms = [];
  try {
    for (const r of db.prepare('SELECT term, doc FROM search_fts_v ORDER BY doc DESC LIMIT 150000').all()) terms.push({ term: r.term, doc: r.doc });
  } catch (e) {}
  vocabCache = terms; vocabStamp = stamp;
  return terms;
}
function invalidateVocab() { vocabCache = null; vocabStamp = null; }

/* Names present in the catalog that extend a token prefix ("bea" → "beatles"). */
function prefixTerms(tok, limit = 3) {
  if (!tok || tok.length < 3) return [];
  const out = [];
  for (const v of loadVocab()) {
    if (v.term !== tok && v.term.startsWith(tok) && v.term.length <= tok.length + 8) {
      out.push(v.term);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/* ---------- query building ---------- */

const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'in', 'on', 'for', 'to', 'by', 'with', 'de', 'la', 'el', 'le', 'les', 'los', 'las']);

/* Build an FTS5 MATCH expression from a list of token groups (each group is an
 * OR set).  detail=none index: only bare terms with optional trailing `*`. */
function groupExpr(list) {
  return [...new Set(list)]
    .map((t) => String(t).replace(/[^a-z0-9]/g, ''))
    .filter(Boolean)
    .map((t) => t + '*')
    .join(' OR ');
}

function matchExpr(tokenLists, mode = 'and') {
  const parts = tokenLists.map(groupExpr).filter(Boolean).map((g) => '(' + g + ')');
  if (!parts.length) return '';
  return parts.join(mode === 'or' ? ' OR ' : ' AND ');
}

/* Title with trailing parenthetical / bracket suffixes removed:
 * "Blue Monday (2016 Remaster)" → "blue monday". */
function baseTitle(title) {
  return fold(String(title || '').replace(/\s*[\(\[].*$/, ''));
}

function tierScore(title, artist, qFold, qTokens, altPhrases) {
  const t = fold(title);
  const base = baseTitle(title);
  const a = fold(artist);
  let score = 0;
  if (!qFold) return score;
  if (t === qFold) score += 125;
  else if (base && base === qFold) score += 112;
  else if (t.startsWith(qFold)) score += 58;
  else if (t.includes(qFold)) score += 20;
  if (a === qFold) score += 130;
  else if (a.startsWith(qFold)) score += 55;
  else if (a.includes(qFold)) score += 14;
  for (const ph of altPhrases) {
    if (!ph) continue;
    if (t === ph) score += 125;
    else if (base && base === ph) score += 112;
    else if (t.startsWith(ph)) score += 58;
    else if (t.includes(ph)) score += 20;
    if (a === ph) score += 130;
    else if (a.startsWith(ph)) score += 55;
  }
  const hay = t + ' ' + a;
  const sig = qTokens.filter((x) => !STOP.has(x));
  if (sig.length > 1) {
    const hit = sig.filter((x) => hay.includes(x)).length;
    score += (hit / sig.length) * 22;
    if (hit === sig.length) score += 10;
  }
  return score;
}

function popScore(val, kind) {
  const v = Number(val) || 0;
  const lg = Math.log10(v + 10) / 6;
  const max = kind === 'artist' ? 24 : kind === 'album' ? 20 : kind === 'song' ? 20 : kind === 'label' ? 8 : 6;
  return Math.min(1.15, lg) * max;
}

/* Main query.  Returns { items, total, suggestions, fuzzy, corrected }.
 *   q        raw user text
 *   types    array of kinds to include (default all)
 *   limit    page size
 *   offset   offset for pagination
 *   sort     '' (best) | 'name' | 'year'
 */
function search(q, { types, limit = 30, offset = 0, sort = '' } = {}) {
  const rawQ = String(q || '').trim();
  if (!rawQ) return { items: [], total: 0, suggestions: [], fuzzy: false };
  ensureSchema();
  ensureVocab();
  if (!indexFresh()) rebuild({ log: () => {} });

  const wanted = (types && types.length ? types : ['song', 'album', 'artist', 'label', 'genre']).filter((t) => KINDS[t]);
  const qFold = fold(rawQ);
  const qTokens = tokens(rawQ);
  if (!qTokens.length) return { items: [], total: 0, suggestions: [], fuzzy: false };

  /* phrase alternatives from the alias table (whole-query spelling variants) */
  const table = aliasTable();
  const altPhrases = [];
  for (const c of table.get(qFold) || []) altPhrases.push(c);
  if (qFold.length >= 4) {
    for (const [term, canons] of table) {
      if (term !== qFold && term.startsWith(qFold) && term.length <= qFold.length + 10) {
        for (const c of canons) altPhrases.push(c);
        if (altPhrases.length > 6) break;
      }
    }
  }
  /* Phrase alternatives make sense for multi-word spellings ("oum kalthoum")
     or long single tokens ("tchaikovsky"); short ambiguous words like "ye"
     would drag in unrelated titles through their aliases. */
  const uniqueAlt = [...new Set(altPhrases)]
    .filter((p) => p !== qFold && (p.includes(' ') || qFold.length >= 5))
    .slice(0, 6);
  const altPhraseTokens = uniqueAlt.map((p) => p.split(' ').filter(Boolean));

  const tokenSets = qTokens.map((t) => expandToken(t));
  /* prefix completion for partial words (only when the exact form is short) */
  for (let i = 0; i < tokenSets.length; i++) {
    if (tokenSets[i].length === 1 && qTokens[i].length >= 4 && qTokens.length <= 3) {
      for (const v of prefixTerms(qTokens[i], 3)) tokenSets[i].push(v);
    }
  }

  /* primary match: all query tokens (AND), with alias expansion */
  let rows = runMatchKinds(tokenSets, 'and', wanted);
  let fuzzy = false;

  /* phrase alternatives (transliterated/aliased whole queries) */
  if (altPhraseTokens.length) {
    const altRows = [];
    for (const ph of altPhraseTokens) {
      for (const r of runMatchKinds(ph.map((t) => [t]), 'and', wanted)) altRows.push(r);
    }
    if (altRows.length) rows = mergeUnique(rows, altRows);
  }

  /* fall back to OR when the strict AND query is thin */
  if (rows.length < 5 && qTokens.length > 1) {
    const orRows = runMatchKinds(tokenSets, 'or', wanted);
    if (orRows.length > rows.length) rows = mergeUnique(rows, orRows);
  }

  /* typo tolerance when nothing matched */
  if (!rows.length) {
    const fz = fuzzyMatch(qTokens, wanted);
    if (fz.length) { rows = fz; fuzzy = true; }
  }

  /* hydrate + score */
  const hydrated = hydrate(rows);
  for (const it of hydrated) {
    it.score = (it.bm25 * 14) + popScore(it.popularity, it.kind) + tierScore(it.title, it.artist, qFold, qTokens, uniqueAlt);
    if (fuzzy) it.score *= 0.5;
    if (it.kind === 'label' && it.artist && it.artist.toLowerCase() === it.title.toLowerCase()) it.score -= 30;
    /* An exact artist-name query should surface the artist itself first. */
    if (it.kind === 'artist' && fold(it.title) === qFold) it.score += 60;
    if (it.kind === 'artist' && uniqueAlt.includes(fold(it.title))) it.score += 40;
    /* Exact album title beats songs that merely belong to the artist. */
    if (it.kind === 'album' && (fold(it.title) === qFold || baseTitle(it.title) === qFold)) it.score += 25;
  }
  let items = hydrated.filter((i) => wanted.includes(i.kind));
  if (sort === 'name') items.sort((a, b) => a.title.localeCompare(b.title));
  else if (sort === 'year') items.sort((a, b) => (b.year || 0) - (a.year || 0) || b.score - a.score);
  else items.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));

  const total = items.length;
  items = items.slice(offset, offset + limit);

  let suggestions = [];
  if (total < 5) suggestions = suggestFromVocab(qTokens, 6);

  return { items, total, suggestions, fuzzy };
}

/* Run the match separately per entity kind so a flood of matching songs cannot
 * crowd out artists/albums/labels from the top of the ranked list. */
function runMatchKinds(tokenSets, mode, wanted) {
  const rows = [];
  const perKind = 180;
  for (const kind of wanted) {
    const expr = matchExpr(tokenSets, mode);
    if (!expr) continue;
    const base = KIND_ID[kind] * 1e12;
    const hi = base + 1e12;
    try {
      const got = db.prepare(`SELECT rowid AS rid, bm25(search_fts, 8.0, 4.0, 1.0) AS rank
          FROM search_fts WHERE search_fts MATCH ? AND rowid >= ? AND rowid < ?
          LIMIT ?`).all(expr, base, hi, perKind);
      for (const r of got) rows.push({ rid: Number(r.rid), rank: r.rank });
    } catch (e) { /* malformed expr: skip */ }
  }
  return rows;
}

/* Typos: find vocab terms within a small edit distance of each query token,
 * preferring the closest terms with the highest document frequency. */
function fuzzyMatch(qTokens, wanted) {
  const vocab = loadVocab().slice(0, 60000);
  if (!vocab.length) return [];
  const sets = [];
  let any = false;
  for (const tok of qTokens) {
    if (tok.length < 3) { sets.push([tok]); continue; }
    const max = tok.length <= 4 ? 1 : tok.length <= 7 ? 2 : 3;
    const pre = tok.slice(0, 2);
    const best = [];
    let minD = max + 1;
    for (const v of vocab) {
      if (Math.abs(v.term.length - tok.length) > max) continue;
      if (v.term[0] !== tok[0] && editDistance(v.term.slice(0, 2), pre, 1) > 1) continue;
      const d = editDistance(tok, v.term, max);
      if (d < minD) minD = d;
      if (d <= max) best.push({ term: v.term, d, doc: v.doc });
    }
    /* keep only the closest candidates, so "fairoz" resolves to "fairuz" and
       not to every two-edit misspelling in the catalog */
    const close = best.filter((b) => b.d <= minD + (minD === 1 ? 0 : 1));
    close.sort((a, b) => a.d - b.d || b.doc - a.doc);
    const picks = close.slice(0, 3).map((b) => b.term);
    if (picks.length) { any = true; sets.push(picks); } else sets.push([tok]);
  }
  if (!any) return [];
  let rows = runMatchKinds(sets, 'and', wanted);
  if (!rows.length) rows = runMatchKinds(sets, 'or', wanted);
  return rows;
}

function mergeUnique(a, b) {
  const seen = new Set(a.map((r) => r.rid));
  const out = a.slice();
  for (const r of b) if (!seen.has(r.rid)) { seen.add(r.rid); out.push(r); }
  return out;
}

/* Batch-hydrate rowids into item objects. Keeps queries per kind bounded. */
function hydrate(rows) {
  const byKind = {};
  for (const r of rows) {
    const dec = decodeKey(r.rid);
    if (!dec) continue;
    if (!byKind[dec.kind]) byKind[dec.kind] = [];
    byKind[dec.kind].push({ id: dec.id, rank: Number(r.rank) || 0 });
  }
  const out = [];
  const titleCol = (k) => (k === 'artist' || k === 'label' || k === 'genre' ? 'name' : 'title');

  if (byKind.song && byKind.song.length) {
    const ids = byKind.song.map((x) => x.id);
    const rank = new Map(byKind.song.map((x) => [x.id, x.rank]));
    for (const chunk of chunked(ids, 400)) {
      const rows2 = db.prepare(`SELECT s.id, s.title, s.slug, s.artist_id, s.album_id, s.duration, s.popularity,
          ar.name AS artist_name, ar.slug AS artist_slug, COALESCE(al.cover, al.remote_cover) AS image, al.year,
          ac.name AS credit_name, ac.slug AS credit_slug
        FROM songs s JOIN artists ar ON ar.id = s.artist_id
        LEFT JOIN albums al ON al.id = s.album_id
        LEFT JOIN song_artists sa ON sa.song_id = s.id AND sa.role <> 'main'
        LEFT JOIN artists ac ON ac.id = sa.artist_id
        WHERE s.id IN (${chunk.map(() => '?').join(',')})`).all(...chunk);
      const seen = new Set();
      for (const r of rows2) {
        const key = r.id + ':' + (r.credit_slug || '');
        if (seen.has(key)) continue; seen.add(key);
        out.push({
          kind: 'song', type: 'song', id: r.id, title: r.title, slug: r.slug, artist: r.artist_name,
          sub: r.artist_name + (r.credit_name ? ' feat. ' + r.credit_name : ''), sub_slug: r.artist_slug,
          image: r.image, year: r.year, popularity: r.popularity || 0,
          bm25: -(rank.get(r.id) || 0),
        });
      }
    }
  }
  if (byKind.album && byKind.album.length) {
    const ids = byKind.album.map((x) => x.id);
    const rank = new Map(byKind.album.map((x) => [x.id, x.rank]));
    for (const chunk of chunked(ids, 400)) {
      const rows2 = db.prepare(`SELECT a.id, a.title, a.slug, a.artist_id, a.year, a.album_type, a.label, a.fans,
          ar.name AS artist_name, ar.slug AS artist_slug, COALESCE(a.cover, a.remote_cover) AS image
        FROM albums a JOIN artists ar ON ar.id = a.artist_id
        WHERE a.id IN (${chunk.map(() => '?').join(',')})`).all(...chunk);
      for (const r of rows2) out.push({
        kind: 'album', type: 'album', id: r.id, title: r.title, slug: r.slug, artist: r.artist_name,
        sub: r.artist_name + (r.year ? ' · ' + r.year : ''), sub_slug: r.artist_slug, image: r.image, year: r.year,
        popularity: r.fans || 0, bm25: -(rank.get(r.id) || 0),
      });
    }
  }
  if (byKind.artist && byKind.artist.length) {
    const ids = byKind.artist.map((x) => x.id);
    const rank = new Map(byKind.artist.map((x) => [x.id, x.rank]));
    for (const chunk of chunked(ids, 400)) {
      const rows2 = db.prepare(`SELECT id, name, slug, area, fans, artist_type, artist_type AS t, COALESCE(picture, wiki_image) AS image
        FROM artists WHERE id IN (${chunk.map(() => '?').join(',')})`).all(...chunk);
      for (const r of rows2) out.push({
        kind: 'artist', type: 'artist', id: r.id, title: r.name, slug: r.slug,
        sub: r.area || (r.t ? r.t + ' artist' : 'Artist'), sub_slug: null, image: r.image, year: null,
        popularity: r.fans || 0, bm25: -(rank.get(r.id) || 0),
      });
    }
  }
  if (byKind.label && byKind.label.length) {
    const ids = new Set(byKind.label.map((x) => x.id));
    const rank = new Map(byKind.label.map((x) => [x.id, x.rank]));
    for (const l of labelList()) {
      if (!ids.has(l.id)) continue;
      out.push({
        kind: 'label', type: 'label', id: l.id, title: l.name, slug: encodeURIComponent(l.name),
        sub: l.n + ' release' + (l.n === 1 ? '' : 's'), sub_slug: null, image: null, year: null,
        popularity: l.fans || 0, bm25: -(rank.get(l.id) || 0), artist: null,
      });
    }
  }
  if (byKind.genre && byKind.genre.length) {
    const ids = byKind.genre.map((x) => x.id);
    const rank = new Map(byKind.genre.map((x) => [x.id, x.rank]));
    for (const chunk of chunked(ids, 400)) {
      const rows2 = db.prepare(`SELECT id, name, slug FROM genres WHERE id IN (${chunk.map(() => '?').join(',')})`).all(...chunk);
      for (const r of rows2) out.push({
        kind: 'genre', type: 'genre', id: r.id, title: r.name, slug: r.slug,
        sub: 'Genre', sub_slug: null, image: null, year: null,
        popularity: 0, bm25: -(rank.get(r.id) || 0), popScore: 4,
      });
    }
  }
  return out;
}

function chunked(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}



/* Suggestions for a partial query: vocab terms that start with or resemble the
 * last token.  Used by the type-ahead and by "did you mean". */
function suggestFromVocab(qTokens, limit = 6) {
  const last = qTokens[qTokens.length - 1];
  if (!last || last.length < 2) return [];
  const out = new Set();
  try {
    const vocab = loadVocab();
    for (const v of vocab) {
      if (v.term !== last && v.term.startsWith(last)) { out.add(v.term); if (out.size >= limit) break; }
    }
    if (out.size < limit && last.length >= 3) {
      for (const v of vocab.slice(0, 20000)) {
        if (out.size >= limit) break;
        if (Math.abs(v.term.length - last.length) > 2) continue;
        if (editDistance(last, v.term, 2) <= 2) out.add(v.term);
      }
    }
  } catch (e) {}
  return [...out].slice(0, limit);
}

/* Type-ahead: return mixed suggestions across kinds. */
function suggest(q, limit = 10) {
  const qFold = fold(q);
  if (qFold.length < 2) return [];
  const res = search(q, { limit: Math.max(limit * 2, 16) });
  const out = [];
  const seen = new Set();
  /* artists and albums first (most useful), then songs, then the rest */
  const order = { artist: 0, album: 1, song: 2, label: 3, genre: 4 };
  const sorted = res.items.slice().sort((a, b) => (order[a.kind] - order[b.kind]) || (b.score - a.score));
  for (const it of sorted) {
    if (out.length >= limit) break;
    const key = it.kind + ':' + it.id;
    if (seen.has(key)) continue; seen.add(key);
    out.push(it);
  }
  return out;
}

/* Convenience for callers that want a flat list of items of one kind. */
function searchType(q, type, opts = {}) {
  return search(q, { types: [type], ...opts });
}

module.exports = {
  KINDS, ensureSchema, ensureIndex, rebuild, indexFresh, search, searchType, suggest,
  addAlias, addEntityAlias, clearAliasCache, matchExpr, invalidateVocab, loadVocab, getMeta,
};
