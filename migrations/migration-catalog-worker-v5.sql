-- ============================================================
-- SoundSip Catalog Worker v5
-- Columns + tables written by the Altare catalog worker (worker.js).
-- Requires migration-pgvector-catalog.sql and migration-foundation-v2.sql. Safe to re-run.
-- Run this BEFORE starting the worker.
-- ============================================================

ALTER TABLE public.jiosaavn_catalog_cache
  ADD COLUMN IF NOT EXISTS artist_ids        TEXT[],
  ADD COLUMN IF NOT EXISTS album_id          TEXT,
  ADD COLUMN IF NOT EXISTS canonical_key     TEXT,
  ADD COLUMN IF NOT EXISTS embedding_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS source            TEXT,
  ADD COLUMN IF NOT EXISTS last_verified_at  TIMESTAMPTZ;

-- the worker pages the catalog on startup ordered by (play_count desc, song_id)
CREATE INDEX IF NOT EXISTS idx_catalog_playcount_song
  ON public.jiosaavn_catalog_cache (play_count DESC NULLS LAST, song_id);

CREATE INDEX IF NOT EXISTS idx_catalog_canonical_key
  ON public.jiosaavn_catalog_cache (canonical_key)
  WHERE canonical_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_catalog_language
  ON public.jiosaavn_catalog_cache (language);

-- Editorial playlists harvested by the worker (may live in a second "cultural" project)
CREATE TABLE IF NOT EXISTS public.editorial_playlists (
  playlist_id TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  language    TEXT,
  song_count  INTEGER NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.editorial_playlist_songs (
  playlist_id TEXT NOT NULL REFERENCES public.editorial_playlists (playlist_id) ON DELETE CASCADE,
  song_id     TEXT NOT NULL,
  "position"  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (playlist_id, song_id)
);

CREATE INDEX IF NOT EXISTS idx_editorial_playlist_songs_song
  ON public.editorial_playlist_songs (song_id);

-- Server-side (service role) access only; the service key bypasses RLS.
ALTER TABLE public.editorial_playlists      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.editorial_playlist_songs ENABLE ROW LEVEL SECURITY;

-- Report (read-only): the same recording stored under several song ids. Review before deleting anything.
-- The key is normalised title + primary artist + duration bucket (20 s), so a remix or live cut with a very
-- different length is NOT treated as a duplicate. It is a heuristic: it can miss duplicates, review its output.
CREATE OR REPLACE VIEW public.catalog_duplicate_groups AS
SELECT
  lower(regexp_replace(title, '\s*\((from|feat|ft|with|version|reprise|unplugged|lofi|remix)[^)]*\)', '', 'gi'))
    || '::' || lower(split_part(coalesce(artist, ''), ',', 1))
    || '::' || (coalesce(duration, 0) / 20)                                  AS dup_key,
  count(*)                                                                    AS copies,
  array_agg(song_id ORDER BY play_count DESC NULLS LAST, song_id)             AS song_ids_best_first
FROM public.jiosaavn_catalog_cache
GROUP BY 1
HAVING count(*) > 1;
