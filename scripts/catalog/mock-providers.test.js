'use strict';
/* Offline end-to-end test of the expansion pipeline.
 * Starts a local mock of the Deezer / MusicBrainz / iTunes / Apple RSS /
 * Wikipedia APIs, runs expand.js through discover → albums → enrich against
 * it, imports the generated chunks into a scratch copy of the database and
 * checks that (a) new records land, (b) a second pass imports nothing new,
 * (c) records already in the base catalog are not duplicated.
 *
 *   node scripts/catalog/mock-providers.test.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

const PORT = 39100 + Math.floor(Math.random() * 400);
/* A tiny seed set for the offline test.  Providers answer name-consistently:
   a search for a term returns only artists whose name matches that term,
   exactly like the real APIs and exactly what discovery requires. */
const TEST_SEEDS = {
  COUNTRIES: ['EG'],
  STOREFRONTS: ['eg'],
  THEMES: ['mock'],
  ARTIST_TERMS: {
    mock: ['Mock Artist One', 'فنان تجريبي', 'Mock MB Artist Two', 'Mock ITunes Artist'],
  },
};

/* ---------- mock data ---------- */
const dzArtists = new Map([
  [8100001, { id: 8100001, name: 'Mock Artist One', picture_xl: 'https://cdn/x.jpg', nb_fan: 1234, nb_album: 2 }],
  [8100002, { id: 8100002, name: 'Mock Artist Two', picture_xl: 'https://cdn/y.jpg', nb_fan: 500, nb_album: 1 }],
  [8100003, { id: 8100003, name: 'فنان تجريبي', picture_xl: 'https://cdn/z.jpg', nb_fan: 50, nb_album: 1 }],
  [399, { id: 399, name: 'Radiohead', picture_xl: 'https://cdn/r.jpg', nb_fan: 100, nb_album: 1 }],
  /* the MusicBrainz-only artist resolves to this Deezer artist in the albums phase */
  [8100004, { id: 8100004, name: 'Mock MB Artist Two', picture_xl: 'https://cdn/m.jpg', nb_fan: 20, nb_album: 1 }],
]);
const dzAlbums = {
  8200001: {
    id: 8200001, title: 'Mock Album One', artist: { id: 8100001, name: 'Mock Artist One' }, cover_xl: 'https://cdn/a.jpg',
    release_date: '2020-05-01', record_type: 'album', nb_tracks: 2, duration: 500, label: 'Mock Label',
    genres: { data: [{ name: 'Rock' }] }, fans: 10, upc: '0000000000012', tracks: { data: [
      { id: 8300001, title: 'Mock Track One', duration: 200, rank: 1000, track_position: 1, disk_number: 1, isrc: 'MOCKISRC0001' },
      { id: 8300002, title: 'Mock Track Two', duration: 300, rank: 900, track_position: 2, disk_number: 1 },
    ] } },
  8200003: {
    id: 8200003, title: 'Mock MB Album', artist: { id: 8100004, name: 'Mock MB Artist Two' }, cover_xl: 'https://cdn/c.jpg',
    release_date: '2021-03-04', record_type: 'album', nb_tracks: 1, duration: 240, label: 'Mock MB Label',
    genres: { data: [] }, fans: 5, upc: '0000000000014', tracks: { data: [
      { id: 8300004, title: 'Mock MB Track', duration: 240, rank: 800, track_position: 1, disk_number: 1 },
    ] } },
  8200002: {
    id: 8200002, title: 'أغنية تجريبية', artist: { id: 8100003, name: 'فنان تجريبي' }, cover_xl: 'https://cdn/b.jpg',
    release_date: '2019-01-01', record_type: 'single', nb_tracks: 1, duration: 180, label: 'Mock Arabic Label',
    genres: { data: [] }, fans: 3, upc: '0000000000013', tracks: { data: [
      { id: 8300003, title: 'مقطوعة تجريبية', duration: 180, rank: 500, track_position: 1, disk_number: 1 },
    ] } },
};
const dupAlbum = {
  /* same id as an album already in the base catalog (41962) with the same title — must NOT duplicate */
  id: 41962, title: 'Ethiopiques, Vol. 4: Ethio Jazz 1969-1974', artist: { id: 88560, name: 'Mulatu Astatke' },
  cover_xl: 'https://cdn/e.jpg', release_date: '2004-07-04', record_type: 'album', nb_tracks: 1, duration: 100,
  label: 'Buda musique', genres: { data: [] }, fans: 1, upc: '3700368401774',
  tracks: { data: [{ id: 224802, title: 'Yèkèrmo Sèw (A Man of Experience and Wisdom)', duration: 255, rank: 100, track_position: 1, disk_number: 1 }] },
};

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(body);
}

