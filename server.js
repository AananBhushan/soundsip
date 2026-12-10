/* ============================================
   SoundSip Backend — Render Hosted Server
   ============================================
   Usage:
     npm install
     npm start
   ============================================ */

const express = require('express');
const cors = require('cors');
require('dotenv').config();

// Lazy ESM import of the embedded JioSaavn API (see jiosaavn-bridge.mjs).
// `null` when the cloned repo / its dist isn't present.
const jiosaavnAppPromise = import('./jiosaavn-bridge.mjs').then(
  (m) => m.default,
  () => null
);

// Hybrid music recommender: TF-IDF + K-Means + cosine + popularity bias.
// Pure JS (no ML deps) so it runs on Render out of the box.
const hybridRec = require('./hybrid-recommender');
// Implicit-feedback ALS collaborative recommender (also pure JS / no deps).
const collabRec = require('./collaborative-recommender');
// Session sequence (Markov + Item2Vec + co-occurrence) & contextual bandit rail ranker.
const { SessionModel, detectSkipBurst, rankHomeRails, hourBucketOf } = require('./session-recommender');
const feedback = require('./feedback');
const { ImpressionStore, composeRails } = require('./novelty');
const playlistImport = require('./playlist-import');
const {
  buildCorsOptions,
  createRateLimiter,
  requireAuthedActor: requireAuthedActorHelper
} = require('./security');
// Lexical, fuzzy, phonetic, and personalized search helpers.
const {
  decodeEntities,
  artistList,
  normalizeText,
  phoneticKey,
  levenshtein,
  fuseHotSearches,
  tokensMatch,
  scoreSearchRow,
  rankStrings,
  pickBestImage,
  mapSearchArtist,
  mapSearchAlbum,
  mapSearchPlaylist,
  buildUserTasteProfile,
  expandMoodQuery,
  correctQuery,
  parseSearchIntent,
  smoothedCtrScore,
  rankSearchSongs,
  pickTopResult,
  transliterateIndic
} = require('./search-utils');

const app = express();
const PORT = process.env.PORT || 8080;

// ---------- Config ----------
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || '';
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || 'openai/gpt-4o-mini';
const OPENROUTER_FALLBACK_MODEL = process.env.OPENROUTER_FALLBACK_MODEL || 'openai/gpt-3.5-turbo';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

// Push fan-out (prd §3.11). The Android app posts "a player joined this room",
// we resolve the other players' FCM tokens via Supabase REST and send FCM HTTP v1.
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || '';
const SUPABASE_CULTURAL_URL = process.env.SUPABASE_CULTURAL_URL || SUPABASE_URL;
const SUPABASE_CULTURAL_KEY = process.env.SUPABASE_CULTURAL_KEY || SUPABASE_SERVICE_KEY;
const SUPABASE_AUDIO_URL = process.env.SUPABASE_AUDIO_URL || SUPABASE_URL;
const SUPABASE_AUDIO_KEY = process.env.SUPABASE_AUDIO_KEY || SUPABASE_SERVICE_KEY;
const GOOGLE_CREDENTIALS = process.env.GOOGLE_CREDENTIALS || ''; // FCM service-account JSON
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const FCM_URL = 'https://fcm.googleapis.com/v1/projects/';
const FCM_CHANNEL_ID = 'battle_push';

// ---------- Middleware ----------
app.set('trust proxy', 1);
app.use(cors(buildCorsOptions()));
app.use(express.json());

const authLimiter = createRateLimiter({
  windowMs: 15 * 60_000,
  max: 30,
  keyPrefix: 'auth',
  message: 'Too many auth requests, please wait a few minutes.'
});
const aiJudgeLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 20,
  keyPrefix: 'judge',
  message: 'Too many judge requests, please slow down.'
});
const searchApiLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 120,
  keyPrefix: 'search',
  message: 'Too many search/catalog requests, please slow down.'
});

app.use('/api/auth', authLimiter);
app.use('/api/battle/judge', aiJudgeLimiter);
app.use('/api/search', searchApiLimiter);
app.use('/api/jiosaavn', searchApiLimiter);

// ---------- Health / Status ----------

app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    service: 'soundsip-server',
    uptime: process.uptime()
  });
});

// Render health check
app.get('/healthz', (req, res) => {
  res.status(200).send('OK');
});

// ---------- Song Battle: AI Judge ----------

function summarizeEntryMetrics(entry) {
  const songs = Array.isArray(entry.songs) ? entry.songs : [];
  const artists = new Set();
  const albums = new Set();
  let totalDur = 0;
  let durCount = 0;
  for (const s of songs) {
    for (const a of String(s.artist || '').split(/[,&]|feat\.?|ft\.?/i)) {
      const norm = a.trim().toLowerCase();
      if (norm) artists.add(norm);
    }
    if (s.album) albums.add(String(s.album).trim().toLowerCase());
    const d = Number(s.duration) || 0;
    if (d > 0) {
      totalDur += d;
      durCount++;
    }
  }
  return {
    trackCount: songs.length,
    uniqueArtists: artists.size,
    uniqueAlbums: albums.size,
    avgDurationSec: durCount ? Math.round(totalDur / durCount) : 0
  };
}

function buildJudgePrompt(entries) {
  const lines = entries.map((e, i) => {
    const songs = e.songs
      .map(s => {
        const meta = [
          s.album ? `Album: ${s.album}` : '',
          s.genre ? `Genre: ${s.genre}` : '',
          s.language ? `Lang: ${s.language}` : '',
          s.duration ? `${Math.round(Number(s.duration))}s` : ''
        ].filter(Boolean).join(', ');
        return `"${s.title}" by ${s.artist || 'Unknown'}${meta ? ` (${meta})` : ''}`;
      })
      .join('; ');
    const m = summarizeEntryMetrics(e);
    const stats = `[${m.trackCount} tracks, ${m.uniqueArtists} unique artists${m.avgDurationSec ? `, avg ${m.avgDurationSec}s` : ''}]`;
    return `${i + 1}. ${e.nickname} ${stats}: ${songs}`;
  }).join('\n');

  return `You are a witty, perceptive music critic judging a "Song Battle" round. Each contestant picked songs from a shared music library. Judge whose overall music taste is BEST this round.

Evaluate each set on four dimensions (implicitly combining them into one 0-10 score):
1. Vibe & sonic cohesion (do the tracks flow together or tell a story?)
2. Range & variety (artist/mood diversity without feeling random)
3. Boldness & originality (inspired deep cuts or clever pairings over obvious picks)
4. Replayability & emotional impact

Contestants and their songs:
${lines}

Respond with ONLY valid JSON in exactly this shape:
{"winner":"<nickname of best contestant>","scores":[{"nickname":"<nickname>","score":<number 0-10>,"note":"<punchy critique, max 12 words>"}],"reasoning":"<2-3 sharp sentences comparing the sets and explaining why the winner stands out>"}

Rules:
- "scores" MUST include every contestant listed above once, with numeric scores from 0 to 10 (decimals allowed, avoid ties when possible).
- "winner" MUST be the highest-scoring contestant's nickname, spelled identically.`;
}

function normalizeJudgeVerdict(parsed, entries) {
  const nicknames = entries.map(e => e.nickname);
  const byNick = new Map();
  for (const s of (Array.isArray(parsed.scores) ? parsed.scores : [])) {
    if (!s || !s.nickname) continue;
    const key = String(s.nickname).trim();
    const matchedNick = nicknames.find(n => n === key) ||
      nicknames.find(n => n.toLowerCase() === key.toLowerCase());
    if (!matchedNick || byNick.has(matchedNick)) continue;
    const rawScore = Number(s.score);
    const clamped = Number.isFinite(rawScore)
      ? Math.round(Math.min(10, Math.max(0, rawScore)) * 10) / 10
      : 5.0;
    byNick.set(matchedNick, {
      nickname: matchedNick,
      score: clamped,
      note: s.note ? String(s.note).trim().slice(0, 120) : ''
    });
  }

  // Ensure every contestant has a score entry.
  const scores = nicknames.map(nick => byNick.get(nick) || {
    nickname: nick,
    score: 5.0,
    note: 'Solid selection'
  });

  const sorted = scores.slice().sort((a, b) => b.score - a.score);
  const topScore = sorted[0] ? sorted[0].score : 0;
  const rawWinner = String(parsed.winner || '').trim();
  const matchedWinner = nicknames.find(n => n === rawWinner) ||
    nicknames.find(n => n.toLowerCase() === rawWinner.toLowerCase());

  // Keep matchedWinner only if it exists and isn't clearly below the top score.
  const winnerEntry = matchedWinner ? scores.find(s => s.nickname === matchedWinner) : null;
  const winner = (winnerEntry && winnerEntry.score >= topScore - 0.1)
    ? matchedWinner
    : (sorted[0] ? sorted[0].nickname : nicknames[0]);

  return {
    winner,
    scores,
    reasoning: String(parsed.reasoning || '').trim() || `${winner} delivered the strongest overall set.`
  };
}

function extractJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  let raw = fenced ? fenced[1] : text;
  const start = raw.indexOf('{');
  if (start === -1) throw new Error('No JSON found in AI response');
  raw = raw.slice(start).trim();
  const end = raw.lastIndexOf('}');
  if (end !== -1) {
    try { return JSON.parse(raw.slice(0, end + 1)); } catch (err) { /* likely truncated */ }
  }
  // Truncation recovery: the model hit max_tokens mid-JSON. Close the object
  // by dropping a trailing comma and adding closing braces up to a sane depth.
  for (let depth = 1; depth <= 10; depth++) {
    try { return JSON.parse(raw.replace(/,\s*$/, '') + '}'.repeat(depth)); } catch (err) { /* keep trying */ }
  }
  throw new Error('Could not parse AI response as JSON');
}

app.post('/api/battle/judge', async (req, res) => {
  try {
    if (!OPENROUTER_API_KEY) {
      return res.status(500).json({ error: 'OPENROUTER_API_KEY not configured on server' });
    }

    const { entries } = req.body || {};
    if (!Array.isArray(entries) || entries.length < 2) {
      return res.status(400).json({ error: 'entries must be an array of at least 2 contestants' });
    }
    for (const e of entries) {
      if (!e.nickname || !Array.isArray(e.songs) || e.songs.length === 0) {
        return res.status(400).json({ error: 'each entry needs nickname and a non-empty songs array' });
      }
    }

    let verdict = null;
    const models = [OPENROUTER_MODEL, OPENROUTER_FALLBACK_MODEL].filter(Boolean);
    const sleep = ms => new Promise(r => setTimeout(r, ms));

    // Retry / fallback plan: back off on 429 rate limits (honoring Retry-After),
    // then switch to the fallback model so one throttled provider can't block a round.
    const attempts = 4;
    for (let attempt = 0; attempt < attempts && !verdict; attempt++) {
      const model = models[Math.min(attempt, models.length - 1)];

      const aiRes = await fetch(OPENROUTER_URL, {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + OPENROUTER_API_KEY,
          'Content-Type': 'application/json',
          'HTTP-Referer': req.headers.origin || 'https://soundsip.netlify.app',
          'X-Title': 'SoundSip Song Battle'
        },
        body: JSON.stringify({
          model,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: 'You are a music critic. Respond with ONLY valid JSON, never markdown or extra prose.' },
            { role: 'user', content: buildJudgePrompt(entries) }
          ],
          temperature: attempt === 0 ? 0.7 : 0.0,
          max_tokens: 800
        })
      });

      if (aiRes.status === 429 && attempt < attempts - 1) {
        const retryAfter = parseInt(String(aiRes.headers.get('retry-after') || ''), 10);
        const waitMs = retryAfter > 0 ? retryAfter * 1000 : (attempt === 0 ? 1200 : 2500);
        await sleep(Math.min(waitMs, 6000));
        continue;
      }

      if (!aiRes.ok) {
        if (attempt === attempts - 1) {
          const detail = await aiRes.text().catch(() => '');
          return res.status(502).json({ error: 'OpenRouter request failed: ' + detail.slice(0, 300) });
        }
        continue;
      }

      const data = await aiRes.json();
      const content = data.choices && data.choices[0] && data.choices[0].message
        ? data.choices[0].message.content
        : '';

      let parsed;
      try {
        parsed = extractJson(content);
      } catch (err) {
        if (attempt === attempts - 1) {
          return res.status(502).json({ error: 'Could not parse AI response as JSON', raw: String(content).slice(0, 500) });
        }
        continue;
      }

      if (!parsed.winner || !Array.isArray(parsed.scores)) {
        if (attempt === attempts - 1) {
          return res.status(502).json({ error: 'AI response missing required fields', raw: parsed });
        }
        continue;
      }

      // Sanitize and normalize scores/winner so every contestant has a clamped
      // 0-10 entry and the winner matches the top-scoring nickname.
      verdict = normalizeJudgeVerdict(parsed, entries);
    }

    if (!verdict) {
      return res.status(502).json({ error: 'AI judge could not produce a verdict after multiple attempts' });
    }

    res.json(verdict);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Push notifications: room join fan-out (prd §3.11) ----------

/**
 * Best-effort FCM broadcast to the OTHER players of a battle room when someone
 * joins. Requires the joined player's nickname; the joiner's account is not
 * needed (anonymous joins still fan out). Recipient tokens come from
 * `device_tokens` via `battle_players.user_id` (postgres_changes-equivalent
 * REST lookups, two queries to keep the FK embedding simple).
 *
 * Env vars: SUPABASE_URL, SUPABASE_SERVICE_KEY (service role), GOOGLE_CREDENTIALS
 * (Firebase service-account JSON string) — configured on Render.
 */
const { JWT } = require('google-auth-library');

async function fcmAccessToken() {
  if (!GOOGLE_CREDENTIALS) throw new Error('GOOGLE_CREDENTIALS not configured');
  const creds = JSON.parse(GOOGLE_CREDENTIALS);
  const client = new JWT({
    email: creds.client_email,
    key: creds.private_key.replace(/\\n/g, '\n'),
    scopes: [FCM_SCOPE]
  });
  const { token } = await client.getAuthorizationHeader().catch(() => ({}));
  return token && token.replace(/^Bearer\s+/i, '') || (await client.getAccessToken()).token;
}

async function supabaseGet(pathAndQuery, baseUrl = SUPABASE_URL, apiKey = SUPABASE_SERVICE_KEY) {
  const res = await fetch(`${baseUrl}/rest/v1/${pathAndQuery}`, {
    headers: {
      apikey: apiKey,
      Authorization: `Bearer ${apiKey}`
    }
  });
  if (!res.ok) throw new Error(`Supabase ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

async function supabasePost(path, body) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal'
    },
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new Error(`Supabase ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res;
}

// True only when a table/function genuinely does not exist (migration not applied).
// Do NOT match on table names: constraint, permission or schema-cache errors also
// mention them and used to permanently switch telemetry / recall off.
function isMissingDbObject(err) {
  const msg = String((err && err.message) || err || '');
  return /\b(42P01|42883|PGRST202|PGRST205)\b|relation "[^"]+" does not exist|function [^\s]+ does not exist/i.test(msg);
}

// RPC call that returns parsed JSON. (supabasePost sends `Prefer: return=minimal`
// and returns the raw Response, so it can never be used to read RPC results.)
async function supabaseRpc(fn, args, { timeoutMs = 4000, baseUrl = SUPABASE_URL, apiKey = SUPABASE_SERVICE_KEY } = {}) {
  const res = await fetch(`${baseUrl}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: {
      apikey: apiKey,
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(args || {}),
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`Supabase ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

// ---------- Music recommendation helpers (Home feed + search) ----------

const REC_CACHE_TTL_MS = 5 * 60 * 1000;
const SUGGEST_CACHE_TTL_MS = 30 * 1000;
const COLLAB_CACHE_TTL_MS = 30 * 60 * 1000;
const JIO_SONG_CACHE_TTL_MS = 30 * 60 * 1000;

// Small LRU with per-entry TTL. Evicts the least-recently-used entry once over
// capacity and drops stale entries on read. Replaces the unbounded Map caches
// so home / search state can't grow forever on a long-lived Render instance.
class TtlLruCache {
  constructor(max = 250) {
    this.max = max;
    this.map = new Map();
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
    this.staleDrops = 0;
  }
  get(key) {
    const entry = this.map.get(key);
    if (!entry) { this.misses++; return undefined; }
    if (Date.now() - entry.at >= entry.ttl) {
      this.map.delete(key);
      this.staleDrops++;
      this.misses++;
      return undefined;
    }
    // Refresh recency (LRU order = Map insertion order).
    this.map.delete(key);
    this.map.set(key, entry);
    this.hits++;
    return entry.payload;
  }
  set(key, payload, ttl = REC_CACHE_TTL_MS) {
    if (this.map.has(key)) this.map.delete(key);
    if (this.map.size >= this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) { this.map.delete(oldest); this.evictions++; }
    }
    this.map.set(key, { at: Date.now(), ttl, payload });
  }
  delete(key) {
    return this.map.delete(key);
  }
  stats() {
    return {
      size: this.map.size,
      max: this.max,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      staleDrops: this.staleDrops
    };
  }
}

const recCache = new TtlLruCache(250);
const impressionStore = new ImpressionStore(); // what each user has already been shown on Home
const suggestCache = new TtlLruCache(80);
const jioSearchCache = new TtlLruCache(120);
const JIO_SEARCH_CACHE_TTL_MS = 3 * 60 * 1000;
const searchCtrMap = new Map(); // legacy normalizedQuery -> Map<entityId, clicks>
const SEARCH_CTR_TTL_MS = 5 * 60 * 1000;
const searchCtrCache = { at: 0, inFlight: null, byQuery: new Map(), bySong: new Map() };

function bumpSearchCtrStat(normQ, songId, eventType) {
  if (!songId || !eventType) return;
  const sid = String(songId);
  const apply = (map, key) => {
    let st = map.get(key);
    if (!st) { st = { shown: 0, clicked: 0, played: 0, completed: 0 }; map.set(key, st); }
    if (eventType === 'shown') st.shown += 1;
    else if (eventType === 'clicked') st.clicked += 1;
    else if (eventType === 'played') st.played += 1;
    else if (eventType === 'completed') st.completed += 1;
  };
  apply(searchCtrCache.bySong, sid);
  if (normQ) {
    let qMap = searchCtrCache.byQuery.get(normQ);
    if (!qMap) { qMap = new Map(); searchCtrCache.byQuery.set(normQ, qMap); }
    apply(qMap, sid);
  }
}

async function getSearchCtrData(normQuery) {
  if (SUPABASE_URL && SUPABASE_SERVICE_KEY && searchEventsTableAvailable && Date.now() - searchCtrCache.at > SEARCH_CTR_TTL_MS) {
    if (!searchCtrCache.inFlight) {
      searchCtrCache.inFlight = (async () => {
        try {
          const rows = await supabaseGet('search_events?select=normalized_query,song_id,event_type&order=created_at.desc&limit=5000');
          if (Array.isArray(rows)) {
            searchCtrCache.byQuery.clear();
            searchCtrCache.bySong.clear();
            for (const r of rows) bumpSearchCtrStat(r.normalized_query, r.song_id, r.event_type);
            searchCtrCache.at = Date.now();
          }
        } catch (err) {
          if (isMissingDbObject(err)) searchEventsTableAvailable = false;
        } finally {
          searchCtrCache.inFlight = null;
        }
      })();
    }
    await searchCtrCache.inFlight;
  }
  // Merge any in-memory searchCtrMap clicks from before search_events existed
  const qMap = new Map(searchCtrCache.byQuery.get(normQuery) || []);
  const legacy = searchCtrMap.get(normQuery);
  if (legacy) {
    for (const [sid, clicks] of legacy) {
      const cur = qMap.get(sid) || { shown: 0, clicked: 0, played: 0, completed: 0 };
      qMap.set(sid, { ...cur, clicked: Math.max(cur.clicked, Math.round(clicks)) });
    }
  }
  return { byQuery: qMap, bySong: searchCtrCache.bySong };
}
const jioSongCache = new TtlLruCache(400);
const sessionSignalsCache = new TtlLruCache(500);
const SESSION_SIGNAL_TTL_MS = 2 * 60 * 60 * 1000;
const collabCache = { at: 0, model: null }; // ALS model refreshed every 30 min
const catalogCache = { at: 0, rows: null };
let collabInFlight = null;
let catalogInFlight = null;
let playbackEventsTableAvailable = true;
let searchEventsTableAvailable = true;

function newSearchId() {
  const c = globalThis.crypto || require('crypto');
  return 'srch_' + c.randomUUID();
}

function recordSearchEvents(rows) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY || !searchEventsTableAvailable) return;
  if (!Array.isArray(rows) || !rows.length) return;
  const clean = rows
    .filter((r) => r && r.query && r.song_id)
    .map((r) => ({
      search_id: r.search_id ? String(r.search_id).slice(0, 64) : null,
      user_id: uuidOrNull(r.user_id),
      query: String(r.query).trim().slice(0, 80),
      normalized_query: normalizeText(r.query) || String(r.query).trim().toLowerCase().slice(0, 80),
      song_id: String(r.song_id).trim(),
      item_type: ['song', 'artist', 'album', 'playlist'].includes(r.item_type) ? r.item_type : 'song',
      position: Math.max(0, Math.round(Number(r.position) || 0)),
      event_type: r.event_type
    }));
  if (!clean.length) return;
  for (const ev of clean) bumpSearchCtrStat(ev.normalized_query, ev.song_id, ev.event_type);
  supabasePost('search_events', clean).catch((err) => {
    if (isMissingDbObject(err)) searchEventsTableAvailable = false;
  });
}

const BROWSE_CATEGORIES = ['Hindi', 'English', 'Punjabi', 'Pop', 'Romantic', 'Party', 'Retro', 'Tamil'];

function invalidateUserRecs(uid) {
  if (!uid) return;
  recCache.delete('home:' + uid);
  recCache.delete('jhome:' + uid);
  recCache.delete('recs:' + uid);
}

function getOrCreateSessionSignals(uid) {
  if (!uid) return null;
  let state = sessionSignalsCache.get(uid);
  if (!state) {
    state = { plays: new Map(), skips: new Map(), skippedArtists: new Map() };
  }
  sessionSignalsCache.set(uid, state, SESSION_SIGNAL_TTL_MS);
  return state;
}

function storageUrl(bucket, path) {
  if (!path) return '';
  if (/^https?:\/\//i.test(path)) return path;
  return `${SUPABASE_URL}/storage/v1/object/public/${bucket}/${encodeURIComponent(path)}`;
}

// Client-compatible song shape (mirrors Client/js/playlist.js allSongs entries).
function toClientSong(row) {
  return {
    id: row.id,
    title: row.title,
    artist: row.artist,
    album: row.album || '',
    duration: row.duration || 0,
    file: storageUrl('songs', row.file_path),
    cover: storageUrl('covers', row.cover_path),
    genre: row.genre || '',
    playCount: Number(row.playCount) || Number(row.play_count) || 0
  };
}

// Client-compatible song shape for hybrid recommendations. Unlike toClientSong,
// this handles BOTH library rows (file_path/cover_path) and enriched JioSaavn
// objects (already-formed file/cover URLs) so hybrid mixed recs keep streams.
function toClientHybridSong(row) {
  const jio = row.isJioSaavn;
  const artistIds = Array.isArray(row.artistIds)
    ? row.artistIds.map((x) => String(x || '').trim()).filter(Boolean)
    : (Array.isArray(row.artist_ids) ? row.artist_ids.map((x) => String(x || '').trim()).filter(Boolean) : []);
  const albumId = String(row.albumId || row.album_id || '').trim();
  return {
    id: row.id,
    title: row.title,
    artist: row.artist,
    artistIds,
    album: row.album || '',
    albumId,
    duration: row.duration || 0,
    file: row.file || (jio ? '' : storageUrl('songs', row.file_path)),
    cover: row.cover || (jio ? '' : storageUrl('covers', row.cover_path)),
    genre: row.genre || '',
    language: row.language || '',
    year: row.year || '',
    playCount: Number(row.playCount) || Number(row.play_count) || 0,
    isJioSaavn: !!jio
  };
}

// uid is passed as a plain query param (no JWT). Only accept real uuid-shaped
// values so we never let arbitrary strings probe the API as a filter.
function sanitizeUid(raw) {
  const v = String(raw || '').trim();
  if (!v) return null;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) ? v : null;
}

async function loadCatalog() {
  if (catalogCache.rows && Date.now() - catalogCache.at < REC_CACHE_TTL_MS) return catalogCache.rows;
  if (catalogInFlight) return catalogInFlight;
  catalogInFlight = (async () => {
    try {
      const rows = await supabaseGet(
        'songs?select=id,title,artist,album,duration,file_path,cover_path,genre&order=id'
      );
      catalogCache.at = Date.now();
      catalogCache.rows = rows;
      return rows;
    } finally {
      catalogInFlight = null;
    }
  })();
  return catalogInFlight;
}

// ---- User engagement hydration (favorites + recents + snapshots + session skips) ----

function snapshotRowToSong(songId, songType, snap, catalogById) {
  const id = String(songId || '');
  if (snap && typeof snap === 'object' && snap.title) {
    return {
      id,
      title: decodeEntities(snap.title),
      artist: decodeEntities(snap.artist || ''),
      album: decodeEntities(snap.album || ''),
      duration: Number(snap.duration) || 0,
      file: snap.file || snap.fileUrl || '',
      cover: snap.cover || snap.coverUrl || '',
      language: snap.language || '',
      genre: snap.genre || snap.language || '',
      playCount: Number(snap.playCount) || 0,
      isJioSaavn: songType === 'jiosaavn' || isJioSaavnId(id)
    };
  }
  const libRow = catalogById.get(id);
  if (libRow) return toClientHybridSong(libRow);
  return null;
}

function scorePlaybackEvent(ev, nowMs = Date.now()) {
  const ageMs = ev && ev.created_at ? Math.max(0, nowMs - Date.parse(ev.created_at)) : 0;
  const ageDays = Number.isFinite(ageMs) ? ageMs / 86400000 : 7;
  const c = feedback.classifyEvent(ev);
  const type = String(ev && ev.event_type || '').toLowerCase();
  return {
    delta: c.weight * Math.exp(-ageDays / c.halfLifeDays),
    // taps and dislikes feed skip-burst / rail statistics even though taps carry no song-level weight
    isInstantSkip: c.tap || type === 'dislike',
    tap: c.tap,
    kind: c.kind
  };
}

