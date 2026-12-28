// Runs the shared-wallet block and the level/xp block exactly as they sit inside
// bloxyturn.html, with the page globals stubbed, against the real worker.js in-process.
// Run: node test/client-logic.mjs
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import worker from '../bloxyunbox-site-src/worker.js';

// Roblox profile lookups from /api/bots must not hit the network in tests.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const u = String(typeof input === 'string' ? input : input.url);
  if (u.startsWith('https://users.roblox.com/v1/users/')) return new Response(JSON.stringify({ id: 12285083656, name: 'Bloxyturn_1', displayName: 'Bloxyturn_1' }), { headers: { 'Content-Type': 'application/json' } });
  if (u.startsWith('https://thumbnails.roblox.com/')) return new Response(JSON.stringify({ data: [{ state: 'Completed', imageUrl: 'https://example.test/avatar.png' }] }), { headers: { 'Content-Type': 'application/json' } });
  /* Pet RAP feed is offline in this test: the worker must fall back to its built-in Cosmic catalogue. */
  if (u.startsWith('https://ps99.biggamesapi.io/')) return new Response('{}', { status: 503 });
  return realFetch(input, init);
};

// ── pull the block out of the page so we test the shipped code ─────────────
const html = readFileSync(new URL('../bloxyturn.html', import.meta.url), 'utf8');
const start = html.indexOf('/* ===== live wallet:');
const end = html.indexOf('function walletWithdraw(){', start);
if (start < 0 || end < 0) throw new Error('live wallet block not found in bloxyturn.html');
const block = html.slice(start, end);
console.log('block length:', block.length, 'bytes');

// ── D1 shim + worker ──────────────────────────────────────────────────────
const db = new DatabaseSync(':memory:');
class Stmt {
  constructor(sql) { this.sql = sql; this.params = []; }
  bind(...params) { const s = new Stmt(this.sql); s.params = params; return s; }
  async first() { const row = db.prepare(this.sql).get(...this.params); return row === undefined ? null : row; }
  async all() { return { results: db.prepare(this.sql).all(...this.params) }; }
  async run() { const info = db.prepare(this.sql).run(...this.params); return { meta: { last_row_id: Number(info.lastInsertRowid), changes: Number(info.changes) } }; }
}
const env = {
  DB: { prepare: (s) => new Stmt(s), batch: async (list) => Promise.all(list.map((s) => s.run())) },
  BOT_API_KEY: 'test-bot-key',
  WALLET_SECRET: 'test-wallet-secret',
  SESSION_SECRET: 'test-session-secret-0123456789abcdef',
};
const ORIGIN = 'https://bloxyunbox.test';
/* Real Roblox session token for the stubbed verified player (same format as createSession in worker.js). */
const TEST_SESSION_TOKEN = (() => {
  const body = Buffer.from(JSON.stringify({ id: '123456789', name: 'Tester', exp: Date.now() + 3600000 })).toString('base64url');
  return body + '.' + createHmac('sha256', env.SESSION_SECRET).update(body).digest('base64url');
})();
async function workerFetch(path, opts = {}) {
  const res = await worker.fetch(new Request(ORIGIN + path, {
    method: opts.method || 'GET',
    headers: { Origin: ORIGIN, ...(opts.headers || {}) },
    body: opts.body === undefined ? undefined : (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)),
  }), env);
  const text = await res.text();
  return { status: res.status, ok: res.ok, json: () => Promise.resolve(JSON.parse(text)) };
}

// ── page stubs ────────────────────────────────────────────────────────────
const els = new Map();
function el(id, props = {}) {
  if (!els.has(id)) els.set(id, { id, textContent: '', innerHTML: '', value: '', disabled: false, style: {}, dataset: {}, classList: { contains: () => false, add() {}, remove() {}, toggle() {} }, setAttribute() {}, focus() {}, ...props });
  return els.get(id);
}
const store = new Map();
const localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
let lastToast = '';
const sandbox = {
  console,
  setTimeout, clearTimeout, setInterval, clearInterval,
  Promise, JSON, Math, Number, String, Array, Object, Date, Error, RegExp, Intl,
  fetch: (path, opts) => workerFetch(path, opts),
  localStorage,
  document: {
    getElementById: (id) => el(id),
    querySelector: (sel) => (sel === '.wlt-demo' ? { textContent: 'Demo wallet text', dataset: {} } : sel === '.deposit-disclaimer' ? { textContent: 'disclaimer', dataset: {} } : sel === '.dep-gems-note' ? { innerHTML: 'note', dataset: {} } : null),
    querySelectorAll: () => [],
    body: { classList: { toggle() {} }, insertAdjacentHTML() {} },
  },
  window: {},
};
sandbox.globalThis = sandbox;
sandbox.window = sandbox;

