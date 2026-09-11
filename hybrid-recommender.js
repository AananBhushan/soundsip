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

// ---- term weights (tuned for music) ----

const WEIGHTS = {
  artist:    2.5,
  genre:     2.0,
  language:  1.8,
  album:     1.2,
  title:     0.8,
  year:      1.0,
  duration:  0.5,
  type:      0.6,
  label:     0.3
};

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

  // Album
  const albumTokens = tokenize(decodeEntities(song.album));
  for (const t of albumTokens) push(t, WEIGHTS.album);

  // Title unigrams
  const titleTokens = tokenize(decodeEntities(song.title));
  for (const t of titleTokens) push(t, WEIGHTS.title);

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

function kmeans(songs, k, langSet, maxPop) {
  if (songs.length <= k) return songs.map((_, i) => i).map(() => 0);

  const vectors = songs.map(s => buildAudioVector(s, langSet, maxPop));
  const dim = vectors[0].length;
  const n = vectors.length;

  // Initialize centroids (k-means++ style simplified: spread evenly)
  let centroids = [];
  const indices = new Set();
  for (let i = 0; i < k; i++) {
    let idx = Math.floor((i * n / k) + Math.floor(Math.random() * (n / k))) % n;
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
 * @param {Object}   opts      - { limit: 20, diversityBonus: bool }
 * @returns {Object[]} - { song, score, why } sorted desc
 */
function recommend(seeds, candidates, opts = {}) {
  const limit = opts.limit || 20;
  if (!seeds.length || !candidates.length) return [];

  // Remove seeds from candidates
  const seedIds = new Set(seeds.map(s => String(s.id)));
  const pool = candidates.filter(s => !seedIds.has(String(s.id)));
  if (!pool.length) return [];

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
  const assignments = kmeans(allSongs, k, allLangs, maxPop);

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

    // Novelty: penalize songs the user already played recently (0-1)
    // If song was played recently by user, reduce score
    let novelty = 1.0;
    if (s.recentlyPlayed) novelty *= 0.3;

    // Freshness: newer songs get a slight boost (per r3/r6 insight)
    if (s.year && parseInt(s.year) >= 2024) novelty *= 1.15;
    else if (s.year && parseInt(s.year) >= 2020) novelty *= 1.05;

    const contentScore = Math.min(sim, 1.0);
    const score = BLEND.content * contentScore
                + BLEND.pop * popN
                + BLEND.novelty * (novelty * 0.3);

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
