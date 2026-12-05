-- ============================================
-- SoundSip — User Song Uploads Migration
-- ============================================
-- Run this in the Supabase SQL Editor.
--
-- Lets signed-in users upload their own songs:
--   * songs.uploader_id — owner (NULL = curated catalog)
--   * public storage bucket "user-songs"; each user
--     can only write inside their own folder ({uid}/...)
--   * users can insert / update / delete ONLY their
--     own rows in songs; curated rows stay admin-only
--
-- Safe to run multiple times (idempotent).
-- ============================================

-- ---------- Column ----------
alter table songs
  add column if not exists uploader_id uuid references auth.users (id) on delete cascade;

alter table songs
  add column if not exists storage_path text;

create index if not exists songs_uploader_id_idx on songs (uploader_id);

-- ---------- Storage bucket ----------
insert into storage.buckets (id, name, public)
values ('user-songs', 'user-songs', true)
on conflict (id) do nothing;

-- ---------- Storage RLS ----------
drop policy if exists "Users can upload to their own folder" on storage.objects;
create policy "Users can upload to their own folder"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'user-songs'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "Public can read user songs" on storage.objects;
create policy "Public can read user songs"
  on storage.objects for select
  using (bucket_id = 'user-songs');

drop policy if exists "Owners can delete their uploads" on storage.objects;
create policy "Owners can delete their uploads"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'user-songs'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

-- ---------- Songs table RLS ----------
-- Public read policy from setup.sql stays in place.
-- Add owner-scoped write policies:

drop policy if exists "Users can add their own songs" on songs;
create policy "Users can add their own songs"
  on songs for insert to authenticated
  with check (uploader_id = auth.uid());

drop policy if exists "Owners can update their songs" on songs;
create policy "Owners can update their songs"
  on songs for update to authenticated
  using (uploader_id = auth.uid())
  with check (uploader_id = auth.uid());

drop policy if exists "Owners can delete their songs" on songs;
create policy "Owners can delete their songs"
  on songs for delete to authenticated
  using (uploader_id = auth.uid());

-- ---------- Done ----------
-- Uploaded songs appear in the shared catalog for everyone,
-- but only the uploader sees delete controls and can remove them.
