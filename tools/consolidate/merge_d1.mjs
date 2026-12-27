#!/usr/bin/env node
/*
 * merge_d1.mjs - fold BloxyTurn databases into the one home database.
 *
 * The site was running on three hosts, so each host wrote to its own D1 and a
 * player's gems, pets and wagered total only existed on the host they used.
 * This reads the SQL dumps of the hosts you are retiring plus the dump of the
 * home database, and writes one merge.sql that brings everybody's stuff into
 * the home database without ever lowering a balance.
 *
 * Usage:
 *   node merge_d1.mjs home.sql freebuff.sql hostless.sql > merge.sql
 *   npx wrangler d1 execute bloxyturn --remote --file=merge.sql
 *
 * Options:
 *   --sum        add wagered/deposited together instead of keeping the larger
 *                (only use this if you are sure no database was copied from
 *                another one, otherwise totals double)
 *   --report     write a short report to stderr
 *
 * Rules:
 *   wallet_users      one row per Roblox id. gems, wagered, deposited and
 *                     deposit_left keep the larger value, never the smaller,
 *                     so nobody loses progress and nothing is minted.
 *   wallet_pets       union by uid; a pet that already exists is left alone.
 *   wallet_deposits, wallet_withdrawals, market_listings, giveaways,
 *   giveaway_entries, test_money, owners, testers
 *                     union by primary key, first row wins.
 *   chat_messages, wallet_bot_logs, site_pin, pet_values_cache, wallet_bots,
 *   wallet_bot_*      skipped: live ephemera, not player property.
 */

import { readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const files = args.filter((a) => !a.startsWith('--'));
const SUM = args.includes('--sum');
const REPORT = args.includes('--report');

if (files.length < 2) {
  console.error('usage: node merge_d1.mjs home.sql other.sql [another.sql ...] > merge.sql');
  process.exit(1);
}

const homeFile = files[0];
const sourceFiles = files.slice(1);

/* ---------- SQL dump parsing ---------- */

// Split a VALUES tuple into raw SQL value tokens, honouring quotes.
function splitTuple(body) {
  const out = [];
  let cur = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      cur += ch;
      if (ch === quote) {
        if (body[i + 1] === quote) { cur += body[i + 1]; i++; }
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === '(') { depth++; cur += ch; continue; }
    if (ch === ')') { depth--; cur += ch; continue; }
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim() !== '') out.push(cur.trim());
  return out;
}

// Pull every VALUES (...) group out of one INSERT statement body.
function valueGroups(body) {
  const groups = [];
  let i = 0;
  while (i < body.length) {
    while (i < body.length && body[i] !== '(') i++;
    if (i >= body.length) break;
    const start = i;
    let depth = 0;
    let quote = null;
    for (; i < body.length; i++) {
      const ch = body[i];
      if (quote) {
        if (ch === quote) {
          if (body[i + 1] === quote) i++;
          else quote = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; continue; }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) { i++; break; }
      }
    }
    groups.push(body.slice(start + 1, i - 1));
  }
  return groups;
}

