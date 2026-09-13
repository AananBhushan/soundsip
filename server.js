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

      // Sanitize: the winner must be one of the entered nicknames; fall back to
      // the highest score if the model drifted.
      const nicknames = entries.map(e => e.nickname);
      if (!nicknames.includes(parsed.winner)) {
        const top = (parsed.scores || []).slice()
          .sort((a, b) => (b.score || 0) - (a.score || 0))[0];
        if (top && nicknames.includes(top.nickname)) parsed.winner = top.nickname;
      }

      verdict = parsed;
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
const SUGGEST_CACHE_TTL_MS = 30 * 1000;
const COLLAB_CACHE_TTL_MS = 30 * 60 * 1000;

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
const suggestCache = new TtlLruCache(80);
const collabCache = { at: 0, model: null }; // ALS model refreshed every 30 min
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

// ---- Search-string helpers (typo tolerance + fuzzy grouping) ----
// Hybrid content scoring now lives in hybrid-recommender.js; this section is
// only the substring/edit-distance machinery used by suggest + hot-searches.

function artistList(song) {
  return String(song.artist || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

// Lowercase + strip diacritics so "José" matches "jose".
function normalizeText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function levenshtein(a, b) {
  a = String(a || '');
  b = String(b || '');
  if (a === b) return 0;
  if (!a) return b.length;
  if (!b) return a.length;
  if (Math.abs(a.length - b.length) > 4) return 99; // cheap gate: big edits not wanted
  const m = a.length;
  const n = b.length;
  const prev = new Array(n + 1);
  const cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    for (let j = 0; j <= n; j++) prev[j] = cur[j];
  }
  return prev[n];
}

function trigrams(str) {
  const s = normalizeText(str);
  if (s.length < 3) return [s];
  const out = [];
  for (let i = 0; i + 3 <= s.length; i++) out.push(s.slice(i, i + 3));
  return out;
}

function diceCoeff(a, b) {
  const A = trigrams(a);
  const B = trigrams(b);
  if (!A.length || !B.length) return normalizeText(a) === normalizeText(b) ? 1 : 0;
  const set = new Set(B);
  let overlap = 0;
  for (const t of A) if (set.has(t)) overlap++;
  return (2 * overlap) / (A.length + B.length);
}

// Group near-duplicate hot searches (typos / case / accents) via trigram dice
// >= threshold or containment, keeping the most common representative.
function fuseHotSearches(entries, threshold = 0.6) {
  const reps = [];
  for (const [query, count] of entries) {
    const a = normalizeText(query);
    let merged = false;
    for (const rep of reps) {
      const b = normalizeText(rep.query);
      if (a === b || diceCoeff(a, b) >= threshold || a.includes(b) || b.includes(a)) {
        rep.count += count;
        merged = true;
        break;
      }
    }
    if (!merged) reps.push({ query, count });
  }
  return reps.sort((x, y) => y.count - x.count);
}

// Row-level typeahead scoring (prefix > typo > substring, per field weight):
//   title token:  prefix +3 | edit<=1 +2 | anywhere +1.5    exact field +6
//   artist token: prefix +2 | edit<=1 +1.5 | anywhere +1    exact field +2
//   album token:  prefix +1 | edit<=1 +0.5 | anywhere +0.5  exact field +1
function scoreSearchRow(row, q) {
  const norm = normalizeText(q);
  const tokens = norm.split(/\s+/).filter((t) => t.length > 1);
  if (!tokens.length) return 0;
  let score = 0;
  const hit = (field, w, exactField) => {
    const f = normalizeText(field);
    if (!f) return;
    for (const tok of tokens) {
      if (f === tok) continue; // exact whole-field handled below
      if (f.startsWith(tok)) { score += w.prefix; continue; }
      if (f.includes(tok)) { score += w.inclusion; continue; }
      if (levenshtein(tok, f.slice(0, tok.length)) <= 1) { score += w.edit; continue; }
    }
    if (f === norm) score += exactField;
  };
  hit(row.title, { prefix: 3, edit: 2, inclusion: 1.5 }, 6);
  hit(row.artist, { prefix: 2, edit: 1.5, inclusion: 1 }, 2);
  hit(row.album, { prefix: 1, edit: 0.5, inclusion: 0.5 }, 1);
  return score;
}

function rankStrings(values, q, n) {
  return values
    .map((v) => ({ v, score: scoreSearchRow({ title: v }, q) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, n)
    .map((x) => x.v);
}

// -------- Collaborative (ALS) helpers (Phase C) --------

// Builds / refreshes the global implicit-ALS model from everyone's
// recently_played (30-day) + favorites. Returns null when there isn't enough
// signal (<50 interactions) or on any Supabase error — callers fall back to
// hybrid/popular rails, so recs degrade gracefully instead of failing.
async function getCollabModel() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) return null;
  if (collabCache.model && Date.now() - collabCache.at < COLLAB_CACHE_TTL_MS) return collabCache.model;
  try {
    const since = new Date(Date.now() - 30 * 86400000).toISOString();
    const [recent, favs] = await Promise.all([
      supabaseGet(`recently_played?select=user_id,song_id&played_at=gte.${encodeURIComponent(since)}&limit=8000`),
      supabaseGet(`favorites?select=user_id,song_id&limit=8000`)
    ]);
    const interactions = [];
    for (const r of recent) if (r.user_id && r.song_id) interactions.push({ userId: r.user_id, itemId: r.song_id, value: 1 });
    for (const r of favs) if (r.user_id && r.song_id) interactions.push({ userId: r.user_id, itemId: r.song_id, value: 2 });
    let model = null;
    if (interactions.length >= 50) {
      const t0 = Date.now();
      const fitted = new collabRec.ImplicitRecommender({ factors: 8, iterations: 12, alpha: 40, lambda: 0.1 }).fit(interactions);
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
  }
}

// Jaccard similar-listeners rail: users who shared >=2 favorites with the
// current user vote on what to surface next. Returns up to n library songs.
async function getSimilarListenersRecs(uid, byId, n) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) return [];
  const rows = await supabaseGet(`favorites?select=user_id,song_id&limit=8000`);
  const perUser = new Map();
  for (const r of rows) {
    if (!r.user_id || !r.song_id) continue;
    if (!perUser.has(r.user_id)) perUser.set(r.user_id, []);
    perUser.get(r.user_id).push(String(r.song_id));
  }
  const mine = perUser.get(uid);
  if (!mine || mine.length < 2) return [];
  const mySet = new Set(mine);
  const myUnion = new Set(mine);
  const candidates = [];
  for (const [other, songs] of perUser) {
    if (other === uid) continue;
    let inter = 0;
    for (const s of songs) if (mySet.has(s)) inter++;
    if (inter < 2) continue;
    const union = new Set(songs);
    for (const s of mine) union.add(s);
    const jac = inter / (union.size || 1);
    if (jac >= 0.12) candidates.push({ other, jac, songs });
  }
  candidates.sort((a, b) => b.jac - a.jac);
  const recs = [];
  const seen = new Set();
  const perArtist = new Map();
  for (const c of candidates.slice(0, 6)) {
    for (const id of c.songs) {
      if (recs.length >= n) break;
      if (mySet.has(id) || seen.has(id)) continue;
      const row = byId.get(id);
      if (!row) continue;
      const aKey = String(row.artist || '?').toLowerCase();
      if ((perArtist.get(aKey) || 0) >= 3) continue;
      perArtist.set(aKey, (perArtist.get(aKey) || 0) + 1);
      seen.add(id);
      recs.push(row);
    }
    if (recs.length >= n) break;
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
    let seeds = [];
    let recentlyPlayedIds = [];
    const favSet = new Set();

    if (uid) {
      // Fetch up to 100 of the user's recent plays: the first 6 (playable in
      // the library) are "seeds", the full set feeds the hybrid novelty blend.
      const seedRows = await supabaseGet(
        `recently_played?select=song_id&user_id=eq.${encodeURIComponent(uid)}&order=played_at.desc&limit=100`
      );
      const seen = new Set();
      for (const r of seedRows) {
        const id = String(r.song_id);
        if (seen.has(id)) continue;
        seen.add(id);
        recentlyPlayedIds.push(id);
        const s = byId.get(id);
        if (s && seeds.length < 6) seeds.push(s);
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
      const recs = hybridRec.recommend(seeds, pool, { limit: 12, recentlyPlayedIds });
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

    // ---- Collaborative + Jaccard rails (Phase C) ----
    if (uid) {
      const model = await getCollabModel();
      if (model) {
        const collabIds = model.userRecs(uid, 12, recentlyPlayedIds);
        const items = collabIds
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
 * Typeahead: token-prefix/edit-tolerance row scoring over the in-memory catalog
 * (songs / artists / albums / genres) + ranked search_history suggestions.
 * Cached 30 s per (normalized) query so keystrokes stay cheap.
 */
app.get('/api/search/suggest', async (req, res) => {
  try {
    const raw = String(req.query.q || '').trim().slice(0, 60);
    if (!raw) return res.json({ queries: [], songs: [], artists: [], albums: [], genres: [] });

    const cacheKey = 'sug:' + normalizeText(raw);
    const cached = suggestCache.get(cacheKey);
    if (cached) return res.json(cached);

    const norm = normalizeText(raw);
    const catalog = await loadCatalog();

    // ---- Songs / artists / albums / genres via token scoring ----
    const songRows = catalog
      .map((s) => ({ s, score: scoreSearchRow(s, norm) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 6)
      .map((x) => x.s);
    const songs = songRows.map(toClientSong);

    const artistSet = new Set();
    const albumSet = new Set();
    const genreCount = new Map();
    for (const s of songRows) {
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
        // PostgREST: `*` is the LIKE wildcard -> prefix match.
        const rows = await supabaseGet(
          `search_history?select=query&query=ilike.${encodeURIComponent(raw)}*&limit=500`
        );
        for (const r of rows) {
          const k = String(r.query || '').trim();
          if (k) queries.set(k, (queries.get(k) || 0) + 1);
        }
      } catch (err) { /* history optional */ }
      if (!queries.size) {
        // No exact prefix matches: roll recent history and typo-match in memory.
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
      const matches = tokensMatch(kn, norm);
      if (matches) {
        suggestions.push({ q: key, count });
        if (suggestions.length >= 40) break;
      }
    }
    suggestions.sort((a, b) => b.count - a.count);

    const payload = { queries: suggestions.slice(0, 5), songs, artists, albums, genres };
    suggestCache.set(cacheKey, payload, SUGGEST_CACHE_TTL_MS);
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Does a normalized candidate ("hindi hits") match the typed tokens?
// Any token must be a prefix of the candidate, a prefix of any candidate word,
// contained in it, or within 1 edit of a candidate word's start.
function tokensMatch(candidate, typed) {
  const toks = typed.split(/\s+/).filter((t) => t.length > 1);
  if (!toks.length) return true;
  const words = candidate.split(/\s+/);
  return toks.some(
    (t) => candidate.startsWith(t) ||
           candidate.includes(t) ||
           words.some((w) => w.startsWith(t) || levenshtein(t, w.slice(0, t.length)) <= 1)
  );
}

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
        // Fuzzy-group typos / case / accents so "arijit singh" and "airjit sing"
        // collapse into one chip.
        hotSearches = fuseHotSearches([...m.entries()]).slice(0, 6).map((x) => x.query);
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
    recCache.set(cacheKey, payload);
    res.json(payload);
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
    collab: {
      loaded: !!collabCache.model,
      users: collabCache.model ? collabCache.model.usersCount : 0,
      items: collabCache.model ? collabCache.model.itemsCount : 0,
      lastBuiltAt: collabCache.at || null,
      ttlMs: COLLAB_CACHE_TTL_MS
    }
  });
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
    if (hit) return res.json(hit);

    const rails = [];

    // ---------- Gather seeds (user's JioSaavn + library plays/favorites) ----------
    const jioSeeds = [];
    const libSeeds = [];
    let recentPlayedIds = [];
    if (uid && SUPABASE_URL && SUPABASE_SERVICE_KEY) {
      try {
        const [recentRows, favRows] = await Promise.all([
          supabaseGet(`recently_played?select=song_id&user_id=eq.${encodeURIComponent(uid)}&order=played_at.desc&limit=12`),
          supabaseGet(`favorites?select=song_id&user_id=eq.${encodeURIComponent(uid)}&limit=100`)
        ]);
        // Full history for the hybrid novelty blend (already-played id list).
        recentPlayedIds = recentRows.map((r) => String(r.song_id));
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

    // ---------- Build candidate pool from dynamic (seed-driven) + trending queries ----------
    // Dynamic queries follow the user's seed languages/genres so the pool
    // actually matches their taste, not just a fixed playlist list.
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
    }
    const TRENDING_QUERIES = ['hindi hits', 'english hits', 'pop', 'love songs', 'party', 'punjabi', 'tamil hits', 'retro'];
    const queriesToFetch = [...new Set([...dynamicQueries, ...TRENDING_QUERIES])].slice(0, 14);
    const seen = new Set();
    const candidatePool = [];
    try {
      for (const q of queriesToFetch) {
        const rows = await jiosaavnSearchSongs(q, 14);
        for (const r of rows) {
          const s = jiosaavnToSong(r);
          if (!s.file || seen.has(String(s.id))) continue;
          seen.add(String(s.id));
          candidatePool.push(s);
          if (candidatePool.length >= 200) break;
        }
        if (candidatePool.length >= 200) break;
      }
    } catch (err) { /* skip */ }

    // ---------- Made for you (hybrid scorer) ----------
    if (allSeeds.length && candidatePool.length) {
      try {
        const recs = hybridRec.recommend(allSeeds, candidatePool, { limit: 12, recentlyPlayedIds: recentPlayedIds });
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

    // ---------- "Listeners also played" (item-item ALS, Phase C) ----------
    // Seeds the model on the user's JioSaavn plays and enriches the co-played
    // ids back into streamable songs via the embedded JioSaavn API.
    try {
      const model = await getCollabModel();
      if (model && enrichedJioSeeds.length) {
        const seedSids = [...new Set(enrichedJioSeeds.map((s) => String(s.id)))].slice(0, 3);
        const likeThis = [];
        const seenLike = new Set();
        for (const sid of seedSids) {
          for (const r of model.itemRecs(sid, 5)) {
            if (r.score < 0.05 || seenLike.has(r.id)) continue;
            seenLike.add(r.id);
            likeThis.push(r.id);
          }
        }
        if (likeThis.length) {
          const songs = [];
          for (let i = 0; i < likeThis.length; i += 10) {
            const chunk = likeThis.slice(i, i + 10);
            const body = await jiosaavnRequest('/api/songs?ids=' + encodeURIComponent(chunk.join(',')));
            const raws = (body.data && Array.isArray(body.data)) ? body.data : [];
            for (const raw of raws) {
              const s = jiosaavnToSong(raw);
              if (s && s.file) songs.push(s);
            }
          }
          if (songs.length) rails.push({ id: 'listeners', title: 'Listeners also played', items: songs.slice(0, 12).map(toClientHybridSong) });
        }
      }
    } catch (err) { /* optional rail */ }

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
    recCache.set(cacheKey, payload);
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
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
    const { email } = req.body || {};
    if (!EMAIL_RE.test(String(email || ''))) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    await fetch(SUPABASE_URL + '/auth/v1/recover', {
      method: 'POST',
      headers: goTrueHeaders(),
      body: JSON.stringify({ email })
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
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
    const actor = await resolveActor(req, req.body || {});
    if (!actor) return res.status(401).json({ error: 'You must be logged in to upload songs.' });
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
    res.json(toClientLibrarySong(row));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/library/songs/:id', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const actor = await resolveActor(req);
    if (!actor) return res.status(401).json({ error: 'You must be logged in to delete songs.' });
    const id = req.params.id;
    const rows = await supabaseGet(
      'songs?select=storage_path&id=eq.' + encodeURIComponent(id) + '&uploader_id=eq.' + encodeURIComponent(actor) + '&limit=1'
    );
    const row = Array.isArray(rows) && rows.length ? rows[0] : null;
    const del = await supabaseReq('DELETE', 'songs?id=eq.' + encodeURIComponent(id) + '&uploader_id=eq.' + encodeURIComponent(actor));
    if (!del.ok) {
      return res.status(del.status || 500).json({ error: (del.body && del.body.message) || 'Could not delete song.' });
    }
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
    const uid = uuidOrNull(req.query.uid);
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
    const actor = await resolveActor(req, req.body || {});
    if (!actor) return res.status(401).json({ error: 'You must be logged in to create playlists.' });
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
  const actor = await resolveActor(req, req.body || {});
  if (!actor) {
    res.status(401).json({ error: 'You must be logged in to modify playlists.' });
    return null;
  }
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

// ---------- Favorites ----------

app.get('/api/favorites', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const uid = uuidOrNull(req.query.uid);
    if (!uid) return res.status(400).json({ error: 'uid is required.' });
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
    const actor = await resolveActor(req, req.body || {});
    const { song_id, song_type, song_snapshot } = req.body || {};
    if (!actor || song_id === undefined || song_id === null) {
      return res.status(400).json({ error: 'user_id and song_id are required.' });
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
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/favorites', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const actor = await resolveActor(req, req.body || {});
    const { song_id } = req.body || {};
    if (!actor || song_id === undefined || song_id === null) {
      return res.status(400).json({ error: 'user_id and song_id are required.' });
    }
    const del = await supabaseReq('DELETE', 'favorites?user_id=eq.' + encodeURIComponent(actor) + '&song_id=eq.' + encodeURIComponent(song_id));
    if (!del.ok) {
      return res.status(del.status || 500).json({ error: (del.body && del.body.message) || 'Could not remove favorite.' });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Recently played ----------

app.get('/api/recent', async (req, res) => {
  try {
    if (!requireSupabase(res)) return;
    const uid = uuidOrNull(req.query.uid);
    if (!uid) return res.status(400).json({ error: 'uid is required.' });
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
    const actor = await resolveActor(req, req.body || {});
    const { song_id, song_type, song_snapshot, played_at } = req.body || {};
    if (!actor || song_id === undefined || song_id === null) {
      return res.status(400).json({ error: 'user_id and song_id are required.' });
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
