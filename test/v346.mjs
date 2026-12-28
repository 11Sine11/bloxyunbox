// Focused checks for v3.46: affiliate attribution, affiliate avatars, the 3x easier
// level curve, and the Call a bot buttons.
// Run: node test/v346.mjs
import { DatabaseSync } from 'node:sqlite';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import worker from '../bloxyunbox-site-src/worker.js';
import { spinSlots, plinkoTable, dropPlinko, chickenTable, SLOTS_SCALE } from '../bloxyunbox-site-src/games.js';

const db = new DatabaseSync(':memory:');
class Stmt {
  constructor(sql) { this.sql = sql; this.params = []; }
  bind(...params) { const s = new Stmt(this.sql); s.params = params; return s; }
  async first() { const row = db.prepare(this.sql).get(...this.params); return row === undefined ? null : row; }
  async all() { return { results: db.prepare(this.sql).all(...this.params) }; }
  async run() { const info = db.prepare(this.sql).run(...this.params); return { meta: { last_row_id: Number(info.lastInsertRowid), changes: Number(info.changes) } }; }
}
const DB = { prepare: (sql) => new Stmt(sql), batch: async (stmts) => Promise.all(stmts.map((s) => s.run())) };

const SESSION_SECRET = 'test-session-secret-0123456789abcdef';
function sessionToken(id, name) {
  const body = Buffer.from(JSON.stringify({ id: String(id), name: String(name), exp: Date.now() + 3600000 })).toString('base64url');
  return body + '.' + createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
}

