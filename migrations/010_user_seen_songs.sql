-- Persist seen Reels discovery tracks for authenticated users across restarts.
create table if not exists public.user_seen_songs (
  user_id uuid not null,
  song_id text not null,
  source text not null default 'reels',
  seen_at timestamptz not null default now(),
  primary key (user_id, song_id)
);

create index if not exists idx_user_seen_songs_user_time
  on public.user_seen_songs (user_id, seen_at desc);
