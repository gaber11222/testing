'use strict';

/*
 * Read-only audit for the live-catalog migration.
 * It reports which legacy catalog rows are still referenced by FIELDER
 * community data. It does not delete or modify any records.
 */
const { db } = require('../app/lib/db');

function count(table) {
  return db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n;
}

const refs = {
  song: new Set(),
  album: new Set(),
  artist: new Set(),
};

function add(type, id) {
  if (refs[type] && id != null) refs[type].add(Number(id));
}

for (const table of ['ratings', 'reviews', 'diary', 'watchlist', 'list_items', 'activity']) {
  const rows = db.prepare('SELECT item_type, item_id FROM ' + table +
    " WHERE item_type IN ('song','album','artist') AND item_id IS NOT NULL").all();
  rows.forEach((row) => add(row.item_type, row.item_id));
}

for (const [type, column] of [
  ['song', 'favorite_song_id'],
  ['album', 'favorite_album_id'],
  ['artist', 'favorite_artist_id'],
]) {
  db.prepare('SELECT ' + column + ' AS id FROM users WHERE ' + column + ' IS NOT NULL')
    .all().forEach((row) => add(type, row.id));
}

const actual = {
  users: count('users'),
  artists: count('artists'),
  albums: count('albums'),
  songs: count('songs'),
  external_ids: count('external_ids'),
  aliases: count('aliases'),
  ratings: count('ratings'),
  reviews: count('reviews'),
  diary: count('diary'),
  watchlist: count('watchlist'),
  lists: count('lists'),
  list_items: count('list_items'),
  activity: count('activity'),
  sessions: count('sessions'),
};

const referenced = {
  songs: refs.song.size,
  albums: refs.album.size,
  artists: refs.artist.size,
};

const existingReferenced = {
  songs: db.prepare('SELECT COUNT(*) AS n FROM songs WHERE id IN (' +
    (refs.song.size ? [...refs.song].map(() => '?').join(',') : 'NULL') + ')')
    .get(...refs.song).n,
  albums: db.prepare('SELECT COUNT(*) AS n FROM albums WHERE id IN (' +
    (refs.album.size ? [...refs.album].map(() => '?').join(',') : 'NULL') + ')')
    .get(...refs.album).n,
  artists: db.prepare('SELECT COUNT(*) AS n FROM artists WHERE id IN (' +
    (refs.artist.size ? [...refs.artist].map(() => '?').join(',') : 'NULL') + ')')
    .get(...refs.artist).n,
};

const orphanedReferences = {
  songs: referenced.songs - existingReferenced.songs,
  albums: referenced.albums - existingReferenced.albums,
  artists: referenced.artists - existingReferenced.artists,
};

const externalMappings = db.prepare(
  "SELECT entity_type, source, COUNT(*) AS n FROM external_ids " +
  "WHERE entity_type IN ('song','album','artist') GROUP BY entity_type, source ORDER BY entity_type, source"
).all();

console.log(JSON.stringify({
  mode: 'READ_ONLY_AUDIT',
  actual,
  referenced,
  existingReferenced,
  orphanedReferences,
  externalMappings,
}, null, 2));

db.close();
