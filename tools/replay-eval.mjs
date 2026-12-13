#!/usr/bin/env node
'use strict';
/*
  SoundSip — Real-Pipeline Offline Replay Evaluation (Track 1: Foundations)

  Usage:
    node tools/replay-eval.mjs                   # queries live Supabase via Backend/.env
    node tools/replay-eval.mjs --save-baseline   # writes metrics to tools/eval-baseline.json
    node tools/replay-eval.mjs --file dump.json  # offline mode
    node tools/replay-eval.mjs --compare         # compares current metrics vs tools/eval-baseline.json

  Method:
    For each user with enough chronological playback history, holds out the most recent 20%
    of their events, rebuilds taste seeds + negative seeds strictly from earlier history using
    `feedback.js`, runs `hybrid-recommender.recommend(...)` + `novelty.composeRails(...)` over
    the real catalog, and scores:
      - Hit Rate @10 / @20 on later completions
      - Recall @10 / @20 on later completions
      - Later-Skipped Rate @10 / @20 (recs the user later skipped/abandoned)
      - Repeat Rate between consecutive builds (Build 1 -> Build 2 overlap)
      - Artist Diversity @10 / @20 (unique primary artists / K)
      - Language Diversity @10 / @20 (unique languages / K)
*/

import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const hybridRec = require('../hybrid-recommender.js');
const feedback = require('../feedback.js');
const { ImpressionStore, composeRails } = require('../novelty.js');

const args = process.argv.slice(2);
const hasFlag = (f) => args.includes(f);
const getOpt = (f) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : null;
};

function loadEnv(envPath) {
  if (!existsSync(envPath)) return {};
  return Object.fromEntries(
    readFileSync(envPath, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l && !l.startsWith('#') && l.includes('='))
      .map((l) => {
        const idx = l.indexOf('=');
        return [l.slice(0, idx).trim(), l.slice(idx + 1).trim()];
      })
  );
}

async function fetchAllPaginated(baseUrl, apiKey, path, pageSize = 1000, maxRows = 10000) {
  const out = [];
  for (let offset = 0; offset < maxRows; offset += pageSize) {
    const sep = path.includes('?') ? '&' : '?';
    const url = `${baseUrl}/rest/v1/${path}${sep}limit=${pageSize}&offset=${offset}`;
    const res = await fetch(url, {
      headers: { apikey: apiKey, Authorization: `Bearer ${apiKey}` }
    });
    if (!res.ok) throw new Error(`Supabase ${res.status} on ${path}: ${(await res.text()).slice(0, 200)}`);
    const chunk = await res.json();
    if (!Array.isArray(chunk) || !chunk.length) break;
    out.push(...chunk);
    if (chunk.length < pageSize) break;
  }
  return out;
}

function catalogRowToSong(r) {
  const p = r.payload && typeof r.payload === 'object' ? r.payload : r;
  return {
    id: String(r.song_id || p.id || ''),
    title: p.title || r.title || 'Untitled',
    artist: p.artist || r.artist || '',
    album: p.album || r.album || '',
    language: p.language || r.language || '',
    genre: p.genre || r.genre || '',
    year: p.year || r.year || '',
    duration: Number(p.duration ?? r.duration) || 0,
    playCount: Number(p.playCount ?? p.play_count ?? r.play_count) || 0,
    canonicalKey: r.canonical_key || p.canonical_key || null,
    isJioSaavn: true
  };
}

function normalizePrimaryArtist(song) {
  return String((song && song.artist) || '')
    .split(/,|&|feat\.?|ft\.?/i)[0]
    .trim()
    .toLowerCase();
}

function normalizeLang(song) {
  return String((song && song.language) || '').trim().toLowerCase();
}

