-- ============================================
-- SoundSip — User Playlist Covers Migration
-- ============================================
-- Run this in the Supabase SQL Editor.
--
-- Lets playlist owners attach a cover image:
--   * ensures playlists.cover_path exists
--   * opens the existing public "covers" bucket for
--     folder-scoped writes: each authenticated user
--     can upload/delete ONLY inside covers/{uid}/...
--
-- Safe to run multiple times (idempotent).
-- ============================================

alter table playlists
  add column if not exists cover_path text;

-- ---------- Storage RLS on "covers" bucket ----------
-- Public read policy already exists from setup.sql.

drop policy if exists "Users can upload their own covers" on storage.objects;
create policy "Users can upload their own covers"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'covers'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "Owners can delete their covers" on storage.objects;
create policy "Owners can delete their covers"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'covers'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

-- ---------- Done ----------
-- Client crops images to a 512x512 JPEG before upload,
-- so no server-side processing is needed.
