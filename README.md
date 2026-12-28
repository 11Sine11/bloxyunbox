# BloxyTurn

Pet Simulator 99 wagering site: Mines, Blackjack, Color Dice Duels, Coinflip, Cases and Upgrader, plus shared chat, giveaways, live wallet, deposit bots and owner tools.

**Live site:** https://bloxyturn.hostless.app

This repo is the live site. The live site runs on Freebuff Sites: commit the change here, then deploy it there. A push to `main` also deploys an optional Cloudflare copy through GitHub Actions (see [Cloudflare deploy](#cloudflare-deploy-github-actions)).

## Files

| File | What it is |
| --- | --- |
| `bloxyunbox.html` | The whole site page: UI, styles, games, wallet, chat, Roblox sign-in lock and changelog (v3.52) |
| `bloxyunbox-site-src/worker.js` | Cloudflare Worker: shared chat, owner list, Roblox verification sessions, pins, giveaways, test gems, shared wallet, creator codes and bot API (v3.52) |
| `bloxyunbox-site-src/build.mjs` | Checks that the page, the worker and the changelog show the same version, then copies the page to `bloxyunbox-site-src/assets/index.html` |
| `bloxyunbox-site-src/manifest.json` | Freebuff Sites deploy manifest: Worker entrypoint plus static assets with single-page-app fallback |
| `wrangler.toml` | Cloudflare Worker config for the GitHub Actions deploy: Worker `bloxyturn`, static assets, single-page-app fallback |
| `bots/bloxy_bot.lua` | Roblox bot script for deposits and withdrawals (trade and mailbox) |
| `bots/README.md` | Bot setup: secrets, config and first-run checklist |
| `test/harness.mjs` | Local test of the wallet, bot API and verification routes against an in-memory database |
| `test/client-logic.mjs` | Local test of the page wallet and level code against the real worker |
| `test/v346.mjs` | Local test for v3.46: level curve, creator codes and photos, Call a bot on both games |

## Provably fair + new games

`bloxyunbox-site-src/fair.js` is the commit-reveal core: the Worker stores a
32-byte server seed, publishes `SHA-256(serverSeed)` before the round, mixes it
with the player's client seed and the nonce through HMAC-SHA256 (eight floats per
digest, cursor for longer rounds), and reveals the seed on rotate so any round can
be replayed and checked.

`bloxyunbox-site-src/games.js` holds the maths for the three new games. Every
payout table is solved so the return is exact: slots 96%, Plinko 97% across
low/medium/high, Chicken Crossing 85% at lane 1 and 12% less for each later lane. `test/fair-games.mjs`
covers reproducibility, the published hash, nonce advancing, slot RTP by
simulation and both solved tables.

## One host, one database

The site must run on exactly one host: **https://bloxyturn.bloxyturn.workers.dev**.
Every host keeps its own D1, so a copy on another host silently splits players'
gems, pets and level (this happened with freebuff.site and hostless.app: the same
player sat at lv 19 on one and lv 5 on another).

- `tools/consolidate/merge_d1.mjs` folds other databases into the home one.
- `bloxyunbox-site-src/canonical-host.js` sends players on any other host home.
- `tools/consolidate/README.md` is the runbook.

## Build

```bash
node bloxyunbox-site-src/build.mjs
```

The build fails if the page meta version, the changelog badge and `SITE_VERSION` in `worker.js` do not match. A changelog entry can not be newer than the site version. An entry has `version`, `date` and either a `summary` line or a `changes` bullet list.

Do not change the version number by yourself. Only change it when the user tells you which version to use. Do not add changelog entries by yourself. Only add the text the user gives you.

## Run and deploy

The live site runs on Freebuff Sites. Deploy with `bloxyunbox-site-src/manifest.json` (Worker `worker.js`, static folder `assets`, single-page-app fallback) from a Freebuff Sites project that has a D1 database bound as `DB`. The Worker creates its tables on first use. `wrangler.toml` describes the same layout for an optional Cloudflare Worker copy.

The Worker has its own Roblox proxy at `/api/rbxproxy`: `?url=` relays Roblox JSON for the page, and `/start?id=` and `/finish?ticket=` handle sign-in. The live copy sets `VERIFY_PROXY` to `'builtin'` at the top of `bloxyunbox-site-src/worker.js` and `RBX_API` to `'/api/rbxproxy'` in `bloxyunbox.html`. In this repo both stay empty; the Cloudflare deploy fills them with an external proxy URL (`https://rbx-proxy.bloxyturn.workers.dev`).

Optional Worker settings: `SESSION_SECRET` (16+ random characters; when unset, the Worker generates one and stores it in D1). To keep shared data in Turso instead of D1, set `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` (or `TURSO_URL` + `TURSO_TOKEN`).

How verification works: a new Roblox account joins group `15251123`, then presses Verify. Roblox does not let a group owner leave their own group, so the owner verifies another way: the Worker gives them a short code (`bloxy-123456`), the owner puts that code in the group description (About) or the group shout, then presses Verify. Only the owner (or a member who can edit the group description) can do that, so the owner path turns off while the group has another member with a role above Member. Roblox's public group API often does not return group shouts, so the group description is the main path and a returned shout still counts. The page keeps checking for a minute after the owner presses Verify. It reads the group from the public Roblox groups API, with `groups.roproxy.com` as a fallback.

## Cloudflare deploy (GitHub Actions)

Every push to `main` runs `.github/workflows/deploy-cloudflare.yml`: it fills in `RBX_API` and `VERIFY_PROXY`, runs the tests and deploys the Worker `bloxyturn` with `wrangler.toml`. While the GitHub secrets are missing, the run stops after the settings check and deploys nothing.

GitHub repository settings:

- Secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`. The token needs Account → Workers Scripts → Edit and, for the shared database, Account → D1 → Edit.
- Variables: none. The workflow sets `RBX_API` and `VERIFY_PROXY` to `https://rbx-proxy.bloxyturn.workers.dev`.

Worker secrets (set in Cloudflare; they stay across deploys): `BOT_API_KEY` (same value as the bot `API_KEY`), `WALLET_SECRET` and `SESSION_SECRET`. Shared chat, wallet, giveaways and Roblox verification also need a D1 database bound as `DB`: put its id in the commented `[[d1_databases]]` block in `wrangler.toml`.

## Shared wallet and bots

Every page needs a verified Roblox account. Gems and pets stay in the browser wallet until the Worker has these three settings: the `DB` binding and two secrets, `BOT_API_KEY` and `WALLET_SECRET`. With them set, `/api/wallet*` and `/api/bot/*` are live, deposits and withdrawals go through the bots, and the wallet follows the player to any device. Opening the shared wallet needs a live Roblox verification session: the wallet belongs to that verified account and its Roblox username is the payout name. Without them those routes answer `wallet_not_configured` and the site keeps the local wallet.

On Freebuff Sites, add the two secrets in Sites → Secrets. On the Cloudflare Worker, set them with `wrangler secret put BOT_API_KEY` and `wrangler secret put WALLET_SECRET`. See `bots/README.md` for the bot script.

## Creator codes (affiliates)

The page unlocks code creation after 5 games played. A player who creates a code gets a share link like `https://bloxyturn.hostless.app/?code=CODE`. Players who open that link, or type the code on the Affiliates page, support the creator: 1% of each of their wagers goes to the creator, and they show on the creator's player count. Codes, supporters, the leaderboard and earnings live in the shared database (`DB`), so codes and share links work on any device; claiming moves earnings into the shared wallet. Without `DB` (or without a live verification session) the page keeps codes, the link and earnings in this browser only.

## Hostless deploy (Node + Postgres)

The site can also run on Hostless as a normal Node app. `server.mjs` runs the same `worker.js` fetch handler and serves the built page from `assets/index.html`. The database is Hostless Postgres: set `DATABASE_URL` (for example `postgresql://user:password@host:5432/db?sslmode=require`). `pg-d1.mjs` gives the Worker a D1-style `env.DB` over `pg` and translates the SQLite spellings the Worker uses (`?` binds, `INTEGER` to `BIGINT`, `INSERT OR IGNORE`, `AUTOINCREMENT`, `meta.last_row_id`).

Hostless settings: start command `node server.mjs`, port `PORT` (Hostless sets it; default 3000), health check `/api/version`. The app needs env vars `DATABASE_URL`, `BOT_API_KEY`, `WALLET_SECRET` (`SESSION_SECRET` is optional; when unset the Worker keeps its secret in `site_meta`). The free Hostless plan gives 0.5 vCPU, 1 GiB RAM and 512 MiB database storage with no request cap.

To move old D1 data, export the D1 tables to JSON, run the `CREATE TABLE` / `CREATE INDEX` statements from `worker.js` through the adapter, insert the rows, then reset the id sequences for `chat_messages`, `giveaways` and `wallet_bot_logs`.

Deploy from a local folder (no Git push needed): create one app with `sourceUpload: true` and `containerPort: 3000`, then upload a tar.gz of the app folder (package.json, server.mjs, pg-d1.mjs, worker.js, assets/index.html, Dockerfile, hostless.yaml) to `POST https://api.hostless.cloud/v1/apps/<name>/deployments/source`. Use `hostless.yaml` for the build (`npm install --omit=dev`), start command and `/api/version` health check. The bot and the page API use the app URL (`https://<name>.hostless.app`).

## Tests

```bash
node test/harness.mjs
node test/client-logic.mjs
```

Both need Node 22.5 or newer (they use `node:sqlite`).

Check after deploy: `GET /api/version` must answer `{"ok":true,"version":"1.0"}`.

Check every change on a mobile view too (about 390 px wide) before deploy.

## Branches

`main` holds the live site code. `bots-v2.49` keeps the older v2.49 bot line (`wrangler.jsonc`, `DEPLOY.md`, `FIXES.md`, `HANDOFF.md`).
