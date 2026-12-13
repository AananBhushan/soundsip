'use strict';
const test = require('node:test');
const assert = require('node:assert');
const hybridRec = require('../hybrid-recommender');

function unitVec(dim, axisWeights) {
  const v = new Float32Array(dim);
  for (const [idx, val] of axisWeights) v[idx] = val;
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < dim; i++) v[i] /= norm;
  return v;
}

test('vecArrayDot handles unit, scaled, mismatched, and empty dense vectors', () => {
  const a = unitVec(8, [[0, 3], [1, 4]]);
  const b = unitVec(8, [[0, 6], [1, 8]]);
  const ortho = unitVec(8, [[2, 1]]);
  assert.ok(Math.abs(hybridRec.vecArrayDot(a, b) - 1) < 1e-6);
  assert.ok(Math.abs(hybridRec.vecArrayDot(a, ortho)) < 1e-6);
  assert.strictEqual(hybridRec.vecArrayDot(a, [1, 2]), 0);
  assert.strictEqual(hybridRec.vecArrayDot(null, b), 0);
});

test('buildAudioCentroid deduplicates identical seed vectors and pushes away negative seeds', () => {
  const audioMap = new Map([
    ['s1', unitVec(16, [[0, 1]])],
    ['s1_dup', unitVec(16, [[0, 1]])], // exact duplicate vector must not double-count
    ['s2', unitVec(16, [[1, 1]])],
    ['neg', unitVec(16, [[1, 1]])]
  ]);
  const seeds = [{ id: 's1', weight: 1.0 }, { id: 's1_dup', weight: 1.0 }, { id: 's2', weight: 1.0 }];
  const centroid = hybridRec.buildAudioCentroid(seeds, audioMap, [{ id: 'neg' }], false);
  assert.ok(centroid);
  // Axis 0 should exceed Axis 1 because s1_dup is deduped and 'neg' subtracts 0.25 along axis 1
  assert.ok(centroid[0] > centroid[1], `expected axis 0 (${centroid[0]}) > axis 1 (${centroid[1]})`);
});

test('recommend blends audioVectors across languages and suppresses non-canonical copies', () => {
  const seed = {
    id: 'hindi_seed',
    title: 'Kesariya',
    artist: 'Arijit Singh',
    language: 'hindi',
    genre: 'romantic',
    playCount: 500000,
    file: 'https://example.com/1.mp3'
  };
  const crossLangSonicMatch = {
    id: 'telugu_sonic',
    title: 'Kumkumala',
    artist: 'Sid Sriram',
    language: 'telugu',
    genre: 'melody',
    playCount: 400000,
    file: 'https://example.com/2.mp3'
  };
  const dupeCopy = {
    id: 'dupe_copy',
    title: 'Kumkumala (Version 2)',
    artist: 'Sid Sriram',
    language: 'telugu',
    genre: 'melody',
    playCount: 999999,
    is_canonical: false,
    file: 'https://example.com/dupe.mp3'
  };
  const metaMatchWrongSound = {
    id: 'hindi_loud_edm',
    title: 'Club Bangers',
    artist: 'Arijit Singh',
    language: 'hindi',
    genre: 'romantic',
    playCount: 450000,
    file: 'https://example.com/3.mp3'
  };

  const audioVectors = new Map([
    ['hindi_seed', unitVec(16, [[0, 1], [1, 0.2]])],
    ['telugu_sonic', unitVec(16, [[0, 0.99], [1, 0.21]])],
    ['dupe_copy', unitVec(16, [[0, 0.99], [1, 0.21]])],
    ['hindi_loud_edm', unitVec(16, [[7, 1]])]
  ]);

  const similarRecs = hybridRec.recommend([seed], [crossLangSonicMatch, dupeCopy, metaMatchWrongSound], {
    limit: 5,
    audioVectors,
    audioWeight: 0.65,
    diversity: 0.80
  });

  assert.strictEqual(similarRecs[0].song.id, 'telugu_sonic');
  assert.ok(!similarRecs.some((r) => r.song.id === 'dupe_copy'), 'non-canonical track must be excluded');
  assert.strictEqual(similarRecs[0].why, 'Sonically similar sound');
});

test('MMR diversity uses blended sonic redundancy to avoid monotonous back-to-back tracks', () => {
  const seed = { id: 'seed', title: 'Base Track', artist: 'Artist X', language: 'hindi', playCount: 1000 };
  const cTop = { id: 'cTop', title: 'Top Pick', artist: 'Artist A', language: 'hindi', playCount: 1200 };
  const cCloneAudio = { id: 'cClone', title: 'Clone Sound', artist: 'Artist B', language: 'hindi', playCount: 1150 };
  const cFreshAudio = { id: 'cFresh', title: 'Fresh Sound', artist: 'Artist C', language: 'hindi', playCount: 1140 };

  const audioVectors = new Map([
    ['seed', unitVec(16, [[0, 0.7], [1, 0.7]])],
    ['cTop', unitVec(16, [[0, 0.8], [1, 0.6]])],
    ['cClone', unitVec(16, [[0, 0.8], [1, 0.6]])], // identical audio vector to cTop (redundancy = 1.0)
    ['cFresh', unitVec(16, [[2, 0.7], [3, 0.7]])]  // orthogonal to cTop, slight diff on audioSim
  ]);

  // cClone has slightly lower metadata sim? Actually give cClone & cFresh nearly identical scores
  const recs = hybridRec.recommend([seed], [cTop, cCloneAudio, cFreshAudio], {
    limit: 3,
    audioVectors,
    audioWeight: 0.05,
    diversity: 0.55
  });

  assert.strictEqual(recs[0].song.id, 'cTop');
  // Because diversity penalizes cClone's identical sonic vector, cFresh should outrank cClone at pos 1
  assert.strictEqual(recs[1].song.id, 'cFresh');
});

test('smoothUpNextSequence transitions smoothly in audio space without losing top relevance', () => {
  const audioVectors = new Map([
    ['seed', unitVec(16, [[0, 1]])],
    ['near1', unitVec(16, [[0, 0.98], [1, 0.2]])],
    ['far', unitVec(16, [[5, 1]])],
    ['near2', unitVec(16, [[0, 0.95], [1, 0.3]])]
  ]);
  const recs = [
    { song: { id: 'far' }, score: 0.90 },
    { song: { id: 'near1' }, score: 0.89 },
    { song: { id: 'near2' }, score: 0.85 }
  ];
  const smoothed = hybridRec.smoothUpNextSequence(recs, audioVectors, 'seed');
  assert.strictEqual(smoothed[0].song.id, 'near1');
  assert.strictEqual(smoothed[1].song.id, 'near2');
  assert.strictEqual(smoothed[2].song.id, 'far');
});
