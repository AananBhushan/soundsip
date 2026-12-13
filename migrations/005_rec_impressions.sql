-- Persist every recommendation impression shown to authenticated users.
create table if not exists public.rec_impressions (
  id bigserial primary key,
  user_id uuid not null,
  song_id text not null,
  rail text not null,
  position integer not null default 0,
  model_version text not null default 'hybrid-v4',
  created_at timestamptz not null default now()
);

create index if not exists idx_rec_impressions_user_created
  on public.rec_impressions (user_id, created_at desc);

create index if not exists idx_rec_impressions_rail_model
  on public.rec_impressions (rail, model_version, created_at desc);