// playback_events reader that also selects `ended_by` when migration-feedback-v4 is applied
// and transparently falls back to the old column list when it is not.
let playbackEndedByAvailable = true;
async function pbEventsGet(cols, tail) {
  const ext = playbackEndedByAvailable ? ',ended_by' : '';
  try {
    return await supabaseGet(`playback_events?select=${cols}${ext}${tail}`);
  } catch (err) {
    if (ext && /42703|PGRST204|column/i.test(String(err && err.message))) {
      playbackEndedByAvailable = false;
      return supabaseGet(`playback_events?select=${cols}${tail}`);
    }
    throw err;
  }
}

async function hydrateUserSignals(uid, catalogInput = null) {
  const result = {
    allSeeds: [],
    negativeSeeds: [],
    recentPlayedIds: [],
    recentlyPlayedSongs: [],
    favSet: new Set(),
    userItemWeights: new Map(),
    negativeIds: new Set(),
    negativeArtists: new Set(),
    immediateSkippedArtists: new Set(),
    hasSkipBurst: false
  };
  if (!uid || !SUPABASE_URL || !SUPABASE_SERVICE_KEY) return result;

  const session = sessionSignalsCache.get(uid);
  if (session) {
    for (const [sid, info] of session.skips) {
      result.negativeIds.add(sid);
      if (info && info.song) result.negativeSeeds.push(info.song);
    }
    for (const [ak, cnt] of session.skippedArtists) {
      if (cnt >= 1) result.immediateSkippedArtists.add(ak);
      if (cnt >= 2) result.negativeArtists.add(ak);
    }
  }

  let recentRows = [];
  let favRows = [];
  let catalog = catalogInput;
  try {
    const tasks = [
      supabaseGet(
        `recently_played?select=song_id,song_type,song_snapshot,played_at&user_id=eq.${encodeURIComponent(uid)}&order=played_at.desc&limit=150`
      ).catch(() => []),
      supabaseGet(
        `favorites?select=song_id,song_type,song_snapshot&user_id=eq.${encodeURIComponent(uid)}&limit=100`
      ).catch(() => []),
      catalog ? Promise.resolve(catalog) : loadCatalog().catch(() => [])
    ];
    if (playbackEventsTableAvailable) {
      tasks.push(
        pbEventsGet(
          'song_id,song_type,event_type,listened_ms,duration_ms,created_at',
          `&user_id=eq.${encodeURIComponent(uid)}&order=created_at.desc&limit=500`
        ).catch((err) => {
          if (isMissingDbObject(err)) {
            playbackEventsTableAvailable = false;
          }
          return [];
        })
      );
    }
    const res = await Promise.all(tasks);
    recentRows = Array.isArray(res[0]) ? res[0] : [];
    favRows = Array.isArray(res[1]) ? res[1] : [];
    catalog = Array.isArray(res[2]) ? res[2] : [];
    const pbEvents = Array.isArray(res[3]) ? res[3] : [];
    const nowMs = Date.now();
    result.hasSkipBurst = detectSkipBurst(pbEvents, nowMs);
    const pbStats = new Map();
    for (const ev of pbEvents) {
      const sid = String(ev.song_id || '');
      if (!sid) continue;
      let st = pbStats.get(sid);
      if (!st) {
        st = { netScore: 0, plays: 0, completes: 0, skips: 0, instantSkips: 0 };
        pbStats.set(sid, st);
      }
      const { delta, isInstantSkip, tap, kind } = scorePlaybackEvent(ev, nowMs);
      st.netScore += delta;
      if (ev.event_type === 'play') {
        st.plays += 1;
        if (kind === 'negative') st.skips += 1; // listened a while, then left
      } else if (ev.event_type === 'complete' || ev.event_type === 'repeat') st.completes += 1;
      else if (ev.event_type === 'skip' || ev.event_type === 'dislike') {
        if (ev.event_type === 'dislike') st.skips += 2;
        else if (!tap) st.skips += 1; // a tap-skip is not evidence the user dislikes the song
        if (isInstantSkip) st.instantSkips += 1;
      }
    }
    for (const [sid, st] of pbStats) {
      if (st.netScore < 0 || (st.skips >= 2 && st.completes === 0)) {
        result.negativeIds.add(sid);
      } else if (st.netScore > 0) {
        const repeatBonus = st.completes >= 2 ? 0.35 : 0;
        result.userItemWeights.set(
          sid,
          (result.userItemWeights.get(sid) || 0) + Math.min(3.5, st.netScore + repeatBonus)
        );
      }
    }
  } catch (err) { /* personalization optional */ }

  const catalogById = new Map((catalog || []).map((s) => [String(s.id), s]));
  const recentOrder = new Map();
  const snapshotMap = new Map();

  recentRows.forEach((r, idx) => {
    const id = String(r.song_id || '');
    if (!id) return;
    if (!recentOrder.has(id)) {
      recentOrder.set(id, idx);
      result.recentPlayedIds.push(id);
    }
    result.userItemWeights.set(id, (result.userItemWeights.get(id) || 0) + Math.pow(0.9, idx));
    const parsed = snapshotRowToSong(id, r.song_type, r.song_snapshot, catalogById);
    if (parsed) snapshotMap.set(id, parsed);
  });

  for (const r of favRows) {
    const id = String(r.song_id || '');
    if (!id) continue;
    result.favSet.add(id);
    result.userItemWeights.set(id, (result.userItemWeights.get(id) || 0) + 2.2);
    if (!snapshotMap.has(id)) {
      const parsed = snapshotRowToSong(id, r.song_type, r.song_snapshot, catalogById);
      if (parsed) snapshotMap.set(id, parsed);
    }
  }

  // Hydrate missing JioSaavn seeds via batch ID lookup when no snapshot was stored.
  const orderedIds = [...new Set([...result.recentPlayedIds, ...result.favSet])].slice(0, 24);
  const missingJioIds = orderedIds.filter((id) => !snapshotMap.has(id) && isJioSaavnId(id));
  if (missingJioIds.length) {
    const fetched = await fetchJioSongsByIds(missingJioIds).catch(() => []);
    for (const s of fetched) snapshotMap.set(String(s.id), s);
  }

  for (const nid of result.negativeIds) {
    if (result.favSet.has(nid)) continue;
    const negSong = snapshotMap.get(nid) || (catalogById.has(nid) ? toClientHybridSong(catalogById.get(nid)) : null);
    if (negSong && !result.negativeSeeds.some((x) => String(x.id) === nid)) {
      result.negativeSeeds.push(negSong);
    }
  }

  for (const rId of result.recentPlayedIds) {
    const rSong = snapshotMap.get(rId);
    if (rSong) result.recentlyPlayedSongs.push(rSong);
  }
  for (const id of orderedIds) {
    if (result.negativeIds.has(id) && !result.favSet.has(id)) continue;
    const base = snapshotMap.get(id);
    if (!base) continue;
    const rIdx = recentOrder.has(id) ? recentOrder.get(id) : 10;
    const isFav = result.favSet.has(id);
    const pbWeight = result.userItemWeights.get(id) || 0;
    const sessionPlay = session && session.plays.get(id);
    const repeatBoost = sessionPlay ? Math.min(0.6, 0.2 * sessionPlay.count + (sessionPlay.completed ? 0.3 : 0)) : 0;
    const baseDecay = Math.pow(0.88, rIdx);
    // Combine recency decay with decayed complete/repeat playback weight + favorites.
    const eventLift = Math.min(2.0, pbWeight * 0.45);
    const rawWeight = (isFav ? Math.max(baseDecay * 1.5, 0.78) : baseDecay) + eventLift + repeatBoost;
    result.allSeeds.push(Object.assign({}, base, { isFavorite: isFav, weight: rawWeight }));
  }

  if (session) {
    for (const [sid, info] of session.plays) {
      if (!info || !info.song || result.negativeIds.has(sid)) continue;
      if (!result.allSeeds.some((x) => String(x.id) === sid)) {
        result.allSeeds.push(Object.assign({}, info.song, {
          isFavorite: result.favSet.has(sid),
          weight: 1.0 + Math.min(0.5, 0.15 * info.count)
        }));
      }
    }
  }

  result.allSeeds.sort((a, b) => (b.weight || 1) - (a.weight || 1));
  return result;
}

// -------- Collaborative (ALS) + IUF Similar-Listeners helpers --------

// Builds / refreshes the global implicit-ALS model from everyone's
// recently_played (30-day, recency-decayed) + favorites. Single-flight locked
// to prevent concurrent stampedes when cache expires.
async function getCollabModel() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) return null;
  if (collabCache.model && Date.now() - collabCache.at < COLLAB_CACHE_TTL_MS) return collabCache.model;
  if (collabInFlight) return collabInFlight;

  collabInFlight = (async () => {
    try {
      const now = Date.now();
      const since = new Date(now - 30 * 86400000).toISOString();
      const pbTask = playbackEventsTableAvailable
        ? pbEventsGet('user_id,song_id,event_type,listened_ms,duration_ms,created_at', `&created_at=gte.${encodeURIComponent(since)}&limit=8000`).catch(() => [])
        : Promise.resolve([]);
      const [recent, favs, pbRows, playlistRows] = await Promise.all([
        supabaseGet(`recently_played?select=user_id,song_id,played_at&played_at=gte.${encodeURIComponent(since)}&limit=8000`),
        supabaseGet(`favorites?select=user_id,song_id&limit=8000`),
        pbTask,
        supabaseGet(`editorial_playlist_songs?select=playlist_id,song_id&limit=10000`, SUPABASE_CULTURAL_URL, SUPABASE_CULTURAL_KEY).catch(() => [])
      ]);
      const interactions = [];
      for (const r of recent) {
        if (!r.user_id || !r.song_id) continue;
        const ageDays = r.played_at ? Math.max(0, (now - Date.parse(r.played_at)) / 86400000) : 7;
        const decay = 0.4 + 0.8 * Math.exp(-(Number.isFinite(ageDays) ? ageDays : 7) / 14);
        interactions.push({ userId: r.user_id, itemId: r.song_id, value: decay });
      }
      for (const r of favs) {
        if (r.user_id && r.song_id) interactions.push({ userId: r.user_id, itemId: r.song_id, value: 2.2 });
      }
      for (const r of (Array.isArray(playlistRows) ? playlistRows : [])) {
        if (r.playlist_id && r.song_id) interactions.push({ userId: `pl:${r.playlist_id}`, itemId: r.song_id, value: 1.5 });
      }
      const pbAgg = new Map();
      for (const ev of (Array.isArray(pbRows) ? pbRows : [])) {
        if (!ev.user_id || !ev.song_id) continue;
        const key = `${ev.user_id}\0${ev.song_id}`;
        const { delta } = scorePlaybackEvent(ev, now);
        pbAgg.set(key, (pbAgg.get(key) || 0) + delta);
      }
      for (const [key, net] of pbAgg) {
        if (net > 0.15) {
          const [userId, itemId] = key.split('\0');
          interactions.push({ userId, itemId, value: Math.min(3.5, net) });
        }
      }
      let model = null;
      if (interactions.length >= 50) {
        const t0 = Date.now();
        const fitted = new collabRec.ImplicitRecommender({
          factors: 8,
          iterations: 14,
          alpha: 40,
          lambda: 0.1
        }).fit(interactions);
        if (fitted.userFactors) {
          model = fitted;
          console.log(`[collab] ALS fit ${interactions.length} interactions -> ${fitted.usersCount} users / ${fitted.itemsCount} items in ${Date.now() - t0}ms`);
        } else {
          console.log(`[collab] ALS fit skipped (degenerate matrix from ${interactions.length} interactions)`);
        }
      } else {
        console.log(`[collab] not enough interactions (${interactions.length}) to fit ALS model`);
      }
      collabCache.at = Date.now();
      collabCache.model = model;
      return model;
    } catch (err) {
      console.log('[collab] fit error: ' + err.message);
      collabCache.at = Date.now();
      collabCache.model = null;
      return null;
    } finally {
      collabInFlight = null;
    }
  })();
  return collabInFlight;
}

const sessionModelCache = { model: null, events: [], at: 0 };
let sessionModelInFlight = null;
let pgvectorCacheAvailable = true;
const pendingJioCatalogUpserts = new Map();
let jioUpsertTimer = null;

function toVectorLiteral(vec) {
  return '[' + vec.join(',') + ']';
}

function queueJioCatalogUpsert(song) {
  if (!pgvectorCacheAvailable || !SUPABASE_URL || !SUPABASE_SERVICE_KEY) return;
  if (!song || !song.id || !song.file) return;
  const sid = String(song.id);
  if (!isJioSaavnId(sid) || pendingJioCatalogUpserts.has(sid)) return;
  pendingJioCatalogUpserts.set(sid, song);
  if (pendingJioCatalogUpserts.size >= 40) {
    flushJioCatalogUpserts();
  } else if (!jioUpsertTimer) {
    jioUpsertTimer = setTimeout(flushJioCatalogUpserts, 2500);
    if (jioUpsertTimer.unref) jioUpsertTimer.unref();
  }
}

async function flushJioCatalogUpserts() {
  if (jioUpsertTimer) {
    clearTimeout(jioUpsertTimer);
    jioUpsertTimer = null;
  }
  if (!pgvectorCacheAvailable || !pendingJioCatalogUpserts.size) return;

  while (pendingJioCatalogUpserts.size > 0) {
    const batch = [...pendingJioCatalogUpserts.values()].slice(0, 120);
    for (const s of batch) pendingJioCatalogUpserts.delete(String(s.id));

    const rows = batch.map((s) => ({
      song_id: String(s.id),
      title: String(s.title || 'Untitled'),
      artist: s.artist || null,
      album: s.album || null,
      artist_ids: Array.isArray(s.artistIds) && s.artistIds.length ? s.artistIds : null,
      album_id: s.albumId || null,
      canonical_key: hybridRec.canonicalKeyOf(s) || null,
      language: s.language || null,
      genre: s.genre || null,
      year: parseInt(s.year, 10) || null,
      duration: Number(s.duration) || 0,
      play_count: Number(s.playCount) || 0,
      cover_url: s.cover || null,
      file_url: String(s.file),
      payload: s,
      embedding: toVectorLiteral(hybridRec.embedSong(s)),
      updated_at: new Date().toISOString()
    }));

    try {
      await supabaseReq('POST', 'jiosaavn_catalog_cache?on_conflict=song_id', rows, {
        prefer: 'resolution=merge-duplicates,return=minimal'
      });
    } catch (err) {
      const msg = String(err && err.message || err);
      if (isMissingDbObject(err)) {
        pgvectorCacheAvailable = false;
        break;
      }
      console.log('[pgvector] upsert batch error:', msg);
      break;
    }
  }
}

function parseCatalogPayloads(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map((r) => {
    if (!r) return null;
    let p = r.payload || r;
    if (typeof p === 'string') {
      try { p = JSON.parse(p); } catch (_) { return null; }
    }
    if (!p || !p.id || !(p.file || p.file_url)) return null;
    return Object.assign({}, p, {
      file: p.file || p.file_url,
      canonicalKey: r.canonical_key || p.canonicalKey || p.canonical_key || null,
      isCanonical: r.is_canonical !== false && p.isCanonical !== false
    });
  }).filter(Boolean);
}

async function fetchPgvectorCandidates(seeds, negativeSeeds = [], excludeIds = [], matchCount = 120) {
  if (!pgvectorCacheAvailable || !SUPABASE_URL || !SUPABASE_SERVICE_KEY) return [];
  if (!Array.isArray(seeds) || !seeds.length) return [];
  const clusters = hybridRec.buildTasteClusters(seeds, negativeSeeds, 3);
  if (!clusters.length) return [];
  const perCluster = Math.max(25, Math.ceil(matchCount / clusters.length));
  const exIds = (excludeIds || []).slice(0, 150).map(String);
  try {
    const batches = await Promise.all(
      clusters.map((cl) =>
        supabaseRpc('match_jiosaavn_songs', {
          query_embedding: toVectorLiteral(cl.centroid),
          match_count: perCluster,
          exclude_ids: exIds
        }).catch((err) => {
          if (isMissingDbObject(err)) pgvectorCacheAvailable = false;
          return [];
        })
      )
    );
    return hybridRec.dedupeByCanonicalKey(batches.flatMap(parseCatalogPayloads));
  } catch (err) {
    if (isMissingDbObject(err)) pgvectorCacheAvailable = false;
    return [];
  }
}

async function fetchArtistAlbumCandidates(seeds, excludeIds = [], limit = 40) {
  if (!pgvectorCacheAvailable || !SUPABASE_URL || !SUPABASE_SERVICE_KEY || !seeds.length) return [];
  try {
    const seedIds = [...new Set(seeds.slice(0, 8).map((s) => String(s.id)))];
    const artistIds = new Set();
    const albumIds = new Set();
    for (const s of seeds.slice(0, 8)) {
      if (Array.isArray(s.artistIds)) s.artistIds.forEach((id) => artistIds.add(String(id)));
      if (s.albumId) albumIds.add(String(s.albumId));
    }
    if (!artistIds.size && seedIds.length) {
      const qIds = seedIds.map((x) => `"${x.replace(/"/g, '')}"`).join(',');
      const meta = await supabaseGet(
        `jiosaavn_catalog_cache?select=artist_ids,album_id&song_id=in.(${encodeURIComponent(qIds)})`
      ).catch(() => []);
      for (const r of (Array.isArray(meta) ? meta : [])) {
        if (Array.isArray(r.artist_ids)) r.artist_ids.forEach((id) => artistIds.add(String(id)));
        if (r.album_id) albumIds.add(String(r.album_id));
      }
    }
    const exSet = new Set((excludeIds || []).map(String));
    const reqs = [];
    const aList = [...artistIds].filter(Boolean).slice(0, 8);
    if (aList.length) {
      reqs.push(supabaseGet(
        `jiosaavn_catalog_cache?select=song_id,canonical_key,payload&artist_ids=ov.{${aList.map((x) => encodeURIComponent(x)).join(',')}}&file_url=not.is.null&order=play_count.desc.nullslast&limit=${limit}`
      ).catch(() => []));
    }
    const albList = [...albumIds].filter(Boolean).slice(0, 4);
    if (albList.length) {
      const aq = albList.map((x) => `"${x.replace(/"/g, '')}"`).join(',');
      reqs.push(supabaseGet(
        `jiosaavn_catalog_cache?select=song_id,canonical_key,payload&album_id=in.(${encodeURIComponent(aq)})&file_url=not.is.null&order=play_count.desc.nullslast&limit=20`
      ).catch(() => []));
    }
    if (!reqs.length) return [];
    const res = await Promise.all(reqs);
    return hybridRec.dedupeByCanonicalKey(res.flatMap(parseCatalogPayloads))
      .filter((s) => !exSet.has(String(s.id)));
  } catch (_) {
    return [];
  }
}

async function fetchLanguageTrendingCandidates(seeds, excludeIds = [], limit = 45) {
  if (!pgvectorCacheAvailable || !SUPABASE_URL || !SUPABASE_SERVICE_KEY || !seeds.length) return [];
  try {
    const langW = new Map();
    for (const s of seeds) {
      const l = String(s.language || '').trim().toLowerCase();
      if (l) langW.set(l, (langW.get(l) || 0) + (Number(s.weight) || 1));
    }
    const topLangs = [...langW.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map((x) => x[0]);
    if (!topLangs.length) return [];
    const lq = topLangs.map((l) => `"${l.replace(/"/g, '')}"`).join(',');
    const rows = await supabaseGet(
      `jiosaavn_catalog_cache?select=song_id,canonical_key,payload&language=in.(${encodeURIComponent(lq)})&file_url=not.is.null&order=play_count.desc.nullslast&limit=${limit}`
    ).catch(() => []);
    const exSet = new Set((excludeIds || []).map(String));
    return hybridRec.dedupeByCanonicalKey(parseCatalogPayloads(rows))
      .filter((s) => !exSet.has(String(s.id)));
  } catch (_) {
    return [];
  }
}

async function fetchSessionCooccurrenceCandidates(seeds, sessionModel, excludeIds = [], limit = 25) {
  if (!sessionModel || !SUPABASE_URL || !SUPABASE_SERVICE_KEY || !seeds.length) return [];
  try {
    const scores = sessionModel.scoreForSeeds(seeds.slice(0, 6).map((s) => String(s.id)), excludeIds);
    if (!scores || !scores.size) return [];
    const topIds = [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map((x) => x[0]);
    const out = [];
    const missing = [];
    for (const id of topIds) {
      const c = jioSongCache.get(id);
      if (c && c.file) out.push(c); else missing.push(id);
    }
    if (missing.length) {
      const qIds = missing.map((x) => `"${x.replace(/"/g, '')}"`).join(',');
      const rows = await supabaseGet(
        `jiosaavn_catalog_cache?select=song_id,canonical_key,payload&song_id=in.(${encodeURIComponent(qIds)})`
      ).catch(() => []);
      out.push(...parseCatalogPayloads(rows));
    }
    return hybridRec.dedupeByCanonicalKey(out);
  } catch (_) {
    return [];
  }
}

let audioVectorAvailable = true;
const audioVecCache = new TtlLruCache(1200);
const AUDIO_VEC_TTL_MS = 30 * 60 * 1000;

function parseVectorLiteral(raw) {
  let parts = null;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    parts = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
    parts = trimmed.slice(1, -1).split(',');
  } else {
    return null;
  }
  if (!parts || parts.length !== 512) return null;
  const out = new Float32Array(512);
  let norm2 = 0;
  for (let i = 0; i < 512; i++) {
    const n = Number(parts[i]);
    if (!Number.isFinite(n)) return null;
    out[i] = n;
    norm2 += n * n;
  }
  return norm2 > 1e-6 ? out : null;
}

async function fetchAudioVectorsMap(songIds = []) {
  const result = new Map();
  if (!audioVectorAvailable || !SUPABASE_AUDIO_URL || !SUPABASE_AUDIO_KEY) return result;
  const uniqueIds = [...new Set((songIds || []).map((id) => id && String(id).trim()).filter(isJioSaavnId))].slice(0, 220);
  if (!uniqueIds.length) return result;

  const missing = [];
  for (const id of uniqueIds) {
    const cached = audioVecCache.get(id);
    if (cached) result.set(id, cached);
    else missing.push(id);
  }
  if (!missing.length) return result;

  const chunks = [];
  for (let i = 0; i < missing.length; i += 75) chunks.push(missing.slice(i, i + 75));
  try {
    const batches = await parallelLimit(chunks, 3, async (chunk) => {
      const idFilter = chunk.map((id) => encodeURIComponent(id)).join(',');
      return supabaseGet(
        `jiosaavn_audio_embeddings?song_id=in.(${idFilter})&select=song_id,audio_embedding`,
        SUPABASE_AUDIO_URL,
        SUPABASE_AUDIO_KEY
      );
    });
    for (const rows of batches) {
      if (!Array.isArray(rows)) continue;
      for (const r of rows) {
        const sid = r && r.song_id ? String(r.song_id) : '';
        if (!sid) continue;
        const vec = parseVectorLiteral(r.audio_embedding);
        if (vec) {
          audioVecCache.set(sid, vec, AUDIO_VEC_TTL_MS);
          result.set(sid, vec);
        }
      }
    }
  } catch (err) {
    if (isMissingDbObject(err)) audioVectorAvailable = false;
  }
  return result;
}

async function fetchAudioCandidates(seeds, excludeIds = [], matchCount = 60, negativeSeeds = []) {
  if (!audioVectorAvailable || !SUPABASE_AUDIO_URL || !SUPABASE_AUDIO_KEY || !SUPABASE_URL || !SUPABASE_SERVICE_KEY) return [];
  if (!Array.isArray(seeds) || !seeds.length) return [];
  const posSeeds = [];
  const seenSeedIds = new Set();
  for (const s of seeds) {
    const id = s && s.id != null ? String(s.id) : '';
    if (!id || !isJioSaavnId(id) || seenSeedIds.has(id)) continue;
    seenSeedIds.add(id);
    posSeeds.push(s);
    if (posSeeds.length >= 10) break;
  }
  if (!posSeeds.length) return [];

  const negSeeds = (Array.isArray(negativeSeeds) ? negativeSeeds : [])
    .filter((s) => s && s.id != null && isJioSaavnId(String(s.id)))
    .slice(0, 6);

  try {
    const vecMap = await fetchAudioVectorsMap([
      ...posSeeds.map((s) => String(s.id)),
      ...negSeeds.map((s) => String(s.id))
    ]);
    const centroid = hybridRec.buildAudioCentroid(posSeeds, vecMap, negSeeds, true);
    if (!centroid) return [];

    const matches = await supabaseRpc('match_jiosaavn_audio', {
      query_embedding: toVectorLiteral(Array.from(centroid)),
      match_count: matchCount,
      exclude_ids: (excludeIds || []).slice(0, 150).map(String)
    }, { baseUrl: SUPABASE_AUDIO_URL, apiKey: SUPABASE_AUDIO_KEY });
    const matchedIds = (Array.isArray(matches) ? matches : [])
      .map((m) => m && String(m.song_id || ''))
      .filter(Boolean);
    if (!matchedIds.length) return [];

    const byId = new Map();
    const missingIds = [];
    for (const id of matchedIds) {
      const cached = jioSongCache.get(id);
      if (cached && cached.file) {
        if (cached.isCanonical !== false && cached.is_canonical !== false) byId.set(id, cached);
      } else {
        missingIds.push(id);
      }
    }
    if (missingIds.length) {
      const qIds = missingIds.slice(0, 80).map((id) => encodeURIComponent(id)).join(',');
      let catRows;
      try {
        catRows = await supabaseGet(`jiosaavn_catalog_cache?song_id=in.(${qIds})&is_canonical=neq.false&select=payload,is_canonical`);
      } catch (_) {
        catRows = await supabaseGet(`jiosaavn_catalog_cache?song_id=in.(${qIds})&select=payload`);
      }
      for (const r of (Array.isArray(catRows) ? catRows : [])) {
        if (r && r.is_canonical === false) continue;
        const p = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
        if (p && p.id && p.file && p.isCanonical !== false && p.is_canonical !== false) {
          jioSongCache.set(String(p.id), p, JIO_SONG_CACHE_TTL_MS);
          byId.set(String(p.id), p);
        }
      }
    }

    const out = [];
    const seenCanon = new Set();
    for (const s of posSeeds) {
      const ck = hybridRec.canonicalKeyOf(s);
      if (ck) seenCanon.add(ck);
    }
    for (const id of matchedIds) {
      const s = byId.get(id);
      if (!s) continue;
      const ck = hybridRec.canonicalKeyOf(s);
      if (ck) {
        if (seenCanon.has(ck)) continue;
        seenCanon.add(ck);
      }
      out.push(s);
    }
    return out;
  } catch (err) {
    if (isMissingDbObject(err)) audioVectorAvailable = false;
    return [];
  }
}

// ---------- Local (Postgres trigram) catalog search ----------
// Typo-tolerant search over jiosaavn_catalog_cache via the search_jiosaavn_cache RPC.
// Complements the JioSaavn API: instant, survives upstream failures, fixes typos.
let localSearchAvailable = true;
let localSearchRetryAt = 0;
const LOCAL_SEARCH_TIMEOUT_MS = 1500;

async function searchLocalCatalog(query, limit = 20) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) return [];
  if (!localSearchAvailable) {
    if (Date.now() < localSearchRetryAt) return [];
    localSearchAvailable = true; // migration may have been applied since
  }
  let q = String(query || '').trim().slice(0, 80);
  if (/[\u0900-\u097F\u0A00-\u0A7F]/.test(q)) q = transliterateIndic(q);
  if (q.length < 2) return [];
  try {
    const rows = await supabaseRpc(
      'search_jiosaavn_cache',
      { q, match_count: Math.min(Math.max(Number(limit) || 20, 1), 60) },
      { timeoutMs: LOCAL_SEARCH_TIMEOUT_MS }
    );
    if (!Array.isArray(rows)) return [];
    const out = [];
    for (const r of rows) {
      let payload = r && r.payload;
      if (typeof payload === 'string') {
        try { payload = JSON.parse(payload); } catch (_) { payload = null; }
      }
      if (payload && payload.id && payload.file) out.push(toClientHybridSong(payload));
    }
    return out;
  } catch (err) {
    if (isMissingDbObject(err)) {
      localSearchAvailable = false;
      localSearchRetryAt = Date.now() + 5 * 60 * 1000;
    }
    return [];
  }
}

