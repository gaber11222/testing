# FIELDER Worker preview

This is the isolated Cloudflare Worker runtime for FIELDER. It uses the existing three-note FIELDER design, on-demand music-provider metadata, and the dedicated community-only D1 database configured in `wrangler.jsonc`.

## Build the Worker views

The original EJS templates are compiled ahead of time because a Worker cannot run the EJS dynamic compiler at request time:

```sh
cd app
npm run worker:build
```

The generated file `app/lib/worker-templates.generated.js` is ignored by Git and recreated by the build script.

## Run a remote-binding preview locally

```sh
cd app
npm run worker:dev
```

Wrangler uses the remote FIELDER staging D1 binding and the local static assets. The live FIELDER site, its database, custom domain, and unrelated Cloudflare resources are not changed by this development command.

## Run smoke tests

In a second terminal, after Wrangler reports that it is ready:

```sh
cd /absolute/path/to/testing
BASE=http://127.0.0.1:8787 node scripts/cloudflare/worker-smoke-test.js
```

Use the port printed by Wrangler if it differs. The smoke tests check health, the three-note logo, browse/search/detail pages, CSS/JS/images, the absence of audio/playback controls, and authentication guards for community writes.

Authenticated community write flows are also exercised against a disposable synthetic account during development. Delete that account and its dependent rows after such tests; never test against real customer accounts.

## Deploy the isolated public preview

Only after the code review, build, smoke tests, and integration checks pass:

```sh
cd app
npm run worker:deploy
```

This deploys the new Worker configured as `fielder-preview` with `workers_dev: true`. Wrangler prints the assigned `workers.dev` URL. The command does not configure the production FIELDER custom domain, DNS, Pages, or routes.

Verify the returned public URL:

- `/health` returns JSON and `playback: false`.
- `/`, `/songs`, `/albums`, `/artists`, `/search`, `/signin`, `/join`, `/lists`, `/reviews`, and `/activity` return successfully.
- `/catalog/album/upc/3700368401774` resolves metadata live through Apple's UPC lookup.
- Search the rendered page and static JS for `<audio`, `previewUrl`, `audioUrl`, `streamUrl`, `playbackUrl`, `new Audio(`, and `.play()`.

## Scope/known gaps

- The Worker uses D1 community data and live provider metadata; it does not use the local SQLite music catalog.
- User accounts, sessions, rating/review, watchlist, favourite, diary, likes, comments, follows, list creation and list-item additions are implemented.
- Some legacy catalog/detail routes, diary history pages, list-detail editing/reordering, admin/import tools, and user-uploaded file storage are not yet in this Worker preview. Do not switch the production domain until these gaps are addressed and regression-tested.
- No audio playback, preview, audio URL, audio proxy, or stored audio feature is supported or allowed.
- Keep D1 v2 `fielder-community-preview-v2` as the preview binding until the production cutover is separately planned and approved.