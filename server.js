/* ============================================
   SoundSip Backend — Render Hosted Server
   ============================================
   Usage:
     npm install
     npm start
   ============================================ */

const express = require('express');
const cors = require('cors');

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

// ---------- Start ----------
app.listen(PORT, () => {
  console.log(`SoundSip server running on port ${PORT}`);
});
