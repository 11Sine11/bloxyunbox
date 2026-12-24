const SITE_VERSION = '2.49';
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
const WALLET_WAGER_MULT = 1;
const WALLET_BOT_OFFLINE_MS = 90 * 1000;
const WALLET_JOIN_LINK = 'https://www.roblox.com/games/8737899170';
const WALLET_BOT_LOG_KEEP = 300;
let walletSchemaReady = false;

const WALLET_VARIANTS = ['Normal', 'Golden', 'Rainbow', 'Shiny', 'Shiny Golden', 'Shiny Rainbow'];
const COSMIC_INDEX = new Map();
const COSMIC_BY_NAME = new Map();
for (const row of COSMIC_CATALOG) {
  const entry = { name: row[0], variant: row[1], value: Number(row[2]) || 0, cat: row[3], thumb: String(row[4] || '') };
  COSMIC_INDEX.set((entry.name + '|' + entry.variant).toLowerCase(), entry);
  // The catalogue stores "Golden Huge Pixel Bee", the game reports the pet as "Huge Pixel Bee" + pt=1.
  // Register the bare name too, so a deposit from the bot finds the same row.
  const bareName = entry.name.replace(/^(shiny|golden|rainbow)\s+/i, '').trim();
  if (bareName && bareName.toLowerCase() !== entry.name.toLowerCase()) {
    const bareKey = (bareName + '|' + entry.variant).toLowerCase();
    if (!COSMIC_INDEX.has(bareKey)) COSMIC_INDEX.set(bareKey, entry);
  }
  const key = entry.name.toLowerCase();
  if (!COSMIC_BY_NAME.has(key)) COSMIC_BY_NAME.set(key, []);
  COSMIC_BY_NAME.get(key).push(entry);
}

function cosmicVariantOf(pt, sh) {
  const base = Number(pt) === 1 ? 'Golden' : Number(pt) === 2 ? 'Rainbow' : 'Normal';
  if (!sh) return base;
  return base === 'Normal' ? 'Shiny' : 'Shiny ' + base;
}

/** Same lookup order the page uses: exact, then base name, then Normal. */
function cosmicPrice(name, variant) {
  const wanted = String(name || '').trim();
  if (!wanted) return null;
  const v = String(variant || 'Normal').trim() || 'Normal';
  const exact = COSMIC_INDEX.get((wanted + '|' + v).toLowerCase());
  if (exact) return exact;
  const base = wanted.replace(/^(shiny|golden|rainbow)\s+/i, '').trim();
  for (const key of new Set([wanted.toLowerCase(), base.toLowerCase()])) {
    const list = COSMIC_BY_NAME.get(key);
    if (!list) continue;
    const hit = list.find((x) => x.variant.toLowerCase() === v.toLowerCase());
    if (hit) return hit;
    const normal = list.find((x) => x.variant === 'Normal');
    if (normal) return normal;
  }
  return null;
}

function walletConfigured(env) {
  return Boolean(env && env.DB && env.BOT_API_KEY && env.WALLET_SECRET);
}

function walletNotConfigured() {
  return json({ ok: false, error: 'wallet_not_configured', message: 'The shared wallet is not set up yet.' }, 503);
}

async function ensureWalletSchema(env) {
  if (walletSchemaReady) return;
  await env.DB.batch([
    env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS wallet_users (roblox_id TEXT PRIMARY KEY, username TEXT, gems INTEGER NOT NULL DEFAULT 0, wagered INTEGER NOT NULL DEFAULT 0, deposited INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)'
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
    env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS wallet_bot_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, bot TEXT NOT NULL, at INTEGER NOT NULL, level TEXT, tag TEXT, msg TEXT)'
    ),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS wallet_pets_owner ON wallet_pets (roblox_id, status)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS wallet_wd_owner ON wallet_withdrawals (roblox_id, created_at)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS wallet_wd_queue ON wallet_withdrawals (status, bot)'),
  ]);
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

function cleanWalletKey(value) {
  const key = String(value == null ? '' : value).trim();
  return /^[A-Za-z0-9_.:-]{1,96}$/.test(key) ? key : '';
}

function walletInt(value) {
  const num = Math.floor(Number(value) || 0);
  return Number.isFinite(num) ? num : 0;
}

