-- Phase 9: Device token table for push notifications
create table if not exists device_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade,
  token text not null,
  created_at timestamptz not null default now(),
  unique(user_id, token)
);

alter table device_tokens enable row level security;

-- Owner can read/write their own tokens
create policy "Users can manage own tokens"
  on device_tokens for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Anon/service-role can insert (for the messaging service)
create policy "Service can insert tokens"
  on device_tokens for insert
  with check (true);
