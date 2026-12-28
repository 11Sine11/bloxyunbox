// Local test harness: runs the real worker.js against an in-memory SQLite D1 shim.
// Run: node test/harness.mjs
import { DatabaseSync } from 'node:sqlite';
import { createHmac } from 'node:crypto';
import { roundFloats as fairRoundFloats, hashSeed as fairHashSeed } from '../bloxyunbox-site-src/fair.js';
import worker from '../bloxyunbox-site-src/worker.js';

const db = new DatabaseSync(':memory:');

class Stmt {
  constructor(sql) { this.sql = sql; this.params = []; }
  bind(...params) { const s = new Stmt(this.sql); s.params = params; return s; }
  async first() { const row = db.prepare(this.sql).get(...this.params); return row === undefined ? null : row; }
  async all() { return { results: db.prepare(this.sql).all(...this.params) }; }
  async run() { const info = db.prepare(this.sql).run(...this.params); return { meta: { last_row_id: Number(info.lastInsertRowid), changes: Number(info.changes) } }; }
}
const DB = {
  prepare: (sql) => new Stmt(sql),
  batch: async (stmts) => Promise.all(stmts.map((s) => s.run())),
};

const SESSION_SECRET = 'test-session-secret-0123456789abcdef';
/* Same token format as createSession in worker.js. */
function sessionToken(id, name) {
  const body = Buffer.from(JSON.stringify({ id: String(id), name: String(name), exp: Date.now() + 3600000 })).toString('base64url');
  return body + '.' + createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
}

/* Live RAP feed sample (same shape as https://ps99.biggamesapi.io/api/rap and /api/collection/Pets).
   Values in gems; pt 0 normal, 1 golden, 2 rainbow; sh shiny; cv chroma. */
const PET_RAP_FIXTURE = {
  data: [
    { category: 'Pet', configData: { id: 'Huge Bandana Shiba' }, value: 24767558 },
    { category: 'Pet', configData: { id: 'Huge Bandana Shiba', pt: 1 }, value: 35000000 },
    { category: 'Pet', configData: { id: 'Huge Cat' }, value: 15545636114 },
    { category: 'Pet', configData: { id: 'Huge Cat', pt: 1 }, value: 20000000000 },
    { category: 'Pet', configData: { id: 'Huge Cat', pt: 2 }, value: 37340951910 },
    { category: 'Pet', configData: { id: 'Huge Cat', sh: true }, value: 9000000000 },
    { category: 'Pet', configData: { id: 'Huge Cat', pt: 2, sh: true }, value: 68860000000 },
    { category: 'Pet', configData: { id: 'Titanic Hippomint' }, value: 4165281658 },
    { category: 'Pet', configData: { id: 'Titanic Hippomint', pt: 1 }, value: 5339670222 },
    { category: 'Pet', configData: { id: 'Titanic Hippomint', sh: true }, value: 14147404713 },
    { category: 'Pet', configData: { id: 'Titanic Hippomint', pt: 2 }, value: 16021892932 },
    { category: 'Pet', configData: { id: 'Titanic Hippomint', pt: 1, sh: true }, value: 0 },
    { category: 'Pet', configData: { id: 'Titanic Hippomint', pt: 2, sh: true }, value: 68860000000 },
    { category: 'Pet', configData: { id: 'Gargantuan Super Cat' }, value: 96871267998 },
    { category: 'Pet', configData: { id: 'Gargantuan Meebo In A Spaceship', pt: 2, sh: true }, value: 55555555555 },
    /* chroma rows carry cv on top of pt/sh; Huge/Titanic/Gargantuan chroma pets use the median across cv */
    { category: 'Pet', configData: { id: 'Huge Chroma Unicorn', cv: 1 }, value: 158123561 },
    { category: 'Pet', configData: { id: 'Huge Chroma Unicorn', cv: 3 }, value: 754989464 },
    { category: 'Pet', configData: { id: 'Huge Chroma Unicorn', cv: 5 }, value: 41438992 },
    { category: 'Pet', configData: { id: 'Huge Chroma Swan' }, value: 93740958 },
    { category: 'Pet', configData: { id: 'Huge Chroma Swan', cv: 2, pt: 1 }, value: 500000000 },
    /* listed by the live feed with zero RAP: must not fall back to a Cosmic price */
    { category: 'Pet', configData: { id: 'Huge Cocoa Husky' }, value: 0 },
  ],
  pets: [
    { configName: 'Huge Cat', category: 'Huge', configData: { thumbnail: 'rbxassetid://111', goldenThumbnail: 'rbxassetid://777' } },
    { configName: 'Titanic Hippomint', category: 'Titanic', configData: { thumbnail: 'rbxassetid://222' } },
    { configName: 'Huge Bandana Shiba', category: 'Huge', configData: { thumbnail: 'rbxassetid://333' } },
    { configName: 'Gargantuan Super Cat', category: 'Gargantuan', configData: { thumbnail: 'rbxassetid://444' } },
    { configName: 'Gargantuan Meebo In A Spaceship', category: 'Gargantuan', configData: { thumbnail: 'rbxassetid://555' } },
    { configName: 'Huge Chroma Unicorn', category: 'Huge', configData: { thumbnail: 'rbxassetid://666' } },
  ],
};
const env = {
  DB,
  BOT_API_KEY: 'test-bot-key',
  WALLET_SECRET: 'test-wallet-secret',
  SESSION_SECRET,
  PET_VALUES_JSON: PET_RAP_FIXTURE,
  ASSETS: { fetch: async () => new Response('<html>asset</html>', { headers: { 'Content-Type': 'text/html' } }) },
};

const origin = 'https://bloxyunbox.test';
let failures = 0;
function check(name, ok, extra) {
  if (!ok) failures += 1;
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (extra ? '  ' + JSON.stringify(extra).slice(0, 220) : ''));
}

const lastGameCall = new Map();
/* Test helper: a sync that raises gems or adds pets is funded through the game
   credit ledger (the same row a checked game report fills). Pass credit:false to
   test the raw guard, and pace:false to skip the game report gap. */
async function call(path, { method = 'GET', body, headers = {}, credit = true, pace = true } = {}) {
  if (path === '/api/wallet/game' && method === 'POST') {
    const key = String(headers.Authorization || '');
    if (pace !== false) {
      const wait = 330 - (Date.now() - (lastGameCall.get(key) || 0));
      if (wait > 0) await new Promise((res) => setTimeout(res, wait));
    }
    lastGameCall.set(key, Date.now());
  }
  if (path === '/api/wallet/sync' && body && headers.Authorization) {
    const wr = await call('/api/wallet', { headers, credit: false });
    if (wr.status === 200 && wr.json && wr.json.wallet) {
      const w = wr.json.wallet;
      if (body.rev === undefined) body = { ...body, rev: w.rev };
      if (credit) {
        const need = Math.max(0, Math.floor(+body.gems || 0) - Math.max(0, Math.floor(+w.gems || 0)));
        const havePets = new Set((w.pets || []).map((p) => String(p.uid)));
        const newPets = Array.isArray(body.pets) ? body.pets.filter((p) => p && p.uid && !havePets.has(String(p.uid))) : [];
        if (need > 0 || newPets.length) {
          const row = db.prepare('SELECT credit, pet_credit FROM wallet_game_credit WHERE roblox_id = ?').get(String(w.roblox_id)) || { credit: 0, pet_credit: 0 };
          db.prepare('INSERT INTO wallet_game_credit (roblox_id, credit, pet_credit, last_report, updated_at) VALUES (?, ?, ?, 0, ?) ON CONFLICT(roblox_id) DO UPDATE SET credit = excluded.credit, pet_credit = excluded.pet_credit')
            .run(String(w.roblox_id), Math.max(Number(row.credit) || 0, need), Math.max(Number(row.pet_credit) || 0, newPets.length ? 1e12 : 0), Date.now());
        }
      }
    }
  }
  const req = new Request(origin + path, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: origin, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await worker.fetch(req, env);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {}
  return { status: res.status, json, text };
}

const BOT = { 'X-Bot-Key': 'test-bot-key' };

// ── existing routes still work ────────────────────────────────────────────
let r = await call('/api/version');
check('version route still works', r.json.ok === true && /^\d+\.\d+$/.test(r.json.version), r.json);
check('version route returns a build id for auto refresh', r.json.ok === true && typeof r.json.build === 'string' && r.json.build.length > 0, r.json);

r = await call('/api/chat');
check('chat route still answers (or 503 without schema)', r.status === 200 || r.status === 503, r.json);
db.prepare("INSERT INTO chat_messages (author, name, lv, avatar, text, created_at) VALUES ('r:7007398', 'OldChatter', 1, '', 'old chat message', ?)").run(Date.now() - 31 * 60 * 1000);
db.prepare("INSERT INTO chat_messages (author, name, lv, avatar, text, created_at) VALUES ('r:7007398', 'OldChatter', 1, '', 'fresh chat message', ?)").run(Date.now() - 5 * 60 * 1000);
r = await call('/api/chat');
check('chat hides messages older than 30 minutes and keeps newer ones', r.status === 200 && r.json.ok === true && (r.json.messages || []).some((m) => m.text === 'fresh chat message') && !(r.json.messages || []).some((m) => m.text === 'old chat message'), (r.json.messages || []).map((m) => m.text));
const CHAT_CLEAN_SESSION = { Authorization: 'Bearer ' + sessionToken('7007397', 'ChatCleaner') };
r = await call('/api/chat', { method: 'POST', headers: CHAT_CLEAN_SESSION, body: { text: 'chat cleanup trigger', name: 'ChatCleaner' } });
const oldChatLeft = db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE text = 'old chat message'").get();
check('old chat rows are deleted from the database', oldChatLeft.n === 0, oldChatLeft);

// ── wallet not configured fallback ────────────────────────────────────────
const bare = { DB, ASSETS: env.ASSETS };
const bareRes = await worker.fetch(new Request(origin + '/api/wallet', { headers: { Authorization: 'Bearer 123.abc' } }), bare);
check('unconfigured env answers 503 instead of crashing', bareRes.status === 503 && (await bareRes.json()).error === 'wallet_not_configured');

// ── bot auth ──────────────────────────────────────────────────────────────
r = await call('/api/bot/heartbeat', { method: 'POST', body: { bot: 'BloxyDep1' } });
check('bot route rejects missing key', r.status === 401, r.json);

r = await call('/api/bot/heartbeat', { method: 'POST', headers: BOT, body: { bot: 'BloxyDep1', gems: 5000000, version: 'bloxy-1.0', role: 'both', transport: 'both' } });
check('bot heartbeat accepted', r.status === 200 && r.json.ok === true, r.json);

const realFetchForBots = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const u = String(typeof input === 'string' ? input : input.url);
  if (u.startsWith('https://users.roblox.com/v1/users/')) return new Response(JSON.stringify({ id: 12285083656, name: 'Bloxyturn_1', displayName: 'Bloxyturn_1' }), { headers: { 'Content-Type': 'application/json' } });
  if (u.startsWith('https://thumbnails.roblox.com/')) return new Response(JSON.stringify({ data: [{ state: 'Completed', imageUrl: 'https://example.test/avatar.png' }] }), { headers: { 'Content-Type': 'application/json' } });
  return realFetchForBots(input, init);
};
r = await call('/api/bots');
globalThis.fetch = realFetchForBots;
check('bot shows online on the site', r.status === 200 && r.json.online === 1 && r.json.bots[0].name === 'BloxyDep1', r.json.bots);
check('bot list carries the Roblox profile and avatar', r.json.bot_id === '12285083656' && r.json.bot && r.json.bot.username === 'Bloxyturn_1' && r.json.avatar === 'https://example.test/avatar.png', { bot: r.json.bot, avatar: r.json.avatar });

// online status follows recent bot activity from Roblox: silence makes it offline, any bot call refreshes it
db.prepare("UPDATE wallet_bots SET last_seen = ? WHERE name = 'BloxyDep1'").run(Date.now() - 70000);
r = await call('/api/bots');
check('bot is offline after 60 s without bot activity', r.status === 200 && r.json.online === 0 && r.json.bots[0].online === false && r.json.bots[0].status_label === 'Offline', r.json.bots);
r = await call('/api/bot/queue?bot=BloxyDep1', { headers: { ...BOT, 'X-Bot-Name': 'BloxyDep1' } });
check('queue poll from the bot is accepted', r.status === 200 && r.json.ok === true, r.json);
r = await call('/api/bots');
check('bot activity brings it back online', r.status === 200 && r.json.online === 1 && r.json.bots[0].online === true && r.json.bots[0].status_label === 'Online', r.json.bots);

// ── session ───────────────────────────────────────────────────────────────
const TEST_SESSION = { Authorization: 'Bearer ' + sessionToken('123456789', 'Tester') };

r = await call('/api/wallet/session', { method: 'POST', body: { roblox_id: '123456789', username: 'Tester' } });
check('wallet session needs a verified session token', r.status === 401 && r.json.error === 'verify_first', r.json);

r = await call('/api/wallet/session', { method: 'POST', headers: { Authorization: 'Bearer ' + sessionToken('987654321', 'Other') }, body: { roblox_id: '123456789', username: 'Tester' } });
check('wallet session rejects a token for another account', r.status === 401 && r.json.error === 'wrong_account', r.json);

r = await call('/api/wallet/session', { method: 'POST', body: { roblox_id: 'abc', username: 'Tester' } });
check('session rejects a non numeric id', r.status === 400, r.json);

r = await call('/api/wallet/session', { method: 'POST', headers: TEST_SESSION, body: { roblox_id: '123456789', username: 'Mallory' } });
check('session issues a token for the verified account', r.status === 200 && typeof r.json.wallet === 'object' && r.json.wallet.username === 'Tester', r.json);
const token = r.json.token;
const AUTH = { Authorization: 'Bearer ' + token };

// ── deposit / withdraw queues ─────────────────────────────────────────────
r = await call('/api/wallet/queue', { method: 'POST', body: { kind: 'deposit' } });
check('queue join needs a wallet token', r.status === 401, r.json);
r = await call('/api/bot/queue');
check('bot queue needs a bot key', r.status === 401, r.json);
r = await call('/api/wallet/queue', { method: 'POST', headers: AUTH, body: { kind: 'deposit' } });
check('first deposit queue join is #1', r.json.ok === true && r.json.queue.position === 1 && r.json.queue.ahead === 0 && r.json.queue.count === 1, r.json);
const Q2_SESSION = { Authorization: 'Bearer ' + sessionToken('7007001', 'Queuer2') };
r = await call('/api/wallet/session', { method: 'POST', headers: Q2_SESSION, body: { roblox_id: '7007001', username: 'Queuer2' } });
const Q2_AUTH = { Authorization: 'Bearer ' + r.json.token };
r = await call('/api/wallet/queue', { method: 'POST', headers: Q2_AUTH, body: { kind: 'deposit' } });
check('second deposit queue join is #2', r.json.ok === true && r.json.queue.position === 2 && r.json.queue.ahead === 1 && r.json.queue.count === 2, r.json);
r = await call('/api/wallet/queue', { method: 'POST', headers: Q2_AUTH, body: { kind: 'deposit' } });
check('pressing deposit again keeps the queue position', r.json.queue.position === 2 && r.json.queue.count === 2, r.json);
r = await call('/api/bot/queue', { headers: BOT });
check('bot queue lists both deposit users in order', r.json.ok === true && r.json.counts.deposit === 2 && r.json.queue.length === 2 && r.json.queue[0].username === 'Tester' && r.json.queue[0].kind === 'deposit' && r.json.queue[0].position === 1 && r.json.queue[1].position === 2, r.json.queue);

r = await call('/api/wallet', { headers: { Authorization: 'Bearer 123456789.deadbeef' } });
check('forged token rejected', r.status === 401, r.json);

r = await call('/api/wallet', { headers: AUTH });
check('wallet starts empty', r.status === 200 && r.json.wallet.gems === 0 && r.json.wallet.pets.length === 0, r.json.wallet);

// ── deposits ──────────────────────────────────────────────────────────────
r = await call('/api/bot/deposit', {
  method: 'POST', headers: BOT,
  body: { deposits: [{ uuid: 'trade-1-99-g', roblox_id: '123456789', username: 'Tester', qty: 25000000, source: 'trade' }] },
});
check('gem deposit credited', r.json.results['trade-1-99-g'] === 'credited', r.json);
r = await call('/api/bot/queue', { headers: BOT });
check('credited deposit removes that user from the deposit queue', r.json.queue.length === 1 && r.json.queue[0].username === 'Queuer2' && r.json.queue[0].position === 1, r.json.queue);
r = await call('/api/wallet/queue', { method: 'POST', headers: Q2_AUTH, body: { kind: 'deposit' } });
check('queue position moves up when the user ahead deposits', r.json.queue.position === 1 && r.json.queue.ahead === 0, r.json);

r = await call('/api/bot/deposit', {
  method: 'POST', headers: BOT,
  body: { deposits: [{ uuid: 'trade-1-99-p1', roblox_id: '123456789', username: 'Tester', pet: 'Huge Bandana Shiba', pt: 0, sh: false, source: 'trade' }] },
});
check('pet deposit credited at live RAP value', r.json.results['trade-1-99-p1'] === 'credited', r.json);

r = await call('/api/bot/deposit', {
  method: 'POST', headers: BOT,
  body: { deposits: [{ uuid: 'trade-1-99-g', roblox_id: '123456789', username: 'Tester', qty: 25000000 }] },
});
check('replayed deposit is a duplicate', r.json.results['trade-1-99-g'] === 'duplicate', r.json);

r = await call('/api/bot/deposit', {
  method: 'POST', headers: BOT,
  body: { deposits: [{ uuid: 'x1', roblox_id: '123456789', username: 'Tester', pet: 'Huge Not A Pet', pt: 0, sh: false }] },
});
check('unknown pet is held, not credited', r.json.results.x1 === 'unknown_pet', r.json);

