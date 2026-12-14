'use strict';
/* FIELDER catalog expansion — runs on GitHub Actions (internet available).
 *
 *   node scripts/catalog/expand.js probe     # check which providers respond + shapes
 *   node scripts/catalog/expand.js discover  # resolve artists from all sources → queue
 *   node scripts/catalog/expand.js albums    # fetch release-groups/tracks for queued artists
 *   node scripts/catalog/expand.js enrich    # MB aliases/countries, Wikipedia, Spotify ids
 *
 * Design
 * ------
 *  - Discovery breadth comes from many independent sources: curated search
 *    terms (Arabic, classical, jazz, electronic, metal, hip hop, Latin, African,
 *    Asian…), Deezer genre charts and "related artists" graphs, MusicBrainz
 *    country browsing (every ISO country), Apple Music storefront charts,
 *    iTunes search and Spotify (when SPOTIFY_CLIENT_ID/_SECRET secrets exist).
 *  - Every record carries an `ext` map of external identifiers so the importer
 *    can dedupe against the existing database by identifier, not just by text.
 *  - Output is written as gzipped chunks under data/catalog/expansion/ and is
 *    resumable: state.json tracks finished seeds/artists and finished chunks.
 *  - Records are never written for an artist/album id that is already in the
 *    committed catalog files (data/catalog/artists.jsonl / albums.jsonl).
 */
const zlib = require('zlib');
const { ensureDir, sleep, pool, slugify, readNdjson, fs, path } = require('./lib');
const { fold } = require('../../app/lib/normalize');
const P = require('./providers');
/* EXPAND_SEEDS_PATH lets the offline test substitute a tiny seed file; in
   production the curated seeds module is used. */
/* EXPAND_SEEDS_PATH lets the offline test substitute a tiny seed list; accept
   both a .js module (production curations) and a JSON file. */
function loadSeeds() {
  const p = process.env.EXPAND_SEEDS_PATH;
  if (!p) return require('./expansion-seeds');
  if (/^json$/i.test(path.extname(p).slice(1))) return JSON.parse(fs.readFileSync(p, 'utf8'));
  return require(path.resolve(p));
}
const SEEDS = loadSeeds();
const aliasSeeds = require('../search-alias-seeds');

const OUT = path.join(process.cwd(), 'data', 'catalog', 'expansion');
const STATE_FILE = path.join(OUT, 'state.json');
const BASE_CAT = path.join(process.cwd(), 'data', 'catalog');

const MODE = process.argv[2] || 'discover';
const LIMIT = Number(process.env.EXPAND_LIMIT || 500);          // max new artists this run
const ARTISTS_PER_CHUNK = Number(process.env.EXPAND_CHUNK || 200);
const ALBUMS_PER_ARTIST = Number(process.env.EXPAND_ALBUMS_PER_ARTIST || 12);
const ITUNES_SEEDS = Number(process.env.EXPAND_ITUNES_SEEDS || 40);
const MB_COUNTRIES_PER_RUN = Number(process.env.EXPAND_MB_COUNTRIES || 12);
const CHARTS_PER_RUN = Number(process.env.EXPAND_CHARTS || 24);
const MAX_TERMS = Number(process.env.EXPAND_MAX_TERMS || 120);
const EARLIEST_YEAR = Number(process.env.EXPAND_EARLIEST || 1900);
const LATEST_YEAR = Number(process.env.EXPAND_LATEST || 2030);
/* Growth budget: measured ~70 KB per new song in the committed SQLite file
 * (songs + slug index + album links + external ids, vacuumed).  The expansion
 * stops adding albums once the projected database would pass the budget, so
 * the repository always stays safely under GitHub's 100 MB file limit. */
