'use strict';
/* FIELDER catalog builder — runs on GitHub Actions.
 *   node scripts/catalog/fetch.js artists   # resolve artist graph (Deezer)
 *   node scripts/catalog/fetch.js albums    # album + track metadata (Deezer)
 *   node scripts/catalog/fetch.js enrich    # MusicBrainz + Wikipedia metadata
 * Every record is written as NDJSON in data/catalog/ and is resumable.
 */
const { OUT, ensureDir, sleep, dz, pool, slugify, Writer, shard, fs, path } = require('./lib');
const SEEDS = require('./seeds');

const MODE = process.argv[2] || 'artists';
const MAX_ARTISTS = Number(process.env.MAX_ARTISTS || 520);
const MAX_ALBUMS_PER_ARTIST = Number(process.env.MAX_ALBUMS_PER_ARTIST || 16);
const RELATED_PER_ARTIST = Number(process.env.RELATED_PER_ARTIST || 4);
const MAX_ALBUMS_TOTAL = Number(process.env.MAX_ALBUMS_TOTAL || 3000);

const FILES = {
  artists: path.join(OUT, 'artists.jsonl'),
  albums: path.join(OUT, 'albums.jsonl'),
  enrich: path.join(OUT, 'enrich.jsonl'),
  state: path.join(OUT, 'state.json'),
};

function loadState() {
  try { return JSON.parse(fs.readFileSync(FILES.state, 'utf8')); } catch (e) {
    return { queue: [], visited: [], albumDone: [] };
  }
}
function saveState(s) {
  ensureDir(OUT);
  fs.writeFileSync(FILES.state, JSON.stringify(s));
}

function artistRecord(a) {
  return {
    id: a.id,
    name: a.name,
    slug: slugify(a.name),
    picture: a.picture_xl || a.picture_big || null,
    fans: a.nb_fan || 0,
    albums: a.nb_album || 0,
    link: a.link || null,
  };
}

/* ---------------- artists ---------------- */
async function phaseArtists() {
  const state = loadState();
  const writer = new Writer(FILES.artists);
  const visited = new Set(state.visited || []);
  const queue = state.queue && state.queue.length ? state.queue : [];
  const seedQueue = SEEDS.map((n) => ({ name: n }));
  const pending = queue.length ? queue : seedQueue;

  let added = 0;
  const resolve = async (term) => {
    const search = await dz.get('/search/artist?q=' + encodeURIComponent(term.name) + '&limit=5');
    if (!search || !search.data || !search.data.length) return null;
    const key = term.name.toLowerCase().replace(/[^a-z0-9]/g, '');
    const best = search.data.find((a) => a.name.toLowerCase().replace(/[^a-z0-9]/g, '') === key) || search.data[0];
    if (!best || !best.id) return null;
    if (visited.has(String(best.id))) return { artist: best, dup: true };
    const full = (await dz.get('/artist/' + best.id)) || best;
    visited.add(String(best.id));
    const rec = artistRecord(full);
    writer.write(rec);
    added++;
    return { artist: full, dup: false };
  };

  let i = 0;
  while (i < pending.length && visited.size < MAX_ARTISTS) {
    const batch = pending.slice(i, i + 10);
    i += 10;
    await pool(batch, 3, async (term) => {
      const r = await resolve(term);
      if (!r) return;
      if (!r.dup && visited.size < MAX_ARTISTS + 40) {
        const rel = await dz.get('/artist/' + r.artist.id + '/related?limit=' + RELATED_PER_ARTIST);
        if (rel && Array.isArray(rel.data)) {
          for (const a of rel.data) {
            if (!visited.has(String(a.id)) && !pending.some((p) => p.id === a.id)) {
              pending.push({ name: a.name, id: a.id });
            }
          }
        }
      }
      if (r.dup) return;
      if (shard.total > 1) {
        // store full artist for album phase in shard file
      }
    });
    state.visited = [...visited];
    saveState(state);
    console.log(`artists: queue ${pending.length}, visited ${visited.size}, written ${added}`);
    await sleep(150);
  }
  writer.close();
  state.queue = pending.slice(i).map((p) => ({ name: p.name, id: p.id }));
  state.visited = [...visited];
  saveState(state);
  console.log('artists phase done:', visited.size, 'artists');
}

/* ---------------- albums ---------------- */
function rankType(t) {
  return t === 'album' ? 0 : t === 'ep' ? 1 : t === 'single' ? 2 : 3;
}

