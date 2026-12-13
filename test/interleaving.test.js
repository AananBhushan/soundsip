'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { interleaveLists, scoreInterleavedOutcomes } = require('../interleaving');

test('interleaveLists balances teams A and B without duplicate songs', () => {
  const listA = [
    { id: 's1', title: 'Song 1', artist: 'A' },
    { id: 's2', title: 'Song 2', artist: 'A' },
    { id: 's3', title: 'Song 3', artist: 'A' },
    { id: 's4', title: 'Song 4', artist: 'A' }
  ];
  const listB = [
    { id: 's2', title: 'Song 2', artist: 'A' }, // overlap
    { id: 's5', title: 'Song 5', artist: 'B' },
    { id: 's6', title: 'Song 6', artist: 'B' },
    { id: 's7', title: 'Song 7', artist: 'B' }
  ];

  const merged = interleaveLists(listA, listB, { limit: 6, seed: 42 });
  assert.strictEqual(merged.length, 6);
  const ids = merged.map((x) => x.item.id);
  assert.strictEqual(new Set(ids).size, 6);
  const countA = merged.filter((x) => x.team === 'A').length;
  const countB = merged.filter((x) => x.team === 'B').length;
  assert.strictEqual(countA, 3);
  assert.strictEqual(countB, 3);
});

test('scoreInterleavedOutcomes attributes completions and skips to winning team', () => {
  const impressions = [
    { song_id: 's1', team: 'A' },
    { song_id: 's2', team: 'B' },
    { song_id: 's3', team: 'A' },
    { song_id: 's4', team: 'B' }
  ];
  const events = [
    { song_id: 's1', ended_by: 'skip' },
    { song_id: 's2', ended_by: 'complete' },
    { song_id: 's4', event_type: 'complete' }
  ];
  const res = scoreInterleavedOutcomes(impressions, events);
  assert.strictEqual(res.A.skips, 1);
  assert.strictEqual(res.A.netScore, -1);
  assert.strictEqual(res.B.completions, 2);
  assert.strictEqual(res.B.netScore, 2);
  assert.strictEqual(res.winner, 'B');
});
