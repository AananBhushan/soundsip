-- ============================================
-- Migration: Song Battle — JioSaavn submissions
-- ============================================
-- Run this ONCE in the Supabase SQL Editor.
-- Close any open Song Battle tabs first (they hold
-- realtime connections that can cause lock conflicts).
-- Safe to re-run.
--
-- Adds columns so contestants can submit JioSaavn songs
-- (in addition to the local library):
--   * battle_submissions.song_type    text   ('library' | 'jiosaavn')
--   * battle_submissions.song_snapshot jsonb (full song metadata so every
--       client can render/preview the song during vote/reveal without
--       relying on the songs-table join)
--
-- JioSaavn ids are alphanumeric tokens and cannot fit the existing
-- bigint song_id column, so they live entirely in song_snapshot and
-- song_id is set to NULL for JioSaavn picks.
-- ============================================

alter table public.battle_submissions
  add column if not exists song_type text,
  add column if not exists song_snapshot jsonb;

-- JioSaavn picks have no numeric songs-table id, so song_id must be nullable.
alter table public.battle_submissions
  alter column song_id drop not null;