const MAX_DB_MB = Number(process.env.EXPAND_MAX_DB_MB || 78);
const KB_PER_SONG = Number(process.env.EXPAND_KB_PER_SONG || 0.075);
const KB_PER_ALBUM = Number(process.env.EXPAND_KB_PER_ALBUM || 0.9);
function dbSizeMb() {
  try { return fs.statSync(path.join(process.cwd(), 'data', 'fielder.db')).size / 1048576; } catch (e) { return 0; }
}
function pendingChunkStats() {
  let songs = 0, albums = 0;
  try {
    for (const f of fs.readdirSync(OUT)) {
      if (!/^albums-.*\.jsonl(\.gz)?$/.test(f)) continue;
      const txt = zlib.gunzipSync(fs.readFileSync(path.join(OUT, f))).toString('utf8');
      for (const line of txt.split('\n')) {
        if (!line.trim()) continue;
        try { const r = JSON.parse(line); albums++; songs += Array.isArray(r.tracks) ? r.tracks.length : 0; } catch (e) {}
      }
    }
  } catch (e) {}
  return { songs, albums };
}

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return { seedsDone: [], visitedArtists: [], albumDone: [], countryIdx: 0, chartIdx: 0, storefrontIdx: 0, termIdx: 0, itunesIdx: 0, ...s };
  } catch (e) {
    return { seedsDone: [], visitedArtists: [], albumDone: [], countryIdx: 0, chartIdx: 0, storefrontIdx: 0, termIdx: 0, itunesIdx: 0 };
  }
}
function saveState(s) { ensureDir(OUT); fs.writeFileSync(STATE_FILE, JSON.stringify(s)); }

function loadBaseIds() {
  const artists = readNdjson(path.join(BASE_CAT, 'artists.jsonl'));
  const albums = readNdjson(path.join(BASE_CAT, 'albums.jsonl'));
  const ids = new Set(artists.map((a) => String(a.id)));
  const names = new Set(artists.map((a) => fold(a.name).replace(/ /g, '')));
  const albumIds = new Set(albums.map((a) => String(a.id)));
  const albumKeys = new Set(albums.map((a) => a.artist_id + '|' + fold(a.title).replace(/ /g, '')));
  return { artistIds: ids, artistNames: names, albumIds, albumKeys };
}

/* Read everything already written under expansion/ (gz chunks) for dedup. */
function loadExisting(prefix) {
  const ids = new Set();
  const keys = new Set();
  if (!fs.existsSync(OUT)) return { ids, keys };
  for (const f of fs.readdirSync(OUT)) {
    if (!f.startsWith(prefix + '-') || !/\.jsonl\.gz$/.test(f)) continue;
    const txt = zlib.gunzipSync(fs.readFileSync(path.join(OUT, f))).toString('utf8');
    for (const line of txt.split('\n')) {
      if (!line.trim()) continue;
      let r; try { r = JSON.parse(line); } catch (e) { continue; }
      if (prefix === 'artists') {
        if (r.ext && r.ext.deezer) ids.add('d:' + r.ext.deezer);
        if (r.ext && r.ext.musicbrainz) ids.add('m:' + r.ext.musicbrainz);
        if (r.name) keys.add(fold(r.name).replace(/ /g, ''));
      } else {
        if (r.ext && r.ext.deezer) ids.add('d:' + r.ext.deezer);
        if (r.ext && r.ext.musicbrainz) ids.add('m:' + r.ext.musicbrainz);
        if (r.artist_name && r.title) keys.add(fold(r.artist_name).replace(/ /g, '') + '|' + fold(r.title).replace(/ /g, ''));
      }
    }
  }
  return { ids, keys };
}

function chunkWriter(prefix, counterStart = 1) {
  let buf = [];
  let n = counterStart;
  return {
    add(rec) { buf.push(rec); },
    maybeFlush(force) {
        if (!buf.length || (!force && buf.length < ARTISTS_PER_CHUNK)) return 0;
      ensureDir(OUT);
      const file = path.join(OUT, `${prefix}-${String(n).padStart(4, '0')}.jsonl.gz`);
      if (fs.existsSync(file)) n++;
      const out = path.join(OUT, `${prefix}-${String(n).padStart(4, '0')}.jsonl.gz`);
      fs.writeFileSync(out, zlib.gzipSync(Buffer.from(buf.map((r) => JSON.stringify(r)).join('\n') + '\n')));
      const written = buf.length;
      const full = path.join(OUT, `${prefix}-${String(n).padStart(4, '0')}.jsonl.gz`);
      console.log(`wrote ${full} with ${written} records`);
      buf = [];
      n++;
      return written;
    },
  };
}

function normName(s) { return fold(s).replace(/ /g, ''); }

/* True when a provider's artist name is the same artist as the seed/variant we
 * searched for: identical after folding (case, diacritics, spacing) or a member
 * of the same curated spelling/transliteration equivalence class
 * (أم كلثوم ↔ Umm Kulthum).  Ambiguous single words ("Warda" vs "A. Warda")
 * do NOT match, so unrelated artists are never adopted. */
function sameArtistName(a, b) {
  const na = normName(a), nb = normName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const ca = aliasSeeds.equivalenceClass(fold(a));
  const cb = aliasSeeds.equivalenceClass(fold(b));
  return ca != null && ca === cb;
}

