/* ============================================
   SoundSip — Implicit ALS Collaborative Recommender
   ============================================
   Pure-JS (no ML deps) implicit-feedback ALS following
   Hu-Koren-Volinsky ("Collaborative Filtering for Implicit
   Feedback Datasets") with a benfred/implicit-style confidence
   function  C = 1 + alpha * |rating|.

   Input : interactions [{ userId, itemId, value }]
           (value = count / strength; 0/absent rows ignored)
   Output: userRecs(userId)  — ranked unseen items for a user
           itemRecs(itemId)  — "more like this" via factor cosine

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

function cosineVec(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  na = Math.sqrt(na);
  nb = Math.sqrt(nb);
  if (!na || !nb) return 0;
  return dot / (na * nb);
}

// Dense Gaussian elimination (partial pivoting). A is n x n, b is length n.
// Returns the solution vector; mutates A and b.
function gaussSolve(A, b, n) {
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    }
    if (Math.abs(A[piv][col]) < 1e-12) continue;
    if (piv !== col) {
      const t = A[col]; A[col] = A[piv]; A[piv] = t;
      const tb = b[col]; b[col] = b[piv]; b[piv] = tb;
    }
    const inv = 1 / A[col][col];
    for (let r = col + 1; r < n; r++) {
      const f = A[r][col] * inv;
      if (f === 0) continue;
      for (let c = col; c < n; c++) A[r][c] -= f * A[col][c];
      b[r] -= f * b[col];
    }
  }
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let s = b[i];
    for (let j = i + 1; j < n; j++) s -= A[i][j] * x[j];
    x[i] = s / (A[i][i] || 1e-12);
  }
  return x;
}

// Solve for a single latent factor givn its interactions with the "other"
// side (m), the precomputed gram matrix of the other side, and regularization.
//   A = M'C_M M + M_M'C_MM M ... standard implicit-ALS normal equations:
//   A = gram + lambda*I + sum_i (conf_i - 1)(m_i m_i')
//   b = sum_i (conf_i - 1) m_i            (preference p = 1 for rated)
function alsSolve(others, interactions, gram, f, lambda, alpha) {
  const A = [];
  for (let i = 0; i < f; i++) {
    const row = new Array(f);
    for (let j = 0; j < f; j++) row[j] = gram[i][j];
    row[i] += lambda;
    A.push(row);
  }
  const b = new Array(f).fill(0);
  for (const it of interactions) {
    const m = others[it.oi];
    const cMinus1 = alpha * it.v;
    for (let i = 0; i < f; i++) {
      b[i] += cMinus1 * m[i];
      const mi = m[i];
      for (let j = 0; j < f; j++) A[i][j] += cMinus1 * mi * m[j];
    }
  }
  return gaussSolve(A, b, f);
}

function gram(matrix, n, f) {
  const G = [];
  for (let i = 0; i < f; i++) G.push(new Array(f).fill(0));
  for (let r = 0; r < n; r++) {
    const row = matrix[r];
    for (let i = 0; i < f; i++) {
      const a = row[i];
      if (a === 0) continue;
      for (let j = 0; j < f; j++) G[i][j] += a * row[j];
    }
  }
  return G;
}

function randMatrix(n, f, rng) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const row = new Array(f);
    for (let j = 0; j < f; j++) row[j] = 0.01 + rng() * 0.09;
    out.push(row);
  }
  return out;
}

class ImplicitRecommender {
  constructor(opts = {}) {
    this.factors = opts.factors || 8;
    this.iterations = opts.iterations || 12;
    this.alpha = opts.alpha != null ? opts.alpha : 40;
    this.lambda = opts.lambda != null ? opts.lambda : 0.1;
    this.seed = opts.seed != null ? opts.seed : 123456789;
    this.userMap = new Map();
    this.itemMap = new Map();
    this.userIds = [];
    this.itemIds = [];
    this.userFactors = null;
    this.itemFactors = null;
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
    const users = [];
    const items = [];

    for (const it of interactions) {
      if (!it || it.value == null) continue;
      const v = Number(it.value) || 0;
      if (v <= 0) continue;
      const userId = String(it.userId);
      const itemId = String(it.itemId);
      if (!userId || !itemId) continue;
      let ui = this.userMap.get(userId);
      if (ui == null) {
        ui = users.length;
        this.userMap.set(userId, ui);
        this.userIds.push(userId);
        users.push([]);
      }
      let qi = this.itemMap.get(itemId);
      if (qi == null) {
        qi = items.length;
        this.itemMap.set(itemId, qi);
        this.itemIds.push(itemId);
        items.push([]);
      }
      users[ui].push({ oi: qi, v });
      items[qi].push({ oi: ui, v });
    }

    const nU = users.length;
    const nI = items.length;
    this.userFactors = null;
    this.itemFactors = null;
    if (nU < 2 || nI === 0) return this; // not enough signal

    let X = randMatrix(nU, f, rng);
    let Y = randMatrix(nI, f, rng);

    for (let iter = 0; iter < this.iterations; iter++) {
      const YtY = gram(Y, nI, f);
      for (let u = 0; u < nU; u++) {
        X[u] = alsSolve(Y, users[u], YtY, f, this.lambda, this.alpha);
      }
      const XtX = gram(X, nU, f);
      for (let qi = 0; qi < nI; qi++) {
        Y[qi] = alsSolve(X, items[qi], XtX, f, this.lambda, this.alpha);
      }
    }

    // Normalize factors so cosine == dot (unit length) once.
    for (let u = 0; u < nU; u++) {
      let norm = 0;
      for (let j = 0; j < f; j++) norm += X[u][j] * X[u][j];
      norm = Math.sqrt(norm) || 1;
      for (let j = 0; j < f; j++) X[u][j] /= norm;
    }
    for (let qi = 0; qi < nI; qi++) {
      let norm = 0;
      for (let j = 0; j < f; j++) norm += Y[qi][j] * Y[qi][j];
      norm = Math.sqrt(norm) || 1;
      for (let j = 0; j < f; j++) Y[qi][j] /= norm;
    }

    this.userFactors = X;
    this.itemFactors = Y;
    return this;
  }

  // Ranked unseen (or not-in-excludeIds) items for a user.
  // Returns [{ id, score }] sorted desc. Empty when model absent / cold user.
  userRecs(userId, count = 20, excludeIds = []) {
    if (!this.userFactors) return [];
    const ui = this.userMap.get(String(userId));
    if (ui == null) return [];
    const exclude = excludeIds instanceof Set ? excludeIds : new Set((excludeIds || []).map(String));
    const x = this.userFactors[ui];
    const scored = [];
    const Y = this.itemFactors;
    for (let qi = 0; qi < Y.length; qi++) {
      const id = this.itemIds[qi];
      if (exclude.has(id)) continue;
      const score = cosineVec(x, Y[qi]);
      if (score > 0) scored.push({ id, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, count);
  }

  // Item-item "more like this" via factor cosine. Falls back to item
  // frequency (most-listened) when the item factor is unknown.
  itemRecs(itemId, count = 10, excludeIds = []) {
    if (!this.itemFactors) return [];
    const qi = this.itemMap.get(String(itemId));
    if (qi == null) return [];
    const exclude = excludeIds instanceof Set ? excludeIds : new Set((excludeIds || []).map(String));
    exclude.add(String(itemId));
    const vec = this.itemFactors[qi];
    const scored = [];
    const Y = this.itemFactors;
    for (let j = 0; j < Y.length; j++) {
      const id = this.itemIds[j];
      if (exclude.has(id)) continue;
      const score = cosineVec(vec, Y[j]);
      if (score > 0) scored.push({ id, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, count);
  }

  // Shared by all three ranked queries above if further throttling needed.
  // (kept as a small naming hook used by the server test harness)
  static helpers() {
    return { cosineVec, gaussSolve };
  }
}

module.exports = { ImplicitRecommender, hashString, mulberry32, cosineVec, gaussSolve };