/* ---------- wallet reads ---------- */
async function walletLoad(env, robloxId) {
  const user = await env.DB.prepare('SELECT * FROM wallet_users WHERE roblox_id = ?').bind(robloxId).first();
  const pets = await env.DB.prepare("SELECT uid, name, variant, value FROM wallet_pets WHERE roblox_id = ? AND status = 'owned' ORDER BY value DESC")
    .bind(robloxId)
    .all();
  const held = await env.DB.prepare("SELECT uid, name, variant, value FROM wallet_pets WHERE roblox_id = ? AND status = 'withdrawing'")
    .bind(robloxId)
    .all();
  const gems = user ? walletInt(user.gems) : 0;
  const deposited = user ? walletInt(user.deposited) : 0;
  const wagered = user ? walletInt(user.wagered) : 0;
  const need = Math.round(deposited * WALLET_WAGER_MULT);
  return {
    roblox_id: robloxId,
    username: user ? String(user.username || '') : '',
    gems,
    wagered,
    deposited,
    wager_required: need,
    wager_left: Math.max(0, need - wagered),
    pets: (pets.results || []).map((p) => ({ uid: String(p.uid), name: String(p.name), variant: String(p.variant), value: walletInt(p.value) })),
    withdrawing: (held.results || []).map((p) => ({ uid: String(p.uid), name: String(p.name), value: walletInt(p.value) })),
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
    await env.DB.prepare("UPDATE wallet_pets SET status = 'owned' WHERE uid = ?").bind(String(row.pet_uid)).run();
  } else if (String(row.type) === 'gems') {
    await env.DB.prepare('UPDATE wallet_users SET gems = gems + ? WHERE roblox_id = ?').bind(walletInt(row.amount), String(row.roblox_id)).run();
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
  await env.DB.prepare(
    "UPDATE wallet_withdrawals SET bot = '' WHERE status = 'queued' AND bot IS NOT NULL AND bot != '' AND bot NOT IN (SELECT name FROM wallet_bots WHERE last_seen > ?)"
  )
    .bind(now - WALLET_BOT_OFFLINE_MS)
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
  if (!bot) return json({ ok: false, error: 'bot_required' }, 400);
  const via = String(url.searchParams.get('via') || '').trim();
  const viaSql = (via === 'trade' || via === 'mailbox') ? ' AND transport = ?' : '';
  const viaArgs = viaSql ? [via] : [];
  const rows = await env.DB.prepare(
    "SELECT * FROM wallet_withdrawals WHERE status IN ('queued', 'sent') AND (bot IS NULL OR bot = '' OR bot = ?)" + viaSql + " ORDER BY created_at ASC LIMIT 40"
  ).bind(bot, ...viaArgs).all();
  const list = [];
  for (const row of rows.results || []) {
    if (!String(row.bot || '')) {
      // Claim it for this bot so two bots cannot pay the same job.
      const claim = await env.DB.prepare(
        "UPDATE wallet_withdrawals SET bot = ? WHERE id = ? AND status IN ('queued', 'sent') AND (bot IS NULL OR bot = '')" + viaSql
      ).bind(bot, String(row.id), ...viaArgs).run();
      if (claim && claim.meta && Number(claim.meta.changes) === 0) continue;
    }
    const variant = walletVariantLabel(row.pt, row.sh);
    list.push({
      id: String(row.id),
      username: String(row.username || ''),
      roblox_id: String(row.roblox_id),
      type: String(row.type),
      amount: walletInt(row.amount),
      pet_name: row.pet_name ? String(row.pet_name) : '',
      pet_uid: row.pet_uid ? String(row.pet_uid) : '',
      variant,
      pt: walletInt(row.pt),
      sh: walletInt(row.sh) === 1,
      transport: String(row.transport || 'trade'),
      created: walletInt(row.created_at),
    });
  }
  return json({ ok: true, count: list.length, withdrawals: list });
}

function walletVariantLabel(pt, sh) {
  const base = walletInt(pt) === 1 ? 'Golden' : walletInt(pt) === 2 ? 'Rainbow' : 'Normal';
  if (!walletInt(sh)) return base;
  return base === 'Normal' ? 'Shiny' : 'Shiny ' + base;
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
    if (status !== 'queued' && status !== 'sent') continue;
    await env.DB.prepare("UPDATE wallet_withdrawals SET status = 'paid', paid_at = ? WHERE id = ?").bind(Date.now(), String(row.id)).run();
    if (String(row.type) === 'pet' && row.pet_uid) {
      await env.DB.prepare('DELETE FROM wallet_pets WHERE uid = ?').bind(String(row.pet_uid)).run();
    }
    done += 1;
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
      await env.DB.prepare("UPDATE wallet_withdrawals SET status = 'failed', reason = ? WHERE id = ?").bind(reason, String(row.id)).run();
      await walletReleaseHold(env, row);
    } else if (info.no_stock) {
      await env.DB.prepare("UPDATE wallet_withdrawals SET status = 'queued', reason = ?, bot = NULL WHERE id = ?").bind(reason, String(row.id)).run();
    } else {
      await env.DB.prepare('UPDATE wallet_withdrawals SET reason = ? WHERE id = ?').bind(reason, String(row.id)).run();
    }
    done += 1;
  }
  return json({ ok: true, failed_count: done });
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
  const now = Date.now();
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
      const variant = cleanWalletName(row.variant) || cosmicVariantOf(row.pt, row.sh);
      const exact = COSMIC_INDEX.get((String(row.pet).trim() + '|' + variant).toLowerCase());
      // A variant that is not in the catalogue must never be credited at the Normal price.
      const price = (!exact && String(variant).toLowerCase() !== 'normal') ? null : (exact || cosmicPrice(row.pet, variant));
      if (!price) {
        await env.DB.prepare(
          "INSERT INTO wallet_deposits (uuid, roblox_id, kind, pet, variant, qty, value, status, source, created_at) VALUES (?, ?, 'pet', ?, ?, 0, 0, 'unknown_pet', ?, ?)"
        )
          .bind(uuid, robloxId, String(row.pet).slice(0, 64), variant, source, now)
          .run();
        results[uuid] = 'unknown_pet';
        continue;
      }
      const value = Math.max(0, Math.round(price.value));
      await env.DB.prepare(
        "INSERT INTO wallet_pets (uid, roblox_id, name, variant, value, status, created_at) VALUES (?, ?, ?, ?, ?, 'owned', ?)"
      )
        .bind('dep-' + uuid, robloxId, price.name, price.variant, value, now)
        .run();
      await env.DB.prepare(
        "INSERT INTO wallet_deposits (uuid, roblox_id, kind, pet, variant, qty, value, status, source, created_at) VALUES (?, ?, 'pet', ?, ?, 1, ?, 'credited', ?, ?)"
      )
        .bind(uuid, robloxId, price.name, price.variant, value, source, now)
        .run();
      results[uuid] = 'credited';
      continue;
    }
    const qty = walletInt(row.qty);
    if (qty < 1) {
      results[uuid] = 'invalid';
      continue;
    }
    await env.DB.prepare('UPDATE wallet_users SET gems = gems + ?, deposited = deposited + ? WHERE roblox_id = ?')
      .bind(qty, qty, robloxId)
      .run();
    await env.DB.prepare(
      "INSERT INTO wallet_deposits (uuid, roblox_id, kind, pet, variant, qty, value, status, source, created_at) VALUES (?, ?, 'gems', NULL, NULL, ?, ?, 'credited', ?, ?)"
    )
      .bind(uuid, robloxId, qty, qty, source, now)
      .run();
    results[uuid] = 'credited';
  }
  const inserted = Object.keys(results).filter((k) => results[k] === 'credited').length;
  return json({ ok: true, results, inserted_count: inserted });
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
  const username = cleanWalletName(body && body.username);
  if (!robloxId) return json({ ok: false, error: 'roblox_id must be numeric' }, 400);
  if (!username) return json({ ok: false, error: 'username required' }, 400);
  const origin = request.headers.get('Origin');
  const url = new URL(request.url);
  if (origin && origin !== url.origin) return json({ ok: false, error: 'forbidden_origin' }, 403);
  await walletEnsureUser(env, robloxId, username);
  return json({ ok: true, token: await walletIssueToken(env, robloxId), wallet: await walletLoad(env, robloxId) });
}

