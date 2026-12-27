// Verifies the v3.50 SiteBus fetch wrapper: background polls are coalesced into
// one /api/poll call, answered from cache in between, and fall back to their own
// endpoint if the batch fails. Run: node test/sitebus.mjs
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const dir = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(dir, '..', 'bloxyunbox.html'), 'utf8');
const start = html.indexOf('<script>\n/* ===== v3.50 SiteBus');
const end = html.indexOf('</script>', start);
if (start === -1 || end === -1) { console.error('FAIL  SiteBus script not found in bloxyunbox.html'); process.exit(1); }
const code = html.slice(html.indexOf('<script>', start) + 8, end);

let fails = 0;
function check(name, ok, detail) {
  if (!ok) fails++;
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail === undefined ? '' : '  ' + JSON.stringify(detail)));
}

class FakeResponse {
  constructor(body, opts) { this._body = String(body == null ? '{}' : body); this.status = (opts && opts.status) || 200; this.ok = this.status >= 200 && this.status < 300; }
  json() { return Promise.resolve(JSON.parse(this._body)); }
}
const calls = [];
let reply = () => ({ status: 200, body: { ok: true, now: 1, results: {} } });
const nativeFetch = (url, init) => {
  calls.push({ url: String(url), init: init || {} });
  const out = reply(String(url));
  return Promise.resolve(new FakeResponse(JSON.stringify(out.body), { status: out.status }));
};

const listeners = {};
const sandbox = {
  console,
  Promise, Error, JSON, Number, String, Object, Array, Math, Date, URL, RegExp, setTimeout, clearTimeout,
  Response: FakeResponse,
  DOMException: class extends Error { constructor(m) { super(m); this.name = 'AbortError'; } },
  location: { href: 'https://bloxyturn.test/', origin: 'https://bloxyturn.test' },
  document: { hidden: false, addEventListener() {}, getElementById() { return null; }, body: { appendChild() {} } },
  addEventListener(evt, fn) { listeners[evt] = fn; }
};
sandbox.window = sandbox;
sandbox.window.fetch = nativeFetch;
runInNewContext(code, sandbox, { timeout: 5000 });

const api = sandbox.window.__siteBus;
check('SiteBus installed and wrapped fetch', !!api && sandbox.window.fetch !== nativeFetch, api && api.stats());

// 1. four different pollers in the same tick share one request
calls.length = 0;
reply = () => ({
  status: 200,
  body: {
    ok: true, now: 7, budget: { gap: 8000 },
    results: {
      chat: { status: 200, body: { ok: true, messages: [{ id: 3 }] } },
      live: { status: 200, body: { ok: true, rows: [] } },
      pin: { status: 200, body: { ok: true, pin: null } }
    }
  }
});
const batch = await Promise.all([
  sandbox.window.fetch('/api/chat?after=2', { cache: 'no-store', headers: { Accept: 'application/json' } }),
  sandbox.window.fetch('/api/chat?after=2', { cache: 'no-store' }),
  sandbox.window.fetch('/api/live?since=100', { cache: 'no-store' }),
  sandbox.window.fetch('/api/pin', { cache: 'no-store' })
]);
check('four polls became one request', calls.length === 1, calls.map(c => c.url));
check('one request carries every part', /parts=chat%2Clive%2Cpin|parts=chat,live,pin/.test(calls[0].url), calls[0].url);
check('chat cursor is forwarded', /chat_after=2/.test(calls[0].url), calls[0].url);
check('live cursor is forwarded', /live_since=100/.test(calls[0].url), calls[0].url);
const chatBody = await batch[0].json();
const pinBody = await batch[3].json();
check('chat answered from the batch', chatBody.messages[0].id === 3, chatBody);
check('pin answered from the batch', pinBody.ok === true, pinBody);
check('response looks like a normal Response', batch[0].status === 200 && batch[0].ok === true, batch[0].status);

// 2. repeat polls inside the gap are served from cache, no extra request
calls.length = 0;
const again = await sandbox.window.fetch('/api/chat?after=2', { cache: 'no-store' });
check('repeat poll inside the gap costs nothing', calls.length === 0, calls.length);
check('cached answer is the same body', (await again.json()).messages[0].id === 3);

// 3. a slow part is also cached (25s) so it does not ride every batch
calls.length = 0;
const pin2 = await sandbox.window.fetch('/api/pin', { cache: 'no-store' });
check('slow part served from cache', calls.length === 0 && (await pin2.json()).ok === true, calls.length);

