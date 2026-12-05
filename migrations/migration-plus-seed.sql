/* ============================================
   SoundSip  -  RUN THIS ONCE IN SUPABASE SQL EDITOR
   ============================================ */

-- ============================================
-- SoundSip â€” Migration: JioSaavn Support for
-- Favorites & Recently Played
-- ============================================
-- This migration adds support for JioSaavn songs
-- in favorites and recently_played tables by:
-- 1. Adding song_type column ('library' or 'jiosaavn')
-- 2. Adding song_snapshot jsonb column to store metadata
-- 3. Changing song_id from bigint to text to accept both
-- 4. Dropping the foreign key constraint to songs(id)
-- ============================================

-- ---------- Favorites Table ----------
-- Add song_type column with default
ALTER TABLE favorites ADD COLUMN IF NOT EXISTS song_type text NOT NULL DEFAULT 'library';

-- Add song_snapshot column for JioSaavn metadata
ALTER TABLE favorites ADD COLUMN IF NOT EXISTS song_snapshot jsonb;

-- Change song_id from bigint to text
-- First drop the foreign key constraint
ALTER TABLE favorites DROP CONSTRAINT IF EXISTS favorites_song_id_fkey;

-- Alter column type (this will cast existing bigint ids to text)
ALTER TABLE favorites ALTER COLUMN song_id TYPE text USING song_id::text;

-- Add index for song_type
CREATE INDEX IF NOT EXISTS idx_favorites_song_type ON favorites(song_type);

-- ---------- Recently Played Table ----------
-- Add song_type column with default
ALTER TABLE recently_played ADD COLUMN IF NOT EXISTS song_type text NOT NULL DEFAULT 'library';

-- Add song_snapshot column for JioSaavn metadata
ALTER TABLE recently_played ADD COLUMN IF NOT EXISTS song_snapshot jsonb;

-- Change song_id from bigint to text
-- First drop the foreign key constraint
ALTER TABLE recently_played DROP CONSTRAINT IF EXISTS recently_played_song_id_fkey;

-- Alter column type
ALTER TABLE recently_played ALTER COLUMN song_id TYPE text USING song_id::text;

-- Add index for song_type
CREATE INDEX IF NOT EXISTS idx_recently_played_song_type ON recently_played(song_type);

-- ---------- Update RLS Policies ----------
-- The existing RLS policies should still work since they only check user_id
-- No changes needed to RLS policies

-- ---------- Verify ----------
-- Run these to verify the migration:
-- SELECT * FROM favorites LIMIT 1;
-- SELECT * FROM recently_played LIMIT 1;

/* ---------- SEED PERSONAL DATA (meera_1) ---------- */

-- ============================================
-- SoundSip - Seed: JioSaavn Personal Data
-- ============================================
-- Run AFTER migration-jiosaavn-favorites.sql.
-- Adds a few JioSaavn favorites + recently-played
-- rows for the "meera_1" user so the personalized
-- "Made for you" rail (/api/jiosaavn/home) can be
-- exercised end-to-end. Owner role bypasses the
-- forced RLS on these tables, which is why this
-- belongs in the SQL editor rather than the API.
-- ============================================

-- JioSaavn songs used as seeds (from /api/search/songs):
--   YiVML4Zo  "Gehra Hua (From \"Dhurandhar\")"  [hindi/Bollywood]
--   aRZbUYD7  "Tum Hi Ho"                        [hindi/Bollywood]
-- Both are authentic Hindustani/Bollywood tracks so the
-- hybrid recommender has meaningful content to match on.

DO $$
DECLARE
  vid uuid := 'df55cfac-d222-4d14-a708-684321d356b9'; -- meera_1
  vp jsonb;
  ap jsonb;
BEGIN
  vp := jsonb_build_object(
    'id', 'YiVML4Zo',
    'title', 'Gehra Hua (From "Dhurandhar")',
    'artist', 'Arijit Singh, Shashwat Sachdev, Irshad Kamil',
    'album', 'Dhurandhar',
    'language', 'hindi',
    'genre', 'Bollywood',
    'year', '2025',
    'duration', 0,
    'file', '',
    'cover', '',
    'isJioSaavn', true
  );
  ap := jsonb_build_object(
    'id', 'aRZbUYD7',
    'title', 'Tum Hi Ho',
    'artist', 'Arijit Singh, Mithoon',
    'album', 'Aashiqui 2',
    'language', 'hindi',
    'genre', 'Bollywood',
    'year', '2013',
    'duration', 0,
    'file', '',
    'cover', '',
    'isJioSaavn', true
  );

  -- Favorites
  INSERT INTO favorites (user_id, song_id, song_type, song_snapshot)
  VALUES
    (vid, 'YiVML4Zo', 'jiosaavn', vp),
    (vid, 'aRZbUYD7', 'jiosaavn', ap)
  ON CONFLICT (user_id, song_id) DO NOTHING;

  -- Recently played (staggered timestamps so ordering is stable)
  INSERT INTO recently_played (user_id, song_id, song_type, song_snapshot, played_at)
  VALUES
    (vid, 'YiVML4Zo', 'jiosaavn', vp, now() - interval '1 hour'),
    (vid, 'aRZbUYD7', 'jiosaavn', ap, now() - interval '2 hours')
  ON CONFLICT (user_id, song_id) DO UPDATE
    SET played_at = EXCLUDED.played_at;

  RAISE NOTICE 'Seeded JioSaavn personal data for meera_1';
END $$;

