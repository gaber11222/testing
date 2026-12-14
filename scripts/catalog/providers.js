'use strict';
/* HTTP clients for the external music sources used by the expansion pipeline.
 * Runs inside GitHub Actions (internet available).  Every base URL can be
 * overridden with an env var so the pipeline can be tested against a local
 * mock server.
 *
 * Sources:
 *   deezer      – public API, no auth (catalog, artwork, genre charts)
 *   musicbrainz – public WS/2, no auth, 1 req/sec (MBIDs, aliases, areas)
 *   itunes      – Apple iTunes Search/Lookup API, no auth, ~20 req/min
 *   appleRss    – Apple Marketing Tools RSS charts per country storefront
 *   spotify     – Web API with client credentials (SPOTIFY_CLIENT_ID / _SECRET)
 *   wikipedia   – REST summary API (en + language editions)
 *   listenbrainz– public popularity endpoints (no auth)
 */
const { sleep } = require('./lib');

const UA = 'FIELDER/1.0 (https://github.com/gaber11222/testing; catalog-builder@fielder.local)';

const BASE = {
  deezer: process.env.DEEZER_BASE || 'https://api.deezer.com',
  musicbrainz: process.env.MB_BASE || 'https://musicbrainz.org/ws/2',
  itunes: process.env.ITUNES_BASE || 'https://itunes.apple.com',
  appleRss: process.env.APPLE_RSS_BASE || 'https://rss.applemarketingtools.com/api/v2',
  spotify: process.env.SPOTIFY_BASE || 'https://api.spotify.com/v1',
  spotifyAuth: process.env.SPOTIFY_AUTH_BASE || 'https://accounts.spotify.com',
  wikipedia: process.env.WIKI_BASE || 'https://en.wikipedia.org',
  listenbrainz: process.env.LB_BASE || 'https://api.listenbrainz.org',
};

async function fetchJson(url, { headers = {}, timeout = 25000, retries = 2, method = 'GET', body } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), timeout);
      const res = await fetch(url, { method, headers: { 'User-Agent': UA, Accept: 'application/json', ...headers }, signal: ac.signal, body });
      clearTimeout(t);
      if (res.status === 404) return null;
      if (res.status === 429 || res.status >= 500) {
        const wait = Number(res.headers.get('retry-after') || 0) * 1000 || (900 * Math.pow(2, attempt) + 300);
        await sleep(Math.min(wait, 20000));
        continue;
      }
      if (!res.ok) return null;
      const txt = await res.text();
      if (!txt) return null;
      try { return JSON.parse(txt); } catch (e) { return null; }
    } catch (err) {
      lastErr = err;
      await sleep(600 * Math.pow(2, attempt));
    }
  }
  if (lastErr) console.error('fetch failed', url, lastErr.message);
  return null;
}

/* ---------- Deezer ---------- */
let dzLast = 0;
const dz = {
  async get(pathname) {
    /* Deezer allows 50 req / 5s; stay well under with a small gap. */
    const gap = 110 - (Date.now() - dzLast);
    if (gap > 0) await sleep(gap);
    dzLast = Date.now();
    const j = await fetchJson(BASE.deezer + pathname);
    if (j && j.error) {
      if (j.error.code === 4) return null; // quota
      return null;
    }
    return j;
  },
  searchArtist(term) {
    return dz.get('/search/artist?q=' + encodeURIComponent(term) + '&limit=5');
  },
  artist(id) { return dz.get('/artist/' + id); },
  artistAlbums(id, limit = 100) { return dz.get(`/artist/${id}/albums?limit=${limit}`); },
  album(id) { return dz.get('/album/' + id); },
  albumTracks(id, limit = 300) { return dz.get(`/album/${id}/tracks?limit=${limit}`); },
  related(id, limit = 10) { return dz.get(`/artist/${id}/related?limit=${limit}`); },
  genres() { return dz.get('/genre'); },
  genreArtists(id, limit = 100, offset = 0) { return dz.get(`/genre/${id}/artists?limit=${limit}&offset=${offset}`); },
  chartArtists(limit = 100) { return dz.get(`/chart/0/artists?limit=${limit}`); },
  chartTracks(limit = 100) { return dz.get(`/chart/0/tracks?limit=${limit}`); },
  chartAlbums(limit = 100) { return dz.get(`/chart/0/albums?limit=${limit}`); },
  searchTracks(q, limit = 10) { return dz.get('/search/track?q=' + encodeURIComponent(q) + '&limit=' + limit); },
};

