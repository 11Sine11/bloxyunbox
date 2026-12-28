import { newServerSeed, hashSeed, roundFloats, verifyRound } from '../bloxyunbox-site-src/fair.js';
import { spinSlots, plinkoTable, dropPlinko, chickenTable, walkChicken, SLOTS_SCALE } from '../bloxyunbox-site-src/games.js';

const fail = [];
const check = (name, ok, detail) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`, detail === undefined ? '' : JSON.stringify(detail)); if (!ok) fail.push(name); };

/* fairness: same seeds, same result, hash matches, different nonce differs */
const seed = await newServerSeed();
const h = await hashSeed(seed);
const a = await roundFloats({ serverSeed: seed, clientSeed: 'alice', nonce: 1, count: 6 });
const b = await roundFloats({ serverSeed: seed, clientSeed: 'alice', nonce: 1, count: 6 });
const c = await roundFloats({ serverSeed: seed, clientSeed: 'alice', nonce: 2, count: 6 });
const v = await verifyRound({ serverSeed: seed, clientSeed: 'alice', nonce: 1, count: 6 });
check('round is reproducible from the revealed seed', JSON.stringify(a) === JSON.stringify(b));
check('published hash matches the seed', v.seedHash === h);
check('next nonce gives a different round', JSON.stringify(a) !== JSON.stringify(c));
check('floats stay inside [0,1)', a.every((f) => f >= 0 && f < 1), a.map((f) => +f.toFixed(4)));

/* slots: RTP by Monte Carlo */
let paid = 0; const N = 200000; let special = 0;
for (let i = 0; i < N; i++) {
  const f = await roundFloats({ serverSeed: seed, clientSeed: 'mc', nonce: i + 1, count: 3 });
  const r = spinSlots(f);
  paid += r.multiplier;
  if (r.special) special++;
}
const slotsRtp = paid / N;
check('slot RTP lands on 96%', Math.abs(slotsRtp - 0.96) < 0.02, { rtp: +slotsRtp.toFixed(4), scale: +SLOTS_SCALE.toFixed(3) });
check('LOSE OR LOSE line appears sometimes', special > 0, { hits: special });

/* plinko: table RTP exact, buckets binomial, drops land in range */
for (const risk of ['low', 'medium', 'high']) {
  const t = plinkoTable(16, risk);
  check(`plinko ${risk} table RTP is 97%`, Math.abs(t.rtp - 0.97) < 0.006, { rtp: t.rtp, edge: t.multipliers[0], centre: t.multipliers[8] });
  check(`plinko ${risk} probabilities sum to 1`, Math.abs(t.probabilities.reduce((s, p) => s + p, 0) - 1) < 1e-9);
}
let plinkoPaid = 0; const PN = 50000; const t16 = plinkoTable(16, 'medium');
for (let i = 0; i < PN; i++) {
  const f = await roundFloats({ serverSeed: seed, clientSeed: 'plinko', nonce: i + 1, count: 16 });
  plinkoPaid += t16.multipliers[dropPlinko(f, 16)];
}
check('plinko simulated RTP matches the table', Math.abs(plinkoPaid / PN - t16.rtp) < 0.03, { sim: +(plinkoPaid / PN).toFixed(4) });

/* chicken: step table and survival */
const ct = chickenTable(10, 'medium');
check('chicken first step pays above 1x', ct.steps[0].multiplier > 1, ct.steps[0]);
check('chicken last step is the big one', ct.steps[9].multiplier > ct.steps[0].multiplier, ct.steps[9]);
check('chicken return starts at 85% and drops 12% per lane', ct.steps.every((x, i) => Math.abs(x.chance * x.multiplier - 0.85 * Math.pow(0.88, i)) < 0.006), ct.steps.map((x) => +(x.chance * x.multiplier).toFixed(4)));
const OLD_CK = {
  easy: [1.13, 1.31, 1.53, 1.77, 2.06, 2.4, 2.79, 3.24, 3.77, 4.38],
  medium: [1.28, 1.68, 2.21, 2.91, 3.83, 5.03, 6.62, 8.71, 11.47, 15.09],
  hard: [1.47, 2.23, 3.37, 5.11, 7.75, 11.74, 17.78, 26.94, 40.82, 61.85],
};
check('chicken every multiplier is lower than the old table', ['easy', 'medium', 'hard'].every((d) => chickenTable(10, d).steps.every((x, i) => x.multiplier < OLD_CK[d][i])), { medium: chickenTable(10, 'medium').steps.map((x) => x.multiplier), hard: chickenTable(10, 'hard').steps.map((x) => x.multiplier) });
let laneMax = 0, wiped = 0; const CN = 50000;
for (let i = 0; i < CN; i++) {
  const f = await roundFloats({ serverSeed: seed, clientSeed: 'chicken', nonce: i + 1, count: 10 });
  const lane = walkChicken(f, 10, 'medium');
  if (lane > laneMax) laneMax = lane;
  if (lane === 0) wiped++;
}
check('chicken walks stay inside the lanes', laneMax <= 10, { deepest: laneMax });
check('chicken wipes about 30% on the first lane', Math.abs(wiped / CN - 0.3) < 0.02, { rate: +(wiped / CN).toFixed(3) });
check('chicken hit chance is easy 20%, medium 30%, hard 40%', chickenTable(10, 'easy').survival === 0.8 && chickenTable(10, 'medium').survival === 0.7 && chickenTable(10, 'hard').survival === 0.6, ['easy', 'medium', 'hard'].map((d) => +(1 - chickenTable(10, d).survival).toFixed(3)));
check('chicken top cash-out stays under the wallet payout cap', chickenTable(10, 'hard').steps[9].multiplier <= 100 && chickenTable(10, 'hard').steps[9].multiplier > 20, chickenTable(10, 'hard').steps[9]);

console.log(fail.length ? `\n${fail.length} FAILED` : '\nall checks passed');
process.exit(fail.length ? 1 : 0);
