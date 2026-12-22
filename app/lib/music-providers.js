'use strict';

/*
 * Live music metadata providers for FIELDER.
 *
 * Search results are transient. This module does not download a catalog, save
 * results, request audio streams, expose preview URLs, or create a player.
 * A result is cached only in process memory for a short time to protect the
 * upstream APIs from repeated identical searches.
 */

const MEMORY_CACHE_TTL_MS = 5 * 60 * 1000;
const MEMORY_CACHE_MAX = 300;
const memoryCache = new Map();
let musicBrainzQueue = Promise.resolve();
let lastMusicBrainzRequest = 0;

const TYPE_LABEL = { song: 'Song', album: 'Album', artist: 'Artist' };

function fold(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function slugify(value) {
  return fold(value).replace(/\s+/g, '-').slice(0, 90) || 'music';
}

function cached(key) {
  const hit = memoryCache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    memoryCache.delete(key);
    return null;
  }
  memoryCache.delete(key);
  memoryCache.set(key, hit);
  return hit.value;
}

function cache(key, value, ttl = MEMORY_CACHE_TTL_MS) {
  memoryCache.delete(key);
  memoryCache.set(key, { value, expiresAt: Date.now() + ttl });
  while (memoryCache.size > MEMORY_CACHE_MAX) {
    memoryCache.delete(memoryCache.keys().next().value);
  }
  return value;
}

async function fetchJson(url, { headers = {}, ttl = MEMORY_CACHE_TTL_MS } = {}) {
  const key = String(url);
  const hit = cached(key);
  if (hit) return hit;

  const response = await fetch(key, {
    headers: {
      Accept: 'application/json',
      ...headers,
    },
    signal: AbortSignal.timeout(8000),
  });

  if (!response.ok) {
    const error = new Error('Music provider returned HTTP ' + response.status);
    error.status = response.status;
    throw error;
  }

  const json = await response.json();
  return cache(key, json, ttl);
}

/* MusicBrainz asks each application/IP to stay at or below one request/sec. */
function musicBrainzJson(url) {
  const task = musicBrainzQueue.then(async () => {
    const delay = Math.max(0, 1000 - (Date.now() - lastMusicBrainzRequest));
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      return await fetchJson(url, {
        headers: { 'User-Agent': 'FIELDER/1.0 (https://fielder.pages.dev)' },
        ttl: 10 * 60 * 1000,
      });
    } finally {
      lastMusicBrainzRequest = Date.now();
    }
  });
  musicBrainzQueue = task.catch(() => undefined);
  return task;
}

function normalizedItem(kind, source, externalId, title, artist, image, year, sourceUrl) {
  const id = String(externalId || '').trim();
  const name = String(title || '').trim();
  if (!id || !name || !TYPE_LABEL[kind]) return null;

  return {
    item_type: kind,
    kind,
    title: name,
    slug: source + '-' + id,
    sub: String(artist || '').trim(),
    sub_slug: slugify(artist || ''),
    image: image || null,
    year: year || null,
    url: '/catalog/' + kind + '/' + source + '/' + encodeURIComponent(id),
    type_label: TYPE_LABEL[kind],
    source,
    source_url: sourceUrl || null,
  };
}

function appleItem(row, kind) {
  if (kind === 'song') {
    return normalizedItem(
      kind, 'itunes', row.trackId, row.trackName, row.artistName,
      row.artworkUrl100, row.releaseDate && row.releaseDate.slice(0, 4),
      row.trackViewUrl
    );
  }
  if (kind === 'album') {
    return normalizedItem(
      kind, 'itunes', row.collectionId, row.collectionName, row.artistName,
      row.artworkUrl100, row.releaseDate && row.releaseDate.slice(0, 4),
      row.collectionViewUrl
    );
  }
  return normalizedItem(
    kind, 'itunes', row.artistId, row.artistName, '',
    row.artworkUrl100, null, row.artistViewUrl
  );
}

function musicBrainzItem(row, kind) {
  const artist = Array.isArray(row['artist-credit'])
    ? row['artist-credit'].map((entry) => entry.name || (entry.artist && entry.artist.name) || '').filter(Boolean).join(', ')
    : (row['artist-credit-phrase'] || '');
  const year = row['first-release-date'] || row.date || '';
  let image = null;
  if (kind === 'song' && row.releases && row.releases[0] && row.releases[0].id) {
    image = 'https://coverartarchive.org/release/' + row.releases[0].id + '/front-250';
  } else if (kind === 'album' && row.id) {
    image = 'https://coverartarchive.org/release/' + row.id + '/front-250';
  }
  return normalizedItem(
    kind, 'musicbrainz', row.id, row.title || row.name, artist,
    image, year && String(year).slice(0, 4),
    kind === 'artist'
      ? 'https://musicbrainz.org/artist/' + row.id
      : kind === 'album'
        ? 'https://musicbrainz.org/release/' + row.id
        : 'https://musicbrainz.org/recording/' + row.id
  );
}

function audiusItem(row) {
  const user = row.user || {};
  return normalizedItem(
    'song', 'audius', row.id, row.title, user.name || user.handle,
    row.artwork && (row.artwork['480x480'] || row.artwork['150x150']),
    row.release_date && String(row.release_date).slice(0, 4),
    user.handle && row.permalink ? 'https://audius.co/' + user.handle + '/' + row.permalink.split('/').pop() : null
  );
}