async function loadDataset() {
  const dumpFile = getOpt('--file');
  if (dumpFile && existsSync(dumpFile)) {
    return JSON.parse(readFileSync(dumpFile, 'utf8'));
  }

  const env = { ...loadEnv(join(__dirname, '..', '.env')), ...process.env };
  const baseUrl = String(env.SUPABASE_URL || '').replace(/\/+$/, '');
  const apiKey = env.SUPABASE_SERVICE_KEY || '';
  if (!baseUrl || !apiKey) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_KEY missing (check Backend/.env or pass --file dump.json)');
  }

  const [events, favorites, catalogRows] = await Promise.all([
    fetchAllPaginated(
      baseUrl,
      apiKey,
      'playback_events?select=id,user_id,song_id,song_type,event_type,ended_by,listened_ms,duration_ms,query,source,position,created_at&order=created_at.asc',
      1000,
      20000
    ),
    fetchAllPaginated(
      baseUrl,
      apiKey,
      'favorites?select=user_id,song_id,song_type,song_snapshot,created_at',
      1000,
      5000
    ).catch(() => []),
    fetchAllPaginated(
      baseUrl,
      apiKey,
      'jiosaavn_catalog_cache?select=song_id,title,artist,album,language,genre,year,duration,play_count,canonical_key,payload&order=play_count.desc.nullslast',
      1000,
      4000
    )
  ]);

  const catalog = catalogRows.map(catalogRowToSong).filter((s) => s.id);
  const catalogMap = new Map(catalog.map((s) => [s.id, s]));

  // Fetch missing song metadata referenced by playback events if not in top 4000
  const missingIds = [...new Set(events.map((e) => String(e.song_id)).filter((id) => id && !catalogMap.has(id)))];
  for (let i = 0; i < missingIds.length; i += 100) {
    const batch = missingIds.slice(i, i + 100);
    const q = batch.map((id) => `"${id.replace(/"/g, '')}"`).join(',');
    const extra = await fetch(
      `${baseUrl}/rest/v1/jiosaavn_catalog_cache?select=song_id,title,artist,album,language,genre,year,duration,play_count,canonical_key,payload&song_id=in.(${encodeURIComponent(q)})`,
      { headers: { apikey: apiKey, Authorization: `Bearer ${apiKey}` } }
    ).then((r) => (r.ok ? r.json() : [])).catch(() => []);
    for (const row of extra) {
      const sg = catalogRowToSong(row);
      if (sg.id && !catalogMap.has(sg.id)) {
        catalog.push(sg);
        catalogMap.set(sg.id, sg);
      }
    }
  }

  return { events, favorites, catalog };
}

