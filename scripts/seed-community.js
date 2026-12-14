'use strict';
/* Seeds the FIELDER community: members, ratings, reviews, comments, likes,
 * listening diaries, follow graph and lists.
 *
 * These are orginal FIELDER users and original reviews — not imported from any
 * other music service. Ratings are written to the FIELDER database only.
 *
 *   node scripts/seed-community.js [--force]
 */
const path = require('path');
const crypto = require('crypto');
const { db } = require('../app/lib/db');

const FORCE = process.argv.includes('--force');

/* Deterministic PRNG so re-seeding is stable. */
let seed = 20261214;
function rnd() { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }
function pick(arr) { return arr[Math.floor(rnd() * arr.length)]; }
function int(a, b) { return a + Math.floor(rnd() * (b - a + 1)); }

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

const MEMBERS = [
  ['reelnotes', 'Dana Whitfield', 'Keeping a listening log since the mixtape era. Trip hop, post-rock, anything with a Rhodes.', 'she/her', 'Manchester, UK', 1],
  ['tonalstorm', 'Marcus Obi', 'Basslines first. Ask me about dub plates and Detroit techno.', 'he/him', 'Lagos, Nigeria', 0],
  ['vinylvesper', 'Ines Marchetti', 'Records, sleeves, liner notes. Sunday mornings are for jazz.', 'she/her', 'Bologna, Italy', 0],
  ['beatcartographer', 'Samir Haddad', 'Mapping one genre at a time. Arabic jazz, psych, and everything in between.', 'he/him', 'Beirut, Lebanon', 0],
  ['sdtrk', 'Priya Raman', 'Film scores and ambient. I rate in the dark.', 'she/they', 'Chennai, India', 0],
  ['lowendtheory', 'Tobias Lang', 'Low end theory. Subwoofers are a lifestyle.', 'he/him', 'Berlin, Germany', 0],
  ['tapehiss', 'Nina Okafor', 'Lo-fi, shoegaze, and the warm wobble of a dying cassette.', 'she/her', 'Toronto, Canada', 0],
  ['dubplate', 'Kwame Mensah', 'Soundsystem culture. Reggae, dub, jungle, garage.', 'he/him', 'Bristol, UK', 0],
  ['crateandbarrel', 'Elise Duval', 'Digging crates since 1998. French touch is a birthright.', 'she/her', 'Paris, France', 0],
  ['nightbus', 'Owen Pritchard', 'Ambient for the last train home. Playlists longer than the journey.', 'he/him', 'Cardiff, Wales', 0],
  ['halftone', 'Yuki Sato', 'City pop, jazz fusion, and drum machines that breathe.', 'they/them', 'Osaka, Japan', 0],
  ['slowburn', 'Rosa Jiménez', 'Ballads, torch songs, and slow builds. I will cry at a bridge.', 'she/her', 'Seville, Spain', 0],
  ['thegroove', 'Andre Silva', 'If it has a clavinet, I have rated it five stars.', 'he/him', 'São Paulo, Brazil', 0],
  ['quietpart', 'Hannah Berg', 'Quiet is a genre. Field recordings, drone, choral.', 'she/her', 'Oslo, Norway', 0],
  ['clockwork', 'Dev Mehta', 'IDM, breakcore, and anything with an odd time signature.', 'he/him', 'Bengaluru, India', 0],
  ['goldchain', 'Tasha Monroe', 'R&B and hip-hop, mostly. Ratings are honest.', 'she/her', 'Atlanta, USA', 1],
  ['ferric', 'Jules Moreau', 'Tape saturation, reverb tanks, and no apologies.', 'he/him', 'Montreal, Canada', 0],
  ['openroad', 'Lena Fischer', 'Americana, folk, and long drives with no destination.', 'she/her', 'Vienna, Austria', 0],
];

const REVIEW_OPENERS = [
  'This one took a while to click, and then it never left.',
  'I keep coming back to this and finding something new every time.',
  'Not a wasted second on here.',
  'There is a particular kind of quiet in this that I cannot find anywhere else.',
  'I first heard this on a night bus home and it has owned a corner of my head since.',
  'The production alone is worth the price of entry.',
  'Every time I put this on I hear a different part of the room.',
  'This is the sound of a band that knows exactly how much to leave out.',
  'I do not think I have ever skipped this.',
  'Some records are a mood; this one is a whole season.',
  'It arrives slowly and then it does not leave.',
  'The kind of thing that makes you pull over and just listen.',
];

