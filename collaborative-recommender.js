/* ============================================
   SoundSip — Implicit ALS Collaborative Recommender
   ============================================
   Pure-JS (no ML deps) implicit-feedback ALS following
   Hu-Koren-Volinsky ("Collaborative Filtering for Implicit
   Feedback Datasets") with:
     - Per-(user, item) interaction aggregation & sublinear
       log confidence: C_ui = 1 + alpha * ln(1 + strength)
     - Frequency-scaled L2 regularization (Zhou et al. WR-ALS)
     - Raw dot-product scoring for userRecs (preserves latent
       preference magnitude) + L2-normalized item factors for
       cosine-based itemRecs / multi-seed itemsLike
     - Real-time foldInUser() using the cached Y^T Y Gram matrix
       for cold / newly active users between batch refits
     - Float64Array inner loops for fast execution

   Deterministic: factors are seeded via hashString+mulberry32, so
   identical interaction sets produce identical recommendations.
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

function dotVec(a, b) {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

function cosineVec(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const ai = a[i];
    const bi = b[i];
    dot += ai * bi;
    na += ai * ai;
    nb += bi * bi;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

// Dense Gaussian elimination with partial pivoting on flat Float64Array matrix A (n*n) and vector b (n).
function gaussSolve(A, b, n) {
  const mat = A instanceof Float64Array ? new Float64Array(A) : (() => {
    const flat = new Float64Array(n * n);
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) flat[r * n + c] = A[r][c];
    }
    return flat;
  })();
  const rhs = new Float64Array(b);

  for (let col = 0; col < n; col++) {
    let piv = col;
    let maxVal = Math.abs(mat[col * n + col]);
    for (let r = col + 1; r < n; r++) {
      const val = Math.abs(mat[r * n + col]);
      if (val > maxVal) {
        maxVal = val;
        piv = r;
      }
    }
    if (maxVal < 1e-12) continue;
    if (piv !== col) {
      for (let c = col; c < n; c++) {
        const idx1 = col * n + c;
        const idx2 = piv * n + c;
        const tmp = mat[idx1];
        mat[idx1] = mat[idx2];
        mat[idx2] = tmp;
      }
      const tb = rhs[col];
      rhs[col] = rhs[piv];
      rhs[piv] = tb;
    }
    const inv = 1 / mat[col * n + col];
    for (let r = col + 1; r < n; r++) {
      const f = mat[r * n + col] * inv;
      if (f === 0) continue;
      for (let c = col; c < n; c++) {
        mat[r * n + c] -= f * mat[col * n + c];
      }
      rhs[r] -= f * rhs[col];
    }
  }

  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let s = rhs[i];
    const rowOff = i * n;
    for (let j = i + 1; j < n; j++) s -= mat[rowOff + j] * x[j];
    x[i] = s / (mat[rowOff + i] || 1e-12);
  }
  return x;
}

// Compute flat f x f Gram matrix M^T M.
function gram(matrix, n, f) {
  const G = new Float64Array(f * f);
  for (let r = 0; r < n; r++) {
    const row = matrix[r];
    for (let i = 0; i < f; i++) {
      const a = row[i];
      if (a === 0) continue;
      const off = i * f;
      for (let j = i; j < f; j++) {
        G[off + j] += a * row[j];
      }
    }
  }
  for (let i = 0; i < f; i++) {
    for (let j = 0; j < i; j++) {
      G[i * f + j] = G[j * f + i];
    }
  }
  return G;
}

// Solve (M^T M + reg*I + sum_i cMinus1 * m_i m_i^T) x = sum_i (1 + cMinus1) * m_i
// Wait: in Hu-Koren-Volinsky, A = M^T M + reg*I + sum_i (c_i - 1) m_i m_i^T and
// b = sum_i c_i m_i = sum_i (1 + alpha*r_i) m_i. Using c_i for b (not just c_i - 1)
// ensures positive preference p=1 with full confidence c_i!
function alsSolve(others, interactions, gramFlat, f, lambda, alpha, sublinear) {
  const A = new Float64Array(gramFlat);
  // Weighted-lambda regularization: scales gently with entity degree so both
  // sparse and heavy users/items stay well-conditioned without collapsing factors.
  const reg = lambda * (1 + 0.1 * interactions.length);
  for (let i = 0; i < f; i++) {
    A[i * f + i] += reg;
  }
  const b = new Float64Array(f);
  for (let k = 0; k < interactions.length; k++) {
    const it = interactions[k];
    const m = others[it.oi];
    const eff = sublinear ? Math.log1p(it.v) : it.v;
    const cMinus1 = alpha * eff;
    const c = 1 + cMinus1;
    for (let i = 0; i < f; i++) {
      const mi = m[i];
      b[i] += c * mi;
      const wmi = cMinus1 * mi;
      const off = i * f;
      for (let j = i; j < f; j++) {
        A[off + j] += wmi * m[j];
      }
    }
  }
  for (let i = 0; i < f; i++) {
    for (let j = 0; j < i; j++) {
      A[i * f + j] = A[j * f + i];
    }
  }
  return gaussSolve(A, b, f);
}

function randMatrix(n, f, rng) {
  const out = new Array(n);
  const scale = 0.1 / Math.sqrt(f);
  for (let i = 0; i < n; i++) {
    const row = new Float64Array(f);
    for (let j = 0; j < f; j++) row[j] = (rng() - 0.5) * 2 * scale + 0.01;
    out[i] = row;
  }
  return out;
}

function normalizeRows(matrix, n, f) {
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const src = matrix[i];
    const dst = new Float64Array(f);
    let norm = 0;
    for (let j = 0; j < f; j++) norm += src[j] * src[j];
    norm = Math.sqrt(norm) || 1;
    for (let j = 0; j < f; j++) dst[j] = src[j] / norm;
    out[i] = dst;
  }
  return out;
}

class ImplicitRecommender {
  constructor(opts = {}) {
    this.factors = opts.factors || 8;
    this.iterations = opts.iterations || 14;
    this.alpha = opts.alpha != null ? opts.alpha : 40;
    this.lambda = opts.lambda != null ? opts.lambda : 0.1;
    this.sublinear = opts.sublinear !== false;
    this.seed = opts.seed != null ? opts.seed : 123456789;
    this.userMap = new Map();
    this.itemMap = new Map();
    this.userIds = [];
    this.itemIds = [];
    this.userFactors = null;
    this.itemFactors = null;
    this.itemFactorsNorm = null;
    this.itemPop = null;
    this.YtY = null;
  }

  get usersCount() {
    return this.userIds.length;
  }

  get itemsCount() {
    return this.itemIds.length;
  }

  fit(interactions) {
    const rng = mulberry32(this.seed);
    const f = this.factors;

    this.userMap = new Map();
    this.itemMap = new Map();
    this.userIds = [];
    this.itemIds = [];

    // Aggregate strengths per unique (userId, itemId) pair so repeated plays +
    // favorites combine cleanly without distorting preference p=1.
    const userPairs = [];
    for (const it of interactions) {
      if (!it || it.value == null) continue;
      const v = Number(it.value) || 0;
      if (v <= 0) continue;
      const userId = String(it.userId);
      const itemId = String(it.itemId);
      if (!userId || !itemId) continue;

      let ui = this.userMap.get(userId);
      if (ui == null) {
        ui = userPairs.length;
        this.userMap.set(userId, ui);
        this.userIds.push(userId);
        userPairs.push(new Map());
      }
      let qi = this.itemMap.get(itemId);
      if (qi == null) {
        qi = this.itemIds.length;
        this.itemMap.set(itemId, qi);
        this.itemIds.push(itemId);
      }
      userPairs[ui].set(qi, (userPairs[ui].get(qi) || 0) + v);
    }

    const nU = this.userIds.length;
    const nI = this.itemIds.length;
    this.userFactors = null;
    this.itemFactors = null;
    this.itemFactorsNorm = null;
    this.itemPop = null;
    this.YtY = null;
    if (nU < 2 || nI === 0) return this;

    const users = new Array(nU);
    const items = Array.from({ length: nI }, () => []);
    const itemPop = new Float64Array(nI);

    for (let ui = 0; ui < nU; ui++) {
      const pairs = userPairs[ui];
      const list = [];
      for (const [qi, v] of pairs) {
        list.push({ oi: qi, v });
        items[qi].push({ oi: ui, v });
        itemPop[qi] += v;
      }
      users[ui] = list;
    }

    let X = randMatrix(nU, f, rng);
    let Y = randMatrix(nI, f, rng);

    for (let iter = 0; iter < this.iterations; iter++) {
      const YtY = gram(Y, nI, f);
      for (let u = 0; u < nU; u++) {
        if (users[u].length > 0) {
          X[u] = alsSolve(Y, users[u], YtY, f, this.lambda, this.alpha, this.sublinear);
        }
      }
      const XtX = gram(X, nU, f);
      for (let qi = 0; qi < nI; qi++) {
        if (items[qi].length > 0) {
          Y[qi] = alsSolve(X, items[qi], XtX, f, this.lambda, this.alpha, this.sublinear);
        }
      }
    }

    this.userFactors = X;
    this.itemFactors = Y;
    this.itemFactorsNorm = normalizeRows(Y, nI, f);
    this.itemPop = itemPop;
    this.YtY = gram(Y, nI, f);
    return this;
  }

  // Score all eligible items for a given user latent vector x using raw dot product.
  _scoreUserVec(x, count, excludeIds) {
    const exclude = excludeIds instanceof Set ? excludeIds : new Set((excludeIds || []).map(String));
    const Y = this.itemFactors;
    const scored = [];
    for (let qi = 0; qi < Y.length; qi++) {
      const id = this.itemIds[qi];
      if (exclude.has(id)) continue;
      const score = dotVec(x, Y[qi]);
      if (score > 0) scored.push({ id, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return count > 0 ? scored.slice(0, count) : scored;
  }

  // Ranked unseen items for a known user.
  // Returns [{ id, score }] sorted desc.
  userRecs(userId, count = 20, excludeIds = []) {
    if (!this.userFactors) return [];
    const ui = this.userMap.get(String(userId));
    if (ui == null) return [];
    return this._scoreUserVec(this.userFactors[ui], count, excludeIds);
  }

  // Real-time fold-in for a user not in the training snapshot (or with fresh
  // session interactions): itemWeights is [{ itemId, value }] or Map<itemId, value>.
  foldInUser(itemWeights, count = 20, excludeIds = []) {
    if (!this.itemFactors || !this.YtY) return [];
    const list = [];
    const autoExclude = excludeIds instanceof Set ? new Set(excludeIds) : new Set((excludeIds || []).map(String));
    const entries = itemWeights instanceof Map
      ? itemWeights.entries()
      : (Array.isArray(itemWeights) ? itemWeights.map((x) => [x.itemId || x.id, x.value != null ? x.value : 1]) : []);

    for (const [rawId, rawVal] of entries) {
      const id = String(rawId || '');
      const v = Number(rawVal) || 0;
      if (!id || v <= 0) continue;
      autoExclude.add(id);
      const qi = this.itemMap.get(id);
      if (qi != null) list.push({ oi: qi, v });
    }
    if (!list.length) return [];

    const x = alsSolve(this.itemFactors, list, this.YtY, this.factors, this.lambda, this.alpha, this.sublinear);
    return this._scoreUserVec(x, count, autoExclude);
  }

  // Item-item "more like this" via unit-normalized factor cosine.
  itemRecs(itemId, count = 10, excludeIds = []) {
    if (!this.itemFactorsNorm) return [];
    const qi = this.itemMap.get(String(itemId));
    if (qi == null) return [];
    const exclude = excludeIds instanceof Set ? new Set(excludeIds) : new Set((excludeIds || []).map(String));
    exclude.add(String(itemId));
    const vec = this.itemFactorsNorm[qi];
    const Y = this.itemFactorsNorm;
    const scored = [];
    for (let j = 0; j < Y.length; j++) {
      const id = this.itemIds[j];
      if (exclude.has(id)) continue;
      const score = dotVec(vec, Y[j]);
      if (score > 0) scored.push({ id, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, count);
  }

  // Multi-seed item-item similarity: blends weighted normalized item factors
  // across multiple seed items and ranks nearest neighbors.
  itemsLike(seeds, count = 12, excludeIds = []) {
    if (!this.itemFactorsNorm) return [];
    const f = this.factors;
    const queryVec = new Float64Array(f);
    const exclude = excludeIds instanceof Set ? new Set(excludeIds) : new Set((excludeIds || []).map(String));
    let matchedSeeds = 0;

    for (const s of (seeds || [])) {
      const id = String(typeof s === 'object' ? (s.itemId || s.id || '') : s);
      const w = (typeof s === 'object' && s.weight != null) ? Number(s.weight) : 1;
      if (!id || w <= 0) continue;
      exclude.add(id);
      const qi = this.itemMap.get(id);
      if (qi == null) continue;
      const vec = this.itemFactorsNorm[qi];
      for (let j = 0; j < f; j++) queryVec[j] += w * vec[j];
      matchedSeeds++;
    }
    if (!matchedSeeds) return [];

    let norm = 0;
    for (let j = 0; j < f; j++) norm += queryVec[j] * queryVec[j];
    norm = Math.sqrt(norm) || 1;
    for (let j = 0; j < f; j++) queryVec[j] /= norm;

    const Y = this.itemFactorsNorm;
    const scored = [];
    for (let j = 0; j < Y.length; j++) {
      const id = this.itemIds[j];
      if (exclude.has(id)) continue;
      const score = dotVec(queryVec, Y[j]);
      if (score > 0) scored.push({ id, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, count);
  }

  static helpers() {
    return { cosineVec, dotVec, gaussSolve };
  }
}

module.exports = { ImplicitRecommender, hashString, mulberry32, cosineVec, dotVec, gaussSolve };
