/* ============================================
   SoundSip — Hybrid Music Recommender
   ============================================
   Pure-JS (no ML deps) implementation of the
   hybrid scoring pipeline:
     1. Token extraction (weighted term vectors)
     2. IDF across the candidate corpus
     3. Cosine similarity  (TF-IDF vectors)
     4. K-Means clustering on audio features
        (cluster-pre-filter → O(n/k) speedup)
     5. Popularity-bias correction
     6. Artist diversity cap
   Inspired by:
     r3 (anthonyli358)  — TF-IDF + SVD + evaluation
     r6 (abdelrhmanelruby) — weighted content + pop bins
     r1 (unkletam) — cluster-then-similarity shortcut
   ============================================ */

'use strict';

// ---- deterministic PRNG (stable k-means) ----
// FNV-1a hash + mulberry32 so the same seed/candidate set always produces the
// same clusters (k-means was previously seeded with Math.random(), which made
// rankings flip between requests for identical inputs).

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- term weights (tuned for music) ----
// Integer occurrence counts (a weight w pushes the token w times). Weights are
// per-field ratios; keeping them integers avoids the previous fractional-weight
// hole where e.g. 0.8 still pushed the token exactly once.

const WEIGHTS = {
  artist:    3,   // primary taste signal
  genre:     2,
  language:  2,
  album:     2,
  title:     1,
  year:      1,
  duration:  1,
  type:      1,
  label:     1
};

// If enabled, consecutive token pairs of title/album also become tokens. This
// lets "rolling deep" match "Rolling in the Deep" (multi-word cohesion) at a
// discounted weight (per anthonyli358's unigram+bigram insight).
const BIGRAMS = true;
const BIGRAM_SCALE = 0.5;

// Blend weights for the final score
const BLEND = {
  content:  0.60,
  pop:      0.25,
  novelty:  0.15
};

// Clustering params
const K_MEANS_K = 10;
const K_MEANS_ITERS = 20;
const CLUSTER_BOOST = 1.25;       // boost songs in same cluster
const MAX_PER_ARTIST = 3;

// ---- helpers ----

function artistList(song) {
  return String(song.artist || '')
    .split(',')
    .map(x => x.trim().toLowerCase())
    .filter(Boolean);
}

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length > 1);
}

function durationBucket(dur) {
  if (!dur) return '';
  if (dur < 120) return 'dur:short';
  if (dur < 240) return 'dur:med';
  return 'dur:long';
}

function yearBucket(year) {
  const y = parseInt(year, 10);
  if (!y || y < 1960) return '';
  const decade = Math.floor(y / 10) * 10;
  return 'year:' + decade + 's';
}

function decodeEntities(str) {
  if (!str) return '';
  return String(str).replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#039;|&apos;/g, "'").replace(/&nbsp;/g, ' ');
}

// ---- 1. Token extraction (weighted term list) ----

function extractTokens(song) {
  const tokens = [];
  const push = (t, w) => {
    const norm = String(t || '').toLowerCase().trim();
    if (norm && norm.length > 1) {
      for (let i = 0; i < w; i++) tokens.push(norm);
    }
  };

  // Artists — highest weight
  for (const a of artistList(song)) { push(a, WEIGHTS.artist); }

  // Genre / mood
  const genre = String(song.genre || '').toLowerCase().trim();
  if (genre) {
    const genreTokens = genre.split(/[,;/\s]+/).filter(Boolean);
    for (const g of genreTokens) push(g, WEIGHTS.genre);
  }

  // Language
  const lang = String(song.language || '').toLowerCase().trim();
  if (lang) push('lang:' + lang, WEIGHTS.language);

  // Album unigrams + bigrams
  const albumTokens = tokenize(decodeEntities(song.album));
  for (const t of albumTokens) push(t, WEIGHTS.album);
  if (BIGRAMS) {
    const w = Math.round(WEIGHTS.album * BIGRAM_SCALE);
    for (let i = 0; i < albumTokens.length - 1; i++) {
      push(albumTokens[i] + ' ' + albumTokens[i + 1], w);
    }
  }

  // Title unigrams + bigrams
  const titleTokens = tokenize(decodeEntities(song.title));
  for (const t of titleTokens) push(t, WEIGHTS.title);
  if (BIGRAMS) {
    const w = Math.max(1, Math.round(WEIGHTS.title * BIGRAM_SCALE));
    for (let i = 0; i < titleTokens.length - 1; i++) {
      push(titleTokens[i] + ' ' + titleTokens[i + 1], w);
    }
  }

  // Year / decade
  const yb = yearBucket(song.year || song.release_year);
  if (yb) push(yb, WEIGHTS.year);

  // Duration bucket
  const db = durationBucket(song.duration);
  if (db) push(db, WEIGHTS.duration);

  // Type (e.g. "song", "album", etc.)
  const type = String(song.type || '').toLowerCase().trim();
  if (type) push('type:' + type, WEIGHTS.type);

  // Label
  const label = String(song.label || '').toLowerCase().trim();
  if (label) push('label:' + label, WEIGHTS.label);

  return tokens;
}