r = await call('/api/wallet', { headers: AUTH });
const w = r.json.wallet;
check('wallet has the deposit', w.gems === 25000000 && w.pets.length === 1, { gems: w.gems, pets: w.pets });
check('pet priced from live RAP', w.pets[0].value === 24767558 && w.pets[0].name === 'Huge Bandana Shiba' && w.pets[0].variant === 'Normal', w.pets[0]);
check('wager requirement set from deposit', w.wager_required === 25000000 && w.wager_left === 25000000, { need: w.wager_required, left: w.wager_left });

// ── sync from the page ────────────────────────────────────────────────────
const petUid = w.pets[0].uid;
r = await call('/api/wallet/sync', {
  method: 'POST', headers: AUTH,
  body: { gems: 40000000, wagered: 10000000, username: 'Tester', pets: [{ uid: petUid, name: 'Huge Bandana Shiba', variant: 'Normal', value: 24767558 }] },
});
check('sync applies gems and wagered', r.json.wallet.gems === 40000000 && r.json.wallet.wagered === 10000000, { gems: r.json.wallet.gems, wagered: r.json.wallet.wagered });
check('sync keeps the deposited pet', r.json.wallet.pets.length === 1, r.json.wallet.pets);

r = await call('/api/wallet/sync', {
  method: 'POST', headers: AUTH,
  body: { gems: 40000000, wagered: 10000000, username: 'Mallory', pets: [{ uid: petUid, name: 'Huge Bandana Shiba', variant: 'Normal', value: 24767558 }] },
});
check('sync cannot change the payout username', r.status === 200 && r.json.wallet.username === 'Tester', r.json.wallet && r.json.wallet.username);

// a game win adds a pet on the page
r = await call('/api/wallet/sync', {
  method: 'POST', headers: AUTH,
  body: { gems: 40000000, wagered: 10000000, username: 'Tester', pets: [{ uid: petUid, name: 'Huge Bandana Shiba', variant: 'Normal', value: 24767558 }, { uid: 'witem-win-1', name: 'Huge Cat', variant: 'Normal', value: 30000000 }] },
});
check('sync adds a page-side pet', r.json.wallet.pets.length === 2, r.json.wallet.pets.map((p) => p.name));

// ── withdrawals ───────────────────────────────────────────────────────────
r = await call('/api/wallet/withdraw', { method: 'POST', headers: AUTH, body: { type: 'gems', amount: 500000, transport: 'mailbox' } });
check('gem withdrawal under minimum refused', r.json.error === 'amount_too_small', r.json);

r = await call('/api/wallet/withdraw', { method: 'POST', headers: AUTH, body: { type: 'gems', amount: 5000000, transport: 'mailbox' } });
check('gem withdrawal with wager left refused', r.json.error === 'wager_required', r.json);

r = await call('/api/wallet/sync', {
  method: 'POST', headers: AUTH,
  body: { gems: 40000000, wagered: 25000000, username: 'Tester', pets: [{ uid: petUid, name: 'Huge Bandana Shiba', variant: 'Normal', value: 24767558 }, { uid: 'witem-win-1', name: 'Huge Cat', variant: 'Normal', value: 30000000 }] },
});
r = await call('/api/wallet/withdraw', { method: 'POST', headers: AUTH, body: { type: 'gems', amount: 5000000, transport: 'mailbox' } });
check('gem withdrawal accepted once wagered', r.json.ok === true && r.json.wallet.gems === 35000000, { ok: r.json.ok, gems: r.json.wallet && r.json.wallet.gems, err: r.json.error });
const wdGems = r.json.withdrawal.id;
check('withdrawal assigned to the online bot', r.json.withdrawal.bot === 'BloxyDep1', r.json.withdrawal);
check('withdrawing adds the user to the withdraw queue', r.json.queue && r.json.queue.kind === 'withdraw' && r.json.queue.position === 1 && r.json.queue.ahead === 0 && r.json.queue.in_queue === true, r.json.queue);

r = await call('/api/wallet/withdraw', { method: 'POST', headers: AUTH, body: { type: 'pet', pet_uid: petUid, transport: 'trade' } });
check('pet withdrawal holds the pet', r.json.ok === true && r.json.wallet.pets.length === 1, { ok: r.json.ok, pets: r.json.wallet && r.json.wallet.pets.length });
const wdPet = r.json.withdrawal.id;

r = await call('/api/wallet/withdraw', { method: 'POST', headers: AUTH, body: { type: 'pet', pet_uid: petUid, transport: 'trade' } });
check('same pet cannot be withdrawn twice', r.json.error === 'pet_not_in_wallet', r.json);



// a stale tab syncs the old pet list: the held pet must not come back
r = await call('/api/wallet/sync', {
  method: 'POST', headers: AUTH,
  body: { gems: 35000000, wagered: 25000000, username: 'Tester', pets: [{ uid: petUid, name: 'Huge Bandana Shiba', variant: 'Normal', value: 24767558 }, { uid: 'witem-win-1', name: 'Huge Cat', variant: 'Normal', value: 30000000 }] },
});
check('stale sync cannot restore a held pet', r.json.wallet.pets.length === 1 && r.json.wallet.withdrawing.length === 1, { owned: r.json.wallet.pets.length, held: r.json.wallet.withdrawing.length });

r = await call('/api/bot/withdrawals?bot=BloxyDep1', { headers: BOT });
check('bot sees both jobs', r.json.count === 2, r.json.withdrawals.map((x) => x.type));

// a second player joins the withdraw queue
await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'queue-2-g', roblox_id: '7007001', username: 'Queuer2', qty: 1000000, source: 'trade' }] } });
await call('/api/wallet/sync', { method: 'POST', headers: Q2_AUTH, body: { gems: 1000000, wagered: 1000000, username: 'Queuer2', pets: [] } });
r = await call('/api/wallet/withdraw', { method: 'POST', headers: Q2_AUTH, body: { type: 'gems', amount: 1000000, transport: 'trade' } });
check('second withdrawer is #2 in the withdraw queue', r.json.ok === true && r.json.queue && r.json.queue.position === 2 && r.json.queue.ahead === 1, r.json);
const wdQ2 = r.json.withdrawal.id;
r = await call('/api/bot/queue', { headers: BOT });
check('bot queue shows both withdraw users in order', r.json.counts.withdraw === 2 && r.json.queue.filter((q) => q.kind === 'withdraw').map((q) => q.username).join(',') === 'Tester,Queuer2', r.json.queue);
db.prepare("UPDATE wallet_queue SET expires_at = ? WHERE kind = 'withdraw'").run(Date.now() - 1000);
r = await call('/api/bot/queue', { headers: BOT });
check('pending withdrawers stay in the withdraw queue after expiry', r.json.counts.withdraw === 2 && r.json.queue.filter((q) => q.kind === 'withdraw').map((q) => q.username).join(',') === 'Tester,Queuer2', r.json.queue);

r = await call('/api/bot/processed', { method: 'POST', headers: BOT, body: { withdrawals: { [wdGems]: 'tx-1', [wdPet]: 'tx-2' } } });
check('payouts confirmed', r.json.processed_count === 2, r.json);
r = await call('/api/bot/queue', { headers: BOT });
check('paid withdrawal removes that user from the withdraw queue', r.json.counts.withdraw === 1 && r.json.queue.some((q) => q.kind === 'withdraw' && q.username === 'Queuer2' && q.position === 1), r.json.queue);
r = await call('/api/bot/processed', { method: 'POST', headers: BOT, body: { withdrawals: { [wdQ2]: 'tx-q2' } } });
check('withdraw queue is empty after all payouts', r.json.processed_count === 1 && (await call('/api/bot/queue', { headers: BOT })).json.counts.withdraw === 0, r.json);

r = await call('/api/wallet', { headers: AUTH });
check('paid pet removed from the wallet', r.json.wallet.pets.length === 1 && r.json.wallet.withdrawing.length === 0, { pets: r.json.wallet.pets.length, held: r.json.wallet.withdrawing.length });

r = await call('/api/bot/withdrawals?bot=BloxyDep1', { headers: BOT });
check('queue is empty after payout', r.json.count === 0, r.json);

// failed path returns the gems
r = await call('/api/wallet/withdraw', { method: 'POST', headers: AUTH, body: { type: 'gems', amount: 2000000, transport: 'trade' } });
const wdFail = r.json.withdrawal.id;
const gemsAfterHold = r.json.wallet.gems;
r = await call('/api/bot/failed', { method: 'POST', headers: BOT, body: { withdrawals: { [wdFail]: { reason: 'no username', permanent: true } } } });
r = await call('/api/wallet', { headers: AUTH });
check('permanent failure returns the gems', r.json.wallet.gems === gemsAfterHold + 2000000, { before: gemsAfterHold, after: r.json.wallet.gems });

// no_stock puts it back in the queue
r = await call('/api/wallet/withdraw', { method: 'POST', headers: AUTH, body: { type: 'gems', amount: 1000000, transport: 'trade' } });
const wdStock = r.json.withdrawal.id;
r = await call('/api/bot/failed', { method: 'POST', headers: BOT, body: { withdrawals: { [wdStock]: { reason: 'bot out of gems', no_stock: true } } } });
r = await call('/api/bot/withdrawals?bot=BloxyDep1', { headers: BOT });
check('no_stock job is still available', r.json.count === 1 && r.json.withdrawals[0].id === wdStock, r.json.withdrawals);

// ── cancel deposit / withdrawal from the queue notification ───────────────
const CANCEL_SESSION = { Authorization: 'Bearer ' + sessionToken('8080808', 'Canceller') };
r = await call('/api/wallet/session', { method: 'POST', headers: CANCEL_SESSION, body: { roblox_id: '8080808' } });
const CANCEL_AUTH = { Authorization: 'Bearer ' + r.json.token };
await call('/api/wallet/sync', { method: 'POST', headers: CANCEL_AUTH, body: { gems: 10000000, wagered: 10000000, username: 'Canceller', pets: [{ uid: 'can-pet-1', name: 'Huge Cat', variant: 'Normal', value: 30000000 }] } });
r = await call('/api/wallet/queue', { method: 'POST', headers: CANCEL_AUTH, body: { kind: 'deposit' } });
check('Canceller joins the deposit queue', r.json.ok === true && r.json.queue && r.json.queue.in_queue === true, r.json);
r = await call('/api/wallet/queue/cancel', { method: 'POST', headers: CANCEL_AUTH, body: { kind: 'deposit' } });
check('cancel deposit leaves the deposit queue', r.status === 200 && r.json.ok === true && r.json.queue && r.json.queue.in_queue === false, r.json);
r = await call('/api/bot/queue', { headers: BOT });
check('cancelled depositor is not sent to the bot', !r.json.queue.some((q) => q.kind === 'deposit' && q.username === 'Canceller'), r.json.queue);
r = await call('/api/wallet/withdraw', { method: 'POST', headers: CANCEL_AUTH, body: { type: 'gems', amount: 2000000, transport: 'trade' } });
check('Canceller queues a gem withdrawal', r.json.ok === true && r.json.wallet.gems === 8000000, r.json);
r = await call('/api/wallet/withdraw', { method: 'POST', headers: CANCEL_AUTH, body: { type: 'pet', pet_uid: 'can-pet-1', transport: 'trade' } });
check('Canceller queues a pet withdrawal', r.json.ok === true && r.json.wallet.withdrawing.length === 1, r.json);
r = await call('/api/wallet/queue/cancel', { method: 'POST', headers: CANCEL_AUTH, body: { kind: 'withdraw' } });
check('cancel withdrawal refunds gems and returns the pet', r.status === 200 && r.json.ok === true && r.json.cancelled === 2 && r.json.wallet.gems === 10000000 && r.json.wallet.pets.length === 1 && r.json.wallet.withdrawing.length === 0, { cancelled: r.json.cancelled, gems: r.json.wallet && r.json.wallet.gems, pets: r.json.wallet && r.json.wallet.pets.length, held: r.json.wallet && r.json.wallet.withdrawing.length, err: r.json.error });
r = await call('/api/bot/withdrawals?bot=BloxyDep1', { headers: BOT });
check('cancelled withdrawals are not sent to the bot', !r.json.withdrawals.some((x) => x.username === 'Canceller'), r.json.withdrawals);
r = await call('/api/bot/queue', { headers: BOT });
check('cancelled withdrawer leaves the withdraw queue', !r.json.queue.some((q) => q.kind === 'withdraw' && q.username === 'Canceller'), r.json.queue);
r = await call('/api/wallet/queue/cancel', { method: 'POST', body: { kind: 'withdraw' } });
check('cancel needs a wallet token', r.status === 401, r.json);
r = await call('/api/wallet/withdraw', { method: 'POST', headers: CANCEL_AUTH, body: { type: 'gems', amount: 1000000, transport: 'trade' } });
const wdSent = r.json.withdrawal.id;
db.prepare("UPDATE wallet_withdrawals SET status = 'sent' WHERE id = ?").run(wdSent);
r = await call('/api/wallet/queue/cancel', { method: 'POST', headers: CANCEL_AUTH, body: { kind: 'withdraw' } });
check('withdrawal already in progress cannot be cancelled', r.status === 409 && r.json.error === 'withdraw_in_progress', r.json);
db.prepare('DELETE FROM wallet_withdrawals WHERE id = ?').run(wdSent);
db.prepare("UPDATE wallet_users SET gems = 10000000 WHERE roblox_id = '8080808'").run();
db.prepare("DELETE FROM wallet_queue WHERE roblox_id = '8080808'").run();
r = await call('/api/wallet/withdraw', { method: 'POST', headers: CANCEL_AUTH, body: { type: 'gems', amount: 1000000, transport: 'trade' } });
const wdLate = r.json.withdrawal.id;
r = await call('/api/wallet/queue/cancel', { method: 'POST', headers: CANCEL_AUTH, body: { kind: 'withdraw' } });
check('cancelled withdrawal is refunded', r.json.ok === true && r.json.cancelled === 1 && r.json.wallet.gems === 10000000, { gems: r.json.wallet && r.json.wallet.gems, cancelled: r.json.cancelled });
r = await call('/api/bot/processed', { method: 'POST', headers: BOT, body: { withdrawals: { [wdLate]: 'late-tx' } } });
r = await call('/api/wallet', { headers: CANCEL_AUTH });
check('a payout delivered after cancel is not doubled', r.json.wallet.gems === 9000000, r.json.wallet.gems);

// ── bot log + catalog ─────────────────────────────────────────────────────
r = await call('/api/bot/log', { method: 'POST', headers: BOT, body: { bot: 'BloxyDep1', lines: [{ level: 'info', tag: 'DEPOSIT', msg: 'claimed uuid=abc' }] } });
check('bot log accepted', r.json.ok === true, r.json);

r = await call('/api/bot/pets', { headers: BOT });
check('cosmic fallback catalogue still served to the bot', r.json.pets.length === 119, { n: r.json.pets.length, first: r.json.pets[0] });

r = await call('/api/bot/rap', { headers: BOT });
const rapRows = r.json.pets || [];
const rapFind = (name, variant) => rapRows.find((p) => p.name === name && p.variant === variant);
const htgRap = new Map();
for (const p of rapRows) {
  if (!/^(Huge|Titanic|Gargantuan)\s/i.test(p.name)) continue;
  if (!htgRap.has(p.name)) htgRap.set(p.name, new Set());
  htgRap.get(p.name).add(p.variant);
}
const htgAllVariants = htgRap.size > 0 && [...htgRap.values()].every((s) => s.size === 6);
check('RAP catalogue lists every Huge, Titanic and Gargantuan with all six variants',
  r.status === 200 && r.json.ok === true && r.json.source === 'rap' &&
  rapFind('Huge Cat', 'Normal') && rapFind('Huge Cat', 'Normal').value === 15545636114 && rapFind('Huge Cat', 'Normal').thumbnail_id === '111' &&
  rapFind('Huge Cat', 'Rainbow') && rapFind('Huge Cat', 'Rainbow').value === 37340951910 &&
  rapFind('Titanic Hippomint', 'Shiny Rainbow') && rapFind('Titanic Hippomint', 'Shiny Rainbow').value === 68860000000 &&
  rapFind('Titanic Hippomint', 'Shiny Golden') && rapFind('Titanic Hippomint', 'Shiny Golden').value > 0 &&
  rapFind('Gargantuan Super Cat', 'Normal') && rapFind('Gargantuan Super Cat', 'Normal').value === 96871267998 &&
  rapFind('Huge Chroma Unicorn', 'Normal') && rapFind('Huge Chroma Unicorn', 'Normal').value > 0 &&
  rapFind('Huge Chroma Swan', 'Normal') && rapFind('Huge Chroma Swan', 'Normal').value > 0 &&
  rapFind('Huge Cocoa Husky', 'Normal') && rapFind('Huge Cocoa Husky', 'Normal').value > 0 &&
  htgAllVariants && rapRows.every((p) => p.value > 0),
  { count: r.json.count, source: r.json.source, htgPets: htgRap.size, allVariants: htgAllVariants, cat: rapFind('Huge Cat', 'Normal'), chroma: rapFind('Huge Chroma Unicorn', 'Normal') });

r = await call('/api/values?q=' + encodeURIComponent('Titanic Hippomint'));
check('values API lists all six variants for a Huge, Titanic or Gargantuan pet',
  r.json.ok === true && r.json.source === 'rap' &&
  r.json.pets.length === 6 && r.json.pets.every((p) => p.name === 'Titanic Hippomint' && p.value > 0) &&
  r.json.pets.some((p) => p.variant === 'Shiny Rainbow' && p.value === 68860000000) && r.json.pets.some((p) => p.variant === 'Shiny Golden' && p.value > 0),
  r.json.pets);

r = await call('/api/pets/assets');
check('pets assets API returns thumbnails for wallet pets',
  r.status === 200 && r.json.ok === true && r.json.assets &&
  r.json.assets['huge cat'] === '111' && r.json.assets['titanic hippomint'] === '222' &&
  r.json.assets['golden huge cat'] === '777' && r.json.assets['gargantuan super cat'] === '444',
  { count: r.json.count, huge: r.json.assets && r.json.assets['huge cat'], golden: r.json.assets && r.json.assets['golden huge cat'] });

