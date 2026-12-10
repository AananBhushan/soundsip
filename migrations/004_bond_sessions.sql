-- Shared persistence for Bond live listening sessions across restarts/instances.
create table if not exists public.bond_sessions (
  code text primary key,
  host_id text not null,
  host_name text not null,
  guest_controls boolean not null default true,
  now_playing jsonb,
  is_playing boolean not null default false,
  position_ms bigint not null default 0,
  queue jsonb not null default '[]'::jsonb,
  members jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);

create index if not exists idx_bond_sessions_updated_at
  on public.bond_sessions (updated_at desc);
