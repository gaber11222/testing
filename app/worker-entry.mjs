import crypto from "node:crypto";
import providersModule from "./lib/music-providers.js";
import rendererModule from "./lib/worker-renderer.js";

const Providers = providersModule;
const renderView = rendererModule.renderView;
const h = rendererModule.helpers;

const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;
const SOURCE_BY_KIND = {
  song: new Set(["itunes", "musicbrainz", "audius", "wikidata"]),
  album: new Set(["itunes", "upc", "itunes_upc", "musicbrainz", "wikidata"]),
  artist: new Set(["itunes", "musicbrainz", "audius", "wikidata"]),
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
  if (source === "wikidata" && !/^Q\d+$/.test(externalId)) return null;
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

async function hasMusicRef(db, parsed) {
  return !!(await db.prepare("SELECT 1 AS found FROM music_refs WHERE ref_key=? LIMIT 1")
    .bind(parsed.refKey).first());
}

async function getStats(db) {
  const results = await Promise.all([
    db.prepare("SELECT COUNT(*) AS n FROM users").first(),
    db.prepare("SELECT COUNT(*) AS n FROM ratings").first(),
    db.prepare("SELECT COUNT(*) AS n FROM reviews WHERE is_private=0").first(),
    db.prepare("SELECT COUNT(*) AS n FROM lists WHERE is_private=0").first(),
    db.prepare("SELECT COUNT(*) AS n FROM diary WHERE is_private=0").first(),
    db.prepare("SELECT COUNT(*) AS n FROM comments").first(),
    db.prepare("SELECT COUNT(*) AS n FROM follows").first(),
  ]);
  return {
    users: results[0]?.n || 0,
    ratings: results[1]?.n || 0,
    reviews: results[2]?.n || 0,
    lists: results[3]?.n || 0,
    diary: results[4]?.n || 0,
    comments: results[5]?.n || 0,
    follows: results[6]?.n || 0,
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
  if (!rows.length) return [];
  const ids = rows.map((row) => row.id);
  const commentRows = await db.prepare(
    "SELECT c.id,c.review_id,c.body,c.created_at,u.username,u.display_name,u.avatar " +
    "FROM comments c JOIN users u ON u.id=c.user_id WHERE c.review_id IN (" +
    ids.map(() => "?").join(",") + ") ORDER BY c.created_at ASC"
  ).bind(...ids).all();
  const commentsByReview = new Map();
  for (const comment of (commentRows.results || [])) {
    if (!commentsByReview.has(comment.review_id)) commentsByReview.set(comment.review_id, []);
    commentsByReview.get(comment.review_id).push(comment);
  }
  let likedIds = new Set();
  if (currentUserId) {
    const liked = await db.prepare(
      "SELECT target_id FROM likes WHERE user_id=? AND target_type='review' AND target_id IN (" +
      ids.map(() => "?").join(",") + ")"
    ).bind(currentUserId, ...ids).all();
    likedIds = new Set((liked.results || []).map((row) => row.target_id));
  }
  return rows.map((row) => ({
    ...row,
    liked: likedIds.has(row.id),
    comments: commentsByReview.get(row.id) || [],
  }));
}

async function listRowsFor(db, userId) {
  if (!userId) return [];
  const result = await db.prepare(
    "SELECT id,title,slug,is_private FROM lists WHERE user_id=? ORDER BY updated_at DESC LIMIT 100"
  ).bind(userId).all();
  return result.results || [];
}

async function favoritesFor(db, member) {
  const entries = [
    ["artist", member.favorite_artist_ref],
    ["album", member.favorite_album_ref],
    ["song", member.favorite_song_ref],
  ];
  const favorites = await Promise.all(entries.map(async ([kind, refKey]) => {
    if (!refKey) return null;
    const ref = await db.prepare("SELECT source,external_id FROM music_refs WHERE ref_key=?").bind(refKey).first();
    if (!ref) return null;
    const source = ref.source === "itunes_upc" ? "upc" : ref.source;
    try {
      const item = await fetchDetail(kind, source, ref.external_id);
      if (!item) return null;
      return {
        kind,
        title: item.title,
        image: item.image,
        itemUrl: "/catalog/" + kind + "/" + source + "/" + encodeURIComponent(ref.external_id),
      };
    } catch (error) {
      console.error("FIELDER profile favorite metadata unavailable", error?.message || error);
      return null;
    }
  }));
  return favorites.filter(Boolean);
}

function safeArtwork(url) {
  if (!url) return null;
  try {
    const parsed = new URL(String(url));
    if (parsed.protocol !== "https:") return null;
    if (parsed.hostname.toLowerCase().endsWith(".mzstatic.com")) {
      parsed.pathname = parsed.pathname
        .replace(/\/\d{2,4}x\d{2,4}bb(?=\.|$)/i, "/600x600bb")
        .replace(/\/\d{2,4}x\d{2,4}(-\d+)(?=\.|$)/i, "/600x600$1");
    }
    return parsed.toString();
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
    if (kind === "song" && release && release.id) image = "https://coverartarchive.org/release/" + release.id + "/front-500";
    if (kind === "album" && release && release.id) image = "https://coverartarchive.org/release/" + release.id + "/front-500";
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
      : kind === "album" ? "https://musicbrainz.org/release-group/" + externalId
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
  return ({ upc: "Apple Music catalogue", itunes: "Apple Music", musicbrainz: "MusicBrainz", audius: "Audius", wikidata: "Wikidata" })[source] || source;
}

function normalizedProviderDetail(item, kind, identitySource, identityId) {
  if (!item || !item.title || item.kind !== kind) return null;
  const storedSource = identitySource === "upc" ? "itunes_upc" : identitySource;
  return {
    title: String(item.title), artistName: String(item.artistName || item.sub || ""),
    artistUrl: item.artistUrl || (item.artistName || item.sub
      ? "/search?q=" + encodeURIComponent(item.artistName || item.sub) + "&type=artist"
      : null),
    image: safeArtwork(item.image),
    year: item.year || "", duration: Number(item.duration || 0),
    trackCount: Number(item.trackCount || 0),
    tracks: Array.isArray(item.tracks) ? item.tracks.map((track) => ({
      title: track.title || "Untitled track", track_no: track.track_no || track.trackNumber || null,
      duration: Number(track.duration || (track.trackTimeMillis ? track.trackTimeMillis / 1000 : 0)),
      url: track.url || null,
    })) : [],
    albums: [], songs: [], genres: [], sourceUrl: item.sourceUrl || item.source_url || null,
    externalId: String(identityId), source: identitySource, kind,
    metadataSource: item.source || identitySource,
    metadataVerified: true,
    refKey: kind + ":" + storedSource + ":" + String(identityId),
    isrc: item.isrc || null,
  };
}

function contextOnlyDetail(kind, source, externalId, context) {
  if (!context || !context.title) return null;
  return {
    title: String(context.title), artistName: String(context.artist || ""),
    artistUrl: context.artist ? "/search?q=" + encodeURIComponent(context.artist) + "&type=artist" : null,
    image: null, year: String(context.year || ""), duration: Number(context.duration || 0),
    trackCount: 0, tracks: [], albums: [], songs: [], genres: [],
    sourceUrl: source === "musicbrainz" ? (kind === "song" ? "https://musicbrainz.org/recording/" + externalId : kind === "album" ? "https://musicbrainz.org/release-group/" + externalId : "https://musicbrainz.org/artist/" + externalId) : null,
    externalId: String(externalId), source, kind, metadataSource: source, metadataVerified: false,
    refKey: kind + ":" + (source === "upc" ? "itunes_upc" : source) + ":" + String(externalId),
  };
}

async function fetchDetail(kind, source, externalId, env, context = {}) {
  if (!SOURCE_BY_KIND[kind] || !SOURCE_BY_KIND[kind].has(source)) return null;
  if (source === "upc" && kind !== "album") return null;
  let originalError = null;
  try {
    const raw = await Providers.lookupExternal(source, kind, externalId);
    if (source === "wikidata") return normalizedProviderDetail(raw, kind, source, externalId);
    const item = transientMusicItem(kind, source, externalId, raw);
    if (item) {
      if (kind !== "artist") {
        const artistId = source === "itunes" ? raw?.artistId
          : source === "audius" ? raw?.user?.id
          : raw?.["artist-credit"]?.find((entry) => entry.artist)?.artist?.id;
        if (artistId) {
          const artistSource = source === "upc" ? "itunes" : source;
          item.artistUrl = "/catalog/artist/" + artistSource + "/" + encodeURIComponent(artistId) + "?title=" + encodeURIComponent(item.artistName || "");
        }
        else if (item.artistName) item.artistUrl = "/search?q=" + encodeURIComponent(item.artistName) + "&type=artist";
      }
      return item;
    }
  } catch (error) {
    originalError = error;
    console.error("FIELDER primary metadata source unavailable", source, error?.message || error);
  }

  if (source === "musicbrainz") {
    const linked = await Providers.fallbackByMusicBrainzId(kind, externalId);
    if (linked && linked.kind === kind) return normalizedProviderDetail(linked, kind, source, externalId);
  }

  if (context && context.title) {
    const fallback = await Providers.fallbackDetail(kind, context);
    if (fallback) return normalizedProviderDetail(fallback, kind, source, externalId);
    return contextOnlyDetail(kind, source, externalId, context);
  }
  if (originalError) throw originalError;
  return null;
}

async function decorateCommunityItems(rows, { maxLookups = 0 } = {}) {
  return Promise.all((rows || []).map(async (row, index) => {
    const parsed = row.item_ref ? readRef(row.item_type, row.item_ref) : null;
    let item = null;
    // Summary pages never fan out into provider lookups. They retain stable
    // reference links; full metadata is fetched only when the visitor opens
    // that single item's detail page.
    if (parsed && index < maxLookups) {
      try { item = await fetchDetail(row.item_type, parsed.source, parsed.externalId); }
      catch (error) { console.error("FIELDER community metadata lookup unavailable", error?.message || error); }
    }
    const itemKey = parsed ? parsed.refKey : "legacy:" + row.item_type + ":" + String(row.item_id || "");
    const memberUrl = row.item_type === "member" && row.member_username
      ? "/member/" + encodeURIComponent(row.member_username) + "/"
      : null;
    const itemTitle = memberUrl
      ? (row.member_display_name || row.member_username)
      : item?.title || (parsed
        ? row.item_type.charAt(0).toUpperCase() + row.item_type.slice(1) + " details"
        : row.item_id ? "Legacy " + row.item_type + " #" + row.item_id : "Unresolved " + row.item_type);
    const itemUrl = memberUrl || (parsed
      ? "/catalog/" + row.item_type + "/" + parsed.source + "/" + encodeURIComponent(parsed.externalId)
      : null);
    return {
      ...row,
      item: item || null,
      itemTitle,
      item_title: itemTitle,
      artistName: item?.artistName || "",
      image: item?.image || null,
      item_image: item?.image || null,
      item_year: item?.year || null,
      itemUrl,
      item_url: itemUrl,
      sourceLabel: parsed ? sourceLabel(parsed.source) : "Legacy catalogue item",
      itemKey,
    };
  }));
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

  if (path === "/static/img/empty.svg" || path === "/static/img/empty-artist.svg") {
    const artist = path.endsWith("empty-artist.svg");
    const artwork = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" role="img" aria-label="FIELDER artwork unavailable">' +
      '<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#26343e"/><stop offset="1" stop-color="#11171c"/></linearGradient><radialGradient id="disc"><stop offset="0" stop-color="#354550"/><stop offset="1" stop-color="#19232b"/></radialGradient></defs>' +
      '<rect width="512" height="512" rx="28" fill="url(#bg)"/>' +
      (artist ? '<circle cx="256" cy="236" r="190" fill="#1b2831" stroke="#42545f" stroke-width="4"/>' : '<circle cx="256" cy="226" r="150" fill="url(#disc)" stroke="#3b4c58" stroke-width="3"/><circle cx="256" cy="226" r="103" fill="none" stroke="#617482" stroke-opacity=".28" stroke-width="3"/><circle cx="256" cy="226" r="58" fill="none" stroke="#617482" stroke-opacity=".24" stroke-width="3"/><circle cx="256" cy="226" r="13" fill="#11171c" stroke="#778a97" stroke-width="3"/>') +
      '<g transform="translate(145 126)"><g fill="#04d76f"><ellipse cx="36" cy="132" rx="27" ry="19" transform="rotate(-18 36 132)"/><path d="M56 129V48q0-8 8-8 10 0 20 10 15 14 20 34 2 8-7 11-8 2-11-6-4-10-12-15v55q0 10-9 10-9 0-9-10z"/></g>' +
      '<g fill="#f6ab1b" transform="translate(72 -12) scale(.86)"><ellipse cx="36" cy="132" rx="27" ry="19" transform="rotate(-18 36 132)"/><path d="M56 129V48q0-8 8-8 10 0 20 10 15 14 20 34 2 8-7 11-8 2-11-6-4-10-12-15v55q0 10-9 10-9 0-9-10z"/></g>' +
      '<g fill="#24b9ee" transform="translate(140 2) scale(.74)"><ellipse cx="36" cy="132" rx="27" ry="19" transform="rotate(-18 36 132)"/><path d="M56 129V48q0-8 8-8 10 0 20 10 15 14 20 34 2 8-7 11-8 2-11-6-4-10-12-15v55q0 10-9 10-9 0-9-10z"/></g></g>' +
      '<text x="256" y="430" fill="#edf2f5" font-family="Arial,Helvetica,sans-serif" font-size="36" font-weight="700" letter-spacing="8" text-anchor="middle">FIELDER</text>' +
      '<text x="256" y="458" fill="#8b9ba8" font-family="Arial,Helvetica,sans-serif" font-size="13" font-weight="600" letter-spacing="3" text-anchor="middle">' + (artist ? 'ARTIST ARTWORK' : 'ARTWORK UNAVAILABLE') + '</text></svg>';
    return response(artwork, 200, {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "public, max-age=86400",
    });
  }

  if (path.startsWith("/static/")) {
    const assetUrl = new URL(request.url);
    assetUrl.pathname = assetUrl.pathname.replace(/^\/static(?=\/|$)/, "") || "/";
    return env.ASSETS.fetch(new Request(assetUrl.toString(), { method, headers: request.headers }));
  }

  if (path === "/health" && method === "GET") return json({ ok: true, app: "fielder", data: "d1", playback: false });

  if (path === "/" || path === "/home") {
    const [stats, reviewRows, listRows] = await Promise.all([
      getStats(env.DB),
      env.DB.prepare(
        "SELECT r.*,u.username,u.display_name,u.avatar," +
        "(SELECT COUNT(*) FROM likes l WHERE l.target_type='review' AND l.target_id=r.id) AS like_count," +
        "(SELECT COUNT(*) FROM comments c WHERE c.review_id=r.id) AS comment_count " +
        "FROM reviews r JOIN users u ON u.id=r.user_id WHERE r.is_private=0 " +
        "ORDER BY r.created_at DESC LIMIT 6"
      ).all(),
      env.DB.prepare(
        "SELECT l.id,l.title,l.slug,l.description,l.is_private,l.is_ranked,u.username,u.display_name," +
        "(SELECT COUNT(*) FROM list_items li WHERE li.list_id=l.id) AS item_count," +
        "(SELECT COUNT(*) FROM likes k WHERE k.target_type='list' AND k.target_id=l.id) AS like_count " +
        "FROM lists l JOIN users u ON u.id=l.user_id WHERE l.is_private=0 " +
        "ORDER BY like_count DESC,l.updated_at DESC LIMIT 6"
      ).all(),
    ]);
    const popularReviews = await decorateCommunityItems(reviewRows.results || []);
    const popularLists = await Promise.all((listRows.results || []).map(async (list) => {
      const entries = await env.DB.prepare(
        "SELECT li.*,m.source AS ref_source,m.external_id FROM list_items li " +
        "LEFT JOIN music_refs m ON m.ref_key=li.item_ref " +
        "WHERE li.list_id=? ORDER BY li.position LIMIT 4"
      ).bind(list.id).all();
      const covers = await decorateCommunityItems(entries.results || []);
      return { ...list, covers: covers.map((entry) => ({ image: entry.image, title: entry.itemTitle })) };
    }));
    let heroItems = [];
    try {
      const featured = await Providers.browseMusic("album", { limit: 6, offset: 0 });
      heroItems = featured.map((item) => ({
        ...item,
        item_type: item.kind,
        image: safeArtwork(item.image),
      }));
    } catch (error) {
      console.error("FIELDER home music shelf unavailable", error?.message || error);
    }
    return page("landing", {
      title: "FIELDER — a social music diary",
      stats,
      heroItems,
      popularReviews,
      popularLists,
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
    const q = String(url.searchParams.get("q") || "").trim().slice(0, 120);
    const type = String(url.searchParams.get("type") || "");
    let results = [];
    let providerStatuses = [];
    let resultState = q.length >= 2 ? "providers_unavailable" : "empty_query";
    if (q.length >= 2) {
      try {
        const types = type && SOURCE_BY_KIND[type] ? [type] : ["song", "album", "artist"];
        const found = await Providers.searchMusicFast(q, { types, limit: 60, offset: 0 });
        results = (found.items || []).map((item) => ({ ...item, image: safeArtwork(item.image) }));
        providerStatuses = found.providerStatuses || [];
        resultState = results.length
          ? (providerStatuses.some((entry) => entry.status === "unavailable") ? "partial" : "results")
          : "searching";
      } catch (error) {
        console.error("FIELDER search error", error?.message || error);
        providerStatuses = [{ source: "all", label: "Search", status: "unavailable", count: 0, message: String(error?.message || "Search unavailable") }];
        resultState = "providers_unavailable";
      }
    }
    const fastResultCount = results.filter((item) => {
      if (type && SOURCE_BY_KIND[type]) return item.kind === type && Providers.score(item, q) >= 160;
      return item.kind === "song" && Providers.score(item, q) >= 200;
    }).length;
    const resultsByType = [
      { kind: "song", title: "Songs", items: results.filter((item) => item.kind === "song") },
      { kind: "album", title: "Albums", items: results.filter((item) => item.kind === "album") },
      { kind: "artist", title: "Artists", items: results.filter((item) => item.kind === "artist") },
      { kind: "work", title: "Music works (not a specific recording)", items: results.filter((item) => item.kind === "work") },
      { kind: "archive", title: "Archive references (not verified recordings)", items: results.filter((item) => item.kind === "archive") },
    ];
    return page("worker-search", {
      title: q ? "Search: " + q : "Search", q, type,
      results, resultsByType, providerStatuses, resultState, fastResultCount,
      progressiveSearch: q.length >= 2,
      providerUnavailable: resultState === "providers_unavailable",
    }, 200, request, user);
  }

  const detailMatch = path.match(/^\/catalog\/(song|album|artist)\/(itunes|upc|musicbrainz|audius|wikidata)\/([^/]+)$/);
  if (detailMatch && method === "GET") {
    const kind = detailMatch[1];
    const source = detailMatch[2];
    const externalId = decodeURIComponent(detailMatch[3]);
    if (!SOURCE_BY_KIND[kind].has(source)) {
      return page("error", { title: "Not found", code: 404, message: "This music record is not supported." }, 404, request, user);
    }
    const context = {
      title: String(url.searchParams.get("title") || "").trim().slice(0, 180),
      artist: String(url.searchParams.get("artist") || "").trim().slice(0, 180),
      year: String(url.searchParams.get("year") || "").slice(0, 4),
      duration: Number(url.searchParams.get("duration") || 0),
    };
    let item;
    try {
      item = await fetchDetail(kind, source, externalId, env, context);
    } catch (error) {
      console.error("FIELDER detail metadata unavailable after fallbacks", error?.message || error);
      return page("error", { title: "Music record unavailable", code: 404, message: "The source could not confirm this record right now. Search by title and artist to try the other available providers." }, 404, request, user);
    }
    if (!item) return page("error", { title: "Not found", code: 404, message: "This music record could not be found." }, 404, request, user);
    const db = env.DB;
    const verifiedRef = canonicalRef(kind, source, externalId);
    if (user && item.metadataVerified !== false && verifiedRef) {
      await ensureMusicRef(db, verifiedRef);
    }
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
    const favoriteColumn = { song: "favorite_song_ref", album: "favorite_album_ref", artist: "favorite_artist_ref" }[kind];
    const favorite = user
      ? await db.prepare("SELECT " + favoriteColumn + " AS current FROM users WHERE id=?").bind(user.id).first()
      : null;
    const reviewCount = await db.prepare("SELECT COUNT(*) AS n FROM reviews WHERE item_ref=? AND is_private=0").bind(item.refKey).first();
    const lists = await listRowsFor(db, user?.id);
    return page("worker-detail", {
      title: item.title, kind, source, sourceLabel: sourceLabel(item.metadataSource || source), item,
      metadataVerified: item.metadataVerified !== false,
      summary, reviews, reviewCount: reviewCount?.n || 0,
      myRating: myRatingRow?.rating ?? null, myReview, inWant: !!watch,
      isFavorite: favorite?.current === item.refKey,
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

  if (path === "/welcome" && method === "GET") {
    if (!user) return authRedirect("/welcome");
    const siteStats = await getStats(env.DB);
    return page("welcome", { title: "Welcome to FIELDER", siteStats }, 200, request, user);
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

  const reviewMatch = path.match(/^\/catalog\/(song|album|artist)\/(itunes|upc|musicbrainz|audius|wikidata)\/([^/]+)\/review$/);
  if (reviewMatch && method === "POST") {
    if (!user) return authRedirect(path);
    const kind = reviewMatch[1];
    const source = reviewMatch[2];
    const externalId = decodeURIComponent(reviewMatch[3]);
    const parsed = canonicalRef(kind, source, externalId);
    if (!parsed) return response("Invalid music reference.", 400, { "Content-Type": "text/plain; charset=utf-8" });
    const body = await parseBody(request);
    if (!(await hasMusicRef(env.DB, parsed))) return json({ error: "Open a verified music detail page before saving this item." }, 409);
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
    if (!(await hasMusicRef(env.DB, parsed))) return json({ error: "Open a verified music detail page before saving this item." }, 409);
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
    if (!(await hasMusicRef(env.DB, parsed))) return json({ error: "Open a verified music detail page before saving this item." }, 409);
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
    if (!(await hasMusicRef(env.DB, parsed))) return json({ error: "Open a verified music detail page before saving this item." }, 409);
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
    if (!(await hasMusicRef(env.DB, parsed))) return json({ error: "Open a verified music detail page before saving this item." }, 409);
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
    if (!(await hasMusicRef(env.DB, parsed))) return json({ error: "Open a verified music detail page before saving this item." }, 409);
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

  if (path === "/api/v1/items" && method === "GET") {
    const kind = String(url.searchParams.get("type") || "album");
    if (!SOURCE_BY_KIND[kind]) return json({ error: "type must be song, album or artist" }, 400);
    const q = String(url.searchParams.get("q") || "").trim();
    const limit = Math.max(1, Math.min(100, Number.parseInt(url.searchParams.get("limit") || "20", 10) || 20));
    const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") || "0", 10) || 0);
    if (q.length < 2) return json({ type: kind, count: 0, items: [] });
    try {
      const found = await Providers.searchMusic(q, { types: [kind], limit, offset });
      const items = (found.items || []).filter((item) => item.kind === kind);
      return json({
        type: kind,
        count: items.length,
        resultState: found.resultState || (items.length ? "results" : "no_results"),
        providerStatuses: found.providerStatuses || [],
        items: items.map((item) => ({
          id: item.kind + ":" + item.source + ":" + item.external_id,
          type: item.kind,
          source: item.source,
          external_id: item.external_id,
          title: item.title,
          artist: item.artistName || item.sub || "",
          image: safeArtwork(item.image),
          year: item.year || null,
          url: item.url,
        })),
      });
    } catch {
      return json({ type: kind, count: 0, items: [], unavailable: true }, 503);
    }
  }

  if (path === "/api/v1/ratings" && method === "GET") {
    const kind = String(url.searchParams.get("type") || "album");
    if (!SOURCE_BY_KIND[kind]) return json({ error: "type must be song, album or artist" }, 400);
    const result = await env.DB.prepare(
      "SELECT item_ref AS item_id,COUNT(*) AS count,AVG(rating) AS average " +
      "FROM ratings WHERE item_type=? AND item_ref IS NOT NULL GROUP BY item_ref ORDER BY count DESC LIMIT 100"
    ).bind(kind).all();
    return json({ type: kind, ratings: result.results || [] });
  }

  if (path === "/api/suggest" && method === "GET") {
    const q = String(url.searchParams.get("q") || "").trim();
    if (q.length < 2) return json({ results: [] });
    try {
      const search = await Providers.searchMusic(q, { limit: 12, offset: 0 });
      return json({
        resultState: search.resultState || (search.items?.length ? "results" : "no_results"),
        results: (search.items || []).filter((item) => ["song", "album", "artist"].includes(item.kind)).slice(0, 6).map((item) => ({
          type: item.kind, title: item.title, sub: item.artistName || item.sub || "", url: item.url,
          source: item.sourceLabel || item.source,
        })),
      });
    } catch {
      return json({ results: [] });
    }
  }

  if (path === "/api/search/stream" && method === "GET") {
    const q = String(url.searchParams.get("q") || "").trim().slice(0, 120);
    const requestedType = String(url.searchParams.get("type") || "");
    const fastCount = Math.max(0, Math.min(100, Number.parseInt(url.searchParams.get("fastCount") || "0", 10) || 0));
    const types = requestedType && SOURCE_BY_KIND[requestedType]
      ? [requestedType]
      : ["song", "album", "artist"];
    if (q.length < 2) return response("", 204, { "Content-Type": "text/event-stream; charset=utf-8" });
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        const emit = (name, data) => {
          try {
            controller.enqueue(encoder.encode("event: " + name + "\ndata: " + JSON.stringify(data) + "\n\n"));
          } catch (_) {}
        };
        (async () => {
          emit("start", { query: q });
          try {
            const result = await Providers.searchMusicAdditional(q, { types, fastCount }, (update) => {
              emit("provider", {
                sourceStatus: update.sourceStatus,
                providerStatuses: update.providerStatuses,
                items: update.items || [],
              });
            });
            emit("complete", result);
          } catch (error) {
            console.error("FIELDER progressive provider search failed", error?.message || error);
            emit("complete", {
              items: [], providerStatuses: [{
                source: "additional", label: "Additional sources", status: "unavailable",
                count: 0, message: String(error?.message || "Source unavailable").slice(0, 160),
              }],
              resultState: "providers_unavailable",
            });
          } finally {
            try { controller.close(); } catch (_) {}
          }
        })();
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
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

  if ((path === "/members" || path === "/members/") && method === "GET") {
    const q = String(url.searchParams.get("q") || "").trim().slice(0, 64);
    const pageNumber = Math.max(1, Math.min(10000, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
    const per = 24;
    const [count, rows] = await Promise.all([
      env.DB.prepare(
        "SELECT COUNT(*) AS n FROM users WHERE (?='' OR instr(lower(username),lower(?))>0) " +
        "AND (is_private=0 OR id=?)"
      ).bind(q, q, user?.id || 0).first(),
      env.DB.prepare(
        "SELECT u.id,u.username,u.display_name,u.avatar,u.created_at," +
        "(SELECT COUNT(*) FROM ratings r WHERE r.user_id=u.id) AS rated " +
        "FROM users u WHERE (?='' OR instr(lower(u.username),lower(?))>0) " +
        "AND (u.is_private=0 OR u.id=?) ORDER BY u.created_at DESC LIMIT ? OFFSET ?"
      ).bind(q, q, user?.id || 0, per, (pageNumber - 1) * per).all(),
    ]);
    return page("members", {
      title: "Members", rows: rows.results || [], total: count?.n || 0,
      q, page: pageNumber, per,
    }, 200, request, user);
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
    const rows = await decorateCommunityItems(result.results || []);
    return page("reviews", { title: "Reviews", rows, page: 1, per: 15, total: rows.length }, 200, request, user);
  }

  if ((path === "/popular" || path === "/popular/") && method === "GET") {
    const [itemRows, songRows, reviewRows, listRows] = await Promise.all([
      env.DB.prepare(
        "SELECT m.item_type,m.ref_key AS item_ref,AVG(r.rating) AS avg_rating,COUNT(*) AS rating_count " +
        "FROM ratings r JOIN music_refs m ON m.ref_key=r.item_ref " +
        "GROUP BY m.ref_key ORDER BY rating_count DESC,avg_rating DESC LIMIT 12"
      ).all(),
      env.DB.prepare(
        "SELECT d.item_type,d.item_ref,COUNT(*) AS listens FROM diary d " +
        "WHERE d.item_type='song' AND d.item_ref IS NOT NULL " +
        "GROUP BY d.item_ref ORDER BY listens DESC LIMIT 8"
      ).all(),
      env.DB.prepare(
        "SELECT r.*,u.username,u.display_name,u.avatar," +
        "(SELECT COUNT(*) FROM likes l WHERE l.target_type='review' AND l.target_id=r.id) AS like_count," +
        "(SELECT COUNT(*) FROM comments c WHERE c.review_id=r.id) AS comment_count " +
        "FROM reviews r JOIN users u ON u.id=r.user_id WHERE r.is_private=0 " +
        "ORDER BY r.created_at DESC LIMIT 6"
      ).all(),
      env.DB.prepare(
        "SELECT l.id,l.title,l.slug,l.description,l.is_private,l.is_ranked,u.username,u.display_name," +        "(SELECT COUNT(*) FROM list_items li WHERE li.list_id=l.id) AS item_count," +
        "(SELECT COUNT(*) FROM likes k WHERE k.target_type='list' AND k.target_id=l.id) AS like_count " +
        "FROM lists l JOIN users u ON u.id=l.user_id WHERE l.is_private=0 " +
        "ORDER BY like_count DESC,l.updated_at DESC LIMIT 6"
      ).all(),
    ]);
    const [items, trendingDecorated, newReviews, rawLists] = await Promise.all([
      decorateCommunityItems(itemRows.results || []),
      decorateCommunityItems(songRows.results || []),
      decorateCommunityItems(reviewRows.results || []),
      Promise.resolve(listRows.results || []),
    ]);
    const trendingSongs = trendingDecorated.map((entry) => ({
      ...entry, title: entry.itemTitle, slug: entry.itemKey,
      artist_name: entry.artistName, listens: entry.listens,
    }));
    const newLists = await Promise.all(rawLists.map(async (list) => {
      const entries = await env.DB.prepare(
        "SELECT li.*,m.source AS ref_source,m.external_id FROM list_items li " +
        "LEFT JOIN music_refs m ON m.ref_key=li.item_ref " +
        "WHERE li.list_id=? ORDER BY li.position LIMIT 4"
      ).bind(list.id).all();
      const covers = await decorateCommunityItems(entries.results || []);
      return { ...list, covers: covers.map((entry) => ({ image: entry.image, title: entry.itemTitle })) };
    }));
    const popularItems = items.map((entry) => ({
      ...entry, title: entry.itemTitle, slug: entry.itemKey,
      image: entry.image, url: entry.itemUrl,
    }));
    return page("popular", {
      title: "Popular this week", items: popularItems, trendingSongs,
      newReviews, newLists,
    }, 200, request, user);
  }

  if ((path === "/activity" || path === "/activity/") && method === "GET") {
    const result = await env.DB.prepare(
      "SELECT a.*,u.username,u.display_name,u.avatar," +
      "(SELECT r.rating FROM ratings r WHERE r.user_id=a.user_id AND r.item_type=a.item_type " +
      "AND ((a.item_ref IS NOT NULL AND r.item_ref=a.item_ref) OR (a.item_ref IS NULL AND r.item_id=a.item_id)) " +
      "ORDER BY r.updated_at DESC LIMIT 1) AS rating,t.username AS member_username,t.display_name AS member_display_name " +
      "FROM activity a JOIN users u ON u.id=a.user_id " +
      "LEFT JOIN users t ON t.id=a.item_id AND a.item_type='member' " +
      "ORDER BY a.created_at DESC,a.id DESC LIMIT 60"
    ).all();
    const rows = await decorateCommunityItems(result.results || []);
    return page("activity", { title: "Activity", rows, page: 1 }, 200, request, user);
  }

  if ((path === "/settings" || path === "/settings/") && method === "GET") {
    if (!user) return authRedirect("/settings");
    const [favArtistRaw, favAlbumRaw, favSongRaw] = await Promise.all([
      user.favorite_artist_ref ? env.DB.prepare("SELECT source,external_id FROM music_refs WHERE ref_key=?").bind(user.favorite_artist_ref).first() : null,
      user.favorite_album_ref ? env.DB.prepare("SELECT source,external_id FROM music_refs WHERE ref_key=?").bind(user.favorite_album_ref).first() : null,
      user.favorite_song_ref ? env.DB.prepare("SELECT source,external_id FROM music_refs WHERE ref_key=?").bind(user.favorite_song_ref).first() : null,
    ]);
    const lookupFavorite = async (kind, row) => {
      if (!row) return null;
      try {
        const item = await fetchDetail(kind, row.source === "itunes_upc" ? "upc" : row.source, row.external_id);
        if (!item) return null;
        return kind === "artist"
          ? { slug: item.externalId, name: item.title, picture: item.image }
          : kind === "album"
            ? { slug: item.externalId, title: item.title, cover: item.image }
            : { slug: item.externalId, title: item.title };
      } catch (error) {
        console.error("FIELDER favorite metadata unavailable", error?.message || error);
        return null;
      }
    };
    const [favArtist, favAlbum, favSong] = await Promise.all([
      lookupFavorite("artist", favArtistRaw),
      lookupFavorite("album", favAlbumRaw),
      lookupFavorite("song", favSongRaw),
    ]);
    return page("settings", {
      title: "Settings", error: null, ok: url.searchParams.get("saved") === "1",
      favArtist, favAlbum, favSong,
    }, 200, request, user);
  }

  if (path === "/settings" && method === "POST") {
    if (!user) return authRedirect("/settings");
    const body = await parseBody(request);
    const email = String(body.email || "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return page("settings", { title: "Settings", error: "Enter a valid email address.", ok: false, favArtist: null, favAlbum: null, favSong: null }, 400, request, user);
    }
    const duplicate = await env.DB.prepare("SELECT id FROM users WHERE email=? COLLATE NOCASE AND id<>? LIMIT 1").bind(email, user.id).first();
    if (duplicate) {
      return page("settings", { title: "Settings", error: "That email address is already in use.", ok: false, favArtist: null, favAlbum: null, favSong: null }, 409, request, user);
    }
    const websiteValue = String(body.website || "").trim();
    let website = null;
    if (websiteValue) {
      try {
        const parsed = new URL(websiteValue);
        if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("scheme");
        website = parsed.toString();
      } catch {
        return page("settings", { title: "Settings", error: "Enter a valid website URL beginning with https://.", ok: false, favArtist: null, favAlbum: null, favSong: null }, 400, request, user);
      }
    }
    await env.DB.prepare(
      "UPDATE users SET display_name=?,pronoun=?,email=?,location=?,website=?,bio=?,is_private=? WHERE id=?"
    ).bind(
      String(body.display_name || "").trim().slice(0, 80) || null,
      String(body.pronoun || "").trim().slice(0, 40) || null,
      email,
      String(body.location || "").trim().slice(0, 100) || null,
      website,
      String(body.bio || "").trim().slice(0, 1000) || null,
      body.is_private ? 1 : 0,
      user.id
    ).run();
    return redirect("/settings?saved=1");
  }

  if (path === "/settings/password" && method === "POST") {
    if (!user) return authRedirect("/settings");
    const body = await parseBody(request);
    const current = String(body.current || "");
    const nextPassword = String(body.password || "");
    const confirm = String(body.password2 || "");
    if (!verifyPassword(current, user.password_hash)) {
      return page("settings", { title: "Settings", error: "Your current password is incorrect.", ok: false, favArtist: null, favAlbum: null, favSong: null }, 400, request, user);
    }
    if (nextPassword.length < 8 || nextPassword !== confirm) {
      return page("settings", { title: "Settings", error: "The new passwords must match and contain at least 8 characters.", ok: false, favArtist: null, favAlbum: null, favSong: null }, 400, request, user);
    }
    await env.DB.prepare("UPDATE users SET password_hash=? WHERE id=?").bind(passwordHash(nextPassword), user.id).run();
    return redirect("/settings?saved=1");
  }

  if (path === "/settings/avatar" && method === "POST") {
    if (!user) return authRedirect("/settings");
    const body = await parseBody(request);
    const value = String(body.avatar || "").trim();
    const avatar = value ? safeArtwork(value) : null;
    if (value && !avatar) {
      return page("settings", { title: "Settings", error: "Avatar must be a valid HTTPS image URL.", ok: false, favArtist: null, favAlbum: null, favSong: null }, 400, request, user);
    }
    await env.DB.prepare("UPDATE users SET avatar=? WHERE id=?").bind(avatar, user.id).run();
    return redirect("/settings?saved=1");
  }

  if (path === "/about" && method === "GET") {
    const siteStats = await getStats(env.DB);
    return page("about", { title: "About FIELDER", siteStats }, 200, request, user);
  }
  if (path === "/apps" && method === "GET") return page("apps", { title: "FIELDER apps" }, 200, request, user);
  if (path === "/news" && method === "GET") return page("news", { title: "FIELDER news" }, 200, request, user);
  if ((path === "/api/docs" || path === "/api" || path === "/api-docs") && method === "GET") {
    if (path !== "/api/docs") return redirect("/api/docs");
    return page("api-docs", { title: "FIELDER API" }, 200, request, user);
  }
  if ((path === "/genres" || path === "/genres/") && method === "GET") {
    return page("genres", { title: "Genres", rows: [], counts: new Map() }, 200, request, user);
  }
  const genreMatch = path.match(/^\/genre\/([^/]+)$/);
  if (genreMatch && method === "GET") {
    return redirect("/search?q=" + encodeURIComponent(decodeURIComponent(genreMatch[1])));
  }
  if (path === "/stats" && method === "GET") return redirect(user ? "/member/" + encodeURIComponent(user.username) : "/");
  if ((path === "/import" || path === "/log") && method === "GET") return redirect(path === "/log" ? "/diary" : "/search");
  if (path === "/admin" && method === "GET") return redirect(user?.is_admin ? "/member/" + encodeURIComponent(user.username) : "/");
  if (path === "/charts" && method === "GET") return redirect("/popular");
  if (["/albums/popular", "/songs/popular", "/artists/popular", "/albums/top-rated", "/songs/top-rated", "/artists/top-rated"].includes(path) && method === "GET") {
    return redirect(path.startsWith("/albums") ? "/albums" : path.startsWith("/songs") ? "/songs" : "/artists");
  }
  if (path.startsWith("/reviews/popular") && method === "GET") return redirect("/reviews");

  const listEditMatch = path.match(/^\/([^/]+)\/list\/([^/]+)\/edit$/);
  const listMatch = path.match(/^\/([^/]+)\/list\/([^/]+)$/);
  if ((listEditMatch || listMatch) && method === "GET") {
    const match = listEditMatch || listMatch;
    const list = await env.DB.prepare(
      "SELECT l.*,u.username,u.display_name FROM lists l JOIN users u ON u.id=l.user_id " +
      "WHERE u.username=? COLLATE NOCASE AND l.slug=? LIMIT 1"
    ).bind(decodeURIComponent(match[1]), decodeURIComponent(match[2])).first();
    if (!list || (list.is_private && user?.id !== list.user_id)) {
      return page("error", { title: "List not found", code: 404, message: "That list could not be found." }, 404, request, user);
    }
    const isOwner = user?.id === list.user_id;
    if (listEditMatch && !isOwner) return authRedirect(path);
    const result = await env.DB.prepare(
      "SELECT li.*,m.source AS ref_source,m.external_id FROM list_items li " +
      "LEFT JOIN music_refs m ON m.ref_key=li.item_ref WHERE li.list_id=? ORDER BY li.position,li.rowid LIMIT 30"
    ).bind(list.id).all();
    const items = await decorateCommunityItems(result.results || []);
    if (listEditMatch) {
      return page("worker-list-edit", { title: "Edit " + list.title, list, items }, 200, request, user);
    }
    const [likeCount, liked] = await Promise.all([
      env.DB.prepare("SELECT COUNT(*) AS n FROM likes WHERE target_type='list' AND target_id=?").bind(list.id).first(),
      user ? env.DB.prepare("SELECT 1 AS found FROM likes WHERE user_id=? AND target_type='list' AND target_id=?").bind(user.id, list.id).first() : null,
    ]);
    return page("worker-list", {
      title: list.title, list, items, isOwner,
      likeCount: likeCount?.n || 0, liked: !!liked,
    }, 200, request, user);
  }

  if (listEditMatch && method === "POST") {
    if (!user) return authRedirect(path);
    const list = await env.DB.prepare(
      "SELECT l.* FROM lists l JOIN users u ON u.id=l.user_id WHERE u.username=? COLLATE NOCASE AND l.slug=? AND l.user_id=? LIMIT 1"
    ).bind(decodeURIComponent(listEditMatch[1]), decodeURIComponent(listEditMatch[2]), user.id).first();
    if (!list) return page("error", { title: "List not found", code: 404, message: "That list could not be found." }, 404, request, user);
    const body = await parseBody(request);
    const title = String(body.title || list.title).trim().slice(0, 120);
    if (!title) return page("worker-list-edit", { title: "Edit list", list, items: [], error: "Enter a title." }, 400, request, user);
    const tags = String(body.tags || "").trim().slice(0, 200) || null;
    await env.DB.prepare(
      "UPDATE lists SET title=?,description=?,is_private=?,is_ranked=?,tags=?,updated_at=datetime('now') WHERE id=?"
    ).bind(title, String(body.description || "").trim().slice(0, 1000) || null,
      body.is_private ? 1 : 0, body.is_ranked ? 1 : 0, tags, list.id).run();
    return redirect("/" + encodeURIComponent(user.username) + "/list/" + encodeURIComponent(list.slug) + "/");
  }

  const listDeleteMatch = path.match(/^\/([^/]+)\/list\/([^/]+)\/delete$/);
  if (listDeleteMatch && method === "POST") {
    if (!user) return authRedirect(path);
    const list = await env.DB.prepare(
      "SELECT id FROM lists WHERE user_id=? AND slug=? AND EXISTS " +
      "(SELECT 1 FROM users WHERE users.id=lists.user_id AND users.username=? COLLATE NOCASE)"
    ).bind(user.id, decodeURIComponent(listDeleteMatch[2]), decodeURIComponent(listDeleteMatch[1])).first();
    if (!list) return response("List not found.", 404, { "Content-Type": "text/plain; charset=utf-8" });
    await env.DB.prepare("DELETE FROM likes WHERE target_type='list' AND target_id=?").bind(list.id).run();
    await env.DB.prepare("DELETE FROM lists WHERE id=? AND user_id=?").bind(list.id, user.id).run();
    return redirect("/member/" + encodeURIComponent(user.username) + "/?tab=lists");
  }

  const listItemMatch = path.match(/^\/([^/]+)\/list\/([^/]+)\/(remove|reorder)$/);
  if (listItemMatch && method === "POST") {
    if (!user) return authRedirect(path);
    const list = await env.DB.prepare(
      "SELECT l.id FROM lists l JOIN users u ON u.id=l.user_id " +
      "WHERE l.user_id=? AND u.username=? COLLATE NOCASE AND l.slug=? LIMIT 1"
    ).bind(user.id, decodeURIComponent(listItemMatch[1]), decodeURIComponent(listItemMatch[2])).first();
    if (!list) return response("List not found.", 404, { "Content-Type": "text/plain; charset=utf-8" });
    const body = await parseBody(request);
    const key = String(body.item_key || "");
    const legacy = key.match(/^legacy:(song|album|artist):(\d+)$/);
    const item = legacy
      ? { item_type: legacy[1], item_id: Number(legacy[2]), item_ref: null }
      : { item_type: "", item_id: null, item_ref: key };
    if (!legacy && !/^((song|album|artist):[a-z0-9_]+:.+)$/i.test(key)) {
      return response("Invalid list item.", 400, { "Content-Type": "text/plain; charset=utf-8" });
    }
    const whereItem = legacy
      ? { sql: "item_type=? AND item_id=? AND item_ref IS NULL", values: [item.item_type, item.item_id] }
      : { sql: "item_ref=?", values: [item.item_ref] };
    if (listItemMatch[3] === "remove") {
      await env.DB.prepare("DELETE FROM list_items WHERE list_id=? AND " + whereItem.sql)
        .bind(list.id, ...whereItem.values).run();
      await env.DB.prepare("UPDATE lists SET updated_at=datetime('now') WHERE id=?").bind(list.id).run();
      return redirect("/" + encodeURIComponent(user.username) + "/list/" + encodeURIComponent(listItemMatch[2]) + "/edit");
    }
    const result = await env.DB.prepare(
      "SELECT item_type,item_id,item_ref,position FROM list_items WHERE list_id=? ORDER BY position,rowid"
    ).bind(list.id).all();
    const items = result.results || [];
    const index = items.findIndex((entry) => legacy
      ? entry.item_type === item.item_type && entry.item_id === item.item_id && !entry.item_ref
      : entry.item_ref === item.item_ref);
    const direction = body.direction === "up" ? -1 : body.direction === "down" ? 1 : 0;
    const other = index + direction;
    if (index >= 0 && direction && other >= 0 && other < items.length) {
      const current = items[index], adjacent = items[other];
      const updatePosition = async (entry, position) => {
        if (entry.item_ref) {
          await env.DB.prepare("UPDATE list_items SET position=? WHERE list_id=? AND item_ref=?")
            .bind(position, list.id, entry.item_ref).run();
        } else {
          await env.DB.prepare("UPDATE list_items SET position=? WHERE list_id=? AND item_type=? AND item_id=? AND item_ref IS NULL")
            .bind(position, list.id, entry.item_type, entry.item_id).run();
        }
      };
      await updatePosition(current, adjacent.position);
      await updatePosition(adjacent, current.position);
      await env.DB.prepare("UPDATE lists SET updated_at=datetime('now') WHERE id=?").bind(list.id).run();
    }
    return redirect("/" + encodeURIComponent(user.username) + "/list/" + encodeURIComponent(listItemMatch[2]) + "/edit");
  }

  const diaryUserMatch = path.match(/^\/diary\/([^/]+)$/);
  if (diaryUserMatch && method === "GET") {
    const member = await env.DB.prepare("SELECT id,username,display_name,is_private FROM users WHERE username=? COLLATE NOCASE")
      .bind(decodeURIComponent(diaryUserMatch[1])).first();
    if (!member || (member.is_private && user?.id !== member.id)) {
      return page("error", { title: "Diary not found", code: 404, message: "That listening diary could not be found." }, 404, request, user);
    }
    const isOwner = user?.id === member.id;
    const entriesResult = await env.DB.prepare(
      "SELECT d.*,u.username,u.display_name FROM diary d JOIN users u ON u.id=d.user_id " +
      "WHERE d.user_id=? " + (isOwner ? "" : "AND d.is_private=0 ") +
      "ORDER BY d.listened_on DESC,d.id DESC LIMIT 30"
    ).bind(member.id).all();
    const entries = await decorateCommunityItems(entriesResult.results || []);
    return page("worker-diary", {
      title: (member.display_name || member.username) + "'s listening diary",
      pageTitle: (member.display_name || member.username) + "'s listening diary",
      entries, isOwner,
    }, 200, request, user);
  }

  if (path === "/diary" && method === "GET") {
    const entriesResult = await env.DB.prepare(
      "SELECT d.*,u.username,u.display_name FROM diary d JOIN users u ON u.id=d.user_id " +
      "WHERE d.is_private=0 ORDER BY d.listened_on DESC,d.id DESC LIMIT 30"
    ).all();
    const entries = await decorateCommunityItems(entriesResult.results || []);
    return page("worker-diary", {
      title: "Listening diary", pageTitle: "Listening diary", entries, isOwner: false,
    }, 200, request, user);
  }

  const watchlistMatch = path.match(/^\/watchlist\/([^/]+)$/);
  if (watchlistMatch && method === "GET") {
    const member = await env.DB.prepare("SELECT id,username,display_name,is_private FROM users WHERE username=? COLLATE NOCASE")
      .bind(decodeURIComponent(watchlistMatch[1])).first();
    if (!member || (member.is_private && user?.id !== member.id)) {
      return page("error", { title: "Watchlist not found", code: 404, message: "That want-to-listen list could not be found." }, 404, request, user);
    }
    const isOwner = user?.id === member.id;
    const itemsResult = await env.DB.prepare(
      "SELECT w.*,m.source AS ref_source,m.external_id FROM watchlist w " +
      "LEFT JOIN music_refs m ON m.ref_key=w.item_ref WHERE w.user_id=? ORDER BY w.created_at DESC LIMIT 30"
    ).bind(member.id).all();
    const items = await decorateCommunityItems(itemsResult.results || []);
    return page("worker-watchlist", {
      title: (member.display_name || member.username) + "'s want-to-listen",
      pageTitle: (member.display_name || member.username) + "'s want-to-listen",
      items, isOwner,
    }, 200, request, user);
  }

  const diaryDeleteMatch = path.match(/^\/diary\/(\d+)\/delete$/);
  if (diaryDeleteMatch && method === "POST") {
    if (!user) return authRedirect(path);
    const entry = await env.DB.prepare("SELECT id FROM diary WHERE id=? AND user_id=?")
      .bind(Number(diaryDeleteMatch[1]), user.id).first();
    if (!entry) return response("Diary entry not found.", 404, { "Content-Type": "text/plain; charset=utf-8" });
    await env.DB.prepare("DELETE FROM diary WHERE id=? AND user_id=?").bind(entry.id, user.id).run();
    return redirect("/diary/" + encodeURIComponent(user.username));
  }

  const memberReviewMatch = path.match(/^\/([^/]+)\/review\/(\d+)$/);
  if (memberReviewMatch && method === "GET") {
    const review = await env.DB.prepare(
      "SELECT r.*,u.username,u.display_name,u.avatar FROM reviews r JOIN users u ON u.id=r.user_id " +
      "WHERE u.username=? COLLATE NOCASE AND r.id=? LIMIT 1"
    ).bind(decodeURIComponent(memberReviewMatch[1]), Number(memberReviewMatch[2])).first();
    if (!review || (review.is_private && user?.id !== review.user_id)) {
      return page("error", { title: "Review not found", code: 404, message: "That review could not be found." }, 404, request, user);
    }
    const parsed = review.item_ref ? readRef(review.item_type, review.item_ref) : null;
    let item = null;
    if (parsed) {
      try { item = await fetchDetail(review.item_type, parsed.source, parsed.externalId); }
      catch (error) { console.error("FIELDER review item metadata unavailable", error?.message || error); }
    }
    const [commentRows, likes, liked] = await Promise.all([
      env.DB.prepare(
        "SELECT c.id,c.body,c.created_at,u.username,u.display_name,u.avatar FROM comments c " +
        "JOIN users u ON u.id=c.user_id WHERE c.review_id=? ORDER BY c.created_at ASC"
      ).bind(review.id).all(),
      env.DB.prepare("SELECT COUNT(*) AS n FROM likes WHERE target_type='review' AND target_id=?").bind(review.id).first(),
      user ? env.DB.prepare("SELECT 1 AS found FROM likes WHERE user_id=? AND target_type='review' AND target_id=?").bind(user.id, review.id).first() : null,
    ]);
    const sourceUrl = item ? "/catalog/" + review.item_type + "/" + parsed.source + "/" + encodeURIComponent(parsed.externalId) : null;
    return page("worker-review", {
      title: "Review by " + (review.display_name || review.username),
      review, item, itemUrl: sourceUrl,
      comments: commentRows.results || [],
      likeCount: likes?.n || 0,
      liked: !!liked,
    }, 200, request, user);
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
      favorites: await favoritesFor(env.DB, member),
      reviews: await decorateCommunityItems(recentReviews.results || []),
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