/* Roblox lookups stay offline. */
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const u = String(typeof input === 'string' ? input : input.url);
  if (u.startsWith('https://users.roblox.com/v1/users/')) {
    const id = u.split('/').pop();
    return new Response(JSON.stringify({ id: Number(id), name: 'Player' + id, displayName: 'Player' + id }), { headers: { 'Content-Type': 'application/json' } });
  }
  if (u.startsWith('https://thumbnails.roblox.com/')) {
    const id = new URL(u).searchParams.get('userIds');
    return new Response(JSON.stringify({ data: [{ state: 'Completed', imageUrl: 'https://example.test/av-' + id + '.png' }] }), { headers: { 'Content-Type': 'application/json' } });
  }
  if (u.startsWith('https://ps99.biggamesapi.io/')) return new Response('{}', { status: 503 });
  return realFetch(input, init);
};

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
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (extra !== undefined ? '  ' + JSON.stringify(extra).slice(0, 240) : ''));
}
async function call(path, { method = 'GET', body, headers = {}, credit = true } = {}) {
  if (path === '/api/wallet/sync' && body && headers.Authorization) {
    const wr = await call('/api/wallet', { headers, credit: false });
    if (wr.status === 200 && wr.json && wr.json.wallet) {
      const w = wr.json.wallet;
      if (body.rev === undefined) body = { ...body, rev: w.rev };
      if (credit) {
        const need = Math.max(0, Math.floor(+body.gems || 0) - Math.max(0, Math.floor(+w.gems || 0)));
        if (need > 0) {
          const row = db.prepare('SELECT credit FROM wallet_game_credit WHERE roblox_id = ?').get(String(w.roblox_id)) || { credit: 0 };
          db.prepare('INSERT INTO wallet_game_credit (roblox_id, credit, pet_credit, last_report, updated_at) VALUES (?, ?, 0, 0, ?) ON CONFLICT(roblox_id) DO UPDATE SET credit = excluded.credit')
            .run(String(w.roblox_id), Math.max(Number(row.credit) || 0, need), Date.now());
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

const A = { Authorization: 'Bearer ' + sessionToken('9001', 'CodeOwner') };
const B = { Authorization: 'Bearer ' + sessionToken('9002', 'Supporter') };

/* wallet tokens (robloxId.signature) are what /api/wallet/sync accepts */
async function walletAuth(headers, id, name) {
  const r = await call('/api/wallet/session', { method: 'POST', headers, body: { roblox_id: id, username: name } });
  if (!r.json || !r.json.token) throw new Error('wallet session failed: ' + JSON.stringify(r.json));
  return { Authorization: 'Bearer ' + r.json.token };
}
const AW = await walletAuth(A, '9001', 'CodeOwner');
const BW = await walletAuth(B, '9002', 'Supporter');

// ── creator code + a supporter who never deposited ────────────────────────
let r = await call('/api/affiliates', { method: 'POST', headers: A, body: { action: 'create', code: 'MYCODE', lv: 10 } });
check('creator makes a code', r.status === 200 && r.json.me && r.json.me.code === 'MYCODE', r.json && r.json.me);

r = await call('/api/affiliates', { method: 'POST', headers: B, body: { action: 'support', code: 'MYCODE' } });
check('supporter supports the code', r.status === 200 && r.json.supported && r.json.supported.code === 'MYCODE', r.json && r.json.supported);

/* The supporter really deposits, then wagers. This is the case that used to be
   dropped: the creator's counters never moved past 1x the deposit. */
await call('/api/bot/deposit', { method: 'POST', headers: { 'X-Bot-Key': 'test-bot-key' }, body: { deposits: [{ uuid: 'aff-dep-1', roblox_id: '9002', username: 'Supporter', qty: 1000000000, source: 'trade' }] } });
r = await call('/api/wallet/sync', { method: 'POST', headers: BW, body: { gems: 400000000, wagered: 400000000, username: 'Supporter', pets: [] } });
check('supporter wallet syncs', r.status === 200, { status: r.status, err: r.json && r.json.error });

r = await call('/api/affiliates', { headers: A });
let mine = r.json && r.json.me;
check('a supporter using the code moves the counters', !!mine && mine.wagered === 400000000, mine);
check('affiliate earns 1% of that wager', !!mine && mine.earned === 4000000, mine);
check('affiliate shows the supporter as a player', !!mine && mine.players === 1, mine);

/* Past the old 1x deposit cap, wagering keeps counting. */
r = await call('/api/wallet/sync', { method: 'POST', headers: BW, body: { gems: 400000000, wagered: 900000000, username: 'Supporter', pets: [] } });
r = await call('/api/affiliates', { headers: A });
check('affiliate keeps counting past the old deposit cap', r.json.me.wagered === 900000000 && r.json.me.earned === 9000000, r.json.me);

/* A repeat sync with the same wagered must not double count. */
await call('/api/wallet/sync', { method: 'POST', headers: BW, body: { gems: 400000000, wagered: 900000000, username: 'Supporter', pets: [] } });
r = await call('/api/affiliates', { headers: A });
check('repeat sync does not double count', r.json.me.wagered === 900000000, r.json.me);

/* A supporter who never deposited still counts, up to the floor (100M wagered). */
const C = { Authorization: 'Bearer ' + sessionToken('9003', 'NoDeposit') };
await call('/api/affiliates', { method: 'POST', headers: C, body: { action: 'support', code: 'MYCODE' } });
const CW = await walletAuth(C, '9003', 'NoDeposit');
await call('/api/wallet/sync', { method: 'POST', headers: CW, body: { gems: 400000000, wagered: 400000000, username: 'NoDeposit', pets: [] } });
r = await call('/api/affiliates', { headers: A });
check('a supporter with no deposit still counts up to the floor', r.json.me.wagered === 1000000000 && r.json.me.earned === 10000000, r.json.me);

/* Someone supporting their own code must never earn from themselves. */
await call('/api/affiliates', { method: 'POST', headers: A, body: { action: 'support', code: 'MYCODE' } });
await call('/api/wallet/sync', { method: 'POST', headers: AW, body: { gems: 1000000000, wagered: 1000000000, username: 'CodeOwner', pets: [] } });
r = await call('/api/affiliates', { headers: A });
check('self support never earns', r.json.me.wagered === 1000000000, r.json.me);

// ── board rows carry the creator's Roblox id so the page can show a photo ──
r = await call('/api/affiliates', { headers: A });
const row = (r.json.board || []).find((x) => x.code === 'MYCODE');
check('board row has roblox_id', !!row && String(row.roblox_id) === '9001', row);
check('board level follows the creator wagered (1B -> level 4 at 3x)', !!row && row.lv === 4, row && { lv: row.lv, wagered: row.wagered });

/* The creator's own level follows their wallet wagered under the 3x easier curve. */
await call('/api/wallet/sync', { method: 'POST', headers: AW, body: { gems: 1000000000, wagered: 4250000000, username: 'CodeOwner', pets: [] } });
r = await call('/api/affiliates', { headers: A });
const row2 = (r.json.board || []).find((x) => x.code === 'MYCODE');
check('board level is recomputed from wagered (4.25B -> level 8 at 3x)', !!row2 && row2.lv === 8, row2 && { lv: row2.lv, wagered: row2.wagered });

// ── photos ────────────────────────────────────────────────────────────────
r = await call('/api/avatar?id=9001');
check('avatar endpoint returns a headshot for a Roblox id', r.status === 200 && r.json.ok === true && /^https:\/\//.test(String(r.json.url)), r.json);
r = await call('/api/avatar?id=not-a-number');
check('avatar endpoint rejects a bad id', r.status === 400, r.json);

// ── the page: level curve, coinflip bot, colour dice bot ──────────────────
const html = readFileSync(new URL('../bloxyturn.html', import.meta.url), 'utf8');

function block(src, startMarker) {
  const start = src.indexOf(startMarker);
  if (start < 0) throw new Error('missing: ' + startMarker);
  let i = src.indexOf('{', start), depth = 0;
  for (; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') { depth -= 1; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error('unbalanced: ' + startMarker);
}

/* levelFromTotal + its constants, exactly as the page ships them */
const lvlSrc = html.slice(html.indexOf('const LEVEL_MAX='), html.indexOf('function levelInfo()'));
const lvlCtx = vm.createContext({});
vm.runInContext(lvlSrc, lvlCtx);
const levelFromTotal = vm.runInContext('levelFromTotal', lvlCtx);
const levelTotal = vm.runInContext('levelTotal', lvlCtx);
const step = vm.runInContext('LEVEL_STEP', lvlCtx);
check('level step is a third of 425M', step === Math.round(425e6 / 3), step);
check('level 1 to 2 needs a third of the old 425M', levelTotal(2) === Math.round(425e6 / 3), levelTotal(2));
check('a level 10 wallet (19.125B) is now level 16', levelFromTotal(425e6 * 45).lv === 16, levelFromTotal(425e6 * 45));
check('xp rest is measured inside the new level', levelFromTotal(levelTotal(16)).lv === 16 && levelFromTotal(levelTotal(16)).rest === 0, levelFromTotal(levelTotal(16)));
check('max level is still 200', levelFromTotal(1e15).lv === 200 && levelFromTotal(1e15).maxed === true, levelFromTotal(1e15));

check('board photos reuse the leaderboard avatar cache', html.includes('const c=lbAvGet(id)') && html.includes("lbThumbBatch('avatar-headshot'") && html.includes('/api/avatar?id='));
check('board row repaints when a photo arrives', html.includes('affAvatarUrl(r)]'));

/* Coinflip: no later script may replace the real call-a-bot function. */
check('coinflip call bot is not stubbed out', !/window\.cfCallBot\s*=\s*function\s*\(\s*\)\s*\{\s*toast\(/.test(html));
check('coinflip call bot exists', html.includes('function cfCallBot()'));

/* Run the shipped cfCallBot against stubs: it must flip a bot game without throwing. */
const cfSrc = block(html, 'function cfCallBot()');
const calls = { wager: 0, log: 0, persist: 0, paint: 0 };
const room = { code: 'CF1', side: 'heads', gems: 1000000, total: 1000000, pets: [], phase: 'waiting' };
const cfCtx = vm.createContext({
  cfRoom: room, cfBusy: false, CF_BOTS: ['bot_one', 'bot_two'], cfBotTimer: 0,
  cfEl: () => null, cfPaintRoom: () => { calls.paint += 1; }, cfRenderLobby: () => {},
  cfHist: [], cfSaveHist: () => {}, cfSavePending: () => {}, cfOpenRooms: [],
  wallet: 0, addWager: () => { calls.wager += 1; }, logBet: () => { calls.log += 1; },
  persist: () => { calls.persist += 1; }, showWin: () => {}, SFX: {}, toast: () => {},
  petConsumeAdd: () => {}, setTimeout: (fn) => { if (fn) fn(); return 0; }, clearTimeout: () => {},
  Math: Math, console: console,
});
vm.runInContext(cfSrc + '\nthis.__run = cfCallBot;', cfCtx);
let cfErr = null;
try { vm.runInContext('__run()', cfCtx); } catch (e) { cfErr = e; }
check('coinflip call bot runs without throwing', !cfErr, cfErr && String(cfErr));
check('coinflip call bot picked a bot and flipped', !!(room.opp && room.phase === 'done'), { opp: room.opp, phase: room.phase });
check('coinflip call bot counted the wager and the bet', calls.wager === 1 && calls.log === 1, calls);

/* Colour Dice: the button is in the waiting room and the function starts a bot match. */
check('colour dice has a call a bot button', /id="cdCallBotBtn"[^>]*onclick="cdCallBot\(\)"/.test(html), (html.match(/id="cdCallBotBtn"[^>]*/) || [])[0]);
check('colour dice call bot function exists', html.includes('function cdCallBot()'));
const cdSrc = block(html, 'function cdCallBot()');
const cdCalls = { begin: null, countdown: 0, toast: [] };
const cdCtx = vm.createContext({
  rbxNeedVerify: () => false,
  cdWaitingStake: 10000000, cdRealGuest: null, cdJoined: null, cdRoomPhase: 'waiting',
  cdActiveMatch: () => false, cdPickPet: () => ({ id: 'huge-cat', name: 'Huge Cat', value: 5 }),
  cdAiPick: () => ['red', 'blue'], CD_START_SECONDS: 4, cdPlayerColors: ['green', 'yellow'],
  cdRounds: 3, cdBotName: () => 'Bot Huge Cat',
  cdPaintMyColors: () => {}, cdSetRoomHead: () => {}, cdRenderOpponentCard: () => {},
  cdRefreshIdentity: () => {}, cdSetHistory: () => {}, cdUpdateWagers: () => {},
  cdUpdateStakeLabels: () => {}, cdSyncRoom: () => {}, cdPublishLive: () => {},
  cdAnnounce: () => {}, cdStartCountdown: (until, done) => { cdCalls.countdown += 1; cdCalls.done = done; },
  cdBeginMatch: (stake, rounds, colors) => { cdCalls.begin = { stake, rounds, colors }; },
  cdCloseCreate: () => {}, cdSetRoomPhase: () => {}, document: { getElementById: () => null },
  toast: (t) => cdCalls.toast.push(t), setTimeout: () => 0, Math: Math, console: console,
  cdWaitingPetItems: [], cdAiPet: null, cdAiColors: [], cdRoomPhaseRef: null,
});
vm.runInContext(cdSrc + '\nthis.__run = cdCallBot;', cdCtx);
let cdErr = null;
try { vm.runInContext('__run()', cdCtx); } catch (e) { cdErr = e; }
check('colour dice call bot runs without throwing', !cdErr, cdErr && String(cdErr));
check('colour dice call bot starts a countdown', cdCalls.countdown === 1, cdCalls.countdown);
let beginErr = null;
try { cdCalls.done && cdCalls.done(); } catch (e) { beginErr = e; }
check('colour dice bot match starts with the waiting stake', !beginErr && cdCalls.begin && cdCalls.begin.stake === 10000000 && cdCalls.begin.rounds === 3, cdCalls.begin);

/* A refresh must not replay a roll or a finished coinflip. */
check('colour dice saves the dice of the roll in flight', html.includes('cdPersistPending(undefined,rolls)') && html.includes('rolling:(Array.isArray(rollingRolls)'));
check('colour dice restore replays the saved dice', html.includes('if(inFlight&&!cdMatchOver())cdRollRound(inFlight)'));
check('coinflip settle clears the pending room', (html.match(/if \(typeof cfSavePending === 'function'\) cfSavePending\(\);/g) || []).length === 2);

const cfPendSrc = html.slice(html.indexOf('function cfSavePending()'), html.indexOf('function sbOpen()'));
const pendStore = {};
const pendLS = { getItem: k => (k in pendStore ? pendStore[k] : null), setItem: (k, v) => { pendStore[k] = String(v); }, removeItem: k => { delete pendStore[k]; } };
const pendCtx = vm.createContext({
  localStorage: pendLS, CF_OPEN_KEY: 'coinflipPendingV1',
  cfRoom: { code: 'COIN-OPEN', side: 'heads', gems: 10, pets: [], total: 10, phase: 'waiting' }, cfOpenRooms: [],
  cfNewRoom: (side, gems, pets, total) => ({ code: '', side, gems, pets, total, phase: 'waiting' }), JSON: JSON, Array: Array, String: String, Math: Math,
});
vm.runInContext(cfPendSrc + '\nthis.__save = cfSavePending; this.__restore = cfRestorePending;', pendCtx);
vm.runInContext('__save()', pendCtx);
check('coinflip pending room is saved with a time', !!JSON.parse(pendStore['coinflipPendingV1'] || '{}').ts);
pendStore['coinflipRoomsV1'] = JSON.stringify({ 'COIN-OPEN': { code: 'COIN-OPEN', phase: 'waiting', hostTab: 't1' } });
vm.runInContext('__restore()', pendCtx);
check('coinflip restores a room that is still open', !!(pendCtx.cfRoom && pendCtx.cfRoom.code === 'COIN-OPEN' && pendCtx.cfRoom.phase === 'waiting'), pendCtx.cfRoom);
pendCtx.cfRoom = null; pendCtx.cfOpenRooms = [];
pendStore['coinflipPendingV1'] = JSON.stringify({ code: 'COIN-GONE', side: 'heads', gems: 10, pets: [], total: 10, phase: 'waiting', ts: Date.now() });
pendStore['coinflipRoomsV1'] = '{}';
vm.runInContext('__restore()', pendCtx);
check('coinflip drops a pending room that already settled', !pendCtx.cfRoom && pendLS.getItem('coinflipPendingV1') === null, { room: pendCtx.cfRoom, pending: pendLS.getItem('coinflipPendingV1') });
pendStore['coinflipPendingV1'] = JSON.stringify({ code: 'COIN-OLD', side: 'heads', gems: 10, pets: [], total: 10, phase: 'waiting', ts: Date.now() - 600000 });
pendStore['coinflipRoomsV1'] = JSON.stringify({ 'COIN-OLD': { code: 'COIN-OLD', phase: 'waiting', hostTab: 't1', ts: Date.now() } });
vm.runInContext('__restore()', pendCtx);
check('coinflip drops an old pending room', !pendCtx.cfRoom && pendLS.getItem('coinflipPendingV1') === null, { room: pendCtx.cfRoom, pending: pendLS.getItem('coinflipPendingV1') });
pendStore['coinflipPendingV1'] = JSON.stringify({ code: 'COIN-NOTS', side: 'heads', gems: 10, pets: [], total: 10, phase: 'waiting' });
vm.runInContext('__restore()', pendCtx);
check('coinflip drops a pending room with no time', !pendCtx.cfRoom && pendLS.getItem('coinflipPendingV1') === null, { room: pendCtx.cfRoom, pending: pendLS.getItem('coinflipPendingV1') });

/* The private pending room and history must not sync to other players. */
const liveRe = (html.match(/var LIVE_KEY_RE = (\/[^\n]+\/);/) || [])[1] || '';
const liveKeyRe = liveRe ? vm.runInNewContext(liveRe) : null;
check('live sync shares coinflip rooms, actions and results', !!liveKeyRe && ['coinflipRoomsV1', 'coinflipActionV1', 'coinflipResultV1'].every((k) => liveKeyRe.test(k)));
check('live sync keeps the private coinflip pending room and history in this browser', !!liveKeyRe && !liveKeyRe.test('coinflipPendingV1') && !liveKeyRe.test('coinflipHistV1'), liveRe);

/* House gem cap: a big bet is refused, and the page waits for the first answer. */
const houseSrc = html.slice(html.indexOf('const HOUSE_BET_MSG='), html.indexOf('function modal(id)'));
const mkHouse = (fetchImpl) => {
  const toasts = [];
  const ctx = vm.createContext({
    fetch: fetchImpl, toast: (t) => { toasts.push(t); }, document: { hidden: true, addEventListener: () => {} },
    setInterval: () => 0, setTimeout: () => 0, Date, Promise, Math, JSON, console,
  });
  vm.runInContext(houseSrc + '\nthis.__refuse = houseBetRefuse; this.__refresh = houseGemsRefresh; this.__state = () => ({ cap: houseGemCap, known: houseGemKnown });', ctx);
  return { ctx, toasts };
};
const houseReply = (body) => async () => ({ ok: true, json: async () => body });
{
  const h = mkHouse(houseReply({ ok: true, known: true, gems: 900, maxBet: 450 }));
  const no = await vm.runInContext('__refuse(8e9)', h.ctx);
  check('a first bet bigger than the house gems is refused after one fetch', no === true && h.toasts.length === 1 && h.toasts[0] === vm.runInContext('HOUSE_BET_MSG', h.ctx), { no, toasts: h.toasts });
  const small = await vm.runInContext('__refuse(400)', h.ctx);
  check('a bet within the house gems passes without a message', small === false && h.toasts.length === 1, { small, toasts: h.toasts });
}
{
  const h = mkHouse(houseReply({ ok: true, known: false }));
  const no = await vm.runInContext('__refuse(8e9)', h.ctx);
  check('no house figure yet lets the bet through', no === false && h.toasts.length === 0, { no, toasts: h.toasts });
}
{
  const h = mkHouse(houseReply({ ok: true, known: true, gems: 900, maxBet: 450 }));
  const no = await vm.runInContext('tmActive = () => true; __refuse(8e9)', h.ctx);
  check('test gems let any bet size through the house check', no === false && h.toasts.length === 0, { no, toasts: h.toasts });
  const big = vm.runInContext('houseBetTooBig(8e9)', h.ctx);
  check('test gems are never too big for the house gems', big === false, { big });
}
check('the upgrader waits for the house check', html.includes('async function upgrade()') && html.includes('await houseBetRefuse(c.s)'));
check('every game waits for the house check', ['await houseBetRefuse(b)', 'await houseBetRefuse(s)', 'await houseBetRefuse(cost)', 'await houseBetRefuse(b.total)', 'await houseBetRefuse(total)'].every((t) => html.includes(t)));
check('coinflip publish waits for the async check', html.includes('typeof r.then === \'function\'') && html.includes('var pubAgain'));

/* Blackjack: cards only go up to 10 (no face cards), and the shoe keeps the same odds. */
{
  const bjSrc = html.slice(html.indexOf('const BJR='), html.indexOf('const bjF=')) + '\n' + block(html, 'function bjNewDeck()');
  const bjCtx = vm.createContext({ Math: Math, Array: Array });
  vm.runInContext(bjSrc + '\nthis.__deck = bjNewDeck();', bjCtx);
  const deck = bjCtx.__deck;
  check('blackjack cards only go up to 10', deck.length === 52 && deck.every((c) => ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10'].includes(c.r)), deck.map((c) => c.r).join(''));
  check('blackjack shoe still has sixteen ten-value cards', deck.filter((c) => c.r === '10').length === 16 && deck.filter((c) => c.r === 'A').length === 4, deck.filter((c) => c.r === '10').length);
}
/* One Hit tap deals one card, and extra taps while the card lands are ignored. */
{
  const hitSrc = block(html, 'function bjHit()');
  const timers = [];
  const ctx = vm.createContext({
    bjPhase: 'play', bjWait: false, bjHitLock: false, bjCur: 0,
    bjHands: [{ c: [{ r: '2', s: '\u2660' }, { r: '3', s: '\u2665' }], bet: 100 }],
    bjDraw: () => ({ r: '4', s: '\u2663' }), SFX: { card() {} },
    bjVal: (cs) => cs.reduce((a, c) => a + (/^\d+$/.test(c.r) ? +c.r : 10), 0),
    bjRender: () => {}, bjNext: () => {},
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
  });
  vm.runInContext(hitSrc + '; bjHit(); bjHit(); bjHit();', ctx);
  check('one blackjack Hit tap adds only one card', ctx.bjHands[0].c.length === 3 && ctx.bjHitLock === true, ctx.bjHands[0].c.length);
  vm.runInContext('bjHit()', ctx);
  check('extra blackjack Hit taps during the deal are ignored', ctx.bjHands[0].c.length === 3, ctx.bjHands[0].c.length);
  while (timers.length) timers.shift().fn();
  vm.runInContext('bjHit()', ctx);
  check('the next blackjack Hit after the card lands deals one more card', ctx.bjHands[0].c.length === 4, ctx.bjHands[0].c.length);
  check('blackjack locks the action buttons while a hit card lands', html.includes("const two=h.c.length===2,lock=(bjWait||bjHitLock)?'disabled':''") && html.includes("function bjStand(){if(bjPhase!=='play'||bjWait||bjHitLock)return;"));
}

/* ── provably fair games: slots, Plinko, Chicken Crossing ─────────────────── */
check('the three new game pages exist with routes, sidebar links and home tiles', ['slots', 'plinko', 'chicken'].every((p) => html.includes('id="' + p + '"') && html.includes('class="sb-item" data-p="' + p + '"') && html.includes('class="v3-tile" data-p="' + p + '"')) && html.includes("slots:'/slots',plinko:'/plinko',chicken:'/chicken'") && html.includes("'/slots':'slots','/plinko':'plinko','/chicken':'chicken'"));
check('the game pages use the shared fair API and wallet flow', html.includes("fetch('/api/fair'") && html.includes("action:'round'") && html.includes("action:'rotate'") && html.includes("action:'client'") && html.includes('fgCanPlay()') && html.includes('houseBetRefuse(stake)') && html.includes("logBet('slots'") && html.includes("logBet('plinko'") && html.includes("logBet('chicken'") && html.includes('addWager(stake)'));
const fgMathSrc = (() => { const s = html.indexOf('/* fg-math-start */'), e = html.indexOf('/* fg-math-end */'); return s < 0 || e < 0 ? '' : html.slice(s, e); })();
const fgCtx = vm.createContext({ Math: Math, Object: Object, Array: Array, String: String, Number: Number });
vm.runInContext(fgMathSrc + '; this.__spin = fgSpin; this.__pl = fgPlinkoTable; this.__drop = fgDrop; this.__ck = fgChickenTable; this.__scale = FG_SLOTS_SCALE;', fgCtx);
const fgFloats = [0.123, 0.5, 0.999, 0.001, 0.2, 0.3, 0.4, 0.6, 0.7, 0.8, 0.9, 0.15, 0.25, 0.35, 0.45, 0.55];
check('page slot maths match games.js', fgMathSrc.length > 0 && JSON.stringify(fgCtx.__spin(fgFloats)) === JSON.stringify(spinSlots(fgFloats)) && Math.abs(fgCtx.__scale - SLOTS_SCALE) < 1e-12, { scale: fgCtx.__scale, ref: SLOTS_SCALE });
check('page Plinko maths match games.js for every risk', ['low', 'medium', 'high'].every((rk) => JSON.stringify(fgCtx.__pl(16, rk)) === JSON.stringify(plinkoTable(16, rk))) && fgCtx.__drop(fgFloats, 16) === dropPlinko(fgFloats, 16), { bucket: fgCtx.__drop(fgFloats, 16) });
check('page Chicken maths match games.js for every difficulty', ['easy', 'medium', 'hard'].every((d) => JSON.stringify(fgCtx.__ck(10, d)) === JSON.stringify(chickenTable(10, d))));
const fgScript = (() => { const s = html.indexOf('<script>\n/* ===== Provably fair games'); return s < 0 ? '' : html.slice(s + 8, html.indexOf('</script>', s)); })();
let fgSyntax = null; try { new vm.Script(fgScript); } catch (e) { fgSyntax = e; }
check('the fair games script has no syntax errors', !!fgScript && !fgSyntax, fgSyntax && String(fgSyntax));
check('the fair panel shows the seed hash, client seed, nonce and the revealed seed', html.includes('SERVER SEED HASH') && html.includes('Client seed') && html.includes('New seed + reveal') && html.includes('REVEALED SERVER SEED') && html.includes("crypto.subtle.digest('SHA-256'"));
check('the fair panels start hidden behind a Provably fair button', ['sl', 'pl', 'ck'].every((p) => html.includes('class="fg-fair hidden" id="' + p + 'Fair"') && html.includes("onclick=\"fgToggleFair('" + p + "Fair')\"") && html.includes('id="' + p + 'FairBtn"')) && html.includes('function fgToggleFair(panel)'));
check('chicken crossing has a road with lane chips, a chicken, a flag and a cash out row', html.includes('id="ckRoad"') && html.includes('class="ck-walk" id="ckWalk"') && html.includes('id="ckBird"') && html.includes('class="ck-finish"') && html.includes('id="ckDiff"') && html.includes('id="ckCashVal"') && html.includes('id="ckStart" onclick="fgCkMain()"') && html.includes('id="ckCash" onclick="fgCkCash()"'));
check('a chicken hit shows a car in the lane and a hit message in the road', html.includes("car.className='ck-car'") && html.includes('function fgCkMain()') && html.includes('id="ckMsg"') && html.includes("'Hit in lane '"));
check('the chicken is rescued before the lanes are rebuilt so it never vanishes', html.includes('el.contains(bird))walk.appendChild(bird);') && html.includes("host.appendChild(bird);bird.classList.add('in-lane')"));
check('the sidewalk lamp is a lantern lamp post and the finish is a wavy checkered flag on a pole', html.includes('id="ckLampGlass"') && html.includes('class="ck-lamp" aria-hidden="true"><svg') && html.includes('id="ckFlagChk"') && html.includes('class="ck-flag"><svg viewBox="0 0 44 64"') && !html.includes('repeating-conic-gradient(#f4f6ff'));
check('the chicken car is a top-down car that drives in from above or below, never from the side', html.includes('.ck-car b:before{') && html.includes('.ck-car b:after{') && html.includes('.ck-car i:nth-of-type(1){left:-3px}') && html.includes('@keyframes ckcarDown{from{opacity:0;translate:0 -84px}12%{opacity:1}75%{opacity:1}to{opacity:0;translate:0 150px}}') && html.includes('@keyframes ckcarUp{from{opacity:0;translate:0 84px}12%{opacity:1}75%{opacity:1}to{opacity:0;translate:0 -150px}}') && html.includes('animation:ckcarDown .7s cubic-bezier(.25,.6,.4,1) forwards') && html.includes('.ck-lane:nth-child(odd) .ck-car{animation-name:ckcarDown}') && html.includes('.ck-lane:nth-child(even) .ck-car{animation-name:ckcarUp}') && !html.includes('translate:-84px 0'));
check('the car drives through the lane and does not stop on it', html.includes('to{opacity:0;translate:0 150px}') && html.includes('to{opacity:0;translate:0 -150px}') && !html.includes('to{opacity:1;translate:0 0}'));
check('a run-over chicken turns into a skull emoji with a pop', html.includes("bird.textContent=dead?'💀':'🐔'") && html.includes('@keyframes ckdead{from{opacity:0;scale:.4}to{opacity:1;scale:1}}') && html.includes('.ck-bird.dead{animation:ckdead .3s'));

/* Old games left open after a refresh or a deploy must not pay a match twice. */
const midSrc = html.slice(html.indexOf('function cdCurBuild(){'), html.indexOf('function cdSetRoomHead(){'));
const midCtx = vm.createContext({ SITE_BUILD: 'b123', Math: Math });
vm.runInContext(midSrc + '; this.__mid = diceMatchId;', midCtx);
check('a colour dice report id is stable for the same match', midCtx.__mid('h', 'mabc', '25206', 10000000, 20000000) === 'dice|h|mabc' && midCtx.__mid('h', 'mabc', '25206', 10000000, 20000000) === midCtx.__mid('h', 'mabc', '25206', 10000000, 20000000));
check('host and guest sides of one match use different report ids', midCtx.__mid('g', 'mabc', '25206', 10000000, 0) !== midCtx.__mid('h', 'mabc', '25206', 10000000, 20000000));
check('an old saved match without a match id still gets a stable report id', midCtx.__mid('h', '', '25206', 10000000, 20000000) === 'dice|h|g25206|10000000|20000000|b123');
check('every colour dice settlement sends its match id', ['matchId:hmid', 'matchId:fmid', 'matchId:gmid', 'matchId:lmid'].every((s) => html.includes(s)));
check('every coinflip settlement sends the room code as match id', (html.match(/matchId:'cf\|'/g) || []).length === 2 && html.includes("matchId:'cf|'+String((room&&room.code)||'')"));
check('colour dice pending saves carry the build id and match id', html.includes("build:cdCurBuild(),mid:cdMid||''") && html.includes('build:cdCurBuild(),mid:cdMid||\'\',stake:cdJoined.stake') && html.includes("if(curBuild&&curBuild!=='dev'&&p.build!==curBuild){cdAbortOldPending(p);return false}"));
const abortSrc = html.slice(html.indexOf('function cdAbortOldPending(p){'), html.indexOf('function cdRestorePending(){'));
const abCalls = { persist: 0, cleared: 0, toast: [], returned: 0 };
const abCtx = vm.createContext({
  wallet: 100, persist: () => { abCalls.persist++; }, pkNormSnap: (x) => Array.isArray(x) ? x : [],
  pkReturnItems: () => { abCalls.returned++; }, cdClearPending: () => { abCalls.cleared++; },
  toast: (t) => abCalls.toast.push(t), Math: Math,
});
vm.runInContext(abortSrc + '; this.__abort = cdAbortOldPending;', abCtx);
abCtx.__abort({ phase: 'playing', stake: 15000000, petItems: [] });
check('an old pending match returns the gem game amount and clears the save', abCtx.wallet === 100 + 15000000 && abCalls.persist === 1 && abCalls.cleared === 1 && abCalls.toast.length === 1, { wallet: abCtx.wallet, calls: abCalls });
abCtx.__abort({ phase: 'waiting', stake: 20000000, petItems: [{ id: 'p1' }] });
check('an old pending match with pets returns the pets', abCalls.returned === 1 && abCtx.wallet === 100 + 15000000, { wallet: abCtx.wallet, calls: abCalls });
check('open pages check for a new build even in a hidden tab', html.includes('setInterval(updateCheck,UPDATE_POLL_MS)'));

check('the bet amount locks while a round is running in every game', html.includes('function betLockSync(){') && ['slots', 'plinko', 'chicken', 'mines', 'blackjack', 'upgrader'].every((k) => html.includes("betLockUi('" + k + "'")) && html.includes('setInterval(betLockSync,120)') && html.includes('function fgBetBusy(id)') && html.includes('if(upgradeSpinning||uxCheckBusy)return;') && html.includes('sl.disabled=wallet<=0||upgradeSpinning||uxCheckBusy;') && html.includes("if(bjPhase!=='idle'||bjDealBusy)return;") && html.includes('if(active||mineStartBusy)return;') && html.includes('const lock=active||mineStartBusy;') && html.includes('.fg-mini:disabled{opacity:.45;cursor:not-allowed}'));
check('plinko has a peg board, 17 buckets and an animated ball drop', html.includes('class="pl-board" id="plBuckets"') && html.includes('function fgPlinkoSvg(t,hit)') && html.includes('function fgPlinkoAnimateMany(list)') && html.includes('function fgPlinkoAnimate(floats)') && html.includes('for(let r=0;r<16;r++)') && html.includes('requestAnimationFrame(frame)') && html.includes('fgPlinkoAnimateMany(rounds)') && html.includes('class="pl-peg"') && html.includes('DROP=170,STEP=105') && html.includes('Math.pow(t,1.5)') && html.includes('flash(s.r,s.x0)'));
check('plinko bucket labels are not squeezed to fit the bucket', html.includes('font-weight="700" font-size="7" fill="#2b1400"') && !html.includes('lengthAdjust') && !html.includes('textLength=') && html.includes('.pl-board{width:100%;max-width:520px;margin:0 auto}'));
check('plinko peg hits play a short tink sound that scales with the ball count', html.includes('peg(row,total){') && html.includes('SFX.peg(s.r,balls.length)') && html.includes('.1/Math.sqrt(many)') && html.includes('noise(.022,v*.6,5200,1500)'));
check('plinko drops up to 25 balls at once with one fair call', html.includes('id="plBallsN"') && html.includes('function fgPlBalls(d)') && html.includes('Math.min(25,fgPlBallsGet()+d)') && html.includes("fgFairRound('plinko',balls)") && html.includes('if(balls&&balls>1)body.balls=balls') && html.includes('#plinko .pl-balls button') && html.includes('const balls=fgPlBallsGet(),stake=per*balls;'));

console.log(failures ? '\n' + failures + ' FAILED' : '\nall checks passed');
process.exit(failures ? 1 : 0);
