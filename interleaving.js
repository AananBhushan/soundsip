'use strict';

const { canonicalKeyOf } = require('./hybrid-recommender');

function songIdentity(item) {
  const s = item && item.song ? item.song : item;
  if (!s) return '';
  return canonicalKeyOf(s) || (s.id != null ? String(s.id) : '');
}

/**
 * Deterministic-seed Team-Draft Interleaving (Chapelle et al.) for fair
 * online A/B comparison of two ranked recommendation lists.
 */
function interleaveLists(listA = [], listB = [], { limit = 12, seed = 1 } = {}) {
  const seen = new Set();
  const out = [];
  let idxA = 0;
  let idxB = 0;
  let picksA = 0;
  let picksB = 0;
  let state = (Number(seed) || 1) >>> 0;

  function nextCoin() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state & 1) === 0;
  }

  function takeNext(list, startIdx) {
    let i = startIdx;
    while (i < list.length) {
      const item = list[i++];
      const key = songIdentity(item);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      return { item, nextIdx: i };
    }
    return { item: null, nextIdx: i };
  }

  while (out.length < limit && (idxA < listA.length || idxB < listB.length)) {
    const preferA = picksA < picksB ? true : (picksB < picksA ? false : nextCoin());
    if (preferA) {
      const res = takeNext(listA, idxA);
      idxA = res.nextIdx;
      if (res.item) {
        picksA += 1;
        out.push({ item: res.item, team: 'A', position: out.length });
        continue;
      }
      const fb = takeNext(listB, idxB);
      idxB = fb.nextIdx;
      if (fb.item) {
        picksB += 1;
        out.push({ item: fb.item, team: 'B', position: out.length });
      }
    } else {
      const res = takeNext(listB, idxB);
      idxB = res.nextIdx;
      if (res.item) {
        picksB += 1;
        out.push({ item: res.item, team: 'B', position: out.length });
        continue;
      }
      const fb = takeNext(listA, idxA);
      idxA = fb.nextIdx;
      if (fb.item) {
        picksA += 1;
        out.push({ item: res.item, team: 'A', position: out.length });
      }
    }
  }
  return out;
}

/**
 * Attribute completions (+1) and early skips (-1) back to interleaved teams A vs B.
 */
function scoreInterleavedOutcomes(impressions = [], events = []) {
  const teamBySong = new Map();
  for (const imp of impressions) {
    if (!imp || !imp.song_id || (imp.team !== 'A' && imp.team !== 'B')) continue;
    teamBySong.set(String(imp.song_id), imp.team);
  }
  const stats = {
    A: { shown: 0, completions: 0, skips: 0, netScore: 0 },
    B: { shown: 0, completions: 0, skips: 0, netScore: 0 }
  };
  for (const imp of impressions) {
    if (imp && (imp.team === 'A' || imp.team === 'B')) stats[imp.team].shown += 1;
  }
  for (const ev of events) {
    const sid = ev && ev.song_id != null ? String(ev.song_id) : '';
    const team = teamBySong.get(sid);
    if (!team) continue;
    const isComplete = ev.event_type === 'complete' || ev.ended_by === 'complete';
    const isSkip = ev.event_type === 'skip' || ev.event_type === 'dislike' || ev.ended_by === 'skip';
    if (isComplete) {
      stats[team].completions += 1;
      stats[team].netScore += 1;
    } else if (isSkip) {
      stats[team].skips += 1;
      stats[team].netScore -= 1;
    }
  }
  const winner = stats.A.netScore === stats.B.netScore
    ? 'tie'
    : (stats.B.netScore > stats.A.netScore ? 'B' : 'A');
  return { ...stats, winner };
}

module.exports = {
  interleaveLists,
  scoreInterleavedOutcomes
};
