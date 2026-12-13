-- Run against the Audio Supabase DB (SUPABASE_AUDIO_URL).
-- Adds slim catalog metadata next to each audio vector for pre-filtered retrieval.
alter table if exists public.jiosaavn_audio_embeddings
  add column if not exists language text,
  add column if not exists is_canonical boolean not null default true,
  add column if not exists play_count bigint not null default 0;

create index if not exists idx_audio_embeddings_lang_canon
  on public.jiosaavn_audio_embeddings (language, is_canonical);

create or replace function public.match_jiosaavn_audio(
  query_embedding vector(512),
  match_count int default 60,
  exclude_ids text[] default '{}',
  filter_language text default null,
  canonical_only boolean default true
)
returns table (
  song_id text,
  similarity float
)
language sql stable
as $$
  select
    e.song_id,
    1 - (e.audio_embedding <=> query_embedding) as similarity
  from public.jiosaavn_audio_embeddings e
  where
    (not canonical_only or e.is_canonical = true)
    and (filter_language is null or lower(coalesce(e.language, '')) = lower(filter_language))
    and (cardinality(exclude_ids) = 0 or not (e.song_id = any(exclude_ids)))
  order by e.audio_embedding <=> query_embedding
  limit least(greatest(match_count, 1), 200);
$$;
