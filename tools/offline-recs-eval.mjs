/* ============================================
   SoundSip — offline recommender evaluation (recall@5/@10)
   ============================================
   Pure data-free run by default (synthetic taste clusters). To evaluate on
   real data, dump rows from Supabase and pass the file:

     node tools/offline-recs-eval.mjs [interactions.json]

   Interactions file shape:
     [ { "userId": "...", "itemId": "...", "value": 1 }, ... ]
   (value = 1 recent play, 2 favorite — mirrors server.js getCollabModel.)

   Method (per anthonyli358/spotify-recommender-systems + sharpsalt):
     for each user with >= 6 interactions, hold out the last 20% (min 10) as
     ground truth, train the ALS ImplicitRecommender on the rest, then measure
     RECALL@5 / RECALL@10 and PRECISION@5 / PRECISION@10 on the hold-out.
   Exits 1 when it cannot even build a model from the provided data.
   ============================================ */

import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { ImplicitRecommender } = require('../collaborative-recommender.js');

const args = process.argv.slice(2);
const dataFile = args[0];

// Deterministic PRNG so the synthetic run is reproducible.
function mulberry(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry(20260701);

let interactions = [];
const latantTruth = new Map(); // userId -> Set(itemId) that MATCH the user's latent taste (synthetic only)
if (dataFile && existsSync(dataFile)) {
  interactions = JSON.parse(readFileSync(dataFile, 'utf8'));
} else {
  // Synthetic latent-taste model: items live in an 8-dim latent space, each
  // user prefers up to 2 dims, affinity = a shared dimension. This gives real
  // cross-user co-occurrence signal (a user's liked items are also liked by
  // other users who share the same dims), so ALS has something to recover.
  const DIMS = 8;
  const NUSERS = 80;
  const NITEMS = 400;
  const itemDims = [];
  for (let i2 = 0; i2 < NITEMS; i2++) {
    const dims = [Math.floor(rnd() * DIMS)];
    if (rnd() < 0.4) dims.push(Math.floor(rnd() * DIMS));
    itemDims.push([...new Set(dims)]);
  }
  for (let u = 0; u < NUSERS; u++) {
    const prefs = [...new Set([Math.floor(rnd() * DIMS), Math.floor(rnd() * DIMS)])];
    const truth = new Set();
    for (let i2 = 0; i2 < NITEMS; i2++) {
      if (itemDims[i2].some((d) => prefs.includes(d))) truth.add('i' + i2);
    }
    latantTruth.set('u' + u, truth);
    for (let i2 = 0; i2 < NITEMS; i2++) {
      const shared = itemDims[i2].filter((d) => prefs.includes(d)).length;
      if (shared > 0 && rnd() < 0.5) interactions.push({ userId: 'u' + u, itemId: 'i' + i2, value: 1 });
      else if (shared === 0 && rnd() < 0.02) interactions.push({ userId: 'u' + u, itemId: 'i' + i2, value: 1 });
    }
  }
  console.log(`[eval] no data file given — using synthetic latent-taste model (${interactions.length} interactions)`);
}

// ---- per-user temporal-ish split (last 20%, min 1, max 10) ----
const byUser = new Map();
for (const it of interactions) {
  const k = String(it.userId);
  if (!byUser.has(k)) byUser.set(k, []);
  byUser.get(k).push(it);
}

const train = [];
const truth = new Map(); // userId -> Set(itemId)
const trainItems = new Map(); // userId -> Set(itemId) (excluded from recs)
for (const [uid, rows] of byUser) {
  if (rows.length < 6) continue;
  const hold = Math.max(1, Math.min(10, Math.floor(rows.length * 0.2)));
  const held = rows.slice(-hold);
  const kept = rows.slice(0, rows.length - hold);
  truth.set(uid, new Set(held.map((r) => String(r.itemId))));
  trainItems.set(uid, new Set(kept.map((r) => String(r.itemId))));
  train.push(...kept);
}

if (train.length < 50) {
  console.error(`[eval] only ${train.length} train interactions (need >=50) — nothing meaningful to evaluate`);
  process.exit(1);
}

const t0 = Date.now();
const model = new ImplicitRecommender({ factors: 8, iterations: 12, alpha: 40, lambda: 0.1 }).fit(train);
if (!model.userFactors) {
  console.error('[eval] ALS failed to build a model');
  process.exit(1);
}
console.log(`[eval] fitted ${model.usersCount} users / ${model.itemsCount} items from ${train.length} train rows in ${Date.now() - t0}ms`);

let sumR5 = 0;
let sumR10 = 0;
let sumP5 = 0;
let sumP10 = 0;
let sumRel10 = 0; // % of top-10 that match latent taste (synthetic only)
let users = 0;
for (const uid of [...truth.keys()]) {
  const held = truth.get(uid);
  // Exclude the user's training items so we measure *novel* recommendations —
  // recommending back the user's own history would trivially inflate scores.
  const scored = model.userRecs(uid, 10, trainItems.get(uid));
  const topIds = scored.map((r) => r.id);
  const top10 = new Set(topIds);
  const top5 = new Set(topIds.slice(0, 5));
  const hits = (set) => [...held].filter((id) => set.has(id)).length;
  sumR5 += hits(top5) / held.size;
  sumR10 += hits(top10) / held.size;
  sumP5 += hits(top5) / 5;
  sumP10 += hits(top10) / 10;
  const truthSet = latantTruth.get(uid);
  if (truthSet) {
    sumRel10 += topIds.filter((id) => truthSet.has(id)).length / 10;
  }
  users++;
}

if (!users) {
  console.error('[eval] no users had enough rows for a hold-out split');
  process.exit(1);
}

console.log(`[eval] users evaluated: ${users}`);
console.log('[eval] held-out recall/precision (strict, real-world metric):');
console.log(`[eval]   RECALL@5  = ${(sumR5 / users).toFixed(4)}`);
console.log(`[eval]   RECALL@10 = ${(sumR10 / users).toFixed(4)}`);
console.log(`[eval]   PRECISION@5  = ${(sumP5 / users).toFixed(4)}`);
console.log(`[eval]   PRECISION@10 = ${(sumP10 / users).toFixed(4)}`);
if (latantTruth.size) {
  console.log('[eval] novel-relevance (synthetic ground truth — does top-10 match taste):');
  console.log(`[eval]   REL@10 = ${(sumRel10 / users).toFixed(4)}  (share of top-10 matching the user's latent dims)`);
}