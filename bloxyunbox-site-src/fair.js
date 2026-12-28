/* BloxyTurn provably fair core (Cloudflare Worker or Node 18+).
   Commit-reveal: the server picks a 32-byte seed, publishes SHA-256(seed) before
   the round, mixes it with the player's own client seed and the round nonce, and
   reveals the seed when the player rotates it. Anyone can recompute the floats. */
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export function newServerSeed() {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return hex(b);
}

export async function hashSeed(seedHex) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(String(seedHex)));
  return hex(d);
}

async function hmac(keyHex, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode(String(keyHex)),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}

/* Four bytes at a time, big-endian, divided by 2^32 - the Stake scheme, so the
   numbers are reproducible in any language. */
export function floatsFrom(bytes, count) {
  const out = [];
  for (let i = 0; i < count; i++) {
    let v = 0;
    for (let j = 0; j < 4; j++) v = v * 256 + (bytes[i * 4 + j] || 0);
    out.push(v / 4294967296);
  }
  return out;
}

/* A SHA-256 HMAC carries 8 floats, so longer rounds pull the next block with a
   cursor, exactly like Stake does. Without this a 16-row Plinko would read past
   the end of the digest and the last steps would always fall the same way. */
export async function roundFloats({ serverSeed, clientSeed, nonce, count = 8 }) {
  const n = Math.max(1, Math.floor(nonce) || 1);
  const out = [];
  for (let cursor = 0; out.length < count; cursor++) {
    const bytes = await hmac(serverSeed, `${clientSeed || 'player'}:${n}:${cursor}`);
    for (const f of floatsFrom(bytes, 8)) out.push(f);
  }
  return out.slice(0, count);
}

/* Integer in [0, n) without modulo bias. */
export function intFrom(f, n) {
  return Math.min(n - 1, Math.max(0, Math.floor(f * n)));
}

export async function verifyRound({ serverSeed, clientSeed, nonce, count = 8 }) {
  const seedHash = await hashSeed(serverSeed);
  const floats = await roundFloats({ serverSeed, clientSeed, nonce, count });
  return { seedHash, floats };
}