/**
 * Answer structured queries ("songs by artist", artist name, album, language, year/decade)
 * directly from jiosaavn_catalog_cache, ordered by popularity.
 */
async function searchCatalogByIntent(intentInfo, limit = 25) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY || !pgvectorCacheAvailable || !intentInfo) return [];
  const filters = ['file_url=not.is.null', 'file_url=neq.'];
  let hasStructured = false;

  if (intentInfo.artistTarget) {
    filters.push(`artist=ilike.*${encodeURIComponent(intentInfo.artistTarget)}*`);
    hasStructured = true;
  } else if (intentInfo.albumTarget) {
    filters.push(`album=ilike.*${encodeURIComponent(intentInfo.albumTarget)}*`);
    hasStructured = true;
  }
  if (intentInfo.languages && intentInfo.languages.length) {
    const lq = intentInfo.languages.map((l) => `"${l.replace(/"/g, '')}"`).join(',');
    filters.push(`language=in.(${encodeURIComponent(lq)})`);
    hasStructured = true;
  }
  if (intentInfo.yearMin != null) {
    filters.push(`year=gte.${intentInfo.yearMin}`);
    filters.push(`year=lte.${intentInfo.yearMax || intentInfo.yearMin}`);
    hasStructured = true;
  }
  if (!hasStructured) return [];

  try {
    const qs = `jiosaavn_catalog_cache?select=song_id,canonical_key,payload&${filters.join('&')}&order=play_count.desc.nullslast&limit=${Math.min(Math.max(limit, 5), 50)}`;
    const rows = await supabaseGet(qs).catch(() => []);
    return hybridRec.dedupeByCanonicalKey(parseCatalogPayloads(rows)).map(toClientHybridSong);
  } catch (_) {
    return [];
  }
}

async function getSessionModel(forceRefresh = false) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY || !playbackEventsTableAvailable) return null;
  if (!forceRefresh && sessionModelCache.model && Date.now() - sessionModelCache.at < COLLAB_CACHE_TTL_MS) {
    return sessionModelCache.model;
  }
  if (sessionModelInFlight) return sessionModelInFlight;

  sessionModelInFlight = (async () => {
    try {
      const since = new Date(Date.now() - 30 * 86400000).toISOString();
      const rows = await pbEventsGet(
        'user_id,song_id,event_type,listened_ms,duration_ms,created_at',
        `&created_at=gte.${encodeURIComponent(since)}&order=created_at.desc&limit=8000`
      ).catch(() => []);
      const list = Array.isArray(rows) ? rows : [];
      const model = new SessionModel().fit(list);
      sessionModelCache.model = model;
      sessionModelCache.events = list;
      sessionModelCache.at = Date.now();
      return model;
    } catch (_) {
      return null;
    } finally {
      sessionModelInFlight = null;
    }
  })();
  return sessionModelInFlight;
}

// Nightly Item2Vec + SessionModel refit scheduler (runs every 24h, unref'd).
if (SUPABASE_URL && SUPABASE_SERVICE_KEY) {
  const nightlyTimer = setInterval(() => {
    getSessionModel(true).catch(() => {});
  }, 24 * 60 * 60 * 1000);
  if (nightlyTimer.unref) nightlyTimer.unref();
}

// Inverse-User-Frequency (IUF) weighted cosine similar-listeners rail:
// sharing niche favorites counts more than sharing generic top hits, and each
// candidate song accumulates weighted votes across matching listeners.
async function getSimilarListenersRecs(uid, byId, n) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) return [];
  const rows = await supabaseGet(`favorites?select=user_id,song_id&limit=8000`);
  const perUser = new Map();
  const itemFreq = new Map();
  for (const r of rows) {
    if (!r.user_id || !r.song_id) continue;
    const u = String(r.user_id);
    const s = String(r.song_id);
    if (!perUser.has(u)) perUser.set(u, new Set());
    const set = perUser.get(u);
    if (!set.has(s)) {
      set.add(s);
      itemFreq.set(s, (itemFreq.get(s) || 0) + 1);
    }
  }
  const mine = perUser.get(uid);
  if (!mine || mine.size < 2) return [];

  const iuf = (id) => 1 / Math.log1p(itemFreq.get(id) || 1);
  let myNormSq = 0;
  for (const s of mine) {
    const w = iuf(s);
    myNormSq += w * w;
  }
  const myNorm = Math.sqrt(myNormSq) || 1;

  const neighbors = [];
  for (const [other, songs] of perUser) {
    if (other === uid) continue;
    let dot = 0;
    let inter = 0;
    let otherNormSq = 0;
    for (const s of songs) {
      const w = iuf(s);
      otherNormSq += w * w;
      if (mine.has(s)) {
        dot += w * w;
        inter++;
      }
    }
    if (inter < 2) continue;
    const sim = dot / (myNorm * (Math.sqrt(otherNormSq) || 1));
    if (sim >= 0.08) neighbors.push({ sim, songs });
  }
  neighbors.sort((a, b) => b.sim - a.sim);

  const itemVotes = new Map();
  for (const nb of neighbors.slice(0, 12)) {
    for (const id of nb.songs) {
      if (mine.has(id) || !byId.has(id)) continue;
      itemVotes.set(id, (itemVotes.get(id) || 0) + nb.sim * Math.sqrt(iuf(id)));
    }
  }

  const ranked = [...itemVotes.entries()].sort((a, b) => b[1] - a[1]);
  const recs = [];
  const perArtist = new Map();
  for (const [id] of ranked) {
    if (recs.length >= n) break;
    const row = byId.get(id);
    if (!row) continue;
    const aKey = String(row.artist || '?').toLowerCase();
    if ((perArtist.get(aKey) || 0) >= 3) continue;
    perArtist.set(aKey, (perArtist.get(aKey) || 0) + 1);
    recs.push(row);
  }
  return recs.map(toClientSong);
}

function whyTag(song, seeds) {
  const sa = new Set(artistList(song).map((x) => x.toLowerCase()));
  for (const sd of seeds) {
    if (artistList(sd).some((a) => sa.has(String(a).toLowerCase())))
      return 'Same artist as "' + String(sd.title || '').slice(0, 24) + '"';
  }
  const genre = String(song.genre || '').toLowerCase();
  const seed = seeds[0];
  if (genre && seed && String(seed.genre || '').toLowerCase() === genre) return 'Same genre';
  if (genre) return 'Same vibe · ' + genre;
  return 'Popular pick';
}

async function listRecipientTokens(roomId, excludeUserId) {
  // Signed-in players only: user_id is stamped when the JWT session is active
  // (migration-push-users.sql) — anonymous players cannot own device tokens.
  let filter = `battle_players?select=user_id&room_id=eq.${encodeURIComponent(roomId)}&user_id=not.is.null`;
  if (excludeUserId) filter += `&user_id=neq.${encodeURIComponent(excludeUserId)}`;
  const players = await supabaseGet(filter);
  const userIds = [...new Set(players.map((p) => p.user_id).filter(Boolean))];
  if (userIds.length === 0) return { tokens: [], players: [] };
  const rows = await supabaseGet(
    `device_tokens?select=token,user_id&user_id=in.(${userIds.map(encodeURIComponent).join(',')})`
  );
  const seen = new Set();
  const tokens = [];
  for (const r of rows) {
    if (!r.token || seen.has(r.token)) continue;
    seen.add(r.token);
    tokens.push({ token: r.token, userId: r.user_id });
  }
  return { tokens, players: userIds };
}

async function sendFcm(token, roomId, nickname, projectId) {
  const title = `${nickname} joined your room`;
  const body = `Code ${roomId}`;
  const res = await fetch(
    `${FCM_URL}${projectId}/messages:send`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${await fcmAccessToken()}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        message: {
          token,
          notification: { title, body },
          data: { roomId, title, body, type: 'battle_join' },
          android: {
            priority: 'high',
            notification: { channel_id: FCM_CHANNEL_ID, tag: roomId }
          }
        }
      })
    }
  );
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 300);
    throw new Error(`FCM ${res.status}: ${detail}`);
  }
}

