import { newServerSeed, hashSeed, roundFloats } from './fair.js';

const SITE_VERSION='1.1';
const SITE_BUILD='dev'; /* replaced with a content hash on each Hostless build */
const BUILTIN_OWNERS = ['PIZZABOT_123'];
const OWNER_MAX = 100;
const TESTER_MAX = 100;
const CHAT_MAX_TEXT = 300;
const CHAT_HISTORY = 60;
const CHAT_POLL_LIMIT = 100;
const CHAT_KEEP = 300;
const CHAT_MAX_AGE_MS = 30 * 60 * 1000;
const CHAT_TIMEOUT_MINUTES = 2;
const CHAT_TIMEOUT_MS = CHAT_TIMEOUT_MINUTES * 60 * 1000;
let chatSchemaReady = false;
let chatOldCleanAt = 0;
let sessionSecretCache = '';
const SESSION_META_KEY = 'session_secret';
const SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000; /* one year; every visit renews the session */
const VERIFY_PROXY = ''; /* '' or a proxy URL for Roblox sign-in; 'builtin' uses this Worker's own /api/rbxproxy routes */
const RBX_GROUP_ID = 15251123;
const RBX_GROUP_API = ['https://groups.roblox.com', 'https://groups.roproxy.com'];
const SHOUT_TICKET_TTL_MS = 15 * 60 * 1000;
const PIN_MAX = 160;
const GIVEAWAY_TITLE_MAX = 60;
const GIVEAWAY_HOURS_MIN = 1;
const GIVEAWAY_HOURS_MAX = 72;
const GIVEAWAY_LEVEL_MAX = 50; /* highest min level a new giveaway can ask for */
const GIVEAWAY_LEVEL_READ_MAX = 200; /* clamp for stored rows and entries */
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
const SCHEMA_TESTERS = 'CREATE TABLE IF NOT EXISTS testers (name TEXT PRIMARY KEY COLLATE NOCASE, added_at INTEGER NOT NULL)';
const SCHEMA_CHAT_MESSAGES = "CREATE TABLE IF NOT EXISTS chat_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, author TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, lv INTEGER NOT NULL DEFAULT 1, avatar TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, reply_id TEXT NOT NULL DEFAULT '', reply_name TEXT NOT NULL DEFAULT '', reply_text TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)";
const SCHEMA_CHAT_TIMEOUTS = 'CREATE TABLE IF NOT EXISTS chat_timeouts (timeout_key TEXT PRIMARY KEY, ends_at INTEGER NOT NULL, created_at INTEGER NOT NULL)';
const SCHEMA_SITE_PIN = "CREATE TABLE IF NOT EXISTS site_pin (id INTEGER PRIMARY KEY CHECK (id = 1), text TEXT NOT NULL, at INTEGER NOT NULL, by TEXT NOT NULL DEFAULT '')";
const SCHEMA_GIVEAWAYS = "CREATE TABLE IF NOT EXISTS giveaways (id INTEGER PRIMARY KEY AUTOINCREMENT, host TEXT NOT NULL, title TEXT NOT NULL, value INTEGER NOT NULL DEFAULT 0, min_level INTEGER NOT NULL DEFAULT 1, ends_at INTEGER NOT NULL, created_at INTEGER NOT NULL, ended_at INTEGER, pet_uid TEXT NOT NULL DEFAULT '')";
const SCHEMA_GIVEAWAY_ENTRIES = "CREATE TABLE IF NOT EXISTS giveaway_entries (giveaway_id INTEGER NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, PRIMARY KEY (giveaway_id, user_id))";
const SCHEMA_TESTMONEY = "CREATE TABLE IF NOT EXISTS test_money (name TEXT PRIMARY KEY COLLATE NOCASE, amount INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL DEFAULT '', rev INTEGER NOT NULL DEFAULT 0)";
const SCHEMA_POLL_BUDGET = 'CREATE TABLE IF NOT EXISTS poll_budget (day TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0)';
const SCHEMA_BANNED_USERS = "CREATE TABLE IF NOT EXISTS banned_users (roblox_id TEXT PRIMARY KEY, username TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL, by TEXT NOT NULL DEFAULT '')";
let pollBudgetReady = false, bannedSchemaReady = false;
const TURSO_SCHEMA = [SCHEMA_SITE_META, SCHEMA_OWNERS, SCHEMA_TESTERS, SCHEMA_CHAT_MESSAGES, SCHEMA_CHAT_TIMEOUTS, SCHEMA_SITE_PIN, SCHEMA_GIVEAWAYS, SCHEMA_GIVEAWAY_ENTRIES, SCHEMA_TESTMONEY, SCHEMA_POLL_BUDGET, SCHEMA_BANNED_USERS];
let metaSchemaReady = false, ownersSchemaReady = false, testersSchemaReady = false, pinSchemaReady = false, giveawaysSchemaReady = false, testmoneySchemaReady = false;
function markSchemasReady() { metaSchemaReady = true; ownersSchemaReady = true; testersSchemaReady = true; chatSchemaReady = true; pinSchemaReady = true; giveawaysSchemaReady = true; testmoneySchemaReady = true; }
const MIGRATE_TABLES = ['site_meta', 'owners', 'testers', 'chat_messages', 'chat_timeouts', 'site_pin', 'giveaways', 'giveaway_entries', 'test_money'];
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

