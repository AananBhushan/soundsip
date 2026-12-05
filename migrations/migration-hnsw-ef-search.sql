-- ============================================================
-- Fix: match_jiosaavn_songs() never returned more than 40 rows
-- pgvector's HNSW index scan collects at most hnsw.ef_search candidates (default 40) before LIMIT and the
-- exclude_ids filter are applied. Supabase blocks function-level `ALTER FUNCTION ... SET hnsw.ef_search`
-- (ERROR 42501), so we set it transaction-locally inside a PL/pgSQL body instead.
-- Safe to re-run. Run after migration-pgvector-catalog.sql.
-- ============================================================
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
    AND NOT (c.song_id = ANY(exclude_ids))
  ORDER BY c.embedding <=> query_embedding
  LIMIT LEAST(GREATEST(match_count, 1), 200);
END;
$$;
