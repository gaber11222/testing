# FIELDER: Cloudflare + live music metadata migration

Status: **proposal / implementation gate**
Base: `fielder-live-catalog` (the version with the three-note logo)
Working branch: `migration/cloudflare-live-metadata`

This document is a safe migration plan. It deliberately does not change the current UI, production branch, database, or Cloudflare resources.

## Non-negotiable product requirements

1. FIELDER remains a music diary and social rating site. Preserve the current Letterboxd-style layout, navigation, typography, colors, logo, and all working social features.
2. **There is no listening or playback feature.** Do not add an audio element, player, play button, preview, stream URL, audio proxy, or a route that returns audio. Do not expose provider fields such as `previewUrl`, `audioUrl`, `streamUrl`, or `playbackUrl`.
3. Search and detail pages fetch music metadata from approved providers on demand. Search results are transient and must not be bulk-imported or saved as a local music catalog.
4. Persist community data: users, sessions, ratings, reviews, comments, likes, diary entries, watchlists, lists, list items, and activity.
5. For a music item that a user interacts with, store only the minimum stable identity needed to attach community data: item type, provider/source, and provider's external ID. Do not persist the item's title, artist biography, tracklist, artwork, lyrics, audio, or other catalog metadata in the community database.
6. Never overwrite or deploy to `main`, `cloudflare-port`, `fielder-live-catalog`, Denvique Pages, or either e7mynafsak project as part of this migration.

## What the current branch does

- `app/lib/music-providers.js` already searches Apple iTunes, MusicBrainz, and Audius. Search results are cached in bounded process memory for short periods, and the module states that it does not request or expose audio streams.
- `app/routes/external-catalog.js` currently resolves an external result by calling `ensureArtist`, `ensureAlbum`, and `ensureSong`. Those functions write titles, artwork URLs, artist/album rows, and album tracklists into the local SQLite catalog. This must be removed from the external-result path.
- `app/lib/external-catalog.js` is another ingestion path: its `ensureArtist`, `ensureAlbum`, and `ensureSong` helpers insert or update catalog records. Do not use these functions for on-demand browsing.
- The current community tables refer to numeric local catalog IDs through `item_type + item_id`. Ratings, reviews, diary, watchlist, list items, and activity therefore cannot safely switch to external-only records by simply removing the inserts.
- `better-sqlite3` is synchronous and native. It cannot be carried over unchanged to the Workers runtime. The app also has local filesystem and Puppeteer/Chromium assumptions that need explicit review before deployment.

## Target architecture

### Application runtime

Use an isolated **Cloudflare Worker** for FIELDER, with Workers Static Assets for the existing CSS, JavaScript, and static images. Keep the current Express/EJS presentation initially if the compatibility test passes; Cloudflare documents an Express-on-Workers path using Node.js compatibility and D1:
- https://developers.cloudflare.com/workers/tutorials/deploy-an-express-app/
- https://developers.cloudflare.com/workers/runtime-apis/nodejs/

Do not assume that Node compatibility makes every Node package or filesystem behavior available. Cloudflare documents that native Node modules and runtime filesystem writes do not run on Workers. Remove or replace incompatible dependencies and test the actual build/runtime before deploying.

### Community database

Use **Cloudflare D1** for the relational community data. The application has cross-user queries, feeds, ratings, reviews, lists, comments, and diary data; D1's managed relational model, SQL migrations, export/import, and query tooling fit this workload better than a single global Durable Object.

Keep this database free of a preloaded music catalog. The proposed identity table contains identifiers only:

```sql
CREATE TABLE music_refs (
  ref_key TEXT PRIMARY KEY,       -- e.g. "song:itunes:123456"
  item_type TEXT NOT NULL CHECK (item_type IN ('song','album','artist')),
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (item_type, source, external_id)
);
```

Community relations should gain a nullable `item_ref` reference to `music_refs(ref_key)`. Keep the existing numeric `item_id` path during compatibility and migration. Use partial unique indexes for new rows keyed by `item_ref`; rebuild affected tables only through an explicit, tested migration so the current unique constraints and existing user data are not damaged.

For old catalog items, use the existing `external_ids` registry to map them to stable source IDs. Where no reliable source identity exists, retain the original community rows and report them as unresolved. Do not guess matches from title alone, and do not drop old catalog tables until the mapping and preservation checks pass.

### Live metadata flow

- Search calls approved providers directly; returned items stay transient.
- Detail pages call the provider's lookup endpoint and render the existing page layout with a normalized in-memory view model.
- Tracklists and artist discographies are fetched only when that page is requested; do not insert them as song/album rows.
- Artwork is referenced from the provider's permitted image URL. Do not download or mirror catalog posters into the app.
- Cache only transient provider responses, with bounded size and provider-appropriate TTL/rate limits. Do not put the response body or normalized music metadata into D1.
- On a community action, create/resolve the minimal `music_refs` identifier and write the user's rating/review/diary/list relation against `item_ref`.
- Provider failure should produce a clear unavailable state or a deliberately bounded cache fallback. It must not silently create a placeholder catalog row.

