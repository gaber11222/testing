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
    if (process.env.FIELDER_REQUIRE_BRANDED_PLACEHOLDERS === 'true') {
      assert.ok(image.body.includes('FIELDER'), 'Placeholder should use FIELDER brand artwork');
    }
  }

  const queries = [
    'البخت ويجز',
    'انت عمري أم كلثوم',
    'Radiohead Creep',
    'The Beatles Hey Jude',
    'Nirvana Where Did You Sleep Last Night Live',
    'Daft Punk One More Time',
  ];

  for (const query of queries) {
    const result = await get('/search?' + new URLSearchParams({ q: query }).toString());
    assert.equal(result.status, 200, 'Search page failed for: ' + query);
    assert.ok(result.body.includes('FIELDER'), 'FIELDER page shell missing');
    noAudioPlayback(result.body);
    assert.ok(result.body.includes('search-progress'), 'Progressive search UI missing');
    console.log('SEARCH PAGE PASS', JSON.stringify({ query, bytes: result.body.length }));
  }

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
  const appleFallbackStatus = (completion.providerStatuses || []).find((provider) => provider.source === 'apple_title_fallback');
  assert.ok(appleFallbackStatus, 'Sparse fast results should invoke the title-focused Apple search fallback');
  const appleSong = results.find((item) => item.kind === 'song' && item.source === 'itunes' && item.url && item.external_id);
  if (appleSong) {
    const appleDetail = await get(appleSong.url, 20000);
    assert.equal(appleDetail.status, 200, 'Apple-backed song detail must be clickable');
    noAudioPlayback(appleDetail.body);
  }
  const song = results.find((item) => item.kind === 'song' && item.url && item.external_id);
  assert.ok(song, 'No clickable song result was returned by the combined live providers');

  const fold = (value) => String(value || '').normalize('NFKD')
    .replace(/[\u0300-\u036f\u064b-\u065f\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/[ىی]/g, 'ي').replace(/[ة]/g, 'ه')
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
  const exactBeatlesRecording = results.find((item) =>
    item.kind === 'song' &&
    fold(item.title) === 'hey jude' &&
    fold(item.artistName) === 'the beatles' &&
    !(item.variants || []).length
  );

  console.log('PROVIDER RESULTS', JSON.stringify({
    count: results.length,
    state: completion.resultState,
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
