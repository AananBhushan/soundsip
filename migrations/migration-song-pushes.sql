-- SoundSip: Song Pushes (Community Picks / Boost)
-- Run this in Supabase SQL Editor.

CREATE TABLE IF NOT EXISTS public.song_pushes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    song_id text NOT NULL,
    source text,
    listened_pct double precision NOT NULL DEFAULT 0,
    snapshot jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, song_id)
);

CREATE INDEX IF NOT EXISTS idx_song_pushes_song_created
    ON public.song_pushes (song_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_song_pushes_user_created
    ON public.song_pushes (user_id, created_at DESC);

ALTER TABLE public.song_pushes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Anyone can read song pushes" ON public.song_pushes;
CREATE POLICY "Anyone can read song pushes"
    ON public.song_pushes
    FOR SELECT
    USING (true);

DROP POLICY IF EXISTS "Users can insert their own pushes" ON public.song_pushes;
CREATE POLICY "Users can insert their own pushes"
    ON public.song_pushes
    FOR INSERT
    WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete their own pushes" ON public.song_pushes;
CREATE POLICY "Users can delete their own pushes"
    ON public.song_pushes
    FOR DELETE
    USING (auth.uid() = user_id);
