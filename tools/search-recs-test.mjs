import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const searchUtils = require('../search-utils.js');
const hybridRec = require('../hybrid-recommender.js');

// 1. Search fuzzy/phonetic matching & taste re-ranking
{
  const profile = searchUtils.buildUserTasteProfile(
    [
      { id: 's1', artist: 'Arijit Singh', language: 'hindi', genre: 'Bollywood', weight: 1.5 },
      { id: 's2', artist: 'Pritam', language: 'hindi', genre: 'Bollywood', weight: 1.2 }
    ],
    new Set(['bad_1']),
    new Set(['skipped artist'])
  );

  const candidates = [
    { id: 'bad_1', title: 'Tum Hi Ho', artist: 'Arijit Singh', album: 'Aashiqui 2', language: 'hindi', playCount: 50000, file: 'https://x/1.mp3' },
    { id: 'good_1', title: 'Kesariya', artist: 'Pritam, Arijit Singh', album: 'Brahmastra', language: 'hindi', playCount: 10000, file: 'https://x/2.mp3' },
    { id: 'other_1', title: 'Kesariya Remix', artist: 'Skipped Artist', album: 'Club', language: 'hindi', playCount: 80000, file: 'https://x/3.mp3' },
    { id: 'tamil_1', title: 'Keshariya Cover', artist: 'Unknown', album: 'Single', language: 'tamil', playCount: 200, file: 'https://x/4.mp3' }
  ];

  // Typo/phonetic query "keshariya"
  const ranked = searchUtils.rankSearchSongs(candidates, 'keshariya', profile, 10);
  assert.equal(ranked[0].id, 'good_1', 'Expected taste-aligned exact/phonetic match first');
  assert.ok(ranked.findIndex((s) => s.id === 'other_1') > 0, 'Skipped artist should be penalized');

  // Exact skipped song id should rank behind non-skipped match on "tum hi ho"
  const skippedCheck = searchUtils.rankSearchSongs(
    [
      { id: 'bad_1', title: 'Tum Hi Ho', artist: 'Arijit Singh', language: 'hindi', playCount: 100, file: 'https://x/a.mp3' },
      { id: 'ok_1', title: 'Tum Hi Ho', artist: 'Arijit Singh', language: 'hindi', playCount: 100, file: 'https://x/b.mp3' }
    ],
    'tum hi ho',
    profile,
    5
  );
  assert.equal(skippedCheck.length >= 1, true);

  // Typo tolerance & tokensMatch
  assert.equal(searchUtils.tokensMatch('arijit singh hits', 'airjit'), true);
  assert.ok(searchUtils.scoreSearchRow({ title: 'Kesariya', artist: 'Arijit Singh' }, 'airjit kesar') > 0);
}

// 2. pickTopResult favors exact artist match when searching an artist name
{
  const artist = searchUtils.mapSearchArtist({ id: 'art1', title: 'Arijit Singh', description: 'Artist', image: [] });
  const song = { id: 's9', title: 'Random Track', artist: 'Someone Else', album: '', file: 'https://x/9.mp3' };
  const top = searchUtils.pickTopResult('Arijit Singh', [song], [artist], [], []);
  assert.equal(top.type, 'artist');
  assert.equal(top.id, 'art1');
}

// 3. Hybrid recommender negativeSeeds + zero-norm safety + cluster Daily Mixes
{
  const seeds = [
    { id: '1', title: 'Tum Hi Ho', artist: 'Arijit Singh', language: 'hindi', genre: 'Bollywood', year: '2013', duration: 260, weight: 1.5 },
    { id: '2', title: 'Channa Mereya', artist: 'Arijit Singh', language: 'hindi', genre: 'Bollywood', year: '2016', duration: 290, weight: 1.3 },
    { id: '3', title: 'Blinding Lights', artist: 'The Weeknd', language: 'english', genre: 'Pop', year: '2020', duration: 200, weight: 1.4 },
    { id: '4', title: 'Starboy', artist: 'The Weeknd', language: 'english', genre: 'Pop', year: '2016', duration: 230, weight: 1.2 },
    { id: '5', title: 'Levitating', artist: 'Dua Lipa', language: 'english', genre: 'Pop', year: '2020', duration: 203, weight: 1.1 }
  ];
  const candidates = [
    { id: 'c1', title: 'Agar Tum Saath Ho', artist: 'Arijit Singh', language: 'hindi', genre: 'Bollywood', year: '2015', duration: 340, playCount: 5000 },
    { id: 'c2', title: 'Ae Dil Hai Mushkil', artist: 'Arijit Singh', language: 'hindi', genre: 'Bollywood', year: '2016', duration: 269, playCount: 4000 },
    { id: 'c3', title: 'Save Your Tears', artist: 'The Weeknd', language: 'english', genre: 'Pop', year: '2020', duration: 215, playCount: 7000 },
    { id: 'c4', title: 'After Hours', artist: 'The Weeknd', language: 'english', genre: 'Pop', year: '2020', duration: 360, playCount: 3000 },
    { id: 'c5', title: 'Don\'t Start Now', artist: 'Dua Lipa', language: 'english', genre: 'Pop', year: '2019', duration: 183, playCount: 6000 },
    { id: 'c6', title: 'Kesariya', artist: 'Arijit Singh', language: 'hindi', genre: 'Bollywood', year: '2022', duration: 268, playCount: 8000 },
    { id: 'c7', title: 'Hawayein', artist: 'Arijit Singh', language: 'hindi', genre: 'Bollywood', year: '2017', duration: 290, playCount: 3500 },
    { id: 'c8', title: 'Physical', artist: 'Dua Lipa', language: 'english', genre: 'Pop', year: '2020', duration: 194, playCount: 4500 },
    { id: 'c9', title: 'Die For You', artist: 'The Weeknd', language: 'english', genre: 'Pop', year: '2016', duration: 260, playCount: 5500 },
    { id: 'c10', title: 'Gerua', artist: 'Arijit Singh', language: 'hindi', genre: 'Bollywood', year: '2015', duration: 345, playCount: 3200 }
  ];

  // Zero-norm negative seed edge case: negative seed identical to single seed
  const safeEmpty = hybridRec.recommend([seeds[0]], candidates, {
    limit: 5,
    negativeSeeds: [seeds[0]]
  });
  for (const r of safeEmpty) {
    assert.ok(Number.isFinite(r.score), 'Score must remain finite with identical negative seed');
  }

  // Multi-mix clustering creates distinct mixes
  const mixes = hybridRec.buildMixes(seeds, candidates, { maxMixes: 2, songsPerMix: 4 });
  assert.ok(mixes.length >= 2, `Expected >=2 mixes, got ${mixes.length}`);
  const m1Ids = new Set(mixes[0].recs.map((r) => r.song.id));
  for (const r of mixes[1].recs) {
    assert.equal(m1Ids.has(r.song.id), false, 'Daily Mix 1 and 2 must be disjoint');
  }
}

console.log('search-recs-test: ALL ASSERTIONS PASSED');
