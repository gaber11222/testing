#!/usr/bin/env node
'use strict';
/* One-off, idempotent duplicate repair for the FIELDER catalog.
 *
 *   node scripts/dedup-repair.js            # report only (dry run)
 *   node scripts/dedup-repair.js --apply    # merge duplicates
 *
 * What counts as a duplicate (deliberately conservative):
 *   - SONGS: same album + same normalised title + duration within 1 second.
 *     The richer row (identifiers, more user references, higher popularity)
 *     survives; references (ratings, reviews, diary, watchlist, list_items,
 *     activity) on the dropped row are moved to the survivor; conflicting
 *     unique rows are resolved in favour of the survivor.
 *   - ALBUMS: same artist + same UPC, where one title is just the other with a
 *     trailing edition suffix ("Sun Giant EP" vs "Sun Giant").  Tracks, artists
 *     and references merge into the survivor; the dropped album is removed.
 *   - ALBUMS: same artist + same normalised title + same release date (exact
 *     duplicate release rows).
 *
 * Nothing is deleted unless every reference can be preserved.  The whole repair
 * runs in one transaction; any error rolls back completely.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { db } = require('../app/lib/db');
const dedup = require('../app/lib/dedup');
const { fold } = require('../app/lib/normalize');
const aliasSeeds = require('./search-alias-seeds');

const APPLY = process.argv.includes('--apply');

/* ---------- reporting helpers ---------- */
function refCounts(type, id) {
  const out = {};
  for (const t of ['ratings', 'reviews', 'diary', 'watchlist', 'list_items', 'activity']) {
    out[t] = db.prepare(`SELECT COUNT(*) c FROM ${t} WHERE item_type=? AND item_id=?`).get(type, id).c;
  }
  return out;
}
function refTotal(type, id) {
  const r = refCounts(type, id);
  return Object.values(r).reduce((a, b) => a + b, 0);
}

/* ---------- duplicate discovery ---------- */
function findSongDuplicates() {
  const rows = db.prepare('SELECT id, album_id, artist_id, title, duration, popularity, mbid, isrc, genres FROM songs WHERE album_id IS NOT NULL ORDER BY id').all();
  const groups = new Map();
  for (const r of rows) {
    const k = r.album_id + '|' + dedup.key(r.title);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const pairs = [];
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    /* cluster by duration within 1s */
    const used = new Set();
    for (let i = 0; i < list.length; i++) {
      if (used.has(i)) continue;
      const cluster = [list[i]];
      for (let j = i + 1; j < list.length; j++) {
        if (used.has(j)) continue;
        const a = list[i], b = list[j];
        if (a.duration == null || b.duration == null) continue;
        if (Math.abs(a.duration - b.duration) <= 1) { cluster.push(b); used.add(j); }
      }
      if (cluster.length > 1) pairs.push(cluster);
    }
  }
  return pairs;
}