app.post('/api/push/join', async (req, res) => {
  try {
    if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
      return res.status(500).json({ error: 'SUPABASE_URL / SUPABASE_SERVICE_KEY not configured on server' });
    }
    const { room_id: roomId, nickname, user_id: joinerId } = req.body || {};
    if (!roomId || typeof roomId !== 'string' || !/^[A-Z0-9]{6}$/.test(roomId)) {
      return res.status(400).json({ error: 'room_id must be a 6-character room code' });
    }
    if (!nickname || typeof nickname !== 'string') {
      return res.status(400).json({ error: 'nickname is required' });
    }

    const { tokens } = await listRecipientTokens(roomId, joinerId);
    if (tokens.length === 0) return res.json({ sent: 0, failed: 0, recipients: 0 });

    const projectId = (() => {
      try { return JSON.parse(GOOGLE_CREDENTIALS).project_id; } catch { return ''; }
    })();
    if (!projectId) throw new Error('GOOGLE_CREDENTIALS missing project_id');

    let sent = 0;
    let failed = 0;
    await Promise.all(tokens.map(async ({ token }) => {
      try {
        await sendFcm(token, roomId, nickname, projectId);
        sent++;
      } catch (err) {
        failed++;
        console.error(`[push] token failed for room ${roomId}:`, err.message);
      }
    }));
    res.json({ sent, failed, recipients: tokens.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/device-tokens', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const actor = await resolveActor(req, req.body || {});
    const { token } = req.body || {};
    if (!actor || !token || typeof token !== 'string') {
      return res.status(400).json({ error: 'user_id and token are required.' });
    }
    const existing = await supabaseGet(
      `device_tokens?select=id&user_id=eq.${encodeURIComponent(actor)}&token=eq.${encodeURIComponent(token)}&limit=1`
    );
    if (!Array.isArray(existing) || existing.length === 0) {
      const ins = await supabaseReq('POST', 'device_tokens', { user_id: actor, token }, { prefer: 'return=minimal' });
      if (!ins.ok) {
        return res.status(ins.status || 500).json({ error: (ins.body && ins.body.message) || 'Could not save device token.' });
      }
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Home feed + Search recommendations ----------

/**
 * GET /api/home?uid=
 * Hybrid Home feed via service-role Supabase reads:
 *   recent  — the user's recently played songs
 *   made    — hybridRec.recommend over the catalog (seeds = last 6 plays,
 *             favorites +1 pop, novelity blend fed 100 recent ids)
 *   listeners — ALS "other listeners also played" (Phase C)
 *   similarListeners — Jaccard favorites-co-occurrence rail (Phase C)
 *   trending— top songs by global 7-day recently_played count (read-side pop,
 *             see supabase/migration-popularity.sql); falls back to newest.
 * Guests (no uid) get the trending rail only. Cached 5 min per user.
 */
app.get('/api/home', async (req, res) => {
  try {
    if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
      return res.status(500).json({ error: 'SUPABASE_URL / SUPABASE_SERVICE_KEY not configured on server' });
    }
    const uid = sanitizeUid(req.query.uid);
    const cacheKey = 'home:' + (uid || 'guest');
    const hit = recCache.get(cacheKey);
    if (hit) return res.json(hit);

    const started = Date.now();
    const catalog = await loadCatalog();
    const byId = new Map(catalog.map((s) => [String(s.id), s]));
    const newest = catalog.slice().sort((a, b) => b.id - a.id).slice(0, 12);

    // Global 7-day play counts — read-side popularity (no songs.play_count).
    const cutoff = new Date(Date.now() - 7 * 86400000).toISOString();
    const recentGlobal = await supabaseGet(
      `recently_played?select=song_id&played_at=gte.${encodeURIComponent(cutoff)}&limit=1000`
    );
    const popCounts = new Map();
    for (const r of recentGlobal) popCounts.set(String(r.song_id), (popCounts.get(String(r.song_id)) || 0) + 1);

    const rails = [];
    const recentDisplaySeeds = [];
    const hybridSeeds = [];
    let recentlyPlayedIds = [];
    const favSet = new Set();
    const userItemWeights = new Map();

    if (uid) {
      // Fetch up to 100 of the user's recent plays + favorites in parallel.
      const [seedRows, favRows] = await Promise.all([
        supabaseGet(
          `recently_played?select=song_id&user_id=eq.${encodeURIComponent(uid)}&order=played_at.desc&limit=100`
        ),
        supabaseGet(`favorites?select=song_id&user_id=eq.${encodeURIComponent(uid)}`).catch(() => [])
      ]);
      for (const r of favRows) {
        if (r.song_id != null) favSet.add(String(r.song_id));
      }

      const seen = new Set();
      for (const r of seedRows) {
        const id = String(r.song_id);
        if (seen.has(id)) continue;
        seen.add(id);
        recentlyPlayedIds.push(id);
        const s = byId.get(id);
        if (s && recentDisplaySeeds.length < 6) {
          recentDisplaySeeds.push(s);
          const idx = hybridSeeds.length;
          const isFav = favSet.has(id);
          hybridSeeds.push(Object.assign({}, s, {
            isFavorite: isFav,
            weight: Math.pow(0.88, idx) * (isFav ? 1.5 : 1.0)
          }));
        }
        userItemWeights.set(id, (userItemWeights.get(id) || 0) + 1);
      }

      // Add up to 3 long-term favorites not in the recent 6 to anchor taste.
      for (const fid of favSet) {
        userItemWeights.set(fid, (userItemWeights.get(fid) || 0) + 2.2);
        if (hybridSeeds.length < 9 && !hybridSeeds.some((x) => String(x.id) === fid)) {
          const s = byId.get(fid);
          if (s) hybridSeeds.push(Object.assign({}, s, { isFavorite: true, weight: 1.35 }));
        }
      }
    }

    if (recentDisplaySeeds.length) {
      rails.push({ id: 'recent', title: 'Recently played', items: recentDisplaySeeds.map(toClientSong) });
    }

    const model = uid ? await getCollabModel() : null;
    let collabRecs = [];
    if (uid && model) {
      collabRecs = model.userRecs(uid, 60, recentlyPlayedIds);
      if (!collabRecs.length && userItemWeights.size) {
        collabRecs = model.foldInUser(userItemWeights, 60, recentlyPlayedIds);
      }
    }

    if (uid && hybridSeeds.length) {
      const pool = catalog.map((s) => {
        const id = String(s.id);
        return Object.assign({}, s, { playCount: (popCounts.get(id) || 0) + (favSet.has(id) ? 1 : 0) });
      });
      const collabScores = new Map(collabRecs.map((r) => [r.id, r.score]));
      const recs = hybridRec.recommend(hybridSeeds, pool, {
        limit: 12,
        recentlyPlayedIds,
        collabScores
      });
      if (recs.length) {
        const names = recentDisplaySeeds.slice(0, 3).map((x) => x.title).filter(Boolean);
        const reason = names.length
          ? 'Because you played "' + names[0] + '"' + (names.length > 1 ? ' +' + (names.length - 1) + ' more' : '')
          : 'Made for you';
        rails.push({
          id: 'made',
          title: 'Made for you',
          reason,
          items: recs.map((r) => ({
            ...toClientSong(r.song),
            match: Math.min(100, Math.round(r.score * 100)),
            why: r.why || whyTag(r.song, hybridSeeds)
          }))
        });
      }
    }

    // ---- Collaborative + IUF Similar-Listeners rails ----
    if (uid) {
      if (collabRecs.length) {
        const items = collabRecs
          .slice(0, 12)
          .map((r) => byId.get(r.id))
          .filter(Boolean)
          .map(toClientSong);
        if (items.length) rails.push({ id: 'listeners', title: 'Listeners also played', items });
      }
      try {
        const similar = await getSimilarListenersRecs(uid, byId, 12);
        if (similar.length) rails.push({ id: 'similarListeners', title: 'Similar listeners', items: similar });
      } catch (err) { /* optional rail */ }
    }

    const trending = catalog
      .map((s) => ({ s, c: popCounts.get(String(s.id)) || 0 }))
      .filter((x) => x.c > 0)
      .sort((a, b) => b.c - a.c)
      .slice(0, 12)
      .map((x) => toClientSong(x.s));
    rails.push({ id: 'trending', title: 'Trending now', items: trending.length ? trending : newest.map(toClientSong) });

    const payload = { rails };
    recCache.set(cacheKey, payload);
    res.set('x-recs-ms', String(Date.now() - started));
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/search/suggest?q=
 * Live Spotify-style typeahead: merges JioSaavn global search (songs, artists,
 * albums, playlists, topQuery), local library catalog, and search_history.
 * Cached 30 s per normalized query while staying backward compatible.
 */
app.get('/api/search/suggest', async (req, res) => {
  try {
    const raw = String(req.query.q || '').trim().slice(0, 60);
    if (!raw) {
      return res.json({
        queries: [],
        songs: [],
        artists: [],
        albums: [],
        genres: [],
        topResult: null,
        artistItems: [],
        albumItems: [],
        playlistItems: []
      });
    }

    const cacheKey = 'sug2:' + normalizeText(raw);
    const cached = suggestCache.get(cacheKey);
    if (cached) return res.json(cached);

    const norm = normalizeText(raw);
    const [catalog, jioAll, jioSongsRaw, localSongs] = await Promise.all([
      loadCatalog().catch(() => []),
      jiosaavnSearchAll(raw).catch(() => null),
      jiosaavnSearchSongs(raw, 6).catch(() => []),
      searchLocalCatalog(raw, 8)
    ]);

    const libScored = (catalog || [])
      .map((s) => ({ s, score: scoreSearchRow(s, norm) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 6)
      .map((x) => toClientHybridSong(x.s));

    const jioSongs = Array.isArray(jioSongsRaw)
      ? jioSongsRaw.map(jiosaavnToSong).filter((s) => s.file).map(toClientHybridSong)
      : [];
    const songs = rankSearchSongs([...jioSongs, ...localSongs, ...libScored], raw, null, 8);

    const artistItems = (jioAll && jioAll.artists && Array.isArray(jioAll.artists.results))
      ? jioAll.artists.results.map(mapSearchArtist).filter(Boolean).slice(0, 4)
      : [];
    const albumItems = (jioAll && jioAll.albums && Array.isArray(jioAll.albums.results))
      ? jioAll.albums.results.map(mapSearchAlbum).filter(Boolean).slice(0, 4)
      : [];
    const playlistItems = (jioAll && jioAll.playlists && Array.isArray(jioAll.playlists.results))
      ? jioAll.playlists.results.map(mapSearchPlaylist).filter(Boolean).slice(0, 4)
      : [];

    const artistSet = new Set(artistItems.map((a) => a.title));
    const albumSet = new Set(albumItems.map((a) => a.title));
    const genreCount = new Map();
    for (const s of [...jioSongs, ...localSongs, ...libScored]) {
      for (const a of artistList(s)) artistSet.add(a);
      if (s.album) albumSet.add(s.album);
      for (const g of String(s.genre || '').split(/[,;/\s]+/)) {
        const v = g.trim();
        if (v) genreCount.set(v, (genreCount.get(v) || 0) + 1);
      }
    }
    const artists = rankStrings([...artistSet], norm, 4);
    const albums = rankStrings([...albumSet], norm, 4);
    const genres = [...genreCount.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([g]) => g);

    // ---- Query suggestions from history (prefix ILIKE + in-memory fuzzy) ----
    let queries = new Map();
    if (SUPABASE_URL && SUPABASE_SERVICE_KEY) {
      try {
        const rows = await supabaseGet(
          `search_history?select=query&query=ilike.${encodeURIComponent(raw)}*&limit=500`
        );
        for (const r of rows) {
          const k = String(r.query || '').trim();
          if (k) queries.set(k, (queries.get(k) || 0) + 1);
        }
      } catch (err) { /* history optional */ }
      if (!queries.size) {
        try {
          const fallback = await supabaseGet(`search_history?select=query&order=searched_at.desc&limit=2000`);
          const m = new Map();
          for (const r of fallback) {
            const k = String(r.query || '').trim();
            if (k) m.set(k, (m.get(k) || 0) + 1);
          }
          queries = m;
        } catch (err) { /* ignore */ }
      }
    }
    const suggestions = [];
    for (const [key, count] of queries) {
      const kn = normalizeText(key);
      if (kn === norm) continue;
      if (tokensMatch(kn, norm)) {
        suggestions.push({ q: key, count });
        if (suggestions.length >= 40) break;
      }
    }
    suggestions.sort((a, b) => b.count - a.count);

    const topResult = pickTopResult(raw, songs, artistItems, albumItems, playlistItems);
    const payload = {
      queries: suggestions.slice(0, 5),
      songs,
      artists,
      albums,
      genres,
      topResult,
      artistItems,
      albumItems,
      playlistItems
    };
    suggestCache.set(cacheKey, payload, SUGGEST_CACHE_TTL_MS);
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/search/recommendations?uid=
 * Search landing chips: hot searches (14-day grouped), personalized artists
 * hydrated from BOTH JioSaavn + library recent plays & favorites, own recent
 * queries, and browsable mood/language categories. Cached 5 min.
 */
app.get('/api/search/recommendations', async (req, res) => {
  try {
    const uid = sanitizeUid(req.query.uid);
    const cacheKey = 'recs:' + (uid || 'guest');
    const hit = recCache.get(cacheKey);
    if (hit) return res.json(hit);

    let hotSearches = [];
    if (SUPABASE_URL && SUPABASE_SERVICE_KEY) {
      try {
        const since = new Date(Date.now() - 14 * 86400000).toISOString();
        const rows = await supabaseGet(
          `search_history?select=query&searched_at=gte.${encodeURIComponent(since)}&limit=1000`
        );
        const m = new Map();
        for (const r of rows) {
          const k = String(r.query || '').trim();
          if (k) m.set(k, (m.get(k) || 0) + 1);
        }
        hotSearches = fuseHotSearches([...m.entries()]).slice(0, 6).map((x) => x.query);
      } catch (err) { /* history is optional */ }
    }

    const personalized = [];
    const recentQueries = [];
    if (uid) {
      try {
        const signals = await hydrateUserSignals(uid);
        const seen = new Set();
        for (const s of signals.allSeeds) {
          for (const a of artistList(s)) {
            const k = a.toLowerCase();
            if (!seen.has(k)) { seen.add(k); personalized.push(a); }
            if (personalized.length >= 6) break;
          }
          if (personalized.length >= 6) break;
        }
      } catch (err) { /* ignore */ }
      if (SUPABASE_URL && SUPABASE_SERVICE_KEY) {
        try {
          const mine = await supabaseGet(
            `search_history?select=query&user_id=eq.${encodeURIComponent(uid)}&order=searched_at.desc&limit=15`
          );
          const seenQ = new Set();
          for (const r of mine) {
            const k = String(r.query || '').trim();
            const kn = normalizeText(k);
            if (k && !seenQ.has(kn)) {
              seenQ.add(kn);
              recentQueries.push(k);
            }
            if (recentQueries.length >= 6) break;
          }
        } catch (err) { /* ignore */ }
      }
    }

    const payload = {
      hotSearches,
      personalized,
      recentQueries,
      categories: BROWSE_CATEGORIES
    };
    recCache.set(cacheKey, payload);
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/search/all?query=&uid=&limit=
 * Unified Spotify-style search returning Top Result, taste re-ranked Songs
 * (JioSaavn + library), Artists, Albums, and Playlists.
 */
app.get('/api/search/all', async (req, res) => {
  try {
    const query = String(req.query.query || req.query.q || '').trim().slice(0, 80);
    const uid = sanitizeUid(req.query.uid);
    const limit = Math.min(Number(req.query.limit) || 20, 40);
    if (!query) {
      return res.json({ topResult: null, didYouMean: null, songs: [], artists: [], albums: [], playlists: [] });
    }

    const initialIntent = parseSearchIntent(query);
    const normKey = initialIntent.normalizedQuery || normalizeText(query);
    const lookupQuery = initialIntent.searchTerms || query;
    const [catalog, signals, localSongs, dbIntentSongs, ctrData] = await Promise.all([
      loadCatalog().catch(() => []),
      uid ? hydrateUserSignals(uid).catch(() => null) : Promise.resolve(null),
      searchLocalCatalog(lookupQuery, Math.min(limit, 20)),
      searchCatalogByIntent(initialIntent, Math.min(limit + 8, 35)),
      getSearchCtrData(normKey).catch(() => null)
    ]);

    let cachedUpstream = jioSearchCache.get('all:' + normKey);
    if (!cachedUpstream) {
      const { expanded, isMood } = expandMoodQuery(query);
      const effectiveQuery = isMood ? expanded : (initialIntent.intent === 'language' || initialIntent.intent === 'year' ? query : lookupQuery);
      let [jioAll, jioSongsRaw] = await Promise.all([
        jiosaavnSearchAll(effectiveQuery).catch(() => null),
        jiosaavnSearchSongs(effectiveQuery, Math.min(limit, 24)).catch(() => [])
      ]);

      let didYouMean = null;
      if ((!Array.isArray(jioSongsRaw) || jioSongsRaw.length === 0) && !isMood) {
        const vocab = [
          ...BROWSE_CATEGORIES,
          ...(catalog || []).flatMap((s) => [s.title, s.artist, s.album].filter(Boolean))
        ];
        const { corrected, changed } = correctQuery(query, vocab);
        if (changed && corrected) {
          didYouMean = corrected;
          [jioAll, jioSongsRaw] = await Promise.all([
            jiosaavnSearchAll(corrected).catch(() => null),
            jiosaavnSearchSongs(corrected, Math.min(limit, 24)).catch(() => [])
          ]);
        }
      }

      cachedUpstream = { jioAll, jioSongsRaw, didYouMean };
      jioSearchCache.set('all:' + normKey, cachedUpstream, JIO_SEARCH_CACHE_TTL_MS);
    }

    const { jioAll, jioSongsRaw, didYouMean } = cachedUpstream;
    const rankQuery = didYouMean || query;

    const libMatches = (catalog || [])
      .map((s) => ({ s, score: scoreSearchRow(s, rankQuery) }))
      .filter((x) => x.score > 1.5)
      .sort((a, b) => b.score - a.score)
      .slice(0, 8)
      .map((x) => toClientHybridSong(x.s));

    const jioSongs = Array.isArray(jioSongsRaw)
      ? jioSongsRaw.map((raw) => {
          const mapped = jiosaavnToSong(raw);
          if (mapped && mapped.id && mapped.file) {
            jioSongCache.set(String(mapped.id), mapped, JIO_SONG_CACHE_TTL_MS);
            queueJioCatalogUpsert(mapped);
          }
          return mapped;
        }).filter((s) => s.file).map(toClientHybridSong)
      : [];

    const artists = (jioAll && jioAll.artists && Array.isArray(jioAll.artists.results))
      ? jioAll.artists.results.map(mapSearchArtist).filter(Boolean).slice(0, 10)
      : [];
    const albums = (jioAll && jioAll.albums && Array.isArray(jioAll.albums.results))
      ? jioAll.albums.results.map(mapSearchAlbum).filter(Boolean).slice(0, 10)
      : [];
    const playlists = (jioAll && jioAll.playlists && Array.isArray(jioAll.playlists.results))
      ? jioAll.playlists.results.map(mapSearchPlaylist).filter(Boolean).slice(0, 10)
      : [];
    const refinedIntent = parseSearchIntent(query, { artists, albums, songs: jioSongs });
    let extraArtistSongs = [];
    if (refinedIntent.intent === 'artist' && refinedIntent.artistTarget && !dbIntentSongs.length) {
      extraArtistSongs = await searchCatalogByIntent(refinedIntent, Math.min(limit, 25)).catch(() => []);
    }

    const taste = signals
      ? buildUserTasteProfile(signals.allSeeds, signals.negativeIds, signals.negativeArtists)
      : null;

    const songs = rankSearchSongs(
      [...dbIntentSongs, ...extraArtistSongs, ...jioSongs, ...localSongs, ...libMatches],
      rankQuery,
      taste,
      limit,
      ctrData,
      refinedIntent
    );
    const topResult = pickTopResult(rankQuery, songs, artists, albums, playlists, refinedIntent);
    const searchId = newSearchId();
    recordSearchEvents(
      songs.slice(0, 20).map((sg, position) => ({
        search_id: searchId,
        user_id: uid,
        query,
        song_id: sg.id,
        item_type: 'song',
        position,
        event_type: 'shown'
      }))
    );

    res.json({ searchId, intent: refinedIntent.intent, topResult, didYouMean: didYouMean || null, songs, artists, albums, playlists });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/search/songs?query=&limit=&uid=
 * Re-ranks JioSaavn song results with lexical + user taste affinity when `uid`
 * is provided, while keeping the upstream `{ success, data: { total, results } }` contract.
 */
app.get('/api/search/songs', async (req, res) => {
  try {
    const query = String(req.query.query || '').trim();
    if (!query) return res.json({ success: true, data: { total: 0, results: [] } });
    const limit = Math.min(Number(req.query.limit) || 20, 40);
    const uid = sanitizeUid(req.query.uid);
    const intentInfo = parseSearchIntent(query);
    const normKey = intentInfo.normalizedQuery || normalizeText(query);
    const [rawResults, signals, ctrData] = await Promise.all([
      jiosaavnSearchSongs(intentInfo.searchTerms || query, limit),
      uid ? hydrateUserSignals(uid).catch(() => null) : Promise.resolve(null),
      getSearchCtrData(normKey).catch(() => null)
    ]);

    let ordered = rawResults;
    if (Array.isArray(rawResults) && rawResults.length) {
      const taste = signals
        ? buildUserTasteProfile(signals.allSeeds, signals.negativeIds, signals.negativeArtists)
        : null;
      const byId = new Map(rawResults.map((r) => [String(r.id), r]));
      const mapped = rawResults.map((r) => {
        const s = jiosaavnToSong(r);
        if (s && s.id && s.file) {
          jioSongCache.set(String(s.id), s, JIO_SONG_CACHE_TTL_MS);
          queueJioCatalogUpsert(s);
        }
        return s;
      });
      if (mapped.length > 1) {
        const ranked = rankSearchSongs(mapped, query, taste, limit, ctrData, intentInfo);
        const rankedIds = new Set(ranked.map((s) => String(s.id)));
        ordered = [
          ...ranked.map((s) => byId.get(String(s.id))).filter(Boolean),
          ...rawResults.filter((r) => !rankedIds.has(String(r.id)))
        ];
      }
    }
    const searchId = newSearchId();
    if (Array.isArray(ordered) && ordered.length) {
      recordSearchEvents(
        ordered.slice(0, 20).map((s, position) => ({
          search_id: searchId,
          user_id: uid,
          query,
          song_id: s.id,
          item_type: 'song',
          position,
          event_type: 'shown'
        }))
      );
    }
    res.json({ success: true, data: { searchId, total: ordered.length, results: ordered } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/cache/stats
 * Introspection for the LRU caches (Phase D: eviction + hit-rate visibility).
 */
app.get('/api/cache/stats', (req, res) => {
  res.json({
    recCache: recCache.stats(),
    suggestCache: suggestCache.stats(),
    jioSearchCache: jioSearchCache.stats(),
    jioSongCache: jioSongCache.stats(),
    sessionSignals: sessionSignalsCache.stats(),
    collab: {
      loaded: !!collabCache.model,
      users: collabCache.model ? collabCache.model.usersCount : 0,
      items: collabCache.model ? collabCache.model.itemsCount : 0,
      lastBuiltAt: collabCache.at || null,
      ttlMs: COLLAB_CACHE_TTL_MS
    }
  });
});

app.get('/api/recommendations/eval', async (req, res) => {
  try {
    const sessModel = await getSessionModel();
    const evalStats = sessModel
      ? sessModel.evaluateReplay(sessionModelCache.events)
      : { totalEvents: 0, sessionsCount: 0, transitionsCount: 0 };
    res.json({
      sessionModel: evalStats,
      collab: {
        loaded: !!collabCache.model,
        users: collabCache.model ? collabCache.model.usersCount : 0,
        items: collabCache.model ? collabCache.model.itemsCount : 0
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/recommendations/backfill-cache', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const [pb, rec, fav, existing] = await Promise.all([
      supabaseGet('playback_events?select=song_id,song_type&song_type=eq.jiosaavn&limit=1000').catch(() => []),
      supabaseGet('recently_played?select=song_id,song_type&song_type=eq.jiosaavn&limit=1000').catch(() => []),
      supabaseGet('favorites?select=song_id,song_type&song_type=eq.jiosaavn&limit=1000').catch(() => []),
      supabaseGet('jiosaavn_catalog_cache?select=song_id&limit=5000').catch(() => [])
    ]);
    const have = new Set((Array.isArray(existing) ? existing : []).map((r) => String(r.song_id)));
    const want = new Set();
    for (const arr of [pb, rec, fav]) {
      if (!Array.isArray(arr)) continue;
      for (const r of arr) {
        const sid = String(r && r.song_id || '');
        if (sid && isJioSaavnId(sid) && !have.has(sid)) want.add(sid);
      }
    }
    const missing = [...want];
    const hydrated = missing.length ? await fetchJioSongsByIds(missing) : [];
    await flushJioCatalogUpserts();
    res.json({ ok: true, missingFound: missing.length, backfilled: hydrated.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const WARM_CATALOG_QUERIES = [
  'hindi hits', 'arijit singh', 'pritam', 'shreya ghoshal', 'atif aslam',
  'punjabi hits', 'diljit dosanjh', 'karan aujla', 'ap dhillon', 'sidhu moose wala',
  'tamil hits', 'anirudh ravichander', 'ar rahman', 'telugu hits', 'thaman s',
  'english hits', 'pop hits', 'hip hop', 'lofi chill', 'romantic hindi',
  'bollywood 90s', 'retro hindi', 'party songs', 'workout', 'sad songs',
  'bengali hits', 'marathi hits', 'kannada hits', 'malayalam hits', 'indie india',
  'sufi', 'indian hip hop', 'badshah', 'jubin nautiyal', 'vishal mishra',
  'kpop', 'rock classics', 'edm', '2024 hits', '2025 hits'
];

let warmCatalogInFlight = null;
async function warmJioCatalog() {
  if (!pgvectorCacheAvailable || !SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
    return { skipped: true, reason: 'db_unavailable' };
  }
  if (warmCatalogInFlight) return warmCatalogInFlight;
  warmCatalogInFlight = (async () => {
    const started = Date.now();
    const batches = await parallelLimit(WARM_CATALOG_QUERIES, 2, async (q) => {
      const rows = await jiosaavnSearchSongs(q, 25).catch(() => []);
      await new Promise((r) => setTimeout(r, 120));
      return rows;
    });
    const seenIds = new Set();
    for (const batch of batches) {
      if (!Array.isArray(batch)) continue;
      for (const raw of batch) {
        const s = jiosaavnToSong(raw);
        if (s && s.id && s.file) {
          const sid = String(s.id);
          if (!seenIds.has(sid)) {
            seenIds.add(sid);
            queueJioCatalogUpsert(s);
          }
        }
      }
      if (pendingJioCatalogUpserts.size >= 80) {
        await flushJioCatalogUpserts();
      }
    }
    await flushJioCatalogUpserts();
    return { ok: true, fetchedUnique: seenIds.size, ms: Date.now() - started };
  })().finally(() => {
    warmCatalogInFlight = null;
  });
  return warmCatalogInFlight;
}

app.post('/api/recommendations/warm-catalog', async (req, res) => {
  try {
    const result = await warmJioCatalog();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Auto-warm jiosaavn_catalog_cache gently 45s after startup if under 1,500 rows (Render free-tier safe).
if (SUPABASE_URL && SUPABASE_SERVICE_KEY) {
  const t = setTimeout(async () => {
    try {
      const sample = await supabaseGet('jiosaavn_catalog_cache?select=song_id&limit=1500').catch(() => []);
      if (Array.isArray(sample) && sample.length < 1500) {
        const res = await warmJioCatalog();
        console.log('[pgvector] auto-warm catalog:', JSON.stringify(res));
      }
    } catch (_) {}
  }, 45000);
  if (t.unref) t.unref();
}

/**
 * POST /api/events/search
 * Log executed search -> search_history and invalidate user search recs cache.
 */
app.post('/api/events/search', async (req, res) => {
  try {
    const body = req.body || {};
    const rawQuery = String(body.query || '').trim().slice(0, 60);
    if (!rawQuery) return res.status(400).json({ error: 'query is required' });

    const clickedId = body.clicked_id ? String(body.clicked_id).trim() : '';
    const clickedType = body.clicked_type ? String(body.clicked_type).trim().toLowerCase() : 'song';
    const rawRank = body.position ?? body.clicked_rank;
    const clickedRank = Math.max(0, Number(rawRank) || 0);
    if (clickedId) {
      const normQ = normalizeText(rawQuery);
      let map = searchCtrMap.get(normQ);
      if (!map) {
        map = new Map();
        searchCtrMap.set(normQ, map);
      }
      const rankWeight = 1 + Math.min(0.5, clickedRank * 0.1);
      map.set(clickedId, (map.get(clickedId) || 0) + rankWeight);
    }

    const user_id = await resolveActor(req, body);
    if (clickedId) {
      recordSearchEvents([{
        search_id: body.search_id,
        user_id,
        query: rawQuery,
        song_id: clickedId,
        item_type: clickedType,
        position: clickedRank,
        event_type: 'clicked'
      }]);
    }
    if (!clickedId && SUPABASE_URL && SUPABASE_SERVICE_KEY) {
      try {
        await supabasePost('search_history', { user_id, query: rawQuery });
      } catch (err) { /* best effort */ }
    }
    if (user_id) recCache.delete('recs:' + user_id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * DELETE /api/events/search?uid=&query=
 * Remove a recent search entry (or all user recent searches if query omitted).
 */
app.delete('/api/events/search', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const actor = await resolveActor(req, req.body || { user_id: req.query.uid });
    if (!actor) return res.status(400).json({ error: 'user_id is required' });
    const q = String(req.query.query || (req.body && req.body.query) || '').trim();
    let filter = `search_history?user_id=eq.${encodeURIComponent(actor)}`;
    if (q) filter += `&query=eq.${encodeURIComponent(q)}`;
    await supabaseReq('DELETE', filter);
    recCache.delete('recs:' + actor);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/events/play
 * Implicit engagement telemetry (`play`, `complete`, `skip`) so skips demote
 * undesired tracks via negative seeds and completions/repeats strengthen taste.
 */
const LISTEN_ENDINGS = ['complete', 'skip', 'next', 'stop', 'abandon', 'error'];

// Final outcome of a listen. The app logs `play` at ~25 s; call this when the track ends or is
// left, with the FINAL listened_ms. It finalises the matching `play` row (by play_id, or the
// latest unfinished play of this song in the last 60 min) so "listened a while, then left"
// becomes a real negative and finished listens are not double counted.
app.post('/api/events/listen-end', async (req, res) => {
  try {
    const body = req.body || {};
    const actor = await resolveActor(req, body);
    const songId = body.song_id != null ? String(body.song_id).trim() : '';
    const endedBy = String(body.ended_by || '').toLowerCase();
    if (!actor || !songId || !LISTEN_ENDINGS.includes(endedBy)) {
      return res.status(400).json({ error: 'user_id, song_id and ended_by (' + LISTEN_ENDINGS.join('|') + ') are required' });
    }
    const durationMs = Math.min(6 * 3600000, Math.max(0, Math.round(Number(body.duration_ms) || 0)));
    let listenedMs = Math.min(6 * 3600000, Math.max(0, Math.round(Number(body.listened_ms) || 0)));
    if (durationMs > 0) listenedMs = Math.min(listenedMs, Math.round(durationMs * 1.1));

    let updated = false;
    let matchedQuery = body.query ? String(body.query).trim() : null;
    let matchedPos = Number.isFinite(Number(body.position)) ? Number(body.position) : 0;
    if (SUPABASE_URL && SUPABASE_SERVICE_KEY && playbackEventsTableAvailable) {
      const u = encodeURIComponent(actor);
      const where = body.play_id
        ? `user_id=eq.${u}&play_id=eq.${encodeURIComponent(String(body.play_id).slice(0, 64))}&event_type=eq.play`
        : `user_id=eq.${u}&song_id=eq.${encodeURIComponent(songId)}&event_type=eq.play&ended_by=is.null` +
          `&created_at=gte.${encodeURIComponent(new Date(Date.now() - 60 * 60000).toISOString())}`;
      try {
        const rows = await supabaseGet(`playback_events?select=id,query,position&${where}&order=created_at.desc&limit=1`);
        if (Array.isArray(rows) && rows[0] && rows[0].id) {
          if (!matchedQuery && rows[0].query) matchedQuery = rows[0].query;
          if (body.position == null && rows[0].position != null) matchedPos = Number(rows[0].position) || 0;
          const patch = { listened_ms: listenedMs, ended_by: endedBy };
          if (durationMs > 0) patch.duration_ms = durationMs;
          const r = await supabaseReq('PATCH', `playback_events?id=eq.${encodeURIComponent(rows[0].id)}`, patch, { prefer: 'return=minimal' });
          updated = !!r.ok;
          if (!r.ok) console.log('[listen-end] patch failed:', r.status, String(r.text || '').slice(0, 160));
        }
      } catch (err) {
        if (isMissingDbObject(err)) playbackEventsTableAvailable = false;
        else if (/42703|PGRST204|column/i.test(String(err && err.message))) playbackEndedByAvailable = false;
        else console.log('[listen-end] error:', String(err && err.message || err));
      }
    }

    // keep this session's in-memory taste in step with the final outcome
    const ratio = durationMs > 0 ? listenedMs / durationMs : null;
    if (['skip', 'next', 'stop', 'abandon'].includes(endedBy) && ratio !== null && ratio < 0.3 && listenedMs >= feedback.TAP_MS) {
      const state = getOrCreateSessionSignals(actor);
      const snap = snapshotRowToSong(songId, isJioSaavnId(songId) ? 'jiosaavn' : 'library', body.song_snapshot, new Map());
      const prev = state.skips.get(songId) || { song: snap, count: 0, at: 0 };
      state.skips.set(songId, { song: snap || prev.song, count: prev.count + 1, at: Date.now() });
      invalidateUserRecs(actor);
    }
    if (endedBy === 'complete' && matchedQuery) {
      recordSearchEvents([{
        search_id: body.search_id,
        user_id: actor,
        query: matchedQuery,
        song_id: songId,
        item_type: 'song',
        position: matchedPos,
        event_type: 'completed'
      }]);
    }
    res.json({ ok: true, updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/events/play', async (req, res) => {
  try {
    const body = req.body || {};
    const actor = await resolveActor(req, body);
    const songId = body.song_id != null ? String(body.song_id).trim() : '';
    const eventType = String(body.event_type || body.event || 'play').toLowerCase();
    const songType = String(body.song_type || (isJioSaavnId(songId) ? 'jiosaavn' : 'library'));
    const durationMs = Math.min(6 * 3600000, Math.max(0, Math.round(Number(body.duration_ms) || 0)));
    let listenedMs = Math.min(6 * 3600000, Math.max(0, Math.round(Number(body.listened_ms) || 0)));
    if (durationMs > 0) listenedMs = Math.min(listenedMs, Math.round(durationMs * 1.1)); // seek/loop glitches
    const validEvents = ['play', 'complete', 'skip', 'dislike', 'queue', 'repeat', 'download'];
    if (!actor || !songId || !validEvents.includes(eventType)) {
      return res.status(400).json({ error: 'user_id, song_id, and valid event_type are required' });
    }

    const state = getOrCreateSessionSignals(actor);
    const parsedSnap = snapshotRowToSong(songId, songType, body.song_snapshot, new Map());

    if (eventType === 'skip' || eventType === 'dislike') {
      const prev = state.skips.get(songId) || { song: parsedSnap, count: 0, at: 0 };
      const bump = eventType === 'dislike' ? 2 : 1;
      state.skips.set(songId, { song: parsedSnap || prev.song, count: prev.count + bump, at: Date.now() });
      if (parsedSnap) {
        for (const a of artistList(parsedSnap)) {
          const ak = normalizeText(a);
          if (ak) state.skippedArtists.set(ak, (state.skippedArtists.get(ak) || 0) + bump);
        }
      }
      recCache.delete('jhome:' + actor);
      recCache.delete('recs:' + actor);
    } else {
      state.skips.delete(songId);
      const prev = state.plays.get(songId) || { song: parsedSnap, count: 0, completed: false, lastAt: 0 };
      state.plays.set(songId, {
        song: parsedSnap || prev.song,
        count: prev.count + 1,
        completed: prev.completed || eventType === 'complete' || eventType === 'repeat',
        lastAt: Date.now()
      });
    }

    if (parsedSnap && parsedSnap.file) {
      queueJioCatalogUpsert(parsedSnap);
    }

    if (SUPABASE_URL && SUPABASE_SERVICE_KEY) {
      if (playbackEventsTableAvailable) {
        const baseRow = {
          user_id: actor,
          song_id: songId,
          song_type: songType,
          event_type: eventType,
          listened_ms: listenedMs,
          duration_ms: durationMs
        };
        const ctxRow = {
          ...baseRow,
          session_id: body.session_id ? String(body.session_id).slice(0, 64) : null,
          source: body.source ? String(body.source).slice(0, 32) : null,
          position: Number.isFinite(Number(body.position)) ? Number(body.position) : null,
          query: body.query ? String(body.query).slice(0, 80) : null
        };
        const endedBy = LISTEN_ENDINGS.includes(String(body.ended_by || '').toLowerCase())
          ? String(body.ended_by).toLowerCase() : null;
        const fullRow = {
          ...ctxRow,
          play_id: body.play_id ? String(body.play_id).slice(0, 64) : null,
          ended_by: endedBy
        };
        // insert with every column; on "unknown column" fall back v4 -> v2 -> base
        supabasePost('playback_events', fullRow).catch((err) => {
          const msg = String(err && err.message || err);
          if (isMissingDbObject(err)) {
            playbackEventsTableAvailable = false;
          } else if (/42703|PGRST204|column/i.test(msg)) {
            supabasePost('playback_events', ctxRow).catch((err2) => {
              if (/42703|PGRST204|column/i.test(String(err2 && err2.message))) {
                supabasePost('playback_events', baseRow).catch(() => {});
              } else {
                console.log('[playback_events] insert error:', String(err2 && err2.message || err2));
              }
            });
          } else {
            console.log('[playback_events] insert error:', msg);
          }
        });
      }
      if (eventType === 'play' || eventType === 'complete') {
        const eventQuery = body.query ? String(body.query).trim().slice(0, 80) : null;
        const eventPos = Number.isFinite(Number(body.position)) ? Number(body.position) : 0;
        if (eventQuery) {
          recordSearchEvents([{
            search_id: body.search_id,
            user_id: actor,
            query: eventQuery,
            song_id: songId,
            item_type: 'song',
            position: eventPos,
            event_type: eventType === 'complete' ? 'completed' : 'played'
          }]);
        }
        supabaseReq('POST', 'recently_played?on_conflict=user_id,song_id', {
          user_id: actor,
          song_id: songId,
          song_type: songType,
          song_snapshot: body.song_snapshot || null,
          played_at: new Date().toISOString()
        }, { prefer: 'resolution=merge-duplicates,return=minimal' }).catch(() => {});
        invalidateUserRecs(actor);
      }
    }

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- JioSaavn Home rails (recommendations) ----------
// Builds recommendation rails from the embedded JioSaavn API so the frontend
// Home view shows fresh, music-first rails. Personalized "Made for you" uses
// the user's recent JioSaavn song plays (song suggestions); "Trending now" is
// a curated set of searches. Guests always get the trending rail. Cached 5 min.

async function jiosaavnRequest(path) {
  const hono = await jiosaavnAppPromise;
  if (!hono) throw new Error('JioSaavn API not loaded on this server');
  const res = await hono.request('http://localhost' + path);
  if (!res.ok) {
    const text = await res.text();
    throw new Error('JioSaavn ' + res.status + ': ' + text.slice(0, 200));
  }
  return res.json();
}

// Map a JioSaavn SongModel to the client's Player song shape, enriching it
// with extra features (year, genre, play_count) for the hybrid recommender.
function jiosaavnToSong(s) {
  const primary = (s.artists && Array.isArray(s.artists.primary)) ? s.artists.primary : [];
  const featured = (s.artists && Array.isArray(s.artists.all)) ? s.artists.all : [];
  const img = Array.isArray(s.image) ? s.image : [];
  const dl = Array.isArray(s.downloadUrl) ? s.downloadUrl : [];
  const cover = (img.find((d) => /500x500/.test(d.quality)) || img[img.length - 1] || {}).url || '';
  const file = (dl.find((d) => /320kbps/.test(d.quality))
    || dl.find((d) => /160kbps/.test(d.quality))
    || dl.find((d) => /96kbps/.test(d.quality))
    || dl.find((d) => /48kbps/.test(d.quality))
    || dl[dl.length - 1] || {}).url || '';

  // Genre/mood: fall back to the track type / subtitle when no explicit genre.
  let genre = (s.more_info && s.more_info.genre) || s.genre || '';
  if (!genre) {
    const subtitle = String(s.subtitle || '').toLowerCase();
    if (/hindi|bollywood/i.test(subtitle)) genre = 'Bollywood';
    else if (/tamil/i.test(subtitle)) genre = 'Tamil';
    else if (/telugu/i.test(subtitle)) genre = 'Telugu';
    else if (/punjabi/i.test(subtitle)) genre = 'Punjabi';
    else if (/pop/i.test(subtitle)) genre = 'Pop';
    else if (/rock/i.test(subtitle)) genre = 'Rock';
    else genre = s.language || '';
  }

  return {
    id: s.id,
    title: (s.name || 'Untitled').replace(/&quot;/g, '"').replace(/&amp;/g, '&'),
    artist: primary.map((a) => a.name).filter(Boolean).join(', '),
    artistList: primary.map((a) => a.name).filter(Boolean),
    artistIds: primary.map((a) => a && a.id ? String(a.id) : '').filter(Boolean),
    album: (s.album && s.album.name) || (s.more_info && s.more_info.album) || '',
    albumId: (s.album && s.album.id) ? String(s.album.id) : '',
    duration: Number(s.duration) || Number((s.more_info && s.more_info.duration)) || 0,
    file,
    cover,
    language: s.language || '',
    year: s.year || (s.more_info && s.more_info.year) || '',
    genre,
    subtitle: s.subtitle || '',
    type: s.type || '',
    label: (s.more_info && s.more_info.label) || '',
    playCount: Number(s.playCount ?? s.play_count) || 0,
    hasLyrics: !!s.hasLyrics,
    featured_artists: featured.filter((a) => a && !primary.includes(a)).map((a) => a.name).filter(Boolean),
    isJioSaavn: true
  };
}

async function jiosaavnSearchAll(query) {
  const body = await jiosaavnRequest('/api/search?query=' + encodeURIComponent(query));
  return (body && body.data) ? body.data : null;
}

async function jiosaavnSearchSongs(query, limit) {
  const body = await jiosaavnRequest('/api/search/songs?query=' + encodeURIComponent(query) + '&limit=' + (limit || 10));
  return (body.data && Array.isArray(body.data.results)) ? body.data.results : [];
}

async function jiosaavnSongSuggestions(songId, limit = 10) {
  const body = await jiosaavnRequest('/api/songs/' + encodeURIComponent(songId) + '/suggestions?limit=' + limit);
  return Array.isArray(body.data) ? body.data : [];
}

async function parallelLimit(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      try {
        results[idx] = await fn(items[idx], idx);
      } catch (err) {
        results[idx] = null;
      }
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, worker);
  await Promise.all(workers);
  return results;
}

async function fetchJioSongsByIds(ids) {
  const out = [];
  const missing = [];
  for (const rawId of ids) {
    const id = String(rawId || '');
    if (!id) continue;
    const cached = jioSongCache.get(id);
    if (cached) {
      if (cached.file) out.push(cached);
    } else {
      missing.push(id);
    }
  }
  if (missing.length) {
    const chunks = [];
    for (let i = 0; i < missing.length; i += 10) chunks.push(missing.slice(i, i + 10));
    const batches = await parallelLimit(chunks, 4, async (chunk) => {
      const body = await jiosaavnRequest('/api/songs?ids=' + encodeURIComponent(chunk.join(',')));
      return Array.isArray(body.data) ? body.data : [];
    });
    for (const raws of batches) {
      if (!Array.isArray(raws)) continue;
      for (const raw of raws) {
        const s = jiosaavnToSong(raw);
        if (s && s.id) {
          jioSongCache.set(String(s.id), s, JIO_SONG_CACHE_TTL_MS);
          if (s.file) {
            out.push(s);
            queueJioCatalogUpsert(s);
          }
        }
      }
    }
  }
  return out;
}

// JioSaavn song tokens are short alphanumeric strings (e.g. "YiVML4Zo");
// the old Supabase catalog used numeric ids. Only treat non-numeric tokens as seedable.
function isJioSaavnId(v) { return /^[A-Za-z0-9]{4,12}$/.test(String(v)) && !/^\d+$/.test(String(v)); }

const TRENDING_QUERIES = ['hindi hits', 'english hits', 'pop', 'love songs', 'party', 'punjabi', 'tamil hits', 'retro'];

// ---------- Song Pushes (Community Picks / Boost) ----------

function isMissingPushesTable(r) {
  if (!r) return false;
  const txt = String(r.text || (r.body && r.body.message) || '');
  return r.status === 404 || /song_pushes|PGRST205|42P01/i.test(txt);
}

async function getPushStatsForSong(songId, uid = null) {
  const r = await supabaseReq(
    'GET',
    'song_pushes?select=user_id&song_id=eq.' + encodeURIComponent(songId)
  );
  if (!r.ok) {
    if (isMissingPushesTable(r)) return { pushed: false, distinctPushers: 0, showCount: false, migrationRequired: true };
    throw new Error((r.body && r.body.message) || r.text || 'Failed to read pushes');
  }
  const rows = Array.isArray(r.body) ? r.body : [];
  const distinct = new Set(rows.map((x) => x.user_id).filter(Boolean));
  const distinctPushers = distinct.size;
  return {
    pushed: !!(uid && distinct.has(uid)),
    distinctPushers,
    showCount: distinctPushers >= 3
  };
}

async function getCommunityPushedSongs(excludeIds = new Set()) {
  const r = await supabaseReq(
    'GET',
    'song_pushes?select=song_id,user_id,snapshot,created_at&order=created_at.desc&limit=200'
  );
  if (!r.ok || !Array.isArray(r.body)) return [];
  const now = Date.now();
  const bySong = new Map();
  for (const row of r.body) {
    const sid = String(row.song_id || '');
    if (!sid || excludeIds.has(sid)) continue;
    const snap = row.snapshot;
    if (!snap || !snap.fileUrl) continue;
    let entry = bySong.get(sid);
    if (!entry) {
      entry = { song: snap, users: new Set(), score: 0 };
      bySong.set(sid, entry);
    }
    entry.users.add(row.user_id);
    const ageHours = Math.max(0, (now - new Date(row.created_at).getTime()) / 3600000);
    const decay = Math.exp(-ageHours / 72);
    const playPenalty = 1 / Math.log10(10 + (Number(snap.playCount) || 0));
    entry.score += decay * playPenalty;
  }
  const ranked = Array.from(bySong.values())
    .sort((a, b) => b.score - a.score)
    .map((e) => ({
      ...e.song,
      why: e.users.size >= 3 ? `${e.users.size} listeners boosted this` : 'Boosted by listeners'
    }));
  // Cold-start guard: only show Community Picks rail once >= 3 distinct pushed songs exist
  return ranked.length >= 3 ? ranked : [];
}

app.get('/api/songs/:songId/push', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const songId = String(req.params.songId || '').trim();
    if (!songId) return res.status(400).json({ error: 'songId is required' });
    const user = await getAuthedUser(req).catch(() => null);
    const stats = await getPushStatsForSong(songId, user && user.id);
    res.json({ ok: true, ...stats });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/songs/:songId/push', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const user = await getAuthedUser(req);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    const songId = String(req.params.songId || '').trim();
    if (!songId) return res.status(400).json({ error: 'songId is required' });

    const b = req.body || {};
    const pct = Number(b.listened_pct ?? b.listenedPct ?? 0);
    if (!Number.isFinite(pct) || pct < 0.5) {
      return res.status(400).json({
        error: 'Listen to at least 50% of the song before boosting it.'
      });
    }

    // Daily push limit (5 pushes per 24h)
    const sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const dailyRes = await supabaseReq(
      'GET',
      'song_pushes?select=song_id&user_id=eq.' + encodeURIComponent(user.id) +
        '&created_at=gte.' + encodeURIComponent(sinceIso)
    );
    if (dailyRes.ok && Array.isArray(dailyRes.body)) {
      const alreadyPushed = dailyRes.body.some((x) => String(x.song_id) === songId);
      if (!alreadyPushed && dailyRes.body.length >= 5) {
        return res.status(429).json({ error: 'Daily boost limit reached (5 per day).' });
      }
    }

    const up = await supabaseReq(
      'POST',
      'song_pushes?on_conflict=user_id,song_id',
      {
        user_id: user.id,
        song_id: songId,
        source: b.source ? String(b.source).slice(0, 40) : null,
        listened_pct: Math.min(1, Math.max(0.5, pct)),
        snapshot: b.snapshot || null
      },
      { prefer: 'resolution=merge-duplicates,return=representation' }
    );
    if (!up.ok) {
      if (isMissingPushesTable(up)) {
        return res.json({ ok: true, pushed: true, distinctPushers: 1, showCount: false, migrationRequired: true });
      }
      return res.status(up.status || 500).json({ error: (up.body && up.body.message) || up.text || 'Could not boost song' });
    }
    invalidateUserRecs(user.id);
    const stats = await getPushStatsForSong(songId, user.id);
    res.json({ ok: true, ...stats });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/songs/:songId/push', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const user = await getAuthedUser(req);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    const songId = String(req.params.songId || '').trim();
    const del = await supabaseReq(
      'DELETE',
      'song_pushes?user_id=eq.' + encodeURIComponent(user.id) + '&song_id=eq.' + encodeURIComponent(songId)
    );
    if (!del.ok && !isMissingPushesTable(del)) {
      return res.status(del.status || 500).json({ error: (del.body && del.body.message) || 'Could not remove boost' });
    }
    invalidateUserRecs(user.id);
    const stats = await getPushStatsForSong(songId, user.id).catch(() => ({ pushed: false, distinctPushers: 0, showCount: false }));
    res.json({ ok: true, ...stats });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/jiosaavn/home', async (req, res) => {
  try {
    const uid = sanitizeUid(req.query.uid);
    const cacheKey = 'jhome:' + (uid || 'guest');
    const hit = recCache.get(cacheKey);
    if (hit) return res.json(hit);

    const started = Date.now();
    const rails = [];

    // ---------- Gather hydrated seeds + session skips + collaborative weights ----------
    const [catalog, signals] = await Promise.all([
      loadCatalog().catch(() => []),
      uid ? hydrateUserSignals(uid).catch(() => null) : Promise.resolve(null)
    ]);
    const allSeeds = (signals && signals.allSeeds) ? signals.allSeeds : [];
    const negativeSeeds = (signals && signals.negativeSeeds) ? signals.negativeSeeds : [];
    const recentPlayedIds = (signals && signals.recentPlayedIds) ? signals.recentPlayedIds : [];
    const userItemWeights = (signals && signals.userItemWeights) ? signals.userItemWeights : new Map();

    // ---------- Build personalized candidate queries vs decoupled global Trending pool ----------
    const langQuery = {
      hindi: 'hindi hits', tamil: 'tamil hits', telugu: 'telugu hits', punjabi: 'punjabi hits',
      english: 'english hits', bengali: 'bengali hits', marathi: 'marathi hits',
      kannada: 'kannada hits', malayalam: 'malayalam hits'
    };
    const genreQuery = {
      pop: 'pop songs', rock: 'rock songs', bollywood: 'hindi hits', retro: 'retro hits',
      'old hindi': 'retro', party: 'party', romantic: 'love songs', sad: 'sad songs'
    };
    const dynamicQueries = [];
    for (const sd of allSeeds) {
      const lang = String(sd.language || '').toLowerCase().trim();
      const genre = String(sd.genre || '').toLowerCase().trim();
      if (lang && langQuery[lang]) dynamicQueries.push(langQuery[lang]);
      if (genre && genreQuery[genre]) dynamicQueries.push(genreQuery[genre]);
      const primaryArt = String(sd.artist || '').split(',')[0].trim();
      if (primaryArt && dynamicQueries.length < 6) dynamicQueries.push(primaryArt);
    }
    const personalQuerySet = new Set(dynamicQueries);
    const queriesToFetch = [...new Set([...dynamicQueries, ...TRENDING_QUERIES])].slice(0, 14);
    const suggestionSeedIds = allSeeds
      .filter((s) => s.isJioSaavn || isJioSaavnId(s.id))
      .slice(0, 4)
      .map((s) => String(s.id));

    const [searchBatches, suggestionBatches, model, sessionModel, vectorCandidates, artistAlbumCandidates, langTrendingCandidates, audioCandidates, pushedSongs] = await Promise.all([
      parallelLimit(queriesToFetch, 4, (q) => jiosaavnSearchSongs(q, 14)),
      parallelLimit(suggestionSeedIds, 3, (sid) => jiosaavnSongSuggestions(sid, 10)),
      getCollabModel().catch(() => null),
      getSessionModel().catch(() => null),
      allSeeds.length
        ? fetchPgvectorCandidates(allSeeds, negativeSeeds, recentPlayedIds, 120)
        : Promise.resolve([]),
      allSeeds.length
        ? fetchArtistAlbumCandidates(allSeeds, recentPlayedIds, 45)
        : Promise.resolve([]),
      allSeeds.length
        ? fetchLanguageTrendingCandidates(allSeeds, recentPlayedIds, 45)
        : Promise.resolve([]),
      allSeeds.length
        ? fetchAudioCandidates(allSeeds, recentPlayedIds, 60, negativeSeeds).catch(() => [])
        : Promise.resolve([]),
      getCommunityPushedSongs(new Set()).catch(() => [])
    ]);
    const cooccurCandidates = (allSeeds.length && sessionModel)
      ? await fetchSessionCooccurrenceCandidates(allSeeds, sessionModel, recentPlayedIds, 30)
      : [];

    const seen = new Set();
    const candidatePool = [];
    const trendingSeen = new Set();
    const trendingPool = [];
    const negIdSet = (signals && signals.negativeIds) ? signals.negativeIds : new Set();

    const pushRaw = (raw, intoTrending = false) => {
      const s = jiosaavnToSong(raw);
      if (!s.file) return;
      const sid = String(s.id);
      jioSongCache.set(sid, s, JIO_SONG_CACHE_TTL_MS);
      queueJioCatalogUpsert(s);
      if (intoTrending && !trendingSeen.has(sid) && trendingPool.length < 100) {
        trendingSeen.add(sid);
        trendingPool.push(s);
      }
      if (!seen.has(sid) && !negIdSet.has(sid) && candidatePool.length < 320) {
        seen.add(sid);
        candidatePool.push(s);
      }
    };
    for (const candList of [vectorCandidates, artistAlbumCandidates, cooccurCandidates, langTrendingCandidates, audioCandidates, pushedSongs]) {
      if (!Array.isArray(candList)) continue;
      for (const s of candList) {
        const sid = String(s.id);
        if (!seen.has(sid) && !negIdSet.has(sid) && candidatePool.length < 320) {
          seen.add(sid);
          candidatePool.push(s);
        }
      }
    }
    suggestionBatches.forEach((batch) => {
      if (Array.isArray(batch)) for (const r of batch) pushRaw(r, false);
    });
    searchBatches.forEach((batch, idx) => {
      if (!Array.isArray(batch)) return;
      const q = queriesToFetch[idx];
      const isTrendingQuery = TRENDING_QUERIES.includes(q) || !personalQuerySet.has(q);
      for (const r of batch) pushRaw(r, isTrendingQuery);
    });

    // ---------- Collaborative + Session Sequence scores ----------
    let alsCollabScores = null;
    if (uid && model) {
      let userAls = model.userRecs(uid, 60, recentPlayedIds);
      if (!userAls.length && userItemWeights.size) {
        userAls = model.foldInUser(userItemWeights, 60, recentPlayedIds);
      }
      if (userAls.length) {
        alsCollabScores = new Map(userAls.map((r) => [r.id, r.score]));
      }
    }
    if (uid && sessionModel && recentPlayedIds.length) {
      const sessScores = sessionModel.scoreForSeeds(recentPlayedIds, recentPlayedIds);
      if (sessScores.size) {
        if (!alsCollabScores) alsCollabScores = new Map();
        for (const [sid, sScore] of sessScores) {
          const prev = alsCollabScores.get(sid);
          alsCollabScores.set(sid, prev != null ? (0.6 * prev + 0.4 * sScore) : sScore);
        }
      }
    }

    // ---------- Audio vectors for sonic blending + MMR diversity (Track 4 gated) ----------
    const homeAudioVecMap = (allSeeds.length && candidatePool.length && audioVectorAvailable)
      ? await fetchAudioVectorsMap([
          ...allSeeds.map((s) => s.id),
          ...negativeSeeds.map((s) => s.id),
          ...candidatePool.slice(0, 180).map((s) => s.id)
        ]).catch(() => new Map())
      : new Map();
    const homeAudioVectors = homeAudioVecMap.size ? homeAudioVecMap : null;

    // ---------- Made for you (hybrid scorer + ALS collab fusion + audio + negative seeds + MMR) ----------
    if (allSeeds.length && candidatePool.length) {
      try {
        const recs = hybridRec.recommend(allSeeds, candidatePool, {
          limit: 30, // oversampled; composeRails trims to 12 after freshness/de-dup
          recentlyPlayedIds: recentPlayedIds,
          recentlyPlayedSongs: signals && signals.recentlyPlayedSongs,
          negativeSeeds,
          collabScores: alsCollabScores,
          audioVectors: homeAudioVectors,
          audioWeight: 0.14
        });
        if (recs.length) {
          const seedNames = allSeeds.slice(0, 3).map((x) => x.title).filter(Boolean);
          const reason = seedNames.length
            ? 'Powered by ' + seedNames[0] + (seedNames.length > 1 ? ' +' + (seedNames.length - 1) + ' more' : '')
            : 'Made for you';
          rails.push({
            id: 'made',
            title: 'Made for you',
            reason,
            items: recs.map((r) => ({
              ...toClientHybridSong(r.song),
              match: Math.min(100, Math.round(r.score * 100)),
              why: r.why
            }))
          });
        }
      } catch (err) { /* skip if scoring fails */ }
    }

    // ---------- Spotify-style cluster Daily Mixes ----------
    if (allSeeds.length >= 3 && candidatePool.length >= 8) {
      try {
        const mixes = hybridRec.buildMixes(allSeeds, candidatePool, {
          maxMixes: 2,
          songsPerMix: 12,
          recentlyPlayedIds: recentPlayedIds,
          recentlyPlayedSongs: signals && signals.recentlyPlayedSongs,
          negativeSeeds,
          collabScores: alsCollabScores,
          audioVectors: homeAudioVectors,
          audioWeight: 0.14
        });
        for (const mix of mixes) {
          rails.push({
            id: mix.id,
            title: mix.title,
            reason: mix.reason,
            items: mix.recs.map((r) => ({
              ...toClientHybridSong(r.song),
              match: Math.min(100, Math.round(r.score * 100)),
              why: r.why
            }))
          });
        }
      } catch (err) { /* optional mixes */ }
    }

    // ---------- Anchor rail ("Because you played <top track>") ----------
    if (allSeeds.length && candidatePool.length >= 6) {
      try {
        const anchor = allSeeds[0];
        const anchorRecs = hybridRec.recommend([anchor], candidatePool, {
          limit: 10,
          recentlyPlayedIds: recentPlayedIds,
          recentlyPlayedSongs: signals && signals.recentlyPlayedSongs,
          negativeSeeds,
          collabScores: alsCollabScores,
          audioVectors: homeAudioVectors,
          audioWeight: 0.16,
          diversity: 0.72
        });
        if (anchorRecs.length >= 4) {
          rails.push({
            id: 'because',
            title: 'Because you played ' + anchor.title,
            reason: anchor.artist || anchor.language || 'Similar vibe',
            items: anchorRecs.map((r) => ({
              ...toClientHybridSong(r.song),
              match: Math.min(100, Math.round(r.score * 100)),
              why: r.why
            }))
          });
        }
      } catch (err) { /* optional rail */ }
    }

    // ---------- "Listeners also played" (multi-seed ALS, backfilled from suggestions) ----------
    try {
      const jioSeedItems = allSeeds.filter((s) => s.isJioSaavn || isJioSaavnId(s.id));
      let listenerSongs = [];
      if (model && jioSeedItems.length) {
        const weightedSeeds = jioSeedItems.slice(0, 5).map((s) => ({
          id: String(s.id),
          weight: s.weight || 1
        }));
        const likeThis = model.itemsLike(weightedSeeds, 15, recentPlayedIds)
          .filter((r) => r.score >= 0.05 && !negIdSet.has(String(r.id)))
          .map((r) => r.id);
        if (likeThis.length) {
          listenerSongs = await fetchJioSongsByIds(likeThis);
        }
      }
      if (listenerSongs.length < 6 && suggestionBatches.length) {
        const have = new Set(listenerSongs.map((s) => String(s.id)));
        for (const batch of suggestionBatches) {
          if (!Array.isArray(batch)) continue;
          for (const raw of batch) {
            const s = jiosaavnToSong(raw);
            if (!s.file || have.has(String(s.id)) || negIdSet.has(String(s.id))) continue;
            have.add(String(s.id));
            listenerSongs.push(s);
            if (listenerSongs.length >= 12) break;
          }
          if (listenerSongs.length >= 12) break;
        }
      }
      if (listenerSongs.length) {
        rails.push({
          id: 'listeners',
          title: 'Listeners also played',
          items: listenerSongs.slice(0, 12).map(toClientHybridSong)
        });
      }
    } catch (err) { /* optional rail */ }

    // ---------- Community Picks (underrated tracks boosted by listeners) ----------
    try {
      const pushedSongs = await getCommunityPushedSongs(negIdSet);
      if (pushedSongs.length >= 3) {
        rails.push({
          id: 'community_picks',
          title: 'Community Picks',
          reason: 'Underrated tracks boosted by listeners',
          items: pushedSongs.slice(0, 12)
        });
      }
    } catch (err) { /* optional rail */ }

    // ---------- Trending now (decoupled global hits pool) ----------
    const finalTrendingSource = trendingPool.length ? trendingPool : candidatePool;
    if (finalTrendingSource.length) {
      const trending = finalTrendingSource
        .slice()
        .sort((a, b) => (Number(b.playCount) || 0) - (Number(a.playCount) || 0))
        .slice(0, 48) // oversampled; composeRails trims to 16 after freshness/de-dup
        .map(toClientHybridSong);
      rails.push({ id: 'trending', title: 'Trending now', items: trending });
    }

    if (!rails.length) throw new Error('No JioSaavn rails could be built');

    const rankedRails = rankHomeRails(rails, {
      hasSkipBurst: !!(signals && signals.hasSkipBurst),
      hourBucket: hourBucketOf(Date.now()),
      userHours: (uid && sessionModel && sessionModel.userHours.get(uid)) || null
    });
    // One song per rail, songs already shown to this user move to the back, caps restored.
    const composedRails = composeRails(rankedRails, impressionStore, uid, {
      caps: { made: 12, trending: 16 },
      staleAfter: Number(process.env.FEED_STALE_AFTER) || undefined,
      windowMs: Number(process.env.FEED_STALE_WINDOW_HOURS) ? Number(process.env.FEED_STALE_WINDOW_HOURS) * 3600000 : undefined
    });
    const payload = { rails: composedRails.length ? composedRails : rankedRails };
    recCache.set(cacheKey, payload);
    res.set('x-recs-ms', String(Date.now() - started));
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/jiosaavn/radio?songId=&uid=&limit=&exclude=
 * Spotify Song Radio / Autoplay endpoint: blends JioSaavn /songs/:id/suggestions,
 * ALS itemRecs, artist/language candidate pool, and MMR diversity.
 */
app.get('/api/jiosaavn/radio', async (req, res) => {
  try {
    const songId = String(req.query.songId || '').trim();
    if (!songId) return res.status(400).json({ error: 'songId is required' });
    const uid = sanitizeUid(req.query.uid);
    const limit = Math.min(Number(req.query.limit) || 20, 35);
    const excludeParam = String(req.query.exclude || '')
      .split(',').map((s) => s.trim()).filter(Boolean);
    const recentIdsParam = String(req.query.recentIds || '')
      .split(',').map((s) => s.trim()).filter((x) => x && x !== songId).slice(0, 4);
    const skippedIdsParam = String(req.query.skippedIds || '')
      .split(',').map((s) => s.trim()).filter(Boolean).slice(0, 12);

    const seedLookupIds = [...new Set([songId, ...recentIdsParam, ...skippedIdsParam].filter(isJioSaavnId))];
    const [signals, model, sessionModel, rawSug, seedsFetched] = await Promise.all([
      uid ? hydrateUserSignals(uid).catch(() => null) : Promise.resolve(null),
      getCollabModel().catch(() => null),
      getSessionModel().catch(() => null),
      isJioSaavnId(songId) ? jiosaavnSongSuggestions(songId, 20).catch(() => []) : Promise.resolve([]),
      seedLookupIds.length ? fetchJioSongsByIds(seedLookupIds).catch(() => []) : Promise.resolve([])
    ]);

    const catalog = await loadCatalog().catch(() => []);
    const fetchedById = new Map(seedsFetched.map((s) => [String(s.id), s]));
    const catalogById = new Map((catalog || []).map((s) => [String(s.id), toClientHybridSong(s)]));
    const resolveSong = (id) => fetchedById.get(id) || jioSongCache.get(id) || catalogById.get(id) || null;

    const seedSong = resolveSong(songId);
    const contextSeeds = [];
    if (seedSong) contextSeeds.push(Object.assign({}, seedSong, { weight: 1.4 }));
    recentIdsParam.forEach((rid, idx) => {
      const rs = resolveSong(rid);
      if (rs) contextSeeds.push(Object.assign({}, rs, { weight: Math.max(0.35, 1.0 - idx * 0.2) }));
    });
    if (contextSeeds.length < 3 && signals && Array.isArray(signals.allSeeds)) {
      for (const sd of signals.allSeeds) {
        if (contextSeeds.length >= 5) break;
        if (!contextSeeds.some((x) => String(x.id) === String(sd.id))) {
          contextSeeds.push(Object.assign({}, sd, { weight: Math.min(0.65, sd.weight || 0.5) }));
        }
      }
    }

    const immediateSkippedSongs = [...((signals && signals.negativeSeeds) || [])];
    const immediateSkippedArtists = new Set((signals && signals.immediateSkippedArtists) || []);
    for (const skId of skippedIdsParam) {
      const skSong = resolveSong(skId);
      if (skSong) {
        if (!immediateSkippedSongs.some((x) => String(x.id) === skId)) immediateSkippedSongs.push(skSong);
        const prim = hybridRec.canonicalKeyOf({ title: 'x', artist: skSong.artist }).split('::')[1];
        if (prim) immediateSkippedArtists.add(prim);
      }
    }

    const negIds = new Set([...excludeParam, ...skippedIdsParam, songId]);
    if (signals && signals.negativeIds) {
      for (const nid of signals.negativeIds) negIds.add(nid);
    }

    const radioQueries = [];
    for (const cs of contextSeeds.slice(0, 3)) {
      const primaryArt = String(cs.artist || '').split(',')[0].trim();
      if (primaryArt) radioQueries.push(primaryArt);
      if (cs.language) radioQueries.push(cs.language + ' hits');
    }
    if (!radioQueries.length) radioQueries.push('hindi hits', 'english hits');

    const [queryBatches, vectorCandidates, artistAlbumCandidates, langTrending, cooccurCandidates, audioCandidates, pushedSongs] = await Promise.all([
      parallelLimit([...new Set(radioQueries)].slice(0, 3), 3, (q) => jiosaavnSearchSongs(q, 14)),
      contextSeeds.length ? fetchPgvectorCandidates(contextSeeds, immediateSkippedSongs, [...negIds], 60) : Promise.resolve([]),
      contextSeeds.length ? fetchArtistAlbumCandidates(contextSeeds, [...negIds], 30) : Promise.resolve([]),
      contextSeeds.length ? fetchLanguageTrendingCandidates(contextSeeds, [...negIds], 30) : Promise.resolve([]),
      (contextSeeds.length && sessionModel) ? fetchSessionCooccurrenceCandidates(contextSeeds, sessionModel, [...negIds], 25) : Promise.resolve([]),
      contextSeeds.length ? fetchAudioCandidates(contextSeeds, [...negIds], 50, immediateSkippedSongs).catch(() => []) : Promise.resolve([]),
      getCommunityPushedSongs(negIds).catch(() => [])
    ]);

    const seen = new Set();
    const pool = [];
    const addSongToPool = (s) => {
      if (!s || !s.file) return;
      const id = String(s.id);
      if (negIds.has(id) || seen.has(id)) return;
      seen.add(id);
      pool.push(s);
    };
    const addRaw = (raw) => {
      const s = jiosaavnToSong(raw);
      if (!s.file) return;
      jioSongCache.set(String(s.id), s, JIO_SONG_CACHE_TTL_MS);
      queueJioCatalogUpsert(s);
      addSongToPool(s);
    };
    if (Array.isArray(rawSug)) rawSug.forEach(addRaw);
    queryBatches.forEach((b) => { if (Array.isArray(b)) b.forEach(addRaw); });
    for (const candList of [vectorCandidates, artistAlbumCandidates, cooccurCandidates, langTrending, audioCandidates, pushedSongs]) {
      if (Array.isArray(candList)) candList.forEach(addSongToPool);
    }

    // Immediate skip reaction: push songs by just-skipped artists out of Up Next unless pool would starve
    const filteredPool = immediateSkippedArtists.size
      ? pool.filter((s) => {
          const prim = normalizeText(String(s.artist || '').split(',')[0]);
          return !prim || !immediateSkippedArtists.has(prim);
        })
      : pool;
    const effectivePool = filteredPool.length >= Math.max(limit, 10) ? filteredPool : pool;

    let collabScores = null;
    if (model) {
      const itemLike = model.itemRecs(songId, 25, [...negIds]);
      if (itemLike.length) collabScores = new Map(itemLike.map((r) => [r.id, r.score]));
    }
    if (sessionModel) {
      const sessScores = sessionModel.scoreForSeeds(contextSeeds.map((s) => String(s.id)), [...negIds]);
      if (sessScores.size) {
        if (!collabScores) collabScores = new Map();
        for (const [id, sScore] of sessScores) {
          const prev = collabScores.get(id);
          collabScores.set(id, prev != null ? (0.55 * prev + 0.45 * sScore) : sScore);
        }
      }
    }

    const radioAudioVecMap = (contextSeeds.length && effectivePool.length && audioVectorAvailable)
      ? await fetchAudioVectorsMap([
          ...contextSeeds.map((s) => s.id),
          ...immediateSkippedSongs.map((s) => s.id),
          ...effectivePool.slice(0, 140).map((s) => s.id)
        ]).catch(() => new Map())
      : new Map();
    const radioAudioVectors = radioAudioVecMap.size ? radioAudioVecMap : null;

    let items;
    if (contextSeeds.length && effectivePool.length) {
      const rankedAll = hybridRec.recommend(contextSeeds, effectivePool, {
        limit: limit + 8,
        recentlyPlayedIds: [...excludeParam, ...recentIdsParam],
        recentlyPlayedSongs: signals && signals.recentlyPlayedSongs,
        negativeSeeds: immediateSkippedSongs,
        collabScores,
        audioVectors: radioAudioVectors,
        audioWeight: 0.14,
        diversity: 0.74
      });
      // Inject ~15% song-level exploration (2-3 fresh discovery tracks outside main top cluster)
      const exploreTarget = Math.min(3, Math.max(1, Math.round(limit * 0.15)));
      const core = rankedAll.slice(0, Math.max(0, limit - exploreTarget));
      const coreIds = new Set(core.map((r) => String(r.song.id)));
      const coreArtists = new Set(core.map((r) => normalizeText(String(r.song.artist || '').split(',')[0])));
      const explorePicks = effectivePool
        .filter((s) => !coreIds.has(String(s.id)) && !negIds.has(String(s.id)))
        .filter((s) => {
          const prim = normalizeText(String(s.artist || '').split(',')[0]);
          return !prim || !coreArtists.has(prim);
        })
        .slice(0, exploreTarget)
        .map((s) => ({ song: s, score: 0.62, why: 'Discovery pick' }));

      const merged = [...core];
      explorePicks.forEach((ep, i) => {
        const insertAt = Math.min(merged.length, 3 + i * 5);
        merged.splice(insertAt, 0, ep);
      });
      items = merged.slice(0, limit).map((r) => ({
        ...toClientHybridSong(r.song),
        match: Math.min(100, Math.round(r.score * 100)),
        why: r.why
      }));
    } else {
      items = effectivePool.slice(0, limit).map(toClientHybridSong);
    }

    res.json({
      seed: seedSong ? toClientHybridSong(seedSong) : null,
      items
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/jiosaavn/similar?songId=&uid=&limit=&exclude=
 * Sonic discovery ("Similar songs") blending gated 512-D CLAP audio similarity
 * with metadata similarity (0.65 * audioSim + 0.35 * metadata) and canonical-key dedup.
 * Falls back cleanly to metadata/suggestions if songId lacks an audio embedding.
 */
app.get('/api/jiosaavn/similar', async (req, res) => {
  try {
    const songId = String(req.query.songId || '').trim();
    if (!songId) return res.status(400).json({ error: 'songId is required' });
    const uid = sanitizeUid(req.query.uid);
    const limit = Math.min(Number(req.query.limit) || 20, 35);
    const excludeParam = String(req.query.exclude || '')
      .split(',').map((s) => s.trim()).filter(Boolean);

    const [signals, fetchedSeeds, rawSug, seedAudioVecMap] = await Promise.all([
      uid ? hydrateUserSignals(uid).catch(() => null) : Promise.resolve(null),
      isJioSaavnId(songId) ? fetchJioSongsByIds([songId]).catch(() => []) : Promise.resolve([]),
      isJioSaavnId(songId) ? jiosaavnSongSuggestions(songId, 20).catch(() => []) : Promise.resolve([]),
      isJioSaavnId(songId) ? fetchAudioVectorsMap([songId]).catch(() => new Map()) : Promise.resolve(new Map())
    ]);

    const catalog = await loadCatalog().catch(() => []);
    const catalogById = new Map((catalog || []).map((s) => [String(s.id), toClientHybridSong(s)]));
    const seedSong = fetchedSeeds.find((s) => String(s.id) === songId)
      || jioSongCache.get(songId)
      || catalogById.get(songId)
      || null;

    const negIds = new Set([...excludeParam, songId]);
    const negativeSeeds = (signals && Array.isArray(signals.negativeSeeds)) ? signals.negativeSeeds : [];
    if (signals && signals.negativeIds) {
      for (const nid of signals.negativeIds) negIds.add(nid);
    }

    const seedForQuery = seedSong || { id: songId };
    const [audioCandidates, pgCandidates, artistAlbumCandidates] = await Promise.all([
      fetchAudioCandidates([seedForQuery], [...negIds], 65, negativeSeeds).catch(() => []),
      seedSong ? fetchPgvectorCandidates([seedSong], negativeSeeds, [...negIds], 45).catch(() => []) : Promise.resolve([]),
      seedSong ? fetchArtistAlbumCandidates([seedSong], [...negIds], 25).catch(() => []) : Promise.resolve([])
    ]);

    const seedVec = seedAudioVecMap.get(songId) || null;
    const seenIds = new Set([songId]);
    const pool = [];
    const addSong = (s) => {
      if (!s || !s.file || s.isCanonical === false || s.is_canonical === false) return;
      const id = String(s.id);
      if (negIds.has(id) || seenIds.has(id)) return;
      seenIds.add(id);
      pool.push(s);
    };
    for (const list of [audioCandidates, pgCandidates, artistAlbumCandidates]) {
      if (Array.isArray(list)) list.forEach(addSong);
    }
    if (Array.isArray(rawSug)) {
      for (const raw of rawSug) {
        const s = jiosaavnToSong(raw);
        if (s && s.file) {
          jioSongCache.set(String(s.id), s, JIO_SONG_CACHE_TTL_MS);
          queueJioCatalogUpsert(s);
          addSong(s);
        }
      }
    }
    if (pool.length < 8 && seedSong) {
      const langFallback = await fetchLanguageTrendingCandidates([seedSong], [...negIds], 25).catch(() => []);
      if (Array.isArray(langFallback)) langFallback.forEach(addSong);
    }

    const poolAudioMap = (seedVec && pool.length && audioVectorAvailable)
      ? await fetchAudioVectorsMap([songId, ...pool.slice(0, 140).map((s) => s.id)]).catch(() => new Map())
      : new Map();
    if (seedVec && !poolAudioMap.has(songId)) poolAudioMap.set(songId, seedVec);

    let cleanPool = pool;
    if (poolAudioMap.size) {
      const seenFp = new Set();
      const seedFp = seedVec ? hybridRec.audioVecFingerprint(seedVec) : '';
      if (seedFp) seenFp.add(seedFp);
      cleanPool = pool.filter((s) => {
        const av = poolAudioMap.get(String(s.id));
        if (!av) return true;
        const fp = hybridRec.audioVecFingerprint(av);
        if (!fp || !seenFp.has(fp)) {
          if (fp) seenFp.add(fp);
          return true;
        }
        return false;
      });
    }

    let items;
    if (seedSong && cleanPool.length) {
      const hasAudio = Boolean(seedVec && poolAudioMap.size > 1);
      const recs = hybridRec.recommend([Object.assign({}, seedSong, { weight: 1.4 })], cleanPool, {
        limit,
        recentlyPlayedIds: [...negIds],
        negativeSeeds,
        audioVectors: hasAudio ? poolAudioMap : null,
        audioWeight: hasAudio ? 0.65 : 0,
        diversity: 0.80,
        hardExcludeRecent: true
      });
      items = recs.map((r) => ({
        ...toClientHybridSong(r.song),
        match: Math.min(100, Math.round(r.score * 100)),
        why: r.why || (hasAudio ? 'Sonically similar sound' : 'Similar vibe')
      }));
    } else if (seedVec && cleanPool.length) {
      items = cleanPool
        .map((s) => {
          const av = poolAudioMap.get(String(s.id));
          const sim = av ? Math.max(0, hybridRec.vecArrayDot(seedVec, av)) : 0;
          return { s, sim };
        })
        .sort((a, b) => b.sim - a.sim)
        .slice(0, limit)
        .map(({ s, sim }) => ({
          ...toClientHybridSong(s),
          match: Math.min(100, Math.round(sim * 100)),
          why: 'Sonically similar sound'
        }));
    } else {
      items = cleanPool.slice(0, limit).map((s) => ({
        ...toClientHybridSong(s),
        why: 'Similar vibe'
      }));
    }

    res.json({
      seed: seedSong ? toClientHybridSong(seedSong) : null,
      hasAudioEmbedding: Boolean(seedVec),
      items
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * JioSaavn Album / Artist / Playlist detail wrappers (normalized into HomeSongDto lists
 * without colliding with SoundSip user `/api/playlists`).
 */
app.get('/api/jiosaavn/album', async (req, res) => {
  try {
    const id = String(req.query.id || '').trim();
    if (!id) return res.status(400).json({ error: 'id is required' });
    const body = await jiosaavnRequest('/api/albums?id=' + encodeURIComponent(id));
    const d = (body && body.data) || {};
    const songs = (Array.isArray(d.songs) ? d.songs : [])
      .map(jiosaavnToSong)
      .filter((s) => s.file)
      .map(toClientHybridSong);
    const primaryArtists = (d.artists && Array.isArray(d.artists.primary)) ? d.artists.primary : [];
    const primaryArtist = decodeEntities(
      (primaryArtists[0] && primaryArtists[0].name) ||
      (songs[0] && String(songs[0].artist || '').split(',')[0].trim()) ||
      ''
    );
    const primaryArtistId = String(
      (primaryArtists[0] && primaryArtists[0].id) ||
      (songs[0] && Array.isArray(songs[0].artistIds) && songs[0].artistIds[0]) ||
      ''
    ).trim();
    const year = String(d.year || (songs[0] && songs[0].year) || '').trim();
    res.json({
      id: String(d.id || id),
      title: decodeEntities(d.name || d.title || 'Album'),
      subtitle: year ? `Album • ${year}` : (d.language || 'Album'),
      cover: pickBestImage(d.image),
      type: 'album',
      year,
      primaryArtist,
      primaryArtistId,
      items: songs
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

function formatListenerCount(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M listeners`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K listeners`;
  return `${n} listeners`;
}

app.get('/api/jiosaavn/artist', async (req, res) => {
  try {
    const id = String(req.query.id || '').trim();
    if (!id) return res.status(400).json({ error: 'id is required' });
    const body = await jiosaavnRequest('/api/artists/' + encodeURIComponent(id) + '?songCount=40&albumCount=20');
    const d = (body && body.data) || {};
    const artistTitle = decodeEntities(d.name || 'Artist');
    const artistTitleLower = artistTitle.trim().toLowerCase();
    const rawTracks = [...(Array.isArray(d.topSongs) ? d.topSongs : []), ...(Array.isArray(d.singles) ? d.singles : [])];
    const seen = new Set();
    const items = [];
    const relCounts = new Map();

    for (const r of rawTracks) {
      const s = jiosaavnToSong(r);
      if (!s.file || seen.has(String(s.id))) continue;
      seen.add(String(s.id));
      const clientSong = toClientHybridSong(s);
      items.push(clientSong);

      const rawArtists = [
        ...((r.artists && Array.isArray(r.artists.primary)) ? r.artists.primary : []),
        ...((r.artists && Array.isArray(r.artists.featured)) ? r.artists.featured : [])
      ];
      for (const a of rawArtists) {
        const aName = decodeEntities(a && a.name ? String(a.name) : '').trim();
        const aId = a && a.id ? String(a.id).trim() : '';
        if (!aName || aId === id || aName.toLowerCase() === artistTitleLower) continue;
        const key = aId || aName.toLowerCase();
        const prev = relCounts.get(key) || {
          type: 'artist',
          id: aId || aName,
          title: aName,
          subtitle: 'Artist',
          cover: pickBestImage(a.image) || clientSong.cover || null,
          count: 0
        };
        if (!prev.cover && clientSong.cover) prev.cover = clientSong.cover;
        prev.count += 1;
        relCounts.set(key, prev);
      }
    }

    const seenAlb = new Set();
    const albums = [];
    for (const a of (Array.isArray(d.topAlbums) ? d.topAlbums : [])) {
      const aId = a && a.id ? String(a.id).trim() : '';
      const aTitle = decodeEntities((a && (a.name || a.title)) || '').trim();
      if (!aId || !aTitle || seenAlb.has(aId)) continue;
      seenAlb.add(aId);
      const yr = a.year ? String(a.year).trim() : '';
      albums.push({
        type: 'album',
        id: aId,
        title: aTitle,
        subtitle: yr || (a.language ? String(a.language) : 'Album'),
        cover: pickBestImage(a.image) || null
      });
    }
    if (!albums.length) {
      for (const s of items) {
        const albTitle = String(s.album || '').trim();
        const albId = String(s.albumId || '').trim();
        if (!albTitle || (!albId && seenAlb.has(albTitle.toLowerCase()))) continue;
        const k = albId || albTitle.toLowerCase();
        if (seenAlb.has(k)) continue;
        seenAlb.add(k);
        albums.push({
          type: 'album',
          id: albId || albTitle,
          title: albTitle,
          subtitle: s.year ? String(s.year) : 'Album',
          cover: s.cover || null
        });
        if (albums.length >= 16) break;
      }
    }

    const simFromApi = Array.isArray(d.similarArtists) ? d.similarArtists : [];
    const relatedArtists = simFromApi.length
      ? simFromApi.slice(0, 12).map((a) => ({
          type: 'artist',
          id: String(a.id || a.name || ''),
          title: decodeEntities(a.name || 'Artist'),
          subtitle: 'Artist',
          cover: pickBestImage(a.image) || null
        })).filter((a) => a.id)
      : [...relCounts.values()]
          .sort((a, b) => b.count - a.count)
          .slice(0, 12)
          .map(({ count: _c, ...rest }) => rest);

    const listenerLabel = formatListenerCount(d.fanCount);
    res.json({
      id: String(d.id || id),
      title: artistTitle,
      subtitle: listenerLabel || (d.dominantLanguage || 'Artist'),
      cover: pickBestImage(d.image),
      type: 'artist',
      items,
      albums,
      relatedArtists
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get('/api/jiosaavn/playlist', async (req, res) => {
  try {
    const id = String(req.query.id || '').trim();
    if (!id) return res.status(400).json({ error: 'id is required' });
    const body = await jiosaavnRequest('/api/playlists?id=' + encodeURIComponent(id) + '&limit=40');
    const d = (body && body.data) || {};
    const songs = (Array.isArray(d.songs) ? d.songs : [])
      .map(jiosaavnToSong)
      .filter((s) => s.file)
      .map(toClientHybridSong);
    res.json({
      id: String(d.id || id),
      title: decodeEntities(d.name || d.title || 'Playlist'),
      subtitle: decodeEntities(d.description || d.language || 'Playlist'),
      cover: pickBestImage(d.image),
      type: 'playlist',
      items: songs
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// ============================================
// SoundSip REST API (de-Supabase client)
// --------------------------------------------
// The frontend no longer talks to Supabase directly.
// Every /api route here proxies the service role, so
// RLS is bypassed server-side. Auth routes mirror the
// GoTrue endpoints: the client sends its session's
// access_token back as `Authorization: Bearer ...`,
// which is validated against GoTrue before user-scoped
// writes are allowed.
// ============================================

async function supabaseReq(method, pathAndQuery, body, opts = {}) {
  const headers = {
    apikey: SUPABASE_SERVICE_KEY,
    Authorization: 'Bearer ' + SUPABASE_SERVICE_KEY
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.prefer) headers['Prefer'] = opts.prefer;
  const init = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await fetch(SUPABASE_URL + '/rest/v1/' + pathAndQuery, init);
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch (err) { /* keep null */ }
  return { status: res.status, ok: res.ok, body: parsed, text };
}

function requireSupabase(res) {
  if (SUPABASE_URL && SUPABASE_SERVICE_KEY) return true;
  res.status(500).json({ error: 'SUPABASE_URL / SUPABASE_SERVICE_KEY not configured on server' });
  return false;
}

function uuidOrNull(v) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''))
    ? String(v)
    : null;
}

// Validate the client's JWT against GoTrue and return the user (or null).
async function getAuthedUser(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return null;
  try {
    const res = await fetch(SUPABASE_URL + '/auth/v1/user', {
      headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + token }
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (err) { return null; }
}

// Resolve who is acting: the validated Bearer user wins; otherwise trust a
// well-formed uuid in the body (battle stays anonymous; user tables accept it).
async function resolveActor(req, body = {}) {
  const authed = await getAuthedUser(req);
  if (authed && authed.id) return authed.id;
  return uuidOrNull(body.user_id);
}

// Strict actor check for private user data: requires verified Bearer token
// and rejects mismatched `?uid=` query parameters.
async function requireAuthedActor(req, res) {
  return requireAuthedActorHelper(req, res, getAuthedUser, uuidOrNull);
}

function goTrueHeaders(token) {
  const h = { apikey: SUPABASE_SERVICE_KEY };
  if (token) h.Authorization = 'Bearer ' + token;
  return h;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---------- Auth proxy (GoTrue) ----------

app.post('/api/auth/signup', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const { email, password, username } = req.body || {};
    if (!EMAIL_RE.test(String(email || ''))) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (String(password || '').length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }
    const normalized = String(username || '').toLowerCase().trim();
    if (!/^[a-z0-9_]{3,20}$/.test(normalized)) {
      return res.status(400).json({ error: 'Username must be 3-20 characters: letters, numbers, underscores.' });
    }

    const available = await supabaseGet(
      'profiles?select=id&username=eq.' + encodeURIComponent(normalized) + '&limit=1'
    );
    if (Array.isArray(available) && available.length) {
      return res.status(409).json({ error: 'That username is already taken. Please choose another.' });
    }

    const gtRes = await fetch(SUPABASE_URL + '/auth/v1/signup', {
      method: 'POST',
      headers: goTrueHeaders(),
      body: JSON.stringify({ email, password, data: { username: normalized } })
    });
    const body = await gtRes.json().catch(() => ({}));
    if (!gtRes.ok) {
      return res.status(gtRes.status || 400).json({
        error: body.msg || body.error_description || body.message ||
          'Could not create an account. Please try again.'
      });
    }

    const user = body.user || null;
    const session = body.access_token
      ? {
          access_token: body.access_token,
          refresh_token: body.refresh_token,
          expires_in: body.expires_in
        }
      : null;

    // Create the profile row now only when a session exists (email confirmation off).
    if (session && user && user.id) {
      const ins = await supabaseReq('POST', 'profiles', { id: user.id, username: normalized }, {
        prefer: 'return=minimal'
      });
      if (!ins.ok && ins.status === 409) {
        // Username raced another signup — remove the orphaned auth user.
        try {
          await fetch(SUPABASE_URL + '/auth/v1/admin/users/' + user.id, {
            method: 'DELETE',
            headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + SUPABASE_SERVICE_KEY }
          });
        } catch (err) { /* best effort */ }
        return res.status(409).json({ error: 'That username is already taken. Please choose another.' });
      }
    }

    res.json({ user, session, needsConfirmation: !session });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/signin', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }
    const gtRes = await fetch(SUPABASE_URL + '/auth/v1/token?grant_type=password', {
      method: 'POST',
      headers: goTrueHeaders(),
      body: JSON.stringify({ email, password })
    });
    const body = await gtRes.json().catch(() => ({}));
    if (!gtRes.ok) {
      return res.status(gtRes.status || 400).json({
        error: body.msg || body.error_description || body.message ||
          (gtRes.status === 400 ? 'Invalid login credentials' : 'Sign in failed. Please try again.')
      });
    }
    res.json({
      user: body.user || null,
      session: {
        access_token: body.access_token,
        refresh_token: body.refresh_token,
        expires_in: body.expires_in
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/signout', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    await fetch(SUPABASE_URL + '/auth/v1/logout', {
      method: 'POST',
      headers: goTrueHeaders(req.headers.authorization)
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/reset-password', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const { email, redirect_to } = req.body || {};
    if (!EMAIL_RE.test(String(email || ''))) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
    const host = req.get('host');
    const redirectTo = redirect_to || (host ? `${proto}://${host}/reset-password` : undefined);
    const gtRes = await fetch(SUPABASE_URL + '/auth/v1/recover', {
      method: 'POST',
      headers: goTrueHeaders(),
      body: JSON.stringify(redirectTo ? { email, redirect_to: redirectTo } : { email })
    });
    if (!gtRes.ok) {
      const body = await gtRes.json().catch(() => ({}));
      return res.status(gtRes.status || 400).json({
        error: body.msg || body.error_description || body.message || 'Could not send reset email.'
      });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/reset-password/confirm', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const { token_hash, type, access_token, password } = req.body || {};
    if (String(password || '').length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }
    let bearer = access_token ? `Bearer ${access_token}` : req.headers.authorization;
    if (!bearer && token_hash) {
      const vRes = await fetch(SUPABASE_URL + '/auth/v1/verify', {
        method: 'POST',
        headers: goTrueHeaders(),
        body: JSON.stringify({ token_hash, type: type || 'recovery' })
      });
      const vBody = await vRes.json().catch(() => ({}));
      if (!vRes.ok || !vBody.access_token) {
        return res.status(vRes.status || 400).json({
          error: vBody.msg || vBody.error_description || vBody.message || 'Reset link is invalid or expired.'
        });
      }
      bearer = `Bearer ${vBody.access_token}`;
    }
    if (!bearer) {
      return res.status(400).json({ error: 'Missing recovery token. Open the link from your email again.' });
    }
    const gtRes = await fetch(SUPABASE_URL + '/auth/v1/user', {
      method: 'PUT',
      headers: goTrueHeaders(bearer),
      body: JSON.stringify({ password })
    });
    const body = await gtRes.json().catch(() => ({}));
    if (!gtRes.ok) {
      return res.status(gtRes.status || 400).json({
        error: body.msg || body.error_description || body.message || 'Could not update password.'
      });
    }
    res.json({ ok: true, user: body || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const RESET_PASSWORD_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Reset Password • SoundSip</title>
  <style>
    :root { color-scheme: dark; }
    body { margin:0; min-height:100vh; display:grid; place-items:center; background:#0b0b10; color:#f4f4f7; font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif; padding:20px; }
    .card { width:100%; max-width:400px; background:#15151f; border:1px solid #2a2a3d; border-radius:18px; padding:26px; box-sizing:border-box; }
    h1 { margin:0 0 6px; font-size:22px; }
    p { margin:0 0 18px; color:#a6a6b8; font-size:14px; line-height:1.45; }
    label { display:block; font-size:13px; color:#c8c8d8; margin:12px 0 6px; }
    input { width:100%; box-sizing:border-box; padding:12px 14px; border-radius:10px; border:1px solid #323248; background:#0e0e16; color:#fff; font-size:15px; outline:none; }
    input:focus { border-color:#9b6dff; }
    button { margin-top:18px; width:100%; padding:12px 16px; border:0; border-radius:999px; background:#8b5cf6; color:#fff; font-weight:600; font-size:15px; cursor:pointer; }
    button:disabled { opacity:.6; cursor:not-allowed; }
    .msg { margin-top:14px; font-size:13px; padding:10px 12px; border-radius:10px; display:none; }
    .msg.err { display:block; background:rgba(239,68,68,.15); color:#fca5a5; border:1px solid rgba(239,68,68,.35); }
    .msg.ok { display:block; background:rgba(34,197,94,.15); color:#86efac; border:1px solid rgba(34,197,94,.35); }
  </style>
</head>
<body>
  <div class="card">
    <h1>Reset password</h1>
    <p>Choose a new password for your SoundSip account.</p>
    <form id="resetForm">
      <label for="pw">New password</label>
      <input id="pw" type="password" minlength="6" required placeholder="At least 6 characters" />
      <label for="pw2">Confirm new password</label>
      <input id="pw2" type="password" minlength="6" required placeholder="Re-enter password" />
      <button id="submitBtn" type="submit">Update password</button>
    </form>
    <div id="msg" class="msg"></div>
  </div>
  <script>
    const hash = new URLSearchParams(location.hash.replace(/^#/, ''));
    const qs = new URLSearchParams(location.search);
    const accessToken = hash.get('access_token') || qs.get('access_token');
    const tokenHash = qs.get('token_hash');
    const type = hash.get('type') || qs.get('type') || 'recovery';
    const msgEl = document.getElementById('msg');
    const form = document.getElementById('resetForm');
    const btn = document.getElementById('submitBtn');
    function show(text, ok) {
      msgEl.textContent = text;
      msgEl.className = 'msg ' + (ok ? 'ok' : 'err');
    }
    if (!accessToken && !tokenHash) {
      show('Invalid or missing reset token. Request a new reset link from the SoundSip app.', false);
    }
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const p1 = document.getElementById('pw').value;
      const p2 = document.getElementById('pw2').value;
      if (p1.length < 6) return show('Password must be at least 6 characters.', false);
      if (p1 !== p2) return show('Passwords do not match.', false);
      btn.disabled = true;
      try {
        const res = await fetch('/api/auth/reset-password/confirm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ access_token: accessToken, token_hash: tokenHash, type, password: p1 })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) return show(data.error || 'Could not update password.', false);
        show('Password updated! You can now return to SoundSip and sign in.', true);
        form.reset();
      } catch (err) {
        show(err.message || 'Network error.', false);
      } finally {
        btn.disabled = false;
      }
    });
  </script>
</body>
</html>`;

app.get(['/reset-password', '/auth/reset-password'], (_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(RESET_PASSWORD_HTML);
});

app.post('/api/auth/refresh', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const { refresh_token } = req.body || {};
    if (!refresh_token) return res.status(400).json({ error: 'refresh_token is required.' });
    const gtRes = await fetch(SUPABASE_URL + '/auth/v1/token?grant_type=refresh_token', {
      method: 'POST',
      headers: goTrueHeaders(),
      body: JSON.stringify({ refresh_token })
    });
    const body = await gtRes.json().catch(() => ({}));
    if (!gtRes.ok) {
      return res.status(gtRes.status || 400).json({
        error: body.msg || body.error_description || body.message || 'Could not refresh session.'
      });
    }
    res.json({
      user: body.user || null,
      session: {
        access_token: body.access_token,
        refresh_token: body.refresh_token,
        expires_in: body.expires_in
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/auth/update-password', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const { password } = req.body || {};
    if (String(password || '').length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }
    const gtRes = await fetch(SUPABASE_URL + '/auth/v1/user', {
      method: 'PUT',
      headers: goTrueHeaders(req.headers.authorization),
      body: JSON.stringify({ password })
    });
    const body = await gtRes.json().catch(() => ({}));
    if (!gtRes.ok) {
      return res.status(gtRes.status || 400).json({
        error: body.msg || body.error_description || body.message || 'Could not update password.'
      });
    }
    res.json({ user: body || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/auth/me', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const user = await getAuthedUser(req);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    if (!user.id) return res.status(401).json({ error: 'Not authenticated' });

    let profile = null;
    const rows = await supabaseGet(
      'profiles?select=username,is_admin&id=eq.' + encodeURIComponent(user.id) + '&limit=1'
    );
    if (Array.isArray(rows) && rows.length) {
      profile = rows[0];
    } else {
      // Lazy-create the profile from signup metadata (legacy accounts created
      // while email confirmation was enabled have no profile row).
      const metaName = String(((user.user_metadata || {}).username) || '').toLowerCase();
      if (/^[a-z0-9_]{3,20}$/.test(metaName)) {
        const ins = await supabaseReq('POST', 'profiles', { id: user.id, username: metaName }, {
          prefer: 'return=minimal'
        });
        if (ins.ok) {
          profile = { username: metaName, is_admin: false };
        } else {
          const re = await supabaseGet(
            'profiles?select=username,is_admin&id=eq.' + encodeURIComponent(user.id) + '&limit=1'
          );
          if (Array.isArray(re) && re.length) profile = re[0];
        }
      }
    }
    res.json({ user, profile });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Verify and refresh a batch of saved client accounts (for multi-account switcher).
app.post('/api/auth/accounts/verify', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const list = Array.isArray(req.body && req.body.accounts) ? req.body.accounts.slice(0, 10) : [];
    const results = await Promise.all(list.map(async (item) => {
      let accessToken = String(item && item.access_token || '').trim();
      let refreshToken = String(item && item.refresh_token || '').trim();
      let user = null;

      if (accessToken) {
        const uRes = await fetch(SUPABASE_URL + '/auth/v1/user', {
          headers: goTrueHeaders('Bearer ' + accessToken)
        }).catch(() => null);
        if (uRes && uRes.ok) user = await uRes.json().catch(() => null);
      }
      if ((!user || !user.id) && refreshToken) {
        const gtRes = await fetch(SUPABASE_URL + '/auth/v1/token?grant_type=refresh_token', {
          method: 'POST',
          headers: goTrueHeaders(),
          body: JSON.stringify({ refresh_token: refreshToken })
        }).catch(() => null);
        if (gtRes && gtRes.ok) {
          const body = await gtRes.json().catch(() => ({}));
          if (body.user && body.user.id && body.access_token) {
            user = body.user;
            accessToken = body.access_token;
            refreshToken = body.refresh_token || refreshToken;
          }
        }
      }
      if (!user || !user.id) {
        return { user_id: item && item.user_id || null, valid: false };
      }
      const rows = await supabaseGet(
        'profiles?select=username,is_admin&id=eq.' + encodeURIComponent(user.id) + '&limit=1'
      ).catch(() => []);
      const profile = (Array.isArray(rows) && rows[0]) || null;
      return {
        user_id: user.id,
        email: user.email || null,
        profile,
        access_token: accessToken,
        refresh_token: refreshToken || null,
        valid: true
      };
    }));
    res.json({ accounts: results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Switch active account session (validates/refreshes target token and returns profile).
app.post('/api/auth/switch', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    let accessToken = String((req.body && req.body.access_token) || '').trim();
    let refreshToken = String((req.body && req.body.refresh_token) || '').trim();
    if (!accessToken && !refreshToken) {
      return res.status(400).json({ error: 'access_token or refresh_token is required.' });
    }
    let user = null;
    if (accessToken) {
      const uRes = await fetch(SUPABASE_URL + '/auth/v1/user', {
        headers: goTrueHeaders('Bearer ' + accessToken)
      }).catch(() => null);
      if (uRes && uRes.ok) user = await uRes.json().catch(() => null);
    }
    if ((!user || !user.id) && refreshToken) {
      const gtRes = await fetch(SUPABASE_URL + '/auth/v1/token?grant_type=refresh_token', {
        method: 'POST',
        headers: goTrueHeaders(),
        body: JSON.stringify({ refresh_token: refreshToken })
      });
      const body = await gtRes.json().catch(() => ({}));
      if (!gtRes.ok || !body.user || !body.access_token) {
        return res.status(401).json({ error: 'Target account session expired. Please log in again.' });
      }
      user = body.user;
      accessToken = body.access_token;
      refreshToken = body.refresh_token || refreshToken;
    }
    if (!user || !user.id) return res.status(401).json({ error: 'Not authenticated' });
    const rows = await supabaseGet(
      'profiles?select=username,is_admin&id=eq.' + encodeURIComponent(user.id) + '&limit=1'
    ).catch(() => []);
    const profile = (Array.isArray(rows) && rows[0]) || null;
    invalidateUserRecs(user.id);
    res.json({
      user,
      profile,
      session: { access_token: accessToken, refresh_token: refreshToken || null }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/auth/username-available', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const normalized = String(req.query.username || '').toLowerCase().trim();
    if (!/^[a-z0-9_]{3,20}$/.test(normalized)) {
      return res.json({ available: false, valid: false });
    }
    const rows = await supabaseGet(
      'profiles?select=id&username=eq.' + encodeURIComponent(normalized) + '&limit=1'
    );
    res.json({ available: !(Array.isArray(rows) && rows.length), valid: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Profile Management ----------

app.put('/api/auth/profile', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const user = await getAuthedUser(req);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    const username = String(req.body && req.body.username || '').toLowerCase().trim();
    if (!/^[a-z0-9_]{3,20}$/.test(username)) {
      return res.status(400).json({ error: 'Username must be 3-20 lowercase letters, numbers, or underscores' });
    }
    const existing = await supabaseGet(
      'profiles?select=id&username=eq.' + encodeURIComponent(username) + '&id=neq.' + encodeURIComponent(user.id) + '&limit=1'
    );
    if (Array.isArray(existing) && existing.length > 0) {
      return res.status(409).json({ error: 'Username is already taken' });
    }
    const up = await supabaseReq(
      'POST',
      'profiles?on_conflict=id',
      { id: user.id, username },
      { prefer: 'resolution=merge-duplicates,return=representation' }
    );
    if (!up.ok) {
      return res.status(up.status || 500).json({ error: (up.body && up.body.message) || up.text || 'Failed to update profile' });
    }
    const profile = (Array.isArray(up.body) && up.body[0]) || { username, is_admin: false };
    res.json({ user, profile });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Multi-Device Session Management ----------

function isMissingDevicesTable(r) {
  if (!r) return false;
  const txt = String(r.text || (r.body && r.body.message) || '');
  return r.status === 404 || /user_devices|PGRST205|42P01/i.test(txt);
}

app.post('/api/auth/devices/register', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const user = await getAuthedUser(req);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    const body = req.body || {};
    const deviceId = String(body.device_id || '').trim().slice(0, 128);
    if (!deviceId) return res.status(400).json({ error: 'device_id is required' });
    const deviceName = String(body.device_name || 'Unknown device').trim().slice(0, 120) || 'Unknown device';
    const platform = String(body.platform || 'android').trim().slice(0, 40) || 'android';
    const appVersion = body.app_version ? String(body.app_version).trim().slice(0, 40) : null;
    const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim().slice(0, 64) || null;

    const r = await supabaseReq(
      'POST',
      'user_devices?on_conflict=user_id,device_id',
      {
        user_id: user.id,
        device_id: deviceId,
        device_name: deviceName,
        platform,
        app_version: appVersion,
        ip_address: ip,
        last_seen_at: new Date().toISOString(),
        revoked: false
      },
      { prefer: 'resolution=merge-duplicates,return=representation' }
    );
    if (!r.ok) {
      if (isMissingDevicesTable(r)) return res.json({ ok: true, migrationRequired: true });
      return res.status(r.status || 500).json({ error: (r.body && r.body.message) || r.text || 'Failed to register device' });
    }
    const device = (Array.isArray(r.body) && r.body[0]) || null;
    res.json({ ok: true, device });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/auth/devices', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const user = await getAuthedUser(req);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    const r = await supabaseReq(
      'GET',
      'user_devices?select=id,device_id,device_name,platform,app_version,ip_address,last_seen_at,created_at,revoked' +
        '&user_id=eq.' + encodeURIComponent(user.id) +
        '&revoked=eq.false&order=last_seen_at.desc'
    );
    if (!r.ok) {
      if (isMissingDevicesTable(r)) return res.json({ devices: [], migrationRequired: true });
      return res.status(r.status || 500).json({ error: (r.body && r.body.message) || r.text || 'Failed to list devices' });
    }
    res.json({ devices: Array.isArray(r.body) ? r.body : [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/auth/devices/:deviceId', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const user = await getAuthedUser(req);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    const deviceId = String(req.params.deviceId || '').trim();
    if (!deviceId) return res.status(400).json({ error: 'deviceId is required' });
    const others = String(req.query.others || '') === 'true';
    const filter = others
      ? 'user_id=eq.' + encodeURIComponent(user.id) + '&device_id=neq.' + encodeURIComponent(deviceId) + '&revoked=eq.false'
      : 'user_id=eq.' + encodeURIComponent(user.id) + '&device_id=eq.' + encodeURIComponent(deviceId);

    const r = await supabaseReq('PATCH', 'user_devices?' + filter, { revoked: true });
    if (!r.ok) {
      if (isMissingDevicesTable(r)) return res.json({ ok: true, migrationRequired: true });
      return res.status(r.status || 500).json({ error: (r.body && r.body.message) || r.text || 'Failed to revoke device' });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Library songs (uploader-facing richer shape) ----------

function toClientLibrarySong(row) {
  return {
    id: row.id,
    title: row.title,
    artist: row.artist,
    album: row.album || '',
    duration: row.duration || 0,
    file: storageUrl('songs', row.file_path),
    cover: storageUrl('covers', row.cover_path),
    genre: row.genre || '',
    uploaderId: row.uploader_id || null,
    storagePath: row.storage_path || null,
    isJioSaavn: false
  };
}

app.get('/api/library/songs', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const rows = await supabaseGet('songs?select=id,title,artist,album,duration,file_path,cover_path,uploader_id,storage_path&order=id');
    res.json((rows || []).map(toClientLibrarySong));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/library/songs', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const actor = await requireAuthedActor(req, res);
    if (!actor) return;
    const { title, artist, album, duration, file_path, cover_path, storage_path } = req.body || {};
    if (!title || !artist) return res.status(400).json({ error: 'Title and artist are required.' });

    const ins = await supabaseReq('POST', 'songs?select=*', {
      title, artist,
      album: album || null,
      duration: Number(duration) || 0,
      file_path,
      cover_path: cover_path || null,
      storage_path: storage_path || null,
      uploader_id: actor
    }, { prefer: 'return=representation' });
    if (!ins.ok) {
      return res.status(ins.status || 500).json({ error: (ins.body && ins.body.message) || 'Could not save song.' });
    }
    const row = Array.isArray(ins.body) ? ins.body[0] : ins.body || {};
    catalogCache.rows = null;
    res.json(toClientLibrarySong(row));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/library/songs/:id', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const actor = await requireAuthedActor(req, res);
    if (!actor) return;
    const id = req.params.id;
    const rows = await supabaseGet(
      'songs?select=storage_path&id=eq.' + encodeURIComponent(id) + '&uploader_id=eq.' + encodeURIComponent(actor) + '&limit=1'
    );
    const row = Array.isArray(rows) && rows.length ? rows[0] : null;
    const del = await supabaseReq('DELETE', 'songs?id=eq.' + encodeURIComponent(id) + '&uploader_id=eq.' + encodeURIComponent(actor));
    if (!del.ok) {
      return res.status(del.status || 500).json({ error: (del.body && del.body.message) || 'Could not delete song.' });
    }
    catalogCache.rows = null;
    // Best-effort cleanup of the uploaded audio object.
    if (row && row.storage_path) {
      try {
        const path = row.storage_path.split('/').map(encodeURIComponent).join('/');
        await fetch(SUPABASE_URL + '/storage/v1/object/user-songs/' + path, {
          method: 'DELETE',
          headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + SUPABASE_SERVICE_KEY }
        });
      } catch (err) { /* non-fatal */ }
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Playlists ----------

app.get('/api/playlists', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const authed = await getAuthedUser(req);
    const uid = authed && authed.id ? authed.id : null;
    const all = await supabaseGet('playlists?select=id,name,description,cover_path,user_id,is_public');
    const allowed = (all || []).filter(pl =>
      pl.is_public !== false || pl.user_id == null || (uid && pl.user_id === uid)
    );
    const ids = allowed.map(p => String(p.id));
    let links = [];
    if (ids.length) {
      links = await supabaseGet(
        'playlist_songs?select=playlist_id,song_id,position&playlist_id=in.(' + ids.map(encodeURIComponent).join(',') + ')&order=position'
      );
    }
    res.json({ playlists: allowed, links: links || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function newPlaylistId() {
  const c = globalThis.crypto || require('crypto');
  return 'user-' + c.randomUUID();
}

app.post('/api/playlists', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const actor = await requireAuthedActor(req, res);
    if (!actor) return;
    const { name, description, is_public } = req.body || {};
    const trimmed = String(name || '').trim();
    if (!trimmed) return res.status(400).json({ error: 'Playlist name is required.' });

    const ins = await supabaseReq('POST', 'playlists?select=*', {
      id: req.body.id || newPlaylistId(),
      name: trimmed,
      description: description !== undefined ? description : '',
      is_public: is_public !== undefined ? !!is_public : false,
      user_id: actor
    }, { prefer: 'return=representation' });
    if (!ins.ok) {
      return res.status(ins.status || 500).json({ error: (ins.body && ins.body.message) || 'Could not create playlist.' });
    }
    const row = Array.isArray(ins.body) ? ins.body[0] : ins.body || {};
    res.json(row);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Ownership guard for playlist writes: curated rows are read-only; a logged-in
// user may only touch their own playlists.
async function assertPlaylistOwner(req, res, playlistId) {
  const actor = await requireAuthedActor(req, res);
  if (!actor) return null;
  const rows = await supabaseGet(
    'playlists?select=user_id&id=eq.' + encodeURIComponent(playlistId) + '&limit=1'
  );
  const pl = Array.isArray(rows) && rows.length ? rows[0] : null;
  if (!pl) {
    res.status(404).json({ error: 'Playlist not found' });
    return null;
  }
  if (pl.user_id == null) {
    res.status(403).json({ error: 'Curated playlists are read-only' });
    return null;
  }
  if (pl.user_id !== actor) {
    res.status(403).json({ error: 'That is not your playlist' });
    return null;
  }
  return { actor, row: pl };
}

app.patch('/api/playlists/:id', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const owned = await assertPlaylistOwner(req, res, req.params.id);
    if (!owned) return;
    const patch = {};
    if (typeof req.body.name === 'string') {
      const trimmed = req.body.name.trim();
      if (!trimmed) return res.status(400).json({ error: 'Playlist name cannot be empty.' });
      patch.name = trimmed;
    }
    if (typeof req.body.description === 'string') patch.description = req.body.description.trim();
    if (typeof req.body.is_public === 'boolean') patch.is_public = req.body.is_public;
    if (typeof req.body.cover_path === 'string' || req.body.cover_path === null) {
      patch.cover_path = req.body.cover_path;
    }
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'Nothing to update.' });

    const upd = await supabaseReq('PATCH', 'playlists?id=eq.' + encodeURIComponent(req.params.id), patch, {
      prefer: 'return=representation'
    });
    if (!upd.ok) {
      return res.status(upd.status || 500).json({ error: (upd.body && upd.body.message) || 'Could not update playlist.' });
    }
    res.json(Array.isArray(upd.body) ? upd.body[0] : upd.body || {});
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/playlists/:id', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const owned = await assertPlaylistOwner(req, res, req.params.id);
    if (!owned) return;
    const del = await supabaseReq('DELETE', 'playlists?id=eq.' + encodeURIComponent(req.params.id));
    if (!del.ok) {
      return res.status(del.status || 500).json({ error: (del.body && del.body.message) || 'Could not delete playlist.' });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/playlists/:id/songs', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const owned = await assertPlaylistOwner(req, res, req.params.id);
    if (!owned) return;
    const { song_id, position } = req.body || {};
    if (song_id === undefined || song_id === null) {
      return res.status(400).json({ error: 'song_id is required.' });
    }
    const ins = await supabaseReq('POST', 'playlist_songs?select=*', {
      playlist_id: req.params.id,
      song_id,
      position: Number(position) || 0
    }, { prefer: 'return=representation' });
    if (!ins.ok) {
      return res.status(ins.status || 500).json({ error: (ins.body && ins.body.message) || 'Could not add song.' });
    }
    res.json(Array.isArray(ins.body) ? ins.body[0] : ins.body || {});
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/playlists/:id/songs/:songId', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const owned = await assertPlaylistOwner(req, res, req.params.id);
    if (!owned) return;
    const del = await supabaseReq(
      'DELETE',
      'playlist_songs?playlist_id=eq.' + encodeURIComponent(req.params.id) + '&song_id=eq.' + encodeURIComponent(req.params.songId)
    );
    if (!del.ok) {
      return res.status(del.status || 500).json({ error: (del.body && del.body.message) || 'Could not remove song.' });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});



// ---------- Cross-Platform Playlist Import ----------

async function resolveOrInsertLibrarySong(song) {
  if (!song) return null;
  if (/^\d+$/.test(String(song.id))) return Number(song.id);
  const storageKey = `jiosaavn:${song.id}`;
  const existing = await supabaseGet(
    'songs?select=id&storage_path=eq.' + encodeURIComponent(storageKey) + '&limit=1'
  ).catch(() => []);
  if (Array.isArray(existing) && existing.length && existing[0].id != null) {
    return existing[0].id;
  }
  const ins = await supabaseReq('POST', 'songs?select=id', {
    title: song.title || 'Untitled',
    artist: song.artist || 'Unknown',
    album: song.album || null,
    duration: Number(song.duration) || 0,
    file_path: song.file || '',
    cover_path: song.cover || '',
    storage_path: storageKey
  }, { prefer: 'return=representation' });
  if (!ins.ok) return null;
  const row = Array.isArray(ins.body) ? ins.body[0] : ins.body;
  return row && row.id != null ? row.id : null;
}

app.post('/api/playlists/import/parse', async (req, res) => {
  try {
    const { url, content, formatHint } = req.body || {};
    if (!String(url || '').trim() && !String(content || '').trim()) {
      return res.status(400).json({ error: 'Provide a playlist URL or track list content.' });
    }
    const parsed = await playlistImport.parseImportSource({ url, content, formatHint });
    if (!parsed.tracks.length) {
      return res.status(400).json({ error: 'No tracks could be parsed from the provided source.' });
    }
    res.json({
      playlistName: parsed.playlistName,
      platform: parsed.platform,
      total: parsed.tracks.length,
      tracks: parsed.tracks.slice(0, 100)
    });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Could not parse playlist.' });
  }
});

app.post('/api/playlists/import', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const actor = await requireAuthedActor(req, res);
    if (!actor) return;

    const { url, content, formatHint, playlistName, description, is_public, tracks: rawTracks } = req.body || {};
    let parsedMeta = { playlistName: null, platform: 'file', tracks: [] };
    if (Array.isArray(rawTracks) && rawTracks.length) {
      parsedMeta.tracks = rawTracks;
    } else {
      if (!String(url || '').trim() && !String(content || '').trim()) {
        return res.status(400).json({ error: 'Provide a playlist URL, track list content, or tracks.' });
      }
      parsedMeta = await playlistImport.parseImportSource({ url, content, formatHint });
    }

    const tracks = parsedMeta.tracks.slice(0, 100);
    if (!tracks.length) {
      return res.status(400).json({ error: 'No valid tracks found to import.' });
    }

    const finalName = String(playlistName || parsedMeta.playlistName || 'Imported Playlist').trim() || 'Imported Playlist';

    const matchResults = await playlistImport.matchTracksWithConcurrency(tracks, async (track) => {
      const hasArtist = track.artist && track.artist.toLowerCase() !== 'unknown artist';
      const primaryQuery = hasArtist ? `${track.title} ${track.artist}` : track.title;
      let raw = await jiosaavnSearchSongs(primaryQuery, 6).catch(() => []);
      if ((!raw || !raw.length) && hasArtist) {
        raw = await jiosaavnSearchSongs(track.title, 6).catch(() => []);
      }
      return (raw || []).map(jiosaavnToSong).filter((s) => s && s.file);
    }, 4);

    const newId = newPlaylistId();
    const plRes = await supabaseReq('POST', 'playlists?select=*', {
      id: newId,
      name: finalName,
      description: typeof description === 'string' && description.trim()
        ? description.trim()
        : `Imported from ${parsedMeta.platform === 'spotify' ? 'Spotify' : parsedMeta.platform === 'youtube_music' ? 'YouTube Music' : 'file'}`,
      is_public: !!is_public,
      user_id: actor
    }, { prefer: 'return=representation' });
    if (!plRes.ok) {
      return res.status(plRes.status || 500).json({ error: (plRes.body && plRes.body.message) || 'Could not create playlist.' });
    }
    const playlist = Array.isArray(plRes.body) ? plRes.body[0] : plRes.body || { id: newId, name: finalName };

    const seenIds = new Set();
    let position = 0;
    const unmatchedTracks = [];
    for (const r of matchResults) {
      if (!r.matchedTrack) {
        unmatchedTracks.push({
          title: r.sourceTrack.title,
          artist: r.sourceTrack.artist,
          reason: r.reason
        });
        continue;
      }
      const dbSongId = await resolveOrInsertLibrarySong(r.matchedTrack);
      if (dbSongId == null || seenIds.has(String(dbSongId))) continue;
      seenIds.add(String(dbSongId));
      await supabaseReq('POST', 'playlist_songs', {
        playlist_id: playlist.id,
        song_id: dbSongId,
        position: position++
      }).catch(() => null);
    }

    res.json({
      playlist,
      total: tracks.length,
      matchedCount: position,
      unmatchedCount: unmatchedTracks.length,
      unmatchedTracks
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Playlist import failed.' });
  }
});

// ---------- Favorites ----------

app.get('/api/favorites', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const uid = await requireAuthedActor(req, res);
    if (!uid) return;
    const rows = await supabaseGet(
      'favorites?select=song_id,song_type,song_snapshot&user_id=eq.' + encodeURIComponent(uid)
    );
    res.json(rows || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/favorites', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const actor = await requireAuthedActor(req, res);
    if (!actor) return;
    const { song_id, song_type, song_snapshot } = req.body || {};
    if (song_id === undefined || song_id === null) {
      return res.status(400).json({ error: 'song_id is required.' });
    }
    const upd = await supabaseReq('POST', 'favorites?on_conflict=user_id,song_id', {
      user_id: actor,
      song_id,
      song_type: song_type || 'library',
      song_snapshot: song_snapshot || null
    }, { prefer: 'resolution=merge-duplicates,return=minimal' });
    if (!upd.ok) {
      return res.status(upd.status || 500).json({ error: (upd.body && upd.body.message) || 'Could not save favorite.' });
    }
    invalidateUserRecs(actor);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/favorites', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const actor = await requireAuthedActor(req, res);
    if (!actor) return;
    const { song_id } = req.body || {};
    if (song_id === undefined || song_id === null) {
      return res.status(400).json({ error: 'song_id is required.' });
    }
    const del = await supabaseReq('DELETE', 'favorites?user_id=eq.' + encodeURIComponent(actor) + '&song_id=eq.' + encodeURIComponent(song_id));
    if (!del.ok) {
      return res.status(del.status || 500).json({ error: (del.body && del.body.message) || 'Could not remove favorite.' });
    }
    invalidateUserRecs(actor);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Followed Artists ----------

function normalizeFollowArtistKey(name) {
  return String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

app.get('/api/artists/follow', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const uid = await requireAuthedActor(req, res);
    if (!uid) return;
    try {
      const rows = await supabaseGet(
        'followed_artists?select=artist_key,artist_name,artist_id,cover_url,created_at&user_id=eq.' +
          encodeURIComponent(uid) + '&order=created_at.desc'
      );
      res.json({ items: Array.isArray(rows) ? rows : [] });
    } catch (err) {
      if (isMissingDbObject(err)) return res.json({ items: [], migrationRequired: true });
      throw err;
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/artists/follow', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const b = req.body || {};
    const actor = await requireAuthedActor(req, res);
    if (!actor) return;
    const artistName = String(b.artist_name || b.artistName || '').trim();
    const artistKey = normalizeFollowArtistKey(b.artist_key || b.artistKey || artistName);
    if (!artistKey || !artistName) {
      return res.status(400).json({ error: 'artist_name is required.' });
    }
    const up = await supabaseReq(
      'POST',
      'followed_artists?on_conflict=user_id,artist_key',
      {
        user_id: actor,
        artist_key: artistKey,
        artist_name: artistName,
        artist_id: b.artist_id || b.artistId || null,
        cover_url: b.cover_url || b.coverUrl || null
      },
      { prefer: 'resolution=merge-duplicates,return=minimal' }
    );
    if (!up.ok) {
      if (isMissingDbObject(up)) {
        return res.json({ ok: true, following: true, artist_key: artistKey, migrationRequired: true });
      }
      return res.status(up.status || 500).json({ error: (up.body && up.body.message) || 'Could not follow artist.' });
    }
    invalidateUserRecs(actor);
    res.json({ ok: true, following: true, artist_key: artistKey });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/artists/follow', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const b = req.body || {};
    const actor = await requireAuthedActor(req, res);
    if (!actor) return;
    const rawKey = req.query.artist_key || req.query.artist_name || b.artist_key || b.artistKey || b.artist_name || b.artistName;
    const artistKey = normalizeFollowArtistKey(rawKey);
    if (!artistKey) {
      return res.status(400).json({ error: 'artist_name is required.' });
    }
    const del = await supabaseReq(
      'DELETE',
      'followed_artists?user_id=eq.' + encodeURIComponent(actor) + '&artist_key=eq.' + encodeURIComponent(artistKey)
    );
    if (!del.ok && !isMissingDbObject(del)) {
      return res.status(del.status || 500).json({ error: (del.body && del.body.message) || 'Could not unfollow artist.' });
    }
    invalidateUserRecs(actor);
    res.json({ ok: true, following: false, artist_key: artistKey });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Recently played ----------

app.get('/api/recent', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const uid = await requireAuthedActor(req, res);
    if (!uid) return;
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const rows = await supabaseGet(
      'recently_played?select=song_id,song_type,song_snapshot,played_at&user_id=eq.' +
      encodeURIComponent(uid) + '&order=played_at.desc&limit=' + limit
    );
    res.json(rows || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/recent', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const actor = await requireAuthedActor(req, res);
    if (!actor) return;
    const { song_id, song_type, song_snapshot, played_at } = req.body || {};
    if (song_id === undefined || song_id === null) {
      return res.status(400).json({ error: 'song_id is required.' });
    }
    const upd = await supabaseReq('POST', 'recently_played?on_conflict=user_id,song_id', {
      user_id: actor,
      song_id,
      song_type: song_type || 'library',
      song_snapshot: song_snapshot || null,
      played_at: played_at || new Date().toISOString()
    }, { prefer: 'resolution=merge-duplicates,return=minimal' });
    if (!upd.ok) {
      return res.status(upd.status || 500).json({ error: (upd.body && upd.body.message) || 'Could not save recent.' });
    }
    invalidateUserRecs(actor);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Lyrics ----------

app.get('/api/lyrics', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const songId = req.query.song_id;
    if (songId === undefined || songId === null) {
      return res.status(400).json({ error: 'song_id is required.' });
    }
    const rows = await supabaseGet(
      'song_lyrics?select=content,synced&song_id=eq.' + encodeURIComponent(songId) + '&limit=1'
    );
    res.json(Array.isArray(rows) && rows.length ? rows[0] : null);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/lyrics', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const { song_id, content, synced, uploaded_by } = req.body || {};
    if (song_id === undefined || song_id === null || !content) {
      return res.status(400).json({ error: 'song_id and content are required.' });
    }
    const upd = await supabaseReq('POST', 'song_lyrics?on_conflict=song_id', {
      song_id,
      content,
      synced: synced !== undefined ? !!synced : true,
      uploaded_by: uploaded_by || null,
      updated_at: new Date().toISOString()
    }, { prefer: 'resolution=merge-duplicates,return=minimal' });
    if (!upd.ok) {
      return res.status(upd.status || 500).json({ error: (upd.body && upd.body.message) || 'Could not save lyrics.' });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Song Battle (anonymous, service-key CRUD) ----------

function battleStorageUrl(bucket, path) {
  if (!path) return '';
  return storageUrl(bucket, path);
}

function battleMapSong(s) {
  if (!s) return null;
  return {
    id: s.id,
    title: s.title,
    artist: s.artist,
    album: s.album || '',
    duration: s.duration || 0,
    file: battleStorageUrl('songs', s.file_path),
    cover: s.cover_path
      ? battleStorageUrl('covers', s.cover_path)
      : battleStorageUrl('covers', 'placeholder.svg')
  };
}

async function fetchBattleSubmissions(code, round) {
  const path = 'battle_submissions?select=*,song:songs(*),player:battle_players(id,nickname,color)' +
    '&room_id=eq.' + encodeURIComponent(code) +
    '&round=eq.' + encodeURIComponent(round) +
    '&order=created_at.asc,id.asc';
  const rows = await supabaseGet(path);
  return (rows || []).map(sub => {
    let song = sub.song_snapshot ? sub.song_snapshot : null;
    if (!song && sub.song) song = battleMapSong(sub.song);
    return Object.assign({}, sub, { song });
  });
}

app.post('/api/battle/rooms', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const { id, config, host_player_id } = req.body || {};
    const code = String(id || '').toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(code)) {
      return res.status(400).json({ error: 'Room code must be 6 characters (A-Z, 0-9).' });
    }
    const ins = await supabaseReq('POST', 'battle_rooms?select=*', {
      id: code,
      status: 'lobby',
      current_round: 1,
      config: config || {},
      host_player_id: host_player_id || null
    }, { prefer: 'return=representation' });
    if (!ins.ok) {
      return res.status(ins.status || 500).json({ error: (ins.body && ins.body.message) || 'Could not create room.' });
    }
    res.json(Array.isArray(ins.body) ? ins.body[0] : ins.body || {});
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/battle/rooms/:code', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const rows = await supabaseGet(
      'battle_rooms?select=*&id=eq.' + encodeURIComponent(req.params.code) + '&limit=1'
    );
    res.json(Array.isArray(rows) && rows.length ? rows[0] : null);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/battle/rooms/:code', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const patch = req.body || {};
    if (typeof patch.status === 'string') patch.status = patch.status;
    if (typeof patch.current_round === 'number') patch.current_round = patch.current_round;
    if (patch.host_player_id !== undefined) patch.host_player_id = patch.host_player_id || null;
    const upd = await supabaseReq('PATCH', 'battle_rooms?id=eq.' + encodeURIComponent(req.params.code), patch, {
      prefer: 'return=representation'
    });
    if (!upd.ok) {
      return res.status(upd.status || 500).json({ error: (upd.body && upd.body.message) || 'Could not update room.' });
    }
    res.json(Array.isArray(upd.body) ? upd.body[0] : upd.body || {});
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/battle/rooms/:code', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    await supabaseReq('DELETE', 'battle_rooms?id=eq.' + encodeURIComponent(req.params.code));
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/battle/rooms/:code/players', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const { nickname, role, color, user_id } = req.body || {};
    if (!nickname || !role) {
      return res.status(400).json({ error: 'nickname and role are required.' });
    }
    const ins = await supabaseReq('POST', 'battle_players?select=*', {
      room_id: req.params.code,
      nickname,
      role,
      color: color || null,
      user_id: uuidOrNull(user_id)
    }, { prefer: 'return=representation' });
    if (!ins.ok) {
      if (ins.status === 409) {
        return res.status(409).json({ error: 'That nickname is already taken in this room.' });
      }
      return res.status(ins.status || 500).json({ error: (ins.body && ins.body.message) || 'Could not join room.' });
    }
    res.json(Array.isArray(ins.body) ? ins.body[0] : ins.body || {});
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/battle/rooms/:code/players', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const rows = await supabaseGet(
      'battle_players?select=*&room_id=eq.' + encodeURIComponent(req.params.code) + '&order=created_at.asc'
    );
    res.json(rows || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/battle/players/:id', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const rows = await supabaseGet(
      'battle_players?select=*&id=eq.' + encodeURIComponent(req.params.id) + '&limit=1'
    );
    res.json(Array.isArray(rows) && rows.length ? rows[0] : null);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/battle/players/:id', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const patch = req.body || {};
    const upd = await supabaseReq('PATCH', 'battle_players?id=eq.' + encodeURIComponent(req.params.id), patch, {
      prefer: 'return=representation'
    });
    if (!upd.ok) {
      return res.status(upd.status || 500).json({ error: (upd.body && upd.body.message) || 'Could not update player.' });
    }
    res.json(Array.isArray(upd.body) ? upd.body[0] : upd.body || {});
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/battle/players/:id', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    await supabaseReq('DELETE', 'battle_players?id=eq.' + encodeURIComponent(req.params.id));
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/battle/library/songs', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const rows = await supabaseGet('songs?select=*&order=title');
    res.json((rows || []).map(battleMapSong));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/battle/rooms/:code/submissions', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const { round, player_id, songs } = req.body || {};
    if (!round || !player_id || !Array.isArray(songs) || !songs.length) {
      return res.status(400).json({ error: 'round, player_id and songs are required.' });
    }
    const rows = songs.map(song => ({
      room_id: req.params.code,
      round,
      player_id,
      song_id: song.isJioSaavn
        ? null
        : (Number.isFinite(Number(song.id)) ? Number(song.id) : null),
      song_type: song.isJioSaavn ? 'jiosaavn' : 'library',
      song_snapshot: {
        id: song.id,
        title: song.title,
        artist: song.artist,
        album: song.album || '',
        duration: song.duration || 0,
        file: song.file || '',
        cover: song.cover || '',
        isJioSaavn: !!song.isJioSaavn,
        language: song.language || ''
      }
    }));
    const ins = await supabaseReq('POST', 'battle_submissions?select=*', rows, {
      prefer: 'return=representation'
    });
    if (!ins.ok) {
      return res.status(ins.status || 500).json({ error: (ins.body && ins.body.message) || 'Could not submit songs.' });
    }
    res.json(Array.isArray(ins.body) ? ins.body : []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/battle/rooms/:code/submissions', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const round = Number(req.query.round);
    if (!round) return res.status(400).json({ error: 'round is required.' });
    res.json(await fetchBattleSubmissions(req.params.code, round));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/battle/rooms/:code/submissions', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const { round, player_id } = req.query;
    if (!round || !player_id) {
      return res.status(400).json({ error: 'round and player_id are required.' });
    }
    const del = await supabaseReq('DELETE',
      'battle_submissions?room_id=eq.' + encodeURIComponent(req.params.code) +
      '&round=eq.' + encodeURIComponent(round) +
      '&player_id=eq.' + encodeURIComponent(player_id)
    );
    if (!del.ok) {
      return res.status(del.status || 500).json({ error: (del.body && del.body.message) || 'Could not remove submissions.' });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/battle/rooms/:code/votes', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const { round, voter_id, submission_id } = req.body || {};
    if (!round || !voter_id || !submission_id) {
      return res.status(400).json({ error: 'round, voter_id and submission_id are required.' });
    }
    const upd = await supabaseReq('POST', 'battle_votes?on_conflict=room_id,round,voter_id,submission_id', {
      room_id: req.params.code,
      round,
      voter_id,
      submission_id
    }, { prefer: 'resolution=merge-duplicates,return=minimal' });
    if (!upd.ok) {
      return res.status(upd.status || 500).json({ error: (upd.body && upd.body.message) || 'Could not save vote.' });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/battle/rooms/:code/votes', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const { round, voter_id, submission_id } = req.query;
    if (!round || !voter_id || !submission_id) {
      return res.status(400).json({ error: 'round, voter_id and submission_id are required.' });
    }
    const del = await supabaseReq('DELETE',
      'battle_votes?room_id=eq.' + encodeURIComponent(req.params.code) +
      '&round=eq.' + encodeURIComponent(round) +
      '&voter_id=eq.' + encodeURIComponent(voter_id) +
      '&submission_id=eq.' + encodeURIComponent(submission_id)
    );
    if (!del.ok) {
      return res.status(del.status || 500).json({ error: (del.body && del.body.message) || 'Could not remove vote.' });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/battle/rooms/:code/votes', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const round = Number(req.query.round);
    if (!round) return res.status(400).json({ error: 'round is required.' });
    const rows = await supabaseGet(
      'battle_votes?select=*&room_id=eq.' + encodeURIComponent(req.params.code) +
      '&round=eq.' + encodeURIComponent(round) + '&order=created_at.asc'
    );
    res.json(rows || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Upsert a crowd/AI result (single row per room+round).
app.put('/api/battle/results', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const { room_id, round } = req.body || {};
    if (!room_id || !round) return res.status(400).json({ error: 'room_id and round are required.' });
    const upd = await supabaseReq('POST', 'battle_results?on_conflict=room_id,round', req.body, {
      prefer: 'resolution=merge-duplicates,return=minimal'
    });
    if (!upd.ok) {
      return res.status(upd.status || 500).json({ error: (upd.body && upd.body.message) || 'Could not save result.' });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Patch the AI verdict onto an existing result row.
app.patch('/api/battle/results', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const { room_id, round } = req.body || {};
    if (!room_id || !round) return res.status(400).json({ error: 'room_id and round are required.' });
    const patch = Object.assign({}, req.body);
    delete patch.room_id;
    delete patch.round;
    if (patch.crowd_winner_submission_id === undefined) delete patch.crowd_winner_submission_id;
    const upd = await supabaseReq('PATCH',
      'battle_results?room_id=eq.' + encodeURIComponent(room_id) + '&round=eq.' + encodeURIComponent(round),
      patch, { prefer: 'return=representation' }
    );
    if (!upd.ok) {
      return res.status(upd.status || 500).json({ error: (upd.body && upd.body.message) || 'Could not update result.' });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/battle/results', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const roomId = req.query.room_id;
    if (!roomId) return res.status(400).json({ error: 'room_id is required.' });
    const filter = 'room_id=eq.' + encodeURIComponent(roomId);
    const round = Number(req.query.round);
    if (round) {
      const rows = await supabaseGet('battle_results?select=*&' + filter + '&round=eq.' + encodeURIComponent(round) + '&limit=1');
      return res.json(Array.isArray(rows) && rows.length ? rows[0] : null);
    }
    const rows = await supabaseGet('battle_results?select=*&' + filter + '&order=round.asc');
    res.json(rows || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Play again: wipe results, votes and submissions for a room.
app.post('/api/battle/rooms/:code/reset', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const code = req.params.code;
    for (const table of ['battle_results', 'battle_votes', 'battle_submissions']) {
      await supabaseReq('DELETE', table + '?room_id=eq.' + encodeURIComponent(code));
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Bond (Shared Live Listening / Jam Sessions) ----------

const bondSessions = new Map();
const BOND_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const BOND_TTL_MS = 6 * 60 * 60 * 1000;

function generateBondCode() {
  for (let attempt = 0; attempt < 16; attempt++) {
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += BOND_CODE_CHARS[Math.floor(Math.random() * BOND_CODE_CHARS.length)];
    }
    if (!bondSessions.has(code)) return code;
  }
  return Math.random().toString(36).slice(2, 8).toUpperCase();
}

function serializeBondSession(session) {
  return {
    code: session.code,
    hostId: session.hostId,
    hostName: session.hostName,
    guestControls: session.guestControls,
    nowPlaying: session.nowPlaying || null,
    isPlaying: Boolean(session.isPlaying),
    positionMs: Number(session.positionMs) || 0,
    updatedAt: session.updatedAt,
    serverTime: Date.now(),
    queue: session.queue || [],
    members: Array.from(session.members.values())
  };
}

function broadcastBond(session, eventName = 'state', payload = null) {
  if (!session || !session.clients || session.clients.size === 0) return;
  const data = JSON.stringify(payload || serializeBondSession(session));
  const msg = `event: ${eventName}\ndata: ${data}\n\n`;
  for (const client of session.clients) {
    try {
      client.write(msg);
    } catch {
      session.clients.delete(client);
    }
  }
}

setInterval(() => {
  const cutoff = Date.now() - BOND_TTL_MS;
  for (const [code, s] of bondSessions.entries()) {
    if (s.updatedAt < cutoff && s.clients.size === 0) {
      bondSessions.delete(code);
    }
  }
}, 15 * 60 * 1000).unref();

app.post('/api/bond/sessions', (req, res) => {
  const b = req.body || {};
  const hostId = String(b.memberId || '').trim();
  const hostName = String(b.memberName || 'Host').trim().slice(0, 40) || 'Host';
  if (!hostId) return res.status(400).json({ error: 'memberId is required' });

  const code = generateBondCode();
  const now = Date.now();
  const session = {
    code,
    hostId,
    hostName,
    guestControls: b.guestControls !== false,
    nowPlaying: b.nowPlaying || null,
    isPlaying: Boolean(b.isPlaying),
    positionMs: Number(b.positionMs) || 0,
    updatedAt: now,
    queue: Array.isArray(b.queue) ? b.queue : [],
    members: new Map([[hostId, { id: hostId, name: hostName, isHost: true, joinedAt: now }]]),
    clients: new Set()
  };
  bondSessions.set(code, session);
  res.json({ session: serializeBondSession(session) });
});

app.get('/api/bond/sessions/:code', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const session = bondSessions.get(code);
  if (!session) return res.status(404).json({ error: 'Bond session not found or ended' });
  res.json({ session: serializeBondSession(session) });
});

app.get('/api/bond/sessions/:code/events', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const session = bondSessions.get(code);
  if (!session) return res.status(404).json({ error: 'Bond session not found or ended' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  session.clients.add(res);
  res.write(`event: state\ndata: ${JSON.stringify(serializeBondSession(session))}\n\n`);

  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch {}
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    session.clients.delete(res);
  });
});

app.post('/api/bond/sessions/:code/join', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const session = bondSessions.get(code);
  if (!session) return res.status(404).json({ error: 'Bond session not found or ended' });

  const b = req.body || {};
  const memberId = String(b.memberId || '').trim();
  const memberName = String(b.memberName || 'Listener').trim().slice(0, 40) || 'Listener';
  if (!memberId) return res.status(400).json({ error: 'memberId is required' });

  const isHost = memberId === session.hostId;
  session.members.set(memberId, {
    id: memberId,
    name: memberName,
    isHost,
    joinedAt: Date.now()
  });
  broadcastBond(session, 'state');
  res.json({ session: serializeBondSession(session) });
});

app.post('/api/bond/sessions/:code/leave', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const session = bondSessions.get(code);
  if (!session) return res.json({ ok: true });

  const memberId = String((req.body && req.body.memberId) || '').trim();
  if (memberId && memberId === session.hostId) {
    broadcastBond(session, 'ended', { code, reason: 'Host ended the Bond' });
    for (const c of session.clients) {
      try { c.end(); } catch {}
    }
    session.clients.clear();
    bondSessions.delete(code);
    return res.json({ ok: true, ended: true });
  }
  if (memberId) {
    session.members.delete(memberId);
    broadcastBond(session, 'state');
  }
  res.json({ ok: true, ended: false });
});

app.delete('/api/bond/sessions/:code/members/:memberId', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const session = bondSessions.get(code);
  if (!session) return res.status(404).json({ error: 'Bond session not found' });

  const requesterId = String(req.query.requesterId || (req.body && req.body.requesterId) || '').trim();
  if (requesterId !== session.hostId) {
    return res.status(403).json({ error: 'Only the host can remove members' });
  }
  const targetId = String(req.params.memberId || '').trim();
  if (targetId === session.hostId) {
    return res.status(400).json({ error: 'Host cannot be kicked' });
  }
  session.members.delete(targetId);
  broadcastBond(session, 'kicked', { memberId: targetId });
  broadcastBond(session, 'state');
  res.json({ session: serializeBondSession(session) });
});

app.patch('/api/bond/sessions/:code/settings', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const session = bondSessions.get(code);
  if (!session) return res.status(404).json({ error: 'Bond session not found' });

  const b = req.body || {};
  if (String(b.requesterId || '').trim() !== session.hostId) {
    return res.status(403).json({ error: 'Only the host can change Bond settings' });
  }
  if (typeof b.guestControls === 'boolean') {
    session.guestControls = b.guestControls;
  }
  broadcastBond(session, 'state');
  res.json({ session: serializeBondSession(session) });
});

app.post('/api/bond/sessions/:code/sync', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const session = bondSessions.get(code);
  if (!session) return res.status(404).json({ error: 'Bond session not found' });

  const b = req.body || {};
  const memberId = String(b.memberId || '').trim();
  if (memberId !== session.hostId && !session.guestControls) {
    return res.status(403).json({ error: 'Guest playback controls are disabled by host' });
  }

  if (b.nowPlaying !== undefined) session.nowPlaying = b.nowPlaying;
  if (typeof b.isPlaying === 'boolean') session.isPlaying = b.isPlaying;
  if (typeof b.positionMs === 'number' && Number.isFinite(b.positionMs)) {
    session.positionMs = Math.max(0, b.positionMs);
  }
  session.updatedAt = Date.now();
  broadcastBond(session, 'state');
  res.json({ session: serializeBondSession(session) });
});

app.post('/api/bond/sessions/:code/queue', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const session = bondSessions.get(code);
  if (!session) return res.status(404).json({ error: 'Bond session not found' });

  const b = req.body || {};
  const memberId = String(b.memberId || '').trim();
  const memberName = String(b.memberName || 'Listener').trim().slice(0, 40) || 'Listener';
  if (!b.song || !b.song.id) return res.status(400).json({ error: 'song is required' });

  const item = {
    uid: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    song: b.song,
    addedById: memberId,
    addedByName: memberName
  };
  session.queue.push(item);
  session.updatedAt = Date.now();
  broadcastBond(session, 'state');
  res.json({ session: serializeBondSession(session) });
});

app.delete('/api/bond/sessions/:code/queue/:uid', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const session = bondSessions.get(code);
  if (!session) return res.status(404).json({ error: 'Bond session not found' });

  const uid = String(req.params.uid || '').trim();
  const memberId = String(req.query.memberId || '').trim();
  const idx = session.queue.findIndex(q => q.uid === uid);
  if (idx === -1) return res.json({ session: serializeBondSession(session) });

  const target = session.queue[idx];
  if (memberId !== session.hostId && !session.guestControls && target.addedById !== memberId) {
    return res.status(403).json({ error: 'Not allowed to remove this queued track' });
  }
  session.queue.splice(idx, 1);
  session.updatedAt = Date.now();
  broadcastBond(session, 'state');
  res.json({ session: serializeBondSession(session) });
});

app.post('/api/bond/sessions/:code/queue/reorder', (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const session = bondSessions.get(code);
  if (!session) return res.status(404).json({ error: 'Bond session not found' });

  const b = req.body || {};
  const memberId = String(b.memberId || '').trim();
  if (memberId !== session.hostId && !session.guestControls) {
    return res.status(403).json({ error: 'Guest queue reordering is disabled by host' });
  }
  const from = Number(b.fromIndex);
  const to = Number(b.toIndex);
  if (
    Number.isInteger(from) && Number.isInteger(to) &&
    from >= 0 && from < session.queue.length &&
    to >= 0 && to < session.queue.length &&
    from !== to
  ) {
    const [moved] = session.queue.splice(from, 1);
    session.queue.splice(to, 0, moved);
    session.updatedAt = Date.now();
    broadcastBond(session, 'state');
  }
  res.json({ session: serializeBondSession(session) });
});

// ---------- Desktop Auto-Update Manifest ----------
app.get('/api/desktop/latest', (_req, res) => {
  if (process.env.SOUNDSIP_DESKTOP_MANIFEST_JSON) {
    try {
      return res.json(JSON.parse(process.env.SOUNDSIP_DESKTOP_MANIFEST_JSON));
    } catch (err) {
      return res.status(500).json({ error: 'Invalid desktop manifest configuration' });
    }
  }
  const version = (process.env.SOUNDSIP_DESKTOP_VERSION || '0.1.0').trim();
  const releaseNotes =
    process.env.SOUNDSIP_DESKTOP_NOTES ||
    'SoundSip Desktop Beta release with instant streaming, Spotify-style navigation, virtualized lists, and Light theme polish.';
  const publishedAt = process.env.SOUNDSIP_DESKTOP_PUBLISHED_AT || '2026-12-06T00:00:00Z';
  const platforms = {};
  if (process.env.SOUNDSIP_DESKTOP_WIN_URL) {
    platforms['windows-x86_64'] = {
      url: process.env.SOUNDSIP_DESKTOP_WIN_URL.trim(),
      sha256: (process.env.SOUNDSIP_DESKTOP_WIN_SHA256 || '').trim(),
      size_bytes: Number(process.env.SOUNDSIP_DESKTOP_WIN_SIZE || 0) || 0,
      kind: 'installer',
    };
  }
  return res.json({
    version,
    tag: `v${version}`,
    published_at: publishedAt,
    release_notes: releaseNotes,
    platforms,
  });
});

// ---------- JioSaavn API passthrough ----------
// SoundSip's own feature routes above are registered first and win. Any
// remaining /api/* request (e.g. /api/search/songs, /api/songs, /api/albums,
// /api/artists, /api/playlists) is forwarded to the embedded JioSaavn Hono app
// so the frontend only talks to this backend. Returns 503 if the app is absent.
app.use('/api', async (req, res) => {
  try {
    const hono = await jiosaavnAppPromise;
    if (!hono) {
      return res.status(503).json({ error: 'JioSaavn API not loaded on this server' });
    }

    const url = 'http://localhost' + req.originalUrl;
    const init = { method: req.method, headers: req.headers };

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      init.body = Buffer.concat(chunks);
    }

    const upstream = await hono.request(url, init);
    res.status(upstream.status);

    const ctype = upstream.headers.get('content-type');
    if (ctype) res.setHeader('content-type', ctype);

    const buf = Buffer.from(await upstream.arrayBuffer());
    res.send(buf);
  } catch (err) {
    res.status(502).json({ error: 'JioSaavn proxy error: ' + err.message });
  }
});

// ---------- Start ----------
app.listen(PORT, () => {
  console.log(`SoundSip server running on port ${PORT}`);
});
