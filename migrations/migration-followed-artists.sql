-- SoundSip: Followed Artists
-- Run this in Supabase SQL Editor.

CREATE TABLE IF NOT EXISTS public.followed_artists (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    artist_key text NOT NULL,
    artist_name text NOT NULL,
    artist_id text,
    cover_url text,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, artist_key)
);

CREATE INDEX IF NOT EXISTS idx_followed_artists_user_created
    ON public.followed_artists (user_id, created_at DESC);

ALTER TABLE public.followed_artists ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can read their own followed artists" ON public.followed_artists;
CREATE POLICY "Users can read their own followed artists"
    ON public.followed_artists
    FOR SELECT
    USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can insert their own followed artists" ON public.followed_artists;
CREATE POLICY "Users can insert their own followed artists"
    ON public.followed_artists
    FOR INSERT
    WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete their own followed artists" ON public.followed_artists;
CREATE POLICY "Users can delete their own followed artists"
    ON public.followed_artists
    FOR DELETE
    USING (auth.uid() = user_id);