async function readSessionRaw(env, request) {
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

/* ---- Bans: an owner bans a Roblox account with /ban @user in chat ----
   A banned account keeps no session anywhere on the site: /api/session, chat, wallet and
   Roblox verification all refuse it. banned_users keeps the ban after the wipe. */
async function ensureBannedSchema(env) {
  if (bannedSchemaReady || !env.DB) return;
  await env.DB.prepare(SCHEMA_BANNED_USERS).run();
  bannedSchemaReady = true;
}
async function isBanned(env, robloxId) {
  const id = cleanRobloxId(robloxId);
  if (!id || !env.DB) return false;
  try {
    await ensureBannedSchema(env);
    const row = await env.DB.prepare('SELECT roblox_id FROM banned_users WHERE roblox_id = ?').bind(id).first();
    return !!row;
  } catch (error) {
    return false;
  }
}
function bannedJson(message) {
  return { ok: false, error: 'banned', message: message || 'This Roblox account is banned from BloxyTurn.' };
}
async function readSession(env, request) {
  const session = await readSessionRaw(env, request);
  if (!session) return null;
  if (await isBanned(env, session.id)) return null;
  return session;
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

async function ensureTesterSchema(env) {
  if (testersSchemaReady) return;
  await env.DB.prepare(SCHEMA_TESTERS).run();
  testersSchemaReady = true;
}

async function testersPayload(env) {
  await ensureTesterSchema(env);
  const result = await env.DB.prepare(
    'SELECT name, added_at FROM testers ORDER BY added_at ASC, name COLLATE NOCASE ASC LIMIT 100'
  ).all();
  const rows = Array.isArray(result.results) ? result.results : [];
  const testers = rows
    .map((row) => ({ name: cleanOwnerName(row.name), at: Number(row.added_at) || 0 }))
    .filter((row) => row.name);
  return { ok: true, shared: true, testers };
}

async function handleTesters(request, env, url) {
  if (!env.DB) {
    return json({ ok: false, error: 'testers_unavailable', message: 'The shared tester list is not available.' }, 503);
  }
  try {
    if (request.method === 'GET') {
      return json(await testersPayload(env));
    }
    if (request.method !== 'POST') {
      return json({ ok: false, error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
    }
    if (!originOk(request, url)) {
      return json({ ok: false, error: 'forbidden_origin', message: 'Tester changes must come from the site.' }, 403);
    }
    const session = await readSession(env, request);
    if (!session) {
      return json({ ok: false, error: 'verify_required', message: 'Verify your Roblox account as an owner before changing testers.' }, 401);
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
    const owners = await ownersPayload(env);
    const isOwnerActor = !!actor && owners.owners.some((owner) => owner.name.toLowerCase() === actor.toLowerCase());
    if (!isOwnerActor) {
      return json({ ok: false, error: 'owner_only', message: 'Only verified owners can change testers.' }, 403);
    }
    const current = await testersPayload(env);
    if (action === 'add') {
      if (!name) {
        return json({ ok: false, error: 'bad_name', message: 'Type a player name first.' }, 400);
      }
      if (current.testers.some((tester) => tester.name.toLowerCase() === name.toLowerCase())) {
        return json({ ok: false, error: 'already_tester', message: name + ' already has the TESTER role.' }, 400);
      }
      if (current.testers.length >= TESTER_MAX) {
        return json({ ok: false, error: 'tester_limit', message: 'The tester list is full.' }, 400);
      }
      await env.DB.prepare('INSERT OR IGNORE INTO testers (name, added_at) VALUES (?, ?)')
        .bind(name, Date.now())
        .run();
      return json(await testersPayload(env));
    }
    if (action === 'remove') {
      if (!name) {
        return json({ ok: false, error: 'bad_name', message: 'Type a player name first.' }, 400);
      }
      const target = current.testers.find((tester) => tester.name.toLowerCase() === name.toLowerCase());
      if (!target) {
        return json({ ok: false, error: 'not_tester', message: 'That player is not a tester.' }, 400);
      }
      await env.DB.prepare('DELETE FROM testers WHERE lower(name) = lower(?)').bind(target.name).run();
      return json(await testersPayload(env));
    }
    return json({ ok: false, error: 'bad_action', message: 'Unknown tester action.' }, 400);
  } catch (error) {
    return json({ ok: false, error: 'testers_unavailable', message: 'The shared tester list is not available.' }, 503);
  }
}

async function ensureChatSchema(env) {
  if (chatSchemaReady) return;
  await env.DB.prepare(SCHEMA_CHAT_MESSAGES).run();
  await env.DB.prepare(SCHEMA_CHAT_TIMEOUTS).run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS chat_messages_created ON chat_messages (created_at)').run();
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
  const session = await readSessionRaw(env, request);
  if (session) {
    const banned = await isBanned(env, session.id);
    return { verified: true, banned, id: session.id, name: session.name, author: 'r:' + session.id };
  }
  return { verified: false, banned: false, id: '', name: 'Guest', author: await guestAuthorKey(request, secret) };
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
    const nowMs = Date.now();
    const chatCutoff = nowMs - CHAT_MAX_AGE_MS;
    if (request.method === 'GET') {
      /* Drop chat messages older than 30 minutes so chat stays current and light. */
      if (nowMs - chatOldCleanAt > 60000) {
        chatOldCleanAt = nowMs;
        try { await env.DB.prepare('DELETE FROM chat_messages WHERE created_at < ?').bind(chatCutoff).run(); } catch (e) {}
      }
      const hasAfter = url.searchParams.has('after');
      const after = Math.max(0, Math.floor(Number(url.searchParams.get('after')) || 0));
      const result = hasAfter
        ? await env.DB.prepare('SELECT * FROM chat_messages WHERE id > ? AND created_at >= ? ORDER BY id ASC LIMIT ?')
            .bind(after, chatCutoff, CHAT_POLL_LIMIT)
            .all()
        : await env.DB.prepare('SELECT * FROM (SELECT * FROM chat_messages WHERE created_at >= ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC')
            .bind(chatCutoff, CHAT_HISTORY)
            .all();
      const rows = Array.isArray(result.results) ? result.results : [];
      const secret = await getSessionSecret(env);
      const identity = await chatIdentity(request, env, secret);
      if (identity.banned) return json(bannedJson(), 403);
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
    if (identity.banned) return json(bannedJson(), 403);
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
    if (/^\/ban(?:\s|$)/i.test(text)) {
      const owners = await ownersPayload(env);
      const actorIsOwner = identity.verified && owners.owners.some((o) => o.name.toLowerCase() === name.toLowerCase());
      if (!actorIsOwner) {
        return json({ ok: false, error: 'owner_only', message: 'Only owners can use /ban.' }, 403);
      }
      const match = text.match(/^\/ban\s+@([A-Za-z0-9_]{3,20})$/i);
      const targetName = match ? cleanWalletKey(match[1]) : '';
      if (!targetName) {
        return json({ ok: false, error: 'bad_command', message: 'Use /ban @username.' }, 400);
      }
      if (String(identity.name || '').toLowerCase() === targetName.toLowerCase()) {
        return json({ ok: false, error: 'self', message: 'You cannot ban yourself.' }, 400);
      }
      await ensureWalletSchema(env);
      await ensureBannedSchema(env);
      const target = await env.DB.prepare('SELECT roblox_id, username FROM wallet_users WHERE lower(username) = lower(?)').bind(targetName).first();
      let robloxId = target ? String(target.roblox_id) : '';
      let shown = target ? String(target.username || targetName) : '';
      if (!robloxId) {
        /* No wallet yet: find the Roblox account by username so the ban still holds. */
        let d = null;
        try { d = await robloxPostJson('https://users.roblox.com/v1/usernames/users', { usernames: [targetName], excludeBannedUsers: false }); } catch (e) {}
        const first = d && Array.isArray(d.data) ? d.data[0] : null;
        if (!first || !first.id) return json({ ok: false, error: 'no_player', message: 'No Roblox player called @' + targetName + '.' }, 404);
        robloxId = String(first.id);
        shown = String(first.name || targetName);
      }
      if (String(robloxId) === String(identity.id)) {
        return json({ ok: false, error: 'self', message: 'You cannot ban yourself.' }, 400);
      }
      const isProtected = owners.owners.some((o) => String(o.name || '').toLowerCase() === shown.toLowerCase()) || BUILTIN_OWNERS.some((o) => o.toLowerCase() === shown.toLowerCase());
      if (isProtected) return json({ ok: false, error: 'protected', message: '@' + shown + ' is an owner and cannot be banned.' }, 403);
      await env.DB.prepare('INSERT INTO banned_users (roblox_id, username, at, by) VALUES (?, ?, ?, ?) ON CONFLICT(roblox_id) DO UPDATE SET username = excluded.username, by = excluded.by').bind(robloxId, shown, now, name).run();
      const wipe = { gems: 0, chats: 0, pets: 0 };
      try {
        const wrow = await env.DB.prepare('SELECT gems FROM wallet_users WHERE roblox_id = ?').bind(robloxId).first();
        wipe.gems = Math.max(0, walletInt(wrow && wrow.gems));
        await env.DB.prepare('UPDATE wallet_users SET gems = 0, deposit_left = 0, wagered = 0, deposited = 0, wager_reset = 1, sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(robloxId).run();
        if (wrow) await gemLog(env, robloxId, { username: shown, kind: 'reset', delta: -wipe.gems, detail: 'owner /ban by ' + name });
      } catch (e) {}
      try {
        const petRows = await env.DB.prepare('SELECT uid FROM wallet_pets WHERE roblox_id = ?').bind(robloxId).all();
        for (const row of (Array.isArray(petRows.results) ? petRows.results : [])) {
          const uid = String(row && row.uid ? row.uid : '');
          if (!uid) continue;
          const del = await env.DB.prepare('DELETE FROM wallet_pets WHERE uid = ? AND roblox_id = ?').bind(uid, robloxId).run();
          if (walletChanges(del)) {
            wipe.pets += 1;
            try { await giveawayEndForPet(env, uid); } catch (e) {}
          }
        }
      } catch (e) {}
      try { await env.DB.prepare('DELETE FROM market_listings WHERE seller_id = ?').bind(robloxId).run(); } catch (e) {}
      try { await env.DB.prepare("UPDATE wallet_withdrawals SET status = 'cancelled', reason = ? WHERE roblox_id = ? AND status IN ('queued', 'sent')").bind('Banned by owner', robloxId).run(); } catch (e) {}
      try { await env.DB.prepare('DELETE FROM wallet_queue WHERE roblox_id = ?').bind(robloxId).run(); } catch (e) {}
      try { await env.DB.prepare('DELETE FROM wallet_game_credit WHERE roblox_id = ?').bind(robloxId).run(); } catch (e) {}
      try { await env.DB.prepare('DELETE FROM wallet_game_ids WHERE roblox_id = ?').bind(robloxId).run(); } catch (e) {}
      try {
        const delChat = await env.DB.prepare("DELETE FROM chat_messages WHERE author = ? OR lower(name) = lower(?)").bind('r:' + robloxId, shown).run();
        wipe.chats = walletChanges(delChat);
        await env.DB.prepare('DELETE FROM chat_timeouts WHERE timeout_key IN (?, ?)').bind('a:r:' + robloxId, 'n:' + String(shown).toLowerCase()).run();
      } catch (e) {}
      try {
        await ensureBankSchema(env);
        await ensureLeaderboardSchema(env);
        await env.DB.prepare(
          "INSERT INTO player_stats (roblox_id, username, played, wins, losses, total_won, best, updated_at) VALUES (?, ?, 0, 0, 0, 0, 0, ?) ON CONFLICT(roblox_id) DO UPDATE SET played = 0, wins = 0, losses = 0, total_won = 0, best = 0, updated_at = excluded.updated_at"
        ).bind(robloxId, shown, now).run();
        await env.DB.prepare('DELETE FROM daily_games WHERE roblox_id = ?').bind(robloxId).run();
        await env.DB.prepare('DELETE FROM leaderboard WHERE player_key = ? OR rbx_id = ?').bind(robloxId, robloxId).run();
        await env.DB.prepare('DELETE FROM promo_claims WHERE roblox_id = ?').bind(robloxId).run();
        await env.DB.prepare('DELETE FROM rain_entrants WHERE roblox_id = ?').bind(robloxId).run();
      } catch (e) {}
      return json({
        ok: true,
        command: 'ban',
        target: shown,
        cleared: wipe.gems,
        chats: wipe.chats,
        pets: wipe.pets,
        message: 'Banned @' + shown + '. Wiped ' + wipe.gems + ' gems, ' + wipe.chats + ' chats and ' + wipe.pets + ' pets.',
      });
    }
    if (/^\/(?:delete|remove)(?:\s|$)/i.test(text)) {
      const owners = await ownersPayload(env);
      const actorIsOwner = identity.verified && owners.owners.some((o) => o.name.toLowerCase() === name.toLowerCase());
      if (!actorIsOwner) {
        return json({ ok: false, error: 'owner_only', message: 'Only owners can use /delete or /remove.' }, 403);
      }
      const match = text.match(/^\/(?:delete|remove)\s+@([A-Za-z0-9_]{3,20})$/i);
      const targetName = match ? cleanWalletKey(match[1]) : '';
      if (!targetName) {
        return json({ ok: false, error: 'bad_command', message: 'Use /delete @username or /remove @username.' }, 400);
      }
      await ensureWalletSchema(env);
      const target = await env.DB.prepare('SELECT roblox_id, username, gems FROM wallet_users WHERE lower(username) = lower(?)').bind(targetName).first();
      if (!target) {
        return json({ ok: false, error: 'no_player', message: 'No wallet found for @' + targetName + '.' }, 404);
      }
      const robloxId = String(target.roblox_id);
      const removed = Math.max(0, walletInt(target.gems));
      const upd = await env.DB.prepare('UPDATE wallet_users SET gems = 0, deposit_left = 0, wagered = 0, deposited = 0, wager_reset = 1, sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(robloxId).run();
      if (!walletChanges(upd)) {
        return json({ ok: false, error: 'delete_failed', message: 'Could not update that wallet.' }, 500);
      }
      await gemLog(env, robloxId, { username: String(target.username || ''), kind: 'reset', delta: -removed, detail: 'owner /delete by ' + name });
      let petsRemoved = 0;
      try {
        const petRows = await env.DB.prepare('SELECT uid FROM wallet_pets WHERE roblox_id = ?').bind(robloxId).all();
        const list = Array.isArray(petRows.results) ? petRows.results : [];
        for (const row of list) {
          const uid = String(row && row.uid ? row.uid : '');
          if (!uid) continue;
          const del = await env.DB.prepare('DELETE FROM wallet_pets WHERE uid = ? AND roblox_id = ?').bind(uid, robloxId).run();
          if (walletChanges(del)) {
            petsRemoved += 1;
            try { await giveawayEndForPet(env, uid); } catch (e) {}
          }
        }
        await env.DB.prepare('DELETE FROM market_listings WHERE seller_id = ?').bind(robloxId).run();
        await env.DB.prepare("UPDATE wallet_withdrawals SET status = 'cancelled', reason = ? WHERE roblox_id = ? AND status IN ('queued', 'sent')").bind('Removed by owner', robloxId).run();
      } catch (e) {}
      const shown = String(target.username || targetName);
      let statsReset = false;
      try {
        await ensureBankSchema(env);
        await ensureLeaderboardSchema(env);
        await env.DB.prepare(
          "INSERT INTO player_stats (roblox_id, username, played, wins, losses, total_won, best, updated_at) VALUES (?, ?, 0, 0, 0, 0, 0, ?) ON CONFLICT(roblox_id) DO UPDATE SET played = 0, wins = 0, losses = 0, total_won = 0, best = 0, updated_at = excluded.updated_at"
        ).bind(robloxId, shown, now).run();
        await env.DB.prepare('DELETE FROM daily_games WHERE roblox_id = ?').bind(robloxId).run();
        await env.DB.prepare('DELETE FROM leaderboard WHERE player_key = ? OR rbx_id = ?').bind(robloxId, robloxId).run();
        await env.DB.prepare('INSERT INTO wallet_game_credit (roblox_id, credit, pet_credit, last_report, updated_at) VALUES (?, 0, 0, 0, ?) ON CONFLICT(roblox_id) DO UPDATE SET credit = 0, pet_credit = 0, updated_at = excluded.updated_at').bind(robloxId, now).run();
        statsReset = true;
      } catch (e) {}
      const took = removed > 0 || petsRemoved > 0;
      return json({
        ok: true,
        command: 'delete',
        target: shown,
        cleared: removed,
        pets: petsRemoved,
        stats: statsReset,
        message: took ? ('Removed all gems, pets and stats from @' + shown + '.') : ('@' + shown + ' already has 0 gems, no pets and no stats.'),
      });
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
    await env.DB.prepare('DELETE FROM chat_messages WHERE created_at < ?').bind(now - CHAT_MAX_AGE_MS).run();
    const message = await chatOut({ id, author, name, lv, avatar, text, reply_id: replyId, reply_name: replyName, reply_text: replyText, created_at: now }, secret);
    const viewerTag = await chatTagFor(secret, author);
    return json({ ok: true, shared: true, message, viewerTag });
  } catch (error) {
    return json({ ok: false, error: 'chat_unavailable', message: 'Chat is not available right now.' }, 503);
  }
}

/* ---- Group owner verification ----
   Roblox does not let a group owner leave their own group, so the join-the-group check can
   never pass for them. The owner proves account control with a short code in the group
   description (About) or the group shout instead. This is only safe while no other member
   can edit the description or shout (no admins). */
async function rbxGroupApi(path) {
  /* Roblox sometimes fails fast from Workers; try both hosts twice before giving up. */
  for (let pass = 0; pass < 2; pass++) {
    if (pass) await new Promise((ok) => setTimeout(ok, 250));
    for (const host of RBX_GROUP_API) {
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 6000);
      try {
        const r = await fetch(host + path, { cache: 'no-store', signal: c.signal, headers: { Accept: 'application/json' } });
        if (!r.ok) continue;
        const d = await r.json();
        if (d && !Array.isArray(d.errors)) return d;
      } catch (error) {
      } finally {
        clearTimeout(t);
      }
    }
  }
  return null;
}

async function rbxGroupInfo() {
  /* Cache buster: Roblox and edge caches can hold a group response for a short time after the owner saves the code. */
  const d = await rbxGroupApi('/v1/groups/' + RBX_GROUP_ID + '?_=' + Date.now());
  return d && d.owner ? d : null;
}

async function rbxGroupHasOtherAdmins() {
  /* Owner is rank 255, normal members rank 0 or 1. Any member between 2 and 254 may be able
     to change the group shout, so the owner code path turns off while one exists. */
  let cursor = '';
  for (let page = 0; page < 20; page++) {
    const d = await rbxGroupApi('/v1/groups/' + RBX_GROUP_ID + '/users?limit=100&sortOrder=Asc' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
    if (!d || !Array.isArray(d.data)) return true;
    if (d.data.some(function (m) { const rank = Number(m && m.role && m.role.rank) || 0; return rank > 1 && rank < 255; })) return true;
    cursor = d.nextPageCursor ? String(d.nextPageCursor) : '';
    if (!cursor) return false;
  }
  return true;
}

function makeShoutCode() {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return 'bloxy-' + String(100000 + (a[0] % 900000));
}

async function startShoutTicket(env, id) {
  const group = await rbxGroupInfo();
  if (!group) {
    return json({ ok: false, error: 'roblox_unreachable', message: 'Could not check the Roblox group right now. Try again in a moment.' }, 502);
  }
  if (String(group.owner.userId) !== String(id)) {
    return json({ ok: false, error: 'already_member', message: 'That account is already in our group. Leave the group on Roblox, then try again.' }, 400);
  }
  if (await rbxGroupHasOtherAdmins()) {
    return json({ ok: false, error: 'already_member', message: 'That account is already in our group. Owner verification by group shout is off while the group has other admins.' }, 400);
  }
  const name = cleanOwnerName(group.owner.username);
  if (!name) {
    return json({ ok: false, error: 'roblox_unreachable', message: 'Could not check the Roblox group right now. Try again in a moment.' }, 502);
  }
  try {
    const secret = await getSessionSecret(env);
    const exp = Date.now() + SHOUT_TICKET_TTL_MS;
    const code = makeShoutCode();
    const body = b64urlEncode(JSON.stringify({ id: String(id), name: name, code: code, exp: exp }));
    const sig = bytesToB64url(await hmacBytes(secret, 'shout:' + body));
    return json({ ok: true, ticket: 'shout.' + body + '.' + sig, method: 'shout', code: code });
  } catch (error) {
    return json({ ok: false, error: 'verify_unavailable', message: 'Verification is not available right now. Try again in a moment.' }, 503);
  }
}

async function readShoutTicket(env, ticket) {
  const parts = String(ticket || '').split('.');
  if (parts.length !== 3 || parts[0] !== 'shout' || !parts[1] || !parts[2]) return null;
  try {
    const secret = await getSessionSecret(env);
    const expect = bytesToB64url(await hmacBytes(secret, 'shout:' + parts[1]));
    if (!safeEqual(parts[2], expect)) return null;
    const payload = JSON.parse(DECODED.decode(b64urlDecode(parts[1])));
    if (!payload || !/^\d{1,20}$/.test(String(payload.id || ''))) return null;
    if (!/^bloxy-\d{6}$/.test(String(payload.code || ''))) return null;
    if (!(Number(payload.exp) > Date.now())) return null;
    const name = cleanOwnerName(payload.name);
    if (!name) return null;
    return { id: String(payload.id), name: name, code: String(payload.code) };
  } catch (error) {
    return null;
  }
}

function codeInText(text, code) {
  const norm = function (value) { return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ''); };
  const want = norm(code);
  return !!want && norm(text).indexOf(want) > -1;
}

/* Roblox's public group API no longer returns group shouts (every group shows shout: null),
   so the owner puts the code in the group description (About). A returned shout still counts. */
function ownerProofMatches(group, code) {
  if (!group) return false;
  const shout = group.shout && typeof group.shout.body === 'string' ? group.shout.body : '';
  return codeInText(shout, code) || codeInText(group.description, code);
}

async function finishShoutTicket(env, ticket) {
  try {
    const shot = await readShoutTicket(env, ticket);
    if (!shot) {
      return json({ ok: false, error: 'ticket_expired', message: 'This attempt expired. Press "Use a different username", enter your name again and retry.' }, 400);
    }
    const group = await rbxGroupInfo();
    if (!group || !group.owner) {
      return json({ ok: false, error: 'roblox_unreachable', message: 'Could not check the Roblox group right now. Try again in a moment.' }, 502);
    }
    if (String(group.owner.userId) !== shot.id) {
      return json({ ok: false, error: 'shout_owner_changed', message: 'This account is no longer the group owner. Press "Use a different username" and try again.' }, 403);
    }
    if (!ownerProofMatches(group, shot.code)) {
      return json({ ok: false, error: 'shout_not_set', message: "We can't see the code in the group description or shout yet. Put the code in the group description (About) on Roblox, save it, wait a few seconds, then press Verify again." }, 403);
    }
    if (await isBanned(env, shot.id)) return json(bannedJson(), 403);
    const session = await createSession(env, shot.id, shot.name);
    return json({ ok: true, id: shot.id, name: shot.name, token: session.token, exp: session.exp });
  } catch (error) {
    return json({ ok: false, error: 'verify_unavailable', message: 'Verification is not available right now. Try again in a moment.' }, 503);
  }
}

/* ---- Built-in Roblox helper (replaces a separate proxy Worker) ---- */
function robloxProxyTarget(raw) {
  let u;
  try { u = new URL(String(raw || '')); } catch (error) { return null; }
  if (u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  if (host !== 'roblox.com' && !host.endsWith('.roblox.com')) return null;
  if (u.username || u.password) return null;
  return u;
}

async function robloxProxyRelay(target, method, contentType, body) {
  const urls = [target.href, target.href.replace('roblox.com', 'roproxy.com')];
  for (let pass = 0; pass < 2; pass++) {
    if (pass) await new Promise(function (ok) { setTimeout(ok, 250); });
    for (const u of urls) {
      const c = new AbortController();
      const t = setTimeout(function () { c.abort(); }, 8000);
      try {
        const init = { method: method, cache: 'no-store', signal: c.signal, headers: { Accept: 'application/json' } };
        if (contentType) init.headers['Content-Type'] = contentType;
        if (method !== 'GET' && method !== 'HEAD' && body != null) init.body = body;
        const r = await fetch(u, init);
        if (!r.ok) continue;
        return { status: r.status, text: await r.text() };
      } catch (error) {
      } finally {
        clearTimeout(t);
      }
    }
  }
  return null;
}

async function rbxIsGroupMember(id) {
  let d = null;
  for (let pass = 0; pass < 2 && (!d || !Array.isArray(d.data)); pass++) {
    if (pass) await new Promise(function (ok) { setTimeout(ok, 250); });
    try { d = await rbxGroupApi('/v1/users/' + encodeURIComponent(id) + '/groups/roles'); } catch (error) { d = null; }
  }
  if (!d || !Array.isArray(d.data)) return null;
  return d.data.some(function (row) { return row && row.group && Number(row.group.id) === RBX_GROUP_ID; });
}

async function handleRbxProxyStart(env, url) {
  if (typeof url !== 'object' || url === null || typeof url.searchParams === 'undefined') return json({ ok: false, error: 'bad_request' }, 400);
  const id = String(url.searchParams.get('id') || '').trim();
  if (!/^\d{1,20}$/.test(id)) return json({ ok: false, error: 'bad_id' }, 400);
  let member = null;
  try { member = await rbxIsGroupMember(id); } catch (error) { member = null; }
  if (member === null) return json({ ok: false, error: 'roblox_unreachable' }, 502);
  if (member) return json({ ok: false, error: 'already_member' }, 409);
  if (!env.DB) return json({ ok: false, error: 'verify_unavailable' }, 503);
  try {
    const secret = await getSessionSecret(env);
    const exp = Date.now() + SHOUT_TICKET_TTL_MS;
    const body = b64urlEncode(JSON.stringify({ id: id, exp: exp }));
    const sig = bytesToB64url(await hmacBytes(secret, 'join:' + body));
    return json({ ok: true, ticket: 'join.' + body + '.' + sig });
  } catch (error) {
    return json({ ok: false, error: 'verify_unavailable' }, 503);
  }
}

async function handleRbxProxyFinish(env, url) {
  const ticket = String(url.searchParams.get('ticket') || '').trim();
  const parts = ticket.split('.');
  if (parts.length !== 3 || parts[0] !== 'join' || !parts[1] || !parts[2]) return json({ ok: false, error: 'ticket_expired' }, 400);
  if (!env.DB) return json({ ok: false, error: 'verify_unavailable' }, 503);
  let payload = null;
  try {
    const secret = await getSessionSecret(env);
    const expect = bytesToB64url(await hmacBytes(secret, 'join:' + parts[1]));
    if (!safeEqual(parts[2], expect)) return json({ ok: false, error: 'ticket_expired' }, 400);
    payload = JSON.parse(DECODED.decode(b64urlDecode(parts[1])));
  } catch (error) {
    return json({ ok: false, error: 'ticket_expired' }, 400);
  }
  if (!payload || !/^\d{1,20}$/.test(String(payload.id || '')) || !(Number(payload.exp) > Date.now())) {
    return json({ ok: false, error: 'ticket_expired' }, 400);
  }
  const id = String(payload.id);
  let member = null;
  try { member = await rbxIsGroupMember(id); } catch (error) { member = null; }
  if (member === null) return json({ ok: false, error: 'roblox_unreachable' }, 502);
  if (!member) return json({ ok: false, error: 'not_member' }, 403);
  const p = await robloxUserJson(id);
  if (!p || !p.name) return json({ ok: false, error: 'roblox_unreachable' }, 502);
  return json({ ok: true, id: id, name: String(p.name) });
}

async function handleRbxProxy(request, env, url) {
  const path = url.pathname.replace(/\/+$/, '');
  if (path === '/api/rbxproxy/start') {
    if (request.method !== 'GET') return json({ ok: false, error: 'method_not_allowed' }, 405);
    return handleRbxProxyStart(env, url);
  }
  if (path === '/api/rbxproxy/finish') {
    if (request.method !== 'GET') return json({ ok: false, error: 'method_not_allowed' }, 405);
    return handleRbxProxyFinish(env, url);
  }
  if (request.method !== 'GET' && request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
  if (request.method === 'POST' && !originOk(request, url)) return json({ ok: false, error: 'forbidden_origin' }, 403);
  const target = robloxProxyTarget(url.searchParams.get('url'));
  if (!target) return json({ ok: false, error: 'bad_url' }, 400);
  let body = null;
  if (request.method === 'POST') {
    body = await request.text();
    if (body.length > 8192) return json({ ok: false, error: 'too_large' }, 413);
  }
  const out = await robloxProxyRelay(target, request.method, request.headers.get('Content-Type'), body);
  if (!out) return json({ ok: false, error: 'roblox_unreachable' }, 502);
  return new Response(out.text, { status: out.status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}

/* Call the Roblox verify helper Worker. On Cloudflare the main Worker cannot
   fetch another Worker on the same workers.dev subdomain (error 1042), so use
   the RBX_PROXY service binding when it exists and fall back to the public URL.
   VERIFY_PROXY = 'builtin' uses this Worker's own /api/rbxproxy routes. */
function verifyProxyFetch(env, path, init) {
  if (VERIFY_PROXY === 'builtin') {
    const u = new URL('https://rbxproxy.local' + path);
    if (u.pathname === '/start') return handleRbxProxyStart(env, u);
    if (u.pathname === '/finish') return handleRbxProxyFinish(env, u);
    return Promise.resolve(json({ ok: false, error: 'not_found' }, 404));
  }
  if (env && env.RBX_PROXY && typeof env.RBX_PROXY.fetch === 'function') {
    return env.RBX_PROXY.fetch((VERIFY_PROXY || 'https://rbx-proxy.invalid') + path, init);
  }
  return fetch(VERIFY_PROXY + path, init);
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
    const r = await verifyProxyFetch(env, '/start?id=' + encodeURIComponent(id), { cache: 'no-store' });
    const d = await r.json().catch(function () { return {}; });
    if (d && d.error === 'already_member') {
      return await startShoutTicket(env, id);
    }
    if (!r.ok || !d || !d.ticket) {
      console.error('rbx verify start failed', r.status);
      return json({ ok: false, error: 'roblox_unreachable', message: 'Could not reach Roblox verification. Try again in a moment.' }, 502);
    }
    return json({ ok: true, ticket: String(d.ticket) });
  } catch (error) {
    console.error('rbx verify start error', error && error.message);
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
    if (ticket.indexOf('shout.') === 0) return await finishShoutTicket(env, ticket);
    const r = await verifyProxyFetch(env, '/finish?ticket=' + encodeURIComponent(ticket), { cache: 'no-store' });
    const d = await r.json().catch(function () { return {}; });
    if (d && d.error === 'not_member') {
      return json({ ok: false, error: 'not_member', message: "We can't see you in the group yet. Make sure you pressed Join on this account (not just opened the page), wait a few seconds, then press Verify again." }, 403);
    }
    if (d && d.error === 'ticket_expired') {
      return json({ ok: false, error: 'ticket_expired', message: 'This attempt expired. Press "Use a different username", enter your name again and retry.' }, 400);
    }
    if (!r.ok || !d || !d.id || !d.name) {
      console.error('rbx verify finish failed', r.status);
      return json({ ok: false, error: 'roblox_unreachable', message: 'Could not check Roblox right now. Try again in a moment.' }, 502);
    }
    const name = cleanOwnerName(d.name);
    if (!name) return json({ ok: false, error: 'roblox_unreachable', message: 'Could not check Roblox right now. Try again in a moment.' }, 502);
    if (await isBanned(env, d.id)) return json(bannedJson(), 403);
    const session = await createSession(env, d.id, name);
    return json({ ok: true, id: String(d.id), name: name, token: session.token, exp: session.exp });
  } catch (error) {
    console.error('rbx verify finish error', error && error.message);
    return json({ ok: false, error: 'verify_unavailable', message: 'Verification is not available right now. Try again in a moment.' }, 503);
  }
}

async function handleSession(request, env) {
  if (request.method !== 'GET') return json({ ok: false, error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
  if (!env.DB) return json({ ok: false, error: 'session_unavailable', message: 'Sessions are not available right now.' }, 503);
  try {
    const session = await readSessionRaw(env, request);
    if (!session) return json({ ok: false, error: 'bad_token', message: 'Verify your Roblox account again.' }, 401);
    if (await isBanned(env, session.id)) return json(bannedJson(), 403);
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
  /* Older giveaway tables get the prize pet column here. */
  try { await env.DB.prepare("ALTER TABLE giveaways ADD COLUMN pet_uid TEXT NOT NULL DEFAULT ''").run(); } catch (e) {}
  giveawaysSchemaReady = true;
}

/* A prize pet can back only one live giveaway; when the pet leaves the wallet its giveaway ends. */
async function giveawayEndForPet(env, petUid) {
  const uid = cleanWalletKey(petUid);
  if (!uid) return;
  try {
    await ensureGiveawaysSchema(env);
    const live = await env.DB.prepare('SELECT id FROM giveaways WHERE pet_uid = ? AND ended_at IS NULL').bind(uid).all();
    const ids = (live.results || []).map(function (r) { return Number(r.id) || 0; }).filter(function (n) { return n > 0; });
    if (!ids.length) return;
    const now = Date.now();
    for (const id of ids) {
      await env.DB.prepare('UPDATE giveaways SET ended_at = ? WHERE id = ? AND ended_at IS NULL').bind(now, id).run();
      await env.DB.prepare('DELETE FROM giveaway_entries WHERE giveaway_id = ?').bind(id).run();
    }
  } catch (e) {}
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
      minLevel: Math.max(1, Math.min(GIVEAWAY_LEVEL_READ_MAX, Math.floor(Number(row.min_level) || 1))),
      endsAt: Number(row.ends_at) || 0,
      createdAt: Number(row.created_at) || 0,
      entries: counts.get(id) || 0,
      joined: joined.has(id),
    };
  });
  const featRow = rows.find(function (row) { return ownerSet.has(String(row.host || '').toLowerCase()); }) || rows[0] || null;
  const featuredId = featRow ? (Number(featRow.id) || 0) : 0;
  let viewer = { verified: false, name: '', owner: false };
  if (session) {
    viewer = { verified: true, name: session.name, owner: ownerSet.has(session.name.toLowerCase()) };
  }
  return { ok: true, shared: true, now: now, featured: featuredId, giveaways: giveaways, viewer: viewer };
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
      /* Any verified player can host. Hosts pick a pet from their wallet: the Worker checks it is still owned and reads its name and value. */
      const petUid = cleanWalletKey(body && body.pet);
      if (!petUid) return json({ ok: false, error: 'pet_required', message: 'Choose a prize item from your wallet first.' }, 400);
      await ensureWalletSchema(env);
      const pet = await env.DB.prepare("SELECT uid, name, value FROM wallet_pets WHERE uid = ? AND roblox_id = ? AND status = 'owned'")
        .bind(petUid, String(session.id)).first();
      if (!pet) return json({ ok: false, error: 'pet_not_in_wallet', message: 'That item is no longer in your wallet. Pick it again.' }, 400);
      const petValue = walletInt(pet.value);
      if (petValue <= 0) return json({ ok: false, error: 'pet_no_value', message: 'That item has no value in your wallet. Pick another item.' }, 400);
      const busy = await env.DB.prepare('SELECT id FROM giveaways WHERE pet_uid = ? AND ended_at IS NULL AND ends_at > ? LIMIT 1').bind(petUid, now).first();
      if (busy) return json({ ok: false, error: 'pet_in_giveaway', message: 'That item is already the prize of a live giveaway. End that giveaway first.' }, 400);
      const title = cleanChatText(pet.name, GIVEAWAY_TITLE_MAX + 1).slice(0, GIVEAWAY_TITLE_MAX) || 'Prize';
      const value = Math.min(petValue, GIVEAWAY_VALUE_MAX);
      const hours = Math.floor(Number(body && body.hours) || 0);
      if (!Number.isFinite(hours) || hours < GIVEAWAY_HOURS_MIN || hours > GIVEAWAY_HOURS_MAX) {
        return json({ ok: false, error: 'bad_hours', message: 'Pick a time between 1 and 72 hours.' }, 400);
      }
      const minLevel = Math.max(1, Math.min(GIVEAWAY_LEVEL_MAX, Math.floor(Number(body && body.level) || 1)));
      const live = await env.DB.prepare('SELECT COUNT(*) AS n FROM giveaways WHERE ended_at IS NULL AND ends_at > ?').bind(now).first();
      if (Number(live && live.n) >= GIVEAWAY_LIVE_MAX) {
        return json({ ok: false, error: 'giveaway_limit', message: 'There are too many live giveaways right now. Try again later.' }, 400);
      }
      const mine = await env.DB.prepare('SELECT COUNT(*) AS n FROM giveaways WHERE ended_at IS NULL AND ends_at > ? AND lower(host) = lower(?)').bind(now, session.name).first();
      if (Number(mine && mine.n) >= GIVEAWAY_HOST_LIVE_MAX) {
        return json({ ok: false, error: 'host_limit', message: 'You can host up to 3 live giveaways at once.' }, 400);
      }
      const endsAt = now + hours * 3600000;
      await env.DB.prepare('INSERT INTO giveaways (host, title, value, min_level, ends_at, created_at, ended_at, pet_uid) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)')
        .bind(session.name, title, value, minLevel, endsAt, now, petUid)
        .run();
      try {
        await env.DB.prepare('DELETE FROM giveaway_entries WHERE giveaway_id IN (SELECT id FROM giveaways WHERE ends_at < ?)').bind(now - GIVEAWAY_KEEP_MS).run();
        await env.DB.prepare('DELETE FROM giveaways WHERE ends_at < ?').bind(now - GIVEAWAY_KEEP_MS).run();
      } catch (pruneError) {}
      const created = await giveawaysPayload(env, session);
      const featured = created.giveaways.find(function (g) { return Number(g.id) === Number(created.featured); });
      created.message = (featured && String(featured.host || '').toLowerCase() === session.name.toLowerCase()) ? 'Giveaway is live on the Home banner!' : 'Your giveaway is live on the Giveaways page!';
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
        const lv = Math.max(1, Math.min(GIVEAWAY_LEVEL_READ_MAX, Math.floor(Number(body && body.lv) || 1)));
        const need = Math.max(1, Math.min(GIVEAWAY_LEVEL_READ_MAX, Math.floor(Number(row.min_level) || 1)));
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

/* Test money must never sit on the leaderboard: clear the player's rows when an owner gives or removes test gems. */
async function testMoneyClearBoard(env, name) {
  try {
    await ensureLeaderboardSchema(env);
    await env.DB.prepare('DELETE FROM leaderboard WHERE lower(name) = lower(?)').bind(String(name || '')).run();
  } catch (error) {}
}

async function testMoneyUsers(env) {
  const result = await env.DB.prepare(
    'SELECT name, amount, rev, updated_at, updated_by FROM test_money WHERE amount > 0 ORDER BY amount DESC, name COLLATE NOCASE ASC LIMIT 500'
  ).all();
  const rows = Array.isArray(result.results) ? result.results : [];
  return rows.map(testMoneyRowOut).filter((user) => user.name && user.amount > 0);
}

/* Players an owner can pick from in the admin test gems card. */
async function testMoneyPlayerNames(env) {
  const out = new Map();
  const add = (raw) => {
    const name = String(raw == null ? '' : raw).trim();
    if (!TESTMONEY_NAME_RE.test(name)) return;
    const key = name.toLowerCase();
    if (!out.has(key)) out.set(key, name);
  };
  const queries = [
    "SELECT DISTINCT username AS name FROM wallet_users WHERE username IS NOT NULL AND username <> '' LIMIT 1000",
    'SELECT name FROM test_money WHERE amount > 0 LIMIT 500',
    'SELECT name FROM owners LIMIT 100',
    'SELECT name FROM testers LIMIT 100',
    'SELECT DISTINCT name FROM leaderboard LIMIT 500'
  ];
  for (const sql of queries) {
    try {
      const result = await env.DB.prepare(sql).all();
      for (const row of ((result && result.results) || [])) add(row && row.name);
    } catch (error) {}
  }
  return Array.from(out.values()).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())).slice(0, 1000);
}

async function testMoneyPayload(env, session, isOwner) {
  const me = await testMoneyRow(env, session.name);
  const payload = {
    ok: true,
    shared: true,
    me: { name: session.name, amount: me.amount, rev: me.rev }
  };
  if (isOwner) {
    payload.users = await testMoneyUsers(env);
    payload.players = await testMoneyPlayerNames(env);
  }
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
      await testMoneyClearBoard(env, current.name || name);
      return json(await testMoneyPayload(env, session, true));
    }
    if (action === 'remove') {
      await env.DB.prepare(
        'INSERT INTO test_money (name, amount, rev, updated_at, updated_by) VALUES (?, 0, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET amount = 0, rev = excluded.rev, updated_at = excluded.updated_at, updated_by = excluded.updated_by'
      ).bind(current.name || name, rev, at, session.name).run();
      await testMoneyClearBoard(env, current.name || name);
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

/* =====================================================================
   Shared wallet + Roblox bot API
   ---------------------------------------------------------------------
   The page keeps playing locally, but gems and pets now live in D1, so a
   deposit made by a bot shows up on every device and a withdrawal is a real
   job a bot picks up.

   Two secrets are read from the Worker environment:
     BOT_API_KEY    the key the Lua bots send in X-Bot-Key
     WALLET_SECRET  signs the per-user wallet token

   If either is missing, or DB is not bound, every /api/wallet and /api/bot
   route answers wallet_not_configured and the page stays in local mode. A
   deploy without secrets therefore behaves exactly like today.
   ===================================================================== */

// Cosmic Values, same numbers the site already uses for the Shop.
// Refresh by replacing this array with a newer export:
//   [name, variant, value, category, thumbnailAssetId]
const COSMIC_CATALOG = [
  ["Huge Bandana Shiba","Normal",20660000,"h","122819794900124"],
  ["Huge Marshmallow Kitsune","Normal",21410000,"h","95357265380757"],
  ["Huge Cocoa Husky","Normal",22470000,"h","98067094223954"],
  ["Huge Present Dragon","Normal",22700000,"h","78320766313104"],
  ["Huge Arcade Dog","Normal",22890000,"h","102621669325796"],
  ["Huge Jaguar","Normal",24110000,"h","121900456724248"],
  ["Huge Triceratops","Normal",24910000,"h","18758757156"],
  ["Huge Doodle Fairy","Normal",25400000,"h","14976404766"],
  ["Huge Hi-Tech Tiger","Normal",25710000,"h","16472006999"],
  ["Huge Origami Bunny","Normal",27370000,"h","83483274094182"],
  ["Huge Snow Crab","Normal",27390000,"h","115554189574949"],
  ["Huge Brain","Normal",27390000,"h","88763930700070"],
  ["Huge Guard Elephant","Normal",421270000,"h","108878629884134"],
  ["Huge Temporal Owl","Normal",420080000,"h","18882992626"],
  ["Huge Starry Eye Bunny","Normal",623600000,"h","85579743157375"],
  ["Huge Clover Deer","Normal",366660000,"h","79851172093222"],
  ["Huge Hippo","Normal",611280000,"h","14976456459"],
  ["Huge Honey Bear","Normal",285540000,"h","83794143197410"],
  ["Huge Hot Cocoa Cow","Normal",206290000,"h","94419678057049"],
  ["Huge Stingray","Normal",643510000,"h","74045348274896"],
  ["Huge Evil Raven","Normal",491590000,"h","125919373287917"],
  ["Golden Huge Pixel Bee","Golden",469670000,"h","127334098152762"],
  ["Rainbow Huge Garlic Chick","Rainbow",748140000,"h","93810133594496"],
  ["Rainbow Huge Potted Puppy","Rainbow",1470000000,"h","85564702465818"],
  ["Golden Huge Alebrije Crocodile","Golden",672870000,"h","71682696234687"],
  ["Huge Anime Agony","Normal",40650000000,"h","14976351312"],
  ["Violet Huge Chroma Doodle Axolotl","Normal",39670000000,"h","104790531635237"],
  ["Huge Grim Reaper","Normal",39540000000,"h","14976567210"],
  ["Golden Huge Marshmallow Kitsune","Golden",22010000,"h","71254647124343"],
  ["Golden Huge Cocoa Husky","Golden",22080000,"h","113125211473294"],
  ["Golden Huge Rhino","Golden",22190000,"h","115141491208564"],
  ["Rainbow Huge Marshmallow Kitsune","Rainbow",55910000,"h","95357265380757"],
  ["Rainbow Huge Present Dragon","Rainbow",57980000,"h","78320766313104"],
  ["Rainbow Huge Cocoa Husky","Rainbow",60850000,"h","98067094223954"],
  ["Shiny Huge Arcade Dog","Shiny",32900000,"h","102621669325796"],
  ["Shiny Huge Doodle Fairy","Shiny",36740000,"h","14976404766"],
  ["Titanic Pineapple Dog","Normal",1510000000,"t","99869089555079"],
  ["Titanic Jelly Dragon","Normal",1530000000,"t","16483343520"],
  ["Titanic Neon Skeleton Cat","Normal",1540000000,"t","88165407507513"],
  ["Titanic SpongeBob SquarePants","Normal",1600000000,"t","18313091924"],
  ["Titanic North Pole Unicorn","Normal",1960000000,"t","127223502497366"],
  ["Titanic Lucky Surprise Dragon","Normal",41250000000,"t","100235129236747"],
  ["Titanic Soccerball Trophy Angelus","Normal",41240000000,"t","123776060404900"],
  ["Golden Titanic Pineapple Dog","Golden",1120000000,"t","111720551893954"],
  ["Rainbow Titanic Pineapple Dog","Rainbow",3700000000,"t","99869089555079"],
  ["Shiny Titanic Pineapple Dog","Shiny",2010000000,"t","99869089555079"],
  ["Gargantuan Chrome Unicorn","Normal",1710000000,"g","84321764737281"],
  ["Gargantuan Glass Squid","Normal",1990000000,"g","114884121622306"],
  ["Gargantuan Pumpkin Dragon","Normal",2120000000,"g","90985678887565"],
  ["Gargantuan Elf Golem","Normal",2820000000,"g","83433844494349"],
  ["Gargantuan Meebo In A Spaceship","Normal",3790000000,"g","101337487382851"],
  ["Gargantuan Ornate Dragon","Normal",40950000000,"g","75710686784680"],
  ["Gargantuan Butler Penguin","Normal",40400000000,"g","78583116090698"],
  ["Golden Gargantuan Elf Golem","Golden",2490000000,"g","91310761162733"],
  ["Sock Corgi","Normal",31300000,"x","14968334854"],
  ["Yee-haw Cat","Normal",33540000,"x","14968199662"],
  ["Punkey","Normal",160780000,"x","14968314943"],
  ["Rainbow Swirl","Normal",37170000000,"x",""],
  ["Noobortuus","Normal",36250000000,"x","14968292316"],
  ["Domortuus Astra","Normal",36130000000,"x","14968211535"],
  ["Huge Holiday Hedgehog","Normal",27490000,"h","104271630769332"],
  ["Huge Purple Dragon","Normal",27530000,"h","16251004392"],
  ["Huge Rhino","Normal",28400000,"h","70742339660994"],
  ["Huge Shadow Griffin","Normal",28940000,"h","14976546605"],
  ["Huge Pixel Chick","Normal",29310000,"h","109348174675332"],
  ["Huge Hacked Cat","Normal",29630000,"h","14976449581"],
  ["Huge Watering Can Elephant","Normal",30080000,"h","99461177184044"],
  ["Huge Guard Bat","Normal",31170000,"h","89590546365813"],
  ["Green Huge Chroma Swan","Normal",31650000,"h","109938539345401"],
  ["Huge Stunt Corgi","Normal",32720000,"h","132747851336356"],
  ["Huge Nebula Lion","Normal",32920000,"h","93555710520870"],
  ["Huge Toasty Otter","Normal",33180000,"h","79299486830482"],
  ["Huge Lemur","Normal",34140000,"h","106102265443812"],
  ["Huge Dawn Phoenix","Normal",34210000,"h","104154597023155"],
  ["Huge Party Crown Hippomelon","Normal",34500000,"h","105303258618878"],
  ["Purple Huge Chroma Snail","Normal",35090000,"h","99780016268743"],
  ["Huge Dove","Normal",35520000,"h","14976414513"],
  ["Orange Huge Chroma Unicorn","Normal",35970000,"h","137010472014317"],
  ["Huge Agony","Normal",36070000,"h","70980377575361"],
  ["Huge Werewolf","Normal",36430000,"h","99136154252309"],
  ["Huge Cyborg Dominus","Normal",38460000,"h","104018054058625"],
  ["Huge Blurred Bear Ball","Normal",39710000,"h","133058816387774"],
  ["Huge Wave Spirit","Normal",39820000,"h","101464830006395"],
  ["Huge Fox","Normal",40060000,"h","14976436421"],
  ["Huge Lucky Stacked Elephant","Normal",41580000,"h","89087946115208"],
  ["Huge Goldfish","Normal",42560000,"h","95752779695636"],
  ["Huge Lit Loris","Normal",43090000,"h","132382180739478"],
  ["Huge Stitched Bunny","Normal",44040000,"h","136374691160182"],
  ["Huge Gym Anteater","Normal",44610000,"h","113847537674540"],
  ["Huge Jetpack Cat","Normal",44660000,"h","112353118554284"],
  ["Huge Lucky Stacked Capybara","Normal",44700000,"h","100090420721243"],
  ["Huge Phantom Wolf","Normal",44740000,"h","73617612474545"],
  ["Huge Dumpling Axolotl","Normal",45190000,"h","105941035256102"],
  ["Huge Frostbyte Snowman","Normal",45310000,"h","97928657452308"],
  ["Huge Festive Walrus","Normal",45530000,"h","130656165679355"],
  ["Huge Robber Cat","Normal",45550000,"h","17604035571"],
  ["Huge Marshmallow Agony","Normal",45840000,"h","14976486981"],
  ["Huge Tropical Toucan","Normal",45960000,"h","18644414181"],
  ["Huge Hell Rock","Normal",489780000,"h","14976455394"],
  ["Huge Cat","Normal",17900000000,"h","14976374906"],
  ["Huge Dog","Normal",86270000,"h","14976397743"],
  ["Huge Corgi","Normal",545920000,"h","14976386115"],
  ["Huge Panda","Normal",3950000000,"h","86383655760798"],
  ["Huge Bear","Normal",642300000,"h","14976361884"],
  ["Huge Tiger","Normal",628230000,"h","112696532423668"],
  ["Huge Penguin","Normal",292170000,"h","118584949011008"],
  ["Huge Kraken","Normal",431290000,"h","14976473284"],
  ["Huge Evil Deer","Normal",20620000000,"h","105420679784540"],
  ["Huge Unicorn","Normal",509760000,"h","14976573179"],
  ["Huge Angel Cow","Normal",273820000,"h","136952666611096"],
  ["Huge Starry Owl","Normal",505040000,"h","75830065128767"],
  ["Huge Dragon","Normal",387800000,"h","14976414803"],
  ["Huge Axolotl","Normal",35930000000,"h","14976357246"],
  ["Huge Cosmic Axolotl","Normal",498130000,"h","15201636161"],
  ["Huge Celestial Dragon","Normal",331460000,"h","15163489240"],
  ["Huge Black Hole Kitsune","Normal",488030000,"h","17285736637"],
  ["Huge Angel Cat","Normal",21850000000,"h","15281990207"],
  ["Titanic Starlight Pony","Normal",10330000000,"t","130735528136584"],
  ["Titanic Crackling Dragon","Normal",31860000000,"t","83961459866368"],
];


const WALLET_GEM_MIN_WITHDRAW = 1e6;
const WALLET_MAX_GEMS = 1e15;
const WALLET_WAGER_MULT = 1;
const WALLET_BOT_OFFLINE_MS = 60 * 1000;
const BOT_ACTIVITY_TOUCH_MS = 10 * 1000;
const WALLET_JOIN_LINK = 'https://www.roblox.com/games/8737899170';
const WALLET_BOT_LOG_KEEP = 300;
let walletSchemaReady = false;

/* ---------- pet values: live in-game RAP (PS99 biggamesapi), Cosmic catalogue as fallback ----------
   RAP comes from https://ps99.biggamesapi.io/api/rap: one row per pet id + pt (0 normal,
   1 golden, 2 rainbow) + sh (shiny), value in gems. PET_VARIANTS packs those six variants
   per pet id. Every Huge, Titanic and Gargantuan pet gets all six variants: missing variants
   and Huge/Titanic/Gargantuan chroma pets (median across cv rows) use estimated prices from
   the live variant ratios. A compact snapshot is kept in D1 (pet_values_cache) so a deposit
   reads one small row, not the feed. */
const PET_RAP_URL = 'https://ps99.biggamesapi.io/api/rap';
const PET_COLLECTION_URL = 'https://ps99.biggamesapi.io/api/collection/Pets';
const PET_VALUES_TTL_MS = 10 * 60 * 1000;
const PET_VALUES_RETRY_MS = 30 * 1000;
const PET_VARIANTS = [
  { key: 'Normal', prefix: '' },
  { key: 'Golden', prefix: 'Golden' },
  { key: 'Rainbow', prefix: 'Rainbow' },
  { key: 'Shiny', prefix: 'Shiny' },
  { key: 'Shiny Golden', prefix: 'Shiny Golden' },
  { key: 'Shiny Rainbow', prefix: 'Shiny Rainbow' },
];
const PET_HTG_CATS = { h: 1, t: 1, g: 1 };
const PET_VALUES_CACHE_VERSION = 3;
let petValuesMem = { at: 0, data: null, retryAt: 0, pending: null };
let petValuesSchemaReady = false;

function petVariantIndex(pt, sh) {
  const p = Number(pt) === 1 ? 1 : Number(pt) === 2 ? 2 : 0;
  return (sh ? 3 : 0) + p;
}
function petVariantByName(variant) {
  const v = String(variant || 'Normal').trim().toLowerCase();
  for (let i = 0; i < PET_VARIANTS.length; i++) if (PET_VARIANTS[i].key.toLowerCase() === v) return i;
  return 0;
}
function petShTruthy(v) {
  return v === true || v === 1 || v === '1' || v === 'true' || v === 'yes';
}
function petCatCode(name, colCat) {
  const c = String(colCat || '').toLowerCase();
  if (c === 'h' || c === 'huge' || /^huge\s/i.test(name)) return 'h';
  if (c === 't' || c === 'titanic' || /^titanic\s/i.test(name)) return 't';
  if (c === 'g' || c === 'gargantuan' || /^gargantuan\s/i.test(name)) return 'g';
  if (c === 'x' || c === 'exclusive') return 'x';
  return 'p';
}
function petThumbId(v) {
  const m = String(v == null ? '' : v).match(/(\d+)\s*$/);
  return m ? m[1] : '';
}
function petStripPrefix(name) {
  const s = String(name == null ? '' : name).trim();
  const m = s.match(/^(?:(?:shiny|golden|rainbow)\s+)+/i);
  return m ? s.slice(m[0].length) : s;
}
function petPrefixVariant(name) {
  const m = String(name || '').toLowerCase().match(/^(?:(?:shiny|golden|rainbow)\s+)+/);
  if (!m) return 0;
  const words = m[0].trim().split(/\s+/);
  const sh = words.indexOf('shiny') !== -1 ? 1 : 0;
  const pt = words.indexOf('golden') !== -1 ? 1 : (words.indexOf('rainbow') !== -1 ? 2 : 0);
  return petVariantIndex(pt, sh);
}
function petDisplayName(base, idx) {
  const v = PET_VARIANTS[idx] || PET_VARIANTS[0];
  return v.prefix ? (v.prefix + ' ' + base) : base;
}
function petEntryEnsure(map, rawName) {
  const name = String(rawName == null ? '' : rawName).replace(/\s+/g, ' ').trim();
  if (!name) return null;
  const key = name.toLowerCase();
  let p = map.get(key);
  if (!p) { p = { name: name, cat: '', thumb: '', gold: '', rap: false, chroma: false, values: [0, 0, 0, 0, 0, 0] }; map.set(key, p); }
  return p;
}
function petMedian(arr) {
  if (!arr.length) return 0;
  const s = arr.slice().sort(function (a, b) { return a - b; });
  return s[Math.floor(s.length / 2)];
}
/* Every Huge, Titanic and Gargantuan pet gets all six variants. A variant without live RAP is
   estimated from the same pet's live variant value and the median live variant ratios. */
function petFillMissingVariants(out) {
  const htg = [];
  for (const p of out.pets.values()) if (PET_HTG_CATS[p.cat]) htg.push(p);
  if (!htg.length) return;
  const factors = [1, 1.08, 5.41, 5.92, 24.31, 112.31];
  for (let i = 1; i < 6; i++) {
    const ratios = [];
    for (const p of out.pets.values()) {
      if (p.chroma || !(p.values[0] > 0) || !(p.values[i] > 0)) continue;
      ratios.push(p.values[i] / p.values[0]);
    }
    const med = petMedian(ratios);
    if (med > 0) factors[i] = med;
  }
  const catNormals = { h: [], t: [], g: [] };
  for (const p of htg) if (!p.chroma && p.values[0] > 0) catNormals[p.cat].push(p.values[0]);
  const catMed = { h: petMedian(catNormals.h) || 1, t: petMedian(catNormals.t) || 1, g: petMedian(catNormals.g) || 1 };
  for (const p of htg) {
    const v = p.values;
    let anchor = -1;
    for (let i = 0; i < 6; i++) if (v[i] > 0 && (anchor < 0 || factors[i] < factors[anchor])) anchor = i;
    if (anchor < 0) {
      const base = catMed[p.cat] || 1;
      for (let i = 0; i < 6; i++) if (!(v[i] > 0)) v[i] = Math.max(1, Math.round(base * factors[i]));
    } else {
      for (let i = 0; i < 6; i++) if (!(v[i] > 0)) v[i] = Math.max(1, Math.round(v[anchor] * factors[i] / factors[anchor]));
    }
  }
}
function buildPetValues(rapData, collectionData, source) {
  const out = { source: source || 'rap', at: Date.now(), pets: new Map() };
  for (const row of (Array.isArray(collectionData) ? collectionData : [])) {
    const cd = (row && row.configData) || {};
    const p = petEntryEnsure(out.pets, row && (row.configName || cd.name));
    if (!p) continue;
    const cat = petCatCode(p.name, row.category);
    if (cat !== 'p' || !p.cat) p.cat = cat;
    const th = petThumbId(cd.thumbnail);
    if (th && !p.thumb) p.thumb = th;
    const gold = petThumbId(cd.goldenThumbnail);
    if (gold && !p.gold) p.gold = gold;
  }
  const rapRows = (Array.isArray(rapData) ? rapData : []).filter((row) => row && (!row.category || row.category === 'Pet') && row.configData);
  /* Chroma pets carry cv (1-6) on top of pt/sh. Huge/Titanic/Gargantuan chroma pets use the
     median across their cv rows; other chroma pets are ignored. */
  const chromaIds = new Set();
  const chromaRows = new Map();
  for (const row of rapRows) if (Number(row.configData.cv) > 0 && row.configData.id) chromaIds.add(String(row.configData.id).toLowerCase());
  for (const row of rapRows) {
    const cd = row.configData;
    const p = petEntryEnsure(out.pets, cd.id);
    if (!p) continue;
    p.rap = true;
    if (!p.cat) p.cat = petCatCode(p.name, '');
    const value = Math.max(0, Math.floor(Number(row.value) || 0));
    if (chromaIds.has(p.name.toLowerCase())) {
      p.chroma = true;
      if (!(value > 0)) continue;
      const idx = petVariantIndex(cd.pt, petShTruthy(cd.sh));
      const key = p.name.toLowerCase() + '|' + idx;
      if (!chromaRows.has(key)) chromaRows.set(key, []);
      chromaRows.get(key).push(value);
      continue;
    }
    if (value > 0) {
      const idx = petVariantIndex(cd.pt, petShTruthy(cd.sh));
      if (value > p.values[idx]) p.values[idx] = value;
    }
  }
  /* Huge/Titanic/Gargantuan chroma pets use the median price across their chroma levels. */
  for (const [key, arr] of chromaRows) {
    const cut = key.lastIndexOf('|');
    const idx = Number(key.slice(cut + 1));
    const p = out.pets.get(key.slice(0, cut));
    if (!p || !PET_HTG_CATS[p.cat]) continue;
    const med = petMedian(arr);
    if (med > 0 && med > p.values[idx]) p.values[idx] = med;
  }
  /* Cosmic entries give values and icons only to pets the live feed does not list at all;
     a pet the feed lists with no/zero RAP is never given a Cosmic price. */
  for (const row of COSMIC_CATALOG) {
    const raw = String(row[0] || '');
    const idx = petVariantByName(row[1]);
    const p = petEntryEnsure(out.pets, idx === 0 ? raw : petStripPrefix(raw));
    if (!p) continue;
    const cc = String(row[3] || '');
    if (cc && (!p.cat || p.cat === 'p')) p.cat = (cc === 'h' || cc === 't' || cc === 'g' || cc === 'x') ? cc : petCatCode(p.name, cc);
    const th = petThumbId(row[4]);
    if (th && !p.thumb) p.thumb = th;
    if (p.rap || p.chroma) continue;
    const value = Math.max(0, Math.floor(Number(row[2]) || 0));
    if (value > 0 && p.values[idx] <= 0) p.values[idx] = value;
  }
  petFillMissingVariants(out);
  return out;
}
function petValuesPack(data) {
  const lines = [];
  for (const p of data.pets.values()) {
    const v = p.values;
    if (!(v[0] > 0 || v[1] > 0 || v[2] > 0 || v[3] > 0 || v[4] > 0 || v[5] > 0)) continue;
    lines.push([String(p.name).replace(/[\t\r\n]+/g, ' '), v[0], v[1], v[2], v[3], v[4], v[5], p.cat || '', p.thumb || '', p.gold || ''].join('\t'));
  }
  return JSON.stringify({ v: PET_VALUES_CACHE_VERSION, at: data.at || Date.now(), source: data.source || 'rap' }) + '\n' + lines.join('\n');
}
function petValuesUnpack(text) {
  if (typeof text !== 'string') return null;
  const nl = text.indexOf('\n');
  if (nl < 0) return null;
  let head;
  try { head = JSON.parse(text.slice(0, nl)); } catch (e) { return null; }
  if (!head || head.v !== PET_VALUES_CACHE_VERSION) return null;
  const out = { source: (head && head.source) || 'rap', at: Number(head && head.at) || 0, pets: new Map() };
  for (const line of text.slice(nl + 1).split('\n')) {
    if (!line) continue;
    const c = line.split('\t');
    const p = petEntryEnsure(out.pets, c[0]);
    if (!p) continue;
    for (let i = 0; i < 6; i++) p.values[i] = Math.max(0, Math.floor(Number(c[1 + i]) || 0));
    p.cat = c[7] || '';
    p.thumb = c[8] || '';
    p.gold = c[9] || '';
  }
  return out.pets.size ? out : null;
}
async function ensurePetValuesSchema(env) {
  if (petValuesSchemaReady || !env || !env.DB) return;
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS pet_values_cache (id INTEGER PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL)').run();
    petValuesSchemaReady = true;
  } catch (e) {}
}
async function readPetValuesCache(env) {
  if (!env || !env.DB) return null;
  try {
    await ensurePetValuesSchema(env);
    const row = await env.DB.prepare('SELECT data, updated_at FROM pet_values_cache WHERE id = 1').first();
    if (!row || !row.data) return null;
    const data = petValuesUnpack(row.data);
    if (!data) return null;
    data.at = Number(row.updated_at) || data.at;
    return data;
  } catch (e) { return null; }
}
async function writePetValuesCache(env, data) {
  if (!env || !env.DB) return;
  try {
    await ensurePetValuesSchema(env);
    await env.DB.prepare(
      'INSERT INTO pet_values_cache (id, data, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at'
    ).bind(petValuesPack(data), data.at || Date.now()).run();
  } catch (e) {}
}
async function fetchPetJson(url, ms) {
  const c = new AbortController();
  const t = setTimeout(function () { c.abort(); }, ms || 9000);
  try {
    const r = await fetch(url, { cache: 'no-store', signal: c.signal, headers: { Accept: 'application/json' } });
    if (!r.ok) return null;
    return await r.json().catch(function () { return null; });
  } catch (e) { return null; } finally { clearTimeout(t); }
}
async function fetchPetValuesLive() {
  const both = await Promise.all([
    fetchPetJson(PET_RAP_URL, 9000),
    fetchPetJson(PET_COLLECTION_URL, 9000).catch(function () { return null; }),
  ]);
  const rap = both[0], col = both[1];
  if (!rap || !Array.isArray(rap.data)) return null;
  const built = buildPetValues(rap.data, col && Array.isArray(col.data) ? col.data : [], 'rap');
  return built.pets.size ? built : null;
}
function fixturePetValues(env) {
  const raw = env && env.PET_VALUES_JSON;
  if (raw == null) return null;
  let obj = raw;
  if (typeof raw === 'string') { try { obj = JSON.parse(raw); } catch (e) { obj = null; } }
  if (!obj) return null;
  const rap = Array.isArray(obj) ? obj : (Array.isArray(obj.data) ? obj.data : []);
  const col = !Array.isArray(obj) && Array.isArray(obj.pets) ? obj.pets : [];
  return buildPetValues(rap, col, 'rap');
}

/* cacheOnly: the deposit path never waits on the live feed when a snapshot is in memory.
   noFetch: never starts a network fetch (used by /api/bots). */
async function getPetValues(env, opts) {
  opts = opts || {};
  const fixture = fixturePetValues(env);
  if (fixture) return fixture;
  const now = Date.now();
  const mem = petValuesMem.data;
  if (mem && now - mem.at < PET_VALUES_TTL_MS) return mem;
  if (petValuesMem.pending) return petValuesMem.pending;
  if (opts.noFetch) {
    const cached0 = await readPetValuesCache(env);
    if (cached0) { petValuesMem = { at: cached0.at, data: cached0, retryAt: petValuesMem.retryAt || 0, pending: null }; return cached0; }
    return mem || buildPetValues([], [], 'cosmic');
  }
  const cached = await readPetValuesCache(env);
  if (cached && now - cached.at < PET_VALUES_TTL_MS) {
    petValuesMem = { at: cached.at, data: cached, retryAt: 0, pending: null };
    return cached;
  }
  /* Refreshes come from /api/bot/rap (the bot loads it every 5 minutes) and /api/values;
     a stale snapshot is used for a deposit instead of waiting on the network. */
  if (opts.cacheOnly && mem) return mem;
  if (mem && petValuesMem.retryAt > now) return mem;
  const stale = (mem && mem.pets.size) ? mem : cached;
  return startPetValuesRefresh(env, stale);
}
function startPetValuesRefresh(env, stale) {
  const pending = (async function () {
    let live = null;
    try { live = await fetchPetValuesLive(); } catch (e) { live = null; }
    if (live) {
      petValuesMem = { at: live.at, data: live, retryAt: 0, pending: null };
      await writePetValuesCache(env, live);
      return live;
    }
    const fallback = (stale && stale.pets.size) ? stale : (petValuesMem.data && petValuesMem.data.pets.size ? petValuesMem.data : buildPetValues([], [], 'cosmic'));
    petValuesMem = { at: fallback.at || 0, data: fallback, retryAt: Date.now() + PET_VALUES_RETRY_MS, pending: null };
    return fallback;
  })();
  petValuesMem.pending = pending;
  return pending.finally(function () { if (petValuesMem.pending === pending) petValuesMem.pending = null; });
}

/* Price one pet from the player's trade or mailbox. pt 0 = normal, 1 = golden, 2 = rainbow; sh = shiny.
   The variant must match exactly (no Normal fallback); returns null when there is no positive RAP value. */
function petPriceOf(data, rawName, pt, sh, variant) {
  if (!data || !data.pets) return null;
  const raw = String(rawName == null ? '' : rawName).replace(/\s+/g, ' ').trim();
  if (!raw) return null;
  let idx = null;
  if (pt !== undefined && pt !== null && pt !== '') idx = petVariantIndex(pt, petShTruthy(sh));
  else if (sh !== undefined && sh !== null && sh !== '') idx = petVariantIndex(0, petShTruthy(sh));
  else if (variant !== undefined && variant !== null && variant !== '') idx = petVariantByName(variant);
  let p = data.pets.get(raw.toLowerCase());
  if (!p) {
    const base = petStripPrefix(raw);
    if (base && base.toLowerCase() !== raw.toLowerCase()) {
      p = data.pets.get(base.toLowerCase());
      if (p && idx === null) idx = petPrefixVariant(raw);
    }
  }
  if (!p) return null;
  if (idx === null) idx = 0;
  const value = Math.max(0, Math.floor(Number(p.values[idx]) || 0));
  if (!(value > 0)) return null;
  return { base: p.name, variant: PET_VARIANTS[idx].key, name: petDisplayName(p.name, idx), value: value, cat: p.cat, thumb: p.thumb };
}

function walletConfigured(env) {
  return Boolean(env && env.DB && env.BOT_API_KEY && env.WALLET_SECRET);
}

function walletNotConfigured() {
  return json({ ok: false, error: 'wallet_not_configured', message: 'The shared wallet is not set up yet.' }, 503);
}

async function ensureWalletSchema(env) {
  if (walletSchemaReady) return;
  const __stmts = ([
    env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS wallet_users (roblox_id TEXT PRIMARY KEY, username TEXT, gems INTEGER NOT NULL DEFAULT 0, wagered INTEGER NOT NULL DEFAULT 0, deposited INTEGER NOT NULL DEFAULT 0, deposit_left INTEGER NOT NULL DEFAULT 0, sync_rev INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)'
    ),
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS wallet_pets (uid TEXT PRIMARY KEY, roblox_id TEXT NOT NULL, name TEXT NOT NULL, variant TEXT NOT NULL DEFAULT 'Normal', value INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'owned', created_at INTEGER NOT NULL)"
    ),
    env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS wallet_deposits (uuid TEXT PRIMARY KEY, roblox_id TEXT NOT NULL, kind TEXT NOT NULL, pet TEXT, variant TEXT, qty INTEGER NOT NULL DEFAULT 0, value INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, source TEXT, created_at INTEGER NOT NULL)'
    ),
    env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS wallet_withdrawals (id TEXT PRIMARY KEY, roblox_id TEXT NOT NULL, username TEXT, type TEXT NOT NULL, amount INTEGER NOT NULL DEFAULT 0, pet_uid TEXT, pet_name TEXT, pt INTEGER NOT NULL DEFAULT 0, sh INTEGER NOT NULL DEFAULT 0, transport TEXT NOT NULL, status TEXT NOT NULL, bot TEXT, reason TEXT, created_at INTEGER NOT NULL, paid_at INTEGER)'
    ),
    env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS wallet_bots (name TEXT PRIMARY KEY, last_seen INTEGER NOT NULL, gems INTEGER, version TEXT, stage TEXT, role TEXT, transport TEXT)'
    ),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS wallet_bot_stock (bot TEXT NOT NULL, pet TEXT NOT NULL, pt INTEGER NOT NULL DEFAULT 0, sh INTEGER NOT NULL DEFAULT 0, qty INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY (bot, pet, pt, sh))'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS wallet_bot_held (pet TEXT NOT NULL, pt INTEGER NOT NULL DEFAULT 0, sh INTEGER NOT NULL DEFAULT 0, qty INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY (pet, pt, sh))'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS wallet_bot_gems (bot TEXT PRIMARY KEY, gems INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)'),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS market_listings (id TEXT PRIMARY KEY, seller_id TEXT NOT NULL, seller TEXT NOT NULL, owner_item_id TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, variant TEXT NOT NULL DEFAULT 'Normal', value INTEGER NOT NULL DEFAULT 0, asset TEXT NOT NULL DEFAULT '', stock INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)"),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS market_listings_seller ON market_listings (seller_id)'),
    env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS wallet_bot_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, bot TEXT NOT NULL, at INTEGER NOT NULL, level TEXT, tag TEXT, msg TEXT)'
    ),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS wallet_queue (kind TEXT NOT NULL, roblox_id TEXT NOT NULL, username TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (kind, roblox_id))'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS wallet_queue_order ON wallet_queue (kind, created_at)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS wallet_game_credit (roblox_id TEXT PRIMARY KEY, credit INTEGER NOT NULL DEFAULT 0, pet_credit INTEGER NOT NULL DEFAULT 0, last_report INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS wallet_pets_owner ON wallet_pets (roblox_id, status)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS wallet_wd_owner ON wallet_withdrawals (roblox_id, created_at)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS wallet_wd_queue ON wallet_withdrawals (status, bot)'),
  ]);
  if (typeof env.DB.batch === 'function') {
    await env.DB.batch(__stmts);
  } else {
    for (const __s of __stmts) await __s.run();
  }
  try { await env.DB.prepare('ALTER TABLE wallet_users ADD COLUMN sync_rev INTEGER NOT NULL DEFAULT 0').run(); } catch (e) {}
  try { await env.DB.prepare('ALTER TABLE wallet_users ADD COLUMN deposit_left INTEGER NOT NULL DEFAULT 0').run(); } catch (e) {}
  try { await env.DB.prepare('ALTER TABLE wallet_users ADD COLUMN wager_reset INTEGER NOT NULL DEFAULT 0').run(); } catch (e) {}
  walletSchemaReady = true;
}

