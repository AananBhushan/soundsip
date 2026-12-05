-- ============================================================
-- SoundSip Feedback v4 — final listen outcome per play
-- Requires migration-foundation-v2.sql.
-- ============================================================
-- play_id  : optional client-generated id that ties play / skip / complete /
--            listen-end of one listen together
-- ended_by : how the listen ended (complete | skip | next | stop | abandon | error),
--            written by POST /api/events/listen-end together with the FINAL listened_ms

ALTER TABLE public.playback_events
  ADD COLUMN IF NOT EXISTS play_id TEXT,
  ADD COLUMN IF NOT EXISTS ended_by TEXT;

ALTER TABLE public.playback_events
  DROP CONSTRAINT IF EXISTS playback_events_ended_by_check;
ALTER TABLE public.playback_events
  ADD CONSTRAINT playback_events_ended_by_check
  CHECK (ended_by IS NULL OR ended_by IN ('complete','skip','next','stop','abandon','error'));

CREATE INDEX IF NOT EXISTS idx_playback_events_play_id
  ON public.playback_events (user_id, play_id)
  WHERE play_id IS NOT NULL;

-- speeds up the "latest unfinished play of this song" lookup used when no play_id is sent
CREATE INDEX IF NOT EXISTS idx_playback_events_open_plays
  ON public.playback_events (user_id, song_id, created_at DESC)
  WHERE event_type = 'play' AND ended_by IS NULL;
