/* ============================================
   SoundSip — Search & Taste Ranking Utilities
   ============================================
   Pure-JS lexical, phonetic, fuzzy, entity mapping, and
   personalized search re-ranking helpers used across
   /api/search/suggest, /api/search/all, /api/search/songs,
   and /api/search/recommendations.
   ============================================ */

'use strict';

function decodeEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function artistList(song) {
  return String((song && song.artist) || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

// Lowercase + strip diacritics so "José" matches "jose".
function normalizeText(str) {
  return decodeEntities(str)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

// Devanagari (\u0900-\u097F) & Gurmukhi (\u0A00-\u0A7F) -> Latin phonetic transliteration
// so Hindi/Punjabi script queries match Romanized titles/artists (e.g. "केसरिया" -> "kesariya").
const INDIC_MAP = {
  // Devanagari vowels & matras
  'अ':'a','आ':'aa','इ':'i','ई':'ee','उ':'u','ऊ':'oo','ऋ':'ri','ए':'e','ऐ':'ai','ओ':'o','औ':'au',
  'ा':'aa','ि':'i','ी':'ee','ु':'u','ू':'oo','ृ':'ri','े':'e','ै':'ai','ो':'o','ौ':'au','ं':'n','ँ':'n','ः':'h','्':'',
  // Devanagari consonants
  'क':'k','ख':'kh','ग':'g','घ':'gh','ङ':'ng',
  'च':'ch','छ':'chh','ज':'j','झ':'jh','ञ':'ny',
  'ट':'t','ठ':'th','ड':'d','ढ':'dh','ण':'n',
  'त':'t','थ':'th','द':'d','ध':'dh','न':'n',
  'प':'p','फ':'ph','ब':'b','भ':'bh','म':'m',
  'य':'y','र':'r','ल':'l','व':'v','श':'sh','ष':'sh','स':'s','ह':'h',
  'क़':'k','ख़':'kh','ग़':'g','ज़':'z','ड़':'r','ढ़':'rh','फ़':'f',
  // Gurmukhi vowels & matras
  'ਅ':'a','ਆ':'aa','ਇ':'i','ਈ':'ee','ਉ':'u','ਊ':'oo','ਏ':'e','ਐ':'ai','ਓ':'o','ਔ':'au',
  'ਾ':'aa','ਿ':'i','ੀ':'ee','ੁ':'u','ੂ':'oo','ੇ':'e','ੈ':'ai','ੋ':'o','ੌ':'au','ੰ':'n','ਂ':'n','੍':'','ੱ':'',
  // Gurmukhi consonants
  'ਕ':'k','ਖ':'kh','ਗ':'g','ਘ':'gh','ਚ':'ch','ਛ':'chh','ਜ':'j','ਝ':'jh',
  'ਟ':'t','ਠ':'th','ਡ':'d','ਢ':'dh','ਣ':'n','ਤ':'t','ਥ':'th','ਦ':'d','ਧ':'dh','ਨ':'n',
  'ਪ':'p','ਫ':'ph','ਬ':'b','ਭ':'bh','ਮ':'m','ਯ':'y','ਰ':'r','ਲ':'l','ਵ':'v','ਸ':'s','ਹ':'h','ਸ਼':'sh','ਜ਼':'z','ਫ਼':'f'
};

function transliterateIndic(str) {
  const chars = [...String(str || '')];
  // Devanagari U+0915-0939 / Gurmukhi U+0A15-0A39 consonants (nukta variants are handled below)
  const isCons = (c) => {
    if (!c) return false;
    const cp = c.codePointAt(0);
    return (cp >= 0x0915 && cp <= 0x0939) || (cp >= 0x0A15 && cp <= 0x0A39);
  };
  const isNukta = (c) => c === '\u093C' || c === '\u0A3C';
  let out = '';
  for (let i = 0; i < chars.length; i++) {
    let ch = chars[i];
    let latin;
    let consumed = 0;
    if (isNukta(chars[i + 1])) {
      // map keys like 'क' + nukta are two code points; look the pair up explicitly
      const pair = ch + chars[i + 1];
      latin = INDIC_MAP[pair] !== undefined ? INDIC_MAP[pair] : (INDIC_MAP[ch] !== undefined ? INDIC_MAP[ch] : ch);
      consumed = 1;
    } else {
      latin = INDIC_MAP[ch] !== undefined ? INDIC_MAP[ch] : ch;
    }
    out += latin;
    i += consumed;
    // Inherent "a": a consonant directly followed by another consonant (no matra/virama)
    // is pronounced with a short "a" (कहानी -> kahaanee). Word-final consonants stay bare.
    if (isCons(ch) && isCons(chars[i + 1])) out += 'a';
  }
  return out;
}

// Lightweight phonetic normalization for Indic/English music spellings
// (e.g. "keshariya" == "kesariya" == "केसरिया", "arijeet" == "arijit", "phir" == "fir").
function phoneticKey(str) {
  return normalizeText(transliterateIndic(str))
    .replace(/[^a-z0-9]/g, '')
    .replace(/ph/g, 'f')
    .replace(/sh/g, 's')
    .replace(/([kgbtdc])h/g, '$1')
    .replace(/(?:ai|ei|ay|ey|ie|iy)+/g, 'i')
    .replace(/ee/g, 'i')
    .replace(/oo/g, 'u')
    .replace(/aa/g, 'a')
    .replace(/([a-z])\1+/g, '$1');
}

// Optimal string alignment (restricted Damerau-Levenshtein) so adjacent
// character transpositions like "airjit" -> "arijit" count as edit distance 1.
function levenshtein(a, b) {
  a = String(a || '');
  b = String(b || '');
  if (a === b) return 0;
  if (!a) return b.length;
  if (!b) return a.length;
  if (Math.abs(a.length - b.length) > 4) return 99;
  const m = a.length;
  const n = b.length;
  const d = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) d[i][0] = i;
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, d[i - 2][j - 2] + 1);
      }
      d[i][j] = val;
    }
  }
  return d[m][n];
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