// ── RAP pricing for every variant, gems 1:1, missing/zero-RAP/chroma estimated, long names kept ──
const VAR_SESSION = { Authorization: 'Bearer ' + sessionToken('7007007', 'VariantOwner') };
const wait = (ms) => new Promise((res) => setTimeout(res, ms));
r = await call('/api/wallet/session', { method: 'POST', headers: VAR_SESSION, body: { roblox_id: '7007007' } });
const VAR_AUTH = { Authorization: 'Bearer ' + r.json.token };
check('variant test wallet opens empty', r.status === 200 && r.json.wallet.pets.length === 0 && r.json.wallet.gems === 0, r.json.wallet);

r = await call('/api/bot/deposit', {
  method: 'POST', headers: BOT,
  body: { deposits: [
    { uuid: 'v-gold-cat', roblox_id: '7007007', username: 'VariantOwner', pet: 'Huge Cat', pt: 1, sh: false, source: 'trade' },
    { uuid: 'v-rainbow-cat', roblox_id: '7007007', username: 'VariantOwner', pet: 'Huge Cat', pt: 2, sh: false, source: 'trade' },
    { uuid: 'v-shiny-hippo', roblox_id: '7007007', username: 'VariantOwner', pet: 'Titanic Hippomint', pt: 1, sh: true, source: 'trade' },
    { uuid: 'v-hippo-sr', roblox_id: '7007007', username: 'VariantOwner', pet: 'Titanic Hippomint', pt: 2, sh: true, source: 'trade' },
    { uuid: 'v-long', roblox_id: '7007007', username: 'VariantOwner', pet: 'Gargantuan Meebo In A Spaceship', pt: 2, sh: true, source: 'trade' },
    { uuid: 'v-prefixed', roblox_id: '7007007', username: 'VariantOwner', pet: 'Golden Huge Cat', variant: 'Golden', source: 'mailbox' },
    { uuid: 'v-super', roblox_id: '7007007', username: 'VariantOwner', pet: 'Gargantuan Super Cat', pt: 0, sh: false, source: 'trade' },
    { uuid: 'v-chroma', roblox_id: '7007007', username: 'VariantOwner', pet: 'Huge Chroma Unicorn', pt: 0, sh: false, source: 'trade' },
    { uuid: 'v-chroma-swan', roblox_id: '7007007', username: 'VariantOwner', pet: 'Huge Chroma Swan', pt: 0, sh: false, source: 'trade' },
    { uuid: 'v-cocoa', roblox_id: '7007007', username: 'VariantOwner', pet: 'Huge Cocoa Husky', pt: 0, sh: false, source: 'trade' },
    { uuid: 'v-cosmic', roblox_id: '7007007', username: 'VariantOwner', pet: 'Huge Marshmallow Kitsune', pt: 0, sh: false, source: 'trade' },
    { uuid: 'v-gems', roblox_id: '7007007', username: 'VariantOwner', qty: 1234567, source: 'trade' },
  ] },
});
check('variant deposits credited, including missing-variant, zero-RAP and chroma Huge pets',
  r.json.results['v-gold-cat'] === 'credited' && r.json.results['v-rainbow-cat'] === 'credited' && r.json.results['v-shiny-hippo'] === 'credited' &&
  r.json.results['v-hippo-sr'] === 'credited' && r.json.results['v-long'] === 'credited' && r.json.results['v-prefixed'] === 'credited' &&
  r.json.results['v-super'] === 'credited' && r.json.results['v-chroma'] === 'credited' && r.json.results['v-chroma-swan'] === 'credited' && r.json.results['v-cocoa'] === 'credited' &&
  r.json.results['v-cosmic'] === 'credited' && r.json.results['v-gems'] === 'credited', r.json.results);
const shinyGoldRow = db.prepare("SELECT status, value FROM wallet_deposits WHERE uuid = 'v-shiny-hippo'").get();
check('missing variant is credited at an estimated value', !!shinyGoldRow && shinyGoldRow.status === 'credited' && shinyGoldRow.value > 0, shinyGoldRow);
const chromaRow = db.prepare("SELECT status, value FROM wallet_deposits WHERE uuid = 'v-chroma'").get();
check('chroma Huge is credited at its estimated value', !!chromaRow && chromaRow.status === 'credited' && chromaRow.value > 0, chromaRow);
const cocoaRow = db.prepare("SELECT status, value FROM wallet_deposits WHERE uuid = 'v-cocoa'").get();
check('zero-RAP Huge is credited at its estimated value', !!cocoaRow && cocoaRow.status === 'credited' && cocoaRow.value > 0, cocoaRow);

r = await call('/api/wallet', { headers: VAR_AUTH });
const vw = r.json.wallet;
const petNamed = (name) => (vw.pets || []).find((p) => p.name === name);
check('gems deposit is credited 1:1 to the wallet', vw.gems === 1234567, vw.gems);
check('golden Huge Cat gets the golden RAP value', petNamed('Golden Huge Cat') && petNamed('Golden Huge Cat').value === 20000000000 && petNamed('Golden Huge Cat').variant === 'Golden', petNamed('Golden Huge Cat'));
check('rainbow Huge Cat gets the rainbow RAP value', petNamed('Rainbow Huge Cat') && petNamed('Rainbow Huge Cat').value === 37340951910 && petNamed('Rainbow Huge Cat').variant === 'Rainbow', petNamed('Rainbow Huge Cat'));
check('shiny rainbow Titanic Hippomint gets its own RAP value', petNamed('Shiny Rainbow Titanic Hippomint') && petNamed('Shiny Rainbow Titanic Hippomint').value === 68860000000 && petNamed('Shiny Rainbow Titanic Hippomint').variant === 'Shiny Rainbow', petNamed('Shiny Rainbow Titanic Hippomint'));
check('long pet name is not cut at 32 characters', petNamed('Shiny Rainbow Gargantuan Meebo In A Spaceship') && petNamed('Shiny Rainbow Gargantuan Meebo In A Spaceship').value === 55555555555, vw.pets.map((p) => p.name));
check('gargantuan pet gets its RAP value', petNamed('Gargantuan Super Cat') && petNamed('Gargantuan Super Cat').value === 96871267998, petNamed('Gargantuan Super Cat'));
check('pet missing from the live feed uses the Cosmic fallback price', petNamed('Huge Marshmallow Kitsune') && petNamed('Huge Marshmallow Kitsune').value === 21410000, petNamed('Huge Marshmallow Kitsune'));
const dupCat = vw.pets.filter((p) => p.name === 'Golden Huge Cat');
check('wallet holds exactly the eleven credited pets', vw.pets.length === 11 && dupCat.length === 2, { n: vw.pets.length, names: vw.pets.map((p) => p.name) });

// ── upgrader pool: bot inventory H/T/G stacks minus copies held in wallets ──
r = await call('/api/bot/inventory', {
  method: 'POST', headers: BOT,
  body: { bot: 'BloxyDep1', version: 'bloxy-1.4', gems: 4321000, pets: [
    { name: 'Huge Cat', pt: 2, sh: false, count: 1 },
    { name: 'Huge Cat', pt: 1, sh: false, count: 3 },
    { name: 'Gargantuan Meebo In A Spaceship', pt: 0, sh: false, count: 3 },
    { name: 'Gargantuan Meebo In A Spaceship', pt: 2, sh: true, count: 2 },
    { name: 'Huge Chroma Swan', pt: 0, sh: false, count: 1 },
    { name: 'Titanic Hippomint', pt: 1, sh: true, count: 1 },
  ] },
});
check('bot inventory report accepted with real gems', r.status === 200 && r.json.ok === true && r.json.types === 6 && r.json.gems === 4321000, r.json);
r = await call('/api/upgrader/pets');
const upPets = r.json.pets || [];
const upFind = (name) => upPets.find((p) => p.name === name);
check('upgrader gem stock shows the gems the bot reported', r.json.gems === 4321000, r.json.gems);
const houseRes = await call('/api/house/gems');
const house = houseRes.json || {};
const houseOwed = db.prepare('SELECT COALESCE(SUM(gems), 0) AS gems FROM wallet_users').get().gems;
const houseHold = db.prepare("SELECT COALESCE(SUM(amount), 0) AS gems FROM wallet_withdrawals WHERE type = 'gems' AND status IN ('queued', 'sent')").get().gems;
check('house gems come from the bots own balance minus what is already queued to leave',
  houseRes.status === 200 && house.ok === true && house.known === true && house.bots === 1 && house.reported === 5000000 &&
  house.owed === houseOwed && house.pending === houseHold && house.gems === Math.max(0, 5000000 - houseHold) &&
  house.maxBet === Math.floor(Math.max(0, 5000000 - houseHold) / 2),
  { house, houseOwed, houseHold });
const houseOff = await worker.fetch(new Request(origin + '/api/house/gems', { headers: { Origin: origin } }), { DB, SESSION_SECRET });
check('house gems answers wallet_not_configured when the shared wallet is off', houseOff.status === 503 && (await houseOff.json()).error === 'wallet_not_configured', houseOff.status);
check('upgrader pool shows bot inventory copies minus wallet copies',
  r.status === 200 && r.json.ok === true && upPets.length === 3 &&
  upFind('Gargantuan Meebo In A Spaceship') && upFind('Gargantuan Meebo In A Spaceship').count === 3 && upFind('Gargantuan Meebo In A Spaceship').value > 0 && upFind('Gargantuan Meebo In A Spaceship').asset === '555' &&
  upFind('Shiny Rainbow Gargantuan Meebo In A Spaceship') && upFind('Shiny Rainbow Gargantuan Meebo In A Spaceship').count === 1 && upFind('Shiny Rainbow Gargantuan Meebo In A Spaceship').value === 55555555555 &&
  upFind('Golden Huge Cat') && upFind('Golden Huge Cat').count === 1 && upFind('Golden Huge Cat').value === 20000000000 && upFind('Golden Huge Cat').asset === '777' &&
  !upFind('Rainbow Huge Cat') && !upFind('Huge Chroma Swan') && !upFind('Shiny Golden Titanic Hippomint'),
  { count: upPets.length, names: upPets.map((p) => p.name + ' x' + p.count), gold: upFind('Golden Huge Cat') });

// losing a staked wallet pet removes the wallet row and frees one bot inventory copy for the pool
const varWallet = (await call('/api/wallet', { headers: VAR_AUTH })).json.wallet;
const loseGold = (varWallet.pets || []).find((p) => p.name === 'Golden Huge Cat');
r = await call('/api/upgrader/lose', { method: 'POST', headers: VAR_AUTH, body: { pets: [{ uid: loseGold.uid, name: 'Golden Huge Cat' }] } });
check('lost upgrader stake leaves the wallet and is stock-backed', r.status === 200 && r.json.ok === true && r.json.removed === 1 && (r.json.local || []).length === 0, r.json);
r = await call('/api/upgrader/pets');
const goldAfterLose = (r.json.pets || []).find((p) => p.name === 'Golden Huge Cat');
check('the lost pet is now one more unowned copy in the pool', !!goldAfterLose && goldAfterLose.count === 2, goldAfterLose);
r = await call('/api/upgrader/lose', { method: 'POST', body: { pets: [{ uid: loseGold.uid, name: 'Golden Huge Cat' }] } });
check('upgrader loss needs a wallet token', r.status === 401 && r.json.ok === false, r.status);
r = await call('/api/wallet', { headers: VAR_AUTH });
check('lost pet copy is gone from the wallet', (r.json.wallet.pets || []).filter((p) => p.name === 'Golden Huge Cat').length === 1 && (r.json.wallet.pets || []).length === 10, (r.json.wallet.pets || []).length);

// the withdrawal job carries the exact variant and the display name
const rainbowPet = petNamed('Rainbow Huge Cat');
r = await call('/api/wallet/withdraw', { method: 'POST', headers: VAR_AUTH, body: { type: 'pet', pet_uid: rainbowPet.uid, transport: 'trade' } });
check('variant pet withdrawal accepted', r.json.ok === true && r.json.withdrawal.type === 'pet', r.json);
const wdVar = r.json.withdrawal.id;
r = await call('/api/upgrader/pets');
check('a pet held for a withdrawal stays out of the upgrader pool', !(r.json.pets || []).some((p) => p.name === 'Rainbow Huge Cat'), (r.json.pets || []).map((p) => p.name));
r = await call('/api/bot/withdrawals?bot=BloxyDep1', { headers: BOT });
const varJob = (r.json.withdrawals || []).find((w) => w.id === wdVar);
check('withdrawal job has the display name and pt/sh from the variant', !!varJob && varJob.pet_name === 'Rainbow Huge Cat' && varJob.pt === 2 && !varJob.sh, varJob);
r = await call('/api/bot/processed', { method: 'POST', headers: BOT, body: { withdrawals: { [wdVar]: 'tx-v1' } } });
check('variant payout confirmed', r.json.processed_count === 1, r.json);
r = await call('/api/upgrader/pets');
const freed = (r.json.pets || []).find((p) => p.name === 'Rainbow Huge Cat');
check('a withdrawn pet freed from wallets returns to the bot inventory pool', r.status === 200 && !!freed && freed.count === 1 && freed.value === 37340951910, freed);

// a server-owned deposit can never be deleted by a page sync (stale tab, closed tab, second device)
const FRESH_SESSION = { Authorization: 'Bearer ' + sessionToken('7007008', 'Fresh') };
r = await call('/api/wallet/session', { method: 'POST', headers: FRESH_SESSION, body: { roblox_id: '7007008' } });
const FRESH_AUTH = { Authorization: 'Bearer ' + r.json.token };
r = await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'fresh-1', roblox_id: '7007008', username: 'Fresh', pet: 'Huge Bandana Shiba', pt: 0, sh: false, source: 'trade' }] } });
check('fresh deposit credited', r.json.results['fresh-1'] === 'credited', r.json);
r = await call('/api/wallet/sync', { method: 'POST', headers: FRESH_AUTH, body: { gems: 0, wagered: 0, pets: [] } });
check('stale sync with an empty pet list keeps the deposit', r.json.wallet.pets.length === 1 && r.json.wallet.pets[0].name === 'Huge Bandana Shiba' && r.json.wallet.pets[0].value === 24767558, r.json.wallet.pets);
const pagePet = { uid: 'witem-fresh-1', name: 'Huge Cat', variant: 'Normal', value: 30000000 };
r = await call('/api/wallet/sync', { method: 'POST', headers: FRESH_AUTH, body: { gems: 0, wagered: 0, pets: [pagePet] } });
check('page-side pet is added next to the deposit', r.json.wallet.pets.length === 2, r.json.wallet.pets.map((p) => p.name));
r = await call('/api/wallet', { headers: FRESH_AUTH });
check('wallet refresh shows both pets', r.json.wallet.pets.length === 2, r.json.wallet.pets.map((p) => p.name));
r = await call('/api/wallet/sync', { method: 'POST', headers: FRESH_AUTH, body: { gems: 0, wagered: 0, pets: [] } });
check('old tab sync drops its page-side pet but never the deposit', r.json.wallet.pets.length === 1 && r.json.wallet.pets[0].uid.indexOf('dep-') === 0 && r.json.wallet.pets[0].name === 'Huge Bandana Shiba', r.json.wallet.pets);
r = await call('/api/wallet/sync', { method: 'POST', headers: FRESH_AUTH, body: { gems: 0, wagered: 0, pets: [] } });
check('second empty sync still keeps the deposit', r.json.wallet.pets.length === 1 && r.json.wallet.pets[0].name === 'Huge Bandana Shiba', r.json.wallet.pets);

r = await call('/api/wallet/withdrawals', { headers: AUTH });
check('user sees withdrawal history', Array.isArray(r.json.withdrawals) && r.json.withdrawals.length >= 3, { n: r.json.withdrawals && r.json.withdrawals.length });