async function searchApple(query, kind, limit) {
  const entity = { song: 'song', album: 'album', artist: 'musicArtist' }[kind];
  const url = new URL('https://itunes.apple.com/search');
  url.searchParams.set('term', query);
  url.searchParams.set('country', process.env.ITUNES_COUNTRY || 'eg');
  url.searchParams.set('media', 'music');
  url.searchParams.set('entity', entity);
  url.searchParams.set('limit', String(Math.min(50, Math.max(1, limit))));
  const json = await fetchJson(url);
  return (json.results || []).map((row) => appleItem(row, kind)).filter(Boolean);
}

async function searchMusicBrainz(query, kind, limit) {
  const resource = { song: 'recording', album: 'release', artist: 'artist' }[kind];
  const url = new URL('https://musicbrainz.org/ws/2/' + resource);
  url.searchParams.set('query', query);
  url.searchParams.set('fmt', 'json');
  url.searchParams.set('limit', String(Math.min(50, Math.max(1, limit))));
  if (kind === 'song') url.searchParams.set('inc', 'artists+releases');
  if (kind === 'album') url.searchParams.set('inc', 'artists');
  const json = await musicBrainzJson(url);
  const rows = kind === 'song' ? json.recordings : kind === 'album' ? json.releases : json.artists;
  return (rows || []).map((row) => musicBrainzItem(row, kind)).filter(Boolean);
}

async function searchAudius(query, limit) {
  const url = new URL('https://api.audius.co/v1/tracks/search');
  url.searchParams.set('query', query);
  url.searchParams.set('limit', String(Math.min(50, Math.max(1, limit))));
  if (process.env.AUDIUS_API_KEY) {
    url.searchParams.set('api_key', process.env.AUDIUS_API_KEY);
  } else {
    url.searchParams.set('app_name', 'FIELDER');
  }
  const json = await fetchJson(url, { ttl: 3 * 60 * 1000 });
  return (json.data || []).map(audiusItem).filter(Boolean);
}

async function searchMusic(query, { types = ['song', 'album', 'artist'], limit = 30, offset = 0 } = {}) {
  const q = String(query || '').trim();
  if (q.length < 2) return { query: q, total: 0, count: 0, items: [] };

  const kinds = (Array.isArray(types) && types.length ? types : ['song', 'album', 'artist'])
    .filter((kind) => Object.prototype.hasOwnProperty.call(TYPE_LABEL, kind));
  const perProvider = Math.min(30, Math.max(5, limit + offset));
  const jobs = [];

  for (const kind of kinds) {
    jobs.push(searchApple(q, kind, perProvider));
    jobs.push(searchMusicBrainz(q, kind, perProvider));
  }
  if (kinds.includes('song')) jobs.push(searchAudius(q, perProvider));

  const settled = await Promise.allSettled(jobs);
  const combined = [];
  const seen = new Set();
  const providerErrors = [];

  for (const result of settled) {
    if (result.status !== 'fulfilled') {
      providerErrors.push(result.reason && result.reason.message ? result.reason.message : 'Provider error');
      continue;
    }
    for (const item of result.value) {
      const key = item.kind + ':' + fold(item.title) + ':' + fold(item.sub);
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push(item);
    }
  }

  const items = combined.slice(offset, offset + limit);
  return {
    query: q,
    total: combined.length,
    count: items.length,
    items,
    providerErrors: [...new Set(providerErrors)],
  };
}

async function lookupExternal(source, kind, externalId) {
  const id = String(externalId || '').trim();
  if (!id || !TYPE_LABEL[kind]) throw new Error('Unsupported music record');

  if (source === 'itunes') {
    const url = new URL('https://itunes.apple.com/lookup');
    url.searchParams.set('id', id);
    url.searchParams.set('country', process.env.ITUNES_COUNTRY || 'eg');
    if (kind === 'album') url.searchParams.set('entity', 'song');
    if (kind === 'artist') {
      url.searchParams.set('entity', 'album');
      url.searchParams.set('limit', '200');
    }
    const json = await fetchJson(url, { ttl: 15 * 60 * 1000 });
    const primary = (json.results || []).find((row) => {
      if (kind === 'song') return row.wrapperType === 'track' && row.kind === 'song';
      if (kind === 'album') return row.wrapperType === 'collection';
      return row.wrapperType === 'artist';
    }) || null;
    if (kind === 'album' && primary) {
      primary.tracks = (json.results || []).filter((row) => row.wrapperType === 'track' && row.kind === 'song');
    }
    if (kind === 'artist' && primary) {
      primary.albums = (json.results || []).filter((row) => row.wrapperType === 'collection');
    }
    return primary;
  }

  if (source === 'musicbrainz') {
    const url = new URL('https://musicbrainz.org/ws/2/' + ({ song: 'recording', album: 'release', artist: 'artist' }[kind]) + '/' + encodeURIComponent(id));
    url.searchParams.set('fmt', 'json');
    if (kind === 'song') url.searchParams.set('inc', 'artists+releases');
    if (kind === 'album') url.searchParams.set('inc', 'artists+recordings');
    return musicBrainzJson(url);
  }

  if (source === 'audius' && kind === 'song') {
    const url = new URL('https://api.audius.co/v1/tracks/' + encodeURIComponent(id));
    if (process.env.AUDIUS_API_KEY) url.searchParams.set('api_key', process.env.AUDIUS_API_KEY);
    else url.searchParams.set('app_name', 'FIELDER');
    const json = await fetchJson(url, { ttl: 15 * 60 * 1000 });
    return json.data || null;
  }

  throw new Error('Unsupported music provider');
}

module.exports = {
  searchMusic,
  lookupExternal,
  fold,
  slugify,
};