const REVIEW_MIDDLES = [
  'The rhythm section is doing something deceptively simple, and it holds the whole thing together.',
  'There is a warmth to the mix that modern mastering usually sands off entirely.',
  'The melody is almost too obvious, right up until it resolves somewhere you did not expect.',
  'It sounds like a room, not a file — you can hear the air.',
  'The vocal sits just far enough back that you lean in.',
  'Structurally it is a magic trick: three ideas that should not fit, and they fit perfectly.',
  'The low end is the whole story here. Everything else is decoration.',
  'The restraint is the point. Nothing is showing off.',
  'That middle section is one of my favourite thirty seconds in music.',
  'It takes a familiar form and quietly refuses to resolve it.',
  'The dynamics do more work than any lyric could.',
  'It is a love letter to a genre that knows it is being rewritten.',
];

const REVIEW_CLOSERS = [
  'One of the best things I have heard all year.',
  'Essential, and endlessly replayable.',
  'A quiet classic.',
  'I will be recommending this to anyone who will listen.',
  'Not for everyone, but it is absolutely for me.',
  'Five stars, no notes.',
  'It has earned a permanent place in the rotation.',
  'The kind of record that makes the rest of the catalogue feel smaller.',
  'Give it three listens before you decide.',
  'Still not sure I understand it. Still five stars.',
];

const LOW_REVIEWS = [
  'Technically impressive, emotionally distant. I wanted to like it more than I did.',
  'A few great ideas stretched over too much runtime.',
  'It is fine. It is just not the record the singles promised.',
  'The production is doing all the heavy lifting here and the songs are not keeping up.',
  'I respect the ambition more than I enjoy the result.',
];

const US = (s) => s;

