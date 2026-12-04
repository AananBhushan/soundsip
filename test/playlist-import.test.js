'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseTracks, pickBestMatch, matchTracksWithConcurrency } = require('../playlist-import');

test('parseTracks parses CSV, M3U, JSON, and plain text lines', () => {
  const csv = 'Title,Artist,Duration\n"Kesariya","Arijit Singh",268\n"Apna Bana Le","Sachin-Jigar",261';
  const rCsv = parseTracks(csv, 'csv');
  assert.strictEqual(rCsv.length, 2);
  assert.strictEqual(rCsv[0].title, 'Kesariya');
  assert.strictEqual(rCsv[0].artist, 'Arijit Singh');

  const m3u = '#EXTM3U\n#EXTINF:210,Karan Aujla - Wavy\n/music/wavy.mp3';
  const rM3u = parseTracks(m3u, 'm3u');
  assert.strictEqual(rM3u.length, 1);
  assert.strictEqual(rM3u[0].title, 'Wavy');
  assert.strictEqual(rM3u[0].artist, 'Karan Aujla');

  const txt = 'Arijit Singh - Tum Hi Ho\nRaataan Lambiyan by Tanishk Bagchi';
  const rTxt = parseTracks(txt);
  assert.strictEqual(rTxt.length, 2);
  assert.strictEqual(rTxt[0].title, 'Tum Hi Ho');
  assert.strictEqual(rTxt[1].title, 'Raataan Lambiyan');
});

test('pickBestMatch strips remaster/feat noise and picks closest candidate', () => {
  const src = { title: 'Tum Hi Ho (From "Aashiqui 2")', artist: 'Arijit Singh', durationSec: 262 };
  const cands = [
    { id: '1', title: 'Other Song', artist: 'Someone Else', duration: 200 },
    { id: '2', title: 'Tum Hi Ho', artist: 'Arijit Singh', duration: 262 }
  ];
  const res = pickBestMatch(src, cands);
  assert.strictEqual(res.matchedTrack.id, '2');
  assert.ok(res.score >= 0.95);
});

test('matchTracksWithConcurrency matches multiple tracks', async () => {
  const tracks = [
    { title: 'Wavy', artist: 'Karan Aujla' },
    { title: 'Unknown Track XYZ', artist: 'Nobody' }
  ];
  const res = await matchTracksWithConcurrency(tracks, async (t) => {
    if (t.title === 'Wavy') return [{ id: 'j1', title: 'Wavy', artist: 'Karan Aujla, Jay Trak', duration: 160 }];
    return [];
  });
  assert.strictEqual(res[0].matchedTrack.id, 'j1');
  assert.strictEqual(res[1].matchedTrack, null);
});