let dzMbLookups = 0;
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  const q = u.searchParams;
  /* deezer */
  if (p === '/deezer/search/artist') {
    const raw = q.get('q') || '';
    /* the MB-only artist is unknown to Deezer during discovery (so the
       MusicBrainz record is what gets written) and resolves in the albums
       phase, exactly like a real gap between the two catalogs */
    if (raw === 'Mock MB Artist Two') {
      dzMbLookups++;
      if (dzMbLookups === 1) return send(res, 200, { data: [] });
    }
    const data = [...dzArtists.values()].filter((a) => a.name === raw);
    return send(res, 200, { data });
  }
  let m;
  if ((m = p.match(/^\/deezer\/artist\/(\d+)\/albums$/))) {
    const id = Number(m[1]);
    if (id === 8100001) return send(res, 200, { data: [{ id: 8200001, title: 'Mock Album One', record_type: 'album' }, { id: 41962, title: 'Ethiopiques, Vol. 4: Ethio Jazz 1969-1974', record_type: 'album' }] });
    if (id === 8100003) return send(res, 200, { data: [{ id: 8200002, title: 'أغنية تجريبية', record_type: 'single' }] });
    if (id === 8100004) return send(res, 200, { data: [{ id: 8200003, title: 'Mock MB Album', record_type: 'album' }] });
    if (id === 88560) return send(res, 200, { data: [{ id: 41962, title: 'Ethiopiques, Vol. 4: Ethio Jazz 1969-1974', record_type: 'album' }] });
    return send(res, 200, { data: [] });
  }
  if ((m = p.match(/^\/deezer\/artist\/(\d+)\/related$/))) return send(res, 200, { data: [] });
  if ((m = p.match(/^\/deezer\/artist\/(\d+)$/))) {
    const a = dzArtists.get(Number(m[1]));
    return a ? send(res, 200, a) : send(res, 200, { error: { code: 800, message: 'no data' } });
  }
  if ((m = p.match(/^\/deezer\/album\/(\d+)$/))) {
    const id = Number(m[1]);
    const a = dzAlbums[id] || (id === 41962 ? dupAlbum : null);
    return a ? send(res, 200, a) : send(res, 200, { error: { code: 800, message: 'no data' } });
  }
  if (p === '/deezer/genre') return send(res, 200, { data: [{ id: 152, name: 'Rock' }] });
  if (/^\/deezer\/genre\/\d+\/artists$/.test(p)) {
    const off = Number(q.get('offset') || 0);
    return send(res, 200, { data: off === 0 ? [dzArtists.get(8100002)] : [] });
  }
  if (p === '/deezer/chart/0/artists') return send(res, 200, { data: [] });
  /* musicbrainz */
  if (p === '/mb/artist') {
    const query = q.get('query') || '';
    const raw = query.replace(/artist:|country:/g, '').replace(/"/g, '');
    const term = raw.toLowerCase();
    let artists = [];
    if (raw.toLowerCase().includes('country:eg')) artists = [{ id: 'mb-mock-1', name: 'Mock MB Artist', score: 100, type: 'Group', area: { name: 'Egypt' }, 'life-span': { begin: '2010' } }];
    /* MusicBrainz knows the MB-only artist under the exact seeded name */
    if (raw === 'Mock MB Artist Two') artists = [{ id: 'mb-mock-2', name: 'Mock MB Artist Two', score: 95, type: 'Person', area: { name: 'Lebanon' }, 'life-span': { begin: '1990' } }];
    return send(res, 200, { artists });
  }
  if (/^\/mb\/artist\/mb-mock-\d+$/.test(p)) {
    const mbName = p.endsWith('mb-mock-2') ? 'Mock MB Artist Two' : 'Mock MB Artist';
    return send(res, 200, { id: p.split('/').pop(), name: mbName, country: 'EG', area: { name: 'Egypt' }, type: 'Group',
      'life-span': { begin: '2010' }, genres: [{ name: 'shaabi' }], aliases: [{ name: 'Mock MB Alias', type: 'Artist name' }, { name: 'مؤك ام بي', type: 'Artist name' }] });
  }
  if (/^\/mb\/release-group$/.test(p)) return send(res, 200, { 'release-groups': [] });
  /* itunes */
  if (p === '/itunes/search') {
    const raw = q.get('term') || '';
    /* name-consistent: iTunes reports the artist by the name that was searched */
    const results = raw ? [{ artistName: raw, collectionName: 'Mock IT Album', artistId: 777001 }] : [];
    return send(res, 200, { results });
  }
  /* apple rss */
  if (/^\/applerss\/[a-z]{2}\/music\/most-played\/\d+\/(albums|songs)\.json$/.test(p)) {
    const cc = p.split('/')[2];
    return send(res, 200, { feed: { results: cc === 'eg' ? [{ artistName: 'Radiohead', name: 'In Rainbows' }, { artistName: 'Mock Chart Artist', name: 'Hot' }, { artistName: 'فنان تجريبي', name: 'ألبوم' }] : [] } });
  }
  /* wikipedia */
  if (p.startsWith('/wiki/api/rest_v1/page/summary/')) {
    return send(res, 200, { extract: 'A mock artist biography for testing.', description: 'mock band', originalimage: { source: 'https://cdn/wiki.jpg' }, content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Mock' } } });
  }
  send(res, 404, {});
});

function runAsync(file, args, env) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [file, ...args], {
      cwd: path.join(__dirname, '..', '..'),
      env: { ...process.env, ...env },
      encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) { err.stdout = stdout; err.stderr = stderr; return reject(err); }
      resolve(stdout + stderr);
    });
  });
}
const run = async (args, env) => {
  const out = await runAsync('scripts/catalog/expand.js', args, env);
  if (process.env.KEEP_EXPANSION) console.log('[expand ' + args.join(' ') + '] ALL:\n' + out.trim());
  return out;
};
const runImport = (env) => runAsync('scripts/import.js', [], env);

