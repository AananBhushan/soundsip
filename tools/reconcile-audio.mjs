#!/usr/bin/env node
import 'dotenv/config';

const CAT_URL = process.env.SUPABASE_URL || '';
const CAT_KEY = process.env.SUPABASE_SERVICE_KEY || '';
const AUD_URL = process.env.SUPABASE_AUDIO_URL || CAT_URL;
const AUD_KEY = process.env.SUPABASE_AUDIO_KEY || CAT_KEY;

const DELETE_ORPHANS = process.argv.includes('--delete-orphans');
const SYNC_META = process.argv.includes('--sync-meta');
const HAND_CHECK = process.argv.includes('--hand-check');

if (!CAT_URL || !CAT_KEY || !AUD_URL || !AUD_KEY) {
  console.error('Missing SUPABASE_URL / SUPABASE_SERVICE_KEY (or SUPABASE_AUDIO_*) in .env');
  process.exit(1);
}

async function sbReq(baseUrl, apiKey, method, path, body = null) {
  const headers = {
    apikey: apiKey,
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json'
  };
  const res = await fetch(`${baseUrl}/rest/v1/${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

async function fetchPaged(baseUrl, apiKey, tableSelect, orderCol, pageSize = 1000) {
  const rows = [];
  for (let offset = 0; ; offset += pageSize) {
    const sep = tableSelect.includes('?') ? '&' : '?';
    const page = await sbReq(
      baseUrl,
      apiKey,
      'GET',
      `${tableSelect}${sep}order=${orderCol}&limit=${pageSize}&offset=${offset}`
    );
    if (!Array.isArray(page) || page.length === 0) break;
    rows.push(...page);
    if (page.length < pageSize) break;
  }
  return rows;
}

async function main() {
  console.log('Loading catalog songs (canonical + play_count + language)...');
  const catalog = await fetchPaged(
    CAT_URL,
    CAT_KEY,
    'jiosaavn_catalog_cache?select=song_id,is_canonical,play_count,language,payload',
    'play_count.desc.nullslast'
  );
  const catMap = new Map();
  const canonicalTop20k = [];
  for (const row of catalog) {
    const sid = String(row.song_id || '');
    if (!sid) continue;
    catMap.set(sid, row);
    if (row.is_canonical !== false && canonicalTop20k.length < 20000) {
      canonicalTop20k.push(row);
    }
  }

  console.log('Loading audio embedding IDs...');
  const audioRows = await fetchPaged(
    AUD_URL,
    AUD_KEY,
    'jiosaavn_audio_embeddings?select=song_id',
    'song_id.asc'
  );
  const audioIds = new Set(audioRows.map((r) => String(r.song_id)));

  const orphans = [];
  const nonCanonicalAudio = [];
  for (const sid of audioIds) {
    const cat = catMap.get(sid);
    if (!cat) orphans.push(sid);
    else if (cat.is_canonical === false) nonCanonicalAudio.push(sid);
  }

  const top20kCovered = canonicalTop20k.filter((r) => audioIds.has(String(r.song_id))).length;
  const top20kPct = canonicalTop20k.length
    ? ((top20kCovered / canonicalTop20k.length) * 100).toFixed(2)
    : '0.00';

  console.log('\n=== Audio vs Catalog Reconciliation ===');
  console.table({
    catalogTotal: catalog.length,
    canonicalTop20kSample: canonicalTop20k.length,
    audioTotal: audioIds.size,
    orphanAudioMissingFromCatalog: orphans.length,
    nonCanonicalAudio: nonCanonicalAudio.length,
    top20kAudioCoverageCount: top20kCovered,
    top20kAudioCoveragePct: `${top20kPct}%`
  });

  if (DELETE_ORPHANS && (orphans.length || nonCanonicalAudio.length)) {
    const toDelete = [...new Set([...orphans, ...nonCanonicalAudio])];
    console.log(`Deleting ${toDelete.length} orphan/non-canonical audio rows...`);
    for (let i = 0; i < toDelete.length; i += 100) {
      const chunk = toDelete.slice(i, i + 100).map((id) => encodeURIComponent(id)).join(',');
      await sbReq(AUD_URL, AUD_KEY, 'DELETE', `jiosaavn_audio_embeddings?song_id=in.(${chunk})`);
    }
    console.log('Cleanup complete.');
  } else if (orphans.length || nonCanonicalAudio.length) {
    console.log('Dry run only. Pass --delete-orphans to remove orphan/non-canonical audio rows.');
  }

  if (SYNC_META) {
    console.log('Syncing slim metadata (language, is_canonical, play_count) onto audio rows...');
    const validIds = [...audioIds].filter((id) => catMap.has(id));
    for (let i = 0; i < validIds.length; i += 100) {
      const chunk = validIds.slice(i, i + 100);
      for (const sid of chunk) {
        const cat = catMap.get(sid);
        await sbReq(
          AUD_URL,
          AUD_KEY,
          'PATCH',
          `jiosaavn_audio_embeddings?song_id=eq.${encodeURIComponent(sid)}`,
          {
            language: cat.language || null,
            is_canonical: cat.is_canonical !== false,
            play_count: Number(cat.play_count) || 0
          }
        );
      }
    }
    console.log(`Synced metadata for ${validIds.length} audio rows.`);
  }

  if (HAND_CHECK) {
    console.log('\n=== Sample Hand-Check (Top 10 Audio Neighbors for 20 Top-Played Songs) ===');
    const seeds = canonicalTop20k.filter((r) => audioIds.has(String(r.song_id))).slice(0, 20);
    for (const seed of seeds) {
      const vecRows = await sbReq(
        AUD_URL,
        AUD_KEY,
        'GET',
        `jiosaavn_audio_embeddings?song_id=eq.${encodeURIComponent(seed.song_id)}&select=audio_embedding&limit=1`
      );
      if (!Array.isArray(vecRows) || !vecRows[0]) continue;
      const matches = await fetch(`${AUD_URL}/rest/v1/rpc/match_jiosaavn_audio`, {
        method: 'POST',
        headers: {
          apikey: AUD_KEY,
          Authorization: `Bearer ${AUD_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          query_embedding: vecRows[0].audio_embedding,
          match_count: 10,
          exclude_ids: [String(seed.song_id)]
        })
      }).then((r) => r.json());
      const seedTitle = seed.payload?.title || seed.song_id;
      const seedArtist = seed.payload?.artist || '';
      console.log(`\nSeed: ${seedTitle} — ${seedArtist} [${seed.language || '?'}]`);
      for (const m of (Array.isArray(matches) ? matches : []).slice(0, 10)) {
        const c = catMap.get(String(m.song_id));
        const label = c ? `${c.payload?.title || m.song_id} — ${c.payload?.artist || ''} [${c.language || '?'}]` : `${m.song_id} (ORPHAN)`;
        console.log(`  sim=${Number(m.similarity || 0).toFixed(3)} | ${label}`);
      }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
