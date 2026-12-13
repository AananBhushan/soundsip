#!/usr/bin/env node
import 'dotenv/config';
/*
  SoundSip — Fixed 100-Query Search Evaluation Suite (Track 3)

  Scores search quality across 100 fixed queries (exact titles, typos/phonetic,
  artist queries / "songs by X", albums, language/year, and Indic transliteration):
    - Intent Accuracy (% matching expectedIntent)
    - Success@5 (Hit@5)
    - MRR@10 (Mean Reciprocal Rank within top 10)

  Usage:
    node tools/search-eval.mjs                  # evaluates against live Supabase catalog
    node tools/search-eval.mjs --save-baseline  # saves baseline to tools/search-baseline.json
    node tools/search-eval.mjs --compare        # compares Track 3 vs tools/search-baseline.json
    node tools/search-eval.mjs --live http://localhost:3000  # tests full HTTP /api/search/all
*/

import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const searchUtils = require('../search-utils.js');

const args = process.argv.slice(2);
const hasFlag = (f) => args.includes(f);
const getOpt = (f) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : null;
};

async function fetchSupabase(url, options) {
  const maxAttempts = 3;
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(30_000)
      });
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
      }
    }
  }

  throw new Error(
    `Could not connect to Supabase after ${maxAttempts} attempts. Check your internet connection, DNS/firewall settings, and SUPABASE_URL.`,
    { cause: lastError }
  );
}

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

async function loadCatalogFromSupabase() {
  const env = { ...loadEnv(join(__dirname, '..', '.env')), ...process.env };
  const baseUrl = String(env.SUPABASE_URL || '').replace(/\/+$/, '');
  const apiKey = env.SUPABASE_SERVICE_KEY || '';
  if (!baseUrl || !apiKey) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_KEY missing');

  const out = [];
  for (let offset = 0; offset < 6000; offset += 1000) {
    const res = await fetchSupabase(
      `${baseUrl}/rest/v1/jiosaavn_catalog_cache?select=song_id,title,artist,album,language,genre,year,play_count,canonical_key,payload&file_url=not.is.null&order=play_count.desc.nullslast&limit=1000&offset=${offset}`,
      { headers: { apikey: apiKey, Authorization: `Bearer ${apiKey}` } }
    );
    if (!res.ok) throw new Error(`Supabase ${res.status}: ${(await res.text()).slice(0, 160)}`);
    const chunk = await res.json();
    if (!Array.isArray(chunk) || !chunk.length) break;
    for (const r of chunk) {
      const p = r.payload && typeof r.payload === 'object' ? r.payload : r;
      if (!p || !(p.file || r.file_url)) continue;
      out.push({
        id: String(r.song_id || p.id),
        title: p.title || r.title || '',
        artist: p.artist || r.artist || '',
        album: p.album || r.album || '',
        language: p.language || r.language || '',
        genre: p.genre || r.genre || '',
        year: p.year || r.year || '',
        playCount: Number(p.playCount ?? p.play_count ?? r.play_count) || 0,
        canonicalKey: r.canonical_key || p.canonical_key || null,
        file: p.file || r.file_url || 'ok'
      });
    }
    if (chunk.length < 1000) break;
  }
  return out;
}