// page globals the block touches
Object.assign(sandbox, {
  wallet: 0, items: [], wagerNeed: 0, wagerDone: 0, wagered: 0,
  walletSel: new Set(),
  hist: [],
  GEM: '<svg/>',
  rbxGet: () => ({ id: 123456789, name: 'Tester', token: TEST_SESSION_TOKEN, verified: true }),
  renderWallet() {}, bjBal() {}, wagerSave() {},
  walletLog(name, value, status, gem) { sandbox.hist.push({ name, value, status, gem }); },
  walletDrop(sel) { sandbox.items = sandbox.items.filter((x) => !sel.includes(x)); },
  walletSelPets() { return sandbox.items.filter((x) => x && x.type !== 'gem' && sandbox.walletSel.has(x.id)); },
  toast: (m) => { lastToast = m; },
  short: (n) => new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(n).toLowerCase(),
  fmt: (n) => Number(n).toLocaleString('en-US'),
  escapeMarket: (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
  IC: () => '<svg/>',
  SFX: { cashout() {}, join() {}, click() {}, tick() {} },
  closeModal() {}, renderWithdraw() {}, persist() {}, renderInventory() {},
  walletWagerMsg: () => 'Wager more gems before withdrawing gems.',
  walletGemAmount: () => ({ inp: el('wltGemIn'), raw: sandbox.__gemRaw || '', g: sandbox.__gemG || 0 }),
  wagerLeft: () => Math.max(0, sandbox.wagerNeed - sandbox.wagerDone),
  bjParse: (s) => {
    const t = String(s || '').toLowerCase().replace(/,/g, '');
    const m = t.match(/^([\d.]+)([kmbt]?)$/);
    if (!m) return NaN;
    return Math.floor(Number(m[1]) * ({ '': 1, k: 1e3, m: 1e6, b: 1e9, t: 1e12 }[m[2]]));
  },
});
sandbox.window = sandbox;

// pull the two patched page functions out of the page as well
function extractFunction(source, name) {
  const at = source.indexOf('function ' + name + '(');
  if (at < 0) throw new Error('function ' + name + ' not found');
  let depth = 0, started = false;
  for (let i = at; i < source.length; i++) {
    const c = source[i];
    if (c === '{') { depth++; started = true; }
    else if (c === '}') { depth--; if (started && depth === 0) return source.slice(at, i + 1); }
  }
  throw new Error('unbalanced ' + name);
}
const pageFns = extractFunction(html, 'walletWithdraw');

vm.createContext(sandbox);
vm.runInContext(block, sandbox, { filename: 'wallet-block.js' });
vm.runInContext(pageFns, sandbox, { filename: 'page-fns.js' });

let failures = 0;
const check = (name, ok, extra) => {
  if (!ok) failures += 1;
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (extra !== undefined ? '  ' + JSON.stringify(extra).slice(0, 220) : ''));
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const queueNotes = [];
sandbox.notifQueue = (kind, position, ahead) => queueNotes.push({ kind, position, ahead });

// every inline page script must compile: one stray await outside an async function breaks the whole page
const pageScripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter((m) => !/\bsrc\s*=/.test(m[1]) && m[2].trim());
let badScript = '';
for (const m of pageScripts) { try { new vm.Script(m[2]); } catch (e) { badScript = e.message; break; } }
check('every inline page script compiles', pageScripts.length > 0 && !badScript, { blocks: pageScripts.length, error: badScript });

// ── checks ────────────────────────────────────────────────────────────────
check('block defines the client', typeof sandbox.walletConnect === 'function' && typeof sandbox.walletApply === 'function');
check('token starts empty', sandbox.walletToken === '');
const consumeQ = vm.runInContext("localStorage.removeItem('bloxyConsumePetsV1:123456789');petConsumeAdd([{id:'cp-1',name:'Huge Cat',value:5},{id:'cp-2',name:'Huge Dog',value:2}]);petConsumeAdd([{id:'cp-1',name:'Huge Cat',value:5}]);walletConsumeRead().map(function(x){return x.uid}).join(',')", sandbox);
check('staked pets queue for consume sync without duplicates', consumeQ === 'cp-1,cp-2', consumeQ);
const consumeR = vm.runInContext("petConsumeRemove(['cp-1']);walletConsumeRead().map(function(x){return x.uid}).join(',')", sandbox);
check('unlisted pet can be removed from the consume queue', consumeR === 'cp-2', consumeR);
vm.runInContext("walletConsumeWrite([])", sandbox);

// a saved verification whose session died cannot open the shared wallet
const liveRbxGet = sandbox.rbxGet;
sandbox.rbxGet = () => ({ id: 123456789, name: 'Tester', verified: true, sessionDead: true });
const deadConnected = await sandbox.walletConnect();
check('connect stays off without a live Roblox session', deadConnected === false && sandbox.WALLET_LIVE === false && sandbox.walletToken === '', { live: sandbox.WALLET_LIVE });
sandbox.rbxGet = liveRbxGet;

const connected = await sandbox.walletConnect();
if (!connected) {
  vm.runInContext("walletApi('/api/wallet/session',{method:'POST',body:{roblox_id:'123456789',username:'Tester'}}).then(function(r){console.log('  direct walletApi OK, token:',String(r.token).slice(0,12))}).catch(function(e){console.log('  direct walletApi ERR:',e.message)})", sandbox);
  await wait(300);
}
check('connect gets a token', connected === true && sandbox.WALLET_LIVE === true, { live: sandbox.WALLET_LIVE, token: !!sandbox.walletToken });

// a bot deposit lands in D1
await workerFetch('/api/bot/deposit', {
  method: 'POST', headers: { 'X-Bot-Key': 'test-bot-key', 'Content-Type': 'application/json' },
  body: { deposits: [{ uuid: 'c-1', roblox_id: '123456789', username: 'Tester', qty: 25000000, source: 'trade' }] },
});
const refreshed = await sandbox.walletRefresh();
check('refresh pulls the deposit into the page', refreshed === true && sandbox.wallet === 25000000, { wallet: sandbox.wallet });
check('wager need follows the deposit', sandbox.wagerNeed === 25000000 && sandbox.wagerDone === 0, { need: sandbox.wagerNeed, done: sandbox.wagerDone });

// pet deposit becomes a wallet item
await workerFetch('/api/bot/deposit', {
  method: 'POST', headers: { 'X-Bot-Key': 'test-bot-key', 'Content-Type': 'application/json' },
  body: { deposits: [{ uuid: 'c-2', roblox_id: '123456789', username: 'Tester', pet: 'Huge Bandana Shiba', pt: 0, sh: false }] },
});
await sandbox.walletRefresh();
check('pet deposit shows as an item', sandbox.items.length === 1 && sandbox.items[0].name === 'Huge Bandana Shiba' && sandbox.items[0].value === 20660000, sandbox.items);

// deposit panel lists the bot
await workerFetch('/api/bot/heartbeat', {
  method: 'POST', headers: { 'X-Bot-Key': 'test-bot-key', 'Content-Type': 'application/json' },
  body: { bot: 'BloxyDep1', gems: 90000000, role: 'both', transport: 'both' },
});
els.set('deposit', el('deposit'));
const botsBox = { innerHTML: '', textContent: '' };
sandbox.document.querySelector = (sel) => (sel === '#deposit .bots-placeholder' ? botsBox : null);
sandbox.depositBotsRender();
await wait(400);
check('deposit panel renders the online bot', /Bloxyturn_1/.test(botsBox.innerHTML) && /@Bloxyturn_1/.test(botsBox.innerHTML) && /roblox\.com\/users\/12285083656\/profile/.test(botsBox.innerHTML), botsBox.innerHTML.slice(0, 220));

// the deposit bot is still listed when it is offline, with its Offline badge and a note
db.prepare("UPDATE wallet_bots SET last_seen = ? WHERE name = 'BloxyDep1'").run(Date.now() - 70000);
sandbox.depositBotsRender(true);
await wait(400);
check('deposit panel shows the offline bot in the withdrawal card style', /Bloxyturn_1/.test(botsBox.innerHTML) && /wlt-botcard/.test(botsBox.innerHTML) && /Deposits are handled by this bot/.test(botsBox.innerHTML) && /wlt-botst offline/.test(botsBox.innerHTML) && />Offline</.test(botsBox.innerHTML) && /wlt-steps/.test(botsBox.innerHTML) && /wlt-warn/.test(botsBox.innerHTML) && /Profile/.test(botsBox.innerHTML), botsBox.innerHTML.slice(0, 220));

// a withdraw-only bot is not listed as a deposit bot
await workerFetch('/api/bot/heartbeat', {
  method: 'POST', headers: { 'X-Bot-Key': 'test-bot-key', 'Content-Type': 'application/json' },
  body: { bot: 'WithdrawOnly', gems: 1000, role: 'withdraw', transport: 'both' },
});
sandbox.depositBotsRender(true);
await wait(400);
check('deposit panel hides a withdraw-only bot', !/WithdrawOnly/.test(botsBox.innerHTML), botsBox.innerHTML.slice(0, 220));
db.prepare("DELETE FROM wallet_bots WHERE name = 'WithdrawOnly'").run();

// the bot comes back online on the next heartbeat
await workerFetch('/api/bot/heartbeat', {
  method: 'POST', headers: { 'X-Bot-Key': 'test-bot-key', 'Content-Type': 'application/json' },
  body: { bot: 'BloxyDep1', gems: 90000000, role: 'both', transport: 'both' },
});
sandbox.depositBotsRender(true);
await wait(400);
check('deposit panel shows the bot online again after the next heartbeat', /wlt-botst online/.test(botsBox.innerHTML) && />Online</.test(botsBox.innerHTML) && !/wlt-botst offline/.test(botsBox.innerHTML), botsBox.innerHTML.slice(0, 220));

// pressing deposit joins the deposit queue and sends a notification
queueNotes.length = 0;
const qDeposit = await sandbox.walletQueueJoin('deposit');
check('deposit queue join sends the position notification', qDeposit && qDeposit.ok === true && qDeposit.queue && qDeposit.queue.position >= 1 && queueNotes.length === 1 && queueNotes[0].kind === 'deposit' && queueNotes[0].position === qDeposit.queue.position, { queue: qDeposit && qDeposit.queue, queueNotes });

// wager, then withdraw gems through the page function
sandbox.wagered = 25000000;
sandbox.wagerNeed = 25000000;
sandbox.wagerDone = 25000000;
sandbox.wallet = 25000000;
sandbox.walletPushNow();          // the page always syncs before a withdrawal
await wait(400);
sandbox.document.querySelector = () => null;
sandbox.__gemRaw = '5m'; sandbox.__gemG = 5000000;
queueNotes.length = 0;
sandbox.walletWithdraw();
await wait(600);
check('withdrawing sends the withdraw queue notification', queueNotes.some((n) => n.kind === 'withdraw' && n.position >= 1), queueNotes);
const hist = await (await workerFetch('/api/wallet/withdrawals', { headers: { Authorization: 'Bearer ' + sandbox.walletToken } })).json();
check('UI queues a gem withdrawal', hist.withdrawals.length === 1 && hist.withdrawals[0].status === 'queued', hist.withdrawals);
check('balance dropped after the withdrawal', sandbox.wallet === 20000000, sandbox.wallet);

// wager gate in the UI
sandbox.wagerDone = 0;
sandbox.walletWithdraw();
await wait(200);
check('UI blocks a withdrawal while wagering is short', /Wager/.test(lastToast), lastToast);

// pet withdrawal through the page function
sandbox.__gemRaw = ''; sandbox.__gemG = 0;
sandbox.walletSel.add(sandbox.items[0].id);
sandbox.walletWithdraw();
await wait(600);
const hist2 = await (await workerFetch('/api/wallet/withdrawals', { headers: { Authorization: 'Bearer ' + sandbox.walletToken } })).json();
check('UI queues a pet withdrawal', hist2.withdrawals.some((w) => w.type === 'pet'), hist2.withdrawals.map((w) => w.type));
check('pet left the wallet', sandbox.items.length === 0, sandbox.items.length);

// the bot sees both jobs
const queue = await (await workerFetch('/api/bot/withdrawals?bot=BloxyDep1', { headers: { 'X-Bot-Key': 'test-bot-key' } })).json();
check('bot queue holds both jobs', queue.count === 2, queue.withdrawals.map((w) => w.type));

// sync pushes local play back up
sandbox.wallet = 12345678;
sandbox.wagered = 25000000 + 999999;
sandbox.items = [{ id: 'witem-x', name: 'Huge Cat', value: 30000000, type: 'pet' }];
sandbox.walletPush();
await wait(2000);
const after = await (await workerFetch('/api/wallet', { headers: { Authorization: 'Bearer ' + sandbox.walletToken } })).json();
check('debounced sync reaches D1 without lowering wagered', after.wallet.gems === 12345678 && after.wallet.wagered === 25999999, { gems: after.wallet.gems, wagered: after.wallet.wagered });
check('sync drops a page pet with no Upgrader pet credit', after.wallet.pets.length === 0, after.wallet.pets);

// a local loss that has not synced yet survives a refresh instead of reverting to the old server balance
sandbox.wallet = 12000000;
vm.runInContext('walletDirtyMark()', sandbox);
sandbox.WALLET_LIVE = false; sandbox.walletToken = ''; sandbox.walletRev = 0;
const reconnected = await sandbox.walletConnect();
await wait(400);
const afterReload = await (await workerFetch('/api/wallet', { headers: { Authorization: 'Bearer ' + sandbox.walletToken } })).json();
check('unsynced wallet loss is pushed before a refresh loads the server wallet', reconnected === true && afterReload.wallet.gems === 12000000 && sandbox.wallet === 12000000, { connected: reconnected, server: afterReload.wallet.gems, local: sandbox.wallet });
check('dirty wallet flag clears after the sync', vm.runInContext('walletDirtySeq()', sandbox) === 0, vm.runInContext('walletDirtySeq()', sandbox));
sandbox.wallet = 12345678;
vm.runInContext('walletDirtyMark()', sandbox);
sandbox.walletPushNow();
await wait(400);
check('dice stake and page hide flush the wallet sync with keepalive', html.includes("wallet-=amount;persist();try{walletPushNow()}catch(e){}return amount") && html.includes("walletApi('/api/wallet/sync', {method:'POST', keepalive:true") && html.includes('function walletFlushNow()') && html.includes("window.addEventListener('pagehide'") && html.includes('var dirty = walletDirtySeq() > 0;'));

// a server rev change while local is dirty: the unsynced local loss stays on top of the new server balance
sandbox.wallet = 12000000;
vm.runInContext('walletDirtyMark()', sandbox);
const conflictRev = vm.runInContext('walletRev', sandbox);
await workerFetch('/api/wallet/sync', { method: 'POST', headers: { Authorization: 'Bearer ' + sandbox.walletToken, 'Content-Type': 'application/json' }, body: { gems: 15000000, wagered: sandbox.wagered, rev: conflictRev } });
sandbox.WALLET_LIVE = false; sandbox.walletToken = ''; sandbox.walletRev = 0;
const conflictConnected = await sandbox.walletConnect();
await wait(400);
const afterConflict = await (await workerFetch('/api/wallet', { headers: { Authorization: 'Bearer ' + sandbox.walletToken } })).json();
check('a dirty wallet keeps its unsynced loss after a server rev change', conflictConnected === true && afterConflict.wallet.gems === 14654322 && sandbox.wallet === 14654322 && vm.runInContext('walletDirtySeq()', sandbox) === 0, { connected: conflictConnected, server: afterConflict.wallet.gems, local: sandbox.wallet });
sandbox.wallet = 12345678;
vm.runInContext('walletDirtyMark()', sandbox);
sandbox.walletPushNow();
await wait(400);

// another tab moves the server wallet, then this tab's sync is rejected as stale:
// the game stake this tab already took must stay charged instead of being handed back
sandbox.wallet = 11000000;
vm.runInContext('walletDirtyMark()', sandbox);
const rebaseRev = vm.runInContext('walletRev', sandbox);
await workerFetch('/api/wallet/sync', { method: 'POST', headers: { Authorization: 'Bearer ' + sandbox.walletToken, 'Content-Type': 'application/json' }, body: { gems: 13000000, wagered: sandbox.wagered, rev: rebaseRev } });
sandbox.walletPushNow();
await wait(400);
const afterStale = await (await workerFetch('/api/wallet', { headers: { Authorization: 'Bearer ' + sandbox.walletToken } })).json();
check('a game stake stays charged when another tab moved the wallet', afterStale.wallet.gems === 11654322 && sandbox.wallet === 11654322 && vm.runInContext('walletDirtySeq()', sandbox) === 0, { server: afterStale.wallet.gems, local: sandbox.wallet });

// another tab confirms a wallet change: this tab moves with it and keeps its own pending stake
sandbox.wallet = 10000000;
vm.runInContext('walletDirtyMark()', sandbox);
const liveRev = vm.runInContext('walletRev', sandbox);
await workerFetch('/api/wallet/sync', { method: 'POST', headers: { Authorization: 'Bearer ' + sandbox.walletToken, 'Content-Type': 'application/json' }, body: { gems: 12654322, wagered: sandbox.wagered, rev: liveRev } });
store.set('bloxyWalletSrvV1', JSON.stringify({ gems: 12654322, rev: liveRev + 1 }));
vm.runInContext('walletSrvSyncFromStorage()', sandbox);
check('another tab wallet change keeps this tab pending stake', sandbox.wallet === 11000000 && vm.runInContext('walletRev', sandbox) === liveRev + 1, { wallet: sandbox.wallet, rev: vm.runInContext('walletRev', sandbox) });
sandbox.walletPushNow();
await wait(400);
const afterStorage = await (await workerFetch('/api/wallet', { headers: { Authorization: 'Bearer ' + sandbox.walletToken } })).json();
check('the pending stake still syncs after the other tab change', afterStorage.wallet.gems === 11000000 && vm.runInContext('walletDirtySeq()', sandbox) === 0, { server: afterStorage.wallet.gems, local: sandbox.wallet });
sandbox.wallet = 12345678;
vm.runInContext('walletDirtyMark()', sandbox);
sandbox.walletPushNow();
await wait(400);

// ── v1.1 fix: a win must not vanish when the page syncs before its game report lands ──
db.prepare('UPDATE wallet_game_credit SET credit = 0 WHERE roblox_id = ?').run('123456789');
const winBase = 12345678, winNew = winBase + 5000000;
sandbox.wallet = winNew;
vm.runInContext('walletDirtyMark()', sandbox);
const realSandboxFetch = sandbox.fetch;
let holdReport = true;
sandbox.fetch = (path, opts) => {
  if (holdReport && String(path).indexOf('/api/wallet/game') >= 0) {
    holdReport = false;
    return new Promise((res, rej) => setTimeout(() => realSandboxFetch(path, opts).then(res, rej), 500));
  }
  return realSandboxFetch(path, opts);
};
sandbox.gameReport('blackjack', 5000000, 10000000, { matchId: 'race-win-1' });
sandbox.walletPushNow();   // the sync leaves before the game report reaches the Worker
await wait(250);
const winKept = sandbox.wallet === winNew;
await wait(1800);
sandbox.fetch = realSandboxFetch;
const afterWinRace = (await (await workerFetch('/api/wallet', { headers: { Authorization: 'Bearer ' + sandbox.walletToken } })).json()).wallet;
check('a win stays in the page while its game report is on the way', winKept, { wallet: sandbox.wallet, want: winNew });
const raceDirty = vm.runInContext('walletDirtySeq()', sandbox), raceQueue = vm.runInContext('gameReportQueueRead().length', sandbox);
check('a win is not wiped when the page syncs before the game report lands', afterWinRace.gems === winNew && sandbox.wallet === winNew && raceDirty === 0 && raceQueue === 0, { server: afterWinRace.gems, local: sandbox.wallet, dirty: raceDirty, queue: raceQueue });

// a report refused with too_fast can try again with the same match id
const gameHeaders = { Authorization: 'Bearer ' + sandbox.walletToken, 'Content-Type': 'application/json' };
const retryBody = { game: 'mines', stake: 1000000, payout: 0, match_id: 'retry-id-1' };
const paceA = await workerFetch('/api/wallet/game', { method: 'POST', headers: gameHeaders, body: { game: 'mines', stake: 1000000, payout: 0, match_id: 'pace-a-1' } });
const retryFast = await workerFetch('/api/wallet/game', { method: 'POST', headers: gameHeaders, body: retryBody });
await wait(350);
const retry2 = await workerFetch('/api/wallet/game', { method: 'POST', headers: gameHeaders, body: retryBody });
await wait(350);
const retryDup = await workerFetch('/api/wallet/game', { method: 'POST', headers: gameHeaders, body: retryBody });
const paceAj = await paceA.json(), retryFastj = await retryFast.json(), retry2j = await retry2.json(), retryDupj = await retryDup.json();
check('a too_fast game report can be retried with the same match id', paceA.status === 200 && paceAj.ok === true && retryFast.status === 429 && retryFastj.error === 'too_fast' && retry2.status === 200 && retry2j.ok === true && retryDup.status === 409 && retryDupj.error === 'duplicate_match', { pace: [paceA.status, paceAj.error], fast: [retryFast.status, retryFastj.error], retry: [retry2.status, retry2j.error], dup: [retryDup.status, retryDupj.error] });

// put the server wallet back to the 12,345,678 the next check expects
sandbox.wallet = winBase;
vm.runInContext('walletDirtyMark()', sandbox);
sandbox.walletPushNow();
await wait(400);
const beforeTips = (await (await workerFetch('/api/wallet', { headers: { Authorization: 'Bearer ' + sandbox.walletToken } })).json()).wallet;
check('the race check leaves the wallet aligned for the next sync', beforeTips.gems === winBase && sandbox.wallet === winBase && vm.runInContext('walletDirtySeq()', sandbox) === 0, { server: beforeTips.gems, local: sandbox.wallet });

// live wallet UI toggle
let liveClass = null;
sandbox.document.body.classList.toggle = (c, on) => { if (c === 'wallet-live') liveClass = !!on; };
sandbox.walletLiveUi();
check('wallet-live class set when live', liveClass === true, liveClass);
sandbox.document.body.classList.toggle = () => {};

// tips and donations send with the wallet token, not the Roblox session token
await workerFetch('/api/bot/deposit', {
  method: 'POST', headers: { 'X-Bot-Key': 'test-bot-key', 'Content-Type': 'application/json' },
  body: { deposits: [{ uuid: 'c-tip-seed', roblox_id: '222222222', username: 'Tippy', qty: 1000000, source: 'trade' }] },
});
sandbox.wallet = 12345678;
const tipRes = await sandbox.walletTipSend('tippy', 2000000);
check('tip sends with the wallet token', tipRes.ok === true && tipRes.d && tipRes.d.ok === true && tipRes.d.to === 'Tippy', tipRes.d);
await wait(300);
check('tip lowers the sender balance', sandbox.wallet === 10345678, sandbox.wallet);
const tipAfter = db.prepare('SELECT gems FROM wallet_users WHERE roblox_id = ?').get('222222222');
check('tip reaches the other player', tipAfter && tipAfter.gems === 3000000, tipAfter && tipAfter.gems);
const tipBad = await sandbox.walletTipSend('tippy', 999999999);
check('tip over balance is refused with a message', tipBad.ok === false && /not have that many gems/i.test(tipBad.d.message || ''), tipBad.d);
const tipSelf = await sandbox.walletTipSend('Tester', 5);
check('tip to yourself is refused', tipSelf.ok === false && /yourself/i.test(tipSelf.d.message || ''), tipSelf.d);

// a tip right after a local win pushes the pending sync first, so the new balance is on the server
sandbox.wallet = 11345678;
sandbox.walletPush();
const tipFlush = await sandbox.walletTipSend('Tippy', 11000000);
check('tip flushes a pending sync first', tipFlush.ok === true && tipFlush.d && tipFlush.d.ok === true && tipFlush.d.gems === 345678, tipFlush.d);

// ── cancel buttons on queue notifications ────────────────────────────────
const notifStart = html.indexOf('/* ---- notifications:');
const notifEnd = html.indexOf('function notifRefreshTimes(){', notifStart);
if (notifStart < 0 || notifEnd < 0) throw new Error('notification block not found in bloxyturn.html');
const notifBlockSrc = html.slice(notifStart, notifEnd);
check('notification panel has no Rain winnings text and uses a bell icon for items', !html.includes('>Rain winnings<') && !html.includes('Rain winnings will show up here') && /IC\('bell'\)/.test(notifBlockSrc) && !/IC\('cloud'\)/.test(notifBlockSrc) && /id="notifEmpty"><svg class="ic " aria-hidden="true"><use href="#i-bell"\/><\/svg>/.test(html), { rain: html.includes('>Rain winnings<') || html.includes('Rain winnings will show up here'), bell: /IC\('bell'\)/.test(notifBlockSrc) });
vm.runInContext(notifBlockSrc, sandbox, { filename: 'notif-block.js' });
vm.runInContext("notifQueue('deposit', 2, 1)", sandbox);
const notifHtml = el('notifList').innerHTML;
check('deposit queue notification shows a Cancel button under the text', /class="notif-cancel" data-kind="deposit"/.test(notifHtml) && notifHtml.indexOf('You are #2 in the deposit queue.') < notifHtml.indexOf('notif-cancel') && /notif-txt/.test(notifHtml), notifHtml.slice(0, 320));
await sandbox.walletQueueJoin('deposit');
const notifIds = () => vm.runInContext("notifs.map(function(n){return n.id}).join(',')", sandbox);
const depCancel = await sandbox.notifCancelQueue({ dataset: { kind: 'deposit' }, disabled: false, textContent: 'Cancel' });
check('Cancel on the deposit notification removes it and leaves the deposit queue', depCancel && depCancel.ok === true && depCancel.queue && depCancel.queue.in_queue === false && !/queue-deposit/.test(notifIds()) && /Deposit cancelled\./.test(lastToast), { ids: notifIds(), toast: lastToast, q: depCancel && depCancel.queue });
vm.runInContext("notifQueue('withdraw', 1, 0)", sandbox);
const notifHtmlW = el('notifList').innerHTML;
check('withdraw queue notification shows a Cancel button', /class="notif-cancel" data-kind="withdraw"/.test(notifHtmlW), notifHtmlW.slice(0, 320));
const wdCancel = await sandbox.notifCancelQueue({ dataset: { kind: 'withdraw' }, disabled: false, textContent: 'Cancel' });
await wait(300);
const histAfterCancel = await (await workerFetch('/api/wallet/withdrawals', { headers: { Authorization: 'Bearer ' + sandbox.walletToken } })).json();
check('Cancel on the withdraw notification cancels queued withdrawals and removes it', wdCancel && wdCancel.ok === true && wdCancel.cancelled >= 1 && !/queue-withdraw/.test(notifIds()) && /Withdrawal cancelled\./.test(lastToast) && histAfterCancel.withdrawals.length >= 1 && histAfterCancel.withdrawals.every((w) => w.status === 'cancelled'), { cancelled: wdCancel && wdCancel.cancelled, ids: notifIds(), toast: lastToast, statuses: histAfterCancel.withdrawals.map((w) => w.status) });

// ── level curve: runs the level block exactly as it sits inside bloxyturn.html ──
const lvlStart = html.indexOf('/* ---- level / xp:');
const lvlEnd = html.indexOf('/* ---- dropdown menus ---- */', lvlStart);
if (lvlStart < 0 || lvlEnd < 0) throw new Error('level block not found in bloxyturn.html');
const lvlEls = new Map();
const lvlEl = (id) => { if (!lvlEls.has(id)) lvlEls.set(id, { textContent: '', style: {} }); return lvlEls.get(id); };
const lvlCtx = {
  console, Math, Number, Intl,
  localStorage: {},
  short: (n) => new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(n).toLowerCase(),
  document: { getElementById: lvlEl },
  toast() {}, SFX: {}, wagerApply() {}, renderLevelRewardsTick() {}, admRender() {}, persist() {}, lbRecordWager() {}, affiliateOnWager() {},
};
vm.createContext(lvlCtx);
vm.runInContext(html.slice(lvlStart, lvlEnd), lvlCtx, { filename: 'level-block.js' });
const lv = (expr) => vm.runInContext(expr, lvlCtx);
const STEP = Math.round(425e6 / 3); /* the page's LEVEL_STEP: 3x easier than 425M */
check('level 1 to 2 needs a third of 425M', lv('levelNeed(1)') === STEP && lv('levelTotal(2)') === STEP, { need1: lv('levelNeed(1)') });
check('level 2 to 3 needs two steps more', lv('levelNeed(2)') === 2 * STEP && lv('levelTotal(3)') === 3 * STEP, { need2: lv('levelNeed(2)'), total3: lv('levelTotal(3)') });
check('level 3 to 4 needs three steps more', lv('levelNeed(3)') === 3 * STEP && lv('levelTotal(4)') === 6 * STEP, { need3: lv('levelNeed(3)'), total4: lv('levelTotal(4)') });
check('each level needs one step more than the level before', lv('levelNeed(50) - levelNeed(49)') === STEP && lv('levelNeed(100) - levelNeed(99)') === STEP, { d50: lv('levelNeed(50) - levelNeed(49)') });
check('level 199 to 200 needs 199 steps', lv('levelNeed(199)') === 199 * STEP && lv('levelTotal(200) - levelTotal(199)') === 199 * STEP, { need199: lv('levelNeed(199)') });
check('level 200 needs 19900 steps in total (2.82T)', lv('levelTotal(200)') === STEP * 19900, lv('levelTotal(200)'));
check('a level total lands exactly on that level', (() => { const L = lv('levelFromTotal(' + 3 * STEP + ')'); return L.lv === 3 && L.rest === 0 && L.need === 3 * STEP && L.pct === 0 && !L.maxed; })(), lv('JSON.stringify(levelFromTotal(' + 3 * STEP + '))'));
check('just under the next level is 99%', (() => { const L = lv('levelFromTotal(' + (6 * STEP - 1) + ')'); return L.lv === 3 && L.rest === 3 * STEP - 1 && L.need === 3 * STEP && L.pct === 99; })(), lv('JSON.stringify(levelFromTotal(' + (6 * STEP - 1) + '))'));
check('the old level 10 total is now level 16', lv('levelFromTotal(19125000000)').lv === 16, lv('JSON.stringify(levelFromTotal(19125000000))'));
check('just under max is level 199 at 99%', (() => { const L = lv('levelFromTotal(' + (STEP * 19900 - 1) + ')'); return L.lv === 199 && L.pct === 99 && L.maxed === false; })(), lv('JSON.stringify(levelFromTotal(' + (STEP * 19900 - 1) + '))'));
check('the max total reaches level 200', (() => { const L = lv('levelFromTotal(' + STEP * 19900 + ')'); return L.lv === 200 && L.maxed === true && L.pct === 100 && L.need === 0; })(), lv('JSON.stringify(levelFromTotal(' + STEP * 19900 + '))'));

// the visible level-rewards text is built from the same functions
lv('wagered=' + 3 * STEP + ';renderLevel()');
const prog2 = lvlEl('lrProgress').textContent;
check('level progress shows what the next level needs', /^Level 3: 0 \/ 425m wagered · 425m more to level 4$/.test(prog2), prog2);
check('level rewards page has no footnote', !html.includes('id="lrFoot"') && !html.includes('lr-footnote') && !html.includes('Unlocked cases open') && lvlEl('lrFoot').textContent === '', lvlEl('lrFoot').textContent);
lv('wagered=' + STEP * 19701 + ';renderLevel()');
check('level 199 progress shows 28.19b to level 200', lvlEl('lrProgress').textContent === 'Level 199: 0 / 28.19b wagered · 28.19b more to level 200' && Number(lvlEl('topLv').textContent) === 199, lvlEl('lrProgress').textContent);
lv('wagered=' + STEP * 19900 + ';renderLevel()');
check('max level shows in progress', lvlEl('lrProgress').textContent === 'Max level reached · 2.82t wagered in total' && Number(lvlEl('topLv').textContent) === 200, lvlEl('lrProgress').textContent);

// ── giveaway host form: pick a wallet pet, checked value, 1-72 hours, level 1-50 ──
const gvStart = html.indexOf('/* ===== Giveaways: shared live list');
const gvEnd = gvStart === -1 ? -1 : html.indexOf('</script>', gvStart);
check('giveaway script block found', gvStart !== -1 && gvEnd > gvStart);
const gvEls = new Map();
const gvEl = (id) => {
  if (!gvEls.has(id)) {
    const cls = new Set();
    gvEls.set(id, { id, value: '', innerHTML: '', textContent: '', dataset: {}, style: {}, setAttribute() {}, focus() {}, classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c), toggle: (c, f) => { const on = f === undefined ? !cls.has(c) : !!f; if (on) cls.add(c); else cls.delete(c); return on; } } });
  }
  return gvEls.get(id);
};
const gvToasts = [], gvPosts = [];
let gvPets = [{ id: 'pet-0', name: 'Zero Pet', value: 0, type: 'pet' }, { id: 'pet-1', name: 'Huge Cat', value: 30000000, type: 'pet' }, { id: 'pet-2', name: 'Titanic Dog', value: 120000000, type: 'pet' }];
const gvCtx = {
  console, Math, Number, String, Array, Object, JSON, Date, Promise, Intl, setTimeout: () => 0, setInterval: () => 0,
  document: { readyState: 'loading', addEventListener() {}, getElementById: gvEl, querySelector: () => null, querySelectorAll: () => [] },
  localStorage: {}, location: { hash: '' }, navigator: {},
  rbxGet: () => ({ id: '2899090777', name: 'Pizzabot_123', token: 'tok' }),
  authToken: () => 'sess', rbxSessionDead: () => false,
  ownerAccess: () => true, ownerIs: () => false, devIs: () => false, staffIs: () => false, testerIs: () => false,
  authHeaders: (h) => h || {},
  toast: (m) => gvToasts.push(m), SFX: { click() {}, error() {}, cashout() {} }, confirm: () => true,
  walletEsc: (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
  fmt: (n) => Number(n).toLocaleString('en-US'), IC: () => '', GEM: '', extEsc: (s) => String(s == null ? '' : s), roleTagsHtml: () => '',
  pkPets: () => gvPets,
  fetch: async (url, opts) => { if (opts && opts.method === 'POST') gvPosts.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({ ok: true, giveaways: [], viewer: { verified: true, name: 'Pizzabot_123', owner: true }, message: 'Giveaway is live on the Home banner!' }) }; },
};
vm.createContext(gvCtx);
vm.runInContext(html.slice(gvStart, gvEnd), gvCtx, { filename: 'giveaways.js' });
const gvv = (expr) => vm.runInContext(expr, gvCtx);
await gvv('gvHostOpen()');
const prizeSel = gvEl('gvPrize');
check('giveaway form lists wallet pets with a value, highest first, and skips zero-value pets', /value="pet-2"/.test(prizeSel.innerHTML) && /value="pet-1"/.test(prizeSel.innerHTML) && !/pet-0|Zero Pet/.test(prizeSel.innerHTML) && prizeSel.innerHTML.indexOf('pet-2') < prizeSel.innerHTML.indexOf('pet-1') && /120,000,000 gems/.test(prizeSel.innerHTML) && gvEl('gvValue').value === '', prizeSel.innerHTML.slice(0, 220));
prizeSel.value = 'pet-1'; gvv('gvPrizeSync()');
check('picking a wallet item fills its checked value', gvEl('gvValue').value === '30,000,000 gems', gvEl('gvValue').value);
gvEl('gvFormMsg').textContent = ''; gvEl('gvHours').value = '73'; gvEl('gvLevel').value = '1';
await gvv('gvCreate()');
check('giveaway over 72 hours is blocked on the page', gvEl('gvFormMsg').textContent === 'Hours must be between 1 and 72.' && gvPosts.length === 0, gvEl('gvFormMsg').textContent);
gvEl('gvHours').value = '24'; gvEl('gvLevel').value = '51';
await gvv('gvCreate()');
check('giveaway min level over 50 is blocked on the page', gvEl('gvFormMsg').textContent === 'Level must be between 1 and 50.' && gvPosts.length === 0, gvEl('gvFormMsg').textContent);
gvEl('gvHours').value = '12'; gvEl('gvLevel').value = '10';
await gvv('gvCreate()');
const gvSent = gvPosts[0] || {};
check('giveaway start sends only the wallet pet, 12 hours and level 10 (the Worker reads the value)', gvPosts.length === 1 && gvSent.action === 'create' && gvSent.pet === 'pet-1' && gvSent.hours === 12 && gvSent.level === 10 && !('role' in gvSent) && !('title' in gvSent) && !('value' in gvSent), gvSent);
check('giveaway form resets the item and value after start', prizeSel.value === '' && gvEl('gvValue').value === '' && gvToasts.some((t) => /Giveaway is live/.test(t)), { sel: prizeSel.value, val: gvEl('gvValue').value, toasts: gvToasts });
gvEl('gvFormMsg').textContent = '';
await gvv('gvCreate()');
check('giveaway needs a wallet item first', gvEl('gvFormMsg').textContent === 'Choose a prize item from your wallet first.' && gvPosts.length === 1, gvEl('gvFormMsg').textContent);
prizeSel.value = 'pet-2'; gvPets = [];
await gvv('gvCreate()');
check('giveaway item removed from the wallet is caught on start', gvEl('gvFormMsg').textContent === 'Choose a prize item from your wallet first.' && prizeSel.value === '' && gvPosts.length === 1 && /No pets with a value in your wallet/.test(prizeSel.innerHTML), { msg: gvEl('gvFormMsg').textContent, opts: prizeSel.innerHTML.slice(0, 120) });
gvPets = [{ id: 'pet-0', name: 'Zero Pet', value: 0, type: 'pet' }];
gvv('gvFillPrizes()');
check('a wallet with only zero-value pets offers none', /No pets with a value in your wallet/.test(prizeSel.innerHTML) && !/Zero Pet/.test(prizeSel.innerHTML), prizeSel.innerHTML.slice(0, 120));
gvCtx.ownerAccess = () => false; gvCtx.ownerIs = () => false;
gvPets = [{ id: 'pet-3', name: 'Huge Dog', value: 5000000, type: 'pet' }];
gvEl('gvFormMsg').textContent = '';
await gvv('gvHostOpen()');
check('a player who is not an owner gets the host form', gvv('gvHostState()') === '' && gvEl('gvForm').classList.contains('on'), { state: gvv('gvHostState()'), on: gvEl('gvForm').classList.contains('on') });
prizeSel.value = 'pet-3'; gvv('gvPrizeSync()'); gvEl('gvHours').value = '24'; gvEl('gvLevel').value = '1';
await gvv('gvCreate()');
const gvHostSent = gvPosts[1] || {};
check('a non-owner host sends the giveaway without an owner role', gvPosts.length === 2 && gvHostSent.action === 'create' && gvHostSent.pet === 'pet-3' && gvHostSent.hours === 24 && gvHostSent.level === 1 && !('role' in gvHostSent), gvHostSent);

