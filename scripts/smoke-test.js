'use strict';
/* FIELDER smoke test — exercises every route like a browser would, following
 * redirects, asserting status codes and checking rendered pages for template
 * errors. Run against a live server:
 *   BASE=http://localhost:3000 node scripts/smoke-test.js
 */
const BASE = process.env.BASE || 'http://localhost:3000';

let pass = 0, fail = 0;
const failures = [];

async function req(pathname, opts = {}) {
  const res = await fetch(BASE + pathname, { redirect: 'manual', ...opts });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

function check(name, cond, detail) {
  if (cond) { pass++; return true; }
  fail++; failures.push(name + (detail ? ': ' + detail : ''));
  console.log('  ✗ ' + name + (detail ? ' — ' + detail : ''));
  return false;
}

async function page(name, pathname, { expect = 200, contains = [] } = {}) {
  try {
    const r = await req(pathname);
    let ok = check(`${name} [${pathname}] status ${r.status}`, r.status === expect, `expected ${expect}`);
    if (ok && expect === 200) {
      ok = check(`${name} renders`, !/ReferenceError|is not defined|Cannot read propert|EJS|SyntaxError<\/pre>/i.test(r.text), 'template error in output');
      for (const c of contains) check(`${name} contains "${c}"`, r.text.includes(c));
      check(`${name} no undefined image src`, !/src="undefined"/.test(r.text));
    }
    return r;
  } catch (e) {
    check(`${name} [${pathname}]`, false, e.message);
    return null;
  }
}

/* tiny cookie jar */
class Session {
  constructor() { this.cookies = {}; }
  header() { return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; '); }
  absorb(res) {
    const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : (res.headers.raw && res.headers.raw()['set-cookie']) || [];
    for (const c of raw) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      this.cookies[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
    }
  }
  async get(p) { const r = await fetch(BASE + p, { headers: { cookie: this.header() }, redirect: 'manual' }); this.absorb(r); const t = await r.text(); return { status: r.status, text: t, headers: r.headers }; }
  async post(p, body) {
    const r = await fetch(BASE + p, {
      method: 'POST', headers: { cookie: this.header(), 'content-type': 'application/x-www-form-urlencoded', 'x-requested-with': 'fetch' },
      body: new URLSearchParams(body).toString(), redirect: 'manual',
    });
    this.absorb(r); const t = await r.text();
    let json = null; try { json = JSON.parse(t); } catch (e) {}
    return { status: r.status, text: t, json, headers: r.headers };
  }
}

(async () => {
  console.log('FIELDER smoke test → ' + BASE);
  const t0 = Date.now();

  /* ---------- public pages ---------- */
  const home = await page('Landing', '/');
  for (const [name, path] of [
    ['Songs index', '/songs/'], ['Albums index', '/albums/'], ['Artists index', '/artists/'],
    ['Lists index', '/lists/'], ['Reviews index', '/reviews/'], ['Popular reviews', '/reviews/popular/this/week/'],
    ['Members', '/members/'], ['Activity', '/activity/'], ['Diary all', '/diary/'],
    ['Popular', '/popular/'], ['Charts', '/charts/'], ['Genres', '/genres/'],
    ['Join', '/join'], ['Sign in', '/signin'], ['About', '/about'], ['News', '/news'],
    ['Apps', '/apps'], ['Pro', '/pro'], ['API docs', '/api/docs'],
    ['Top albums', '/albums/top-rated/'], ['Top songs', '/songs/top-rated/'], ['Top artists', '/artists/top-rated/'],
    ['Popular songs', '/songs/popular/'], ['Popular artists', '/artists/popular/'],
    ['Search (empty)', '/search'], ['Search q', '/search?q=radiohead'],
    ['Rankings hub', '/rankings/'],
    ['Popular albums', '/albums/popular/'],
  ]) await page(name, path);
  await page('API landing', '/api/', { expect: 302 });
  await page('Recommendations require sign-in', '/recommendations', { expect: 302 });
  await page('404 page', '/this-page-does-not-exist', { expect: 404 });

  /* ---------- pick real catalog entities ---------- */
  const songsHtml = (await req('/songs/')).text;
  const albumHtml = (await req('/albums/')).text;
  const artistHtml = (await req('/artists/')).text;
  const songSlug = (songsHtml.match(/href="\/song\/([^"/]+)\//) || [])[1];
  const albumSlug = (albumHtml.match(/href="\/album\/([^"/]+)\//) || [])[1];
  const artistSlug = (artistHtml.match(/href="\/artist\/([^"/]+)\//) || [])[1];
  console.log('  catalog samples:', { songSlug, albumSlug, artistSlug });
  check('catalog has songs', !!songSlug);
  check('catalog has albums', !!albumSlug);
  check('catalog has artists', !!artistSlug);

  if (songSlug) {
    await page('Song page', `/song/${songSlug}/`);
    await page('Song reviews', `/song/${songSlug}/reviews/`);
  }
  if (albumSlug) {
    await page('Album page', `/album/${albumSlug}/`);
    await page('Album details', `/album/${albumSlug}/details/`);
    await page('Album reviews', `/album/${albumSlug}/reviews/`);
  }
  if (artistSlug) {
    await page('Artist page', `/artist/${artistSlug}/`);
    await page('Artist albums', `/artist/${artistSlug}/albums/`);
    await page('Artist songs', `/artist/${artistSlug}/songs/`);
    await page('Artist reviews', `/artist/${artistSlug}/reviews/`);
    await page('Artist listeners', `/artist/${artistSlug}/listeners/`);
  }

  /* seed pages: member + list + review */
  const membersHtml = (await req('/members/')).text;
  const memberName = (membersHtml.match(/href="\/member\/([^"/]+)\//) || [])[1];
  if (memberName) {
    for (const tab of ['overview', 'listening', 'diary', 'reviews', 'lists', 'watchlist', 'followers', 'following', 'stats']) {
      await page('Member tab ' + tab, `/member/${memberName}/?tab=${tab}`);
    }
    await page('Member diary', `/diary/${memberName}/`);
    await page('Member watchlist', `/watchlist/${memberName}/`);
  }
  const listsHtml = (await req('/lists/')).text;
  const listHref = (listsHtml.match(/href="(\/[^"/]+\/list\/[^"/]+\/)"/) || [])[1];
  if (listHref) await page('List page', listHref);
  const reviewsHtml = (await req('/reviews/')).text;
  const reviewHref = (reviewsHtml.match(/href="(\/[^"/]+\/review\/\d+\/?)"/) || [])[1];
  if (reviewHref) await page('Review page', reviewHref);
  const genreSlug = ((await req('/genres/')).text.match(/href="\/genre\/([^"/]+)\//) || [])[1];
  if (genreSlug) await page('Genre page', `/genre/${genreSlug}/`);

  /* ---------- auth flows ---------- */
  const s = new Session();
  const uname = 'smoketest' + Math.floor(Math.random() * 100000);
  const join = await s.post('/join', { username: uname, email: `${uname}@example.com`, password: 'password123', password2: 'password123' });
  check('Sign up redirects', join.status === 302, 'status ' + join.status);
  check('Sign up sets session', !!s.cookies.fielder_session);

  await page('Home (signed in)', '/'); // uses shared fetch without cookie, but should redirect to landing
  const authedHome = await s.get('/');
  check('Signed-in home renders dashboard', /Your stats|Your FIELDER home|From people you follow/.test(authedHome.text), 'no dashboard markers');
  check('Signed-in header shows nav', /Sign out|Listening/.test(authedHome.text));

  /* duplicate username must fail */
  const dup = await s.post('/join', { username: uname, email: `x${uname}@example.com`, password: 'password123', password2: 'password123' });
  check('Duplicate username rejected', dup.status === 400 && /already taken/i.test(dup.text));

  /* profile + settings */
  await page('Own profile', `/member/${uname}/`);
  const settingsPage = await s.get('/settings');
  check('Settings loads', settingsPage.status === 200);
  const saveSettings = await s.post('/settings', { display_name: 'Smoke Tester', bio: 'Testing', email: `${uname}@example.com`, location: 'Cairo', pronoun: 'they/them' });
  check('Settings save redirects', saveSettings.status === 302);
  const welcome = await s.get('/welcome');
  check('Welcome page loads', welcome.status === 200, 'status ' + welcome.status);

  /* rating a real item with halves */
  if (songSlug) {
    const rate = await s.post('/api/rate', { item_type: 'song', item_id: (await s.get(`/song/${songSlug}/`)).text.match(/data-rate-type="song" data-rate-id="(\d+)"/)[1], rating: '4.5' });
    check('Rate song 4.5', rate.status === 200 && rate.json && rate.json.rating === 4.5, JSON.stringify(rate.json));
    const reRate = await s.post('/api/rate', { item_type: 'song', item_id: rate.json ? (await s.get(`/song/${songSlug}/`)).text.match(/data-rate-type="song" data-rate-id="(\d+)"/)[1] : 1, rating: '0' });
    check('Remove rating', reRate.status === 200);
  }

  /* review a real album */
  if (albumSlug) {
    const rev = await s.post(`/${albumSlug}/review`, { body: 'A smoke-test review of this album, written to confirm the composer works.', contains_spoilers: '', is_private: '' });
    check('Post review redirects', rev.status === 302, 'status ' + rev.status);
    const albumPage = await s.get(`/album/${albumSlug}/`);
    check('Review appears on album page', albumPage.text.includes('smoke-test review'));
    const reviewId = (albumPage.text.match(new RegExp('href="/' + uname + '/review/([0-9]+)/"')) || [])[1];
    if (reviewId) {
      const comment = await s.post('/api/comment', { review_id: reviewId, body: 'A comment from the smoke test.' });
      check('Comment posts', comment.status === 200 && comment.json && comment.json.html);
      const like = await s.post('/api/like', { target_type: 'review', target_id: reviewId });
      check('Like review', like.status === 200 && like.json && like.json.liked === true);
      const rd = await s.get(`/${uname}/review/${reviewId}/`);
      check('Review detail page', rd.status === 200, 'status ' + rd.status);
    }
  }

  /* diary */
  const albumIdMatch = albumSlug ? (await s.get(`/album/${albumSlug}/`)).text.match(/data-rate-id="(\d+)"/) : null;
  if (albumIdMatch) {
    const diary = await s.post('/api/diary', { item_type: 'album', item_id: albumIdMatch[1], listened_on: new Date().toISOString().slice(0, 10), rating: '5', note: 'smoke test listen' });
    check('Log listen to diary', diary.status === 200 && diary.json && diary.json.ok);
    const diaryPage = await s.get(`/diary/${uname}/`);
    check('Diary page shows entry', diaryPage.text.includes('smoke test listen'));
  }

  /* watchlist */
  if (albumIdMatch) {
    const w = await s.post('/api/watchlist', { item_type: 'album', item_id: albumIdMatch[1] });
    check('Want to listen toggles on', w.status === 200 && w.json.inList === true);
    const wl = await s.get(`/watchlist/${uname}/`);
    check('Watchlist page renders item', wl.status === 200);
  }

  /* lists: create, add, view */
  const newList = await s.post('/lists/new', { title: 'Smoke test list', description: 'Created by the smoke test', is_ranked: '1' });
  check('Create list redirects', newList.status === 302);
  const myProfile = await s.get(`/member/${uname}/?tab=lists`);
  const listSlug = (myProfile.text.match(new RegExp(`/${uname}/list/([^"/]+)/`)) || [])[1];
  if (listSlug) {
    const editPage = await s.get(`/${uname}/list/${listSlug}/edit`);
    check('List edit page opens for owner', editPage.status !== 404 && editPage.status !== 500, 'status ' + editPage.status);
    const add = await s.post(`/${uname}/list/${listSlug}/add`, { item_type: 'album', item_id: albumIdMatch ? albumIdMatch[1] : 1 });
    check('Add item to list', add.status === 200 || add.status === 302);
    const listPage = await s.get(`/${uname}/list/${listSlug}/`);
    check('List page renders', listPage.status === 200 && listPage.text.includes('Smoke test list'));
    await page('List page (own)', `/${uname}/list/${listSlug}/`);
  }

  /* follow another member via API */
  if (memberName && memberName !== uname) {
    const other = (await req('/members/')).text.match(/data-follow="(\d+)"/);
    if (other) {
      const f = await s.post('/api/follow', { user_id: other[1] });
      check('Follow member', f.status === 200 && f.json.following === true);
    }
  }

  /* search + suggest + API */
  const suggest = await req('/api/suggest?q=ra');
  check('Suggest API', suggest.status === 200 && suggest.text.includes('results'));
  const api = await req('/api/v1/items?type=album&limit=5');
  check('Public items API', api.status === 200 && api.text.includes('"items"'));
  const ratingsApi = await req('/api/v1/ratings?type=album');
  check('Public ratings API', ratingsApi.status === 200 && ratingsApi.text.includes('"ratings"'));
  await page('Search typed', '/search?q=the&type=album');
  const recs = await s.get('/recommendations/');
  check('Recommendations render for member', recs.status === 200 && !/ReferenceError|is not defined/i.test(recs.text), 'status ' + recs.status);
  await page('Rankings hub page', '/rankings/');
  await page('Popular albums ranking', '/albums/popular/');
  await page('API landing redirects', '/api/', { expect: 302 });
  await page('API docs alias redirects', '/api-docs', { expect: 302 });
  const apiDocs = await req('/api/docs');
  check('API docs render', apiDocs.status === 200 && /api\/v1\/items/.test(apiDocs.text));
  await page('Albums by year', '/albums/year/1997/');

  /* member profile list links must be absolute and resolvable */
  const ownProfile2 = await s.get(`/member/${uname}/?tab=lists`);
  check('Profile list links are well-formed', !/href="\/\//.test(ownProfile2.text) && !/href="\/member\/\/"/.test(ownProfile2.text), 'double-slash href found');

  /* sign out + sign back in */
  const out = await s.post('/signout', {});
  check('Sign out redirects', out.status === 302);
  const s2 = new Session();
  const back = await s2.post('/signin', { username: uname, password: 'password123' });
  check('Sign in works', back.status === 302, 'status ' + back.status);
  const badLogin = await s2.post('/signin', { username: uname, password: 'wrongpassword' });
  check('Bad password rejected', badLogin.status === 400);

  /* import flow */
  const impPage = await s2.get('/import');
  check('Import page loads', impPage.status === 200);
  const imp = await s2.post('/import', { source: 'spotify', payload: JSON.stringify([{ title: 'Fake Song Title', artist: 'Nobody', played_at: '2026-01-01' }]) });
  check('Import runs', imp.status === 200 && /Imported/i.test(imp.text));

  /* admin */
  const s3 = new Session();
  await s3.post('/signin', { username: 'reelnotes', password: 'password123' });
  const admin = await s3.get('/admin');
  check('Admin dashboard loads', admin.status === 200 && /Catalog maintenance/.test(admin.text));
  const nonAdmin = await s2.get('/admin');
  check('Non-admin blocked from admin', nonAdmin.status === 403);

  /* console output */
  console.log(`\n${pass} passed, ${fail} failed in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  if (fail) { console.log('FAILURES:\n - ' + failures.join('\n - ')); process.exit(1); }
})();