function evaluate(dataset) {
  const { events = [], favorites = [], catalog = [] } = dataset;
  const catalogById = new Map(catalog.map((s) => [String(s.id), s]));

  const favByUser = new Map();
  for (const f of favorites) {
    const uid = String(f.user_id || '');
    if (!uid) continue;
    if (!favByUser.has(uid)) favByUser.set(uid, []);
    favByUser.get(uid).push(f);
  }

  const eventsByUser = new Map();
  for (const ev of events) {
    const uid = String(ev.user_id || '');
    if (!uid || !ev.song_id) continue;
    if (!eventsByUser.has(uid)) eventsByUser.set(uid, []);
    eventsByUser.get(uid).push(ev);
  }

  const perUser = [];
  for (const [uid, rows] of eventsByUser) {
    rows.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
    if (rows.length < 15) continue;

    const holdCount = Math.max(5, Math.min(60, Math.floor(rows.length * 0.2)));
    const trainRows = rows.slice(0, rows.length - holdCount);
    const testRows = rows.slice(rows.length - holdCount);

    const trainWeights = new Map();
    const trainPlayedIds = new Set();
    const trainEndMs = new Date(trainRows[trainRows.length - 1].created_at).getTime();

    for (const ev of trainRows) {
      const sid = String(ev.song_id);
      trainPlayedIds.add(sid);
      const cls = feedback.classifyEvent(ev);
      const ageDays = Math.max(0, (trainEndMs - new Date(ev.created_at).getTime()) / (24 * 3600 * 1000));
      const decayed = cls.weight * Math.exp(-ageDays / (cls.halfLifeDays || 14));
      trainWeights.set(sid, (trainWeights.get(sid) || 0) + decayed);
    }

    for (const fav of favByUser.get(uid) || []) {
      const sid = String(fav.song_id || '');
      if (sid && trainPlayedIds.has(sid)) {
        trainWeights.set(sid, (trainWeights.get(sid) || 0) + 1.5);
      }
    }

    const seeds = [];
    const negativeSeeds = [];
    for (const [sid, w] of trainWeights) {
      const song = catalogById.get(sid);
      if (!song) continue;
      if (w > 0.15) seeds.push({ ...song, weight: Math.min(4, w) });
      else if (w < -0.15) negativeSeeds.push(song);
    }
    seeds.sort((a, b) => b.weight - a.weight);

    const futureCompletions = new Set();
    const futureNovelCompletions = new Set();
    const futureSkipped = new Set();

    for (const ev of testRows) {
      const sid = String(ev.song_id);
      const cls = feedback.classifyEvent(ev);
      const ratio = feedback.ratioOf(ev);
      const isCompletion =
        ev.event_type === 'complete' ||
        ev.event_type === 'repeat' ||
        ev.event_type === 'download' ||
        ev.ended_by === 'complete' ||
        (ratio !== null && ratio >= 0.75);
      if (isCompletion) {
        futureCompletions.add(sid);
        if (!trainPlayedIds.has(sid)) futureNovelCompletions.add(sid);
      } else if (cls.kind === 'negative') {
        futureSkipped.add(sid);
      }
    }

    if (!seeds.length || !futureCompletions.size) continue;

    // Score across real catalog via hybridRec (simulating Track 2 retrieval + canonical dedup + ranking)
    const trainPlayedSongs = [...trainPlayedIds].map((id) => catalogById.get(id)).filter(Boolean);
    const recs = hybridRec.recommend(seeds.slice(0, 30), catalog, {
      limit: 200,
      recentlyPlayedIds: [...trainPlayedIds],
      recentlyPlayedSongs: trainPlayedSongs,
      negativeSeeds,
      diversity: 0.7
    });

    const top10 = recs.slice(0, 10).map((r) => r.song);
    const top20 = recs.slice(0, 20).map((r) => r.song);

    const hitsAt = (list, targetSet) => list.filter((s) => targetSet.has(String(s.id))).length;
    const hit10 = hitsAt(top10, futureCompletions);
    const hit20 = hitsAt(top20, futureCompletions);
    const skip10 = hitsAt(top10, futureSkipped);
    const skip20 = hitsAt(top20, futureSkipped);

    const inPoolCount = [...futureCompletions].filter((id) => catalogById.has(id)).length;
    const poolRecall = futureCompletions.size ? inPoolCount / futureCompletions.size : 0;

    const rankById = new Map(recs.map((r, idx) => [String(r.song.id), idx + 1]));
    const foundRanks = [...futureCompletions].map((id) => rankById.get(id)).filter((r) => r != null);
    const heldOutMeanRank = foundRanks.length
      ? Number((foundRanks.reduce((a, b) => a + b, 0) / foundRanks.length).toFixed(1))
      : null;

    const futureArtists = new Set(
      [...futureCompletions].map((id) => normalizePrimaryArtist(catalogById.get(id))).filter(Boolean)
    );
    const futureLangs = new Set(
      [...futureCompletions].map((id) => normalizeLang(catalogById.get(id))).filter(Boolean)
    );
    const artistHitRate10 = top10.some((s) => futureArtists.has(normalizePrimaryArtist(s))) ? 1 : 0;
    const langHitRate10 = top10.some((s) => futureLangs.has(normalizeLang(s))) ? 1 : 0;

    const artistDiv10 = top10.length
      ? new Set(top10.map(normalizePrimaryArtist).filter(Boolean)).size / top10.length
      : 0;
    const artistDiv20 = top20.length
      ? new Set(top20.map(normalizePrimaryArtist).filter(Boolean)).size / top20.length
      : 0;
    const langDiv10 = top10.length
      ? new Set(top10.map(normalizeLang).filter(Boolean)).size / top10.length
      : 0;

    // Simulate two consecutive home builds to measure inter-build repeat rate
    const st = new ImpressionStore();
    const baseTime = Date.now();
    const buildRails = () => [
      { id: 'made', items: recs.map((r) => r.song) },
      {
        id: 'trending',
        items: catalog.slice().sort((a, b) => (b.playCount || 0) - (a.playCount || 0)).slice(0, 48)
      }
    ];
    const b1 = composeRails(buildRails(), st, uid, { caps: { made: 12, trending: 16 }, now: baseTime });
    const b2 = composeRails(buildRails(), st, uid, { caps: { made: 12, trending: 16 }, now: baseTime + 60000 });
    const vis1 = new Set(b1.flatMap((r) => r.items.slice(0, 8).map((s) => String(s.id))));
    const vis2 = b2.flatMap((r) => r.items.slice(0, 8).map((s) => String(s.id)));
    const repeatRate = vis2.length ? vis2.filter((id) => vis1.has(id)).length / vis2.length : 0;

    perUser.push({
      userId: uid.slice(0, 8),
      trainEvents: trainRows.length,
      testEvents: testRows.length,
      seeds: seeds.length,
      negativeSeeds: negativeSeeds.length,
      futureCompletions: futureCompletions.size,
      futureNovelCompletions: futureNovelCompletions.size,
      futureSkipped: futureSkipped.size,
      hitRate10: hit10 > 0 ? 1 : 0,
      hitRate20: hit20 > 0 ? 1 : 0,
      recall10: hit10 / futureCompletions.size,
      recall20: hit20 / futureCompletions.size,
      poolRecall: Number(poolRecall.toFixed(4)),
      heldOutMeanRank,
      artistHitRate10,
      langHitRate10,
      skipRate10: top10.length ? skip10 / top10.length : 0,
      skipRate20: top20.length ? skip20 / top20.length : 0,
      repeatRate,
      artistDiversity10: artistDiv10,
      artistDiversity20: artistDiv20,
      languageDiversity10: langDiv10
    });
  }

  const avg = (field) =>
    perUser.length ? Number((perUser.reduce((s, u) => s + u[field], 0) / perUser.length).toFixed(4)) : 0;
  const avgNonNull = (field) => {
    const vals = perUser.map((u) => u[field]).filter((v) => v != null);
    return vals.length ? Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(2)) : null;
  };

  return {
    generatedAt: new Date().toISOString(),
    catalogSize: catalog.length,
    totalEvents: events.length,
    usersEvaluated: perUser.length,
    metrics: {
      hitRate10: avg('hitRate10'),
      hitRate20: avg('hitRate20'),
      recall10: avg('recall10'),
      recall20: avg('recall20'),
      poolRecall: avg('poolRecall'),
      heldOutMeanRank: avgNonNull('heldOutMeanRank'),
      artistHitRate10: avg('artistHitRate10'),
      langHitRate10: avg('langHitRate10'),
      laterSkippedRate10: avg('skipRate10'),
      laterSkippedRate20: avg('skipRate20'),
      interBuildRepeatRate: avg('repeatRate'),
      artistDiversity10: avg('artistDiversity10'),
      artistDiversity20: avg('artistDiversity20'),
      languageDiversity10: avg('languageDiversity10')
    },
    perUser
  };
}

const dataset = await loadDataset();
const report = evaluate(dataset);

console.log('\n=== SoundSip Replay Evaluation ===');
console.log(`Catalog: ${report.catalogSize} songs | Events: ${report.totalEvents} | Users evaluated: ${report.usersEvaluated}`);
console.table(report.metrics);
if (report.perUser.length) {
  console.log('Per-user breakdown:');
  console.table(report.perUser);
}

const baselinePath = join(__dirname, 'eval-baseline.json');
if (hasFlag('--save-baseline') || !existsSync(baselinePath)) {
  writeFileSync(baselinePath, JSON.stringify(report, null, 2));
  console.log(`Saved baseline -> ${baselinePath}`);
} else if (hasFlag('--compare') && existsSync(baselinePath)) {
  const prev = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const deltas = {};
  for (const [k, v] of Object.entries(report.metrics)) {
    deltas[k] = { baseline: prev.metrics[k], current: v, delta: Number((v - (prev.metrics[k] || 0)).toFixed(4)) };
  }
  console.log('Comparison vs baseline:');
  console.table(deltas);
}
