'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { classifyEvent, positiveStrength } = require('../feedback');

const ev = (event_type, listened_ms, duration_ms = 200000, extra = {}) => ({ event_type, listened_ms, duration_ms, ...extra });

test('tap skips carry no song-level weight but are flagged', () => {
  for (const l of [0, 1200, 4900]) {
    const c = classifyEvent(ev('skip', l));
    assert.strictEqual(c.weight, 0); assert.strictEqual(c.tap, true);
  }
  assert.strictEqual(classifyEvent(ev('skip', 9000, 200000)).tap, true); // 4.5% of a 200 s song
});

test('skip penalty shrinks the more of the song was heard', () => {
  const w = (l) => classifyEvent(ev('skip', l)).weight;
  assert.ok(w(12000) < w(30000) && w(30000) < w(55000));   // 6% < 15% < 27.5%
  assert.ok(w(12000) >= -1 && w(55000) <= -0.35);
  assert.strictEqual(w(100000), -0.15);                    // 50%
  assert.strictEqual(w(170000), 0);                        // 85%
});

test('skip without duration falls back to a moderate penalty once > 5 s', () => {
  assert.strictEqual(classifyEvent({ event_type: 'skip', listened_ms: 8000, duration_ms: 0 }).weight, -0.4);
});

test('positives and dislike keep their previous magnitudes', () => {
  assert.strictEqual(classifyEvent(ev('complete', 160000)).weight, 1.4);
  assert.strictEqual(classifyEvent(ev('repeat', 0)).weight, 1.2);
  assert.strictEqual(classifyEvent(ev('download', 0)).weight, 1.6);
  assert.strictEqual(classifyEvent(ev('queue', 0)).weight, 0.85);
  assert.strictEqual(classifyEvent(ev('dislike', 0)).weight, -1.8);
});

test('legacy play (no ended_by) is a mild positive stream, as before', () => {
  const c = classifyEvent(ev('play', 25000));
  assert.ok(c.weight > 0.4 && c.weight < 0.5);
  assert.strictEqual(classifyEvent({ event_type: 'play', listened_ms: 0, duration_ms: 0 }).weight.toFixed(3), '0.507');
});

test('finalised plays: early leave is negative, finished is not double counted', () => {
  assert.strictEqual(classifyEvent(ev('play', 30000, 200000, { ended_by: 'skip' })).weight, -0.5);
  assert.strictEqual(classifyEvent(ev('play', 90000, 200000, { ended_by: 'next' })).weight, -0.25);
  assert.strictEqual(classifyEvent(ev('play', 170000, 200000, { ended_by: 'stop' })).weight, 0.2);
  assert.strictEqual(classifyEvent(ev('play', 190000, 200000, { ended_by: 'complete' })).weight, 0);
});

test('weights are finite for odd input', () => {
  for (const e of [{}, { event_type: 'skip' }, { event_type: 'play', listened_ms: 'x', duration_ms: null }, { event_type: 'zzz' }]) {
    assert.ok(Number.isFinite(classifyEvent(e).weight));
  }
});

test('session positivity', () => {
  assert.strictEqual(positiveStrength(ev('complete', 1)), 1);
  assert.strictEqual(positiveStrength(ev('play', 25000)), 0.55);
  assert.strictEqual(positiveStrength(ev('play', 30000, 200000, { ended_by: 'skip' })), 0);
  assert.strictEqual(positiveStrength(ev('skip', 1000)), 0);
});
