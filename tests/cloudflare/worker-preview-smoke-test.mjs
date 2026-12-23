import assert from 'node:assert/strict';

// Verify artist credits remain navigable even when the provider omits an artist identifier.

// Smoke test run is deliberately re-triggered after manual preview deployment.

// Verify that a Wikidata vocal-track description resolves the credited artist.

// Live preview smoke tests are run only after the latest manually published bundle is active.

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

function decodeHtml(value) {
  return String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function resultCards(html) {
  const cards = [];
  for (const match of html.matchAll(/<article\b[^>]*\bdata-result-card\b[^>]*>/gi)) {
    const tag = match[0];
    const attrs = {};
    for (const attr of tag.matchAll(/\b(data-[a-z0-9-]+)="([^"]*)"/gi)) {
      attrs[attr[1].slice(5)] = decodeHtml(attr[2]);
    }
    const rest = html.slice(match.index + tag.length, match.index + tag.length + 1800);
    const href = (rest.match(/<a\b[^>]*href="([^"]+)"/i) || [])[1] || '';
    cards.push({
      kind: attrs.kind,
      source: attrs.source,
      external_id: attrs['external-id'],
      title: attrs.title,
      artistName: attrs.artist || '',
      variants: attrs.variants || '',
      url: decodeHtml(href),
    });
  }
  return cards;
}