// Does a normalized candidate ("hindi hits") match the typed tokens?
function tokensMatch(candidate, typed) {
  const toks = typed.split(/\s+/).filter((t) => t.length > 1);
  if (!toks.length) return true;
  const words = candidate.split(/\s+/).filter(Boolean);
  return toks.every(
    (t) => candidate.startsWith(t) ||
           candidate.includes(t) ||
           words.some((w) =>
             w.startsWith(t) ||
             (t.length >= 3 && phoneticKey(w).startsWith(phoneticKey(t))) ||
             levenshtein(t, w.slice(0, Math.min(w.length, t.length + 1))) <= 1
           )
  );
}

// Word-aware, phonetic, transposition-tolerant search/typeahead scoring with
// acronym matching, all-token coverage bonus, and popularity tie-breaking.
function scoreSearchRow(row, q) {
  const norm = normalizeText(q);
  if (!norm) return 0;
  const rawTokens = norm.split(/\s+/).filter(Boolean);
  const tokens = rawTokens.length > 1 ? rawTokens : rawTokens.filter((t) => t.length >= 1);
  if (!tokens.length) return 0;

  let score = 0;
  const matchedTokens = new Set();

  const hit = (field, w, exactField) => {
    const f = normalizeText(field);
    if (!f) return;
    const words = f.split(/[^a-z0-9]+/).filter(Boolean);
    for (const tok of tokens) {
      if (f === tok) {
        matchedTokens.add(tok);
        continue; // exact whole-field bonus applied below
      }
      if (f.startsWith(tok)) {
        score += w.prefix;
        matchedTokens.add(tok);
        continue;
      }
      if (words.some((wd) => wd === tok)) {
        score += w.prefix * 1.1;
        matchedTokens.add(tok);
        continue;
      }
      if (words.some((wd) => wd.startsWith(tok))) {
        score += w.prefix * 0.9;
        matchedTokens.add(tok);
        continue;
      }
      if (tok.length >= 2 && f.includes(tok)) {
        score += w.inclusion;
        matchedTokens.add(tok);
        continue;
      }
      if (tok.length >= 3) {
        const pTok = phoneticKey(tok);
        const wordMatch = words.some((wd) =>
          (pTok.length >= 3 && phoneticKey(wd).startsWith(pTok)) ||
          levenshtein(tok, wd.slice(0, Math.min(wd.length, tok.length + 1))) <= 1 ||
          levenshtein(tok, wd) <= 1
        );
        if (wordMatch) {
          score += w.edit;
          matchedTokens.add(tok);
        }
      }
    }
    if (f === norm) {
      score += exactField;
      for (const tok of tokens) matchedTokens.add(tok);
    } else if (norm.length >= 2 && words.length >= 2) {
      const acronym = words.map((wd) => wd[0]).join('');
      if (acronym.startsWith(norm)) score += w.prefix * 0.85;
    }
  };

  hit(row.title || row.name, { prefix: 3.2, edit: 2.2, inclusion: 1.5 }, 6);
  hit(row.artist || row.primaryArtists || row.subtitle, { prefix: 2.2, edit: 1.6, inclusion: 1.1 }, 2.5);
  hit(row.album, { prefix: 1.1, edit: 0.6, inclusion: 0.5 }, 1);

  if (score <= 0) return 0;

  if (tokens.length > 1 && matchedTokens.size === tokens.length) {
    score += 2.0;
  }

  const pop = Number(row.playCount) || Number(row.play_count) || 0;
  if (pop > 0) score += Math.min(0.8, 0.15 * Math.log1p(pop));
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

function pickBestImage(imageField) {
  if (!imageField) return '';
  if (typeof imageField === 'string') return imageField;
  if (Array.isArray(imageField) && imageField.length) {
    const hi = imageField.find((d) => /500x500/.test(String(d.quality || '')));
    return (hi && hi.url) || (imageField[imageField.length - 1] && imageField[imageField.length - 1].url) || '';
  }
  return '';
}

function mapSearchArtist(raw) {
  if (!raw || !raw.id) return null;
  const title = decodeEntities(raw.title || raw.name || '');
  if (!title) return null;
  return {
    type: 'artist',
    id: String(raw.id),
    title,
    subtitle: decodeEntities(raw.description || raw.subtitle || 'Artist'),
    cover: pickBestImage(raw.image),
    language: ''
  };
}

function mapSearchAlbum(raw) {
  if (!raw || !raw.id) return null;
  const title = decodeEntities(raw.title || raw.name || '');
  if (!title) return null;
  const subParts = [decodeEntities(raw.artist || raw.subtitle || ''), raw.year ? String(raw.year) : ''].filter(Boolean);
  return {
    type: 'album',
    id: String(raw.id),
    title,
    subtitle: subParts.join(' • ') || decodeEntities(raw.description || 'Album'),
    cover: pickBestImage(raw.image),
    language: decodeEntities(raw.language || ''),
    year: String(raw.year || '')
  };
}

function mapSearchPlaylist(raw) {
  if (!raw || !raw.id) return null;
  const title = decodeEntities(raw.title || raw.name || '');
  if (!title) return null;
  return {
    type: 'playlist',
    id: String(raw.id),
    title,
    subtitle: decodeEntities(raw.description || raw.subtitle || raw.language || 'Playlist'),
    cover: pickBestImage(raw.image),
    language: decodeEntities(raw.language || '')
  };
}

function buildUserTasteProfile(seeds = [], negIds = new Set(), negArtists = new Set()) {
  const artistWeights = new Map();
  const languageWeights = new Map();
  const genreWeights = new Map();
  let maxArtist = 0;
  let maxLang = 0;
  let maxGenre = 0;

  for (let i = 0; i < seeds.length; i++) {
    const sd = seeds[i];
    if (!sd) continue;
    const w = Number(sd.weight) > 0 ? Number(sd.weight) : Math.pow(0.88, i) * (sd.isFavorite ? 1.5 : 1.0);
    for (const a of artistList(sd)) {
      const k = normalizeText(a);
      if (!k) continue;
      const next = (artistWeights.get(k) || 0) + w;
      artistWeights.set(k, next);
      if (next > maxArtist) maxArtist = next;
    }
    const lang = normalizeText(sd.language || '');
    if (lang) {
      const next = (languageWeights.get(lang) || 0) + w;
      languageWeights.set(lang, next);
      if (next > maxLang) maxLang = next;
    }
    const genre = normalizeText(sd.genre || '');
    if (genre && genre !== lang) {
      const next = (genreWeights.get(genre) || 0) + w;
      genreWeights.set(genre, next);
      if (next > maxGenre) maxGenre = next;
    }
  }

  return {
    artistWeights,
    languageWeights,
    genreWeights,
    maxArtist: maxArtist || 1,
    maxLang: maxLang || 1,
    maxGenre: maxGenre || 1,
    negIds: negIds instanceof Set ? negIds : new Set(negIds || []),
    negArtists: negArtists instanceof Set ? negArtists : new Set(negArtists || [])
  };
}

const ARTIST_ALIASES = {
  'ar rehman': 'a.r. rahman',
  'ar rahman': 'a.r. rahman',
  'rahman': 'a.r. rahman',
  'sidhu': 'sidhu moose wala',
  'moosewala': 'sidhu moose wala',
  'yo yo': 'yo yo honey singh',
  'honey singh': 'yo yo honey singh',
  'diljit': 'diljit dosanjh',
  'aujla': 'karan aujla',
  'ap dhillon': 'ap dhillon',
  'arijit': 'arijit singh',
  'shreya': 'shreya ghoshal',
  'sonu': 'sonu nigam',
  'atif': 'atif aslam',
  'jubin': 'jubin nautiyal',
  'b praak': 'b praak',
  'bpraak': 'b praak',
  'bintu': 'bintu pabra',
  'amit saini': 'amit saini rohtakiya'
};

function resolveArtistAlias(raw) {
  const norm = normalizeText(raw).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  return ARTIST_ALIASES[norm] || null;
}

const MOOD_EXPANSIONS = {
  sad: 'sad hindi heartbreak songs',
  udaas: 'sad hindi heartbreak songs',
  dard: 'sad hindi heartbreak songs',
  gham: 'sad hindi heartbreak songs',
  bewafa: 'sad hindi heartbreak songs',
  yaad: 'sad romantic hindi songs',
  heartbreak: 'sad hindi heartbreak songs',
  chill: 'chill lofi hindi acoustic',
  sukoon: 'chill lofi hindi acoustic',
  safar: 'hindi road trip chill songs',
  barish: 'monsoon romantic hindi songs',
  lofi: 'hindi lofi chill',
  gym: 'workout bollywood pump energetic',
  workout: 'workout bollywood pump energetic',
  romantic: 'romantic hindi love songs',
  ishq: 'romantic hindi love songs',
  pyaar: 'romantic hindi love songs',
  love: 'romantic hindi love songs',
  party: 'bollywood party dance hits',
  nachne: 'bollywood party dance hits',
  dance: 'bollywood party dance hits',
  retro: '90s evergreen hindi retro',
  '90s': '90s evergreen hindi retro',
  devotional: 'bhajan aarti devotional',
  bhajan: 'bhajan aarti devotional',
  bhakti: 'bhajan aarti devotional',
  sufi: 'sufi soulful hindi'
};

function expandMoodQuery(query) {
  const norm = normalizeText(query);
  if (!norm) return { expanded: query, isMood: false };
  const tokens = norm.split(/\s+/).filter(Boolean);
  if (tokens.length <= 2) {
    for (const t of tokens) {
      if (MOOD_EXPANSIONS[t]) {
        return { expanded: MOOD_EXPANSIONS[t], isMood: true };
      }
    }
  }
  return { expanded: query, isMood: false };
}

function correctQuery(query, vocabulary = []) {
  const norm = normalizeText(query);
  if (!norm) return { corrected: query, changed: false };
  const vocabWords = new Set();
  for (const entry of vocabulary) {
    for (const w of normalizeText(entry).split(/\s+/)) {
      if (w.length >= 3) vocabWords.add(w);
    }
  }
  if (!vocabWords.size) return { corrected: query, changed: false };

  const tokens = norm.split(/\s+/).filter(Boolean);
  let changed = false;
  const fixed = tokens.map((t) => {
    if (t.length < 3 || vocabWords.has(t)) return t;
    const tPhon = phoneticKey(t);
    const maxDist = t.length >= 6 ? 2 : 1;
    let bestWord = t;
    let bestScore = Infinity;
    for (const w of vocabWords) {
      if (Math.abs(w.length - t.length) > 3) continue;
      if (tPhon && phoneticKey(w) === tPhon) {
        bestWord = w;
        bestScore = 0;
        break;
      }
      const d = levenshtein(t, w);
      if (d <= maxDist && d < bestScore) {
        bestScore = d;
        bestWord = w;
      }
    }
    if (bestWord !== t) changed = true;
    return bestWord;
  });
  return { corrected: fixed.join(' '), changed };
}

const SEARCH_LANGUAGES = new Set([
  'hindi', 'punjabi', 'english', 'tamil', 'telugu', 'malayalam',
  'kannada', 'bengali', 'marathi', 'bhojpuri', 'haryanvi', 'gujarati', 'urdu'
]);

const DECADE_MAP = {
  '60s': [1960, 1969], '70s': [1970, 1979], '80s': [1980, 1989],
  '90s': [1990, 1999], '00s': [2000, 2009], '2000s': [2000, 2009],
  '2010s': [2010, 2019], '10s': [2010, 2019], '2020s': [2020, 2029], '20s': [2020, 2029]
};

/**
 * Query Understanding: detects whether a query targets an artist ("songs by X",
 * "X songs", or known artist name), album ("album X", "songs from X", or known album),
 * language, year/decade, or song title.
 */
function parseSearchIntent(rawQuery, hints = {}) {
  const raw = String(rawQuery || '').trim();
  const translit = /[\u0900-\u097F\u0A00-\u0A7F]/.test(raw) ? transliterateIndic(raw) : raw;
  const norm = normalizeText(translit).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!norm) {
    return {
      rawQuery: raw, normalizedQuery: '', intent: 'song',
      searchTerms: '', artistTarget: null, albumTarget: null,
      languages: [], yearMin: null, yearMax: null
    };
  }

  let intent = null;
  let artistTarget = null;
  let albumTarget = null;
  const languages = [];
  let yearMin = null;
  let yearMax = null;

  // 1. Explicit artist triggers ("songs by X", "tracks by X", "X songs", "X hits")
  let m = norm.match(/^(?:songs?|tracks?|music)\s+(?:by|of)\s+(.+)$/);
  if (!m) m = norm.match(/^(.+?)\s+(?:all\s+|top\s+|best\s+)?(?:songs?|tracks?|playlist|hits)$/);
  if (m) {
    const cand = m[1].trim();
    const candToks = cand.split(/\s+/);
    const allLang = candToks.every((t) => SEARCH_LANGUAGES.has(t) || /^(?:19\d{2}|20\d{2}|\d{2}s|\d{4}s|old|new|latest|sad|romantic|party|love)$/.test(t));
    if (cand && !allLang) {
      intent = 'artist';
      artistTarget = cand;
    }
  }

  // 2. Explicit album triggers ("album X", "X album", "songs from X")
  if (!artistTarget) {
    let am = norm.match(/^(?:album|movie|soundtrack)\s+(.+)$/);
    if (!am) am = norm.match(/^(?:songs?\s+)?from\s+(?:album\s+|movie\s+)?(.+)$/);
    if (!am) am = norm.match(/^(.+?)\s+(?:album|soundtrack|ost)$/);
    if (am && am[1].trim()) {
      intent = 'album';
      albumTarget = am[1].trim();
    }
  }

  // 3. Language & Year / Decade extraction
  const tokens = norm.split(/\s+/).filter(Boolean);
  const residual = [];
  for (const tok of tokens) {
    if (SEARCH_LANGUAGES.has(tok)) {
      if (!languages.includes(tok)) languages.push(tok);
      continue;
    }
    if (DECADE_MAP[tok]) {
      [yearMin, yearMax] = DECADE_MAP[tok];
      continue;
    }
    const ym = tok.match(/^(19[5-9]\d|20[0-2]\d)$/);
    if (ym) {
      const y = parseInt(ym[1], 10);
      yearMin = yearMin ? Math.min(yearMin, y) : y;
      yearMax = yearMax ? Math.max(yearMax, y) : y;
      continue;
    }
    if (['songs', 'song', 'tracks', 'track', 'hits', 'music'].includes(tok)) continue;
    residual.push(tok);
  }

  if (artistTarget) {
    const cleanArtToks = artistTarget.split(/\s+/).filter((t) => !SEARCH_LANGUAGES.has(t) && !DECADE_MAP[t] && !/^(19\d{2}|20\d{2})$/.test(t));
    artistTarget = cleanArtToks.join(' ').trim() || artistTarget;
  }

  const effectiveTarget = artistTarget || albumTarget || residual.join(' ').trim();

  // 4. Entity hints (known artists/albums from JioSaavn top lists or catalog vocab)
  if (!intent && effectiveTarget) {
    const hintArtists = Array.isArray(hints.artists) ? hints.artists : [];
    const hintAlbums = Array.isArray(hints.albums) ? hints.albums : [];
    const isStrongMatch = (entityTitle) => {
      const en = normalizeText(entityTitle).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
      if (!en) return false;
      if (en === norm || en === effectiveTarget) return true;
      const pk = phoneticKey(en);
      const qk = phoneticKey(effectiveTarget);
      if (pk && qk && pk === qk) return true;
      return effectiveTarget.length >= 5 && levenshtein(en, effectiveTarget) <= 1;
    };
    const matchedArt = hintArtists.find((a) => isStrongMatch(a.title || a));
    const matchedAlb = hintAlbums.find((a) => isStrongMatch(a.title || a));
    const matchedSong = Array.isArray(hints.songs) && hints.songs.some((sg) => {
      const clean = String(sg.title || '').replace(/\((?:from|feat|ft|with|version|reprise|unplugged|lofi|remix)[^)]*\)/gi, '').replace(/\[[^\]]*\]/g, '');
      const sn = normalizeText(clean).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
      return sn === norm || sn === effectiveTarget;
    });
    if (matchedArt && !matchedSong) {
      intent = 'artist';
      artistTarget = normalizeText(matchedArt.title || matchedArt).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    } else if (matchedAlb && !matchedSong) {
      intent = 'album';
      albumTarget = normalizeText(matchedAlb.title || matchedAlb).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    }
  }

  if (!intent) {
    if (languages.length && !residual.length) intent = 'language';
    else if (yearMin != null && !residual.length) intent = 'year';
    else if (languages.length && yearMin != null && !residual.length) intent = 'language';
    else intent = 'song';
  }

  return {
    rawQuery: raw,
    normalizedQuery: norm,
    intent,
    searchTerms: effectiveTarget || norm,
    artistTarget,
    albumTarget,
    languages,
    yearMin,
    yearMax
  };
}

