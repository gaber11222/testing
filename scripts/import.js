'use strict';
/* Import the NDJSON catalog built by scripts/catalog/* into SQLite.
 *
 *   node scripts/import.js            # full import (idempotent, safe to re-run)
 *   node scripts/import.js --report   # only print the report for the current DB
 *
 * Every insert goes through the duplicate checks in app/lib/dedup.js:
 *   1. external identifiers (Deezer id, MusicBrainz MBID, ISRC, UPC, …)
 *   2. normalised title/artist keys (diacritics, transliteration, punctuation,
 *      edition suffixes like "(Remastered)" / "- EP")
 *   3. fuzzy title similarity for the same artist (len >= 6 chars)
 * Existing records are ENRICHED (gaps filled, never overwritten) instead of
 * duplicated.  Records appended by the multi-source pipeline live in
 * data/catalog/expansion/*.jsonl (see scripts/catalog/expand.js) and are
 * merged through the same path, so an item discovered by two sources only ever
 * exists once.
 */
const fs = require('fs');
const path = require('path');
const { db, DATA_DIR } = require('../app/lib/db');
const { canonicalGenre } = require('../app/lib/genres');
const { fold } = require('../app/lib/normalize');
const dedup = require('../app/lib/dedup');
const aliasSeeds = require('./search-alias-seeds');

const CAT = path.join(DATA_DIR, 'catalog');
const EXPANSION = path.join(CAT, 'expansion');

/* ---------- helpers ---------- */

/* Slug that keeps non-Latin scripts readable and collision-free.
 * Latin text keeps the historic behaviour (lowercase, dashes).  Arabic,
 * Cyrillic, Greek etc. are transliterated via normalize.fold(); if that is
 * still empty (CJK, symbols) a stable hash suffix is used so two different
 * titles never share a slug. */
function slugify(s) {
  const raw = String(s || '').trim();
  const ascii = raw.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 80);
  if (ascii) return ascii;
  const folded = fold(raw).replace(/ /g, '-').replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, 72);
  if (folded) return folded;
  return 'x-' + hash8(raw);
}

