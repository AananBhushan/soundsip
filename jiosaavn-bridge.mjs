/* ============================================
   SoundSip Backend — JioSaavn API Bridge (ESM)
   ============================================
   Loads the cloned jiosaavn-api repo (E:\HTML\S-Music\jiosaavn-api) in
   process so the SoundSip backend can serve JioSaavn data to the frontend.

   The repo ships a built dist/ (Hono app). Its dist uses `#modules/*` /
   `#common/*` import aliases that Node cannot resolve directly, so we
   register the side-car ESM loader (jiosaavn-loader.mjs) BEFORE importing it.

   If the repo or its dist/ is missing, this module resolves `app` to null
   and SoundSip's own feature endpoints keep working.
   ============================================ */

import { register } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', 'jiosaavn-api');
const DIST = join(REPO, 'dist', 'server.js');
const LOADER = join(HERE, '..', 'jiosaavn-loader.mjs');
const toFileUrl = (p) => new URL('file:///' + p.replace(/\\/g, '/').replace(/^\/+/, '')).href;

let app = null;
let loadError = null;

try {
  if (existsSync(DIST) && existsSync(LOADER)) {
    register(toFileUrl(LOADER), import.meta.url);
    const mod = await import(toFileUrl(join(REPO, 'dist', 'server.js')));
    app = mod.default || mod;
  } else {
    loadError = `JioSaavn repo not found (expected ${DIST}). SoundSip feature endpoints still work.`;
  }
} catch (err) {
  loadError = `Failed to load JioSaavn API: ${err.message}`;
}

if (app) {
  console.log('[jiosaavn] Embedded JioSaavn API loaded (dist/server.js)');
} else if (loadError) {
  console.warn('[jiosaavn] ' + loadError);
}

export default app;
export { loadError };
