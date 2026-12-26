// Postgres adapter with the same prepare()/bind()/first()/all()/run() shape the
// worker uses on Cloudflare D1. It translates the small set of SQLite spellings
// the worker uses:
//   - ? placeholders                      -> $1, $2, ...
//   - INTEGER PRIMARY KEY AUTOINCREMENT   -> BIGSERIAL PRIMARY KEY
//   - INTEGER columns                     -> BIGINT (SQLite integers are 64-bit)
//   - COLLATE NOCASE                      -> dropped in tables, LOWER(col) in ORDER BY
//   - INSERT OR IGNORE                    -> INSERT ... ON CONFLICT DO NOTHING
//   - chat insert meta.last_row_id        -> INSERT ... RETURNING id
// The worker's promo/affiliate codes are uppercased before they reach SQL, and
// owner/tester deletes already use lower(name), so plain TEXT works for them.

export function translateD1Sql(sql) {
  const text = String(sql == null ? '' : sql);
  let out = '';
  let index = 0;
  let inQuote = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuote) {
      out += ch;
      if (ch === "'") {
        if (text[i + 1] === "'") { out += "'"; i += 1; } else { inQuote = false; }
      }
      continue;
    }
    if (ch === "'") { inQuote = true; out += ch; continue; }
    if (ch === '?') { index += 1; out += '$' + index; continue; }
    out += ch;
  }
  let s = out;
  const isDdl = /^\s*(CREATE\s+(TABLE|INDEX|UNIQUE)|ALTER\s+TABLE)/i.test(s);

  s = s.replace(/INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT/gi, 'BIGSERIAL PRIMARY KEY');
  if (isDdl) {
    if (/^\s*CREATE\s+TABLE/i.test(s)) s = s.replace(/\bINTEGER\b/g, 'BIGINT');
    s = s.replace(/\s+COLLATE\s+NOCASE\b/gi, '');
  } else {
    s = s.replace(/\b([A-Za-z_][A-Za-z0-9_.]*)\s+COLLATE\s+NOCASE\b/gi, 'LOWER($1)');
    s = s.replace(/\bCOLLATE\s+NOCASE\b/gi, '');
  }

  if (/^\s*INSERT\s+OR\s+IGNORE\s+INTO/i.test(s)) {
    s = s.replace(/^(\s*)INSERT\s+OR\s+IGNORE\s+INTO/i, '$1INSERT INTO');
    if (!/\bON\s+CONFLICT\b/i.test(s)) s = s.replace(/;\s*$/, '') + ' ON CONFLICT DO NOTHING';
  }

  if (/\bDO\s+UPDATE\s+SET\b/i.test(s)) s = qualifyUpsert(s);

  let lastRowIdColumn = '';
  if (/^\s*INSERT\s+INTO\s+chat_messages\b/i.test(s) && !/\bRETURNING\b/i.test(s)) {
    s += ' RETURNING id';
    lastRowIdColumn = 'id';
  }
  return { sql: s, lastRowIdColumn };
}

/* In Postgres, a bare column name on the right of ON CONFLICT DO UPDATE SET is
   ambiguous between the old row and "excluded". SQLite allows "qty = qty + 1".
   Prefix those names with the target table. */
function qualifyUpsert(sql) {
  const head = /^\s*INSERT\s+INTO\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/i.exec(sql);
  const dm = /\bDO\s+UPDATE\s+SET\b/i.exec(sql);
  if (!head || !dm) return sql;
  const table = head[1];
  const cols = new Set(head[2].split(',').map((c) => c.trim().toLowerCase()).filter(Boolean));
  const before = sql.slice(0, dm.index + dm[0].length);
  const tail = sql.slice(dm.index + dm[0].length);
  const parts = [];
  let depth = 0;
  let start = 0;
  let inQuote = false;
  for (let i = 0; i < tail.length; i++) {
    const ch = tail[i];
    if (inQuote) {
      if (ch === "'") { if (tail[i + 1] === "'") i += 1; else inQuote = false; }
      continue;
    }
    if (ch === "'") { inQuote = true; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) { parts.push(tail.slice(start, i)); start = i + 1; }
  }
  parts.push(tail.slice(start));
  const rebuilt = parts.map((part) => {
    const m = /^(\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)([\s\S]*)$/.exec(part);
    if (!m) return part;
    return m[1] + m[2] + m[3] + qualifyExpr(m[4], table, cols);
  }).join(',');
  return before + rebuilt;
}

function qualifyExpr(expr, table, cols) {
  let out = '';
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (ch === "'") {
      out += ch;
      i += 1;
      while (i < expr.length) {
        out += expr[i];
        if (expr[i] === "'") {
          if (expr[i + 1] === "'") { out += "'"; i += 2; continue; }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < expr.length && /[A-Za-z0-9_]/.test(expr[j])) j += 1;
      const word = expr.slice(i, j);
      const prev = i > 0 ? expr[i - 1] : '';
      const next = j < expr.length ? expr[j] : '';
      if (prev !== '.' && next !== '.' && cols.has(word.toLowerCase())) out += table + '.' + word;
      else out += word;
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/* runQuery(sql, params) -> { rows, rowCount }. */
export function createPgD1(runQuery) {
  function makeStatement(sql, params) {
    const translated = translateD1Sql(sql);
    async function execute() {
      const res = await runQuery(translated.sql, params || []);
      return { rows: (res && res.rows) || [], rowCount: Number(res && res.rowCount) || 0 };
    }
    return {
      bind: (...next) => makeStatement(sql, next),
      async first(column) {
        const res = await execute();
        const row = res.rows.length ? res.rows[0] : null;
        if (row == null) return null;
        return column ? row[column] : row;
      },
      async all() {
        const res = await execute();
        return {
          success: true,
          results: res.rows,
          meta: { changes: res.rowCount, last_row_id: translated.lastRowIdColumn && res.rows[0] ? Number(res.rows[0][translated.lastRowIdColumn]) || 0 : 0 },
        };
      },
      async run() {
        const res = await execute();
        return {
          success: true,
          meta: { changes: res.rowCount, last_row_id: translated.lastRowIdColumn && res.rows[0] ? Number(res.rows[0][translated.lastRowIdColumn]) || 0 : 0 },
        };
      },
    };
  }
  return {
    prepare: (sql) => makeStatement(sql, []),
    async batch(statements) {
      const out = [];
      for (const statement of statements) out.push(await statement.run());
      return out;
    },
  };
}

/* Live adapter for a Hostless Postgres connection string (uses the pg package). */
export async function createPgPoolDb(connectionString) {
  const { default: pg } = await import('pg');
  /* BIGINT (int8) comes back as text from pg; values fit in a JS number here (gems, timestamps). */
  pg.types.setTypeParser(20, (value) => {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : value;
  });
  const pool = new pg.Pool({ connectionString, max: 4, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000 });
  pool.on('error', (error) => console.error('[pg] pool error: ' + ((error && error.message) || error)));
  const debug = String(process.env.PG_DEBUG || '') === '1';
  return createPgD1(async (sql, params) => {
    if (debug) console.log('[pg] ' + sql.slice(0, 200));
    const res = await pool.query(sql, params);
    return { rows: res.rows, rowCount: res.rowCount };
  });
}
