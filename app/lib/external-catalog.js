'use strict';
const { db } = require('./db');
const Providers = require('./music-providers');

const TABLES = { song: 'songs', album: 'albums', artist: 'artists' };

function tableItem(kind, id) {
  return db.prepare('SELECT * FROM ' + TABLES[kind] + ' WHERE id=?').get(id);
}
function idFor(source, kind, externalId) {
  const key = String(externalId);
  const hit = db.prepare('SELECT entity_id FROM external_ids WHERE source=? AND entity_type=? AND external_id=?').get(source, kind, key);
  if (hit && tableItem(kind, hit.entity_id)) return Number(hit.entity_id);
  if (source === 'musicbrainz') {
    const row = db.prepare('SELECT id FROM ' + TABLES[kind] + ' WHERE mbid=?').get(key);
    if (row) {
      registerId(kind, row.id, source, key);
      return Number(row.id);
    }
  }
  return null;
}
function registerId(kind, id, source, externalId) {
  if (externalId === null || externalId === undefined || externalId === '') return;
  db.prepare('INSERT OR IGNORE INTO external_ids(entity_type,entity_id,source,external_id) VALUES(?,?,?,?)')
    .run(kind, id, source, String(externalId));
}
function slugFor(source, externalId) {
  const safe = String(externalId).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return ('ext-' + source + '-' + safe).slice(0, 170);
}
function firstArtistCredit(row) {
  const credit = Array.isArray(row && row['artist-credit']) ? row['artist-credit'] : [];
  const names = credit.map((entry) => ({
    id: entry.artist && entry.artist.id,
    name: entry.name || (entry.artist && entry.artist.name) || '',
  })).filter((x) => x.name);
  if (names.length) return names;
  const phrase = row && (row['artist-credit-phrase'] || row.artistName || row.artist_name || '');
  return phrase ? [{ id: null, name: phrase }] : [{ id: null, name: 'Unknown artist' }];
}
function genresFrom(row) {
  const values = [];
  for (const item of (row && row.genres) || []) values.push(typeof item === 'string' ? item : item.name);
  for (const item of (row && row.tags) || []) values.push(typeof item === 'string' ? item : item.name);
  return [...new Set(values.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 30);
}
function ensureArtist(o) {
  const name = String(o.name || 'Unknown artist').trim() || 'Unknown artist';
  let id = o.externalId !== null && o.externalId !== undefined ? idFor(o.source, 'artist', o.externalId) : null;
  if (!id && o.mbid) {
    const row = db.prepare('SELECT id FROM artists WHERE mbid=?').get(o.mbid);
    if (row) id = Number(row.id);
  }
  if (!id) {
    const slug = slugFor(o.source, o.externalId != null ? o.externalId : (o.mbid || name));
    const result = db.prepare(
      'INSERT INTO artists (mbid,name,sort_name,slug,remote_picture,bio,description,country,area,formed,artist_type,genres,fans,albums_n,source) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,0,?)'
    ).run(o.mbid || null, name, name, slug, o.image || null, o.bio || null, o.bio || null, o.country || null, o.area || null, o.formed || null, o.artistType || null, JSON.stringify(o.genres || []), o.source);
    id = Number(result.lastInsertRowid);
  } else {
    db.prepare(
      "UPDATE artists SET mbid=COALESCE(mbid,?),remote_picture=COALESCE(remote_picture,?),bio=COALESCE(bio,?),description=COALESCE(description,?),country=COALESCE(country,?),area=COALESCE(area,?),formed=COALESCE(formed,?),artist_type=COALESCE(artist_type,?),genres=CASE WHEN genres IS NULL OR genres='[]' THEN ? ELSE genres END WHERE id=?"
    ).run(o.mbid || null, o.image || null, o.bio || null, o.bio || null, o.country || null, o.area || null, o.formed || null, o.artistType || null, JSON.stringify(o.genres || []), id);
  }
  registerId('artist', id, o.source, o.externalId);
  if (o.mbid) registerId('artist', id, 'musicbrainz', o.mbid);
  return tableItem('artist', id);
}
function ensureAlbum(o) {
  const name = String(o.title || 'Untitled release').trim() || 'Untitled release';
  const artist = o.artist || ensureArtist({ source:o.source, externalId:o.source + '-unknown', name:'Unknown artist' });
  let id = o.externalId !== null && o.externalId !== undefined ? idFor(o.source, 'album', o.externalId) : null;
  if (!id && o.mbid) {
    const row = db.prepare('SELECT id FROM albums WHERE mbid=?').get(o.mbid);
    if (row) id = Number(row.id);
  }
  if (!id) {
    const slug = slugFor(o.source, o.externalId != null ? o.externalId : (o.mbid || name));
    const result = db.prepare(
      'INSERT INTO albums (mbid,title,slug,artist_id,remote_cover,release_date,year,album_type,label,nb_tracks,duration,genres,fans,upc) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,?)'
    ).run(o.mbid || null, name, slug, artist.id, o.image || null, o.releaseDate || null, o.year || null, o.albumType || null, o.label || null, Number(o.trackCount)||0, Number(o.duration)||0, JSON.stringify(o.genres || []), o.upc || null);
    id = Number(result.lastInsertRowid);
  } else {
    db.prepare(
      "UPDATE albums SET mbid=COALESCE(mbid,?),remote_cover=COALESCE(remote_cover,?),release_date=COALESCE(release_date,?),year=COALESCE(year,?),album_type=COALESCE(album_type,?),label=COALESCE(label,?),nb_tracks=CASE WHEN nb_tracks=0 THEN ? ELSE nb_tracks END,duration=CASE WHEN duration=0 THEN ? ELSE duration END,genres=CASE WHEN genres IS NULL OR genres='[]' THEN ? ELSE genres END,upc=COALESCE(upc,?) WHERE id=?"
    ).run(o.mbid || null, o.image || null, o.releaseDate || null, o.year || null, o.albumType || null, o.label || null, Number(o.trackCount)||0, Number(o.duration)||0, JSON.stringify(o.genres || []), o.upc || null, id);
  }
  registerId('album', id, o.source, o.externalId);
  if (o.mbid) registerId('album', id, 'musicbrainz', o.mbid);
  db.prepare("INSERT OR IGNORE INTO album_artists(album_id,artist_id,role) VALUES(?,?,'main')").run(id, artist.id);
  return tableItem('album', id);
}
function ensureSong(o) {
  const name = String(o.title || 'Untitled track').trim() || 'Untitled track';
  const artist = o.artist || ensureArtist({ source:o.source, externalId:o.source + '-unknown', name:'Unknown artist' });
  let id = o.externalId !== null && o.externalId !== undefined ? idFor(o.source, 'song', o.externalId) : null;
  if (!id && o.mbid) {
    const row = db.prepare('SELECT id FROM songs WHERE mbid=?').get(o.mbid);
    if (row) id = Number(row.id);
  }
  if (!id && o.isrc) {
    const row = db.prepare('SELECT id FROM songs WHERE isrc=?').get(o.isrc);
    if (row) id = Number(row.id);
  }
  if (!id) {
    const slug = slugFor(o.source, o.externalId != null ? o.externalId : (o.mbid || o.isrc || name + '-' + artist.id));
    const result = db.prepare(
      'INSERT INTO songs (mbid,title,slug,artist_id,album_id,track_no,disc_no,duration,genres,isrc,popularity) VALUES(?,?,?,?,?,?,?,?,?,?,?)'
    ).run(o.mbid || null, name, slug, artist.id, o.album ? o.album.id : null, o.trackNo || null, o.discNo || null, Number(o.duration)||null, JSON.stringify(o.genres || []), o.isrc || null, Number(o.popularity)||0);
    id = Number(result.lastInsertRowid);
  } else {
    db.prepare(
      "UPDATE songs SET mbid=COALESCE(mbid,?),album_id=COALESCE(album_id,?),duration=COALESCE(duration,?),isrc=COALESCE(isrc,?),genres=CASE WHEN genres IS NULL OR genres='[]' THEN ? ELSE genres END WHERE id=?"
    ).run(o.mbid || null, o.album ? o.album.id : null, Number(o.duration)||null, o.isrc || null, JSON.stringify(o.genres || []), id);
  }
  registerId('song', id, o.source, o.externalId);
  if (o.mbid) registerId('song', id, 'musicbrainz', o.mbid);
  if (o.isrc) registerId('song', id, 'isrc', o.isrc);
  db.prepare("INSERT OR IGNORE INTO song_artists(song_id,artist_id,role) VALUES(?,?,'main')").run(id, artist.id);
  return tableItem('song', id);
}
function artistForApple(row) {
  return ensureArtist({
    source:'itunes', externalId:row.artistId, name:row.artistName,
    image:row.artworkUrl100 || null,
    genres:row.primaryGenreName ? [row.primaryGenreName] : [],
  });
}
function appleAlbum(row) {
  const artist = artistForApple(row);
  return ensureAlbum({
    source:'itunes', externalId:row.collectionId, title:row.collectionName, artist,
    image:row.artworkUrl100 || null, releaseDate:row.releaseDate || null,
    year:row.releaseDate ? Number(String(row.releaseDate).slice(0,4)) || null : null,
    albumType:row.collectionType || null, trackCount:row.trackCount || 0,
    genres:row.primaryGenreName ? [row.primaryGenreName] : [],
  });
}
function parseMusicBrainzRecording(row) {
  const credits = firstArtistCredit(row);
  const primary = credits[0];
  const artist = ensureArtist({ source:'musicbrainz', externalId:primary.id || primary.name, mbid:primary.id || null, name:primary.name });
  let album = null;
  const release = Array.isArray(row.releases) ? row.releases[0] : null;
  if (release && release.id) {
    album = ensureAlbum({
      source:'musicbrainz', externalId:release.id, mbid:release.id, title:release.title, artist,
      releaseDate:release.date || null,
      year:release.date ? Number(String(release.date).slice(0,4)) || null : null,
    });
  }
  const song = ensureSong({
    source:'musicbrainz', externalId:row.id, mbid:row.id, title:row.title, artist, album,
    duration:row.length ? Math.round(Number(row.length)/1000) : null, genres:genresFrom(row),
  });
  for (const credit of credits.slice(1)) {
    const collaborator = ensureArtist({ source:'musicbrainz', externalId:credit.id || credit.name, mbid:credit.id || null, name:credit.name });
    db.prepare("INSERT OR IGNORE INTO song_artists(song_id,artist_id,role) VALUES(?,?,'featured')").run(song.id, collaborator.id);
  }
  return song;
}
function parseMusicBrainzRelease(row) {
  const primary = firstArtistCredit(row)[0];
  const artist = ensureArtist({ source:'musicbrainz', externalId:primary.id || primary.name, mbid:primary.id || null, name:primary.name });
  const tracks = (row.media || []).reduce((sum, medium) => sum + Number(medium['track-count'] || (medium.tracks || []).length || 0), 0);
  return ensureAlbum({
    source:'musicbrainz', externalId:row.id, mbid:row.id, title:row.title, artist,
    image:row.id ? 'https://coverartarchive.org/release/' + row.id + '/front-500' : null,
    releaseDate:row.date || null,
    year:row.date ? Number(String(row.date).slice(0,4)) || null : null,
    albumType:row.status || null,
    label:row['label-info'] && row['label-info'][0] && row['label-info'][0].label ? row['label-info'][0].label.name : null,
    trackCount:tracks, upc:row.barcode || null,
  });
}
function parseMusicBrainzArtist(row) {
  return ensureArtist({
    source:'musicbrainz', externalId:row.id, mbid:row.id, name:row.name,
    country:row.country || null, area:row.area && row.area.name || null,
    formed:row['life-span'] && row['life-span'].begin || null,
    artistType:row.type || null, genres:genresFrom(row),
  });
}
function parseAppleTrack(row) {
  const artist = artistForApple(row);
  const album = row.collectionId && row.collectionName ? appleAlbum(row) : null;
  return ensureSong({
    source:'itunes', externalId:row.trackId, title:row.trackName, artist, album,
    image:row.artworkUrl100 || null,
    duration:row.trackTimeMillis ? Math.round(row.trackTimeMillis/1000) : null,
    trackNo:row.trackNumber || null, discNo:row.discNumber || null,
    genres:row.primaryGenreName ? [row.primaryGenreName] : [],
  });
}
function parseAppleArtist(row) {
  return artistForApple(row);
}
function parseAudiusTrack(row) {
  const user = row.user || {};
  const artist = ensureArtist({
    source:'audius', externalId:user.id || user.handle || 'unknown',
    name:user.name || user.handle || 'Unknown artist',
    image:user.profile_picture && (user.profile_picture['480x480'] || user.profile_picture['150x150']) || null,
  });
  return ensureSong({
    source:'audius', externalId:row.id, title:row.title, artist,
    duration:row.duration || null,
  });
}
async function ensureExternalItem(kind, source, externalId) {
  if (!TABLES[kind]) throw new Error('Unsupported music item');
  if (!['itunes','musicbrainz','audius'].includes(source)) throw new Error('Unsupported music source');
  const existing = idFor(source, kind, externalId);
  if (existing) return tableItem(kind, existing);
  const raw = await Providers.lookupExternal(source, kind, externalId);
  if (!raw) return null;
  if (source === 'itunes') {
    if (kind === 'song') return parseAppleTrack(raw);
    if (kind === 'album') return appleAlbum(raw);
    if (kind === 'artist') return parseAppleArtist(raw);
  }
  if (source === 'musicbrainz') {
    if (kind === 'song') return parseMusicBrainzRecording(raw);
    if (kind === 'album') return parseMusicBrainzRelease(raw);
    if (kind === 'artist') return parseMusicBrainzArtist(raw);
  }
  if (source === 'audius' && kind === 'song') return parseAudiusTrack(raw);
  return null;
}
module.exports = { ensureExternalItem, idFor };
