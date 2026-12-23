import assert from 'node:assert/strict';

const base = process.env.FIELDER_PREVIEW_URL || 'https://fielder-preview.gaber112221122.workers.dev';

async function get(path, timeout = 25000) {
  const response = await fetch(new URL(path, base), {
    redirect: 'follow',
    signal: AbortSignal.timeout(timeout),
    headers: { 'User-Agent': 'FIELDER-preview-smoke-test/1.0' },
  });
  const body = await response.text();
  return { status: response.status, headers: response.headers, body, url: response.url };
}

function noAudioPlayback(html) {
  const lower = html.toLowerCase();
  for (const marker of ['<audio', '<video', 'previewurl', 'stream_url', 'data-audio-player', 'music-player']) {
    assert.ok(!lower.includes(marker), 'Unexpected playback marker: ' + marker);
  }
}

async function readEventStream(response, timeoutMs = 28000) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffer = '';
  let completed = false;
  const deadline = Date.now() + timeoutMs;
  try {
    while (!completed && Date.now() < deadline) {
      const remaining = Math.max(1, deadline - Date.now());
      const next = await Promise.race([
        reader.read(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Progressive search timed out')), remaining)),
      ]);
      if (next.done) break;
      buffer += decoder.decode(next.value, { stream: true });
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const eventName = (block.match(/^event:\s*(.+)$/m) || [])[1] || 'message';
        const data = (block.match(/^data:\s*(.+)$/m) || [])[1];
        if (!data) continue;
        let parsed;
        try { parsed = JSON.parse(data); } catch (_) { continue; }
        events.push({ event: eventName, data: parsed });
        if (eventName === 'complete') completed = true;
      }
    }
  } finally {
    try { await reader.cancel(); } catch (_) {}
  }
  assert.ok(completed, 'Progressive search did not send a complete event');
  return events;
}

function decodeHtml(value) {
  return String(value||'')
    .replace(/&amp;/g,'&').replace(/&quot;/g,'"')
    .replace(/&#39;|&#x27;/gi,"'")
    .replace(/&lt;/g,'<').replace(/&gt;/g,'>');
}

function resultCards(html) {
  const cards=[];
  for(const match of html.matchAll(/<article\b[^>]*\bdata-result-card\b[^>]*>/gi)){
    const tag=match[0], attrs={};
    for(const attr of tag.matchAll(/\b(data-[a-z0-9-]+)="([^"]*)"/gi)){
      attrs[attr[1].slice(5)]=decodeHtml(attr[2]);
    }
    const start=match.index+tag.length;
    const rest=html.slice(start,start+1800);
    const href=(rest.match(/<a\b[^>]*href="([^"]+)"/i)||[])[1]||'';
    cards.push({
      kind:attrs.kind,source:attrs.source,external_id:attrs['external-id'],
      title:attrs.title,artistName:attrs.artist||'',variants:attrs.variants||'',
      url:decodeHtml(href),html:tag,
    });
  }
  return cards;
}

function fold(value) {
  return String(value||'').normalize('NFKD')
    .replace(/[\u0300-\u036f\u064b-\u065f\u0670\u0640]/g,'')
    .replace(/[أإآٱ]/g,'ا').replace(/[ىی]/g,'ي').replace(/[ة]/g,'ه')
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim().replace(/\s+/g,' ');
}