check('page withdraw asks for trade delivery only', !html.includes("transport:'mailbox'") && html.includes("jobs.push({type:'gems',amount:gems,transport:'trade'})"));
check('withdraw notes show the 2 minute 30 second trade timeout', html.includes('If the trade is not readied in 2 minutes 30 seconds') && !html.includes('not readied in 60 seconds'));
check('upgrader results keep a durable pending sync and flush it after refresh', html.includes("bloxyUpPendingSyncV1") && html.includes('async function uxFlushPending()') && html.includes('keepalive:true') && html.includes('keepalive: !!opts.keepalive') && html.includes("walletApi('/api/upgrader/lose',{method:'POST',keepalive:true") && html.includes("uxFlushPending().then(function(ok)"));
check('private bank is a separate page with held gems, pet icons, and no collect button', !html.includes('admBank') && html.includes('id="bank"') && html.includes('id="bankHeld"') && html.includes('id="bankMeta"') && html.includes('id="bankPetsList"') && html.includes('data-p="bank"') && html.includes('function bankAccess(){return !!(authUser&&authUser.name&&ownerBuiltin(authUser.name))}') && html.includes('pricingUnavailable') && !html.includes('function bankCollect()') && !/Collect to wallet/i.test(html) && html.includes('bank-pet-main') && html.includes('#bankPetsList .wlt-pimg') && html.includes('Only gems from deposits count when a player loses them') && html.includes("if(p==='bank'&&!bankAccess())") && html.includes('bankPetsTotal'));
check('admin panel has no Danger Zone reset card', !html.includes('Danger zone') && !html.includes('admResetAll') && !html.includes('admStats'));
check('a saved browser wallet stays with its own Roblox account', html.includes('bloxyWalletOwnerV1') && html.includes("prevOwner !== acct") && !html.includes('savedRev == null && w.rev != null'));
check('a stale local wallet keeps its own unsynced change on top of a changed server wallet', html.includes('walletDirtyBaseRead()') && html.includes('entry.resolve(makeRes(got.body, got.status));'));
check('joins rain only after the daily games are played', html.includes('function rainCanJoin(){return WALLET_LIVE&&rainFlags.canJoin&&!rainFlags.mine&&!rainFlags.joined}') && html.includes("if(!rainCanJoin()){try{toast(rainGateText())}catch(e){}renderRain();return false}") && html.includes('games_today') && html.includes('onclick="rainBtnClick()"') && html.includes('rainFlags.gamesToday'));
check('rain join window shows the daily game progress', html.includes('rainGateText()') && html.includes("(canJoin?'':' disabled')"));
check('game results report to the shared pool and bank', html.includes("walletApi('/api/wallet/game'") && html.includes("{stakeType:stakedPets.length?'pets':'gems'") && html.includes("gameReport('dice',gemStake?stake:0,win?gross:0") && html.includes("gameReport('dice',cdMatchPetStake?0:gst,gpay") && html.includes("kind:(win&&uxT==='pets')?'prize':'gems'"));
check('profile modal loads shared stats for every player', html.includes('function pfFetchProfile(name)') && html.includes("fetch('/api/profile?name='") && html.includes('PF_REMOTE'));
const pfStart = html.indexOf("const PF_STATS_KEY=");
const pfEnd = pfStart === -1 ? -1 : html.indexOf('function pfAvaHtml', pfStart);
const pfCtx = {
  console, localStorage: { getItem: () => JSON.stringify({ arcx_83: { played: 142, wins: 52, losses: 90, totalWon: 4950000000000, best: 1640000000000 } }), setItem() {} },
  rbxGet: () => ({ name: 'Arcx_83', avatar: '' }), wagered: 9999999999,
  lbRanking: () => [{ name: 'Arcx_83', you: true, total: 3389591791 }],
  levelFromTotal: (n) => ({ lv: 4, rest: 1, need: 2, pct: 0, maxed: false }),
  short: (n) => String(n), staffIs: () => false, devIs: () => false, ownerIs: () => false, testerIs: () => false,
};
check('profile stats block found', pfStart !== -1 && pfEnd > pfStart);
vm.createContext(pfCtx);
vm.runInContext(html.slice(pfStart, pfEnd), pfCtx, { filename: 'profile-stats.js' });
const pfServer = vm.runInContext("PF_REMOTE['arcx_83']={name:'Arcx_83',played:97,wins:36,losses:60,totalWon:1599462540,best:177578208,wagered:3389591791};var p=pfBuild('Arcx_83','');JSON.stringify([p.stats.played,p.wins===undefined,p.totalWon,p.bestWin,p.wagered,p.profit])", pfCtx);
const pfServerVals = JSON.parse(pfServer);
check('profile shows server stats even when local stats have more games and wagered', pfServerVals[0] === 97 && pfServerVals[2] === 1599462540 && pfServerVals[3] === 177578208 && pfServerVals[4] === 3389591791 && pfServerVals[5] === 1599462540 - 3389591791, pfServer);
check('color dice forfeits report stats for host and guest', html.includes("gameReport('dice',cdMatchPetStake?0:stake,0,{mode:cdMatchPetStake?'pets':'gems',petStake:cdMatchPetStake?stake:0,matchId:fmid})") && html.includes("gameReport('dice',cdMatchPetStake?0:gst,0,{mode:cdMatchPetStake?'pets':'gems',petStake:cdMatchPetStake?gst:0,matchId:lmid})"));
check('promo codes load and redeem through the shared server', html.includes("fetch('/api/promo'") && html.includes("promoPost({action:'redeem',code})") && html.includes("promoPost({action:'create',code,reward,limit})"));

