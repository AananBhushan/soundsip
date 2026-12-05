-- Audio signals: 512-D CLAP/MERT sonic embeddings stored separately from jiosaavn_catalog_cache
-- so it can live on a dedicated 500MB Supabase project if desired.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.jiosaavn_audio_embeddings (
  song_id TEXT PRIMARY KEY,
  audio_embedding vector(512) NOT NULL,
  model_version TEXT NOT NULL DEFAULT 'laion-clap-htsat-unfused',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_jiosaavn_audio_embedding
  ON public.jiosaavn_audio_embeddings
  USING hnsw (audio_embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_jiosaavn_audio_updated_at
  ON public.jiosaavn_audio_embeddings (updated_at DESC);

CREATE OR REPLACE FUNCTION public.match_jiosaavn_audio(
  query_embedding vector(512),
  match_count INTEGER DEFAULT 60,
  exclude_ids TEXT[] DEFAULT ARRAY[]::TEXT[]
)
RETURNS TABLE (
  song_id TEXT,
  similarity FLOAT
)
LANGUAGE plpgsql
AS $$
BEGIN
  -- Raise hnsw.ef_search per-transaction (Supabase blocks function-level SET hnsw.ef_search with 42501)
  BEGIN
    PERFORM set_config('hnsw.ef_search', '200', true);
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;

  RETURN QUERY
  SELECT
    a.song_id,
    1 - (a.audio_embedding <=> query_embedding) AS similarity
  FROM public.jiosaavn_audio_embeddings a
  WHERE NOT (a.song_id = ANY(exclude_ids))
  ORDER BY a.audio_embedding <=> query_embedding
  LIMIT LEAST(GREATEST(match_count, 1), 200);
END;
$$;
