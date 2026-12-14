'use strict';

const PUBLIC = new Set([
  'index', 'home', 'films', 'popular', 'reviews', 'lists', 'members', 'search',
  'signin', 'join', 'songs', 'albums', 'artists', 'song', 'album', 'artist',
  'review', 'list', 'member', 'genre', 'genres', 'year', 'stats', 'pro',
  'welcome', 'about', 'news', 'apps', 'journal', 'podcast', 'showdown', 'video-store',
  'import', 'api',
]);

function timeAgo(input) {
  if (!input) return '';
  const d = new Date(String(input).replace(' ', 'T') + (String(input).includes('Z') ? '' : 'Z'));
  const s = Math.max(1, Math.floor((Date.now() - d.getTime()) / 1000));
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60);
  if (h < 24) return h + 'h';
  const dd = Math.floor(h / 24);
  if (dd < 30) return dd + 'd';
  const mo = Math.floor(dd / 30);
  if (mo < 12) return mo + 'mo';
  const y = Math.floor(mo / 12);
  if (y < 10) return y + 'y';
  return '10y+';
}

function dateLong(input) {
  if (!input) return '';
  const d = new Date(String(input).replace(' ', 'T') + (String(input).includes('Z') ? '' : 'Z'));
  if (isNaN(d)) return '';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function dateNumeric(input) {
  if (!input) return '';
  const d = new Date(String(input).replace(' ', 'T') + (String(input).includes('Z') ? '' : 'Z'));
  if (isNaN(d)) return '';
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
}

function durationText(sec) {
  if (!sec || sec <= 0) return '';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  if (m < 60) return `${m}:${String(s).padStart(2, '0')}`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function durationLong(sec) {
  if (!sec) return '';
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  if (h) return `${h} hr ${m} min`;
  return `${m} min`;
}

function starClass(rating) {
  const r = Math.round((Number(rating) || 0) * 2) / 2;
  const whole = Math.floor(r);
  const half = r % 1 !== 0;
  let cls = 'rating';
  cls += ' rated-' + Math.min(5, whole);
  if (half) cls += ' has-half';
  return cls;
}

/* Render a star widget: green filled stars for r x .5 */
function stars(rating, opts = {}) {
  const r = Math.round((Number(rating) || 0) * 2) / 2;
  const size = opts.size || '';
  let html = `<span class="stars ${size}" aria-label="${r} out of 5 stars">`;
  for (let i = 1; i <= 5; i++) {
    let cls = 'star';
    if (r >= i) cls += ' full';
    else if (r >= i - 0.5) cls += ' half';
    html += `<span class="${cls}"></span>`;
  }
  html += '</span>';
  return html;
}

/* Interactive 5-star, half-increment control */
function ratingWidget(itemType, itemId, current, opts = {}) {
  const val = Number(current) || 0;
  let html = `<div class="rating-widget ${opts.cls || ''}" data-rate-type="${itemType}" data-rate-id="${itemId}" data-value="${val}">`;
  for (let i = 1; i <= 5; i++) {
    html += `<span class="rstar" data-v="${i}">`;
    html += `<span class="half-hit left" data-v="${current === undefined ? i - 0.5 : i - 0.5}" data-h="1"></span>`;
    html += `<span class="half-hit right" data-v="${i}"></span>`;
    html += '</span>';
  }
  html += `<span class="rw-clear" title="Remove rating">×</span></div>`;
  return html;
}

function plural(n, word) { return `${n} ${word}${Number(n) === 1 ? '' : 's'}`; }

function numberFmt(n) {
  n = Number(n) || 0;
  if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
  return String(n);
}

function escapeHtml(s) {
  if (s == null) return '';
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function nl2br(s) {
  return escapeHtml(s).replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br>');
}

function initials(name) {
  return String(name || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0] || '').join('').toUpperCase() || '?';
}

/* Deterministic pastel avatar colour from a string */
function colorFor(str) {
  let h = 0;
  for (let i = 0; i < String(str).length; i++) h = (h * 31 + String(str).charCodeAt(i)) % 360;
  return `hsl(${h} 45% 38%)`;
}

function paginate(page, perPage, total) {
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const p = Math.min(Math.max(1, Number(page) || 1), totalPages);
  return { page: p, perPage, total, totalPages, offset: (p - 1) * perPage };
}

function queryString(base, params) {
  const q = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') q.set(k, v); });
  const s = q.toString();
  return base + (s ? '?' + s : '');
}

module.exports = {
  timeAgo, dateLong, dateNumeric, durationText, durationLong, starClass, stars, ratingWidget,
  plural, numberFmt, escapeHtml, nl2br, initials, colorFor, paginate, queryString, PUBLIC,
};