function parseDump(text) {
  const tables = new Map();   // name -> { columns: [...], rows: Map(pk -> {cols, raw}) }
  const schema = new Map();   // name -> column list from CREATE TABLE
  let primaryKey = new Map();

  const createRe = /CREATE TABLE(?: IF NOT EXISTS)?\s+"?([A-Za-z_][\w]*)"?\s*\(([\s\S]*?)\);/gi;
  let m;
  while ((m = createRe.exec(text))) {
    const name = m[1];
    const cols = [];
    let pk = null;
    const parts = m[2].split(/,(?![^(]*\))/);
    for (const part of parts) {
      const p = part.trim();
      if (/^(PRIMARY|UNIQUE|FOREIGN|CHECK|CONSTRAINT)\b/i.test(p)) {
        const pkMatch = p.match(/PRIMARY KEY\s*\(([^)]+)\)/i);
        if (pkMatch) pk = pkMatch[1].split(',').map((c) => c.trim().replace(/"/g, ''));
        continue;
      }
      const col = p.match(/^"?([A-Za-z_][\w]*)"?/);
      if (col) cols.push(col[1]);
      if (/PRIMARY KEY/i.test(p)) pk = [col[1]];
    }
    schema.set(name, cols);
    if (pk) primaryKey.set(name, pk);
  }

  const insertRe = /INSERT(?: OR (?:REPLACE|IGNORE))? INTO\s+"?([A-Za-z_][\w]*)"?\s*(?:\(([^)]*)\))?\s*VALUES\s*([\s\S]*?);\s*(?=(?:INSERT|CREATE|BEGIN|COMMIT|PRAGMA|DELETE|UPDATE|$))/gi;
  while ((m = insertRe.exec(text))) {
    const name = m[1];
    let cols = m[2] ? m[2].split(',').map((c) => c.trim().replace(/"/g, '')) : schema.get(name) || [];
    const groups = valueGroups(m[3]);
    if (!tables.has(name)) tables.set(name, { columns: cols, rows: new Map() });
    const t = tables.get(name);
    if (!t.columns.length) t.columns = cols;
    for (const g of groups) {
      const raw = splitTuple(g);
      if (!raw.length) continue;
      const row = {};
      t.columns.forEach((c, i) => { row[c] = raw[i] === undefined ? 'NULL' : raw[i]; });
      const pkCols = primaryKey.get(name) || (t.columns.length ? [t.columns[0]] : []);
      const key = pkCols.map((c) => row[c]).join('\u0001');
      t.rows.set(key, row);
    }
  }
  return { tables, primaryKey };
}

/* ---------- helpers ---------- */

const num = (v) => {
  if (v === undefined || v === null || v === 'NULL') return null;
  const n = Number(String(v).replace(/^'|'$/g, ''));
  return Number.isFinite(n) ? n : null;
};
const sqlNum = (n) => String(Math.trunc(n));

/* Columns the home table and every source that has it can supply. A column the
   home schema added later keeps its DEFAULT instead of failing on NOT NULL. */
function sharedColumns(name, homeCols) {
  const srcTables = sources.map((s) => s.dump.tables.get(name)).filter(Boolean);
  if (!homeCols) return srcTables.length ? srcTables[0].columns : null;
  return homeCols.filter((c) => srcTables.every((t) => t.columns.includes(c)));
}

/* ---------- merge ---------- */

const home = parseDump(readFileSync(homeFile, 'utf8'));
const sources = sourceFiles.map((f) => ({ file: f, dump: parseDump(readFileSync(f, 'utf8')) }));

const stmts = [];
const notes = [];

function pkOf(table, name) {
  const dumpPk = home.primaryKey.get(name) || sources.find((s) => s.dump.primaryKey.get(name))?.dump.primaryKey.get(name);
  return dumpPk || (table.columns.length ? [table.columns[0]] : ['rowid']);
}

// ---- wallet_users: never lower a number, never mint one ----
const userTable = { columns: [], rows: new Map() };
const homeUsers = home.tables.get('wallet_users');
if (homeUsers) { userTable.columns = homeUsers.columns; for (const [k, v] of homeUsers.rows) userTable.rows.set(k, v); }
else {
  const any = sources.find((s) => s.dump.tables.get('wallet_users'));
  if (any) userTable.columns = any.dump.tables.get('wallet_users').columns;
}

const NUMERIC = ['gems', 'wagered', 'deposited', 'deposit_left'];
const stats = { added: 0, changed: 0, gemsKept: 0, wageredKept: 0 };

for (const src of sources) {
  const t = src.dump.tables.get('wallet_users');
  if (!t) continue;
  for (const [key, row] of t.rows) {
    const cur = userTable.rows.get(key);
    if (!cur) {
      userTable.rows.set(key, row);
      stats.added++;
      continue;
    }
    let touched = false;
    for (const col of NUMERIC) {
      if (!(col in row)) continue;
      const a = num(cur[col]);
      const b = num(row[col]);
      if (b === null) continue;
      if (a === null) { cur[col] = row[col]; touched = true; continue; }
      const merged = (SUM && (col === 'wagered' || col === 'deposited')) ? a + b : Math.max(a, b);
      if (merged !== a) {
        cur[col] = sqlNum(merged);
        touched = true;
        if (col === 'gems') stats.gemsKept += merged - a;
        if (col === 'wagered') stats.wageredKept += merged - a;
      }
    }
    if (touched) {
      const rev = num(cur.sync_rev);
      if (rev !== null) cur.sync_rev = sqlNum(rev + 1);
      stats.changed++;
    }
  }
}

if (userTable.rows.size) {
  const all = userTable.columns.length ? userTable.columns : Object.keys(userTable.rows.values().next().value);
  const shared = sharedColumns('wallet_users', userTable.columns.length ? userTable.columns : null);
  const cols = shared && shared.length ? shared : all;
  const values = [...userTable.rows.values()].map((r) => '(' + cols.map((c) => (r[c] === undefined ? 'NULL' : r[c])).join(', ') + ')');
  const updates = cols.filter((c) => c !== 'roblox_id').map((c) => {
    if (NUMERIC.includes(c)) return `${c} = MAX(COALESCE(${c},0), COALESCE(excluded.${c},0))`;
    if (c === 'sync_rev') return `sync_rev = COALESCE(${c},0) + 1`;
    if (c === 'username') return `username = COALESCE(${c}, excluded.username)`;
    return `${c} = COALESCE(${c}, excluded.${c})`;
  });
  stmts.push(
    `-- wallet_users: ${userTable.rows.size} players, balances never lowered\n` +
    `INSERT INTO wallet_users (${cols.join(', ')}) VALUES\n  ` + values.join(',\n  ') + '\n' +
    `ON CONFLICT(roblox_id) DO UPDATE SET\n  ` + updates.join(',\n  ') + ';'
  );
}

// ---- everything else: union by primary key ----
const UNION_TABLES = ['wallet_pets', 'wallet_deposits', 'wallet_withdrawals', 'market_listings', 'giveaways', 'giveaway_entries', 'test_money', 'owners', 'testers'];
for (const name of UNION_TABLES) {
  const merged = new Map();
  const homeT = home.tables.get(name);
  let cols = homeT ? homeT.columns : null;
  if (homeT) for (const [k, v] of homeT.rows) merged.set(k, v);
  let added = 0;
  for (const src of sources) {
    const t = src.dump.tables.get(name);
    if (!t) continue;
    if (!cols) cols = t.columns;
    for (const [k, v] of t.rows) {
      if (!merged.has(k)) { merged.set(k, v); added++; }
    }
  }
  if (!merged.size || !cols) continue;
  const shared = sharedColumns(name, homeT ? homeT.columns : null);
  if (shared && shared.length) cols = shared;
  const values = [...merged.values()].map((r) => '(' + cols.map((c) => (r[c] === undefined ? 'NULL' : r[c])).join(', ') + ')');
  const keyCols = home.primaryKey.get(name) || sources.find((s) => s.dump.primaryKey.get(name))?.dump.primaryKey.get(name) || [cols[0]];
  stmts.push(
    `-- ${name}: ${merged.size} rows (${added} new)\n` +
    `INSERT OR IGNORE INTO ${name} (${cols.join(', ')}) VALUES\n  ` + values.join(',\n  ') + ';'
  );
  notes.push(`${name}: +${added}`);
}

const header = [
  '-- BloxyTurn database merge',
  '-- home: ' + homeFile,
  '-- sources: ' + sourceFiles.join(', '),
  '-- generated by merge_d1.mjs. Balances keep the larger value; nothing is minted.',
  'BEGIN TRANSACTION;',
  ''
].join('\n');
const footer = '\nCOMMIT;\n';
process.stdout.write(header + stmts.join('\n\n') + footer);

if (REPORT) {
  console.error('players added to home: ' + stats.added);
  console.error('players updated: ' + stats.changed);
  console.error('gems kept that home did not have: ' + stats.gemsKept);
  console.error('wagered kept that home did not have: ' + stats.wageredKept);
  for (const n of notes) console.error(n);
}