/* ---------- tokens ---------- */
async function walletSign(secret, value) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function walletIssueToken(env, robloxId) {
  const sig = await walletSign(env.WALLET_SECRET, String(robloxId));
  return String(robloxId) + '.' + sig.slice(0, 32);
}

async function walletReadToken(env, request) {
  const header = String(request.headers.get('Authorization') || '');
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : String(request.headers.get('X-Wallet-Token') || '').trim();
  const dot = token.indexOf('.');
  if (dot < 1) return null;
  const robloxId = token.slice(0, dot);
  if (!/^\d{3,20}$/.test(robloxId)) return null;
  const want = (await walletSign(env.WALLET_SECRET, robloxId)).slice(0, 32);
  if (token.slice(dot + 1) !== want) return null;
  return robloxId;
}

function cleanRobloxId(value) {
  const id = String(value == null ? '' : value).trim();
  return /^\d{3,20}$/.test(id) ? id : '';
}

function cleanWalletName(value) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 32);
}
/* Pet names are longer than usernames ("Shiny Rainbow Gargantuan ..."), so they get their own limit. */
function cleanPetName(value) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 64);
}

function cleanWalletKey(value) {
  const key = String(value == null ? '' : value).trim();
  return /^[A-Za-z0-9_.:-]{1,96}$/.test(key) ? key : '';
}

function walletInt(value) {
  const num = Math.floor(Number(value) || 0);
  return Number.isFinite(num) ? num : 0;
}
function walletChanges(res) {
  if (!res) return 0;
  if (!res.meta || res.meta.changes === undefined) return 1;
  return walletInt(res.meta.changes);
}

/* ---------- wallet reads ---------- */
/* Joining a rain needs RAIN_GAMES_NEED games played today (UTC day). */
const RAIN_GAMES_NEED = 5;
function gamesDayKey(now) { return new Date(now == null ? Date.now() : now).toISOString().slice(0, 10); }
async function rainGamesToday(env, robloxId) {
  try {
    await ensureBankSchema(env);
    const row = await env.DB.prepare('SELECT games FROM daily_games WHERE roblox_id = ? AND day = ?').bind(robloxId, gamesDayKey()).first();
    return Math.max(0, walletInt(row && row.games));
  } catch (e) { return 0; }
}
async function walletLoad(env, robloxId) {
  const user = await env.DB.prepare('SELECT * FROM wallet_users WHERE roblox_id = ?').bind(robloxId).first();
  const pets = await env.DB.prepare("SELECT uid, name, variant, value FROM wallet_pets WHERE roblox_id = ? AND status = 'owned' ORDER BY value DESC")
    .bind(robloxId)
    .all();
  const held = await env.DB.prepare("SELECT uid, name, variant, value FROM wallet_pets WHERE roblox_id = ? AND status = 'withdrawing'")
    .bind(robloxId)
    .all();
  const rawGems = user ? walletInt(user.gems) : 0;
  const gems = Math.max(0, rawGems);
  const debt = Math.max(0, -rawGems);
  const deposited = user ? walletInt(user.deposited) : 0;
  const wagered = user ? walletInt(user.wagered) : 0;
  const need = Math.round(deposited * WALLET_WAGER_MULT);
  const gamesToday = await rainGamesToday(env, robloxId);
  let levelRewards = {};
  try { levelRewards = await levelRewardsMap(env, robloxId); } catch (e) {}
  return {
    roblox_id: robloxId,
    username: user ? String(user.username || '') : '',
    rev: user ? walletInt(user.sync_rev) : 0,
    gems,
    debt,
    wagered,
    deposited,
    wager_reset: user ? walletInt(user.wager_reset) : 0,
    wager_required: need,
    wager_left: Math.max(0, need - wagered),
    pets: (pets.results || []).map((p) => ({ uid: String(p.uid), name: String(p.name), variant: String(p.variant), value: walletInt(p.value) })),
    withdrawing: (held.results || []).map((p) => ({ uid: String(p.uid), name: String(p.name), value: walletInt(p.value) })),
    games_today: gamesToday,
    games_needed: RAIN_GAMES_NEED,
    level_rewards: levelRewards,
  };
}

async function walletEnsureUser(env, robloxId, username) {
  const now = Date.now();
  await env.DB.prepare(
    'INSERT INTO wallet_users (roblox_id, username, gems, wagered, deposited, created_at) VALUES (?, ?, 0, 0, 0, ?) ON CONFLICT(roblox_id) DO NOTHING'
  )
    .bind(robloxId, cleanWalletName(username), now)
    .run();
  if (username) {
    await env.DB.prepare('UPDATE wallet_users SET username = ? WHERE roblox_id = ?').bind(cleanWalletName(username), robloxId).run();
  }
}

