# BloxyTurn: one host, one database

Home: **https://bloxyturn.bloxyturn.workers.dev**

Right now the site runs on three hosts and each one has its own D1 database, so a
player's gems, pets and wagered total only exist on the host they happened to use:

| Host | Build | Players on its board | Top player |
| --- | --- | --- | --- |
| bloxyturn.workers.dev | 1.0 | 21 | miles_alt4062, lv 9, 4.49B |
| bloxyturn.freebuff.site | 3.52 | 24 | jonis_chicken, lv 100, 48.0B |
| bloxyturn.hostless.app | 1.0 | 19 | pabbiealt4, lv 5, 1.79B |

The same person sits at different levels on different hosts (afisn231: lv 19 on
freebuff, lv 5 on workers.dev). That is the "my stuff disappeared" report: nothing
was deleted, it is on another database.

Order matters. Do 1-4, then retire the other hosts, or the split starts again.

## 1. Export the three databases

```bash
# home (Cloudflare account that owns bloxyturn; id is in wrangler.toml)
npx wrangler d1 export bloxyturn --remote --output home.sql

# the two you are retiring: export from the host's own dashboard or wrangler config
# Freebuff Sites -> project -> database -> Export SQL   -> freebuff.sql
# Hostless      -> project -> database -> Export SQL    -> hostless.sql
```

If a host has no export button, run the same wrangler command there with that
platform's credentials, or open its D1 console and copy the table data out.

## 2. Build the merge

```bash
node tools/consolidate/merge_d1.mjs home.sql freebuff.sql hostless.sql --report > merge.sql
```

`--report` prints how many players are added and how many gems and wagered gems
come across. Read it before applying.

What the merge does:

- `wallet_users`: one row per Roblox id. `gems`, `wagered`, `deposited` and
  `deposit_left` keep the **larger** value, so nobody loses progress and nothing is
  minted. `sync_rev` goes up so clients re-pull the balance.
- `wallet_pets`, `wallet_deposits`, `wallet_withdrawals`, `market_listings`,
  `giveaways`, `giveaway_entries`, `test_money`, `owners`, `testers`: union by
  primary key, existing rows left alone.
- Chat, bot logs and presence are skipped; they are not player property.

Use `--sum` instead of the default only if you are certain no database was ever
copied from another, otherwise wagered totals double.

## 3. Apply it

```bash
npx wrangler d1 execute bloxyturn --remote --file=merge.sql
```

It is one transaction and it is idempotent: running it twice changes nothing.

## 4. Make the home host the only host

- Import `bloxyunbox-site-src/canonical-host.js` in the Worker and call
  `canonicalRedirect(request, url)` first in the fetch handler. Other hosts then send players home and answer API
  calls with `wrong_host` instead of writing to their own database.
- In Freebuff Sites and Hostless, delete or unpublish the BloxyTurn deployment (or
  set a redirect to the home host). A redirect alone is fine, but deleting also
  stops anything from writing to the old databases again.
- Bots: `API_BASE` must be `https://bloxyturn.bloxyturn.workers.dev`. The v1.2 bot
  already defaults to it; any older copy has to be re-pasted.

## 5. Check it

Log in on the home host as a player who only existed on freebuff (jonis_chicken,
afisn231 or Ironmanboy379) and confirm the gems, pets and level from the table
above. Keep `freebuff.sql` and `hostless.sql` as backups; do not delete the old
databases for a few days.

## Why not just point all three at one D1?

Freebuff Sites and Hostless are not your Cloudflare account, so they cannot bind
the `bloxyturn` database. One host plus one database is the only arrangement that
cannot drift again.
