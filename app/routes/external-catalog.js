'use strict';

const express = require('express');
const { db } = require('../lib/db');
const Providers = require('../lib/music-providers');

const router = express.Router();
const TYPES = new Set(['song', 'album', 'artist']);
const SOURCES = new Set(['itunes', 'musicbrainz', 'audius']);

function text(value) {
  return String(value == null ? '' : value).trim().slice(0, 500);
}
function slug(value, id, source) {
  return Providers.slugify(value) + '-' + String(source || 'music').replace(/[^a-z0-9-]/gi, '-') +
    '-' + String(id || 'record').replace(/[^a-z0-9-]/gi, '-').slice(0, 40);
}
function credit(data) {
  const list = data && (data['artist-credit'] || data.artists);
  if (Array.isArray(list) && list.length) {
    const first = list[0];
    const artist = first.artist || first;
    return { id: artist.id ? String(artist.id) : null, name: text(artist.name || first.name) };
  }
  return {
    id: data && (data.artistId || data.artist_id || (data.user && data.user.id))
      ? String(data.artistId || data.artist_id || data.user.id) : null,
    name: text(data && (data.artistName || data['artist-credit-phrase'] || data.artist_name ||
      (data.user && (data.user.name || data.user.handle)))),
  };
}
function externalId(source, kind, data, fallback) {
  if (source === 'itunes') return String(
    (kind === 'song' ? data.trackId : kind === 'album' ? data.collectionId : data.artistId) || fallback || ''
  ) || null;
  return String(data.id || fallback || '') || null;
}
function register(source, id, kind, entityId) {
  if (!id || !entityId) return;
  db.prepare(
    'INSERT INTO external_ids(entity_type,entity_id,source,external_id) VALUES(?,?,?,?) ' +
    'ON CONFLICT(source,external_id) DO UPDATE SET entity_type=excluded.entity_type,entity_id=excluded.entity_id'
  ).run(kind, entityId, source, String(id));
}
function mapped(source, id, kind, table) {
  if (!id) return null;
  const row = db.prepare('SELECT entity_type,entity_id FROM external_ids WHERE source=? AND external_id=?')
    .get(source, String(id));
  if (!row || row.entity_type !== kind) return null;
  return db.prepare('SELECT * FROM ' + table + ' WHERE id=?').get(row.entity_id) || null;
}

function ensureArtist(source, id, data) {
  data = data || {};
  id = id || externalId(source, 'artist', data);
  const name = text(data.name || data.artistName || data['artist-credit-phrase'] ||
    (data.user && (data.user.name || data.user.handle))) || 'Unknown Artist';
  let row = mapped(source, id, 'artist', 'artists');
  if (row) return row;
  if (source === 'musicbrainz' && id) row = db.prepare('SELECT * FROM artists WHERE mbid=?').get(id);
  if (!row) row = db.prepare('SELECT * FROM artists WHERE name=? COLLATE NOCASE ORDER BY id LIMIT 1').get(name);
  if (!row) {
    let image = data.artworkUrl100 || data.picture || data.image || null;
    if (data.artwork) image = data.artwork['480x480'] || data.artwork['150x150'] || image;
    let genres = null;
    if (data.primaryGenreName) genres = JSON.stringify([data.primaryGenreName]);
    else if (Array.isArray(data.tags)) genres = JSON.stringify(data.tags.map((x) => typeof x === 'string' ? x : x.name).filter(Boolean));
    const ins = db.prepare(
      'INSERT INTO artists(mbid,name,sort_name,slug,remote_picture,bio,description,country,area,formed,artist_type,genres,source) ' +
      'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run(
      source === 'musicbrainz' ? id : (data.mbid || null), name, data['sort-name'] || name,
      slug(name, id, source), image, data.bio || null, data.disambiguation || null,
      data.country || null, (typeof data.area === 'string' ? data.area : data.area && data.area.name) || null,
      data['life-span'] && data['life-span'].begin || null, data.type || null, genres, source
    );
    row = db.prepare('SELECT * FROM artists WHERE id=?').get(Number(ins.lastInsertRowid));
  }
  register(source, id, 'artist', row.id);
  return row;
}

