// Side-car ESM loader: rewrites the repo's `#modules/*` / `#common/*` import
// aliases to the BUILT dist/ output so node can run dist/server.js.
// Registered by jiosaavn-local.mjs (register() must run before the app is
// imported, see that file). No files inside the cloned repo are touched.

import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const DIST = join(fileURLToPath(new URL('.', import.meta.url)), 'jiosaavn-api', 'dist');

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('#modules/') || specifier.startsWith('#common/')) {
    const rel = specifier.slice(1); // e.g. "modules/index", "common/helpers"
    const js = join(DIST, `${rel}.js`);
    const idx = join(DIST, rel, 'index.js');
    const target = existsSync(js) ? js : existsSync(idx) ? idx : null;
    if (target) {
      return { url: pathToFileURL(target).href, shortCircuit: true };
    }
  }
  // tsc (module: ESNext) emits extensionless RELATIVE imports ("./app", but
  // also "./album.controller" — a literal dot mid-name); Node ESM needs the
  // extension. Only probe when the exact path isn't an existing file.
  if (specifier.startsWith('.') && context.parentURL) {
    const base = fileURLToPath(new URL(specifier, context.parentURL));
    const isFile = existsSync(base) && statSync(base).isFile();
    if (!isFile) {
      for (const cand of [`${base}.js`, join(base, 'index.js')]) {
        if (existsSync(cand)) {
          return { url: pathToFileURL(cand).href, shortCircuit: true };
        }
      }
    }
  }
  return nextResolve(specifier, context);
}