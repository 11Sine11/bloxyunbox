/* Slot machine, Plinko and Chicken Crossing maths.
   Every payout table is solved at load so the return to player is exact, not
   guessed: change TARGET and the multipliers follow. Spins take provably fair
   floats, so the same seeds always produce the same result. */
import { intFrom } from './fair.js';

export const TARGET = { slots: 0.96, plinko: 0.97, chicken: 0.85 };
export const CHICKEN_GROW = 0.88;

/* ---------------- Slot machine: the LOSE OR LOSE cabinet ---------------- */
/* Reels are literal strips, in the order of the reference art: cherries, lemon,
   orange, plum, strawberry, dollar and the LOSE / OR / LOSE faces. */
export const SYMBOLS = {
  cherry: { face: '\u{1F352}', weight: 7, triple: 12 },
  lemon: { face: '\u{1F34B}', weight: 7, triple: 8 },
  orange: { face: '\u{1F34A}', weight: 6, triple: 6 },
  plum: { face: '\u{1F351}', weight: 5, triple: 5 },
  strawberry: { face: '\u{1F353}', weight: 4, triple: 20 },
  dollar: { face: '\u{1F4B2}', weight: 2, triple: 50 },
  lose: { face: 'LOSE', weight: 5, triple: 0 },
  or: { face: 'OR', weight: 3, triple: 0 },
};
const NAMES = Object.keys(SYMBOLS);
function buildStrip() {
  const strip = [];
  for (const n of NAMES) for (let i = 0; i < SYMBOLS[n].weight; i++) strip.push(n);
  return strip;
}
export const STRIPS = [buildStrip(), buildStrip(), buildStrip()];

function payFor(a, b, c) {
  const s = SYMBOLS;
  if (a === 'lose' && b === 'or' && c === 'lose') return 2;   /* the LOSE OR LOSE line */
  if (a === b && b === c) return s[a].triple;
  if (a === b || b === c || a === c) {
    const pair = a === b ? a : b === c ? b : a;
    if (pair === 'lose' || pair === 'or') return 0;
    return Math.max(0.4, s[pair].triple * 0.08);
  }
  return 0;
}

/* Exact RTP of the raw table, then one scale factor to land on the target. */
function rawSlotsRtp() {
  const n = STRIPS[0].length;
  let rtp = 0;
  for (const a of STRIPS[0]) for (const b of STRIPS[1]) for (const c of STRIPS[2]) {
    rtp += payFor(a, b, c);
  }
  return rtp / (n * n * n);
}
export const SLOTS_SCALE = TARGET.slots / rawSlotsRtp();

export function spinSlots(floats) {
  const reels = STRIPS.map((strip, i) => strip[intFrom(floats[i] || 0, strip.length)]);
  const raw = payFor(reels[0], reels[1], reels[2]);
  const multiplier = Math.round(raw * SLOTS_SCALE * 10000) / 10000;
  const line = reels.map((r) => SYMBOLS[r].face).join(' ');
  return { reels, line, multiplier, special: reels[0] === 'lose' && reels[1] === 'or' && reels[2] === 'lose' };
}

/* ---------------- Plinko ---------------- */
/* The ball falls one row at a time and steps left or right on each float, so the
   bucket is a binomial and the payout shape is solved to hit the target exactly. */
export function plinkoTable(rows = 16, risk = 'medium') {
  const shape = { low: 1.6, medium: 2.1, high: 2.8 }[risk] || 2.1;
  const probs = [];
  let bin = 1;
  for (let i = 0; i <= rows; i++) {
    probs.push(bin / Math.pow(2, rows));
    bin = (bin * (rows - i)) / (i + 1);
  }
  const mid = rows / 2;
  /* Shape first (centre pays least, edges pay most), then one scale factor c so the
     whole table lands on the target RTP exactly. No guessing at a multiplier. */
  const shape_i = (i) => 1 + Math.pow(Math.abs(i - mid) / mid, shape) * 3;
  let base = 0;
  for (let i = 0; i <= rows; i++) base += probs[i] * shape_i(i);
  const c = TARGET.plinko / base;
  const mult = probs.map((_, i) => Math.round(c * shape_i(i) * 100) / 100);
  const rtp = mult.reduce((s2, m, i) => s2 + m * probs[i], 0);
  return { rows, risk, multipliers: mult, probabilities: probs, rtp: Math.round(rtp * 10000) / 10000 };
}

export function dropPlinko(floats, rows = 16) {
  let bucket = 0;
  for (let i = 0; i < rows; i++) if ((floats[i] || 0) >= 0.5) bucket++;
  return bucket;
}

/* ---------------- Chicken Crossing ---------------- */
/* Cross a lane and the multiplier grows; cash out before a car hits you and you
   keep it. Losing pays nothing, which is what fixes the exact RTP. */
export function chickenTable(lanes = 10, difficulty = 'medium') {
  /* Hit chance per lane: easy 20%, medium 30%, hard 40%. Hard is the hardest mode.
     Lane 1 returns TARGET.chicken (85%) and every later lane returns 12% less
     (CHICKEN_GROW), so the multipliers stay lower than the old 97% table. */
  const survival = { easy: 0.8, medium: 0.7, hard: 0.6 }[difficulty] || 0.7;
  const base = TARGET.chicken / survival;
  const grow = CHICKEN_GROW / survival;
  const steps = [];
  for (let k = 1; k <= lanes; k++) {
    const p = Math.pow(survival, k);
    steps.push({
      lane: k,
      chance: Math.round(p * 10000) / 10000,
      multiplier: Math.round(base * Math.pow(grow, k - 1) * 100) / 100,
    });
  }
  return { lanes, difficulty, survival, steps, rtp: TARGET.chicken };
}

export function walkChicken(floats, lanes = 10, difficulty = 'medium') {
  const { survival } = chickenTable(lanes, difficulty);
  let lane = 0;
  for (let i = 0; i < lanes; i++) {
    if ((floats[i] || 0) >= survival) break;
    lane++;
  }
  return lane;
}
