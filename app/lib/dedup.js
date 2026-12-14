'use strict';
/* Duplicate detection + safe upsert helpers shared by every importer.
 *
 * Rules (see scripts/import.js for the full pipeline):
 *   1. External identifiers win: MusicBrainz MBID, Deezer id, Spotify id,
 *      iTunes/Apple Music id, Anghami id, ISRC, UPC/EAN, Wikidata id.  A match
 *      on any identifier means "this is the same record" → enrich, never insert.
 *   2. Normalised keys catch spelling variants that identifiers miss:
 *      title + artist for albums/songs, artist name for artists.  Keys use the
 *      same folding as the search engine (diacritics, transliteration, case,
 *      punctuation) plus title clean-up ("... (Remastered)", "- EP", etc.).
 *   3. Fuzzy similarity catches near-identical titles by the same artist
 *      (e.g. "Sun Giant" vs "Sun Giant EP") when identifiers or keys differ.
 *   4. On a duplicate: fill missing/empty fields on the existing row
 *      (enrich), never overwrite richer existing data, and record the new
 *      external id on the existing row so future imports resolve instantly.
 */
const { fold, withoutArticle } = require('./normalize');

/* Titles often differ only by edition/marketing suffixes.  Strip those for the
 * dedup key while keeping the display title untouched. */
function cleanTitle(title) {
  let t = String(title || '');
  t = t.replace(/\s*[\(\[]\s*(deluxe|expanded|special|anniversary|remaster(ed)?|reissue|bonus|explicit|clean|international|uk|us|jp|mono|stereo|edition|version|ep|single)\b[^\)\]]*[\)\]]/gi, ' ');
  t = t.replace(/\s*-\s*(ep|single|deluxe|remaster(ed)?|live|acoustic|radio edit|album version)\s*$/i, ' ');
  t = t.replace(/\b(feat\.?|ft\.?|featuring)\b.*$/i, ' ');
  t = t.replace(/\s*remaster(ed)?\s*\d*\s*$/i, ' ');
  return t.replace(/\s+/g, ' ').trim();
}

/* Strict normalised key for dedup: folds case, diacritics, punctuation and
 * transliteration, but KEEPS edition words ("Deluxe", "Expanded", "Live").
 * Different editions are distinct releases with their own UPC and must stay
 * separate; the same-title-different-punctuation pairs
 * ("Reflections - Mojave Desert" / "Reflections: Mojave Desert") do collapse
 * because punctuation folds to spaces. */
function key(input) {
  const f = fold(input).replace(/ /g, '');
  if (f) return f;
  /* all-punctuation titles ("?", "!!!!!!!") fold to nothing: fall back to the
     lower-cased raw text so identical punctuation titles still dedupe */
  return 'p:' + String(input || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/* Looser key that also drops edition/feat suffixes.  Used only when BOTH
 * records have no UPC and no external id, to catch sloppy source metadata. */
function looseKey(input) {
  return fold(cleanTitle(input)).replace(/ /g, '');
}

function artistKey(name) {
  const a = withoutArticle(String(name || '').trim());
  return fold(a).replace(/ /g, '');
}

/* True when two titles are the same release written slightly differently:
 * the folded token SEQUENCE is identical ("Filthy Lucre Live" ≡ "Filthy Lucre
 * (Live)", "Ode to J Smith" ≡ "Ode to J. Smith").  Word order, numbers and
 * roman numerals are preserved, so "Music Complete" / "Complete Music",
 * "Vol. 1" / "Vol. 2", "Kick ii" / "KicK iii" and "(Heroes Version)" /
 * "(Villains Version)" all stay separate. */
function sameTokens(a, b) {
  const sig = (t) => {
    const plus = /\+\s*$/.test(String(t || '')) ? ' +' : '';
    return fold(t).split(' ').filter(Boolean).join(' ') + plus;
  };
  const sa = sig(a), sb = sig(b);
  return !!sa && sa === sb;
}

/* "+" at the end of a title marks an expanded edition ("Three +", "CHROMAKOPIA +"),
 * which is a different release from the base album. */
function hasPlus(title) {
  return /\+\s*$/.test(String(title || ''));
}

/* Similarity in [0,1] based on character bigram Jaccard (cheap) with a length
 * sanity check.  Kept for reporting only. */
function similarity(a, b) {
  const x = fold(a).replace(/ /g, ''), y = fold(b).replace(/ /g, '');
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (Math.min(x.length, y.length) < 6) return 0;
  if (x.length > y.length * 1.6 || y.length > x.length * 1.6) return 0;
  const grams = (s) => { const set = new Set(); for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2)); return set; };
  const gx = grams(x), gy = grams(y);
  let inter = 0;
  for (const g of gx) if (gy.has(g)) inter++;
  return (2 * inter) / (gx.size + gy.size);
}

