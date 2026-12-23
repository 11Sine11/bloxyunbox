# Handoff: v2.40, live wallet + deposit/withdraw bots

Built against `612608e` (v2.39). Everything is tested; nothing is deployed yet.

## Apply

```
git apply bloxyunbox-wallet-v2.40.patch      # or drop the two files in from the zip
node bloxyunbox-site-src/build.mjs
```

Then set two Worker secrets and deploy:

```
npx wrangler secret put BOT_API_KEY      # any long random string
npx wrangler secret put WALLET_SECRET    # any long random string, keep it stable
```

Without those two secrets every wallet route answers 503 with `wallet_not_configured` and
the site behaves exactly as it does today, so it is safe to deploy before setting them.

D1 binding is the same `DB` already in use. The six new tables are created on first use;
no migration to run.

## What changed

- `bloxyunbox.html`: the page connects its wallet to the server after Roblox verify, the
  Deposit panel lists live bots, `walletWithdraw()` queues real payouts, plus mobile fixes.
- `bloxyunbox-site-src/worker.js`: the wallet and bot API, ~750 lines, additive. The only
  edit to existing code is one route call in `fetch()` and `SITE_VERSION`.
- `bots/bloxy_bot.lua`: the PS99 bot, one file, trade and mailbox, deposits and withdrawals.
- `FIXES.md`: the full list of what was added, what was fixed and what is still open.
- `test/`: two suites, run them with `node test/harness.mjs` and `node test/client-logic.mjs`.

## Routes

Bots authenticate with `X-Bot-Key: <BOT_API_KEY>`; the site uses the bearer token returned
by `POST /api/wallet/session`.

| Route | Who | Use |
| --- | --- | --- |
| `POST /api/bot/heartbeat` | bot | presence, gem stock, role, transport |
| `POST /api/bot/log` | bot | console lines for the admin view |
| `GET /api/bot/withdrawals?bot=` | bot | that bot's payout queue |
| `POST /api/bot/processed` | bot | `{ withdrawals: { id: txid } }` |
| `POST /api/bot/failed` | bot | `{ withdrawals: { id: { reason, permanent, no_stock } } }` |
| `POST /api/bot/deposit` | bot | what the bot physically received, priced server side |
| `GET /api/bot/pets` | bot | the Cosmic catalogue the site prices with |
| `POST /api/wallet/session` | site | exchange a verified Roblox id for a token |
| `GET /api/wallet` | site | balance, pets, wager state |
| `POST /api/wallet/sync` | site | push local play (gems, wagered, pets) |
| `POST /api/wallet/withdraw` | site | queue gems (mailbox) or a pet (trade) |
| `GET /api/wallet/withdrawals` | site | the player's own history |
| `GET /api/bots` | public | online bots for the deposit panel |

## Tuning constants (top of the wallet section in `worker.js`)

`WALLET_GEM_MIN_WITHDRAW` (1e6), `WALLET_WAGER_MULT` (1, meaning wager your deposits once
before withdrawing gems), `WALLET_BOT_OFFLINE_MS` (90s), `WALLET_JOIN_LINK` (the PS99 game
link the Join buttons open).

## The bot

One file, `bots/bloxy_bot.lua`, run on the bot account. Set at the top:

```lua
local API_BASE = "https://bloxyunbox.freebuff.site"
local API_KEY  = "<the BOT_API_KEY you set>"
local ROLE     = "both"        -- "deposit" | "withdraw" | "both"
local WITHDRAW_VIA = "both"    -- "trade" | "mailbox" | "both"
```

Run it with `DEBUG_MAIL = true` the first time to confirm the mailbox send signature
matches this PS99 build, then set it back to false.

## Verify after deploy

1. `bloxyunbox.freebuff.site/api/version` returns `2.40`.
2. `/api/bots` returns JSON, not the page.
3. Verify on the site, open Deposit: the bot appears with its gem stock.
4. Trade the bot 1m diamonds: the balance goes up by 1m within a few seconds.
5. Withdraw 1m gems: a job appears in `/api/bot/withdrawals` and the bot pays it.
