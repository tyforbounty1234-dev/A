-- Voice output layer: emotion-analysis cache, generated-audio cache and the
-- per-user daily character quota for text-to-speech. Server-side only: the
-- app reaches none of this directly (the `voice` Edge Function uses the
-- service role).

create table public.voice_analyses (
  cache_key text primary key check (cache_key ~ '^[0-9a-f]{64}$'),
  analysis jsonb not null,
  created_at timestamptz not null default now()
);
alter table public.voice_analyses enable row level security;
revoke all on public.voice_analyses from anon, authenticated;
grant select, insert, update on public.voice_analyses to service_role;

create table public.voice_usage (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  chars integer not null check (chars > 0),
  created_at timestamptz not null default now()
);
create index voice_usage_user_time_idx on public.voice_usage (user_id, created_at desc);
alter table public.voice_usage enable row level security;
revoke all on public.voice_usage from anon, authenticated;
grant select, insert on public.voice_usage to service_role;

-- Counts p_chars against the user's rolling 24-hour character budget.
-- Returns false (and records nothing) when the budget would be exceeded.
create or replace function public.reserve_voice_chars(p_user uuid, p_chars integer, p_daily_limit integer)
returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  used bigint;
begin
  if p_user is null or p_chars is null or p_chars <= 0 or p_daily_limit is null or p_daily_limit < 0 then
    raise exception 'invalid arguments' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('voice_usage:' || p_user::text, 0));
  select coalesce(sum(chars), 0) into used from public.voice_usage
   where user_id = p_user and created_at > now() - interval '24 hours';
  if used + p_chars > p_daily_limit then
    return false;
  end if;
  insert into public.voice_usage (user_id, chars) values (p_user, p_chars);
  return true;
end $$;
revoke all on function public.reserve_voice_chars(uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.reserve_voice_chars(uuid, integer, integer) to service_role;

-- Private bucket for generated audio (no client policies: service role only).
do $$
begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public) values ('voice-audio', 'voice-audio', false)
    on conflict (id) do nothing;
  end if;
end $$;
