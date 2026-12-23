# v2.40: deposits, withdrawals and the bugs found on the way

Everything below was tested against the code as it stands at v2.39 (`612608e`).
Run `node bloxyunbox-site-src/build.mjs`, then `node test/harness.mjs` and
`node test/client-logic.mjs`.

## Added

**Wallet on the server.** Gems and pets now live in D1 instead of the browser, so a
deposit shows up on every device the player verifies on. The page keeps a local copy
and syncs it.

**Six new tables**, created by the Worker on first use:

| Table | Holds |
| --- | --- |
| `wallet_users` | one row per verified Roblox id: gems, wagered, deposited |
| `wallet_pets` | pets in wallets, with a status so a pet cannot be withdrawn twice |
| `wallet_deposits` | every bot deposit, keyed by the bot's uuid, so a replay credits once |
| `wallet_withdrawals` | the payout queue, the assigned bot, transport and status |
| `wallet_bots` | bot heartbeats, gem stock, role, transport, last seen |
| `wallet_bot_logs` | the bot's console lines, kept to the newest 300 per bot |

**Bot API** (`X-Bot-Key` must equal the `BOT_API_KEY` secret):
`POST /api/bot/heartbeat`, `POST /api/bot/log`, `GET /api/bot/withdrawals`,
`POST /api/bot/processed`, `POST /api/bot/failed`, `POST /api/bot/deposit`,
`GET /api/bot/pets`.

**Site API** (bearer token from `/api/wallet/session`):
`GET /api/wallet`, `POST /api/wallet/sync`, `POST /api/wallet/withdraw`,
`GET /api/wallet/withdrawals`, and public `GET /api/bots`.

**Deposit panel.** Shows the bots that are online right now with their gem stock and a
Join button, and a Refresh my balance button. It no longer says bots are not connected.

**Withdrawals.** Gems are queued for mailbox delivery, pets for trade delivery, and the
bot that picks the job pays it and reports back. The pet is held the moment the request
is made, so it cannot be withdrawn twice.

**Cosmic pricing.** The Worker carries the same 119 pet catalogue the Shop uses, so a
deposit is credited at the value the site shows, not at a value the bot claims.

## Bugs fixed

1. **The wager requirement silently reset to zero.** `wagerSave()` calls `wagerSync()`
   first, which re-reads `localStorage` and overwrites the values just set. Any deposit
   showed a wager requirement of 0 and gem withdrawals were never gated. The live wallet
   now writes `wagerNeed`/`wagerDone` to `localStorage` directly before rendering.
2. **An invalid gem amount still withdrew pets.** Typing nonsense in the gem box left
   `gems` at 0 but carried on to the pet branch, so pets were taken while the gems were
   refused. The function now stops on the error.
3. **Deposit panel claimed no bots exist** even when one was online, and the deposit
   steps described a flow the site could not do. Both now follow the real state.
4. **`100vh` clipped fixed panels on iOS.** Six rules used `100vh`, which is taller than
   the visible area while Safari's toolbars are showing. Each now has a `100dvh` companion
   line, ignored by browsers that do not support it.
5. **The hero grid blew past the viewport under 420px.** The single `1fr` track kept an
   automatic minimum of 301.7px inside a 260px content box, pushing the heading 13px off
   screen at 320px. Fixed with `grid-template-columns:minmax(0,1fr)` and `min-width:0`.
6. **Hero text too large on small phones.** At 360px and below the heading and subtitle
   are now clamped smaller with `overflow-wrap:anywhere`.
7. **Touch targets under 30px.** The header Verify chip was 51x23, the volume close button
   26x26 and the modal back button 21px wide. Now 30px, 30px and 32px minimums.

## Mobile audit

Measured with Chrome at a real device viewport (CDP device metrics, DPR 2), not by
resizing a desktop window. Nine pages (home, wallet, cases, upgrader, mines, color dice,
blackjack, leaderboard, giveaways) plus the deposit modal, at 320, 360, 390, 430 and 768px.

Before: hero overflowed at 320px, three touch targets under 30px.
After: no horizontal scroll on any page at any width, no console errors, no exceptions.

## Test results

- `test/harness.mjs`: 36 checks on the Worker over a real SQLite D1 shim, all passing.
- `test/client-logic.mjs`: 16 checks on the page wallet code, all passing.
- Browser end to end at 390x844: verify, connect, gem deposit, pet deposit at Cosmic
  value, live bot panel, wager gate, gem withdrawal, pet withdrawal, bot queue with the
  right transports, no console errors.

## Still open

- The games are still decided in the browser. A player who edits devtools can change their
  own balance, exactly as before. Deposits, holds and payouts are now authoritative, but
  closing that hole fully means moving stakes and payouts to the Worker.
- The mailbox send call is unverified in game. Run the bot once with `DEBUG_MAIL = true`
  and check the log line for the send result.
- If you have seen a specific broken screen on your phone, send a screenshot. Everything
  measurable at phone widths is clean, but a screenshot names the one you mean.