// ── Roblox verification: owner uses the group description or shout, others use the join flow ──
const realFetch = globalThis.fetch;
let mockShout = null;
let mockDesc = '';
let mockGroupDown = false;
let mockJoinMember = false;
let mockMembers = [
  { username: 'Pizzabot_123', role: { rank: 255, name: 'Owner' } },
  { username: 'Member1', role: { rank: 1, name: 'Member' } },
];
const groupInfo = () => ({
  id: 15251123, name: 'BLOXYUNBOX', description: mockDesc,
  owner: { userId: 2899090777, username: 'Pizzabot_123' },
  shout: mockShout ? { body: mockShout, poster: { userId: 2899090777, username: 'Pizzabot_123' } } : null,
});
const jsonRes = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
globalThis.fetch = async (input) => {
  const u = String(typeof input === 'string' ? input : input.url);
  if (/\/start\?id=2899090777$/.test(u)) return jsonRes({ error: 'already_member' }, 409);
  if (/\/start\?id=629615608$/.test(u)) return jsonRes({ error: 'already_member' }, 409);
  if (/\/start\?id=555$/.test(u)) return jsonRes({ ticket: 'proxy-ticket-1' });
  if (/\/finish\?ticket=proxy-ticket-1$/.test(u)) return jsonRes({ id: '555', name: 'NewPlayer' });
  if (/\/v1\/users\/556\/groups\/roles$/.test(u)) return jsonRes({ data: mockJoinMember ? [{ group: { id: 15251123, name: 'BLOXYUNBOX' }, role: { rank: 1 } }] : [] });
  if (/\/v1\/users\/556$/.test(u)) return jsonRes({ id: 556, name: 'JoinPlayer' });
  if (/\/v1\/users\/2899090777\/groups\/roles$/.test(u)) return jsonRes({ data: [{ group: { id: 15251123 }, role: { rank: 255 } }] });
  if (/\/v1\/users\/[^/]+\/groups\/roles$/.test(u)) return jsonRes({ data: [] });
  if (/\/v1\/groups\/15251123\/users\?/.test(u)) { if (mockGroupDown) throw new Error('groups api down'); return jsonRes({ data: mockMembers, nextPageCursor: null }); }
  if (/\/v1\/groups\/15251123(\?|$)/.test(u)) { if (mockGroupDown) throw new Error('groups api down'); return jsonRes(groupInfo()); }
  throw new Error('unexpected fetch ' + u);
};
let ownerToken = '';
try {
  r = await call('/api/rbx/start', { method: 'POST', body: { id: '2899090777' } });
  check('group owner gets a shout ticket', r.status === 200 && r.json.ok === true && r.json.method === 'shout' && /^bloxy-\d{6}$/.test(r.json.code || ''), r.json);
  const ownerTicket = r.json.ticket, ownerCode = r.json.code;

  r = await call('/api/rbx/finish', { method: 'POST', body: { ticket: ownerTicket } });
  check('owner finish waits for the code in the group description or shout', r.status === 403 && r.json.error === 'shout_not_set' && /description/.test(r.json.message || ''), r.json);

  mockGroupDown = true;
  r = await call('/api/rbx/finish', { method: 'POST', body: { ticket: ownerTicket } });
  check('group API outage on finish is a retryable 502', r.status === 502 && r.json.error === 'roblox_unreachable', r.json);
  mockGroupDown = false;

  r = await call('/api/rbx/finish', { method: 'POST', body: { ticket: ownerTicket.slice(0, -2) + 'xx' } });
  check('tampered shout ticket is refused', r.status === 400 && r.json.error === 'ticket_expired', r.json);

  mockShout = 'Welcome to the group! ' + ownerCode.toUpperCase() + ' - thanks';
  r = await call('/api/rbx/finish', { method: 'POST', body: { ticket: ownerTicket } });
  check('owner finish accepts the group shout code', r.status === 200 && r.json.ok === true && r.json.name === 'Pizzabot_123' && typeof r.json.token === 'string', { status: r.status, name: r.json.name, error: r.json.error });
  ownerToken = r.json.token;

  mockShout = null; mockDesc = 'Owner verify code: ' + ownerCode.toUpperCase() + '. Thanks!';
  r = await call('/api/rbx/finish', { method: 'POST', body: { ticket: ownerTicket } });
  check('owner finish accepts the code in the group description without a shout', r.status === 200 && r.json.ok === true && r.json.name === 'Pizzabot_123' && typeof r.json.token === 'string', { status: r.status, name: r.json.name, error: r.json.error });

  mockDesc = 'Old code: bloxy-000000 and nothing else';
  r = await call('/api/rbx/finish', { method: 'POST', body: { ticket: ownerTicket } });
  check('owner finish ignores a different code in the description', r.status === 403 && r.json.error === 'shout_not_set', r.json);
  mockDesc = '';
  r = await call('/api/rbx/finish', { method: 'POST', body: { ticket: ownerTicket } });
  check('owner finish rejects a group with no code in the description or shout', r.status === 403 && r.json.error === 'shout_not_set', r.json);

  r = await call('/api/session', { headers: { Authorization: 'Bearer ' + ownerToken } });
  check('owner session is a real owner session', r.status === 200 && r.json.name === 'Pizzabot_123', r.json);

  r = await call('/api/rbx/start', { method: 'POST', body: { id: '629615608' } });
  check('existing non-owner member still leaves and rejoins', r.status === 400 && r.json.error === 'already_member' && /Leave the group/.test(r.json.message || ''), r.json);

  mockMembers = mockMembers.concat([{ username: 'GroupAdmin', role: { rank: 254, name: 'Admin' } }]);
  r = await call('/api/rbx/start', { method: 'POST', body: { id: '2899090777' } });
  check('shout path turns off when the group has another admin', r.status === 400 && r.json.error === 'already_member' && /other admins/.test(r.json.message || ''), r.json);
  mockMembers = mockMembers.slice(0, 2);

  r = await call('/api/rbx/start', { method: 'POST', body: { id: '555' } });
  check('new account still gets the join-the-group ticket', r.status === 200 && r.json.ok === true && r.json.ticket === 'proxy-ticket-1' && !r.json.method, r.json);
  r = await call('/api/rbx/finish', { method: 'POST', body: { ticket: 'proxy-ticket-1' } });
  check('join-the-group finish still works', r.status === 200 && r.json.ok === true && r.json.name === 'NewPlayer', r.json);

  /* On Cloudflare the verify helper is reached with the RBX_PROXY service binding (error 1042 workaround). */
  let boundUrl = '';
  env.RBX_PROXY = { fetch: async (input) => { boundUrl = String(typeof input === 'string' ? input : input.url); return jsonRes({ ticket: 'bound-ticket-1' }); } };
  r = await call('/api/rbx/start', { method: 'POST', body: { id: '777' } });
  check('verify start uses the RBX_PROXY service binding when bound', r.status === 200 && r.json.ok === true && r.json.ticket === 'bound-ticket-1' && /^https:\/\/[^/]+\/start\?id=777$/.test(boundUrl), { status: r.status, boundUrl, j: r.json });
  env.RBX_PROXY = { fetch: async (input) => { boundUrl = String(typeof input === 'string' ? input : input.url); return jsonRes({ id: '777', name: 'BoundPlayer' }); } };
  r = await call('/api/rbx/finish', { method: 'POST', body: { ticket: 'bound-ticket-1' } });
  check('verify finish uses the RBX_PROXY service binding when bound', r.status === 200 && r.json.ok === true && r.json.name === 'BoundPlayer' && /^https:\/\/[^/]+\/finish\?ticket=bound-ticket-1$/.test(boundUrl), { status: r.status, boundUrl, j: r.json });
  delete env.RBX_PROXY;

  /* Built-in Roblox proxy routes: the live host uses these with VERIFY_PROXY='builtin' and RBX_API='/api/rbxproxy'. */
  r = await call('/api/rbxproxy/start?id=556');
  check('built-in proxy starts a join ticket for a new account', r.status === 200 && r.json.ok === true && /^join\./.test(String(r.json.ticket || '')), r.json);
  const joinTicket = r.json.ticket;
  r = await call('/api/rbxproxy/finish?ticket=' + encodeURIComponent(joinTicket));
  check('built-in proxy reports not_member before the account joins', r.status === 403 && r.json.error === 'not_member', r.json);
  mockJoinMember = true;
  r = await call('/api/rbxproxy/finish?ticket=' + encodeURIComponent(joinTicket));
  check('built-in proxy verifies the member after joining', r.status === 200 && r.json.ok === true && r.json.id === '556' && r.json.name === 'JoinPlayer', r.json);
  r = await call('/api/rbxproxy/start?id=2899090777');
  check('built-in proxy reports an account already in the group', r.status === 409 && r.json.error === 'already_member', r.json);
  mockJoinMember = false;
  r = await call('/api/rbxproxy/start?id=nope');
  check('built-in proxy rejects a bad Roblox id', r.status === 400, r.status);
  r = await call('/api/rbxproxy/finish?ticket=join.bad.sig');
  check('built-in proxy rejects a tampered join ticket', r.status === 400 && r.json.error === 'ticket_expired', r.json);
  r = await call('/api/rbxproxy/?url=' + encodeURIComponent('https://users.roblox.com/v1/users/556'));
  check('built-in proxy relays Roblox JSON', r.status === 200 && r.json.id === 556 && r.json.name === 'JoinPlayer', r.json);
  r = await call('/api/rbxproxy/?url=' + encodeURIComponent('https://example.com/v1/users/1'));
  check('built-in proxy refuses non-Roblox hosts', r.status === 400 && r.json.error === 'bad_url', r.json);
} finally {
  globalThis.fetch = realFetch;
}

// ── giveaways: wallet pet prize, value checked from the wallet, 1-72 hours, level 1-50 ──
r = await call('/api/bot/deposit', {
  method: 'POST', headers: BOT,
  body: { deposits: [{ uuid: 'gv-pet-1', roblox_id: '2899090777', username: 'Pizzabot_123', pet: 'Huge Bandana Shiba', pt: 0, sh: false, source: 'trade' }] },
});
check('owner pet deposit credited for giveaway test', r.json.results['gv-pet-1'] === 'credited', r.json);
const OWNER_SESSION = { Authorization: 'Bearer ' + ownerToken };
r = await call('/api/wallet/session', { method: 'POST', headers: OWNER_SESSION, body: { roblox_id: '2899090777' } });
const OWNER_AUTH = { Authorization: 'Bearer ' + r.json.token };
const ownerPet = r.json.wallet && r.json.wallet.pets[0];
check('owner wallet has a pet with a checked value', !!(ownerPet && ownerPet.uid && ownerPet.value === 24767558), ownerPet);

const testerWallet = await call('/api/wallet', { headers: AUTH });
const testerPet = ((testerWallet.json.wallet || {}).pets || []).find((p) => p.name === 'Huge Cat');
r = await call('/api/giveaways', { method: 'POST', headers: TEST_SESSION, body: { action: 'create', pet: ownerPet.uid, hours: 24, level: 1 } });
check('a giveaway cannot use a pet from another wallet', r.status === 400 && r.json.error === 'pet_not_in_wallet', r.json);

r = await call('/api/giveaways', { method: 'POST', headers: TEST_SESSION, body: { action: 'create', pet: testerPet && testerPet.uid, hours: 24, level: 1 } });
const gvHost = ((r.json && r.json.giveaways) || []).find((g) => g.host === 'Tester');
check('any verified player can host a giveaway with a pet from their own wallet', r.status === 200 && r.json.ok === true && !!gvHost && gvHost.role === 'host' && gvHost.title === 'Huge Cat' && gvHost.value === 15545636114 && /live/i.test(r.json.message || ''), gvHost || r.json);

r = await call('/api/giveaways', { method: 'POST', headers: OWNER_SESSION, body: { action: 'create', pet: ownerPet.uid, hours: 73, level: 1 } });
check('giveaway over 72 hours is refused', r.status === 400 && r.json.error === 'bad_hours' && /1 and 72/.test(r.json.message || ''), r.json);

r = await call('/api/giveaways', { method: 'POST', headers: OWNER_SESSION, body: { action: 'create', pet: ownerPet.uid, hours: 0 } });
check('giveaway under 1 hour is refused', r.status === 400 && r.json.error === 'bad_hours', r.json);

r = await call('/api/giveaways', { method: 'POST', headers: OWNER_SESSION, body: { action: 'create', title: 'No pet', value: 5000000, hours: 1, level: 1 } });
check('giveaway without a wallet item is refused', r.status === 400 && r.json.error === 'pet_required', r.json);

r = await call('/api/giveaways', { method: 'POST', headers: OWNER_SESSION, body: { action: 'create', pet: 'bad uid!', title: 'Spoofed', value: 777, hours: 1, level: 1 } });
check('giveaway with a malformed wallet item id is refused', r.status === 400 && r.json.error === 'pet_required', r.json);

r = await call('/api/giveaways', { method: 'POST', headers: OWNER_SESSION, body: { action: 'create', pet: petUid, hours: 24, level: 1 } });
check('giveaway refuses a pet from another wallet', r.status === 400 && r.json.error === 'pet_not_in_wallet', r.json);

r = await call('/api/giveaways', { method: 'POST', headers: OWNER_SESSION, body: { action: 'create', pet: ownerPet.uid, title: 'Fake name', value: 999999999999999, hours: 24, level: 99 } });
const gvPet = ((r.json && r.json.giveaways) || []).find((g) => g.role === 'owner' && g.value === 24767558);
check('giveaway uses the wallet pet name and value and caps the min level at 50', r.status === 200 && r.json.ok === true && !!gvPet && gvPet.title === 'Huge Bandana Shiba' && gvPet.minLevel === 50 && gvPet.endsAt > Date.now() + 23 * 3600000, gvPet || r.json);

r = await call('/api/giveaways', { method: 'POST', headers: OWNER_SESSION, body: { action: 'create', pet: ownerPet.uid, hours: 12, level: 1 } });
check('the same wallet pet cannot back a second live giveaway', r.status === 400 && r.json.error === 'pet_in_giveaway', r.json);

r = await call('/api/wallet/sync', { method: 'POST', headers: OWNER_AUTH, body: { gems: 0, wagered: 0, username: 'Pizzabot_123', pets: [{ uid: ownerPet.uid, name: ownerPet.name, variant: ownerPet.variant, value: 0 }] } });
const ownerKept = (r.json.wallet && r.json.wallet.pets || []).find((p) => p.uid === ownerPet.uid);
check('sync cannot rewrite an existing pet value', r.status === 200 && ownerKept && ownerKept.value === 24767558, ownerKept);
db.prepare('UPDATE wallet_pets SET value = 0 WHERE uid = ?').run(ownerPet.uid);
r = await call('/api/giveaways', { method: 'POST', headers: OWNER_SESSION, body: { action: 'create', pet: ownerPet.uid, hours: 2, level: 1 } });
check('zero-value wallet pet is refused', r.status === 400 && r.json.error === 'pet_no_value', r.json);
db.prepare('UPDATE wallet_pets SET value = 24767558 WHERE uid = ?').run(ownerPet.uid);

r = await call('/api/giveaways');
check('public giveaway list shows the wallet pet giveaway', r.status === 200 && (r.json.giveaways || []).some((g) => g.title === 'Huge Bandana Shiba' && g.value === 24767558 && g.minLevel === 50), (r.json.giveaways || []).map((g) => g.title));

r = await call('/api/wallet/withdraw', { method: 'POST', headers: AUTH, body: { type: 'pet', pet_uid: testerPet.uid, transport: 'trade' } });
check('a host can withdraw the pet that backs their giveaway', r.status === 200 && r.json.ok === true, r.json);
r = await call('/api/giveaways');
check('withdrawing the prize pet ends that live giveaway', !(r.json.giveaways || []).some((g) => g.host === 'Tester') && (r.json.giveaways || []).some((g) => g.host === 'Pizzabot_123'), (r.json.giveaways || []).map((g) => g.host + ':' + g.title));

// ── tester role: shared list, owners assign and remove it from the admin panel ──
r = await call('/api/testers');
check('tester list is public and starts empty', r.status === 200 && r.json.ok === true && r.json.shared === true && Array.isArray(r.json.testers) && r.json.testers.length === 0, r.json);

r = await call('/api/testers', { method: 'POST', body: { action: 'add', name: 'TesterOne' } });
check('tester add needs a verified owner session', r.status === 401 && r.json.error === 'verify_required', r.json);

r = await call('/api/testers', { method: 'POST', headers: TEST_SESSION, body: { action: 'add', name: 'TesterOne' } });
check('non-owner cannot add a tester', r.status === 403 && r.json.error === 'owner_only', r.json);

r = await call('/api/testers', { method: 'POST', headers: OWNER_SESSION, body: { action: 'add', name: '  TesterOne  ' } });
check('owner adds a tester', r.status === 200 && r.json.ok === true && (r.json.testers || []).some((t) => t.name === 'TesterOne'), r.json);

r = await call('/api/testers', { method: 'POST', headers: OWNER_SESSION, body: { action: 'add', name: 'testerone' } });
check('duplicate tester is refused', r.status === 400 && r.json.error === 'already_tester', r.json);

r = await call('/api/testers', { method: 'POST', headers: OWNER_SESSION, body: { action: 'add', name: '   ' } });
check('empty tester name is refused', r.status === 400 && r.json.error === 'bad_name', r.json);

r = await call('/api/testers', { method: 'POST', headers: OWNER_SESSION, body: { action: 'nope', name: 'TesterOne' } });
check('unknown tester action is refused', r.status === 400 && r.json.error === 'bad_action', r.json);

r = await call('/api/testers');
check('tester list is shared with every visitor', r.status === 200 && r.json.shared === true && (r.json.testers || []).some((t) => t.name === 'TesterOne'), r.json);

r = await call('/api/testers', { method: 'POST', headers: TEST_SESSION, body: { action: 'remove', name: 'TesterOne' } });
check('non-owner cannot remove a tester', r.status === 403 && r.json.error === 'owner_only', r.json);

r = await call('/api/testers', { method: 'POST', headers: OWNER_SESSION, body: { action: 'remove', name: 'testerone' } });
check('owner removes a tester', r.status === 200 && r.json.ok === true && (r.json.testers || []).length === 0, r.json);

r = await call('/api/testers', { method: 'POST', headers: OWNER_SESSION, body: { action: 'remove', name: 'TesterOne' } });
check('removing a missing tester is refused', r.status === 400 && r.json.error === 'not_tester', r.json);

r = await call('/api/rig');
check('rig API is removed', r.status === 404 && r.json.error === 'not_found', r.json);

// ── shared monthly leaderboard: players add wagers, owners stay hidden ──
r = await call('/api/leaderboard', { method: 'POST', body: { amount: 50, month: '2099-01' } });
check('leaderboard wager needs a verified session', r.status === 401 && r.json.error === 'verify_required', r.json);

r = await call('/api/leaderboard', { method: 'POST', headers: TEST_SESSION, body: { amount: 1234567, month: '2099-01', lv: 5 } });
check('leaderboard records a player wager', r.status === 200 && r.json.ok === true && r.json.total === 1234567, r.json);

r = await call('/api/leaderboard', { method: 'POST', headers: TEST_SESSION, body: { amount: 1000, month: '2099-01', lv: 5 } });
check('leaderboard adds later wagers to the month total', r.status === 200 && r.json.ok === true && r.json.total === 1235567, r.json);

r = await call('/api/leaderboard', { method: 'POST', headers: OWNER_SESSION, body: { amount: 9999999, month: '2099-01', lv: 100 } });
check('owner wager request is accepted but owner is hidden from board', r.status === 200 && r.json.ok === true, r.json);

r = await call('/api/leaderboard?month=2099-01');
const lbRows = (r.json && r.json.rows) || [];
check('leaderboard lists players and excludes owners',
  r.status === 200 && r.json.ok === true && r.json.shared === true &&
  lbRows.some((x) => x.name === 'Tester' && x.total === 1235567 && x.rbxId === '123456789') &&
  !lbRows.some((x) => /pizzabot_123/i.test(x.name)),
  lbRows);

