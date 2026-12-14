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
const { db } = require('../app/lib/db');
const dedup = require('../app/lib/dedup');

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

/* ---------- main ---------- */
function repair({ apply = APPLY, log = console.log } = {}) {
  const songGroups = findSongDuplicates();
  const albumGroups = findAlbumDuplicates();
  const report = { songGroups: songGroups.length, songRows: songGroups.reduce((n, g) => n + g.length - 1, 0), albumGroups: albumGroups.length, albumRows: albumGroups.reduce((n, g) => n + g.length - 1, 0), applied: false, movedRefs: {}, droppedSongs: 0, droppedAlbums: 0, movedTracks: 0 };

  log(`found ${report.songGroups} duplicate song groups (${report.songRows} rows to merge) and ${report.albumGroups} duplicate album groups (${report.albumRows} rows to merge)`);
  for (const g of albumGroups) log('  album dup:', g.map((a) => `${a.id} "${a.title}"`).join('  |  '));
  if (!apply) {
    log('dry run — pass --apply to merge');
    return report;
  }
  const tx = db.transaction(() => {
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
module.exports = { repair, findSongDuplicates, findAlbumDuplicates };