/**
 * Bayesian/Laplace smoothed CTR ranking feature combining per-(query, song) CTR
 * and per-song global CTR + completion quality, with safe legacy Map support.
 */
function smoothedCtrScore(songId, ctrData) {
  if (!ctrData) return 0;
  const id = String(songId);
  // Legacy fallback: simple click-count Map
  if (ctrData instanceof Map) {
    const clicks = ctrData.get(id) || 0;
    const smooth = (clicks + 10 * 0.08) / (Math.max(clicks, 1) * 3 + 10);
    return clicks > 0 ? Math.min(1.6, (smooth - 0.08) * 6 + Math.log1p(clicks) * 0.25) : 0;
  }

  const PRIOR_CTR = 0.08;
  const QUERY_ALPHA = 10;
  const SONG_ALPHA = 20;
  let boost = 0;

  const qStat = ctrData.byQuery instanceof Map ? ctrData.byQuery.get(id) : null;
  if (qStat) {
    const shown = Math.max(qStat.shown || 0, qStat.clicked || 0);
    const clicked = (qStat.clicked || 0) + 0.5 * (qStat.completed || 0);
    const qCtr = (clicked + QUERY_ALPHA * PRIOR_CTR) / (shown + QUERY_ALPHA);
    boost += Math.max(-0.5, Math.min(2.0, (qCtr - PRIOR_CTR) * 7.5));
  }

  const gStat = ctrData.bySong instanceof Map ? ctrData.bySong.get(id) : null;
  if (gStat && (gStat.shown || 0) + (gStat.clicked || 0) > 0) {
    const shown = Math.max(gStat.shown || 0, gStat.clicked || 0);
    const clicked = gStat.clicked || 0;
    const gCtr = (clicked + SONG_ALPHA * PRIOR_CTR) / (shown + SONG_ALPHA);
    const compRate = clicked > 0 ? ((gStat.completed || 0) + 0.5) / (clicked + 2) : 0;
    boost += Math.max(-0.2, Math.min(0.9, (gCtr - PRIOR_CTR) * 3.5 + compRate * 0.4));
  }

  return boost;
}