/* ---------- withdrawals ---------- */
/* ---------- deposit / withdraw queues ---------- */
const WALLET_QUEUE_TTL_MS = 15 * 60 * 1000;
async function walletQueueJoin(env, kind, robloxId, username) {
  const queueKind = kind === 'withdraw' ? 'withdraw' : 'deposit';
  const rid = cleanRobloxId(robloxId);
  const now = Date.now();
  if (!rid) return { kind: queueKind, position: 0, ahead: 0, count: 0, in_queue: false };
  await env.DB.prepare('DELETE FROM wallet_queue WHERE expires_at <= ?').bind(now).run();
  const existing = await env.DB.prepare('SELECT roblox_id FROM wallet_queue WHERE kind = ? AND roblox_id = ?').bind(queueKind, rid).first();
  if (existing) {
    await env.DB.prepare('UPDATE wallet_queue SET username = ?, expires_at = ? WHERE kind = ? AND roblox_id = ?')
      .bind(cleanWalletName(username), now + WALLET_QUEUE_TTL_MS, queueKind, rid).run();
  } else {
    await env.DB.prepare('INSERT INTO wallet_queue (kind, roblox_id, username, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
      .bind(queueKind, rid, cleanWalletName(username), now, now + WALLET_QUEUE_TTL_MS).run();
  }
  return await walletQueuePosition(env, queueKind, rid, now);
}
async function walletQueuePosition(env, kind, robloxId, now) {
  const rows = await env.DB.prepare('SELECT roblox_id FROM wallet_queue WHERE kind = ? AND expires_at > ? ORDER BY created_at ASC, roblox_id ASC')
    .bind(kind, now || Date.now()).all();
  const list = rows.results || [];
  const idx = list.findIndex((row) => String(row.roblox_id) === String(robloxId));
  return { kind, position: idx >= 0 ? idx + 1 : 0, ahead: idx >= 0 ? idx : 0, count: list.length, in_queue: idx >= 0 };
}
async function walletQueueLeaveKind(env, kind, robloxId) {
  await env.DB.prepare('DELETE FROM wallet_queue WHERE kind = ? AND roblox_id = ?').bind(kind, String(robloxId)).run();
}
async function walletQueueMaybeLeaveWithdraw(env, robloxId) {
  const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM wallet_withdrawals WHERE roblox_id = ? AND status IN ('queued', 'sent')").bind(String(robloxId)).first();
  if (!walletInt(left && left.n)) await walletQueueLeaveKind(env, 'withdraw', robloxId);
}

/* Any request from the bot script counts as Roblox activity; silence for WALLET_BOT_OFFLINE_MS makes it offline. */
async function botTouchActivity(request, env) {
  const name = cleanWalletKey(request.headers.get('X-Bot-Name'));
  if (!name) return;
  const now = Date.now();
  await env.DB.prepare('UPDATE wallet_bots SET last_seen = ? WHERE name = ? AND last_seen < ?').bind(now, name, now - BOT_ACTIVITY_TOUCH_MS).run();
}

async function walletPickBot(env, transport) {
  const now = Date.now();
  const rows = await env.DB.prepare('SELECT * FROM wallet_bots WHERE last_seen > ?').bind(now - WALLET_BOT_OFFLINE_MS).all();
  let best = null;
  for (const bot of rows.results || []) {
    if (String(bot.role || '') === 'deposit') continue;
    const via = String(bot.transport || 'both');
    if (via !== 'both' && via !== transport) continue;
    const load = await env.DB.prepare('SELECT COUNT(*) AS n FROM wallet_withdrawals WHERE bot = ? AND status IN (?, ?)')
      .bind(String(bot.name), 'queued', 'sent')
      .first();
    const n = walletInt(load && load.n);
    if (!best || n < best.n) best = { name: String(bot.name), n };
  }
  return best ? best.name : '';
}

async function walletReleaseHold(env, row) {
  if (!row) return;
  if (String(row.type) === 'pet' && row.pet_uid) {
    await env.DB.prepare("UPDATE wallet_pets SET status = 'owned' WHERE uid = ? AND roblox_id = ? AND status = 'withdrawing'")
      .bind(String(row.pet_uid), String(row.roblox_id)).run();
    await env.DB.prepare('UPDATE wallet_users SET sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(String(row.roblox_id)).run();
  } else if (String(row.type) === 'gems') {
    await env.DB.prepare('UPDATE wallet_users SET gems = gems + ?, sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(walletInt(row.amount), String(row.roblox_id)).run();
    await gemLog(env, String(row.roblox_id), { username: String(row.username || ''), kind: 'withdraw_refund', delta: walletInt(row.amount), detail: 'withdrawal ' + String(row.id) + ' refunded' });
  }
}

/* ---------- bot routes ---------- */
async function handleBotHeartbeat(request, env) {
  let body;
  try {
    body = await request.json();
  } catch (error) {
    return json({ ok: false, error: 'bad_request' }, 400);
  }
  const name = cleanWalletKey(body && body.bot) || cleanWalletKey(request.headers.get('X-Bot-Name'));
  if (!name) return json({ ok: false, error: 'bot name required' }, 400);
  const now = Date.now();
  await env.DB.prepare(
    'INSERT INTO wallet_bots (name, last_seen, gems, version, stage, role, transport) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET last_seen = excluded.last_seen, gems = excluded.gems, version = excluded.version, stage = excluded.stage, role = excluded.role, transport = excluded.transport'
  )
    .bind(name, now, walletInt(body.gems), String(body.version || '').slice(0, 40), String(body.stage || '').slice(0, 60), String(body.role || 'both').slice(0, 20), String(body.transport || 'both').slice(0, 20))
    .run();
  const queued = await env.DB.prepare("SELECT COUNT(*) AS n FROM wallet_withdrawals WHERE status = 'queued' AND (bot IS NULL OR bot = '' OR bot = ?)")
    .bind(name)
    .first();
  return json({ ok: true, queued: walletInt(queued && queued.n), join_link: WALLET_JOIN_LINK });
}

async function handleBotLog(request, env) {
  let body;
  try {
    body = await request.json();
  } catch (error) {
    return json({ ok: false, error: 'bad_request' }, 400);
  }
  const name = cleanWalletKey(body && body.bot) || cleanWalletKey(request.headers.get('X-Bot-Name')) || 'unknown';
  const lines = Array.isArray(body && body.lines) ? body.lines.slice(0, 100) : [];
  const now = Date.now();
  for (const line of lines) {
    await env.DB.prepare('INSERT INTO wallet_bot_logs (bot, at, level, tag, msg) VALUES (?, ?, ?, ?, ?)')
      .bind(name, now, String((line && line.level) || 'info').slice(0, 8), String((line && line.tag) || '').slice(0, 24), String((line && line.msg) || '').slice(0, 400))
      .run();
  }
  await env.DB.prepare('DELETE FROM wallet_bot_logs WHERE id NOT IN (SELECT id FROM wallet_bot_logs ORDER BY id DESC LIMIT ?)').bind(WALLET_BOT_LOG_KEEP).run();
  return json({ ok: true });
}

async function handleBotWithdrawals(request, env, url) {
  const bot = cleanWalletKey(url.searchParams.get('bot'));
  const rows = await env.DB.prepare(
    "SELECT * FROM wallet_withdrawals WHERE status IN ('queued', 'sent') ORDER BY created_at ASC LIMIT 60"
  ).all();
  const list = [];
  for (const row of rows.results || []) {
    const owner = String(row.bot || '');
    if (owner && owner !== bot) continue;
    list.push({
      id: String(row.id),
      username: String(row.username || ''),
      roblox_id: String(row.roblox_id),
      type: String(row.type),
      amount: walletInt(row.amount),
      pet_name: row.pet_name ? String(row.pet_name) : '',
      pt: walletInt(row.pt),
      sh: walletInt(row.sh) === 1,
      transport: String(row.transport || 'trade'),
      created: walletInt(row.created_at),
    });
  }
  return json({ ok: true, count: list.length, withdrawals: list });
}

async function handleBotQueue(request, env) {
  const now = Date.now();
  const pending = await env.DB.prepare("SELECT roblox_id, MAX(username) AS username, MIN(created_at) AS first_at FROM wallet_withdrawals WHERE status IN ('queued', 'sent') GROUP BY roblox_id").all();
  for (const row of pending.results || []) {
    const rid = cleanRobloxId(row.roblox_id);
    if (!rid) continue;
    const ex = await env.DB.prepare("SELECT roblox_id FROM wallet_queue WHERE kind = 'withdraw' AND roblox_id = ?").bind(rid).first();
    if (ex) {
      await env.DB.prepare("UPDATE wallet_queue SET expires_at = ? WHERE kind = 'withdraw' AND roblox_id = ?").bind(now + WALLET_QUEUE_TTL_MS, rid).run();
    } else {
      await env.DB.prepare("INSERT INTO wallet_queue (kind, roblox_id, username, created_at, expires_at) VALUES ('withdraw', ?, ?, ?, ?)").bind(rid, cleanWalletName(row.username), walletInt(row.first_at) || now, now + WALLET_QUEUE_TTL_MS).run();
    }
  }
  await env.DB.prepare('DELETE FROM wallet_queue WHERE expires_at <= ?').bind(now).run();
  const rows = await env.DB.prepare('SELECT kind, roblox_id, username, created_at FROM wallet_queue WHERE expires_at > ? ORDER BY created_at ASC, roblox_id ASC').bind(now).all();
  const counts = { deposit: 0, withdraw: 0 };
  const queue = [];
  for (const row of rows.results || []) {
    const kind = String(row.kind) === 'withdraw' ? 'withdraw' : 'deposit';
    counts[kind] += 1;
    queue.push({ kind, roblox_id: String(row.roblox_id), username: String(row.username || ''), position: counts[kind], created_at: walletInt(row.created_at) });
  }
  return json({ ok: true, counts, queue });
}

async function handleBotProcessed(request, env) {
  let body;
  try {
    body = await request.json();
  } catch (error) {
    return json({ ok: false, error: 'bad_request' }, 400);
  }
  const map = body && body.withdrawals && typeof body.withdrawals === 'object' ? body.withdrawals : {};
  let done = 0;
  for (const id of Object.keys(map).slice(0, 100)) {
    const row = await env.DB.prepare('SELECT * FROM wallet_withdrawals WHERE id = ?').bind(cleanWalletKey(id)).first();
    if (!row) continue;
    const status = String(row.status);
    if (status === 'paid') continue;
    const petRow = String(row.type) === 'pet' && row.pet_uid;
    if (status === 'queued' || status === 'sent') {
      const upd = await env.DB.prepare("UPDATE wallet_withdrawals SET status = 'paid', paid_at = ? WHERE id = ? AND status IN ('queued', 'sent')").bind(Date.now(), String(row.id)).run();
      if (!walletChanges(upd)) continue;
      if (petRow) await env.DB.prepare('DELETE FROM wallet_pets WHERE uid = ? AND roblox_id = ?').bind(String(row.pet_uid), String(row.roblox_id)).run();
      else await env.DB.prepare('UPDATE wallet_users SET sync_rev = sync_rev + 1, deposit_left = CASE WHEN deposit_left > ? THEN deposit_left - ? ELSE 0 END WHERE roblox_id = ?').bind(walletInt(row.amount), walletInt(row.amount), String(row.roblox_id)).run();
      await gemLog(env, String(row.roblox_id), { username: String(row.username || ''), kind: 'withdraw_paid', delta: 0, detail: petRow ? ('pet ' + String(row.pet_name || '') + ' sent') : ('gem withdrawal ' + String(row.id) + ' sent · ' + walletInt(row.amount) + ' gems') });
      await walletQueueMaybeLeaveWithdraw(env, row.roblox_id);
      done += 1;
      continue;
    }
    if (status === 'cancelled' || status === 'failed') {
      /* The hold was already refunded. If the bot still delivered, reverse that refund exactly once. */
      const upd = await env.DB.prepare('UPDATE wallet_withdrawals SET paid_at = ? WHERE id = ? AND paid_at IS NULL AND status IN (?, ?)').bind(Date.now(), String(row.id), 'cancelled', 'failed').run();
      if (!walletChanges(upd)) continue;
      if (petRow) {
        const petUid = String(row.pet_uid), rid = String(row.roblox_id);
        let petVal = 0;
        try {
          const pv = await getPetValues(env);
          const pt = walletInt(row.pt) === 2 ? 'Rainbow' : (walletInt(row.pt) === 1 ? 'Golden' : '');
          const variant = walletInt(row.sh) ? ('Shiny' + (pt ? ' ' + pt : '')) : (pt || 'Normal');
          const price = petPriceOf(pv, cleanPetName(row.pet_name), null, null, variant);
          petVal = Math.max(0, walletInt(price && price.value));
        } catch (e) {}
        /* A second withdrawal for the same pet must not be delivered as well. */
        await env.DB.prepare("UPDATE wallet_withdrawals SET status = 'cancelled', reason = 'Already delivered once' WHERE pet_uid = ? AND roblox_id = ? AND id <> ? AND status IN ('queued', 'sent')").bind(petUid, rid, String(row.id)).run();
        const del = await env.DB.prepare('DELETE FROM wallet_pets WHERE uid = ? AND roblox_id = ?').bind(petUid, rid).run();
        if (walletChanges(del)) {
          await env.DB.prepare('UPDATE wallet_users SET sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(rid).run();
        } else if (petVal > 0) {
          /* The pet was already paid out a second time: claw its value back as gem debt. */
          await env.DB.prepare('UPDATE wallet_users SET gems = gems - ?, sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(petVal, rid).run();
          await gemLog(env, rid, { username: String(row.username || ''), kind: 'withdraw_clawback', delta: -petVal, detail: 'pet ' + String(row.pet_name || '') + ' sent after refund · value ' + petVal });
        }
      } else if (String(row.type) === 'gems') {
        await env.DB.prepare('UPDATE wallet_users SET gems = gems - ?, sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(walletInt(row.amount), String(row.roblox_id)).run();
        await gemLog(env, String(row.roblox_id), { username: String(row.username || ''), kind: 'withdraw_clawback', delta: -walletInt(row.amount), detail: 'gem withdrawal ' + String(row.id) + ' sent after refund' });
      }
      await walletQueueMaybeLeaveWithdraw(env, row.roblox_id);
      done += 1;
    }
  }
  return json({ ok: true, processed_count: done });
}

async function handleBotFailed(request, env) {
  let body;
  try {
    body = await request.json();
  } catch (error) {
    return json({ ok: false, error: 'bad_request' }, 400);
  }
  const map = body && body.withdrawals && typeof body.withdrawals === 'object' ? body.withdrawals : {};
  let done = 0;
  for (const id of Object.keys(map).slice(0, 100)) {
    const info = map[id] || {};
    const row = await env.DB.prepare('SELECT * FROM wallet_withdrawals WHERE id = ?').bind(cleanWalletKey(id)).first();
    if (!row) continue;
    const status = String(row.status);
    if (status === 'paid' || status === 'failed' || status === 'cancelled') continue;
    const reason = String(info.reason || 'unknown').slice(0, 200);
    if (info.permanent) {
      const upd = await env.DB.prepare("UPDATE wallet_withdrawals SET status = 'failed', reason = ? WHERE id = ? AND status IN ('queued', 'sent')").bind(reason, String(row.id)).run();
      if (walletChanges(upd)) {
        await walletReleaseHold(env, row);
        await walletQueueMaybeLeaveWithdraw(env, row.roblox_id);
      }
    } else if (info.no_stock) {
      await env.DB.prepare("UPDATE wallet_withdrawals SET status = 'queued', reason = ?, bot = NULL WHERE id = ? AND status IN ('queued', 'sent')").bind(reason, String(row.id)).run();
    } else {
      await env.DB.prepare('UPDATE wallet_withdrawals SET reason = ? WHERE id = ?').bind(reason, String(row.id)).run();
    }
    done += 1;
  }
  return json({ ok: true, failed_count: done });
}

/* ---------- live PS99 RAP pricing (snapshot loader lives with the pet values block) ---------- */
async function handleBotRap(env) {
  const data = await getPetValues(env);
  const pets = [];
  for (const p of data.pets.values()) {
    for (let i = 0; i < 6; i++) {
      const value = p.values[i];
      if (!(value > 0)) continue;
      const row = { name: p.name, variant: PET_VARIANTS[i].key, value: value };
      if (i === 0 && p.thumb) row.thumbnail_id = p.thumb;
      pets.push(row);
    }
  }
  pets.sort(function (a, b) { return b.value - a.value; });
  return json({ ok: true, source: data.source, updated: data.at, count: pets.length, pets: pets });
}
async function handleBotDeposit(request, env) {
  let body;
  try {
    body = await request.json();
  } catch (error) {
    return json({ ok: false, error: 'bad_request' }, 400);
  }
  const rows = Array.isArray(body && body.deposits) ? body.deposits.slice(0, 200) : [];
  const results = {};
  const creditedOwners = new Set();
  const now = Date.now();
  const values = rows.some((row) => row && row.pet) ? await getPetValues(env, { cacheOnly: true }) : null;
  for (const row of rows) {
    const uuid = cleanWalletKey(row && row.uuid);
    if (!uuid) continue;
    if (results[uuid]) continue;
    const seen = await env.DB.prepare('SELECT uuid FROM wallet_deposits WHERE uuid = ?').bind(uuid).first();
    if (seen) {
      results[uuid] = 'duplicate';
      continue;
    }
    const robloxId = cleanRobloxId(row.roblox_id);
    if (!robloxId) {
      results[uuid] = 'invalid';
      continue;
    }
    await walletEnsureUser(env, robloxId, row.username);
    const source = String(row.source || 'bot').slice(0, 16);
    if (row.pet) {
      const price = values ? petPriceOf(values, row.pet, row.pt, row.sh, row.variant) : null;
      if (!price) {
        const rawVariant = cleanWalletName(row.variant) || PET_VARIANTS[petVariantIndex(row.pt, petShTruthy(row.sh))].key;
        let claim;
        try {
          claim = await env.DB.prepare(
            "INSERT OR IGNORE INTO wallet_deposits (uuid, roblox_id, kind, pet, variant, qty, value, status, source, created_at) VALUES (?, ?, 'pet', ?, ?, 0, 0, 'unknown_pet', ?, ?)"
          ).bind(uuid, robloxId, cleanPetName(row.pet), rawVariant, source, now).run();
        } catch (e) { claim = null; }
        results[uuid] = walletChanges(claim) ? 'unknown_pet' : 'duplicate';
        continue;
      }
      const value = Math.max(1, Math.floor(price.value));
      let claim;
      try {
        claim = await env.DB.prepare(
          "INSERT OR IGNORE INTO wallet_deposits (uuid, roblox_id, kind, pet, variant, qty, value, status, source, created_at) VALUES (?, ?, 'pet', ?, ?, 0, 0, 'pending', ?, ?)"
        ).bind(uuid, robloxId, cleanPetName(price.name), price.variant, source, now).run();
      } catch (e) { claim = null; }
      if (!walletChanges(claim)) {
        results[uuid] = 'duplicate';
        continue;
      }
      try {
        await env.DB.prepare(
          "INSERT INTO wallet_pets (uid, roblox_id, name, variant, value, status, created_at) VALUES (?, ?, ?, ?, ?, 'owned', ?)"
        ).bind('dep-' + uuid, robloxId, cleanPetName(price.name), price.variant, value, now).run();
        await env.DB.prepare("UPDATE wallet_deposits SET pet = ?, variant = ?, qty = 1, value = ?, status = 'credited' WHERE uuid = ?")
          .bind(cleanPetName(price.name), price.variant, value, uuid).run();
        await env.DB.prepare('UPDATE wallet_users SET sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(robloxId).run();
        await gemLog(env, robloxId, { at: now, username: row.username, kind: 'deposit_pet', delta: 0, detail: 'pet deposit · ' + cleanPetName(price.name) + ' (' + price.variant + ') · value ' + value + ' · ' + uuid });
        results[uuid] = 'credited';
        creditedOwners.add(robloxId);
      } catch (e) {
        try { await env.DB.prepare('DELETE FROM wallet_deposits WHERE uuid = ?').bind(uuid).run(); } catch (x) {}
        try { await env.DB.prepare("DELETE FROM wallet_pets WHERE uid = ? AND roblox_id = ? AND status = 'owned'").bind('dep-' + uuid, robloxId).run(); } catch (x) {}
        results[uuid] = 'invalid';
      }
      continue;
    }
    const qty = walletInt(row.qty);
    if (qty < 1) {
      results[uuid] = 'invalid';
      continue;
    }
    let claim;
    try {
      claim = await env.DB.prepare(
        "INSERT OR IGNORE INTO wallet_deposits (uuid, roblox_id, kind, pet, variant, qty, value, status, source, created_at) VALUES (?, ?, 'gems', NULL, NULL, ?, ?, 'pending', ?, ?)"
      ).bind(uuid, robloxId, qty, qty, source, now).run();
    } catch (e) { claim = null; }
    if (!walletChanges(claim)) {
      results[uuid] = 'duplicate';
      continue;
    }
    try {
      await env.DB.prepare('UPDATE wallet_users SET gems = gems + ?, deposited = deposited + ?, deposit_left = deposit_left + ?, sync_rev = sync_rev + 1 WHERE roblox_id = ?')
        .bind(qty, qty, qty, robloxId).run();
      await env.DB.prepare("UPDATE wallet_deposits SET status = 'credited' WHERE uuid = ?").bind(uuid).run();
      await gemLog(env, robloxId, { at: now, username: row.username, kind: 'deposit', delta: qty, detail: 'gems deposit · ' + source + ' · ' + uuid });
      results[uuid] = 'credited';
      creditedOwners.add(robloxId);
    } catch (e) {
      try { await env.DB.prepare('DELETE FROM wallet_deposits WHERE uuid = ?').bind(uuid).run(); } catch (x) {}
      results[uuid] = 'invalid';
    }
  }
  for (const rid of creditedOwners) await walletQueueLeaveKind(env, 'deposit', rid);
  const inserted = Object.keys(results).filter((k) => results[k] === 'credited').length;
  return json({ ok: true, results, inserted_count: inserted });
}

/* ---------- bot inventory stock (Huge/Titanic/Gargantuan stacks the bot holds in Roblox) ---------- */
async function handleBotInventory(request, env) {
  let body;
  try {
    body = await request.json();
  } catch (error) {
    return json({ ok: false, error: 'bad_request' }, 400);
  }
  const name = cleanWalletKey(body && body.bot) || cleanWalletKey(request.headers.get('X-Bot-Name'));
  if (!name) return json({ ok: false, error: 'bot name required' }, 400);
  const list = Array.isArray(body && body.pets) ? body.pets.slice(0, 2000) : [];
  const now = Date.now();
  const seen = new Set();
  const rows = [];
  for (const item of list) {
    const pet = cleanPetName(item && item.name);
    if (!pet) continue;
    const pt = Number(item && item.pt) === 1 ? 1 : (Number(item && item.pt) === 2 ? 2 : 0);
    const sh = petShTruthy(item && item.sh) ? 1 : 0;
    const qty = Math.max(0, Math.min(100000, walletInt(item && item.count)));
    if (!(qty > 0)) continue;
    const key = pet.toLowerCase() + '|' + pt + '|' + sh;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push([name, pet, pt, sh, qty, now]);
  }
  const stmts = [env.DB.prepare('DELETE FROM wallet_bot_stock WHERE bot = ?').bind(name)];
  for (const row of rows) {
    stmts.push(env.DB.prepare('INSERT INTO wallet_bot_stock (bot, pet, pt, sh, qty, updated_at) VALUES (?, ?, ?, ?, ?, ?)').bind(row[0], row[1], row[2], row[3], row[4], row[5]));
  }
  let reportedGems = null;
  if (body && body.gems !== undefined) {
    reportedGems = Math.max(0, Math.min(1000000000000, walletInt(body.gems)));
    stmts.push(env.DB.prepare('INSERT INTO wallet_bot_gems (bot, gems, updated_at) VALUES (?, ?, ?) ON CONFLICT(bot) DO UPDATE SET gems = excluded.gems, updated_at = excluded.updated_at').bind(name, reportedGems, now));
  }
  await env.DB.batch(stmts);
  return json({ ok: true, types: rows.length, gems: reportedGems, at: now });
}

/* Cancel every queued or sent withdrawal (refunds the holds) and clear both queue kinds. */
async function handleBotCancelAll(env) {
  await ensureWalletSchema(env);
  const rows = await env.DB.prepare("SELECT * FROM wallet_withdrawals WHERE status IN ('queued', 'sent')").all();
  let cancelled = 0;
  for (const row of rows.results || []) {
    const res = await env.DB.prepare("UPDATE wallet_withdrawals SET status = 'cancelled', reason = ? WHERE id = ? AND status IN ('queued', 'sent')")
      .bind('Cancelled by owner', String(row.id))
      .run();
    const changed = res && res.meta ? walletInt(res.meta.changes) : 1;
    if (changed > 0) {
      await walletReleaseHold(env, row);
      cancelled += 1;
    }
  }
  const del = await env.DB.prepare('DELETE FROM wallet_queue').run();
  const cleared = del && del.meta ? walletInt(del.meta.changes) : 0;
  return json({ ok: true, cancelled_withdrawals: cancelled, cleared_queue: cleared });
}

/* ---------- upgrader pool (public: bot inventory stacks minus every wallet copy) ---------- */
function upgraderSlug(value) {
  return String(value == null ? '' : value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
async function walletHoldAsideIfMissing(env, row, totals) {
  if (!row) return 0;
  const name = String(row.name || '').trim();
  const id = upgraderSlug(name);
  if (!id) return 0;
  /* When a bot already reports stock for this pet, taking the wallet copy out of a wallet returns it to the pool. */
  if (totals && totals.has(id)) return 0;
  let idx = petVariantByName(row.variant);
  if (idx === 0) { const pv = petPrefixVariant(name); if (pv) idx = pv; }
  const base = petStripPrefix(name) || name;
  if (!base) return 0;
  const pt = idx % 3, sh = idx >= 3 ? 1 : 0;
  await env.DB.prepare('INSERT INTO wallet_bot_held (pet, pt, sh, qty, updated_at) VALUES (?, ?, ?, 1, ?) ON CONFLICT(pet, pt, sh) DO UPDATE SET qty = qty + 1, updated_at = excluded.updated_at').bind(base, pt, sh, Date.now()).run();
  return 1;
}
async function upgraderStockTotals(env, values, stockOnly) {
  const stockSql = stockOnly
    ? 'SELECT pet, pt, sh, SUM(qty) AS qty FROM wallet_bot_stock GROUP BY pet, pt, sh'
    : 'SELECT pet, pt, sh, SUM(qty) AS qty FROM (SELECT pet, pt, sh, qty FROM wallet_bot_stock UNION ALL SELECT pet, pt, sh, qty FROM wallet_bot_held) GROUP BY pet, pt, sh';
  const stockRows = await env.DB.prepare(stockSql).all();
  const totals = new Map();
  for (const row of stockRows.results || []) {
    const qty = walletInt(row && row.qty);
    if (!(qty > 0)) continue;
    const base = String((row && row.pet) || '').trim();
    if (!base) continue;
    let p = values.pets.get(base.toLowerCase());
    let idx = petVariantIndex(row.pt, petShTruthy(row.sh));
    if (!p) {
      const stripped = petStripPrefix(base);
      if (stripped && stripped.toLowerCase() !== base.toLowerCase()) {
        p = values.pets.get(stripped.toLowerCase());
        if (p && petPrefixVariant(base) !== 0) idx = petPrefixVariant(base);
      }
    }
    if (!p) continue;
    const value = Math.max(0, Math.floor(Number(p.values[idx]) || 0));
    if (!(value > 0)) continue;
    const name = petDisplayName(p.name, idx);
    const id = upgraderSlug(name);
    if (!id) continue;
    const cur = totals.get(id);
    if (cur) cur.qty += qty;
    else {
      const asset = ((idx === 1 || idx === 4) && p.gold) ? p.gold : p.thumb;
      totals.set(id, { id: id, name: name, value: value, asset: asset || '', qty: qty });
    }
  }
  return totals;
}
async function handleUpgraderPets(env) {
  if (!walletConfigured(env)) return json({ ok: false, error: 'wallet_not_configured', message: 'The shared wallet is not set up yet.' }, 503);
  try {
    await ensureWalletSchema(env);
    await ensureBankSchema(env);
    const values = await getPetValues(env);
    if (!values || !values.pets) throw new Error('values_unavailable');
    const totals = await upgraderStockTotals(env, values);
    const walletRows = await env.DB.prepare("SELECT name, COUNT(*) AS n FROM wallet_pets WHERE status IN ('owned', 'withdrawing') GROUP BY name").all();
    const held = new Map();
    for (const row of walletRows.results || []) {
      const slug = upgraderSlug(row && row.name);
      if (slug) held.set(slug, (held.get(slug) || 0) + walletInt(row.n));
    }
    const pets = [];
    for (const item of totals.values()) {
      const left = Math.max(0, item.qty - (held.get(item.id) || 0));
      if (left > 0) pets.push({ id: item.id, name: item.name, value: item.value, asset: item.asset, count: left });
    }
    pets.sort(function (a, b) { return b.value - a.value; });
    const gemRow = await env.DB.prepare('SELECT COALESCE(SUM(gems), 0) AS gems FROM wallet_bot_gems').first();
    return json({ ok: true, pets: pets, gems: walletInt(gemRow && gemRow.gems) });
  } catch (e) {
    return json({ ok: false, error: 'upgrader_pool_unavailable', message: 'The item pool is not available right now.' }, 503);
  }
}
/* ---------- house gem capacity (public): gems the bots can actually pay out right now ----------
   The bots' own reported gem balance (heartbeat, else the inventory report) minus every gem
   withdrawal already queued, so a bet bigger than the bots hold is refused instead of promised. */
async function handleHouseGems(env) {
  if (!walletConfigured(env)) return json({ ok: false, error: 'wallet_not_configured', message: 'The shared wallet is not set up yet.' }, 503);
  try {
    await ensureWalletSchema(env);
    const beatRow = await env.DB.prepare('SELECT COALESCE(SUM(gems), 0) AS gems, COUNT(*) AS bots FROM wallet_bots').first();
    const invRow = await env.DB.prepare('SELECT COALESCE(SUM(gems), 0) AS gems, COUNT(*) AS bots FROM wallet_bot_gems').first();
    const owedRow = await env.DB.prepare('SELECT COALESCE(SUM(gems), 0) AS gems FROM wallet_users').first();
    const holdRow = await env.DB.prepare("SELECT COALESCE(SUM(amount), 0) AS gems FROM wallet_withdrawals WHERE type = 'gems' AND status IN ('queued', 'sent')").first();
    const reported = Math.max(walletInt(beatRow && beatRow.gems), walletInt(invRow && invRow.gems));
    const bots = walletInt(beatRow && beatRow.bots) || walletInt(invRow && invRow.bots);
    const owed = walletInt(owedRow && owedRow.gems);
    const pending = walletInt(holdRow && holdRow.gems);
    const gems = Math.max(0, reported - pending);
    return json({ ok: true, known: reported > 0, bots: bots, reported: reported, owed: owed, pending: pending, gems: gems, maxBet: Math.floor(gems / 2), at: Date.now() });
  } catch (e) {
    return json({ ok: false, error: 'house_gems_unavailable', message: 'The gem balance is not available right now.' }, 503);
  }
}
/* A lost upgrader stake leaves the player's wallet for good, even for deposited (dep-) pets.
   Pets the bot reports go back to unowned stock; other lost pets are held aside in the bot inventory. */
async function handleUpgraderLose(request, env) {
  const robloxId = await walletReadToken(env, request);
  if (!robloxId) return json({ ok: false, error: 'bad_token' }, 401);
  let body;
  try {
    body = await request.json();
  } catch (error) {
    return json({ ok: false, error: 'bad_request' }, 400);
  }
  const list = Array.isArray(body && body.pets) ? body.pets.slice(0, 20) : [];
  await ensureWalletSchema(env);
  let totals = null;
  try {
    const values = await getPetValues(env);
    if (values && values.pets) totals = await upgraderStockTotals(env, values, true);
  } catch (e) {}
  let removed = 0, lostVal = 0;
  const local = [];
  for (const item of list) {
    const uid = cleanWalletKey(item && item.uid);
    if (!uid) continue;
    const row = await env.DB.prepare("SELECT uid, name, variant, value FROM wallet_pets WHERE uid = ? AND roblox_id = ? AND status = 'owned'").bind(uid, robloxId).first();
    if (!row) continue;
    const del = await env.DB.prepare("DELETE FROM wallet_pets WHERE uid = ? AND roblox_id = ? AND status = 'owned'").bind(uid, robloxId).run();
    if (!walletChanges(del)) continue;
    removed += 1;
    lostVal += walletInt(row.value);
    await giveawayEndForPet(env, uid);
    try { await walletHoldAsideIfMissing(env, row, totals); } catch (e) {}
  }
  if (removed > 0) {
    await env.DB.prepare('UPDATE wallet_users SET sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(robloxId).run();
    await gemLog(env, robloxId, { kind: 'pet_loss', game: 'upgrader', delta: 0, detail: 'pets lost: ' + removed + ' · value ' + lostVal });
  }
  return json({ ok: true, removed: removed, local: local, wallet: await walletLoad(env, robloxId) });
}

/* ---------- site economy: shared site pool and owner bank ---------- */
let bankSchemaReady = false;
async function ensureBankReset(env) {
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS site_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)').run();
    const resetDone = await env.DB.prepare("SELECT value FROM site_meta WHERE key = 'bank_stats_reset_v1_3'").first();
    if (!resetDone) {
      await env.DB.prepare('UPDATE site_economy SET bank_held = 0, bank_lifetime = 0, bank_collected = 0, pool_gems = 0, pool_lifetime = 0, updated_at = ? WHERE id = 1').bind(Date.now()).run();
      await env.DB.prepare("INSERT OR IGNORE INTO site_meta (key, value) VALUES ('bank_stats_reset_v1_3', '1')").run();
    }
  } catch (e) {}
}
async function ensureBankSchema(env) {
  if (bankSchemaReady) return;
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS site_economy (id INTEGER PRIMARY KEY CHECK (id = 1), bank_held INTEGER NOT NULL DEFAULT 0, bank_lifetime INTEGER NOT NULL DEFAULT 0, bank_collected INTEGER NOT NULL DEFAULT 0, pool_gems INTEGER NOT NULL DEFAULT 0, pool_lifetime INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)'
  ).run();
  await env.DB.prepare('INSERT INTO site_economy (id, updated_at) VALUES (1, ?) ON CONFLICT(id) DO NOTHING').bind(Date.now()).run();
  await ensureBankReset(env);
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS player_stats (roblox_id TEXT PRIMARY KEY, username TEXT NOT NULL DEFAULT \'\', played INTEGER NOT NULL DEFAULT 0, wins INTEGER NOT NULL DEFAULT 0, losses INTEGER NOT NULL DEFAULT 0, total_won INTEGER NOT NULL DEFAULT 0, best INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)').run();
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS daily_games (roblox_id TEXT NOT NULL, day TEXT NOT NULL, games INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (roblox_id, day))').run();
  bankSchemaReady = true;
}
function bankPublic(row) {
  return {
    held: walletInt(row && row.bank_held),
    lifetime: walletInt(row && row.bank_lifetime),
    collected: walletInt(row && row.bank_collected),
    pool: walletInt(row && row.pool_gems),
    pool_lifetime: walletInt(row && row.pool_lifetime),
    updated_at: walletInt(row && row.updated_at),
  };
}
async function bankRow(env) {
  await ensureBankSchema(env);
  return await env.DB.prepare('SELECT * FROM site_economy WHERE id = 1').first();
}
async function bankHeldPets(env) {
  await ensureWalletSchema(env);
  const rows = await env.DB.prepare('SELECT pet, pt, sh, qty FROM wallet_bot_held WHERE qty > 0 ORDER BY qty DESC').all();
  let values = null;
  try { values = await getPetValues(env); } catch (e) {}
  const pricingUnavailable = !(values && values.pets);
  const items = [];
  let count = 0, totalValue = 0;
  for (const row of rows.results || []) {
    const qty = walletInt(row && row.qty);
    const base = String((row && row.pet) || '').trim();
    if (!(qty > 0) || !base) continue;
    let idx = petVariantIndex(row.pt, petShTruthy(row.sh));
    let name = petDisplayName(base, idx), value = 0;
    if (values && values.pets) {
      let p = values.pets.get(base.toLowerCase());
      if (!p) {
        const stripped = petStripPrefix(base);
        if (stripped && stripped.toLowerCase() !== base.toLowerCase()) {
          p = values.pets.get(stripped.toLowerCase());
          if (p && petPrefixVariant(base) !== 0) idx = petPrefixVariant(base);
        }
      }
      if (p) {
        value = Math.max(0, Math.floor(Number(p.values[idx]) || 0));
        name = petDisplayName(p.name, idx);
      }
    }
    const line = value * qty;
    count += qty;
    totalValue += line;
    items.push({ name, variant: (PET_VARIANTS[idx] && PET_VARIANTS[idx].key) || 'Normal', qty, value, total: line });
  }
  items.sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  return { count, value: totalValue, pricingUnavailable, items };
}
function gameEconomySplit(game, stake, payout, stakeType, mode) {
  /* Only lost deposited gems feed the bank and pool. Game winnings and PvP pots do not. */
  if (game === 'dice' || game === 'coinflip') return { pool: 0, bank: 0 };
  if (stakeType === 'pets' || mode === 'pets') return { pool: 0, bank: 0 }; /* lost pets stay in the Upgrader prize pool */
  const profit = Math.max(0, stake - payout);
  if (profit <= 0) return { pool: 0, bank: 0 };
  return { profit, pool: 0, bank: 0 };
}
/* ---------- anti-dupe: game report credit ledger ----------
   The page runs the games. To stop dupes, each game report is checked here:
   the net gem result goes into a credit ledger, and /api/wallet/sync can only
   raise the gem balance up to that credit. New pets need pet credit from an
   Upgrader win. Payouts are capped to the most each game can pay. */
const GAME_MAX_MULT = { blackjack: 2.5, dice: 2, coinflip: 2, cases: 15, mines: 5000000, upgrader: 120, slots: 250, plinko: 20, chicken: 100 };
const GAME_CREDIT_MAX = 1e15;
const UPGRADER_MAX_WIN = 1e12;
const GAME_REPORT_GAP_MS = 250;
function gameCreditsOut(row) {
  return {
    credit: walletInt(row && row.credit),
    pet_credit: Math.max(0, walletInt(row && row.pet_credit)),
    last_report: walletInt(row && row.last_report),
  };
}
async function gameCreditsLoad(env, robloxId) {
  try {
    const row = await env.DB.prepare('SELECT credit, pet_credit, last_report FROM wallet_game_credit WHERE roblox_id = ?').bind(String(robloxId)).first();
    return gameCreditsOut(row);
  } catch (e) {
    return { credit: 0, pet_credit: 0, last_report: 0 };
  }
}
async function gameCreditsApply(env, robloxId, credit, petCredit, lastReport) {
  const c = Math.max(-GAME_CREDIT_MAX, Math.min(GAME_CREDIT_MAX, Math.floor(Number(credit) || 0)));
  const p = Math.max(0, Math.min(UPGRADER_MAX_WIN, Math.floor(Number(petCredit) || 0)));
  const at = Math.max(0, Math.floor(Number(lastReport) || 0));
  await env.DB.prepare('INSERT INTO wallet_game_credit (roblox_id, credit, pet_credit, last_report, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(roblox_id) DO UPDATE SET credit = excluded.credit, pet_credit = excluded.pet_credit, last_report = excluded.last_report, updated_at = excluded.updated_at')
    .bind(String(robloxId), c, p, at, Date.now()).run();
}
/* v1.1 anti-dupe: one row per (account, match). A replayed settlement, a refresh
   that re-applies the same result, or a re-sent request can no longer pay twice. */
async function ensureGameIdSchema(env) {
  if (!env.DB) return;
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS wallet_game_ids (roblox_id TEXT NOT NULL, match_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (roblox_id, match_id))').run();
  } catch (error) {}
}

/* ---------- gem log: every game result and every gem change, for the owners ---------- */
let gemLogReady = false;
async function ensureGemLogSchema(env) {
  if (gemLogReady || !env.DB) return;
  try {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS gem_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, roblox_id TEXT NOT NULL, username TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL, game TEXT NOT NULL DEFAULT '', delta INTEGER NOT NULL DEFAULT 0, stake INTEGER NOT NULL DEFAULT 0, payout INTEGER NOT NULL DEFAULT 0, balance INTEGER NOT NULL DEFAULT 0, detail TEXT NOT NULL DEFAULT '')").run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS gem_logs_at ON gem_logs(at)').run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS gem_logs_user ON gem_logs(roblox_id, at)').run();
    gemLogReady = true;
  } catch (error) {}
}
/* One row per event. Never throws: a log failure must not stop a wallet action. */
async function gemLog(env, robloxId, entry) {
  if (!env.DB || !robloxId) return;
  try {
    await ensureGemLogSchema(env);
    const e = entry || {};
    const at = Math.trunc(Number(e.at) || Date.now());
    await env.DB.prepare('INSERT INTO gem_logs (at, roblox_id, username, kind, game, delta, stake, payout, balance, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT gems FROM wallet_users WHERE roblox_id = ?), 0), ?)')
      .bind(at, String(robloxId), String(e.username || '').slice(0, 40), String(e.kind || 'change').slice(0, 24), String(e.game || '').slice(0, 24), Math.trunc(Number(e.delta) || 0), Math.max(0, Math.trunc(Number(e.stake) || 0)), Math.max(0, Math.trunc(Number(e.payout) || 0)), String(robloxId), String(e.detail || '').slice(0, 160))
      .run();
  } catch (error) {}
}

async function handleWalletGame(request, env) {
  const robloxId = await walletReadToken(env, request);
  if (!robloxId) return json({ ok: false, error: 'bad_token' }, 401);
  let body;
  try {
    body = await request.json();
  } catch (error) {
    return json({ ok: false, error: 'bad_request' }, 400);
  }
  const game = String((body && body.game) || '').toLowerCase();
  const maxMult = GAME_MAX_MULT[game];
  if (!maxMult) return json({ ok: false, error: 'bad_game' }, 400);
  const kind = String((body && body.kind) || 'gems') === 'prize' ? 'prize' : 'gems';
  const stake = Math.min(1e15, Math.max(0, walletInt(body && body.stake)));
  const petStake = Math.min(1e15, Math.max(0, walletInt(body && body.pet_stake)));
  const payout = Math.min(1e15, Math.max(0, walletInt(body && body.payout)));
  const petWin = Math.min(UPGRADER_MAX_WIN, Math.max(0, walletInt(body && body.pet_value)));
  const stakeType = String((body && body.stake_type) || 'gems') === 'pets' ? 'pets' : 'gems';
  const mode = String((body && body.mode) || 'gems') === 'pets' ? 'pets' : 'gems';
  const now = Date.now();
  /* The page runs the games, so the report is the only thing that can be replayed.
     A match id makes the report idempotent: the second one is refused untouched. */
  const matchId = String((body && body.match_id) || '').replace(/[^A-Za-z0-9_.:|\-]/g, '').slice(0, 80);
  if (!matchId) return json({ ok: false, error: 'match_id_required', message: 'Reload the page to update.' }, 400);
  /* Check the pace before the match id is claimed: a report refused with too_fast
     must be able to try again with the same match id. */
  const gc = await gameCreditsLoad(env, robloxId);
  if (gc.last_report > now + 60000) gc.last_report = 0;
  if (gc.last_report && now - gc.last_report < GAME_REPORT_GAP_MS) {
    return json({ ok: false, error: 'too_fast', message: 'Slow down.' }, 429);
  }
  await ensureGameIdSchema(env);
  let claimed = 0;
  try {
    const claim = await env.DB.prepare('INSERT OR IGNORE INTO wallet_game_ids (roblox_id, match_id, at) VALUES (?, ?, ?)').bind(robloxId, matchId, now).run();
    claimed = claim && claim.meta && typeof claim.meta.changes === 'number' ? claim.meta.changes : 0;
  } catch (error) { claimed = 1; }
  if (!claimed) {
    const gcDup = await gameCreditsLoad(env, robloxId);
    return json({ ok: false, error: 'duplicate_match', message: 'That match was already paid.', credit: walletInt(gcDup.credit), pet_credit: walletInt(gcDup.pet_credit) }, 409);
  }
  if (Math.random() < 0.02) { try { await env.DB.prepare('DELETE FROM wallet_game_ids WHERE at < ?').bind(now - 604800000).run(); } catch (error) {} }
  /* stake = gems the page took from the wallet; pet_stake = value of pets staked.
     payout = gems the page paid back. pet_value = value of won pets (kind prize).
     Only stakes the wallet can really cover count: the gems in the wallet, unspent
     game credit and pets the wallet owns right now. A fake pet stake, or a stake
     with no balance behind it, gets no credit. Won pets are credited at their
     exact value (no bonus), so pet credit cannot be inflated. */
  const walletRow = await env.DB.prepare('SELECT gems FROM wallet_users WHERE roblox_id = ?').bind(robloxId).first();
  const walletGems = Math.max(0, walletInt(walletRow && walletRow.gems));
  const gemBudget = Math.min(1e15, walletGems + Math.max(0, walletInt(gc.credit)));
  let ownedPetValue = 0;
  try {
    const petRow = await env.DB.prepare("SELECT COALESCE(SUM(value), 0) AS v FROM wallet_pets WHERE roblox_id = ? AND status = 'owned'").bind(robloxId).first();
    ownedPetValue = Math.max(0, walletInt(petRow && petRow.v));
  } catch (e) {}
  const backedStake = Math.min(stake, gemBudget);
  const backedPetStake = Math.min(petStake, ownedPetValue);
  const stakeValue = Math.min(1e15, backedStake + backedPetStake);
  const maxPay = game === 'upgrader' ? Math.min(UPGRADER_MAX_WIN, Math.floor(stakeValue * maxMult)) : Math.min(1e15, Math.floor(stakeValue * maxMult));
  let creditDelta = 0, petDelta = 0;
  if (kind === 'prize') {
    /* Upgrader pet prize: no gems were paid; the won pets come from pet credit. */
    if (game !== 'upgrader' || payout !== 0 || !(petWin > 0) || !(stakeValue > 0) || petWin > maxPay) return json({ ok: false, error: 'bad_payout' }, 400);
    creditDelta = -backedStake;
    petDelta = Math.floor(petWin);
  } else {
    if (!(stake > 0 || petStake > 0) || payout > maxPay) return json({ ok: false, error: 'bad_payout' }, 400);
    creditDelta = payout - backedStake;
  }
  await ensureBankSchema(env);
  const rawSplit = kind === 'prize' ? { pool: 0, bank: 0 } : gameEconomySplit(game, stake, payout, stakeType, mode);
  let split = { pool: 0, bank: 0 };
  if (rawSplit.profit > 0) {
    const row = await env.DB.prepare('SELECT deposit_left FROM wallet_users WHERE roblox_id = ?').bind(robloxId).first();
    const avail = Math.max(0, walletInt(row && row.deposit_left));
    const counted = Math.min(rawSplit.profit, avail);
    if (counted > 0) {
      split.pool = Math.floor(counted * 60 / 100);
      split.bank = counted - split.pool;
      await env.DB.prepare('UPDATE wallet_users SET deposit_left = CASE WHEN deposit_left > ? THEN deposit_left - ? ELSE 0 END WHERE roblox_id = ?').bind(counted, counted, robloxId).run();
      await env.DB.prepare(
        'UPDATE site_economy SET pool_gems = pool_gems + ?, pool_lifetime = pool_lifetime + ?, bank_held = bank_held + ?, bank_lifetime = bank_lifetime + ?, updated_at = ? WHERE id = 1'
      ).bind(split.pool, split.pool, split.bank, split.bank, now).run();
    }
  }
  let username = '';
  try {
    const u = await env.DB.prepare('SELECT username FROM wallet_users WHERE roblox_id = ?').bind(robloxId).first();
    username = String((u && u.username) || '');
  } catch (e) {}
  const statPayout = payout + petWin;
  const statWin = statPayout > stake ? 1 : 0;
  const statLoss = statPayout < stake ? 1 : 0;
  await env.DB.prepare(
    `INSERT INTO player_stats (roblox_id, username, played, wins, losses, total_won, best, updated_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?) ON CONFLICT(roblox_id) DO UPDATE SET username = CASE WHEN excluded.username <> '' THEN excluded.username ELSE player_stats.username END, played = player_stats.played + 1, wins = player_stats.wins + excluded.wins, losses = player_stats.losses + excluded.losses, total_won = player_stats.total_won + excluded.total_won, best = CASE WHEN excluded.best > player_stats.best THEN excluded.best ELSE player_stats.best END, updated_at = excluded.updated_at`
  ).bind(robloxId, username, statWin, statLoss, statPayout, statPayout, now).run();
  if (stakeValue > 0 || stakeType === 'pets' || mode === 'pets' || petWin > 0) {
    try {
      await env.DB.prepare('INSERT INTO daily_games (roblox_id, day, games, updated_at) VALUES (?, ?, 1, ?) ON CONFLICT(roblox_id, day) DO UPDATE SET games = games + 1, updated_at = excluded.updated_at').bind(robloxId, gamesDayKey(now), now).run();
    } catch (e) {}
  }
  await gameCreditsApply(env, robloxId, gc.credit + creditDelta, gc.pet_credit + petDelta, now);
  await gemLog(env, robloxId, { at: now, username, kind: (payout + petWin > stake + petStake ? 'win' : (payout + petWin < stake + petStake ? 'loss' : 'tie')), game, delta: payout - stake, stake: stake + petStake, payout: payout + petWin, detail: [kind === 'prize' ? 'pet prize' : '', mode === 'pets' || petStake ? 'pet stake ' + petStake : '', petWin ? 'pet win ' + petWin : '', 'match ' + matchId.slice(0, 40)].filter(Boolean).join(' · ') });
  return json({ ok: true, added: split, bank: bankPublic(await bankRow(env)), games_today: await rainGamesToday(env, robloxId), games_needed: RAIN_GAMES_NEED });
}
/* ---------- promo codes: shared across all players ---------- */
let promoSchemaReady = false;
const PROMO_MAX_REWARD = 1e15;
const PROMO_MAX_USES = 1000000;
async function ensurePromoSchema(env) {
  if (promoSchemaReady) return;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS promo_codes (code TEXT PRIMARY KEY COLLATE NOCASE, reward INTEGER NOT NULL, max_uses INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)").run();
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS promo_claims (code TEXT NOT NULL COLLATE NOCASE, roblox_id TEXT NOT NULL, amount INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, PRIMARY KEY (code, roblox_id))').run();
  promoSchemaReady = true;
}
async function promoState(env, session) {
  const rows = await env.DB.prepare('SELECT c.code, c.reward, c.max_uses, c.created_at, (SELECT COUNT(*) FROM promo_claims p WHERE p.code = c.code) AS used FROM promo_codes c ORDER BY c.created_at ASC').all();
  const mine = {};
  if (session) {
    const cr = await env.DB.prepare('SELECT code, amount, created_at FROM promo_claims WHERE roblox_id = ?').bind(String(session.id)).all();
    for (const r of cr.results || []) mine[String(r.code || '').toUpperCase()] = { amount: walletInt(r.amount), at: walletInt(r.created_at) };
  }
  const codes = (rows.results || []).map((r) => {
    const code = String(r.code || '');
    const reward = Math.max(0, Math.min(PROMO_MAX_REWARD, walletInt(r.reward)));
    const limit = Math.max(0, walletInt(r.max_uses));
    const used = Math.max(0, walletInt(r.used));
    const claimed = !!mine[code.toUpperCase()];
    return { code, reward, limit, used, claimed, expired: limit > 0 && used >= limit && !claimed, created_at: walletInt(r.created_at) };
  });
  return { ok: true, shared: true, codes };
}
async function handlePromo(request, env, url) {
  if (!env.DB) return json({ ok: false, error: 'promo_unavailable', message: 'Promo codes are not available right now.' }, 503);
  try {
    await ensurePromoSchema(env);
    const readOpt = async () => { try { return await readSession(env, request); } catch (error) { return null; } };
    if (request.method === 'GET') {
      const session = request.headers.get('Authorization') ? await readOpt() : null;
      return json(await promoState(env, session));
    }
    if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
    if (!originOk(request, url)) return json({ ok: false, error: 'forbidden_origin', message: 'Promo changes must come from the site.' }, 403);
    let body;
    try { body = await request.json(); } catch (error) { return json({ ok: false, error: 'bad_request', message: 'Invalid request.' }, 400); }
    const action = String((body && body.action) || '');
    const now = Date.now();
    if (action === 'create' || action === 'remove') {
      const session = await readOpt();
      if (!session) return json({ ok: false, error: 'verify_required', message: 'Verify your Roblox account as an owner to manage promo codes.' }, 401);
      const owners = await ownersPayload(env);
      const isOwner = owners.owners.some((o) => String(o.name).toLowerCase() === String(session.name || '').toLowerCase());
      if (!isOwner) return json({ ok: false, error: 'owner_only', message: 'Only verified owners can manage promo codes.' }, 403);
      const code = String((body && body.code) || '').trim().toUpperCase();
      if (!/^[A-Z0-9_-]{3,24}$/.test(code)) return json({ ok: false, error: 'bad_code', message: 'Use 3 to 24 letters, numbers, _ or -.' }, 400);
      if (action === 'create') {
        const reward = Math.floor(Number(body && body.reward) || 0);
        if (!Number.isFinite(reward) || reward <= 0) return json({ ok: false, error: 'bad_reward', message: 'Enter a reward like 10m, 500k or 1b.' }, 400);
        if (reward > PROMO_MAX_REWARD) return json({ ok: false, error: 'bad_reward', message: 'That reward is too large.' }, 400);
        const limit = Math.floor(Number(body && body.limit) || 0);
        if (!Number.isFinite(limit) || limit < 0 || limit > PROMO_MAX_USES) return json({ ok: false, error: 'bad_limit', message: 'Enter a quantity of 1 to ' + PROMO_MAX_USES + ', or leave it blank for unlimited.' }, 400);
        const exists = await env.DB.prepare('SELECT code FROM promo_codes WHERE code = ?').bind(code).first();
        if (exists) return json({ ok: false, error: 'code_exists', message: 'Code ' + code + ' already exists.' }, 409);
        await env.DB.prepare('INSERT INTO promo_codes (code, reward, max_uses, created_by, created_at) VALUES (?, ?, ?, ?, ?)').bind(code, reward, limit, String(session.name || ''), now).run();
        const state = await promoState(env, session);
        return json({ ...state, created: code });
      }
      const del = await env.DB.prepare('DELETE FROM promo_codes WHERE code = ?').bind(code).run();
      if (!(del && del.meta && Number(del.meta.changes) > 0)) return json({ ok: false, error: 'not_found', message: 'Promo code not found.' }, 404);
      await env.DB.prepare('DELETE FROM promo_claims WHERE code = ?').bind(code).run();
      const state = await promoState(env, session);
      return json({ ...state, removed: code });
    }
    if (action === 'redeem') {
      const session = await readOpt();
      if (!session) return json({ ok: false, error: 'verify_required', message: 'Verify your Roblox account to redeem a promo code.' }, 401);
      const code = String((body && body.code) || '').trim().toUpperCase();
      const row = await env.DB.prepare('SELECT code, reward, max_uses FROM promo_codes WHERE code = ?').bind(code).first();
      if (!row) return json({ ok: false, error: 'invalid_code', message: 'Invalid promo code' }, 404);
      const reward = Math.max(0, Math.min(PROMO_MAX_REWARD, walletInt(row.reward)));
      if (reward <= 0) return json({ ok: false, error: 'invalid_code', message: 'Invalid promo code' }, 404);
      const limit = Math.max(0, walletInt(row.max_uses));
      const existing = await env.DB.prepare('SELECT amount FROM promo_claims WHERE code = ? AND roblox_id = ?').bind(String(row.code), String(session.id)).first();
      if (existing) return json({ ok: false, error: 'already_redeemed', message: 'You already redeemed ' + String(row.code) + '.' }, 409);
      const usedRow = await env.DB.prepare('SELECT COUNT(*) AS n FROM promo_claims WHERE code = ?').bind(String(row.code)).first();
      const used = Math.max(0, walletInt(usedRow && usedRow.n));
      if (limit > 0 && used >= limit) return json({ ok: false, error: 'expired', message: 'Promo code ' + String(row.code) + ' has expired. It reached its limit of ' + limit + ' use' + (limit === 1 ? '' : 's') + '.' }, 409);
      if (!walletConfigured(env)) return walletNotConfigured();
      await ensureWalletSchema(env);
      await walletEnsureUser(env, String(session.id), session.name);
      let ins;
      try {
        ins = await env.DB.prepare('INSERT INTO promo_claims (code, roblox_id, amount, created_at) SELECT ?, ?, ?, ? WHERE (SELECT max_uses FROM promo_codes WHERE code = ?) = 0 OR (SELECT COUNT(*) FROM promo_claims WHERE code = ?) < (SELECT max_uses FROM promo_codes WHERE code = ?)').bind(String(row.code), String(session.id), reward, now, String(row.code), String(row.code), String(row.code)).run();
      } catch (err) {
        const again = await env.DB.prepare('SELECT amount FROM promo_claims WHERE code = ? AND roblox_id = ?').bind(String(row.code), String(session.id)).first();
        if (again) return json({ ok: false, error: 'already_redeemed', message: 'You already redeemed ' + String(row.code) + '.' }, 409);
        throw err;
      }
      if (!(ins && ins.meta && Number(ins.meta.changes) > 0)) return json({ ok: false, error: 'expired', message: 'Promo code ' + String(row.code) + ' has expired.' }, 409);
      try {
        await env.DB.prepare('UPDATE wallet_users SET gems = gems + ?, sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(reward, String(session.id)).run();
      } catch (err) {
        try { await env.DB.prepare('DELETE FROM promo_claims WHERE code = ? AND roblox_id = ?').bind(String(row.code), String(session.id)).run(); } catch (e) {}
        throw err;
      }
      await gemLog(env, String(session.id), { at: now, username: session.name, kind: 'promo', delta: reward, detail: 'code ' + String(row.code) });
      const u = await env.DB.prepare('SELECT gems, sync_rev FROM wallet_users WHERE roblox_id = ?').bind(String(session.id)).first();
      const gems = walletInt(u && u.gems);
      const state = await promoState(env, session);
      return json({ ...state, redeemed: code, reward, gems, rev: walletInt(u && u.sync_rev) });
    }
    return json({ ok: false, error: 'bad_action', message: 'Unknown action.' }, 400);
  } catch (error) {
    return json({ ok: false, error: 'promo_unavailable', message: 'Promo codes are not available right now.' }, 503);
  }
}

async function handleGemLogs(request, env, url) {
  try {
    if (request.method !== 'GET') return json({ ok: false, error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
    const session = await readSession(env, request);
    if (!session) return json({ ok: false, error: 'verify_required', message: 'Verify your Roblox account first.' }, 401);
    const owners = await ownersPayload(env);
    const isOwner = (owners.owners || []).some((o) => String(o.name).toLowerCase() === String(session.name || '').toLowerCase());
    if (!isOwner) return json({ ok: false, error: 'owner_only', message: 'Only verified owners can read the gem log.' }, 403);
    await ensureGemLogSchema(env);
    const limit = Math.min(200, Math.max(1, walletInt(url.searchParams.get('limit')) || 100));
    const user = cleanWalletKey(url.searchParams.get('user') || '');
    const kind = String(url.searchParams.get('kind') || '').toLowerCase().replace(/[^a-z_]/g, '').slice(0, 24);
    const where = [];
    const args = [];
    if (user) { where.push('(lower(username) = lower(?) OR roblox_id = ?)'); args.push(user, user); }
    if (kind) { where.push('kind = ?'); args.push(kind); }
    const sql = 'SELECT id, at, roblox_id, username, kind, game, delta, stake, payout, balance, detail FROM gem_logs' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY id DESC LIMIT ?';
    const rows = await env.DB.prepare(sql).bind(...args, limit).all();
    return json({ ok: true, logs: (rows.results || []).map((r) => ({ id: walletInt(r.id), at: walletInt(r.at), roblox_id: String(r.roblox_id || ''), username: String(r.username || ''), kind: String(r.kind || ''), game: String(r.game || ''), delta: walletInt(r.delta), stake: walletInt(r.stake), payout: walletInt(r.payout), balance: walletInt(r.balance), detail: String(r.detail || '') })) });
  } catch (e) {
    return json({ ok: false, error: 'gemlogs_unavailable', message: 'The gem log is not available right now.' }, 503);
  }
}

async function handleProfile(request, env, url) {
  if (request.method !== 'GET') return json({ ok: false, error: 'method_not_allowed' }, 405);
  const name = cleanWalletName(url.searchParams.get('name') || '');
  if (!name) return json({ ok: false, error: 'bad_name' }, 400);
  await ensureBankSchema(env);
  let row = null;
  try {
    row = await env.DB.prepare(
      "SELECT p.roblox_id, p.username, p.played, p.wins, p.losses, p.total_won, p.best, COALESCE(w.wagered, 0) AS wagered FROM player_stats p LEFT JOIN wallet_users w ON w.roblox_id = p.roblox_id WHERE lower(p.username) = lower(?) OR lower(COALESCE(w.username, '')) = lower(?) ORDER BY p.updated_at DESC LIMIT 1"
    ).bind(name, name).first();
  } catch (e) {
    row = null;
  }
  if (!row) return json({ ok: true, found: false });
  return json({ ok: true, found: true, profile: {
    name: String(row.username || ''),
    played: walletInt(row.played),
    wins: walletInt(row.wins),
    losses: walletInt(row.losses),
    total_won: walletInt(row.total_won),
    best: walletInt(row.best),
    wagered: Math.max(0, walletInt(row.wagered)),
  } });
}
async function bankOwner(request, env) {
  if (!env.DB) return { error: json({ ok: false, error: 'bank_unavailable', message: 'The bank is not available right now.' }, 503) };
  const session = await readSession(env, request);
  if (!session) return { error: json({ ok: false, error: 'verify_required', message: 'Verify your Roblox account as the site owner to open the bank.' }, 401) };
  const name = String(session.name || '').toLowerCase();
  const isSiteOwner = BUILTIN_OWNERS.some((o) => o.toLowerCase() === name);
  if (!isSiteOwner) return { error: json({ ok: false, error: 'owner_only', message: 'Only the site owner can open this private bank.' }, 403) };
  return { session };
}
async function handleBank(request, env, url) {
  const auth = await bankOwner(request, env);
  if (auth.error) return auth.error;
  if (request.method !== 'GET') return json({ ok: false, error: 'method_not_allowed' }, 405);
  try {
    await ensureBankSchema(env);
    await ensureBankReset(env);
    const row = await bankRow(env);
    const bank = bankPublic(row);
    bank.pets = await bankHeldPets(env);
    return json({ ok: true, shared: true, private: true, bank });
  } catch (error) {
    return json({ ok: false, error: 'bank_unavailable', message: 'The bank is not available right now.' }, 503);
  }
}

/* ---------- site wallet routes ---------- */
async function handleWalletSession(request, env) {
  let body;
  try {
    body = await request.json();
  } catch (error) {
    return json({ ok: false, error: 'bad_request' }, 400);
  }
  const robloxId = cleanRobloxId(body && body.roblox_id);
  if (!robloxId) return json({ ok: false, error: 'roblox_id must be numeric' }, 400);
  const origin = request.headers.get('Origin');
  const url = new URL(request.url);
  if (origin && origin !== url.origin) return json({ ok: false, error: 'forbidden_origin' }, 403);
  /* A wallet opens only for the Roblox account that holds a live verification session. */
  const session = await readSessionRaw(env, request);
  if (!session) return json({ ok: false, error: 'verify_first', message: 'Verify your Roblox account again to use the shared wallet.' }, 401);
  if (session.id !== robloxId) return json({ ok: false, error: 'wrong_account', message: 'This session belongs to a different Roblox account.' }, 401);
  if (await isBanned(env, session.id)) return json(bannedJson(), 403);
  await walletEnsureUser(env, robloxId, session.name);
  return json({ ok: true, token: await walletIssueToken(env, robloxId), wallet: await walletLoad(env, robloxId) });
}

async function handleWalletGet(request, env) {
  const robloxId = await walletReadToken(env, request);
  if (!robloxId) return json({ ok: false, error: 'bad_token' }, 401);
  return json({ ok: true, wallet: await walletLoad(env, robloxId) });
}

/**
 * The page plays locally and pushes the result here after each change.
 * Gems and wagered still come from the page (it is the game engine). Pets are
 * reconciled against D1: existing pets are immutable and scoped to their owner,
 * new pets must exist in the live value catalogue, and deposited pets can only
 * leave through an explicit consume, loss or withdrawal. A revision check stops
 * a stale tab from rolling the wallet back.
 */
async function handleWalletSync(request, env) {
  const robloxId = await walletReadToken(env, request);
  if (!robloxId) return json({ ok: false, error: 'bad_token' }, 401);
  let body;
  try {
    body = await request.json();
  } catch (error) {
    return json({ ok: false, error: 'bad_request' }, 400);
  }
  if (!body || body.rev === undefined || body.rev === null) {
    return json({ ok: false, error: 'rev_required', message: 'Refresh the page to update your wallet.' }, 409);
  }
  const pets = Array.isArray(body.pets) ? body.pets.slice(0, 200) : [];
  const consume = Array.isArray(body.consume) ? body.consume.slice(0, 200) : [];

  await walletEnsureUser(env, robloxId, ''); /* the payout name comes only from the verified Roblox session */
  const user = await env.DB.prepare('SELECT gems, wagered, deposited, sync_rev, wager_reset FROM wallet_users WHERE roblox_id = ?').bind(robloxId).first();
  if (!user) return json({ ok: false, error: 'wallet_unavailable' }, 503);
  let curRev = walletInt(user.sync_rev);
  if (walletInt(body.rev) !== curRev) {
    return json({ ok: false, error: 'wallet_stale', message: 'Your wallet changed in another tab. It was refreshed.', wallet: await walletLoad(env, robloxId) }, 409);
  }
  const rawPrevGems = walletInt(user.gems);
  const debt = rawPrevGems < 0 ? -rawPrevGems : 0;
  const submittedGems = Math.min(WALLET_MAX_GEMS, Math.max(0, walletInt(body.gems)));
  const gems = Math.max(-WALLET_MAX_GEMS, submittedGems - debt);
  const prevWagered = Math.max(0, walletInt(user.wagered));
  const submittedWagered = Math.max(0, walletInt(body.wagered));
  const prevReset = walletInt(user.wager_reset) > 0 ? 1 : 0;
  /* After /delete the page ignores its old local total until it loads the reset wallet. */
  const staleLocalWager = prevReset && submittedWagered > prevWagered;
  const wagered = Math.min(1e15, Math.max(prevWagered, staleLocalWager ? 0 : submittedWagered));
  const wagerReset = staleLocalWager ? 1 : 0;
  /* Gems can only go up by game credit from checked game reports. */
  const gemDelta = gems - rawPrevGems;
  const credits = await gameCreditsLoad(env, robloxId);
  let creditsDirty = false;
  if (gemDelta > 0 && gemDelta > Math.max(0, credits.credit)) {
    return json({ ok: false, error: 'wallet_stale', message: 'Your wallet was checked and refreshed.', wallet: await walletLoad(env, robloxId) }, 409);
  }
  if (gemDelta !== 0) {
    credits.credit = Math.max(-GAME_CREDIT_MAX, Math.min(GAME_CREDIT_MAX, credits.credit - gemDelta));
    creditsDirty = true;
  }
  /* Claim the wallet revision before any pet change, so two syncs with the same rev
     cannot both add a pet from one pet credit, or both delete a pet. */
  const ownedNowRes = await env.DB.prepare("SELECT uid FROM wallet_pets WHERE roblox_id = ? AND status = 'owned'").bind(robloxId).all();
  const ownedNow = new Set((ownedNowRes.results || []).map((row) => String(row.uid)));
  const consumeNow = new Set();
  for (const raw of consume) { const cuid = cleanWalletKey(raw && typeof raw === 'object' ? raw.uid : raw); if (cuid) consumeNow.add(cuid); }
  let petMutation = false;
  for (const cuid of consumeNow) { if (ownedNow.has(cuid)) { petMutation = true; break; } }
  if (!petMutation) {
    for (const pet of pets) {
      const puid = cleanWalletKey(pet && pet.uid);
      if (puid && !consumeNow.has(puid) && !ownedNow.has(puid)) { petMutation = true; break; }
    }
  }
  let revClaimed = false;
  if (petMutation) {
    const claim = await env.DB.prepare('UPDATE wallet_users SET sync_rev = sync_rev + 1 WHERE roblox_id = ? AND sync_rev = ?').bind(robloxId, curRev).run();
    if (!walletChanges(claim)) {
      return json({ ok: false, error: 'wallet_stale', message: 'Your wallet changed in another tab. It was refreshed.', wallet: await walletLoad(env, robloxId) }, 409);
    }
    revClaimed = true;
    curRev = curRev + 1;
  }
  let petsChanged = !Array.isArray(body.pets);

  const consumed = new Set();
  let holdTotals = null, holdValuesTried = false;
  for (const raw of consume) {
    const uid = cleanWalletKey(raw && typeof raw === 'object' ? raw.uid : raw);
    if (!uid) continue;
    const hold = !(raw && typeof raw === 'object' && raw.hold === false);
    consumed.add(uid);
    const row = hold ? await env.DB.prepare("SELECT uid, name, variant, value FROM wallet_pets WHERE uid = ? AND roblox_id = ? AND status = 'owned'").bind(uid, robloxId).first() : null;
    const del = await env.DB.prepare("DELETE FROM wallet_pets WHERE uid = ? AND roblox_id = ? AND status = 'owned'").bind(uid, robloxId).run();
    if (!walletChanges(del)) continue;
    petsChanged = true;
    await giveawayEndForPet(env, uid);
    if (hold && row) {
      if (!holdValuesTried) {
        holdValuesTried = true;
        try {
          const hv = await getPetValues(env);
          if (hv && hv.pets) holdTotals = await upgraderStockTotals(env, hv, true);
        } catch (e) { holdTotals = null; }
      }
      try { await walletHoldAsideIfMissing(env, row, holdTotals); } catch (e) {}
    }
  }

  let petValues = null, valuesTried = false;
  const keep = new Set();
  const now = Date.now();
  for (const pet of pets) {
    const uid = cleanWalletKey(pet && pet.uid);
    if (!uid || consumed.has(uid)) continue;
    const rawName = cleanPetName(pet && pet.name);
    if (!rawName) continue;
    const submittedVariant = cleanWalletName(pet && pet.variant) || 'Normal';
    const existing = await env.DB.prepare('SELECT uid, roblox_id, status FROM wallet_pets WHERE uid = ?').bind(uid).first();
    if (existing) {
      if (String(existing.roblox_id) !== String(robloxId)) continue;
      keep.add(uid);
      if (String(existing.status) === 'withdrawing') continue;
      if (uid.indexOf('dep-') === 0) continue;
      /* Existing pets keep the name, variant and value the server first gave them. */
      continue;
    }
    if (!valuesTried) { valuesTried = true; try { petValues = await getPetValues(env); } catch (e) { petValues = null; } }
    const price = petValues ? petPriceOf(petValues, rawName, null, null, submittedVariant) : null;
    if (!price || !(price.value > 0)) continue;
    /* New pets need pet credit from a checked Upgrader win. */
    const petCost = Math.max(1, Math.floor(price.value));
    if (credits.pet_credit < petCost) continue;
    credits.pet_credit -= petCost;
    creditsDirty = true;
    keep.add(uid);
    try {
      const ins = await env.DB.prepare("INSERT INTO wallet_pets (uid, roblox_id, name, variant, value, status, created_at) VALUES (?, ?, ?, ?, ?, 'owned', ?)")
        .bind(uid, robloxId, price.name, price.variant, Math.max(1, Math.floor(price.value)), now).run();
      if (walletChanges(ins)) petsChanged = true;
    } catch (e) { keep.delete(uid); }
  }
  const owned = await env.DB.prepare("SELECT uid FROM wallet_pets WHERE roblox_id = ? AND status = 'owned'").bind(robloxId).all();
  for (const row of owned.results || []) {
    const uid = String(row.uid);
    if (keep.has(uid)) continue;
    /* Deposited pets are server-owned: only consume, upgrader loss or a withdrawal removes them. */
    if (uid.indexOf('dep-') === 0) continue;
    const del = await env.DB.prepare('DELETE FROM wallet_pets WHERE uid = ? AND roblox_id = ?').bind(uid, robloxId).run();
    if (walletChanges(del)) { petsChanged = true; await giveawayEndForPet(env, uid); }
  }

  const walletChanged = gems !== rawPrevGems || wagered !== prevWagered || wagerReset !== prevReset;
  if (walletChanged || petsChanged) {
    const upd = revClaimed
      ? await env.DB.prepare('UPDATE wallet_users SET gems = ?, wagered = ?, wager_reset = ? WHERE roblox_id = ? AND sync_rev = ?')
        .bind(gems, wagered, wagerReset, robloxId, curRev).run()
      : await env.DB.prepare('UPDATE wallet_users SET gems = ?, wagered = ?, wager_reset = ?, sync_rev = sync_rev + 1 WHERE roblox_id = ? AND sync_rev = ?')
        .bind(gems, wagered, wagerReset, robloxId, curRev).run();
    if (!walletChanges(upd)) {
      return json({ ok: false, error: 'wallet_stale', message: 'Your wallet changed in another tab. It was refreshed.', wallet: await walletLoad(env, robloxId) }, 409);
    }
    const wagerDelta = Math.max(0, wagered - prevWagered);
    if (wagerDelta > 0) {
      try { await affiliateCreditWager(env, robloxId, wagerDelta, walletInt(user.deposited)); } catch (e) {}
    }
    if (gems !== rawPrevGems) await gemLog(env, robloxId, { kind: 'sync', delta: gems - rawPrevGems, detail: 'wallet sync from the page' });
  }
  if (creditsDirty) {
    try { await gameCreditsApply(env, robloxId, credits.credit, credits.pet_credit, credits.last_report); } catch (e) {}
  }
  return json({ ok: true, wallet: await walletLoad(env, robloxId) });
}

async function walletTestMoneyBlocked(env, username) {
  await ensureTestMoneySchema(env);
  const tm = await env.DB.prepare('SELECT amount FROM test_money WHERE lower(name) = lower(?)').bind(String(username || '')).first();
  return walletInt(tm && tm.amount) > 0 ? 'test_gems' : '';
}

async function handleWalletWithdraw(request, env) {
  const robloxId = await walletReadToken(env, request);
  if (!robloxId) return json({ ok: false, error: 'bad_token' }, 401);
  let body;
  try {
    body = await request.json();
  } catch (error) {
    return json({ ok: false, error: 'bad_request' }, 400);
  }
  const transport = 'trade'; /* trade only for now: mailbox sending is paused */
  const type = body && body.type === 'pet' ? 'pet' : 'gems';
  const wallet = await walletLoad(env, robloxId);
  if (!wallet.username) return json({ ok: false, error: 'verify_first', message: 'Verify your Roblox account first.' }, 400);
  let tmState = '';
  try { tmState = await walletTestMoneyBlocked(env, wallet.username); } catch (e) { tmState = 'test_money_unavailable'; }
  if (tmState === 'test_gems') return json({ ok: false, error: 'test_gems', message: "You have test gems. Test gems can't be withdrawn. Ask an owner to remove them first." }, 400);
  if (tmState) return json({ ok: false, error: tmState, message: 'Withdrawals are paused while test gems are checked. Try again in a moment.' }, 503);

  const id = 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const now = Date.now();

  if (type === 'pet') {
    const petUid = cleanWalletKey(body && body.pet_uid);
    const pet = await env.DB.prepare("SELECT * FROM wallet_pets WHERE uid = ? AND roblox_id = ? AND status = 'owned'").bind(petUid, robloxId).first();
    if (!pet) return json({ ok: false, error: 'pet_not_in_wallet', message: 'That pet is not in your wallet.' }, 400);
    const held = await env.DB.prepare("UPDATE wallet_pets SET status = 'withdrawing' WHERE uid = ? AND roblox_id = ? AND status = 'owned'").bind(petUid, robloxId).run();
    if (!walletChanges(held)) return json({ ok: false, error: 'pet_not_in_wallet', message: 'That pet is not in your wallet.' }, 400);
    const parts = String(pet.variant || 'Normal').split(' ');
    const bot = await walletPickBot(env, transport);
    try {
      await env.DB.prepare(
        'INSERT INTO wallet_withdrawals (id, roblox_id, username, type, amount, pet_uid, pet_name, pt, sh, transport, status, bot, created_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
        .bind(
          id,
          robloxId,
          wallet.username,
          'pet',
          petUid,
          String(pet.name),
          parts.includes('Golden') ? 1 : parts.includes('Rainbow') ? 2 : 0,
          parts.includes('Shiny') ? 1 : 0,
          transport,
          'queued',
          bot,
          now
        )
        .run();
    } catch (e) {
      await env.DB.prepare("UPDATE wallet_pets SET status = 'owned' WHERE uid = ? AND roblox_id = ? AND status = 'withdrawing'").bind(petUid, robloxId).run();
      throw e;
    }
    await giveawayEndForPet(env, petUid);
    await env.DB.prepare('UPDATE wallet_users SET sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(robloxId).run();
    const queue = await walletQueueJoin(env, 'withdraw', robloxId, wallet.username);
    return json({ ok: true, withdrawal: { id, type: 'pet', transport, bot }, wallet: await walletLoad(env, robloxId), queue });
  }

  const amount = Math.min(WALLET_MAX_GEMS, Math.max(0, walletInt(body && body.amount)));
  if (amount < WALLET_GEM_MIN_WITHDRAW) {
    return json({ ok: false, error: 'amount_too_small', message: 'Minimum gem withdrawal is ' + WALLET_GEM_MIN_WITHDRAW + '.' }, 400);
  }
  if (wallet.wager_left > 0) {
    return json({ ok: false, error: 'wager_required', message: 'Wager ' + wallet.wager_left + ' more gems first.' }, 400);
  }
  if (amount > wallet.gems) return json({ ok: false, error: 'insufficient_gems', message: 'Not enough gems.' }, 400);
  const deducted = await env.DB.prepare('UPDATE wallet_users SET gems = gems - ?, sync_rev = sync_rev + 1 WHERE roblox_id = ? AND gems >= ?')
    .bind(amount, robloxId, amount).run();
  if (!walletChanges(deducted)) return json({ ok: false, error: 'insufficient_gems', message: 'Not enough gems.' }, 400);
  const bot = await walletPickBot(env, transport);
  try {
    await env.DB.prepare(
      'INSERT INTO wallet_withdrawals (id, roblox_id, username, type, amount, pet_uid, pet_name, pt, sh, transport, status, bot, created_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, 0, ?, ?, ?, ?)'
    )
      .bind(id, robloxId, wallet.username, 'gems', amount, transport, 'queued', bot, now)
      .run();
  } catch (e) {
    await env.DB.prepare('UPDATE wallet_users SET gems = gems + ?, sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(amount, robloxId).run();
    throw e;
  }
  await gemLog(env, robloxId, { at: now, username: wallet.username, kind: 'withdraw', delta: -amount, detail: 'gem withdrawal ' + id });
  const queue = await walletQueueJoin(env, 'withdraw', robloxId, wallet.username);
  return json({ ok: true, withdrawal: { id, type: 'gems', transport, bot }, wallet: await walletLoad(env, robloxId), queue });
}

async function handleWalletQueue(request, env) {
  const robloxId = await walletReadToken(env, request);
  if (!robloxId) return json({ ok: false, error: 'bad_token' }, 401);
  let body;
  try {
    body = await request.json();
  } catch (error) {
    return json({ ok: false, error: 'bad_request' }, 400);
  }
  const kind = body && body.kind === 'withdraw' ? 'withdraw' : 'deposit';
  const wallet = await walletLoad(env, robloxId);
  if (!wallet.username) return json({ ok: false, error: 'verify_first', message: 'Verify your Roblox account first.' }, 400);
  const queue = await walletQueueJoin(env, kind, robloxId, wallet.username);
  return json({ ok: true, queue });
}

async function handleWalletQueueCancel(request, env) {
  const robloxId = await walletReadToken(env, request);
  if (!robloxId) return json({ ok: false, error: 'bad_token' }, 401);
  let body;
  try {
    body = await request.json();
  } catch (error) {
    return json({ ok: false, error: 'bad_request' }, 400);
  }
  const kind = body && body.kind === 'withdraw' ? 'withdraw' : 'deposit';
  if (kind === 'deposit') {
    await walletQueueLeaveKind(env, 'deposit', robloxId);
    return json({ ok: true, kind, cancelled: 0, queue: await walletQueuePosition(env, 'deposit', robloxId) });
  }
  const rows = await env.DB.prepare('SELECT * FROM wallet_withdrawals WHERE roblox_id = ?').bind(robloxId).all();
  const list = rows.results || [];
  if (list.some((row) => String(row.status) === 'sent')) {
    return json({ ok: false, error: 'withdraw_in_progress', message: 'Your withdrawal is already being paid. You cannot cancel it now.' }, 409);
  }
  let cancelled = 0;
  for (const row of list) {
    if (String(row.status) !== 'queued') continue;
    const upd = await env.DB.prepare("UPDATE wallet_withdrawals SET status = 'cancelled', reason = ? WHERE id = ? AND roblox_id = ? AND status = 'queued'").bind('Cancelled by player', String(row.id), robloxId).run();
    if (!walletChanges(upd)) continue;
    await walletReleaseHold(env, row);
    cancelled += 1;
  }
  await walletQueueLeaveKind(env, 'withdraw', robloxId);
  return json({ ok: true, kind, cancelled, wallet: await walletLoad(env, robloxId), queue: await walletQueuePosition(env, 'withdraw', robloxId) });
}

async function handleWalletWithdrawalList(request, env) {
  const robloxId = await walletReadToken(env, request);
  if (!robloxId) return json({ ok: false, error: 'bad_token' }, 401);
  const rows = await env.DB.prepare('SELECT * FROM wallet_withdrawals WHERE roblox_id = ? ORDER BY created_at DESC LIMIT 50').bind(robloxId).all();
  const withdrawals = (rows.results || []).map((row) => ({
    id: String(row.id),
    type: String(row.type),
    amount: walletInt(row.amount),
    pet_name: row.pet_name ? String(row.pet_name) : '',
    transport: String(row.transport || 'trade'),
    status: String(row.status),
    reason: row.reason ? String(row.reason) : '',
    created: walletInt(row.created_at),
  }));
  return json({ ok: true, withdrawals });
}

async function handleBotList(env) {
  const now = Date.now();
  const values = await getPetValues(env, { noFetch: true });
  const rows = await env.DB.prepare('SELECT * FROM wallet_bots ORDER BY name ASC LIMIT 50').all();
  const want = String(BOT_ACCOUNT_NAME).toLowerCase();
  const blocked = ['bloxturn_99'];
  const mapped = (rows.results || []).map((bot) => {
    const stage = String(bot.stage || '').toLowerCase();
    const online = now - walletInt(bot.last_seen) < WALLET_BOT_OFFLINE_MS;
    const gems = bot.gems == null ? null : walletInt(bot.gems);
    let status = 'online', label = 'Online';
    if (!online) { status = 'offline'; label = 'Offline'; }
    else if (stage.indexOf('full') !== -1 || stage.indexOf('inventory') !== -1) { status = 'full'; label = 'Inventory full'; }
    else if (stage.indexOf('crash') !== -1 || stage.indexOf('error') !== -1) { status = 'error'; label = 'Crashed'; }
    else if (stage.indexOf('stock') !== -1) { status = 'low'; label = 'Out of stock'; }
    else if (stage.indexOf('start') !== -1 || stage.indexOf('load') !== -1 || stage.indexOf('wait') !== -1 || stage.indexOf('self') !== -1) { status = 'starting'; label = 'Starting up'; }
    return {
      name: String(bot.name),
      online,
      status,
      status_label: label,
      stage: String(bot.stage || ''),
      gems,
      role: String(bot.role || 'both'),
      transport: String(bot.transport || 'both'),
      join_link: WALLET_JOIN_LINK,
    };
  });
  const mine = mapped.filter((b) => b.name.toLowerCase() === want);
  const bots = mine.length ? mine : mapped.filter((b) => blocked.indexOf(b.name.toLowerCase()) === -1);
  return json({ ok: true, bots, online: bots.filter((b) => b.online).length, bot_status: bots.length ? bots[0].status : 'offline', bot_status_label: bots.length ? bots[0].status_label : 'Offline', join_link: WALLET_JOIN_LINK, catalog: values.pets.size });
}

async function handleBotCatalog(env) {
  return json({
    ok: true,
    pets: COSMIC_CATALOG.map((row) => ({ name: row[0], variant: row[1], value: Number(row[2]) || 0, cat: row[3], thumbnail_id: String(row[4] || '') })),
  });
}

function botKeyOk(request, env) {
  const key = String(request.headers.get('X-Bot-Key') || '');
  return Boolean(key) && key === String(env.BOT_API_KEY || '');
}

/** Router for every route the shared wallet adds. Returns null when the path is not ours. */
async function marketListingsPayload(env) {
  const result = await env.DB.prepare('SELECT id, seller_id, seller, owner_item_id, name, variant, value, asset, stock, created_at, updated_at FROM market_listings ORDER BY created_at DESC LIMIT 500').all();
  const rows = Array.isArray(result.results) ? result.results : [];
  return rows.map((row) => ({
    id: String(row.id || ''),
    name: String(row.name || ''),
    variant: String(row.variant || 'Normal'),
    cat: '',
    asset: String(row.asset || ''),
    value: Math.max(0, walletInt(row.value)),
    price: Math.max(0, walletInt(row.value)),
    stock: Math.max(1, walletInt(row.stock) || 1),
    seller: String(row.seller || 'Guest'),
    listedAt: walletInt(row.created_at),
    updatedAt: walletInt(row.updated_at),
  }));
}

async function handleMarket(request, env, url) {
  if (!env.DB) return json({ ok: false, error: 'market_unavailable', message: 'The Shop is not available right now.' }, 503);
  if (!walletConfigured(env)) return walletNotConfigured();
  try {
    await ensureWalletSchema(env);
    if (request.method === 'GET') {
      return json({ ok: true, shared: true, listings: await marketListingsPayload(env) });
    }
    if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
    if (!originOk(request, url)) return json({ ok: false, error: 'forbidden_origin', message: 'Shop changes must come from the site.' }, 403);
    const robloxId = await walletReadToken(env, request);
    if (!robloxId) return json({ ok: false, error: 'verify_required', message: 'Verify your Roblox account to use the Shop.' }, 401);
    let body;
    try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad_request' }, 400); }
    const action = String((body && body.action) || '');
    if (action === 'list') {
      const uid = cleanWalletKey(body && (body.pet_uid || body.ownerItemId));
      if (!uid) return json({ ok: false, error: 'bad_pet', message: 'Choose a pet from your wallet first.' }, 400);
      const pet = await env.DB.prepare("SELECT uid, name, variant, value FROM wallet_pets WHERE uid = ? AND roblox_id = ? AND status = 'owned'").bind(uid, robloxId).first();
      if (!pet) return json({ ok: false, error: 'pet_not_found', message: 'That pet is not in your wallet.' }, 404);
      const sellerRow = await env.DB.prepare('SELECT username FROM wallet_users WHERE roblox_id = ?').bind(robloxId).first();
      if (!sellerRow) return json({ ok: false, error: 'no_player', message: 'Verify your Roblox account first.' }, 404);
      const shipped = Math.max(0, walletInt(body && body.value));
      const price = Math.max(0, walletInt(pet.value) || shipped);
      if (!(price > 0)) return json({ ok: false, error: 'no_value', message: 'This pet has no Cosmic Value yet.' }, 400);
      const existing = await env.DB.prepare('SELECT id FROM market_listings WHERE owner_item_id = ? AND seller_id = ?').bind(uid, robloxId).first();
      if (existing) return json({ ok: false, error: 'already_listed', message: 'That pet is already listed in the Shop.' }, 400);
      const now = Date.now();
      const hold = await env.DB.prepare("UPDATE wallet_pets SET status = 'listed' WHERE uid = ? AND roblox_id = ? AND status = 'owned'").bind(uid, robloxId).run();
      if (!walletChanges(hold)) return json({ ok: false, error: 'pet_not_found', message: 'That pet is not in your wallet.' }, 404);
      const id = 'ml-' + now.toString(36) + '-' + Math.random().toString(36).slice(2, 8);
      const variant = String(pet.variant || 'Normal').slice(0, 40);
      const asset = String((body && body.asset) || '').replace(/\D/g, '').slice(0, 32);
      try {
        await env.DB.prepare('INSERT INTO market_listings (id, seller_id, seller, owner_item_id, name, variant, value, asset, stock, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)').bind(id, robloxId, String(sellerRow.username || 'Guest'), uid, String(pet.name), variant, price, asset, now, now).run();
      } catch (err) {
        try { await env.DB.prepare("UPDATE wallet_pets SET status = 'owned' WHERE uid = ? AND roblox_id = ? AND status = 'listed'").bind(uid, robloxId).run(); } catch (x) {}
        throw err;
      }
      await giveawayEndForPet(env, uid);
      return json({ ok: true, listing: { id, name: String(pet.name), variant, value: price, price, stock: 1, asset, seller: String(sellerRow.username || 'Guest'), listedAt: now, updatedAt: now }, listings: await marketListingsPayload(env), wallet: await walletLoad(env, robloxId) });
    }
    if (action === 'cancel') {
      const id = cleanWalletKey(body && body.id);
      if (!id) return json({ ok: false, error: 'bad_id', message: 'Choose a listing first.' }, 400);
      const listing = await env.DB.prepare('SELECT * FROM market_listings WHERE id = ?').bind(id).first();
      if (!listing) return json({ ok: false, error: 'not_found', message: 'This listing is no longer available.' }, 404);
      if (String(listing.seller_id) !== String(robloxId)) return json({ ok: false, error: 'not_yours', message: 'That listing is not yours.' }, 403);
      await env.DB.prepare("UPDATE wallet_pets SET status = 'owned' WHERE uid = ? AND roblox_id = ? AND status = 'listed'").bind(String(listing.owner_item_id), robloxId).run();
      await env.DB.prepare('DELETE FROM market_listings WHERE id = ?').bind(id).run();
      return json({ ok: true, listings: await marketListingsPayload(env), wallet: await walletLoad(env, robloxId) });
    }
    if (action === 'buy') {
      const id = cleanWalletKey(body && body.id);
      if (!id) return json({ ok: false, error: 'bad_id', message: 'Choose a listing first.' }, 400);
      const listing = await env.DB.prepare('SELECT * FROM market_listings WHERE id = ?').bind(id).first();
      if (!listing) return json({ ok: false, error: 'listing_unavailable', message: 'This listing is no longer available.' }, 404);
      if (String(listing.seller_id) === String(robloxId)) return json({ ok: false, error: 'self', message: 'You cannot buy your own listing.' }, 400);
      const price = Math.max(0, walletInt(listing.value));
      if (!(price > 0)) return json({ ok: false, error: 'bad_price', message: 'This pet has no value.' }, 400);
      const buyer = await env.DB.prepare('SELECT gems, deposit_left FROM wallet_users WHERE roblox_id = ?').bind(robloxId).first();
      if (!buyer) return json({ ok: false, error: 'verify_first', message: 'Verify your Roblox account first.' }, 404);
      if (walletInt(buyer.gems) < price) return json({ ok: false, error: 'not_enough', message: 'Insufficient gems.' }, 400);
      const moved = Math.min(price, Math.max(0, walletInt(buyer.deposit_left)));
      const pay = await env.DB.prepare('UPDATE wallet_users SET gems = gems - ?, deposit_left = CASE WHEN deposit_left > ? THEN deposit_left - ? ELSE 0 END, sync_rev = sync_rev + 1 WHERE roblox_id = ? AND gems >= ?').bind(price, moved, moved, robloxId, price).run();
      if (!walletChanges(pay)) return json({ ok: false, error: 'not_enough', message: 'Insufficient gems.' }, 400);
      const credit = await env.DB.prepare('UPDATE wallet_users SET gems = gems + ?, sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(price, String(listing.seller_id)).run();
      if (!walletChanges(credit)) {
        await env.DB.prepare('UPDATE wallet_users SET gems = gems + ?, deposit_left = deposit_left + ?, sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(price, moved, robloxId).run();
        return json({ ok: false, error: 'seller_missing', message: 'The seller wallet is not available.' }, 404);
      }
      const tr = await env.DB.prepare("UPDATE wallet_pets SET roblox_id = ?, status = 'owned' WHERE uid = ? AND roblox_id = ? AND status = 'listed'").bind(robloxId, String(listing.owner_item_id), String(listing.seller_id)).run();
      if (!walletChanges(tr)) {
        await env.DB.prepare('UPDATE wallet_users SET gems = gems - ?, sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(price, String(listing.seller_id)).run();
        await env.DB.prepare('UPDATE wallet_users SET gems = gems + ?, deposit_left = deposit_left + ?, sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(price, moved, robloxId).run();
        return json({ ok: false, error: 'listing_unavailable', message: 'This listing is no longer available.' }, 409);
      }
      await env.DB.prepare('DELETE FROM market_listings WHERE id = ?').bind(id).run();
      await gemLog(env, robloxId, { kind: 'market_buy', delta: -price, detail: 'bought ' + String(listing.name) + ' from ' + String(listing.seller || '') });
      await gemLog(env, String(listing.seller_id), { username: String(listing.seller || ''), kind: 'market_sell', delta: price, detail: 'sold ' + String(listing.name) });
      return json({ ok: true, id, name: String(listing.name), total: price, listings: await marketListingsPayload(env), wallet: await walletLoad(env, robloxId) });
    }
    return json({ ok: false, error: 'bad_action', message: 'Unknown Shop action.' }, 400);
  } catch (error) {
    return json({ ok: false, error: 'market_unavailable', message: 'The Shop is not available right now.' }, 503);
  }
}

/* ---------- player rain: runs on the server so the pool and the split are real ---------- */
let rainSchemaReady = false;
const RAIN_MS = 60 * 1000;
const RAIN_MSG_CHARS = 50;
function rainMsgText(value) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, RAIN_MSG_CHARS);
}
async function ensureRainSchema(env) {
  if (rainSchemaReady) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS rains (id TEXT PRIMARY KEY, creator_id TEXT NOT NULL, creator_name TEXT NOT NULL, creator_avatar TEXT NOT NULL DEFAULT \'\', pool INTEGER NOT NULL DEFAULT 0, msg TEXT NOT NULL DEFAULT \'\', ends_at INTEGER NOT NULL, created_at INTEGER NOT NULL, settled INTEGER NOT NULL DEFAULT 0, settled_at INTEGER NOT NULL DEFAULT 0)').run();
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS rain_entrants (rain_id TEXT NOT NULL, roblox_id TEXT NOT NULL, name TEXT NOT NULL, avatar TEXT NOT NULL DEFAULT \'\', created_at INTEGER NOT NULL, paid INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (rain_id, roblox_id))').run();
  rainSchemaReady = true;
}
async function rainSettleDue(env) {
  const now = Date.now();
  let rows;
  try {
    rows = await env.DB.prepare('SELECT id, creator_id, pool FROM rains WHERE settled = 0 AND ends_at <= ? LIMIT 10').bind(now).all();
  } catch (e) { return; }
  for (const rain of rows.results || []) {
    /* Claim the rain first so two requests can never pay it twice. */
    const claim = await env.DB.prepare('UPDATE rains SET settled = 1, settled_at = ? WHERE id = ? AND settled = 0').bind(now, String(rain.id)).run();
    if (!walletChanges(claim)) continue;
    try {
      const ents = await env.DB.prepare('SELECT roblox_id FROM rain_entrants WHERE rain_id = ? ORDER BY created_at ASC, roblox_id ASC').bind(String(rain.id)).all();
      const list = ents.results || [];
      const pool = Math.max(0, walletInt(rain.pool));
      if (!pool) continue;
      if (!list.length) {
        /* Nobody joined: the whole pool goes back to the creator. */
        await env.DB.prepare('UPDATE wallet_users SET gems = gems + ?, sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(pool, String(rain.creator_id)).run();
        await gemLog(env, String(rain.creator_id), { at: now, kind: 'rain_refund', delta: pool, detail: 'rain ' + String(rain.id) + ' · nobody joined' });
        continue;
      }
      const share = Math.floor(pool / list.length);
      if (share > 0) {
        for (const e of list) {
          await env.DB.prepare('UPDATE wallet_users SET gems = gems + ?, sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(share, String(e.roblox_id)).run();
          await gemLog(env, String(e.roblox_id), { at: now, kind: 'rain_win', delta: share, detail: 'rain ' + String(rain.id) + ' · share of ' + list.length });
          await env.DB.prepare('UPDATE rain_entrants SET paid = ? WHERE rain_id = ? AND roblox_id = ?').bind(share, String(rain.id), String(e.roblox_id)).run();
        }
        const dust = pool - share * list.length;
        if (dust > 0) {
          const first = String(list[0].roblox_id);
          await env.DB.prepare('UPDATE wallet_users SET gems = gems + ?, sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(dust, first).run();
          await gemLog(env, first, { at: now, kind: 'rain_win', delta: dust, detail: 'rain ' + String(rain.id) + ' · dust' });
          await env.DB.prepare('UPDATE rain_entrants SET paid = paid + ? WHERE rain_id = ? AND roblox_id = ?').bind(dust, String(rain.id), first).run();
        }
      } else {
        /* Pool too small to split: back to the creator. */
        await env.DB.prepare('UPDATE wallet_users SET gems = gems + ?, sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(pool, String(rain.creator_id)).run();
        await gemLog(env, String(rain.creator_id), { at: now, kind: 'rain_refund', delta: pool, detail: 'rain ' + String(rain.id) + ' · pool too small' });
      }
    } catch (e) {}
  }
}
async function rainPayload(env, robloxId, withWallet) {
  await rainSettleDue(env);
  const now = Date.now();
  const row = await env.DB.prepare('SELECT id, creator_id, creator_name, creator_avatar, pool, msg, ends_at FROM rains WHERE settled = 0 ORDER BY created_at DESC LIMIT 1').first();
  let rain = null, mine = false, joined = false;
  const gamesToday = robloxId ? await rainGamesToday(env, robloxId) : 0;
  if (row && walletInt(row.ends_at) > now) {
    const ents = await env.DB.prepare('SELECT roblox_id, name, avatar FROM rain_entrants WHERE rain_id = ? ORDER BY created_at ASC').bind(String(row.id)).all();
    const list = ents.results || [];
    mine = !!robloxId && String(row.creator_id) === String(robloxId);
    joined = !!robloxId && list.some((e) => String(e.roblox_id) === String(robloxId));
    rain = {
      id: String(row.id),
      pool: walletInt(row.pool),
      ends_at: walletInt(row.ends_at),
      msg: String(row.msg || ''),
      creator: { name: String(row.creator_name || 'Guest'), avatar: String(row.creator_avatar || '') },
      entrants: list.map((e) => ({ name: String(e.name || 'Guest'), avatar: String(e.avatar || '') })),
    };
  }
  const out = {
    ok: true,
    now: now,
    rain: rain,
    mine: mine,
    joined: joined,
    can_join: !!rain && !mine && !joined && gamesToday >= RAIN_GAMES_NEED,
    games_today: gamesToday,
    games_needed: RAIN_GAMES_NEED,
  };
  if (robloxId) {
    try {
      const wins = await env.DB.prepare('SELECT r.id AS id, r.settled_at AS at, e.paid AS amount, (SELECT COUNT(*) FROM rain_entrants x WHERE x.rain_id = r.id) AS players FROM rains r JOIN rain_entrants e ON e.rain_id = r.id WHERE e.roblox_id = ? AND r.settled = 1 AND r.settled_at > ? AND e.paid > 0 ORDER BY r.settled_at DESC LIMIT 5').bind(String(robloxId), now - 120000).all();
      out.wins = (wins.results || []).map((w) => ({ id: String(w.id), amount: walletInt(w.amount), players: Math.max(1, walletInt(w.players)), at: walletInt(w.at) }));
    } catch (e) { out.wins = []; }
    if (withWallet) { try { out.wallet = await walletLoad(env, robloxId); } catch (e) {} }
  }
  return out;
}
async function handleRain(request, env, url) {
  if (!env.DB) return json({ ok: false, error: 'rain_unavailable', message: 'Rain is not available right now.' }, 503);
  try {
    await ensureWalletSchema(env);
    await ensureRainSchema(env);
    const robloxId = await walletReadToken(env, request);
    if (request.method === 'GET') return json(await rainPayload(env, robloxId));
    if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
    if (!originOk(request, url)) return json({ ok: false, error: 'forbidden_origin', message: 'Rain changes must come from the site.' }, 403);
    if (!robloxId) return json({ ok: false, error: 'verify_required', message: 'Verify your Roblox account to use Rain.' }, 401);
    let body;
    try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad_request' }, 400); }
    const action = String((body && body.action) || '');
    const me = await walletLoad(env, robloxId);
    if (!me.username) return json({ ok: false, error: 'verify_first', message: 'Verify your Roblox account first.' }, 400);
    const avatar = String((body && body.avatar) || '').slice(0, 300);
    const now = Date.now();
    await rainSettleDue(env);
    if (action === 'create') {
      const pool = Math.min(WALLET_MAX_GEMS, Math.max(0, walletInt(body && body.pool)));
      if (!(pool >= 1)) return json({ ok: false, error: 'bad_amount', message: 'Enter how many gems to put in your rain.' }, 400);
      const active = await env.DB.prepare('SELECT id FROM rains WHERE settled = 0 AND ends_at > ? LIMIT 1').bind(now).first();
      if (active) return json({ ok: false, error: 'rain_active', message: 'A rain is already live. Wait for it to end.' }, 409);
      const pay = await env.DB.prepare('UPDATE wallet_users SET gems = gems - ?, sync_rev = sync_rev + 1 WHERE roblox_id = ? AND gems >= ?').bind(pool, robloxId, pool).run();
      if (!walletChanges(pay)) return json({ ok: false, error: 'not_enough', message: 'You do not have enough gems.' }, 400);
      const id = 'rn' + now.toString(36) + Math.random().toString(36).slice(2, 6);
      await gemLog(env, robloxId, { at: now, username: me.username, kind: 'rain_create', delta: -pool, detail: 'rain ' + id });
      await env.DB.prepare('INSERT INTO rains (id, creator_id, creator_name, creator_avatar, pool, msg, ends_at, created_at, settled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)')
        .bind(id, robloxId, me.username, avatar, pool, rainMsgText(body && body.msg), now + RAIN_MS, now).run();
      const out = await rainPayload(env, robloxId, true);
      out.message = 'You started a rain with ' + pool + ' gems!';
      return json(out);
    }
    if (action === 'add') {
      const pool = Math.min(WALLET_MAX_GEMS, Math.max(0, walletInt(body && body.pool)));
      if (!(pool >= 1)) return json({ ok: false, error: 'bad_amount', message: 'Enter how many gems to add.' }, 400);
      const active = await env.DB.prepare('SELECT id FROM rains WHERE settled = 0 AND creator_id = ? AND ends_at > ? ORDER BY created_at DESC LIMIT 1').bind(robloxId, now).first();
      if (!active) return json({ ok: false, error: 'no_rain', message: 'That rain has ended. Close this window and open Rain again.' }, 400);
      const pay = await env.DB.prepare('UPDATE wallet_users SET gems = gems - ?, sync_rev = sync_rev + 1 WHERE roblox_id = ? AND gems >= ?').bind(pool, robloxId, pool).run();
      if (!walletChanges(pay)) return json({ ok: false, error: 'not_enough', message: 'You do not have enough gems.' }, 400);
      await env.DB.prepare('UPDATE rains SET pool = pool + ? WHERE id = ? AND settled = 0').bind(pool, String(active.id)).run();
      await gemLog(env, robloxId, { at: now, username: me.username, kind: 'rain_add', delta: -pool, detail: 'rain ' + String(active.id) });
      const out = await rainPayload(env, robloxId, true);
      out.message = 'You added ' + pool + ' gems to the rain!';
      return json(out);
    }
    if (action === 'join') {
      const active = await env.DB.prepare('SELECT id, creator_id FROM rains WHERE settled = 0 AND ends_at > ? ORDER BY created_at DESC LIMIT 1').bind(now).first();
      if (!active) return json({ ok: false, error: 'no_rain', message: 'There is no live rain right now.' }, 400);
      if (String(active.creator_id) === String(robloxId)) return json({ ok: false, error: 'own_rain', message: 'You made this rain. You can\'t join it.' }, 400);
      const games = await rainGamesToday(env, robloxId);
      if (games < RAIN_GAMES_NEED) {
        return json({ ok: false, error: 'games_required', message: 'Play ' + RAIN_GAMES_NEED + ' games every day to join rains. You have played ' + Math.min(games, RAIN_GAMES_NEED) + ' of ' + RAIN_GAMES_NEED + ' today.', games_today: games, games_needed: RAIN_GAMES_NEED }, 400);
      }
      await env.DB.prepare('INSERT INTO rain_entrants (rain_id, roblox_id, name, avatar, created_at, paid) VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT(rain_id, roblox_id) DO NOTHING').bind(String(active.id), robloxId, me.username, avatar, now).run();
      const out = await rainPayload(env, robloxId, true);
      out.message = 'You joined the rain!';
      return json(out);
    }
    return json({ ok: false, error: 'bad_action', message: 'Unknown Rain action.' }, 400);
  } catch (e) {
    return json({ ok: false, error: 'rain_unavailable', message: 'Rain is not available right now.' }, 503);
  }
}
/* ---------- level reward cases: the server rolls the reward and stores the daily open ---------- */
let levelRewardSchemaReady = false;
const LEVEL_REWARD_CASES = [
  { id: 'bronze', level: 20, reward: 5000000 },
  { id: 'silver', level: 40, reward: 10000000 },
  { id: 'gold', level: 60, reward: 20000000 },
  { id: 'diamond', level: 80, reward: 35000000 },
  { id: 'emerald', level: 100, reward: 50000000 },
  { id: 'ruby', level: 120, reward: 75000000 },
  { id: 'heavenly', level: 140, reward: 100000000 },
  { id: 'celestial', level: 160, reward: 150000000 },
  { id: 'sapphire', level: 180, reward: 225000000 },
  { id: 'mythic', level: 200, reward: 350000000 },
];
const LEVEL_REWARD_DAY_MS = 24 * 60 * 60 * 1000;
const LEVEL_REWARD_TIER_FACTORS = [2, 3.4, 5, 10.4, 24, 104];
const LEVEL_REWARD_TIER_ODDS = [0.4, 0.3, 0.17, 0.09, 0.035, 0.005];
async function ensureLevelRewardSchema(env) {
  if (levelRewardSchemaReady) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS level_rewards (roblox_id TEXT NOT NULL, case_id TEXT NOT NULL, opened_at INTEGER NOT NULL, reward INTEGER NOT NULL DEFAULT 0, tier INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (roblox_id, case_id))').run();
  levelRewardSchemaReady = true;
}
async function levelRewardsMap(env, robloxId) {
  try {
    await ensureLevelRewardSchema(env);
    const rows = await env.DB.prepare('SELECT case_id, opened_at FROM level_rewards WHERE roblox_id = ?').bind(String(robloxId)).all();
    const out = {};
    for (const row of rows.results || []) out[String(row.case_id)] = walletInt(row.opened_at);
    return out;
  } catch (e) { return {}; }
}
async function handleLevelReward(request, env, url) {
  if (!env.DB) return json({ ok: false, error: 'reward_unavailable', message: 'Reward cases are not available right now.' }, 503);
  try {
    await ensureWalletSchema(env);
    await ensureLevelRewardSchema(env);
    const robloxId = await walletReadToken(env, request);
    if (!robloxId) return json({ ok: false, error: 'verify_required', message: 'Verify your Roblox account to open reward cases.' }, 401);
    if (!originOk(request, url)) return json({ ok: false, error: 'forbidden_origin', message: 'Reward cases must be opened from the site.' }, 403);
    let body;
    try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad_request' }, 400); }
    const id = String((body && (body.case || body.case_id)) || '').toLowerCase();
    const c = LEVEL_REWARD_CASES.find((x) => x.id === id);
    if (!c) return json({ ok: false, error: 'bad_case', message: 'Unknown reward case.' }, 400);
    const me = await walletLoad(env, robloxId);
    if (!me.username) return json({ ok: false, error: 'verify_first', message: 'Verify your Roblox account first.' }, 400);
    const lv = levelFromWagered(me.wagered).lv;
    if (lv < c.level) return json({ ok: false, error: 'level_required', message: 'This reward case needs level ' + c.level + '.' }, 400);
    const now = Date.now();
    const prev = await env.DB.prepare('SELECT opened_at FROM level_rewards WHERE roblox_id = ? AND case_id = ?').bind(robloxId, id).first();
    if (prev && now - walletInt(prev.opened_at) < LEVEL_REWARD_DAY_MS) {
      return json({ ok: false, error: 'not_ready', message: 'This reward case is not ready yet.', rewards: await levelRewardsMap(env, robloxId) }, 400);
    }
    let roll = Math.random(), tier = LEVEL_REWARD_TIER_ODDS.length - 1;
    for (let i = 0; i < LEVEL_REWARD_TIER_ODDS.length; i++) {
      if (roll < LEVEL_REWARD_TIER_ODDS[i]) { tier = i; break; }
      roll -= LEVEL_REWARD_TIER_ODDS[i];
    }
    const reward = Math.round(c.reward * LEVEL_REWARD_TIER_FACTORS[tier]);
    /* Atomic claim: only one request can open the case for this day. */
    const claim = await env.DB.prepare('INSERT INTO level_rewards (roblox_id, case_id, opened_at, reward, tier) VALUES (?, ?, ?, ?, ?) ON CONFLICT(roblox_id, case_id) DO UPDATE SET opened_at = excluded.opened_at, reward = excluded.reward, tier = excluded.tier WHERE level_rewards.opened_at <= ?')
      .bind(robloxId, id, now, reward, tier, now - LEVEL_REWARD_DAY_MS).run();
    if (!walletChanges(claim)) return json({ ok: false, error: 'not_ready', message: 'This reward case is not ready yet.', rewards: await levelRewardsMap(env, robloxId) }, 409);
    await env.DB.prepare('UPDATE wallet_users SET gems = gems + ?, sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(reward, robloxId).run();
    await gemLog(env, robloxId, { at: now, username: me.username, kind: 'reward_case', delta: reward, detail: 'case ' + id + ' · tier ' + tier });
    return json({ ok: true, case: id, reward: reward, tier: tier, opened_at: now, wallet: await walletLoad(env, robloxId), rewards: await levelRewardsMap(env, robloxId) });
  } catch (e) {
    return json({ ok: false, error: 'reward_unavailable', message: 'Reward cases are not available right now.' }, 503);
  }
}
async function handleWalletRoute(request, env, url) {
  const path = url.pathname;
  const isBotRoute =
    path === '/api/bot/heartbeat' ||
    path === '/api/bot/log' ||
    path === '/api/bot/withdrawals' ||
    path === '/api/bot/queue' ||
    path === '/api/bot/processed' ||
    path === '/api/bot/failed' ||
    path === '/api/bot/deposit' ||
    path === '/api/bot/inventory' ||
    path === '/api/bot/cancel-all' ||
    path === '/api/bot/pets' ||
    path === '/api/bot/rap';
  const isWalletRoute = path === '/api/wallet' || path.startsWith('/api/wallet/') || path === '/api/bots' || path === '/api/upgrader/lose' || path === '/api/rain';
  if (!isBotRoute && !isWalletRoute) return null;
  if (!walletConfigured(env)) return walletNotConfigured();

  if (isBotRoute) {
    if (!botKeyOk(request, env)) return json({ ok: false, error: 'bad_bot_key' }, 401);
  }
  try {
    await ensureWalletSchema(env);
    if (isBotRoute) await botTouchActivity(request, env);
    if (!isBotRoute) {
      const bannedId = await walletReadToken(env, request);
      if (bannedId && await isBanned(env, bannedId)) return json(bannedJson(), 403);
    }
    if (path === '/api/rain') return await handleRain(request, env, url);
    if (path === '/api/wallet/levelreward') {
      if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
      return await handleLevelReward(request, env, url);
    }
    if (path === '/api/bot/pets') return handleBotCatalog(env);
    if (path === '/api/bot/rap') return await handleBotRap(env);
    if (path === '/api/bots') return handleBotListWithProfile(env);
    if (request.method === 'POST') {
      if (path === '/api/bot/heartbeat') return await handleBotHeartbeat(request, env);
      if (path === '/api/bot/inventory') return await handleBotInventory(request, env);
      if (path === '/api/bot/cancel-all') return await handleBotCancelAll(env);
      if (path === '/api/bot/log') return await handleBotLog(request, env);
      if (path === '/api/bot/processed') return await handleBotProcessed(request, env);
      if (path === '/api/bot/failed') return await handleBotFailed(request, env);
      if (path === '/api/bot/deposit') return await handleBotDeposit(request, env);
      if (path === '/api/wallet/session') return await handleWalletSession(request, env);
      if (path === '/api/wallet/sync') return await handleWalletSync(request, env);
      if (path === '/api/wallet/game') return await handleWalletGame(request, env);
      if (path === '/api/wallet/withdraw') return await handleWalletWithdraw(request, env);
      if (path === '/api/wallet/tip') return await handleWalletTip(request, env);
      if (path === '/api/wallet/queue/cancel') return await handleWalletQueueCancel(request, env);
      if (path === '/api/wallet/queue') return await handleWalletQueue(request, env);
      if (path === '/api/wallet/consume' || path === '/api/upgrader/lose') return await handleUpgraderLose(request, env);
      return json({ ok: false, error: 'method_not_allowed' }, 405);
    }
    if (request.method === 'GET') {
      if (path === '/api/bot/withdrawals') return await handleBotWithdrawals(request, env, url);
      if (path === '/api/bot/queue') return await handleBotQueue(request, env);
      if (path === '/api/wallet') return await handleWalletGet(request, env);
      if (path === '/api/wallet/withdrawals') return await handleWalletWithdrawalList(request, env);
      return json({ ok: false, error: 'method_not_allowed' }, 405);
    }
    return json({ ok: false, error: 'method_not_allowed' }, 405);
  } catch (error) {
    return json({ ok: false, error: 'wallet_unavailable', message: 'The shared wallet is not available right now.' }, 503);
  }
}


/* ---- Roblox profile for the deposit bot (12285083656) ---- */
const BOT_ROBLOX_ID = '12285083656';
/* Only this account is used. Anything else that ever heartbeated is ignored. */
const BOT_ACCOUNT_NAME = 'BloxyTurn_1';
let botProfileCache = { at: 0, data: null };
let botAvatarCache = { at: 0, url: null };

async function robloxJson(url, ms) {
  const c = new AbortController();
  const t = setTimeout(function () { c.abort(); }, ms || 4000);
  try {
    const r = await fetch(url, { cache: 'no-store', signal: c.signal });
    return await r.json().catch(function () { return {}; });
  } finally {
    clearTimeout(t);
  }
}

async function robloxProfile(id) {
  const now = Date.now();
  if (botProfileCache.data && now - botProfileCache.at < 3600000) return botProfileCache.data;
  try {
    const d = await robloxJson('https://users.roblox.com/v1/users/' + encodeURIComponent(id));
    if (!d || !d.name) return botProfileCache.data;
    const data = { id: String(d.id || id), username: String(d.name), display: String(d.displayName || d.name), created: d.created || null };
    botProfileCache = { at: now, data: data };
    return data;
  } catch (error) { return botProfileCache.data; }
}

async function robloxAvatar(id) {
  const now = Date.now();
  if (botAvatarCache.url && now - botAvatarCache.at < 3600000) return botAvatarCache.url;
  try {
    const u = 'https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=' + encodeURIComponent(id) + '&size=150x150&format=Png&isCircular=true';
    const d = await robloxJson(u);
    const first = d && Array.isArray(d.data) ? d.data[0] : null;
    if (first && first.imageUrl) { botAvatarCache = { at: now, url: first.imageUrl }; return first.imageUrl; }
  } catch (error) {}
  return botAvatarCache.url;
}

/* Roblox headshot by user id, cached per id for an hour. The affiliate board
   asks for this so it does not depend on the public CORS proxies. */
const avatarCache = new Map();
async function robloxAvatarById(id) {
  const key = String(id == null ? '' : id).trim();
  if (!/^\d+$/.test(key)) return null;
  const now = Date.now();
  const hit = avatarCache.get(key);
  if (hit && now - hit.at < 3600000) return hit.url || null;
  try {
    const u = 'https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=' + encodeURIComponent(key) + '&size=150x150&format=Png&isCircular=true';
    const d = await robloxJson(u);
    const first = d && Array.isArray(d.data) ? d.data[0] : null;
    if (first && first.imageUrl) {
      if (avatarCache.size > 500) avatarCache.delete(avatarCache.keys().next().value);
      avatarCache.set(key, { at: now, url: String(first.imageUrl) });
      return String(first.imageUrl);
    }
  } catch (error) {}
  if (avatarCache.size > 500) avatarCache.delete(avatarCache.keys().next().value);
  avatarCache.set(key, { at: now, url: '' });
  return null;
}

async function handleAvatar(request, env, url) {
  const id = String(url.searchParams.get('id') || '').trim();
  if (!/^\d+$/.test(id)) return json({ ok: false, error: 'bad_id' }, 400);
  const avatar = await robloxAvatarById(id);
  return json({ ok: true, id, url: avatar || '' }, 200, { 'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800' });
}

async function handleBotListWithProfile(env) {
  const res = await handleBotList(env);
  try {
    const d = await res.clone().json();
    const both = await Promise.all([robloxProfile(BOT_ROBLOX_ID), robloxAvatar(BOT_ROBLOX_ID)]);
    const profile = both[0], avatar = both[1];
    d.bot_id = BOT_ROBLOX_ID;
    d.bot = profile ? { id: profile.id, username: profile.username, display: profile.display } : { id: BOT_ROBLOX_ID, username: null, display: null };
    d.avatar = avatar || null;
    return json(d, res.status);
  } catch (error) { return res; }
}


/* ---- Bio verification: paste the code in your Roblox profile About, we read it back ---- */

/* Roblox blocks a lot of Cloudflare traffic, so try the API and two mirrors. */
async function robloxPostJson(url, payload) {
  const c = new AbortController();
  const t = setTimeout(function () { c.abort(); }, 8000);
  try {
    const r = await fetch(url, { method: 'POST', cache: 'no-store', signal: c.signal,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(payload) });
    if (!r.ok) return null;
    return await r.json().catch(function () { return null; });
  } catch (e) { return null; } finally { clearTimeout(t); }
}

async function robloxUserJson(id) {
  const direct = 'https://users.roblox.com/v1/users/' + encodeURIComponent(id);
  const urls = [
    direct,
    'https://users.roproxy.com/v1/users/' + encodeURIComponent(id),
    'https://api.allorigins.win/raw?disableCache=true&url=' + encodeURIComponent(direct),
  ];
  for (const u of urls) {
    try {
      const r = await fetch(u, { cache: 'no-store', headers: { Accept: 'application/json' } });
      if (!r.ok) continue;
      const d = await r.json().catch(function () { return null; });
      if (d && d.name) return d;
    } catch (e) {}
  }
  return null;
}

/* Roblox stopped returning descriptions from the public GetUser API in August 2026.
   Read the profile About text from the public profile page meta tags instead. */
function decodeHtmlText(text) {
  return String(text || '').replace(/&(#[xX][0-9a-fA-F]+|#\d+|amp|quot|apos|lt|gt);/g, function (m, g) {
    const k = g.toLowerCase();
    if (k === 'amp') return '&';
    if (k === 'quot') return '"';
    if (k === 'apos') return "'";
    if (k === 'lt') return '<';
    if (k === 'gt') return '>';
    const n = k.charAt(1) === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    try { return String.fromCodePoint(n); } catch (e) { return m; }
  });
}

function metaDescriptionFromHtml(html) {
  const s = String(html || '');
  const re = /<meta[^>]+(?:property|name)=["'](?:og:description|description)["'][^>]*>/gi;
  let m;
  while ((m = re.exec(s))) {
    const c = m[0].match(/content=["']([^"']*)["']/i);
    if (c && c[1]) return decodeHtmlText(c[1]);
  }
  return '';
}

async function robloxProfileBio(id) {
  const urls = [
    'https://www.roblox.com/users/' + encodeURIComponent(id) + '/profile',
    'https://www.roproxy.com/users/' + encodeURIComponent(id) + '/profile',
  ];
  for (const u of urls) {
    const c = new AbortController();
    const t = setTimeout(function () { c.abort(); }, 8000);
    try {
      const r = await fetch(u, { cache: 'no-store', signal: c.signal,
        headers: { Accept: 'text/html,application/xhtml+xml', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36' } });
      if (!r.ok) continue;
      const bio = metaDescriptionFromHtml(await r.text());
      if (bio) return bio;
    } catch (e) {
    } finally {
      clearTimeout(t);
    }
  }
  return '';
}

async function handleRbxBio(request, env, url) {
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
  if (!originOk(request, url)) return json({ ok: false, error: 'forbidden_origin', message: 'Verification must come from the site.' }, 403);
  let body;
  try { body = await request.json(); } catch (error) { return json({ ok: false, error: 'bad_request', message: 'Invalid request.' }, 400); }
  const code = String((body && body.code) == null ? '' : body.code).trim().toUpperCase();
  if (!/^BT-[A-Z0-9]{4,12}$/.test(code)) return json({ ok: false, error: 'bad_code', message: 'Start the bio check again.' }, 400);
  let id = String((body && body.id) == null ? '' : body.id).trim();
  const username = String((body && body.username) == null ? '' : body.username).trim();
  try {
    if (!/^\d{1,20}$/.test(id)) {
      if (!username) return json({ ok: false, error: 'bad_id', message: 'Enter your Roblox username.' }, 400);
      const d = await robloxPostJson('https://users.roblox.com/v1/usernames/users', { usernames: [username], excludeBannedUsers: true });
      if (!d) return json({ ok: false, error: 'roblox_unreachable', message: 'Roblox did not answer. Try again in a moment.' }, 502);
      const first = d && Array.isArray(d.data) ? d.data[0] : null;
      if (!first || !first.id) return json({ ok: false, error: 'no_such_user', message: 'No Roblox account with that username.' }, 404);
      id = String(first.id);
    }
    if (await isBanned(env, id)) return json(bannedJson(), 403);
    const p = (await robloxUserJson(id)) || {};
    if (!p || !p.name) return json({ ok: false, error: 'roblox_unreachable', message: 'Could not read that Roblox profile. Try again in a moment.' }, 502);
    let bio = String(p.description || '').trim();
    if (!bio) bio = await robloxProfileBio(id);
    if (!codeInText(bio, code)) {
      return json({ ok: false, error: 'code_missing', message: 'We could not find ' + code + ' in your profile About. Paste it, save, then check again. If your About is private, use the group verify button instead.' }, 400);
    }
    if (!env.DB) return json({ ok: false, error: 'verify_unavailable', message: 'Verification is not available right now.' }, 503);
    const name = cleanOwnerName(p.name) || String(p.name);
    const session = await createSession(env, id, name);
    return json({ ok: true, id: String(id), name: name, display: String(p.displayName || p.name), token: session.token, exp: session.exp });
  } catch (error) {
    return json({ ok: false, error: 'verify_failed', message: 'Verification failed: ' + String((error && error.message) || error).slice(0, 160), detail: String((error && error.stack) || '').slice(0, 400) }, 503);
  }
}


/* ---- Tips: a real gem transfer between two verified players ---- */
async function handleWalletTip(request, env) {
  const robloxId = await walletReadToken(env, request);
  if (!robloxId) return json({ ok: false, error: 'bad_token' }, 401);
  let body;
  try { body = await request.json(); } catch (error) { return json({ ok: false, error: 'bad_request' }, 400); }
  const toName = cleanWalletKey(body && body.to);
  const amount = Math.min(WALLET_MAX_GEMS, Math.floor(Number(body && body.amount) || 0));
  if (!toName) return json({ ok: false, error: 'bad_to', message: 'Enter who you want to tip.' }, 400);
  if (!Number.isFinite(amount) || amount < 1) return json({ ok: false, error: 'bad_amount', message: 'Enter a tip amount first.' }, 400);
  await ensureWalletSchema(env);
  const sender = await walletLoad(env, robloxId);
  if (!sender || !sender.username) return json({ ok: false, error: 'verify_first', message: 'Verify your Roblox account first.' }, 400);
  const target = await env.DB.prepare('SELECT roblox_id, username, gems FROM wallet_users WHERE lower(username) = lower(?)').bind(toName).first();
  if (!target) return json({ ok: false, error: 'no_player', message: 'No verified player called ' + toName + '.' }, 404);
  if (String(target.roblox_id) === String(robloxId)) return json({ ok: false, error: 'self', message: 'You cannot tip yourself.' }, 400);
  const senderRow = await env.DB.prepare('SELECT deposit_left FROM wallet_users WHERE roblox_id = ?').bind(robloxId).first();
  const movedBacking = Math.min(amount, Math.max(0, walletInt(senderRow && senderRow.deposit_left)));
  const pay = await env.DB.prepare('UPDATE wallet_users SET gems = gems - ?, deposit_left = CASE WHEN deposit_left > ? THEN deposit_left - ? ELSE 0 END, sync_rev = sync_rev + 1 WHERE roblox_id = ? AND gems >= ?').bind(amount, movedBacking, movedBacking, robloxId, amount).run();
  if (!walletChanges(pay)) return json({ ok: false, error: 'not_enough', message: 'You do not have that many gems.' }, 400);
  let credited = false;
  try {
    const cr = await env.DB.prepare('UPDATE wallet_users SET gems = gems + ?, deposit_left = deposit_left + ?, sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(amount, movedBacking, String(target.roblox_id)).run();
    credited = walletChanges(cr) > 0;
  } catch (e) { credited = false; }
  if (!credited) {
    await env.DB.prepare('UPDATE wallet_users SET gems = gems + ?, deposit_left = deposit_left + ?, sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(amount, movedBacking, robloxId).run();
    return json({ ok: false, error: 'no_player', message: 'The player could not receive the tip.' }, 404);
  }
  await gemLog(env, robloxId, { username: sender.username, kind: 'tip_out', delta: -amount, detail: 'to ' + String(target.username) });
  await gemLog(env, String(target.roblox_id), { username: String(target.username || ''), kind: 'tip_in', delta: amount, detail: 'from ' + String(sender.username || '') });
  const after = await env.DB.prepare('SELECT gems, sync_rev FROM wallet_users WHERE roblox_id = ?').bind(robloxId).first();
  return json({ ok: true, to: String(target.username), amount: amount, gems: walletInt(after && after.gems), rev: walletInt(after && after.sync_rev) });
}

async function handlePetAssets(env) {
  const data = await getPetValues(env);
  const assets = {};
  const put = (name, id) => {
    const n = String(name || '').trim().toLowerCase();
    const a = String(id || '').replace(/\D/g, '');
    if (n && a && !assets[n]) assets[n] = a;
  };
  for (const p of data.pets.values()) {
    const name = String(p.name || '').trim();
    const thumb = String(p.thumb || '').replace(/\D/g, '');
    if (!name || !thumb) continue;
    const base = name.replace(/^(?:(?:shiny|golden|rainbow)\s+)+/i, '').trim() || name;
    const gold = String(p.gold || '').replace(/\D/g, '') || thumb;
    put(name, thumb);
    put(base, thumb);
    for (const v of PET_VARIANTS) {
      if (!v.prefix) continue;
      const art = /golden/i.test(v.prefix) ? gold : thumb;
      put(v.prefix + ' ' + name, art);
      put(v.prefix + ' ' + base, art);
    }
  }
  return json({ ok: true, updated: data.at, count: Object.keys(assets).length, assets });
}

/* ---- Public pet values: live in-game RAP (gems), Cosmic catalogue only as fallback ---- */
async function handleValues(request, env, url) {
  const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
  const data = await getPetValues(env);
  const rows = [];
  for (const p of data.pets.values()) {
    for (let i = 0; i < 6; i++) {
      const value = p.values[i];
      if (!(value > 0)) continue;
      const variant = PET_VARIANTS[i].key;
      const display = petDisplayName(p.name, i);
      if (q && (p.name + ' ' + variant + ' ' + display).toLowerCase().indexOf(q) === -1) continue;
      rows.push({ name: p.name, variant, value });
    }
  }
  rows.sort((a, b) => b.value - a.value);
  const out = rows.slice(0, 60);
  return json({ ok: true, count: out.length, total: rows.length, source: data.source, updated: data.at, pets: out });
}

/* ---- Monthly leaderboard shared by all players, owners hidden ---- */
let leaderboardSchemaReady = false;
async function ensureLeaderboardSchema(env) {
  if (leaderboardSchemaReady) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS leaderboard (month TEXT NOT NULL, player_key TEXT NOT NULL, name TEXT NOT NULL, rbx_id TEXT NOT NULL DEFAULT \'\', lv INTEGER NOT NULL DEFAULT 1, total INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY (month, player_key))').run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS leaderboard_month_total ON leaderboard (month, total DESC)').run();
  leaderboardSchemaReady = true;
}
async function leaderboardTestMoneyNames(env) {
  const set = new Set();
  try {
    const res = await env.DB.prepare('SELECT name FROM test_money WHERE amount > 0').all();
    for (const row of ((res && res.results) || [])) set.add(String(row.name || '').toLowerCase());
  } catch (error) {}
  return set;
}
async function handleLeaderboard(request, env, url) {
  if (!env.DB) return json({ ok: false, error: 'leaderboard_unavailable' }, 503);
  const cleanMonth = (v) => {
    const m = String(v == null ? '' : v).trim();
    return /^\d{4}-(0[1-9]|1[0-2])$/.test(m) ? m : '';
  };
  const ownerSet = async () => {
    const owners = await ownersPayload(env);
    const set = new Set();
    for (const o of (owners.owners || [])) set.add(String(o.name || '').toLowerCase());
    for (const n of BUILTIN_OWNERS) set.add(String(n).toLowerCase());
    return set;
  };
  try {
    await ensureLeaderboardSchema(env);
    if (request.method === 'GET') {
      const month = cleanMonth(url.searchParams.get('month')) || new Date().toISOString().slice(0, 7);
      const result = await env.DB.prepare('SELECT player_key, name, rbx_id, lv, total, updated_at FROM leaderboard WHERE month = ? ORDER BY total DESC, updated_at ASC LIMIT 200').bind(month).all();
      const hidden = await ownerSet();
      for (const n of await leaderboardTestMoneyNames(env)) hidden.add(n);
      const rows = ((result && result.results) || [])
        .filter((row) => !hidden.has(String(row.name || '').toLowerCase()))
        .slice(0, 100)
        .map((row) => ({ name: String(row.name || 'Player'), rbxId: String(row.rbx_id || ''), lv: Math.max(1, Math.min(200, Math.floor(Number(row.lv) || 1))), total: Math.max(0, Math.floor(Number(row.total) || 0)), updatedAt: Math.floor(Number(row.updated_at) || 0) }));
      return json({ ok: true, month, shared: true, rows });
    }
    if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
    if (!originOk(request, url)) return json({ ok: false, error: 'forbidden_origin', message: 'Leaderboard changes must come from the site.' }, 403);
    let body;
    try { body = await request.json(); } catch (error) { return json({ ok: false, error: 'bad_request', message: 'Invalid request.' }, 400); }
    const session = await readSession(env, request);
    if (!session) return json({ ok: false, error: 'verify_required', message: 'Verify your Roblox account to join the leaderboard.' }, 401);
    const amount = Math.max(0, Math.min(1e15, Math.floor(Number(body && body.amount) || 0)));
    if (!(amount > 0)) return json({ ok: true, total: 0 });
    const month = cleanMonth(body && body.month) || new Date().toISOString().slice(0, 7);
    const lv = Math.max(1, Math.min(200, Math.floor(Number(body && body.lv) || 1)));
    try {
      if ((await testMoneyRow(env, session.name)).amount > 0) {
        return json({ ok: true, month, total: 0, skipped: 'test_gems' });
      }
    } catch (error) {}
    const now = Date.now();
    await env.DB.prepare('INSERT INTO leaderboard (month, player_key, name, rbx_id, lv, total, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(month, player_key) DO UPDATE SET name = excluded.name, lv = excluded.lv, total = leaderboard.total + excluded.total, updated_at = excluded.updated_at')
      .bind(month, String(session.id), session.name, String(session.id), lv, amount, now).run();
    const row = await env.DB.prepare('SELECT total FROM leaderboard WHERE month = ? AND player_key = ?').bind(month, String(session.id)).first();
    return json({ ok: true, month, total: Math.max(0, Math.floor(Number(row && row.total) || 0)) });
  } catch (error) {
    return json({ ok: false, error: 'leaderboard_failed', message: 'The leaderboard is not available right now.' }, 500);
  }
}

/* ---- Affiliates: creator codes shared across devices ---- */
const AFFILIATE_CODE_RE = /^[A-Z0-9_]{3,16}$/;
const AFFILIATE_BOARD_MAX = 15;
const AFFILIATE_EVENT_KEEP_MS = 14 * 24 * 60 * 60 * 1000;
const AFFILIATE_MAX_WAGER = 1e15;
/* ---- level curve: identical to LEVEL_STEP in bloxyunbox.html ----
   Level n to n+1 needs n x LEVEL_STEP wagered. 3x easier than the old 425M. */
const LEVEL_MAX = 200;
const LEVEL_STEP = Math.round(425e6 / 3);
function levelTotalWagered(lv) {
  const n = Math.max(1, Math.min(LEVEL_MAX, Math.floor(Number(lv) || 1)));
  return n <= 1 ? 0 : LEVEL_STEP * (n - 1) * n / 2;
}
function levelFromWagered(total) {
  const sum = Math.max(0, walletInt(total));
  let lv = 1;
  while (lv < LEVEL_MAX && sum >= levelTotalWagered(lv + 1)) lv += 1;
  const base = levelTotalWagered(lv), next = lv >= LEVEL_MAX ? 0 : levelTotalWagered(lv + 1);
  const need = next ? next - base : 0;
  const rest = next ? Math.max(0, sum - base) : 0;
  return { lv, rest, need, pct: next ? Math.min(100, Math.floor(rest / need * 100)) : 100, maxed: lv >= LEVEL_MAX };
}

let affiliatesSchemaReady = false;

async function ensureAffiliatesSchema(env) {
  if (affiliatesSchemaReady) return;
  const stmts = [
    env.DB.prepare('CREATE TABLE IF NOT EXISTS affiliates (code TEXT PRIMARY KEY COLLATE NOCASE, roblox_id TEXT NOT NULL UNIQUE, creator TEXT NOT NULL, lv INTEGER NOT NULL DEFAULT 1, players INTEGER NOT NULL DEFAULT 0, wagered INTEGER NOT NULL DEFAULT 0, earned INTEGER NOT NULL DEFAULT 0, claimed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS affiliate_supporters (roblox_id TEXT PRIMARY KEY, code TEXT NOT NULL, updated_at INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS affiliate_players (code TEXT NOT NULL, roblox_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (code, roblox_id))'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS affiliate_events (id TEXT PRIMARY KEY, roblox_id TEXT NOT NULL, code TEXT NOT NULL, amount INTEGER NOT NULL DEFAULT 0, cut INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS affiliate_supporters_code ON affiliate_supporters (code)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS affiliate_counted (roblox_id TEXT PRIMARY KEY, code TEXT NOT NULL, amount INTEGER NOT NULL DEFAULT 0)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS site_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'),
  ];
  if (typeof env.DB.batch === 'function') await env.DB.batch(stmts);
  else for (const s of stmts) await s.run();
  affiliatesSchemaReady = true;
}

function affNormCode(value) {
  return String(value == null ? '' : value).trim().toUpperCase();
}

function affiliateRow(row, session) {
  if (!row) return null;
  const earned = walletInt(row.earned), claimed = walletInt(row.claimed);
  /* Level always comes from the creator's own wagered, so the 3x easier curve
     applies to codes that were created before the change. */
  const ownerWagered = row.owner_wagered == null ? null : walletInt(row.owner_wagered);
  return {
    code: String(row.code || ''),
    creator: String(row.creator || ''),
    roblox_id: String(row.roblox_id || ''),
    lv: ownerWagered == null ? (walletInt(row.lv) || 1) : levelFromWagered(ownerWagered).lv,
    players: walletInt(row.players),
    wagered: walletInt(row.wagered),
    earned,
    claimed,
    ready: Math.max(0, earned - claimed),
    mine: !!(session && String(row.roblox_id) === String(session.id)),
  };
}

const AFFILIATE_CUT = 0.01;
/* How much wagering can earn a creator, measured against what the supporter really
   deposited. 1x (the old rule) stopped paying out as soon as a player wagered past
   their deposit, which is why codes looked dead. 20x plus a 100M floor for players
   who never deposited keeps the payout honest without letting a fake wagered total
   farm gems. */
const AFFILIATE_WAGER_CAP_MULT = 20;
const AFFILIATE_WAGER_CAP_FLOOR = 100e6;

/* 1% of every wager a supporter makes. The cut is worked out on the running total
   so small wagers are not lost to rounding, and the counted total only ever moves
   forward, so a repeat sync can never pay twice. */
async function affiliateCreditWager(env, robloxId, delta, deposited) {
  if (!(delta > 0)) return 0;
  await ensureAffiliatesSchema(env);
  const sup = await env.DB.prepare('SELECT code FROM affiliate_supporters WHERE roblox_id = ?').bind(String(robloxId)).first();
  if (!sup) return 0;
  const owner = await env.DB.prepare('SELECT code, roblox_id FROM affiliates WHERE code = ?').bind(String(sup.code)).first();
  if (!owner || String(owner.roblox_id) === String(robloxId)) return 0;
  const cap = Math.min(1e15, Math.max(AFFILIATE_WAGER_CAP_FLOOR, walletInt(deposited) * AFFILIATE_WAGER_CAP_MULT));
  const cur = await env.DB.prepare('SELECT amount FROM affiliate_counted WHERE roblox_id = ?').bind(String(robloxId)).first();
  const before = walletInt(cur && cur.amount);
  const after = Math.min(cap, before + delta);
  const added = after - before;
  if (!(added > 0)) return 0;
  const cut = Math.max(0, Math.floor(after * AFFILIATE_CUT) - Math.floor(before * AFFILIATE_CUT));
  const counted = await env.DB.prepare(
    'INSERT INTO affiliate_counted (roblox_id, code, amount) VALUES (?, ?, ?) ON CONFLICT(roblox_id) DO UPDATE SET amount = excluded.amount, code = excluded.code WHERE affiliate_counted.amount < excluded.amount'
  ).bind(String(robloxId), String(owner.code), after).run();
  if (!walletChanges(counted)) return 0;
  const pi = await env.DB.prepare('INSERT OR IGNORE INTO affiliate_players (code, roblox_id, created_at) VALUES (?, ?, ?)').bind(String(owner.code), String(robloxId), Date.now()).run();
  const first = walletChanges(pi) ? 1 : 0;
  await env.DB.prepare('UPDATE affiliates SET wagered = wagered + ?, earned = earned + ?, players = players + ? WHERE code = ?').bind(added, cut, first, String(owner.code)).run();
  return cut;
}

async function affiliateState(env, session) {
  const boardSql = 'SELECT a.code, a.roblox_id, a.creator, a.lv, a.players, a.wagered, a.earned, a.claimed, w.wagered AS owner_wagered'
    + ' FROM affiliates a LEFT JOIN wallet_users w ON w.roblox_id = a.roblox_id'
    + ' ORDER BY a.earned DESC, a.wagered DESC, a.created_at ASC LIMIT ?';
  const rows = await env.DB.prepare(boardSql).bind(AFFILIATE_BOARD_MAX).all();
  const board = (rows.results || []).map((r) => affiliateRow(r, session));
  let me = null, supported = null;
  if (session) {
    const ownSql = 'SELECT a.code, a.roblox_id, a.creator, a.lv, a.players, a.wagered, a.earned, a.claimed, w.wagered AS owner_wagered'
      + ' FROM affiliates a LEFT JOIN wallet_users w ON w.roblox_id = a.roblox_id WHERE a.roblox_id = ?';
    const own = await env.DB.prepare(ownSql).bind(session.id).first();
    me = affiliateRow(own, session);
    const sup = await env.DB.prepare('SELECT a.code, a.creator FROM affiliate_supporters s JOIN affiliates a ON a.code = s.code WHERE s.roblox_id = ?').bind(session.id).first();
    if (sup) supported = { code: String(sup.code), creator: String(sup.creator) };
  }
  return { ok: true, shared: true, verified: !!session, board, me, supported };
}

let affLevelsReady = false;

/* The stored lv column was frozen when a code was made, under the old curve.
   Rewrite it once from each creator's own wagered so the column matches what
   the 3x easier curve says. Nothing else on the row is touched. */
async function ensureAffiliateLevels(env) {
  if (affLevelsReady) return;
  try {
    const done = await env.DB.prepare("SELECT value FROM site_meta WHERE key = 'affiliate_levels_v346'").first();
    if (!done) {
      const rows = await env.DB.prepare('SELECT a.code, a.lv, w.wagered AS owner_wagered FROM affiliates a LEFT JOIN wallet_users w ON w.roblox_id = a.roblox_id').all();
      for (const row of rows.results || []) {
        const lv = levelFromWagered(walletInt(row.owner_wagered)).lv;
        if (walletInt(row.lv) === lv) continue;
        await env.DB.prepare('UPDATE affiliates SET lv = ? WHERE code = ?').bind(lv, String(row.code)).run();
      }
      await env.DB.prepare("INSERT INTO site_meta (key, value) VALUES ('affiliate_levels_v346', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    }
    affLevelsReady = true;
  } catch (error) {}
}

async function handleAffiliates(request, env, url) {
  if (!env.DB) return json({ ok: false, error: 'affiliates_not_configured', message: 'Creator codes are not available right now.' }, 503);
  try {
    await ensureAffiliatesSchema(env);
    await ensureAffiliateLevels(env);
    const readOpt = async () => { try { return await readSession(env, request); } catch (error) { return null; } };
    if (request.method === 'GET') {
      const code = affNormCode(url.searchParams.get('code'));
      if (code) {
        const row = await env.DB.prepare('SELECT a.code, a.roblox_id, a.creator, a.lv, a.players, a.wagered, a.earned, w.wagered AS owner_wagered FROM affiliates a LEFT JOIN wallet_users w ON w.roblox_id = a.roblox_id WHERE a.code = ?').bind(code).first();
        if (!row) return json({ ok: false, error: 'code_not_found', message: 'Affiliate code not found.' }, 404);
        const card = affiliateRow(row, null);
        return json({ ok: true, shared: true, code: { code: card.code, roblox_id: card.roblox_id, creator: card.creator, lv: card.lv, players: card.players, wagered: card.wagered, earned: card.earned } });
      }
      const session = request.headers.get('Authorization') ? await readOpt() : null;
      return json(await affiliateState(env, session));
    }
    if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
    if (!originOk(request, url)) return json({ ok: false, error: 'forbidden_origin', message: 'Affiliate changes must come from the site.' }, 403);
    let body;
    try { body = await request.json(); } catch (error) { return json({ ok: false, error: 'bad_request', message: 'Invalid request.' }, 400); }
    const session = await readOpt();
    if (!session) return json({ ok: false, error: 'verify_required', message: 'Verify your Roblox account to use creator codes.' }, 401);
    const action = String((body && body.action) || '');
    const now = Date.now();

    if (action === 'create') {
      const code = affNormCode(body && body.code);
      if (!AFFILIATE_CODE_RE.test(code)) return json({ ok: false, error: 'bad_code', message: 'Pick 3 to 16 letters, numbers or _.' }, 400);
      const mine = await env.DB.prepare('SELECT code FROM affiliates WHERE roblox_id = ?').bind(session.id).first();
      if (mine) return json({ ok: false, error: 'already_has_code', message: 'Your creator code is ' + String(mine.code) + '. It lasts forever.' }, 409);
      const taken = await env.DB.prepare('SELECT code FROM affiliates WHERE code = ?').bind(code).first();
      if (taken) return json({ ok: false, error: 'code_taken', message: 'That code is already taken.' }, 409);
      const lv = Math.min(200, Math.max(1, Math.floor(Number(body && body.lv) || 1)));
      try {
        await env.DB.prepare('INSERT INTO affiliates (code, roblox_id, creator, lv, players, wagered, earned, claimed, created_at) VALUES (?, ?, ?, ?, 0, 0, 0, 0, ?)').bind(code, String(session.id), session.name, lv, now).run();
      } catch (error) {
        const again = await env.DB.prepare('SELECT code, roblox_id FROM affiliates WHERE code = ? OR roblox_id = ?').bind(code, String(session.id)).first();
        if (again && String(again.roblox_id) === String(session.id)) return json({ ok: false, error: 'already_has_code', message: 'Your creator code is ' + String(again.code) + '. It lasts forever.' }, 409);
        if (again) return json({ ok: false, error: 'code_taken', message: 'That code is already taken.' }, 409);
        throw error;
      }
      const state = await affiliateState(env, session);
      return json({ ...state, created: code });
    }

    if (action === 'support') {
      const code = affNormCode(body && body.code);
      if (!code) return json({ ok: false, error: 'bad_code', message: 'Enter a creator code.' }, 400);
      const owner = await env.DB.prepare('SELECT code, roblox_id, creator FROM affiliates WHERE code = ?').bind(code).first();
      if (!owner) return json({ ok: false, error: 'code_not_found', message: 'Creator code not found.' }, 404);
      if (String(owner.roblox_id) === String(session.id)) return json({ ok: false, error: 'self_support', message: 'You cannot support your own code.' }, 400);
      const cur = await env.DB.prepare('SELECT code FROM affiliate_supporters WHERE roblox_id = ?').bind(session.id).first();
      const already = !!(cur && String(cur.code) === String(owner.code));
      if (!already) {
        await env.DB.prepare('INSERT INTO affiliate_supporters (roblox_id, code, updated_at) VALUES (?, ?, ?) ON CONFLICT(roblox_id) DO UPDATE SET code = excluded.code, updated_at = excluded.updated_at').bind(session.id, String(owner.code), now).run();
      }
      const state = await affiliateState(env, session);
      return json({ ...state, supported: { code: String(owner.code), creator: String(owner.creator) }, already });
    }

    if (action === 'wager') {
      /* Retired client-reported wager events: wagers are counted from server wallet deltas only. */
      return json({ ok: true, shared: true, credited: 0, retired: true });
    }

    if (action === 'claim') {
      const own = await env.DB.prepare('SELECT code, earned, claimed FROM affiliates WHERE roblox_id = ?').bind(session.id).first();
      if (!own) return json({ ok: false, error: 'no_code', message: 'Create your creator code first' }, 400);
      const ready = Math.max(0, walletInt(own.earned) - walletInt(own.claimed));
      if (ready <= 0) return json({ ok: false, error: 'nothing_to_claim', message: 'No affiliate earnings to claim yet' }, 400);
      const upd = await env.DB.prepare('UPDATE affiliates SET claimed = claimed + ? WHERE roblox_id = ? AND earned - claimed >= ?').bind(ready, String(session.id), ready).run();
      if (!(upd && upd.meta && Number(upd.meta.changes) > 0)) return json({ ok: false, error: 'nothing_to_claim', message: 'No affiliate earnings to claim yet' }, 400);
      let gems = null, rev = null;
      if (walletConfigured(env)) {
        try {
          await ensureWalletSchema(env);
          await walletEnsureUser(env, String(session.id), session.name);
          await env.DB.prepare('UPDATE wallet_users SET gems = gems + ?, sync_rev = sync_rev + 1 WHERE roblox_id = ?').bind(ready, String(session.id)).run();
          await gemLog(env, String(session.id), { at: now, username: session.name, kind: 'affiliate', delta: ready, detail: 'creator code ' + String(own.code) });
          const u = await env.DB.prepare('SELECT gems, sync_rev FROM wallet_users WHERE roblox_id = ?').bind(String(session.id)).first();
          gems = walletInt(u && u.gems);
          rev = walletInt(u && u.sync_rev);
        } catch (error) { gems = null; }
      }
      const state = await affiliateState(env, session);
      return json({ ...state, claimed: ready, gems, rev });
    }

    return json({ ok: false, error: 'bad_action', message: 'Unknown action.' }, 400);
  } catch (error) {
    return json({ ok: false, error: 'affiliates_unavailable', message: 'Affiliate data is not available right now.' }, 503);
  }
}


/* =====================================================================
   Live game relay
   ---------------------------------------------------------------------
   Color Dice rooms, invites, join actions and results used to live in
   localStorage only, so a game made in one browser was invisible to every
   other player. The page mirrors those keys here: each browser tab owns one
   row per key, and every client merges the rows it can see.
   ===================================================================== */
const LIVE_TTL_MS = 10 * 60 * 1000;
const LIVE_MAX_VALUE = 20000;
let liveSchemaReady = false;

async function ensureLiveSchema(env) {
  if (liveSchemaReady) return;
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS live_kv (key TEXT NOT NULL, tab TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (key, tab))'
  ).run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS live_kv_at ON live_kv (updated_at)').run();
  liveSchemaReady = true;
}

function cleanLiveKey(value) {
  const key = String(value == null ? '' : value).trim();
  return /^[A-Za-z0-9_.:-]{1,80}$/.test(key) ? key : '';
}

function cleanLiveTab(value) {
  const tab = String(value == null ? '' : value).trim();
  return /^[A-Za-z0-9_.:-]{1,64}$/.test(tab) ? tab : '';
}

async function handleLive(request, env, url) {
  if (!env.DB) return json({ ok: false, error: 'live_unavailable' }, 503);
  try {
    await ensureLiveSchema(env);
    if (request.method === 'GET') {
      const since = Math.max(0, Math.floor(Number(url.searchParams.get('since')) || 0));
      const rows = await env.DB.prepare(
        'SELECT key, tab, value, updated_at FROM live_kv WHERE updated_at > ? ORDER BY updated_at ASC LIMIT 400'
      ).bind(since).all();
      return json({ ok: true, now: Date.now(), rows: rows.results || [] });
    }
    if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
    let body;
    try {
      body = await request.json();
    } catch (error) {
      return json({ ok: false, error: 'bad_request' }, 400);
    }
    const key = cleanLiveKey(body && body.key);
    const tab = cleanLiveTab(body && body.tab);
    if (!key || !tab) return json({ ok: false, error: 'bad_request' }, 400);
    if (body && body.drop) {
      await env.DB.prepare('DELETE FROM live_kv WHERE key = ? AND tab = ?').bind(key, tab).run();
      return json({ ok: true });
    }
    const value = JSON.stringify(body && body.value == null ? null : body.value);
    if (value.length > LIVE_MAX_VALUE) return json({ ok: false, error: 'too_large' }, 413);
    const now = Date.now();
    await env.DB.prepare(
      'INSERT INTO live_kv (key, tab, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key, tab) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
    ).bind(key, tab, value, now).run();
    if (Math.random() < 0.05) {
      await env.DB.prepare('DELETE FROM live_kv WHERE updated_at < ?').bind(now - LIVE_TTL_MS).run();
    }
    return json({ ok: true, now });
  } catch (error) {
    return json({ ok: false, error: 'live_failed', message: 'Live sync is not available right now.' }, 500);
  }
}

/* ---- v3.50: one request for every background poll -------------------------
   The page used to poll chat, live rooms, the pin, owners, testers, the shop,
   giveaways, the leaderboard and the bot list on their own timers. One idle tab
   could spend ~80,000 Worker requests a day, which is how the site kept running
   into Cloudflare's free daily allowance (error 1027). /api/poll runs the same
   handlers and returns them in a single response, and reports how much of
   today's allowance has been used so the page can slow itself down before the
   wall instead of dying at it. Nothing is removed: every original endpoint
   still answers exactly as before. */
async function ensurePollBudget(env) {
  if (pollBudgetReady || !env.DB) return;
  await env.DB.prepare(SCHEMA_POLL_BUDGET).run();
  pollBudgetReady = true;
}

/* How slow the page should poll, based on the requests /api/poll has taken
   today. Cloudflare resets the Worker allowance at 00:00 UTC. */
function pollGap(used) {
  const n = Number(used) || 0;
  if (n > 85000) return 120000;
  if (n > 70000) return 60000;
  if (n > 55000) return 30000;
  if (n > 40000) return 15000;
  return 8000;
}

async function pollOnline(env) {
  try {
    await ensureLiveSchema(env);
    const seen = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM live_kv WHERE key = 'bloxyPresence' AND updated_at > ?"
    ).bind(Date.now() - 75000).first();
    return json({ ok: true, online: Math.max(1, Number(seen && seen.n) || 0) });
  } catch (error) {
    return json({ ok: false, online: 0 });
  }
}

const POLL_PARTS = {
  chat:        { path: '/api/chat',        params: ['after', 'since'], run: (r, e, u) => handleChat(r, e, u) },
  live:        { path: '/api/live',        params: ['since'],          run: (r, e, u) => handleLive(r, e, u) },
  pin:         { path: '/api/pin',         params: [],                 run: (r, e, u) => handlePin(r, e, u) },
  owners:      { path: '/api/owners',      params: [],                 run: (r, e, u) => handleOwners(r, e, u) },
  testers:     { path: '/api/testers',     params: [],                 run: (r, e, u) => handleTesters(r, e, u) },
  market:      { path: '/api/market',      params: [],                 run: (r, e, u) => handleMarket(r, e, u) },
  giveaways:   { path: '/api/giveaways',   params: [],                 run: (r, e, u) => handleGiveaways(r, e, u) },
  leaderboard: { path: '/api/leaderboard', params: ['month'],          run: (r, e, u) => handleLeaderboard(r, e, u) },
  bots:        { path: '/api/bots',        params: [],                 run: (r, e) => handleBotList(e) },
  affiliates:  { path: '/api/affiliates',  params: [],                 run: (r, e, u) => handleAffiliates(r, e, u) },
  version:     { path: '/api/version',     params: [],                 run: () => json({ ok: true, version: SITE_VERSION, build: SITE_BUILD }) },
  online:      { path: '/api/online',      params: [],                 run: (r, e) => pollOnline(e) },
  rain:        { path: '/api/rain',        params: [],                 run: (r, e, u) => handleRain(r, e, u) }
};

async function handlePoll(request, env, url) {
  const asked = String(url.searchParams.get('parts') || '');
  const names = asked.split(',').map((s) => s.trim()).filter((n) => n && POLL_PARTS[n]);
  if (!names.length) return json({ ok: false, error: 'no_parts' }, 400);
  const results = {};
  await Promise.all(names.map(async (name) => {
    const spec = POLL_PARTS[name];
    const target = new URL(url.origin + spec.path);
    for (const param of spec.params) {
      const value = url.searchParams.get(name + '_' + param);
      if (value !== null && value !== '') target.searchParams.set(param, value);
    }
    try {
      const sub = new Request(target.toString(), { method: 'GET', headers: request.headers });
      const res = await spec.run(sub, env, target);
      const body = await res.json().catch(() => null);
      results[name] = { status: res.status, body };
    } catch (error) {
      results[name] = { status: 500, body: { ok: false, error: 'poll_part_failed' } };
    }
  }));
  let budget = null;
  try {
    await ensurePollBudget(env);
    const day = new Date().toISOString().slice(0, 10);
    await env.DB.prepare('INSERT INTO poll_budget (day, n) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1')
      .bind(day).run();
    const row = await env.DB.prepare('SELECT n FROM poll_budget WHERE day = ?').bind(day).first();
    const used = Number(row && row.n) || 0;
    budget = { day: day, used: used, gap: pollGap(used) };
  } catch (error) {
    budget = null;
  }
  return json({ ok: true, now: Date.now(), parts: names, results: results, budget: budget });
}

/* ---- Provably fair seeds: commit-reveal per player ----
   Each player has an active 32-byte server seed. The Worker publishes only its
   SHA-256 hash until the player rotates the seed, which reveals the old seed so
   every past round can be recomputed with fair.js (roundFloats). */
const FAIR_GAME_FLOATS = { slots: 3, plinko: 16, chicken: 10 };
const FAIR_CLIENT_MAX = 64;
let fairSchemaReady = false;
async function ensureFairSchema(env) {
  if (fairSchemaReady || !env.DB) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS fair_seeds (id INTEGER PRIMARY KEY AUTOINCREMENT, player_id TEXT NOT NULL, server_seed TEXT NOT NULL, server_hash TEXT NOT NULL, client_seed TEXT NOT NULL, nonce INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, rotated_at INTEGER NOT NULL DEFAULT 0)').run();
  try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS fair_seeds_player ON fair_seeds (player_id, active)').run(); } catch (error) {}
  fairSchemaReady = true;
}
function fairCleanClientSeed(value) {
  return String(value == null ? '' : value).replace(/[^A-Za-z0-9 _.:-]/g, '').replace(/\s+/g, ' ').trim().slice(0, FAIR_CLIENT_MAX);
}
function fairState(row) {
  return { seedHash: String(row.server_hash || ''), clientSeed: String(row.client_seed || ''), nonce: Math.max(0, Math.floor(Number(row.nonce) || 0)) };
}
async function fairCreateRow(env, playerId, clientSeed) {
  const seed = newServerSeed();
  const hash = await hashSeed(seed);
  const cs = fairCleanClientSeed(clientSeed) || ('bloxy-' + seed.slice(0, 8));
  const now = Date.now();
  await env.DB.prepare('INSERT INTO fair_seeds (player_id, server_seed, server_hash, client_seed, nonce, active, created_at) VALUES (?, ?, ?, ?, 0, 1, ?)').bind(playerId, seed, hash, cs, now).run();
  return await env.DB.prepare('SELECT * FROM fair_seeds WHERE player_id = ? AND active = 1 ORDER BY id DESC LIMIT 1').bind(playerId).first();
}
async function fairActive(env, playerId) {
  let row = await env.DB.prepare('SELECT * FROM fair_seeds WHERE player_id = ? AND active = 1 ORDER BY id DESC LIMIT 1').bind(playerId).first();
  if (!row) row = await fairCreateRow(env, playerId, '');
  return row;
}
async function handleFair(request, env, url) {
  if (!env.DB) return json({ ok: false, error: 'fair_unavailable' }, 503);
  try {
    await ensureFairSchema(env);
    const session = await readSession(env, request);
    if (!session) return json({ ok: false, error: 'verify_required', message: 'Verify your Roblox account to play with provably fair seeds.' }, 401);
    const playerId = String(session.id);
    if (request.method === 'GET') {
      const row = await fairActive(env, playerId);
      return json({ ok: true, ...fairState(row), gameFloats: FAIR_GAME_FLOATS });
    }
    if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
    if (!originOk(request, url)) return json({ ok: false, error: 'forbidden_origin', message: 'Fair changes must come from the site.' }, 403);
    let body;
    try { body = await request.json(); } catch (error) { return json({ ok: false, error: 'bad_request', message: 'Invalid request.' }, 400); }
    const action = String((body && body.action) || '').toLowerCase();
    if (action === 'client') {
      const cs = fairCleanClientSeed(body && body.clientSeed);
      if (cs.length < 1) return json({ ok: false, error: 'bad_client_seed', message: 'Use 1 to 64 letters, numbers or simple symbols.' }, 400);
      const row = await fairActive(env, playerId);
      await env.DB.prepare('UPDATE fair_seeds SET client_seed = ? WHERE id = ?').bind(cs, row.id).run();
      row.client_seed = cs;
      return json({ ok: true, ...fairState(row) });
    }
    if (action === 'rotate') {
      const old = await env.DB.prepare('SELECT * FROM fair_seeds WHERE player_id = ? AND active = 1 ORDER BY id DESC LIMIT 1').bind(playerId).first();
      let revealed = null;
      if (old) {
        await env.DB.prepare('UPDATE fair_seeds SET active = 0, rotated_at = ? WHERE id = ?').bind(Date.now(), old.id).run();
        revealed = { serverSeed: String(old.server_seed), seedHash: String(old.server_hash), clientSeed: String(old.client_seed), nonce: Math.max(0, Math.floor(Number(old.nonce) || 0)) };
      }
      const row = await fairCreateRow(env, playerId, '');
      return json({ ok: true, ...fairState(row), revealed });
    }
    if (action === 'round') {
      const game = String((body && body.game) || '').toLowerCase();
      const count = FAIR_GAME_FLOATS[game];
      if (!count) return json({ ok: false, error: 'bad_game', message: 'Unknown game.' }, 400);
      /* Plinko can drop up to 25 balls at once. Each ball uses the next nonce, so every
         ball can be replayed on its own from the revealed seed. */
      const maxBalls = game === 'plinko' ? 25 : 1;
      const want = Math.max(1, Math.min(maxBalls, Math.floor(Number(body && body.balls) || 1)));
      for (let attempt = 0; attempt < 4; attempt++) {
        const row = await fairActive(env, playerId);
        const current = Math.max(0, Math.floor(Number(row.nonce) || 0));
        const next = current + want;
        const rounds = [];
        for (let i = 0; i < want; i++) {
          const nonce = current + 1 + i;
          rounds.push({ nonce, floats: await roundFloats({ serverSeed: row.server_seed, clientSeed: row.client_seed, nonce, count }) });
        }
        const upd = await env.DB.prepare('UPDATE fair_seeds SET nonce = ? WHERE id = ? AND nonce = ?').bind(next, row.id, current).run();
        const changes = upd && upd.meta && typeof upd.meta.changes === 'number' ? upd.meta.changes : 1;
        if (!changes) continue;
        return json({ ok: true, game, nonce: next, floats: rounds[rounds.length - 1].floats, rounds, seedHash: String(row.server_hash), clientSeed: String(row.client_seed) });
      }
      return json({ ok: false, error: 'fair_busy', message: 'The round could not be dealt. Try again.' }, 409);
    }
    return json({ ok: false, error: 'bad_action', message: 'Unknown action.' }, 400);
  } catch (error) {
    return json({ ok: false, error: 'fair_failed', message: 'Provably fair rounds are not available right now.' }, 500);
  }
}

export default {
  async fetch(request, env) {
    env = withDb(env);
    await dropAltbanTable(env);
    const url = new URL(request.url);
    if (url.pathname === '/api/version') {
      return json({ ok: true, version: SITE_VERSION, build: SITE_BUILD });
    }
    if (url.pathname === '/api/online') {
      try {
        await ensureLiveSchema(env);
        const seen = await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM live_kv WHERE key = 'bloxyPresence' AND updated_at > ?"
        ).bind(Date.now() - 75000).first();
        return json({ ok: true, online: Math.max(1, Number(seen && seen.n) || 0) });
      } catch (error) {
        return json({ ok: false, online: 0 });
      }
    }
    if (url.pathname === '/api/live') {
      return handleLive(request, env, url);
    }
    if (url.pathname === '/api/poll') {
      return handlePoll(request, env, url);
    }
    if (url.pathname === '/api/flip') {
      if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
      const rnd = new Uint8Array(1);
      crypto.getRandomValues(rnd);
      return json({ ok: true, result: (rnd[0] & 1) ? 'heads' : 'tails' });
    }
    if (url.pathname === '/api/fair') {
      return await handleFair(request, env, url);
    }
    if (url.pathname === '/api/chat') {
      return handleChat(request, env, url);
    }
    if (url.pathname === '/api/owners') {
      return handleOwners(request, env, url);
    }
    if (url.pathname === '/api/testers') {
      return handleTesters(request, env, url);
    }
    if (url.pathname === '/api/rbx/start') {
      return handleRbxStart(request, env, url);
    }
    if (url.pathname === '/api/rbx/bio') {
      return handleRbxBio(request, env, url);
    }
    if (url.pathname === '/api/rbx/finish') {
      return handleRbxFinish(request, env, url);
    }
    if (url.pathname === '/api/rbxproxy' || url.pathname === '/api/rbxproxy/' || url.pathname === '/api/rbxproxy/start' || url.pathname === '/api/rbxproxy/finish') {
      return await handleRbxProxy(request, env, url);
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
    if (url.pathname === '/api/pets/assets') {
      return await handlePetAssets(env);
    }
    if (url.pathname === '/api/values') {
      return await handleValues(request, env, url);
    }
    if (url.pathname === '/api/upgrader/pets') {
      return await handleUpgraderPets(env);
    }
    if (url.pathname === '/api/house/gems') {
      return await handleHouseGems(env);
    }
    if (url.pathname === '/api/leaderboard') {
      return await handleLeaderboard(request, env, url);
    }
    if (url.pathname === '/api/affiliates') {
      return handleAffiliates(request, env, url);
    }
    if (url.pathname === '/api/avatar') return await handleAvatar(request, env, url);
    if (url.pathname === '/api/profile') return await handleProfile(request, env, url);
    if (url.pathname === '/api/promo') return await handlePromo(request, env, url);
    if (url.pathname === '/api/gemlogs') return await handleGemLogs(request, env, url);
    if (url.pathname === '/api/bank') return await handleBank(request, env, url);
    if (url.pathname === '/api/market') return await handleMarket(request, env, url);
    const walletResponse = await handleWalletRoute(request, env, url);
    if (walletResponse) return walletResponse;
    if (url.pathname.startsWith('/api/')) {
      return json({ ok: false, error: 'not_found', message: 'Not found.' }, 404);
    }
    return serveAsset(request, env);
  },
};
