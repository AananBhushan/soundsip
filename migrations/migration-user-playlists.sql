-- ============================================
-- SoundSip — User Playlists Migration
-- ============================================
-- Run this in the Supabase SQL Editor.
--
-- Adds per-user playlists alongside the seeded
-- curated ones:
--   * playlists.user_id  — owner (NULL = curated, visible to everyone)
--   * playlists.is_public — private playlists stay hidden from others
--   * Owner-only INSERT / UPDATE / DELETE on both
--     playlists and playlist_songs (enforced by RLS)
--
-- Safe to run multiple times (idempotent).
-- ============================================

-- ---------- Columns ----------
alter table playlists
  add column if not exists user_id uuid references auth.users (id) on delete cascade;

alter table playlists
  add column if not exists is_public boolean not null default true;

create index if not exists playlists_user_id_idx on playlists (user_id);

-- ---------- RLS: playlists ----------
drop policy if exists "Public read access for playlists" on playlists;

create policy "Playlists are readable when public, curated, or owned"
  on playlists for select
  using (is_public = true or user_id is null or user_id = auth.uid());

create policy "Users can create their own playlists"
  on playlists for insert
  with check (user_id = auth.uid());

create policy "Owners can update their playlists"
  on playlists for update
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

create policy "Owners can delete their playlists"
  on playlists for delete
  using (user_id = auth.uid());

-- ---------- RLS: playlist_songs ----------
drop policy if exists "Public read access for playlist_songs" on playlist_songs;

create policy "Playlist songs are readable through their parent playlist"
  on playlist_songs for select
  using (
    exists (
      select 1 from playlists p
      where p.id = playlist_id
        and (p.is_public = true or p.user_id is null or p.user_id = auth.uid())
    )
  );

create policy "Owners can add songs to their playlists"
  on playlist_songs for insert
  with check (
    exists (
      select 1 from playlists p
      where p.id = playlist_id
        and p.user_id = auth.uid()
    )
  );

create policy "Owners can reorder songs in their playlists"
  on playlist_songs for update
  using (
    exists (
      select 1 from playlists p
      where p.id = playlist_id
        and p.user_id = auth.uid()
    )
  );

create policy "Owners can remove songs from their playlists"
  on playlist_songs for delete
  using (
    exists (
      select 1 from playlists p
      where p.id = playlist_id
        and p.user_id = auth.uid()
    )
  );

-- ---------- Done ----------
-- Curated seed playlists keep working unchanged:
-- their user_id stays NULL, so everyone can read them,
-- but no signed-in user can modify or delete them.