check('upgrader win records staked pets for the consume sync', html.includes("uxPendingAdd(uxS==='pets'?stakedPets:[])") && !html.includes('uxPendingAdd(!win&&'));
check('staked pets in games are queued for consume sync', html.includes('petConsumeAdd(cdMatchPetItems)') && html.includes('petConsumeAdd(r.pets)') && html.includes('petConsumeAdd(room.pets)') && html.includes('bloxyConsumePetsV1'));
check('Color Dice forfeit consumes staked pets and Shop listings use the shared server', html.includes("cdMatchPetStake&&cdMatchPetItems.length&&typeof petConsumeAdd==='function'") && !html.includes("petConsumeAdd([pet],'listing')") && html.includes("petConsumeRemove([l.ownerItemId])")===false && html.includes('shopSyncListings(d.listings)'));
check('client sync sends wallet revision and handles stale tabs', html.includes('rev:walletRev') && html.includes("e.code === 'wallet_stale'") && html.includes('consume:consume'));
check('test gems stay separate from synced gems', html.includes('function tmRealGems()') && html.includes("if(next>0&&cur<=0&&tmMe.base==null)tmMe.base") && html.includes('walletRev=Math.max(0,Math.floor(+r.rev)||0)'));
check('admin test gems card has a player picker and uses the shared server', !html.includes('card adm hidden" id="admTmCard"') && html.includes('id="admTmPick"') && html.includes('function renderTmPick()') && html.includes('function admTmPickChange()') && html.includes('function tmServerSet(') && !html.includes("if(false)try{const r=await fetch('/api/testmoney'"));