async function phaseAlbums() {
  const artists = require('./lib').readNdjson(FILES.artists);
  const writer = new Writer(FILES.albums);
  const state = loadState();
  const albumDone = new Set(state.albumDone || []);
  let count = 0;

  const mine = artists.filter((a, idx) => idx % shard.total === shard.idx);

  await pool(mine, 3, async (artist) => {
    if (albumDone.has(String(artist.id))) return;
    const list = await dz.get(`/artist/${artist.id}/albums?limit=100`);
    if (!list || !Array.isArray(list.data)) { albumDone.add(String(artist.id)); return; }
    const seenTitles = new Set();
    const picks = list.data
      .filter((a) => a.title)
      .sort((a, b) => rankType(a.record_type) - rankType(b.record_type))
      .filter((a) => {
        const k = a.title.toLowerCase().trim();
        if (seenTitles.has(k)) return false;
        seenTitles.add(k);
        return true;
      })
      .slice(0, MAX_ALBUMS_PER_ARTIST);

    for (const item of picks) {
      if (writer.has(item.id)) continue;
      if (count >= MAX_ALBUMS_TOTAL) break;
      const album = await dz.get('/album/' + item.id);
      if (!album || !album.tracks) continue;
      const tracks = (album.tracks.data || []).map((t) => {
        const row = {
          id: t.id,
          title: t.title,
          duration: t.duration,
          rank: t.rank || 0,
          position: t.track_position,
          disk: t.disk_number,
          explicit: t.explicit_lyrics ? 1 : 0,
        };
        if (t.artist && t.artist.id !== album.artist.id) row.artist = t.artist.name;
        return row;
      });
      const rec = {
        id: album.id,
        title: album.title,
        artist_id: album.artist.id,
        artist_name: album.artist.name,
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
      };
      writer.write(rec);
      count++;
    }
    albumDone.add(String(artist.id));
    state.albumDone = [...albumDone];
    saveState(state);
  });
  writer.close();
  state.albumDone = [...albumDone];
  saveState(state);
  console.log('albums phase done, wrote', count);
}

/* ---------------- enrich (MusicBrainz + Wikipedia) ---------------- */
async function mbGet(pathname) {
  const { request } = require('./lib');
  return request('https://musicbrainz.org/ws/2/' + pathname, {
    headers: { 'User-Agent': 'FIELDER/1.0 ( https://github.com/gaber11222/testing )' },
  });
}

async function phaseEnrich() {
  const artists = require('./lib').readNdjson(FILES.artists);
  const writer = new Writer(FILES.enrich);
  const limit = Number(process.env.ENRICH_LIMIT || 400);
  const mine = artists.filter((a, idx) => idx % shard.total === shard.idx).slice(0, limit);
  let n = 0;
  for (const artist of mine) {
    if (writer.has(artist.id)) continue;
    const rec = { id: artist.id, mbid: null, genres: [], bio: null, wiki_image: null, type: null, area: null, begin: null };
    // MusicBrainz artist: MBID, type, area, genres
    const esc = artist.name.replace(/"/g, '\\"');
    const search = await mbGet(`artist?query=artist:%22${encodeURIComponent(esc)}%22&fmt=json&limit=3`);
    await sleep(1100);
    if (search && search.artists && search.artists.length) {
      const key = artist.name.toLowerCase().replace(/[^a-z0-9]/g, '');
      const best = search.artists.find((a) => (a.name || '').toLowerCase().replace(/[^a-z0-9]/g, '') === key) || search.artists[0];
      if (best) {
        rec.mbid = best.id;
        rec.type = best.type || null;
        rec.area = best.area ? best.area.name : null;
        rec.begin = best['life-span'] ? best['life-span'].begin : null;
        const detail = await mbGet(`artist/${best.id}?inc=genres+tags&fmt=json`);
        await sleep(1100);
        if (detail && detail.genres) rec.genres = detail.genres.sort((a, b) => b.count - a.count).slice(0, 6).map((g) => g.name);
      }
    }
    // Wikipedia summary (bio + photo)
    const wiki = await require('./lib').request(
      'https://en.wikipedia.org/api/rest_v1/page/summary/' + encodeURIComponent(artist.name.replace(/ /g, '_'))
    );
    await sleep(200);
    if (wiki && wiki.extract) {
      rec.bio = wiki.extract;
      if (wiki.originalimage && wiki.originalimage.source) rec.wiki_image = wiki.originalimage.source;
      rec.wikipedia = wiki.content_urls && wiki.content_urls.desktop ? wiki.content_urls.desktop.page : null;
      rec.description = wiki.description || null;
    }
    writer.write(rec);
    n++;
    if (n % 20 === 0) console.log('enriched', n);
  }
  writer.close();
  console.log('enrich done', n);
}

(async () => {
  ensureDir(OUT);
  if (MODE === 'artists') await phaseArtists();
  else if (MODE === 'albums') await phaseAlbums();
  else if (MODE === 'enrich') await phaseEnrich();
  else { console.error('unknown mode', MODE); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
