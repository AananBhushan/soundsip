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

// ---------- Start ----------
app.listen(PORT, () => {
  console.log(`SoundSip server running on port ${PORT}`);
});
