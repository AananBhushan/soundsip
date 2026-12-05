-- ============================================
-- SoundSip — Migration: JioSaavn Support for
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
