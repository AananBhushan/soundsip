-- ============================================
-- SoundSip — Optional Playback Events Migration
-- ============================================
-- Tracks implicit listening quality (play, complete, skip)
-- so recommendations reward completed/repeated tracks and
-- penalize skipped tracks. Safe to run idempotently.
-- ============================================

create table if not exists playback_events (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users (id) on delete cascade,
  song_id     text not null,
  song_type   text not null default 'jiosaavn',
  event_type  text not null check (event_type in ('play', 'complete', 'skip')),
  listened_ms integer not null default 0,
  duration_ms integer not null default 0,
  created_at  timestamptz not null default now()
);

alter table playback_events enable row level security;

create policy "Users can read own playback events"
  on playback_events for select
  using (auth.uid() = user_id);

create policy "Users can insert own playback events"
  on playback_events for insert
  with check (auth.uid() = user_id);

create index if not exists playback_events_user_ts_idx
  on playback_events (user_id, created_at desc);

create index if not exists playback_events_song_idx
  on playback_events (song_id);