// ── auto refresh after an update: the build id changes while the version stays 1.0 ──
{
  const updA = html.indexOf('let updateCheckBusy=false');
  const updEnd = html.indexOf('initAutoUpdate();', updA);
  if (updA < 0 || updEnd < 0) throw new Error('update check block not found');
  const updateSrc = html.slice(updA, updEnd + 'initAutoUpdate();'.length);
  const mkUpdate = (reply, seed) => {
    const store = { s: {}, c: [] };
    if (seed) store.s['bloxyUpdateReloadV1'] = JSON.stringify({ version: seed, at: Date.now() });
    const timers = [];
    const state = { reloaded: 0, toasts: [] };
    const ctx = vm.createContext({
      console, Math, Date, JSON, String, Number, Promise, AbortController,
      SITE_VERSION: '1.0', SITE_BUILD: 'dev',
      document: { get cookie() { return store.c.join('; '); }, set cookie(v) { store.c.push(String(v)); }, querySelector: () => ({ content: 'dev' }), addEventListener: () => {}, hidden: false },
      sessionStorage: { getItem: (k) => (k in store.s ? store.s[k] : null), setItem: (k, v) => { store.s[k] = String(v); }, removeItem: (k) => { delete store.s[k]; } },
      location: { reload: () => { state.reloaded++; } },
      toast: (t) => { state.toasts.push(t); },
      fetch: async () => ({ ok: true, json: async () => reply }),
      setTimeout: (fn, ms) => { timers.push({ fn, ms, dead: false }); return timers.length; },
      clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].dead = true; },
      setInterval: () => 0,
      window: { addEventListener: () => {} },
    });
    vm.runInContext(updateSrc, ctx, { filename: 'auto-update.js' });
    return {
      ctx, state,
      fire: () => { for (const t of timers) if (!t.dead) { t.dead = true; t.fn(); } },
    };
  };
  const tick = () => new Promise((r) => setImmediate(r));
  const hNew = mkUpdate({ ok: true, version: '1.0', build: 'abc123def456' });
  await tick(); await tick(); hNew.fire();
  check('a new build id refreshes the open page even when the version stays the same', hNew.state.reloaded === 1 && hNew.state.toasts.some((t) => /Refreshing/.test(t)), hNew.state);
  const hSame = mkUpdate({ ok: true, version: '1.0', build: 'dev' });
  await tick(); await tick(); hSame.fire();
  check('the same build id does not refresh the page', hSame.state.reloaded === 0, hSame.state);
  const hOld = mkUpdate({ ok: true, version: '1.0', build: 'abc123def456' }, '1.0#abc123def456');
  await tick(); await tick(); hOld.fire();
  check('a page that reloads into the old build refreshes only once', hOld.state.reloaded === 0 && hOld.state.toasts.some((t) => /ready\. Refresh/.test(t)), hOld.state);
}
const wpStart = html.indexOf('var WALLET_PET_ASSET_KEY='), wpEnd = html.indexOf('function renderInventory(){', wpStart);
if (wpStart < 0 || wpEnd < 0) throw new Error('wallet pet icon helper not found');
const wpStore = new Map();
const wpCtx = { console, Math, Number, String, Array, Object, Date, JSON, Promise, IC: () => '<svg class="ic"/>', walletEsc: (v) => String(v || ''), cdImgCache: { '12345': 'https://tr.rbxcdn.com/x.png' }, cdSafeImg: (u) => u, shopCosmicFind: () => null, csPets: [], CD_IMG_KEY: 'cdHugeImgV2', localStorage: { getItem: (k) => (wpStore.has(k) ? wpStore.get(k) : null), setItem: (k, v) => wpStore.set(k, String(v)), removeItem: (k) => wpStore.delete(k) } };
vm.createContext(wpCtx);
vm.runInContext(html.slice(wpStart, wpEnd), wpCtx);
const wpKnown = vm.runInContext("WALLET_PET_ASSET_MAP['titanic cloud dog']='12345';walletPetIco({name:'Titanic Cloud Dog',type:'pet'})", wpCtx);
const wpUnknown = vm.runInContext("walletPetIco({name:'Mystery Pet',type:'pet'})", wpCtx);
vm.runInContext("walletPetImgFail({parentNode:{dataset:{asset:'12345'},innerHTML:''}})", wpCtx);
check('wallet pet icon helper shows cached thumbnails, falls back to a paw, and drops bad URLs', /wlt-pimg/.test(wpKnown) && /https:\/\/tr\.rbxcdn\.com\/x\.png/.test(wpKnown) && /data-asset="12345"/.test(wpKnown) && /data-asset=""/.test(wpUnknown) && !/<img/.test(wpUnknown) && /svg/.test(wpUnknown) && !wpCtx.cdImgCache['12345'], { known: wpKnown.slice(0, 120), unknown: wpUnknown });
check('wallet pet cards use real pet images with a catalog lookup', html.includes('function walletPetAsset(x)') && html.includes('walletPetIco(x)') && html.includes('walletRequestPetThumbs(shown)') && html.includes('https://ps99.biggamesapi.io/api/collection/Pets') && html.includes("walletPetAssetKey") === false && html.includes("class=\"wlt-pimg\"") && !html.includes("(gem?GEM:IC('paw'))"));
check('server wallet refresh keeps test gems in sync and hides queued consumes', html.includes('tmMe.base = Math.max(0, Math.floor(+w.gems || 0))') && html.includes('consumeIds[String(p.uid)]') && html.includes('walletConsumeRead().length) walletPush()'));
check('wallet sync consumes explicit pets and drops unlisted fake pets', html.includes('consume:consume') && html.includes('petConsumeAdd') && !html.includes('listedIds'));

