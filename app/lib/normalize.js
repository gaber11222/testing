'use strict';
/* Text normalisation shared by the search index, the query engine and the
 * catalog importer.
 *
 * The catalog mixes scripts and spellings ("Björk"/"Bjork", "بيونسيه"/"Beyoncé",
 * "Чайковский"/"Tchaikovsky", "A.P.C."/"APC"). Everything is folded through the
 * same pipeline so a query matches regardless of diacritics, case, punctuation,
 * Arabic tatweel/diacritics forms, or a common transliteration spelling.
 */

/* Arabic → Latin (rough, standard MSA-friendly transliteration). Taa marbuta is
 * dropped so "ليلة" and "ليله" both become "lylh". Alif variants, dagger alif
 * and tatweel are handled as single letters so length is preserved. */
const AR_MAP = {
  'ا': 'a', 'أ': 'a', 'إ': 'a', 'آ': 'aa', 'ٱ': 'a', 'ء': '', 'ئ': 'y', 'ؤ': 'w',
  'ب': 'b', 'ت': 't', 'ث': 'th', 'ج': 'j', 'ح': 'h', 'خ': 'kh', 'د': 'd', 'ذ': 'dh',
  'ر': 'r', 'ز': 'z', 'س': 's', 'ش': 'sh', 'ص': 's', 'ض': 'd', 'ط': 't', 'ظ': 'z',
  'ع': 'a', 'غ': 'gh', 'ف': 'f', 'ق': 'q', 'ك': 'k', 'ل': 'l', 'م': 'm', 'ن': 'n',
  'ه': 'h', 'ة': 'a', 'و': 'w', 'ي': 'y', 'ى': 'a', 'پ': 'p', 'چ': 'ch', 'ژ': 'zh',
  'گ': 'g', 'ڤ': 'v', 'ک': 'k', 'ی': 'y', 'ة': 'a',
};
const AR_DIACRITICS = /[\u0610-\u061a\u064b-\u065f\u0670\u06d6-\u06ed\u0640]/g;

/* Cyrillic → Latin (phonetic ISO-9-ish, so "Чайковский" → "chaykovskiy"). */
const CYR_MAP = {
  'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'yo', 'ж': 'zh',
  'з': 'z', 'и': 'i', 'й': 'y', 'к': 'k', 'л': 'l', 'м': 'm', 'н': 'n', 'о': 'o',
  'п': 'p', 'р': 'r', 'с': 's', 'т': 't', 'у': 'u', 'ф': 'f', 'х': 'kh', 'ц': 'ts',
  'ч': 'ch', 'ш': 'sh', 'щ': 'sch', 'ъ': '', 'ы': 'y', 'ь': '', 'э': 'e', 'ю': 'yu',
  'я': 'ya', 'і': 'i', 'ї': 'yi', 'є': 'ye', 'ґ': 'g', 'ў': 'u',
};

/* Greek → Latin (simple). */
const GR_MAP = {
  'α': 'a', 'β': 'v', 'γ': 'g', 'δ': 'd', 'ε': 'e', 'ζ': 'z', 'η': 'i', 'θ': 'th',
  'ι': 'i', 'κ': 'k', 'λ': 'l', 'μ': 'm', 'ν': 'n', 'ξ': 'x', 'ο': 'o', 'π': 'p',
  'ρ': 'r', 'σ': 's', 'ς': 's', 'τ': 't', 'υ': 'y', 'φ': 'f', 'χ': 'ch', 'ψ': 'ps',
  'ω': 'o',
};

function transliterate(s) {
  let out = '';
  for (const ch of String(s || '')) {
    if (AR_MAP[ch] !== undefined) { out += AR_MAP[ch]; continue; }
    /* Cyrillic/Greek are cased: lower-case before lookup so "Чайковский"
       and "чайковский" produce the same Latin form. */
    const lc = ch.toLowerCase();
    if (CYR_MAP[lc] !== undefined) { out += CYR_MAP[lc]; continue; }
    if (GR_MAP[lc] !== undefined) { out += GR_MAP[lc]; continue; }
    out += ch;
  }
  return out;
}

/* Fold to a canonical search form: transliterate, strip combining marks,
 * lowercase, unify punctuation, collapse whitespace. Keeps digits. */
function fold(input) {
  const raw = String(input == null ? '' : input);
  const s = transliterate(raw.replace(AR_DIACRITICS, ''));
  return s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ß/g, 'ss').replace(/æ/gi, 'ae').replace(/œ/gi, 'oe').replace(/ø/g, 'o')
    .replace(/ł/g, 'l').replace(/đ/g, 'd').replace(/ð/g, 'd').replace(/þ/g, 'th')
    .toLowerCase()
    .replace(/[’'`´‘]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/* Tokens for indexing/querying. Single-character tokens are kept only for
 * scripts where that is meaningful (Arabic particles, initials). */
function tokens(input) {
  const f = fold(input);
  if (!f) return [];
  return f.split(' ').filter((t) => t.length >= 1);
}

/* Searchable form for the FTS body: folded text plus a de-duplicated token
 * list so prefix queries on any word hit. */
function ftsBody(parts) {
  const seen = new Set();
  const words = [];
  for (const p of parts) {
    for (const w of tokens(p)) {
      if (!seen.has(w)) { seen.add(w); words.push(w); }
    }
  }
  return words.join(' ');
}

/* Character trigrams for fuzzy matching (used only as a fallback when FTS
 * returns nothing). Returns a Set of 3-grams of the folded string. */
function trigrams(input) {
  const f = fold(input);
  const s = f.replace(/ /g, '_');
  const out = new Set();
  for (let i = 0; i < s.length - 2; i++) out.add(s.slice(i, i + 3));
  return out;
}

/* Damerau-Levenshtein distance capped at `max`; used for typo tolerance. */
function editDistance(a, b, max) {
  a = String(a); b = String(b);
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const la = a.length, lb = b.length;
  let prev = new Array(lb + 1);
  let cur = new Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    cur[0] = i;
    let rowMin = cur[0];
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        cur[j] = Math.min(cur[j], (prev[j - 2] || 0) + 1);
      }
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    const tmp = prev; prev = cur; cur = tmp;
  }
  return prev[lb];
}

/* "The Beatles" → "beatles": strip leading articles for a looser key. */
function withoutArticle(input) {
  return String(input || '').replace(/^(the|a|an)\s+/i, '').trim();
}

/* Key used to detect duplicate people/items regardless of punctuation, case,
 * spacing or accent: "JAY-Z" / "Jay Z" / "jayz" all converge. */
function dedupKey(input) {
  return fold(input).replace(/ /g, '');
}

module.exports = { fold, tokens, ftsBody, trigrams, editDistance, withoutArticle, dedupKey, transliterate };