async function main() {
  const health = await get('/health');
  assert.equal(health.status, 200, 'health endpoint');
  const healthData = JSON.parse(health.body);
  assert.equal(healthData.ok, true);
  assert.equal(healthData.playback, false);

  for (const path of ['/static/img/empty.svg', '/static/img/empty-artist.svg']) {
    const image = await get(path);
    assert.equal(image.status, 200, 'Branded missing-artwork placeholder should load: ' + path);
    assert.match(image.headers.get('content-type') || '', /image\/svg\+xml/i);
    assert.ok(image.body.includes('<svg'), 'Placeholder must return valid SVG artwork');
    assert.ok(image.body.includes('FIELDER'), 'Placeholder should use FIELDER brand artwork');

  const arabicSearch = await get('/search?' + new URLSearchParams({ q: 'البخت ويجز' }).toString());
  assert.equal(arabicSearch.status, 200, 'Arabic search page');
  assert.ok(arabicSearch.body.includes('search-progress'), 'Arabic progressive search UI missing');
  noAudioPlayback(arabicSearch.body);
  console.log('ARABIC SEARCH PAGE PASS', JSON.stringify({ bytes: arabicSearch.body.length }));

  const beatlesSearch = await get('/search?' + new URLSearchParams({ q: 'The Beatles Hey Jude' }).toString());
  assert.equal(beatlesSearch.status, 200, 'English artist + title search page');
  assert.ok(beatlesSearch.body.includes('search-progress'), 'English progressive search UI missing');
  noAudioPlayback(beatlesSearch.body);
  const fastCards = resultCards(beatlesSearch.body);
  console.log('ENGLISH FAST RESULTS', JSON.stringify(fastCards.slice(0,10).map(x=>({
    kind:x.kind,source:x.source,title:x.title,artist:x.artistName,variants:x.variants
  }))));
  const exactFastBeatles = fastCards.find((item) =>
    item.kind==='song' && item.source==='itunes' &&
    fold(item.title)==='hey jude' && fold(item.artistName)==='the beatles' &&
    !item.variants
  );
  // The first HTML response intentionally contains only the fast provider results.
  // Slow sources are returned over SSE; this test waits for that stream before
  // asserting that users can click an actual song result.
  const streamResponse = await fetch(new URL('/api/search/stream?' +
    new URLSearchParams({ q: 'The Beatles Hey Jude' }).toString(), base), {
    headers: { 'Accept': 'text/event-stream', 'User-Agent': 'FIELDER-preview-smoke-test/1.0' },
    signal: AbortSignal.timeout(30000),
  });
  assert.equal(streamResponse.status, 200, 'Progressive search endpoint');
  assert.match(streamResponse.headers.get('content-type') || '', /text\/event-stream/i);
  const events = await readEventStream(streamResponse, 28000);
  const completion = events.find((event) => event.event === 'complete').data;
  const allItems = new Map();
  for (const event of events) {
    const rows = event.data && (event.data.items || []);
    for (const item of rows) {
      if (item && item.kind) allItems.set(item.kind + ':' + item.source + ':' + item.external_id, item);
    }
  }
  for (const item of completion.items || []) {
    if (item && item.kind) allItems.set(item.kind + ':' + item.source + ':' + item.external_id, item);
  }
  const results = [...allItems.values()];
  const appleSong = results.find((item) => item.kind === 'song' && item.source === 'itunes' && item.url && item.external_id);
  if (exactFastBeatles) {
    assert.ok(exactFastBeatles.url, 'The fast Apple result must have a clickable detail URL');
    const appleDetail = await get(exactFastBeatles.url, 20000);
    assert.equal(appleDetail.status, 200, 'Apple-backed Hey Jude detail must be clickable');
    assert.ok(/item-title/.test(appleDetail.body), 'Apple-backed item title missing');
    noAudioPlayback(appleDetail.body);
  }
  const song = results.find((item) => item.kind === 'song' && item.url && item.external_id);
  assert.ok(song, 'No clickable song result was returned by the combined live providers');

  const exactSlowBeatles = results.find((item) =>
    item.kind === 'song' &&
    fold(item.title) === 'hey jude' &&
    fold(item.artistName) === 'the beatles' &&
    !(item.variants || []).length
  );
  const exactBeatlesRecording = exactFastBeatles || exactSlowBeatles;

  console.log('PROVIDER RESULTS', JSON.stringify({
    count: results.length,
    state: completion.resultState,
    exactFastBeatlesFound: Boolean(exactFastBeatles),
    exactSlowBeatlesFound: Boolean(exactSlowBeatles),
    exactBeatlesRecordingFound: Boolean(exactBeatlesRecording),
    providers: (completion.providerStatuses || []).map((p) => ({ source: p.source, status: p.status, count: p.count, httpStatus: p.httpStatus })),
    top: results.slice(0, 12).map((item) => ({ kind: item.kind, title: item.title, artist: item.artistName, source: item.source, score: item.score })),
  }));
  assert.ok(exactBeatlesRecording, 'Search returned no verified Hey Jude recording credited to The Beatles; covers/DJ edits are not an acceptable substitute.');

  const detail = await get(exactBeatlesRecording.url, 20000);
  assert.equal(detail.status, 200, 'Clicking a provider search result should not return an HTTP error');
  assert.ok(!detail.body.includes('503'), 'Detail page still rendered a 503 message');
  assert.ok(/item-title/.test(detail.body), 'Music detail title missing');
  noAudioPlayback(detail.body);

  // Reproduce the old MusicBrainz-click path even when the origin responds with 503.
  const mbPath = '/catalog/song/musicbrainz/70595637-9310-45f2-a266-58f8de4874a7?' +
    new URLSearchParams({ title: 'Creep', artist: 'Radiohead' }).toString();
  const mbDetail = await get(mbPath, 20000);
  assert.equal(mbDetail.status, 200, 'MusicBrainz upstream failure must not break the detail page');
  assert.ok(!mbDetail.body.includes('Music metadata unavailable'), 'Legacy 503 error text remains');
  noAudioPlayback(mbDetail.body);

  for (const path of ['/popular', '/reviews', '/activity', '/genres', '/signin']) {
    const result = await get(path, 20000);
    assert.equal(result.status, 200, 'Existing route regressed: ' + path);
  }

  console.log('FIELDER preview smoke tests passed: Arabic/English search pages, progressive live provider results, clickable song detail, MusicBrainz fallback, existing routes, and no audio playback.');
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
