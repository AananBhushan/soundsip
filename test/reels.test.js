const test = require('node:test');
const assert = require('node:assert/strict');
const hybridRec = require('../hybrid-recommender');
const { ImpressionStore } = require('../novelty');

test('hybridRec.recommend accepts a Set for recentlyPlayedIds without throwing', () => {
  const seeds = [
    { id: 's1', title: 'Song One', artist: 'Artist A', language: 'hindi', genre: 'pop', weight: 1 }
  ];
  const candidates = [
    { id: 's2', title: 'Song Two', artist: 'Artist A', language: 'hindi', genre: 'pop', file: 'https://x/2.mp3' },
    { id: 's3', title: 'Song Three', artist: 'Artist B', language: 'hindi', genre: 'pop', file: 'https://x/3.mp3' }
  ];
  const seenSet = new Set(['s1']);
  const recs = hybridRec.recommend(seeds, candidates, {
    limit: 5,
    recentlyPlayedIds: seenSet,
    negativeSeeds: []
  });
  assert.ok(Array.isArray(recs));
  assert.ok(recs.length >= 1);
  assert.ok(recs.every((r) => r.song && r.song.id !== 's1'));
});

test('ImpressionStore.getRecentIds returns active recorded song IDs for a user', () => {
  const store = new ImpressionStore({ ttlMs: 60_000 });
  const now = 1_000_000;
  store.record('u1', ['a', 'b'], now);
  store.record('u1', ['c'], now + 1000);
  const recent = store.getRecentIds('u1', now + 2000);
  assert.deepEqual(recent.sort(), ['a', 'b', 'c']);
  assert.deepEqual(store.getRecentIds('u1', now + 100_000), []);
});
