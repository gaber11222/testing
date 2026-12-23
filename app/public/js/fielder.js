/* FIELDER client interactions */
(function () {
  'use strict';
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  function toast(msg, isErr) {
    const el = $('[data-toast]');
    if (!el) return;
    el.textContent = msg;
    el.style.background = isErr ? '#7c2a34' : '#2c3440';
    el.classList.add('show');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove('show'), 2400);
  }
  window.fielderToast = toast;

  async function post(url, data) {
    const body = new URLSearchParams();
    Object.keys(data || {}).forEach((k) => body.append(k, data[k]));
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'fetch' },
      body: body.toString(),
    });
    let json = {};
    try { json = await res.json(); } catch (e) {}
    if (res.status === 401) {
      window.location.href = '/signin?next=' + encodeURIComponent(window.location.pathname);
      throw new Error('auth');
    }
    if (!res.ok) throw new Error(json.error || 'Request failed');
    return json;
  }

  /* ---------- nav dropdowns ---------- */
  $$('[data-drop]').forEach((drop) => {
    const btn = $('button', drop);
    if (!btn) return;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      $$('[data-drop]').forEach((d) => d !== drop && d.classList.remove('open'));
      drop.classList.toggle('open');
    });
  });
  document.addEventListener('click', () => $$('[data-drop]').forEach((d) => d.classList.remove('open')));

  const mob = $('[data-mobile-toggle]');
  if (mob) mob.addEventListener('click', () => $('[data-mobile-menu]').classList.toggle('open'));

  /* ---------- rating widgets ---------- */
  function paintWidget(w, val) {
    w.dataset.value = val;
    w.classList.toggle('has-value', val > 0);
    $$('.rstar', w).forEach((star, i) => {
      const n = i + 1;
      star.classList.toggle('on', val >= n);
      star.classList.toggle('half', val > 0 && val < n && val >= n - 0.5);
    });
  }

  document.addEventListener('click', async (e) => {
    const hit = e.target.closest('.rating-widget .half-hit');
    if (hit) {
      const w = hit.closest('.rating-widget');
      if (w.classList.contains('readonly')) return;
      const v = Number(hit.dataset.v);
      const prev = Number(w.dataset.value) || 0;
      const val = Math.abs(prev - v) < 0.001 ? 0 : v;
      paintWidget(w, val);
      const type = w.dataset.rateType;
      const id = w.dataset.rateId;
      try {
        const r = await post('/api/rate', { item_type: type, item_id: id, rating: val });
        toast(val > 0 ? 'Rated ' + val.toFixed(1).replace('.0', '') + ' stars' : 'Rating removed');
        $$('[data-rating-for="' + type + '-' + id + '"]').forEach((el) => {
          el.textContent = r.average ? r.average.toFixed(2) : '—';
        });
        const cnt = $('[data-count-for="' + type + '-' + id + '"]');
        if (cnt) cnt.textContent = r.count;
      } catch (err) {
        if (err.message !== 'auth') { toast(err.message || 'Could not save rating', true); paintWidget(w, prev); }
      }
      return;
    }
    const clear = e.target.closest('.rw-clear');
    if (clear) {
      const w = clear.closest('.rating-widget');
      paintWidget(w, 0);
      try { await post('/api/rate', { item_type: w.dataset.rateType, item_id: w.dataset.rateId, rating: 0 }); toast('Rating removed'); }
      catch (err) { if (err.message !== 'auth') toast('Could not remove rating', true); }
    }
  });

  /* hover preview on interactive widgets */
  document.addEventListener('mouseover', (e) => {
    const hit = e.target.closest('.rating-widget .half-hit');
    if (!hit) return;
    const w = hit.closest('.rating-widget');
    if (w.classList.contains('readonly')) return;
    paintWidget(w, Number(hit.dataset.v));
  });
  $$('.rating-widget').forEach((w) => {
    paintWidget(w, Number(w.dataset.value) || 0);
    w.addEventListener('mouseleave', () => paintWidget(w, Number(w.dataset.value) || 0));
  });

  /* ---------- likes ---------- */
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-like]');
    if (!btn) return;
    e.preventDefault();
    try {
      const r = await post('/api/like', { target_type: btn.dataset.like, target_id: btn.dataset.id });
      btn.classList.toggle('liked', r.liked);
      const c = $('[data-like-count]', btn);
      if (c) c.textContent = r.count > 0 ? r.count : '';
    } catch (err) { if (err.message !== 'auth') toast(err.message, true); }
  });

  /* ---------- follow ---------- */
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-follow]');
    if (!btn) return;
    e.preventDefault();
    try {
      const r = await post('/api/follow', { user_id: btn.dataset.follow });
      btn.textContent = r.following ? 'Following' : 'Follow';
      btn.classList.toggle('is-on', r.following);
      toast(r.following ? 'Now following' : 'Unfollowed');
    } catch (err) { if (err.message !== 'auth') toast(err.message, true); }
  });

  /* ---------- watchlist / want to listen ---------- */
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-watch]');
    if (!btn) return;
    e.preventDefault();
    try {
      const r = await post('/api/watchlist', { item_type: btn.dataset.type, item_id: btn.dataset.id });
      btn.classList.toggle('is-on', r.inList);
      btn.querySelector('[data-label]') && (btn.querySelector('[data-label]').textContent = r.inList ? 'In your want-to-listen' : 'Want to listen');
      if (!btn.querySelector('[data-label]')) btn.textContent = r.inList ? 'In your want-to-listen' : 'Want to listen';
      toast(r.inList ? 'Added to want to listen' : 'Removed from want to listen');
    } catch (err) { if (err.message !== 'auth') toast(err.message, true); }
  });

  /* ---------- favorites ---------- */
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-favorite]');
    if (!btn) return;
    e.preventDefault();
    try {
      const r = await post('/api/favorite', { item_type: btn.dataset.type, item_id: btn.dataset.id });
      const selected = !!r.value;
      btn.classList.toggle('is-on', selected);
      const label = $('[data-favorite-label]', btn);
      if (label) label.textContent = selected ? 'Your favorite' : 'Add to favorites';
      toast(selected ? 'Added to your favorites' : 'Removed from favorites');
    } catch (err) { if (err.message !== 'auth') toast(err.message || 'Could not update favorite', true); }
  });

  /* ---------- modals ---------- */
  window.openModal = function (id) {
    const m = document.getElementById(id);
    if (m) m.style.display = 'flex';
  };
  window.closeModal = function (el) {
    const m = el.closest('.modal-backdrop');
    if (m) m.style.display = 'none';
  };
  document.addEventListener('click', (e) => {
    if (e.target.classList && e.target.classList.contains('modal-backdrop')) e.target.style.display = 'none';
    const closer = e.target.closest('[data-close-modal]');
    if (closer) { const m = closer.closest('.modal-backdrop'); if (m) m.style.display = 'none'; }
    const opener = e.target.closest('[data-open-modal]');
    if (opener) { e.preventDefault(); window.openModal(opener.dataset.openModal); }
  });

  /* ---------- comments ---------- */
  document.addEventListener('submit', async (e) => {
    const form = e.target.closest('[data-comment-form]');
    if (!form) return;
    e.preventDefault();
    const input = $('textarea, input[name=body]', form);
    const body = input.value.trim();
    if (!body) return;
    try {
      const r = await post('/api/comment', { review_id: form.dataset.commentForm, body });
      const list = $('[data-comments="' + form.dataset.commentForm + '"]');
      if (list) {
        const div = document.createElement('div');
        div.className = 'comment';
        div.innerHTML = r.html;
        list.appendChild(div);
      }
      input.value = '';
      toast('Comment posted');
    } catch (err) { if (err.message !== 'auth') toast(err.message, true); }
  });

  /* ---------- spoilers ---------- */
  document.addEventListener('click', (e) => {
    const s = e.target.closest('.spoiler');
    if (s) s.classList.toggle('revealed');
  });

  /* ---------- list add / remove ---------- */
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-add-to-list]');
    if (!b) return;
    e.preventDefault();
    const listId = $('#list-select').value;
    if (!listId) { toast('Create a list first', true); return; }
    try {
      await post('/api/list/add', { list_id: listId, item_type: b.dataset.type, item_id: b.dataset.id });
      toast('Added to list');
    } catch (err) { if (err.message !== 'auth') toast(err.message, true); }
  });

  /* Audio playback is intentionally unsupported in FIELDER. */

  /* ---------- diary quick log ---------- */
  const diaryForm = $('[data-diary-form]');
  if (diaryForm) {
    diaryForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(diaryForm);
      const data = {};
      fd.forEach((v, k) => (data[k] = v));
      try {
        const r = await post('/api/diary', data);
        toast(r.message || 'Logged');
        const m = diaryForm.closest('.modal-backdrop');
        if (m) m.style.display = 'none';
        if (r.redirect) setTimeout(() => (window.location.href = r.redirect), 300);
      } catch (err) { if (err.message !== 'auth') toast(err.message, true); }
    });
  }

  /* ---------- search live suggestions ---------- */
  const searchInput = $('.search-big input[name=q]');
  if (searchInput) {
    const box = document.createElement('div');
    box.className = 'search-suggest';
    searchInput.parentNode.appendChild(box);
    let t;
    searchInput.addEventListener('input', () => {
      clearTimeout(t);
      const q = searchInput.value.trim();
      if (q.length < 2) { box.innerHTML = ''; box.style.display = 'none'; return; }
      t = setTimeout(async () => {
        try {
          const res = await fetch('/api/suggest?q=' + encodeURIComponent(q));
          const json = await res.json();
          if (!json.results || !json.results.length) { box.style.display = 'none'; return; }
          box.innerHTML = json.results.map((r) =>
            '<a class="suggest-row" href="' + r.url + '"><span class="result-type">' + r.type + '</span> ' +
            '<span class="suggest-title">' + r.title + '</span> <span class="suggest-sub">' + (r.sub || '') + '</span></a>'
          ).join('');
          box.style.display = 'block';
        } catch (e) { box.style.display = 'none'; }
      }, 180);
    });
    document.addEventListener('click', (e) => { if (!box.contains(e.target)) box.style.display = 'none'; });
  }

  /* ---------- star bar hover in rating distribution ---------- */
  $$('[data-toggle-review]').forEach((b) => b.addEventListener('click', (e) => {
    e.preventDefault();
    const f = document.getElementById(b.dataset.toggleReview);
    if (f) f.style.display = f.style.display === 'none' ? 'block' : 'none';
  }));
})();