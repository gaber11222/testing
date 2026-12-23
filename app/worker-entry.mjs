import crypto from "node:crypto";
import providersModule from "./lib/music-providers.js";
import rendererModule from "./lib/worker-renderer.js";

const Providers = providersModule;
const renderView = rendererModule.renderView;
const h = rendererModule.helpers;

const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;
const SOURCE_BY_KIND = {
  song: new Set(["itunes", "musicbrainz", "audius"]),
  album: new Set(["itunes", "upc", "itunes_upc", "musicbrainz"]),
  artist: new Set(["itunes", "musicbrainz", "audius"]),
};
const COOKIE_AGE = 60 * 24 * 60 * 60;

function response(body, status = 200, headers = {}) {
  const out = new Headers(headers);
  if (!out.has("Content-Type") && typeof body === "string") out.set("Content-Type", "text/html; charset=utf-8");
  return new Response(body, { status, headers: out });
}

function page(view, locals = {}, status = 200, request = null, user = null) {
  const url = request ? new URL(request.url) : new URL("https://fielder-preview.invalid/");
  const model = Object.assign({
    title: "FIELDER",
    user,
    query: Object.fromEntries(url.searchParams.entries()),
    path: url.pathname,
    bodyClass: "",
    h,
  }, locals || {});
  return response(renderView(view, model), status);
}

function json(data, status = 200) {
  return response(JSON.stringify(data), status, { "Content-Type": "application/json; charset=utf-8" });
}

function redirect(path, headers = {}, status = 302) {
  const out = new Headers(headers);
  out.set("Location", path);
  return new Response(null, { status, headers: out });
}

function cookieToken(request) {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === "fielder_session") {
      try { return decodeURIComponent(part.slice(index + 1).trim()); }
      catch { return part.slice(index + 1).trim(); }
    }
  }
  return "";
}

function setSessionCookie(token, secure = true) {
  return "fielder_session=" + encodeURIComponent(token) +
    "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + COOKIE_AGE + (secure ? "; Secure" : "");
}

function clearSessionCookie(secure = true) {
  return "fielder_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0" + (secure ? "; Secure" : "");
}

async function getUser(db, token) {
  if (!token) return null;
  return db.prepare(
    "SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires_at > datetime('now') LIMIT 1"
  ).bind(token).first();
}

async function parseBody(request) {
  const contentType = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (contentType === "application/json") {
    try { return await request.json(); } catch { return {}; }
  }
  if (contentType === "application/x-www-form-urlencoded" || contentType === "multipart/form-data") {
    try {
      if (contentType === "multipart/form-data") {
        const form = await request.formData();
        const values = {};
        for (const [key, value] of form.entries()) {
          if (typeof value === "string") values[key] = value;
        }
        return values;
      }
      const text = await request.text();
      return Object.fromEntries(new URLSearchParams(text).entries());
    } catch { return {}; }
  }
  return {};
}

function requireUser(user) {
  return !!user;
}

function passwordHash(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 });
  return "scrypt$" + salt + "$" + derived.toString("hex");
}

