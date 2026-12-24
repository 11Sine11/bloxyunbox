# BloxyTurn

Pet Simulator 99 wagering site: Mines, Blackjack, Color Dice Duels, Coinflip, Cases and Upgrader, plus shared chat, giveaways and owner tools.

**Live site:** https://bloxyturn.freebuff.site

## Files

| File | What it is |
| --- | --- |
| `bloxyunbox.html` | The whole site page: UI, styles, games, wallet, chat and changelog (v2.89) |
| `bloxyunbox-site-src/worker.js` | Cloudflare Worker: shared chat, owner list, Roblox verification sessions, pins, giveaways and test gems (v2.89) |
| `bloxyunbox-site-src/build.mjs` | Checks that the page, the worker and the changelog show the same version, then copies the page to `bloxyunbox-site-src/assets/index.html` |
| `bloxyunbox-site-src/manifest.json` | Deploy manifest: Worker entrypoint plus static assets with single-page-app fallback |

## Build

```bash
node bloxyunbox-site-src/build.mjs
```

The build fails if the page meta version, the `SITE_CHANGELOG` top entry, the changelog badge and `SITE_VERSION` in `worker.js` do not match.

## Run and deploy

The live site runs on Freebuff Sites. Deploy with `bloxyunbox-site-src/manifest.json` (Worker `worker.js`, static folder `assets`, single-page-app fallback) from a Freebuff Sites project that has a D1 database bound as `DB`. The Worker creates its tables on first use.

Before deploying your own copy, set the Roblox verify proxy URL in two places:

- `VERIFY_PROXY` at the top of `bloxyunbox-site-src/worker.js`
- `RBX_API` in `bloxyunbox.html`

Use the URL of a Cloudflare Worker that proxies Roblox checks with `/start?id=`, `/finish?ticket=` and `/bio?id=` routes (for example `https://rbx-proxy.yourname.workers.dev`). Both values are empty in this repo and set in the live deployment; without them Roblox verification fails.

Optional Worker settings: `SESSION_SECRET` (16+ random characters; when unset, the Worker generates one and stores it in D1). To keep shared data in Turso instead of D1, set `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` (or `TURSO_URL` + `TURSO_TOKEN`).

Check after deploy: `GET /api/version` must answer `{"ok":true,"version":"2.89"}`.

## Bot branch

`bots-v2.49` keeps the deposit and withdrawal bot work: server wallet, `/api/wallet*` and `/api/bot/*` routes, `bots/bloxy_bot.lua`, `wrangler.jsonc`, `DEPLOY.md`, `FIXES.md` and `HANDOFF.md`. It is based on v2.47 and is not part of the current site code on `main`.