/* ---------- MusicBrainz (1 request / second) ---------- */
let mbLast = 0;
const mb = {
  async get(pathname) {
    const gap = 1100 - (Date.now() - mbLast);
    if (gap > 0) await sleep(gap);
    mbLast = Date.now();
    return fetchJson(BASE.musicbrainz + '/' + pathname, { headers: { 'User-Agent': UA } });
  },
  searchArtists(query, limit = 100, offset = 0) {
    return mb.get(`artist?query=${encodeURIComponent(query)}&fmt=json&limit=${limit}&offset=${offset}`);
  },
  /* Browse artists by ISO 3166-1 alpha-2 country code. */
  artistsByCountry(country, limit = 100, offset = 0) {
    return mb.searchArtists(`country:${country}`, limit, offset);
  },
  artist(mbid, inc = 'aliases+genres+tags+url-rels') {
    return mb.get(`artist/${mbid}?inc=${inc}&fmt=json`);
  },
  releaseGroups(mbid, limit = 100, offset = 0) {
    return mb.get(`release-group?artist=${mbid}&inc=artist-credits&limit=${limit}&offset=${offset}&fmt=json`);
  },
  recordingsByIsrc(isrc) {
    return mb.get(`isrc/${isrc}?inc=artist-credits&fmt=json`);
  },
};

/* ---------- iTunes Search / Lookup (throttled: ~20 req/min) ---------- */
let itLast = 0;
const itunes = {
  async get(pathname, { minGap = 3200 } = {}) {
    const gap = minGap - (Date.now() - itLast);
    if (gap > 0) await sleep(gap);
    itLast = Date.now();
    return fetchJson(BASE.itunes + pathname);
  },
  search(term, entity = 'album', country = 'us', limit = 25) {
    return itunes.get(`/search?term=${encodeURIComponent(term)}&entity=${entity}&country=${country}&limit=${limit}`);
  },
  lookup(id, entity = 'song', country = 'us') {
    return itunes.get(`/lookup?id=${encodeURIComponent(id)}&entity=${entity}&country=${country}`);
  },
};

/* ---------- Apple Marketing Tools RSS charts (no auth) ---------- */
const appleRss = {
  async charts(country, kind = 'albums', limit = 50) {
    /* kind: albums | songs | most-played? actual path: /{cc}/music/most-played/{limit}/{albums|songs}.json */
    return fetchJson(`${BASE.appleRss}/${country}/music/most-played/${limit}/${kind}.json`);
  },
};

/* ---------- Spotify (optional, needs client credentials) ---------- */
let spToken = null;
let spExpiry = 0;
const spotify = {
  enabled() { return !!(process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_SECRET); },
  async token() {
    if (!spotify.enabled()) return null;
    if (spToken && Date.now() < spExpiry - 60000) return spToken;
    const basic = Buffer.from(process.env.SPOTIFY_CLIENT_ID + ':' + process.env.SPOTIFY_CLIENT_SECRET).toString('base64');
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 20000);
    try {
      const res = await fetch(BASE.spotifyAuth + '/api/token', {
        method: 'POST',
        headers: { Authorization: 'Basic ' + basic, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=client_credentials', signal: ac.signal,
      });
      clearTimeout(t);
      if (!res.ok) return null;
      const j = await res.json();
      spToken = j.access_token; spExpiry = Date.now() + (j.expires_in || 3600) * 1000;
      return spToken;
    } catch (e) { clearTimeout(t); return null; }
  },
  async get(pathname) {
    const tok = await spotify.token();
    if (!tok) return null;
    const j = await fetchJson(BASE.spotify + pathname, { headers: { Authorization: 'Bearer ' + tok } });
    if (j && j.error && j.error.status === 401) { spToken = null; spExpiry = 0; }
    return j;
  },
  search(q, types = 'artist,album,track', limit = 10) {
    return spotify.get(`/search?q=${encodeURIComponent(q)}&type=${types}&limit=${limit}`);
  },
  artist(id) { return spotify.get('/artists/' + id); },
  artistAlbums(id, limit = 50) { return spotify.get(`/artists/${id}/albums?include_groups=album,single,ep,compilation&limit=${limit}`); },
  album(id) { return spotify.get('/albums/' + id + '?market=US'); },
};

/* ---------- Wikipedia REST summary ---------- */
const wikipedia = {
  async summary(title, lang = 'en') {
    const base = lang === 'en' ? BASE.wikipedia : BASE.wikipedia.replace('//en.', '//' + lang + '.');
    const url = base + '/api/rest_v1/page/summary/' + encodeURIComponent(String(title || '').replace(/ /g, '_'));
    const j = await fetchJson(url, { timeout: 15000 });
    if (!j || !j.extract) return null;
    return { extract: j.extract, description: j.description || null, image: j.originalimage ? j.originalimage.source : null,
      page: j.content_urls && j.content_urls.desktop ? j.content_urls.desktop.page : null };
  },
};

/* ---------- ListenBrainz (popularity, optional) ---------- */
const listenbrainz = {
  topRecordingsForArtist(mbid, count = 50) {
    return fetchJson(BASE.listenbrainz + `/1/popularity/top-recordings-for-artist/${encodeURIComponent(mbid)}?count=${count}`);
  },
};

module.exports = { BASE, fetchJson, dz, mb, itunes, appleRss, spotify, wikipedia, listenbrainz, UA };