// ── trade-only withdrawals and bot cancel-all ─────────────────────────────
const CA_SESSION = { Authorization: 'Bearer ' + sessionToken('7007099', 'CancelAll') };
r = await call('/api/wallet/session', { method: 'POST', headers: CA_SESSION, body: { roblox_id: '7007099' } });
const CA_AUTH = { Authorization: 'Bearer ' + r.json.token };
db.prepare("UPDATE wallet_users SET gems = 20000000 WHERE roblox_id = '7007099'").run();
r = await call('/api/wallet/withdraw', { method: 'POST', headers: CA_AUTH, body: { type: 'gems', amount: 5000000, transport: 'mailbox' } });
check('a mailbox withdrawal request is forced to trade', r.json.ok === true && r.json.withdrawal.transport === 'trade', r.json.withdrawal);
const caWd1 = r.json.withdrawal && r.json.withdrawal.id;
r = await call('/api/wallet/withdraw', { method: 'POST', headers: CA_AUTH, body: { type: 'gems', amount: 7000000, transport: 'trade' } });
check('second trade withdrawal is queued', r.json.ok === true && r.json.withdrawal.transport === 'trade', r.json.withdrawal);
db.prepare("UPDATE wallet_withdrawals SET status = 'sent' WHERE id = ?").run(caWd1);
const caNow = Date.now();
db.prepare("INSERT INTO wallet_queue (kind, roblox_id, username, created_at, expires_at) VALUES ('deposit', '7007099', 'CancelAll', ?, ?)").run(caNow, caNow + 900000);
r = await call('/api/bot/cancel-all', { method: 'POST', body: {} });
check('bot cancel-all needs the bot key', r.status === 401, r.status);
r = await call('/api/bot/cancel-all', { method: 'POST', headers: BOT, body: {} });
check('bot cancel-all cancels queued and sent withdrawals and clears queues', r.status === 200 && r.json.ok === true && r.json.cancelled_withdrawals >= 2 && r.json.cleared_queue >= 2, r.json);
const caLeft = db.prepare("SELECT status FROM wallet_withdrawals WHERE roblox_id = '7007099'").all();
check('every active withdrawal is marked cancelled', caLeft.length === 2 && caLeft.every((x) => x.status === 'cancelled'), caLeft);
const caQueue = db.prepare('SELECT COUNT(*) AS n FROM wallet_queue').get();
check('both queues are empty after cancel-all', caQueue.n === 0, caQueue);
r = await call('/api/wallet', { headers: CA_AUTH });
check('cancelled withdrawals refund the held gems', r.json.wallet.gems === 20000000, r.json.wallet && r.json.wallet.gems);

// ── deposit-backed economy: 60% pool / 40% bank, only lost deposited gems count ──
r = await call('/api/wallet/game', { method: 'POST', body: { game: 'mines', stake: 1000000, payout: 0 , match_id: 't-1' } });
check('game report needs a wallet token', r.status === 401 && r.json.error === 'bad_token', r.json);
db.prepare('INSERT INTO site_economy (id, updated_at) VALUES (1, 0) ON CONFLICT(id) DO UPDATE SET bank_held = 111, bank_lifetime = 222, bank_collected = 333, pool_gems = 444, pool_lifetime = 555').run();
db.prepare("DELETE FROM site_meta WHERE key = 'bank_stats_reset_v1_3'").run();
r = await call('/api/bank', { headers: OWNER_SESSION });
check('a missing reset flag zeroes the old held-aside stats once', r.status === 200 && r.json.bank.held === 0 && r.json.bank.lifetime === 0 && r.json.bank.collected === 0 && r.json.bank.pool === 0, r.json.bank);
db.prepare('UPDATE site_economy SET bank_held = 7, pool_gems = 9 WHERE id = 1').run();
r = await call('/api/bank', { headers: OWNER_SESSION });
check('bank stats stay after the reset flag is set', r.json.bank.held === 7 && r.json.bank.pool === 9, r.json.bank);
db.prepare('UPDATE site_economy SET bank_held = 0, pool_gems = 0 WHERE id = 1').run();
await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'ca-gems-1', roblox_id: '7007099', username: 'CancelAll', qty: 20000000, source: 'trade' }] } });
r = await call('/api/bank', { headers: OWNER_SESSION });
check('a gem deposit alone does not count as held aside', r.json.bank.held === 0 && r.json.bank.pool === 0, r.json.bank);
r = await call('/api/wallet/game', { method: 'POST', headers: CA_AUTH, body: { game: 'mines', stake: 1000000, payout: 0 , match_id: 't-2' } });
check('a lost deposited gems bet splits 60% to the pool and 40% to the bank', r.status === 200 && r.json.ok === true && r.json.bank.pool === 600000 && r.json.bank.held === 400000 && r.json.bank.lifetime === 400000, r.json);
r = await call('/api/wallet/game', { method: 'POST', headers: CA_AUTH, body: { game: 'cases', stake: 1000000, payout: 900000 , match_id: 't-3' } });
check('case profit from deposited gems splits 60/40', r.json.bank.pool === 660000 && r.json.bank.held === 440000 && r.json.bank.lifetime === 440000, r.json.bank);
r = await call('/api/wallet/game', { method: 'POST', headers: CA_AUTH, body: { game: 'upgrader', stake: 50000000, payout: 0, stake_type: 'pets' , match_id: 't-4' } });
check('a lost upgrader pet stays out of the shared pool and bank', r.json.bank.pool === 660000 && r.json.bank.held === 440000, r.json.bank);
r = await call('/api/wallet/game', { method: 'POST', headers: CA_AUTH, body: { game: 'upgrader', stake: 1000000, payout: 0, stake_type: 'gems' , match_id: 't-5' } });
check('a lost upgrader gem stake splits 60/40', r.json.bank.pool === 1260000 && r.json.bank.held === 840000, r.json.bank);
r = await call('/api/wallet/game', { method: 'POST', headers: CA_AUTH, body: { game: 'dice', stake: 10000000, payout: 20000000, mode: 'gems' , match_id: 't-6' } });
check('color dice gem winnings do not count toward the bank or pool', r.json.bank.pool === 1260000 && r.json.bank.held === 840000 && r.json.bank.lifetime === 840000, r.json.bank);
r = await call('/api/wallet/game', { method: 'POST', headers: CA_AUTH, body: { game: 'dice', stake: 10000000, payout: 20000000, mode: 'pets' , match_id: 't-7' } });
check('color dice pet winnings send no gems to the bank', r.json.bank.held === 840000 && r.json.bank.pool === 1260000, r.json.bank);
r = await call('/api/wallet/game', { method: 'POST', headers: CA_AUTH, body: { game: 'coinflip', stake: 10000000, payout: 0 , match_id: 't-8' } });
check('coinflip PvP losses stay with the winner', r.json.bank.held === 840000 && r.json.bank.pool === 1260000, r.json.bank);
r = await call('/api/wallet/game', { method: 'POST', headers: CA_AUTH, body: { game: 'dice', stake: 10000000, payout: 0, mode: 'gems' , match_id: 't-9' } });
check('lost color dice stakes do not go to the bank or pool', r.json.bank.held === 840000 && r.json.bank.pool === 1260000, r.json.bank);
r = await call('/api/wallet', { headers: CA_AUTH });
check('rain gate counts the games played today', r.status === 200 && r.json.wallet.games_today === 8 && r.json.wallet.games_needed === 5, { today: r.json.wallet && r.json.wallet.games_today, need: r.json.wallet && r.json.wallet.games_needed });
const NODEP_SESSION = { Authorization: 'Bearer ' + sessionToken('7007300', 'NoDeposit') };
r = await call('/api/wallet/session', { method: 'POST', headers: NODEP_SESSION, body: { roblox_id: '7007300' } });
const NODEP_AUTH = { Authorization: 'Bearer ' + r.json.token };
r = await call('/api/wallet/game', { method: 'POST', headers: NODEP_AUTH, body: { game: 'mines', stake: 5000000, payout: 0 , match_id: 't-10' } });
check('gems that did not come from a deposit do not count when lost', r.status === 200 && r.json.bank.held === 840000 && r.json.bank.pool === 1260000, r.json.bank);
r = await call('/api/upgrader/pets');
check('upgrader gem stock stays the bot inventory gems, not the bank pool', r.status === 200 && r.json.ok === true && r.json.gems === 4321000 && r.json.gems !== 1260000, r.json.gems);
r = await call('/api/profile?name=cancelall');
check('profile stats track every reported game for the player', r.status === 200 && r.json.ok === true && r.json.found === true && r.json.profile.played === 8 && r.json.profile.wins === 2 && r.json.profile.losses === 6 && r.json.profile.total_won === 40900000 && r.json.profile.best === 20000000, r.json);
r = await call('/api/profile?name=NoSuchPlayer');
check('unknown player profile returns no stats', r.status === 200 && r.json.ok === true && r.json.found === false, r.json);
r = await call('/api/profile');
check('profile lookup needs a name', r.status === 400 && r.json.error === 'bad_name', r.json);
r = await call('/api/bank');
check('bank read needs a verified owner', r.status === 401, r.status);
r = await call('/api/bank', { headers: TEST_SESSION });
check('non-owner cannot read the bank', r.status === 403 && r.json.error === 'owner_only', r.json);
r = await call('/api/bank', { headers: OWNER_SESSION });
check('site owner bank shows held, lifetime, pool and held-pet totals', r.status === 200 && r.json.ok === true && r.json.bank.held === 840000 && r.json.bank.lifetime === 840000 && r.json.bank.pool === 1260000 && r.json.bank.pets && r.json.bank.pets.count === 0, r.json.bank);
r = await call('/api/owners', { method: 'POST', headers: OWNER_SESSION, body: { action: 'add', name: 'SecondOwner' } });
check('second owner added for the private bank test', r.status === 200 && r.json.ok === true && (r.json.owners || []).some((o) => o.name === 'SecondOwner'), r.json);
const SECOND_OWNER_SESSION = { Authorization: 'Bearer ' + sessionToken('7007214', 'SecondOwner') };
r = await call('/api/bank', { headers: SECOND_OWNER_SESSION });
check('another owner cannot read the private bank', r.status === 403 && r.json.error === 'owner_only', r.json);
r = await call('/api/bank/collect', { method: 'POST', headers: OWNER_SESSION, body: {} });
check('the bank collect endpoint is removed', r.status === 404 && r.json.error === 'not_found', r.json);
const ownerBefore = (await call('/api/wallet', { headers: OWNER_AUTH })).json.wallet.gems;
r = await call('/api/bank', { headers: OWNER_SESSION });
check('held gems stay in the bank after collection is removed', r.json.bank.held === 840000 && r.json.bank.collected === 0 && r.json.bank.pool === 1260000, r.json.bank);
r = await call('/api/wallet', { headers: OWNER_AUTH });
check('owner wallet does not receive held gems', r.json.wallet.gems === ownerBefore, r.json.wallet && r.json.wallet.gems);

// ── shared promo codes ──
r = await call('/api/promo', { method: 'POST', headers: TEST_SESSION, body: { action: 'create', code: 'TESTPROMO', reward: 1000000, limit: 2 } });
check('only an owner can create a promo code', r.status === 403 && r.json.error === 'owner_only' && /promo codes/.test(r.json.message), r.json);
r = await call('/api/promo', { method: 'POST', headers: OWNER_SESSION, body: { action: 'create', code: 'TESTPROMO', reward: 1000000, limit: 2 } });
check('owner creates a shared promo code', r.status === 200 && r.json.ok === true && r.json.created === 'TESTPROMO' && r.json.codes.some(c => c.code === 'TESTPROMO' && c.reward === 1000000 && c.limit === 2 && c.used === 0), r.json);
r = await call('/api/promo', { method: 'POST', headers: OWNER_SESSION, body: { action: 'create', code: 'TESTPROMO', reward: 1000000, limit: 2 } });
check('a duplicate promo code is refused', r.status === 409 && r.json.error === 'code_exists', r.json);
r = await call('/api/promo');
check('the public promo list shows the code', r.status === 200 && r.json.ok === true && r.json.codes.some(c => c.code === 'TESTPROMO' && c.reward === 1000000 && c.limit === 2), r.json);
r = await call('/api/promo', { method: 'POST', body: { action: 'redeem', code: 'TESTPROMO' } });
check('redeeming a promo code needs a verified session', r.status === 401 && r.json.error === 'verify_required', r.json);
const caGemsBeforePromo = (await call('/api/wallet', { headers: CA_AUTH })).json.wallet.gems;
r = await call('/api/promo', { method: 'POST', headers: CA_SESSION, body: { action: 'redeem', code: 'testpromo' } });
check('redeeming a promo code adds its gems to the wallet', r.status === 200 && r.json.ok === true && r.json.reward === 1000000 && r.json.gems === caGemsBeforePromo + 1000000, r.json);
r = await call('/api/wallet', { headers: CA_AUTH });
check('the wallet balance includes the promo reward', r.json.wallet.gems === caGemsBeforePromo + 1000000, r.json.wallet.gems);
r = await call('/api/promo', { method: 'POST', headers: CA_SESSION, body: { action: 'redeem', code: 'TESTPROMO' } });
check('one player cannot redeem the same promo code twice', r.status === 409 && r.json.error === 'already_redeemed', r.json);
r = await call('/api/promo', { headers: CA_SESSION });
const claimedPromo = r.json.codes.find(c => c.code === 'TESTPROMO');
check('the promo list marks the code as claimed for that player', claimedPromo && claimedPromo.claimed === true && claimedPromo.used === 1, claimedPromo);
r = await call('/api/promo', { method: 'POST', headers: TEST_SESSION, body: { action: 'redeem', code: 'TESTPROMO' } });
check('a second player can redeem the code under its limit', r.status === 200 && r.json.ok === true && r.json.reward === 1000000, r.json);
r = await call('/api/promo', { method: 'POST', headers: OWNER_SESSION, body: { action: 'remove', code: 'TESTPROMO' } });
check('an owner can remove a promo code', r.status === 200 && r.json.ok === true && !r.json.codes.some(c => c.code === 'TESTPROMO'), r.json);
r = await call('/api/promo', { method: 'POST', headers: CA_SESSION, body: { action: 'redeem', code: 'TESTPROMO' } });
check('a removed promo code is invalid', r.status === 404 && r.json.error === 'invalid_code', r.json);
r = await call('/api/promo', { method: 'POST', headers: OWNER_SESSION, body: { action: 'create', code: 'PROMOONE', reward: 500000, limit: 1 } });
r = await call('/api/promo', { method: 'POST', headers: CA_SESSION, body: { action: 'redeem', code: 'PROMOONE' } });
check('a limited promo code works for its first player', r.status === 200 && r.json.reward === 500000, r.json);
r = await call('/api/promo', { method: 'POST', headers: TEST_SESSION, body: { action: 'redeem', code: 'PROMOONE' } });
check('a limited promo code expires after its last use', r.status === 409 && r.json.error === 'expired', r.json);

// ── v3.72 wallet safety: test gems, races, revisions, pets, affiliate cap ──
async function mkWallet(id, name) {
  const session = { Authorization: 'Bearer ' + sessionToken(id, name) };
  const r = await call('/api/wallet/session', { method: 'POST', headers: session, body: { roblox_id: id } });
  return { session, auth: { Authorization: 'Bearer ' + r.json.token } };
}
// ── shared Shop listings ──
const MS = await mkWallet('7007401', 'MarketSeller');
const MB = await mkWallet('7007402', 'MarketBuyer');
await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [
  { uuid: 'mkt-pet-1', roblox_id: '7007401', username: 'MarketSeller', pet: 'Huge Bandana Shiba', pt: 0, sh: false, source: 'trade' },
  { uuid: 'mkt-pet-2', roblox_id: '7007401', username: 'MarketSeller', pet: 'Huge Bandana Shiba', pt: 0, sh: false, source: 'trade' },
  { uuid: 'mkt-gems-1', roblox_id: '7007402', username: 'MarketBuyer', qty: 30000000, source: 'trade' },
] } });
r = await call('/api/market');
check('shared shop listings start empty', r.status === 200 && r.json.ok === true && Array.isArray(r.json.listings) && r.json.listings.length === 0, r.json);
r = await call('/api/market', { method: 'POST', body: { action: 'list', pet_uid: 'dep-mkt-pet-1', name: 'Huge Bandana Shiba', value: 24767558, asset: '555' } });
check('shop listing needs a verified wallet', r.status === 401 && r.json.error === 'verify_required', r.json);
r = await call('/api/market', { method: 'POST', headers: MS.auth, body: { action: 'list', pet_uid: 'dep-mkt-pet-1', name: 'Huge Bandana Shiba', value: 24767558, asset: '555' } });
check('seller lists a wallet pet in the shared shop', r.status === 200 && r.json.ok === true && r.json.listing && r.json.listing.seller === 'MarketSeller' && r.json.listing.value === 24767558 && r.json.listings.length === 1 && (r.json.wallet.pets || []).length === 1, r.json);
const shopListingId = r.json.listing && r.json.listing.id;
r = await call('/api/market');
check('other players see the seller listing', r.status === 200 && r.json.listings.length === 1 && r.json.listings[0].id === shopListingId && r.json.listings[0].name === 'Huge Bandana Shiba' && r.json.listings[0].seller === 'MarketSeller', r.json.listings);
r = await call('/api/market', { method: 'POST', headers: MB.auth, body: { action: 'cancel', id: shopListingId } });
check('another player cannot cancel the listing', r.status === 403 && r.json.error === 'not_yours', r.json);
r = await call('/api/market', { method: 'POST', headers: MB.auth, body: { action: 'buy', id: shopListingId } });
check('buyer buys a shared listing and gets the pet', r.status === 200 && r.json.ok === true && r.json.total === 24767558 && r.json.wallet.gems === 30000000 - 24767558 && (r.json.wallet.pets || []).some((p) => p.name === 'Huge Bandana Shiba') && r.json.listings.length === 0, r.json.wallet);
r = await call('/api/wallet', { headers: MS.auth });
check('seller receives the gems from the sale', r.json.wallet.gems === 24767558 && (r.json.wallet.pets || []).length === 1, r.json.wallet);
r = await call('/api/market', { method: 'POST', headers: MS.auth, body: { action: 'list', pet_uid: 'dep-mkt-pet-2', name: 'Huge Bandana Shiba', value: 24767558, asset: '555' } });
const shopListing2 = r.json.listing && r.json.listing.id;
r = await call('/api/market', { method: 'POST', headers: MS.auth, body: { action: 'buy', id: shopListing2 } });
check('seller cannot buy their own listing', r.status === 400 && r.json.error === 'self', r.json);
r = await call('/api/market', { method: 'POST', headers: MS.auth, body: { action: 'cancel', id: shopListing2 } });
check('seller cancels the listing and gets the pet back', r.status === 200 && r.json.ok === true && r.json.listings.length === 0 && (r.json.wallet.pets || []).some((p) => p.uid === 'dep-mkt-pet-2'), r.json);
r = await call('/api/market', { method: 'POST', headers: MB.auth, body: { action: 'buy', id: shopListing2 } });
check('buying a removed listing is refused', r.status === 404 && r.json.error === 'listing_unavailable', r.json);

