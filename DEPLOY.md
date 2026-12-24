# BloxyTurn 2.49: deposits and withdrawals, wired end to end

Everything here was run against a local copy of the Worker with a real D1 database.
The flow that passes is: bot deposits gems and pets, the wallet credits them at the
catalogue value, the wager gate opens, the player withdraws gems and a pet, the bot
claims both jobs and reports them paid, and the wallet shows them paid.

## Files

| File | What it is |
| --- | --- |
| `bloxyunbox.html` | the page, v2.49 |
| `bloxyunbox-site-src/worker.js` | the Worker, v2.49 |
| `bloxyunbox-site-src/build.mjs` | unchanged, copies the page into `assets/index.html` |
| `bloxyunbox-site-src/manifest.json` | unchanged |
| `bots/bloxy_bot.lua` | **new**: the deposit and withdrawal bot |
| `wrangler.jsonc` | **new**: Worker + assets + D1 binding |
| `test-flow.sh`, `test-flow2.sh`, `final-test.sh` | the curl tests used here |
| `patch-*.mjs` | the edits, kept so you can see exactly what changed |

## What was broken and is now fixed

1. **Verification never finished.** `RBX_API` was empty, so `/start` was served by the
   page itself and the modal said "Couldn't reach Roblox (HTTP 200)". It now points at
   your working verify worker, and the page reaches the "Join our group" step.
2. **A new account uploaded its browser balance into the empty wallet.** That turned
   local demo gems into real withdrawable gems. The server is now the only source.
3. **The wager gate reset to zero.** The page pushed the level/XP counter as `wagered`
   and never read it back, so a fresh device wiped the server's progress. The page now
   adopts the server value on connect, and every sync applies the wallet the Worker
   returns.
4. **A bot only saw the 60 oldest jobs in the whole queue**, then filtered by name, so
   one busy bot starved the others. The query filters and claims per bot.
5. **A job assigned to a bot that went offline stayed stuck.** Every heartbeat now
   releases jobs whose bot has not been seen for 90 seconds.
6. **A stale tab deleted a deposit.** `/api/wallet/sync` reconciled every pet, including
   ones a bot had just credited. Bot deposits (`uid` starting `dep-`) are now untouchable
   from the page.
7. **A bot could mark a failed or cancelled payout as paid.** Only `queued` and `sent`
   jobs can be marked paid.
8. **A Golden pet could be credited at the Normal price.** Two causes: the catalogue
   stores `Golden Huge Pixel Bee` while the game reports `Huge Pixel Bee` + `pt=1`, and
   an unknown variant silently fell back to Normal. The catalogue is now indexed by the
   bare name too, and a variant that is not listed is refused (`unknown_pet`) instead of
   being paid at the wrong value.

## Deploy

```bash
# once: create the database and put its id in wrangler.jsonc
npx wrangler d1 create bloxyturn

# once: the two secrets the wallet and the bots need
npx wrangler secret put BOT_API_KEY      # openssl rand -hex 24
npx wrangler secret put WALLET_SECRET    # openssl rand -hex 24, keep it stable

node bloxyunbox-site-src/build.mjs
npx wrangler deploy
```

If you publish through Freebuff instead of wrangler, upload the same four files
(`bloxyunbox.html`, `bloxyunbox-site-src/worker.js`, `build.mjs`, `manifest.json`),
run the build, and set `BOT_API_KEY` and `WALLET_SECRET` in that project's environment.
The D1 binding must be named `DB`.

## Check it after deploy

```bash
curl https://YOUR-SITE/api/version                       # {"ok":true,"version":"2.49"}
curl -H "X-Bot-Key: $BOT_API_KEY" https://YOUR-SITE/api/bots
curl -H "X-Bot-Key: $BOT_API_KEY" "https://YOUR-SITE/api/bot/withdrawals?bot=BloxyBot1"
```

Then in the browser: verify your Roblox account (it should reach the group step), open
Wallet, press Deposit. The bot you started in Roblox must appear with its gem stock and
a Join button.

## The bot

```lua
local API_BASE     = "https://bloxyturn.freebuff.site"
local API_KEY      = "<the BOT_API_KEY you set>"
local ROLE         = "both"    -- "deposit" | "withdraw" | "both"
local WITHDRAW_VIA = "both"    -- "trade" | "mailbox" | "both"
```

Run it on the bot account in Pet Simulator 99 with an executor. `BOT_NAME` is the
account name and must match what the site shows.

What each setting does:

- `ROLE = "deposit"` accepts trades and claims mailbox gifts, never pays anything.
- `ROLE = "withdraw"` pays queued jobs, never claims gifts.
- `WITHDRAW_VIA = "both"` (default) mails gem jobs and hands pets over in a trade.
- `WITHDRAW_VIA = "mailbox"` mails everything, pets included.
- `WITHDRAW_VIA = "trade"` pays everything inside a trade, nothing is mailed.

Safety built in: a single-instance guard so two copies cannot double pay; every payout
is written to `bloxyturn_bot_state.json` before the site is told, so a crash retries the
report and never the payment; anything the bot cannot identify in a gift is left
unclaimed; a trade is declined if the other side offers an item the site cannot price,
or if the trade changes after the bot readied; a pet job that waits more than 15 minutes
is mailed instead of traded.

### First run, in this order

1. Set `DEBUG = true`, run the bot, and read the on-screen panel.
2. Check the selftest line: it prints the executor, whether the save is readable, the
   Diamonds currency key, your gem count, the pet count, and whether the site answered.
3. If it says `mailbox remotes not found`, your PS99 build renamed them. Search the
   script for `Mailbox: Send` / `Mailbox: Claim` and match the new names.
4. If it says `TradingCmds not reachable`, open a trade UI once on the bot account; the
   script keeps scanning. Without TradingCmds it still reads deposits from trade history
   but cannot accept or pay trades, so fix this before going live.
5. Deposit 1m gems from a test account and watch the wallet change.
6. Set `DEBUG = false` and restart.

## Still open (read before taking real deposits)

- **The wallet trusts the page.** `POST /api/wallet/session` hands a token to anyone who
  names a Roblox id, and `/api/wallet/sync` writes the `gems` and `wagered` the page
  sends. Anyone with curl can mint gems and clear the wager gate. Before real money is
  involved, the verify worker should sign the session (so the token proves the Roblox
  account) and the game outcomes should be computed server side. This is the single
  biggest gap left.
- **The catalogue is small.** 119 pets, and only 16 of them have a Golden, Rainbow or
  Shiny price. Everything else in those variants is refused at trade time. Replace
  `COSMIC_CATALOG` in `worker.js` with a fuller export to widen it.
- **No rate limit** on `/api/bot/deposit` beyond the `X-Bot-Key` check and the per-uuid
  dedupe. Keep the key secret.
- **Bot accounts break the Roblox terms of service.** Executor automation on a bot
  account can get the account, and the group, banned. That risk is yours to weigh.
