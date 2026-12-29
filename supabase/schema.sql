-- ============================================================================
-- Offline Texas Hold'em Betting Board — Supabase Schema
-- ============================================================================
-- 1. Supabase Dashboard > Authentication > Providers > Anonymous Sign-Ins 활성화
-- 2. 이 파일 전체를 Supabase SQL Editor에 복사해 실행하세요.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Tables
-- ----------------------------------------------------------------------------

create table if not exists public.rooms (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (char_length(code) = 6),
  host_user_id uuid not null,
  status text not null default 'waiting' check (status in ('waiting', 'playing', 'finished')),
  hand_number integer not null default 0 check (hand_number >= 0),
  street text not null default 'preflop' check (street in ('preflop', 'flop', 'turn', 'river', 'showdown')),
  pot integer not null default 0 check (pot >= 0),
  current_bet integer not null default 0 check (current_bet >= 0),
  min_raise integer not null default 10 check (min_raise >= 0),
  dealer_seat integer not null default 0 check (dealer_seat between 0 and 7),
  current_turn_seat integer check (current_turn_seat is null or (current_turn_seat between 0 and 7)),
  last_aggressor_seat integer check (last_aggressor_seat is null or (last_aggressor_seat between 0 and 7)),
  last_action_text text not null default '',
  version integer not null default 0 check (version >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.players (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid not null,
  nickname text not null check (char_length(trim(nickname)) between 1 and 20),
  seat_index integer not null check (seat_index between 0 and 7),
  chips integer not null default 1000 check (chips >= 0),
  hand_start_chips integer not null default 1000 check (hand_start_chips >= 0),
  current_bet integer not null default 0 check (current_bet >= 0),
  total_hand_bet integer not null default 0 check (total_hand_bet >= 0),
  is_folded boolean not null default false,
  is_all_in boolean not null default false,
  has_acted boolean not null default false,
  is_eliminated boolean not null default false,
  finish_rank integer check (finish_rank is null or finish_rank >= 1),
  joined_at timestamptz not null default now(),
  unique (room_id, seat_index),
  unique (room_id, user_id)
);

-- Indexes for query & RLS performance
create index if not exists idx_players_room_id on public.players(room_id);
create index if not exists idx_players_user_id on public.players(user_id);
create index if not exists idx_rooms_code on public.rooms(code);

-- ----------------------------------------------------------------------------
-- 2. Private Helper (avoids RLS self-recursion on public.players)
-- ----------------------------------------------------------------------------

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated;

create or replace function private.is_room_member(target_room_id uuid)
returns boolean
language sql
security definer
stable
set search_path = ''
as $$
  select exists (
    select 1
    from public.players p
    where p.room_id = target_room_id
      and p.user_id = (select auth.uid())
  );
$$;

revoke all on function private.is_room_member(uuid) from public;
grant execute on function private.is_room_member(uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- 3. Row Level Security (RLS)
-- ----------------------------------------------------------------------------

alter table public.rooms enable row level security;
alter table public.players enable row level security;

-- Explicit grants for Data API (safe because RLS is enabled)
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.rooms to authenticated;
grant select, insert, update, delete on public.players to authenticated;

-- Rooms policies
drop policy if exists "Authenticated users can view rooms" on public.rooms;
create policy "Authenticated users can view rooms"
  on public.rooms
  for select
  to authenticated
  using (true);

drop policy if exists "Authenticated users can create rooms as host" on public.rooms;
create policy "Authenticated users can create rooms as host"
  on public.rooms
  for insert
  to authenticated
  with check ((select auth.uid()) = host_user_id);

drop policy if exists "Room members can update their room" on public.rooms;
create policy "Room members can update their room"
  on public.rooms
  for update
  to authenticated
  using (private.is_room_member(id) or (select auth.uid()) = host_user_id)
  with check (private.is_room_member(id) or (select auth.uid()) = host_user_id);

drop policy if exists "Host can delete waiting room" on public.rooms;
create policy "Host can delete waiting room"
  on public.rooms
  for delete
  to authenticated
  using ((select auth.uid()) = host_user_id);

-- Players policies
drop policy if exists "Authenticated users can view players" on public.players;
create policy "Authenticated users can view players"
  on public.players
  for select
  to authenticated
  using (true);

drop policy if exists "Users can insert themselves as player" on public.players;
create policy "Users can insert themselves as player"
  on public.players
  for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Room members can update players in their room" on public.players;
create policy "Room members can update players in their room"
  on public.players
  for update
  to authenticated
  using (private.is_room_member(room_id))
  with check (private.is_room_member(room_id));

drop policy if exists "Users can leave room before game starts" on public.players;
create policy "Users can leave room before game starts"
  on public.players
  for delete
  to authenticated
  using (
    (select auth.uid()) = user_id
    or exists (
      select 1
      from public.rooms r
      where r.id = room_id
        and r.host_user_id = (select auth.uid())
        and r.status = 'waiting'
    )
  );

-- ----------------------------------------------------------------------------
-- 4. Atomic RPCs (Concurrency-safe Join & Game State Commit)
-- ----------------------------------------------------------------------------

-- Atomically join a room by 6-char code and assign the lowest free seat (0..7)
create or replace function public.join_room_by_code(
  p_code text,
  p_nickname text
)
returns public.players
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_room public.rooms%rowtype;
  v_existing public.players%rowtype;
  v_seat integer;
  v_player public.players%rowtype;
  v_clean_code text := upper(trim(p_code));
  v_clean_nick text := trim(p_nickname);
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  if char_length(v_clean_nick) < 1 or char_length(v_clean_nick) > 20 then
    raise exception 'INVALID_NICKNAME';
  end if;

  select * into v_room
  from public.rooms
  where upper(trim(code)) = v_clean_code;

  if not found then
    raise exception 'ROOM_NOT_FOUND';
  end if;

  -- Serialize simultaneous joins to the same room without requiring UPDATE RLS on public.rooms
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(v_room.id::text));

  -- If already seated in this room, return existing record (supports 1-sec reconnect)
  select * into v_existing
  from public.players
  where room_id = v_room.id and user_id = v_uid;

  if found then
    if v_room.status = 'waiting' and v_existing.nickname <> v_clean_nick then
      update public.players
      set nickname = v_clean_nick
      where id = v_existing.id
      returning * into v_existing;
    end if;
    return v_existing;
  end if;

  if v_room.status <> 'waiting' then
    raise exception 'ROOM_ALREADY_STARTED';
  end if;

  -- Find lowest available seat index in 0..7
  select s.seat into v_seat
  from generate_series(0, 7) as s(seat)
  where not exists (
    select 1
    from public.players p
    where p.room_id = v_room.id and p.seat_index = s.seat
  )
  order by s.seat asc
  limit 1;

  if v_seat is null then
    raise exception 'ROOM_FULL';
  end if;

  insert into public.players (
    room_id,
    user_id,
    nickname,
    seat_index,
    chips,
    hand_start_chips
  )
  values (
    v_room.id,
    v_uid,
    v_clean_nick,
    v_seat,
    1000,
    1000
  )
  returning * into v_player;

  return v_player;
end;
$$;

grant execute on function public.join_room_by_code(text, text) to authenticated;

-- Atomically commit room + all players state with optimistic version locking
create or replace function public.commit_game_state(
  p_room_id uuid,
  p_expected_version integer,
  p_room_patch jsonb,
  p_players_patch jsonb
)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_room public.rooms%rowtype;
  v_new_version integer;
  v_elem jsonb;
begin
  if (select auth.uid()) is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  if not private.is_room_member(p_room_id) then
    raise exception 'NOT_ROOM_MEMBER';
  end if;

  select * into v_room
  from public.rooms
  where id = p_room_id
  for update;

  if not found then
    raise exception 'ROOM_NOT_FOUND';
  end if;

  if v_room.version <> p_expected_version then
    raise exception 'VERSION_CONFLICT';
  end if;

  v_new_version := v_room.version + 1;

  update public.rooms
  set
    status = coalesce(p_room_patch->>'status', status),
    hand_number = coalesce((p_room_patch->>'hand_number')::integer, hand_number),
    street = coalesce(p_room_patch->>'street', street),
    pot = coalesce((p_room_patch->>'pot')::integer, pot),
    current_bet = coalesce((p_room_patch->>'current_bet')::integer, current_bet),
    min_raise = coalesce((p_room_patch->>'min_raise')::integer, min_raise),
    dealer_seat = coalesce((p_room_patch->>'dealer_seat')::integer, dealer_seat),
    current_turn_seat = case
      when p_room_patch ? 'current_turn_seat' then
        case when p_room_patch->>'current_turn_seat' is null then null else (p_room_patch->>'current_turn_seat')::integer end
      else current_turn_seat
    end,
    last_aggressor_seat = case
      when p_room_patch ? 'last_aggressor_seat' then
        case when p_room_patch->>'last_aggressor_seat' is null then null else (p_room_patch->>'last_aggressor_seat')::integer end
      else last_aggressor_seat
    end,
    last_action_text = coalesce(p_room_patch->>'last_action_text', last_action_text),
    version = v_new_version,
    updated_at = now()
  where id = p_room_id;

  for v_elem in select * from jsonb_array_elements(p_players_patch)
  loop
    update public.players
    set
      chips = coalesce((v_elem->>'chips')::integer, chips),
      hand_start_chips = coalesce((v_elem->>'hand_start_chips')::integer, hand_start_chips),
      current_bet = coalesce((v_elem->>'current_bet')::integer, current_bet),
      total_hand_bet = coalesce((v_elem->>'total_hand_bet')::integer, total_hand_bet),
      is_folded = coalesce((v_elem->>'is_folded')::boolean, is_folded),
      is_all_in = coalesce((v_elem->>'is_all_in')::boolean, is_all_in),
      has_acted = coalesce((v_elem->>'has_acted')::boolean, has_acted),
      is_eliminated = coalesce((v_elem->>'is_eliminated')::boolean, is_eliminated),
      finish_rank = case
        when v_elem ? 'finish_rank' then
          case when v_elem->>'finish_rank' is null then null else (v_elem->>'finish_rank')::integer end
        else finish_rank
      end
    where id = (v_elem->>'id')::uuid
      and room_id = p_room_id;
  end loop;

  return v_new_version;
end;
$$;

grant execute on function public.commit_game_state(uuid, integer, jsonb, jsonb) to authenticated;

-- ----------------------------------------------------------------------------
-- 5. Realtime Publication
-- ----------------------------------------------------------------------------

alter table public.rooms replica identity full;
alter table public.players replica identity full;

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'rooms'
  ) then
    alter publication supabase_realtime add table public.rooms;
  end if;

  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'players'
  ) then
    alter publication supabase_realtime add table public.players;
  end if;
end $$;
