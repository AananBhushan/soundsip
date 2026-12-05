-- ============================================
-- SoundSip — Popularity Indexes Migration
-- ============================================
-- Run this in the Supabase SQL Editor.
--
-- Popularity (Trending rail, Made-for-you pop term) is computed
-- READ-SIDE by the backend: it counts `recently_played` rows within
-- the last 7 days per song. No play_count column / trigger needed —
-- `recently_played` is written via upsert-on-conflict (userData.js),
-- so an AFTER INSERT trigger would NOT fire on repeat plays.
--
-- These indexes make the 7-day aggregation fast.
--
-- Safe to run multiple times (idempotent).
-- ============================================

create index if not exists recently_played_played_at_idx
  on recently_played (played_at desc);

create index if not exists recently_played_song_id_idx
  on recently_played (song_id);