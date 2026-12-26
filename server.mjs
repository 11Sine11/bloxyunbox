// Node server for Hostless (and any Node host): it runs the same fetch handler
// as the Cloudflare Worker (worker.js) and serves the built page (assets/index.html).
//
// Environment variables:
//   DATABASE_URL   Hostless Postgres connection string (postgresql://...?sslmode=require)
//   BOT_API_KEY, WALLET_SECRET, SESSION_SECRET, PET_VALUES_JSON
//   TURSO_DATABASE_URL, TURSO_AUTH_TOKEN   old Turso fallback (SQLite over HTTP)
//   LOCAL_SQLITE_DB   local test only: path to a SQLite file (or :memory:), uses node:sqlite
//   PORT              Hostless sets this; default 3000
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

function firstExisting(paths) {
  for (const p of paths) if (existsSync(p)) return p;
  return '';
}

const workerPath = firstExisting([
  join(here, 'worker.js'),
  join(here, 'bloxyunbox-site-src', 'worker.js'),
]);
const assetPath = firstExisting([
  join(here, 'assets', 'index.html'),
  join(here, 'bloxyunbox-site-src', 'assets', 'index.html'),
]);
if (!workerPath) {
  console.error('worker.js not found');
  process.exit(1);
}
if (!assetPath) {
  console.error('assets/index.html not found; run the build first');
  process.exit(1);
}

const worker = (await import(pathToFileURL(workerPath).href)).default;
const pageBytes = readFileSync(assetPath);

const ENV_KEYS = [
  'DATABASE_URL',
  'TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN', 'TURSO_URL', 'TURSO_TOKEN',
  'BOT_API_KEY', 'WALLET_SECRET', 'SESSION_SECRET', 'PET_VALUES_JSON',
];
const env = {};
for (const key of ENV_KEYS) {
  if (process.env[key]) env[key] = String(process.env[key]);
}

/* Local test database with the same prepare()/bind()/first()/all()/run() shape as D1. */
if (process.env.LOCAL_SQLITE_DB) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(process.env.LOCAL_SQLITE_DB === ':memory:' ? ':memory:' : process.env.LOCAL_SQLITE_DB);
  class Stmt {
    constructor(sql) { this.sql = sql; this.params = []; }
    bind(...params) { const s = new Stmt(this.sql); s.params = params; return s; }
    async first() { const row = db.prepare(this.sql).get(...this.params); return row === undefined ? null : row; }
    async all() { return { success: true, results: db.prepare(this.sql).all(...this.params), meta: {} }; }
    async run() {
      const info = db.prepare(this.sql).run(...this.params);
      return { success: true, meta: { last_row_id: Number(info.lastInsertRowid), changes: Number(info.changes) } };
    }
  }
  env.DB = {
    prepare: (sql) => new Stmt(sql),
    batch: async (stmts) => {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
}

/* Hostless Postgres: D1-style env.DB over pg, with SQLite-to-Postgres SQL translation. */
if (process.env.DATABASE_URL && !process.env.LOCAL_SQLITE_DB) {
  const { createPgPoolDb } = await import('./pg-d1.mjs');
  env.DB = await createPgPoolDb(String(process.env.DATABASE_URL));
  /* Postgres is the database now; do not let the Turso fallback take over. */
  delete env.TURSO_DATABASE_URL;
  delete env.TURSO_AUTH_TOKEN;
  delete env.TURSO_URL;
  delete env.TURSO_TOKEN;
}

/* Static page binding: the site is one page, so every non-API GET returns index.html. */
env.ASSETS = {
  async fetch(request) {
    const method = request.method;
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
    }
    return new Response(method === 'HEAD' ? null : pageBytes, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  },
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function requestUrl(req) {
  const protoHeader = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = protoHeader === 'http' || protoHeader === 'https' ? protoHeader : 'https';
  const host = String(req.headers['x-forwarded-host'] || req.headers['host'] || 'localhost').split(',')[0].trim();
  return proto + '://' + host + (req.url || '/');
}

async function handle(req, res) {
  try {
    const url = requestUrl(req);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) headers.append(name, String(item));
      } else {
        headers.set(name, String(value));
      }
    }
    const method = String(req.method || 'GET').toUpperCase();
    let request;
    if (method === 'GET' || method === 'HEAD') {
      request = new Request(url, { method, headers });
    } else {
      const body = await readBody(req);
      request = new Request(url, { method, headers, body });
    }
    const response = await worker.fetch(request, env, { waitUntil() {}, passThroughOnException() {} });
    const outHeaders = {};
    response.headers.forEach((value, name) => {
      if (name.toLowerCase() !== 'transfer-encoding') outHeaders[name] = value;
    });
    const out = Buffer.from(await response.arrayBuffer());
    res.writeHead(response.status, outHeaders);
    res.end(method === 'HEAD' ? undefined : out);
  } catch (error) {
    console.error('[bloxyturn] ' + ((error && error.stack) || error));
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    }
    res.end(JSON.stringify({ ok: false, error: 'server_error', message: 'Server error.' }));
  }
}

const server = createServer(handle);
const port = Number(process.env.PORT) || 3000;
server.listen(port, '0.0.0.0', () => {
  const address = server.address();
  console.log('[bloxyturn] listening on ' + (address && typeof address === 'object' ? address.port : port));
});
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