const DEL = await mkWallet('7007301', 'DeleteTarget');
r = await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'del-gems-1', roblox_id: '7007301', username: 'DeleteTarget', qty: 9000000, source: 'trade' }] } });
await call('/api/wallet/sync', { method: 'POST', headers: DEL.auth, body: { gems: 9000000, wagered: 4000000, pets: [] } });
r = await call('/api/wallet/game', { method: 'POST', headers: DEL.auth, body: { game: 'mines', stake: 1000000, payout: 2000000 , match_id: 't-11' } });
r = await call('/api/wallet/game', { method: 'POST', headers: DEL.auth, body: { game: 'mines', stake: 1000000, payout: 0 , match_id: 't-12' } });
r = await call('/api/leaderboard', { method: 'POST', headers: DEL.session, body: { amount: 123456, month: '2099-02', lv: 2 } });
r = await call('/api/profile?name=DeleteTarget');
check('delete target has stats before the command', r.status === 200 && r.json.found === true && r.json.profile.played === 2 && r.json.profile.wins === 1 && r.json.profile.losses === 1 && r.json.profile.total_won === 2000000 && r.json.profile.best === 2000000 && r.json.profile.wagered === 4000000, r.json);
r = await call('/api/chat', { method: 'POST', headers: TEST_SESSION, body: { text: '/delete @DeleteTarget', name: 'Tester' } });
check('non-owner cannot use /delete', r.status === 403 && r.json.error === 'owner_only', r.json);
r = await call('/api/wallet', { headers: DEL.auth });
check('delete target wallet has gems before the command', r.json.wallet.gems === 9000000, r.json.wallet && r.json.wallet.gems);
r = await call('/api/chat', { method: 'POST', headers: OWNER_SESSION, body: { text: '/delete @DeleteTarget', name: 'Pizzabot_123' } });
check('owner /delete clears all gems from the mentioned user', r.status === 200 && r.json.ok === true && r.json.command === 'delete' && r.json.target === 'DeleteTarget' && r.json.cleared === 9000000 && r.json.stats === true, r.json);
r = await call('/api/wallet', { headers: DEL.auth });
check('the deleted user wallet now has 0 gems, wagered, deposited and games today', r.json.wallet.gems === 0 && r.json.wallet.wagered === 0 && r.json.wallet.deposited === 0 && r.json.wallet.games_today === 0, r.json.wallet && { gems: r.json.wallet.gems, wagered: r.json.wallet.wagered, deposited: r.json.wallet.deposited, today: r.json.wallet.games_today });
r = await call('/api/profile?name=DeleteTarget');
check('owner /delete resets the player stats to zero', r.status === 200 && r.json.found === true && r.json.profile.played === 0 && r.json.profile.wins === 0 && r.json.profile.losses === 0 && r.json.profile.total_won === 0 && r.json.profile.best === 0 && r.json.profile.wagered === 0, r.json);
r = await call('/api/leaderboard?month=2099-02');
check('owner /delete clears the player leaderboard total', r.status === 200 && !((r.json.rows || []).some((x) => /DeleteTarget/i.test(x.name))), r.json.rows);
r = await call('/api/wallet/sync', { method: 'POST', headers: DEL.auth, body: { gems: 0, wagered: 4000000, pets: [] } });
check('old local wagered cannot come back after /delete', r.status === 200 && r.json.ok === true && r.json.wallet.wagered === 0 && r.json.wallet.wager_reset === 1, r.json);
r = await call('/api/wallet/sync', { method: 'POST', headers: DEL.auth, body: { gems: 0, wagered: 0, pets: [] } });
check('the wager reset flag clears when the page accepts the reset', r.status === 200 && r.json.ok === true && r.json.wallet.wager_reset === 0, r.json.wallet);
await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [
  { uuid: 'del-gems-2', roblox_id: '7007301', username: 'DeleteTarget', qty: 2000000, source: 'trade' },
  { uuid: 'del-pet-1', roblox_id: '7007301', username: 'DeleteTarget', pet: 'Huge Bandana Shiba', pt: 0, sh: false, source: 'trade' },
] } });
r = await call('/api/market', { method: 'POST', headers: DEL.auth, body: { action: 'list', pet_uid: 'dep-del-pet-1', name: 'Huge Bandana Shiba', value: 1000000, asset: '555' } });
check('remove target has a listed pet before /remove', r.status === 200 && r.json.ok === true && r.json.listing && r.json.listing.seller === 'DeleteTarget' && (r.json.listings || []).some((x) => x && x.seller === 'DeleteTarget'), r.json);
r = await call('/api/chat', { method: 'POST', headers: OWNER_SESSION, body: { text: '/remove @DeleteTarget', name: 'Pizzabot_123' } });
check('owner /remove works like /delete and clears pets', r.status === 200 && r.json.ok === true && r.json.command === 'delete' && r.json.target === 'DeleteTarget' && r.json.cleared === 2000000 && r.json.pets === 1 && r.json.stats === true && /gems, pets and stats/.test(r.json.message || ''), r.json);
r = await call('/api/wallet', { headers: DEL.auth });
check('the removed user wallet now has 0 gems and no pets', r.json.wallet.gems === 0 && ((r.json.wallet && r.json.wallet.pets) || []).length === 0, r.json.wallet);
r = await call('/api/market');
check('the removed user pet listing is gone from the shop', !(r.json.listings || []).some((x) => x && x.seller === 'DeleteTarget'), r.json.listings);
r = await call('/api/chat', { method: 'POST', headers: OWNER_SESSION, body: { text: '/delete @NoSuchUser', name: 'Pizzabot_123' } });
check('owner /delete on a missing wallet is refused', r.status === 404 && r.json.error === 'no_player', r.json);
r = await call('/api/chat', { method: 'POST', headers: OWNER_SESSION, body: { text: '/delete', name: 'Pizzabot_123' } });
check('owner /delete without a username is refused', r.status === 400 && r.json.error === 'bad_command', r.json);

const TB = await mkWallet('7007201', 'TestBlocker');
await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'tb-pet0', roblox_id: '7007201', username: 'TestBlocker', pet: 'Huge Bandana Shiba', pt: 0, sh: false, source: 'trade' }] } });
await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'tb-g1', roblox_id: '7007201', username: 'TestBlocker', qty: 5000000, source: 'trade' }] } });
await call('/api/wallet/sync', { method: 'POST', headers: TB.auth, body: { gems: 5000000, wagered: 5000000, pets: [] } });
r = await call('/api/leaderboard', { method: 'POST', headers: TB.session, body: { amount: 4321, month: '2099-01', lv: 2 } });
check('leaderboard records a wager before test gems', r.status === 200 && r.json.ok === true && r.json.total === 4321, r.json);
r = await call('/api/testmoney', { method: 'POST', headers: OWNER_SESSION, body: { action: 'give', name: 'TestBlocker', amount: 1000000 } });
check('owner gives test gems to the blocker account', r.json.ok === true && (r.json.users || []).some((u) => u.name === 'TestBlocker' && u.amount === 1000000), r.json);
check('owner gets the player list for the test gem picker', r.json.ok === true && (r.json.players || []).some((n) => /^TestBlocker$/i.test(String(n))), r.json.players);
r = await call('/api/leaderboard', { method: 'POST', headers: TB.session, body: { amount: 777777, month: '2099-01', lv: 5 } });
check('test gems block leaderboard wagers on the server', r.status === 200 && r.json.ok === true && r.json.skipped === 'test_gems' && r.json.total === 0, r.json);
r = await call('/api/leaderboard?month=2099-01');
check('leaderboard hides a player who has test gems', r.status === 200 && r.json.ok === true && !((r.json.rows || []).some((x) => /TestBlocker/i.test(x.name))) && (r.json.rows || []).some((x) => x.name === 'Tester'), r.json.rows);
r = await call('/api/wallet/withdraw', { method: 'POST', headers: TB.auth, body: { type: 'gems', amount: 1000000, transport: 'trade' } });
check('test gems block gem withdrawal on the server', r.status === 400 && r.json.error === 'test_gems', r.json);
const tbPet0 = (await call('/api/wallet', { headers: TB.auth })).json.wallet.pets[0];
r = await call('/api/wallet/withdraw', { method: 'POST', headers: TB.auth, body: { type: 'pet', pet_uid: tbPet0.uid, transport: 'trade' } });
check('test gems block pet withdrawal on the server', r.status === 400 && r.json.error === 'test_gems', r.json);
await call('/api/testmoney', { method: 'POST', headers: OWNER_SESSION, body: { action: 'remove', name: 'TestBlocker' } });
r = await call('/api/leaderboard?month=2099-01');
check('removing test gems clears old test-money leaderboard totals', r.status === 200 && !((r.json.rows || []).some((x) => /TestBlocker/i.test(x.name))), r.json.rows);
r = await call('/api/leaderboard', { method: 'POST', headers: TB.session, body: { amount: 1000, month: '2099-01', lv: 2 } });
check('real wagers count again after test gems are removed', r.status === 200 && r.json.ok === true && r.json.total === 1000, r.json);
r = await call('/api/wallet/withdraw', { method: 'POST', headers: TB.auth, body: { type: 'gems', amount: 1000000, transport: 'trade' } });
check('gem withdrawal works after test gems are removed', r.json.ok === true && r.json.wallet.gems === 4000000, r.json);
await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'tb-pet-1', roblox_id: '7007201', username: 'TestBlocker', pet: 'Huge Bandana Shiba', pt: 0, sh: false, source: 'trade' }] } });
const tbPet = (await call('/api/wallet', { headers: TB.auth })).json.wallet.pets[0];
r = await call('/api/wallet/withdraw', { method: 'POST', headers: TB.auth, body: { type: 'pet', pet_uid: tbPet.uid, transport: 'trade' } });
check('pet withdrawal is allowed after test gems are removed', r.json.ok === true, r.json);

const RACER = await mkWallet('7007202', 'Racer');
await call('/api/wallet/sync', { method: 'POST', headers: RACER.auth, body: { gems: 10000000, wagered: 10000000, pets: [] } });
const raceGem = await Promise.all([
  call('/api/wallet/withdraw', { method: 'POST', headers: RACER.auth, body: { type: 'gems', amount: 8000000, transport: 'trade' } }),
  call('/api/wallet/withdraw', { method: 'POST', headers: RACER.auth, body: { type: 'gems', amount: 8000000, transport: 'trade' } }),
]);
check('parallel gem withdrawals cannot overdraw the wallet', raceGem.filter((x) => x.json.ok).length === 1 && raceGem.some((x) => x.json.error === 'insufficient_gems'), raceGem.map((x) => x.json.ok || x.json.error));
const raceGemDone = raceGem.find((x) => x.json.ok).json.withdrawal.id;
await call('/api/bot/processed', { method: 'POST', headers: BOT, body: { withdrawals: { [raceGemDone]: 'race-gem' } } });
r = await call('/api/wallet', { headers: RACER.auth });
check('racer keeps the unwithdrawn gems', r.json.wallet.gems === 2000000, r.json.wallet.gems);
r = await call('/api/wallet/withdraw', { method: 'POST', headers: RACER.auth, body: { type: 'gems', amount: 1000000, transport: 'trade' } });
const raceWd = r.json.withdrawal.id;
const raceCancel = await Promise.all([
  call('/api/wallet/queue/cancel', { method: 'POST', headers: RACER.auth, body: { kind: 'withdraw' } }),
  call('/api/wallet/queue/cancel', { method: 'POST', headers: RACER.auth, body: { kind: 'withdraw' } }),
]);
r = await call('/api/wallet', { headers: RACER.auth });
check('parallel withdrawal cancels refund once', raceCancel.filter((x) => x.json.ok).length >= 1 && raceCancel.reduce((a, x) => a + (x.json.cancelled || 0), 0) === 1 && r.json.wallet.gems === 2000000, { cancels: raceCancel.map((x) => x.json.cancelled), gems: r.json.wallet.gems });
const raceLate = await call('/api/bot/processed', { method: 'POST', headers: BOT, body: { withdrawals: { [raceWd]: 'race-late' } } });
const raceLateAgain = await call('/api/bot/processed', { method: 'POST', headers: BOT, body: { withdrawals: { [raceWd]: 'race-late' } } });
r = await call('/api/wallet', { headers: RACER.auth });
check('a cancelled payout reverses its refund only once', raceLate.json.processed_count === 1 && raceLateAgain.json.processed_count === 0 && r.json.wallet.gems === 1000000, { first: raceLate.json.processed_count, second: raceLateAgain.json.processed_count, gems: r.json.wallet.gems });

await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'racer-pet-1', roblox_id: '7007202', username: 'Racer', pet: 'Huge Bandana Shiba', pt: 0, sh: false, source: 'trade' }] } });
r = await call('/api/wallet', { headers: RACER.auth });
const racerPet = r.json.wallet.pets[0];
const racePet = await Promise.all([
  call('/api/wallet/withdraw', { method: 'POST', headers: RACER.auth, body: { type: 'pet', pet_uid: racerPet.uid, transport: 'trade' } }),
  call('/api/wallet/withdraw', { method: 'POST', headers: RACER.auth, body: { type: 'pet', pet_uid: racerPet.uid, transport: 'trade' } }),
]);
check('parallel pet withdrawals cannot hold the same pet twice', racePet.filter((x) => x.json.ok).length === 1 && racePet.some((x) => x.json.error === 'pet_not_in_wallet'), racePet.map((x) => x.json.ok || x.json.error));

const TF = await mkWallet('7007203', 'TipFrom');
const TT = await mkWallet('7007204', 'TipTo');
await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'tf-1', roblox_id: '7007203', username: 'TipFrom', qty: 5000000, source: 'trade' }] } });
await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'tt-1', roblox_id: '7007204', username: 'TipTo', qty: 1000000, source: 'trade' }] } });
const tips = await Promise.all([
  call('/api/wallet/tip', { method: 'POST', headers: TF.auth, body: { to: 'TipTo', amount: 4000000 } }),
  call('/api/wallet/tip', { method: 'POST', headers: TF.auth, body: { to: 'TipTo', amount: 4000000 } }),
]);
r = await call('/api/wallet', { headers: TF.auth });
const ttAfter = await call('/api/wallet', { headers: TT.auth });
check('parallel tips cannot overspend the sender or double-credit', tips.filter((x) => x.json.ok).length === 1 && tips.some((x) => x.json.error === 'not_enough') && r.json.wallet.gems === 1000000 && ttAfter.json.wallet.gems === 5000000, { tips: tips.map((x) => x.json.ok || x.json.error), from: r.json.wallet.gems, to: ttAfter.json.wallet.gems });

const DUPU = await mkWallet('7007205', 'DupUser');
const dupDep = await Promise.all([
  call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'dup-race-1', roblox_id: '7007205', username: 'DupUser', qty: 7000000, source: 'trade' }] } }),
  call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'dup-race-1', roblox_id: '7007205', username: 'DupUser', qty: 7000000, source: 'trade' }] } }),
]);
r = await call('/api/wallet', { headers: DUPU.auth });
check('parallel duplicate deposits credit only once', dupDep.flatMap((x) => Object.values(x.json.results || {})).filter((v) => v === 'credited').length === 1 && r.json.wallet.gems === 7000000, { results: dupDep.map((x) => x.json.results), gems: r.json.wallet.gems });

const REVU = await mkWallet('7007206', 'RevUser');
const rev0 = (await call('/api/wallet', { headers: REVU.auth })).json.wallet.rev;
r = await call('/api/wallet/sync', { method: 'POST', headers: REVU.auth, body: { gems: 1000000, wagered: 1000000, rev: rev0, pets: [] } });
check('sync with the current revision succeeds and bumps it', r.json.ok === true && r.json.wallet.rev === rev0 + 1, { rev: r.json.wallet && r.json.wallet.rev });
const stale = await call('/api/wallet/sync', { method: 'POST', headers: REVU.auth, body: { gems: 9000000, wagered: 1000000, rev: rev0, pets: [] } });
check('a stale tab sync is rejected and cannot roll the wallet forward', stale.status === 409 && stale.json.error === 'wallet_stale' && stale.json.wallet && stale.json.wallet.gems === 1000000, stale.json.error || stale.status);