// ── upgrader pool: catalogue pets not held in a wallet show in the item pool ──
const upStart = html.indexOf('const UX_MAXBET=');
const upEnd = upStart === -1 ? -1 : html.indexOf('/* wheel interaction */', upStart);
check('upgrader pool block found', upStart !== -1 && upEnd > upStart);
const upCtx = {
  console, localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, items: [],
  cdSlug: (n) => String(n || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''),
  fetch: async () => ({ ok: false }), walletApi: async () => ({ ok: true, held: [] }), SFX: { click() {}, tick() {} },
  GEM: '<gem>', short: (n) => String(n), IC: (n) => '<svg>' + n + '</svg>', toast() {},
};
vm.createContext(upCtx);
vm.runInContext(html.slice(upStart, upEnd), upCtx, { filename: 'upgrader-pool.js' });
const upPoolTest = vm.runInContext("uxPoolOk=true;uxPool=[{id:'huge-cat',name:'Huge Cat',value:10,asset:'1',count:3},{id:'golden-huge-cat',name:'Golden Huge Cat',value:20,asset:'2',count:1},{id:'titanic-hippomint',name:'Titanic Hippomint',value:30,asset:'3',count:1}];uxStash=[{name:'Titanic Hippomint',value:7,asset:'9'}];uxGroups().map(p=>p.id+':'+p.count+':'+p.value).sort().join(',')", upCtx);
check('upgrader pool lists unowned bot stock copies and lost stakes', upPoolTest === 'golden-huge-cat:1:20,huge-cat:3:10,titanic-hippomint:1:7', upPoolTest);
const upGuard = vm.runInContext("uxPoolOk=false;uxPool=[{id:'huge-cat',name:'Huge Cat',value:10,asset:'1',count:3}];uxStash=[];uxGroups().length", upCtx);
check('upgrader pool hides bot stock until the pool list is confirmed', upGuard === 0, upGuard);
check('shop loads and changes shared listings through the server', html.includes('async function shopLoadListings()') && html.includes("fetch('/api/market'") && html.includes("walletApi('/api/market',{method:'POST',body:{action:'list'") && html.includes("walletApi('/api/market',{method:'POST',body:{action:'buy'") && html.includes("walletApi('/api/market',{method:'POST',body:{action:'cancel'") && html.includes("if(sec&&!sec.classList.contains('hidden'))shopLoadListings()}catch(e){}},30000)"));
check('chat handles owner command responses', html.includes("if(r.ok&&data&&data.ok&&data.command)") && html.includes("data.command==='delete'"));
check('upgrader pool checks bot stock every 45 seconds', html.includes("setInterval(function(){try{if(!document.hidden)uxLoadPool()}catch(e){}},45000)"));
check('upgrader pool has a gem stock card like the pet cards', html.includes('ux-pc-gem') && html.includes('Gems in stock') && html.includes('uxGemStock') && html.includes('function uxGemCardHtml()'));
const upGemCard = vm.runInContext("uxPoolOk=true;uxGemStock=249222644416;uxGemCardHtml()", upCtx);
check('upgrader gem stock card renders the gem icon, label and amount', upGemCard.includes('ux-pc-gem') && upGemCard.includes('<svg>gem</svg>') && upGemCard.includes('Gems in stock') && upGemCard.includes('<gem> 249222644416'), upGemCard);
const upGemHidden = vm.runInContext("uxPoolOk=false;uxGemStock=100;uxGemCardHtml()", upCtx);
check('upgrader gem stock card hides until the pool is confirmed', upGemHidden === '', upGemHidden);
const upFair = vm.runInContext("uxS='gems';uxT='gems';uxStakeAmt=1;uxTargetAmt=1e12;const c=uxCalc();[c.ch,(c.ch/100)*c.t/c.s]", upCtx);
check('upgrader win chance has no floor that pays more than the stake', upFair[0] > 0 && upFair[0] < 0.001 && Math.abs(upFair[1] - 0.9) < 1e-6, upFair);
const pendStart = html.indexOf('const UX_PENDING_KEY=');
const pendEnd = pendStart === -1 ? -1 : html.indexOf('async function uxFlushPending(){', pendStart);
check('upgrader pending sync block found', pendStart !== -1 && pendEnd > pendStart);
const pendStore = {};
const pendCtx = { localStorage: { getItem: (k) => (k in pendStore ? pendStore[k] : null), setItem: (k, v) => { pendStore[k] = String(v); }, removeItem: (k) => { delete pendStore[k]; } }, rbxGet: () => ({ id: '111', name: 'Tester' }) };
vm.createContext(pendCtx);
vm.runInContext(html.slice(pendStart, pendEnd), pendCtx, { filename: 'upgrader-pending.js' });
const pendRes = vm.runInContext("uxPendingAdd([{id:'dep-1',name:'Huge Cat',value:5}]);var o=JSON.parse(localStorage.getItem('bloxyUpPendingSyncV1:111')||'null');JSON.stringify([!!o,!!o&&o.pets[0].uid==='dep-1',!!o&&o.pets[0].name==='Huge Cat',localStorage.getItem('bloxyUpPendingSyncV1:other')===null])", pendCtx);
check('upgrader pending sync is stored under the signed-in account with the lost pet', pendRes === '[true,true,true,true]', pendRes);
const pendOther = vm.runInContext("rbxGet=()=>({id:'222',name:'Other'});var before=!!uxPendingRead();uxPendingAdd([]);var after=JSON.parse(localStorage.getItem('bloxyUpPendingSyncV1:222')||'null');JSON.stringify([before,!!after,(JSON.parse(localStorage.getItem('bloxyUpPendingSyncV1:111')||'null')||{}).pets.length])", pendCtx);
check('another account gets its own pending sync and cannot see the first account pending pets', pendOther === '[false,true,1]', pendOther);
const upMulti = vm.runInContext("uxRefresh=()=>{};uxRenderPool=()=>{};var document={getElementById:()=>({scrollIntoView(){}})};uxTargetPets=[];uxT='pets';uxPoolOk=true;uxStash=[];uxPool=[{id:'huge-cat',name:'Huge Cat',value:10,asset:'1',count:3},{id:'golden-huge-cat',name:'Golden Huge Cat',value:20,asset:'2',count:1}];uxPickPool('huge-cat');uxPickPool('huge-cat');uxPickPool('golden-huge-cat');var t=uxTargetPets.map(x=>x.id+':'+x.qty).join(',');var v=uxTargetVal();uxClearTargetPet('huge-cat');var l=uxTargetPets.map(x=>x.id+':'+x.qty).join(',');var lv=uxTargetVal();uxPickPool('golden-huge-cat');var gq=uxTargetPets[0].qty;JSON.stringify([t,v,l,lv,gq])", upCtx);
check('upgrader can pick multiple prize pets and copies, sum their value and remove a prize type', upMulti === '["huge-cat:2,golden-huge-cat:1",40,"golden-huge-cat:1",20,1]', upMulti);
const upPay = vm.runInContext("items=[];uxStash=[{name:'Golden Huge Cat',value:20,asset:'2'}];var got=uxWinTargetPets([{id:'huge-cat',name:'Huge Cat',value:10,asset:'1',qty:2},{id:'golden-huge-cat',name:'Golden Huge Cat',value:20,asset:'2',qty:1}]);JSON.stringify([got.length,got.reduce((a,x)=>a+(+x.value||0),0),items.filter(x=>x.name==='Huge Cat').length,items.filter(x=>x.name==='Golden Huge Cat').length,uxStash.length])", upCtx);
check('upgrader win pays every selected prize pet and copy', upPay === '[3,40,2,1,0]', upPay);
check('upgrader win pays all selected prizes through the payout helper', html.includes('uxWinTargetPets(targetPets)') && html.includes('gotPets.push(it)') && html.includes('wpetValue=gotPets.reduce') && !/\buxTargetPet\b/.test(html));

