-- ============================================
-- SoundSip — Song Genre Migration
-- ============================================
-- Run this in the Supabase SQL Editor.
--
-- Adds a `genre` column to `songs` used by the
-- recommender (Made-for-you tokens, search chips).
-- Admins backfill it via the admin site
-- (PUT /api/songs/:id).
--
-- Safe to run multiple times (idempotent).
-- ============================================

alter table songs
  add column if not exists genre text;

create index if not exists songs_genre_idx on songs (genre);