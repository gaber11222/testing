'use strict';
/* Import the NDJSON catalog built by scripts/catalog/fetch.js into SQLite.
 * Run: node scripts/import.js   (idempotent: safe to re-run, merges new data)
 */
const fs = require('fs');
const path = require('path');
const { db, DATA_DIR } = require('../app/lib/db');
const { canonicalGenre } = require('../app/lib/genres');

const CAT = path.join(DATA_DIR, 'catalog');
const slugify = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '').slice(0, 80);

console.log('import: reading catalog from', CAT);
function nd(file) {
  const p = path.join(CAT, file);
  if (!fs.existsSync(p)) return [];
  const out = [];
  for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try { out.push(JSON.parse(s)); } catch (e) { /* ignore partial */ }
  }
  return out;
}

const uniqueSlug = (table, slug, id) => {
  let s = slug || 'untitled';
  let n = 1;
  for (;;) {
    const row = db.prepare(`SELECT id FROM ${table} WHERE slug = ?`).get(s);
    if (!row || row.id === id) return s;
    s = `${slug}-${++n}`;
  }
};

function run() {
  const artists = nd('artists.jsonl');
  console.log('import: artists loaded', artists.length);
  const albums = nd('albums.jsonl');
  console.log('import: albums loaded', albums.length);
  const enrich = new Map(nd('enrich.jsonl').map((e) => [String(e.id), e]));
  console.log('import: enrichment records', enrich.size);

  const tx = db.transaction(() => {
    /* ---------- artists ---------- */
    const idMap = new Map();
    const slugMap = new Map();
    const insArtist = db.prepare(`INSERT INTO artists (id, mbid, name, sort_name, slug, remote_picture, picture, wiki_image,
        bio, description, wikipedia, area, formed, artist_type, genres, fans, albums_n)
      VALUES (@id, @mbid, @name, @sort_name, @slug, @remote_picture, @picture, @wiki_image,
        @bio, @description, @wikipedia, @area, @formed, @artist_type, @genres, @fans, @albums_n)
      ON CONFLICT(id) DO UPDATE SET
        remote_picture = COALESCE(excluded.remote_picture, artists.remote_picture),
        picture = COALESCE(artists.picture, excluded.picture),
        wiki_image = COALESCE(excluded.wiki_image, artists.wiki_image),
        bio = COALESCE(excluded.bio, artists.bio),
        description = COALESCE(excluded.description, artists.description),
        wikipedia = COALESCE(excluded.wikipedia, artists.wikipedia),
        area = COALESCE(excluded.area, artists.area),
        formed = COALESCE(excluded.formed, artists.formed),
        artist_type = COALESCE(excluded.artist_type, artists.artist_type),
        genres = CASE WHEN excluded.genres IS NOT NULL AND excluded.genres <> '[]' THEN excluded.genres ELSE artists.genres END,
        fans = MAX(artists.fans, excluded.fans),
        albums_n = MAX(artists.albums_n, excluded.albums_n)`);

    for (const a of artists) {
      const e = enrich.get(String(a.id)) || {};
      const key = slugify(a.name) || String(a.id);
      const genres = Array.isArray(e.genres) ? e.genres : (a.genres || []);
      if (slugMap.has(key)) { idMap.set(a.id, slugMap.get(key)); continue; }
      insArtist.run({
        id: a.id, mbid: e.mbid || null, name: a.name, sort_name: a.name,
        slug: uniqueSlug('artists', key, a.id),
        remote_picture: a.picture || e.wiki_image || null,
        picture: a.picture || e.wiki_image || null, wiki_image: e.wiki_image || null,
        bio: e.bio || null, description: e.description || null, wikipedia: e.wikipedia || null,
        area: e.area || null, formed: e.begin || null, artist_type: e.type || null,
        genres: JSON.stringify(genres), fans: a.fans || 0, albums_n: a.albums || 0,
      });
      idMap.set(a.id, a.id);
      slugMap.set(key, a.id);
    }
    /* Derive artist genres from their own albums' genre tags when enrichment
       has not supplied any (values come straight from the catalog). */
    const artistGenres = db.prepare(`SELECT a.artist_id, al.genres FROM albums al
      JOIN (SELECT id, artist_id FROM albums) a ON a.id = al.id
      WHERE al.genres IS NOT NULL AND al.genres <> '[]'`).all();
    const tally = new Map();
    for (const row of artistGenres) {
      let list = [];
      try { list = JSON.parse(row.genres) || []; } catch (e) { list = []; }
      const bag = tally.get(row.artist_id) || new Map();
      for (const g of list) bag.set(g, (bag.get(g) || 0) + 1);
      tally.set(row.artist_id, bag);
    }
    /* Only fill gaps: genres supplied by MusicBrainz enrichment stay untouched. */
    const setGenres = db.prepare("UPDATE artists SET genres=? WHERE id=? AND (genres IS NULL OR genres = '[]')");
    for (const [artistId, bag] of tally) {
      const top = [...bag.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map((e) => e[0]);
      setGenres.run(JSON.stringify(top), artistId);
    }

    /* fill any artwork gaps left by earlier runs */
    db.prepare("UPDATE artists SET picture = remote_picture WHERE picture IS NULL AND remote_picture IS NOT NULL").run();
    db.prepare("UPDATE albums SET cover = remote_cover WHERE cover IS NULL AND remote_cover IS NOT NULL").run();
    console.log('artists:', artists.length, '->', db.prepare('SELECT COUNT(*) c FROM artists').get().c);

    /* ---------- albums ---------- */
    const insAlbum = db.prepare(`INSERT INTO albums (id, title, slug, artist_id, remote_cover, cover, release_date, year,
        album_type, label, nb_tracks, duration, genres, fans, upc)
      VALUES (@id, @title, @slug, @artist_id, @remote_cover, @cover, @release_date, @year,
        @album_type, @label, @nb_tracks, @duration, @genres, @fans, @upc)
      ON CONFLICT(id) DO UPDATE SET
        remote_cover = COALESCE(excluded.remote_cover, albums.remote_cover),
        cover = COALESCE(albums.cover, excluded.cover),
        release_date = COALESCE(excluded.release_date, albums.release_date),
        year = COALESCE(excluded.year, albums.year),
        album_type = COALESCE(excluded.album_type, albums.album_type),
        label = COALESCE(excluded.label, albums.label),
        nb_tracks = MAX(albums.nb_tracks, excluded.nb_tracks),
        duration = MAX(albums.duration, excluded.duration),
        genres = CASE WHEN excluded.genres <> '[]' THEN excluded.genres ELSE albums.genres END,
        fans = MAX(albums.fans, excluded.fans)`);

    let albumCount = 0;
    const seenAlbum = new Set();
    for (const al of albums) {
      const artistId = idMap.get(al.artist_id) || al.artist_id;
      if (!db.prepare('SELECT 1 FROM artists WHERE id=?').get(artistId)) continue;
      const key = `${artistId}:${slugify(al.title)}`;
      if (seenAlbum.has(key) && !db.prepare('SELECT 1 FROM albums WHERE id=?').get(al.id)) { continue; }
      seenAlbum.add(key);
      let slug = slugify(al.title) || String(al.id);
      const existing = db.prepare('SELECT id FROM albums WHERE artist_id=? AND slug=?').get(artistId, slug);
      if (existing && existing.id !== al.id) slug = `${slug}-${al.id}`;
      const year = al.release_date ? Number(String(al.release_date).slice(0, 4)) || null : null;
      insAlbum.run({
        id: al.id, title: al.title, slug, artist_id: artistId,
        remote_cover: al.cover || al.cover_med || null,
        /* Serve the source artwork immediately; scripts/cache-images.js later
           replaces this with a locally cached copy. */
        cover: al.cover || al.cover_med || null,
        release_date: al.release_date || null, year,
        album_type: al.type || 'album', label: al.label || null,
        nb_tracks: al.tracks_n || (al.tracks ? al.tracks.length : 0),
        duration: al.duration || 0, genres: JSON.stringify(al.genres || []),
        fans: al.fans || 0, upc: al.upc || null,
      });
      albumCount++;
    }
    console.log('albums:', albumCount, '->', db.prepare('SELECT COUNT(*) c FROM albums').get().c);

    /* ---------- songs ---------- */
    const insSong = db.prepare(`INSERT INTO songs (id, title, slug, artist_id, album_id, track_no, disc_no, duration, genres, popularity)
      VALUES (@id, @title, @slug, @artist_id, @album_id, @track_no, @disc_no, @duration, @genres, @popularity)
      ON CONFLICT(id) DO UPDATE SET
        duration = COALESCE(excluded.duration, songs.duration),
        popularity = MAX(songs.popularity, excluded.popularity),
        track_no = COALESCE(songs.track_no, excluded.track_no)`);
    const insSongArtist = db.prepare('INSERT OR IGNORE INTO song_artists (song_id, artist_id, role) VALUES (?,?,?)');
    const insAlbumArtist = db.prepare('INSERT OR IGNORE INTO album_artists (album_id, artist_id, role) VALUES (?,?,?)');

    let songCount = 0;
    const seenSong = new Set();
    const artistByName = db.prepare('SELECT id FROM artists WHERE name = ? COLLATE NOCASE');
    for (const al of albums) {
      const albumRow = db.prepare('SELECT id, artist_id, genres FROM albums WHERE id=?').get(al.id);
      if (!albumRow) continue;
      insAlbumArtist.run(albumRow.id, albumRow.artist_id, 'main');
      const tracks = al.tracks || [];
      tracks.forEach((t, idx) => {
        const pos = t.position || idx + 1;
        const disk = t.disk || 1;
        const key = `${albumRow.id}:${disk}:${pos}:${String(t.title).toLowerCase()}`;
        if (seenSong.has(key)) return;
        seenSong.add(key);
        try {
          insSong.run({
            id: t.id, title: t.title, slug: slugify(t.title) || String(t.id),
            artist_id: albumRow.artist_id, album_id: albumRow.id,
            track_no: pos, disc_no: disk, duration: t.duration || null,
            genres: albumRow.genres || '[]', popularity: t.rank || 0,
          });
          insSongArtist.run(t.id, albumRow.artist_id, 'main');
          if (t.artist) {
            const guest = artistByName.get(t.artist);
            if (guest) insSongArtist.run(t.id, guest.id, 'featured');
          }
          songCount++;
        } catch (e) { /* duplicate id */ }
      });
    }
    console.log('songs:', songCount, '->', db.prepare('SELECT COUNT(*) c FROM songs').get().c);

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
    /* Rebuild the genre index so only canonical genres remain reachable. */
    db.prepare('DELETE FROM genres').run();
    const insGenre = db.prepare('INSERT INTO genres (name, slug) VALUES (?,?)');
    for (const [slug, name] of genreSet) insGenre.run(name, slug);
    console.log('genres:', genreSet.size);
  });

  try { tx(); } catch (e) { console.error('IMPORT FAILED:', e.message); throw e; }
  db.pragma('wal_checkpoint(TRUNCATE)');
  const stats = {
    artists: db.prepare('SELECT COUNT(*) c FROM artists').get().c,
    albums: db.prepare('SELECT COUNT(*) c FROM albums').get().c,
    songs: db.prepare('SELECT COUNT(*) c FROM songs').get().c,
    genres: db.prepare('SELECT COUNT(*) c FROM genres').get().c,
  };
  console.log('IMPORT COMPLETE', stats);
  return stats;
}

if (require.main === module) run();
module.exports = { run };