function seedCommunity() {
  const existing = db.prepare('SELECT COUNT(*) c FROM users').get().c;
  if (existing > 0 && !FORCE) {
    console.log('community already seeded (' + existing + ' users) — skipping. pass --force to reseed.');
    return;
  }
  if (FORCE && existing > 0) {
    console.log('--force: clearing existing community data');
    db.exec(`DELETE FROM activity; DELETE FROM likes; DELETE FROM comments; DELETE FROM list_items;
      DELETE FROM lists; DELETE FROM follows; DELETE FROM diary; DELETE FROM reviews; DELETE FROM ratings;
      DELETE FROM watchlist; DELETE FROM sessions; DELETE FROM import_jobs; DELETE FROM users;`);
  }

  /* Work from a popularity-weighted slice of the catalog so a very large
     catalog stays fast while the items people actually see get the ratings. */
  const artists = db.prepare('SELECT id, name, genres, fans FROM artists ORDER BY fans DESC LIMIT 900').all();
  const albums = db.prepare('SELECT id, title, artist_id, genres, fans, year, cover FROM albums ORDER BY fans DESC LIMIT 4200').all();
  const songs = db.prepare('SELECT id, title, artist_id, album_id, popularity, duration FROM songs ORDER BY popularity DESC LIMIT 12000').all();
  if (!artists.length || !albums.length) { console.error('catalog is empty — import first'); process.exit(1); }
  console.log('seeding community over', artists.length, 'artists,', albums.length, 'albums,', songs.length, 'songs');

  const now = Date.now();
  const day = 86400000;
  const dateStr = (ms) => new Date(ms).toISOString().slice(0, 10);
  const tsStr = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

  const insUser = db.prepare(`INSERT INTO users (username, email, password_hash, display_name, bio, pronoun, location, is_admin, created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  const insRating = db.prepare(`INSERT OR REPLACE INTO ratings (user_id, item_type, item_id, rating, created_at, updated_at)
    VALUES (?,?,?,?,?,?)`);
  const insReview = db.prepare(`INSERT INTO reviews (user_id, item_type, item_id, rating, body, contains_spoilers, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?)`);
  const insDiary = db.prepare(`INSERT INTO diary (user_id, item_type, item_id, listened_on, rating, relisten, note, created_at)
    VALUES (?,?,?,?,?,?,?,?)`);
  const insFollow = db.prepare('INSERT OR IGNORE INTO follows (follower_id, following_id, created_at) VALUES (?,?,?)');
  const insLike = db.prepare('INSERT OR IGNORE INTO likes (user_id, target_type, target_id, created_at) VALUES (?,?,?,?)');
  const insComment = db.prepare('INSERT INTO comments (user_id, review_id, body, created_at) VALUES (?,?,?,?)');
  const insActivity = db.prepare('INSERT INTO activity (user_id, verb, item_type, item_id, ref_id, created_at) VALUES (?,?,?,?,?,?)');
  const insList = db.prepare(`INSERT INTO lists (user_id, title, slug, description, is_private, is_ranked, tags, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  const insListItem = db.prepare('INSERT OR IGNORE INTO list_items (list_id, item_type, item_id, position, note) VALUES (?,?,?,?,?)');

  const tx = db.transaction(() => {
    /* ---- members ---- */
    const userIds = [];
    MEMBERS.forEach(([username, display, bio, pronoun, location, admin], i) => {
      const created = tsStr(now - (400 - i * 9) * day);
      const info = insUser.run(username, `${username}@fielder.local`, hashPassword('password123'),
        display, bio, pronoun, location, admin, created);
      userIds.push({ id: info.lastInsertRowid, username, display });
    });
    const adminId = userIds[0].id;

    /* ---- per-member rating profiles ---- */
    const profiles = userIds.map((u, i) => ({
      ...u,
      harshness: 0.5 + (i % 5) * 0.12,        // higher = harsher
      genreLove: artists[(i * 7) % artists.length].genres,
      ratingCount: int(46, 96),
      reviewedItems: new Set(),
    }));

    const reviewRows = [];

    profiles.forEach((p, pi) => {
      /* Ratings: mix of popular items and a personal corner of the catalog.
         Each member picks independently so items accumulate several ratings. */
      const targets = [];
      const chosen = p.seen = new Set();
      const pushTarget = (type, id) => {
        const k = type + ':' + id;
        if (chosen.has(k)) return false;
        chosen.add(k); targets.push({ type, id });
        return true;
      };
      let guard = 0;
      while (targets.length < p.ratingCount && guard++ < p.ratingCount * 30) {
        const roll = rnd();
        if (roll < 0.55) {
          const a = albums[Math.floor(Math.pow(rnd(), 2.1) * albums.length)];
          if (a) pushTarget('album', a.id);
        } else if (roll < 0.85) {
          const s = songs[Math.floor(Math.pow(rnd(), 1.7) * songs.length)];
          if (s) pushTarget('song', s.id);
        } else {
          const ar = artists[Math.floor(Math.pow(rnd(), 1.9) * artists.length)];
          if (ar) pushTarget('artist', ar.id);
        }
      }

      const rows = targets.map((t) => {
        /* Rating shaped by item popularity + member taste + harshness */
        let base = 2.9 + rnd() * 2.1;
        const item = t.type === 'album' ? albums.find((a) => a.id === t.id)
          : t.type === 'artist' ? artists.find((a) => a.id === t.id)
          : songs.find((s) => s.id === t.id);
        const pop = item ? (item.fans || item.popularity || 0) : 0;
        if (pop > 1000000) base += 0.35;
        if (t.type === 'artist') base += 0.15;
        if (p.genreLove && item && item.genres && String(item.genres).toLowerCase().includes(String(JSON.parse(p.genreLove || '[]')[0] || '').toLowerCase())) base += 0.25;
        const rating = Math.max(0.5, Math.min(5, Math.round((base - p.harshness * 0.7) * 2) / 2));
        const when = now - int(1, 240) * day;
        return { ...t, rating, when };
      });

      rows.forEach((r) => {
        insRating.run(p.id, r.type, r.id, r.rating, tsStr(r.when), tsStr(r.when));
        insActivity.run(p.id, 'rated', r.type, r.id, null, tsStr(r.when));
      });

      /* ---- reviews: 6–18 per member, on the items they rated ---- */
      const reviewCount = int(6, 18);
      const pool = rows.filter((r) => r.rating >= 2).slice(0, Math.max(reviewCount * 2, 12));
      for (let i = 0; i < reviewCount && i < pool.length; i++) {
        const r = pool[Math.floor(rnd() * pool.length)];
        const key = r.type + ':' + r.id;
        if (p.reviewedItems.has(key)) continue;
        p.reviewedItems.add(key);
        const item = r.type === 'album' ? albums.find((a) => a.id === r.id)
          : r.type === 'artist' ? artists.find((a) => a.id === r.id)
          : songs.find((s) => s.id === r.id);
        const body = r.rating <= 2.5
          ? pick(LOW_REVIEWS)
          : US([pick(REVIEW_OPENERS), pick(REVIEW_MIDDLES), pick(REVIEW_CLOSERS)].join(' '));
        const when = now - int(1, 200) * day;
        const info = insReview.run(p.id, r.type, r.id, r.rating, body, rnd() < 0.06 ? 1 : 0, tsStr(when), tsStr(when));
        insActivity.run(p.id, 'reviewed', r.type, r.id, info.lastInsertRowid, tsStr(when));
        reviewRows.push({ id: info.lastInsertRowid, userId: p.id, when, type: r.type, itemId: r.id, albumId: item && item.album_id });
      }

      /* ---- diary: 14–46 listens over the past 18 months ---- */
      const diaryCount = int(14, 46);
      for (let i = 0; i < diaryCount; i++) {
        const useSong = rnd() < 0.45;
        const item = useSong
          ? songs[Math.floor(Math.pow(rnd(), 1.5) * songs.length)]
          : albums[Math.floor(Math.pow(rnd(), 1.9) * albums.length)];
        if (!item) continue;
        const when = now - int(0, 540) * day;
        const rating = rnd() < 0.55 ? Math.max(0.5, Math.round((2.5 + rnd() * 2.5) * 2) / 2) : null;
        const note = rnd() < 0.18 ? pick([
          'on the walk home', 'kitchen speakers, windows open', 'third time today',
          'needed this', 'perfect for the rain', 'headphones, no distractions',
          'drove around the block to finish it', 'still holds up',
        ]) : null;
        insDiary.run(p.id, useSong ? 'song' : 'album', item.id, dateStr(when), rating, rnd() < 0.14 ? 1 : 0, note, tsStr(when));
        insActivity.run(p.id, 'logged', useSong ? 'song' : 'album', item.id, null, tsStr(when));
      }
    });

    /* ---- follow graph ---- */
    profiles.forEach((p) => {
      const n = int(2, 8);
      for (let i = 0; i < n; i++) {
        const other = profiles[Math.floor(rnd() * profiles.length)];
        if (other.id !== p.id) insFollow.run(p.id, other.id, tsStr(now - int(1, 300) * day));
      }
    });

    /* ---- likes + comments on reviews ---- */
    reviewRows.forEach((r) => {
      const n = Math.floor(Math.pow(rnd(), 2.2) * 14);
      for (let i = 0; i < n; i++) {
        const liker = profiles[Math.floor(rnd() * profiles.length)];
        if (liker.id !== r.userId) insLike.run(liker.id, 'review', r.id, tsStr(r.when + day));
      }
      if (rnd() < 0.45) {
        const n2 = int(1, 4);
        for (let i = 0; i < n2; i++) {
          const commenter = profiles[Math.floor(rnd() * profiles.length)];
          if (commenter.id === r.userId) continue;
          insComment.run(commenter.id, r.id, pick([
            'this is exactly how I feel about it.',
            'adding it to the queue right now.',
            'great write-up. agreed on the production.',
            'hard disagree but I respect it.',
            'the middle section you mentioned is unreal.',
            'you convinced me to give it another go.',
            'best thing I have read on here this week.',
          ]), tsStr(r.when + int(1, 20) * day));
        }
      }
    });

    /* ---- lists ---- */
    const LIST_TEMPLATES = [
      ['Albums for a long drive at night', 'Windows down, motorway, no destination.', 'late night, road trip', 'album'],
      ['Gateway albums for getting into jazz', 'Where to start without a map.', 'jazz, beginner', 'album'],
      ['Songs that sound like autumn', 'Cold air, warmer low end.', 'autumn, mood', 'song'],
      ['Records I wish I could hear again for the first time', 'The first-listen list.', 'personal, first listen', 'album'],
      ['Perfect Sunday morning', 'Coffee, records, slow start.', 'morning, calm', 'album'],
      ['Artists to grow old with', 'Careers, not singles.', 'career, essentials', 'artist'],
      ['The production bible', 'Records to study with headphones on.', 'production, headphones', 'album'],
      ['Debut albums that hit immediately', 'No warm-up required.', 'debuts, essentials', 'album'],
      ['Songs under three minutes that ruin me', 'Short and devastating.', 'short, emotional', 'song'],
      ['Albums that deserve a second listen', 'Rewards patience.', 'grower, patience', 'album'],
      ['My 2020s essentials', 'What I would keep from the decade so far.', 'decade, essentials', 'album'],
      ['Bass lines that changed my brain', 'Low end first.', 'bass, groove', 'song'],
      ['Ambient for working', 'Background that is not background.', 'ambient, focus', 'album'],
      ['Records that defined a city', 'Scene reports, one record at a time.', 'scene, city', 'album'],
      ['Great albums with terrible covers', 'Do not judge these.', 'covers, fun', 'album'],
      ['Albums to fall asleep to (complimentary)', 'Drift off, not switch off.', 'sleep, ambient', 'album'],
    ];

    profiles.forEach((p, pi) => {
      const n = int(2, 5);
      const used = new Set();
      for (let i = 0; i < n; i++) {
        const tpl = LIST_TEMPLATES[(pi * 3 + i * 5) % LIST_TEMPLATES.length];
        if (used.has(tpl[0])) continue;
        used.add(tpl[0]);
        const type = tpl[3];
        const isPrivate = i === n - 1 && rnd() < 0.25 ? 1 : 0;
        const created = tsStr(now - int(20, 320) * day);
        const info = insList.run(p.id, tpl[0], tpl[0].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
          tpl[1], isPrivate, 1, tpl[2], created, created);
        const listId = info.lastInsertRowid;
        const size = int(6, 20);
        const source = type === 'album' ? albums : type === 'artist' ? artists : songs;
        const seen = new Set();
        let pos = 1;
        for (let k = 0; k < size * 3 && pos <= size; k++) {
          const it = source[Math.floor(Math.pow(rnd(), 1.7) * source.length)];
          if (!it || seen.has(it.id)) continue;
          seen.add(it.id);
          insListItem.run(listId, type, it.id, pos++, null);
        }
        insActivity.run(p.id, 'started a list', null, null, listId, created);
        /* likes on public lists */
        if (pos > 3 && rnd() < 0.7) {
          const n2 = int(1, 9);
          for (let k = 0; k < n2; k++) {
            const liker = profiles[Math.floor(rnd() * profiles.length)];
            if (liker.id !== p.id) insLike.run(liker.id, 'list', listId, created);
          }
        }
      }
    });

    /* ---- favorites ---- */
    profiles.forEach((p) => {
      const a = artists[Math.floor(rnd() * Math.min(artists.length, 200))];
      const al = albums[Math.floor(rnd() * Math.min(albums.length, 400))];
      const s = songs[Math.floor(rnd() * Math.min(songs.length, 400))];
      db.prepare('UPDATE users SET favorite_artist_id=?, favorite_album_id=?, favorite_song_id=? WHERE id=?')
        .run(a ? a.id : null, al ? al.id : null, s ? s.id : null, p.id);
      if (a) insActivity.run(p.id, 'added to want to listen', 'album', al ? al.id : null, null, tsStr(now - int(1, 60) * day));
      if (al) db.prepare('INSERT OR IGNORE INTO watchlist (user_id, item_type, item_id, created_at) VALUES (?,?,?,?)')
        .run(p.id, 'album', al.id, tsStr(now - int(1, 60) * day));
    });

    /* ---- admin sees everything: mark demo admin ---- */
    db.prepare('UPDATE users SET is_admin=1 WHERE id=?').run(adminId);
  });

  tx();
  db.pragma('wal_checkpoint(TRUNCATE)');
  const counts = {
    users: db.prepare('SELECT COUNT(*) c FROM users').get().c,
    ratings: db.prepare('SELECT COUNT(*) c FROM ratings').get().c,
    reviews: db.prepare('SELECT COUNT(*) c FROM reviews').get().c,
    diary: db.prepare('SELECT COUNT(*) c FROM diary').get().c,
    lists: db.prepare('SELECT COUNT(*) c FROM lists').get().c,
    follows: db.prepare('SELECT COUNT(*) c FROM follows').get().c,
    likes: db.prepare('SELECT COUNT(*) c FROM likes').get().c,
    comments: db.prepare('SELECT COUNT(*) c FROM comments').get().c,
    activity: db.prepare('SELECT COUNT(*) c FROM activity').get().c,
  };
  console.log('community seeded', counts);
}

if (require.main === module) seedCommunity();
module.exports = { seedCommunity };