const feedScript = (() => { const s = html.indexOf('/* ===== shared recent-games feed'); const e = html.indexOf('</script>', s); return s === -1 ? '' : html.slice(s, e); })();
check('shared recent games feed publishes one small value per tab', feedScript.includes("var KEY = PREFIX + ':' + TAB") && feedScript.includes('localStorage.setItem(KEY, JSON.stringify({ rows: rows, at: lastPub }))') && feedScript.includes('ownRows().slice(0, 12)'));
check('shared recent games feed keeps own rows and refreshes an open profile only on change', feedScript.includes('own.forEach(add)') && feedScript.includes('top.length < 80') && feedScript.includes('if (sig !== lastSig)') && feedScript.includes('pfRefreshOpen()'));
check('shared recent games feed refreshes live rows and drops stale keys', feedScript.includes('var STALE_MS = 10 * 60 * 1000') && feedScript.includes('var REPUBLISH_MS = 4 * 60 * 1000') && feedScript.includes('Date.now() - lastPub > REPUBLISH_MS') && feedScript.includes('localStorage.removeItem(k)'));

const walletCatalog = (() => { const s = html.indexOf('function walletPetCatalogLoad(){'); const e = html.indexOf('function walletPaintPetThumbs(){', s); return s === -1 ? '' : html.slice(s, e); })();
check('wallet pet icons load from the same-site asset route first', walletCatalog.includes("fetch('/api/pets/assets'") && walletCatalog.includes('pd.assets') && walletCatalog.indexOf("'/api/pets/assets'") < walletCatalog.indexOf('ps99.biggamesapi.io'));