/* ---------- external identifier registry ---------- */
const EXT_COLS = {
  song: 'id, title, artist_id, album_id, mbid, isrc',
  album: 'id, title, artist_id, mbid, upc, release_date, year, album_type, label',
  artist: 'id, name, mbid',
};

function findByExternal(db, entityType, source, ids) {
  const list = Array.isArray(ids) ? ids : [ids];
  for (const ext of list) {
    const id = String(ext == null ? '' : ext).trim();
    if (!id) continue;
    const reg = db.prepare('SELECT entity_type, entity_id FROM external_ids WHERE source=? AND external_id=?').get(source, id);
    if (reg && reg.entity_type === entityType) {
      const row = db.prepare(`SELECT ${EXT_COLS[entityType]} FROM ${entityType === 'artist' ? 'artists' : entityType + 's'} WHERE id=?`).get(reg.entity_id);
      if (row) return row;
      /* stale registry row — remove it */
      db.prepare('DELETE FROM external_ids WHERE source=? AND external_id=?').run(source, id);
    }
    /* Also try the table's native id column when the source matches it */
    if (source === 'deezer') {
      const row = db.prepare(`SELECT ${EXT_COLS[entityType]} FROM ${entityType === 'artist' ? 'artists' : entityType + 's'} WHERE id=?`).get(Number(id) || -1);
      if (row) return row;
    } else if (source === 'musicbrainz' || source === 'mbid') {
      const col = entityType === 'artist' ? 'mbid' : 'mbid';
      const row = db.prepare(`SELECT ${EXT_COLS[entityType]} FROM ${entityType === 'artist' ? 'artists' : entityType + 's'} WHERE ${col}=?`).get(id);
      if (row) return row;
    } else if (source === 'isrc') {
      const row = db.prepare('SELECT id, title, artist_id, album_id, mbid, isrc FROM songs WHERE isrc=?').get(id);
      if (row) return row;
    } else if (source === 'upc') {
      const row = db.prepare('SELECT id, title, artist_id, mbid, upc, release_date, year, album_type, label FROM albums WHERE upc=? ORDER BY fans DESC').get(id);
      if (row) return row;
    }
  }
  return null;
}

const REG_STMT = new Map();
function registerExternal(db, entityType, entityId, source, externalId) {
  const id = String(externalId == null ? '' : externalId).trim();
  if (!id) return false;
  try {
    let st = REG_STMT.get(db);
    if (!st) { st = db.prepare('INSERT OR IGNORE INTO external_ids(entity_type, entity_id, source, external_id) VALUES (?,?,?,?)'); REG_STMT.set(db, st); }
    const r = st.run(entityType, entityId, source, id);
    return r.changes > 0;
  } catch (e) { return false; }
}

/* Register all identifiers a source gave us for one entity. */
function registerAll(db, entityType, entityId, ids) {
  let n = 0;
  if (!ids) return 0;
  for (const source in ids) {
    const val = ids[source];
    if (val == null || val === '') continue;
    if (Array.isArray(val)) { for (let i = 0; i < val.length; i++) if (registerExternal(db, entityType, entityId, source, val[i])) n++; }
    else if (registerExternal(db, entityType, entityId, source, val)) n++;
  }
  return n;
}

module.exports = { cleanTitle, key, looseKey, artistKey, similarity, sameTokens, hasPlus, findByExternal, registerExternal, registerAll };
