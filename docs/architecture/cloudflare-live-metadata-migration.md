# FIELDER: Cloudflare + live music metadata migration

Status: **isolated public Worker preview deployed and smoke-tested; production domain remains unchanged**
Preview URL: https://fielder-preview.gaber112221122.workers.dev
Base: `fielder-live-catalog` (the version with the three-note logo)
Working branch: `migration/cloudflare-live-metadata`

The existing FIELDER UI and three-note logo are preserved. The new Worker preview runs independently on the dedicated community-only D1 staging database. The live production branch, production domain/DNS, existing Pages projects, unrelated Workers, and original SQLite source were not modified.

## Non-negotiable product requirements

1. FIELDER remains a music diary and social rating site. Preserve the current Letterboxd-style layout, navigation, typography, colors, logo, and all working social features.
2. **There is no listening or playback feature.** Do not add an audio element, player, play button, preview, stream URL, audio proxy, or a route that returns audio. Do not expose provider fields such as `previewUrl`, `audioUrl`, `streamUrl`, or `playbackUrl`.
3. Search and detail pages fetch music metadata from approved providers on demand. Search results are transient and must not be bulk-imported or saved as a local music catalog.
4. Persist community data: users, sessions, ratings, reviews, comments, likes, diary entries, watchlists, lists, list items, and activity.
5. For a music item that a user interacts with, store only the minimum stable identity needed to attach community data: item type, provider/source, and provider's external ID. Do not persist the item's title, artist biography, tracklist, artwork, lyrics, audio, or other catalog metadata in the community database.
6. Never overwrite or deploy to `main`, `cloudflare-port`, `fielder-live-catalog`, Denvique Pages, or either e7mynafsak project as part of this migration.

## What the current branch does

- `app/lib/music-providers.js` already searches Apple iTunes, MusicBrainz, and Audius. Search results are cached in bounded process memory for short periods, and the module states that it does not request or expose audio streams.
- The legacy Express application still contains local catalogue-upsert routes and helpers. The isolated Worker does not load or call those paths; it uses `app/worker-entry.mjs` and the provider-only `fetchDetail` boundary instead.
- The legacy `app/lib/external-catalog.js` helpers still exist for the untouched local app. They are not imported by the Worker and must not be used for on-demand browsing.
- Community records preserve their original numeric `item_id` values and gain stable `item_ref` links only where a deterministic provider identity exists. New external actions can use an identifier-only `music_refs` record.
- The production/local Express app still depends on synchronous native `better-sqlite3`. The Worker runtime uses D1 asynchronous prepared statements and does not import that local database layer.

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

### Gate 4 — Cloudflare runtime port (preview implementation completed)
- A separate native Fetch Worker entry point now uses D1 asynchronous prepared statements; it does not load Express, `better-sqlite3`, runtime EJS compilation, or the legacy SQLite catalogue.
- Existing EJS views are compiled ahead of time for Worker-safe rendering; Workers Static Assets serve the original CSS, JavaScript and image files.
- Authentication, session cookies, ratings, reviews, comments, likes, follows, favorites, diary, watchlist, list CRUD/items, profile and community feeds have Worker routes.
- Filesystem-dependent admin/import/upload tools are not ported. Avatar changes currently accept an HTTPS image URL; binary uploads are not implemented.
- Password hashes remain in the existing scrypt format. No API credentials or secrets were added to Git.

### Gate 5 — isolated preview and release
- Created the FIELDER-only D1 database `fielder-community-preview-v2`; the Worker binds only to this database and Workers Static Assets.
- Deployed Worker `fielder-preview` with `workers_dev: true` to https://fielder-preview.gaber112221122.workers.dev.
- The deployed version was smoke-tested through the public URL. Health, browse/search/detail, account pages, community pages, static assets, auth guards and no-audio checks passed.
- The production custom domain and DNS remain deliberately unbound. The preview is public and independent; do not switch the production domain until remaining feature/provider gaps are reviewed.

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

- The first staging database `fielder-community-preview` (ID `448731fb-f02f-441b-9093-6920fbc372fc`, region `EEUR`) was retained unchanged as the initial verified checkpoint.
- The improved canonical staging database is `fielder-community-preview-v2` (ID `f9f4ed88-b883-482c-8618-36c0301c0991`, region `WEUR`).
- Applied `migrations/d1/0001_community_identity.sql`, then imported the private export generated by `scripts/cloudflare/export-community.py`.
- D1 contains 14 application tables: the 12 community tables, `music_refs`, and `schema_migrations`. It contains no songs, albums, artists, artwork, tracklists, lyrics, audio, or local-catalog tables.
- Imported 6,382 community rows plus 1,431 deterministic `music_refs`; the v2 database is approximately 1.53 MB.
- Exported v2 back from Cloudflare to a private local SQL snapshot and compared every original community column row-by-row with the source snapshot. All 12 community tables match exactly. The exported D1 snapshot has zero foreign-key violations.
- Local v2 D1 export: `~/Fielder-Migration-Backups/fielder-community-preview-v2-cloudflare.sql`. The private input export and both D1 exports stay outside Git.

