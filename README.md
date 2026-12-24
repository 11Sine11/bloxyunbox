# BloxyUnbox bots

One script per bot account. Deposits and withdrawals, trade and mailbox.

```
bots/bloxy_bot.lua            run on the bot account with an executor
bloxyunbox.html               the page (v2.49)
bloxyunbox-site-src/worker.js the Worker (v2.49)
wrangler.jsonc                Worker + assets + D1 binding
DEPLOY.md                     deploy steps, what was fixed, what is still open
```

## Set the two secrets on the Worker first

The bots talk to your own site, so nothing else has to be hosted:

```bash
npx wrangler secret put BOT_API_KEY     # the key the bots send
npx wrangler secret put WALLET_SECRET   # signs each player's wallet token
```

`BOT_API_KEY` can be any long random string (`openssl rand -hex 24`). Without both
secrets the site keeps using the old browser wallet and every bot route answers
`wallet_not_configured`, so a deploy can never break the page.

## Configure the script

```lua
local API_BASE = "https://bloxyturn.freebuff.site"
local API_KEY  = "the BOT_API_KEY you set"
local BOT_NAME = (game:GetService("Players").LocalPlayer.Name)  -- leave as is
```

Then pick what that account does:

```lua
local ROLE         = "both"   -- "deposit" | "withdraw" | "both"
local WITHDRAW_VIA = "both"   -- "trade" | "mailbox" | "both"
```

- **Deposit bot** `ROLE = "deposit"`: sits in the Trading Plaza, opens the mailbox once.
- **Withdraw bot** `ROLE = "withdraw"`: `WITHDRAW_VIA = "trade"` delivers when the player
  opens a trade, `"mailbox"` mails payouts out on its own.
- `"both"` does everything, like the old `auto.lua`.

## What it does

| | trade | mailbox |
| --- | --- | --- |
| deposit | accepts the request, reads the other side, refuses anything it cannot price, readies only after the player, confirms only when they confirm | claims gifts, identifies each one from the game's save data, leaves anything unknown unclaimed |
| withdraw | adds exactly the queued items when that player opens a trade | calls `Mailbox: Send` and checks the returned refusal, not just the pcall |

The bot never sends a price. It reports what it received (`pet`, `pt`, `sh`, or a
diamond count) and the Worker credits Cosmic Values, so an off-catalogue pet is
refused before the trade confirms instead of being credited wrong.

Two guards worth knowing about: a single-instance lock, so a second copy cannot double
pay, and `bloxyturn_bot_state.json`, written before the site is told about a payout, so a
crash retries the report and never the payment. A pet job that waits more than 15
minutes is mailed instead of traded, so nothing sits in the queue forever.

## Worker routes it uses

| route | use |
| --- | --- |
| `POST /api/bot/heartbeat` | makes the bot appear online on the site |
| `POST /api/bot/log` | bot console lines, kept to the newest 300 |
| `GET /api/bot/withdrawals?bot=NAME` | jobs queued for this bot |
| `POST /api/bot/deposit` | credit what the bot received |
| `POST /api/bot/processed` | payout delivered |
| `POST /api/bot/failed` | payout failed (`permanent` refunds the player, `no_stock` re-queues) |
| `GET /api/bot/pets` | Cosmic catalogue for stock checks |

All of them need `X-Bot-Key`.

## First run checklist

Set `DEBUG = true` once, then off:

1. **Selftest line.** It prints the executor, whether the save is readable, the Diamonds
   currency key, the gem count, the pet count and whether the site answered. If it says
   `could not read the game save`, stay in PS99 until the game has loaded.
2. **Mailbox remotes.** The script calls
   `Mailbox: Send(username, "BloxyTurn - Withdrawal", category, itemKey, amount)` and
   `Mailbox: Claim({uuid})`. If it logs `mailbox remotes not found`, your PS99 build
   renamed them: search for `Mailbox: Send` and `Mailbox: Claim` and match the new names.
3. **Gift frame layout.** `collectMails()` expects
   `MailboxMachine().Frame.GiftsFrame.ItemsFrame`. If it logs `no GiftsFrame`, open the
   Gifts tab once and read the `MAILDBG` dump.
4. **Catalogue coverage.** The Worker ships the 119 pets the site already prices, and only
   16 of those have a Golden, Rainbow or Shiny price. Everything else in those variants is
   refused at trade time, on purpose. Replace `COSMIC_CATALOG` in `worker.js` with a
   fuller export to widen it.
5. **TradingCmds.** Works through `require` on Delta and through `getgc` on Solara (open
   a trade UI once). If both fail the bot mirrors trade events instead and says so, which
   is enough for deposits but not for paying trades.

## Deploy

See `DEPLOY.md`: `wrangler d1 create`, the two secrets, `node bloxyunbox-site-src/build.mjs`,
`wrangler deploy`, then the checks. Run the bot only after the site answers
`/api/version` with `2.49`.