### Provider constraints

Keep the existing MusicBrainz rate limit (at most one request per second per application/IP) and User-Agent identification. Review each provider's current terms and API policies before enabling it in production. Do not add scraping or rely on unapproved endpoints. Keep provider-specific IDs distinct; only merge identities when a strong identifier such as MusicBrainz MBID or ISRC establishes the match.

## Required migration sequence

### Gate 0 — backup and baseline
- Export the existing SQLite database and record its checksum and byte size.
- Record row counts for users, ratings, reviews, comments, likes, diary, watchlist, lists, list_items, activity, songs, albums, artists, and external_ids.
- Record how many community-linked catalog items have a usable external ID and how many do not.
- Save the original branch commit and the exact existing Cloudflare resource inventory.
- No write to the production database or existing Cloudflare project during this gate.

### Gate 1 — refactor the music boundary
- Introduce a provider-independent normalized metadata interface.
- Change external detail resolution to return metadata without inserting into `songs`, `albums`, `artists`, `song_artists`, or `album_artists`.
- Make search, browse, album tracklists, and artist discography reads on-demand.
- Add tests asserting that search and detail-page requests do not change catalog-table row counts.
- Keep legacy local catalog pages working during the transition.

### Gate 2 — add external community identity
- Add `music_refs` and `item_ref` support with a forward-compatible database migration.
- Implement stable reference parsing/validation for `item_type:source:external_id`.
- Update rate, review, diary, watchlist, list, activity, feed, and profile code to support both legacy numeric IDs and external references.
- Preserve comments, privacy flags, created/updated timestamps, ratings, notes, list positions, and likes exactly.
- Do not remove the legacy `item_id` path yet.

### Gate 3 — migrate and verify existing community links
- Map only deterministic matches from `external_ids` (and a reviewed crosswalk for strong identifiers).
- Keep ambiguous/unmatched rows untouched in the legacy path and produce a report; never auto-merge by fuzzy title.
- Compare pre- and post-migration row counts and per-user/per-type checksums or equivalent sampled integrity checks.
- Confirm a user can still open their ratings, reviews, diary, lists, and activity after migration.
- Keep a restorable database snapshot until the migration is accepted.

### Gate 4 — Cloudflare runtime port
- Replace synchronous `better-sqlite3` access with D1's asynchronous prepared-statement API. Do not build a fake synchronous adapter around D1.
- Convert affected route handlers and data helpers to async and use parameterized queries.
- Audit filesystem-dependent code, `multer`, `puppeteer`, and `@sparticuz/chromium`. Remove unused dependencies. If user-uploaded avatars must remain, move only those user-owned uploads to a dedicated R2 bucket; never copy music catalog artwork or audio to R2.
- Keep passwords, cookie/session signing secrets, and any provider keys in Worker secrets, never in Git.
- Add structured Worker logs and traces with sensitive data excluded.

### Gate 5 — isolated preview and release
- Create new FIELDER-only resources after the connected account's resource inventory can be read through an authorized Cloudflare action.
- Deploy the preview to a new Worker name and a workers.dev URL first. Do not bind the production custom domain yet.
- Run smoke and regression tests against the preview, inspect logs, and verify the no-audio rule.
- Only after acceptance, configure the FIELDER domain and route. Keep all unrelated projects untouched.

## Acceptance tests

### No music catalog persistence
- Search one song, album, and artist; verify zero inserts/updates in `songs`, `albums`, `artists`, `song_artists`, and `album_artists`.
- Open each external detail page and an album tracklist; verify the same zero-write condition.
- Verify a community action creates only a `music_refs` identity and the related community row; it stores no title, biography, cover URL, tracklist, lyrics, or audio data.

### No audio capability
- Search all templates, scripts, routes, and provider response normalizers for `<audio`, `<source`, `previewUrl`, `audioUrl`, `streamUrl`, `playbackUrl`, `new Audio(`, and `.play()`.
- Verify no play/listen/preview buttons are rendered and no audio endpoint exists.
- Verify provider payloads are normalized without audio or preview URLs.

### Community regression
- Authentication, sessions, ratings create/update/delete, review create/update/delete, comments, likes, watchlist, diary create/delete, list create/edit/add/remove/reorder, privacy, activity feed, and member profile pages.
- Duplicate external actions resolve to one identity per type/source/external ID.
- A provider outage does not erase or block access to existing community data.

### Visual preservation
- Compare screenshots for home, search, song, album, artist, member, reviews, diary, and lists against the current `fielder-live-catalog` baseline.
- No UI/design edits are in scope for the catalog/runtime migration.

## Current execution boundary

This branch contains the migration plan only. The Cloudflare connection identity and app-level permission setting were rechecked, but a prior Cloudflare resource request was explicitly declined by the host. That exact denied request must not be replayed or worked around. Until a fresh authorized resource-inventory action is available, do not create D1 databases, Workers, Pages projects, routes, DNS records, or custom-domain bindings.

No changes have been made to the live site, the source branch, the production database, or any Cloudflare resource.
