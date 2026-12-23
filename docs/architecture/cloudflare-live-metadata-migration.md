# FIELDER: Cloudflare + live music metadata migration

Status: **in progress — community-only D1 staging dataset populated; application runtime not yet ported or deployed**
Base: `fielder-live-catalog` (the version with the three-note logo)
Working branch: `migration/cloudflare-live-metadata`

The original UI, live branch, and production data have not been edited. This branch now contains the D1 community schema, a read-only SQLite exporter, and migration tests. A separate FIELDER-only D1 staging database has been populated and verified; no Worker, Pages project, custom domain, DNS record, or production binding has been created.

## Non-negotiable product requirements

1. FIELDER remains a music diary and social rating site. Preserve the current Letterboxd-style layout, navigation, typography, colors, logo, and all working social features.
2. **There is no listening or playback feature.** Do not add an audio element, player, play button, preview, stream URL, audio proxy, or a route that returns audio. Do not expose provider fields such as `previewUrl`, `audioUrl`, `streamUrl`, or `playbackUrl`.
3. Search and detail pages fetch music metadata from approved providers on demand. Search results are transient and must not be bulk-imported or saved as a local music catalog.
4. Persist community data: users, sessions, ratings, reviews, comments, likes, diary entries, watchlists, lists, list items, and activity.
5. For a music item that a user interacts with, store only the minimum stable identity needed to attach community data: item type, provider/source, and provider's external ID. Do not persist the item's title, artist biography, tracklist, artwork, lyrics, audio, or other catalog metadata in the community database.
6. Never overwrite or deploy to `main`, `cloudflare-port`, `fielder-live-catalog`, Denvique Pages, or either e7mynafsak project as part of this migration.

## What the current branch does

- `app/lib/music-providers.js` already searches Apple iTunes, MusicBrainz, and Audius. Search results are cached in bounded process memory for short periods, and the module states that it does not request or expose audio streams.
- Both `app/routes/catalog.js` and `app/routes/external-catalog.js` currently resolve external results through `ExternalCatalog.ensureExternalItem` or the `ensureArtist`, `ensureAlbum`, and `ensureSong` helpers. Those functions write titles, artwork URLs, artist/album rows, and album tracklists into the local SQLite catalog. All external-result paths must be changed to fetch transient provider metadata without catalog writes.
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

## Verified staging checkpoint — 2026-12-23

### Local backup and baseline

- Read-only SQLite snapshot: `~/Fielder-Migration-Backups/fielder-pre-cloudflare-20261223-023934.db`.
- Source size: 37,212,160 bytes. SQLite `integrity_check`: `ok`.
- The snapshot was compared row-by-row against every ordinary source table; each row and column matched. The backup file has a different byte-level hash from the source because SQLite's backup API normalized its file layout.
- Source community counts: users 18; follows 80; sessions 13; lists 64; ratings 1,434; reviews 189; comments 246; likes 826; diary 497; watchlist 18; list_items 795; activity 2,202. Total: 6,382 rows.

### Cloudflare D1 community preview

- Created a dedicated D1 database: `fielder-community-preview`.
- Database ID: `448731fb-f02f-441b-9093-6920fbc372fc`.
- Region: `EEUR`.
- Applied `migrations/d1/0001_community_identity.sql`, then imported the private export generated by `scripts/cloudflare/export-community.py`.
- D1 contains 14 application tables: the 12 community tables, `music_refs`, and `schema_migrations`. It contains no songs, albums, artists, artwork, tracklists, lyrics, audio, or local-catalog tables.
- Imported 6,382 community rows plus 605 deterministic `music_refs`; the database is approximately 1.18 MB.
- Exported the populated D1 database back to a private local SQL snapshot and compared every original community column row-by-row with the source snapshot. All 12 community tables match exactly. The exported D1 snapshot has zero foreign-key violations.
- Local D1 export: `~/Fielder-Migration-Backups/fielder-community-preview-cloudflare.sql`. Keep this and the generated import SQL private; neither is committed to Git.
- The Wrangler inventory summary briefly reported stale `num_tables=0` metadata. Direct D1 Studio inspection and a full remote export confirmed the 14 tables and the imported records.

### Deterministic identity mapping and preserved legacy links

- Exactly 605 unique `artist:musicbrainz:<MBID>` references were imported. Only one-to-one MusicBrainz artist mappings were accepted. Two ambiguous legacy artist mappings were excluded.
- No confirmed song or album provider IDs were available in the source `external_ids` table. No title-based or fuzzy matching was attempted.
- The export report counts unresolved distinct community-linked legacy IDs, including user favorites: 1,250 albums, 772 songs, and 14 artists.
- All original numeric `item_id` values and favorite ID fields remain intact in D1. Rows with no trusted provider ID have a null `item_ref` and remain explicitly unresolved, not silently remapped.
- The D1 schema permits future external-only community rows with a null legacy `item_id` and a stable `item_ref`; local tests verified uniqueness and reference constraints.

### What is not finished yet

This is a verified **data staging milestone**, not a deployed FIELDER application. The existing application has not yet been converted to use this D1 database:

- Route handlers and `app/lib/data.js` currently expect synchronous `better-sqlite3` calls. They must be refactored to D1's asynchronous prepared-statement API throughout the application.
- External detail routes still call catalog-upsert helpers and detail templates still expect locally stored song/album/artist rows. They must be changed to fetch provider metadata on demand and use `item_ref` for community actions without saving metadata.
- The local filesystem, image paths, `multer`, `puppeteer`, and `@sparticuz/chromium` assumptions still need a runtime audit and replacement where needed.
- The complete authentication, profile, ratings, reviews, diary, list, feed, and visual-regression suite must pass against a Worker preview before any production switch.
- No Worker has been deployed and this D1 database is not bound to an application. No FIELDER Pages project, custom domain, DNS route, or production binding was created.

## Protected Cloudflare resources

- Existing D1 database `main` (`b232c0a9-cb61-4acb-bf97-3b1720485f63`) was left untouched.
- Existing Worker `tiny-tooth-4734` was left untouched.
- Existing Pages projects `denvique-website`, `e7mynafsak`, and `e7mynafsak-1` were left untouched.
- Git branches `main`, `cloudflare-port`, and `fielder-live-catalog` were not modified or deployed.
- The live FIELDER UI/logo and all unrelated projects remain unchanged.

The next implementation gate is the full async D1 application port plus the live-metadata boundary. Do not attach the preview database to a Worker until that code and its regression tests are ready. Do not configure the production domain or delete any legacy catalog data until old community links have deterministic replacements and a separately reviewed cutover plan.