function verifyPassword(password, stored) {
  try {
    const parts = String(stored || "").split("$");
    if (parts[0] !== "scrypt" || !parts[1] || !parts[2]) return false;
    const expected = Buffer.from(parts[2], "hex");
    const actual = crypto.scryptSync(String(password), parts[1], 64, { N: 16384, r: 8, p: 1 });
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function readRef(kind, rawRef) {
  const value = String(rawRef || "").trim();
  const parts = value.split(":");
  if (parts.length < 3 || parts.shift() !== kind) return null;
  let source = parts.shift();
  const externalId = parts.join(":");
  if (source === "itunes_upc") source = "upc";
  if (!SOURCE_BY_KIND[kind] || !SOURCE_BY_KIND[kind].has(source) || !externalId || externalId.length > 160) return null;
  if (source === "upc" && !/^\d{12,14}$/.test(externalId)) return null;
  const storedSource = source === "upc" ? "itunes_upc" : source;
  return {
    kind,
    source,
    externalId,
    storedSource,
    refKey: kind + ":" + storedSource + ":" + externalId,
  };
}

function canonicalRef(kind, source, externalId) {
  return readRef(kind, kind + ":" + source + ":" + externalId);
}

async function ensureMusicRef(db, parsed) {
  await db.prepare(
    "INSERT OR IGNORE INTO music_refs (ref_key,item_type,source,external_id) VALUES (?,?,?,?)"
  ).bind(parsed.refKey, parsed.kind, parsed.storedSource, parsed.externalId).run();
}

async function getStats(db) {
  const results = await Promise.all([
    db.prepare("SELECT COUNT(*) AS n FROM users").first(),
    db.prepare("SELECT COUNT(*) AS n FROM ratings").first(),
    db.prepare("SELECT COUNT(*) AS n FROM reviews").first(),
    db.prepare("SELECT COUNT(*) AS n FROM lists WHERE is_private=0").first(),
    db.prepare("SELECT COUNT(*) AS n FROM diary WHERE is_private=0").first(),
    db.prepare("SELECT COUNT(*) AS n FROM music_refs WHERE item_type='artist'").first(),
    db.prepare("SELECT COUNT(*) AS n FROM music_refs WHERE item_type='album'").first(),
  ]);
  return {
    users: results[0]?.n || 0,
    ratings: results[1]?.n || 0,
    reviews: results[2]?.n || 0,
    lists: results[3]?.n || 0,
    diary: results[4]?.n || 0,
    artists: results[5]?.n || 0,
    albums: results[6]?.n || 0,
    songs: 0,
  };
}

async function ratingSummary(db, kind, refKey) {
  const aggregate = await db.prepare(
    "SELECT COUNT(*) AS count,AVG(rating) AS average FROM ratings WHERE item_type=? AND item_ref=?"
  ).bind(kind, refKey).first();
  const distribution = await db.prepare(
    "SELECT rating,COUNT(*) AS count FROM ratings WHERE item_type=? AND item_ref=? GROUP BY rating"
  ).bind(kind, refKey).all();
  const counts = Object.fromEntries((distribution.results || []).map((row) => [row.rating, row.count]));
  const stars = [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5];
  return {
    count: aggregate?.count || 0,
    average: Number(aggregate?.average || 0),
    distribution: stars.map((value) => ({ value, count: counts[value] || 0 })),
  };
}

async function reviewsFor(db, refKey, currentUserId) {
  const result = await db.prepare(
    "SELECT r.id,r.user_id,r.rating,r.body,r.is_private,r.created_at,u.username,u.display_name,u.avatar," +
    "(SELECT COUNT(*) FROM likes l WHERE l.target_type='review' AND l.target_id=r.id) AS like_count," +
    "(SELECT COUNT(*) FROM comments c WHERE c.review_id=r.id) AS comment_count " +
    "FROM reviews r JOIN users u ON u.id=r.user_id WHERE r.item_ref=? AND r.is_private=0 " +
    "ORDER BY r.created_at DESC LIMIT 30"
  ).bind(refKey).all();
  const rows = result.results || [];
  if (!currentUserId || !rows.length) return rows;
  const liked = await db.prepare(
    "SELECT target_id FROM likes WHERE user_id=? AND target_type='review' AND target_id IN (" +
    rows.map(() => "?").join(",") + ")"
  ).bind(currentUserId, ...rows.map((row) => row.id)).all();
  const ids = new Set((liked.results || []).map((row) => row.target_id));
  return rows.map((row) => ({ ...row, liked: ids.has(row.id) }));
}

async function listRowsFor(db, userId) {
  if (!userId) return [];
  const result = await db.prepare(
    "SELECT id,title,slug,is_private FROM lists WHERE user_id=? ORDER BY updated_at DESC LIMIT 100"
  ).bind(userId).all();
  return result.results || [];
}

function safeArtwork(url) {
  if (!url) return null;
  try {
    const parsed = new URL(String(url));
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function transientMusicItem(kind, source, externalId, raw) {
  if (!raw) return null;
  let title = "";
  let artistName = "";
  let image = null;
  let year = "";
  let duration = 0;
  let trackCount = 0;
  let sourceUrl = null;
  let tracks = [];

  if (source === "itunes" || source === "upc") {
    title = kind === "song" ? raw.trackName : kind === "album" ? raw.collectionName : raw.artistName;
    artistName = raw.artistName || "";
    image = raw.artworkUrl100 || null;
    year = raw.releaseDate ? String(raw.releaseDate).slice(0, 4) : "";
    duration = raw.trackTimeMillis ? Math.round(raw.trackTimeMillis / 1000) : 0;
    trackCount = Number(raw.trackCount || 0);
    sourceUrl = raw.trackViewUrl || raw.collectionViewUrl || raw.artistViewUrl || null;
    if (kind === "album" && Array.isArray(raw.tracks)) {
      tracks = raw.tracks.map((track) => ({
        title: track.trackName || "Untitled track",
        track_no: track.trackNumber || null,
        duration: track.trackTimeMillis ? Math.round(track.trackTimeMillis / 1000) : 0,
        url: track.trackId ? "/catalog/song/itunes/" + encodeURIComponent(track.trackId) : null,
      }));
    }
  } else if (source === "musicbrainz") {
    title = kind === "artist" ? raw.name : raw.title;
    artistName = raw["artist-credit-phrase"] || (Array.isArray(raw["artist-credit"])
      ? raw["artist-credit"].map((entry) => entry.name || (entry.artist && entry.artist.name) || "").filter(Boolean).join(", ")
      : "");
    const release = (raw.releases && raw.releases[0]) || null;
    year = String(raw.date || raw["first-release-date"] || (release && release.date) || "").slice(0, 4);
    if (kind === "song" && release && release.id) image = "https://coverartarchive.org/release/" + release.id + "/front-250";
    if (kind === "album" && raw.id) image = "https://coverartarchive.org/release/" + raw.id + "/front-250";
    if (kind === "song" && raw.length) duration = Math.round(raw.length / 1000);
    if (kind === "album" && Array.isArray(raw.media)) {
      tracks = raw.media.flatMap((medium, discIndex) => (medium.tracks || []).map((track) => ({
        title: track.title || (track.recording && track.recording.title) || "Untitled track",
        track_no: track.position || null,
        disc_no: medium.position || discIndex + 1,
        duration: track.length ? Math.round(track.length / 1000) : 0,
        url: track.recording && track.recording.id ? "/catalog/song/musicbrainz/" + encodeURIComponent(track.recording.id) : null,
      })));
      trackCount = tracks.length;
      duration = tracks.reduce((sum, track) => sum + (track.duration || 0), 0);
    }
    sourceUrl = kind === "artist" ? "https://musicbrainz.org/artist/" + externalId
      : kind === "album" ? "https://musicbrainz.org/release/" + externalId
      : "https://musicbrainz.org/recording/" + externalId;
  } else if (source === "audius") {
    title = kind === "artist" ? (raw.name || raw.handle) : raw.title;
    artistName = (raw.user && (raw.user.name || raw.user.handle)) || "";
    image = (raw.artwork && (raw.artwork["480x480"] || raw.artwork["150x150"])) ||
      (raw.profile_picture && raw.profile_picture["480x480"]) || null;
    duration = Number(raw.duration) || 0;
    sourceUrl = raw.permalink ? "https://audius.co/" + ((raw.user && raw.user.handle) || "") + "/" + String(raw.permalink).split("/").pop() : null;
  }

  if (!title) return null;
  return {
    title: String(title),
    artistName: String(artistName || ""),
    image: safeArtwork(image),
    year,
    duration,
    trackCount: trackCount || tracks.length,
    tracks,
    sourceUrl,
    externalId: String(externalId),
    source,
    kind,
    refKey: kind + ":" + (source === "upc" ? "itunes_upc" : source) + ":" + externalId,
  };
}

function sourceLabel(source) {
  return ({ upc: "Apple Music catalogue", itunes: "Apple Music", musicbrainz: "MusicBrainz", audius: "Audius" })[source] || source;
}

async function fetchDetail(kind, source, externalId) {
  if (!SOURCE_BY_KIND[kind] || !SOURCE_BY_KIND[kind].has(source)) return null;
  if (source === "upc" && kind !== "album") return null;
  const raw = await Providers.lookupExternal(source, kind, externalId);
  return transientMusicItem(kind, source, externalId, raw);
}

function authRedirect(path) {
  return redirect("/signin?next=" + encodeURIComponent(path));
}

async function handleFetch(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();
  const secure = url.protocol === "https:";
  const token = cookieToken(request);
  const user = await getUser(env.DB, token);

  if (path.startsWith("/static/")) {
    const assetUrl = new URL(request.url);
    assetUrl.pathname = assetUrl.pathname.replace(/^\/static(?=\/|$)/, "") || "/";
    return env.ASSETS.fetch(new Request(assetUrl.toString(), { method, headers: request.headers }));
  }

  if (path === "/health" && method === "GET") return json({ ok: true, app: "fielder", data: "d1", playback: false });

  if (path === "/" || path === "/home") {
    const stats = await getStats(env.DB);
    return page("landing", {
      title: "FIELDER — a social music diary",
      stats,
      heroItems: [],
      popularReviews: [],
      popularLists: [],
    }, 200, request, user);
  }

  if (path === "/songs" && method === "GET") {
    let rows = [];
    let providerUnavailable = false;
    try {
      const items = await Providers.browseMusic("song", { limit: 60, offset: 0 });
      rows = items.map((item) => ({
        ...item,
        cover: safeArtwork(item.image),
        artist_name: item.sub || "",
        artist_url: "/search?q=" + encodeURIComponent(item.sub || "") + "&type=artist",
        duration: item.duration || null,
        avg_rating: 0,
        rating_count: 0,
      }));
    } catch (error) {
      console.error("FIELDER song browse error", error?.message || error);
      providerUnavailable = true;
    }
    return page("songs", {
      title: "Songs", rows, sort: url.searchParams.get("sort") || "popular",
      page: 1, total: rows.length, per: 60, liveCatalog: true, providerUnavailable,
    }, 200, request, user);
  }

  if (path === "/albums" && method === "GET") {
    let rows = [];
    let providerUnavailable = false;
    try {
      const items = await Providers.browseMusic("album", { limit: 60, offset: 0 });
      rows = items.map((item) => ({
        ...item,
        cover: safeArtwork(item.image),
        artist_name: item.sub || "",
        artist_url: "/search?q=" + encodeURIComponent(item.sub || "") + "&type=artist",
        album_type: "album",
        avg_rating: 0,
        rating_count: 0,
      }));
    } catch (error) {
      console.error("FIELDER album browse error", error?.message || error);
      providerUnavailable = true;
    }
    return page("albums", {
      title: "Albums", rows, sort: url.searchParams.get("sort") || "popular",
      page: 1, total: rows.length, per: 60, liveCatalog: true, providerUnavailable,
    }, 200, request, user);
  }

  if (path === "/artists" && method === "GET") {
    let rows = [];
    let providerUnavailable = false;
    try {
      const items = await Providers.browseMusic("artist", { limit: 60, offset: 0 });
      rows = items.map((item) => ({
        ...item, name: item.title, image: safeArtwork(item.image), fans: 0, url: item.url,
      }));
    } catch (error) {
      console.error("FIELDER artist browse error", error?.message || error);
      providerUnavailable = true;
    }
    return page("artists", {
      title: "Artists", rows, sort: url.searchParams.get("sort") || "popular",
      letter: url.searchParams.get("letter") || "", page: 1, total: rows.length,
      per: 60, liveCatalog: true, providerUnavailable,
    }, 200, request, user);
  }

  if (path === "/search" && method === "GET") {
    const q = String(url.searchParams.get("q") || "").trim();
    const type = String(url.searchParams.get("type") || "");
    let results = [];
    let providerUnavailable = false;
    if (q.length >= 2) {
      try {
        const types = type && SOURCE_BY_KIND[type] ? [type] : ["song", "album", "artist"];
        const found = await Providers.searchMusic(q, { types, limit: 48, offset: 0 });
        results = (found.items || []).map((item) => ({ ...item, image: safeArtwork(item.image) }));
      } catch (error) {
        console.error("FIELDER search error", error?.message || error);
        providerUnavailable = true;
      }
    }
    const resultsByType = ["song", "album", "artist"].map((kind) => ({
      title: kind.charAt(0).toUpperCase() + kind.slice(1) + "s",
      items: results.filter((item) => item.kind === kind),
    }));
    return page("worker-search", {
      title: q ? "Search: " + q : "Search", q, type,
      results, resultsByType, providerUnavailable,
    }, 200, request, user);
  }

  const detailMatch = path.match(/^\/catalog\/(song|album|artist)\/(itunes|upc|musicbrainz|audius)\/([^/]+)$/);
  if (detailMatch && method === "GET") {
    const kind = detailMatch[1];
    const source = detailMatch[2];
    const externalId = decodeURIComponent(detailMatch[3]);
    if (!SOURCE_BY_KIND[kind].has(source)) {
      return page("error", { title: "Not found", code: 404, message: "This music record is not supported." }, 404, request, user);
    }
    let item;
    try {
      item = await fetchDetail(kind, source, externalId);
    } catch (error) {
      console.error("FIELDER detail lookup error", error?.message || error);
      return page("error", { title: "Music metadata unavailable", code: 503, message: "This music record is temporarily unavailable. Please try again." }, 503, request, user);
    }
    if (!item) return page("error", { title: "Not found", code: 404, message: "This music record could not be found." }, 404, request, user);
    const db = env.DB;
    const summary = await ratingSummary(db, kind, item.refKey);
    const reviews = await reviewsFor(db, item.refKey, user?.id);
    const myRatingRow = user
      ? await db.prepare("SELECT rating FROM ratings WHERE user_id=? AND item_ref=?").bind(user.id, item.refKey).first()
      : null;
    const watch = user
      ? await db.prepare("SELECT 1 AS found FROM watchlist WHERE user_id=? AND item_ref=?").bind(user.id, item.refKey).first()
      : null;
    const myReview = user
      ? await db.prepare("SELECT * FROM reviews WHERE user_id=? AND item_ref=?").bind(user.id, item.refKey).first()
      : null;
    const reviewCount = await db.prepare("SELECT COUNT(*) AS n FROM reviews WHERE item_ref=? AND is_private=0").bind(item.refKey).first();
    const lists = await listRowsFor(db, user?.id);
    return page("worker-detail", {
      title: item.title, kind, source, sourceLabel: sourceLabel(source), item,
      summary, reviews, reviewCount: reviewCount?.n || 0,
      myRating: myRatingRow?.rating ?? null, myReview, inWant: !!watch,
      lists, today: new Date().toISOString().slice(0, 10), tracks: item.tracks || [],
    }, 200, request, user);
  }

  if (path === "/join" && method === "GET") {
    if (user) return redirect("/");
    return page("join", { title: "Create account", error: null, values: {} }, 200, request, user);
  }

  if (path === "/join" && method === "POST") {
    if (user) return redirect("/");
    const body = await parseBody(request);
    const username = String(body.username || "").trim();
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");
    const password2 = String(body.password2 || "");
    const values = { username, email };
    const fail = (message) => page("join", { title: "Create account", error: message, values }, 400, request, user);
    if (!USERNAME_RE.test(username)) return fail("Usernames must be 3–20 characters and use only letters, numbers and underscores.");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail("Please enter a valid email address.");
    if (password.length < 8) return fail("Passwords must be at least 8 characters.");
    if (password !== password2) return fail("Passwords do not match.");
    const existing = await env.DB.prepare("SELECT id FROM users WHERE username=? COLLATE NOCASE OR email=? COLLATE NOCASE")
      .bind(username, email).first();
    if (existing) return fail("That username or email is already in use.");
    const result = await env.DB.prepare(
      "INSERT INTO users (username,email,password_hash,display_name) VALUES (?,?,?,?)"
    ).bind(username, email, passwordHash(password), username).run();
    const userId = result.meta?.last_row_id;
    if (!userId) return fail("The account could not be created. Please try again.");
    const newToken = crypto.randomBytes(32).toString("hex");
    const expires = new Date(Date.now() + COOKIE_AGE * 1000).toISOString();
    await env.DB.prepare("INSERT INTO sessions (token,user_id,expires_at) VALUES (?,?,?)").bind(newToken, userId, expires).run();
    return redirect("/welcome", { "Set-Cookie": setSessionCookie(newToken, secure) });
  }

  if (path === "/signin" && method === "GET") {
    if (user) return redirect("/");
    return page("signin", { title: "Sign in", error: null, next: url.searchParams.get("next") || "" }, 200, request, user);
  }

  if (path === "/signin" && method === "POST") {
    const body = await parseBody(request);
    const username = String(body.username || "").trim();
    const password = String(body.password || "");
    const nextPath = String(body.next || "");
    const found = await env.DB.prepare(
      "SELECT * FROM users WHERE username=? COLLATE NOCASE OR email=? COLLATE NOCASE LIMIT 1"
    ).bind(username, username).first();
    if (!found || !verifyPassword(password, found.password_hash)) {
      return page("signin", { title: "Sign in", error: "Incorrect username or password.", next: nextPath }, 400, request, user);
    }
    const newToken = crypto.randomBytes(32).toString("hex");
    const expires = new Date(Date.now() + COOKIE_AGE * 1000).toISOString();
    await env.DB.prepare("INSERT INTO sessions (token,user_id,expires_at) VALUES (?,?,?)").bind(newToken, found.id, expires).run();
    const destination = nextPath.startsWith("/") && !nextPath.startsWith("//") ? nextPath : "/";
    return redirect(destination, { "Set-Cookie": setSessionCookie(newToken, secure) });
  }

  if (path === "/signout" && method === "POST") {
    if (token) await env.DB.prepare("DELETE FROM sessions WHERE token=?").bind(token).run();
    return redirect("/", { "Set-Cookie": clearSessionCookie(secure) });
  }

  const reviewMatch = path.match(/^\/catalog\/(song|album|artist)\/(itunes|upc|musicbrainz|audius)\/([^/]+)\/review$/);
  if (reviewMatch && method === "POST") {
    if (!user) return authRedirect(path);
    const kind = reviewMatch[1];
    const source = reviewMatch[2];
    const externalId = decodeURIComponent(reviewMatch[3]);
    const parsed = canonicalRef(kind, source, externalId);
    if (!parsed) return response("Invalid music reference.", 400, { "Content-Type": "text/plain; charset=utf-8" });
    const body = await parseBody(request);
    await ensureMusicRef(env.DB, parsed);
    const reviewBody = String(body.body || "").trim().slice(0, 4000);
    if (!reviewBody) return redirect("/catalog/" + kind + "/" + source + "/" + encodeURIComponent(externalId) + "#review-form");
    const isPrivate = body.is_private ? 1 : 0;
    const existing = await env.DB.prepare("SELECT id FROM reviews WHERE user_id=? AND item_ref=?").bind(user.id, parsed.refKey).first();
    if (existing) {
      await env.DB.prepare("UPDATE reviews SET body=?,is_private=?,updated_at=datetime('now') WHERE id=?")
        .bind(reviewBody, isPrivate, existing.id).run();
    } else {
      await env.DB.prepare("INSERT INTO reviews (user_id,item_type,item_id,item_ref,body,is_private) VALUES (?,?,NULL,?,?,?)")
        .bind(user.id, kind, parsed.refKey, reviewBody, isPrivate).run();
    }
    await env.DB.prepare("INSERT INTO activity (user_id,verb,item_type,item_id,item_ref) VALUES (?,'reviewed',?,NULL,?)")
      .bind(user.id, kind, parsed.refKey).run();
    return redirect("/catalog/" + kind + "/" + source + "/" + encodeURIComponent(externalId) + "#reviews");
  }

  if (path === "/api/rate" && method === "POST") {
    if (!user) return json({ error: "Sign in required" }, 401);
    const body = await parseBody(request);
    const kind = String(body.item_type || "");
    const parsed = readRef(kind, body.item_id || body.item_ref);
    const rating = Math.round((Number(body.rating) || 0) * 2) / 2;
    if (!parsed || rating < 0 || rating > 5) return json({ error: "Invalid rating or music reference" }, 400);
    await ensureMusicRef(env.DB, parsed);
    if (rating === 0) {
      await env.DB.prepare("DELETE FROM ratings WHERE user_id=? AND item_ref=?").bind(user.id, parsed.refKey).run();
      await env.DB.prepare("UPDATE reviews SET rating=NULL WHERE user_id=? AND item_ref=?").bind(user.id, parsed.refKey).run();
    } else {
      await env.DB.prepare(
        "INSERT INTO ratings (user_id,item_type,item_id,item_ref,rating) VALUES (?,?,NULL,?,?) " +
        "ON CONFLICT(user_id,item_ref) WHERE item_ref IS NOT NULL DO UPDATE SET rating=excluded.rating,updated_at=datetime('now')"
      ).bind(user.id, kind, parsed.refKey, rating).run();
      await env.DB.prepare("UPDATE reviews SET rating=? WHERE user_id=? AND item_ref=?").bind(rating, user.id, parsed.refKey).run();
      await env.DB.prepare("INSERT INTO activity (user_id,verb,item_type,item_id,item_ref) VALUES (?,'rated',?,NULL,?)")
        .bind(user.id, kind, parsed.refKey).run();
    }
    const summary = await ratingSummary(env.DB, kind, parsed.refKey);
    return json({ ok: true, rating: rating || null, average: summary.average, count: summary.count });
  }

  if (path === "/api/watchlist" && method === "POST") {
    if (!user) return json({ error: "Sign in required" }, 401);
    const body = await parseBody(request);
    const kind = String(body.item_type || "");
    const parsed = readRef(kind, body.item_id || body.item_ref);
    if (!parsed) return json({ error: "Invalid music reference" }, 400);
    await ensureMusicRef(env.DB, parsed);
    const exists = await env.DB.prepare("SELECT 1 AS found FROM watchlist WHERE user_id=? AND item_ref=?")
      .bind(user.id, parsed.refKey).first();
    if (exists) {
      await env.DB.prepare("DELETE FROM watchlist WHERE user_id=? AND item_ref=?").bind(user.id, parsed.refKey).run();
    } else {
      await env.DB.prepare("INSERT OR IGNORE INTO watchlist (user_id,item_type,item_id,item_ref) VALUES (?,?,NULL,?)")
        .bind(user.id, kind, parsed.refKey).run();
      await env.DB.prepare("INSERT INTO activity (user_id,verb,item_type,item_id,item_ref) VALUES (?,'added to want to listen',?,NULL,?)")
        .bind(user.id, kind, parsed.refKey).run();
    }
    return json({ ok: true, inList: !exists });
  }

  if (path === "/api/favorite" && method === "POST") {
    if (!user) return json({ error: "Sign in required" }, 401);
    const body = await parseBody(request);
    const kind = String(body.item_type || "");
    const parsed = readRef(kind, body.item_id || body.item_ref);
    if (!parsed) return json({ error: "Invalid music reference" }, 400);
    await ensureMusicRef(env.DB, parsed);
    const column = { song: "favorite_song_ref", album: "favorite_album_ref", artist: "favorite_artist_ref" }[kind];
    const row = await env.DB.prepare("SELECT " + column + " AS current FROM users WHERE id=?").bind(user.id).first();
    const value = row?.current === parsed.refKey ? null : parsed.refKey;
    await env.DB.prepare("UPDATE users SET " + column + "=? WHERE id=?").bind(value, user.id).run();
    return json({ ok: true, value });
  }

  if (path === "/api/list/add" && method === "POST") {
    if (!user) return json({ error: "Sign in required" }, 401);
    const body = await parseBody(request);
    const listId = Number(body.list_id);
    const kind = String(body.item_type || "");
    const parsed = readRef(kind, body.item_id || body.item_ref);
    if (!listId || !parsed) return json({ error: "Invalid list or music reference" }, 400);
    const list = await env.DB.prepare("SELECT id FROM lists WHERE id=? AND user_id=?").bind(listId, user.id).first();
    if (!list) return json({ error: "List not found" }, 404);
    await ensureMusicRef(env.DB, parsed);
    const maxRow = await env.DB.prepare("SELECT MAX(position) AS max_position FROM list_items WHERE list_id=?").bind(listId).first();
    const position = Number(maxRow?.max_position || 0) + 1;
    const result = await env.DB.prepare("INSERT OR IGNORE INTO list_items (list_id,item_type,item_id,item_ref,position) VALUES (?,?,NULL,?,?)")
      .bind(listId, kind, parsed.refKey, position).run();
    await env.DB.prepare("UPDATE lists SET updated_at=datetime('now') WHERE id=?").bind(listId).run();
    return json({ ok: true, already: !(result.meta?.changes || 0) });
  }

  if (path === "/api/follow" && method === "POST") {
    if (!user) return json({ error: "Sign in required" }, 401);
    const body = await parseBody(request);
    const username = String(body.username || "").trim();
    const targetId = Number(body.user_id || 0);
    const target = username
      ? await env.DB.prepare("SELECT id FROM users WHERE username=? COLLATE NOCASE").bind(username).first()
      : await env.DB.prepare("SELECT id FROM users WHERE id=?").bind(targetId).first();
    if (!target || target.id === user.id) return json({ error: "Invalid member" }, 400);
    const exists = await env.DB.prepare("SELECT 1 AS found FROM follows WHERE follower_id=? AND following_id=?")
      .bind(user.id, target.id).first();
    if (exists) {
      await env.DB.prepare("DELETE FROM follows WHERE follower_id=? AND following_id=?").bind(user.id, target.id).run();
    } else {
      await env.DB.prepare("INSERT OR IGNORE INTO follows (follower_id,following_id) VALUES (?,?)").bind(user.id, target.id).run();
      await env.DB.prepare("INSERT INTO activity (user_id,verb,item_type,item_id) VALUES (?,'followed',NULL,NULL)").bind(user.id).run();
    }
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM follows WHERE following_id=?").bind(target.id).first();
    return json({ ok: true, following: !exists, followers: count?.n || 0 });
  }

  if (path === "/api/like" && method === "POST") {
    if (!user) return json({ error: "Sign in required" }, 401);
    const body = await parseBody(request);
    const type = String(body.target_type || "");
    const id = Number(body.target_id || 0);
    if (!["review", "list", "diary"].includes(type) || !id) return json({ error: "Invalid like target" }, 400);
    const table = type === "review" ? "reviews" : type === "list" ? "lists" : "diary";
    const found = await env.DB.prepare("SELECT id FROM " + table + " WHERE id=?").bind(id).first();
    if (!found) return json({ error: "Target not found" }, 404);
    const exists = await env.DB.prepare("SELECT 1 AS found FROM likes WHERE user_id=? AND target_type=? AND target_id=?")
      .bind(user.id, type, id).first();
    if (exists) {
      await env.DB.prepare("DELETE FROM likes WHERE user_id=? AND target_type=? AND target_id=?").bind(user.id, type, id).run();
    } else {
      await env.DB.prepare("INSERT OR IGNORE INTO likes (user_id,target_type,target_id) VALUES (?,?,?)").bind(user.id, type, id).run();
    }
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM likes WHERE target_type=? AND target_id=?").bind(type, id).first();
    return json({ ok: true, liked: !exists, count: count?.n || 0 });
  }

  if (path === "/api/comment" && method === "POST") {
    if (!user) return json({ error: "Sign in required" }, 401);
    const body = await parseBody(request);
    const reviewId = Number(body.review_id);
    const commentBody = String(body.body || "").trim().slice(0, 4000);
    if (!reviewId || !commentBody) return json({ error: "Comment cannot be empty" }, 400);
    const review = await env.DB.prepare("SELECT id,is_private,user_id FROM reviews WHERE id=?").bind(reviewId).first();
    if (!review || (review.is_private && review.user_id !== user.id)) return json({ error: "Review not found" }, 404);
    const inserted = await env.DB.prepare("INSERT INTO comments (user_id,review_id,body) VALUES (?,?,?)")
      .bind(user.id, reviewId, commentBody).run();
    const displayName = h.escapeHtml(user.display_name || user.username);
    const avatar = safeArtwork(user.avatar) || "/static/img/avatar-default.svg";
    const snippet = '<img class="avatar sm" src="' + avatar + '" alt=""><div class="comment-body"><div class="comment-meta">' +
      displayName + '</div>' + h.escapeHtml(commentBody) + '</div>';
    return json({ ok: true, id: inserted.meta?.last_row_id, html: snippet });
  }

  if (path === "/api/diary" && method === "POST") {
    if (!user) return json({ error: "Sign in required" }, 401);
    const body = await parseBody(request);
    const kind = String(body.item_type || "");
    const parsed = readRef(kind, body.item_ref || body.item_id);
    if (!parsed || !["song", "album"].includes(kind)) return json({ error: "Invalid music reference" }, 400);
    const listenedOn = String(body.listened_on || new Date().toISOString().slice(0, 10));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(listenedOn)) return json({ error: "Invalid date" }, 400);
    await ensureMusicRef(env.DB, parsed);
    const ratingValue = Number(body.rating || 0);
    const rating = ratingValue >= 0.5 && ratingValue <= 5 ? Math.round(ratingValue * 2) / 2 : null;
    const result = await env.DB.prepare(
      "INSERT INTO diary (user_id,item_type,item_id,item_ref,listened_on,rating,relisten,note,is_private,tags) " +
      "VALUES (?,?,NULL,?,?,?,?,?,?,?)"
    ).bind(
      user.id, kind, parsed.refKey, listenedOn, rating, body.relisten ? 1 : 0,
      String(body.note || "").slice(0, 2000) || null,
      body.is_private ? 1 : 0, String(body.tags || "").slice(0, 200) || null
    ).run();
    await env.DB.prepare("INSERT INTO activity (user_id,verb,item_type,item_id,item_ref,ref_id) VALUES (?,'logged',?,NULL,?,?)")
      .bind(user.id, kind, parsed.refKey, result.meta?.last_row_id || null).run();
    return json({ ok: true, message: "Added to your diary." });
  }

  if (path === "/api/suggest" && method === "GET") {
    const q = String(url.searchParams.get("q") || "").trim();
    if (q.length < 2) return json({ results: [] });
    try {
      const search = await Providers.searchMusic(q, { limit: 6, offset: 0 });
      return json({
        results: (search.items || []).slice(0, 6).map((item) => ({
          type: item.kind, title: item.title, sub: item.sub || "", url: item.url,
        })),
      });
    } catch {
      return json({ results: [] });
    }
  }

  if (path === "/lists/new" && method === "GET") {
    if (!user) return authRedirect("/lists/new");
    return page("worker-list-new", { title: "Create a list" }, 200, request, user);
  }

  if (path === "/lists/new" && method === "POST") {
    if (!user) return authRedirect("/lists/new");
    const body = await parseBody(request);
    const title = String(body.title || "").trim().slice(0, 120);
    const description = String(body.description || "").trim().slice(0, 1000);
    const tags = String(body.tags || "").split(",").map((tag) => tag.trim()).filter(Boolean).slice(0, 12);
    if (!title) {
      return page("worker-list-new", { title: "Create a list", error: "Enter a list title." }, 400, request, user);
    }
    const baseSlug = title.normalize("NFKD").toLowerCase().replace(/[\\u0300-\\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 70) || "list";
    let slug = baseSlug;
    let suffix = 2;
    while (await env.DB.prepare("SELECT id FROM lists WHERE user_id=? AND slug=?").bind(user.id, slug).first()) {
      slug = baseSlug + "-" + suffix++;
      if (suffix > 100) throw new Error("Unable to allocate a unique list URL.");
    }
    const result = await env.DB.prepare(
      "INSERT INTO lists (user_id,title,slug,description,is_private,is_ranked,tags) VALUES (?,?,?,?,?,?,?)"
    ).bind(user.id, title, slug, description || null, body.is_private ? 1 : 0,
      body.is_ranked === "0" ? 0 : 1, JSON.stringify(tags)).run();
    await env.DB.prepare("INSERT INTO activity (user_id,verb,item_type,item_id,ref_id) VALUES (?,'created a list',NULL,NULL,?)")
      .bind(user.id, result.meta?.last_row_id || null).run();
    return redirect("/member/" + encodeURIComponent(user.username) + "/");
  }

  if ((path === "/lists" || path === "/lists/") && method === "GET") {
    const result = await env.DB.prepare(
      "SELECT l.id,l.title,l.slug,l.description,l.is_private,l.is_ranked,u.username,u.display_name," +
      "(SELECT COUNT(*) FROM list_items li WHERE li.list_id=l.id) AS item_count," +
      "(SELECT COUNT(*) FROM likes k WHERE k.target_type='list' AND k.target_id=l.id) AS like_count " +
      "FROM lists l JOIN users u ON u.id=l.user_id WHERE l.is_private=0 ORDER BY like_count DESC,l.updated_at DESC LIMIT 60"
    ).all();
    return page("lists", {
      title: "Lists",
      rows: (result.results || []).map((row) => ({ ...row, covers: [] })),
      page: 1, per: 60, total: result.results?.length || 0,
    }, 200, request, user);
  }

  if ((path === "/reviews" || path === "/reviews/") && method === "GET") {
    const result = await env.DB.prepare(
      "SELECT r.*,u.username,u.display_name,u.avatar," +
      "(SELECT COUNT(*) FROM likes l WHERE l.target_type='review' AND l.target_id=r.id) AS like_count," +
      "(SELECT COUNT(*) FROM comments c WHERE c.review_id=r.id) AS comment_count " +
      "FROM reviews r JOIN users u ON u.id=r.user_id WHERE r.is_private=0 ORDER BY r.created_at DESC LIMIT 60"
    ).all();
    return page("reviews", { title: "Reviews", rows: result.results || [], page: 1, per: 15, total: result.results?.length || 0 }, 200, request, user);
  }

  if ((path === "/activity" || path === "/activity/") && method === "GET") {
    const result = await env.DB.prepare(
      "SELECT a.*,u.username,u.display_name,u.avatar FROM activity a JOIN users u ON u.id=a.user_id " +
      "ORDER BY a.created_at DESC,a.id DESC LIMIT 60"
    ).all();
    return page("activity", { title: "Activity", rows: result.results || [], page: 1 }, 200, request, user);
  }

  const memberMatch = path.match(/^\/member\/([^/]+)$/);
  if (memberMatch && method === "GET") {
    const username = decodeURIComponent(memberMatch[1]);
    const member = await env.DB.prepare("SELECT * FROM users WHERE username=? COLLATE NOCASE").bind(username).first();
    if (!member || (member.is_private && user?.id !== member.id)) {
      return page("error", { title: "Member not found", code: 404, message: "That member could not be found." }, 404, request, user);
    }
    const counts = await Promise.all([
      env.DB.prepare("SELECT COUNT(*) AS n FROM follows WHERE following_id=?").bind(member.id).first(),
      env.DB.prepare("SELECT COUNT(*) AS n FROM follows WHERE follower_id=?").bind(member.id).first(),
      env.DB.prepare("SELECT COUNT(*) AS n FROM ratings WHERE user_id=?").bind(member.id).first(),
      env.DB.prepare("SELECT COUNT(*) AS n FROM reviews WHERE user_id=? AND is_private=0").bind(member.id).first(),
      env.DB.prepare("SELECT COUNT(*) AS n FROM diary WHERE user_id=? AND is_private=0").bind(member.id).first(),
      env.DB.prepare("SELECT id,title,slug,description FROM lists WHERE user_id=? AND is_private=0 ORDER BY updated_at DESC LIMIT 20").bind(member.id).all(),
    ]);
    const recentReviews = await env.DB.prepare(
      "SELECT r.*,u.username,u.display_name,u.avatar," +
      "(SELECT COUNT(*) FROM likes l WHERE l.target_type='review' AND l.target_id=r.id) AS like_count " +
      "FROM reviews r JOIN users u ON u.id=r.user_id WHERE r.user_id=? AND r.is_private=0 ORDER BY r.created_at DESC LIMIT 8"
    ).bind(member.id).all();
    const following = user && user.id !== member.id
      ? await env.DB.prepare("SELECT 1 AS found FROM follows WHERE follower_id=? AND following_id=?").bind(user.id, member.id).first()
      : null;
    return page("worker-profile", {
      title: member.display_name || member.username,
      member,
      followerCount: counts[0]?.n || 0,
      followingCount: counts[1]?.n || 0,
      ratingCount: counts[2]?.n || 0,
      reviewCount: counts[3]?.n || 0,
      diaryCount: counts[4]?.n || 0,
      lists: counts[5].results || [],
      reviews: recentReviews.results || [],
      isFollowing: !!following,
      isSelf: user?.id === member.id,
    }, 200, request, user);
  }

  if (USERNAME_RE.test(path.slice(1)) && method === "GET" && path.indexOf("/", 1) < 0) {
    return redirect("/member/" + encodeURIComponent(path.slice(1)) + "/");
  }

  return page("error", {
    title: "Page not found", code: 404, message: "That page could not be found.",
  }, 404, request, user);
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await handleFetch(request, env);
    } catch (error) {
      console.error("FIELDER Worker request failed", error?.stack || error);
      const detail = String(error?.message || "Unexpected error");
      return page("error", {
        title: "Something went wrong",
        code: 500,
        message: "An unexpected error occurred. Please try again.",
      }, 500, request, null);
    }
  },
};