#!/usr/bin/env node
'use strict';

/*
 * Public, non-destructive smoke tests for a running FIELDER Worker preview.
 * The script does not create accounts or write to D1.
 */
const BASE = String(process.env.BASE || 'http://127.0.0.1:8790').replace(/\/+$/, '');
const failures = [];

function check(condition, label, detail) {
  if (condition) {
    console.log('PASS', label);
  } else {
    failures.push({ label, detail: detail || '' });
    console.error('FAIL', label, detail || '');
  }
}

async function request(path, options) {
  const result = await fetch(BASE + path, options);
  const body = await result.text();
  return { status: result.status, headers: result.headers, body };
}

function hasPlaybackCapability(text) {
  return /<audio\b|<source\b|previewUrl|audioUrl|streamUrl|playbackUrl|new Audio\s*\(|\.play\s*\(/i.test(text);
}

async function main() {
  const health = await request('/health');
  check(health.status === 200 && JSON.parse(health.body).playback === false, 'health endpoint is ready and advertises no playback');

  for (const [path, label] of [
    ['/', 'home page'],
    ['/songs', 'songs browse'],
    ['/albums', 'albums browse'],
    ['/artists', 'artists browse'],
    ['/search?q=radiohead', 'provider search'],
    ['/signin', 'sign-in page'],
    ['/join', 'registration page'],
    ['/lists', 'public lists'],
    ['/reviews', 'public reviews'],
    ['/activity', 'activity feed'],
    ['/catalog/album/upc/3700368401774', 'external UPC album detail'],
  ]) {
    const result = await request(path);
    check(result.status === 200, label + ' responds 200', 'HTTP ' + result.status);
    if (result.status === 200) {
      check((result.body.match(/class="note/g) || []).length === 3, label + ' retains the three-note mark');
      check(!hasPlaybackCapability(result.body), label + ' contains no audio playback controls or URLs');
    }
  }

  for (const [path, label] of [
    ['/static/css/fielder.css', 'existing stylesheet asset'],
    ['/static/js/fielder.js', 'existing frontend script asset'],
    ['/static/img/favicon.svg', 'existing favicon asset'],
  ]) {
    const result = await request(path);
    check(result.status === 200, label + ' is served', 'HTTP ' + result.status);
  }

  const album = await request('/catalog/album/upc/3700368401774');
  check(album.body.includes('Éthiopiques') || album.body.includes('Ethio'), 'UPC resolves a live album page');
  check(album.body.includes('Track listing') && album.body.includes('Tracks'), 'album detail includes a transient track listing');
  check(!hasPlaybackCapability(album.body), 'album detail has no audio/player/preview controls');

  const suggestion = await request('/api/suggest?q=radiohead');
  check(suggestion.status === 200, 'suggestion API responds');
  if (suggestion.status === 200) {
    check(!hasPlaybackCapability(suggestion.body), 'suggestion API omits all audio and preview fields');
  }

  const unauthenticated = await request('/api/rate', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'item_type=album&item_id=album%3Aitunes_upc%3A3700368401774&rating=4.5',
  });
  check(unauthenticated.status === 401, 'community write API requires authentication', 'HTTP ' + unauthenticated.status);

  if (failures.length) {
    console.error('\n' + failures.length + ' smoke test(s) failed.');
    process.exitCode = 1;
  } else {
    console.log('\nAll FIELDER Worker preview smoke tests passed.');
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});