'use strict';

const assert = require('node:assert/strict');
const C = require('../app/lib/providers/common');
const Wikidata = require('../app/lib/providers/wikidata');
const Providers = require('../app/lib/music-providers');

function item(kind, source, id, title, artistName, extra = {}) {
  return C.makeItem(kind, source, id, title, artistName, extra);
}

assert.equal(C.fold('أَنْتَ عُمْرِي'), C.fold('انت عمري'), 'Arabic hamza and diacritics normalize');
assert.equal(C.fold('إنت عمري'), C.fold('انت عمري'), 'alef variants normalize');
assert.equal(C.fold('Wégz'), C.fold('Wegz'), 'Latin accents normalize');
assert.ok(C.variantTags('Where Did You Sleep Last Night (Live)').includes('live'));
assert.ok(C.variantTags('One More Time (Daft Punk Remix)').includes('remix'));
assert.ok(C.variantTags('Hey Jude — Cover').includes('cover'));

const query = 'The Beatles Hey Jude';
const original = item('song', 'itunes', '100', 'Hey Jude', 'The Beatles', { duration: 431 });
const cover = item('song', 'audius', '200', 'Hey Jude (Cover)', 'Unknown DJ', { duration: 430 });
assert.ok(C.score(original, query) > C.score(cover, query), 'the matching artist/title ranks above a cover');

const wegzQuery = 'البخت ويجز';
const wegzOriginal = item('song', 'itunes', '300', 'البخت', 'Wegz', { duration: 211 });
const mashup = item('song', 'audius', '400', 'البخت Wegz Mashup', 'DJ Example', { duration: 210 });
assert.ok(C.score(wegzOriginal, wegzQuery) > C.score(mashup, wegzQuery), 'the artist credit ranks the original above a mashup');

const daftQuery = 'Daft Punk One More Time';
const daftOriginal = item('song', 'itunes', '500', 'One More Time', 'Daft Punk', { duration: 320 });
const daftRemix = item('song', 'audius', '501', 'One More Time (Remix)', 'Daft Punk', { duration: 321 });
assert.ok(C.score(daftOriginal, daftQuery) > C.score(daftRemix, daftQuery), 'unrequested remix is demoted');

const duplicateA = item('song', 'itunes', '601', 'Creep', 'Radiohead', { duration: 238, isrc: 'GBAYE9400052' });
const duplicateB = item('song', 'musicbrainz', 'mbid-601', 'Creep', 'Radiohead', { duration: 239, isrc: 'GBAYE9400052' });
const separateLive = item('song', 'musicbrainz', 'mbid-602', 'Creep (Live)', 'Radiohead', { duration: 240 });
const merged = C.merge([duplicateA, duplicateB, separateLive], 'Radiohead Creep');
assert.equal(merged.filter((x) => x.kind === 'song').length, 2, 'exact cross-provider duplicate merges while live remains separate');
assert.equal(merged.find((x) => x.title === 'Creep').sources.length, 2, 'merged duplicate keeps both source labels');

const artistOne = item('artist', 'itunes', 'artist-1', 'Phoenix', '');
const artistTwo = item('artist', 'audius', 'artist-2', 'Phoenix', '');
const artists = C.merge([artistOne, artistTwo], 'Phoenix');
assert.equal(artists.length, 2, 'same artist name alone is not enough to merge artists');

const heyJudeWithoutArtistId = item('song', 'wikidata', 'Q60860674', 'Hey Jude', 'The Beatles');
const beatlesProfile = item('artist', 'wikidata', 'Q1299', 'The Beatles', '');
const linkedArtistRows = C.merge([heyJudeWithoutArtistId, beatlesProfile], 'The Beatles Hey Jude');
const linkedHeyJude = linkedArtistRows.find(row => row.kind === 'song');
assert.equal(linkedHeyJude.artistUrl, '/catalog/artist/wikidata/Q1299?title=The%20Beatles', 'song credit links directly to the exact matching artist profile');
const noProfileSong = item('song', 'wikidata', 'Q777', 'Creep', 'Radiohead');
const noProfileLink = noProfileSong.artistUrl || '/search?q=' + encodeURIComponent(noProfileSong.artistName) + '&type=artist';
assert.equal(noProfileLink, '/search?q=Radiohead&type=artist', 'artist name remains a clickable search fallback without a verified profile ID');


// Alternative names returned by Wikidata must contribute to search relevance.
const aliasItem = item('song', 'wikidata', 'Q700', 'يا طير', 'فيروز', { aliases: ['Ya Teir', 'Ya Tayr'] });
assert.ok(C.score(aliasItem, 'Ya Tayr') > 70, 'alternate script/title aliases are searchable');

