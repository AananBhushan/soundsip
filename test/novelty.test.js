'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { ImpressionStore, freshnessOrder, composeRails } = require('../novelty');
const song = (id) => ({ id: String(id), title: 't' + id });
const ids = (a) => a.map((s) => s.id);

test('freshness: songs shown twice+ move behind unseen ones, order otherwise kept', () => {
  const st = new ImpressionStore(); const now = Date.now();
  st.record('u', ['2', '4'], now - 1000); st.record('u', ['2', '4'], now - 500);
  assert.deepStrictEqual(ids(freshnessOrder([1, 2, 3, 4, 5].map(song), st, 'u', { now })), ['1', '3', '5', '2', '4']);
});

test('freshness: shown once recently is stale; impressions older than the window expire', () => {
  const st = new ImpressionStore(); const now = Date.now();
  st.record('u', ['1'], now - 100);
  st.record('u', ['2', '2'], now - 3 * 24 * 3600 * 1000);
  assert.deepStrictEqual(ids(freshnessOrder([1, 2].map(song), st, 'u', { now })), ['2', '1']);
  assert.deepStrictEqual(ids(freshnessOrder([1, 2].map(song), st, 'u', { now, staleAfter: 2 })), ['1', '2']);
});

test('guests / no store: unchanged', () => {
  const l = [1, 2, 3].map(song);
  assert.strictEqual(freshnessOrder(l, null, null), l);
});

test('composeRails: each song in only one rail, rails capped, tiny rails dropped', () => {
  const rails = [
    { id: 'made', items: [1, 2, 3, 4, 5, 6].map(song) },
    { id: 'because', items: [2, 3, 7, 8, 9].map(song) },
    { id: 'listeners', items: [1, 2, 3].map(song) },
    { id: 'trending', items: [1, 4, 9, 10, 11, 12, 13].map(song) }
  ];
  const out = composeRails(rails, null, null, { caps: { made: 4, trending: 3 }, minItems: 3 });
  assert.deepStrictEqual(out.map((r) => r.id), ['made', 'because', 'trending']); // listeners emptied -> dropped
  assert.deepStrictEqual(ids(out[0].items), ['1', '2', '3', '4']);
  assert.deepStrictEqual(ids(out[1].items), ['7', '8', '9']);
  assert.deepStrictEqual(ids(out[2].items), ['10', '11', '12']);
  const all = out.flatMap((r) => ids(r.items)); assert.strictEqual(new Set(all).size, all.length);
});

test('repeated opens rotate the feed instead of repeating it', () => {
  const st = new ImpressionStore(); const base = Date.now();
  const mk = () => [{ id: 'trending', items: Array.from({ length: 40 }, (_, i) => song(i + 1)) }];
  const seen = [];
  for (let k = 0; k < 4; k++) {
    const out = composeRails(mk(), st, 'u', { caps: { trending: 10 }, now: base + k * 1000 });
    seen.push(ids(out[0].items));
  }
  assert.deepStrictEqual(seen[0], ['1','2','3','4','5','6','7','8','9','10']);
  // the 8 visible songs of each open are shown once -> stale -> every following open shows new ones
  for (let k = 1; k < 4; k++) {
    const prev = new Set(seen[k - 1].slice(0, 8));
    for (const id of seen[k].slice(0, 8)) assert.ok(!prev.has(id), 'song ' + id + ' repeated in open ' + (k + 1));
  }
  assert.strictEqual(new Set(seen.flatMap((l) => l.slice(0, 8))).size, 32); // 4 opens x 8 distinct songs
});

test('impression store is bounded', () => {
  const st = new ImpressionStore({ maxPerUser: 50, maxUsers: 3 });
  st.record('u', Array.from({ length: 200 }, (_, i) => i));
  assert.ok(st.users.get('u').size <= 50);
  for (const u of ['a', 'b', 'c', 'd']) st.record(u, ['x']);
  assert.ok(st.users.size <= 3);
});

test('recommend(): recently played songs are excluded when enough fresh candidates exist', () => {
  const { recommend } = require('../hybrid-recommender');
  const mk = (i) => ({ id: 's' + i, title: 'Song ' + i, artist: 'Artist ' + (i % 5), album: 'Alb' + (i % 7), language: 'Hindi', genre: 'Pop', year: 2020 + (i % 5), playCount: 1000 + i });
  const songs = Array.from({ length: 80 }, (_, i) => mk(i));
  const seeds = songs.slice(0, 5).map((s, i) => ({ ...s, weight: 1 - i * 0.1 }));
  const played = songs.slice(5, 30).map((s) => s.id);
  const out = recommend(seeds, songs, { limit: 10, recentlyPlayedIds: played }).map((o) => o.song.id);
  assert.strictEqual(out.filter((id) => played.includes(id)).length, 0);
  assert.ok(out.length >= 8);
});
