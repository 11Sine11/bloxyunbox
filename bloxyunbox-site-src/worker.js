const SITE_VERSION = '2.23';
const BUILTIN_OWNERS = ['PIZZABOT_123'];
const OWNER_MAX = 100;
const CHAT_MAX_TEXT = 300;
const CHAT_HISTORY = 60;
const CHAT_POLL_LIMIT = 100;
const CHAT_KEEP = 300;
const CHAT_TIMEOUT_MS = 5 * 60 * 1000;
const CHAT_TIMEOUT_MINUTES = 5;
let chatSchemaReady = false;
const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};

function json(data, status = 200, extraHeaders = null) {
  const headers = extraHeaders ? { ...JSON_HEADERS, ...extraHeaders } : JSON_HEADERS;
  return new Response(JSON.stringify(data), { status, headers });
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

function cleanChatAuthor(value) {
  const id = String(value == null ? '' : value).trim();
  return /^[A-Za-z0-9_-]{6,64}$/.test(id) ? id : '';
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
  return /^https?:\/\//i.test(url) && url.length <= 500 ? url : '';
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
    if (run.length >= 2 && CUSS_RE.test(run)) return true;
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
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS owners (name TEXT PRIMARY KEY COLLATE NOCASE, added_at INTEGER NOT NULL)'
  ).run();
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
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) {
      return json({ ok: false, error: 'forbidden_origin', message: 'Owner changes must come from the site.' }, 403);
    }
    let body;
    try {
      body = await request.json();
    } catch (error) {
      return json({ ok: false, error: 'bad_request', message: 'Invalid request.' }, 400);
    }
    const actor = cleanOwnerName(body && body.actor);
    const action = String((body && body.action) || '');
    const name = cleanOwnerName(body && body.name);
    const current = await ownersPayload(env);
    const isOwnerActor = !!actor && current.owners.some((owner) => owner.name.toLowerCase() === actor.toLowerCase());
    if (!isOwnerActor) {
      return json({ ok: false, error: 'owner_only', message: 'Only owners can change the owner list.' }, 403);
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
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS chat_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, author TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, lv INTEGER NOT NULL DEFAULT 1, avatar TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, reply_id TEXT NOT NULL DEFAULT '', reply_name TEXT NOT NULL DEFAULT '', reply_text TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)"
  ).run();
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS chat_timeouts (timeout_key TEXT PRIMARY KEY, ends_at INTEGER NOT NULL, created_at INTEGER NOT NULL)'
  ).run();
  chatSchemaReady = true;
}

function chatOut(row) {
  const replyId = cleanChatId(row.reply_id);
  return {
    id: String(row.id),
    author: cleanChatAuthor(row.author),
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
      const messages = rows.map(chatOut);
      const last = messages.length ? Number(messages[messages.length - 1].id) : after;
      const viewer = cleanChatAuthor(url.searchParams.get('viewer'));
      const viewerName = cleanOwnerName(url.searchParams.get('name'));
      const timeout = await chatTimeoutFor(env, viewer, viewerName, Date.now());
      return json({ ok: true, shared: true, messages, last, timeout });
    }
    if (request.method !== 'POST') {
      return json({ ok: false, error: 'method_not_allowed', message: 'Method not allowed.' }, 405);
    }
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) {
      return json({ ok: false, error: 'forbidden_origin', message: 'Messages must come from the site.' }, 403);
    }
    let body;
    try {
      body = await request.json();
    } catch (error) {
      return json({ ok: false, error: 'bad_request', message: 'Invalid request.' }, 400);
    }
    const author = cleanChatAuthor(body && body.author);
    const name = cleanOwnerName(body && body.name) || 'Guest';
    const lv = Math.max(1, Math.min(200, Math.floor(Number(body && body.lv) || 1)));
    const avatar = cleanChatAvatar(body && body.avatar);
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
          message: 'Cuss words are not allowed. You are timed out from chat for 5 minutes.',
          timeout,
        },
        403,
        { 'Retry-After': String(CHAT_TIMEOUT_MINUTES * 60) }
      );
    }
    const recent = author
      ? await env.DB.prepare('SELECT created_at FROM chat_messages WHERE author = ? ORDER BY id DESC LIMIT 1')
          .bind(author)
          .first()
      : await env.DB.prepare('SELECT created_at FROM chat_messages WHERE lower(name) = lower(?) ORDER BY id DESC LIMIT 1')
          .bind(name)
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
    const message = chatOut({
      id,
      author,
      name,
      lv,
      avatar,
      text,
      reply_id: replyId,
      reply_name: replyName,
      reply_text: replyText,
      created_at: now,
    });
    return json({ ok: true, shared: true, message });
  } catch (error) {
    return json({ ok: false, error: 'chat_unavailable', message: 'Chat is not available right now.' }, 503);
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

export default {
  async fetch(request, env) {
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
    if (url.pathname === '/api/altban/visit') {
      return json({ ok: false, error: 'altban_server_not_connected' }, 404);
    }
    return serveAsset(request, env);
  },
};
