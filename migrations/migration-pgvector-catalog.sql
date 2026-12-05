-- Enable pgvector extension for fast cosine similarity search over cached JioSaavn tracks
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.jiosaavn_catalog_cache (
  song_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  artist TEXT,
  album TEXT,
  language TEXT,
  genre TEXT,
  year INTEGER,
  duration INTEGER,
  play_count BIGINT DEFAULT 0,
  cover_url TEXT,
  file_url TEXT NOT NULL,
  payload JSONB NOT NULL,
  embedding vector(64) NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_jiosaavn_catalog_embedding
  ON public.jiosaavn_catalog_cache
  USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_jiosaavn_catalog_updated_at
  ON public.jiosaavn_catalog_cache (updated_at DESC);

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
LANGUAGE sql STABLE
AS $$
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
$$;