// A resolved artist entity anchors the song ranking; uploads that merely mention
// the artist in their title (DJ edits/covers) remain visible but are demoted.
const beatlesArtist = item('artist', 'wikidata', 'Q1299', 'The Beatles', '');
const beatlesOriginal = item('song', 'itunes', '701', 'Hey Jude', 'The Beatles', { duration: 431 });
const djEdit = item('song', 'audius', '702', 'The Beatles: Hey Jude DJ Edit', 'DJ Rafe', { duration: 430 });
const anchored = C.merge([djEdit, beatlesArtist, beatlesOriginal], 'The Beatles Hey Jude');
assert.equal(anchored.find(x => x.kind === 'song').external_id, '701', 'exactly credited artist outranks a DJ edit');


// Wikidata item typing is verified from class/identifier statements rather than
// treating every matching label as a song recording.
function wdEntity(qid, classes = [], claims = {}) {
  return {
    id: qid,
    labels: { en: { value: 'Test entity' } },
    descriptions: { en: { value: 'Test description' } },
    claims: Object.assign({
      P31: classes.map(id => ({ mainsnak: { datavalue: { value: { id } } } })),
    }, claims),
  };
}
assert.equal(Wikidata.classify(wdEntity('Q1', ['Q7302866'])), 'song', 'audio track is a song recording');
assert.equal(Wikidata.classify(wdEntity('Q2', ['Q55850593'])), 'song', 'vocal track is a song recording');
assert.equal(Wikidata.classify(wdEntity('Q3', ['Q55850643'])), 'song', 'instrumental track is a song recording');
assert.equal(Wikidata.classify(wdEntity('Q4', ['Q2088357'])), 'artist', 'musical ensemble is an artist');
assert.equal(Wikidata.classify(wdEntity('Q5', ['Q639669'])), 'artist', 'musician is an artist');
assert.equal(Wikidata.classify(wdEntity('Q6', ['Q482994'])), 'album', 'album class is an album');
assert.equal(Wikidata.classify(wdEntity('Q7', ['Q105543609'])), 'work', 'musical work is not a recording');

const descriptionOnlyTrack = wdEntity('Q60860674', ['Q55850593'], {});
descriptionOnlyTrack.descriptions = { en: { value: 'vocal track by The Beatles; 1968 studio recording' } };
const descriptionOnlyItem = Wikidata.toItem({ id: 'Q60860674', label: 'Hey Jude' }, descriptionOnlyTrack);
assert.equal(descriptionOnlyItem.artistName, 'The Beatles', 'Wikidata vocal-track description supplies the credited artist when the performer claim is absent');

const performerEntity = wdEntity('Q8', ['Q7302866'], {
  P175: [{ mainsnak: { datavalue: { value: { id: 'Q1299' } } } }],
  P4404: [{ mainsnak: { datavalue: { value: '12345678-1234-1234-1234-123456789012' } } }],
});
const performerSong = Wikidata.toItem({ id: 'Q8', label: 'Hey Jude' }, performerEntity, {
  Q1299: { labels: { en: { value: 'The Beatles' } } },
});
assert.equal(performerSong.artistName, 'The Beatles', 'Wikidata performer label populates artist name');
assert.equal(performerSong.artistUrl, '/catalog/artist/wikidata/Q1299?title=The%20Beatles', 'performer has a resolvable artist URL');


assert.equal(Providers.titleFocusedQuery('Radiohead Creep'), 'Creep', 'English artist + title query focuses the title');
assert.equal(Providers.titleFocusedQuery('The Beatles Hey Jude'), 'Hey Jude', 'multi-word band name is kept out of the Apple title term');
assert.equal(Providers.titleFocusedQuery('البخت ويجز'), 'البخت', 'Arabic title-first query keeps the title');
assert.equal(Providers.titleFocusedQuery('Nirvana Where Did You Sleep Last Night Live'), 'Where Did You Sleep Last Night Live', 'long English track titles are not truncated');
const terms = Wikidata.searchTerms('The Beatles Hey Jude', null);
assert.deepEqual(terms, ['The Beatles Hey Jude', 'Hey Jude', 'The Beatles'], 'title term is searched before artist-only term');
assert.deepEqual(Wikidata.searchTerms('البخت ويجز', null), ['البخت ويجز', 'البخت', 'ويجز'], 'Arabic title-first search terms are kept in useful order');
assert.deepEqual(Wikidata.searchTerms('أنت عمري أم كلثوم', null), ['أنت عمري أم كلثوم', 'أنت عمري', 'انت عمري'], 'Arabic hamza normalization creates a useful alternate search term');
assert.ok(Wikidata.searchTerms('The Beatles Hey Jude', null).length <= 3, 'Wikidata search uses at most three bounded terms');
assert.ok(Wikidata.classify(wdEntity('Q60860674', ['Q55850593'] )) === 'song', 'Wikidata vocal track is a recording, not a work');
assert.ok(C.variantTags('The Beatles: Hey Jude [DJ Edit]').includes('dj-edit'), 'DJ edits stay separate from the studio recording');
console.log('External search tests passed: Arabic folding, variants, ranking, duplicate rules, artist identity.');
