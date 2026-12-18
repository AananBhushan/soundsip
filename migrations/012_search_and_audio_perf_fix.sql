-- ============================================================================
-- Migration 012: Search GIN Trigram Indexes & Audio Vector Recall Fix
-- ============================================================================
-- Part A targets the Catalog Supabase DB (SUPABASE_URL).
-- Part B targets the Audio Supabase DB (SUPABASE_AUDIO_URL).
-- Safe to run when only one of the tables exists on a given Supabase project.

-- ---------- Part A: Fast Trigram Indexes + Scored search_jiosaavn_cache ----------
create extension if not exists pg_trgm;
create extension if not exists unaccent;

do $$
begin
  if to_regclass('public.jiosaavn_catalog_cache') is not null then
    execute 'create index if not exists idx_jio_catalog_payload_title_trgm on public.jiosaavn_catalog_cache using gin (lower(coalesce(payload->>''title'', '''')) gin_trgm_ops)';
    execute 'create index if not exists idx_jio_catalog_payload_artist_trgm on public.jiosaavn_catalog_cache using gin (lower(coalesce(payload->>''artist'', '''')) gin_trgm_ops)';
    if exists (
      select 1 from information_schema.columns
      where table_schema = 'public'
        and table_name = 'jiosaavn_catalog_cache'
        and column_name = 'search_text'
    ) then
      execute 'create index if not exists idx_jio_catalog_search_text_trgm on public.jiosaavn_catalog_cache using gin (search_text gin_trgm_ops)';
    end if;
  end if;
end $$;

drop function if exists public.search_jiosaavn_cache(text, int);

create or replace function public.search_jiosaavn_cache(
  q text,
  match_count int default 20
)
returns table (
  song_id text,
  payload jsonb,
  score double precision
)
language sql stable
as $$
  with params as (
    select
      trim(coalesce(q, '')) as raw_q,
      lower(trim(coalesce(q, ''))) as lq,
      least(greatest(coalesce(match_count, 20), 1), 60) as lim
  ),
  candidates as (
    select
      c.song_id,
      c.payload,
      c.play_count,
      greatest(
        similarity(lower(coalesce(c.payload->>'title', '')), p.lq),
        similarity(lower(coalesce(c.payload->>'artist', '')), p.lq) * 0.9
      ) as sim
    from public.jiosaavn_catalog_cache c, params p
    where
      c.file_url is not null
      and coalesce(c.is_canonical, true) = true
      and length(p.lq) >= 2
      and (
        lower(coalesce(c.payload->>'title', '')) % p.lq
        or lower(coalesce(c.payload->>'artist', '')) % p.lq
        or lower(coalesce(c.payload->>'title', '')) ilike p.lq || '%'
        or lower(coalesce(c.payload->>'artist', '')) ilike p.lq || '%'
      )
    limit 200
  )
  select
    song_id,
    payload,
    (
      sim * 3.0
      + case when lower(coalesce(payload->>'title', '')) like p.lq || '%' then 2.0 else 0.0 end
      + ln(1 + greatest(coalesce(play_count, 0), 0)) * 0.15
    )::double precision as score
  from candidates, params p
  order by score desc
  limit (select lim from params);
$$;

-- ---------- Part B: Unambiguous 5-arg match_jiosaavn_audio with ef_search = 200 ----------
drop function if exists public.match_jiosaavn_audio(vector(512), integer, text[]);
drop function if exists public.match_jiosaavn_audio(vector(512), integer, text[], text, boolean);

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
language plpgsql
as $$
begin
  begin
    perform set_config('hnsw.ef_search', '200', true);
  exception when others then
    null;
  end;

  return query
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
end;
$$;
