'use strict';

// Common Hinglish / Punjabish / Haryanvish / Tamilish word dictionary
const COMMON_WORDS = {
  'मैं': 'main', 'हूँ': 'hoon', 'हूं': 'hoon', 'है': 'hai', 'हैं': 'hain',
  'नहीं': 'nahi', 'नही': 'nahi', 'और': 'aur', 'तुम': 'tum', 'तुम्हें': 'tumhe',
  'तेरे': 'tere', 'तेरा': 'tera', 'तेरी': 'teri', 'मेरे': 'mere', 'मेरा': 'mera',
  'मेरी': 'meri', 'प्यार': 'pyaar', 'दिल': 'dil', 'जान': 'jaan', 'याद': 'yaad',
  'सपने': 'sapne', 'रात': 'raat', 'चाँद': 'chaand', 'आँखें': 'aankhein',
  'ज़िन्दगी': 'zindagi', 'जिंदगी': 'zindagi', 'ख़ुशी': 'khushi', 'ग़म': 'gham',
  'म्हारा': 'mhaara', 'थारा': 'thaara', 'घणा': 'ghana', 'छोरा': 'chhora', 'छोरी': 'chhori',
  'ਮੈਂ': 'main', 'ਤੂੰ': 'tu', 'ਤੈਨੂੰ': 'tainu', 'ਮੈਨੂੰ': 'mainu', 'ਦਿਲ': 'dil',
  'ਪਿਆਰ': 'pyaar', 'ਯਾਰ': 'yaar', 'ਨਹੀਂ': 'nahi', 'ਹੈ': 'hai', 'ਵਿੱਚ': 'vich',
  'ਕਦੇ': 'kade', 'ਸੋਹਣਾ': 'sohna', 'ਜੱਟ': 'jatt',
  'நான்': 'naan', 'நீ': 'nee', 'காதல்': 'kaadhal', 'உன்': 'un', 'என்': 'en',
  'மனம்': 'manam', 'நெஞ்சம்': 'nenjam', 'வாழ்க்கை': 'vaazhkai', 'கண்ணே': 'kanne'
};

const DEVA_VOWELS = {
  'अ': 'a', 'आ': 'aa', 'इ': 'i', 'ई': 'ee', 'उ': 'u', 'ऊ': 'oo',
  'ऋ': 'ri', 'ए': 'e', 'ऐ': 'ai', 'ओ': 'o', 'औ': 'au'
};
const DEVA_MATRAS = {
  'ा': 'aa', 'ि': 'i', 'ी': 'ee', 'ु': 'u', 'ू': 'oo',
  'ृ': 'ri', 'े': 'e', 'ै': 'ai', 'ो': 'o', 'ौ': 'au', 'ॉ': 'o'
};
const DEVA_CONS = {
  'क': 'k', 'ख': 'kh', 'ग': 'g', 'घ': 'gh', 'ङ': 'ng',
  'च': 'ch', 'छ': 'chh', 'ज': 'j', 'झ': 'jh', 'ञ': 'ny',
  'ट': 't', 'ठ': 'th', 'ड': 'd', 'ढ': 'dh', 'ण': 'n',
  'त': 't', 'थ': 'th', 'द': 'd', 'ध': 'dh', 'न': 'n',
  'प': 'p', 'फ': 'ph', 'ब': 'b', 'भ': 'bh', 'म': 'm',
  'य': 'y', 'र': 'r', 'ल': 'l', 'व': 'v',
  'श': 'sh', 'ष': 'sh', 'स': 's', 'ह': 'h',
  'क़': 'q', 'ख़': 'kh', 'ग़': 'gh', 'ज़': 'z', 'फ़': 'f', 'ड़': 'd', 'ढ़': 'dh',
  'ळ': 'l'
};

const GURU_VOWELS = {
  'ਅ': 'a', 'ਆ': 'aa', 'ਇ': 'i', 'ਈ': 'ee', 'ਉ': 'u', 'ਊ': 'oo',
  'ਏ': 'e', 'ਐ': 'ai', 'ਓ': 'o', 'ਔ': 'au'
};
const GURU_MATRAS = {
  'ਾ': 'aa', 'ਿ': 'i', 'ੀ': 'ee', 'ੁ': 'u', 'ੂ': 'oo',
  'ੇ': 'e', 'ੈ': 'ai', 'ੋ': 'o', 'ੌ': 'au'
};
const GURU_CONS = {
  'ਕ': 'k', 'ਖ': 'kh', 'ਗ': 'g', 'ਘ': 'gh', 'ਙ': 'ng',
  'ਚ': 'ch', 'ਛ': 'chh', 'ਜ': 'j', 'ਝ': 'jh', 'ਞ': 'ny',
  'ਟ': 't', 'ਠ': 'th', 'ਡ': 'd', 'ਢ': 'dh', 'ਣ': 'n',
  'ਤ': 't', 'ਥ': 'th', 'ਦ': 'd', 'ਧ': 'dh', 'ਨ': 'n',
  'ਪ': 'p', 'ਫ': 'ph', 'ਬ': 'b', 'ਭ': 'bh', 'ਮ': 'm',
  'ਯ': 'y', 'ਰ': 'r', 'ਲ': 'l', 'ਵ': 'v', 'ੜ': 'r',
  'ਸ਼': 'sh', 'ਸ': 's', 'ਹ': 'h', 'ਖ਼': 'kh', 'ਗ਼': 'gh', 'ਜ਼': 'z', 'ਫ਼': 'f', 'ਲ਼': 'l'
};

