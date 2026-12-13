'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseSearchIntent, smoothedCtrScore, rankSearchSongs, pickTopResult, expandMoodQuery, resolveArtistAlias } = require('../search-utils');

test('parseSearchIntent detects artist, album, language, and year queries accurately', () => {
  const i1 = parseSearchIntent('songs by Arijit Singh');
  assert.strictEqual(i1.intent, 'artist');
  assert.strictEqual(i1.artistTarget, 'arijit singh');

  const i2 = parseSearchIntent('Karan Aujla songs');
  assert.strictEqual(i2.intent, 'artist');
  assert.strictEqual(i2.artistTarget, 'karan aujla');

  const i3 = parseSearchIntent('album Aashiqui 2');
  assert.strictEqual(i3.intent, 'album');
  assert.strictEqual(i3.albumTarget, 'aashiqui 2');

  const i4 = parseSearchIntent('90s');
  assert.strictEqual(i4.intent, 'year');
  assert.strictEqual(i4.yearMin, 1990);
  assert.strictEqual(i4.yearMax, 1999);

  const i5 = parseSearchIntent('2023 punjabi');
  assert.strictEqual(i5.intent, 'language');
  assert.deepStrictEqual(i5.languages, ['punjabi']);
  assert.strictEqual(i5.yearMin, 2023);

  const i6 = parseSearchIntent('Diljit Dosanjh', { artists: [{ title: 'Diljit Dosanjh' }] });
  assert.strictEqual(i6.intent, 'artist');
});

test('smoothedCtrScore boosts consistently clicked/completed results without overfitting 1-impression flukes', () => {
  const flukeScore = smoothedCtrScore('s1', {
    byQuery: new Map([['s1', { shown: 1, clicked: 1, completed: 0 }]]),
    bySong: new Map()
  });
  const provenScore = smoothedCtrScore('s2', {
    byQuery: new Map([['s2', { shown: 50, clicked: 22, completed: 16 }]]),
    bySong: new Map([['s2', { shown: 80, clicked: 35, completed: 24 }]])
  });
  const ignoredScore = smoothedCtrScore('s3', {
    byQuery: new Map([['s3', { shown: 40, clicked: 0, completed: 0 }]]),
    bySong: new Map()
  });

  assert.ok(provenScore > flukeScore, 'Proven high-CTR track must outrank 1/1 fluke');
  assert.ok(ignoredScore < 0, 'High-impression zero-click track must be slightly penalized');
});

test('rankSearchSongs & pickTopResult prioritize DB artist songs when intent is artist', () => {
  const songs = [
    { id: 'cover', title: 'Arijit Singh Mashup Cover', artist: 'DJ Cover', album: 'Mixes', file: 'https://x/c.mp3', playCount: 90000 },
    { id: 'real', title: 'Satranga', artist: 'Arijit Singh', album: 'Animal', file: 'https://x/r.mp3', playCount: 60000 }
  ];
  const intent = parseSearchIntent('songs by Arijit Singh');
  const ranked = rankSearchSongs(songs, 'songs by Arijit Singh', null, 10, null, intent);
  assert.strictEqual(ranked[0].id, 'real');

  const top = pickTopResult('songs by Arijit Singh', ranked, [{ type: 'artist', id: 'art1', title: 'Arijit Singh', subtitle: 'Artist' }], [], [], intent);
  assert.strictEqual(top.type, 'artist');
});

test('resolveArtistAlias and Hinglish expandMoodQuery normalize common Indian queries', () => {
  assert.strictEqual(resolveArtistAlias('ar rehman'), 'a.r. rahman');
  assert.strictEqual(resolveArtistAlias('Sidhu'), 'sidhu moose wala');
  assert.strictEqual(resolveArtistAlias('unknown random song'), null);

  const sad = expandMoodQuery('udaas');
  assert.strictEqual(sad.isMood, true);
  assert.ok(sad.expanded.includes('sad'));

  const chill = expandMoodQuery('sukoon');
  assert.strictEqual(chill.isMood, true);
});