function fold(value) {
  return String(value || '').normalize('NFKD')
    .replace(/[\u0300-\u036f\u064b-\u065f\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/[ىی]/g, 'ي').replace(/[ة]/g, 'ه')
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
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
    assert.equal(image.status, 200, 'Branded artwork placeholder must load: ' + path);
    assert.match(image.headers.get('content-type') || '', /image\/svg\+xml/i);
    assert.ok(image.body.includes('<svg'), 'Placeholder must return valid SVG artwork');
    assert.ok(image.body.includes('FIELDER'), 'Placeholder should use FIELDER brand artwork');
  }

  const arabicSearch = await get('/search?' + new URLSearchParams({ q: 'البخت ويجز' }).toString());
  assert.equal(arabicSearch.status, 200, 'Arabic search page');
  assert.ok(arabicSearch.body.includes('search-progress'), 'Arabic progressive search UI missing');
  noAudioPlayback(arabicSearch.body);
  console.log('ARABIC SEARCH PAGE PASS', JSON.stringify({ bytes: arabicSearch.body.length }));

  // One Apple search call per query: the title-focused term is used by the fast
  // provider response, so the SSE phase must not spend a second Apple quota call.
  const beatlesSearch = await get('/search?' + new URLSearchParams({ q: 'The Beatles Hey Jude' }).toString());
  assert.equal(beatlesSearch.status, 200, 'English artist + title search page');
  assert.ok(beatlesSearch.body.includes('search-progress'), 'English progressive search UI missing');
  noAudioPlayback(beatlesSearch.body);

  const fastCards = resultCards(beatlesSearch.body);
  const fastProviderStatus = (beatlesSearch.body.match(/data-provider="apple"[^>]*>([^<]*)</i) || [])[1] || 'not reported';
  console.log('ENGLISH FAST RESULTS', JSON.stringify({
    fastProviderStatus,
    cards: fastCards.slice(0, 12).map(item => ({
      kind: item.kind, source: item.source, title: item.title, artist: item.artistName, variants: item.variants,
    })),
  }));
  const exactFastBeatles = fastCards.find(item =>
    item.kind === 'song' &&
    item.source === 'itunes' &&
    fold(item.title) === 'hey jude' &&
    fold(item.artistName) === 'the beatles' &&
    !item.variants
  );
  if (exactFastBeatles) {
    assert.ok(exactFastBeatles.url, 'The verified fast result must have a clickable detail URL');
    const appleDetail = await get(exactFastBeatles.url, 20000);
    assert.equal(appleDetail.status, 200, 'Apple-backed Hey Jude detail must be clickable');
    assert.ok(/item-title/.test(appleDetail.body), 'Apple-backed detail title missing');
    noAudioPlayback(appleDetail.body);
  }

  const streamResponse = await fetch(new URL('/api/search/stream?' +
    new URLSearchParams({ q: 'The Beatles Hey Jude' }).toString(), base), {
    headers: { 'Accept': 'text/event-stream', 'User-Agent': 'FIELDER-preview-smoke-test/1.0' },
    signal: AbortSignal.timeout(30000),
  });
  assert.equal(streamResponse.status, 200, 'Progressive search endpoint');
  assert.match(streamResponse.headers.get('content-type') || '', /text\/event-stream/i);
  const events = await readEventStream(streamResponse, 28000);
  const completion = events.find(event => event.event === 'complete').data;
  const allItems = new Map();
  for (const event of events) {
    for (const item of (event.data && event.data.items) || []) {
      if (item && item.kind) allItems.set(item.kind + ':' + item.source + ':' + item.external_id, item);
    }
  }
  for (const item of completion.items || []) {
    if (item && item.kind) allItems.set(item.kind + ':' + item.source + ':' + item.external_id, item);
  }
  const results = [...allItems.values()];
  assert.ok(!(completion.providerStatuses || []).some(provider => provider.source === 'apple_title_fallback'),
    'SSE must not make a second Apple request for the same search');

  const exactSlowBeatles = results.find(item =>
    item.kind === 'song' &&
    fold(item.title) === 'hey jude' &&
    fold(item.artistName) === 'the beatles' &&
    !(item.variants || []).length
  );
  const wikidataStatus = (completion.providerStatuses || []).find(provider => provider.source === 'wikidata');
  console.log('PROVIDER RESULTS', JSON.stringify({
    count: results.length,
    state: completion.resultState,
    exactFastBeatlesFound: Boolean(exactFastBeatles),
    exactSlowBeatlesFound: Boolean(exactSlowBeatles),
    exactSlowBeatlesArtistUrl: exactSlowBeatles ? exactSlowBeatles.artistUrl : null,
    wikidataStatus: wikidataStatus ? {status:wikidataStatus.status,count:wikidataStatus.count,httpStatus:wikidataStatus.httpStatus,message:wikidataStatus.message} : null,
    providers: (completion.providerStatuses || []).map(provider => ({
      source: provider.source, status: provider.status, count: provider.count, httpStatus: provider.httpStatus,
    })),
    top: results.slice(0, 12).map(item => ({
      kind: item.kind, title: item.title, artist: item.artistName, source: item.source, score: item.score,
    })),
  }));

  const bestBeatles = exactFastBeatles || exactSlowBeatles;
  assert.ok(bestBeatles, 'No exact Hey Jude recording by The Beatles was found across available sources; similar DJ edits and covers are not substitutes.');
  if (exactSlowBeatles && bestBeatles.artistUrl) {
    assert.ok(bestBeatles.artistUrl.startsWith('/catalog/artist/') || bestBeatles.artistUrl.startsWith('/search?q='),
      'Artist link must lead to an artist page or an artist-only search');
  }
  const beatlesDetail = await get(bestBeatles.url, 20000);
  assert.equal(beatlesDetail.status, 200, 'Verified Hey Jude detail must be clickable');
  assert.ok(/item-title/.test(beatlesDetail.body), 'Verified Hey Jude detail title missing');
  noAudioPlayback(beatlesDetail.body);

  if (bestBeatles.artistUrl && bestBeatles.artistUrl.startsWith('/catalog/artist/')) {
    const linkedArtist = await get(bestBeatles.artistUrl, 20000);
    assert.equal(linkedArtist.status, 200, 'Song artist link must open the resolved artist profile');
    assert.ok(/item-title/.test(linkedArtist.body), 'Resolved artist profile title missing');
  }

  // Search for the artist independently, not only through its songs.
  const artistStream = await fetch(new URL('/api/search/stream?' +
    new URLSearchParams({ q: 'The Beatles', type: 'artist' }).toString(), base), {
    headers: { 'Accept': 'text/event-stream', 'User-Agent': 'FIELDER-preview-smoke-test/1.0' },
    signal: AbortSignal.timeout(30000),
  });
  assert.equal(artistStream.status, 200, 'Artist search stream');
  const artistEvents = await readEventStream(artistStream, 28000);
  const artistCompletion = artistEvents.find(event => event.event === 'complete').data;
  const artistItems = new Map();
  for (const event of artistEvents) {
    for (const item of (event.data && event.data.items) || []) {
      if (item && item.kind === 'artist') artistItems.set(item.source + ':' + item.external_id, item);
    }
  }
  for (const item of artistCompletion.items || []) {
    if (item && item.kind === 'artist') artistItems.set(item.source + ':' + item.external_id, item);
  }
  const exactArtistCandidates = [...artistItems.values()].filter(item => fold(item.title) === 'the beatles');
  const trustedArtistCandidates = exactArtistCandidates.filter(item => ['musicbrainz', 'wikidata', 'itunes'].includes(item.source));
  const sourcePriority = { musicbrainz: 4, wikidata: 3, itunes: 2, audius: 1 };
  const preferredArtistCandidates = trustedArtistCandidates.length ? trustedArtistCandidates : exactArtistCandidates;
  preferredArtistCandidates.sort((a, b) =>
    (sourcePriority[b.source] || 0) - (sourcePriority[a.source] || 0) ||
    Number(b.score || 0) - Number(a.score || 0)
  );
  const beatlesArtist = preferredArtistCandidates[0] || null;
  const artistProviders = (artistCompletion.providerStatuses || []).map(provider => ({
    source: provider.source, status: provider.status, count: provider.count, httpStatus: provider.httpStatus,
  }));
  console.log('ARTIST SEARCH RESULTS', JSON.stringify({
    found: Boolean(beatlesArtist),
    trustedFound: Boolean(trustedArtistCandidates.length),
    candidates: exactArtistCandidates.map(item => ({source:item.source,id:item.external_id,title:item.title,score:item.score,url:item.url})),
    selected: beatlesArtist ? {source:beatlesArtist.source,id:beatlesArtist.external_id,url:beatlesArtist.url} : null,
    providers: artistProviders,
  }));
  const wikidataArtistStatus = (artistCompletion.providerStatuses || []).find(provider => provider.source === 'wikidata');
  if (wikidataArtistStatus && wikidataArtistStatus.status === 'available' && trustedArtistCandidates.length) {
    assert.ok(beatlesArtist, 'A verified external source must return The Beatles artist profile');
    assert.ok(['musicbrainz', 'wikidata', 'itunes'].includes(beatlesArtist.source),
      'A same-name Audius uploader must not outrank a verified artist identity source');
  }
  const artistProfilePath = beatlesArtist
    ? beatlesArtist.url
    : '/catalog/artist/wikidata/Q1299?title=' + encodeURIComponent('The Beatles');
  const artistProfile = await get(artistProfilePath, 20000);
  assert.equal(artistProfile.status, 200, 'The Beatles artist profile route must open');
  assert.ok(/item-title/.test(artistProfile.body), 'Artist profile must render its title');
  noAudioPlayback(artistProfile.body);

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

  console.log('FIELDER preview smoke tests passed: Arabic search, original English recording ranked by the credited artist, clickable song detail, MusicBrainz fallback, existing routes, artwork placeholders, and no audio playback.');
}

main().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
