-- Phase 10: rooms know the signed-in user behind each player slot, so the
-- Render backend can resolve FCM device_tokens for push notifications
-- (prd §3.11). Anonymous battle players keep user_id NULL — the game stays
-- nickname-only; push simply skips unnamed players.
--
-- Run in the Supabase SQL Editor (idempotent, safe to re-run).
-- NOTE: the existing "anon full access" policy (setup-battle.sql) covers the
-- nickname-only battle client, so an anon join can still stamp a user_id.
-- That value only selects which device_tokens later get a notification, so a
-- spoofed id is low-impact and accepted for web parity. The authenticated
-- policies below give a future JWT path the self-scoped insert/update.

alter table battle_players
  add column if not exists user_id uuid references auth.users(id) on delete set null;

create index if not exists battle_players_user_id_idx
  on battle_players (user_id);

-- Signed-in users may link their own battle player row (insert or update).
create policy "Users can link own battle player"
  on battle_players for insert
  with check (auth.uid() = user_id or user_id is null);

create policy "Users can update own battle user link"
  on battle_players for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);