/* Names that MusicBrainz/iTunes use as containers, not real artists. */
const NOT_ARTISTS = new Set(['various artists', 'various', '[unknown]', 'unknown', 'unknown artist', '[anonymous]', 'anonymous', 'traditional', 'traditional folk']);

/* ---------------- probe ---------------- */
async function phaseProbe() {
  const results = {};
  const probe = async (name, fn) => {
    try {
      const j = await fn();
      if (j == null) { results[name] = { ok: false, error: 'no data' }; return; }
      const sample = JSON.stringify(j).slice(0, 180);
      results[name] = { ok: true, sample };
    } catch (e) { results[name] = { ok: false, error: e.message }; }
  };
  await probe('deezer.searchArtist', () => P.dz.searchArtist('Radiohead'));
  await probe('deezer.genres', () => P.dz.genres());
  await probe('deezer.chartArtists', () => P.dz.chartArtists(5));
  await probe('musicbrainz.searchArtists', () => P.mb.searchArtists('country:EG', 5));
  await probe('itunes.search', () => P.itunes.search('Fairuz', 'album', 'eg', 3));
  await probe('appleRss', () => P.appleRss.charts('us', 'albums', 5));
  await probe('wikipedia', () => P.wikipedia.summary('Fairuz'));
  await probe('spotify.enabled', async () => ({ enabled: P.spotify.enabled() }));
  if (P.spotify.enabled()) await probe('spotify.search', () => P.spotify.search('Fairuz', 'artist', 2));
  await probe('listenbrainz', () => P.listenbrainz.topRecordingsForArtist('b10bbbfc-cf9e-42e0-be17-e2c3e1d2600d', 2));
  console.log(JSON.stringify(results, null, 2));
  if (process.env.EXPAND_WRITE_PROBE !== '0') {
    ensureDir(path.join(process.cwd(), 'data'));
    fs.writeFileSync(path.join(process.cwd(), 'data', 'provider-probe.json'), JSON.stringify(results, null, 2) + '\n');
  }
}