function hash8(str) {
  let h = 2166136261;
  for (let i = 0; i < String(str).length; i++) { h ^= String(str).charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

function readMaybeGz(p) {
  const zlib = require('zlib');
  const buf = fs.readFileSync(p);
  if (p.endsWith('.gz')) return zlib.gunzipSync(buf).toString('utf8');
  return buf.toString('utf8');
}

function nd(file) {
  const p = path.isAbsolute(file) ? file : path.join(CAT, file);
  if (!fs.existsSync(p)) return [];
  const out = [];
  for (const line of readMaybeGz(p).split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try { out.push(JSON.parse(s)); } catch (e) { /* ignore partial line */ }
  }
  return out;
}

function ndDir(dir, prefix) {
  if (!fs.existsSync(dir)) return [];
  const re = prefix
    ? new RegExp('^' + prefix + '-.*\\.jsonl(\\.gz)?$')
    : /^(artists|albums|enrich)-.*\.jsonl(\.gz)?$/;
  const out = [];
  for (const f of fs.readdirSync(dir).sort()) {
    if (!re.test(f)) continue;
    out.push(...nd(path.join(dir, f)));
  }
  return out;
}

/* prepared statements shared by the finder functions (created lazily per db) */
const STMT = {};
function bindStmts() {
  STMT.songById = db.prepare('SELECT id, artist_id, album_id, title, mbid, isrc, duration FROM songs WHERE id=?');
  STMT.songByAlbumSlug = db.prepare('SELECT id, artist_id, album_id, title, mbid, isrc, duration FROM songs WHERE album_id=? AND slug=? LIMIT 1');
  STMT.albumById = db.prepare('SELECT id, artist_id, title, mbid, upc, year, release_date, album_type, label FROM albums WHERE id=?');
}

const num = (v) => (v == null || v === '' || isNaN(Number(v)) ? null : Number(v));
const str = (v) => (v == null || String(v).trim() === '' ? null : String(v).trim());

/* ---------- catalogs of existing rows (built once per run) ---------- */

class DedupIndex {
  constructor() {
    this.artistByKey = new Map();    // dedupKey(artist name) → id
    this.artistByMbid = new Map();   // mbid → id
    this.albumByKey = new Map();     // artistId:dedupKey(title) → [{id,title,mbid,upc,...}]
    this.albumByArtist = new Map();  // artistId → [{id,title,mbid,upc,...}]
    this.albumByMbid = new Map();
    this.albumByUpc = new Map();
    this.songByAlbumKey = new Map(); // albumId:dedupKey(title) → id
    this.songByMbid = new Map();
    this.songByIsrc = new Map();
    this.songByArtistKey = new Map(); // artistId:dedupKey(title) → [{id, album_id, ...}]
    this.artistAliasKey = new Map();  // aliases table: norm → artist id
    this.artistEquivKey = new Map();  // curated transliteration/spelling equivalence → artist id
  }
}

function artistDedupKey(name) { return dedup.artistKey(name); }

/* Register every curated spelling/transliteration variant of a stored artist
   name so later records under another script or spelling resolve to the same
   row (أم كلثوم ↔ Umm Kulthum, Mohamed Abdel Wahab ↔ محمد عبد الوهاب). */
/* Wikipedia summaries are only useful when they describe a music artist.
 * Disambiguation pages ("Topics referred to by the same term", "may refer to")
 * and unrelated concepts (a bird, a Malaysian state, a knot) must never be
 * stored as an artist biography. */
const DISAMBIG_RE = /topics referred to by the same term|may refer to|disambiguation|name list|surname list|given name|family name|set index|list of people/i;
const MUSIC_RE = /singer|musician|band\b|composer|rapper|songwriter|record producer|d\.?j\b|orchestra|ensemble|choir|vocalist|guitarist|pianist|violinist|drummer|oud|violin|qanun|musical artist|music group|duo|trio|quartet|recording artist|pop |rock |jazz |hip hop|classical|folk|album|مغن|موسيق|ملحن|عازف|فرقة|مطرب|مطربة|ألبوم/i;
const CONTAINER_NAMES = new Set(['various artists', 'various', 'unknown', 'unknown artist', '[unknown]', 'anonymous', '[anonymous]', 'traditional', 'traditional folk']);

/* Discovery records store the search term that produced them (`seed`).
 * A search/chart result must be the same artist as the term searched for —
 * identical after folding or a curated transliteration variant — otherwise it
 * is a fuzzy neighbour and is rejected exactly like expand.js rejects it. */
function sameArtistName(a, b) {
  const na = fold(a || '').replace(/ /g, ''), nb = fold(b || '').replace(/ /g, '');
  if (!na || !nb) return false;
  if (na === nb) return true;
  const ca = aliasSeeds.equivalenceClass(fold(a)), cb = aliasSeeds.equivalenceClass(fold(b));
  return ca != null && ca === cb;
}
function isRejectedExpansionArtist(a) {
  const name = String(a.name || '').trim();
  if (!name) return true;
  if (CONTAINER_NAMES.has(name.toLowerCase())) return true;
  const src = String(a.source || '');
  /* country browsing seeds carry the ISO country code, not an artist name */
  if (/^musicbrainz-country:/.test(src)) return false;
  if (a.seed && /search|chart/.test(src) && !sameArtistName(name, a.seed)) return true;
  return false;
}
function cleanBio(bio, description) {
  const b = bio ? String(bio) : null;
  const d = description ? String(description) : null;
  if (!b && !d) return { bio: null, description: null, junk: false };
  if (DISAMBIG_RE.test(d || '') || DISAMBIG_RE.test((b || '').slice(0, 400))) return { bio: null, description: null, junk: true };
  if (!MUSIC_RE.test(d || '') && !MUSIC_RE.test((b || '').slice(0, 600))) return { bio: null, description: null, junk: true };
  return { bio: b, description: d, junk: false };
}

function isJunkBio(row) {
  const d = String((row && row.description) || '');
  const b = String((row && row.bio) || '');
  if (!d && !b) return false;
  if (DISAMBIG_RE.test(d) || DISAMBIG_RE.test(b.slice(0, 400))) return true;
  if (!MUSIC_RE.test(d) && !MUSIC_RE.test(b.slice(0, 600))) return true;
  return false;
}

function registerEquiv(ix, name, id) {
  for (const eq of aliasSeeds.equivalentNames(fold(name))) {
    if (eq && !ix.artistEquivKey.has(eq)) ix.artistEquivKey.set(eq, id);
  }
}

function buildIndex() {
  const ix = new DedupIndex();
  for (const a of db.prepare('SELECT id, name, mbid FROM artists').all()) {
    ix.artistByKey.set(artistDedupKey(a.name), a.id);
    if (a.mbid) ix.artistByMbid.set(a.mbid, a.id);
    registerEquiv(ix, a.name, a.id);
  }
  /* aliases registered in the aliases table resolve to their entity too */
  try {
    for (const r of db.prepare("SELECT entity_type, entity_id, alias, norm FROM aliases WHERE entity_type='artist'").all()) {
      ix.artistAliasKey.set(r.norm.replace(/ /g, ''), r.entity_id);
    }
  } catch (e) { /* table may not exist yet */ }
  for (const a of db.prepare('SELECT id, artist_id, title, mbid, upc, year, release_date, album_type, label FROM albums').all()) {
    const k = a.artist_id + ':' + dedup.key(a.title);
    if (!ix.albumByKey.has(k)) ix.albumByKey.set(k, []);
    ix.albumByKey.get(k).push(a);
    if (!ix.albumByArtist.has(a.artist_id)) ix.albumByArtist.set(a.artist_id, []);
    ix.albumByArtist.get(a.artist_id).push(a);
    if (a.mbid) ix.albumByMbid.set(a.mbid, a);
    if (a.upc) ix.albumByUpc.set(String(a.upc), a);
  }
  for (const s of db.prepare('SELECT id, artist_id, album_id, title, mbid, isrc, duration FROM songs').all()) {
    const k = dedup.key(s.title);
    if (s.album_id != null) {
      const ak = s.album_id + ':' + k;
      if (!ix.songByAlbumKey.has(ak)) ix.songByAlbumKey.set(ak, s.id);
    }
    const ark = s.artist_id + ':' + k;
    if (!ix.songByArtistKey.has(ark)) ix.songByArtistKey.set(ark, []);
    ix.songByArtistKey.get(ark).push(s);
    if (s.mbid) ix.songByMbid.set(s.mbid, s);
    if (s.isrc) ix.songByIsrc.set(s.isrc, s);
  }
  /* external id registry */
  const ext = { song: new Map(), album: new Map(), artist: new Map() };
  for (const r of db.prepare('SELECT entity_type, entity_id, source, external_id FROM external_ids').all()) {
    if (!ext[r.entity_type]) ext[r.entity_type] = new Map();
    ext[r.entity_type].set(r.source + ':' + r.external_id, r.entity_id);
  }
  ix.ext = ext;
  return ix;
}

/* Counters for the run report. */
function counters() {
  return {
    artists: { inserted: 0, enriched: 0, skipped: 0, merged: 0 },
    albums: { inserted: 0, enriched: 0, skipped: 0, merged: 0 },
    songs: { inserted: 0, enriched: 0, skipped: 0, merged: 0 },
    duplicates: { external: 0, key: 0, fuzzy: 0 },
    sourceRecords: { artists: 0, albums: 0, songs: 0 },
  };
}

/* Find an existing artist.  Order: external ids → mbid → name key → alias key. */
function findArtist(ix, rec, ex) {
  if (ex && ex.deezer != null && ix.ext.artist.has('deezer:' + ex.deezer)) return { id: ix.ext.artist.get('deezer:' + ex.deezer), via: 'external' };
  if (ex && ex.musicbrainz && ix.ext.artist.has('musicbrainz:' + ex.musicbrainz)) return { id: ix.ext.artist.get('musicbrainz:' + ex.musicbrainz), via: 'external' };
  if (rec.mbid) {
    if (ix.ext.artist.has('musicbrainz:' + rec.mbid)) return { id: ix.ext.artist.get('musicbrainz:' + rec.mbid), via: 'external' };
    if (ix.artistByMbid.has(rec.mbid)) return { id: ix.artistByMbid.get(rec.mbid), via: 'mbid' };
  }
  const k = artistDedupKey(rec.name);
  if (k) {
    if (ix.artistByKey.has(k)) return { id: ix.artistByKey.get(k), via: 'key' };
    if (ix.artistEquivKey.has(k)) return { id: ix.artistEquivKey.get(k), via: 'key' };
    if (ix.artistAliasKey.has(k)) return { id: ix.artistAliasKey.get(k), via: 'alias' };
  }
  return null;
}

/* Find an existing album for a known artist.  Order: external ids → mbid/upc →
 * normalised key → fuzzy title match. */
function findAlbum(ix, artistId, rec, ex) {
  /* a registry row can outlive its album (e.g. empty-album pruning): only trust
     hits that still resolve to a row */
  const byExt = (key) => {
    if (!ix.ext.album.has(key)) return null;
    const id = ix.ext.album.get(key);
    const row = albumRow(id);
    if (!row) { ix.ext.album.delete(key); return null; }
    return { row, via: 'external' };
  };
  if (ex && ex.deezer != null) { const h = byExt('deezer:' + ex.deezer); if (h) return h; }
  if (ex && ex.musicbrainz) { const h = byExt('musicbrainz:' + ex.musicbrainz); if (h) return h; }
  if (ex && ex.spotify) { const h = byExt('spotify:' + ex.spotify); if (h) return h; }
  if (ex && ex.itunes) { const h = byExt('itunes:' + ex.itunes); if (h) return h; }
  if (rec.mbid) {
    const h = byExt('musicbrainz:' + rec.mbid); if (h) return h;
    if (ix.albumByMbid.has(rec.mbid)) return { row: ix.albumByMbid.get(rec.mbid), via: 'mbid' };
  }
  if (rec.upc) {
    const u = String(rec.upc);
    const h = byExt('upc:' + u); if (h) return h;
    if (ix.albumByUpc.has(u)) return { row: ix.albumByUpc.get(u), via: 'upc' };
  }
  const k = dedup.key(rec.title);
  const list = ix.albumByKey.get(artistId + ':' + k) || [];
  if (list.length) {
    const same = list.find((r) => dedup.hasPlus(rec.title) === dedup.hasPlus(r.title));
    if (same) return { row: same, via: 'key' };
  }
  /* fuzzy: same artist, same token set after folding ("Running to the Sea
     Remixes (Remixes)" vs "Running To The Sea (Remixes)").  Numbers and roman
     numerals are compared, so Vol. 1/Vol. 2 or Kick ii/Kick iii never merge;
     editions ("Deluxe", "Live", "Expanded") stay as separate releases. */
  if (String(rec.title || '').length >= 6) {
    for (const r of ix.albumByArtist.get(artistId) || []) {
      if (dedup.hasPlus(rec.title) !== dedup.hasPlus(r.title)) continue;
      if (dedup.sameTokens(rec.title, r.title)) return { row: r, via: 'fuzzy' };
    }
  }
  return null;
}

function albumRow(id) {
  return STMT.albumById.get(id);
}

/* Find an existing song.  Order: external ids → mbid/isrc → album+key →
 * same-artist+key.
 *
 * `siblings` is the set of song keys already seen on the same album during
 * this import run (protects against duplicate tracks inside one tracklist, and
 * against `ix.songByAlbumKey` being stale for rows inserted earlier in the
 * same transaction). */
function findSong(ix, artistId, albumId, rec, ex, siblings) {
  /* Same track on another album is a legitimate second appearance (single,
     compilation, live album) — the site's album tracklists depend on that.
     So a duplicate song means: the same title on the SAME album (or an
     unattached song with the same artist+title), or an identifier match that
     points at a row on this album. */
  const onAlbum = (row) => row && (row.album_id == null || albumId == null || row.album_id === albumId);
  /* An identifier that points at a recording on ANOTHER release does not mean
     this album is done: the album may already have its own appearance row.
     Remember the foreign hit (so a genuinely new appearance won't duplicate
     unique columns) and keep looking for a row on this album. */
  let foreignHit = false;

  for (const [source, val] of [['deezer', ex && ex.deezer], ['musicbrainz', ex && ex.musicbrainz], ['isrc', ex && ex.isrc]]) {
    if (val == null || val === '') continue;
    const mapped = ix.ext.song.get(source + ':' + val);
    if (mapped != null) {
      const r = songRow(mapped);
      if (r) {
        if (onAlbum(r)) return { row: r, via: 'external' };
        foreignHit = true;
      }
    }
  }
  if (rec.mbid) {
    const r = ix.songByMbid.get(rec.mbid);
    if (r) { if (onAlbum(r)) return { row: r, via: 'mbid' }; foreignHit = true; }
  }
  if (rec.isrc) {
    const r = ix.songByIsrc.get(rec.isrc);
    if (r) { if (onAlbum(r)) return { row: r, via: 'isrc' }; foreignHit = true; }
  }
  const k = dedup.key(rec.title);
  if (!k) return foreignHit ? { row: null, foreign: true } : null;
  const durOk = (row) => {
    const d1 = num(rec.duration), d2 = num(row && row.duration);
    return d1 == null || d2 == null || Math.abs(d1 - d2) <= 3;
  };
  if (albumId != null) {
    const ak = albumId + ':' + k;
    if (siblings && siblings.has(ak)) return { row: null, duplicateSlot: true };
    if (ix.songByAlbumKey.has(ak)) {
      const row = songRow(ix.songByAlbumKey.get(ak));
      if (durOk(row)) return { row, via: 'key' };
      return null; /* same title, different length on the same album: a real alternate track */
    }
    /* fall back to the database for rows inserted earlier in this transaction */
    const dbRow = STMT.songByAlbumSlug.get(albumId, slugify(rec.title));
    if (dbRow) return { row: dbRow, via: 'key' };
    if (foreignHit) return { row: null, foreign: true };
    return null;
  }
  /* unattached song: same artist + title anywhere */
  const list = ix.songByArtistKey.get(artistId + ':' + k);
  if (list && list.length) {
    const loose = list.find((r) => r.album_id == null) || list[0];
    return { row: loose, via: 'key' };
  }
  return null;
}

function songRow(id) {
  return STMT.songById.get(id);
}

/* ---------- import ---------- */

function run(opts = {}) {
  const log = opts.log || console.log;
  const t0 = Date.now();
  bindStmts();
  /* make sure schema additions exist on databases created by older versions */
  require('../app/lib/db');

  log('import: reading catalog from', CAT);
  const baseArtists = nd('artists.jsonl');
  const baseAlbums = nd('albums.jsonl');
  const enrichRows = nd('enrich.jsonl');
  const enrich = new Map(enrichRows.map((e) => [String(e.id), e]));

  /* Multi-source records from the expansion pipeline (any provider).  These
   * use the same record shape plus an `ext` map of external identifiers. */
  /* chunks live directly in expansion/ (artists-*.jsonl.gz etc.); older layouts
     used per-kind subdirectories, so read both. */
  const extArtists = [...ndDir(EXPANSION, 'artists'), ...ndDir(path.join(EXPANSION, 'artists'))];
  const extAlbums = [...ndDir(EXPANSION, 'albums'), ...ndDir(path.join(EXPANSION, 'albums'))];
  const extEnrich = [...ndDir(EXPANSION, 'enrich'), ...ndDir(path.join(EXPANSION, 'enrich'))];
  const extEnrichByName = new Map();
  for (const e of extEnrich) {
    if (e && e.name) extEnrichByName.set(artistDedupKey(e.name), e);
  }
  log('import: expansion enrich records', extEnrich.length);
  /* Artists discovered by expansion only earn a catalog row when at least one
     album with tracks came with them (an empty artist page with no albums is
     discovery noise, e.g. MusicBrainz country browsing). */
  const extAlbumArtistKeys = new Set();
  for (const al of extAlbums) {
    const raw = al.raw || al;
    if (!raw || !Array.isArray(raw.tracks) || raw.tracks.length === 0) continue;
    if (raw.artist_name) extAlbumArtistKeys.add('n:' + fold(raw.artist_name));
    if (raw.ext && raw.ext.artist_deezer) extAlbumArtistKeys.add('d:' + raw.ext.artist_deezer);
    if (raw.ext && raw.ext.artist_musicbrainz) extAlbumArtistKeys.add('m:' + raw.ext.artist_musicbrainz);
    if (raw.artist_id != null) extAlbumArtistKeys.add('nid:' + raw.artist_id);
  }
  const extArtistHasAlbums = (a) => {
    if (a.ext && a.ext.deezer && extAlbumArtistKeys.has('d:' + a.ext.deezer)) return true;
    if (a.ext && a.ext.musicbrainz && extAlbumArtistKeys.has('m:' + a.ext.musicbrainz)) return true;
    return extAlbumArtistKeys.has('n:' + fold(a.name));
  };
  log('import: expansion artists with albums', extArtists.filter(extArtistHasAlbums).length, '/', extArtists.length);

  log('import: artists loaded', baseArtists.length, '+ expansion', extArtists.length);
  log('import: albums loaded', baseAlbums.length, '+ expansion', extAlbums.length);
  log('import: enrichment records', enrich.size);

  const c = counters();
  const ix = buildIndex();

  const insArtist = db.prepare(`INSERT INTO artists (id, mbid, name, sort_name, slug, remote_picture, picture, wiki_image,
      bio, description, wikipedia, country, area, formed, artist_type, genres, fans, albums_n, source)
    VALUES (@id, @mbid, @name, @sort_name, @slug, @remote_picture, @picture, @wiki_image,
      @bio, @description, @wikipedia, @country, @area, @formed, @artist_type, @genres, @fans, @albums_n, @source)`);
  const enrichArtist = db.prepare(`UPDATE artists SET
      mbid = COALESCE(mbid, @mbid),
      remote_picture = COALESCE(remote_picture, @remote_picture),
      wiki_image = COALESCE(wiki_image, @wiki_image),
      bio = COALESCE(NULLIF(bio,''), @bio),
      description = COALESCE(NULLIF(description,''), @description),
      wikipedia = COALESCE(NULLIF(wikipedia,''), @wikipedia),
      country = COALESCE(NULLIF(country,''), @country),
      area = COALESCE(NULLIF(area,''), @area),
      formed = COALESCE(NULLIF(formed,''), @formed),
      artist_type = COALESCE(NULLIF(artist_type,''), @artist_type),
      genres = CASE WHEN (genres IS NULL OR genres = '[]') AND @genres <> '[]' THEN @genres ELSE genres END,
      fans = MAX(fans, @fans),
      albums_n = MAX(albums_n, @albums_n)
    WHERE id = @id`);

  const insAlbum = db.prepare(`INSERT INTO albums (id, mbid, title, slug, artist_id, remote_cover, cover, release_date, year,
      album_type, label, nb_tracks, duration, genres, fans, upc)
    VALUES (@id, @mbid, @title, @slug, @artist_id, @remote_cover, @cover, @release_date, @year,
      @album_type, @label, @nb_tracks, @duration, @genres, @fans, @upc)`);
  const enrichAlbum = db.prepare(`UPDATE albums SET
      mbid = COALESCE(mbid, @mbid),
      remote_cover = COALESCE(remote_cover, @remote_cover),
      release_date = COALESCE(NULLIF(release_date,''), @release_date),
      year = COALESCE(year, @year),
      album_type = COALESCE(NULLIF(album_type,''), @album_type),
      label = COALESCE(NULLIF(label,''), @label),
      nb_tracks = MAX(nb_tracks, @nb_tracks),
      duration = MAX(duration, @duration),
      genres = CASE WHEN (genres IS NULL OR genres = '[]') AND @genres <> '[]' THEN @genres ELSE genres END,
      fans = MAX(fans, @fans),
      upc = COALESCE(NULLIF(upc,''), @upc)
    WHERE id = @id`);

  const insSong = db.prepare(`INSERT INTO songs (id, mbid, title, slug, artist_id, album_id, track_no, disc_no, duration, genres, isrc, popularity)
    VALUES (@id, @mbid, @title, @slug, @artist_id, @album_id, @track_no, @disc_no, @duration, @genres, @isrc, @popularity)`);
  const enrichSong = db.prepare(`UPDATE songs SET
      mbid = COALESCE(mbid, @mbid),
      isrc = COALESCE(NULLIF(isrc,''), @isrc),
      duration = COALESCE(duration, @duration),
      track_no = COALESCE(track_no, @track_no),
      disc_no = COALESCE(disc_no, @disc_no),
      genres = CASE WHEN (genres IS NULL OR genres = '[]') AND @genres <> '[]' THEN @genres ELSE genres END,
      popularity = MAX(popularity, @popularity)
    WHERE id = @id`);
  const insSongArtist = db.prepare('INSERT OR IGNORE INTO song_artists (song_id, artist_id, role) VALUES (?,?,?)');
  const artistExistsStmt = db.prepare('SELECT 1 FROM artists WHERE id=?');
  const songRowStmt = db.prepare('SELECT id, artist_id, album_id, title, mbid, isrc FROM songs WHERE id=?');
  const songByAlbumSlugStmt = db.prepare('SELECT id, artist_id, album_id, title, mbid, isrc FROM songs WHERE album_id=? AND slug=? LIMIT 1');
  const insAlbumArtist = db.prepare('INSERT OR IGNORE INTO album_artists (album_id, artist_id, role) VALUES (?,?,?)');

  /* New synthetic ids for records that came from a source whose ids are not
     unique in our id space (iTunes, MusicBrainz releases, …).  Deezer rows
     keep their Deezer id, which is what the base catalog uses. */
  const ID_FLOOR = { artist: 2_000_000_000, album: 2_000_000_000, song: 5_000_000_000 };
  const nextId = {
    artist: Math.max(ID_FLOOR.artist, db.prepare('SELECT COALESCE(MAX(id),0) m FROM artists').get().m + 1),
    album: Math.max(ID_FLOOR.album, db.prepare('SELECT COALESCE(MAX(id),0) m FROM albums').get().m + 1),
    song: Math.max(ID_FLOOR.song, db.prepare('SELECT COALESCE(MAX(id),0) m FROM songs').get().m + 1),
  };
  /* ids used by existing rows must never be reused */
  const usedIds = {
    artist: new Set(db.prepare('SELECT id FROM artists').all().map((r) => r.id)),
    album: new Set(db.prepare('SELECT id FROM albums').all().map((r) => r.id)),
    song: new Set(db.prepare('SELECT id FROM songs').all().map((r) => r.id)),
  };
  function allocId(kind, preferred) {
    if (preferred != null && Number.isFinite(Number(preferred)) && !usedIds[kind].has(Number(preferred))) {
      usedIds[kind].add(Number(preferred));
      return Number(preferred);
    }
    while (usedIds[kind].has(nextId[kind])) nextId[kind]++;
    const id = nextId[kind]++;
    usedIds[kind].add(id);
    return id;
  }

  /* Slug uniqueness helpers (artist slug is globally unique; album slug is
     unique per artist; song slugs are display-only and may repeat). */
  const artistSlug = db.prepare('SELECT id FROM artists WHERE slug=?');
  const uniqueArtistSlug = (base, id) => {
    let s = base || 'artist';
    let n = 1;
    for (;;) {
      const r = artistSlug.get(s);
      if (!r || r.id === id) return s;
      s = `${base}-${++n}`;
    }
  };
  const albumSlugStmt = db.prepare('SELECT id FROM albums WHERE artist_id=? AND slug=?');
  const uniqueAlbumSlug = (artistId, base, id) => {
    let s = base || 'release';
    let n = 1;
    for (;;) {
      const r = albumSlugStmt.get(artistId, s);
      if (!r || r.id === id) return s;
      s = `${base}-${++n}`;
    }
  };

  /* map from raw source id → db id (artists) */
  const artistIdMap = new Map();
  const albumIdMap = new Map();
  const seenSongSiblings = new Map(); // albumId → Set(key)

  const tx = db.transaction(() => {
    /* ---------- artists ---------- */
    const allArtists = [
      ...baseArtists.map((a) => ({ raw: a, ex: { deezer: a.id }, isBase: true })),
      ...extArtists,
    ];
    for (const item of allArtists) {
      const a = item.raw || item;
      const ex = item.ex || a.ext || {};
      if (!a || !a.name) continue;
      /* container/placeholder names and fuzzy search neighbours are never
         real artists: skip them so a repair pass stays repaired */
      if (!item.isBase && isRejectedExpansionArtist(a)) { c.artists.skipped++; continue; }
      c.sourceRecords.artists++;
      const eBase = enrich.get(String(a.id)) || {};
      const eExtRaw = item.isBase ? {} : (extEnrichByName.get(artistDedupKey(a.name)) || {});
      /* an enrichment record whose Wikipedia text is a disambiguation page or an
         unrelated concept ("Sabah" = Malaysian state, "Warda" = disambig) has a
         MusicBrainz id that is not a music artist — drop it entirely */
      const eExt = isJunkBio({ description: eExtRaw.description, bio: eExtRaw.bio })
        ? { ...eExtRaw, mbid: null, bio: null, description: null, wikipedia: null, wiki: null }
        : eExtRaw;
      const e = {
        ...eExt,
        mbid: eBase.mbid || eExt.mbid || a.mbid || null,
        genres: (Array.isArray(eBase.genres) && eBase.genres.length) ? eBase.genres : (Array.isArray(eExt.genres) ? eExt.genres : []),
        bio: eBase.bio || eExt.bio || null,
        wiki_image: eBase.wiki_image || eExt.wiki || eExt.wiki_image || null,
        wikipedia: eBase.wikipedia || eExt.wikipedia || null,
        description: eBase.description || eExt.description || null,
        area: eBase.area || eExt.area || a.area || null,
        begin: eBase.begin || eExt.begin || a.begin || null,
        type: eBase.type || eExt.type || a.mbType || a.artist_type || null,
      };
      const country = a.country || eExt.country || null;
      const genresArr = Array.isArray(e.genres) && e.genres.length ? e.genres : (Array.isArray(a.genres) ? a.genres : []);
      const genres = JSON.stringify(genresArr);
      const _clean = cleanBio(e.bio || a.bio, e.description || a.description);
      _clean.junk = !_clean.bio && !_clean.description && !!(e.bio || a.bio || e.description || a.description);
      const payload = {
        mbid: str(a.mbid || e.mbid), name: a.name, sort_name: a.sort_name || a.name,
        remote_picture: str(a.picture || a.remote_picture || e.wiki_image || null),
        wiki_image: str(e.wiki_image), bio: str(_clean.bio || (a.bio && !_clean.junk ? a.bio : null)), description: str(_clean.description),
        wikipedia: str(e.wikipedia || a.wikipedia), country: str(country),
        area: str(e.area || a.area), formed: str(e.begin || a.formed),
        artist_type: str(e.type || a.artist_type), genres,
        fans: Number(a.fans) || 0, albums_n: Number(a.albums || a.albums_n) || 0,
        source: a.source || (ex.deezer ? 'deezer' : 'catalog'),
      };
      const hit = findArtist(ix, payload, ex);
      /* a brand-new expansion artist only earns a catalog row when at least one
         album with tracks came with it; existing artists are still enriched
         (aliases, identifiers) even when this run brought no albums */
      if (!hit && !item.isBase && !extArtistHasAlbums(a)) { c.artists.skipped++; continue; }
      if (hit) {
        const atRow = db.prepare('SELECT id, name, slug, mbid, remote_picture, wiki_image, bio, description, wikipedia, country, area, formed, artist_type, genres, fans, albums_n FROM artists WHERE id=?').get(hit.id);
        const before = JSON.stringify(atRow);
        enrichArtist.run({
          id: hit.id, mbid: payload.mbid, remote_picture: payload.remote_picture, wiki_image: payload.wiki_image,
          bio: payload.bio, description: payload.description, wikipedia: payload.wikipedia,
          country: payload.country, area: payload.area, formed: payload.formed,
          artist_type: payload.artist_type, genres: payload.genres, fans: payload.fans, albums_n: payload.albums_n,
        });
        const after = db.prepare('SELECT id, name, slug, mbid, remote_picture, wiki_image, bio, description, wikipedia, country, area, formed, artist_type, genres, fans, albums_n FROM artists WHERE id=?').get(hit.id);
        if (JSON.stringify(after) !== before) c.artists.enriched++; else c.artists.skipped++;
        if (hit.via === 'external') c.duplicates.external++; else if (hit.via === 'key' || hit.via === 'alias') c.duplicates.key++; else if (hit.via === 'fuzzy') c.duplicates.fuzzy++;
        if (a.id != null) artistIdMap.set(String(a.id), hit.id);
        if (ex.deezer != null) artistIdMap.set('dz:' + ex.deezer, hit.id);
        /* an alternate script/spelling that resolved to this artist becomes an
           alias so both forms stay searchable and shown */
        if (a.name && fold(a.name) !== fold(atRow.name)) {
          db.prepare('INSERT OR IGNORE INTO aliases (entity_type, entity_id, alias, norm, source) VALUES (?,?,?,?,?)').run('artist', hit.id, String(a.name), fold(a.name), 'import');
        }
        if (Array.isArray(eExt.aliases)) for (const al of eExt.aliases) db.prepare('INSERT OR IGNORE INTO aliases(entity_type, entity_id, alias, norm, source) VALUES (?,?,?,?,?)').run('artist', hit.id, String(al), fold(al), 'musicbrainz');
        dedup.registerAll(db, 'artist', hit.id, { musicbrainz: payload.mbid, spotify: ex.spotify, itunes: ex.itunes, itunes_artist: ex.itunes_artist, anghami: ex.anghami, wikidata: ex.wikidata });
        for (const kk of ['deezer', 'musicbrainz', 'spotify', 'itunes', 'anghami']) if (ex[kk]) ix.ext.artist.set(kk + ':' + ex[kk], hit.id);
        if (payload.mbid) ix.artistByMbid.set(payload.mbid, hit.id);
        ix.artistByKey.set(artistDedupKey(atRow.name), hit.id);
        registerEquiv(ix, atRow.name, hit.id);
        continue;
      }
      const preferred = ex.deezer != null ? ex.deezer : (item.isBase ? a.id : null);
      const id = allocId('artist', preferred);
      const slug = uniqueArtistSlug(slugify(payload.name) || String(id), id);
      insArtist.run({
        id, mbid: payload.mbid, name: payload.name, sort_name: payload.sort_name, slug,
        remote_picture: payload.remote_picture, picture: payload.remote_picture,
        wiki_image: payload.wiki_image, bio: payload.bio, description: payload.description,
        wikipedia: payload.wikipedia, country: payload.country, area: payload.area,
        formed: payload.formed, artist_type: payload.artist_type, genres: payload.genres,
        fans: payload.fans, albums_n: payload.albums_n, source: payload.source,
      });
      c.artists.inserted++;
      if (a.id != null) artistIdMap.set(String(a.id), id);
      if (ex.deezer != null) artistIdMap.set('dz:' + ex.deezer, id);
      if (Array.isArray(eExt.aliases)) for (const al of eExt.aliases) db.prepare('INSERT OR IGNORE INTO aliases(entity_type, entity_id, alias, norm, source) VALUES (?,?,?,?,?)').run('artist', id, String(al), fold(al), 'musicbrainz');
      dedup.registerAll(db, 'artist', id, { musicbrainz: payload.mbid, spotify: ex.spotify, itunes: ex.itunes, itunes_artist: ex.itunes_artist, anghami: ex.anghami, wikidata: ex.wikidata });
      ix.artistByKey.set(artistDedupKey(payload.name), id);
      registerEquiv(ix, payload.name, id);
      if (payload.mbid) ix.artistByMbid.set(payload.mbid, id);
      for (const kk of ['deezer', 'musicbrainz', 'spotify', 'itunes', 'anghami']) if (ex[kk]) ix.ext.artist.set(kk + ':' + ex[kk], id);
    }
    log('artists:', c.sourceRecords.artists, 'records →', c.artists.inserted, 'new,', c.artists.enriched, 'enriched,', c.artists.skipped, 'unchanged; total', db.prepare('SELECT COUNT(*) c FROM artists').get().c);

    /* Derive artist genres from their own albums when enrichment has not
       supplied any (values come straight from the catalog). */
    const artistGenres = db.prepare(`SELECT artist_id, genres FROM albums WHERE genres IS NOT NULL AND genres <> '[]'`).all();
    const tally = new Map();
    for (const row of artistGenres) {
      let list = [];
      try { list = JSON.parse(row.genres) || []; } catch (e) { list = []; }
      const bag = tally.get(row.artist_id) || new Map();
      for (const g of list) bag.set(g, (bag.get(g) || 0) + 1);
      tally.set(row.artist_id, bag);
    }
    const setGenres = db.prepare("UPDATE artists SET genres=? WHERE id=? AND (genres IS NULL OR genres = '[]')");
    for (const [artistId, bag] of tally) {
      const top = [...bag.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map((e) => e[0]);
      setGenres.run(JSON.stringify(top), artistId);
    }

    /* fill any artwork gaps left by earlier runs */
    db.prepare('UPDATE artists SET picture = remote_picture WHERE picture IS NULL AND remote_picture IS NOT NULL').run();
    db.prepare('UPDATE albums SET cover = remote_cover WHERE cover IS NULL AND remote_cover IS NOT NULL').run();

    /* ---------- albums + songs ---------- */
    const allAlbums = [
      ...baseAlbums.map((al) => ({ raw: al, ex: { deezer: al.id }, isBase: true })),
      ...extAlbums.map((al) => ({ raw: al.raw || al, ex: al.ext || (al.raw || al).ext || {}, isBase: !!(al.raw || al).ext && !!(al.raw || al).ext.deezer })),
    ];

    let albumInserted = 0, albumEnriched = 0, albumSkipped = 0;
    let songInserted = 0, songEnriched = 0, songSkipped = 0;
    let albumByIdCache = new Map();
    const ALBUM_SEL = 'SELECT id, title, artist_id, mbid, upc, release_date, year, album_type, label, cover, remote_cover, genres, fans, nb_tracks, duration FROM albums WHERE id=?';
    const SONG_SEL = 'SELECT id, mbid, title, isrc, duration, track_no, disc_no, genres, popularity FROM songs WHERE id=?';
    const albumSelStmt = db.prepare(ALBUM_SEL);
    const songSelStmt = db.prepare(SONG_SEL);

    for (const item of allAlbums) {
      const al = item.raw;
      const ex = item.ex || {};
      if (!al || !al.title) continue;
      /* An album without a tracklist is an empty shell (e.g. a MusicBrainz
         release-group fetched before tracks were available): the catalog
         only stores releases with real tracks. */
      if (!item.isBase && (!Array.isArray(al.tracks) || al.tracks.length === 0)) { c.albums.skipped++; continue; }
      c.sourceRecords.albums++;

      /* resolve artist: expansion records carry artist_name (+ ext.artist_deezer) */
      let artistId = null;
      if (al.artist_id != null && artistIdMap.has(String(al.artist_id))) artistId = artistIdMap.get(String(al.artist_id));
      if (artistId == null && ex.artist_deezer != null && artistIdMap.has('dz:' + ex.artist_deezer)) artistId = artistIdMap.get('dz:' + ex.artist_deezer);
      if (artistId == null && ex.artist_deezer != null && ix.ext.artist.has('deezer:' + ex.artist_deezer)) artistId = ix.ext.artist.get('deezer:' + ex.artist_deezer);
      if (artistId == null && ex.musicbrainz_artist && ix.artistByMbid.has(ex.musicbrainz_artist)) artistId = ix.artistByMbid.get(ex.musicbrainz_artist);
      if (artistId == null && ex.artist_musicbrainz && ix.artistByMbid.has(ex.artist_musicbrainz)) artistId = ix.artistByMbid.get(ex.artist_musicbrainz);
      if (artistId == null && al.artist_name) artistId = ix.artistByKey.get(artistDedupKey(al.artist_name));
      if (artistId == null && al.artist_id != null) {
        const r = db.prepare('SELECT id FROM artists WHERE id=?').get(al.artist_id);
        if (r) artistId = r.id;
      }
      if (artistId == null) { c.albums.skipped++; continue; }
      const artistExists = artistExistsStmt.get(artistId);
      if (!artistExists) { c.albums.skipped++; continue; }

      const year = al.release_date ? (Number(String(al.release_date).slice(0, 4)) || null) : (num(al.year) || null);
      const genres = JSON.stringify(al.genres || []);
      const cover = str(al.cover || al.cover_med || al.remote_cover || null);
      const payload = {
        mbid: str(al.mbid), title: al.title,
        remote_cover: cover, cover,
        release_date: str(al.release_date), year,
        album_type: al.type || al.album_type || 'album', label: str(al.label),
        nb_tracks: Number(al.tracks_n || (al.tracks ? al.tracks.length : 0)) || 0,
        duration: Number(al.duration) || 0, genres, fans: Number(al.fans) || 0,
        upc: str(al.upc),
      };

      const hit = findAlbum(ix, artistId, payload, ex);
      let albumId;
      if (hit) {
        albumId = hit.row.id;
        const before = JSON.stringify(albumSelStmt.get(albumId));
        enrichAlbum.run({
          id: albumId, mbid: payload.mbid, remote_cover: payload.remote_cover,
          release_date: payload.release_date, year, album_type: payload.album_type,
          label: payload.label, nb_tracks: payload.nb_tracks, duration: payload.duration,
          genres, fans: payload.fans, upc: payload.upc,
        });
        const after = JSON.stringify(albumSelStmt.get(albumId));
        if (after !== before) { albumEnriched++; c.albums.enriched++; } else { albumSkipped++; c.albums.skipped++; }
        if (hit.via === 'external') c.duplicates.external++; else if (hit.via === 'upc' || hit.via === 'mbid') c.duplicates.external++; else if (hit.via === 'key') c.duplicates.key++; else if (hit.via === 'fuzzy') c.duplicates.fuzzy++;
        dedup.registerAll(db, 'album', albumId, { deezer: ex.deezer != null && Number(ex.deezer) !== Number(albumId) ? ex.deezer : undefined, musicbrainz: payload.mbid, spotify: ex.spotify, itunes: ex.itunes, anghami: ex.anghami, upc: payload.upc, wikidata: ex.wikidata });
        for (const kk of ['deezer', 'musicbrainz', 'spotify', 'itunes', 'anghami']) if (ex[kk]) ix.ext.album.set(kk + ':' + ex[kk], albumId);
        if (payload.mbid) ix.albumByMbid.set(payload.mbid, albumRow(albumId));
        if (payload.upc) ix.albumByUpc.set(payload.upc, albumRow(albumId));
      } else {
        const preferred = ex.deezer != null ? ex.deezer : (item.isBase ? al.id : null);
        albumId = allocId('album', preferred);
        const slug = uniqueAlbumSlug(artistId, slugify(al.title) || String(albumId), albumId);
        insAlbum.run({
          id: albumId, mbid: payload.mbid, title: payload.title, slug, artist_id: artistId,
          remote_cover: payload.remote_cover, cover: payload.cover,
          release_date: payload.release_date, year, album_type: payload.album_type,
          label: payload.label, nb_tracks: payload.nb_tracks, duration: payload.duration,
          genres, fans: payload.fans, upc: payload.upc,
        });
        albumInserted++; c.albums.inserted++;
        ix.albumByKey.set(artistId + ':' + dedup.key(al.title), [albumRow(albumId)]);
        if (!ix.albumByArtist.has(artistId)) ix.albumByArtist.set(artistId, []);
        ix.albumByArtist.get(artistId).push(albumRow(albumId));
        dedup.registerAll(db, 'album', albumId, { deezer: ex.deezer != null && Number(ex.deezer) !== Number(albumId) ? ex.deezer : undefined, musicbrainz: payload.mbid, spotify: ex.spotify, itunes: ex.itunes, anghami: ex.anghami, upc: payload.upc, wikidata: ex.wikidata });
        for (const kk of ['deezer', 'musicbrainz', 'spotify', 'itunes', 'anghami']) if (ex[kk]) ix.ext.album.set(kk + ':' + ex[kk], albumId);
        if (payload.mbid) ix.albumByMbid.set(payload.mbid, albumRow(albumId));
        if (payload.upc) ix.albumByUpc.set(payload.upc, albumRow(albumId));
      }
      if (al.id != null) albumIdMap.set(String(al.id), albumId);
      insAlbumArtist.run(albumId, artistId, 'main');
      if (ex.artist_deezer != null && Number(ex.artist_deezer) !== artistId && ix.ext.artist.has('deezer:' + ex.artist_deezer)) {
        insAlbumArtist.run(albumId, ix.ext.artist.get('deezer:' + ex.artist_deezer), 'featured');
      }

      /* tracks */
      let sib = seenSongSiblings.get(albumId);
      if (!sib) { sib = new Set(); seenSongSiblings.set(albumId, sib); }
      const albumGenres = genres;
      const tracks = Array.isArray(al.tracks) ? al.tracks : [];
      tracks.forEach((t, idx) => {
        if (!t || !t.title) return;
        c.sourceRecords.songs++;
        const disc = Number(t.disk || t.disc_no || 1) || 1;
        const pos = Number(t.position || t.track_no) || (idx + 1);
        const sPayload = {
          mbid: str(t.mbid), title: t.title,
          duration: num(t.duration), genres: albumGenres,
          isrc: str(t.isrc), popularity: Number(t.rank || t.popularity) || 0,
        };
        const te = t.ext || {};
        const sEx = { deezer: t.id != null ? t.id : te.deezer, musicbrainz: sPayload.mbid || te.musicbrainz, isrc: sPayload.isrc || te.isrc,
          spotify: t.spotify || te.spotify, itunes: t.itunes || te.itunes, anghami: t.anghami || te.anghami };
        const sh = findSong(ix, artistId, albumId, sPayload, sEx, sib);
        const skey = albumId + ':' + dedup.key(t.title);
        if (sh && (sh.foreign || sh.duplicateSlot)) {
          /* same recording already exists on another release (identifier match):
             this album still needs its own track row, but reusing the other
             row would blank out the tracklist, so insert a fresh appearance. */
          if (sh.duplicateSlot) { songSkipped++; c.songs.skipped++; return; }
          sh.row = null;
        }
        if (sh && sh.row) {
          const before = JSON.stringify(songSelStmt.get(sh.row.id));
          enrichSong.run({ id: sh.row.id, mbid: sPayload.mbid, isrc: sPayload.isrc, duration: sPayload.duration,
            track_no: pos, disc_no: disc, genres: sPayload.genres, popularity: sPayload.popularity });
          const after = JSON.stringify(songSelStmt.get(sh.row.id));
          if (after !== before) { songEnriched++; c.songs.enriched++; } else { songSkipped++; c.songs.skipped++; }
          if (sh.via === 'external') c.duplicates.external++; else if (sh.via === 'mbid' || sh.via === 'isrc') c.duplicates.external++; else if (sh.via === 'key') c.duplicates.key++;
          sib.add(skey);
          dedup.registerAll(db, 'song', sh.row.id, songExtToRegister(sEx, sh.row.id));
          /* ensure the song is linked to this album when it was matched only by
             artist+title and currently sits on a different/no album */
          if (sh.row.album_id == null) db.prepare('UPDATE songs SET album_id=? WHERE id=?').run(albumId, sh.row.id);
          if (sh.row.artist_id !== artistId) insSongArtist.run(sh.row.id, artistId, 'featured');
          return;
        }
        if (sib.has(skey)) {
          /* An identical title twice on one album is kept only when it is a
             genuinely different recording (different length), like hidden
             bonus tracks; otherwise it is a duplicate row. */
          const prev = db.prepare('SELECT duration FROM songs WHERE album_id=? AND slug=? LIMIT 1').get(albumId, slugify(t.title));
          const sameDur = prev && num(prev.duration) != null && num(t.duration) != null && Math.abs(num(prev.duration) - num(t.duration)) <= 3;
          if (sameDur || !prev) { songSkipped++; c.songs.skipped++; return; }
        }
        let sid = allocId('song', sEx.deezer != null ? sEx.deezer : null);
        /* An appearance row on a second release references the same recording:
           keep the identifiers in the registry only, never duplicate the unique
           isrc/mbid columns (the existing row owns them). */
        const takeIsrc = sh && sh.foreign ? null : sPayload.isrc;
        const takeMbid = sh && sh.foreign ? null : sPayload.mbid;
        insSong.run({
          id: sid, mbid: takeMbid, title: sPayload.title,
          slug: slugify(sPayload.title) || String(sid),
          artist_id: artistId, album_id: albumId, track_no: pos, disc_no: disc,
          duration: sPayload.duration, genres: sPayload.genres, isrc: takeIsrc,
          popularity: sPayload.popularity,
        });
        songInserted++; c.songs.inserted++;
        sib.add(skey);
        if (!ix.songByAlbumKey.has(skey)) ix.songByAlbumKey.set(skey, sid);
        const ark = artistId + ':' + dedup.key(t.title);
        if (!ix.songByArtistKey.has(ark)) ix.songByArtistKey.set(ark, []);
        ix.songByArtistKey.get(ark).push(songRow(sid));
        dedup.registerAll(db, 'song', sid, songExtToRegister(sEx, sid));
        if (sEx.musicbrainz) ix.songByMbid.set(sEx.musicbrainz, songRow(sid));
        if (sEx.isrc) ix.songByIsrc.set(sEx.isrc, songRow(sid));
        for (const kk of ['deezer', 'musicbrainz', 'isrc', 'spotify', 'itunes', 'anghami']) if (sEx[kk] != null) ix.ext.song.set(kk + ':' + sEx[kk], sid);
        if (t.artist) {
          const guest = ix.artistByKey.get(artistDedupKey(t.artist));
          if (guest && guest !== artistId) insSongArtist.run(sid, guest, 'featured');
        }
      });
    }
    log('albums:', c.sourceRecords.albums, 'records →', albumInserted, 'new,', albumEnriched, 'enriched,', albumSkipped, 'unchanged; total', db.prepare('SELECT COUNT(*) c FROM albums').get().c);
    log('songs:', c.sourceRecords.songs, 'records →', songInserted, 'new,', songEnriched, 'enriched,', songSkipped, 'unchanged; total', db.prepare('SELECT COUNT(*) c FROM songs').get().c);

    /* ---------- genres ----------
       Raw source tags are noisy ("Indie Rock/Rock Pop", "Films/Games"), so they
       are mapped onto one canonical genre vocabulary. Nothing is invented: each
       canonical genre is only created when at least one catalog item matches. */
    const genreSet = new Map();
    const add = (g) => { const name = canonicalGenre(g); if (!name) return; const s = slugify(name); if (!genreSet.has(s)) genreSet.set(s, name); };
    for (const row of db.prepare('SELECT genres FROM albums WHERE genres IS NOT NULL').all()) {
      try { JSON.parse(row.genres).forEach(add); } catch (e) {}
    }
    for (const row of db.prepare('SELECT genres FROM artists WHERE genres IS NOT NULL').all()) {
      try { JSON.parse(row.genres).forEach(add); } catch (e) {}
    }
    db.prepare('DELETE FROM genres').run();
    const insGenre = db.prepare('INSERT INTO genres (name, slug) VALUES (?,?)');
    for (const [slug, name] of genreSet) insGenre.run(name, slug);
    log('genres:', genreSet.size);
  });

  try { tx(); } catch (e) { console.error('IMPORT FAILED:', e.message); throw e; }

  /* Search index is rebuilt after the data so every new/renamed item is
     immediately findable.  Skipped for unit-style imports with opts.noIndex. */
  let index = null;
  if (!opts.noIndex) {
    try {
      index = require('./search-index').run({ log: opts.indexLog || (() => {}) });
    } catch (e) { log('search index rebuild failed:', e.message); }
  }

  db.pragma('wal_checkpoint(TRUNCATE)');
  const stats = {
    artists: db.prepare('SELECT COUNT(*) c FROM artists').get().c,
    albums: db.prepare('SELECT COUNT(*) c FROM albums').get().c,
    songs: db.prepare('SELECT COUNT(*) c FROM songs').get().c,
    genres: db.prepare('SELECT COUNT(*) c FROM genres').get().c,
  };
  const report = { ...c, totals: stats, index, durationMs: Date.now() - t0 };

  /* persist a compact report for CI logs / admin visibility */
  try {
    fs.writeFileSync(path.join(DATA_DIR, 'import-stats.json'), JSON.stringify(report, null, 2) + '\n');
  } catch (e) {}

  try {
    db.prepare(`INSERT INTO catalog_runs (mode, source, status, inserted, enriched, skipped_duplicates, detail, finished_at)
      VALUES ('import','catalog',?,?,?,?,?,datetime('now'))`).run(
      'ok', sum(c, 'inserted'), sum(c, 'enriched'), c.duplicates.external + c.duplicates.key + c.duplicates.fuzzy,
      JSON.stringify({ totals: stats, duplicates: c.duplicates, durationMs: report.durationMs }));
    /* keep only the last 50 run rows so the DB stays tidy */
    db.prepare("DELETE FROM catalog_runs WHERE id NOT IN (SELECT id FROM catalog_runs ORDER BY id DESC LIMIT 50)").run();
  } catch (e) {}
  log('IMPORT COMPLETE', JSON.stringify(stats));
  log('import report:', JSON.stringify({ inserted: sum(c, 'inserted'), enriched: sum(c, 'enriched'), skipped: sum(c, 'skipped'), dupesPrevented: c.duplicates }));
  return report;
}

/* Persist only identifiers that are not already the row's primary id. */
function songExtToRegister(sEx, rowId) {
  const out = { ...sEx };
  if (out.deezer != null && Number(out.deezer) === Number(rowId)) delete out.deezer;
  return out;
}

function sum(c, field) {
  return (c.artists[field] || 0) + (c.albums[field] || 0) + (c.songs[field] || 0);
}

if (require.main === module) {
  if (process.argv.includes('--report')) {
    const p = path.join(DATA_DIR, 'import-stats.json');
    console.log(fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : 'no report yet');
  } else {
    run();
  }
}
module.exports = { run, slugify, buildIndex, dedup };
