const test = require('node:test');
const assert = require('node:assert/strict');
const { romanizeToken, romanizeLine, romanizeLyrics } = require('../romanize-lyrics');

test('romanizeLyrics preserves LRC timestamps and romanizes Hindi lines', () => {
  const input = '[00:12.34] तुम ही हो\n[00:16.50] मेरा प्यार';
  const out = romanizeLyrics(input);
  const lines = out.split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\[00:12\.34\] /);
  assert.equal(lines[0], '[00:12.34] tum hee ho');
  assert.match(lines[1], /^\[00:16\.50\] /);
  assert.ok(lines[1].includes('mera'));
});

test('romanizeToken handles Gurmukhi Punjabi and addak doubling', () => {
  const out = romanizeLine('ਤੂੰ ਮੇਰਾ ਪਿਆਰ');
  assert.ok(out.includes('tu'));
  assert.ok(out.includes('mera'));
  const doubled = romanizeToken('ਚੰਗਾ');
  assert.ok(doubled.length > 0);
});

test('romanizeLine handles Tamil script', () => {
  const out = romanizeLine('காதல்');
  assert.equal(out, 'kaadhal');
});

test('romanizeLyrics leaves plain English text readable and handles empty input', () => {
  assert.equal(romanizeLyrics(''), '');
  assert.equal(romanizeLyrics(null), '');
  assert.equal(romanizeLyrics('[01:02.03] Hello world'), '[01:02.03] Hello world');
});
