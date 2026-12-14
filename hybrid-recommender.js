/* ============================================
   SoundSip — Hybrid Music Recommender
   ============================================
   Pure-JS (no ML deps) multi-stage hybrid scoring pipeline:
     1. Normalized weighted metadata extraction (diacritic-stripped,
        stop-word filtered, artist/featured/genre/lang/album/title + bigrams)
     2. Corpus IDF + BM25-saturated TF-IDF sparse vectors
     3. Multi-interest Rocchio query matching (centroid + max-seed
        affinity + optional negative-seed subtraction)
     4. Z-score standardized audio features + deterministic K-Means++
        clustering with smooth Gaussian RBF cluster affinity
     5. Optional ALS collaborative score fusion (collabScores)
     6. Log-normalized popularity + freshness/recency novelty
     7. Maximal Marginal Relevance (MMR) diversity re-ranking
        with per-artist and per-album caps
   ============================================ */

'use strict';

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

const STOP_WORDS = new Set([
  'the', 'and', 'of', 'in', 'on', 'to', 'a', 'an', 'for', 'at', 'by', 'from',
  'with', 'is', 'it', 'as', 'feat', 'ft', 'featuring', 'prod', 'official',
  'audio', 'video', 'music', 'lyric', 'lyrics', 'song', 'version', 'original'
]);

const WEIGHTS = {
  artist:   3.2,
  featured: 1.6,
  genre:    2.2,
  language: 2.0,
  album:    1.8,
  title:    1.0,
  year:     1.0,
  duration: 0.8,
  type:     0.8,
  label:    1.0
};

const BIGRAMS = true;
const BIGRAM_SCALE = 0.5;
const BM25_K1 = 1.2;

const BLEND_CONTENT_ONLY = {
  content: 0.60,
  pop:     0.25,
  novelty: 0.15
};

const BLEND_WITH_COLLAB = {
  content: 0.50,
  collab:  0.22,
  pop:     0.16,
  novelty: 0.12
};

const K_MEANS_K = 10;
const K_MEANS_ITERS = 20;
const MAX_PER_ARTIST = 3;
const MAX_PER_ALBUM = 2;
const DEFAULT_MMR_LAMBDA = 0.78;

// ---- Helpers ----

function decodeEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function normalizeStr(str) {
  return decodeEntities(str)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function canonicalKeyOf(song) {
  if (!song) return '';
  const explicit = song.canonicalKey || song.canonical_key;
  if (explicit && String(explicit).trim()) return String(explicit).trim().toLowerCase();
  const cleanTitle = normalizeStr(song.title || '')
    .replace(/\((?:from|feat|ft|with|version|reprise|unplugged|lofi|remix)[^)]*\)/gi, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cleanArtist = normalizeStr(song.artist || '')
    .split(',')[0]
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleanTitle && cleanArtist ? `${cleanTitle}::${cleanArtist}` : cleanTitle;
}

function dedupeByCanonicalKey(songs, excludeCanonicalKeys = null) {
  if (!Array.isArray(songs) || !songs.length) return [];
  const byKey = new Map();
  const seenIds = new Set();
  for (const song of songs) {
    if (!song || song.id == null) continue;
    const sid = String(song.id);
    if (seenIds.has(sid)) continue;
    seenIds.add(sid);
    const ck = canonicalKeyOf(song);
    if (ck && excludeCanonicalKeys && excludeCanonicalKeys.has(ck)) continue;
    const mapKey = ck || ('id:' + sid);
    const prev = byKey.get(mapKey);
    if (!prev) {
      byKey.set(mapKey, song);
    } else {
      const prevCanon = prev.isCanonical !== false && prev.is_canonical !== false;
      const curCanon = song.isCanonical !== false && song.is_canonical !== false;
      const curScore = (curCanon ? 1e9 : 0) + (Number(song.playCount ?? song.play_count) || 0);
      const prevScore = (prevCanon ? 1e9 : 0) + (Number(prev.playCount ?? prev.play_count) || 0);
      if (curScore > prevScore) byKey.set(mapKey, song);
    }
  }
  return [...byKey.values()];
}

function artistList(song) {
  return normalizeStr(song.artist || '')
    .split(/[,&]|feat\.?|ft\.?/i)
    .map((x) => x.trim())
    .filter(Boolean);
}

function tokenize(text) {
  return normalizeStr(text)
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));
}

function durationBucket(dur) {
  const d = Number(dur) || 0;
  if (!d) return '';
  if (d < 120) return 'dur:short';
  if (d < 240) return 'dur:med';
  return 'dur:long';
}

function yearBucket(year) {
  const y = parseInt(year, 10);
  if (!y || y < 1960) return '';
  const decade = Math.floor(y / 10) * 10;
  return 'year:' + decade + 's';
}

// ---- 1. Term Extraction ----