const PA = await mkWallet('7007207', 'PetOwnerA');
const PB = await mkWallet('7007208', 'PetOwnerB');
await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'a-pet1', roblox_id: '7007207', username: 'PetOwnerA', pet: 'Huge Bandana Shiba', pt: 0, sh: false, source: 'trade' }] } });
const petA = (await call('/api/wallet', { headers: PA.auth })).json.wallet.pets[0];
await call('/api/wallet/sync', { method: 'POST', headers: PB.auth, body: { gems: 0, wagered: 0, pets: [{ uid: petA.uid, name: 'Hijacked Huge', variant: 'Golden', value: 999999999999 }] } });
r = await call('/api/wallet', { headers: PA.auth });
check('another account cannot overwrite a wallet pet', r.json.wallet.pets.length === 1 && r.json.wallet.pets[0].name === 'Huge Bandana Shiba' && r.json.wallet.pets[0].value === 24767558, r.json.wallet.pets);
await call('/api/wallet/sync', { method: 'POST', headers: PB.auth, body: { gems: 0, wagered: 0, pets: [{ uid: 'b-new-1', name: 'Huge Cat', variant: 'Normal', value: 1 }, { uid: 'b-fake-1', name: 'Not A Real Pet', variant: 'Normal', value: 5000 }] } });
r = await call('/api/wallet', { headers: PB.auth });
const bCat = r.json.wallet.pets.find((p) => p.uid === 'b-new-1');
check('new page pets are priced from the catalogue and fake pets are ignored', r.json.wallet.pets.length === 1 && !!bCat && bCat.value === 15545636114 && !r.json.wallet.pets.some((p) => p.uid === 'b-fake-1'), r.json.wallet.pets);
await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'b-pet-consume', roblox_id: '7007208', username: 'PetOwnerB', pet: 'Huge Bandana Shiba', pt: 0, sh: false, source: 'trade' }] } });
const bDepPet = (await call('/api/wallet', { headers: PB.auth })).json.wallet.pets.find((p) => p.uid === 'dep-b-pet-consume');
r = await call('/api/wallet/sync', { method: 'POST', headers: PB.auth, body: { gems: 0, wagered: 0, consume: [bDepPet.uid], pets: [] } });
check('explicit sync consume removes a deposited pet', r.json.ok === true && !r.json.wallet.pets.some((p) => p.uid === 'dep-b-pet-consume'), r.json.wallet.pets);

await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'b-pet-hold', roblox_id: '7007208', username: 'PetOwnerB', pet: 'Huge Bandana Shiba', pt: 1, sh: false, source: 'trade' }] } });
const bHoldPet = (await call('/api/wallet', { headers: PB.auth })).json.wallet.pets.find((p) => p.uid === 'dep-b-pet-hold');
const poolPre = ((await call('/api/upgrader/pets')).json.pets || []).find((p) => p.name === 'Golden Huge Bandana Shiba');
r = await call('/api/wallet/sync', { method: 'POST', headers: PB.auth, body: { gems: 0, wagered: 0, consume: [{ uid: bHoldPet.uid, hold: true }], pets: [] } });
const poolPost = ((await call('/api/upgrader/pets')).json.pets || []).find((p) => p.name === 'Golden Huge Bandana Shiba');
check('a consumed wallet pet is held aside in the bot inventory pool', r.json.ok === true && (poolPost ? poolPost.count : 0) === (poolPre ? poolPre.count : 0) + 1, { before: poolPre, after: poolPost });
await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'b-pet-list', roblox_id: '7007208', username: 'PetOwnerB', pet: 'Huge Bandana Shiba', pt: 1, sh: false, source: 'trade' }] } });
const bListPet = (await call('/api/wallet', { headers: PB.auth })).json.wallet.pets.find((p) => p.uid === 'dep-b-pet-list');
r = await call('/api/wallet/sync', { method: 'POST', headers: PB.auth, body: { gems: 0, wagered: 0, consume: [{ uid: bListPet.uid, hold: false }], pets: [] } });
const poolList = ((await call('/api/upgrader/pets')).json.pets || []).find((p) => p.name === 'Golden Huge Bandana Shiba');
check('a shop listing consume does not add a held inventory copy', r.json.ok === true && (poolList ? poolList.count : 0) === (poolPost ? poolPost.count : 0), { before: poolPost, after: poolList });
r = await call('/api/bank', { headers: OWNER_SESSION });
const bankPets = r.json.bank && r.json.bank.pets;
check('private bank lists held pets with counts and values', r.status === 200 && bankPets && bankPets.pricingUnavailable === false && bankPets.count === 2 && bankPets.value === 59767558 && bankPets.items.some((p) => p.name === 'Huge Bandana Shiba' && p.qty === 1 && p.value === 24767558 && p.total === 24767558) && bankPets.items.some((p) => p.name === 'Golden Huge Bandana Shiba' && p.qty === 1 && p.value === 35000000 && p.total === 35000000), bankPets);

const AFFO = await mkWallet('7007209', 'AffOwner');
const AFFS = await mkWallet('7007210', 'AffSupporter');
r = await call('/api/affiliates', { method: 'POST', headers: AFFO.session, body: { action: 'create', code: 'SECURECODE', lv: 10 } });
check('affiliate test code created', r.json.ok === true, r.json.error || r.json.message);
r = await call('/api/affiliates', { method: 'POST', headers: AFFS.session, body: { action: 'support', code: 'SECURECODE' } });
check('supporter selects the test code', r.json.ok === true && r.json.supported && r.json.supported.code === 'SECURECODE', r.json);
r = await call('/api/affiliates', { method: 'POST', headers: AFFS.session, body: { action: 'wager', amount: 1e15, event: 'fake-evt-1' } });
check('client-reported affiliate wagers are retired', r.json.ok === true && r.json.credited === 0, r.json);
await call('/api/wallet/sync', { method: 'POST', headers: AFFS.auth, body: { gems: 0, wagered: 1000000, pets: [] } });
r = await call('/api/affiliates', { headers: AFFO.session });
check('a supporter with no deposit still counts up to the floor', (r.json.me && r.json.me.earned) === 10000 && r.json.me.wagered === 1000000, r.json.me);
await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'aff-dep-1', roblox_id: '7007210', username: 'AffSupporter', qty: 1000000, source: 'trade' }] } });
await call('/api/wallet/sync', { method: 'POST', headers: AFFS.auth, body: { gems: 1000000, wagered: 1e15, pets: [] } });
r = await call('/api/affiliates', { headers: AFFO.session });
check('fake wagers are capped at 20x the deposit, with a 100M floor', r.json.me && r.json.me.earned === 1000000 && r.json.me.wagered === 100000000, r.json.me);
const affOwnerBefore = (await call('/api/wallet', { headers: AFFO.auth })).json.wallet.gems;
r = await call('/api/affiliates', { method: 'POST', headers: AFFO.session, body: { action: 'claim' } });
check('affiliate claim cannot exceed the capped earnings', r.json.ok === true && r.json.claimed === 1000000 && r.json.gems === affOwnerBefore + 1000000, { claimed: r.json.claimed, gems: r.json.gems });

const NOOP = await mkWallet('7007211', 'NoopUser');
await call('/api/wallet/sync', { method: 'POST', headers: NOOP.auth, body: { gems: 10000000, wagered: 10000000, pets: [] } });
const noopRev = (await call('/api/wallet', { headers: NOOP.auth })).json.wallet.rev;
r = await call('/api/wallet/sync', { method: 'POST', headers: NOOP.auth, body: { gems: 10000000, wagered: 10000000, rev: noopRev, pets: [] } });
check('a no-op sync does not burn the wallet revision', r.json.ok === true && r.json.wallet.rev === noopRev, { rev: r.json.wallet && r.json.wallet.rev, want: noopRev });
r = await call('/api/wallet/sync', { method: 'POST', headers: NOOP.auth, body: { gems: 9000000, wagered: 10000000, rev: noopRev, pets: [] } });
check('a loss sync still applies after another tab sent a no-op snapshot', r.json.ok === true && r.json.wallet.gems === 9000000 && r.json.wallet.rev === noopRev + 1, r.json.wallet || r.json);
const rawMissing = await worker.fetch(new Request(origin + '/api/wallet/sync', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, ...NOOP.auth }, body: JSON.stringify({ gems: 1, wagered: 1, pets: [] }) }), env);
const missingJson = await rawMissing.json();
check('wallet sync requires a revision', rawMissing.status === 409 && missingJson.error === 'rev_required', missingJson);

const DEBT = await mkWallet('7007212', 'DebtUser');
await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'debt-1', roblox_id: '7007212', username: 'DebtUser', qty: 10000000, source: 'trade' }] } });
await call('/api/wallet/sync', { method: 'POST', headers: DEBT.auth, body: { gems: 10000000, wagered: 10000000, pets: [] } });
r = await call('/api/wallet/withdraw', { method: 'POST', headers: DEBT.auth, body: { type: 'gems', amount: 8000000, transport: 'trade' } });
const debtWd = r.json.withdrawal.id;
await call('/api/wallet/queue/cancel', { method: 'POST', headers: DEBT.auth, body: { kind: 'withdraw' } });
await call('/api/wallet/sync', { method: 'POST', headers: DEBT.auth, body: { gems: 0, wagered: 10000000, pets: [] } });
const debtLate = await call('/api/bot/processed', { method: 'POST', headers: BOT, body: { withdrawals: { [debtWd]: 'debt-late' } } });
let dw = (await call('/api/wallet', { headers: DEBT.auth })).json.wallet;
check('a delivered cancelled gem payout becomes debt instead of vanishing', debtLate.json.processed_count === 1 && dw.gems === 0 && dw.debt === 8000000, dw);
await call('/api/wallet/sync', { method: 'POST', headers: DEBT.auth, body: { gems: 1000000, wagered: 10000000, pets: [] } });
dw = (await call('/api/wallet', { headers: DEBT.auth })).json.wallet;
check('a positive sync pays gem debt before it can be withdrawn', dw.gems === 0 && dw.debt === 7000000, dw);
await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'debt-2', roblox_id: '7007212', username: 'DebtUser', qty: 5000000, source: 'trade' }] } });
dw = (await call('/api/wallet', { headers: DEBT.auth })).json.wallet;
check('a deposit pays gem debt first', dw.gems === 0 && dw.debt === 2000000, dw);
await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'debt-3', roblox_id: '7007212', username: 'DebtUser', qty: 5000000, source: 'trade' }] } });
dw = (await call('/api/wallet', { headers: DEBT.auth })).json.wallet;
check('gems become spendable after the debt is cleared', dw.gems === 3000000 && dw.debt === 0, dw);

const PR = await mkWallet('7007213', 'PetRevUser');
await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'pr-pet-1', roblox_id: '7007213', username: 'PetRevUser', pet: 'Huge Bandana Shiba', pt: 0, sh: false, source: 'trade' }] } });
const prPet = (await call('/api/wallet', { headers: PR.auth })).json.wallet.pets[0];
r = await call('/api/wallet/withdraw', { method: 'POST', headers: PR.auth, body: { type: 'pet', pet_uid: prPet.uid, transport: 'trade' } });
const prWd1 = r.json.withdrawal.id;
await call('/api/wallet/queue/cancel', { method: 'POST', headers: PR.auth, body: { kind: 'withdraw' } });
r = await call('/api/wallet/withdraw', { method: 'POST', headers: PR.auth, body: { type: 'pet', pet_uid: prPet.uid, transport: 'trade' } });
const prWd2 = r.json.withdrawal.id;
await call('/api/bot/processed', { method: 'POST', headers: BOT, body: { withdrawals: { [prWd1]: 'pr-late' } } });
const prWallet = (await call('/api/wallet', { headers: PR.auth })).json.wallet;
const prList = (await call('/api/wallet/withdrawals', { headers: PR.auth })).json.withdrawals || [];
check('a delivered cancelled pet payout cancels the duplicate pet withdrawal', prWallet.pets.length === 0 && prList.some((x) => x.id === prWd2 && x.status === 'cancelled'), { pets: prWallet.pets, w: prList.map((x) => [x.id, x.status]) });

// ── live RAP feed without a fixture: D1 snapshot, then deposit priced from the snapshot ──
const envLive = { ...env };
delete envLive.PET_VALUES_JSON;
let liveCalls = 0;
const savedFetch = globalThis.fetch;
globalThis.fetch = async (input) => {
  const u = String(typeof input === 'string' ? input : input.url);
  liveCalls += 1;
  if (u === 'https://ps99.biggamesapi.io/api/rap') return jsonRes({ data: [
    { category: 'Pet', configData: { id: 'Test Live Pet', pt: 0 }, value: 1234 },
    { category: 'Pet', configData: { id: 'Test Live Pet', pt: 2, sh: true }, value: 987654321 },
  ] });
  if (u === 'https://ps99.biggamesapi.io/api/collection/Pets') return jsonRes({ data: [
    { configName: 'Test Live Pet', category: 'Titanic', configData: { thumbnail: 'rbxassetid://4242' } },
  ] });
  throw new Error('unexpected fetch ' + u);
};
try {
  let res = await worker.fetch(new Request(origin + '/api/values?q=' + encodeURIComponent('Test Live Pet'), { headers: { Origin: origin } }), envLive);
  const liveJson = await res.json();
  check('values API uses the live RAP feed when no fixture is set', liveJson.ok === true && liveJson.source === 'rap' && liveJson.pets.some((p) => p.name === 'Test Live Pet' && p.variant === 'Normal' && p.value === 1234) && liveJson.pets.some((p) => p.variant === 'Shiny Rainbow' && p.value === 987654321), liveJson.pets && liveJson.pets.slice(0, 3));
  const snap = db.prepare('SELECT data FROM pet_values_cache WHERE id = 1').get();
  const snapRow = snap ? snap.data.split('\n')[1] : '';
  const snapCols = snapRow ? snapRow.split('\t') : [];
  check('live RAP snapshot is saved to D1 compactly with all six variants', !!snap && snapCols[0] === 'Test Live Pet' && snapCols[1] === '1234' && snapCols[6] === '987654321' && snapCols.slice(1, 7).every((v) => Number(v) > 0) && snapCols[7] === 't' && snapCols[8] === '4242', snapRow);
  const callsAfterValues = liveCalls;
  res = await worker.fetch(new Request(origin + '/api/bot/deposit', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, ...BOT }, body: JSON.stringify({ deposits: [{ uuid: 'live-gems-only', roblox_id: '7007010', username: 'LiveGuy', qty: 55, source: 'trade' }] }) }), envLive);
  const gemOnly = await res.json();
  check('gem-only deposit is credited 1:1 with no network call', gemOnly.results['live-gems-only'] === 'credited' && liveCalls === callsAfterValues, { results: gemOnly.results, calls: liveCalls });
  res = await worker.fetch(new Request(origin + '/api/bot/deposit', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, ...BOT }, body: JSON.stringify({ deposits: [{ uuid: 'live-1', roblox_id: '7007009', username: 'LiveGuy', pet: 'Test Live Pet', pt: 2, sh: true, source: 'trade' }] }) }), envLive);
  const depLiveJson = await res.json();
  check('deposit is priced from the RAP snapshot without a network call', depLiveJson.results['live-1'] === 'credited' && liveCalls === callsAfterValues, { results: depLiveJson.results, calls: liveCalls });
  const liveRow = db.prepare("SELECT name, variant, value FROM wallet_pets WHERE uid = 'dep-live-1'").get();
  check('live RAP deposit gets the exact variant value and display name', !!liveRow && liveRow.name === 'Shiny Rainbow Test Live Pet' && liveRow.variant === 'Shiny Rainbow' && liveRow.value === 987654321, liveRow);
} finally {
  globalThis.fetch = savedFetch;
}


