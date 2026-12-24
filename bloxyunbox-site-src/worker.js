const SITE_VERSION = '2.89';
const BUILTIN_OWNERS = ['PIZZABOT_123'];
const OWNER_MAX = 100;
const CHAT_MAX_TEXT = 300;
const CHAT_HISTORY = 60;
const CHAT_POLL_LIMIT = 100;
const CHAT_KEEP = 300;
const CHAT_TIMEOUT_MINUTES = 2;
const CHAT_TIMEOUT_MS = CHAT_TIMEOUT_MINUTES * 60 * 1000;
let chatSchemaReady = false;
let sessionSecretCache = '';
const SESSION_META_KEY = 'session_secret';
const SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000; /* one year; every visit renews the session */
const VERIFY_PROXY = ''; /* paste your Roblox verify proxy URL here, e.g. 'https://rbx-proxy.yourname.workers.dev' */
const PIN_MAX = 160;
const GIVEAWAY_TITLE_MAX = 60;
const GIVEAWAY_HOURS_MIN = 1;
const GIVEAWAY_HOURS_MAX = 720;
const GIVEAWAY_LEVEL_MAX = 200;
const GIVEAWAY_VALUE_MAX = 1e15;
const GIVEAWAY_LIVE_MAX = 40;
const GIVEAWAY_HOST_LIVE_MAX = 3;
const GIVEAWAY_ENTRY_MAX = 100000;
const GIVEAWAY_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const ENCODED = new TextEncoder();
const DECODED = new TextDecoder();
const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};

function json(data, status = 200, extraHeaders = null) {
  const headers = extraHeaders ? { ...JSON_HEADERS, ...extraHeaders } : JSON_HEADERS;
  return new Response(JSON.stringify(data), { status, headers });
}

function originOk(request, url) {
  const origin = request.headers.get('Origin');
  return !origin || origin === url.origin;
}

/* ---- Database layer: Turso (SQL over HTTP) with a one-time copy from D1 ---- */
const SCHEMA_SITE_META = 'CREATE TABLE IF NOT EXISTS site_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)';
const SCHEMA_OWNERS = 'CREATE TABLE IF NOT EXISTS owners (name TEXT PRIMARY KEY COLLATE NOCASE, added_at INTEGER NOT NULL)';
const SCHEMA_CHAT_MESSAGES = "CREATE TABLE IF NOT EXISTS chat_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, author TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, lv INTEGER NOT NULL DEFAULT 1, avatar TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, reply_id TEXT NOT NULL DEFAULT '', reply_name TEXT NOT NULL DEFAULT '', reply_text TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)";
const SCHEMA_CHAT_TIMEOUTS = 'CREATE TABLE IF NOT EXISTS chat_timeouts (timeout_key TEXT PRIMARY KEY, ends_at INTEGER NOT NULL, created_at INTEGER NOT NULL)';
const SCHEMA_SITE_PIN = "CREATE TABLE IF NOT EXISTS site_pin (id INTEGER PRIMARY KEY CHECK (id = 1), text TEXT NOT NULL, at INTEGER NOT NULL, by TEXT NOT NULL DEFAULT '')";
const SCHEMA_GIVEAWAYS = "CREATE TABLE IF NOT EXISTS giveaways (id INTEGER PRIMARY KEY AUTOINCREMENT, host TEXT NOT NULL, title TEXT NOT NULL, value INTEGER NOT NULL DEFAULT 0, min_level INTEGER NOT NULL DEFAULT 1, ends_at INTEGER NOT NULL, created_at INTEGER NOT NULL, ended_at INTEGER)";
const SCHEMA_GIVEAWAY_ENTRIES = "CREATE TABLE IF NOT EXISTS giveaway_entries (giveaway_id INTEGER NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, PRIMARY KEY (giveaway_id, user_id))";
const SCHEMA_TESTMONEY = "CREATE TABLE IF NOT EXISTS test_money (name TEXT PRIMARY KEY COLLATE NOCASE, amount INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL DEFAULT '', rev INTEGER NOT NULL DEFAULT 0)";
const TURSO_SCHEMA = [SCHEMA_SITE_META, SCHEMA_OWNERS, SCHEMA_CHAT_MESSAGES, SCHEMA_CHAT_TIMEOUTS, SCHEMA_SITE_PIN, SCHEMA_GIVEAWAYS, SCHEMA_GIVEAWAY_ENTRIES, SCHEMA_TESTMONEY];
let metaSchemaReady = false, ownersSchemaReady = false, pinSchemaReady = false, giveawaysSchemaReady = false, testmoneySchemaReady = false;
function markSchemasReady() { metaSchemaReady = true; ownersSchemaReady = true; chatSchemaReady = true; pinSchemaReady = true; giveawaysSchemaReady = true; testmoneySchemaReady = true; }
const MIGRATE_TABLES = ['site_meta', 'owners', 'chat_messages', 'chat_timeouts', 'site_pin', 'giveaways', 'giveaway_entries', 'test_money'];
const D1_MIGRATED_KEY = 'd1_migrated_at';
const migrationJobs = new Map();

function tursoValue(value) {
  if (value === null || value === undefined) return { type: 'null' };
  if (typeof value === 'boolean') return { type: 'integer', value: value ? '1' : '0' };
  if (typeof value === 'bigint') return { type: 'integer', value: value.toString() };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { type: 'null' };
    if (Number.isInteger(value)) return { type: 'integer', value: String(value) };
    return { type: 'float', value: value };
  }
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
    const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return { type: 'blob', base64: btoa(bin) };
  }
  return { type: 'text', value: String(value) };
}

function tursoDecodeValue(value) {
  const type = value && value.type;
  if (type === 'null' || !value) return null;
  if (type === 'integer') {
    const n = Number(value.value);
    return Number.isSafeInteger(n) ? n : String(value.value);
  }
  if (type === 'float') return Number(value.value);
  if (type === 'text') return value.value == null ? '' : String(value.value);
  if (type === 'blob') {
    try {
      const bin = atob(String(value.base64 || ''));
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    } catch (error) {
      return null;
    }
  }
  return value.value === undefined ? null : value.value;
}

function tursoEndpoint(rawUrl) {
  let url = String(rawUrl || '').trim();
  if (!url) return '';
  url = url.replace(/^libsql:\/\//i, 'https://').replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://');
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  url = url.replace(/\/+$/, '');
  if (!/\/v2\/pipeline$/i.test(url)) url += '/v2/pipeline';
  return url;
}

function tursoErrorDetail(data) {
  if (!data) return '';
  let err = data.error !== undefined ? data.error : data.message;
  if (err && typeof err === 'object') err = err.message || err.error || '';
  return typeof err === 'string' ? err.slice(0, 200) : '';
}

/* Send one HTTP request with several statements; returns decoded results in order. */
async function tursoSend(endpoint, token, statements) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const requests = statements.map(function (s) {
    const stmt = { sql: String(s.sql), want_rows: s.wantRows !== false };
    if (Array.isArray(s.args) && s.args.length) stmt.args = s.args.map(tursoValue);
    return { type: 'execute', stmt: stmt };
  });
  requests.push({ type: 'close' });
  let response;
  try {
    response = await fetch(endpoint, { method: 'POST', headers: headers, body: JSON.stringify({ requests: requests }) });
  } catch (error) {
    console.error('Turso network error');
    throw new Error('turso_network_error');
  }
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (error) {}
  if (!response.ok) {
    const detail = tursoErrorDetail(data);
    console.error('Turso HTTP ' + response.status + (detail ? ': ' + detail : ''));
    throw new Error('turso_http_' + response.status + (detail ? ': ' + detail : ''));
  }
  const list = data && Array.isArray(data.results) ? data.results : [];
  const out = [];
  for (let i = 0; i < statements.length; i++) {
    const item = list[i];
    if (!item) throw new Error('turso_empty_response');
    if (item.type === 'error') {
      const message = String((item.error && item.error.message) || 'query failed').slice(0, 200);
      console.error('Turso query error: ' + message);
      throw new Error('turso_error: ' + message);
    }
    const exec = item.response && item.response.type === 'execute' ? item.response.result : null;
    if (!exec) throw new Error('turso_bad_response');
    const cols = Array.isArray(exec.cols) ? exec.cols.map(function (c) { return (c && c.name) || ''; }) : [];
    const rows = (Array.isArray(exec.rows) ? exec.rows : []).map(function (row) {
      const obj = {};
      cols.forEach(function (name, idx) { obj[name] = tursoDecodeValue(Array.isArray(row) ? row[idx] : null); });
      return obj;
    });
    const rawId = exec.last_insert_rowid;
    out.push({
      rows: rows,
      changes: Number(exec.affected_row_count) || 0,
      lastRowId: rawId === null || rawId === undefined || rawId === '' ? 0 : Number(rawId) || 0,
    });
  }
  return out;
}

