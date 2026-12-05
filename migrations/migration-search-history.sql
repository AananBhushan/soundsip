-- ============================================
-- SoundSip — Search History Migration
-- ============================================
-- Run this in the Supabase SQL Editor.
--
-- Logs executed searches (from the website and, later, the app) to
-- drive "hot searches" chips and personalized recommendations.
--   * Signed-in users can read/insert their own rows.
--   * Guests may insert rows (user_id NULL) — feeds the global
--     hot-search corpus.
--   * The backend service-role can also insert (POST /api/events/search).
--
-- Safe to run multiple times (idempotent).
-- ============================================

create table if not exists search_history (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid null references auth.users (id) on delete set null,
  query       text not null,
  searched_at timestamptz not null default now()
);

alter table search_history enable row level security;

-- Signed-in users may read/insert their own history.
create policy "Users can read own search history"
  on search_history for select
  using (auth.uid() = user_id);

create policy "Users can insert own search history"
  on search_history for insert
  with check (auth.uid() is not null and auth.uid() = user_id);

-- Guests + service-role may insert (drives global hot-search corpus).
create policy "Anon can insert search history"
  on search_history for insert
  with check (user_id is null);

create index if not exists search_history_query_idx on search_history (query);
create index if not exists search_history_ts_idx    on search_history (searched_at desc);