check('rig feature is fully removed from the page', !/rigged\s*\(|admRig|RIG_ME|api\/rig|rigged_users/i.test(html));

check('leaderboard loads shared rows and hides owners', html.includes("fetch('/api/leaderboard?month='+encodeURIComponent(month)") && html.includes('function lbIsOwnerName(name)') && html.includes('if(lbIsOwnerName(g.name))continue;') && html.includes('if(!s||!(+s.total>0)||lbIsOwnerName(s.name))continue;') && html.includes('lbPushWager(n)') && html.includes('Standings are shared across players'));
check('leaderboard loads avatars for shared rows by Roblox id', html.includes('function lbAvGet(id)') && html.includes('function lbBackfillAvatars(rows)') && html.includes("lbThumbBatch('avatar-headshot',aIds,'150x150')") && html.includes("lbThumbBatch('avatar',fIds,'420x420')") && html.includes('const sav=lbAvGet(rbx);') && html.includes('avatar:sav.a||') && html.includes('avatarFull:sav.f||') && !html.includes('lbAvApplyShared') && !html.includes('lbBackfillFullAvatars'));
check('leaderboard podium shows the full-body avatar with a headshot fallback', html.includes("lbAvatarHtml(row,'lb-av',true)") && html.includes("full?(fullSrc||fallSrc):fallSrc") && html.includes("lbAvatarHtml(row,'lb-av lb-av-sm')"));

const tmAct = (() => { const s = html.indexOf('function tmActive(){'), e = html.indexOf('function tmWithdrawMsg(){', s); return s === -1 ? '' : html.slice(s, e); })();
check('test gems do not count on the leaderboard', tmAct.includes('tmMe.applied') && html.includes("if(typeof tmActive==='function'&&tmActive())return;\n lbEnsurePeriod(Date.now());") && html.includes("if(you&&typeof tmActive==='function'&&tmActive())continue;") && html.includes("try{if(typeof lbResetSelf==='function')lbResetSelf()}catch(e){}"));
const slA = html.indexOf('function shopNormListing(x,now){'), slB = html.indexOf('function shopEnsureLoaded(){', slA);
if (slA < 0 || slB < 0) throw new Error('shop listing normalizer not found');
const slCtx = { shopVarPrefix: () => 'Normal', shopCosmicFind: () => ({ name: 'Huge Solstice Phoenix', variant: 'Normal', value: 19700000, cat: 'h', asset: '' }), shopCatFull: () => '', shopCatFromName: () => 'h', walletPetAsset: (x) => (/solstice/i.test(String((x && x.name) || '')) ? '113732930672253' : '') };
vm.createContext(slCtx);
vm.runInContext(html.slice(slA, slB), slCtx);
const slRow = vm.runInContext("shopNormListing({name:'Huge Solstice Phoenix', variant:'Normal', value:19700000, asset:'', stock:1, seller:'Tester', listedAt:1}, 2)", slCtx);
check('Shop listing without an asset gets the pet icon by name', slRow && slRow.asset === '113732930672253' && slRow.price === 19700000 && html.includes("(typeof walletPetAsset==='function'?walletPetAsset({name:name}):'')") && html.split("walletPetAsset({name:name})").length - 1 === 2 && html.includes("walletPetAsset({name:x.name})") && html.includes('function shopArtNeed(rows){') && html.includes('try{shopArtNeed(rows)}catch(e){}'), slRow);

const gvA = html.indexOf('function gvPetArtHtml(g){'), gvB = html.indexOf('function gvRenderBanner(){', gvA);
if (gvA < 0 || gvB < 0) throw new Error('giveaway pet icon helpers not found');
const gvIconCtx = { extEsc: (v) => String(v == null ? '' : v).replace(/[&<>"]/g, (c) => '&#' + c.charCodeAt(0) + ';'), cdImgCache: { '12345': 'https://tr.rbxcdn.com/pet.png' }, cdSafeImg: (u) => String(u || ''), walletPetAsset: (x) => String((x && x.asset) || '') || (/triumphant/i.test(String((x && x.name) || '')) ? '12345' : '') };
vm.createContext(gvIconCtx);
vm.runInContext(html.slice(gvA, gvB), gvIconCtx);
const gvHit = vm.runInContext("gvPetArtHtml({title:'Huge Triumphant Eagle'})", gvIconCtx);
const gvMiss = vm.runInContext("gvPetArtHtml({title:'Mystery Prize'})", gvIconCtx);
check('giveaway cards and banner show the pet icon instead of a gift', /<img src="https:\/\/tr\.rbxcdn\.com\/pet\.png"/.test(gvHit) && /data-asset="12345"/.test(gvHit) && !/<img/.test(gvMiss) && /#i-gift/.test(gvMiss) && /data-asset=""/.test(gvMiss) && html.includes('+gvPetArtHtml(g)+') && html.split('+gvPetArtHtml(g)+').length - 1 === 2 && html.includes("document.querySelectorAll('#gvList .gv-pimg, #homeGive .gv-pimg')") && html.includes('try{gvArtNeed(live)}catch(e){}') && html.includes('try{gvArtNeed([g])}catch(e){}'), { gvHit, gvMiss });


check('v3.64 anti-dupe: game reports send stake, pet stake and credit kind', html.includes('if(opts.kind)body.kind=String(opts.kind);') && html.includes('if(opts.petStake)body.pet_stake=') && html.includes("kind:(win&&uxT==='pets')?'prize':'gems'"));
check('v3.64 anti-dupe: rain and reward cases use server routes', html.includes("walletApi('/api/rain'") && html.includes("fetch('/api/rain'") && html.includes("walletApi('/api/wallet/levelreward'") && html.includes('function lrServerOpen(id)') && !html.includes('function rainFinalize(') && html.includes('function rainCleanOld(){'));
check('v3.64 anti-dupe: browser shop credit is off', html.includes('function shopCreditSelf(){return 0}'));
check('v1.1 version: meta and badge match; 1.1 and 1.0 changelogs stay', html.includes('<meta name="site-version" content="1.1">') && !html.includes('<meta name="site-version" content="1.0">') && html.includes('id="changelogCur">v1.1') && html.includes("{version:'1.1',date:'December 28, 2026',changes:['Added Plinko','Added Slots','Added Chicken Crossing','Increased overall performance']}") && html.includes("{version:'1.0',date:'December 27, 2026',changes:['Mines icon revamp','Added loading screen','Fixed bugs','Discord button','Everyone can host giveaways']}"));
check('v1.1 recent winners: only wins, Beat column, no tabs, opponent saved', html.includes('<h2 class="fd-title">Recent winners</h2><div class="fd-head"><span>Game</span><span>Winner</span><span>Beat</span><span>Won</span><span>When</span></div>') && html.includes('FEED.filter(x=>x&&+x.pay>0&&+x.pay>+x.bet)') && html.includes('class="fd-beat"') && html.includes("b:opts.beat?String(opts.beat).slice(0,24):''") && !html.includes('Recent games') && !html.includes('fd-tabs"><button'));
check('v1.0 changelog shows a bullet list', html.includes("document.createElement('ul');ul.className='cl-changes'") && html.includes('.cl-changes li:before{'));
check('v1.2 loading screen stays for 5 seconds', html.includes('var start=Date.now(),minShow=5000,done=false;') && html.includes('setTimeout(hide,9000);'));
check('v1.1 Discord link uses the Discord logo', html.includes('<symbol id="i-discord" viewBox="0 0 24 24"><path d="M20.317 4.3698') && /<a class="sb-item" href="https:\/\/discord\.gg\/[^"]+" target="_blank" rel="noopener noreferrer" onclick="sbClose\(\)"><svg class="ic" aria-hidden="true"><use href="#i-discord"\/><\/svg>Discord<\/a>/.test(html));
check('v1.3 real mines icon is a plain 3x3 tile grid', (() => { const i = html.indexOf('<symbol id="i-mines"'); if (i < 0) return false; const s = html.slice(i, html.indexOf('</symbol>', i)); return (s.match(/<rect /g) || []).length === 1 + 9 && !s.includes('#i-gem') && !s.includes('#i-bomb') && !s.includes('x="18.1"'); })());
check('v1.4 loading mines icon is a plain 5x5 tile grid', (() => { const i = html.indexOf('<symbol id="i-minesgrid"'); if (i < 0) return false; const s = html.slice(i, html.indexOf('</symbol>', i)); return (s.match(/<rect /g) || []).length === 25 && s.includes('fill="#4f4396"') && !s.includes('#e2402f') && !s.includes('#6cc9ff') && !s.includes('<circle'); })());
check('v1.5 loading screen always shuffles and uses the new logo from the first frame', html.includes('.sl-ico{position:absolute;width:62px;height:62px;opacity:0;transform:scale(.55) rotate(-14deg);animation:slCycle 6s cubic-bezier(.4,0,.2,1) infinite;will-change:transform,opacity}') && !html.includes('.sl-ico{animation:none}') && html.includes('.sl-logo .bt-a,.sl-logo .bt-b{background:repeating-linear-gradient(128deg,#e0283c 0 .17em,#fff6e5 .17em .34em);color:transparent;-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;text-shadow:none;filter:drop-shadow(0 .07em 0 #9d1b2c) drop-shadow(0 .14em 0 #4d0a14)}') && html.includes('.sl-logo .bt-hat{position:absolute;width:.94em;height:.72em;left:-.14em;top:-.36em;transform:rotate(-14deg);transform-origin:34% 92%;overflow:visible;pointer-events:none}'));
check('v1.3 loading screen: BloxyTurn logo, game icon shuffle and fade into the site', html.includes('id="siteLoad" class="sl-overlay"') && html.includes('class="logo bt-logo sl-logo"') && html.includes('<span class="bt-a">Bloxy</span><span class="bt-b">Turn</span>') && html.includes('.sl-overlay{position:fixed;inset:0;z-index:100001;') && html.includes('.sl-overlay.sl-out{opacity:0;visibility:hidden;pointer-events:none}') && html.includes("el.classList.add('sl-out')") && html.includes('@keyframes slCycle{') && html.includes('.sl-ico:nth-child(6){animation-delay:5s}') && /<svg class="sl-ico"><use href="#i-colordice"\/><\/svg>\s*<svg class="sl-ico"><use href="#i-upgrade"\/><\/svg>\s*<svg class="sl-ico"><use href="#i-minesgrid"\/><\/svg>\s*<svg class="sl-ico"><use href="#i-cards"\/><\/svg>\s*<svg class="sl-ico"><use href="#i-chest"\/><\/svg>\s*<svg class="sl-ico"><use href="#i-coin"\/><\/svg>/.test(html));
check('v1.2 perf: rain polls through SiteBus and slows when no rain is live', html.includes("'/api/rain': 'rain'") && html.includes("part === 'rain'") && html.includes('now-rainSyncAt<(rainState?4000:20000)'));
check('v1.2 perf: leaderboard rebuilds every 5 minutes', html.includes('LB_REFRESH_MS=300000'));
check('v1.2 chat cleanup: messages older than 30 minutes are removed', html.includes('const CHAT_OLD_MS=30*60*1000;') && html.includes('function chatPruneOld()') && html.includes("node.dataset.ts=String(Math.max(0,Math.floor(+m.ts||0)))") && html.includes('chatPruneOld();return added') && html.includes('if(!chatPruneTimer)chatPruneTimer=setInterval(function(){if(!document.hidden)chatPruneOld()},15000)'));

console.log(failures ? `\n${failures} FAILED` : '\nall client checks passed');
process.exit(failures ? 1 : 0);