/* Small D1-style wrapper around the Turso HTTP pipeline API. */
function createTursoDb(endpoint, token, beforeQuery) {
  async function execute(sql, args, wantRows) {
    if (beforeQuery) await beforeQuery();
    const results = await tursoSend(endpoint, token, [{ sql: sql, args: args, wantRows: wantRows }]);
    return results[0];
  }
  function makeStatement(sql, args) {
    return {
      bind: function () { return makeStatement(sql, Array.prototype.slice.call(arguments)); },
      first: async function (column) {
        const result = await execute(sql, args, true);
        const row = result.rows.length ? result.rows[0] : null;
        if (row == null) return null;
        return column ? row[column] : row;
      },
      all: async function () {
        const result = await execute(sql, args, true);
        return { success: true, results: result.rows, meta: { changes: result.changes, last_row_id: result.lastRowId } };
      },
      run: async function () {
        const result = await execute(sql, args, false);
        return { success: true, meta: { changes: result.changes, last_row_id: result.lastRowId } };
      },
    };
  }
  return {
    __turso: true,
    prepare: function (sql) { return makeStatement(sql, []); },
    pipeline: async function (statements) {
      if (beforeQuery) await beforeQuery();
      return tursoSend(endpoint, token, statements);
    },
  };
}

/* Copy the old D1 tables into Turso once. Batched and safe to repeat (INSERT OR IGNORE). */
async function copyD1ToTurso(endpoint, token, d1) {
  const turso = createTursoDb(endpoint, token);
  const setup = await turso.pipeline(
    TURSO_SCHEMA.map(function (sql) { return { sql: sql, wantRows: false }; })
      .concat([{ sql: 'SELECT value FROM site_meta WHERE key = ?', args: [D1_MIGRATED_KEY], wantRows: true }])
  );
  const marker = setup[setup.length - 1];
  if (marker.rows.length && marker.rows[0].value) {
    markSchemasReady();
    return true;
  }
  for (const table of MIGRATE_TABLES) {
    const info = await d1.prepare('PRAGMA table_info(' + table + ')').all();
    const cols = (Array.isArray(info && info.results) ? info.results : [])
      .map(function (row) { return String((row && row.name) || ''); })
      .filter(function (name) { return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name); });
    if (!cols.length) continue;
    const columnSql = cols.map(function (c) { return '"' + c + '"'; }).join(', ');
    const data = await d1.prepare('SELECT ' + columnSql + ' FROM "' + table + '"').all();
    const rows = Array.isArray(data && data.results) ? data.results : [];
    const maxRows = Math.max(1, Math.floor(400 / Math.max(1, cols.length)));
    for (let start = 0; start < rows.length; start += maxRows) {
      const chunk = rows.slice(start, start + maxRows);
      const valuesSql = chunk.map(function () { return '(' + cols.map(function () { return '?'; }).join(', ') + ')'; }).join(', ');
      const insertSql = 'INSERT OR IGNORE INTO "' + table + '" (' + columnSql + ') VALUES ' + valuesSql;
      const args = [];
      chunk.forEach(function (row) {
        cols.forEach(function (c) { args.push(row && row[c] !== undefined ? row[c] : null); });
      });
      await turso.prepare(insertSql).bind.apply(null, args).run();
    }
  }
  await turso.prepare('INSERT INTO site_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(D1_MIGRATED_KEY, String(Date.now()))
    .run();
  markSchemasReady();
  return true;
}

function dbFor(env) {
  const rawUrl = String((env && (env.TURSO_DATABASE_URL || env.TURSO_URL)) || '').trim();
  const token = String((env && (env.TURSO_AUTH_TOKEN || env.TURSO_TOKEN)) || '').trim();
  const d1 = env && env.DB && !env.DB.__turso ? env.DB : null;
  if (!rawUrl) return d1;
  const endpoint = tursoEndpoint(rawUrl);
  if (!endpoint) return d1;
  if (!d1) return createTursoDb(endpoint, token);
  const jobKey = endpoint + '|d1';
  let job = migrationJobs.get(jobKey);
  if (!job) {
    job = { promise: null };
    migrationJobs.set(jobKey, job);
  }
  return createTursoDb(endpoint, token, async function () {
    if (!job.promise) {
      job.promise = copyD1ToTurso(endpoint, token, d1).then(function (ok) {
        if (!ok) throw new Error('d1_migration_incomplete');
      }).catch(function (error) {
        job.promise = null;
        throw error;
      });
    }
    await job.promise;
  });
}

function withDb(env) {
  let db = null;
  try {
    db = dbFor(env);
  } catch (error) {
    db = env && env.DB ? env.DB : null;
  }
  if (!db || db === (env && env.DB)) return env;
  return new Proxy(env, {
    get: function (target, prop) {
      if (prop === 'DB') return db;
      return target[prop];
    },
  });
}

function bytesToB64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlEncode(text) {
  return bytesToB64url(ENCODED.encode(String(text)));
}

