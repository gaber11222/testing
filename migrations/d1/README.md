# FIELDER Cloudflare D1 staging

This folder contains the first, data-only stage of the Cloudflare migration. It does **not** make the current Express application deployable to Workers.

## Contents

- `migrations/d1/0001_community_identity.sql`: D1 schema for community data and identifier-only `music_refs`.
- `scripts/cloudflare/export-community.py`: read-only SQLite exporter for the community tables. It deliberately excludes music catalog rows and metadata.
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

## Create and populate an isolated D1 preview

Only after confirming the Cloudflare account and that this is a new FIELDER-only staging database:

```sh
npx wrangler@latest d1 create fielder-community-preview

npx wrangler@latest d1 execute fielder-community-preview \
  --remote --file=migrations/d1/0001_community_identity.sql

npx wrangler@latest d1 execute fielder-community-preview \
  --remote --file=/absolute/path/outside/repo/fielder-community-private.sql

npx wrangler@latest d1 export fielder-community-preview \
  --remote --skip-confirmation \
  --output=/absolute/path/outside/repo/fielder-community-preview-backup.sql
```

Then compare the exported D1 tables against the SQLite source and run `PRAGMA foreign_key_check` on the exported snapshot. Do not point the production Worker or custom domain at this database at this stage.

## Mapping rules

- Only unique one-to-one MusicBrainz artist mappings are carried into `music_refs`.
- The current source does not have confirmed song or album external identities.
- No fuzzy/title-only matching is allowed.
- Legacy numeric `item_id` and favourite ID columns are retained. Unresolved references must remain unresolved until a reviewed deterministic crosswalk is available.
- No song/album/artist names, images, biographies, tracklists, lyrics, preview URLs or audio data belong in this D1 schema.

## Remaining application work

The runtime must still be ported from synchronous `better-sqlite3` to asynchronous D1 prepared statements. All route/data helpers, server rendering, sessions/authentication, catalog detail pages, and live metadata resolution need regression coverage before a Worker can be deployed. The present branch must stay isolated from the production branch until that work is complete.