const TAMIL_VOWELS = {
  'அ': 'a', 'ஆ': 'aa', 'இ': 'i', 'ஈ': 'ee', 'உ': 'u', 'ஊ': 'oo',
  'எ': 'e', 'ஏ': 'e', 'ஐ': 'ai', 'ஒ': 'o', 'ஓ': 'oo', 'ஔ': 'au'
};
const TAMIL_MATRAS = {
  'ா': 'aa', 'ி': 'i', 'ீ': 'ee', 'ு': 'u', 'ூ': 'oo',
  'ெ': 'e', 'ே': 'e', 'ை': 'ai', 'ொ': 'o', 'ோ': 'oo', 'ௌ': 'au'
};
const TAMIL_CONS = {
  'க': 'k', 'ங': 'ng', 'ச': 'ch', 'ஞ': 'ny', 'ட': 't', 'ண': 'n',
  'த': 'th', 'ந': 'n', 'ப': 'p', 'ம': 'm', 'ய': 'y', 'ர': 'r',
  'ல': 'l', 'வ': 'v', 'ழ': 'zh', 'ள': 'l', 'ற': 'r', 'ன': 'n',
  'ஜ': 'j', 'ஷ': 'sh', 'ஸ': 's', 'ஹ': 'h'
};

function romanizeToken(word) {
  if (!word) return '';
  if (COMMON_WORDS[word]) return COMMON_WORDS[word];

  const chars = Array.from(word);
  let out = '';
  let i = 0;

  while (i < chars.length) {
    const ch = chars[i];
    const next = chars[i + 1] || '';

    // Handle nukta-combined Devanagari/Gurmukhi pairs
    const pair = ch + next;
    const isDevaPair = DEVA_CONS[pair];
    const isGuruPair = GURU_CONS[pair];

    if (isDevaPair || DEVA_CONS[ch]) {
      const cons = isDevaPair || DEVA_CONS[ch];
      if (isDevaPair) i += 2; else i += 1;
      const after = chars[i] || '';
      if (after === '्') {
        out += cons;
        i += 1;
      } else if (DEVA_MATRAS[after]) {
        out += cons + DEVA_MATRAS[after];
        i += 1;
      } else {
        // Drop inherent schwa at word end (unless single-consonant word)
        const atEnd = i >= chars.length || chars[i] === 'ं' || chars[i] === 'ँ';
        out += (atEnd && out.length > 0) ? cons : `${cons}a`;
      }
      continue;
    }

    if (isGuruPair || GURU_CONS[ch]) {
      const cons = isGuruPair || GURU_CONS[ch];
      if (isGuruPair) i += 2; else i += 1;
      const after = chars[i] || '';
      if (after === '੍') {
        out += cons;
        i += 1;
      } else if (GURU_MATRAS[after]) {
        out += cons + GURU_MATRAS[after];
        i += 1;
      } else {
        const atEnd = i >= chars.length || chars[i] === 'ੰ' || chars[i] === 'ਂ';
        out += (atEnd && out.length > 0) ? cons : `${cons}a`;
      }
      continue;
    }

    if (TAMIL_CONS[ch]) {
      const cons = TAMIL_CONS[ch];
      i += 1;
      const after = chars[i] || '';
      if (after === '்') {
        out += cons;
        i += 1;
      } else if (TAMIL_MATRAS[after]) {
        out += cons + TAMIL_MATRAS[after];
        i += 1;
      } else {
        out += `${cons}a`;
      }
      continue;
    }

    if (DEVA_VOWELS[ch]) { out += DEVA_VOWELS[ch]; i += 1; continue; }
    if (GURU_VOWELS[ch]) { out += GURU_VOWELS[ch]; i += 1; continue; }
    if (TAMIL_VOWELS[ch]) { out += TAMIL_VOWELS[ch]; i += 1; continue; }

    // Gurmukhi addak (doubles following consonant)
    if (ch === 'ੱ' && chars[i + 1]) {
      const nextCons = GURU_CONS[chars[i + 1]] || '';
      if (nextCons) out += nextCons[0];
      i += 1;
      continue;
    }

    // Nasal marks
    if (ch === 'ं' || ch === 'ँ' || ch === 'ੰ' || ch === 'ਂ') {
      out += 'n';
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

function romanizeLine(line) {
  if (!line) return '';
  // Preserve LRC timestamps like [01:23.45] untouched
  const m = String(line).match(/^((?:\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]\s*)+)(.*)$/);
  const prefix = m ? m[1] : '';
  const body = m ? m[2] : String(line);
  const converted = body.replace(/[^\s.,!?;:"'()\-]+/g, (tok) => romanizeToken(tok));
  return prefix + converted;
}

function romanizeLyrics(content) {
  if (!content) return '';
  return String(content)
    .split(/\r?\n/)
    .map(romanizeLine)
    .join('\n');
}

module.exports = {
  romanizeToken,
  romanizeLine,
  romanizeLyrics
};