function extractWeightedTerms(song) {
  const tf = new Map();
  const add = (term, w) => {
    const norm = String(term || '').trim();
    if (norm && norm.length > 1 && w > 0) {
      tf.set(norm, (tf.get(norm) || 0) + w);
    }
  };

  // Primary artists (exact artist identity + individual name tokens)
  for (const a of artistList(song)) {
    add('artist:' + a, WEIGHTS.artist);
    for (const part of a.split(/\s+/)) {
      if (part.length > 2 && !STOP_WORDS.has(part)) add(part, WEIGHTS.artist * 0.45);
    }
  }

  // Featured artists
  if (Array.isArray(song.featured_artists)) {
    for (const fa of song.featured_artists) {
      const n = normalizeStr(fa);
      if (n) add('artist:' + n, WEIGHTS.featured);
    }
  }

  // Genre / mood
  const genre = normalizeStr(song.genre || '');
  if (genre) {
    const genreTokens = genre.split(/[,;/\s]+/).filter((t) => t.length > 1);
    for (const g of genreTokens) add('genre:' + g, WEIGHTS.genre);
  }

  // Language
  const lang = normalizeStr(song.language || '');
  if (lang) add('lang:' + lang, WEIGHTS.language);

  // Album unigrams + bigrams
  const albumTokens = tokenize(song.album);
  for (const t of albumTokens) add('alb:' + t, WEIGHTS.album);
  if (BIGRAMS) {
    const bw = WEIGHTS.album * BIGRAM_SCALE;
    for (let i = 0; i < albumTokens.length - 1; i++) {
      add('alb:' + albumTokens[i] + ' ' + albumTokens[i + 1], bw);
    }
  }

  // Title unigrams + bigrams
  const titleTokens = tokenize(song.title);
  for (const t of titleTokens) add(t, WEIGHTS.title);
  if (BIGRAMS) {
    const tw = WEIGHTS.title * BIGRAM_SCALE;
    for (let i = 0; i < titleTokens.length - 1; i++) {
      add(titleTokens[i] + ' ' + titleTokens[i + 1], tw);
    }
  }

  // Era, duration, type, label
  const yb = yearBucket(song.year || song.release_year);
  if (yb) add(yb, WEIGHTS.year);

  const db = durationBucket(song.duration);
  if (db) add(db, WEIGHTS.duration);

  const type = normalizeStr(song.type || '');
  if (type) add('type:' + type, WEIGHTS.type);

  const label = normalizeStr(song.label || '');
  if (label) add('label:' + label, WEIGHTS.label);

  return tf;
}

// Backwards-compatible token array helper.
function extractTokens(song) {
  const tf = extractWeightedTerms(song);
  const tokens = [];
  for (const [term, weight] of tf) {
    const count = Math.max(1, Math.round(weight));
    for (let i = 0; i < count; i++) tokens.push(term);
  }
  return tokens;
}

// ---- 2. IDF & BM25-Saturated TF-IDF Vectors ----

function computeIDF(corpus) {
  const df = new Map();
  const N = corpus.length || 1;

  for (const song of corpus) {
    const terms = extractWeightedTerms(song);
    for (const term of terms.keys()) {
      df.set(term, (df.get(term) || 0) + 1);
    }
  }

  const idf = new Map();
  for (const [term, count] of df) {
    idf.set(term, Math.log(1 + (N - count + 0.5) / (count + 0.5)));
  }
  return idf;
}

function tfidfVector(song, idf) {
  const v = new Map();
  const terms = extractWeightedTerms(song);
  for (const [term, rawTf] of terms) {
    const termIdf = idf.get(term) || 0;
    if (termIdf <= 0) continue;
    // BM25-style sublinear saturation so repeated words don't explode magnitude
    const satTf = ((BM25_K1 + 1) * rawTf) / (BM25_K1 + rawTf);
    v.set(term, satTf * termIdf);
  }
  return v;
}

function vecDot(a, b) {
  if (a.size > b.size) return vecDot(b, a);
  let s = 0;
  for (const [k, w] of a) {
    const bw = b.get(k);
    if (bw !== undefined) s += w * bw;
  }
  return s;
}

function vecNorm(v) {
  let s = 0;
  for (const w of v.values()) s += w * w;
  return Math.sqrt(s) || 1;
}

function normalizeVec(v) {
  const n = vecNorm(v);
  const out = new Map();
  for (const [k, w] of v) out.set(k, w / n);
  return out;
}

function cosine(a, b) {
  return vecDot(a, b) / (vecNorm(a) * vecNorm(b));
}

function vecArrayDot(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i];
    const bv = b[i];
    dot += av * bv;
    na += av * av;
    nb += bv * bv;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 1e-8 ? dot / denom : 0;
}