// ---- 2. IDF computation ----

function computeIDF(corpus) {
  const df = new Map();
  const N = corpus.length;

  for (const song of corpus) {
    const seen = new Set();
    for (const t of extractTokens(song)) {
      if (!seen.has(t)) {
        seen.add(t);
        df.set(t, (df.get(t) || 0) + 1);
      }
    }
  }

  const idf = new Map();
  for (const [term, count] of df) {
    idf.set(term, Math.log(1 + N / (1 + count)));
  }
  return idf;
}

// ---- 3. TF-IDF vector ----

function tfidfVector(song, idf) {
  const v = new Map();
  for (const t of extractTokens(song)) {
    v.set(t, (v.get(t) || 0) + (idf.get(t) || 0));
  }
  return v;
}

// ---- 4. Cosine similarity ----

function vecDot(a, b) {
  let s = 0;
  for (const [k, w] of a) if (b.has(k)) s += w * b.get(k);
  return s;
}

function vecNorm(v) {
  let s = 0;
  for (const w of v.values()) s += w * w;
  return Math.sqrt(s) || 1;
}

function cosine(a, b) {
  return vecDot(a, b) / (vecNorm(a) * vecNorm(b));
}

// ---- 5. K-Means clustering on numeric audio features ----

/**
 * Each song is reduced to a fixed-length numeric vector:
 *   [duration, year, playCount, popularity(0-1), ...langOneHot]
 * We cluster to pre-filter: only score candidates in the same cluster.
 */
function buildAudioVector(song, langSet, maxPop) {
  const vec = [];
  vec.push((song.duration || 0) / 500);                        // normalized
  vec.push(((parseInt(song.year) || 2000) - 1980) / 50);       // decade feature
  vec.push(Math.log1p(Number(song.playCount) || 0));           // log-popularity
  // One-hot top languages (top 5)
  const topLangs = [...langSet];
  for (let i = 0; i < Math.min(5, topLangs.length); i++) {
    vec.push(String(song.language || '').toLowerCase() === topLangs[i] ? 1 : 0);
  }
  // Genre token density
  const genreLen = String(song.genre || '').split(/[,;\s]+/).filter(Boolean).length;
  vec.push(Math.min(genreLen / 5, 1));  // capped at 5 tokens
  return vec;
}

function kmeans(songs, k, langSet, maxPop, rng = Math.random) {
  if (songs.length <= k) return songs.map((_, i) => i).map(() => 0);

  const vectors = songs.map(s => buildAudioVector(s, langSet, maxPop));
  const dim = vectors[0].length;
  const n = vectors.length;

  // Initialize centroids (k-means++ style simplified: spread evenly).
  // rng defaults to Math.random but recommend() passes a deterministic
  // mulberry32 seeded from the seed IDs so identical inputs cluster identically.
  let centroids = [];
  const indices = new Set();
  for (let i = 0; i < k; i++) {
    let idx = Math.floor((i * n / k) + Math.floor(rng() * (n / k))) % n;
    while (indices.has(idx)) idx = (idx + 1) % n;
    indices.add(idx);
    centroids.push([...vectors[idx]]);
  }

  let assignments = new Array(n).fill(0);

  for (let iter = 0; iter < K_MEANS_ITERS; iter++) {
    // Assign each point to nearest centroid
    for (let i = 0; i < n; i++) {
      let best = 0;
      let bestDist = Infinity;
      for (let c = 0; c < k; c++) {
        let d = 0;
        for (let f = 0; f < dim; f++) {
          const diff = vectors[i][f] - centroids[c][f];
          d += diff * diff;
        }
        if (d < bestDist) { bestDist = d; best = c; }
      }
      assignments[i] = best;
    }
    // Update centroids
    const sums = Array.from({ length: k }, () => new Array(dim).fill(0));
    const counts = new Array(k).fill(0);
    for (let i = 0; i < n; i++) {
      const c = assignments[i];
      counts[c]++;
      for (let f = 0; f < dim; f++) sums[c][f] += vectors[i][f];
    }
    for (let c = 0; c < k; c++) {
      if (counts[c] > 0) {
        for (let f = 0; f < dim; f++) centroids[c][f] = sums[c][f] / counts[c];
      }
    }
  }

  return assignments;
}

// ---- 6. Main recommend() ----

/**
 * @param {Object[]} seeds     - user's seed songs (already enriched)
 * @param {Object[]} candidates - pool of candidate songs (already enriched)
 * @param {Object}   opts      - { limit, recentlyPlayedIds[], seedSalt, diversityBonus }
 * @returns {Object[]} - { song, score, sim, pop, why } sorted desc
 */