async function handleWalletGet(request, env) {
  const robloxId = await walletReadToken(env, request);
  if (!robloxId) return json({ ok: false, error: 'bad_token' }, 401);
  return json({ ok: true, wallet: await walletLoad(env, robloxId) });
}

/**
 * The page plays locally and pushes the result here after each change.
 * Gems and wagered come from the page (it is the game engine), pets are
 * reconciled against D1 so a deposit or a withdrawal cannot be undone by a
 * stale tab. Pets held for a withdrawal are never touched here.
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
  const gems = Math.max(0, walletInt(body && body.gems));
  const wagered = Math.max(0, walletInt(body && body.wagered));
  const pets = Array.isArray(body && body.pets) ? body.pets.slice(0, 200) : [];

  await walletEnsureUser(env, robloxId, body && body.username);
  await env.DB.prepare('UPDATE wallet_users SET gems = ?, wagered = ? WHERE roblox_id = ?').bind(gems, wagered, robloxId).run();

  const keep = new Set();
  const now = Date.now();
  for (const pet of pets) {
    const uid = cleanWalletKey(pet && pet.uid);
    if (!uid) continue;
    const name = cleanWalletName(pet && pet.name);
    if (!name) continue;
    const variant = cleanWalletName(pet && pet.variant) || 'Normal';
    const value = Math.max(0, walletInt(pet && pet.value));
    keep.add(uid);
    const existing = await env.DB.prepare('SELECT uid, status FROM wallet_pets WHERE uid = ?').bind(uid).first();
    if (existing) {
      if (String(existing.status) === 'withdrawing') continue;
      await env.DB.prepare('UPDATE wallet_pets SET name = ?, variant = ?, value = ? WHERE uid = ?').bind(name, variant, value, uid).run();
    } else {
      await env.DB.prepare("INSERT INTO wallet_pets (uid, roblox_id, name, variant, value, status, created_at) VALUES (?, ?, ?, ?, ?, 'owned', ?)")
        .bind(uid, robloxId, name, variant, value, now)
        .run();
    }
  }
  const owned = await env.DB.prepare("SELECT uid FROM wallet_pets WHERE roblox_id = ? AND status = 'owned'").bind(robloxId).all();
  for (const row of owned.results || []) {
    const uid = String(row.uid);
    if (keep.has(uid)) continue;
    if (uid.startsWith('dep-')) continue; // credited by a bot, never deleted by a stale page
    await env.DB.prepare('DELETE FROM wallet_pets WHERE uid = ?').bind(uid).run();
  }
  return json({ ok: true, wallet: await walletLoad(env, robloxId) });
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
  const transport = body && body.transport === 'mailbox' ? 'mailbox' : 'trade';
  const type = body && body.type === 'pet' ? 'pet' : 'gems';
  const wallet = await walletLoad(env, robloxId);
  if (!wallet.username) return json({ ok: false, error: 'verify_first', message: 'Verify your Roblox account first.' }, 400);

  const id = 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const now = Date.now();

  if (type === 'pet') {
    const petUid = cleanWalletKey(body && body.pet_uid);
    const pet = await env.DB.prepare("SELECT * FROM wallet_pets WHERE uid = ? AND roblox_id = ? AND status = 'owned'").bind(petUid, robloxId).first();
    if (!pet) return json({ ok: false, error: 'pet_not_in_wallet', message: 'That pet is not in your wallet.' }, 400);
    await env.DB.prepare("UPDATE wallet_pets SET status = 'withdrawing' WHERE uid = ?").bind(petUid).run();
    const parts = String(pet.variant || 'Normal').split(' ');
    const bot = await walletPickBot(env, transport);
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
    return json({ ok: true, withdrawal: { id, type: 'pet', transport, bot }, wallet: await walletLoad(env, robloxId) });
  }

  const amount = walletInt(body && body.amount);
  if (amount < WALLET_GEM_MIN_WITHDRAW) {
    return json({ ok: false, error: 'amount_too_small', message: 'Minimum gem withdrawal is ' + WALLET_GEM_MIN_WITHDRAW + '.' }, 400);
  }
  if (amount > wallet.gems) return json({ ok: false, error: 'insufficient_gems', message: 'Not enough gems.' }, 400);
  if (wallet.wager_left > 0) {
    return json({ ok: false, error: 'wager_required', message: 'Wager ' + wallet.wager_left + ' more gems first.' }, 400);
  }
  await env.DB.prepare('UPDATE wallet_users SET gems = gems - ? WHERE roblox_id = ?').bind(amount, robloxId).run();
  const bot = await walletPickBot(env, transport);
  await env.DB.prepare(
    'INSERT INTO wallet_withdrawals (id, roblox_id, username, type, amount, pet_uid, pet_name, pt, sh, transport, status, bot, created_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, 0, ?, ?, ?, ?)'
  )
    .bind(id, robloxId, wallet.username, 'gems', amount, transport, 'queued', bot, now)
    .run();
  return json({ ok: true, withdrawal: { id, type: 'gems', transport, bot }, wallet: await walletLoad(env, robloxId) });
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
  const rows = await env.DB.prepare('SELECT * FROM wallet_bots ORDER BY name ASC LIMIT 50').all();
  const bots = (rows.results || []).map((bot) => ({
    name: String(bot.name),
    online: now - walletInt(bot.last_seen) < WALLET_BOT_OFFLINE_MS,
    gems: bot.gems == null ? null : walletInt(bot.gems),
    stage: String(bot.stage || ''),
    role: String(bot.role || 'both'),
    transport: String(bot.transport || 'both'),
    join_link: WALLET_JOIN_LINK,
  }));
  return json({ ok: true, bots, online: bots.filter((b) => b.online).length, join_link: WALLET_JOIN_LINK, catalog: COSMIC_CATALOG.length });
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
async function handleWalletRoute(request, env, url) {
  const path = url.pathname;
  const isBotRoute =
    path === '/api/bot/heartbeat' ||
    path === '/api/bot/log' ||
    path === '/api/bot/withdrawals' ||
    path === '/api/bot/processed' ||
    path === '/api/bot/failed' ||
    path === '/api/bot/deposit' ||
    path === '/api/bot/pets' ||
    path === '/api/bot/queue';
  const isWalletRoute = path === '/api/wallet' || path.startsWith('/api/wallet/') || path === '/api/bots';
  if (!isBotRoute && !isWalletRoute) return null;
  if (!walletConfigured(env)) return walletNotConfigured();

  if (isBotRoute) {
    if (!botKeyOk(request, env)) return json({ ok: false, error: 'bad_bot_key' }, 401);
  }
  try {
    await ensureWalletSchema(env);
    if (path === '/api/bot/pets') return handleBotCatalog(env);
    if (path === '/api/bot/queue') {
      const botName = cleanWalletKey(url.searchParams.get('bot'));
      const rows = await env.DB.prepare(
        "SELECT type, COUNT(*) AS n FROM wallet_withdrawals WHERE status IN ('queued', 'sent') AND (bot IS NULL OR bot = '' OR bot = ?) GROUP BY type"
      ).bind(botName).all();
      const out = { gems: 0, pet: 0 };
      for (const row of rows.results || []) out[String(row.type)] = walletInt(row.n);
      return json({ ok: true, queue: out, join_link: WALLET_JOIN_LINK });
    }
    if (path === '/api/bots') return handleBotList(env);
    if (request.method === 'POST') {
      if (path === '/api/bot/heartbeat') return await handleBotHeartbeat(request, env);
      if (path === '/api/bot/log') return await handleBotLog(request, env);
      if (path === '/api/bot/processed') return await handleBotProcessed(request, env);
      if (path === '/api/bot/failed') return await handleBotFailed(request, env);
      if (path === '/api/bot/deposit') return await handleBotDeposit(request, env);
      if (path === '/api/wallet/session') return await handleWalletSession(request, env);
      if (path === '/api/wallet/sync') return await handleWalletSync(request, env);
      if (path === '/api/wallet/withdraw') return await handleWalletWithdraw(request, env);
      return json({ ok: false, error: 'method_not_allowed' }, 405);
    }
    if (request.method === 'GET') {
      if (path === '/api/bot/withdrawals') return await handleBotWithdrawals(request, env, url);
      if (path === '/api/wallet') return await handleWalletGet(request, env);
      if (path === '/api/wallet/withdrawals') return await handleWalletWithdrawalList(request, env);
      return json({ ok: false, error: 'method_not_allowed' }, 405);
    }
    return json({ ok: false, error: 'method_not_allowed' }, 405);
  } catch (error) {
    return json({ ok: false, error: 'wallet_unavailable', message: 'The shared wallet is not available right now.' }, 503);
  }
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
    const walletResponse = await handleWalletRoute(request, env, url);
    if (walletResponse) return walletResponse;
    return serveAsset(request, env);
  },
};