function getAudioVector(rawAudio, songId) {
  if (!rawAudio || songId == null) return null;
  const key = String(songId);
  const v = rawAudio instanceof Map ? rawAudio.get(key) : rawAudio[key];
  return (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length ? v : null;
}

function audioVecFingerprint(vec) {
  if (!vec || !vec.length) return '';
  const n = Math.min(16, vec.length);
  const parts = new Array(n);
  for (let i = 0; i < n; i++) parts[i] = Number(vec[i]).toFixed(4);
  return parts.join(',');
}

function buildAudioCentroid(seeds, rawAudio, negativeSeeds = [], useDecay = true) {
  if (!rawAudio || !Array.isArray(seeds) || !seeds.length) return null;
  let audioDim = 0;
  let accum = null;
  let posUsed = 0;
  const seenFingerprints = new Set();
  for (let i = 0; i < seeds.length; i++) {
    const sd = seeds[i];
    if (!sd || sd.id == null) continue;
    const av = getAudioVector(rawAudio, sd.id);
    if (!av) continue;
    const fp = audioVecFingerprint(av);
    if (fp && seenFingerprints.has(fp)) continue;
    if (fp) seenFingerprints.add(fp);
    if (!accum) {
      audioDim = av.length;
      accum = new Float64Array(audioDim);
    }
    if (av.length !== audioDim) continue;
    const baseW = sd.weight != null
      ? Number(sd.weight)
      : (useDecay ? Math.pow(0.88, i) : 1.0) * (sd.isFavorite ? 1.4 : 1.0);
    const w = Math.max(0.1, baseW);
    posUsed++;
    for (let d = 0; d < audioDim; d++) accum[d] += av[d] * w;
  }
  if (!accum || !posUsed) return null;

  const negSeeds = Array.isArray(negativeSeeds) ? negativeSeeds : [];
  let negCount = 0;
  const negAccum = new Float64Array(audioDim);
  for (const ns of negSeeds) {
    if (!ns || ns.id == null) continue;
    const nav = getAudioVector(rawAudio, ns.id);
    if (!nav || nav.length !== audioDim) continue;
    negCount++;
    for (let d = 0; d < audioDim; d++) negAccum[d] += nav[d];
  }
  if (negCount > 0) {
    const negScale = 0.25 / negCount;
    let posWeightApprox = 0;
    for (let d = 0; d < audioDim; d++) posWeightApprox += accum[d] * accum[d];
    const refScale = Math.sqrt(posWeightApprox) || 1;
    for (let d = 0; d < audioDim; d++) accum[d] -= negAccum[d] * negScale * refScale;
  }

  let norm = 0;
  for (let d = 0; d < audioDim; d++) norm += accum[d] * accum[d];
  norm = Math.sqrt(norm);
  if (norm <= 1e-8) return null;
  for (let d = 0; d < audioDim; d++) accum[d] /= norm;
  return accum;
}

// ---- 3. Z-Score Standardized Audio Features & K-Means++ ----

function buildAudioVector(song, langSet) {
  const vec = [];
  vec.push(Number(song.duration) || 180);
  vec.push(parseInt(song.year || song.release_year, 10) || 2015);
  vec.push(Math.log1p(Number(song.playCount) || 0));
  const topLangs = [...langSet];
  const songLang = normalizeStr(song.language || '');
  for (let i = 0; i < Math.min(5, topLangs.length); i++) {
    vec.push(songLang === topLangs[i] ? 1 : 0);
  }
  const genreLen = normalizeStr(song.genre || '').split(/[,;\s]+/).filter(Boolean).length;
  vec.push(Math.min(genreLen, 5));
  return vec;
}

function standardizeVectors(vectors) {
  if (!vectors.length) return vectors;
  const n = vectors.length;
  const dim = vectors[0].length;
  const mean = new Array(dim).fill(0);
  const std = new Array(dim).fill(0);

  for (let i = 0; i < n; i++) {
    for (let f = 0; f < dim; f++) mean[f] += vectors[i][f];
  }
  for (let f = 0; f < dim; f++) mean[f] /= n;

  for (let i = 0; i < n; i++) {
    for (let f = 0; f < dim; f++) {
      const d = vectors[i][f] - mean[f];
      std[f] += d * d;
    }
  }
  for (let f = 0; f < dim; f++) {
    std[f] = Math.sqrt(std[f] / n) || 1;
  }

  return vectors.map((v) => v.map((val, f) => (val - mean[f]) / std[f]));
}

function squaredDist(a, b) {
  let d = 0;
  for (let f = 0; f < a.length; f++) {
    const diff = a[f] - b[f];
    d += diff * diff;
  }
  return d;
}

// K-Means++ clustering with standardized features. Returns { assignments, centroids, vectors }.
function kmeansDetailed(songs, k, langSet, rng = Math.random) {
  const raw = songs.map((s) => buildAudioVector(s, langSet));
  const vectors = standardizeVectors(raw);
  const n = vectors.length;
  if (n === 0 || k <= 1 || n <= k) {
    return {
      assignments: new Array(n).fill(0),
      centroids: n ? [vectors[0].slice()] : [],
      vectors
    };
  }
  const dim = vectors[0].length;

  // K-Means++ initialization
  const centroids = [];
  const firstIdx = Math.floor(rng() * n) % n;
  centroids.push(vectors[firstIdx].slice());
  const minDistSq = new Array(n).fill(Infinity);

  for (let c = 1; c < k; c++) {
    let total = 0;
    const latest = centroids[centroids.length - 1];
    for (let i = 0; i < n; i++) {
      const d = squaredDist(vectors[i], latest);
      if (d < minDistSq[i]) minDistSq[i] = d;
      total += minDistSq[i];
    }
    if (total <= 0) {
      centroids.push(vectors[(firstIdx + c) % n].slice());
      continue;
    }
    let target = rng() * total;
    let chosen = n - 1;
    for (let i = 0; i < n; i++) {
      target -= minDistSq[i];
      if (target <= 0) {
        chosen = i;
        break;
      }
    }
    centroids.push(vectors[chosen].slice());
  }

  const assignments = new Array(n).fill(0);
  for (let iter = 0; iter < K_MEANS_ITERS; iter++) {
    let changed = false;
    for (let i = 0; i < n; i++) {
      let best = 0;
      let bestDist = Infinity;
      for (let c = 0; c < k; c++) {
        const d = squaredDist(vectors[i], centroids[c]);
        if (d < bestDist) {
          bestDist = d;
          best = c;
        }
      }
      if (assignments[i] !== best) {
        assignments[i] = best;
        changed = true;
      }
    }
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
    if (!changed) break;
  }

  return { assignments, centroids, vectors };
}

function kmeans(songs, k, langSet, _maxPop, rng = Math.random) {
  return kmeansDetailed(songs, k, langSet, rng).assignments;
}

// ---- 4. Main Hybrid Recommend ----

/**
 * @param {Object[]} seeds     - user's seed songs (optional .weight, .isFavorite)
 * @param {Object[]} candidates - pool of candidate songs
 * @param {Object}   opts      - { limit, recentlyPlayedIds[], negativeSeeds[], collabScores, seedSalt, diversity }
 * @returns {Object[]}         - [{ song, score, sim, pop, collab, why }] sorted desc
 */
function recommend(seeds, candidates, opts = {}) {
  const limit = opts.limit || 20;
  if (!seeds.length || !candidates.length) return [];

  const seedIds = new Set(seeds.map((s) => String(s.id)));
  const negSeeds = Array.isArray(opts.negativeSeeds) ? opts.negativeSeeds : [];
  for (const ns of negSeeds) seedIds.add(String(ns.id));

  const blockedCanon = new Set();
  if (opts.dedupeCanonical !== false) {
    for (const sd of seeds) { const ck = canonicalKeyOf(sd); if (ck) blockedCanon.add(ck); }
    for (const ns of negSeeds) { const ck = canonicalKeyOf(ns); if (ck) blockedCanon.add(ck); }
    if (opts.excludeCanonicalKeys) {
      for (const ck of opts.excludeCanonicalKeys) if (ck) blockedCanon.add(String(ck).toLowerCase());
    }
    if (Array.isArray(opts.recentlyPlayedSongs)) {
      for (const rs of opts.recentlyPlayedSongs) { const ck = canonicalKeyOf(rs); if (ck) blockedCanon.add(ck); }
    }
  }

  let pool = candidates.filter((s) => s && !seedIds.has(String(s.id)) && s.isCanonical !== false && s.is_canonical !== false);
  if (opts.dedupeCanonical !== false) {
    pool = dedupeByCanonicalKey(pool, blockedCanon);
  }
  if (!pool.length) return [];
  // Songs the user already played recently are not recommendations. Hard-exclude them when
  // enough fresh candidates remain; otherwise keep the old soft penalty (novelty score below).
  const recentIdsArr = Array.isArray(opts.recentlyPlayedIds)
    ? opts.recentlyPlayedIds
    : [...(opts.recentlyPlayedIds || [])];
  if (recentIdsArr.length && opts.hardExcludeRecent !== false) {
    const played = new Set(recentIdsArr.map(String));
    const unplayed = pool.filter((s) => !played.has(String(s.id)));
    if (unplayed.length >= Math.max(limit * 2, 12)) pool = unplayed;
  }

  const seedKey = seeds.map((s) => String(s.id)).sort().join('|') + (opts.seedSalt || '');
  const rng = mulberry32(hashString(seedKey));
  const recentSet = new Set(recentIdsArr.map(String));

  // Optional collaborative score map (normalized to 0..1)
  const rawCollab = opts.collabScores;
  const collabMap = new Map();
  let maxCollab = 0;
  if (rawCollab instanceof Map) {
    for (const [k, v] of rawCollab) {
      const val = Number(v) || 0;
      if (val > 0) {
        collabMap.set(String(k), val);
        if (val > maxCollab) maxCollab = val;
      }
    }
  } else if (rawCollab && typeof rawCollab === 'object') {
    for (const [k, v] of Object.entries(rawCollab)) {
      const val = Number(v) || 0;
      if (val > 0) {
        collabMap.set(String(k), val);
        if (val > maxCollab) maxCollab = val;
      }
    }
  }
  const hasCollab = maxCollab > 0;

  // Corpus IDF
  const fullCorpus = [...seeds, ...negSeeds, ...pool];
  const idf = computeIDF(fullCorpus);

  // Per-seed TF-IDF vectors + weights (recency decay + favorite boost)
  const useDecay = opts.useRecencyDecay !== false;

  // Optional 512-D CLAP audio vector map + Rocchio audio centroid
  const rawAudio = opts.audioVectors;
  const getAudioVec = (songId) => getAudioVector(rawAudio, songId);
  const seedAudioCentroid = buildAudioCentroid(seeds, rawAudio, negSeeds, useDecay);
  const hasAudioScore = Boolean(seedAudioCentroid);
  const rawAudioWeight = opts.audioWeight != null ? Number(opts.audioWeight) : (hasAudioScore ? 0.14 : 0);
  const audioWeight = hasAudioScore && rawAudioWeight > 0 ? Math.max(0, Math.min(0.85, rawAudioWeight)) : 0;
  const seedVecs = [];
  const centroidVec = new Map();
  let maxSeedWeight = 0;

  for (let i = 0; i < seeds.length; i++) {
    const sd = seeds[i];
    const baseW = sd.weight != null
      ? Number(sd.weight)
      : (useDecay ? Math.pow(0.88, i) : 1.0) * (sd.isFavorite ? 1.4 : 1.0);
    const w = Math.max(0.1, baseW);
    if (w > maxSeedWeight) maxSeedWeight = w;

    const unit = normalizeVec(tfidfVector(sd, idf));
    seedVecs.push({ song: sd, vec: unit, weight: w });
    for (const [term, val] of unit) {
      centroidVec.set(term, (centroidVec.get(term) || 0) + w * val);
    }
  }

  // Rocchio negative subtraction if negative seeds are supplied
  if (negSeeds.length) {
    const negVec = new Map();
    for (const ns of negSeeds) {
      const unit = normalizeVec(tfidfVector(ns, idf));
      for (const [term, val] of unit) {
        negVec.set(term, (negVec.get(term) || 0) + val / negSeeds.length);
      }
    }
    const normPos = vecNorm(centroidVec) || 1;
    for (const [term, val] of centroidVec) centroidVec.set(term, val / normPos);
    for (const [term, nval] of negVec) {
      if (centroidVec.has(term)) {
        const updated = centroidVec.get(term) - 0.35 * nval;
        if (updated > 0) centroidVec.set(term, updated);
        else centroidVec.delete(term);
      }
    }
  }
  const normQueryVec = normalizeVec(centroidVec);

  // Clustering over standardized audio features
  const allSongs = [...seeds, ...pool];
  const allLangs = [...new Set(allSongs.map((s) => normalizeStr(s.language || '')).filter(Boolean))].slice(0, 5);
  const k = Math.max(1, Math.min(K_MEANS_K, Math.ceil(pool.length / 5)));
  const { assignments, centroids, vectors: audioVecs } = kmeansDetailed(allSongs, k, allLangs, rng);
  const audioDim = audioVecs.length ? audioVecs[0].length : 1;

  const seedClusters = new Set();
  const seedCentroids = [];
  for (let i = 0; i < seeds.length; i++) {
    const cid = assignments[i];
    if (!seedClusters.has(cid)) {
      seedClusters.add(cid);
      if (centroids[cid]) seedCentroids.push(centroids[cid]);
    }
  }

  const maxPop = Math.max(1, ...pool.map((s) => Number(s.playCount) || 0));
  let blend = hasCollab ? BLEND_WITH_COLLAB : BLEND_CONTENT_ONLY;
  if (hasCollab && opts.collabUsersCount != null) {
    const u = Math.max(0, Number(opts.collabUsersCount) || 0);
    // Dampen ALS collab weight when active user base is small (< 25 users)
    const scale = Math.min(1, Math.max(0.36, u / 25));
    const collabW = +(BLEND_WITH_COLLAB.collab * scale).toFixed(4);
    const freed = BLEND_WITH_COLLAB.collab - collabW;
    blend = {
      content: +(BLEND_WITH_COLLAB.content + freed).toFixed(4),
      collab: collabW,
      pop: BLEND_WITH_COLLAB.pop,
      novelty: BLEND_WITH_COLLAB.novelty
    };
  }

  // Score candidates
  const scored = [];
  for (let i = 0; i < pool.length; i++) {
    const s = pool[i];
    const id = String(s.id);
    const idx = seeds.length + i;
    const vec = normalizeVec(tfidfVector(s, idf));

    // Multi-interest content score: centroid similarity + strongest individual seed match
    const centroidSim = vecDot(normQueryVec, vec);
    let maxIndividualSim = 0;
    let bestSeed = seeds[0];
    for (const sv of seedVecs) {
      const sim = (sv.weight / (maxSeedWeight || 1)) * vecDot(sv.vec, vec);
      if (sim > maxIndividualSim) {
        maxIndividualSim = sim;
        bestSeed = sv.song;
      }
    }
    let sim = 0.58 * centroidSim + 0.42 * maxIndividualSim;

    // Soft Gaussian RBF cluster affinity
    if (seedCentroids.length && audioVecs[idx]) {
      let minDistSq = Infinity;
      for (const sc of seedCentroids) {
        const d = squaredDist(audioVecs[idx], sc);
        if (d < minDistSq) minDistSq = d;
      }
      const rbf = Math.exp(-minDistSq / (2 * audioDim * 0.5));
      const inClusterBonus = seedClusters.has(assignments[idx]) ? 0.06 : 0;
      sim *= (1 + 0.28 * rbf + inClusterBonus);
    }

    const collabN = hasCollab ? (collabMap.get(id) || 0) / maxCollab : 0;
    const audioVec = rawAudio ? getAudioVec(id) : null;
    const audioSim = (seedAudioCentroid && audioVec)
      ? Math.max(0, Math.min(1, vecArrayDot(seedAudioCentroid, audioVec)))
      : 0;
    if (sim <= 0 && collabN <= 0 && audioSim < 0.45) continue;

    const popN = Math.log1p(Number(s.playCount) || 0) / Math.log1p(maxPop);

    let noveltyScore = 1.0;
    if (recentSet.has(id) || s.recentlyPlayed) noveltyScore = 0.2;
    else if (s.year && parseInt(s.year, 10) >= 2024) noveltyScore = 1.15;
    else if (s.year && parseInt(s.year, 10) >= 2020) noveltyScore = 1.05;

    const contentScore = Math.min(sim, 1.0);
    const baseScore = blend.content * contentScore
                    + (hasCollab ? blend.collab * collabN : 0)
                    + blend.pop * popN
                    + blend.novelty * noveltyScore;
    const score = audioWeight > 0
      ? (1 - audioWeight) * baseScore + audioWeight * audioSim
      : baseScore;

    if (score > 0) {
      scored.push({
        song: s,
        vec,
        audioVec,
        score,
        sim: contentScore,
        audioSim,
        pop: popN,
        collab: collabN,
        bestSeed
      });
    }
  }

  if (!scored.length) return [];

  scored.sort((a, b) => b.score - a.score);

  // ---- MMR Diversity Re-Ranking + Artist/Album Caps ----
  const mmrLambda = opts.diversity != null ? opts.diversity : DEFAULT_MMR_LAMBDA;
  const topScore = scored[0].score || 1;
  const candidatePool = scored.slice(0, Math.min(scored.length, Math.max(limit * 5, 40)));
  const selected = [];
  const selectedIdx = new Set();
  const perArtist = new Map();
  const perAlbum = new Map();

  while (selected.length < limit && selectedIdx.size < candidatePool.length) {
    let bestPos = -1;
    let bestMmr = -Infinity;

    for (let i = 0; i < candidatePool.length; i++) {
      if (selectedIdx.has(i)) continue;
      const item = candidatePool[i];
      const artKey = artistList(item.song)[0] || '?';
      if ((perArtist.get(artKey) || 0) >= MAX_PER_ARTIST) continue;

      const albKey = normalizeStr(item.song.album || '');
      if (albKey && (perAlbum.get(albKey) || 0) >= MAX_PER_ALBUM) continue;

      let maxRedundancy = 0;
      for (const prev of selected) {
        const metaRed = vecDot(item.vec, prev.vec);
        let red = metaRed;
        if (item.audioVec && prev.audioVec) {
          const sonicRed = Math.max(0, vecArrayDot(item.audioVec, prev.audioVec));
          red = 0.65 * metaRed + 0.35 * sonicRed;
        }
        if (red > maxRedundancy) maxRedundancy = red;
      }

      const normRel = item.score / topScore;
      const mmr = mmrLambda * normRel - (1 - mmrLambda) * maxRedundancy;
      if (mmr > bestMmr) {
        bestMmr = mmr;
        bestPos = i;
      }
    }

    if (bestPos === -1) break;
    const picked = candidatePool[bestPos];
    selectedIdx.add(bestPos);
    selected.push(picked);
    const artKey = artistList(picked.song)[0] || '?';
    perArtist.set(artKey, (perArtist.get(artKey) || 0) + 1);
    const albKey = normalizeStr(picked.song.album || '');
    if (albKey) perAlbum.set(albKey, (perAlbum.get(albKey) || 0) + 1);
  }

  // Fallback fill if strict caps left fewer than limit
  if (selected.length < limit) {
    for (let i = 0; i < candidatePool.length && selected.length < limit; i++) {
      if (!selectedIdx.has(i)) {
        selectedIdx.add(i);
        selected.push(candidatePool[i]);
      }
    }
  }

  return selected.map((r) => ({
    song: r.song,
    score: r.score,
    sim: r.sim,
    pop: r.pop,
    collab: r.collab,
    why: buildWhyTag(r.song, seeds, r)
  }));
}

function buildWhyTag(song, seeds, meta = null) {
  const sa = new Set(artistList(song));
  for (const sd of seeds) {
    const matched = artistList(sd).find((a) => sa.has(a));
    if (matched) return 'Same artist: ' + matched;
  }
  if (meta && meta.collab >= 0.45 && meta.sim < 0.25) {
    return 'Listeners with similar taste also played';
  }
  if (meta && meta.audioSim >= 0.78 && meta.sim < 0.28) {
    return 'Sonically similar sound';
  }
  const genre = normalizeStr(song.genre || '');
  if (genre) {
    for (const sd of seeds) {
      if (normalizeStr(sd.genre || '') === genre) {
        return 'Same genre: ' + genre;
      }
    }
  }
  if (meta && meta.bestSeed && meta.bestSeed.title && meta.sim >= 0.22) {
    return 'Matches "' + String(meta.bestSeed.title).slice(0, 24) + '" vibe';
  }
  const lang = normalizeStr(song.language || '');
  if (lang) {
    for (const sd of seeds) {
      if (normalizeStr(sd.language || '') === lang) {
        return 'Same language: ' + lang;
      }
    }
  }
  return 'You might like this';
}

// Build multiple disjoint taste-cluster mixes ("Daily Mix 1", "Daily Mix 2")
// when the user's seed history spans more than one cluster/language/artist.
function buildMixes(seeds, candidates, opts = {}) {
  const maxMixes = opts.maxMixes || 2;
  const songsPerMix = opts.songsPerMix || 12;
  if (!Array.isArray(seeds) || seeds.length < 3 || !Array.isArray(candidates) || candidates.length < 6) {
    return [];
  }

  const allLangs = [...new Set([...seeds, ...candidates].map((s) => normalizeStr(s.language || '')).filter(Boolean))].slice(0, 5);
  const k = Math.max(2, Math.min(4, Math.ceil(seeds.length / 3)));
  const rng = mulberry32(hashString('mix:' + seeds.map((s) => String(s.id)).sort().join('|')));
  const { assignments } = kmeansDetailed(seeds, k, allLangs, rng);

  const byCluster = new Map();
  for (let i = 0; i < seeds.length; i++) {
    const cid = assignments[i];
    if (!byCluster.has(cid)) byCluster.set(cid, []);
    byCluster.get(cid).push(seeds[i]);
  }

  const rankedClusters = [...byCluster.values()]
    .map((group) => ({
      group,
      score: group.reduce((sum, s) => sum + (Number(s.weight) || 1), 0)
    }))
    .sort((a, b) => b.score - a.score);

  if (rankedClusters.length < 2) return [];

  const mixes = [];
  const recentMixArr = Array.isArray(opts.recentlyPlayedIds)
    ? opts.recentlyPlayedIds
    : [...(opts.recentlyPlayedIds || [])];
  const usedIds = new Set(recentMixArr.map(String));

  for (let m = 0; m < Math.min(maxMixes, rankedClusters.length); m++) {
    const clusterSeeds = rankedClusters[m].group;
    const pool = candidates.filter((c) => !usedIds.has(String(c.id)));
    if (pool.length < 4) break;

    const recs = recommend(clusterSeeds, pool, {
      limit: songsPerMix,
      recentlyPlayedIds: [...usedIds],
      negativeSeeds: opts.negativeSeeds,
      collabScores: opts.collabScores,
      audioVectors: opts.audioVectors,
      audioWeight: opts.audioWeight,
      diversity: 0.76,
      seedSalt: ':mix' + (m + 1)
    });
    if (recs.length < 4) continue;

    for (const r of recs) usedIds.add(String(r.song.id));

    // Name subtitle from dominant artists / language in this cluster
    const topArtists = [];
    const seenArt = new Set();
    for (const s of [...clusterSeeds, ...recs.map((r) => r.song)]) {
      const a = String(s.artist || '').split(',')[0].trim();
      const ak = normalizeStr(a);
      if (a && ak && !seenArt.has(ak)) {
        seenArt.add(ak);
        topArtists.push(decodeEntities(a));
      }
      if (topArtists.length >= 3) break;
    }
    const reason = topArtists.length ? topArtists.join(', ') : 'Tailored blend for you';
    mixes.push({
      id: 'daily-mix-' + (m + 1),
      title: 'Daily Mix ' + (m + 1),
      reason,
      recs
    });
  }
  return mixes;
}

const VECTOR_DIM = 64;

/**
 * Deterministic 64-D L2-normalized feature-hashed embedding for pgvector storage/querying.
 */
function embedSong(song) {
  const vec = new Float64Array(VECTOR_DIM);
  const terms = extractWeightedTerms(song);
  for (const [term, w] of terms) {
    const h1 = hashString(term);
    const h2 = hashString(term + '#2');
    const idx1 = h1 % VECTOR_DIM;
    const idx2 = h2 % VECTOR_DIM;
    const sign1 = (h1 & 1) === 0 ? 1 : -1;
    const sign2 = (h2 & 1) === 0 ? 1 : -1;
    vec[idx1] += sign1 * w;
    vec[idx2] += sign2 * w * 0.7;
  }
  let norm = 0;
  for (let i = 0; i < VECTOR_DIM; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  const out = new Array(VECTOR_DIM);
  for (let i = 0; i < VECTOR_DIM; i++) {
    out[i] = norm > 0 ? Number((vec[i] / norm).toFixed(5)) : 0;
  }
  return out;
}

/**
 * Builds a weighted Rocchio centroid vector (positive seeds - 0.35 * negative seeds)
 * formatted for pgvector cosine search.
 */
function averageSeedEmbedding(seeds, negativeSeeds = []) {
  if (!Array.isArray(seeds) || !seeds.length) return null;
  const centroid = new Float64Array(VECTOR_DIM);
  let posWeightSum = 0;
  for (const s of seeds) {
    const w = Number(s && s.weight) > 0 ? Number(s.weight) : 1;
    const v = embedSong(s);
    posWeightSum += w;
    for (let i = 0; i < VECTOR_DIM; i++) centroid[i] += v[i] * w;
  }
  if (posWeightSum <= 0) return null;
  if (Array.isArray(negativeSeeds) && negativeSeeds.length) {
    let negWeightSum = 0;
    for (const ns of negativeSeeds) {
      negWeightSum += Number(ns && ns.weight) ? Math.min(2.5, Math.abs(Number(ns.weight))) : 1;
    }
    const scale = (0.4 * posWeightSum) / Math.max(1, negWeightSum);
    for (const ns of negativeSeeds) {
      const nw = Number(ns && ns.weight) ? Math.min(2.5, Math.abs(Number(ns.weight))) : 1;
      const v = embedSong(ns);
      for (let i = 0; i < VECTOR_DIM; i++) centroid[i] -= v[i] * nw * scale;
    }
  }
  let norm = 0;
  for (let i = 0; i < VECTOR_DIM; i++) norm += centroid[i] * centroid[i];
  norm = Math.sqrt(norm);
  if (norm <= 1e-8) return null;
  const out = new Array(VECTOR_DIM);
  for (let i = 0; i < VECTOR_DIM; i++) {
    out[i] = Number((centroid[i] / norm).toFixed(5));
  }
  return out;
}

/**
 * Groups a user's positive seeds into 1..3 taste clusters (splitting across languages
 * or audio/vibe clusters when the user listens across diverse styles) and builds one
 * decayed Rocchio centroid per cluster.
 */
function buildTasteClusters(seeds, negativeSeeds = [], maxClusters = 3) {
  if (!Array.isArray(seeds) || !seeds.length) return [];
  const byLang = new Map();
  let totalW = 0;
  for (const s of seeds) {
    const w = Number(s && s.weight) > 0 ? Number(s.weight) : 1;
    totalW += w;
    const lang = normalizeStr(s && s.language ? s.language : '') || 'mixed';
    if (!byLang.has(lang)) byLang.set(lang, { label: lang, language: lang === 'mixed' ? '' : lang, weight: 0, seeds: [] });
    const g = byLang.get(lang);
    g.weight += w;
    g.seeds.push(s);
  }
  const langClusters = [...byLang.values()]
    .filter((g) => g.seeds.length >= 2 || g.weight >= totalW * 0.12)
    .sort((a, b) => b.weight - a.weight);

  let groups = langClusters;
  if (groups.length <= 1 && seeds.length >= 6) {
    const allLangs = [...new Set(seeds.map((s) => normalizeStr(s.language || '')).filter(Boolean))].slice(0, 5);
    const rng = mulberry32(hashString('tc:' + seeds.map((s) => String(s.id)).sort().join('|')));
    const { assignments } = kmeansDetailed(seeds, 2, allLangs, rng);
    const sub = new Map();
    seeds.forEach((sd, i) => {
      const cid = assignments[i];
      const w = Number(sd && sd.weight) > 0 ? Number(sd.weight) : 1;
      if (!sub.has(cid)) sub.set(cid, { label: 'cluster-' + (cid + 1), language: normalizeStr(sd.language || ''), weight: 0, seeds: [] });
      const g = sub.get(cid);
      g.weight += w;
      g.seeds.push(sd);
    });
    const split = [...sub.values()].sort((a, b) => b.weight - a.weight);
    if (split.length >= 2) groups = split;
  }
  if (!groups.length) {
    groups = [{ label: 'all', language: '', weight: totalW, seeds }];
  }
  return groups
    .slice(0, Math.max(1, maxClusters))
    .map((g) => ({
      ...g,
      centroid: averageSeedEmbedding(g.seeds, negativeSeeds)
    }))
    .filter((g) => g.centroid);
}

/**
 * Re-orders a ranked "Up Next" list so consecutive tracks transition smoothly
 * in 512-D audio space while preserving overall relevance score.
 */
function smoothUpNextSequence(recs, audioVectors, seedId = null) {
  if (!Array.isArray(recs) || recs.length < 3 || !audioVectors) return recs;
  const getVec = (id) => getAudioVector(audioVectors, id);
  const scoredWithVec = recs.filter((r) => r && r.song && getVec(r.song.id));
  if (scoredWithVec.length < 2) return recs;

  const maxScore = Math.max(1e-6, ...recs.map((r) => Number(r.score) || 0));
  const remaining = recs.slice();
  const ordered = [];

  let prevVec = seedId ? getVec(seedId) : null;
  if (!prevVec) {
    const first = remaining.shift();
    ordered.push(first);
    prevVec = getVec(first.song.id);
  }

  while (remaining.length) {
    let bestIdx = 0;
    let bestVal = -Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i];
      const normScore = Math.max(0, (Number(cand.score) || 0) / maxScore);
      const candVec = getVec(cand.song.id);
      const sonicSim = (prevVec && candVec) ? Math.max(0, vecArrayDot(prevVec, candVec)) : 0.5;
      const val = 0.68 * normScore + 0.32 * sonicSim;
      if (val > bestVal) {
        bestVal = val;
        bestIdx = i;
      }
    }
    const [picked] = remaining.splice(bestIdx, 1);
    ordered.push(picked);
    const pv = getVec(picked.song.id);
    if (pv) prevVec = pv;
  }
  return ordered;
}

module.exports = {
  recommend,
  buildMixes,
  embedSong,
  averageSeedEmbedding,
  buildTasteClusters,
  canonicalKeyOf,
  dedupeByCanonicalKey,
  extractTokens,
  extractWeightedTerms,
  computeIDF,
  cosine,
  vecArrayDot,
  audioVecFingerprint,
  buildAudioCentroid,
  tfidfVector,
  kmeans,
  kmeansDetailed,
  buildAudioVector,
  standardizeVectors,
  buildWhyTag,
  smoothUpNextSequence
};
