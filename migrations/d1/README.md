# FIELDER Cloudflare D1 staging

This folder contains the data-only stage of the Cloudflare migration. It does **not** make the existing Express application deployable to Workers.

## Contents

- `migrations/d1/0001_community_identity.sql`: community-only D1 schema and identifier-only `music_refs`.
- `scripts/cloudflare/export-community.py`: read-only SQLite exporter. It excludes all local music catalog rows and metadata.
- `tests/cloudflare/test-community-export.py`: local regression test for the schema and export.

## Requirements

- Python 3 (standard library only).
- Wrangler 4.x authenticated to the intended Cloudflare account.
- A verified, read-only copy of the current FIELDER SQLite database.

## Back up first

Create a consistent SQLite backup with the SQLite backup API and verify it with `PRAGMA integrity_check`. Keep the backup outside this repository. Never use a live, changing WAL database file as an ad-hoc copy.

## Run locally

From the repository root:

```sh
python3 scripts/cloudflare/export-community.py \
  --db /absolute/path/to/fielder-backup.db \
  --out /absolute/path/outside/repo/fielder-community-private.sql \
  --report /absolute/path/outside/repo/fielder-community-report.json

python3 tests/cloudflare/test-community-export.py \
  --backup /absolute/path/to/fielder-backup.db
```

The SQL export contains sensitive account/community data (including password hashes, session tokens, email addresses and private activity). It must stay private, must not be committed, and should be deleted securely when no longer needed.

## Identity mapping policy

The exporter creates references only for music items already linked to community data:

- Artists: valid, one-to-one MusicBrainz MBIDs from the artist table.
- Albums: unique 12–14 digit UPC values. These resolve through Apple's iTunes lookup endpoint using the UPC. Album/track metadata is transient and is never inserted into D1.
- Songs: no confirmed provider ID overlaps the current community-linked song rows, so they keep their numeric legacy IDs and remain unresolved.
- Never match by title, artist name, fuzzy text, poster image, or search rank.
- Original numeric `item_id` and user favourite IDs remain in D1 alongside nullable `item_ref` values.
- D1 contains identifiers only. No song, album or artist names, images, biographies, tracklists, lyrics, preview URLs or audio data are stored.

## Create and populate an isolated D1 preview

Only after confirming the Cloudflare account and that this is a new FIELDER-only staging database:

```sh
npx wrangler@latest d1 create fielder-community-preview-v2

npx wrangler@latest d1 execute fielder-community-preview-v2 \
  --remote --file=migrations/d1/0001_community_identity.sql

npx wrangler@latest d1 execute fielder-community-preview-v2 \
  --remote --file=/absolute/path/outside/repo/fielder-community-private.sql

npx wrangler@latest d1 export fielder-community-preview-v2 \
  --remote --skip-confirmation \
  --output=/absolute/path/outside/repo/fielder-community-preview-backup.sql
```

Then compare the exported D1 tables against the SQLite source row-by-row and run `PRAGMA foreign_key_check` on the exported snapshot. Do not point a Worker or custom domain at this database until the application runtime and integration tests are ready.

## Current v2 checkpoint

The verified preview `fielder-community-preview-v2` contains 6,382 community rows and 1,431 identifier-only references: 1,250 album UPCs and 181 artist MBIDs. All 12 original community tables match the source snapshot row-by-row; the D1 export has zero foreign-key violations and no music catalog tables.

## Remaining application work

The runtime must still be ported from synchronous `better-sqlite3` to asynchronous D1 prepared statements. All route/data helpers, server rendering, sessions/authentication, catalog detail pages, and live metadata resolution need regression coverage before a Worker can be deployed. The present branch must stay isolated from the production branch until that work is complete.