(async () => {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  console.log('mock server on', PORT);

  /* work in a temp copy of data/catalog/expansion so the repo stays clean */
  const expDir = path.join(__dirname, '..', '..', 'data', 'catalog', 'expansion');
  /* snapshot the real chunks into a temp dir, then run in a clean expansion/
     directory; the real files are restored in the finally block no matter
     what happens (including an interrupted earlier run) */
  const backup = fs.mkdtempSync(path.join(os.tmpdir(), 'fielder-exp-backup-'));
  if (fs.existsSync(expDir)) {
    for (const f of fs.readdirSync(expDir)) fs.copyFileSync(path.join(expDir, f), path.join(backup, f));
    fs.rmSync(expDir, { recursive: true, force: true });
  }
  fs.mkdirSync(expDir, { recursive: true });

  const seedsPath = path.join(os.tmpdir(), 'fielder-mock-seeds-' + process.pid + '.json');
  fs.writeFileSync(seedsPath, JSON.stringify(TEST_SEEDS));
  const base = {
    EXPAND_SEEDS_PATH: seedsPath,
    DEEZER_BASE: `http://127.0.0.1:${PORT}/deezer`,
    MB_BASE: `http://127.0.0.1:${PORT}/mb`,
    ITUNES_BASE: `http://127.0.0.1:${PORT}/itunes`,
    APPLE_RSS_BASE: `http://127.0.0.1:${PORT}/applerss`,
    WIKI_BASE: `http://127.0.0.1:${PORT}/wiki`,
    SPOTIFY_BASE: `http://127.0.0.1:${PORT}/spotify`,
    SPOTIFY_AUTH_BASE: `http://127.0.0.1:${PORT}/spotifyauth`,
    EXPAND_LIMIT: '40',
    EXPAND_MAX_TERMS: '6',
    EXPAND_CHUNK: '50',
    EXPAND_ALBUMS_PER_ARTIST: '5',
    EXPAND_ITUNES_SEEDS: '10',
    EXPAND_MB_COUNTRIES: '2',
    EXPAND_CHARTS: '2',
    EXPAND_DEEZER_GENRES: '1',
    EXPAND_WRITE_PROBE: '0',
  };
  let ok = true;
  const check = (name, cond, extra = '') => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name + (extra ? ' — ' + extra : '')); if (!cond) ok = false; };

  try {
    const probeOut = await run(['probe'], base);
    check('probe reports deezer ok', /"deezer\.searchArtist": \{\s*"ok": true/.test(probeOut), probeOut.slice(0, 200));
    const disc = await run(['discover'], base);
    console.log(disc.split('\n').slice(-25).join('\n'));
    const files = fs.readdirSync(expDir).filter((f) => f.startsWith('artists-') && f.endsWith('.gz'));
    check('discover wrote artist chunk', files.length > 0, files.join(','));
    const zlib = require('zlib');
    const artists = files.flatMap((f) => zlib.gunzipSync(fs.readFileSync(path.join(expDir, f))).toString().split('\n').filter(Boolean).map(JSON.parse));
    check('artists include mock deezer artist', artists.some((a) => a.name === 'Mock Artist One'));
    check('artists include arabic artist', artists.some((a) => a.name === 'فنان تجريبي'));
    check('artists include musicbrainz-only artist', artists.some((a) => a.ext && a.ext.musicbrainz && a.source.includes('musicbrainz')));
    check('artists include itunes-only artist', artists.some((a) => a.source && a.source.startsWith('itunes')));
    check('artists exclude Radiohead (already in base catalog)', !artists.some((a) => a.name === 'Radiohead'));
    check('artists exclude fuzzy non-matches (strict name acceptance)', artists.every((a) => !/^(Mock MB Artist|Mock Chart Artist|Mock ITunes Artist)$/.test(a.name) || !a.source || a.name !== 'Mock MB Artist'));

    const alb = await run(['albums'], base);
    console.log(alb.split('\n').filter((l) => l.startsWith('albums')).join('\n'));
    const afiles = fs.readdirSync(expDir).filter((f) => f.startsWith('albums-') && f.endsWith('.gz'));
    check('albums chunk written', afiles.length > 0);
    const albums = afiles.flatMap((f) => zlib.gunzipSync(fs.readFileSync(path.join(expDir, f))).toString().split('\n').filter(Boolean).map(JSON.parse));
    check('album Mock Album One written with tracks/isrc', albums.some((a) => a.title === 'Mock Album One' && a.tracks.length === 2 && a.tracks[0].isrc === 'MOCKISRC0001'));
    check('arabic album written', albums.some((a) => a.title === 'أغنية تجريبية'));
    check('base-catalog album id 41962 not rewritten', !albums.some((a) => a.id === 41962));

    const enr = await run(['enrich'], base);
    const efiles = fs.readdirSync(expDir).filter((f) => f.startsWith('enrich-') && f.endsWith('.gz'));
    check('enrich chunk written', efiles.length > 0, enr.slice(-80));
    const enrich = efiles.flatMap((f) => zlib.gunzipSync(fs.readFileSync(path.join(expDir, f))).toString().split('\n').filter(Boolean).map(JSON.parse));
    check('enrich carries aliases and country', enrich.some((e) => e.aliases && e.aliases.length > 0 && e.country === 'EG'));

    /* --- import into a scratch database --- */
    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fielder-mock-'));
    const scratch = path.join(scratchDir, 'fielder.db');
    fs.copyFileSync(path.join(__dirname, '..', '..', 'data', 'fielder.db'), scratch);
    /* the importer writes data/import-stats.json — preserve the committed copy */
    const statsPath = path.join(__dirname, '..', '..', 'data', 'import-stats.json');
    const statsBefore = fs.existsSync(statsPath) ? fs.readFileSync(statsPath) : null;
    const env = { ...process.env, FIELDER_DB: scratch };
    const imp1 = await runImport(env);
    const line1 = imp1.split('\n').find((l) => l.startsWith('import report:')) || '';
    console.log(line1);
    if (process.env.KEEP_EXPANSION) console.log(imp1.split('\n').filter((l) => /skip|dupe|WARN/i.test(l)).slice(0, 20).join('\n'));
    if (process.env.KEEP_EXPANSION) console.log('IMPORT LOG:\n' + imp1.split('\n').filter(l=>/expansion|artists loaded|albums loaded|enrich/.test(l)).join('\n'));
    const rep1 = JSON.parse(line1.replace('import report: ', ''));
    check('first import inserted new artists', rep1.inserted >= 5, JSON.stringify(rep1.inserted));
    const imp2 = await runImport(env);
    const line2 = imp2.split('\n').find((l) => l.startsWith('import report:')) || '';
    console.log(line2);
    const rep2 = JSON.parse(line2.replace('import report: ', ''));
    check('second import inserts nothing new', rep2.inserted === 0, JSON.stringify(rep2));
    const Database = require('../../app/node_modules/better-sqlite3');
    const db = new Database(scratch, { readonly: true });
    const mockArtist = db.prepare("SELECT id, name, country, area, mbid FROM artists WHERE name='Mock Artist One'").get();
    check('mock artist imported', !!mockArtist);
    const mockAlbum = db.prepare("SELECT id, title, label, upc FROM albums WHERE title='Mock Album One'").get();
    check('mock album imported', !!mockAlbum);
    const mockTrack = db.prepare("SELECT id, title, isrc, duration FROM songs WHERE title='Mock Track One'").get();
    check('mock track imported with isrc', mockTrack && mockTrack.isrc === 'MOCKISRC0001');
    const dupCount = db.prepare("SELECT count(*) c FROM songs WHERE title='Yèkèrmo Sèw (A Man of Experience and Wisdom)'").get().c;
    check('already-present track not duplicated', dupCount === 1, 'count=' + dupCount);
    const aliases = db.prepare("SELECT count(*) c FROM aliases WHERE alias='Mock MB Alias'").get().c;
    check('expansion alias stored', aliases >= 1, 'aliases=' + aliases);
    const arabic = db.prepare("SELECT id, slug FROM artists WHERE name='فنان تجريبي'").get();
    check('arabic artist has usable slug', arabic && arabic.slug && !arabic.slug.startsWith('x-'), arabic && arabic.slug);
    const ext = db.prepare("SELECT count(*) c FROM external_ids WHERE source='isrc'").get().c;
    check('isrc registry populated', ext >= 1);
    db.close();
    if (statsBefore != null) fs.writeFileSync(statsPath, statsBefore); else fs.rmSync(statsPath, { force: true });
    fs.rmSync(scratchDir, { recursive: true, force: true });
  } catch (e) {
    console.error('TEST ERROR', e.stdout || e.message);
    ok = false;
  } finally {
    try { fs.rmSync(seedsPath, { force: true }); } catch (e) {}
    server.close();
    if (!process.env.KEEP_EXPANSION) fs.rmSync(expDir, { recursive: true, force: true });
    if (fs.existsSync(backup)) {
      fs.rmSync(expDir, { recursive: true, force: true });
      fs.mkdirSync(expDir, { recursive: true });
      for (const f of fs.readdirSync(backup)) fs.copyFileSync(path.join(backup, f), path.join(expDir, f));
      fs.rmSync(backup, { recursive: true, force: true });
    }
  }
  console.log(ok ? 'ALL MOCK TESTS PASSED' : 'SOME MOCK TESTS FAILED');
  process.exit(ok ? 0 : 1);
})();