// Score & deduplicate search songs combining lexical match, query intent alignment,
// popularity, user taste affinity, smoothed CTR, and skipped-song demotion.
function rankSearchSongs(songs, query, tasteProfile = null, limit = 30, ctrData = null, intentInfo = null) {
  const rawEffective = (intentInfo && intentInfo.searchTerms) || query;
  const effectiveQuery = (intentInfo && intentInfo.intent === 'language')
    ? rawEffective.replace(/\b(songs?|music|tracks?|hits?|gaane|gana)\b/gi, ' ').replace(/\s+/g, ' ').trim()
    : rawEffective;
  const normQ = normalizeText(effectiveQuery);
  const seenKeys = new Set();
  const scored = [];

  for (let i = 0; i < (songs || []).length; i++) {
    const song = songs[i];
    if (!song || !song.file || song.isCanonical === false || song.is_canonical === false) continue;

    const cleanSearchTitle = normalizeText(String(song.title || '').replace(/\((?:from|feat|ft|with|version|reprise|unplugged|lofi|remix)[^)]*\)/gi, '').replace(/\[[^\]]*\]/g, ''));
    const explicitCanon = song.canonicalKey || song.canonical_key;
    const dedupKey = explicitCanon ? String(explicitCanon).toLowerCase() : (cleanSearchTitle + '::' + normalizeText((artistList(song)[0]) || ''));
    const idKey = 'id:' + String(song.id);
    if (seenKeys.has(dedupKey) || seenKeys.has(idKey)) continue;
    seenKeys.add(idKey);
    seenKeys.add(dedupKey);

    const lexical = normQ ? scoreSearchRow(song, normQ) : 1.0;
    const pop = Math.log1p(Number(song.playCount) || 0) / 14;
    // Slight preference to earlier upstream hits when lexical ties cleanly
    const rankPrior = Math.max(0, 0.35 - i * 0.012);

    let tasteBoost = 0;
    let skipPenalty = 0;
    if (tasteProfile) {
      for (const a of artistList(song)) {
        const ak = normalizeText(a);
        const aw = tasteProfile.artistWeights.get(ak) || 0;
        if (aw > 0) tasteBoost = Math.max(tasteBoost, 1.3 * (aw / tasteProfile.maxArtist));
        if (tasteProfile.negArtists.has(ak)) skipPenalty = Math.max(skipPenalty, 0.7);
      }
      const lang = normalizeText(song.language || '');
      if (lang && tasteProfile.languageWeights.has(lang)) {
        tasteBoost += 0.55 * (tasteProfile.languageWeights.get(lang) / tasteProfile.maxLang);
      }
      const genre = normalizeText(song.genre || '');
      if (genre && tasteProfile.genreWeights.has(genre)) {
        tasteBoost += 0.35 * (tasteProfile.genreWeights.get(genre) / tasteProfile.maxGenre);
      }
      if (tasteProfile.negIds.has(String(song.id))) {
        skipPenalty = 2.0;
      }
    }

    let intentBoost = 0;
    if (intentInfo) {
      if (intentInfo.artistTarget) {
        const targetNorm = intentInfo.artistTarget;
        const targetPhon = phoneticKey(targetNorm);
        const arts = artistList(song).map((a) => normalizeText(a).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim());
        const primaryMatch = arts[0] && (arts[0] === targetNorm || arts[0].includes(targetNorm) || (targetPhon && phoneticKey(arts[0]) === targetPhon));
        const anyMatch = arts.some((a) => a === targetNorm || a.includes(targetNorm) || (targetPhon && phoneticKey(a) === targetPhon));
        if (primaryMatch) intentBoost += 4.2;
        else if (anyMatch) intentBoost += 2.6;
        else intentBoost -= 1.0;
      }
      if (intentInfo.albumTarget) {
        const albNorm = normalizeText(song.album || '').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
        if (albNorm && (albNorm === intentInfo.albumTarget || albNorm.includes(intentInfo.albumTarget) || phoneticKey(albNorm) === phoneticKey(intentInfo.albumTarget))) {
          intentBoost += 3.5;
        }
      }
      if (intentInfo.languages && intentInfo.languages.length) {
        const sLang = normalizeText(song.language || '');
        if (sLang && intentInfo.languages.includes(sLang)) intentBoost += 4.5;
        else if (sLang && intentInfo.intent === 'language') intentBoost -= 4.0;
        const metaLower = `${song.title || ''} ${song.album || ''} ${song.artist || ''}`.toLowerCase();
        if (intentInfo.intent === 'language' && /\b(nursery|rhymes?|lullaby|kids|poem|phonics)\b/.test(metaLower) && !/\b(nursery|rhymes?|kids|lullaby)\b/.test(normQ)) {
          intentBoost -= 5.0;
        }
      }
      if (intentInfo.yearMin != null) {
        const sy = parseInt(song.year, 10);
        if (sy && sy >= intentInfo.yearMin && sy <= (intentInfo.yearMax || intentInfo.yearMin)) {
          intentBoost += 1.8;
        } else if (sy && intentInfo.intent === 'year') {
          intentBoost -= 1.0;
        }
      }
    }

    const ctrBoost = smoothedCtrScore(song.id, ctrData);

    const total = lexical * 1.4 + intentBoost + pop + rankPrior + tasteBoost + ctrBoost - skipPenalty;
    scored.push({ song, total, hasArtistMatch: intentInfo && intentInfo.artistTarget ? intentBoost > 0 : true, langMatch: intentInfo && intentInfo.intent === 'language' && intentInfo.languages && intentInfo.languages.length ? intentInfo.languages.includes(normalizeText(song.language || '')) : true });
  }

  let finalScored = scored;
  if (intentInfo && intentInfo.intent === 'language' && intentInfo.languages && intentInfo.languages.length) {
    const langOnly = scored.filter((x) => x.langMatch);
    if (langOnly.length >= 3) finalScored = langOnly;
  } else if (intentInfo && intentInfo.intent === 'artist' && intentInfo.artistTarget) {
    const artistOnly = scored.filter((x) => x.hasArtistMatch);
    if (artistOnly.length >= 3) finalScored = artistOnly;
  }

  finalScored.sort((a, b) => b.total - a.total);
  return finalScored.slice(0, limit).map((x) => x.song);
}

