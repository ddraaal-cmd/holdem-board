-- ============================================================================
-- Step 3-5.7: Room Access Security Hardening
--             1) Mode-verified `join_room_by_code(p_code, p_nickname, p_expected_mode)`
--             2) Hard block on joining ranked rooms by code (even for existing members)
--             3) Zero-Trust RLS on `public.rooms` & `public.players` blocking
--                non-members from reading or inserting into ranked rooms via API/Realtime
-- ============================================================================
-- Supabase SQL Editor에 이 파일 전체를 복사해 실행하세요. (중복 실행 안전)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Recursion-Safe Private RLS Helpers
-- ----------------------------------------------------------------------------

create or replace function private.is_ranked_room(target_room_id uuid)
returns boolean
language sql
security definer
stable
set search_path = ''
as $$
  select coalesce((
    select r.is_ranked
    from public.rooms r
    where r.id = target_room_id
  ), false);
$$;

create or replace function private.is_waiting_private_room(target_room_id uuid)
returns boolean
language sql
security definer
stable
set search_path = ''
as $$
  select exists (
    select 1
    from public.rooms r
    where r.id = target_room_id
      and r.status = 'waiting'
      and r.is_ranked = false
  );
$$;

revoke all on function private.is_ranked_room(uuid) from public;
grant execute on function private.is_ranked_room(uuid) to authenticated;

revoke all on function private.is_waiting_private_room(uuid) from public;
grant execute on function private.is_waiting_private_room(uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- 2. Harden RLS Policies on `public.rooms` & `public.players`
--    - Ranked rooms (`is_ranked = true`): ONLY matched seated members can SELECT
--      rooms/players or receive Realtime updates; direct client INSERT into
--      ranked rooms or ranked players is 100% blocked.
--    - Private friendly & offline rooms (`is_ranked = false`): remain accessible
--      for code lookup, waiting room join, and 1-second reconnect.
-- ----------------------------------------------------------------------------

-- public.rooms SELECT: hide ranked rooms from non-members
drop policy if exists "Authenticated users can view rooms" on public.rooms;
create policy "Authenticated users can view rooms"
  on public.rooms
  for select
  to authenticated
  using (
    is_ranked = false
    or private.is_room_member(id)
    or (select auth.uid()) = host_user_id
  );

-- public.rooms INSERT: prevent clients from forging `is_ranked = true` rooms directly
drop policy if exists "Authenticated users can create rooms as host" on public.rooms;
create policy "Authenticated users can create rooms as host"
  on public.rooms
  for insert
  to authenticated
  with check (
    (select auth.uid()) = host_user_id
    and is_ranked = false
  );

-- public.players SELECT: hide ranked room player rosters from non-members
drop policy if exists "Authenticated users can view players" on public.players;
create policy "Authenticated users can view players"
  on public.players
  for select
  to authenticated
  using (
    not private.is_ranked_room(room_id)
    or private.is_room_member(room_id)
  );

-- public.players INSERT: block direct client seating into ranked or already-started rooms
drop policy if exists "Users can insert themselves as player" on public.players;
create policy "Users can insert themselves as player"
  on public.players
  for insert
  to authenticated
  with check (
    (select auth.uid()) = user_id
    and coalesce(is_bot, false) = false
    and private.is_waiting_private_room(room_id)
  );

-- ----------------------------------------------------------------------------
-- 3. Mode-Validated & Ranked-Blocked `public.join_room_by_code` RPC
--    - Rejects ALL `is_ranked = true` rooms with `INVALID_ROOM_MODE`
--      (ranked rooms are entered strictly via matchmaking or `rejoin_ranked_room`)
--    - Validates `p_expected_mode` ('friendly' | 'offline') against the room's actual mode:
--      * 'friendly' requires `game_mode = 'online' AND is_ranked = false`
--      * 'offline'  requires `game_mode = 'offline' AND is_ranked = false`
--    - Mismatch raises `INVALID_ROOM_MODE` -> UI displays "입장할 수 없는 방 코드입니다."
-- ----------------------------------------------------------------------------

drop function if exists public.join_room_by_code(text, text);
drop function if exists public.join_room_by_code(text, text, text);

create or replace function public.join_room_by_code(
  p_code text,
  p_nickname text,
  p_expected_mode text default null
)
returns public.players
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_room public.rooms%rowtype;
  v_existing public.players%rowtype;
  v_max_seat integer;
  v_seat integer;
  v_player public.players%rowtype;
  v_clean_code text := upper(trim(coalesce(p_code, '')));
  v_clean_nick text := trim(coalesce(p_nickname, ''));
  v_expected text := nullif(lower(trim(coalesce(p_expected_mode, ''))), '');
  v_actual_mode text;
begin
  if v_uid is null then
    raise exception 'AUTH_REQUIRED';
  end if;

  if char_length(v_clean_nick) < 1 or char_length(v_clean_nick) > 20 then
    raise exception 'INVALID_NICKNAME';
  end if;

  if v_expected is not null and v_expected not in ('friendly', 'offline') then
    raise exception 'INVALID_ROOM_MODE';
  end if;

  select * into v_room
  from public.rooms
  where upper(trim(code)) = v_clean_code;

  if not found then
    raise exception 'ROOM_NOT_FOUND';
  end if;

  -- Hard block: Ranked rooms can NEVER be entered via room code join
  if v_room.is_ranked = true then
    raise exception 'INVALID_ROOM_MODE';
  end if;

  -- Strict mode verification (prevents cross-mode entry between friendly & offline)
  v_actual_mode := case
    when v_room.game_mode = 'online' then 'friendly'
    else 'offline'
  end;

  if v_expected is not null and v_actual_mode <> v_expected then
    raise exception 'INVALID_ROOM_MODE';
  end if;

  -- Serialize simultaneous joins to the same room
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(v_room.id::text));

  -- If already seated in this matching non-ranked room, return existing record (1-sec reconnect)
  select * into v_existing
  from public.players
  where room_id = v_room.id
    and user_id = v_uid
    and is_bot = false;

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

  -- Friendly online rooms: 6-Max (seats 0..5); Offline chip board: 8-player (seats 0..7)
  v_max_seat := case when v_room.game_mode = 'online' then 5 else 7 end;

  select s.seat into v_seat
  from generate_series(0, v_max_seat) as s(seat)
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

revoke all on function public.join_room_by_code(text, text, text) from public, anon;
grant execute on function public.join_room_by_code(text, text, text) to authenticated;