function b64urlDecode(text) {
  const s = String(text || '').replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmacBytes(secret, data) {
  const key = await crypto.subtle.importKey('raw', ENCODED.encode(String(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, ENCODED.encode(String(data))));
}

async function hmacHex(secret, data) {
  const bytes = await hmacBytes(secret, data);
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

function safeEqual(a, b) {
  a = String(a);
  b = String(b);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function getSessionSecret(env) {
  if (typeof env.SESSION_SECRET === 'string' && env.SESSION_SECRET.length >= 16) return env.SESSION_SECRET;
  if (sessionSecretCache) return sessionSecretCache;
  if (!metaSchemaReady) {
    await env.DB.prepare(SCHEMA_SITE_META).run();
    metaSchemaReady = true;
  }
  let row = await env.DB.prepare('SELECT value FROM site_meta WHERE key = ?').bind(SESSION_META_KEY).first();
  if (!row || !row.value) {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    let secret = '';
    for (const b of bytes) secret += b.toString(16).padStart(2, '0');
    await env.DB.prepare('INSERT OR IGNORE INTO site_meta (key, value) VALUES (?, ?)').bind(SESSION_META_KEY, secret).run();
    row = await env.DB.prepare('SELECT value FROM site_meta WHERE key = ?').bind(SESSION_META_KEY).first();
  }
  sessionSecretCache = row && row.value ? String(row.value) : '';
  if (!sessionSecretCache) throw new Error('session_secret_unavailable');
  return sessionSecretCache;
}

async function createSession(env, id, name) {
  const secret = await getSessionSecret(env);
  const exp = Date.now() + SESSION_TTL_MS;
  const body = b64urlEncode(JSON.stringify({ id: String(id), name: String(name), exp }));
  const sig = bytesToB64url(await hmacBytes(secret, body));
  return { token: body + '.' + sig, exp };
}

async function readSession(env, request) {
  const header = request.headers.get('Authorization') || '';
  const match = /^Bearer\s+([^\s]+)$/i.exec(header.trim());
  if (!match) return null;
  const parts = match[1].split('.');
  if (parts.length !== 2) return null;
  /* A database or secret lookup failure must not look like a bad token (that would log players out). Let it bubble up so callers answer 503. */
  const secret = await getSessionSecret(env);
  try {
    const expect = bytesToB64url(await hmacBytes(secret, parts[0]));
    if (!safeEqual(parts[1], expect)) return null;
    const payload = JSON.parse(DECODED.decode(b64urlDecode(parts[0])));
    if (!payload || !payload.id || !payload.name) return null;
    if (!(Number(payload.exp) > Date.now())) return null;
    const name = cleanOwnerName(payload.name);
    if (!name) return null;
    return { id: String(payload.id), name };
  } catch (error) {
    return null;
  }
}

function cleanOwnerName(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32);
}

function isBuiltinOwner(name) {
  const key = String(name || '').toLowerCase();
  return BUILTIN_OWNERS.some((owner) => owner.toLowerCase() === key);
}

function cleanChatId(value) {
  const id = String(value == null ? '' : value).trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : '';
}

function cleanChatText(value, max) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function cleanChatAvatar(value) {
  const url = String(value == null ? '' : value).trim();
  if (!url || url.length > 500) return '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return '';
    const host = parsed.hostname.toLowerCase();
    const allowed = host === 'rbxcdn.com' || host.endsWith('.rbxcdn.com') || host === 'roblox.com' || host.endsWith('.roblox.com');
    return allowed ? parsed.href : '';
  } catch (error) {
    return '';
  }
}

// Cuss words and slurs. The matcher tolerates capitals, accents, repeated letters,
// leetspeak, common separators (f.u.c.k, f u c k) and * for a vowel (f*ck, sh*t).
const CUSS_WORDS = [
  'ass', 'asshole', 'stfu', 'wtf', 'omfg', 'assholes', 'asshat', 'asshats', 'asswipe', 'asswipes', 'assclown', 'assclowns',
  'dumbass', 'dumbasses', 'jackass', 'jackasses', 'smartass', 'smartasses', 'fatass', 'fatasses', 'hardass', 'badass', 'badasses',
  'bastard', 'bastards',
  'bitch', 'bitched', 'bitches', 'bitchy', 'bitching', 'bitchass', 'bitchface', 'bitchfaces', 'sonofabitch',
  'bollock', 'bollocks', 'bollocking',
  'boob', 'boobs', 'boobies',
  'bugger', 'buggers', 'buggered', 'buggering',
  'cock', 'cocks', 'cockhead', 'cockheads', 'cocksucker', 'cocksuckers',
  'crap', 'crappy', 'crapping', 'crapped',
  'cunt', 'cunts', 'cuntface', 'cunty',
  'damn', 'damned', 'damning', 'dammit', 'damnit', 'goddamn', 'goddamned', 'goddammit', 'goddamnit', 'damnation',
  'dick', 'dicks', 'dickhead', 'dickheads', 'dickwad', 'dickwads', 'dickface', 'dickish',
  'douche', 'douches', 'douchebag', 'douchebags', 'douchey',
  'fuck', 'fucks', 'fucked', 'fucker', 'fuckers', 'fucking', 'fuckin', 'fuckboy', 'fuckboys', 'fuckface', 'fuckhead', 'fuckheads', 'fuckwit', 'fuckwits', 'fucktard', 'fucktards', 'fuckup', 'fuckups', 'fuckwad', 'fuckwads', 'fuckyou', 'fuckoff', 'fuckme',
  'motherfuck', 'motherfucks', 'motherfucker', 'motherfuckers', 'motherfucking', 'clusterfuck', 'clusterfucks', 'mindfuck', 'mindfucks',
  'hell', 'hellish',
  'piss', 'pisses', 'pissed', 'pissing', 'pisshead', 'pissheads',
  'prick', 'pricks', 'prickhead',
  'pussy', 'pussies',
  'shit', 'shits', 'shitty', 'shitting', 'shitted', 'shithead', 'shitheads', 'shitface', 'shitbag', 'shitbags', 'shitstorm', 'shitstorms', 'shitstain', 'shitstains', 'shitload', 'shitloads', 'bullshit', 'bullshits', 'bullshitting', 'bullshitted', 'bullshitter', 'bullshitters', 'horseshit', 'batshit', 'dipshit', 'dipshits',
  'slut', 'sluts', 'slutty', 'slutting',
  'thot', 'thots',
  'tits', 'titties',
  'tosser', 'tossers',
  'twat', 'twats',
  'wank', 'wanks', 'wanked', 'wanking', 'wanker', 'wankers',
  'whore', 'whores', 'whored', 'whoring',
  'arse', 'arsehole', 'arseholes',
  // Slurs
  'beaner', 'beaners', 'chink', 'chinks', 'coon', 'coons', 'dyke', 'dykes',
  'fag', 'fags', 'faggot', 'faggots', 'fagot', 'fagots', 'gook', 'gooks', 'hebe', 'hebes',
  'honky', 'honkies', 'kike', 'kikes', 'nigga', 'niggas', 'nigger', 'niggers', 'niglet', 'niglets',
  'paki', 'pakis', 'raghead', 'ragheads', 'spic', 'spics', 'spick', 'spicks', 'towelhead', 'towelheads',
  'tranny', 'trannies', 'wetback', 'wetbacks', 'wop', 'wops', 'dago', 'dagos', 'shemale', 'shemales', 'lesbo', 'lesbos',
  'mongoloid', 'mongoloids', 'retard', 'retards', 'retarded', 'spastic', 'spastics', 'spaz', 'spazz', 'spazzed', 'spazzing',
];
const CUSS_LEET_MAP = { a: 'a4@', b: 'b8', c: 'c', e: 'e3', g: 'g69', i: 'i1!|', l: 'l1', o: 'o0', s: 's5$', t: 't7+', z: 'z2' };
const CUSS_LEET_SYMBOL_MAP = { '@': 'a', $: 's', '!': 'i', '|': 'i', '+': 't' };
const CUSS_VOWELS = new Set(['a', 'e', 'i', 'o', 'u']);
function cussLetterPattern(ch) {
  const set = CUSS_LEET_MAP[ch] || ch;
  const cls = set.replace(/[\\\]\-\^]/g, '\\$&');
  if (CUSS_VOWELS.has(ch)) return '(?:[' + cls + ']+|[*]+)';
  return '[' + cls + ']+';
}
function cussWordPattern(word) {
  let out = '';
  for (let i = 0; i < word.length; i++) out += cussLetterPattern(word[i]);
  return out;
}
const CUSS_WORD_PATTERNS = CUSS_WORDS.slice().sort((a, b) => b.length - a.length).map(cussWordPattern);
// Allow "asses" without matching "assess" (the final s must not be repeated).
CUSS_WORD_PATTERNS.push(cussWordPattern('ass') + '(?:' + cussLetterPattern('e') + '[s5$])?');
// Common star censor forms where more than one letter is replaced: f**k, f**king, d**k.
CUSS_WORD_PATTERNS.push(
  cussLetterPattern('f') + '[*]+' + cussLetterPattern('k') +
    '(?:' + cussWordPattern('ing') + '|' + cussWordPattern('ers') + '|' + cussWordPattern('er') + '|' + cussWordPattern('ed') + '|' + cussWordPattern('s') + ')?'
);
CUSS_WORD_PATTERNS.push(
  cussLetterPattern('d') + '[*]+' + cussLetterPattern('k') +
    '(?:' + cussWordPattern('heads') + '|' + cussWordPattern('head') + '|' + cussWordPattern('s') + ')?'
);
const CUSS_RE = new RegExp(
  '(?<![a-z0-9])(?:' + CUSS_WORD_PATTERNS.join('|') + ')(?![a-z0-9])',
  'iu'
);
function normalizeCussText(text) {
  return String(text == null ? '' : text)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
    .toLowerCase();
}
function cussRunMatch(norm) {
  // Spaced or symbol-separated letters: "f u c k", "f.u.c.k", "f+u+c+k", "f|u|c|k".
  // Join runs of single letters and test the whole run, so "h e l l o" becomes
  // "hello" and "c l a s s" becomes "class", which stay safe.
  const tokens = norm.match(/[a-z0-9]+/g);
  if (!tokens) return false;
  let run = '';
  for (let i = 0; i <= tokens.length; i++) {
    const tok = tokens[i];
    if (tok && tok.length === 1) { run += tok; continue; }
    if (run.length >= 2) {
      let r = run;
      for (let k = 0; k < 3 && r.length >= 2; k++) {
        if (CUSS_RE.test(r)) return true;
        if (r[0] !== 'a' && r[0] !== 'i' && r[0] !== 'u') break;
        r = r.slice(1);
      }
    }
    run = '';
  }
  return false;
}
function containsCussWord(text) {
  const norm = normalizeCussText(text);
  if (CUSS_RE.test(norm)) return true;
  if (cussRunMatch(norm)) return true;
  const mapped = norm.replace(/[@$!|+]/g, (ch) => CUSS_LEET_SYMBOL_MAP[ch] || ch);
  return mapped !== norm && cussRunMatch(mapped);
}

function chatTimeoutKeys(author, name) {
  const keys = [];
  if (author) keys.push('a:' + author);
  const nm = cleanOwnerName(name).toLowerCase();
  if (nm && nm !== 'guest') keys.push('n:' + nm);
  return keys;
}
async function chatTimeoutFor(env, author, name, now) {
  const keys = chatTimeoutKeys(author, name);
  if (!keys.length) return null;
  const marks = keys.map(() => '?').join(',');
  const row = await env.DB.prepare(
    'SELECT MAX(ends_at) AS ends_at FROM chat_timeouts WHERE timeout_key IN (' + marks + ') AND ends_at > ?'
  )
    .bind(...keys, now)
    .first();
  const until = Number(row && row.ends_at) || 0;
  if (until <= now) return null;
  return { until, remaining: until - now };
}
async function applyChatTimeout(env, author, name, now) {
  const until = now + CHAT_TIMEOUT_MS;
  const keys = chatTimeoutKeys(author, name);
  for (const key of keys) {
    await env.DB.prepare(
      'INSERT INTO chat_timeouts (timeout_key, ends_at, created_at) VALUES (?, ?, ?) ON CONFLICT(timeout_key) DO UPDATE SET ends_at = excluded.ends_at, created_at = excluded.created_at'
    )
      .bind(key, until, now)
      .run();
  }
  await env.DB.prepare('DELETE FROM chat_timeouts WHERE ends_at <= ?').bind(now).run();
  return { until, remaining: CHAT_TIMEOUT_MS, minutes: CHAT_TIMEOUT_MINUTES };
}
function chatTimeoutResponse(timeout) {
  const left = Math.max(1000, Number(timeout && timeout.remaining) || 0);
  const mins = Math.max(1, Math.ceil(left / 60000));
  return json(
    {
      ok: false,
      error: 'chat_timeout',
      message: 'You are timed out from chat for ' + mins + ' more minute' + (mins === 1 ? '' : 's') + '.',
      timeout: { until: Number(timeout && timeout.until) || Date.now() + left, remaining: left, minutes: CHAT_TIMEOUT_MINUTES },
    },
    403,
    { 'Retry-After': String(Math.max(1, Math.ceil(left / 1000))) }
  );
}

async function ensureSchema(env) {
  if (ownersSchemaReady) return;
  await env.DB.prepare(SCHEMA_OWNERS).run();
  ownersSchemaReady = true;
}

async function ownersPayload(env) {
  await ensureSchema(env);
  const result = await env.DB.prepare(
    'SELECT name, added_at FROM owners ORDER BY added_at ASC, name COLLATE NOCASE ASC LIMIT 100'
  ).all();
  const rows = Array.isArray(result.results) ? result.results : [];
  const custom = rows
    .map((row) => ({ name: cleanOwnerName(row.name), at: Number(row.added_at) || 0 }))
    .filter((row) => row.name && !isBuiltinOwner(row.name));
  return {
    ok: true,
    shared: true,
    owners: [
      ...BUILTIN_OWNERS.map((name) => ({ name, at: 0, builtin: true })),
      ...custom,
    ],
  };
}

async function handleOwners(request, env, url) {
  if (!env.DB) {
    return json({ ok: false, error: 'owners_unavailable', message: 'The shared owner list is not available.' }, 503);
  }
  try {
    if (request.method === 'GET') {
      return json(await ownersPayload(env));
    }
    if (request.method !== 'POST') {
      return json({ ok: false, error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
    }
    if (!originOk(request, url)) {
      return json({ ok: false, error: 'forbidden_origin', message: 'Owner changes must come from the site.' }, 403);
    }
    const session = await readSession(env, request);
    if (!session) {
      return json({ ok: false, error: 'verify_required', message: 'Verify your Roblox account as an owner before changing owners.' }, 401);
    }
    let body;
    try {
      body = await request.json();
    } catch (error) {
      return json({ ok: false, error: 'bad_request', message: 'Invalid request.' }, 400);
    }
    const actor = session.name;
    const action = String((body && body.action) || '');
    const name = cleanOwnerName(body && body.name);
    const current = await ownersPayload(env);
    const isOwnerActor = !!actor && current.owners.some((owner) => owner.name.toLowerCase() === actor.toLowerCase());
    if (!isOwnerActor) {
      return json({ ok: false, error: 'owner_only', message: 'Only verified owners can change the owner list.' }, 403);
    }
    if (action === 'add') {
      if (!name) {
        return json({ ok: false, error: 'bad_name', message: 'Type a player name first.' }, 400);
      }
      if (current.owners.some((owner) => owner.name.toLowerCase() === name.toLowerCase())) {
        return json({ ok: false, error: 'already_owner', message: name + ' already has the OWNER role.' }, 400);
      }
      if (current.owners.length >= OWNER_MAX) {
        return json({ ok: false, error: 'owner_limit', message: 'The owner list is full.' }, 400);
      }
      await env.DB.prepare('INSERT OR IGNORE INTO owners (name, added_at) VALUES (?, ?)')
        .bind(name, Date.now())
        .run();
      return json(await ownersPayload(env));
    }
    if (action === 'remove') {
      if (!name) {
        return json({ ok: false, error: 'bad_name', message: 'Type a player name first.' }, 400);
      }
      if (isBuiltinOwner(name)) {
        return json({ ok: false, error: 'builtin_owner', message: 'The site owner role cannot be removed.' }, 400);
      }
      const target = current.owners.find(
        (owner) => !owner.builtin && owner.name.toLowerCase() === name.toLowerCase()
      );
      if (!target) {
        return json({ ok: false, error: 'not_owner', message: 'That player is not an owner.' }, 400);
      }
      await env.DB.prepare('DELETE FROM owners WHERE lower(name) = lower(?)').bind(target.name).run();
      return json(await ownersPayload(env));
    }
    return json({ ok: false, error: 'bad_action', message: 'Unknown owner action.' }, 400);
  } catch (error) {
    return json({ ok: false, error: 'owners_unavailable', message: 'The shared owner list is not available.' }, 503);
  }
}

async function ensureChatSchema(env) {
  if (chatSchemaReady) return;
  await env.DB.prepare(SCHEMA_CHAT_MESSAGES).run();
  await env.DB.prepare(SCHEMA_CHAT_TIMEOUTS).run();
  chatSchemaReady = true;
}

async function chatTagFor(secret, author) {
  return (await hmacHex(secret, 'tag:' + String(author || ''))).slice(0, 16);
}

async function guestAuthorKey(request, secret) {
  const ip = cleanOwnerName(request.headers.get('CF-Connecting-IP') || '').slice(0, 64) || 'unknown';
  return 'g:' + (await hmacHex(secret, 'guest:' + ip)).slice(0, 24);
}

async function chatIdentity(request, env, secret) {
  const session = await readSession(env, request);
  if (session) return { verified: true, id: session.id, name: session.name, author: 'r:' + session.id };
  return { verified: false, id: '', name: 'Guest', author: await guestAuthorKey(request, secret) };
}

async function chatOut(row, secret) {
  const replyId = cleanChatId(row.reply_id);
  const author = String(row.author == null ? '' : row.author).slice(0, 120);
  return {
    id: String(row.id),
    tag: author ? await chatTagFor(secret, author) : '',
    name: cleanOwnerName(row.name) || 'Guest',
    lv: Math.max(1, Math.min(200, Math.floor(Number(row.lv) || 1))),
    avatar: cleanChatAvatar(row.avatar),
    text: String(row.text == null ? '' : row.text),
    ts: Number(row.created_at) || 0,
    reply: replyId
      ? {
          id: replyId,
          name: cleanOwnerName(row.reply_name),
          text: cleanChatText(row.reply_text, 80),
        }
      : null,
  };
}

async function handleChat(request, env, url) {
  if (!env.DB) {
    return json({ ok: false, error: 'chat_unavailable', message: 'Chat is not available right now.' }, 503);
  }
  try {
    await ensureChatSchema(env);
    if (request.method === 'GET') {
      const hasAfter = url.searchParams.has('after');
      const after = Math.max(0, Math.floor(Number(url.searchParams.get('after')) || 0));
      const result = hasAfter
        ? await env.DB.prepare('SELECT * FROM chat_messages WHERE id > ? ORDER BY id ASC LIMIT ?')
            .bind(after, CHAT_POLL_LIMIT)
            .all()
        : await env.DB.prepare('SELECT * FROM (SELECT * FROM chat_messages ORDER BY id DESC LIMIT ?) ORDER BY id ASC')
            .bind(CHAT_HISTORY)
            .all();
      const rows = Array.isArray(result.results) ? result.results : [];
      const secret = await getSessionSecret(env);
      const identity = await chatIdentity(request, env, secret);
      const messages = [];
      for (const row of rows) messages.push(await chatOut(row, secret));
      const last = messages.length ? Number(messages[messages.length - 1].id) : after;
      const timeout = await chatTimeoutFor(env, identity.author, identity.name, Date.now());
      const viewerTag = await chatTagFor(secret, identity.author);
      return json({ ok: true, shared: true, messages, last, timeout, viewerTag });
    }
    if (request.method !== 'POST') {
      return json({ ok: false, error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
    }
    if (!originOk(request, url)) {
      return json({ ok: false, error: 'forbidden_origin', message: 'Messages must come from the site.' }, 403);
    }
    let body;
    try {
      body = await request.json();
    } catch (error) {
      return json({ ok: false, error: 'bad_request', message: 'Invalid request.' }, 400);
    }
    const secret = await getSessionSecret(env);
    const identity = await chatIdentity(request, env, secret);
    const author = identity.author;
    const name = identity.name;
    const lv = identity.verified ? Math.max(1, Math.min(200, Math.floor(Number(body && body.lv) || 1))) : 1;
    const avatar = identity.verified ? cleanChatAvatar(body && body.avatar) : '';
    const text = cleanChatText(body && body.text, CHAT_MAX_TEXT + 1);
    if (!text) {
      return json({ ok: false, error: 'empty_message', message: 'Type a message first.' }, 400);
    }
    if (text.length > CHAT_MAX_TEXT) {
      return json({ ok: false, error: 'message_too_long', message: 'Messages can be up to 300 characters.' }, 400);
    }
    if (!author) {
      return json({ ok: false, error: 'bad_author', message: 'Reload the page and try again.' }, 400);
    }
    const now = Date.now();
    const activeTimeout = await chatTimeoutFor(env, author, name, now);
    if (activeTimeout) {
      return chatTimeoutResponse(activeTimeout);
    }
    if (containsCussWord(text)) {
      const timeout = await applyChatTimeout(env, author, name, now);
      return json(
        {
          ok: false,
          error: 'chat_timeout',
          message: 'Cuss words are not allowed. You are timed out from chat for ' + CHAT_TIMEOUT_MINUTES + ' minutes.',
          timeout,
        },
        403,
        { 'Retry-After': String(CHAT_TIMEOUT_MINUTES * 60) }
      );
    }
    const recent = await env.DB.prepare('SELECT created_at FROM chat_messages WHERE author = ? ORDER BY id DESC LIMIT 1')
      .bind(author)
      .first();
    if (recent && now - (Number(recent.created_at) || 0) < 1200) {
      return json({ ok: false, error: 'rate_limited', message: 'You are sending messages too fast. Wait a moment.' }, 429);
    }
    let replyId = '';
    let replyName = '';
    let replyText = '';
    const reply = body && body.reply;
    if (reply && typeof reply === 'object') {
      const wanted = cleanChatId(reply.id);
      if (/^\d+$/.test(wanted)) {
        const target = await env.DB.prepare('SELECT id, name, text FROM chat_messages WHERE id = ?')
          .bind(Number(wanted))
          .first();
        if (target) {
          replyId = String(target.id);
          replyName = cleanOwnerName(target.name);
          replyText = cleanChatText(target.text, 80);
        }
      }
    }
    const inserted = await env.DB.prepare(
      'INSERT INTO chat_messages (author, name, lv, avatar, text, reply_id, reply_name, reply_text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(author, name, lv, avatar, text, replyId, replyName, replyText, now)
      .run();
    const id = Number(inserted && inserted.meta && inserted.meta.last_row_id);
    if (!id) throw new Error('chat_insert_failed');
    await env.DB.prepare(
      'DELETE FROM chat_messages WHERE id NOT IN (SELECT id FROM chat_messages ORDER BY id DESC LIMIT ?)'
    )
      .bind(CHAT_KEEP)
      .run();
    const message = await chatOut({ id, author, name, lv, avatar, text, reply_id: replyId, reply_name: replyName, reply_text: replyText, created_at: now }, secret);
    const viewerTag = await chatTagFor(secret, author);
    return json({ ok: true, shared: true, message, viewerTag });
  } catch (error) {
    return json({ ok: false, error: 'chat_unavailable', message: 'Chat is not available right now.' }, 503);
  }
}

async function handleRbxStart(request, env, url) {
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
  if (!originOk(request, url)) return json({ ok: false, error: 'forbidden_origin', message: 'Verification must come from the site.' }, 403);
  let body;
  try {
    body = await request.json();
  } catch (error) {
    return json({ ok: false, error: 'bad_request', message: 'Invalid request.' }, 400);
  }
  const id = String((body && body.id) == null ? '' : body.id).trim();
  if (!/^\d{1,20}$/.test(id)) return json({ ok: false, error: 'bad_id', message: 'Invalid Roblox account.' }, 400);
  try {
    const r = await fetch(VERIFY_PROXY + '/start?id=' + encodeURIComponent(id), { cache: 'no-store' });
    const d = await r.json().catch(function () { return {}; });
    if (d && d.error === 'already_member') {
      return json({ ok: false, error: 'already_member', message: 'That account is already in our group. Leave the group on Roblox, then try again.' }, 400);
    }
    if (!r.ok || !d || !d.ticket) {
      return json({ ok: false, error: 'roblox_unreachable', message: 'Could not reach Roblox verification. Try again in a moment.' }, 502);
    }
    return json({ ok: true, ticket: String(d.ticket) });
  } catch (error) {
    return json({ ok: false, error: 'roblox_unreachable', message: 'Could not reach Roblox verification. Try again in a moment.' }, 502);
  }
}

async function handleRbxFinish(request, env, url) {
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
  if (!originOk(request, url)) return json({ ok: false, error: 'forbidden_origin', message: 'Verification must come from the site.' }, 403);
  if (!env.DB) return json({ ok: false, error: 'verify_unavailable', message: 'Verification is not available right now.' }, 503);
  let body;
  try {
    body = await request.json();
  } catch (error) {
    return json({ ok: false, error: 'bad_request', message: 'Invalid request.' }, 400);
  }
  const ticket = String((body && body.ticket) == null ? '' : body.ticket).trim();
  if (!ticket || ticket.length > 2048 || !/^[A-Za-z0-9._-]+$/.test(ticket)) {
    return json({ ok: false, error: 'ticket_expired', message: 'This attempt expired. Press "Use a different username", enter your name again and retry.' }, 400);
  }
  try {
    const r = await fetch(VERIFY_PROXY + '/finish?ticket=' + encodeURIComponent(ticket), { cache: 'no-store' });
    const d = await r.json().catch(function () { return {}; });
    if (d && d.error === 'not_member') {
      return json({ ok: false, error: 'not_member', message: "We can't see you in the group yet. Make sure you pressed Join on this account (not just opened the page), wait a few seconds, then press Verify again." }, 403);
    }
    if (d && d.error === 'ticket_expired') {
      return json({ ok: false, error: 'ticket_expired', message: 'This attempt expired. Press "Use a different username", enter your name again and retry.' }, 400);
    }
    if (!r.ok || !d || !d.id || !d.name) {
      return json({ ok: false, error: 'roblox_unreachable', message: 'Could not check Roblox right now. Try again in a moment.' }, 502);
    }
    const name = cleanOwnerName(d.name);
    if (!name) return json({ ok: false, error: 'roblox_unreachable', message: 'Could not check Roblox right now. Try again in a moment.' }, 502);
    const session = await createSession(env, d.id, name);
    return json({ ok: true, id: String(d.id), name: name, token: session.token, exp: session.exp });
  } catch (error) {
    return json({ ok: false, error: 'verify_unavailable', message: 'Verification is not available right now. Try again in a moment.' }, 503);
  }
}

async function handleSession(request, env) {
  if (request.method !== 'GET') return json({ ok: false, error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
  if (!env.DB) return json({ ok: false, error: 'session_unavailable', message: 'Sessions are not available right now.' }, 503);
  try {
    const session = await readSession(env, request);
    if (!session) return json({ ok: false, error: 'bad_token', message: 'Verify your Roblox account again.' }, 401);
    /* Sliding session: every valid check hands back a fresh token, so saved verifications stay signed in. */
    let fresh = null;
    try {
      fresh = await createSession(env, session.id, session.name);
    } catch (error) {}
    if (!fresh) return json({ ok: true, id: session.id, name: session.name });
    return json({ ok: true, id: session.id, name: session.name, token: fresh.token, exp: fresh.exp });
  } catch (error) {
    return json({ ok: false, error: 'session_unavailable', message: 'Sessions are not available right now.' }, 503);
  }
}

async function pinPayload(env) {
  const row = await env.DB.prepare('SELECT text, at, by FROM site_pin WHERE id = 1').first();
  return row && row.text ? { text: String(row.text), at: Number(row.at) || 0, by: String(row.by || '') } : null;
}

async function handlePin(request, env, url) {
  if (!env.DB) return json({ ok: false, error: 'pin_unavailable', message: 'The pinned message is not available.' }, 503);
  try {
    if (!pinSchemaReady) {
      await env.DB.prepare(SCHEMA_SITE_PIN).run();
      pinSchemaReady = true;
    }
    if (request.method === 'GET') return json({ ok: true, shared: true, pin: await pinPayload(env) });
    if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
    if (!originOk(request, url)) return json({ ok: false, error: 'forbidden_origin', message: 'Pin changes must come from the site.' }, 403);
    const session = await readSession(env, request);
    if (!session) return json({ ok: false, error: 'verify_required', message: 'Verify your Roblox account as an owner before changing the pinned message.' }, 401);
    const current = await ownersPayload(env);
    const isOwner = current.owners.some(function (owner) { return owner.name.toLowerCase() === session.name.toLowerCase(); });
    if (!isOwner) return json({ ok: false, error: 'owner_only', message: 'Only verified owners can change the pinned message.' }, 403);
    let body;
    try {
      body = await request.json();
    } catch (error) {
      return json({ ok: false, error: 'bad_request', message: 'Invalid request.' }, 400);
    }
    const text = cleanChatText(body && body.text, PIN_MAX);
    if (!text) {
      await env.DB.prepare('DELETE FROM site_pin WHERE id = 1').run();
      return json({ ok: true, shared: true, pin: null });
    }
    const at = Date.now();
    await env.DB.prepare('INSERT INTO site_pin (id, text, at, by) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET text = excluded.text, at = excluded.at, by = excluded.by')
      .bind(text, at, session.name)
      .run();
    return json({ ok: true, shared: true, pin: { text: text, at: at, by: session.name } });
  } catch (error) {
    return json({ ok: false, error: 'pin_unavailable', message: 'The pinned message is not available.' }, 503);
  }
}

async function ensureGiveawaysSchema(env) {
  if (giveawaysSchemaReady) return;
  await env.DB.prepare(SCHEMA_GIVEAWAYS).run();
  await env.DB.prepare(SCHEMA_GIVEAWAY_ENTRIES).run();
  giveawaysSchemaReady = true;
}

async function giveawaysPayload(env, session) {
  await ensureGiveawaysSchema(env);
  const now = Date.now();
  const result = await env.DB.prepare(
    'SELECT id, host, title, value, min_level, ends_at, created_at FROM giveaways WHERE ended_at IS NULL AND ends_at > ? ORDER BY created_at DESC, id DESC LIMIT ?'
  ).bind(now, GIVEAWAY_LIVE_MAX).all();
  const rows = Array.isArray(result.results) ? result.results : [];
  const owners = await ownersPayload(env);
  const ownerSet = new Set(owners.owners.map(function (o) { return o.name.toLowerCase(); }));
  const counts = new Map();
  const joined = new Set();
  if (rows.length) {
    const ent = await env.DB.prepare(
      'SELECT e.giveaway_id AS gid, e.user_id AS uid FROM giveaway_entries e JOIN giveaways g ON g.id = e.giveaway_id WHERE g.ended_at IS NULL AND g.ends_at > ?'
    ).bind(now).all();
    const entries = Array.isArray(ent.results) ? ent.results : [];
    for (const e of entries) {
      const gid = Number(e && e.gid) || 0;
      counts.set(gid, (counts.get(gid) || 0) + 1);
      if (session && String(e && e.uid) === String(session.id)) joined.add(gid);
    }
  }
  const giveaways = rows.map(function (row) {
    const id = Number(row.id) || 0;
    return {
      id: id,
      title: String(row.title || ''),
      host: cleanOwnerName(row.host),
      role: ownerSet.has(String(row.host || '').toLowerCase()) ? 'owner' : 'host',
      value: Math.max(0, Math.floor(Number(row.value) || 0)),
      minLevel: Math.max(1, Math.min(GIVEAWAY_LEVEL_MAX, Math.floor(Number(row.min_level) || 1))),
      endsAt: Number(row.ends_at) || 0,
      createdAt: Number(row.created_at) || 0,
      entries: counts.get(id) || 0,
      joined: joined.has(id),
    };
  });
  let viewer = { verified: false, name: '', owner: false };
  if (session) {
    viewer = { verified: true, name: session.name, owner: ownerSet.has(session.name.toLowerCase()) };
  }
  return { ok: true, shared: true, now: now, giveaways: giveaways, viewer: viewer };
}

async function handleGiveaways(request, env, url) {
  if (!env.DB) return json({ ok: false, error: 'giveaways_unavailable', message: 'Giveaways are not available right now.' }, 503);
  try {
    await ensureGiveawaysSchema(env);
    if (request.method === 'GET') {
      const session = await readSession(env, request);
      return json(await giveawaysPayload(env, session));
    }
    if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
    if (!originOk(request, url)) return json({ ok: false, error: 'forbidden_origin', message: 'Giveaway changes must come from the site.' }, 403);
    const session = await readSession(env, request);
    if (!session) return json({ ok: false, error: 'verify_required', message: 'Verify your Roblox account before using giveaways.' }, 401);
    let body;
    try {
      body = await request.json();
    } catch (error) {
      return json({ ok: false, error: 'bad_request', message: 'Invalid request.' }, 400);
    }
    const action = String((body && body.action) || '');
    const owners = await ownersPayload(env);
    const isOwner = owners.owners.some(function (o) { return o.name.toLowerCase() === session.name.toLowerCase(); });
    const now = Date.now();
    if (action === 'create') {
      const title = cleanChatText(body && body.title, GIVEAWAY_TITLE_MAX + 1);
      if (!title) return json({ ok: false, error: 'bad_title', message: 'Type a prize name first.' }, 400);
      if (title.length > GIVEAWAY_TITLE_MAX) return json({ ok: false, error: 'title_too_long', message: 'Prize names can be up to 60 characters.' }, 400);
      let value = Math.floor(Number(body && body.value) || 0);
      if (!Number.isFinite(value) || value < 0) value = 0;
      value = Math.min(value, GIVEAWAY_VALUE_MAX);
      const hours = Math.floor(Number(body && body.hours) || 0);
      if (!Number.isFinite(hours) || hours < GIVEAWAY_HOURS_MIN || hours > GIVEAWAY_HOURS_MAX) {
        return json({ ok: false, error: 'bad_hours', message: 'Pick a time between 1 and 720 hours.' }, 400);
      }
      const minLevel = Math.max(1, Math.min(GIVEAWAY_LEVEL_MAX, Math.floor(Number(body && body.level) || 1)));
      if (!isOwner) {
        return json({ ok: false, error: 'role_required', message: 'Only owners can host giveaways. Ask an owner to add your Roblox name.' }, 403);
      }
      const live = await env.DB.prepare('SELECT COUNT(*) AS n FROM giveaways WHERE ended_at IS NULL AND ends_at > ?').bind(now).first();
      if (Number(live && live.n) >= GIVEAWAY_LIVE_MAX) {
        return json({ ok: false, error: 'giveaway_limit', message: 'There are too many live giveaways right now. Try again later.' }, 400);
      }
      const mine = await env.DB.prepare('SELECT COUNT(*) AS n FROM giveaways WHERE ended_at IS NULL AND ends_at > ? AND lower(host) = lower(?)').bind(now, session.name).first();
      if (Number(mine && mine.n) >= GIVEAWAY_HOST_LIVE_MAX) {
        return json({ ok: false, error: 'host_limit', message: 'You can host up to 3 live giveaways at once.' }, 400);
      }
      const endsAt = now + hours * 3600000;
      await env.DB.prepare('INSERT INTO giveaways (host, title, value, min_level, ends_at, created_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
        .bind(session.name, title, value, minLevel, endsAt, now)
        .run();
      try {
        await env.DB.prepare('DELETE FROM giveaway_entries WHERE giveaway_id IN (SELECT id FROM giveaways WHERE ends_at < ?)').bind(now - GIVEAWAY_KEEP_MS).run();
        await env.DB.prepare('DELETE FROM giveaways WHERE ends_at < ?').bind(now - GIVEAWAY_KEEP_MS).run();
      } catch (pruneError) {}
      const created = await giveawaysPayload(env, session);
      created.message = 'Giveaway is live on the Home banner!';
      return json(created);
    }
    const id = Math.floor(Number(body && body.id) || 0);
    const row = id > 0
      ? await env.DB.prepare('SELECT id, host, title, min_level, ends_at, ended_at FROM giveaways WHERE id = ?').bind(id).first()
      : null;
    if (action === 'join' || action === 'leave') {
      if (!row || Number(row.ended_at) || !(Number(row.ends_at) > now)) {
        return json({ ok: false, error: 'not_live', message: 'That giveaway has ended.' }, 400);
      }
      if (action === 'join') {
        const lv = Math.max(1, Math.min(GIVEAWAY_LEVEL_MAX, Math.floor(Number(body && body.lv) || 1)));
        const need = Math.max(1, Math.min(GIVEAWAY_LEVEL_MAX, Math.floor(Number(row.min_level) || 1)));
        if (lv < need) {
          return json({ ok: false, error: 'level_required', message: 'Level ' + need + '+ is required to enter this giveaway.' }, 400);
        }
        const existing = await env.DB.prepare('SELECT 1 AS x FROM giveaway_entries WHERE giveaway_id = ? AND user_id = ?').bind(id, session.id).first();
        if (!existing) {
          const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM giveaway_entries WHERE giveaway_id = ?').bind(id).first();
          if (Number(count && count.n) >= GIVEAWAY_ENTRY_MAX) {
            return json({ ok: false, error: 'entries_full', message: 'This giveaway has no more entry spots.' }, 400);
          }
          await env.DB.prepare('INSERT OR IGNORE INTO giveaway_entries (giveaway_id, user_id, name, created_at) VALUES (?, ?, ?, ?)')
            .bind(id, session.id, session.name, now)
            .run();
        }
        const joinedPayload = await giveawaysPayload(env, session);
        joinedPayload.message = existing ? 'You are already in this giveaway.' : 'You joined the giveaway!';
        return json(joinedPayload);
      }
      await env.DB.prepare('DELETE FROM giveaway_entries WHERE giveaway_id = ? AND user_id = ?').bind(id, session.id).run();
      const leftPayload = await giveawaysPayload(env, session);
      leftPayload.message = 'You left the giveaway.';
      return json(leftPayload);
    }
    if (action === 'end') {
      if (!row) return json({ ok: false, error: 'not_found', message: 'That giveaway was not found.' }, 400);
      const isHost = String(row.host || '').toLowerCase() === session.name.toLowerCase();
      if (!isHost && !isOwner) return json({ ok: false, error: 'host_only', message: 'Only the host or an owner can end this giveaway.' }, 403);
      if (!Number(row.ended_at)) {
        await env.DB.prepare('UPDATE giveaways SET ended_at = ? WHERE id = ? AND ended_at IS NULL').bind(now, id).run();
        await env.DB.prepare('DELETE FROM giveaway_entries WHERE giveaway_id = ?').bind(id).run();
      }
      const endedPayload = await giveawaysPayload(env, session);
      endedPayload.message = 'Giveaway ended.';
      return json(endedPayload);
    }
    return json({ ok: false, error: 'bad_action', message: 'Unknown giveaway action.' }, 400);
  } catch (error) {
    return json({ ok: false, error: 'giveaways_unavailable', message: 'Giveaways are not available right now.' }, 503);
  }
}

async function serveAsset(request, env) {
  const response = await env.ASSETS.fetch(request);
  const contentType = String(response.headers.get('Content-Type') || '').toLowerCase();
  if (!contentType.includes('text/html')) return response;
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-cache, must-revalidate');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/* ---- Test money: owner-given gems that cannot be withdrawn until the owner removes them ---- */
const TESTMONEY_MAX = 1e15;
const TESTMONEY_NAME_RE = /^[A-Za-z0-9_]{3,20}$/;

async function ensureTestMoneySchema(env) {
  if (testmoneySchemaReady) return;
  await env.DB.prepare(SCHEMA_TESTMONEY).run();
  testmoneySchemaReady = true;
}

function testMoneyRowOut(row) {
  return {
    name: String(row.name),
    amount: Math.max(0, Math.floor(Number(row.amount) || 0)),
    rev: Math.max(0, Math.floor(Number(row.rev) || 0)),
    updatedAt: Number(row.updated_at) || 0,
    by: String(row.updated_by || '')
  };
}

async function testMoneyRow(env, name) {
  const row = await env.DB.prepare(
    'SELECT name, amount, rev, updated_at, updated_by FROM test_money WHERE name = ?'
  ).bind(name).first();
  if (row) return testMoneyRowOut(row);
  return { name: name, amount: 0, rev: 0, updatedAt: 0, by: '' };
}

async function testMoneyUsers(env) {
  const result = await env.DB.prepare(
    'SELECT name, amount, rev, updated_at, updated_by FROM test_money WHERE amount > 0 ORDER BY amount DESC, name COLLATE NOCASE ASC LIMIT 500'
  ).all();
  const rows = Array.isArray(result.results) ? result.results : [];
  return rows.map(testMoneyRowOut).filter((user) => user.name && user.amount > 0);
}

async function testMoneyPayload(env, session, isOwner) {
  const me = await testMoneyRow(env, session.name);
  const payload = {
    ok: true,
    shared: true,
    me: { name: session.name, amount: me.amount, rev: me.rev }
  };
  if (isOwner) payload.users = await testMoneyUsers(env);
  return payload;
}

async function handleTestMoney(request, env, url) {
  if (!env.DB) {
    return json({ ok: false, error: 'testmoney_unavailable', message: 'Test money is not available right now.' }, 503);
  }
  try {
    await ensureTestMoneySchema(env);
    if (request.method !== 'GET' && request.method !== 'POST') {
      return json({ ok: false, error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
    }
    const session = await readSession(env, request);
    if (!session) {
      return json({ ok: false, error: 'verify_required', message: 'Verify your Roblox account to use test money.' }, 401);
    }
    const owners = await ownersPayload(env);
    const isOwner = owners.owners.some((owner) => owner.name.toLowerCase() === session.name.toLowerCase());
    if (request.method === 'GET') {
      return json(await testMoneyPayload(env, session, isOwner));
    }
    if (!originOk(request, url)) {
      return json({ ok: false, error: 'forbidden_origin', message: 'Test money changes must come from the site.' }, 403);
    }
    if (!isOwner) {
      return json({ ok: false, error: 'owner_only', message: 'Only verified owners can change test money.' }, 403);
    }
    let body = null;
    try { body = await request.json(); } catch (error) { body = null; }
    if (!body || typeof body !== 'object') {
      return json({ ok: false, error: 'bad_request', message: 'Invalid request.' }, 400);
    }
    const action = String(body.action || '');
    const name = String(body.name == null ? '' : body.name).trim();
    if (!TESTMONEY_NAME_RE.test(name)) {
      return json({ ok: false, error: 'bad_name', message: 'Enter a Roblox username (3 to 20 letters, numbers or _).' }, 400);
    }
    const current = await testMoneyRow(env, name);
    const at = Date.now();
    const rev = current.rev + 1;
    if (action === 'give') {
      const amount = Math.floor(Number(body.amount));
      if (!Number.isFinite(amount) || amount < 1 || amount > TESTMONEY_MAX) {
        return json({ ok: false, error: 'bad_amount', message: 'Enter an amount of gems, like 10m or 500k.' }, 400);
      }
      const next = Math.min(TESTMONEY_MAX, current.amount + amount);
      await env.DB.prepare(
        'INSERT INTO test_money (name, amount, rev, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET amount = excluded.amount, rev = excluded.rev, updated_at = excluded.updated_at, updated_by = excluded.updated_by'
      ).bind(current.name || name, next, rev, at, session.name).run();
      return json(await testMoneyPayload(env, session, true));
    }
    if (action === 'remove') {
      await env.DB.prepare(
        'INSERT INTO test_money (name, amount, rev, updated_at, updated_by) VALUES (?, 0, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET amount = 0, rev = excluded.rev, updated_at = excluded.updated_at, updated_by = excluded.updated_by'
      ).bind(current.name || name, rev, at, session.name).run();
      return json(await testMoneyPayload(env, session, true));
    }
    return json({ ok: false, error: 'bad_action', message: 'Unknown test money action.' }, 400);
  } catch (error) {
    return json({ ok: false, error: 'testmoney_unavailable', message: 'Test money is not available right now.' }, 503);
  }
}

/* The old alt-account ban table is no longer used. Drop it once so every banned IP is cleared. */
let altbanTableDropped = false;
async function dropAltbanTable(env) {
  if (altbanTableDropped || !env.DB) return;
  try {
    await env.DB.prepare('DROP TABLE IF EXISTS altban_ips').run();
    altbanTableDropped = true;
  } catch (error) {}
}

export default {
  async fetch(request, env) {
    env = withDb(env);
    await dropAltbanTable(env);
    const url = new URL(request.url);
    if (url.pathname === '/api/version') {
      return json({ ok: true, version: SITE_VERSION });
    }
    if (url.pathname === '/api/chat') {
      return handleChat(request, env, url);
    }
    if (url.pathname === '/api/owners') {
      return handleOwners(request, env, url);
    }
    if (url.pathname === '/api/rbx/start') {
      return handleRbxStart(request, env, url);
    }
    if (url.pathname === '/api/rbx/finish') {
      return handleRbxFinish(request, env, url);
    }
    if (url.pathname === '/api/session') {
      return handleSession(request, env);
    }
    if (url.pathname === '/api/pin') {
      return handlePin(request, env, url);
    }
    if (url.pathname === '/api/giveaways') {
      return handleGiveaways(request, env, url);
    }
    if (url.pathname === '/api/testmoney') {
      return handleTestMoney(request, env, url);
    }
    if (url.pathname.startsWith('/api/')) {
      return json({ ok: false, error: 'not_found', message: 'Not found.' }, 404);
    }
    return serveAsset(request, env);
  },
};
