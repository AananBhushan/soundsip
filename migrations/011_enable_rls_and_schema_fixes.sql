-- ============================================================================
-- Migration 011: Enable Row-Level Security (RLS), Drop Overly Permissive Policies,
-- and Fix Schema/Column Mismatches (lyrics_spelling_reports & song_lyrics)
-- ============================================================================
-- Safe & idempotent: wraps missing-table errors so this file can run cleanly on
-- primary, cultural, and audio Supabase projects.

-- ---------- 1. Enable RLS on all public tables ----------
do $$
declare
  t text;
  tables text[] := array[
    'releases',
    'bond_sessions',
    'rec_impressions',
    'user_seen_songs',
    'jiosaavn_catalog_cache',
    'jiosaavn_audio_embeddings',
    'cultural_playlists',
    'editorial_playlists',
    'editorial_playlist_songs',
    'device_tokens',
    'song_lyrics',
    'lyrics_spelling_reports',
    'search_events',
    'search_history',
    'playback_events',
    'followed_artists',
    'song_pushes',
    'songs',
    'playlists',
    'playlist_songs',
    'favorites',
    'recently_played',
    'profiles',
    'battle_rooms',
    'battle_players',
    'battle_submissions',
    'battle_votes',
    'battle_results'
  ];
begin
  foreach t in array tables loop
    if to_regclass('public.' || t) is not null then
      execute format('alter table public.%I enable row level security', t);
    end if;
  end loop;
end $$;

-- ---------- 2. Drop overly permissive policies ----------
do $$
begin
  if to_regclass('public.device_tokens') is not null then
    drop policy if exists "Service can insert tokens" on public.device_tokens;
    drop policy if exists "Users can manage own tokens" on public.device_tokens;
    create policy "Users can manage own tokens"
      on public.device_tokens for all
      to authenticated
      using (auth.uid() = user_id)
      with check (auth.uid() = user_id);
  end if;

  if to_regclass('public.song_lyrics') is not null then
    drop policy if exists "Admin can insert lyrics" on public.song_lyrics;
    drop policy if exists "Anyone can insert lyrics" on public.song_lyrics;
    drop policy if exists "Admin can update lyrics" on public.song_lyrics;
    drop policy if exists "Anyone can update lyrics" on public.song_lyrics;
    drop policy if exists "Public read lyrics" on public.song_lyrics;
    create policy "Public read lyrics"
      on public.song_lyrics for select
      using (true);
  end if;

  if to_regclass('public.releases') is not null then
    drop policy if exists "Public read releases" on public.releases;
    create policy "Public read releases"
      on public.releases for select
      using (true);
  end if;

  if to_regclass('public.editorial_playlists') is not null then
    drop policy if exists "Public read editorial playlists" on public.editorial_playlists;
    create policy "Public read editorial playlists"
      on public.editorial_playlists for select
      using (true);
  end if;

  if to_regclass('public.editorial_playlist_songs') is not null then
    drop policy if exists "Public read editorial playlist songs" on public.editorial_playlist_songs;
    create policy "Public read editorial playlist songs"
      on public.editorial_playlist_songs for select
      using (true);
  end if;
end $$;

-- ---------- 3. Fix lyrics_spelling_reports & song_lyrics schema ----------
do $$
begin
  if to_regclass('public.lyrics_spelling_reports') is not null then
    alter table public.lyrics_spelling_reports
      add column if not exists suggested_text text,
      add column if not exists language text,
      add column if not exists note text;
  end if;

  -- Legacy migration-song-lyrics.sql defined song_id as bigint with FK to songs(id),
  -- which breaks alphanumeric JioSaavn IDs. Convert safely to text if needed.
  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'song_lyrics'
      and column_name = 'song_id'
      and data_type <> 'text'
  ) then
    alter table public.song_lyrics drop constraint if exists song_lyrics_song_id_fkey;
    alter table public.song_lyrics alter column song_id type text using song_id::text;
  end if;
end $$;
