-- ============================================
-- SoundSip — Synchronized Lyrics Migration
-- Run this in Supabase SQL Editor (idempotent).
-- Safe to re-run: drops & recreates policies.
-- ============================================
-- Write access is intentionally OPEN (anyone,
-- incl. the anon key) so external tooling can
-- seed lyrics. Upload UI stays admin-gated in
-- the frontend via profiles.is_admin.
-- ============================================

-- ---------- Admin flag on profiles ----------
alter table profiles
  add column if not exists is_admin boolean not null default false;

-- ---------- Lyrics Table ----------
create table if not exists song_lyrics (
  song_id     bigint primary key references songs(id) on delete cascade,
  content     text not null,
  synced      boolean not null default true,
  uploaded_by uuid references auth.users(id),
  updated_at  timestamptz not null default now()
);

alter table song_lyrics enable row level security;

-- Anyone can read lyrics (same visibility as the catalog)
drop policy if exists "Public read lyrics" on song_lyrics;
create policy "Public read lyrics"
  on song_lyrics for select
  using (true);

-- Open writes (tooling/seed push); frontend remains admin-gated
drop policy if exists "Admin can insert lyrics" on song_lyrics;
drop policy if exists "Anyone can insert lyrics" on song_lyrics;
create policy "Anyone can insert lyrics"
  on song_lyrics for insert
  to anon, authenticated
  with check (true);

drop policy if exists "Admin can update lyrics" on song_lyrics;
drop policy if exists "Anyone can update lyrics" on song_lyrics;
create policy "Anyone can update lyrics"
  on song_lyrics for update
  to anon, authenticated
  using (true);

-- ---------- Indexes ----------
create index if not exists idx_song_lyrics_song on song_lyrics(song_id);
