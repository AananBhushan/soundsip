-- ============================================================
-- SoundSip Foundation v2 Migration
-- 1. Fix playback_events CHECK constraint (allow all 7 event types)
-- 2. Add session_id, source, position, query columns to playback_events
-- 3. Enable pg_trgm + unaccent and index jiosaavn_catalog_cache for local search
-- ============================================================

-- 1. Drop any existing event_type check constraint on playback_events and recreate with all 7 types
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.playback_events'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%event_type%'
  LOOP
    EXECUTE format('ALTER TABLE public.playback_events DROP CONSTRAINT %I', r.conname);
  END LOOP;
END $$;

ALTER TABLE public.playback_events
  ADD CONSTRAINT playback_events_event_type_check
  CHECK (event_type IN ('play', 'complete', 'skip', 'dislike', 'queue', 'repeat', 'download'));

-- 2. Add context columns for position-bias & session modeling
ALTER TABLE public.playback_events
  ADD COLUMN IF NOT EXISTS session_id TEXT,
  ADD COLUMN IF NOT EXISTS source TEXT,
  ADD COLUMN IF NOT EXISTS "position" INTEGER,
  ADD COLUMN IF NOT EXISTS query TEXT;

CREATE INDEX IF NOT EXISTS idx_playback_events_user_created
  ON public.playback_events (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_playback_events_session
  ON public.playback_events (session_id)
  WHERE session_id IS NOT NULL;

-- 3. Local trigram + unaccent search index on jiosaavn_catalog_cache
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS unaccent;

ALTER TABLE public.jiosaavn_catalog_cache
  ADD COLUMN IF NOT EXISTS search_text TEXT;

UPDATE public.jiosaavn_catalog_cache
SET search_text = lower(unaccent(
  coalesce(title, '') || ' ' ||
  coalesce(artist, '') || ' ' ||
  coalesce(album, '') || ' ' ||
  coalesce(language, '') || ' ' ||
  coalesce(genre, '')
))
WHERE search_text IS NULL;

CREATE INDEX IF NOT EXISTS idx_jiosaavn_catalog_trgm
  ON public.jiosaavn_catalog_cache
  USING gin (search_text gin_trgm_ops);

CREATE OR REPLACE FUNCTION public.jiosaavn_catalog_sync_search_text()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.search_text := lower(unaccent(
    coalesce(NEW.title, '') || ' ' ||
    coalesce(NEW.artist, '') || ' ' ||
    coalesce(NEW.album, '') || ' ' ||
    coalesce(NEW.language, '') || ' ' ||
    coalesce(NEW.genre, '')
  ));
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_jiosaavn_catalog_search_text ON public.jiosaavn_catalog_cache;
CREATE TRIGGER trg_jiosaavn_catalog_search_text
  BEFORE INSERT OR UPDATE ON public.jiosaavn_catalog_cache
  FOR EACH ROW
  EXECUTE FUNCTION public.jiosaavn_catalog_sync_search_text();

CREATE OR REPLACE FUNCTION public.search_jiosaavn_cache(
  q TEXT,
  match_count INTEGER DEFAULT 25
)
RETURNS TABLE (
  song_id TEXT,
  payload JSONB,
  score DOUBLE PRECISION
)
LANGUAGE sql STABLE
AS $$
  WITH norm AS (
    SELECT lower(unaccent(trim(q))) AS nq
  )
  SELECT
    c.song_id,
    c.payload,
    (
      similarity(coalesce(c.search_text, ''), norm.nq) * 3.0
      + CASE WHEN lower(unaccent(c.title)) LIKE norm.nq || '%' THEN 2.0 ELSE 0.0 END
      + ln(1 + GREATEST(coalesce(c.play_count, 0), 0)) * 0.15
    ) AS score
  FROM public.jiosaavn_catalog_cache c, norm
  WHERE norm.nq <> ''
    AND c.file_url IS NOT NULL
    AND c.file_url <> ''
    AND (
      c.search_text % norm.nq
      OR c.search_text ILIKE '%' || norm.nq || '%'
    )
  ORDER BY score DESC
  LIMIT LEAST(GREATEST(match_count, 1), 60);
$$;