// 3b. two callers on the same part: the oldest cursor is sent so nobody misses rows
calls.length = 0;
reply = () => ({ status: 200, body: { ok: true, now: 9, results: { live: { status: 200, body: { ok: true, rows: [] } } } } });
await Promise.all([
  sandbox.window.fetch('/api/live?since=500', { cache: 'no-store' }),
  sandbox.window.fetch('/api/live?since=200', { cache: 'no-store' })
]);
check('oldest live cursor is the one sent', calls.length === 1 && /live_since=200/.test(calls[0].url), calls.map(c => c.url));

// 3c. if any caller wants the full list, the cursor is dropped for everyone
calls.length = 0;
await Promise.all([
  sandbox.window.fetch('/api/live?since=900', { cache: 'no-store' }),
  sandbox.window.fetch('/api/live', { cache: 'no-store' })
]);
check('full-list caller drops the cursor for everyone', calls.length === 1 && !/live_since/.test(calls[0].url), calls.map(c => c.url));

// 3d. a part left out of the batch falls back to its own URL and still resolves (v3.62: Admin panel hang)
calls.length = 0;
reply = (url) => String(url).indexOf('/api/poll') === 0
  ? { status: 200, body: { ok: true, now: 12, results: { testers: { status: 200, body: { ok: true, testers: [] } } } } }
  : { status: 200, body: { ok: true, owners: ['PIZZABOT_123'] } };
const leftOut = await Promise.all([
  sandbox.window.fetch('/api/testers', { cache: 'no-store' }),
  sandbox.window.fetch('/api/owners', { cache: 'no-store' })
]);
check('a part left out of the batch still resolves', (await leftOut[0].json()).ok === true && (await leftOut[1].json()).owners[0] === 'PIZZABOT_123', calls.map(c => c.url));
check('the left-out part is fetched from its own URL', calls.length === 2 && calls[1].url === '/api/owners', calls.map(c => c.url));

// 4. a write goes straight to the network and clears the read cache
calls.length = 0;
reply = () => ({ status: 200, body: { ok: true } });
await sandbox.window.fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
check('POST is not batched', calls.length === 1 && calls[0].url === '/api/chat' && calls[0].init.method === 'POST', calls.map(c => c.url));

// 5. unknown paths and non-GET are untouched
calls.length = 0;
await sandbox.window.fetch('/api/wallet/sync', { method: 'POST', body: '{}' });
await sandbox.window.fetch('/api/avatar?id=1', { cache: 'force-cache' });
check('wallet and avatar calls pass through', calls.length === 2 && calls[0].url === '/api/wallet/sync', calls.map(c => c.url));

// 6. if the batch endpoint dies, each part falls back to its own URL
calls.length = 0;
reply = () => ({ status: 500, body: {} });
const fb = await sandbox.window.fetch('/api/market', { cache: 'no-store' });
const after = calls.map(c => c.url);
check('failed batch falls back to the real endpoint', after.length === 2 && after[0].indexOf('/api/poll') === 0 && after[1] === '/api/market', after);
check('fallback hands back the real answer', fb.status === 500, fb.status);

// 6b. rain polls go through the shared batch with the wallet token, and are not held in the slow cache
calls.length = 0;
reply = (url) => String(url).indexOf('/api/poll') === 0
  ? { status: 200, body: { ok: true, now: 13, results: { rain: { status: 200, body: { ok: true, rain: null } } } } }
  : { status: 200, body: { ok: true } };
const rainRes = await sandbox.window.fetch('/api/rain', { headers: { Authorization: 'Bearer abc' }, cache: 'no-store' });
check('rain poll goes through the shared batch', calls.length === 1 && /parts=rain/.test(calls[0].url) && calls[0].init.headers.Authorization === 'Bearer abc', calls.map(c => ({ url: c.url, auth: c.init.headers && c.init.headers.Authorization })));
check('rain answer comes back from the batch', (await rainRes.json()).rain === null, await rainRes.json());

// 7. a rate limited batch (1027) rejects instead of hammering the Worker
calls.length = 0;
reply = () => ({ status: 429, body: {} });
let rejected = false;
try { await sandbox.window.fetch('/api/giveaways', { cache: 'no-store' }); } catch (e) { rejected = true; }
check('429 rejects the caller and stops polling', rejected, { calls: calls.length, stats: api.stats() });
const stats = api.stats();
check('bus records that the site is resting', stats.dead === true, stats);

console.log(fails ? '\n' + fails + ' check(s) failed' : '\nall SiteBus checks passed');
process.exit(fails ? 1 : 0);
