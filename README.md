# BloxyUnbox

BloxyUnbox is a Pet Simulator 99 (PS99) unboxing and betting site. The whole app is one HTML file. A small Cloudflare Worker in front of it adds shared chat, shared owner roles and version checks for automatic updates.

- **Live site:** <https://bloxyunbox.freebuff.site>
- **Preview:** <https://bloxyunbox-test-link-dldub1-preview.freebuff.site>
- **GitHub:** <https://github.com/11Sine11/bloxyunbox>

## Features

- **Games:** Upgrader, Mines, Color Dice Duels, Blackjack and Cases. Blackjack, Mines and Cases take gems only. Upgrader and Color Dice Duels take gems or wallet pets. Cases have a spinning pet reel and pay gems.
- **Cases:** Rare Chest, Epic Chest, Cosmic Chest and Mythic Chest. Each case card shows a flat 2D open chest with a random Huge from that case's drop pool, shown in full above the chest.
- **Wallet:** Gems and pets, with a Shop, marketplace listings, leaderboards, level rewards, promo codes, creator codes and giveaways.
- **Shop:** Christmas-themed marketplace. Players list pets for gems and buy them; prices come from Cosmic Values.
- **Shared chat:** One chat for all visitors. It has a 300 character limit, a short wait between messages, replies, @mentions and a 5 minute timeout for cuss words or slurs. Messages are stored in D1.
- **Roblox verification:** Players enter their Roblox username, join the site's Roblox group and press Verify. The proxy Worker checks group membership. The verified name is saved with their wallet and items.
- **Owner tools:** Owner roles are shared between browsers and stored in D1. Only verified owners can open the Admin panel.
- **Auto updates and changelog:** Open pages check `/api/version` every 10 seconds and when you return to the tab. When a new version is deployed, the page refreshes and shows what changed. Each changelog entry is one short line, such as "Improved chat" or 'Added "Mines"'.

## Repository layout

```
bloxyunbox.html              Main app: HTML, CSS and JavaScript in one file
bloxyunbox-site-src/
  worker.js                  Cloudflare Worker: /api/version, /api/chat, /api/owners, static assets
  build.mjs                  Copies bloxyunbox.html to assets/index.html and checks version rules
  manifest.json              Worker manifest: entrypoint, modules, assets directory, SPA
```

`bloxyunbox-site-src/assets/index.html` is build output. It is not stored in git.

## Run locally

The app needs no build step for a quick look. Serve the folder with any static file server, for example:

```
python -m http.server 8795 --bind 127.0.0.1
```

Then open <http://127.0.0.1:8795/bloxyunbox.html>.

Notes for local runs:

- Pet pools and prices load from the public PS99 API (`ps99.biggamesapi.io`). Pet images load from Roblox thumbnails through public CORS proxies.
- Roblox verification needs a Roblox proxy Worker of your own. Set its URL in the `RBX_API` constant in `bloxyunbox.html`. The repo ships with `RBX_API` empty, so verification is off until you add one.
- Shared chat, shared owners and the version check need the Worker and its D1 database. On a plain static server those calls fail and the page falls back to local data.
- Wallet, items, saved Roblox verification and settings are stored in the browser (`localStorage`). Use a new browser profile to start fresh.

## Build

```
node bloxyunbox-site-src/build.mjs
```

The build copies `bloxyunbox.html` to `bloxyunbox-site-src/assets/index.html` and fails if the version is not the same in all of these places:

1. `<meta name="site-version" content="...">` in `bloxyunbox.html`
2. The static changelog badge (`id="changelogCur"`) in `bloxyunbox.html`
3. The newest entry at the top of `SITE_CHANGELOG` in `bloxyunbox.html`
4. `SITE_VERSION` in `bloxyunbox-site-src/worker.js`

Each `SITE_CHANGELOG` entry is one short summary: `{version:'x.y',date:'...',summary:'...'}`. The build fails if an entry has a changes list, an empty summary, or a summary longer than 60 characters.

## Deploy

Deploy `bloxyunbox-site-src/manifest.json` to Freebuff Sites (or any host that can run an ES module Worker with static assets and a D1 binding):

- Worker entrypoint: `bloxyunbox-site-src/worker.js`
- Static assets: `bloxyunbox-site-src/assets/`
- Roblox proxy Worker URL: set `RBX_API` in `bloxyunbox.html` (needed for Roblox verification)
- D1 binding name: `DB`
- Bindings are the same for Preview and Production.

The Worker creates its tables on first use:

| Table | Use |
| --- | --- |
| `owners` | Shared owner names |
| `chat_messages` | Shared chat messages, replies and history (kept to the newest 300) |
| `chat_timeouts` | Active 5 minute chat timeouts |

Worker routes:

| Route | Methods | Use |
| --- | --- | --- |
| `/api/version` | GET | Returns the deployed site version (`{ ok, version }`) |
| `/api/chat` | GET, POST | Reads chat history and timeouts; posts a message (checks length, rate limit and cuss words) |
| `/api/owners` | GET, POST | Lists owners. POST with `action: "add"` or `action: "remove"` changes the list (owner only). The built-in owner `PIZZABOT_123` cannot be removed. |
| `/api/altban/visit` | GET | Placeholder route, returns 404 |

HTML responses are sent with `Cache-Control: no-cache, must-revalidate`, so open pages pick up new versions quickly.

## Release checklist

1. Edit `bloxyunbox.html` (and `worker.js` if the server changes).
2. Bump the version in the four places listed under **Build**.
3. Add a new entry at the top of `SITE_CHANGELOG` in `bloxyunbox.html` with a date and one short summary, for example `Improved chat` for chat changes or `Added "Mines"` for a new game. Do not list every detail.
4. Run `node bloxyunbox-site-src/build.mjs`.
5. Deploy to Preview, test, then deploy to Production.

## Clone this repository

```
git clone https://github.com/11Sine11/bloxyunbox.git
```

## Notes

- `worker.js` checks the `Origin` header on owner changes, so owner edits must come from the site's own domain.
- No API keys or secrets are stored in this repository.
- Pet data comes from the PS99 Big Games API (`ps99.biggamesapi.io`). Pet images come from Roblox thumbnails. Roblox lookups use a small proxy Worker.
- The app is a single large HTML file on purpose. Keep the existing IDs, storage keys and function names when you edit it.
