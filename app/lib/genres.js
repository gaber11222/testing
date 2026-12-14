'use strict';
/* Canonical genre vocabulary.
 *
 * Catalog sources tag music inconsistently ("Rap/Hip Hop", "Indie Rock/Rock Pop",
 * "Films/Games"). This module maps those raw tags onto one small, stable set of
 * genres so browsing, filtering and item badges stay coherent. Nothing is
 * invented: a canonical genre exists only because real catalog items matched it.
 */

const GENRE_MAP = [
  [/rap|hip hop|hip-hop|trap|grime|drill/, 'Rap/Hip Hop'],
  [/r&b|rnb|soul|funk|neo soul/, 'R&B'],
  [/^pop$|pop rock|k-pop|j-pop|synthpop|indie pop|dance pop|electropop|chanson|boy band/, 'Pop'],
  [/metal|hardcore|punk|emo|screamo|grindcore/, 'Metal'],
  [/jazz|bebop|swing|bossa|ragtime/, 'Jazz'],
  [/classical|orchestra|opera|baroque|symphon|chamber|soundtrack|score|films|anime|game|musical/, 'Classical'],
  [/country|bluegrass|americana|folk|singer-songwriter/, 'Folk'],
  [/reggae|dancehall|ska|dub$/, 'Reggae'],
  [/blues/, 'Blues'],
  [/electro|house|techno|edm|trance|drum and bass|drum & bass|dnb|dubstep|ambient|synth|chillwave|idm/, 'Electronic'],
  [/latin|salsa|reggaeton|bachata|cumbia|afrobeat|afro|samba|tango/, 'Latin'],
  [/gospel|christian|worship|spiritual/, 'Gospel'],
  [/alternative|alt rock|indie|shoegaze|dream pop|post-rock|grunge|britpop|noise/, 'Alternative'],
  [/rock|guitar|hard rock|psychedelic|grunge/, 'Rock'],
  [/dance|disco|club|electro swing/, 'Dance'],
];

function canonicalGenre(tag) {
  const t = String(tag || '').toLowerCase().trim();
  if (!t) return null;
  for (const [re, name] of GENRE_MAP) if (re.test(t)) return name;
  return null;
}

/* Returns the canonical genres for a list of raw tags, de-duplicated, in the
 * order the map defines them. */
function canonicalGenres(tags) {
  const out = [];
  for (const tag of tags || []) {
    const g = canonicalGenre(tag);
    if (g && !out.includes(g)) out.push(g);
  }
  return out;
}

const GENRE_ORDER = GENRE_MAP.map(([, name]) => name).filter((v, i, a) => a.indexOf(v) === i);

module.exports = { GENRE_MAP, GENRE_ORDER, canonicalGenre, canonicalGenres };