// Choose a single Spotify-style "Top Result" across songs, artists, albums, playlists.
function pickTopResult(query, songs = [], artists = [], albums = [], playlists = [], intentInfo = null) {
  const normQ = normalizeText(query);
  if (!normQ) return null;
  const candidates = [];

  const topArtist = artists[0];
  if (topArtist && !(intentInfo && intentInfo.intent === 'language')) {
    const intentBonus = intentInfo && intentInfo.intent === 'artist' ? 4.0 : 0;
    const matchKey = (intentInfo && intentInfo.artistTarget) || normQ;
    const s = scoreSearchRow({ title: topArtist.title }, matchKey) +
      (normalizeText(topArtist.title) === matchKey ? 2.5 : 0.8) + intentBonus;
    candidates.push({ score: s, entity: topArtist });
  }
  const topSong = songs[0];
  if (topSong) {
    const s = scoreSearchRow(topSong, normQ) +
      (normalizeText(topSong.title) === normQ ? 2.2 : 0.6);
    candidates.push({ score: s, entity: {
      type: 'song',
      id: String(topSong.id),
      title: topSong.title,
      subtitle: [topSong.artist, topSong.album].filter(Boolean).join(' • '),
      cover: topSong.cover || '',
      language: topSong.language || '',
      song: topSong
    } });
  }
  const topAlbum = albums[0];
  if (topAlbum) {
    const intentBonus = intentInfo && intentInfo.intent === 'album' ? 3.5 : 0;
    const matchKey = (intentInfo && intentInfo.albumTarget) || normQ;
    candidates.push({
      score: scoreSearchRow({ title: topAlbum.title, artist: topAlbum.subtitle }, matchKey) + intentBonus,
      entity: topAlbum
    });
  }
  const topPlaylist = playlists[0];
  if (topPlaylist) {
    candidates.push({
      score: scoreSearchRow({ title: topPlaylist.title }, normQ) * 0.9,
      entity: topPlaylist
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.length ? candidates[0].entity : null;
}

module.exports = {
  decodeEntities,
  artistList,
  normalizeText,
  transliterateIndic,
  phoneticKey,
  levenshtein,
  trigrams,
  diceCoeff,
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
  resolveArtistAlias,
  correctQuery,
  parseSearchIntent,
  smoothedCtrScore,
  rankSearchSongs,
  pickTopResult
};
