'use strict';

/**
 * Cross-platform playlist import & fuzzy track matching for SoundSip.
 * Adapted from TuneFlow's parsers + multi-stage Levenshtein/Jaccard matcher,
 * plus public Spotify embed & YouTube/YT Music playlist URL extraction.
 */

const EXTINF_RE = /^#EXTINF:(-?\d+)\s*,(.*)$/;
const NOISE_PARENS_RE =
  /[\(\[]\s*(?:(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?|radio\s+edit|album\s+version|deluxe(?:\s+edition)?|explicit|clean|feat\.?[^\)\]]*|ft\.?[^\)\]]*|live[^\)\]]*|from\s+["']?[^\)\]]*)\s*[\)\]]/gi;
const FEAT_SUFFIX_RE = /\s+(?:feat\.?|ft\.?|featuring)\s+.*$/i;

function splitArtistTitle(label) {
  const clean = String(label || '').trim();
  if (clean.includes(' - ')) {
    const idx = clean.indexOf(' - ');
    return { artist: clean.slice(0, idx).trim(), title: clean.slice(idx + 3).trim() };
  }
  const byMatch = clean.match(/^(.*?)\s+by\s+(.*)$/i);
  if (byMatch) {
    return { title: byMatch[1].trim(), artist: byMatch[2].trim() };
  }
  return { artist: 'Unknown Artist', title: clean };
}

function parseCsvRow(line) {
  const cols = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"' && line[i + 1] === '"') {
      cur += '"';
      i++;
    } else if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      cols.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

function parseTracks(content, formatHint = null) {
  const stripped = String(content || '').trim();
  if (!stripped) return [];

  if (formatHint === 'json' || stripped.startsWith('[')) {
    const arr = JSON.parse(stripped);
    if (!Array.isArray(arr)) throw new Error('JSON import must be an array of tracks');
    return arr
      .filter((x) => x && x.title)
      .map((x) => ({
        title: String(x.title).trim(),
        artist: String(x.artist || 'Unknown Artist').trim(),
        album: x.album || null,
        durationSec: x.durationSec ?? x.duration_sec ?? null,
        isrc: x.isrc || null
      }));
  }

  if (formatHint === 'm3u' || stripped.includes('#EXTM3U') || stripped.includes('#EXTINF:')) {
    const tracks = [];
    let pendingDur = null;
    let pendingLabel = null;
    for (const raw of stripped.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#EXTM3U')) continue;
      const m = line.match(EXTINF_RE);
      if (m) {
        const sec = Number(m[1]);
        pendingDur = sec > 0 ? sec : null;
        pendingLabel = m[2].trim();
        continue;
      }
      if (line.startsWith('#')) continue;
      const { artist, title } = splitArtistTitle(pendingLabel || line);
      if (title) {
        tracks.push({ title, artist, album: null, durationSec: pendingDur, isrc: null });
      }
      pendingDur = null;
      pendingLabel = null;
    }
    return tracks;
  }

  const lines = stripped.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return [];

  const firstLower = lines[0].toLowerCase();
  const looksCsv =
    formatHint === 'csv' ||
    (firstLower.includes(',') && (firstLower.includes('title') || firstLower.includes('track') || firstLower.includes('song')));

  if (looksCsv) {
    const headerCols = parseCsvRow(lines[0]).map((c) => c.toLowerCase());
    const hasHeader = headerCols.some((c) => ['title', 'track', 'track name', 'song', 'name'].includes(c));
    const idxTitle = Math.max(0, headerCols.findIndex((c) => ['title', 'track', 'track name', 'song', 'name'].includes(c)));
    const idxArtist = headerCols.findIndex((c) => ['artist', 'artist name', 'artist name(s)', 'artists'].includes(c));
    const idxAlbum = headerCols.findIndex((c) => ['album', 'album name'].includes(c));
    const idxDur = headerCols.findIndex((c) => ['duration', 'duration_sec', 'duration (ms)', 'duration_ms'].includes(c));
    const idxIsrc = headerCols.findIndex((c) => c === 'isrc');

    const startRow = hasHeader ? 1 : 0;
    const tracks = [];
    for (let i = startRow; i < lines.length; i++) {
      const cols = parseCsvRow(lines[i]);
      const title = (cols[idxTitle] || '').trim();
      if (!title) continue;
      const artist = idxArtist >= 0 ? (cols[idxArtist] || 'Unknown Artist').trim() : (cols[1] || 'Unknown Artist').trim();
      const album = idxAlbum >= 0 ? (cols[idxAlbum] || '').trim() || null : null;
      let durationSec = null;
      if (idxDur >= 0 && cols[idxDur]) {
        const rawNum = Number(cols[idxDur]);
        if (Number.isFinite(rawNum) && rawNum > 0) {
          durationSec = rawNum > 2000 ? Math.round(rawNum / 1000) : Math.round(rawNum);
        }
      }
      const isrc = idxIsrc >= 0 ? (cols[idxIsrc] || '').trim() || null : null;
      tracks.push({ title, artist: artist || 'Unknown Artist', album, durationSec, isrc });
    }
    return tracks;
  }

  // Plain text lines: "Title - Artist", "Artist - Title", "Title by Artist", or "Title"
  return lines.map((line) => {
    const { artist, title } = splitArtistTitle(line);
    return { title, artist, album: null, durationSec: null, isrc: null };
  }).filter((t) => t.title);
}

function normalizeText(text, stripNoise = true) {
  if (!text) return '';
  let s = String(text)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  if (stripNoise) {
    s = s.replace(NOISE_PARENS_RE, ' ').replace(FEAT_SUFFIX_RE, '');
  }
  return s.replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function levenshteinRatio(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  const maxLen = Math.max(m, n);
  return maxLen === 0 ? 1 : 1 - dp[m][n] / maxLen;
}

function tokenJaccard(a, b) {
  const sa = new Set(a.split(' ').filter(Boolean));
  const sb = new Set(b.split(' ').filter(Boolean));
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const tok of sa) if (sb.has(tok)) inter++;
  return inter / (sa.size + sb.size - inter);
}

function stringSimilarity(a, b) {
  if (!a || !b) return 0;
  return 0.65 * levenshteinRatio(a, b) + 0.35 * tokenJaccard(a, b);
}

function scoreCandidate(source, candidate, allowFuzzy = true) {
  if (source.isrc && candidate.isrc) {
    if (source.isrc.trim().toUpperCase() === candidate.isrc.trim().toUpperCase()) {
      return { status: 'exact_isrc', score: 1.0, reason: `ISRC ${source.isrc.toUpperCase()}` };
    }
  }

  const srcTitle = normalizeText(source.title);
  const candTitle = normalizeText(candidate.title);
  const srcArtist = normalizeText(source.artist);
  const candArtist = normalizeText(candidate.artist);

  if (srcTitle && srcTitle === candTitle && (!srcArtist || srcArtist === 'unknown artist' || srcArtist === candArtist)) {
    return { status: 'exact_metadata', score: 0.98, reason: 'Exact normalized title & artist' };
  }

  if (!allowFuzzy) {
    return { status: 'not_found', score: 0.0, reason: 'Fuzzy matching disabled' };
  }

  const titleSim = stringSimilarity(srcTitle, candTitle);
  let artistSim = (!srcArtist || srcArtist === 'unknown artist') ? titleSim : stringSimilarity(srcArtist, candArtist);
  if (srcArtist && candArtist && artistSim < 0.8 && (candArtist.includes(srcArtist) || srcArtist.includes(candArtist))) {
    artistSim = Math.max(artistSim, 0.88);
  }

  let score = (!srcArtist || srcArtist === 'unknown artist')
    ? titleSim
    : (0.62 * titleSim + 0.38 * artistSim);

  const candDur = candidate.durationSec ?? candidate.duration ?? null;
  if (source.durationSec && candDur) {
    const diff = Math.abs(source.durationSec - candDur);
    if (diff <= 3) score = Math.min(0.97, score + 0.04);
    else if (diff > 25) score = Math.max(0.0, score - 0.12);
  }

  score = Number(score.toFixed(4));
  return {
    status: 'fuzzy',
    score,
    reason: `Fuzzy score ${score.toFixed(2)} (title ${titleSim.toFixed(2)}, artist ${artistSim.toFixed(2)})`
  };
}

function pickBestMatch(source, candidates, { allowFuzzy = true, minScore = 0.66 } = {}) {
  if (!candidates || candidates.length === 0) {
    return {
      sourceTrack: source,
      matchedTrack: null,
      status: 'not_found',
      score: 0.0,
      reason: 'No candidates returned by catalog'
    };
  }

  let best = null;
  let bestScore = -1;
  let bestEval = null;

  for (const cand of candidates) {
    const ev = scoreCandidate(source, cand, allowFuzzy);
    if (ev.score > bestScore) {
      bestScore = ev.score;
      best = cand;
      bestEval = ev;
    }
  }

  if (!best || bestScore < minScore) {
    return {
      sourceTrack: source,
      matchedTrack: null,
      status: 'not_found',
      score: bestScore > 0 ? bestScore : 0.0,
      reason: bestEval ? `${bestEval.reason} below threshold ${minScore}` : 'No match'
    };
  }

  return {
    sourceTrack: source,
    matchedTrack: best,
    status: bestEval.status,
    score: bestEval.score,
    reason: bestEval.reason
  };
}

async function fetchPublicSpotifyPlaylist(playlistId) {
  const resp = await fetch(`https://open.spotify.com/embed/playlist/${encodeURIComponent(playlistId)}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
  });
  if (!resp.ok) throw new Error(`Spotify playlist could not be loaded (HTTP ${resp.status})`);
  const html = await resp.text();
  const nextDataMatch = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!nextDataMatch) throw new Error('Spotify playlist is private or unavailable');
  const data = JSON.parse(nextDataMatch[1]);
  const entity = data?.props?.pageProps?.state?.data?.entity;
  const trackList = entity?.trackList || [];
  const name = entity?.name || entity?.title || 'Imported Spotify Playlist';
  const tracks = trackList
    .filter((t) => t && t.title)
    .map((t) => ({
      title: String(t.title).trim(),
      artist: String(t.subtitle || 'Unknown Artist').trim(),
      album: null,
      durationSec: t.duration ? Math.round(Number(t.duration) / 1000) : null,
      isrc: null
    }));
  return { playlistName: name, platform: 'spotify', tracks };
}

async function fetchPublicYouTubePlaylist(listId) {
  const resp = await fetch(`https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}`, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      'Accept-Language': 'en-US,en;q=0.9'
    }
  });
  if (!resp.ok) throw new Error(`YouTube playlist could not be loaded (HTTP ${resp.status})`);
  const html = await resp.text();
  const initMatch = html.match(/var ytInitialData\s*=\s*(\{[\s\S]*?\});\s*<\/script>/);
  if (!initMatch) throw new Error('YouTube playlist is private or unavailable');
  const data = JSON.parse(initMatch[1]);
  const playlistName =
    data?.metadata?.playlistMetadataRenderer?.title ||
    data?.header?.playlistHeaderRenderer?.title?.simpleText ||
    'Imported YouTube Playlist';

  const contents =
    data?.contents?.twoColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content
      ?.sectionListRenderer?.contents?.[0]?.itemSectionRenderer?.contents?.[0]
      ?.playlistVideoListRenderer?.contents || [];

  const tracks = [];
  for (const item of contents) {
    const v = item?.playlistVideoRenderer;
    if (!v) continue;
    const title = v.title?.runs?.[0]?.text || v.title?.simpleText;
    if (!title || title === '[Private video]' || title === '[Deleted video]') continue;
    const artistRaw = v.shortBylineText?.runs?.[0]?.text || 'Unknown Artist';
    const artist = artistRaw.replace(/\s*-\s*Topic$/i, '').trim();
    const durationSec = v.lengthSeconds ? Number(v.lengthSeconds) : null;
    tracks.push({ title: title.trim(), artist, album: null, durationSec, isrc: null });
  }
  return { playlistName, platform: 'youtube_music', tracks };
}

async function parseImportSource({ url, content, formatHint }) {
  const cleanUrl = String(url || '').trim();
  if (cleanUrl) {
    const spMatch = cleanUrl.match(/open\.spotify\.com\/playlist\/([A-Za-z0-9]+)/i);
    if (spMatch) return fetchPublicSpotifyPlaylist(spMatch[1]);

    let listId = null;
    try {
      const parsed = new URL(cleanUrl);
      listId = parsed.searchParams.get('list');
    } catch (_) {}
    if (listId) return fetchPublicYouTubePlaylist(listId);

    throw new Error('Unsupported playlist URL. Paste a public Spotify or YouTube/YT Music playlist link, or paste track lines.');
  }

  const tracks = parseTracks(content, formatHint || null);
  return { playlistName: null, platform: 'file', tracks };
}

async function matchTracksWithConcurrency(tracks, searchCandidatesFn, concurrency = 4) {
  const results = new Array(tracks.length);
  let cursor = 0;

  async function worker() {
    while (cursor < tracks.length) {
      const idx = cursor++;
      const src = tracks[idx];
      try {
        const candidates = await searchCandidatesFn(src);
        results[idx] = pickBestMatch(src, candidates);
      } catch (err) {
        results[idx] = {
          sourceTrack: src,
          matchedTrack: null,
          status: 'not_found',
          score: 0,
          reason: err.message || 'Search failed'
        };
      }
    }
  }

  const n = Math.min(concurrency, Math.max(1, tracks.length));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return results;
}

module.exports = {
  parseTracks,
  parseImportSource,
  normalizeText,
  scoreCandidate,
  pickBestMatch,
  matchTracksWithConcurrency
};
