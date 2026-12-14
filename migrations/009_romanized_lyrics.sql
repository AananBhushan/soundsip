-- Add cached romanized lyrics column and spelling-report log.
alter table if exists public.song_lyrics
  add column if not exists romanized_content text;

create table if not exists public.lyrics_spelling_reports (
  id bigserial primary key,
  song_id text not null,
  user_id uuid,
  line_text text not null,
  suggested_text text,
  language text,
  created_at timestamptz not null default now()
);