function normField(v) {
  return searchUtils.normalizeText(v || '').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function isRelevant(song, expected) {
  if (!song || !expected) return false;
  if (expected.title) {
    const t = normField(song.title);
    const e = normField(expected.title);
    if (!t || (!t.includes(e) && searchUtils.phoneticKey(t) !== searchUtils.phoneticKey(e))) return false;
  }
  if (expected.artist) {
    const a = normField(song.artist);
    const e = normField(expected.artist);
    if (!a || (!a.includes(e) && searchUtils.phoneticKey(a) !== searchUtils.phoneticKey(e))) return false;
  }
  if (expected.album) {
    const alb = normField(song.album);
    const e = normField(expected.album);
    if (!alb || !alb.includes(e)) return false;
  }
  if (expected.language) {
    const l = normField(song.language);
    if (l !== normField(expected.language)) return false;
  }
  if (expected.yearMin != null) {
    const y = parseInt(song.year, 10);
    if (!y || y < expected.yearMin || y > (expected.yearMax || expected.yearMin)) return false;
  }
  return true;
}

function buildHintIndex(catalog) {
  const artistMap = new Map();
  const albumMap = new Map();
  const vocab = [];
  for (const s of catalog) {
    s._normTitle = normField(s.title);
    s._normArtist = normField(s.artist);
    s._normAlbum = normField(s.album);
    s._normLang = normField(s.language);
    s._yearNum = parseInt(s.year, 10) || 0;
    s._phonTitle = searchUtils.phoneticKey(s._normTitle);
    s._phonArtist = searchUtils.phoneticKey(s._normArtist);
    if (vocab.length < 6000) {
      if (s.title) vocab.push(s.title);
      if (s.artist) vocab.push(s.artist);
      if (s.album) vocab.push(s.album);
    }
    for (const a of searchUtils.artistList(s)) {
      const k = normField(a);
      if (k && !artistMap.has(k)) artistMap.set(k, { title: a });
    }
    if (s._normAlbum && !albumMap.has(s._normAlbum)) albumMap.set(s._normAlbum, { title: s.album });
  }
  return {
    artists: [...artistMap.values()],
    albums: [...albumMap.values()],
    songs: catalog.slice(0, 3000),
    vocab
  };
}

function fastPreFilter(catalog, term) {
  const norm = normField(term);
  const toks = norm.split(/\s+/).filter((t) => t.length >= 2);
  if (!toks.length) return catalog.slice(0, 120);
  const firstTok = toks[0];
  const firstPhon = firstTok.length >= 3 ? searchUtils.phoneticKey(firstTok).slice(0, 4) : '';
  const out = [];
  for (const s of catalog) {
    const hay = s._normTitle + ' ' + s._normArtist + ' ' + s._normAlbum;
    if (hay.includes(firstTok) || toks.some((t) => hay.includes(t)) ||
        (firstPhon && (s._phonTitle.includes(firstPhon) || s._phonArtist.includes(firstPhon)))) {
      out.push(s);
    }
  }
  return out;
}

function runPipelineQuery(query, catalog, hintIndex, useTrack3) {
  if (!useTrack3) {
    const pre = fastPreFilter(catalog, query);
    const scored = pre
      .map((s) => ({ s, score: searchUtils.scoreSearchRow(s, query) }))
      .filter((x) => x.score > 1.0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 20)
      .map((x) => x.s);
    return { intent: 'song', songs: searchUtils.rankSearchSongs(scored, query, null, 10) };
  }

  let intentInfo = searchUtils.parseSearchIntent(query, hintIndex);
  let term = intentInfo.searchTerms || query;

  let candidates = [];
  if (intentInfo.artistTarget) {
    const aPhon = searchUtils.phoneticKey(intentInfo.artistTarget);
    candidates = catalog.filter((s) =>
      s._normArtist.includes(intentInfo.artistTarget) ||
      (aPhon && s._phonArtist.includes(aPhon))
    );
  } else if (intentInfo.albumTarget) {
    candidates = catalog.filter((s) => s._normAlbum.includes(intentInfo.albumTarget));
  } else if (intentInfo.intent === 'language') {
    candidates = catalog.filter((s) =>
      intentInfo.languages.includes(s._normLang) &&
      (intentInfo.yearMin == null || (s._yearNum >= intentInfo.yearMin && s._yearNum <= (intentInfo.yearMax || intentInfo.yearMin)))
    );
  } else if (intentInfo.intent === 'year') {
    candidates = catalog.filter((s) => s._yearNum >= intentInfo.yearMin && s._yearNum <= (intentInfo.yearMax || intentInfo.yearMin));
  }

  if (!candidates.length) {
    candidates = fastPreFilter(catalog, term).filter((s) => searchUtils.scoreSearchRow(s, term) > 1.2);
  }

  if (!candidates.length && term) {
    const { corrected, changed } = searchUtils.correctQuery(term, hintIndex.vocab);
    if (changed && corrected) {
      intentInfo = searchUtils.parseSearchIntent(corrected, hintIndex);
      term = intentInfo.searchTerms || corrected;
      candidates = fastPreFilter(catalog, term).filter((s) => searchUtils.scoreSearchRow(s, term) > 1.0);
    }
  }

  if (intentInfo.intent === 'artist' || intentInfo.intent === 'album' || intentInfo.intent === 'language' || intentInfo.intent === 'year') {
    candidates.sort((a, b) => (b.playCount || 0) - (a.playCount || 0));
  } else {
    candidates.sort((a, b) => searchUtils.scoreSearchRow(b, term) - searchUtils.scoreSearchRow(a, term));
  }
  const songs = searchUtils.rankSearchSongs(candidates.slice(0, 120), query, null, 10, null, intentInfo);
  return { intent: intentInfo.intent, songs };
}

const queries = JSON.parse(readFileSync(join(__dirname, 'search-eval-queries.json'), 'utf8'));
const liveUrl = getOpt('--live');

let evaluateQueryFn;
let modeLabel;
if (liveUrl) {
  modeLabel = `Live HTTP (${liveUrl})`;
  evaluateQueryFn = async (q) => {
    const res = await fetch(`${liveUrl.replace(/\/+$/, '')}/api/search/all?query=${encodeURIComponent(q)}&limit=10`);
    const body = await res.json();
    return { intent: body.intent || 'song', songs: body.songs || [] };
  };
} else {
  const catalog = await loadCatalogFromSupabase();
  const hintIndex = buildHintIndex(catalog);
  modeLabel = `Supabase Catalog (${catalog.length} songs)`;
  evaluateQueryFn = async (q, useTrack3) => runPipelineQuery(q, catalog, hintIndex, useTrack3);
}

async function scoreSuite(useTrack3) {
  const byCat = {};
  let sumHit5 = 0;
  let sumMrr10 = 0;
  let sumIntent = 0;
  const misses = [];

  for (const item of queries) {
    const res = await evaluateQueryFn(item.query, useTrack3);
    const songs = (res.songs || []).slice(0, 10);
    const firstIdx = songs.findIndex((s) => isRelevant(s, item.expectedMatch));
    const hit5 = firstIdx >= 0 && firstIdx < 5 ? 1 : 0;
    const mrr10 = firstIdx >= 0 && firstIdx < 10 ? 1 / (firstIdx + 1) : 0;
    const intentOk = res.intent === item.expectedIntent ? 1 : 0;

    sumHit5 += hit5;
    sumMrr10 += mrr10;
    sumIntent += intentOk;

    if (!hit5) misses.push({ query: item.query, category: item.category, gotIntent: res.intent, topTitle: songs[0]?.title || '(none)' });

    if (!byCat[item.category]) byCat[item.category] = { count: 0, hit5: 0, mrr10: 0, intentAcc: 0 };
    byCat[item.category].count += 1;
    byCat[item.category].hit5 += hit5;
    byCat[item.category].mrr10 += mrr10;
    byCat[item.category].intentAcc += intentOk;
  }

  const n = queries.length || 1;
  const summary = {
    queries: queries.length,
    intentAccuracy: Number((sumIntent / n).toFixed(4)),
    successAt5: Number((sumHit5 / n).toFixed(4)),
    mrrAt10: Number((sumMrr10 / n).toFixed(4))
  };
  const categories = {};
  for (const [cat, v] of Object.entries(byCat)) {
    categories[cat] = {
      queries: v.count,
      intentAccuracy: Number((v.intentAcc / v.count).toFixed(4)),
      successAt5: Number((v.hit5 / v.count).toFixed(4)),
      mrrAt10: Number((v.mrr10 / v.count).toFixed(4))
    };
  }
  return { summary, categories, misses };
}

console.log(`\n=== SoundSip Search Evaluation (${queries.length} fixed queries | ${modeLabel}) ===`);
const baseline = liveUrl ? null : await scoreSuite(false);
const track3 = await scoreSuite(true);

if (baseline) {
  console.log('\nBefore Track 3 (lexical baseline) vs Track 3 (intent + fuzzy + dedup):');
  console.table({
    baseline: baseline.summary,
    track3: track3.summary
  });
} else {
  console.table(track3.summary);
}

console.log('Per-category breakdown (Track 3):');
console.table(track3.categories);
if (track3.misses.length) {
  console.log(`Sample top-5 misses (${track3.misses.length} total, showing up to 10):`);
  console.table(track3.misses.slice(0, 10));
}

const baselinePath = join(__dirname, 'search-baseline.json');
if (hasFlag('--save-baseline') || !existsSync(baselinePath)) {
  writeFileSync(baselinePath, JSON.stringify({ mode: modeLabel, baseline: baseline?.summary || null, track3 }, null, 2));
  console.log(`Saved search baseline -> ${baselinePath}`);
} else if (hasFlag('--compare') && existsSync(baselinePath)) {
  const prev = JSON.parse(readFileSync(baselinePath, 'utf8')).track3?.summary;
  if (prev) {
    const cmp = {};
    for (const k of ['intentAccuracy', 'successAt5', 'mrrAt10']) {
      cmp[k] = { prev: prev[k], current: track3.summary[k], delta: Number((track3.summary[k] - prev[k]).toFixed(4)) };
    }
    console.log('\nComparison vs saved baseline:');
    console.table(cmp);
  }
}

if (hasFlag('--real')) {
  const sbUrl = process.env.SUPABASE_URL || '';
  const sbKey = process.env.SUPABASE_SERVICE_KEY || '';
  if (!sbUrl || !sbKey) {
    console.error('\n--real requires SUPABASE_URL and SUPABASE_SERVICE_KEY in .env');
  } else {
    console.log('\n=== Real search_events Latency & Zero-Result Eval ===');
    const evRes = await fetch(
      `${sbUrl}/rest/v1/search_events?select=query,normalized_query,song_id,event_type&order=created_at.desc&limit=1000`,
      { headers: { apikey: sbKey, Authorization: `Bearer ${sbKey}` } }
    );
    const evRows = evRes.ok ? await evRes.json() : [];
    const seenQ = new Map();
    for (const r of Array.isArray(evRows) ? evRows : []) {
      const q = String(r.query || '').trim();
      if (q.length < 2) continue;
      if (!seenQ.has(q)) seenQ.set(q, new Set());
      if ((r.event_type === 'clicked' || r.event_type === 'completed') && r.song_id) {
        seenQ.get(q).add(String(r.song_id));
      }
      if (seenQ.size >= 120) break;
    }
    const realQueries = [...seenQ.entries()];
    const latencies = [];
    let zeroResults = 0;
    let clickChecks = 0;
    let clickHits5 = 0;
    for (const [q, clickedIds] of realQueries) {
      const t0 = performance.now();
      const rpcRes = await fetch(`${sbUrl}/rest/v1/rpc/search_jiosaavn_cache`, {
        method: 'POST',
        headers: { apikey: sbKey, Authorization: `Bearer ${sbKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ q, match_count: 20 })
      });
      const dt = performance.now() - t0;
      latencies.push(dt);
      const rows = rpcRes.ok ? await rpcRes.json() : [];
      if (!Array.isArray(rows) || rows.length === 0) zeroResults += 1;
      if (clickedIds.size > 0 && Array.isArray(rows)) {
        clickChecks += 1;
        const top5Ids = new Set(rows.slice(0, 5).map((r) => String(r.song_id)));
        if ([...clickedIds].some((id) => top5Ids.has(id))) clickHits5 += 1;
      }
    }
    latencies.sort((a, b) => a - b);
    const pct = (p) => latencies.length ? Number(latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))].toFixed(1)) : 0;
    console.table({
      realQueries: realQueries.length,
      p50Ms: pct(0.5),
      p95Ms: pct(0.95),
      zeroResultRate: realQueries.length ? Number((zeroResults / realQueries.length).toFixed(4)) : 0,
      clickedQueriesEvaluated: clickChecks,
      realSuccessAt5: clickChecks ? Number((clickHits5 / clickChecks).toFixed(4)) : null
    });
  }
}
