-- Run against the Catalog Supabase DB (SUPABASE_URL).
-- Index-friendly local search RPC that pre-filters canonical playable rows
-- and caps trigram candidate work before scoring.
create extension if not exists pg_trgm;

create index if not exists idx_jio_catalog_canonical_play_count
  on public.jiosaavn_catalog_cache (is_canonical, play_count desc)
  where file_url is not null;

drop function if exists public.search_jiosaavn_cache(text, int);

create or replace function public.search_jiosaavn_cache(
  q text,
  match_count int default 20
)
returns table (
  song_id text,
  payload jsonb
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
  select song_id, payload
  from candidates, params p
  order by
    (case when lower(coalesce(payload->>'title', '')) like p.lq || '%' then 1 else 0 end) desc,
    sim desc,
    coalesce(play_count, 0) desc
  limit (select lim from params);
$$;
