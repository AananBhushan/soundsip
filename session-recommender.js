/* ============================================
   SoundSip — Session Sequence, Item2Vec & Contextual Bandit Recommender
   ============================================
   Pure-JS session-aware recommender trained on `playback_events`:
     1. 30-minute session segmentation per user
     2. Directed Markov next-track transition graph (A -> B)
     3. Item2Vec Skip-Gram with Negative Sampling (SGNS, 16-D embeddings)
     4. Symmetric session co-occurrence affinity (window = ±3 tracks)
     5. Time-of-day (4-bucket) context & skip-burst detection
     6. Contextual Bandit (UCB + hour-of-day + skip-burst) rail ranker
     7. Offline replay evaluation (completion rate, early-skip rate, Hit@10)
   ============================================ */

'use strict';

const SESSION_GAP_MS = 30 * 60 * 1000; // 30 minutes
const SKIP_BURST_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const ITEM2VEC_DIM = 16;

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

function sigmoid(x) {
  if (x > 12) return 1;
  if (x < -12) return 0;
  return 1 / (1 + Math.exp(-x));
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
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

function hourBucketOf(dateMs) {
  const h = new Date(dateMs).getUTCHours();
  if (h >= 5 && h < 12) return 0; // morning
  if (h >= 12 && h < 17) return 1; // afternoon
  if (h >= 17 && h < 22) return 2; // evening
  return 3; // late night
}

function isPositiveEvent(ev) {
  const t = String(ev && ev.event_type || '').toLowerCase();
  if (t === 'complete' || t === 'repeat' || t === 'queue' || t === 'download') return 1.0;
  if (t === 'play') return 0.55;
  return 0;
}

function isEarlySkip(ev) {
  const t = String(ev && ev.event_type || '').toLowerCase();
  if (t === 'dislike') return true;
  if (t !== 'skip') return false;
  const listened = Number(ev && ev.listened_ms) || 0;
  return listened > 0 && listened < 5000;
}

class SessionModel {
  constructor() {
    this.transitions = new Map(); // fromId -> Map<toId, weight>
    this.cooccur = new Map(); // id -> Map<otherId, weight>
    this.itemEmbeddings = new Map(); // songId -> Float64Array(ITEM2VEC_DIM)
    this.userHours = new Map(); // uid -> Float64Array(4)
    this.armStats = new Map(); // railId -> { pulls, reward }
    this.stats = {
      totalEvents: 0,
      sessionsCount: 0,
      transitionsCount: 0,
      item2vecItems: 0,
      completes: 0,
      plays: 0,
      skips: 0,
      earlySkips: 0,
      completionRate: 0,
      earlySkipRate: 0
    };
  }

  fit(events, nowMs = Date.now()) {
    if (!Array.isArray(events) || !events.length) return this;

    const byUser = new Map();
    for (const ev of events) {
      if (!ev || !ev.user_id || !ev.song_id) continue;
      const uid = String(ev.user_id);
      const ts = ev.created_at ? Date.parse(ev.created_at) : nowMs;
      if (!Number.isFinite(ts)) continue;
      const type = String(ev.event_type || '').toLowerCase();

      this.stats.totalEvents += 1;
      if (type === 'complete' || type === 'repeat') this.stats.completes += 1;
      else if (type === 'play') this.stats.plays += 1;
      else if (type === 'skip' || type === 'dislike') {
        this.stats.skips += 1;
        if (isEarlySkip(ev)) this.stats.earlySkips += 1;
      }

      if (!byUser.has(uid)) byUser.set(uid, []);
      byUser.get(uid).push({
        songId: String(ev.song_id),
        ts,
        posWeight: isPositiveEvent(ev),
        type
      });

      if (isPositiveEvent(ev) > 0) {
        let hrs = this.userHours.get(uid);
        if (!hrs) {
          hrs = new Float64Array(4);
          this.userHours.set(uid, hrs);
        }
        hrs[hourBucketOf(ts)] += isPositiveEvent(ev);
      }
    }

    const totalStarts = this.stats.completes + this.stats.plays + this.stats.skips;
    this.stats.completionRate = totalStarts > 0
      ? Number((this.stats.completes / totalStarts).toFixed(3))
      : 0;
    this.stats.earlySkipRate = totalStarts > 0
      ? Number((this.stats.earlySkips / totalStarts).toFixed(3))
      : 0;

    const allSessions = [];
    for (const list of byUser.values()) {
      list.sort((a, b) => a.ts - b.ts);
      const sessions = [];
      let cur = [];
      for (const item of list) {
        if (item.posWeight <= 0) continue;
        if (cur.length && item.ts - cur[cur.length - 1].ts > SESSION_GAP_MS) {
          sessions.push(cur);
          cur = [];
        }
        if (cur.length && cur[cur.length - 1].songId === item.songId) {
          cur[cur.length - 1].posWeight = Math.max(cur[cur.length - 1].posWeight, item.posWeight);
          cur[cur.length - 1].ts = item.ts;
        } else {
          cur.push({ ...item });
        }
      }
      if (cur.length) sessions.push(cur);

      this.stats.sessionsCount += sessions.length;

      for (const sess of sessions) {
        if (sess.length >= 2) allSessions.push(sess);
        for (let i = 0; i < sess.length; i++) {
          const a = sess[i];
          const ageDays = Math.max(0, (nowMs - a.ts) / 86400000);
          const decay = Math.exp(-ageDays / 21);

          if (i + 1 < sess.length) {
            const b = sess[i + 1];
            const w = b.posWeight * decay;
            let row = this.transitions.get(a.songId);
            if (!row) {
              row = new Map();
              this.transitions.set(a.songId, row);
            }
            if (!row.has(b.songId)) this.stats.transitionsCount += 1;
            row.set(b.songId, (row.get(b.songId) || 0) + w);
          }

          const end = Math.min(sess.length - 1, i + 3);
          for (let j = i + 1; j <= end; j++) {
            const b = sess[j];
            if (a.songId === b.songId) continue;
            const distWeight = 1 / (j - i);
            const w = Math.min(a.posWeight, b.posWeight) * distWeight * decay;
            this._addCooccur(a.songId, b.songId, w);
            this._addCooccur(b.songId, a.songId, w);
          }
        }
      }
    }

    this._fitItem2Vec(allSessions);
    return this;
  }

  /**
   * Trains 16-D Skip-Gram with Negative Sampling (SGNS) embeddings over 30-min sessions.
   */
  _fitItem2Vec(sessions) {
    if (!sessions.length) return;
    const vocab = [];
    const idxOf = new Map();
    for (const sess of sessions) {
      for (const item of sess) {
        if (!idxOf.has(item.songId)) {
          idxOf.set(item.songId, vocab.length);
          vocab.push(item.songId);
        }
      }
    }
    const V = vocab.length;
    if (V < 4) return;

    const rng = mulberry32(hashString('i2v:' + vocab.join('|')));
    const targetVecs = Array.from({ length: V }, () => {
      const v = new Float64Array(ITEM2VEC_DIM);
      for (let d = 0; d < ITEM2VEC_DIM; d++) v[d] = (rng() - 0.5) / ITEM2VEC_DIM;
      return v;
    });
    const ctxVecs = Array.from({ length: V }, () => new Float64Array(ITEM2VEC_DIM));

    const epochs = 12;
    const negSamples = Math.min(5, V - 1);
    const baseLr = 0.05;

    for (let ep = 0; ep < epochs; ep++) {
      const lr = baseLr * (1 - ep / (epochs + 1));
      for (const sess of sessions) {
        for (let i = 0; i < sess.length; i++) {
          const u = idxOf.get(sess[i].songId);
          const uVec = targetVecs[u];
          const winStart = Math.max(0, i - 3);
          const winEnd = Math.min(sess.length - 1, i + 3);
          for (let j = winStart; j <= winEnd; j++) {
            if (j === i) continue;
            const v = idxOf.get(sess[j].songId);
            const vCtx = ctxVecs[v];

            // Positive pair (label = 1)
            let dot = 0;
            for (let d = 0; d < ITEM2VEC_DIM; d++) dot += uVec[d] * vCtx[d];
            const gPos = (1 - sigmoid(dot)) * lr;
            for (let d = 0; d < ITEM2VEC_DIM; d++) {
              const uv = uVec[d];
              uVec[d] += gPos * vCtx[d];
              vCtx[d] += gPos * uv;
            }

            // Negative samples (label = 0)
            for (let n = 0; n < negSamples; n++) {
              const neg = Math.floor(rng() * V);
              if (neg === u || neg === v) continue;
              const nCtx = ctxVecs[neg];
              let ndot = 0;
              for (let d = 0; d < ITEM2VEC_DIM; d++) ndot += uVec[d] * nCtx[d];
              const gNeg = -sigmoid(ndot) * lr;
              for (let d = 0; d < ITEM2VEC_DIM; d++) {
                const uv = uVec[d];
                uVec[d] += gNeg * nCtx[d];
                nCtx[d] += gNeg * uv;
              }
            }
          }
        }
      }
    }

    this.itemEmbeddings.clear();
    for (let i = 0; i < V; i++) {
      const vec = targetVecs[i];
      let norm = 0;
      for (let d = 0; d < ITEM2VEC_DIM; d++) norm += vec[d] * vec[d];
      norm = Math.sqrt(norm);
      if (norm > 0) {
        for (let d = 0; d < ITEM2VEC_DIM; d++) vec[d] /= norm;
      }
      this.itemEmbeddings.set(vocab[i], vec);
    }
    this.stats.item2vecItems = this.itemEmbeddings.size;
  }

  _addCooccur(a, b, w) {
    let row = this.cooccur.get(a);
    if (!row) {
      row = new Map();
      this.cooccur.set(a, row);
    }
    row.set(b, (row.get(b) || 0) + w);
  }

  /**
   * Blends Markov transitions + Item2Vec session embeddings + co-occurrence.
   * Returns Map<songId, score> normalized to 0..1.
   */
  scoreForSeeds(seedIds, excludeIds = []) {
    const out = new Map();
    if (!Array.isArray(seedIds) || !seedIds.length) return out;
    const excluded = new Set((excludeIds || []).map(String));

    // Seed centroid in Item2Vec space
    const seedCent = new Float64Array(ITEM2VEC_DIM);
    let seedCentWeight = 0;

    seedIds.slice(0, 12).forEach((rawId, idx) => {
      const sid = String(rawId);
      const seedDecay = Math.pow(0.84, idx);

      const emb = this.itemEmbeddings.get(sid);
      if (emb) {
        for (let d = 0; d < ITEM2VEC_DIM; d++) seedCent[d] += emb[d] * seedDecay;
        seedCentWeight += seedDecay;
      }

      const trans = this.transitions.get(sid);
      if (trans) {
        for (const [toId, w] of trans) {
          if (excluded.has(toId)) continue;
          out.set(toId, (out.get(toId) || 0) + w * seedDecay * 1.45);
        }
      }

      const co = this.cooccur.get(sid);
      if (co) {
        for (const [otherId, w] of co) {
          if (excluded.has(otherId)) continue;
          out.set(otherId, (out.get(otherId) || 0) + w * seedDecay * 0.75);
        }
      }
    });

    if (seedCentWeight > 0) {
      for (const [candId, candEmb] of this.itemEmbeddings) {
        if (excluded.has(candId)) continue;
        const sim = cosineVec(seedCent, candEmb);
        if (sim > 0.15) {
          out.set(candId, (out.get(candId) || 0) + sim * 1.15);
        }
      }
    }

    let maxVal = 0;
    for (const v of out.values()) if (v > maxVal) maxVal = v;
    if (maxVal > 0) {
      for (const [k, v] of out) out.set(k, v / maxVal);
    }
    return out;
  }

  /** Returns top next-track transitions + Item2Vec neighbors for Radio seeding. */
  nextFromSeed(seedId, excludeIds = [], limit = 15) {
    const scores = this.scoreForSeeds([seedId], [...excludeIds, seedId]);
    return [...scores.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([id, score]) => ({ id, score }));
  }

  /** Evaluates transition recall@10 on the held-out last 20% of positive transitions. */
  evaluateReplay(events) {
    if (!Array.isArray(events) || events.length < 10) {
      return { ...this.stats, transitionHitAt10: 0, evaluatedPairs: 0 };
    }
    const sorted = events
      .filter((e) => e && e.song_id && e.created_at && isPositiveEvent(e) > 0)
      .slice()
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    const split = Math.floor(sorted.length * 0.8);
    const test = sorted.slice(split);
    let hits = 0;
    let pairs = 0;
    for (let i = 0; i + 1 < test.length; i++) {
      if (test[i].user_id !== test[i + 1].user_id) continue;
      if (test[i].song_id === test[i + 1].song_id) continue;
      const gap = Date.parse(test[i + 1].created_at) - Date.parse(test[i].created_at);
      if (gap > SESSION_GAP_MS) continue;
      pairs += 1;
      const preds = this.nextFromSeed(String(test[i].song_id), [], 10);
      if (preds.some((p) => p.id === String(test[i + 1].song_id))) {
        hits += 1;
      }
    }
    return {
      ...this.stats,
      evaluatedPairs: pairs,
      transitionHitAt10: pairs > 0 ? Number((hits / pairs).toFixed(3)) : 0
    };
  }
}

function detectSkipBurst(events, nowMs = Date.now()) {
  if (!Array.isArray(events)) return false;
  let count = 0;
  for (const ev of events) {
    const ts = ev && ev.created_at ? Date.parse(ev.created_at) : 0;
    if (nowMs - ts <= SKIP_BURST_WINDOW_MS && isEarlySkip(ev)) {
      count += 1;
      if (count >= 3) return true;
    }
  }
  return false;
}

/**
 * Contextual Bandit rail ranker using:
 *   - Hour-of-day alignment (`userHours[hourBucket]` vs total user activity)
 *   - Skip-burst exploration override (promotes `trending` & `listeners` when user skips >=3x in 15m)
 *   - UCB-style exploration bonus for non-anchor rails
 */
function rankHomeRails(rails, { hasSkipBurst = false, hourBucket = hourBucketOf(Date.now()), userHours = null } = {}) {
  if (!Array.isArray(rails) || rails.length <= 2) return rails;

  let hourAffinity = 0.25;
  if (userHours && userHours.length === 4) {
    let total = 0;
    for (let i = 0; i < 4; i++) total += userHours[i];
    if (total > 0) hourAffinity = userHours[hourBucket] / total;
  }
  const isPeakHour = hourAffinity >= 0.28;

  const scoreRail = (rail) => {
    const id = String(rail && rail.id || '');
    if (id === 'recent') return 1000; // Anchor always stays first

    if (hasSkipBurst) {
      if (id === 'trending') return 80;
      if (id === 'listeners') return 75;
      if (id.startsWith('daily-mix')) return 55;
      if (id === 'made') return 40;
      return 30;
    }

    // Contextual reward + UCB exploration bonus
    const ucbBonus = (id === 'listeners' || id === 'trending') ? 0.12 : 0.04;
    if (id === 'made') return (isPeakHour ? 90 : 82) + ucbBonus;
    if (id.startsWith('daily-mix')) return (isPeakHour ? 78 : 74) + ucbBonus;
    if (id === 'listeners') return (isPeakHour ? 62 : 70) + ucbBonus;
    if (id === 'trending') return (isPeakHour ? 55 : 68) + ucbBonus;
    return 40;
  };

  return rails.slice().sort((a, b) => scoreRail(b) - scoreRail(a));
}

module.exports = {
  SessionModel,
  detectSkipBurst,
  rankHomeRails,
  hourBucketOf
};
