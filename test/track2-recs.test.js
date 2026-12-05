'use strict';
const test = require('node:test');
const assert = require('node:assert');
const hybridRec = require('../hybrid-recommender');
const { rankSearchSongs } = require('../search-utils');

test('canonicalKeyOf strips (From ...)/(feat ...) noise and excludes duplicate copies of played songs', () => {
  const seed = { id: 's1', title: 'Tum Hi Ho', artist: 'Arijit Singh', album: 'Aashiqui 2', language: 'Hindi', year: '2013', playCount: 90000 };
  const played = { id: 'p1', title: 'Kesariya (From "Brahmastra")', artist: 'Pritam, Arijit Singh', album: 'Brahmastra', language: 'Hindi', playCount: 80000 };
  const duplicateCopy = { id: 'p2', title: 'Kesariya', artist: 'Pritam', album: 'Hits 2022', language: 'Hindi', playCount: 50000 };
  const nonCanonical = { id: 'nc1', title: 'Channa Mereya', artist: 'Arijit Singh', album: 'ADHM', language: 'Hindi', playCount: 70000, is_canonical: false };
  const canonicalOther = { id: 'c2', title: 'Agar Tum Saath Ho', artist: 'Arijit Singh', album: 'Tamasha', language: 'Hindi', playCount: 75000 };

  assert.strictEqual(hybridRec.canonicalKeyOf(played), 'kesariya::pritam');
  assert.strictEqual(hybridRec.canonicalKeyOf(duplicateCopy), 'kesariya::pritam');

  const recs = hybridRec.recommend([seed], [duplicateCopy, nonCanonical, canonicalOther], {
    limit: 10,
    recentlyPlayedIds: [played.id],
    recentlyPlayedSongs: [played]
  });
  const ids = recs.map((r) => r.song.id);
  assert.ok(!ids.includes('p2'), 'duplicate copy of played song must be excluded');
  assert.ok(!ids.includes('nc1'), 'non-canonical copy must be excluded');
  assert.ok(ids.includes('c2'), 'canonical distinct song stays recommended');
});

test('buildTasteClusters separates multilingual seeds into multiple centroids and subtracts dislikes', () => {
  const seeds = [
    { id: 'h1', title: 'Kesariya', artist: 'Arijit Singh', language: 'Hindi', genre: 'Bollywood', weight: 2.0 },
    { id: 'h2', title: 'Channa Mereya', artist: 'Arijit Singh', language: 'Hindi', genre: 'Bollywood', weight: 1.5 },
    { id: 'p1', title: 'Wavy', artist: 'Karan Aujla', language: 'Punjabi', genre: 'Punjabi', weight: 1.8 },
    { id: 'p2', title: 'Softly', artist: 'Karan Aujla', language: 'Punjabi', genre: 'Punjabi', weight: 1.4 }
  ];
  const neg = [{ id: 'n1', title: 'Metal Screams', artist: 'Noise', language: 'English', genre: 'Metal', weight: 2.0 }];
  const clusters = hybridRec.buildTasteClusters(seeds, neg, 3);
  assert.strictEqual(clusters.length, 2);
  assert.deepStrictEqual(clusters.map((c) => c.language).sort(), ['hindi', 'punjabi']);
  assert.strictEqual(clusters[0].centroid.length, 64);
});

test('rankSearchSongs collapses (From ...) canonical duplicates and skips is_canonical=false rows', () => {
  const rows = [
    { id: 'nc', title: 'Tum Hi Ho', artist: 'Arijit Singh', file: 'https://x/nc.mp3', playCount: 999999, is_canonical: false },
    { id: 'a', title: 'Tum Hi Ho (From "Aashiqui 2")', artist: 'Arijit Singh', file: 'https://x/a.mp3', playCount: 800000 },
    { id: 'b', title: 'Tum Hi Ho', artist: 'Arijit Singh', file: 'https://x/b.mp3', playCount: 10000 }
  ];
  const ranked = rankSearchSongs(rows, 'tum hi ho');
  assert.strictEqual(ranked.length, 1);
  assert.strictEqual(ranked[0].id, 'a');
});