### Deterministic identity mapping and preserved legacy links

- 1,250 community-linked albums now use unique 12–14 digit UPC identifiers under `album:itunes_upc:<UPC>`. These resolve through Apple's iTunes lookup endpoint when the album page is requested; the album title, artwork and tracklist remain transient and are never stored in D1.
- 181 community-linked artists use one-to-one valid MusicBrainz MBIDs under `artist:musicbrainz:<MBID>`.
- 772 community-linked songs and 13 artists remain unresolved because no deterministic provider ID was available. Their original numeric legacy IDs are preserved. No title-based or fuzzy matching was attempted.
- All original numeric `item_id` values and favorite ID fields remain intact. Only rows with trusted external IDs receive `item_ref`.
- Local regression tests verify exact source-row preservation, identifier uniqueness, valid references, no music catalog tables, and uniqueness for future external-only ratings. A real Apple UPC lookup was tested: it returned transient album/track metadata with no playback/preview fields.

### Isolated Worker implementation checkpoint — 2026-12-23

A new, separate Cloudflare Worker entry point has now been built on this branch. It uses the native Workers Fetch API, D1 asynchronous prepared statements, existing provider adapters, and precompiled versions of the existing EJS views. It does not load Express, `better-sqlite3`, runtime EJS compilation, or the application's local SQLite catalog.

- Worker config: `wrangler.jsonc`, name `fielder-preview`, `workers_dev: true`, D1 binding `DB` to the v2 FIELDER preview database, and static assets from the existing `app/public` folder.
- Worker entry: `app/worker-entry.mjs`. It implements home, music browse/search, on-demand external detail lookup, sign-in/join/sign-out, rating, review, watchlist, favorites, diary, likes, comments, follows, list-item add, list creation, profile, public lists/reviews/activity, and asset delivery.
- New EJS views: `worker-detail.ejs`, `worker-search.ejs`, `worker-profile.ejs`, and `worker-list-new.ejs`. The existing shared header/footer are reused; the three-note logo and CSS remain unchanged.
- Build step: `npm run worker:build` compiles 60 existing/new EJS views into a Worker-safe module before deployment. The generated file is ignored by Git and rebuilt by the Worker scripts.
- Public deployment: `https://fielder-preview.gaber112221122.workers.dev`, Worker version `c67515fe-3245-4079-a4c8-4fae7fa856cf` at the latest deployment checkpoint. The only bindings are D1 `fielder-community-preview-v2` and Workers Static Assets.
- Public smoke tests passed through the deployed URL: health, home, songs/albums/artists browse, search, sign-in/join pages, public lists/reviews/activity, Apple UPC detail + transient tracklist, CSS/JS/favicon delivery, suggestion API, and unauthenticated write protection. All checked pages retained the three-note logo and showed no audio/playback capability.
- Authenticated synthetic-account checks passed for registration, session cookie, profile, settings, avatar URL, password change, rating, watchlist, diary, review, list creation, member search, list/profile display, follow, sign-out and sign-in. The temporary account was deleted; D1 user/rating/review/diary/activity/list counts returned to their original baselines.
- Local source regression tests still pass: all 12 community tables are row-identical to the source backup; foreign-key checks are clean; no catalogue tables are present.
- `wrangler deploy --dry-run --config wrangler.jsonc` bundles successfully with only the FIELDER v2 D1 database and the Workers Static Assets binding.
- Community summary pages do not fan out into provider lookup calls; they link to on-demand detail pages so provider rate limits do not stall the feed.

This is a **public isolated Worker preview**, not yet the production-domain cutover. The live production site and existing Cloudflare resources remain untouched.

### Remaining limitations after the preview URL

- Admin tools and history-import tools are not ported. The genres page is a lightweight search entry point, not a locally stored taxonomy.
- Avatar changes accept an HTTPS image URL; file uploads are not implemented in the Worker preview.
- Old music records with no deterministic external reference keep their legacy numeric IDs and remain unresolved. They are not auto-matched by title.
- MusicBrainz may reject some Worker-originated traffic; Apple iTunes search/UPC lookup is the verified metadata path for the public preview sample. Provider failures do not erase D1 community records.
- No production custom domain, DNS route, or binding has been configured. The preview must remain separate until these gaps and current provider terms/rate limits are reviewed for the production release.

## Protected Cloudflare resources

- Existing D1 database `main` (`b232c0a9-cb61-4acb-bf97-3b1720485f63`) was left untouched.
- Existing Worker `tiny-tooth-4734` was left untouched.
- Existing Pages projects `denvique-website`, `e7mynafsak`, and `e7mynafsak-1` were left untouched.
- Git branches `main`, `cloudflare-port`, and `fielder-live-catalog` were not modified or deployed.
- The live FIELDER UI/logo and all unrelated projects remain unchanged.

The next implementation gate is the full async D1 application port plus the live-metadata boundary. Do not attach the preview database to a Worker until that code and its regression tests are ready. Do not configure the production domain or delete any legacy catalog data until old community links have deterministic replacements and a separately reviewed cutover plan.