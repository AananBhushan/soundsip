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

const app = express();
const PORT = process.env.PORT || 8080;

// ---------- Config ----------
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || '';
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || 'openai/gpt-4o-mini';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

// Push fan-out (prd §3.11). The Android app posts "a player joined this room",
// we resolve the other players' FCM tokens via Supabase REST and send FCM HTTP v1.
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || '';
const GOOGLE_CREDENTIALS = process.env.GOOGLE_CREDENTIALS || ''; // FCM service-account JSON
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const FCM_URL = 'https://fcm.googleapis.com/v1/projects/';
const FCM_CHANNEL_ID = 'battle_push';

// ---------- Middleware ----------
app.use(cors());
app.use(express.json());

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

function buildJudgePrompt(entries) {
  const lines = entries.map((e, i) => {
    const songs = e.songs
      .map(s => `"${s.title}" by ${s.artist}${s.album ? ` (Album: ${s.album})` : ''}`)
      .join(', ');
    return `${i + 1}. ${e.nickname}: ${songs}`;
  }).join('\n');

  return `You are a witty, fair music critic judging a "Song Battle" round. Each contestant picked songs from a shared music library. Judge whose overall music taste is BEST this round.

Consider: vibe and cohesion of their picks, variety, boldness/originality, and how well the songs work together as a set.

Contestants and their songs:
${lines}

Respond with ONLY valid JSON in exactly this shape:
{"winner":"<nickname of best contestant>","scores":[{"nickname":"<nickname>","score":<number 0-10>,"note":"<max 12 words>"}],"reasoning":"<2-3 sentences explaining the winner's taste>"}

The "winner" value MUST be one of the contestant nicknames above, spelled exactly.`;
}

function extractJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = fenced ? fenced[1] : text;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('No JSON found in AI response');
  return JSON.parse(raw.slice(start, end + 1));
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

    const aiRes = await fetch(OPENROUTER_URL, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + OPENROUTER_API_KEY,
        'Content-Type': 'application/json',
        'HTTP-Referer': req.headers.origin || 'https://soundsip.netlify.app',
        'X-Title': 'SoundSip Song Battle'
      },
      body: JSON.stringify({
        model: OPENROUTER_MODEL,
        messages: [
          { role: 'system', content: 'You are a music critic. Always respond with only valid JSON.' },
          { role: 'user', content: buildJudgePrompt(entries) }
        ],
        temperature: 0.7,
        max_tokens: 600
      })
    });

    if (!aiRes.ok) {
      const detail = await aiRes.text().catch(() => '');
      return res.status(502).json({ error: 'OpenRouter request failed: ' + detail.slice(0, 300) });
    }

    const data = await aiRes.json();
    const content = data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content
      : '';

    let verdict;
    try {
      verdict = extractJson(content);
    } catch (err) {
      return res.status(502).json({ error: 'Could not parse AI response as JSON', raw: String(content).slice(0, 500) });
    }

    if (!verdict.winner || !Array.isArray(verdict.scores)) {
      return res.status(502).json({ error: 'AI response missing required fields', raw: verdict });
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

async function supabaseGet(pathAndQuery) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${pathAndQuery}`, {
    headers: {
      apikey: SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`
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

// ---------- Music recommendation helpers (Home feed + search) ----------

const REC_CACHE_TTL_MS = 5 * 60 * 1000;
const recCache = new Map(); // key: "home:<uid>" | "recs:<uid>" -> { at, payload }
const catalogCache = { at: 0, rows: null };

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
  return {
    id: row.id,
    title: row.title,
    artist: row.artist,
    album: row.album || '',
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
  const rows = await supabaseGet(
    'songs?select=id,title,artist,album,duration,file_path,cover_path,genre&order=id'
  );
  catalogCache.at = Date.now();
  catalogCache.rows = rows;
  return rows;
}

// ---- Hybrid scorer (port of test.html rankRecs / recTerms) ----
// tokens: artist (x2), title unigrams, album unigrams, genre, dur:<l|m|s>.
// (No d:<decade> token — the songs schema has no year column yet.)
// score = 0.65 * cosine + 0.35 * log-pop-normalized; skip seeds; ≤3 per artist.

function artistList(song) {
  return String(song.artist || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

function recTerms(song) {
  const title = String(song.title || '');
  const album = String(song.album || '');
  const genre = String(song.genre || '').toLowerCase().trim();
  const durB = !song.duration ? '' : song.duration < 150 ? 'dur:short' : song.duration < 330 ? 'dur:med' : 'dur:long';
  const terms = [];
  const push = (t) => {
    const w = String(t || '').toLowerCase().trim();
    if (w && w.length > 1) terms.push(w);
  };
  for (const a of artistList(song)) { push(a); push(a); }
  for (const tok of title.split(/[^a-z0-9]+/i)) push(tok);
  for (const tok of album.split(/[^a-z0-9]+/i)) push(tok);
  push(genre);
  push(durB);
  return terms;
}

function recVector(it, idf) {
  const v = new Map();
  for (const t of recTerms(it)) v.set(t, (v.get(t) || 0) + (idf.get(t) || 0));
  return v;
}

function vecDot(a, b) {
  let s = 0;
  for (const [k, w] of a) if (b.has(k)) s += w * b.get(k);
  return s;
}

function vecNorm(v) {
  let s = 0;
  for (const w of v.values()) s += w * w;
  return Math.sqrt(s) || 1;
}

function cosine(a, b) {
  return vecDot(a, b) / (vecNorm(a) * vecNorm(b));
}

function rankRecs(pool, seeds, n) {
  const arr = pool instanceof Map ? [...pool.values()] : pool;
  const N = arr.length;
  if (!N || !seeds.length) return [];
  const df = new Map();
  for (const s of arr) {
    const seen = new Set();
    for (const t of recTerms(s)) {
      if (!seen.has(t)) { seen.add(t); df.set(t, (df.get(t) || 0) + 1); }
    }
  }
  const idf = new Map();
  for (const [t, c] of df) idf.set(t, Math.log(1 + N / (1 + c)));
  const seedVec = new Map();
  for (const sd of seeds) for (const [k, w] of recVector(sd, idf)) seedVec.set(k, (seedVec.get(k) || 0) + w);
  const maxPop = Math.max(1, ...arr.map((x) => Number(x.playCount) || 0));
  const played = new Set(seeds.map((x) => String(x.id)));
  const scored = [];
  for (const s of arr) {
    if (played.has(String(s.id))) continue;
    const sim = cosine(seedVec, recVector(s, idf));
    if (sim <= 0) continue;
    const popN = Math.log1p(Number(s.playCount) || 0) / Math.log1p(maxPop);
    scored.push({ song: s, sim, pop: popN, score: 0.65 * sim + 0.35 * popN });
  }
  scored.sort((a, b) => b.score - a.score);
  const perArt = new Map();
  const out = [];
  for (const r of scored) {
    const key = (artistList(r.song)[0] || '?').toLowerCase();
    if ((perArt.get(key) || 0) >= 3) continue;
    perArt.set(key, (perArt.get(key) || 0) + 1);
    out.push(r);
    if (out.length >= n) break;
  }
  return out;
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

// ---------- Home feed + Search recommendations ----------

/**
 * GET /api/home?uid=
 * Hybrid Home feed via service-role Supabase reads:
 *   recent  — the user's recently played songs
 *   made    — rankRecs over the catalog (seeds = last 6 plays, favorites +1 pop)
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
    if (hit && Date.now() - hit.at < REC_CACHE_TTL_MS) return res.json(hit.payload);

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
    let seeds = [];
    const favSet = new Set();

    if (uid) {
      const seedRows = await supabaseGet(
        `recently_played?select=song_id&user_id=eq.${encodeURIComponent(uid)}&order=played_at.desc&limit=6`
      );
      const seen = new Set();
      for (const r of seedRows) {
        const s = byId.get(String(r.song_id));
        if (s && !seen.has(String(s.id))) { seen.add(String(s.id)); seeds.push(s); }
      }
      try {
        const favRows = await supabaseGet(`favorites?select=song_id&user_id=eq.${encodeURIComponent(uid)}`);
        for (const r of favRows) favSet.add(String(r.song_id));
      } catch (err) { /* favorites are optional — continue without them */ }
    }

    if (seeds.length) {
      rails.push({ id: 'recent', title: 'Recently played', items: seeds.map(toClientSong) });
    }

    if (uid && seeds.length) {
      const pool = catalog.map((s) => {
        const id = String(s.id);
        return Object.assign({}, s, { playCount: (popCounts.get(id) || 0) + (favSet.has(id) ? 1 : 0) });
      });
      const recs = rankRecs(pool, seeds, 12);
      if (recs.length) {
        const names = seeds.slice(0, 3).map((x) => x.title).filter(Boolean);
        const reason = names.length
          ? 'Because you played "' + names[0] + '"' + (names.length > 1 ? ' +' + (names.length - 1) + ' more' : '')
          : 'Made for you';
        rails.push({
          id: 'made',
          title: 'Made for you',
          reason,
          items: recs.map((r) => ({ ...toClientSong(r.song), match: Math.round(r.score * 100), why: whyTag(r.song, seeds) }))
        });
      }
    }

    const trending = catalog
      .map((s) => ({ s, c: popCounts.get(String(s.id)) || 0 }))
      .filter((x) => x.c > 0)
      .sort((a, b) => b.c - a.c)
      .slice(0, 12)
      .map((x) => toClientSong(x.s));
    rails.push({ id: 'trending', title: 'Trending now', items: trending.length ? trending : newest.map(toClientSong) });

    const payload = { rails };
    recCache.set(cacheKey, { at: Date.now(), payload });
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/search/suggest?q=
 * Typeahead: prefix suggestions over search_history (ILIKE) + in-memory catalog
 * for songs / artists / albums.
 */
app.get('/api/search/suggest', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 60);
    if (!q) return res.json({ queries: [], songs: [], artists: [], albums: [] });

    const lower = q.toLowerCase();
    const catalog = await loadCatalog();
    const songs = catalog
      .filter((s) =>
        (s.title || '').toLowerCase().includes(lower) ||
        (s.artist || '').toLowerCase().includes(lower) ||
        ((s.album || '').toLowerCase().includes(lower))
      )
      .slice(0, 3)
      .map(toClientSong);
    const artists = [...new Set(catalog.map((s) => s.artist).filter(Boolean))]
      .filter((a) => a.toLowerCase().includes(lower))
      .slice(0, 3);
    const albums = [...new Set(catalog.map((s) => s.album).filter(Boolean))]
      .filter((a) => a.toLowerCase().includes(lower))
      .slice(0, 3);

    let queries = [];
    if (SUPABASE_URL && SUPABASE_SERVICE_KEY) {
      try {
        // PostgREST: `*` is the LIKE wildcard -> prefix match.
        queries = await supabaseGet(
          `search_history?select=query&query=ilike.${encodeURIComponent(q)}*&limit=500`
        );
      } catch (err) { /* history is optional */ }
    }
    const countMap = new Map();
    for (const r of queries) {
      const key = String(r.query || '').trim();
      if (key) countMap.set(key, (countMap.get(key) || 0) + 1);
    }
    const suggestions = [...countMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([key, count]) => ({ q: key, count }));

    res.json({ queries: suggestions, songs, artists, albums });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/search/recommendations?uid=
 * Chips under the search bar: hot searches (14-day window, grouped) +
 * personalized (distinct artists from the user's last 20 plays, + recent own
 * queries). Cached 5 min.
 */
app.get('/api/search/recommendations', async (req, res) => {
  try {
    const uid = sanitizeUid(req.query.uid);
    const cacheKey = 'recs:' + (uid || 'guest');
    const hit = recCache.get(cacheKey);
    if (hit && Date.now() - hit.at < REC_CACHE_TTL_MS) return res.json(hit.payload);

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
        hotSearches = [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k]) => k);
      } catch (err) { /* history is optional */ }
    }

    const personalized = [];
    if (uid) {
      try {
        const rows = await supabaseGet(
          `recently_played?select=song_id&user_id=eq.${encodeURIComponent(uid)}&order=played_at.desc&limit=20`
        );
        const catalog = await loadCatalog();
        const byId = new Map(catalog.map((s) => [String(s.id), s]));
        const seen = new Set();
        for (const r of rows) {
          const s = byId.get(String(r.song_id));
          if (!s) continue;
          for (const a of artistList(s)) {
            const k = a.toLowerCase();
            if (!seen.has(k)) { seen.add(k); personalized.push(a); }
            if (personalized.length >= 6) break;
          }
          if (personalized.length >= 6) break;
        }
      } catch (err) { /* ignore */ }
      try {
        const mine = await supabaseGet(
          `search_history?select=query&user_id=eq.${encodeURIComponent(uid)}&order=searched_at.desc&limit=3`
        );
        for (const r of mine) {
          const k = String(r.query || '').trim();
          if (k && !personalized.includes(k)) personalized.push(k);
          if (personalized.length >= 6) break;
        }
      } catch (err) { /* ignore */ }
    }

    const payload = { hotSearches, personalized };
    recCache.set(cacheKey, { at: Date.now(), payload });
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/events/search
 * Fire-and-forget query log -> search_history (best effort, failures ignored).
 */
app.post('/api/events/search', async (req, res) => {
  try {
    const rawQuery = String((req.body || {}).query || '').trim().slice(0, 60);
    if (!rawQuery) return res.status(400).json({ error: 'query is required' });

    const rawUid = String((req.body || {}).user_id || '').trim();
    const user_id = rawUid && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawUid) ? rawUid : null;

    if (SUPABASE_URL && SUPABASE_SERVICE_KEY) {
      try {
        await supabasePost('search_history', { user_id, query: rawQuery });
      } catch (err) { /* best effort — client has already swallowed */ }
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
    album: (s.album && s.album.name) || (s.more_info && s.more_info.album) || '',
    duration: Number(s.duration) || Number((s.more_info && s.more_info.duration)) || 0,
    file,
    cover,
    language: s.language || '',
    year: s.year || (s.more_info && s.more_info.year) || '',
    genre,
    subtitle: s.subtitle || '',
    type: s.type || '',
    label: (s.more_info && s.more_info.label) || '',
    playCount: Number(s.play_count) || 0,
    hasLyrics: !!s.hasLyrics,
    featured_artists: featured.filter((a) => a && !primary.includes(a)).map((a) => a.name).filter(Boolean),
    isJioSaavn: true
  };
}

async function jiosaavnSearchSongs(query, limit) {
  const body = await jiosaavnRequest('/api/search/songs?query=' + encodeURIComponent(query) + '&limit=' + (limit || 10));
  return (body.data && Array.isArray(body.data.results)) ? body.data.results : [];
}

// JioSaavn song tokens are short alphanumeric strings (e.g. "YiVML4Zo");
// the old Supabase catalog used numeric ids. Only treat non-numeric tokens as seedable.
function isJioSaavnId(v) { return /^[A-Za-z0-9]{4,12}$/.test(String(v)) && !/^\d+$/.test(String(v)); }

app.get('/api/jiosaavn/home', async (req, res) => {
  try {
    const uid = sanitizeUid(req.query.uid);
    const cacheKey = 'jhome:' + (uid || 'guest');
    const hit = recCache.get(cacheKey);
    if (hit && Date.now() - hit.at < REC_CACHE_TTL_MS) return res.json(hit.payload);

    const rails = [];

    // ---------- Gather seeds (user's JioSaavn + library plays/favorites) ----------
    const jioSeeds = [];
    const libSeeds = [];
    if (uid && SUPABASE_URL && SUPABASE_SERVICE_KEY) {
      try {
        const [recentRows, favRows] = await Promise.all([
          supabaseGet(`recently_played?select=song_id&user_id=eq.${encodeURIComponent(uid)}&order=played_at.desc&limit=12`),
          supabaseGet(`favorites?select=song_id&user_id=eq.${encodeURIComponent(uid)}&limit=100`)
        ]);
        const seedIds = [...new Set([
          ...recentRows.map((r) => String(r.song_id)),
          ...favRows.map((r) => String(r.song_id))
        ])].slice(0, 20);
        const seenJio = new Set();
        const seenLib = new Set();
        for (const id of seedIds) {
          if (isJioSaavnId(id) && !seenJio.has(id)) {
            seenJio.add(id);
            jioSeeds.push(String(id));
          } else if (!seenLib.has(id)) {
            seenLib.add(id);
            libSeeds.push(id);
          }
        }
      } catch (err) { /* personalization optional */ }
    }

    // ---------- Enrich JioSaavn seeds (fetch full metadata by IDs) ----------
    const enrichedJioSeeds = [];
    if (jioSeeds.length > 0) {
      try {
        for (let i = 0; i < jioSeeds.length; i += 10) {
          const chunk = jioSeeds.slice(i, i + 10);
          const body = await jiosaavnRequest('/api/songs?ids=' + encodeURIComponent(chunk.join(',')));
          const raws = (body.data && Array.isArray(body.data)) ? body.data : [];
          for (const raw of raws) {
            const s = jiosaavnToSong(raw);
            if (s && s.file) enrichedJioSeeds.push(s);
          }
        }
      } catch (err) { /* skip un-enrichable seeds */ }
    }

    // ---------- Enrich library seeds (from in-memory catalog) ----------
    const enrichedLibSeeds = [];
    {
      const catalog = await loadCatalog();
      const byId = new Map(catalog.map((s) => [String(s.id), s]));
      for (const id of libSeeds) {
        const row = byId.get(String(id));
        if (row) enrichedLibSeeds.push({
          id: row.id,
          title: row.title,
          artist: row.artist,
          album: row.album || '',
          duration: Number(row.duration) || 0,
          genre: row.genre || '',
          language: row.language || '',
          year: row.year || '',
          playCount: Number(row.play_count) || 0,
          isJioSaavn: false,
          file: storageUrl('songs', row.file_path),
          cover: storageUrl('covers', row.cover_path)
        });
      }
    }

    const allSeeds = [...enrichedJioSeeds, ...enrichedLibSeeds];

    // ---------- Build candidate pool from trending queries ----------
    const TRENDING_QUERIES = ['hindi hits', 'english hits', 'pop', 'love songs', 'party', 'punjabi', 'tamil hits', 'retro'];
    const seen = new Set();
    const candidatePool = [];
    try {
      for (const q of TRENDING_QUERIES) {
        const rows = await jiosaavnSearchSongs(q, 8);
        for (const r of rows) {
          const s = jiosaavnToSong(r);
          if (!s.file || seen.has(String(s.id))) continue;
          seen.add(String(s.id));
          candidatePool.push(s);
          if (candidatePool.length >= 60) break;
        }
        if (candidatePool.length >= 60) break;
      }
    } catch (err) { /* skip */ }

    // ---------- Made for you (hybrid scorer) ----------
    if (allSeeds.length && candidatePool.length) {
      try {
        const recs = hybridRec.recommend(allSeeds, candidatePool, { limit: 12 });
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

    // ---------- Trending (fallback when no personalization) ----------
    if (candidatePool.length) {
      // Trend rank: by playCount within the fetched pool
      const trending = candidatePool
        .slice()
        .sort((a, b) => (Number(b.playCount) || 0) - (Number(a.playCount) || 0))
        .slice(0, 12)
        .map(toClientHybridSong);
      rails.push({ id: 'trending', title: 'Trending now', items: trending });
    }

    if (!rails.length) throw new Error('No JioSaavn rails could be built');

    const payload = { rails };
    recCache.set(cacheKey, { at: Date.now(), payload });
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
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
