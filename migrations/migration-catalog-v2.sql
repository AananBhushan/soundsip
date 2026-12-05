-- Phase 0 catalog upgrades: artist/album IDs, canonical deduplication,
-- embedding versioning, and stream verification tracking.

ALTER TABLE public.jiosaavn_catalog_cache
  ADD COLUMN IF NOT EXISTS artist_ids TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS album_id TEXT,
  ADD COLUMN IF NOT EXISTS canonical_key TEXT,
  ADD COLUMN IF NOT EXISTS embedding_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS source TEXT DEFAULT 'backend',
  ADD COLUMN IF NOT EXISTS last_verified_at TIMESTAMPTZ DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_jiosaavn_catalog_canonical_key
  ON public.jiosaavn_catalog_cache (canonical_key)
  WHERE canonical_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_jiosaavn_catalog_language_play
  ON public.jiosaavn_catalog_cache (language, play_count DESC);