// ── anti-dupe: game credit ledger, report caps, server rain, reward cases ──
const DUPE_SESSION = { Authorization: 'Bearer ' + sessionToken('7007501', 'DupeTester') };
r = await call('/api/wallet/session', { method: 'POST', headers: DUPE_SESSION, body: { roblox_id: '7007501' } });
const DUPE_AUTH = { Authorization: 'Bearer ' + r.json.token };
r = await call('/api/wallet/sync', { method: 'POST', headers: DUPE_AUTH, credit: false, body: { gems: 50000000, wagered: 0, pets: [] } });
check('sync rejects new gems with no game credit', r.status === 409 && r.json.error === 'wallet_stale' && r.json.wallet && r.json.wallet.gems === 0, { status: r.status, err: r.json && r.json.error, gems: r.json && r.json.wallet && r.json.wallet.gems });
r = await call('/api/wallet/sync', { method: 'POST', headers: DUPE_AUTH, credit: false, body: { gems: 0, wagered: 0, pets: [{ uid: 'dupe-pet-1', name: 'Huge Cat', variant: 'Normal', value: 15545636114 }] } });
check('sync rejects a new pet with no Upgrader pet credit', r.status === 200 && r.json.wallet.pets.length === 0, r.json.wallet && r.json.wallet.pets.map((p) => p.name));
/* Game stakes must be backed by the real wallet: give the tester 10M before the next reports. */
await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'dupe-gems-1', roblox_id: '7007501', username: 'DupeTester', qty: 10000000, source: 'trade' }] } });
await call('/api/wallet/sync', { method: 'POST', headers: DUPE_AUTH, credit: false, body: { gems: 10000000, wagered: 0, pets: [] } });
r = await call('/api/wallet/game', { method: 'POST', headers: DUPE_AUTH, pace: false, body: { game: 'dice', stake: 1000000, payout: 5000000 , match_id: 't-13' } });
check('game report rejects a payout above the game cap', r.status === 400 && r.json.error === 'bad_payout', r.json);
r = await call('/api/wallet/game', { method: 'POST', headers: DUPE_AUTH, pace: false, body: { game: 'cases', stake: 10000000, payout: 150000000 , match_id: 't-14' } });
check('cases report within the cap is accepted', r.status === 200 && r.json.ok === true, r.json);
r = await call('/api/wallet/sync', { method: 'POST', headers: DUPE_AUTH, credit: false, body: { gems: 140000000, wagered: 0, pets: [] } });
check('sync accepts gems earned from a checked game report', r.status === 200 && r.json.wallet.gems === 140000000, { status: r.status, gems: r.json.wallet && r.json.wallet.gems, err: r.json.error });
r = await call('/api/wallet/game', { method: 'POST', headers: DUPE_AUTH, pace: false, body: { game: 'mines', stake: 1000000, payout: 0 , match_id: 't-15' } });
check('game reports sent too fast are refused', r.status === 429 && r.json.error === 'too_fast', r.json);
r = await call('/api/wallet/game', { method: 'POST', headers: DUPE_AUTH, body: { game: 'upgrader', stake: 10000000, payout: 0, kind: 'prize', pet_value: 50000000 , match_id: 't-16' } });
check('upgrader pet prize is accepted and grants pet credit', r.status === 200 && r.json.ok === true, r.json);
r = await call('/api/wallet/sync', { method: 'POST', headers: DUPE_AUTH, credit: false, body: { gems: 130000000, wagered: 0, pets: [{ uid: 'dupe-pet-2', name: 'Huge Bandana Shiba', variant: 'Normal', value: 999 }] } });
const dupePet = r.json.wallet && r.json.wallet.pets.find((p) => p.uid === 'dupe-pet-2');
check('sync adds a pet paid for with Upgrader pet credit', !!dupePet && dupePet.value === 24767558, r.json.wallet && r.json.wallet.pets);
r = await call('/api/rain', { headers: DUPE_AUTH });
check('rain state reads from the server', r.status === 200 && r.json.ok === true && r.json.rain === null, r.json);
r = await call('/api/rain', { method: 'POST', headers: DUPE_AUTH, body: { action: 'create', pool: 10000000, msg: 'test rain' } });
check('rain pool is taken from the server wallet', r.status === 200 && r.json.ok === true && r.json.rain && r.json.rain.pool === 10000000 && r.json.wallet && r.json.wallet.gems === 120000000, { ok: r.json.ok, err: r.json.error, rain: r.json.rain, gems: r.json.wallet && r.json.wallet.gems });
const RAINB_SESSION = { Authorization: 'Bearer ' + sessionToken('7007502', 'RainGuest') };
r = await call('/api/wallet/session', { method: 'POST', headers: RAINB_SESSION, body: { roblox_id: '7007502' } });
const RAINB_AUTH = { Authorization: 'Bearer ' + r.json.token };
r = await call('/api/rain', { method: 'POST', headers: RAINB_AUTH, body: { action: 'join' } });
check('rain join needs 5 games today', r.status === 400 && r.json.error === 'games_required' && r.json.games_needed === 5, r.json);
db.prepare('UPDATE rains SET ends_at = ? WHERE settled = 0').run(Date.now() - 1000);
r = await call('/api/rain', { headers: DUPE_AUTH });
const rw0 = await call('/api/wallet', { headers: DUPE_AUTH });
check('an empty rain returns the pool to the creator', r.status === 200 && r.json.ok === true && r.json.rain === null && rw0.json.wallet.gems === 130000000, { rain: r.json.rain, gems: rw0.json.wallet && rw0.json.wallet.gems });
r = await call('/api/rain', { method: 'POST', headers: DUPE_AUTH, body: { action: 'create', pool: 7000000 } });
const rainId = r.json.rain && r.json.rain.id;
db.prepare("INSERT INTO rain_entrants (rain_id, roblox_id, name, avatar, created_at, paid) VALUES (?, ?, ?, '', ?, 0)").run(String(rainId), '7007502', 'RainGuest', Date.now());
db.prepare('UPDATE rains SET ends_at = ? WHERE id = ?').run(Date.now() - 1000, String(rainId));
r = await call('/api/rain', { headers: DUPE_AUTH });
r = await call('/api/rain', { headers: DUPE_AUTH });
const rb = await call('/api/wallet', { headers: RAINB_AUTH });
const rc = await call('/api/wallet', { headers: DUPE_AUTH });
check('a rain split pays each entrant once on the server', rb.json.wallet.gems === 7000000 && rc.json.wallet.gems === 123000000 && r.json.rain === null, { guest: rb.json.wallet && rb.json.wallet.gems, creator: rc.json.wallet && rc.json.wallet.gems });
r = await call('/api/wallet/levelreward', { method: 'POST', headers: RAINB_AUTH, body: { case: 'bronze' } });
check('reward case needs the level', r.status === 400 && r.json.error === 'level_required', r.json);
const w0 = (await call('/api/wallet', { headers: DUPE_AUTH })).json.wallet;
r = await call('/api/wallet/sync', { method: 'POST', headers: DUPE_AUTH, credit: false, body: { gems: w0.gems, wagered: 30000000000, pets: (w0.pets || []).map((p) => ({ uid: p.uid, name: p.name, variant: 'Normal', value: p.value })) } });
r = await call('/api/wallet/levelreward', { method: 'POST', headers: DUPE_AUTH, body: { case: 'bronze' } });
check('reward case is rolled and paid by the server once a day', r.status === 200 && r.json.ok === true && r.json.reward >= 10000000 && r.json.wallet && r.json.wallet.gems === w0.gems + r.json.reward && r.json.rewards && r.json.rewards.bronze > 0, { ok: r.json.ok, err: r.json.error, reward: r.json.reward, gems: r.json.wallet && r.json.wallet.gems, start: w0.gems });
r = await call('/api/wallet/levelreward', { method: 'POST', headers: DUPE_AUTH, body: { case: 'bronze' } });
check('reward case cannot be opened twice the same day', r.status === 400 && r.json.error === 'not_ready', r.json);
r = await call('/api/poll?parts=rain');
check('shared poll batch carries the rain part', r.status === 200 && r.json.ok === true && r.json.results && r.json.results.rain && r.json.results.rain.status === 200 && r.json.results.rain.body && r.json.results.rain.body.ok === true, r.json);

/* v1.1 anti-dupe: a match id is paid once, so a refresh or a replayed settlement
   cannot mint the same win twice. */
r = await call('/api/wallet/game', { method: 'POST', headers: CA_AUTH, body: { game: 'dice', stake: 10000000, payout: 20000000, match_id: 'dup-probe-1' } });
check('first report of a match is accepted', r.status === 200 && r.json.ok === true, r.json);
r = await call('/api/wallet/game', { method: 'POST', headers: CA_AUTH, body: { game: 'dice', stake: 10000000, payout: 20000000, match_id: 'dup-probe-1' } });
check('replaying the same match is refused', r.status === 409 && r.json.error === 'duplicate_match', r.json);
r = await call('/api/wallet/game', { method: 'POST', headers: CA_AUTH, body: { game: 'dice', stake: 10000000, payout: 20000000 } });
check('a report without a match id is refused', r.status === 400 && r.json.error === 'match_id_required', r.json);

// ── anti-dupe: a report with no real balance behind it cannot mint gems or pets ──
const FAKE_SESSION = { Authorization: 'Bearer ' + sessionToken('7007509', 'FakeStaker') };
r = await call('/api/wallet/session', { method: 'POST', headers: FAKE_SESSION, body: { roblox_id: '7007509' } });
const FAKE_AUTH = { Authorization: 'Bearer ' + r.json.token };
await call('/api/bot/deposit', { method: 'POST', headers: BOT, body: { deposits: [{ uuid: 'fake-gems-1', roblox_id: '7007509', username: 'FakeStaker', qty: 5000000, source: 'trade' }] } });
await call('/api/wallet/sync', { method: 'POST', headers: FAKE_AUTH, credit: false, body: { gems: 5000000, wagered: 0, pets: [] } });
r = await call('/api/wallet/game', { method: 'POST', headers: FAKE_AUTH, pace: false, body: { game: 'coinflip', stake: 0, pet_stake: 1000000000000, payout: 1000000000000, match_id: 'fake-1' } });
check('a pet stake the wallet does not own cannot be turned into gems', r.status === 400 && r.json.error === 'bad_payout', r.json);
r = await call('/api/wallet/game', { method: 'POST', headers: FAKE_AUTH, body: { game: 'upgrader', stake: 1000000, payout: 0, kind: 'prize', pet_value: 26000000, match_id: 'fake-2' } });
check('an upgrader pet prize within the backed cap is accepted', r.status === 200 && r.json.ok === true, r.json);
r = await call('/api/wallet/sync', { method: 'POST', headers: FAKE_AUTH, credit: false, body: { gems: 5000000, wagered: 0, pets: [{ uid: 'fake-pet-1', name: 'Huge Bandana Shiba', variant: 'Normal', value: 24767558 }, { uid: 'fake-pet-2', name: 'Huge Bandana Shiba', variant: 'Normal', value: 24767558 }] } });
check('pet credit is exact: one pet per win value, no bonus pet', (r.json.wallet.pets || []).length === 1 && (r.json.wallet.pets || [])[0].uid === 'fake-pet-1', r.json.wallet && r.json.wallet.pets);
r = await call('/api/wallet/game', { method: 'POST', headers: FAKE_AUTH, body: { game: 'cases', stake: 5000000, payout: 75000000, match_id: 'fake-3' } });
check('a backed cases win is accepted', r.status === 200 && r.json.ok === true, r.json);
r = await call('/api/wallet/sync', { method: 'POST', headers: FAKE_AUTH, credit: false, body: { gems: 74000000, wagered: 5000000, pets: [{ uid: 'fake-pet-1', name: 'Huge Bandana Shiba', variant: 'Normal', value: 24767558 }] } });
check('sync credits only the backed win', r.status === 200 && r.json.wallet.gems === 74000000, { status: r.status, gems: r.json.wallet && r.json.wallet.gems, err: r.json.error });

// ── gem log: every win, loss and gem change, owner-only reader ─────────────
r = await call('/api/gemlogs');
check('gem log needs a verified session', r.status === 401 && r.json.error === 'verify_required', r.json);
r = await call('/api/gemlogs', { headers: TEST_SESSION });
check('gem log is owner only', r.status === 403 && r.json.error === 'owner_only', r.json);
r = await call('/api/gemlogs', { method: 'POST', headers: OWNER_SESSION, body: {} });
check('gem log has no write method', r.status === 405, r.status);
r = await call('/api/gemlogs?limit=500', { headers: OWNER_SESSION });
const glAll = (r.json && r.json.logs) || [];
check('owner reads the gem log, newest first, capped', r.status === 200 && r.json.ok === true && Array.isArray(glAll) && glAll.length > 0 && glAll.length <= 200 && glAll.every((l, i) => i === 0 || glAll[i - 1].id > l.id), { n: glAll.length, err: r.json && r.json.error });
const glWin = glAll.find((l) => l.kind === 'win' && l.game === 'cases' && l.delta === 70000000);
check('a backed cases win is logged with stake, payout and delta', !!glWin && glWin.stake === 5000000 && glWin.payout === 75000000 && typeof glWin.balance === 'number', glWin);
const glLoss = glAll.filter((l) => l.kind === 'loss');
check('losses are logged with a negative delta', glLoss.length > 0 && glLoss.every((l) => l.delta < 0 && l.payout < l.stake), glLoss[0]);
const glSync = glAll.find((l) => l.kind === 'sync' && l.delta === 69000000);
check('a wallet sync gem change is logged with the new balance', !!glSync && glSync.balance === 74000000, glSync);
r = await call('/api/gemlogs?kind=loss&limit=5', { headers: OWNER_SESSION });
check('gem log can filter by kind', r.status === 200 && r.json.logs.length > 0 && r.json.logs.every((l) => l.kind === 'loss'), r.json && r.json.logs && r.json.logs[0]);
const glUser = glWin ? (glWin.username || glWin.roblox_id) : '';
r = await call('/api/gemlogs?limit=50&user=' + encodeURIComponent(glUser), { headers: OWNER_SESSION });
check('gem log can filter by player', r.status === 200 && r.json.logs.length > 0 && r.json.logs.every((l) => String(l.username).toLowerCase() === String(glUser).toLowerCase() || l.roblox_id === glUser), { user: glUser, n: r.json && r.json.logs && r.json.logs.length });

// ── provably fair: seed commit, rounds, client seed, rotate reveal ─────────
r = await call('/api/fair');
check('fair seeds need a verified session', r.status === 401 && r.json.error === 'verify_required', r.json);
r = await call('/api/fair', { headers: TEST_SESSION });
check('fair seeds open with a seed hash, client seed and nonce', r.status === 200 && r.json.ok === true && /^[0-9a-f]{64}$/.test(r.json.seedHash) && typeof r.json.clientSeed === 'string' && r.json.clientSeed.length > 0 && r.json.nonce === 0 && !('serverSeed' in r.json), r.json);
const fairHash0 = r.json.seedHash, fairClient0 = r.json.clientSeed;
r = await call('/api/fair', { method: 'POST', headers: TEST_SESSION, body: { action: 'round', game: 'slots' } });
check('fair round gives 3 slot floats and moves the nonce', r.status === 200 && r.json.ok === true && r.json.nonce === 1 && Array.isArray(r.json.floats) && r.json.floats.length === 3 && r.json.floats.every((f) => f >= 0 && f < 1), r.json && { nonce: r.json.nonce, floats: r.json.floats });
const slotFloats = r.json.floats;
r = await call('/api/fair', { method: 'POST', headers: TEST_SESSION, body: { action: 'round', game: 'plinko' } });
check('fair round gives 16 plinko floats from two HMAC blocks', r.status === 200 && r.json.nonce === 2 && Array.isArray(r.json.floats) && r.json.floats.length === 16 && r.json.floats.every((f) => f >= 0 && f < 1), r.json && { nonce: r.json.nonce, n: r.json.floats && r.json.floats.length });
const plinkoFloats = r.json.floats;
r = await call('/api/fair', { method: 'POST', headers: TEST_SESSION, body: { action: 'round', game: 'chicken' } });
check('fair round gives 10 chicken floats', r.status === 200 && r.json.nonce === 3 && Array.isArray(r.json.floats) && r.json.floats.length === 10 && r.json.seedHash === fairHash0, r.json && { nonce: r.json.nonce, n: r.json.floats && r.json.floats.length });
r = await call('/api/fair', { method: 'POST', headers: TEST_SESSION, body: { action: 'round', game: 'nope' } });
check('fair round refuses an unknown game', r.status === 400 && r.json.error === 'bad_game', r.json);
r = await call('/api/fair', { method: 'POST', headers: TEST_SESSION, body: { action: 'client', clientSeed: 'alice seed!' } });
check('fair client seed is saved and cleaned', r.status === 200 && r.json.ok === true && r.json.clientSeed === 'alice seed' && r.json.nonce === 3 && r.json.seedHash === fairHash0, r.json);
r = await call('/api/fair', { method: 'POST', headers: TEST_SESSION, body: { action: 'rotate' } });
check('fair rotate reveals the old server seed and its hash', r.status === 200 && r.json.ok === true && r.json.revealed && /^[0-9a-f]{64}$/.test(r.json.revealed.serverSeed) && r.json.revealed.seedHash === fairHash0 && r.json.revealed.clientSeed === 'alice seed' && r.json.revealed.nonce === 3, r.json && r.json.revealed);
const fairRevealed = r.json.revealed;
check('the revealed seed hashes to the published hash', !!fairRevealed && (await fairHashSeed(fairRevealed.serverSeed)) === fairRevealed.seedHash);
check('fair rotate starts a fresh seed and nonce', /^[0-9a-f]{64}$/.test(fairHash0) && r.json.nonce === 0 && r.json.seedHash !== fairHash0 && r.json.clientSeed !== 'alice seed', { before: fairHash0, after: r.json.seedHash, nonce: r.json.nonce });
const fairReplaySlot = !!fairRevealed && JSON.stringify(await fairRoundFloats({ serverSeed: fairRevealed.serverSeed, clientSeed: fairClient0, nonce: 1, count: 3 })) === JSON.stringify(slotFloats);
const fairReplayPlinko = !!fairRevealed && JSON.stringify(await fairRoundFloats({ serverSeed: fairRevealed.serverSeed, clientSeed: fairClient0, nonce: 2, count: 16 })) === JSON.stringify(plinkoFloats);
check('past rounds reproduce from the revealed server seed', fairReplaySlot && fairReplayPlinko, { slot: fairReplaySlot, plinko: fairReplayPlinko });
r = await call('/api/fair', { method: 'POST', headers: TEST_SESSION, body: { action: 'round', game: 'plinko', balls: 25 } });
const ballRounds25 = (r.json && r.json.rounds) || [];
check('fair round deals 25 plinko balls on nonces 1 to 25', r.status === 200 && r.json.ok === true && r.json.nonce === 25 && ballRounds25.length === 25 && ballRounds25.every((x, i) => x.nonce === i + 1 && Array.isArray(x.floats) && x.floats.length === 16 && x.floats.every((f) => f >= 0 && f < 1)) && JSON.stringify(r.json.floats) === JSON.stringify(ballRounds25[24].floats), r.json && { nonce: r.json.nonce, rounds: ballRounds25.length });
r = await call('/api/fair', { method: 'POST', headers: TEST_SESSION, body: { action: 'round', game: 'plinko', balls: 99 } });
check('plinko ball count is capped at 25', r.status === 200 && r.json.nonce === 50 && Array.isArray(r.json.rounds) && r.json.rounds.length === 25, r.json && { nonce: r.json.nonce, rounds: r.json.rounds && r.json.rounds.length });
r = await call('/api/fair', { method: 'POST', headers: TEST_SESSION, body: { action: 'round', game: 'slots', balls: 10 } });
check('other games keep one round when balls is sent', r.status === 200 && r.json.nonce === 51 && Array.isArray(r.json.rounds) && r.json.rounds.length === 1 && r.json.rounds[0].floats.length === 3, r.json && { nonce: r.json.nonce, rounds: r.json.rounds && r.json.rounds.length });
r = await call('/api/fair', { method: 'POST', headers: TEST_SESSION, body: { action: 'rotate' } });
const revBalls = r.json && r.json.revealed;
const replayBall0 = !!revBalls && JSON.stringify(await fairRoundFloats({ serverSeed: revBalls.serverSeed, clientSeed: revBalls.clientSeed, nonce: 1, count: 16 })) === JSON.stringify(ballRounds25[0].floats);
check('each ball in a multi-ball drop replays from its own nonce', replayBall0 && !!revBalls && revBalls.nonce === 51, { replay: replayBall0, nonce: revBalls && revBalls.nonce });
r = await call('/api/fair', { method: 'POST', headers: { Authorization: TEST_SESSION.Authorization, Origin: 'https://evil.test' }, body: { action: 'rotate' } });
check('fair changes refuse another origin', r.status === 403 && r.json.error === 'forbidden_origin', r.json);

console.log(failures ? `\n${failures} FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