function ensureAlbum(source, id, data, artist) {
  data = data || {};
  id = id || externalId(source, 'album', data);
  if (!artist) {
    const c = credit(data);
    artist = ensureArtist(source, c.id, { name: c.name || data.artistName });
  }
  let row = mapped(source, id, 'album', 'albums');
  if (row) return row;
  if (source === 'musicbrainz' && id) row = db.prepare('SELECT * FROM albums WHERE mbid=?').get(id);
  const title = text(data.collectionName || data.title || data.name) || 'Untitled Release';
  if (!row) row = db.prepare(
    'SELECT * FROM albums WHERE artist_id=? AND title=? COLLATE NOCASE ORDER BY id LIMIT 1'
  ).get(artist.id, title);
  if (!row) {
    const date = data.releaseDate || data.date || null;
    const year = date ? parseInt(String(date).slice(0, 4), 10) || null : null;
    const image = data.artworkUrl100 || data.cover || null;
    let genres = null;
    if (data.primaryGenreName) genres = JSON.stringify([data.primaryGenreName]);
    else if (Array.isArray(data.tags)) genres = JSON.stringify(data.tags.map((x) => typeof x === 'string' ? x : x.name).filter(Boolean));
    const ins = db.prepare(
      'INSERT INTO albums(mbid,title,slug,artist_id,remote_cover,release_date,year,album_type,label,nb_tracks,duration,genres,upc) ' +
      'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run(
      source === 'musicbrainz' ? id : (data.mbid || null), title, slug(title, id, source), artist.id,
      image, date, year, data.collectionType || data.album_type || 'album',
      data.recordLabel || data.label || null, Number(data.trackCount || data.nb_tracks || 0) || 0,
      0, genres, data.upc || null
    );
    row = db.prepare('SELECT * FROM albums WHERE id=?').get(Number(ins.lastInsertRowid));
  }
  register(source, id, 'album', row.id);
  db.prepare('INSERT OR IGNORE INTO album_artists(album_id,artist_id,role) VALUES(?,?,?)')
    .run(row.id, artist.id, 'main');
  return row;
}

function ensureSong(source, id, data, artist, album, trackNumber) {
  data = data || {};
  id = id || externalId(source, 'song', data);
  const title = text(data.trackName || data.title || data.name) || 'Untitled Track';
  let duration = source === 'itunes' ? (data.trackTimeMillis ? Math.round(data.trackTimeMillis / 1000) : null)
    : source === 'audius' ? (Number(data.duration) || null)
    : (data.length ? Math.round(data.length / 1000) : null);
  const isrc = data.isrc || null;
  const mbid = source === 'musicbrainz' ? (data.id || id) : (data.mbid || null);
  let row = mapped(source, id, 'song', 'songs');
  if (row) return row;
  if (mbid) row = db.prepare('SELECT * FROM songs WHERE mbid=?').get(mbid);
  if (!row && isrc) row = db.prepare('SELECT * FROM songs WHERE isrc=?').get(isrc);
  if (!row && album) row = db.prepare(
    'SELECT * FROM songs WHERE artist_id=? AND album_id=? AND title=? COLLATE NOCASE LIMIT 1'
  ).get(artist.id, album.id, title);
  if (!row) {
    let genres = data.primaryGenreName ? JSON.stringify([data.primaryGenreName])
      : data.genre ? JSON.stringify([data.genre])
      : Array.isArray(data.tags) ? JSON.stringify(data.tags.map((x) => typeof x === 'string' ? x : x.name).filter(Boolean))
      : null;
    const ins = db.prepare(
      'INSERT INTO songs(mbid,title,slug,artist_id,album_id,track_no,disc_no,duration,genres,isrc,popularity) ' +
      'VALUES(?,?,?,?,?,?,?,?,?,?,?)'
    ).run(
      mbid, title, slug(title, id, source), artist.id, album ? album.id : null,
      trackNumber || data.trackNumber || data.position || null,
      data.discNumber || data.medium && data.medium.position || null,
      duration, genres, isrc, Number(data.popularity) || 0
    );
    row = db.prepare('SELECT * FROM songs WHERE id=?').get(Number(ins.lastInsertRowid));
  }
  register(source, id, 'song', row.id);
  db.prepare('INSERT OR IGNORE INTO song_artists(song_id,artist_id,role) VALUES(?,?,?)')
    .run(row.id, artist.id, 'main');
  return row;
}