/* ---------------- discover ---------------- */
/* Candidate queue items: { term } | { dzId } | { mbId } | { name, mbId, storefront } */
async function phaseDiscover() {
  const state = loadState();
  const base = loadBaseIds();
  const existingArtists = loadExisting('artists');
  const visited = new Set(state.visitedArtists.map(String));
  const seedsDone = new Set(state.seedsDone);
  const writer = chunkWriter('artists', 1);
  let added = 0;
  const out = [];

  const accept = (rec) => {
    if (process.env.EXPAND_DEBUG) console.error('candidate', rec && rec.name, rec && rec.ext);
    if (!rec || !rec.name) return false;
    const keyD = rec.ext && rec.ext.deezer ? 'd:' + rec.ext.deezer : null;
    const keyM = rec.ext && rec.ext.musicbrainz ? 'm:' + rec.ext.musicbrainz : null;
    if (keyD && (visited.has(keyD) || existingArtists.ids.has(keyD))) return false;
    if (keyM && (visited.has(keyM) || existingArtists.ids.has(keyM))) return false;
    const nk = normName(rec.name);
    if (!nk || base.artistNames.has(nk) || existingArtists.keys.has(nk)) return false;
    if (keyD) visited.add(keyD);
    if (keyM) visited.add(keyM);
    existingArtists.keys.add(nk);
    out.push(rec);
    writer.add(rec);
    added++;
    return true;
  };

  const flattenTerms = () => {
    const list = [];
    for (const theme of SEEDS.THEMES) for (const term of SEEDS.ARTIST_TERMS[theme]) list.push({ theme, term });
    return list;
  };
  const allTerms = flattenTerms();

  /* ---- source 1: curated term seeds via Deezer + MusicBrainz ---- */
  /* rotate through the term list across runs; each run handles a bounded slice */
  const allPending = allTerms.filter((t) => !seedsDone.has('term:' + t.term));
  const startTi = (state.termIdx || 0) % Math.max(1, allPending.length);
  const rotated = allPending.slice(startTi).concat(allPending.slice(0, startTi));
  const termQueue = rotated.slice(0, MAX_TERMS);
  let termProcessed = 0;
  const processTerm = async (t) => {
    const sres = await P.dz.searchArtist(t.term);
    const candidates = (sres && sres.data) || [];
    const key = normName(t.term);
    const exact = candidates.find((a) => sameArtistName(a.name, t.term));
    const top = exact ? [exact] : [];
    for (const cand of top) {
      if (added >= LIMIT) return;
      const fetched = await P.dz.artist(cand.id);
      const full = fetched && fetched.id ? fetched : cand;
      const ok = accept({
        name: full.name, ext: { deezer: full.id }, source: 'deezer-search',
        picture: full.picture_xl || full.picture_big || null,
        fans: full.nb_fan || 0, albums: full.nb_album || 0, seed: t.term,
      });
      if (ok) {
        /* related artists broadens the graph from every accepted artist */
        const rel = await P.dz.related(full.id, 4);
        if (rel && Array.isArray(rel.data)) {
          for (const r of rel.data) {
            if (added >= LIMIT) break;
            const rf0 = await P.dz.artist(r.id); const rf = rf0 && rf0.id ? rf0 : r;
            accept({ name: rf.name, ext: { deezer: rf.id }, source: 'deezer-related',
              picture: rf.picture_xl || rf.picture_big || null, fans: rf.nb_fan || 0, albums: rf.nb_album || 0, seed: t.term });
          }
        }
      }
    }
    /* MusicBrainz search for the same term adds artists Deezer lacks */
    if (added < LIMIT) {
      const mb = await P.mb.searchArtists(t.term, 5);
      for (const a of (mb && mb.artists) || []) {
        if (added >= LIMIT) break;
        if (a.score < 80) continue;
        if (!a.name || NOT_ARTISTS.has(String(a.name).toLowerCase())) continue;
        /* only the artist we actually searched for, never a fuzzy neighbour */
        if (!sameArtistName(a.name, t.term)) continue;
        accept({ name: a.name, ext: { musicbrainz: a.id }, source: 'musicbrainz-search',
          mbType: a.type || null, area: a.area ? a.area.name : null, begin: a['life-span'] ? a['life-span'].begin : null,
          seed: t.term });
      }
    }
    seedsDone.add('term:' + t.term);
    termProcessed++;
    state.termIdx = allTerms.findIndex((x) => x.term === t.term) + 1;
  };
  for (const t of termQueue) {
    if (added >= LIMIT) break;
    await processTerm(t);
    if (termProcessed % 10 === 0) { writer.maybeFlush(false); saveState({ ...state, seedsDone: [...seedsDone], visitedArtists: [...visited], termIdx: state.termIdx }); console.log('discover terms:', termProcessed, 'new artists:', added); }
  }
  writer.maybeFlush(true);
  saveState({ ...state, seedsDone: [...seedsDone], visitedArtists: [...visited], termIdx: state.termIdx });

  /* ---- source 2: Deezer genre charts (broad catalogue by genre) ---- */
  if (added < LIMIT && process.env.EXPAND_DEEZER_GENRES !== '0') {
    const genres = await P.dz.genres();
    for (const g of (genres && genres.data) || []) {
      if (added >= LIMIT) break;
      for (let offset = 0; offset < 100 && added < LIMIT; offset += 50) {
        const res = await P.dz.genreArtists(g.id, 50, offset);
        for (const a of (res && res.data) || []) {
          if (added >= LIMIT) break;
          const ok = accept({ name: a.name, ext: { deezer: a.id }, source: 'deezer-genre:' + g.name,
            picture: a.picture_xl || a.picture_big || null, fans: a.nb_fan || 0, albums: a.nb_album || 0 });
          if (ok && added <= 30) {
            const rel = await P.dz.related(a.id, 2);
            for (const r of (rel && rel.data) || []) {
              if (added >= LIMIT) break;
              accept({ name: r.name, ext: { deezer: r.id }, source: 'deezer-genre-related:' + g.name,
                picture: r.picture_xl || r.picture_big || null, fans: r.nb_fan || 0, albums: r.nb_album || 0 });
            }
          }
        }
      }
      writer.maybeFlush(false);
      saveState({ ...state, seedsDone: [...seedsDone], visitedArtists: [...visited] });
    }
  }

  /* ---- source 3: MusicBrainz by country (all countries, rotated per run) ---- */
  if (added < LIMIT && process.env.EXPAND_MB_COUNTRIES !== '0') {
    let ci = state.countryIdx || 0;
    for (let n = 0; n < MB_COUNTRIES_PER_RUN && added < LIMIT; n++, ci++) {
      const cc = SEEDS.COUNTRIES[ci % SEEDS.COUNTRIES.length];
      const res = await P.mb.searchArtists(`country:${cc}`, 100, 0);
      for (const a of (res && res.artists) || []) {
        if (added >= LIMIT) break;
        if (a.score < 70) continue;
        if (!a.name || NOT_ARTISTS.has(String(a.name).toLowerCase())) continue;
        if (a.type && a.type !== 'Person' && a.type !== 'Group' && a.type !== 'Orchestra' && a.type !== 'Choir') continue;
        accept({ name: a.name, ext: { musicbrainz: a.id }, source: 'musicbrainz-country:' + cc,
          mbType: a.type || null, area: a.area ? a.area.name : null, country: cc,
          begin: a['life-span'] ? a['life-span'].begin : null, seed: cc });
      }
      writer.maybeFlush(false);
      saveState({ ...state, seedsDone: [...seedsDone], visitedArtists: [...visited], countryIdx: ci });
    }
  }

  /* ---- source 4: Apple Music storefront charts ---- */
  if (added < LIMIT && process.env.EXPAND_CHARTS !== '0') {
    let ci = state.chartIdx || 0;
    let sf = state.storefrontIdx || 0;
    for (let n = 0; n < CHARTS_PER_RUN && added < LIMIT; n++, ci++) {
      const cc = SEEDS.STOREFRONTS[sf % SEEDS.STOREFRONTS.length];
      for (const kind of ['albums', 'songs']) {
        if (added >= LIMIT) break;
        const chart = await P.appleRss.charts(cc, kind, 50);
        const list = chart && chart.feed && chart.feed.results ? chart.feed.results : [];
        for (const item of list) {
          if (added >= LIMIT) break;
          const artistName = item.artistName;
          if (!artistName) continue;
          const nk = normName(artistName);
          if (base.artistNames.has(nk) || existingArtists.keys.has(nk)) continue;
          /* resolve the chart's artist on Deezer so albums/tracks can be fetched in one pass */
          const sres = await P.dz.searchArtist(artistName);
          const cand = sres && sres.data && sres.data.find((a) => sameArtistName(a.name, artistName));
          if (!cand) continue;
          const f0 = await P.dz.artist(cand.id); const full = f0 && f0.id ? f0 : cand;
          accept({ name: full.name, ext: { deezer: full.id }, source: 'apple-chart:' + cc + ':' + kind,
            picture: full.picture_xl || full.picture_big || null, fans: full.nb_fan || 0, albums: full.nb_album || 0, seed: artistName });
        }
      }
      sf++;
      saveState({ ...state, seedsDone: [...seedsDone], visitedArtists: [...visited], chartIdx: ci, storefrontIdx: sf });
    }
  }

  /* ---- source 5: iTunes Search (language/region terms) ---- */
  if (added < LIMIT && process.env.EXPAND_ITUNES !== '0') {
    let ti = state.itunesIdx || 0;
    let done = 0;
    for (; ti < allTerms.length && done < ITUNES_SEEDS && added < LIMIT; ti++) {
      const t = allTerms[ti];
      if (seedsDone.has('itunes:' + t.term)) continue;
      const cc = SEEDS.STOREFRONTS[ti % SEEDS.STOREFRONTS.length];
      const res = await P.itunes.search(t.term, 'album', cc, 10);
      for (const r of (res && res.results) || []) {
        if (added >= LIMIT) break;
        const artistName = r.artistName;
        if (!artistName || NOT_ARTISTS.has(String(artistName).toLowerCase())) continue;
        if (!sameArtistName(artistName, t.term)) continue;
        const nk = normName(artistName);
        if (base.artistNames.has(nk) || existingArtists.keys.has(nk)) continue;
        /* create the artist with the iTunes identifier; Deezer resolution
           happens in the albums phase if possible */
        accept({ name: artistName, ext: { itunes_artist: r.artistId }, source: 'itunes-search:' + cc,
          seed: t.term, itunes_artist_id: r.artistId });
      }
      seedsDone.add('itunes:' + t.term);
      done++;
      state.itunesIdx = ti;
      saveState({ ...state, seedsDone: [...seedsDone], visitedArtists: [...visited], itunesIdx: state.itunesIdx });
    }
  }

  /* ---- source 6: Spotify (optional, when credentials are configured) ---- */
  if (added < LIMIT && P.spotify.enabled() && process.env.EXPAND_SPOTIFY !== '0') {
    const spotifyTerms = allTerms.slice(0, 60);
    for (const t of spotifyTerms) {
      if (added >= LIMIT) break;
      const res = await P.spotify.search(t.term, 'artist', 5);
      for (const a of (res && res.artists && res.artists.items) || []) {
        if (added >= LIMIT) break;
        const sres = await P.dz.searchArtist(a.name);
        const cand = sres && sres.data && sres.data.find((x) => sameArtistName(x.name, a.name));
        const full = cand ? ((await P.dz.artist(cand.id)) || cand) : null;
        accept({ name: a.name, ext: { spotify: a.id, deezer: full ? full.id : undefined }, source: 'spotify-search',
          picture: (full && full.picture_xl) || (a.images && a.images[0] ? a.images[0].url : null),
          fans: (full && full.nb_fan) || a.followers ? a.followers.total : 0, albums: (full && full.nb_album) || 0, seed: t.term });
      }
    }
  }

  writer.maybeFlush(true);
  state.seedsDone = [...seedsDone];
  state.visitedArtists = [...visited];
  saveState(state);
  console.log('discover done: new artists written =', added);
}

