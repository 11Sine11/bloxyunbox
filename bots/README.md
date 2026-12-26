# BloxyTurn bots

One script per bot account. Deposits and withdrawals, trade and mailbox.

```
bots/bloxy_bot.lua     run on the bot account with an executor
```

## Set the two secrets on the Worker first

The bots talk to your own site, so nothing else has to be hosted. Set both secrets on the Worker that runs the site (on Freebuff Sites: open the project, then Sites → Secrets):

- `BOT_API_KEY`: any long random string (for example from `openssl rand -hex 24`). The bots send it as `X-Bot-Key`.
- `WALLET_SECRET`: any other long random string. It signs each player's wallet token.

On a self-hosted Cloudflare Worker the same two settings are `npx wrangler secret put BOT_API_KEY` and `npx wrangler secret put WALLET_SECRET`.

Without both secrets the site keeps using the local browser wallet and every wallet and bot route answers
`wallet_not_configured`, so a deploy can never break the page.

## Configure the script

```lua
local API_BASE = "https://bloxyturn.bloxyturn.workers.dev"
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

Turn `DEBUG_MAIL = true` and `DEBUG_TRADE = true` once, then off:

1. **Mailbox send signature.** The script calls
   `Mailbox: Send(username, "BloxyTurn - Withdrawal", category, itemKey, amount)`.
   If your PS99 build wants a UserId instead, change `mailSend` to pass `senderId`.
2. **Gift frame layout.** `claimMails()` expects
   `MailboxMachine().Frame.GiftsFrame.ItemsFrame`. If it logs "no GiftsFrame", open the
   Gifts tab once and read the debug dump.
3. **Catalogue coverage.** The Worker ships the 119 pets the site already prices. Any
   other pet is refused at trade time. Replace `COSMIC_CATALOG` in `worker.js` with a
   fuller export to widen it.
4. **TradingCmds.** Works through `require` on Delta. If `require` fails the bot mirrors
   the game's own trade events instead and says so in the log.

   v1.2 stopped scanning the game's memory by default: v1.1 walked `getgc(true)` and then
   **called** every table's `Get()` looking for the save module, which froze and closed
   Roblox on Volcano (and closed the executor with it). The scan is now opt-in with
   `ALLOW_GC_SCAN = true`, runs in slices that yield every 500 entries, and never calls a
   function it finds. Leave it `false` on mobile. If a mobile executor cannot reach
   TradingCmds through `require`, the bot still runs on mirrored trade events; on a desktop
   executor you can flip `ALLOW_GC_SCAN` on to search memory safely.