function getAlbumTracks(source, data) {
  if (source === 'itunes') return (data.tracks || []).map((t) => ({
    id: t.trackId, data: t, number: t.trackNumber || null,
  }));
  if (source === 'musicbrainz') {
    const out = [];
    for (const medium of data.media || []) for (const t of medium.tracks || []) {
      const rec = t.recording || t;
      out.push({
        id: rec.id,
        number: t.position || null,
        data: Object.assign({}, rec, {
          title: rec.title || t.title,
          length: rec.length || t.length,
          'artist-credit': rec['artist-credit'] || data['artist-credit'],
          medium: medium.position || 1,
        }),
      });
    }
    return out;
  }
  return [];
}
function addAlbumTracks(source, data, artist, album) {
  const tracks = getAlbumTracks(source, data);
  let duration = 0;
  for (const track of tracks) {
    const c = credit(track.data);
    const a = c.id || c.name ? ensureArtist(source, c.id, { name: c.name || artist.name }) : artist;
    const row = ensureSong(source, track.id, track.data, a || artist, album, track.number);
    duration += Number(row.duration) || 0;
  }
  if (tracks.length) db.prepare('UPDATE albums SET nb_tracks=?,duration=? WHERE id=?').run(tracks.length, duration, album.id);
}

async function resolve(kind, source, id) {
  const data = await Providers.lookupExternal(source, kind, id);
  if (!data) return null;
  if (kind === 'artist') {
    const artist = ensureArtist(source, id, data);
    if (Array.isArray(data.albums)) {
      for (const album of data.albums.slice(0, 60)) ensureAlbum('itunes', album.collectionId, album, artist);
    }
    return artist;
  }
  const c = credit(data);
  const artist = ensureArtist(source, c.id, { ...data, name: c.name || data.artistName });
  if (kind === 'album') {
    const album = ensureAlbum(source, id, data, artist);
    addAlbumTracks(source, data, artist, album);
    return album;
  }
  let album = null;
  if (source === 'itunes' && data.collectionId) {
    const release = await Providers.lookupExternal('itunes', 'album', String(data.collectionId)).catch(() => null);
    album = ensureAlbum(source, String(data.collectionId), release || {
      collectionName: data.collectionName, artistName: data.collectionArtistName || data.artistName,
      artistId: data.collectionArtistId || data.artistId, artworkUrl100: data.artworkUrl100,
      releaseDate: data.releaseDate,
    }, artist);
    if (release) addAlbumTracks(source, release, artist, album);
  } else if (source === 'musicbrainz' && data.releases && data.releases[0] && data.releases[0].id) {
    const release = await Providers.lookupExternal('musicbrainz', 'album', data.releases[0].id).catch(() => null);
    if (release) {
      const ac = credit(release);
      const releaseArtist = ensureArtist(source, ac.id, { name: ac.name || artist.name });
      album = ensureAlbum(source, data.releases[0].id, release, releaseArtist);
      addAlbumTracks(source, release, releaseArtist, album);
    }
  }
  return ensureSong(source, id, data, artist, album);
}

router.get('/catalog/:kind/:source/:id', async (req, res, next) => {
  const kind = String(req.params.kind || '');
  const source = String(req.params.source || '');
  const id = String(req.params.id || '');
  if (!TYPES.has(kind) || !SOURCES.has(source) || !id || id.length > 128) return res.status(400).render('error', {
    title: 'Invalid music record', code: 400, message: 'The requested music record is not supported.',
  });
  try {
    const entity = await resolve(kind, source, id);
    if (!entity) return next();
    return res.redirect('/' + kind + '/' + encodeURIComponent(entity.slug) + '/');
  } catch (error) {
    console.error('FIELDER external record lookup failed:', error.message);
    return res.status(503).render('error', {
      title: 'Music information unavailable', code: 503,
      message: 'The music provider is temporarily unavailable. Please try again.',
    });
  }
});

module.exports = router;