/* ---------------- albums ---------------- */
function rankType(t) { return t === 'album' ? 0 : t === 'ep' ? 1 : t === 'single' ? 2 : 3; }

async function phaseAlbums() {
  const state = loadState();
  const base = loadBaseIds();
  const existingAlbums = loadExisting('albums');
  const done = new Set(state.albumDone || []);

  const baseMb = dbSizeMb();
  const pending = pendingChunkStats();
  const projected = baseMb + pending.albums * KB_PER_ALBUM / 1024 + pending.songs * KB_PER_SONG / 1024;
  if (MAX_DB_MB && projected > MAX_DB_MB) {
    console.log(`budget reached: db ${baseMb.toFixed(1)} MB + pending ${pending.songs} songs ≈ ${projected.toFixed(1)} MB > ${MAX_DB_MB} MB — no albums fetched this run`);
    return;
  }
  const songBudget = MAX_DB_MB ? Math.max(0, Math.floor((MAX_DB_MB - baseMb) * 1024 / KB_PER_SONG) - pending.songs) : Infinity;
  const albumBudget = MAX_DB_MB ? Math.max(0, Math.floor((MAX_DB_MB - baseMb) * 1024 / KB_PER_ALBUM) - pending.albums) : Infinity;

  /* all expansion artists, newest chunks last so runs work through in order */
  const files = fs.existsSync(OUT) ? fs.readdirSync(OUT).filter((f) => /^artists-.*\.jsonl\.gz$/.test(f)).sort() : [];
  const artists = [];
  for (const f of files) {
    const txt = zlib.gunzipSync(fs.readFileSync(path.join(OUT, f))).toString('utf8');
    for (const line of txt.split('\n')) { if (line.trim()) { try { artists.push(JSON.parse(line)); } catch (e) {} } }
  }
  const writer = chunkWriter('albums', 1);
  let doneCount = 0, albumCount = 0, artistCount = 0, songsThisRun = 0;
  const artistKey = (a) => (a.ext && a.ext.deezer ? 'd:' + a.ext.deezer : a.ext && a.ext.musicbrainz ? 'm:' + a.ext.musicbrainz : 'n:' + normName(a.name));

  for (const artist of artists) {
    const ak = artistKey(artist);
    if (done.has(ak)) continue;
    if (artistCount >= LIMIT / 2) break;
    artistCount++;

    /* resolve a Deezer id if the artist came from another source */
    let dzId = artist.ext && artist.ext.deezer;
    if (!dzId) {
      const sres = await P.dz.searchArtist(artist.name);
      const best = (sres && sres.data && sres.data.find((a) => sameArtistName(a.name, artist.name))) || null;
      if (best) dzId = best.id;
    }
    let wroteForArtist = 0;
    let hadUntriedReleases = false;
    if (dzId) {
      const list = await P.dz.artistAlbums(dzId, 100);
      hadUntriedReleases = ((list && list.data) || []).some((a) => a.title && !base.albumIds.has(String(a.id)) && !existingAlbums.ids.has('d:' + a.id));
      const seenTitles = new Set();
      const picks = ((list && list.data) || [])
        .filter((a) => a.title)
        .sort((a, b) => rankType(a.record_type) - rankType(b.record_type))
        .filter((a) => {
          const k = fold(a.title).replace(/ /g, '');
          if (!k || seenTitles.has(k)) return false;
          seenTitles.add(k);
          return true;
        })
        .slice(0, ALBUMS_PER_ARTIST);
      for (const item of picks) {
        if (base.albumIds.has(String(item.id)) || existingAlbums.ids.has('d:' + item.id)) continue;
        const album = await P.dz.album(item.id);
        if (!album || !album.tracks) continue;
        /* the release must belong to the Deezer artist we fetched it for:
           id comparison is exact and survives alternate-script names
           (e.g. "Kadim Al Sahir" releases listed as "كاظم الساهر") */
        if (album.artist && album.artist.id != null && Number(album.artist.id) !== Number(dzId)) continue;
        const year = album.release_date ? Number(String(album.release_date).slice(0, 4)) : null;
        if (year && (year < EARLIEST_YEAR || year > LATEST_YEAR)) continue;
        const tracks = (album.tracks.data || []).map((t) => {
          const row = {
            id: t.id, title: t.title, duration: t.duration, rank: t.rank || 0,
            position: t.track_position, disk: t.disk_number, explicit: t.explicit_lyrics ? 1 : 0,
          };
          if (t.artist && album.artist && t.artist.id !== album.artist.id) row.artist = t.artist.name;
          if (t.isrc) row.isrc = t.isrc;
          return row;
        });
        const rec = {
          id: album.id,
          title: album.title,
          artist_id: album.artist ? album.artist.id : dzId,
          artist_name: album.artist ? album.artist.name : artist.name,
          cover: album.cover_xl || album.cover_big || null,
          cover_med: album.cover_big || album.cover_medium || null,
          release_date: album.release_date || null,
          type: album.record_type || 'album',
          tracks_n: album.nb_tracks || tracks.length,
          duration: album.duration || 0,
          label: album.label || null,
          genres: (album.genres && album.genres.data ? album.genres.data : []).map((g) => g.name),
          fans: album.fans || 0,
          upc: album.upc || null,
          link: album.link || null,
          tracks,
          ext: { deezer: album.id, artist_deezer: album.artist ? album.artist.id : dzId,
            musicbrainz: album.mbid || undefined, spotify: album.spotify || undefined,
            artist_musicbrainz: artist.ext && artist.ext.musicbrainz ? artist.ext.musicbrainz : undefined },
        };
        if (albumCount >= albumBudget || songsThisRun + tracks.length > songBudget) { console.log('budget cap reached while fetching albums — stopping'); break; }
        writer.add(rec);
        existingAlbums.ids.add('d:' + album.id);
        albumCount++; wroteForArtist++; songsThisRun += tracks.length;
      }
    }
    /* An artist is only marked done when their catalog was actually handled:
       releases were written, or Deezer has no untried releases for them, or no
       Deezer match exists at all (MusicBrainz-only artists: release groups
       carry no tracklists, so their albums arrive once another provider has a
       release with tracks).  A run that stopped on the budget cap leaves the
       artist pending so the next run picks them up. */
    const budgetHit = albumCount >= albumBudget || songsThisRun >= songBudget;
    if (!wroteForArtist && budgetHit) {
      /* stopped before this artist's releases were written: keep them pending */
      artistCount--;
      break;
    }
    if (!wroteForArtist && dzId && hadUntriedReleases) {
      artistCount--;
      continue;
    }

    done.add(ak);
    doneCount++;
    if (doneCount % 10 === 0) {
      writer.maybeFlush(false);
      saveState({ ...state, albumDone: [...done] });
      console.log('albums phase: artists', doneCount, 'albums written', albumCount);
    }
    if (albumCount >= LIMIT || albumCount >= albumBudget || songsThisRun >= songBudget) break;
  }
  writer.maybeFlush(true);
  saveState({ ...state, albumDone: [...done] });
  console.log('albums phase done: artists', doneCount, 'albums', albumCount);
}

