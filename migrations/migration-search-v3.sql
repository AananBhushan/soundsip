-- SoundSip Search v3: working typo-tolerant local search
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS unaccent;

CREATE OR REPLACE FUNCTION public.jiosaavn_catalog_sync_search_text()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, extensions
AS $$
BEGIN
  NEW.search_text := lower(unaccent(
    coalesce(NEW.title, '') || ' ' || coalesce(NEW.artist, '') || ' ' ||
    coalesce(NEW.album, '') || ' ' || coalesce(NEW.language, '') || ' ' ||
    coalesce(NEW.genre, '')
  ));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.search_jiosaavn_cache(
  q TEXT,
  match_count INTEGER DEFAULT 25
)
RETURNS TABLE (song_id TEXT, payload JSONB, score DOUBLE PRECISION)
LANGUAGE sql STABLE
SET search_path = public, extensions
AS $$
  WITH norm AS (
    SELECT lower(unaccent(trim(q))) AS nq
  ),
  esc AS (
    SELECT nq, replace(replace(replace(nq, '\', '\\'), '%', '\%'), '_', '\_') AS lq FROM norm
  )
  SELECT
    c.song_id,
    c.payload,
    (
      word_similarity(esc.nq, c.search_text) * 3.0
      + CASE WHEN lower(unaccent(c.title)) LIKE esc.lq || '%' THEN 2.0 ELSE 0.0 END
      + ln(1 + GREATEST(coalesce(c.play_count, 0), 0)) * 0.15
    ) AS score
  FROM public.jiosaavn_catalog_cache c, esc
  WHERE esc.nq <> ''
    AND c.file_url IS NOT NULL
    AND c.file_url <> ''
    AND (
      word_similarity(esc.nq, c.search_text) >= 0.5
      OR c.search_text LIKE '%' || esc.lq || '%'
    )
  ORDER BY score DESC
  LIMIT LEAST(GREATEST(match_count, 1), 60);
$$;

UPDATE public.jiosaavn_catalog_cache
SET search_text = lower(unaccent(
  coalesce(title, '') || ' ' || coalesce(artist, '') || ' ' ||
  coalesce(album, '') || ' ' || coalesce(language, '') || ' ' || coalesce(genre, '')
))
WHERE search_text IS NULL;

ANALYZE public.jiosaavn_catalog_cache;
