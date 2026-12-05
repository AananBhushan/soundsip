-- ============================================
-- SoundSip — Fuzzy Search & FTS Migration
-- ============================================
-- Run this in the Supabase SQL Editor.
--
-- Backend search ranking runs in-memory (token-prefix + edit-distance +
-- trigram dice in /api/search/suggest), so this migration is the OPTIONAL
-- accelerator layer for pushing ranking into Postgres later, plus indexed
-- ILIKE/fuzzy lookups:
--   * pg_trgm GIN indexes  -> fast prefix/typo LIKE over title/artist/album
--   * unaccent + *_norm    -> diacritic-insensitive text columns
--   * search_tsv + trigger -> full-text ranking (setweight A>/B>/C>/D>)
--   * search_history trigram index -> cheap hot-search grouping
--
-- Safe to run multiple times (idempotent).
-- ============================================

create extension if not exists pg_trgm;
create extension if not exists unaccent;

-- 1. Normalized + FTS columns on songs
alter table songs
  add column if not exists title_norm  text,
  add column if not exists artist_norm text,
  add column if not exists album_norm  text,
  add column if not exists search_tsv  tsvector;

-- 2. GIN indexes (trigram for prefix/typo, tsvector for FTS ranking)
create index if not exists songs_title_norm_trgm_idx  on songs using gin (title_norm  gin_trgm_ops);
create index if not exists songs_artist_norm_trgm_idx on songs using gin (artist_norm gin_trgm_ops);
create index if not exists songs_album_norm_trgm_idx  on songs using gin (album_norm  gin_trgm_ops);
create index if not exists songs_search_tsv_idx       on songs using gin (search_tsv);

-- 3. Sync trigger: keep normalized + tsvector columns in step on writes.
create or replace function songs_search_sync()
returns trigger
language plpgsql
as $$
begin
  new.title_norm  := lower(unaccent(coalesce(new.title,  '')));
  new.artist_norm := lower(unaccent(coalesce(new.artist, '')));
  new.album_norm  := lower(unaccent(coalesce(new.album,  '')));
  new.search_tsv  :=
      setweight(to_tsvector('simple', coalesce(new.title,  '')), 'A')
   || setweight(to_tsvector('simple', coalesce(new.artist, '')), 'B')
   || setweight(to_tsvector('simple', coalesce(new.album,  '')), 'C')
   || setweight(to_tsvector('simple', coalesce(new.genre,  '')), 'D');
  return new;
end;
$$;

drop trigger if exists songs_sync_search on songs;
create trigger songs_sync_search
  before insert or update of title, artist, album, genre
  on songs
  for each row
  execute function songs_search_sync();

-- 4. Backfill existing rows (only rows not yet computed — idempotent).
update songs set
  title_norm  = lower(unaccent(coalesce(title,  ''))),
  artist_norm = lower(unaccent(coalesce(artist, ''))),
  album_norm  = lower(unaccent(coalesce(album,  ''))),
  search_tsv  =
      setweight(to_tsvector('simple', coalesce(title,  '')), 'A')
   || setweight(to_tsvector('simple', coalesce(artist, '')), 'B')
   || setweight(to_tsvector('simple', coalesce(album,  '')), 'C')
   || setweight(to_tsvector('simple', coalesce(genre,  '')), 'D')
where title_norm is null;

-- 5. search_history: trigram index so history ILIKE/fuzzy stays fast.
create index if not exists search_history_query_trgm_idx
  on search_history using gin (query gin_trgm_ops);