/* ---------------- enrich (MusicBrainz aliases + countries, Wikipedia) ---------------- */
async function phaseEnrich() {
  const state = loadState();
  const done = new Set(state.enrichDone || []);
  const files = fs.existsSync(OUT) ? fs.readdirSync(OUT).filter((f) => /^artists-.*\.jsonl\.gz$/.test(f)).sort() : [];
  const artists = [];
  for (const f of files) {
    const txt = zlib.gunzipSync(fs.readFileSync(path.join(OUT, f))).toString('utf8');
    for (const line of txt.split('\n')) { if (line.trim()) { try { artists.push(JSON.parse(line)); } catch (e) {} } }
  }
  const writer = chunkWriter('enrich', 1);
  let n = 0;
  for (const a of artists) {
    if (n >= LIMIT) break;
    const key = a.ext && a.ext.musicbrainz ? 'm:' + a.ext.musicbrainz : 'd:' + (a.ext && a.ext.deezer);
    if (done.has(key)) continue;
    const rec = { name: a.name, ext: a.ext || {}, mbid: null, aliases: [], genres: [], area: null, country: null, begin: null, type: null, bio: null, wiki: null, wikipedia: null, description: null };
    if (a.ext && a.ext.musicbrainz) {
      const m = await P.mb.artist(a.ext.musicbrainz);
      if (m) {
        rec.mbid = m.id;
        rec.country = m.country || null;
        rec.area = m.area ? m.area.name : null;
        rec.begin = m['life-span'] ? m['life-span'].begin : null;
        rec.type = m.type || null;
        rec.genres = (m.genres || []).slice(0, 6).map((g) => g.name);
        rec.aliases = (m.aliases || []).filter((x) => x.name && normName(x.name) !== normName(a.name)).slice(0, 8).map((x) => x.name);
        rec.type_alias = (m.aliases || []).filter((x) => x.name === a.name && x.type).map((x) => x.type)[0] || null;
      }
    }
    if (!rec.mbid) {
      const s = await P.mb.searchArtists(a.name, 5);
      const key2 = normName(a.name);
      const best = (s && s.artists && s.artists.find((x) => normName(x.name) === key2)) || null;
      if (best) {
        const m = await P.mb.artist(best.id);
        if (m) {
          rec.mbid = m.id; rec.country = m.country || null; rec.area = m.area ? m.area.name : null;
          rec.begin = m['life-span'] ? m['life-span'].begin : null; rec.type = m.type || null;
          rec.genres = (m.genres || []).slice(0, 6).map((g) => g.name);
          rec.aliases = (m.aliases || []).filter((x) => x.name && normName(x.name) !== normName(a.name)).slice(0, 8).map((x) => x.name);
        }
      }
    }
    /* Wikipedia summary (try language editions when country suggests one).
       Only accept text that is clearly about a music artist — disambiguation
       pages ("Topics referred to by the same term", "may refer to"), place
       names, plant genera and unrelated people are ignored. */
    const MUSIC_RE = /singer|musician|band\b|composer|rapper|songwriter|record producer|d\.?j\b|orchestra|ensemble|choir|vocalist|guitarist|pianist|violinist|drummer|oud|violin|qanun|composer|musical artist|music group|duo|trio|quartet|album|recording artist|pop |rock |jazz |hip hop|classical|folk|مغن|موسيق|ملحن|عازف|فرقة|مطرب|مطربة|ألبوم/i;
    const DISAMBIG_RE = /topics referred to by the same term|may refer to|disambiguation|name list|surname list|given name|family name|genus of|species of|state in|village|municipality|unincorporated community|city in|town in|river in/i;
    const langs = ['en'];
    if (rec.country === 'EG' || rec.country === 'LB' || rec.country === 'SY' || rec.country === 'SA') langs.push('ar');
    if (rec.country === 'FR') langs.push('fr');
    if (rec.country === 'ES' || rec.country === 'MX' || rec.country === 'AR') langs.push('es');
    for (const lang of langs) {
      const w = await P.wikipedia.summary(a.name, lang);
      if (!w) continue;
      const desc = String(w.description || '');
      const extract = String(w.extract || '');
      if (DISAMBIG_RE.test(desc) || DISAMBIG_RE.test(extract.slice(0, 400))) continue;
      if (!MUSIC_RE.test(desc) && !MUSIC_RE.test(extract.slice(0, 600))) continue;
      rec.bio = extract; rec.wiki = w.image; rec.wikipedia = w.page; rec.description = desc;
      break;
    }
    writer.add(rec);
    done.add(key);
    n++;
    if (n % 10 === 0) { writer.maybeFlush(false); saveState({ ...state, enrichDone: [...done] }); console.log('enrich', n); }
  }
  writer.maybeFlush(true);
  saveState({ ...state, enrichDone: [...done], visitedArtists: state.visitedArtists });
  console.log('enrich done:', n);
}

(async () => {
  ensureDir(OUT);
  if (MODE === 'probe') await phaseProbe();
  else if (MODE === 'discover') await phaseDiscover();
  else if (MODE === 'albums') await phaseAlbums();
  else if (MODE === 'enrich') await phaseEnrich();
  else { console.error('unknown mode', MODE); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