function findAlbumDuplicates() {
  const out = [];
  /* same UPC + same artist */
  const byUpc = new Map();
  for (const a of db.prepare('SELECT id, artist_id, title, upc, release_date, year, fans FROM albums WHERE upc IS NOT NULL').all()) {
    const k = a.artist_id + '|' + String(a.upc);
    if (!byUpc.has(k)) byUpc.set(k, []);
    byUpc.get(k).push(a);
  }
  const seen = new Set();
  for (const list of byUpc.values()) {
    if (list.length < 2) continue;
    /* only merge when the titles are the same once an edition suffix is ignored:
       same UPC = same release, so "(Live) [2015 Remastered Version]" and
       "(Live)", or "Sun Giant EP" and "Sun Giant", are one album */
    const base = (t) => dedup.key(String(t || '').replace(/\s*[\(\[].*$/, '')).replace(/ep$|single$|album$/g, '');
    const byBase = new Map();
    for (const a of list) {
      const k = base(a.title);
      if (!byBase.has(k)) byBase.set(k, []);
      byBase.get(k).push(a);
    }
    for (const group of byBase.values()) {
      if (group.length > 1) {
        const ids = group.map((g) => g.id).sort((x, y) => x - y).join(',');
        if (!seen.has(ids)) { seen.add(ids); out.push(group); }
      }
    }
  }
  /* exact duplicate rows: same artist + normalised title + same release_date */
  const byKey = new Map();
  for (const a of db.prepare('SELECT id, artist_id, title, upc, release_date, year, fans FROM albums').all()) {
    const k = a.artist_id + '|' + dedup.key(a.title) + '|' + (a.release_date || '');
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(a);
  }
  for (const group of byKey.values()) {
    if (group.length > 1) {
      const ids = group.map((g) => g.id).sort((x, y) => x - y).join(',');
      if (!seen.has(ids)) { seen.add(ids); out.push(group); }
    }
  }
  return out;
}

/* ---------- merge operations ---------- */

/* Move user references from `dropId` to `keepId` for one item type. */
function moveRefs(type, dropId, keepId, stats) {
  /* ratings / reviews / watchlist: UNIQUE(user_id, item_type, item_id) — keep
     the row that already exists on the survivor, drop the duplicate. */
  for (const t of ['ratings', 'reviews', 'watchlist']) {
    const rows = db.prepare(`SELECT * FROM ${t} WHERE item_type=? AND item_id=?`).all(type, dropId);
    for (const r of rows) {
      const exists = db.prepare(`SELECT 1 FROM ${t} WHERE user_id=? AND item_type=? AND item_id=?`).get(r.user_id, type, keepId);
      if (exists) {
        db.prepare(`DELETE FROM ${t} WHERE user_id=? AND item_type=? AND item_id=?`).run(r.user_id, type, dropId);
      } else {
        db.prepare(`UPDATE ${t} SET item_id=? WHERE user_id=? AND item_type=? AND item_id=?`).run(keepId, r.user_id, type, dropId);
        stats[t] = (stats[t] || 0) + 1;
      }
    }
  }
  /* diary, activity: no unique constraint — repoint */
  for (const t of ['diary', 'activity']) {
    const n = db.prepare(`UPDATE ${t} SET item_id=? WHERE item_type=? AND item_id=?`).run(keepId, type, dropId).changes;
    if (n) stats[t] = (stats[t] || 0) + n;
  }
  /* list_items: PK(list_id,item_type,item_id) — drop when the list already has
     the survivor, otherwise repoint */
  const items = db.prepare('SELECT * FROM list_items WHERE item_type=? AND item_id=?').all(type, dropId);
  for (const li of items) {
    const exists = db.prepare('SELECT 1 FROM list_items WHERE list_id=? AND item_type=? AND item_id=?').get(li.list_id, type, keepId);
    if (exists) {
      db.prepare('DELETE FROM list_items WHERE list_id=? AND item_type=? AND item_id=?').run(li.list_id, type, dropId);
    } else {
      db.prepare('UPDATE list_items SET item_id=? WHERE list_id=? AND item_type=? AND item_id=?').run(keepId, li.list_id, type, dropId);
      stats.list_items = (stats.list_items || 0) + 1;
    }
  }
  /* song_artists / album_artists: composite PK — INSERT OR IGNORE then delete */
  if (type === 'song') {
    for (const r of db.prepare('SELECT artist_id, role FROM song_artists WHERE song_id=?').all(dropId)) {
      db.prepare('INSERT OR IGNORE INTO song_artists (song_id, artist_id, role) VALUES (?,?,?)').run(keepId, r.artist_id, r.role);
    }
    db.prepare('DELETE FROM song_artists WHERE song_id=?').run(dropId);
  }
  if (type === 'album') {
    for (const r of db.prepare('SELECT artist_id, role FROM album_artists WHERE album_id=?').all(dropId)) {
      db.prepare('INSERT OR IGNORE INTO album_artists (album_id, artist_id, role) VALUES (?,?,?)').run(keepId, r.artist_id, r.role);
    }
    db.prepare('DELETE FROM album_artists WHERE album_id=?').run(dropId);
  }
  /* external_ids + aliases: repoint, ignore conflicts */
  for (const r of db.prepare('SELECT source, external_id FROM external_ids WHERE entity_type=? AND entity_id=?').all(type, dropId)) {
    db.prepare('INSERT OR IGNORE INTO external_ids (entity_type, entity_id, source, external_id) VALUES (?,?,?,?)').run(type, keepId, r.source, r.external_id);
  }
  db.prepare('DELETE FROM external_ids WHERE entity_type=? AND entity_id=?').run(type, dropId);
  for (const r of db.prepare('SELECT alias, norm, source FROM aliases WHERE entity_type=? AND entity_id=?').all(type, dropId)) {
    db.prepare('INSERT OR IGNORE INTO aliases (entity_type, entity_id, alias, norm, source) VALUES (?,?,?,?,?)').run(type, keepId, r.alias, r.norm, r.source);
  }
  db.prepare('DELETE FROM aliases WHERE entity_type=? AND entity_id=?').run(type, dropId);
}

function mergeSongDuplicates(group) {
  /* survivor: the one with user references, then identifiers, then popularity,
     then lowest id */
  const ranked = group.slice().sort((a, b) => {
    const ra = refTotal('song', a.id) + (a.mbid ? 1 : 0) + (a.isrc ? 1 : 0);
    const rb = refTotal('song', b.id) + (b.mbid ? 1 : 0) + (b.isrc ? 1 : 0);
    if (rb !== ra) return rb - ra;
    if ((b.popularity || 0) !== (a.popularity || 0)) return (b.popularity || 0) - (a.popularity || 0);
    return a.id - b.id;
  });
  const keep = ranked[0];
  const stats = {};
  let dropped = 0;
  for (const s of ranked.slice(1)) {
    moveRefs('song', s.id, keep.id, stats);
    db.prepare('DELETE FROM songs WHERE id=?').run(s.id);
    /* make sure the survivor carries the best metadata of the pair */
    db.prepare(`UPDATE songs SET
        mbid = COALESCE(mbid, ?), isrc = COALESCE(isrc, ?),
        duration = COALESCE(duration, ?), popularity = MAX(popularity, ?),
        genres = CASE WHEN (genres IS NULL OR genres='[]') AND ? IS NOT NULL THEN ? ELSE genres END
      WHERE id=?`).run(s.mbid, s.isrc, s.duration, s.popularity || 0, s.genres || null, s.genres || null, keep.id);
    dropped++;
  }
  return { keepId: keep.id, dropped, stats };
}

function mergeAlbumDuplicates(group) {
  const ranked = group.slice().sort((a, b) => {
    const na = db.prepare('SELECT COUNT(*) c FROM songs WHERE album_id=?').get(a.id).c;
    const nb = db.prepare('SELECT COUNT(*) c FROM songs WHERE album_id=?').get(b.id).c;
    const ra = refTotal('album', a.id), rb = refTotal('album', b.id);
    if (nb !== na) return nb - na;
    if (rb !== ra) return rb - ra;
    if ((b.fans || 0) !== (a.fans || 0)) return (b.fans || 0) - (a.fans || 0);
    return a.id - b.id;
  });
  const keep = ranked[0];
  const stats = {};
  let movedTracks = 0;
  for (const a of ranked.slice(1)) {
    /* move tracks: tracks whose title already exists on the survivor are real
       duplicates and get merged into the existing track; the rest move over */
    const keepTracks = db.prepare('SELECT id, slug, duration FROM songs WHERE album_id=?').all(keep.id);
    const keepKeys = new Map(keepTracks.map((t) => [t.slug, t]));
    for (const t of db.prepare('SELECT * FROM songs WHERE album_id=?').all(a.id)) {
      const existing = keepKeys.get(t.slug);
      if (existing && existing.duration != null && t.duration != null && Math.abs(existing.duration - t.duration) <= 1) {
        moveRefs('song', t.id, existing.id, stats);
        db.prepare('DELETE FROM songs WHERE id=?').run(t.id);
      } else {
        db.prepare('UPDATE songs SET album_id=? WHERE id=?').run(keep.id, t.id);
        movedTracks++;
      }
    }
    moveRefs('album', a.id, keep.id, stats);
    db.prepare('DELETE FROM albums WHERE id=?').run(a.id);
  }
  return { keepId: keep.id, dropped: ranked.length - 1, movedTracks, stats };
}

/* ---------- artists ---------- */

/* Duplicate artists: same MusicBrainz id, or names that are known spelling /
 * transliteration variants of each other (curated equivalence classes) or that
 * collide in the aliases table (e.g. an imported MusicBrainz alias). */
function findArtistDuplicates() {
  const rows = db.prepare('SELECT id, name, mbid, remote_picture, picture, wiki_image, bio, description, wikipedia, country, area, formed, fans FROM artists').all();
  const parent = new Map();
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(rb, ra); };
  for (const r of rows) parent.set(r.id, r.id);

  const byMbid = new Map();
  for (const r of rows) if (r.mbid) { if (byMbid.has(r.mbid)) union(byMbid.get(r.mbid), r.id); else byMbid.set(r.mbid, r.id); }

  const byName = new Map();
  for (const r of rows) {
    const k = fold(r.name).replace(/ /g, '');
    if (k) { if (byName.has(k)) union(byName.get(k), r.id); else byName.set(k, r.id); }
  }
  /* curated equivalence classes: Arabic script ↔ Latin transliteration etc. */
  const byClass = new Map();
  for (const r of rows) {
    const cls = aliasSeeds.equivalenceClass(fold(r.name));
    if (cls == null) continue;
    if (byClass.has(cls)) union(byClass.get(cls), r.id); else byClass.set(cls, r.id);
  }
  /* aliases table: an alias of artist A equal to the name of artist B */
  try {
    for (const al of db.prepare("SELECT entity_id, norm FROM aliases WHERE entity_type='artist'").all()) {
      const k = String(al.norm || '').replace(/ /g, '');
      if (!k) continue;
      const other = byName.get(k);
      if (other != null && other !== al.entity_id) union(al.entity_id, other);
    }
  } catch (e) {}

  const groups = new Map();
  for (const r of rows) {
    const root = find(r.id);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(r);
  }
  const out = [...groups.values()].filter((g) => g.length > 1);
  for (const g of out) g.sort((a, b) => a.id - b.id);
  return out;
}

function mergeArtistDuplicates(group) {
  /* survivor: referenced, then most albums, then most songs, then MBID, then lowest id */
  const score = (a) => refTotal('artist', a.id) * 1000000 + db.prepare('SELECT COUNT(*) c FROM albums WHERE artist_id=?').get(a.id).c * 10 + db.prepare('SELECT COUNT(*) c FROM songs WHERE artist_id=?').get(a.id).c + (a.mbid ? 5 : 0);
  const ranked = group.slice().sort((a, b) => score(b) - score(a) || a.id - b.id);
  const keep = ranked[0];
  const stats = {};
  let dropped = 0;
  for (const a of ranked.slice(1)) {
    /* keep the dropped artist's name as an alias of the survivor so the other
       script/spelling stays searchable and visible on the artist page */
    if (a.name && a.name !== keep.name) {
      db.prepare('INSERT OR IGNORE INTO aliases (entity_type, entity_id, alias, norm, source) VALUES (?,?,?,?,?)')
        .run('artist', keep.id, a.name, fold(a.name), 'merged');
    }
    /* albums of the dropped artist: move, or merge when the survivor already
       has an album with the same slug (a duplicate release) */
    for (const alb of db.prepare('SELECT id, slug, title FROM albums WHERE artist_id=?').all(a.id)) {
      const clash = db.prepare('SELECT id, title FROM albums WHERE artist_id=? AND slug=?').get(keep.id, alb.slug);
      if (clash) {
        /* same artist, same slug → same release: merge tracks into the survivor */
        const keepTracks = db.prepare('SELECT id, slug, duration FROM songs WHERE album_id=?').all(clash.id);
        const keepKeys = new Map(keepTracks.map((t) => [t.slug, t]));
        for (const t of db.prepare('SELECT * FROM songs WHERE album_id=?').all(alb.id)) {
          const existing = keepKeys.get(t.slug);
          if (existing && existing.duration != null && t.duration != null && Math.abs(existing.duration - t.duration) <= 1) {
            moveRefs('song', t.id, existing.id, stats);
            db.prepare('DELETE FROM songs WHERE id=?').run(t.id);
          } else {
            db.prepare('UPDATE songs SET album_id=?, artist_id=? WHERE id=?').run(clash.id, keep.id, t.id);
          }
        }
        moveRefs('album', alb.id, clash.id, stats);
        db.prepare('DELETE FROM albums WHERE id=?').run(alb.id);
      } else {
        db.prepare('UPDATE albums SET artist_id=? WHERE id=?').run(keep.id, alb.id);
      }
    }
    db.prepare('UPDATE songs SET artist_id=? WHERE artist_id=?').run(keep.id, a.id);
    /* album_artists / song_artists references */
    for (const r of db.prepare('SELECT album_id, role FROM album_artists WHERE artist_id=?').all(a.id)) {
      db.prepare('INSERT OR IGNORE INTO album_artists (album_id, artist_id, role) VALUES (?,?,?)').run(r.album_id, keep.id, r.role);
    }
    db.prepare('DELETE FROM album_artists WHERE artist_id=?').run(a.id);
    for (const r of db.prepare('SELECT song_id, role FROM song_artists WHERE artist_id=?').all(a.id)) {
      db.prepare('INSERT OR IGNORE INTO song_artists (song_id, artist_id, role) VALUES (?,?,?)').run(r.song_id, keep.id, r.role);
    }
    db.prepare('DELETE FROM song_artists WHERE artist_id=?').run(a.id);
    /* user references */
    db.prepare('UPDATE users SET favorite_artist_id=? WHERE favorite_artist_id=?').run(keep.id, a.id);
    moveRefs('artist', a.id, keep.id, stats);
    /* carry over identifiers and any metadata the survivor is missing; clear
       the dropped row's unique mbid first so the survivor can claim it */
    db.prepare('UPDATE artists SET mbid=NULL WHERE id=?').run(a.id);
    db.prepare(`UPDATE artists SET
        mbid = COALESCE(mbid, ?), remote_picture = COALESCE(remote_picture, ?), picture = COALESCE(picture, ?),
        wiki_image = COALESCE(wiki_image, ?), bio = COALESCE(NULLIF(bio,''), ?), description = COALESCE(NULLIF(description,''), ?),
        wikipedia = COALESCE(wikipedia, ?), country = COALESCE(country, ?), area = COALESCE(area, ?), formed = COALESCE(formed, ?),
        fans = MAX(fans, ?)
      WHERE id=?`).run(a.mbid || null, a.remote_picture || null, a.picture || null, a.wiki_image || null, a.bio || null, a.description || null,
        a.wikipedia || null, a.country || null, a.area || null, a.formed || null, a.fans || 0, keep.id);
    db.prepare('DELETE FROM artists WHERE id=?').run(a.id);
    dropped++;
  }
  return { keepId: keep.id, dropped, stats };
}

/* Albums with no tracks and no user references are empty shells (e.g. a
 * MusicBrainz release-group fetched before a tracklist was available). */
function findEmptyAlbums() {
  return db.prepare(`SELECT a.id, a.title FROM albums a
    WHERE NOT EXISTS (SELECT 1 FROM songs s WHERE s.album_id=a.id)
      AND a.id NOT IN (SELECT item_id FROM ratings WHERE item_type='album')
      AND a.id NOT IN (SELECT item_id FROM reviews WHERE item_type='album')
      AND a.id NOT IN (SELECT item_id FROM watchlist WHERE item_type='album')
      AND a.id NOT IN (SELECT item_id FROM diary WHERE item_type='album')
      AND a.id NOT IN (SELECT item_id FROM list_items WHERE item_type='album')`).all();
}

/* Biographies pulled from Wikipedia can describe a disambiguation page
 * ("Topics referred to by the same term", "may refer to") or a completely
 * unrelated concept (Slipknot -> "Type of knot", Oasis -> desert feature,
 * Sabah -> Malaysian state).  Only keep descriptions that are about a music
 * artist. */
const DISAMBIG_RE = /topics referred to by the same term|may refer to|disambiguation|name list|surname list|given name|family name|set index|list of people/i;
const MUSIC_RE = /singer|musician|band\b|composer|rapper|songwriter|record producer|d\.?j\b|orchestra|ensemble|choir|vocalist|guitarist|pianist|violinist|drummer|oud|violin|qanun|musical artist|music group|duo|trio|quartet|recording artist|pop |rock |jazz |hip hop|classical|folk|album|مغن|موسيق|ملحن|عازف|فرقة|مطرب|مطربة|ألبوم/i;

function isJunkBio(row) {
  const d = String(row.description || '');
  const b = String(row.bio || '');
  if (!d && !b) return false;
  if (DISAMBIG_RE.test(d) || DISAMBIG_RE.test(b.slice(0, 400))) return true;
  if (!MUSIC_RE.test(d) && !MUSIC_RE.test(b.slice(0, 600))) return true;
  return false;
}

/* Expansion enrich records that resolved to a disambiguation page or an
 * unrelated concept carry a MusicBrainz id that is NOT a music artist (Warda →
 * Wikipedia disambiguation, Sabah → a Malaysian state, Sherin → a name list).
 * Such MBIDs must never be attached to a catalog artist. */
function badEnrichMbids() {
  const out = new Set();
  const dir = path.join(__dirname, '..', 'data', 'catalog', 'expansion');
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir).filter((x) => /^enrich-.*\.jsonl(\.gz)?$/.test(x))) {
    const txt = f.endsWith('.gz')
      ? zlib.gunzipSync(fs.readFileSync(path.join(dir, f))).toString('utf8')
      : fs.readFileSync(path.join(dir, f), 'utf8');
    for (const line of txt.split('\n')) {
      if (!line.trim()) continue;
      let r; try { r = JSON.parse(line); } catch (e) { continue; }
      if (!r || !r.mbid) continue;
      if (isJunkBio({ description: r.description, bio: r.bio })) out.add(String(r.mbid));
    }
  }
  return out;
}

