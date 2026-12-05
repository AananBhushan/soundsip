-- ============================================================
-- SoundSip Track 2: Canonical Key Backfill, Marking & Cleanup (Deadlock-Safe)
-- Run Step 1, Step 2, and Step 3 separately in Supabase SQL Editor on a live DB
-- so ALTER TABLE never upgrades after an UPDATE lock and CREATE INDEX CONCURRENTLY
-- runs outside a transaction block.
-- ============================================================

-- ==================== STEP 1: DDL (run first, by itself) ====================
SET lock_timeout = '5s';

ALTER TABLE public.jiosaavn_catalog_cache
  ADD COLUMN IF NOT EXISTS is_canonical BOOLEAN NOT NULL DEFAULT true;

CREATE OR REPLACE FUNCTION public.compute_canonical_key(raw_title TEXT, raw_artist TEXT)
RETURNS TEXT
LANGUAGE SQL
IMMUTABLE
AS $$
  SELECT CASE
    WHEN clean_title <> '' AND clean_artist <> '' THEN clean_title || '::' || clean_artist
    ELSE NULL
  END
  FROM (
    SELECT
      trim(regexp_replace(regexp_replace(lower(regexp_replace(
        regexp_replace(coalesce(raw_title, ''), '\s*[\(\[](?:from|feat|ft|with|version|reprise|unplugged|lofi|remix)[^\)\]]*[\)\]]', '', 'gi'),
        '\[[^\]]*\]', '', 'g'
      )), '[^a-z0-9\s]', ' ', 'g'), '\s+', ' ', 'g')) AS clean_title,
      trim(regexp_replace(regexp_replace(lower(split_part(coalesce(raw_artist, ''), ',', 1)), '[^a-z0-9\s]', ' ', 'g'), '\s+', ' ', 'g')) AS clean_artist
  ) t;
$$;

CREATE OR REPLACE FUNCTION public.match_jiosaavn_songs(
  query_embedding vector(64),
  match_count INTEGER DEFAULT 60,
  exclude_ids TEXT[] DEFAULT ARRAY[]::TEXT[]
)
RETURNS TABLE (
  song_id TEXT,
  payload JSONB,
  similarity FLOAT
)
LANGUAGE plpgsql
AS $$
BEGIN
  BEGIN
    PERFORM set_config('hnsw.ef_search', '200', true);
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;

  RETURN QUERY
  SELECT
    c.song_id,
    c.payload,
    1 - (c.embedding <=> query_embedding) AS similarity
  FROM public.jiosaavn_catalog_cache c
  WHERE c.file_url IS NOT NULL
    AND c.file_url <> ''
    AND COALESCE(c.is_canonical, true) = true
    AND NOT (c.song_id = ANY(exclude_ids))
  ORDER BY c.embedding <=> query_embedding
  LIMIT LEAST(GREATEST(match_count, 1), 200);
END;
$$;

RESET lock_timeout;

-- ==================== STEP 2: Backfill & Mark Duplicates ====================
-- Uses ORDER BY song_id + FOR UPDATE SKIP LOCKED so concurrent worker upserts never deadlock.
WITH todo AS (
  SELECT song_id
  FROM public.jiosaavn_catalog_cache
  WHERE canonical_key IS NULL AND title IS NOT NULL
  ORDER BY song_id
  FOR UPDATE SKIP LOCKED
)
UPDATE public.jiosaavn_catalog_cache c
SET canonical_key = public.compute_canonical_key(c.title, c.artist)
FROM todo
WHERE c.song_id = todo.song_id;

WITH ranked AS (
  SELECT
    song_id,
    (ROW_NUMBER() OVER (
      PARTITION BY canonical_key
      ORDER BY
        COALESCE(play_count, 0) DESC,
        (CASE WHEN artist_ids IS NOT NULL AND array_length(artist_ids, 1) > 0 THEN 1 ELSE 0 END) DESC,
        (CASE WHEN cover_url IS NOT NULL AND cover_url <> '' THEN 1 ELSE 0 END) DESC,
        song_id ASC
    ) = 1) AS should_be_canonical
  FROM public.jiosaavn_catalog_cache
  WHERE canonical_key IS NOT NULL AND canonical_key <> ''
),
to_fix AS (
  SELECT c.song_id, r.should_be_canonical
  FROM public.jiosaavn_catalog_cache c
  JOIN ranked r ON r.song_id = c.song_id
  WHERE c.is_canonical IS DISTINCT FROM r.should_be_canonical
  ORDER BY c.song_id
  FOR UPDATE OF c SKIP LOCKED
)
UPDATE public.jiosaavn_catalog_cache c
SET is_canonical = to_fix.should_be_canonical
FROM to_fix
WHERE c.song_id = to_fix.song_id;

-- ==================== STEP 3: Concurrent Index (run ALONE) ====================
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_catalog_is_canonical
--   ON public.jiosaavn_catalog_cache (is_canonical, play_count DESC NULLS LAST)
--   WHERE is_canonical = true;
