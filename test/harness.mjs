// Local test harness: runs the real worker.js against an in-memory SQLite D1 shim.
// Run: node test/harness.mjs
import { DatabaseSync } from 'node:sqlite';
import { createHmac } from 'node:crypto';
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

const env = {
  DB,
  BOT_API_KEY: 'test-bot-key',
  WALLET_SECRET: 'test-wallet-secret',
  SESSION_SECRET,
  ASSETS: { fetch: async () => new Response('<html>asset</html>', { headers: { 'Content-Type': 'text/html' } }) },
};

const origin = 'https://bloxyunbox.test';
let failures = 0;
function check(name, ok, extra) {
  if (!ok) failures += 1;
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (extra ? '  ' + JSON.stringify(extra).slice(0, 220) : ''));
}

async function call(path, { method = 'GET', body, headers = {} } = {}) {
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

r = await call('/api/chat');
check('chat route still answers (or 503 without schema)', r.status === 200 || r.status === 503, r.json);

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

r = await call('/api/bot/deposit', {
  method: 'POST', headers: BOT,
  body: { deposits: [{ uuid: 'trade-1-99-p1', roblox_id: '123456789', username: 'Tester', pet: 'Huge Bandana Shiba', pt: 0, sh: false, source: 'trade' }] },
});
check('pet deposit credited at cosmic value', r.json.results['trade-1-99-p1'] === 'credited', r.json);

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
check('pet priced from cosmic catalogue', w.pets[0].value === 20660000, w.pets[0]);
check('wager requirement set from deposit', w.wager_required === 25000000 && w.wager_left === 25000000, { need: w.wager_required, left: w.wager_left });

// ── sync from the page ────────────────────────────────────────────────────
const petUid = w.pets[0].uid;
r = await call('/api/wallet/sync', {
  method: 'POST', headers: AUTH,
  body: { gems: 40000000, wagered: 10000000, username: 'Tester', pets: [{ uid: petUid, name: 'Huge Bandana Shiba', variant: 'Normal', value: 20660000 }] },
});
check('sync applies gems and wagered', r.json.wallet.gems === 40000000 && r.json.wallet.wagered === 10000000, { gems: r.json.wallet.gems, wagered: r.json.wallet.wagered });
check('sync keeps the deposited pet', r.json.wallet.pets.length === 1, r.json.wallet.pets);

r = await call('/api/wallet/sync', {
  method: 'POST', headers: AUTH,
  body: { gems: 40000000, wagered: 10000000, username: 'Mallory', pets: [{ uid: petUid, name: 'Huge Bandana Shiba', variant: 'Normal', value: 20660000 }] },
});
check('sync cannot change the payout username', r.status === 200 && r.json.wallet.username === 'Tester', r.json.wallet && r.json.wallet.username);

// a game win adds a pet on the page
r = await call('/api/wallet/sync', {
  method: 'POST', headers: AUTH,
  body: { gems: 40000000, wagered: 10000000, username: 'Tester', pets: [{ uid: petUid, name: 'Huge Bandana Shiba', variant: 'Normal', value: 20660000 }, { uid: 'witem-win-1', name: 'Huge Cat', variant: 'Normal', value: 30000000 }] },
});
check('sync adds a page-side pet', r.json.wallet.pets.length === 2, r.json.wallet.pets.map((p) => p.name));

// ── withdrawals ───────────────────────────────────────────────────────────
r = await call('/api/wallet/withdraw', { method: 'POST', headers: AUTH, body: { type: 'gems', amount: 500000, transport: 'mailbox' } });
check('gem withdrawal under minimum refused', r.json.error === 'amount_too_small', r.json);

r = await call('/api/wallet/withdraw', { method: 'POST', headers: AUTH, body: { type: 'gems', amount: 5000000, transport: 'mailbox' } });
check('gem withdrawal with wager left refused', r.json.error === 'wager_required', r.json);

r = await call('/api/wallet/sync', {
  method: 'POST', headers: AUTH,
  body: { gems: 40000000, wagered: 25000000, username: 'Tester', pets: [{ uid: petUid, name: 'Huge Bandana Shiba', variant: 'Normal', value: 20660000 }, { uid: 'witem-win-1', name: 'Huge Cat', variant: 'Normal', value: 30000000 }] },
});
r = await call('/api/wallet/withdraw', { method: 'POST', headers: AUTH, body: { type: 'gems', amount: 5000000, transport: 'mailbox' } });
check('gem withdrawal accepted once wagered', r.json.ok === true && r.json.wallet.gems === 35000000, { ok: r.json.ok, gems: r.json.wallet && r.json.wallet.gems, err: r.json.error });
const wdGems = r.json.withdrawal.id;
check('withdrawal assigned to the online bot', r.json.withdrawal.bot === 'BloxyDep1', r.json.withdrawal);

r = await call('/api/wallet/withdraw', { method: 'POST', headers: AUTH, body: { type: 'pet', pet_uid: petUid, transport: 'trade' } });
check('pet withdrawal holds the pet', r.json.ok === true && r.json.wallet.pets.length === 1, { ok: r.json.ok, pets: r.json.wallet && r.json.wallet.pets.length });
const wdPet = r.json.withdrawal.id;

r = await call('/api/wallet/withdraw', { method: 'POST', headers: AUTH, body: { type: 'pet', pet_uid: petUid, transport: 'trade' } });
check('same pet cannot be withdrawn twice', r.json.error === 'pet_not_in_wallet', r.json);

// a stale tab syncs the old pet list: the held pet must not come back
r = await call('/api/wallet/sync', {
  method: 'POST', headers: AUTH,
  body: { gems: 35000000, wagered: 25000000, username: 'Tester', pets: [{ uid: petUid, name: 'Huge Bandana Shiba', variant: 'Normal', value: 20660000 }, { uid: 'witem-win-1', name: 'Huge Cat', variant: 'Normal', value: 30000000 }] },
});
check('stale sync cannot restore a held pet', r.json.wallet.pets.length === 1 && r.json.wallet.withdrawing.length === 1, { owned: r.json.wallet.pets.length, held: r.json.wallet.withdrawing.length });

r = await call('/api/bot/withdrawals?bot=BloxyDep1', { headers: BOT });
check('bot sees both jobs', r.json.count === 2, r.json.withdrawals.map((x) => x.type));

r = await call('/api/bot/processed', { method: 'POST', headers: BOT, body: { withdrawals: { [wdGems]: 'tx-1', [wdPet]: 'tx-2' } } });
check('payouts confirmed', r.json.processed_count === 2, r.json);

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

// ── bot log + catalog ─────────────────────────────────────────────────────
r = await call('/api/bot/log', { method: 'POST', headers: BOT, body: { bot: 'BloxyDep1', lines: [{ level: 'info', tag: 'DEPOSIT', msg: 'claimed uuid=abc' }] } });
check('bot log accepted', r.json.ok === true, r.json);

r = await call('/api/bot/pets', { headers: BOT });
check('catalogue served to the bot', r.json.pets.length === 119, { n: r.json.pets.length, first: r.json.pets[0] });

r = await call('/api/wallet/withdrawals', { headers: AUTH });
check('user sees withdrawal history', Array.isArray(r.json.withdrawals) && r.json.withdrawals.length >= 3, { n: r.json.withdrawals && r.json.withdrawals.length });

// ── Roblox verification: owner uses the group description or shout, others use the join flow ──
const realFetch = globalThis.fetch;
let mockShout = null;
let mockDesc = '';
let mockGroupDown = false;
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
check('owner wallet has a pet with a checked value', !!(ownerPet && ownerPet.uid && ownerPet.value === 20660000), ownerPet);

r = await call('/api/giveaways', { method: 'POST', headers: TEST_SESSION, body: { action: 'create', pet: ownerPet.uid, hours: 24, level: 1 } });
check('non-owner cannot host a giveaway', r.status === 403 && r.json.error === 'role_required', r.json);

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
const gvPet = ((r.json && r.json.giveaways) || []).find((g) => g.role === 'owner' && g.value === 20660000);
check('giveaway uses the wallet pet name and value and caps the min level at 50', r.status === 200 && r.json.ok === true && !!gvPet && gvPet.title === 'Huge Bandana Shiba' && gvPet.minLevel === 50 && gvPet.endsAt > Date.now() + 23 * 3600000, gvPet || r.json);

r = await call('/api/wallet/sync', { method: 'POST', headers: OWNER_AUTH, body: { gems: 0, wagered: 0, username: 'Pizzabot_123', pets: [{ uid: ownerPet.uid, name: ownerPet.name, variant: ownerPet.variant, value: 0 }] } });
r = await call('/api/giveaways', { method: 'POST', headers: OWNER_SESSION, body: { action: 'create', pet: ownerPet.uid, hours: 2, level: 1 } });
check('zero-value wallet pet is refused', r.status === 400 && r.json.error === 'pet_no_value', r.json);

r = await call('/api/giveaways');
check('public giveaway list shows the wallet pet giveaway', r.status === 200 && (r.json.giveaways || []).some((g) => g.title === 'Huge Bandana Shiba' && g.value === 20660000 && g.minLevel === 50), (r.json.giveaways || []).map((g) => g.title));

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

console.log(failures ? `\n${failures} FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
