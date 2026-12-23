'use strict';

const assert = require('node:assert/strict');

const base = process.env.FIELDER_PREVIEW_URL || 'https://fielder-preview.gaber112221122.workers.dev';

async function get(path, timeout = 20000) {
  const response = await fetch(new URL(path, base), {
    redirect: 'follow',
    signal: AbortSignal.timeout(timeout),
    headers: { 'User-Agent': 'FIELDER-preview-smoke-test/1.0' },
  });
  const body = await response.text();
  return { status: response.status, headers: response.headers, body, url: response.url };
}

function musicLinks(html) {
  const values = [];
  const re = /href="([^"]*\/catalog\/(?:song|album|artist)\/[^"]+)"/gi;
  let match;
  while ((match = re.exec(html))) {
    const value = match[1].replace(/&amp;/g, '&').replace(/&#x27;/g, "'");
    if (!values.includes(value)) values.push(value);
  }
  return values;
}

function noAudioPlayback(html) {
  const lower = html.toLowerCase();
  for (const marker of ['<audio', '<video', 'previewurl', 'stream_url', 'data-audio-player', 'music-player']) {
    assert.ok(!lower.includes(marker), 'Unexpected playback marker: ' + marker);
  }
}

async function main() {
  const health = await get('/health');
  assert.equal(health.status, 200, 'health endpoint');
  const status = JSON.parse(health.body);
  assert.equal(status.ok, true);
  assert.equal(status.playback, false);

  const queries = [
    'البخت ويجز',
    'انت عمري أم كلثوم',
    'Radiohead Creep',
    'The Beatles Hey Jude',
    'Nirvana Where Did You Sleep Last Night Live',
    'Daft Punk One More Time',
  ];

  const pages = new Map();
  for (const query of queries) {
    const path = '/search?q=' + encodeURIComponent(query);
    const result = await get(path, 25000);
    assert.equal(result.status, 200, 'Search page failed for: ' + query);
    assert.ok(result.body.includes('FIELDER'), 'FIELDER page shell missing');
    noAudioPlayback(result.body);
    pages.set(query, result.body);
    console.log('SEARCH PASS', JSON.stringify({ query, bytes: result.body.length }));
  }

  const radiohead = pages.get('Radiohead Creep');
  const links = musicLinks(radiohead);
  assert.ok(links.length > 0, 'Radiohead search did not render a clickable music result');
  const detail = await get(links[0], 20000);
  assert.equal(detail.status, 200, 'Clicking first search result should not return an HTTP error');
  assert.ok(!detail.body.includes('503'), 'Detail page still rendered a 503 message');
  assert.ok(/item-title/.test(detail.body), 'Music detail title missing');
  noAudioPlayback(detail.body);

  // Reproduce the old MusicBrainz-click path with a verified title/artist context.
  const mbPath = '/catalog/song/musicbrainz/70595637-9310-45f2-a266-58f8de4874a7?title=' +
    encodeURIComponent('Creep') + '&artist=' + encodeURIComponent('Radiohead');
  const mbDetail = await get(mbPath, 20000);
  assert.equal(mbDetail.status, 200, 'MusicBrainz upstream failure must not break the clicked detail page');
  assert.ok(!mbDetail.body.includes('Music metadata unavailable'), 'Legacy 503 error text remains');
  noAudioPlayback(mbDetail.body);

  // The progressive endpoint must send its start event without waiting for every source.
  const streamResponse = await fetch(new URL('/api/search/stream?q=' + encodeURIComponent('Radiohead Creep'), base), {
    headers: { 'Accept': 'text/event-stream', 'User-Agent': 'FIELDER-preview-smoke-test/1.0' },
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(streamResponse.status, 200, 'Progressive search endpoint');
  assert.match(streamResponse.headers.get('content-type') || '', /text\/event-stream/i);
  const reader = streamResponse.body.getReader();
  const first = await Promise.race([
    reader.read(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('SSE start event timed out')), 5000)),
  ]);
  assert.ok(first.value, 'SSE stream did not send an initial event');
  assert.match(new TextDecoder().decode(first.value), /event: start/, 'SSE start event missing');
  await reader.cancel();

  for (const path of ['/popular', '/reviews', '/activity', '/genres', '/signin']) {
    const result = await get(path, 20000);
    assert.equal(result.status, 200, 'Existing route regressed: ' + path);
  }

  console.log('FIELDER preview smoke tests passed: Arabic/English search, result detail, legacy MBID fallback, progressive SSE, existing routes, no audio playback.');
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