function recommend(seeds, candidates, opts = {}) {
  const limit = opts.limit || 20;
  if (!seeds.length || !candidates.length) return [];

  // Remove seeds from candidates
  const seedIds = new Set(seeds.map(s => String(s.id)));
  const pool = candidates.filter(s => !seedIds.has(String(s.id)));
  if (!pool.length) return [];

  // Deterministic RNG: same seed IDs + same pool always -> same clusters.
  const seedKey = seeds.map(s => String(s.id)).sort().join('|') + (opts.seedSalt || '');
  const rng = mulberry32(hashString(seedKey));

  // Songs played recently are de-prioritized (novelty).
  const recentSet = new Set((opts.recentlyPlayedIds || []).map(String));

  // Build IDF from seed + pool (so IDF reflects the relevant space)
  const fullCorpus = [...seeds, ...pool];
  const idf = computeIDF(fullCorpus);

  // Build seed vector (sum of all seed TF-IDF vectors — weighted average)
  const seedVec = new Map();
  for (const sd of seeds) {
    for (const [k, w] of tfidfVector(sd, idf)) {
      seedVec.set(k, (seedVec.get(k) || 0) + w);
    }
  }

  // Normalize seed vector
  const seedNorm = vecNorm(seedVec);
  for (const [k, w] of seedVec) seedVec.set(k, w / seedNorm);

  // Language diversity: track which languages appear in seeds
  const langSet = new Set(seeds.map(s => String(s.language || '').toLowerCase()).filter(Boolean));
  const maxPop = Math.max(1, ...pool.map(s => Number(s.playCount) || 0));

  // K-Means clustering
  const allSongs = [...seeds, ...pool];
  const allLangs = [...new Set(allSongs.map(s => String(s.language || '').toLowerCase()).filter(Boolean))].slice(0, 5);
  const k = Math.min(K_MEANS_K, Math.ceil(pool.length / 5));
  const assignments = kmeans(allSongs, k, allLangs, maxPop, rng);

  // Map seeds to their cluster(s)
  const seedClusters = new Set();
  for (let i = 0; i < seeds.length; i++) seedClusters.add(assignments[i]);

  // Score every candidate
  const scored = [];
  for (let i = 0; i < pool.length; i++) {
    const s = pool[i];
    const idx = seeds.length + i;
    const clusterId = assignments[idx];
    const inSeedCluster = seedClusters.has(clusterId);

    // Content similarity (TF-IDF cosine)
    const vec = tfidfVector(s, idf);
    let sim = cosine(seedVec, vec);

    // Boost if in same cluster
    if (inSeedCluster) sim *= CLUSTER_BOOST;

    if (sim <= 0) continue;

    // Popularity (log-normalized, capped to avoid super-popular bias)
    const popN = Math.log1p(Number(s.playCount) || 0) / Math.log1p(maxPop);

    // Novelty: already-played-recently songs get a fixed low abstain score,
    // otherwise base 1.0 plus a freshness bump for new releases.
    let noveltyScore = 1.0;
    if (recentSet.has(String(s.id)) || s.recentlyPlayed) noveltyScore = 0.2;
    else if (s.year && parseInt(s.year) >= 2024) noveltyScore = 1.15;
    else if (s.year && parseInt(s.year) >= 2020) noveltyScore = 1.05;

    const contentScore = Math.min(sim, 1.0);
    const score = BLEND.content * contentScore
                + BLEND.pop * popN
                + BLEND.novelty * noveltyScore;

    if (score > 0) scored.push({ song: s, score, sim: contentScore, pop: popN });
  }

  // Sort by score descending
  scored.sort((a, b) => b.score - a.score);

  // Artist diversity cap (max MAX_PER_ARTIST per artist)
  const perArt = new Map();
  const out = [];
  for (const r of scored) {
    const key = (artistList(r.song)[0] || '?').toLowerCase();
    if ((perArt.get(key) || 0) >= MAX_PER_ARTIST) continue;
    perArt.set(key, (perArt.get(key) || 0) + 1);

    // Build human-readable "why" tag
    r.why = buildWhyTag(r.song, seeds);
    out.push(r);
    if (out.length >= limit) break;
  }

  return out;
}

function buildWhyTag(song, seeds) {
  const sa = new Set(artistList(song).map(x => x.toLowerCase()));
  for (const sd of seeds) {
    if (artistList(sd).some(a => sa.has(String(a).toLowerCase()))) {
      const matchedArtist = artistList(sd).find(a => sa.has(String(a).toLowerCase()));
      return matchedArtist ? 'Same artist: ' + matchedArtist : 'Same artist';
    }
  }
  const genre = String(song.genre || '').toLowerCase().trim();
  if (genre) {
    for (const sd of seeds) {
      if (String(sd.genre || '').toLowerCase().trim() === genre) {
        return 'Same genre: ' + genre;
      }
    }
  }
  const lang = String(song.language || '').toLowerCase();
  if (lang) {
    for (const sd of seeds) {
      if (String(sd.language || '').toLowerCase() === lang) {
        return 'Same language: ' + lang;
      }
    }
  }
  return 'You might like this';
}

// ---- Export ----

module.exports = {
  recommend,
  extractTokens,
  computeIDF,
  cosine,
  tfidfVector,
  kmeans,
  buildAudioVector,
  buildWhyTag
};
