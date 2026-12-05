-- Cultural signals: public & editorial JioSaavn playlists for co-occurrence & session modeling.
-- Can be run in your primary Supabase project or a dedicated secondary Supabase project.

CREATE TABLE IF NOT EXISTS public.editorial_playlists (
  playlist_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  language TEXT,
  song_count INTEGER DEFAULT 0,
  tags TEXT[] DEFAULT ARRAY[]::TEXT[],
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.editorial_playlist_songs (
  playlist_id TEXT NOT NULL REFERENCES public.editorial_playlists(playlist_id) ON DELETE CASCADE,
  song_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (playlist_id, song_id)
);

CREATE INDEX IF NOT EXISTS idx_editorial_playlist_songs_song_id
  ON public.editorial_playlist_songs (song_id);

CREATE INDEX IF NOT EXISTS idx_editorial_playlist_songs_playlist_pos
  ON public.editorial_playlist_songs (playlist_id, position);