/* Expansion artists (id >= 2e9) that carry no album and no user reference are
 * discovery noise — e.g. MusicBrainz country browsing that never yielded a
 * release with tracks.  The importer skips such artists too, so pruning here
 * does not break re-import stability.  Base-catalog artists (id < 2e9) are
 * never touched. */
function findEmptyArtists() {
  return db.prepare(`SELECT a.id, a.name, a.source FROM artists a
    WHERE a.id >= 2000000000
      AND NOT EXISTS (SELECT 1 FROM albums al WHERE al.artist_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM songs s WHERE s.artist_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM song_artists sa WHERE sa.artist_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM album_artists aa WHERE aa.artist_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM users u WHERE u.favorite_artist_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM ratings r WHERE r.item_type='artist' AND r.item_id=a.id)`).all();
}

/* ---------- main ---------- */
function repair({ apply = APPLY, log = console.log } = {}) {
  const artistGroups = findArtistDuplicates();
  const songGroups = findSongDuplicates();
  const albumGroups = findAlbumDuplicates();
  const emptyAlbums = findEmptyAlbums();
  const junkBios = db.prepare('SELECT id, name, description, bio FROM artists').all().filter(isJunkBio);
  const badMb = badEnrichMbids();
  const wrongMbid = db.prepare('SELECT id, name, mbid FROM artists WHERE mbid IS NOT NULL').all().filter((a) => badMb.has(String(a.mbid)));
  const report = { artistGroups: artistGroups.length, artistRows: artistGroups.reduce((n, g) => n + g.length - 1, 0), songGroups: songGroups.length, songRows: songGroups.reduce((n, g) => n + g.length - 1, 0), albumGroups: albumGroups.length, albumRows: albumGroups.reduce((n, g) => n + g.length - 1, 0), emptyAlbums: emptyAlbums.length, applied: false, movedRefs: {}, droppedSongs: 0, droppedAlbums: 0, droppedArtists: 0, droppedEmptyAlbums: 0, movedTracks: 0, clearedBios: 0, clearedWrongMbids: 0, wrongMbids: wrongMbid.length, emptyArtists: findEmptyArtists().length, droppedEmptyArtists: 0 };

  log(`found ${report.artistGroups} duplicate artist groups (${report.artistRows} rows to merge), ${report.songGroups} duplicate song groups (${report.songRows} rows), ${report.albumGroups} duplicate album groups (${report.albumRows} rows), ${report.emptyAlbums} empty albums, ${junkBios.length} junk bios, ${wrongMbid.length} wrong mbids, ${report.emptyArtists} trackless expansion artists`);
  for (const g of artistGroups) log('  artist dup:', g.map((a) => `${a.id} "${a.name}"`).join('  |  '));
  for (const g of albumGroups) log('  album dup:', g.map((a) => `${a.id} "${a.title}"`).join('  |  '));
  if (!apply) {
    log('dry run — pass --apply to merge');
    return report;
  }
  const tx = db.transaction(() => {
    /* clean bad metadata FIRST so a merge never copies a disambiguation MBID
       or an unrelated Wikipedia summary onto the surviving artist */
    for (const a of wrongMbid) {
      db.prepare('UPDATE artists SET mbid=NULL WHERE id=?').run(a.id);
      db.prepare("DELETE FROM external_ids WHERE entity_type='artist' AND source='musicbrainz' AND external_id=?").run(String(a.mbid));
      report.clearedWrongMbids++;
    }
    for (const a of junkBios) {
      db.prepare('UPDATE artists SET bio=NULL, description=NULL, wikipedia=NULL, wiki_image=NULL WHERE id=?').run(a.id);
      report.clearedBios++;
    }
    /* drop trackless expansion artists (re-scanned after merges) */
    for (let pass = 0; pass < 3; pass++) {
      const empties = findEmptyArtists();
      if (!empties.length) break;
      for (const a of empties) {
        db.prepare('DELETE FROM artists WHERE id=?').run(a.id);
        db.prepare("DELETE FROM external_ids WHERE entity_type='artist' AND entity_id=?").run(a.id);
        db.prepare("DELETE FROM aliases WHERE entity_type='artist' AND entity_id=?").run(a.id);
        report.droppedEmptyArtists++;
      }
    }
    for (const g of artistGroups) {
      const r = mergeArtistDuplicates(g);
      report.droppedArtists += r.dropped;
      for (const [k, v] of Object.entries(r.stats)) report.movedRefs[k] = (report.movedRefs[k] || 0) + v;
    }
    /* re-scan albums/songs after artist merges: more duplicates may have appeared */
    for (const g of findAlbumDuplicates()) {
      const r = mergeAlbumDuplicates(g);
      report.droppedAlbums += r.dropped;
      report.movedTracks += r.movedTracks;
      for (const [k, v] of Object.entries(r.stats)) report.movedRefs[k] = (report.movedRefs[k] || 0) + v;
    }
    for (const g of findSongDuplicates()) {
      const r = mergeSongDuplicates(g);
      report.droppedSongs += r.dropped;
      for (const [k, v] of Object.entries(r.stats)) report.movedRefs[k] = (report.movedRefs[k] || 0) + v;
    }
    for (const alb of findEmptyAlbums()) {
      db.prepare('DELETE FROM albums WHERE id=?').run(alb.id);
      db.prepare("DELETE FROM external_ids WHERE entity_type='album' AND entity_id=?").run(alb.id);
      db.prepare("DELETE FROM aliases WHERE entity_type='album' AND entity_id=?").run(alb.id);
      db.prepare('DELETE FROM album_artists WHERE album_id=?').run(alb.id);
      report.droppedEmptyAlbums++;
    }
    for (const g of albumGroups) {
      const r = mergeAlbumDuplicates(g);
      report.droppedAlbums += r.dropped;
      report.movedTracks += r.movedTracks;
      for (const [k, v] of Object.entries(r.stats)) report.movedRefs[k] = (report.movedRefs[k] || 0) + v;
    }
    for (const g of songGroups) {
      const r = mergeSongDuplicates(g);
      report.droppedSongs += r.dropped;
      for (const [k, v] of Object.entries(r.stats)) report.movedRefs[k] = (report.movedRefs[k] || 0) + v;
    }
  });
  tx();
  report.applied = true;
  db.pragma('wal_checkpoint(TRUNCATE)');
  log('repair applied:', JSON.stringify(report));
  return report;
}

if (require.main === module) {
  try {
    repair();
  } catch (e) {
    console.error('repair failed:', e.stack || e.message);
    process.exit(1);
  }
}
module.exports = { repair, findSongDuplicates, findAlbumDuplicates, findArtistDuplicates, findEmptyAlbums, findEmptyArtists, isJunkBio };
