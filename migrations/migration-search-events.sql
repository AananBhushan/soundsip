-- ============================================================
-- SoundSip Search Events (Track 1: Search Impression & Click Funnel)
-- Logs what search showed (`shown`) alongside `clicked`, `played`, `completed`.
-- Safe to re-run. Run after migration-foundation-v2.sql.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.search_events (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  search_id        TEXT,
  user_id          UUID,
  query            TEXT NOT NULL,
  normalized_query TEXT NOT NULL,
  song_id          TEXT NOT NULL,
  item_type        TEXT NOT NULL DEFAULT 'song'
                   CHECK (item_type IN ('song', 'artist', 'album', 'playlist')),
  position         INTEGER NOT NULL DEFAULT 0,
  event_type       TEXT NOT NULL
                   CHECK (event_type IN ('shown', 'clicked', 'played', 'completed')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_search_events_query_song
  ON public.search_events (normalized_query, song_id, event_type);

CREATE INDEX IF NOT EXISTS idx_search_events_user_created
  ON public.search_events (user_id, created_at DESC)
  WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_search_events_search_id
  ON public.search_events (search_id)
  WHERE search_id IS NOT NULL;

ALTER TABLE public.search_events ENABLE ROW LEVEL SECURITY;
